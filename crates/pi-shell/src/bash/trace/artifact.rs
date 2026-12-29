//! A run's trace artifact on disk, and its seek index.
//!
//! The artifact is one `ShellTrace` JSON document whose `history` key comes
//! first: `{"history":[e0,e1,...],"v":1,...}`. The journal appends each event
//! it evicts before it lets it go; at seal the retained events follow, then
//! the snapshot's other fields. Index record `i` describes `history[i]` as
//! four little-endian `u64`s: the byte offset of its `{`, its length in
//! bytes, its `t_ns` and its `seq`.
//!
//! A nonzero `max_bytes` bounds the artifact and its index together, the
//! trailer included. The head (the events appended while the run goes, with
//! their records and the prefix) takes at most half of it; past that the
//! journal drops what it evicts. At seal the tail is the newest retained
//! events that fit in the rest, and the events between head and tail count
//! once under `artifactBytes`. When not even the trailer and one event fit,
//! the artifact holds the newest event anyway, past the cap.

use std::{
	collections::VecDeque,
	fs::File,
	io::{self, BufWriter, Write},
	path::PathBuf,
};

use super::history::HistoryEvent;

/// The bytes that open the artifact, before its first event.
pub const PREFIX: &[u8] = b"{\"history\":[";
/// Bytes of one index record.
pub const RECORD_BYTES: u64 = 32;
/// Buffer of each writer.
const WRITE_BUFFER: usize = 64 * 1024;

/// Where a run's journal appends the events it evicts.
#[derive(Clone, Debug)]
pub struct HistorySink {
	/// The trace artifact.
	pub history_path: PathBuf,
	/// Its seek index.
	pub index_path:   PathBuf,
	/// Most bytes the artifact and its index take together, trailer
	/// included; 0 is unbounded. The head takes at most half of it.
	pub max_bytes:    u64,
}

/// One index record: where `history[i]` is in the artifact, and its clock.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Record {
	/// Byte offset of the event's `{`.
	pub offset: u64,
	/// Bytes of the event's JSON.
	pub len:    u64,
	/// The event's `t_ns`.
	pub t_ns:   u64,
	/// The event's `seq`.
	pub seq:    u64,
}

impl Record {
	pub(super) fn encode(self) -> [u8; RECORD_BYTES as usize] {
		let mut out = [0; RECORD_BYTES as usize];
		let (words, _) = out.as_chunks_mut::<8>();
		for (word, value) in words
			.iter_mut()
			.zip([self.offset, self.len, self.t_ns, self.seq])
		{
			*word = value.to_le_bytes();
		}
		out
	}

	pub(super) fn decode(bytes: &[u8; RECORD_BYTES as usize]) -> Self {
		let (words, _) = bytes.as_chunks::<8>();
		let word = |index: usize| u64::from_le_bytes(words[index]);
		Self { offset: word(0), len: word(1), t_ns: word(2), seq: word(3) }
	}

	pub(super) const fn end(self) -> u64 {
		self.offset.saturating_add(self.len)
	}
}

/// Why an evicted event did not reach the artifact.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Refused {
	/// It would take the head past half of `max_bytes`.
	Full,
	/// Writing it failed: the artifact can no longer be sealed.
	Failed,
	/// A write failed before, or the artifact is sealed.
	Closed,
}

#[derive(Debug)]
enum State {
	Open,
	Full,
	Failed(String),
	Sealed(u64),
}

#[derive(Debug)]
struct Files {
	history: BufWriter<File>,
	index:   BufWriter<File>,
}

/// A write error of the trace artifact.
fn artifact_error(error: impl std::fmt::Display) -> String {
	format!("trace artifact: {error}")
}

/// A write error of the index.
fn index_error(error: impl std::fmt::Display) -> String {
	format!("trace index: {error}")
}

