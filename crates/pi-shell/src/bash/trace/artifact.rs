//! A run's trace artifact on disk, and its seek index.
//!
//! The artifact is one `ShellTrace` JSON document whose `history` key comes
//! first: `{"history":[e0,e1,...],"v":1,...}`. The journal appends each event
//! it evicts before it lets it go; at seal the retained events follow, then
//! the snapshot's other fields. Index record `i` describes `history[i]` as
//! four little-endian `u64`s: the byte offset of its `{`, its length in
//! bytes, its `t_ns` and its `seq`.
//!
//! The writer adds one field last to the trailer, `"indexDigest"`: 16 hex
//! digits that digest every index record ([`digest_step`]). A reader that
//! computes another digest from the index it was given knows the index does
//! not describe this artifact, whatever field changed. The trailer is at most
//! [`TRAILER_LIMIT`] bytes, the most a reader takes; a seal whose trailer would
//! be longer fails instead.
//!
//! A nonzero `max_bytes` bounds the artifact and its index together, the
//! trailer included. The head (the events appended while the run goes, with
//! their records and the prefix) takes at most half of it; past that the
//! journal drops what it evicts. At seal the tail is the newest retained
//! events that fit in the rest. When not even the newest event fits after
//! the head and the trailer, the seal first cuts the head's end back to an
//! earlier event, so the newest event fits. The events between head and tail
//! count once under `artifactBytes`. Only when the trailer and the newest
//! event alone are longer than `max_bytes` does the artifact pass it: it then
//! holds no head, the newest event and the trailer.

use std::{
	collections::VecDeque,
	fs::File,
	io::{self, BufWriter, Read, Seek, SeekFrom, Write},
	path::PathBuf,
};

use serde::Serialize;

use super::history::HistoryEvent;

/// The bytes that open the artifact, before its first event.
pub const PREFIX: &[u8] = b"{\"history\":[";
/// Bytes of one index record.
pub const RECORD_BYTES: u64 = 32;
/// Buffer of each writer.
const WRITE_BUFFER: usize = 64 * 1024;
/// Most bytes of the trailer (the trace's fields besides `history`, its
/// index digest included): the most a reader takes.
pub const TRAILER_LIMIT: u64 = 64 * 1024 * 1024;
/// The trailer field that holds the index digest, which the writer adds last.
pub const DIGEST_KEY: &str = "indexDigest";
/// The bytes before the digest's hex digits: the comma, the key and the
/// opening quote.
const DIGEST_OPEN: &[u8] = b",\"indexDigest\":\"";
/// Bytes the digest field adds to the trailer: [`DIGEST_OPEN`], 16 hex
/// digits and the closing quote.
pub const DIGEST_FIELD_BYTES: u64 = DIGEST_OPEN.len() as u64 + 17;
/// The digest of an empty index.
pub const DIGEST_SEED: u64 = 0x6f6d_705f_7472_6163;
/// Index records read at once to digest them again.
const DIGEST_PAGE: u64 = 1024;

/// The digest after one more index record: each of its four words is mixed
/// in through a bijection (murmur3's finalizer), so any one changed word
/// changes the digest.
pub fn digest_step(state: u64, record: &[u8; RECORD_BYTES as usize]) -> u64 {
	let (words, _) = record.as_chunks::<8>();
	words.iter().fold(state, |state, word| {
		let mut mixed = state ^ u64::from_le_bytes(*word);
		mixed ^= mixed >> 33;
		mixed = mixed.wrapping_mul(0xff51_afd7_ed55_8ccd);
		mixed ^= mixed >> 33;
		mixed = mixed.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
		mixed ^ (mixed >> 33)
	})
}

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

/// What a seal leaves out so the artifact stays within its `max_bytes`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct SealPlan {
	/// The oldest retained events the tail leaves out.
	pub cut:  u64,
	/// The head's newest events cut from its end, so the newest event fits.
	pub trim: u64,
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

/// Bytes of `value`'s JSON, counted without keeping them; `u64::MAX` (a
/// value that fits in no cap) when it does not serialize.
pub(super) fn json_len(value: &impl Serialize) -> u64 {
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
	match serde_json::to_writer(&mut count, value) {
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
	/// The digest of the index records written ([`digest_step`]).
	digest: u64,
	state:  State,
}

impl ArtifactWriter {
	pub(super) const fn new(sink: HistorySink) -> Self {
		Self {
			sink,
			files: None,
			offset: 0,
			events: 0,
			head: 0,
			digest: DIGEST_SEED,
			state: State::Open,
		}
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

	/// Write the buffered bytes of both files, so [`Self::seal_plan`] can
	/// read the head's index records. A failure is kept: the seal reports it.
	pub(super) fn flush(&mut self) {
		let Some(files) = self.files.as_mut() else {
			return;
		};
		let flushed = files
			.history
			.flush()
			.map_err(artifact_error)
			.and_then(|()| files.index.flush().map_err(index_error));
		if let Err(error) = flushed {
			self.fail(error);
		}
	}

	/// Index record `index` of the head, read from the index file (flushed by
	/// [`Self::flush`]).
	fn read_record(&self, index: u64) -> io::Result<Record> {
		let mut file = File::open(&self.sink.index_path)?;
		file.seek(SeekFrom::Start(index * RECORD_BYTES))?;
		let mut bytes = [0; RECORD_BYTES as usize];
		file.read_exact(&mut bytes)?;
		Ok(Record::decode(&bytes))
	}

	/// Bytes of the artifact and its index when they hold the head's first
	/// `events` events only.
	fn head_bytes(&self, events: u64) -> io::Result<u64> {
		let end = match events.checked_sub(1) {
			None => PREFIX.len() as u64,
			Some(last) => self.read_record(last)?.end(),
		};
		Ok(end.saturating_add(RECORD_BYTES.saturating_mul(events)))
	}

	/// What the seal leaves out of `retained` (the journal's tail) so the
	/// artifact and its index stay within `max_bytes`: the tail is the newest
	/// retained events that fit after the head and the trailer. When not even
	/// the newest one fits, the head's end is cut back to the latest event
	/// that leaves room for it (`trim`). Only when the trailer and the newest
	/// event alone pass `max_bytes` does the plan pass it, with no head left.
	/// `trailer_len(cut, trim)` is the trailer's length after that plan
	/// (without the digest field); it never shrinks as `cut` grows. Nothing is
	/// left out when unbounded, or when the artifact can no longer be sealed.
	pub(super) fn seal_plan(
		&self,
		retained: &VecDeque<HistoryEvent>,
		trailer_len: impl Fn(u64, u64) -> u64,
	) -> SealPlan {
		let count = retained.len() as u64;
		let max = self.sink.max_bytes;
		if max == 0 || !matches!(self.state, State::Open | State::Full) {
			return SealPlan::default();
		}
		let trailer = |cut: u64, trim: u64| trailer_len(cut, trim).saturating_add(DIGEST_FIELD_BYTES);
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
		let shortest = trailer(0, 0);
		let longest = trailer(count, 0);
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
		while tail > sure && !fits(sums[tail - 1], trailer(count - tail as u64, 0)) {
			tail -= 1;
		}
		let keep = count.min(1);
		if tail as u64 >= keep && (count != 0 || fits(0, shortest)) {
			return SealPlan { cut: count - tail as u64, trim: 0 };
		}
		// Not even the newest event fits after the whole head: keep the head's
		// first `events` events, the most that leave room for it and the
		// trailer. The trailer's counts change with the cut; the longest it can
		// be is that of the whole head cut, plus the digits of `after` (at most
		// 20).
		let newest = retained
			.back()
			.map_or(0, |event| json_len(event).saturating_add(RECORD_BYTES + 1));
		let cut = count - keep;
		let room = trailer(cut, self.head)
			.saturating_add(20)
			.saturating_add(newest)
			.saturating_add(1);
		let fits_head = |events: u64| {
			self
				.head_bytes(events)
				.is_ok_and(|bytes| bytes.saturating_add(room) <= max)
		};
		// The largest `events` in 0..=head that fits; 0 when none does (the
		// one case past the cap).
		let (mut low, mut high) = (0, self.head);
		while low < high {
			let middle = low + (high - low).div_ceil(2);
			if fits_head(middle) {
				low = middle;
			} else {
				high = middle - 1;
			}
		}
		SealPlan { cut, trim: self.head - low }
	}

	/// Cut the head's newest `trim` events from the artifact and the index,
	/// and digest the records left again.
	fn trim_head(&mut self, trim: u64) -> Result<(), String> {
		let keep = self.events.saturating_sub(trim);
		self.flush();
		if let Some(error) = self.error() {
			return Err(error.to_owned());
		}
		let end = match keep.checked_sub(1) {
			None => PREFIX.len() as u64,
			Some(last) => self.read_record(last).map_err(index_error)?.end(),
		};
		let mut digest = DIGEST_SEED;
		let mut index = File::open(&self.sink.index_path).map_err(index_error)?;
		let mut start = 0;
		while start < keep {
			let count = DIGEST_PAGE.min(keep - start);
			let mut bytes = vec![0; (count * RECORD_BYTES) as usize];
			index.read_exact(&mut bytes).map_err(index_error)?;
			let (records, _) = bytes.as_chunks::<{ RECORD_BYTES as usize }>();
			digest = records.iter().fold(digest, digest_step);
			start += count;
		}
		let files = self.open()?;
		let history = files.history.get_mut();
		history.set_len(end).map_err(artifact_error)?;
		history.seek(SeekFrom::Start(end)).map_err(artifact_error)?;
		let index = files.index.get_mut();
		index.set_len(keep * RECORD_BYTES).map_err(index_error)?;
		index
			.seek(SeekFrom::Start(keep * RECORD_BYTES))
			.map_err(index_error)?;
		self.offset = end;
		self.events = keep;
		self.head = keep;
		self.digest = digest;
		Ok(())
	}

	/// Cut `plan.trim` events from the head's end, append `retained` (the
	/// journal's tail, after the plan's cut), close the history array, add
	/// `trailer` (the snapshot object without `history`) and the index
	/// digest, flush and close both files. Returns the artifact's event
	/// count; a later call returns it again without writing.
	///
	/// # Errors
	/// The first write error, now or earlier, naming the file it failed on;
	/// or a trailer longer than [`TRAILER_LIMIT`], which no reader takes.
	pub(super) fn seal<'a>(
		&mut self,
		retained: impl Iterator<Item = &'a HistoryEvent>,
		trailer: &[u8],
		plan: SealPlan,
	) -> Result<u64, String> {
		match &self.state {
			State::Sealed(events) => return Ok(*events),
			State::Failed(error) => return Err(error.clone()),
			State::Open | State::Full => {},
		}
		match self.finish(retained, trailer, plan) {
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
		plan: SealPlan,
	) -> Result<(), String> {
		let trailer_bytes = (trailer.len() as u64).saturating_add(DIGEST_FIELD_BYTES);
		if trailer_bytes > TRAILER_LIMIT {
			return Err(artifact_error(format!(
				"the trailer is {trailer_bytes} bytes, more than the {TRAILER_LIMIT} a reader takes"
			)));
		}
		if plan.trim != 0 {
			self.trim_head(plan.trim)?;
		}
		for event in retained {
			let json = serde_json::to_vec(event).map_err(artifact_error)?;
			self.write_event(&json, event)?;
		}
		let digest = self.digest;
		let files = self.open()?;
		let history = &mut files.history;
		history.write_all(b"]").map_err(artifact_error)?;
		// The trailer's `{` becomes the `,` after the history; its fields
		// follow, then the digest field, which closes the trace.
		if let Some(fields) = trailer
			.strip_prefix(b"{")
			.and_then(|rest| rest.strip_suffix(b"}"))
			.filter(|fields| !fields.is_empty())
		{
			history.write_all(b",").map_err(artifact_error)?;
			history.write_all(fields).map_err(artifact_error)?;
		}
		history.write_all(DIGEST_OPEN).map_err(artifact_error)?;
		write!(history, "{digest:016x}\"}}").map_err(artifact_error)?;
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
		let encoded = record.encode();
		let files = self.open()?;
		if comma {
			files.history.write_all(b",").map_err(artifact_error)?;
		}
		files.history.write_all(json).map_err(artifact_error)?;
		files.index.write_all(&encoded).map_err(index_error)?;
		self.offset = record.end();
		self.events += 1;
		self.digest = digest_step(self.digest, &encoded);
		Ok(())
	}

	/// Keep the first write error; the files close.
	fn fail(&mut self, error: String) {
		self.files = None;
		self.state = State::Failed(error);
	}
}