/// Bytes of `event`'s JSON, counted without keeping them; `u64::MAX` (an
/// event that fits in no cap) when it does not serialize.
fn json_len(event: &HistoryEvent) -> u64 {
	struct Count(u64);
	impl Write for Count {
		fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
			self.0 = self.0.saturating_add(bytes.len() as u64);
			Ok(bytes.len())
		}

		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}
	let mut count = Count(0);
	match serde_json::to_writer(&mut count, event) {
		Ok(()) => count.0,
		Err(_) => u64::MAX,
	}
}

/// Appends events to a [`HistorySink`]; opens its files on the first write.
#[derive(Debug)]
pub(super) struct ArtifactWriter {
	sink:   HistorySink,
	files:  Option<Files>,
	/// Bytes written to the artifact.
	offset: u64,
	/// Events written.
	events: u64,
	/// Events appended while the run went: the head, before any gap.
	head:   u64,
	state:  State,
}

impl ArtifactWriter {
	pub(super) const fn new(sink: HistorySink) -> Self {
		Self { sink, files: None, offset: 0, events: 0, head: 0, state: State::Open }
	}

	/// The limit on the artifact's bytes and its index's together; 0 is
	/// unbounded.
	pub(super) const fn max_bytes(&self) -> u64 {
		self.sink.max_bytes
	}

	/// Events appended while the run went: the artifact's head.
	pub(super) const fn head(&self) -> u64 {
		self.head
	}

	/// The first write error, as `"trace artifact: <error>"` or
	/// `"trace index: <error>"`; `None` while every write succeeded.
	pub(super) const fn error(&self) -> Option<&str> {
		match &self.state {
			State::Failed(error) => Some(error.as_str()),
			State::Open | State::Full | State::Sealed(_) => None,
		}
	}

	/// Bytes of the artifact and its index so far, the prefix included
	/// before the files open.
	fn used(&self) -> u64 {
		self
			.offset
			.max(PREFIX.len() as u64)
			.saturating_add(RECORD_BYTES.saturating_mul(self.events))
	}

	/// Append one evicted event and its index record, while the head (with
	/// its records and the prefix) stays within half of `max_bytes`; once an
	/// event does not fit, refuse every later one.
	pub(super) fn append(&mut self, event: &HistoryEvent) -> Result<(), Refused> {
		match self.state {
			State::Open => {},
			State::Full => return Err(Refused::Full),
			State::Failed(_) | State::Sealed(_) => return Err(Refused::Closed),
		}
		let json = match serde_json::to_vec(event) {
			Ok(json) => json,
			Err(error) => {
				self.fail(artifact_error(error));
				return Err(Refused::Failed);
			},
		};
		let head = self
			.used()
			.saturating_add(json.len() as u64)
			.saturating_add(RECORD_BYTES)
			.saturating_add(u64::from(self.events != 0));
		if self.sink.max_bytes != 0 && head > self.sink.max_bytes / 2 {
			self.state = State::Full;
			return Err(Refused::Full);
		}
		if let Err(error) = self.write_event(&json, event) {
			self.fail(error);
			return Err(Refused::Failed);
		}
		self.head = self.events;
		Ok(())
	}

	/// How many of the oldest `retained` events the seal leaves out: the
	/// tail is the newest of them that fit in `max_bytes` after the head and
	/// the trailer, and at least one. `trailer_len(cut)` is the trailer's
	/// length when the seal leaves out `cut` events; it never shrinks as
	/// `cut` grows. 0 when unbounded, or when the artifact can no longer be
	/// sealed.
	pub(super) fn tail_cut(
		&self,
		retained: &VecDeque<HistoryEvent>,
		trailer_len: impl Fn(u64) -> u64,
	) -> u64 {
		let count = retained.len() as u64;
		let max = self.sink.max_bytes;
		if max == 0 || count == 0 || !matches!(self.state, State::Open | State::Full) {
			return 0;
		}
		// Each tail event takes its JSON, its record and the comma before it,
		// but the artifact's first event has no comma. The closing `]` takes
		// one byte; the trailer's `{` becomes the `,` after it.
		let base = self
			.used()
			.saturating_add(1)
			.saturating_sub(u64::from(self.events == 0));
		let fits =
			|bytes: u64, trailer: u64| base.saturating_add(bytes).saturating_add(trailer) <= max;
		// No cut's trailer is shorter than the trailer of no cut, or longer
		// than the trailer of the whole cut.
		let shortest = trailer_len(0);
		let longest = trailer_len(count);
		// `sums[i]`: the bytes of the newest `i + 1` events.
		let mut sums = Vec::new();
		let mut sure = 0;
		let mut bytes = 0u64;
		for event in retained.iter().rev() {
			bytes = bytes
				.saturating_add(json_len(event))
				.saturating_add(RECORD_BYTES + 1);
			if !fits(bytes, shortest) {
				break;
			}
			sums.push(bytes);
			if fits(bytes, longest) {
				sure = sums.len();
			}
		}
		let mut tail = sums.len();
		while tail > sure && !fits(sums[tail - 1], trailer_len(count - tail as u64)) {
			tail -= 1;
		}
		count - tail.max(1) as u64
	}

	/// Append `retained` (the journal's tail), close the history array, add
	/// `trailer` (the snapshot object without `history`), flush and close
	/// both files. Returns the artifact's event count; a later call returns
	/// it again without writing.
	///
	/// # Errors
	/// The first write error, now or earlier, naming the file it failed on.
	pub(super) fn seal<'a>(
		&mut self,
		retained: impl Iterator<Item = &'a HistoryEvent>,
		trailer: &[u8],
	) -> Result<u64, String> {
		match &self.state {
			State::Sealed(events) => return Ok(*events),
			State::Failed(error) => return Err(error.clone()),
			State::Open | State::Full => {},
		}
		match self.finish(retained, trailer) {
			Ok(()) => {
				self.files = None;
				self.state = State::Sealed(self.events);
				Ok(self.events)
			},
			Err(error) => {
				self.fail(error.clone());
				Err(error)
			},
		}
	}

	fn finish<'a>(
		&mut self,
		retained: impl Iterator<Item = &'a HistoryEvent>,
		trailer: &[u8],
	) -> Result<(), String> {
		for event in retained {
			let json = serde_json::to_vec(event).map_err(artifact_error)?;
			self.write_event(&json, event)?;
		}
		let files = self.open()?;
		let history = &mut files.history;
		history.write_all(b"]").map_err(artifact_error)?;
		match trailer.strip_prefix(b"{") {
			Some(rest) if rest != b"}" => {
				history.write_all(b",").map_err(artifact_error)?;
				history.write_all(rest).map_err(artifact_error)?;
			},
			_ => history.write_all(b"}").map_err(artifact_error)?,
		}
		history.flush().map_err(artifact_error)?;
		files.index.flush().map_err(index_error)?;
		Ok(())
	}

	fn open(&mut self) -> Result<&mut Files, String> {
		if self.files.is_none() {
			let history = File::create(&self.sink.history_path).map_err(artifact_error)?;
			let index = File::create(&self.sink.index_path).map_err(index_error)?;
			let mut history = BufWriter::with_capacity(WRITE_BUFFER, history);
			history.write_all(PREFIX).map_err(artifact_error)?;
			self.offset = PREFIX.len() as u64;
			self.files = Some(Files { history, index: BufWriter::with_capacity(WRITE_BUFFER, index) });
		}
		self
			.files
			.as_mut()
			.ok_or_else(|| artifact_error("not open"))
	}

	fn write_event(&mut self, json: &[u8], event: &HistoryEvent) -> Result<(), String> {
		self.open()?;
		let comma = self.events != 0;
		let offset = self.offset + u64::from(comma);
		let record = Record { offset, len: json.len() as u64, t_ns: event.t_ns, seq: event.seq };
		let files = self.open()?;
		if comma {
			files.history.write_all(b",").map_err(artifact_error)?;
		}
		files.history.write_all(json).map_err(artifact_error)?;
		files
			.index
			.write_all(&record.encode())
			.map_err(index_error)?;
		self.offset = record.end();
		self.events += 1;
		Ok(())
	}

	/// Keep the first write error; the files close.
	fn fail(&mut self, error: String) {
		self.files = None;
		self.state = State::Failed(error);
	}
}
