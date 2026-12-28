//! A run's trace artifact on disk, and its seek index.
//!
//! The artifact is one `ShellTrace` JSON document whose `history` key comes
//! first: `{"history":[e0,e1,...],"v":1,...}`. The journal appends each event
//! it evicts before it lets it go; at seal the retained events follow, then
//! the snapshot's other fields. Past `max_bytes` the journal drops what it
//! evicts (counted under `artifactBytes`) and the retained events still
//! follow at seal: the history is the run's head, then its tail. Index record
//! `i` describes `history[i]` as four little-endian `u64`s: the byte offset of
//! its `{`, its length in bytes, its `t_ns` and its `seq`.

use std::{
	fs::File,
	io::{self, BufWriter, Read, Seek, SeekFrom, Write},
	path::{Path, PathBuf},
};

use super::history::HistoryEvent;

/// The bytes that open the artifact, before its first event.
pub const PREFIX: &[u8] = b"{\"history\":[";
/// Bytes of one index record.
pub const RECORD_BYTES: u64 = 32;
/// Buffer of each writer.
const WRITE_BUFFER: usize = 64 * 1024;
/// Index records read at once.
const RECORD_PAGE: u64 = 1024;
/// Event bytes read at once (one event alone may be longer).
const EVENT_PAGE: u64 = 1024 * 1024;

/// Where a run's journal appends the events it evicts.
#[derive(Clone, Debug)]
pub struct HistorySink {
	/// The trace artifact.
	pub history_path: PathBuf,
	/// Its seek index.
	pub index_path:   PathBuf,
	/// Most bytes of event JSON the artifact takes; 0 is unbounded.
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
	fn encode(self) -> [u8; RECORD_BYTES as usize] {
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

	fn decode(bytes: &[u8; RECORD_BYTES as usize]) -> Self {
		let (words, _) = bytes.as_chunks::<8>();
		let word = |index: usize| u64::from_le_bytes(words[index]);
		Self { offset: word(0), len: word(1), t_ns: word(2), seq: word(3) }
	}

	const fn end(self) -> u64 {
		self.offset.saturating_add(self.len)
	}
}

/// Why an evicted event did not reach the artifact.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Refused {
	/// It would take the artifact's event JSON past its `max_bytes`.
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

/// Appends events to a [`HistorySink`]; opens its files on the first write.
#[derive(Debug)]
pub(super) struct ArtifactWriter {
	sink:        HistorySink,
	files:       Option<Files>,
	/// Bytes written to the artifact.
	offset:      u64,
	/// Events written.
	events:      u64,
	/// Bytes of event JSON written, against `max_bytes`.
	event_bytes: u64,
	state:       State,
}

impl ArtifactWriter {
	pub(super) const fn new(sink: HistorySink) -> Self {
		Self { sink, files: None, offset: 0, events: 0, event_bytes: 0, state: State::Open }
	}

	/// The artifact's limit on event JSON bytes; 0 is unbounded.
	pub(super) const fn max_bytes(&self) -> u64 {
		self.sink.max_bytes
	}

	/// Append one evicted event and its index record.
	pub(super) fn append(&mut self, event: &HistoryEvent) -> Result<(), Refused> {
		match self.state {
			State::Open => {},
			State::Full => return Err(Refused::Full),
			State::Failed(_) | State::Sealed(_) => return Err(Refused::Closed),
		}
		let json = match serde_json::to_vec(event) {
			Ok(json) => json,
			Err(error) => {
				self.fail(&io::Error::other(error));
				return Err(Refused::Failed);
			},
		};
		if self.sink.max_bytes != 0
			&& self.event_bytes.saturating_add(json.len() as u64) > self.sink.max_bytes
		{
			self.state = State::Full;
			return Err(Refused::Full);
		}
		if let Err(error) = self.write_event(&json, event) {
			self.fail(&error);
			return Err(Refused::Failed);
		}
		self.event_bytes = self.event_bytes.saturating_add(json.len() as u64);
		Ok(())
	}

	/// Append `retained` (past `max_bytes` too), close the history array,
	/// add `trailer` (the snapshot object without `history`), flush and
	/// close both files. Returns the artifact's event count; a later call
	/// returns it again without writing.
	///
	/// # Errors
	/// The first write error, now or earlier.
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
				self.fail(&error);
				Err(error.to_string())
			},
		}
	}

	fn finish<'a>(
		&mut self,
		retained: impl Iterator<Item = &'a HistoryEvent>,
		trailer: &[u8],
	) -> io::Result<()> {
		for event in retained {
			let json = serde_json::to_vec(event).map_err(io::Error::other)?;
			self.write_event(&json, event)?;
		}
		let files = self.open()?;
		files.history.write_all(b"]")?;
		match trailer.strip_prefix(b"{") {
			Some(rest) if rest != b"}" => {
				files.history.write_all(b",")?;
				files.history.write_all(rest)?;
			},
			_ => files.history.write_all(b"}")?,
		}
		files.history.flush()?;
		files.index.flush()?;
		Ok(())
	}

	fn open(&mut self) -> io::Result<&mut Files> {
		if self.files.is_none() {
			let mut history =
				BufWriter::with_capacity(WRITE_BUFFER, File::create(&self.sink.history_path)?);
			let index = BufWriter::with_capacity(WRITE_BUFFER, File::create(&self.sink.index_path)?);
			history.write_all(PREFIX)?;
			self.offset = PREFIX.len() as u64;
			self.files = Some(Files { history, index });
		}
		self
			.files
			.as_mut()
			.ok_or_else(|| io::Error::other("trace artifact is not open"))
	}

	fn write_event(&mut self, json: &[u8], event: &HistoryEvent) -> io::Result<()> {
		let comma = self.events != 0;
		self.open()?;
		let offset = self.offset + u64::from(comma);
		let record = Record { offset, len: json.len() as u64, t_ns: event.t_ns, seq: event.seq };
		let files = self.open()?;
		if comma {
			files.history.write_all(b",")?;
		}
		files.history.write_all(json)?;
		files.index.write_all(&record.encode())?;
		self.offset = record.end();
		self.events += 1;
		Ok(())
	}

	fn fail(&mut self, error: &io::Error) {
		self.files = None;
		self.state = State::Failed(format!(
			"trace artifact {} (index {}): {error}",
			self.sink.history_path.display(),
			self.sink.index_path.display()
		));
	}
}

/// A sealed artifact read through its index: the trailer once, events and
/// records one bounded page at a time.
#[derive(Debug)]
pub struct ArtifactReader {
	history:    File,
	index:      File,
	/// Events in the artifact.
	length:     u64,
	/// The byte after the last event's JSON.
	events_end: u64,
	/// The trailer as a JSON object without `history`.
	header:     String,
}

fn invalid(path: &Path, what: impl std::fmt::Display) -> String {
	format!("trace artifact {}: {what}", path.display())
}

fn read_at(mut file: &File, offset: u64, buf: &mut [u8]) -> io::Result<()> {
	file.seek(SeekFrom::Start(offset))?;
	file.read_exact(buf)
}

impl ArtifactReader {
	/// Open a sealed artifact and its index. Reads the index's size and the
	/// artifact's trailer, never its events.
	///
	/// # Errors
	/// Either file is unreadable, the index size is not a multiple of
	/// [`RECORD_BYTES`], a record lies outside the artifact, or the trailer is
	/// not `],` + JSON fields + `}`.
	pub fn open(history_path: &Path, index_path: &Path) -> Result<Self, String> {
		let history = File::open(history_path).map_err(|error| invalid(history_path, error))?;
		let index = File::open(index_path).map_err(|error| invalid(index_path, error))?;
		let index_len = index
			.metadata()
			.map_err(|error| invalid(index_path, error))?
			.len();
		if !index_len.is_multiple_of(RECORD_BYTES) {
			return Err(invalid(
				index_path,
				format!("index is {index_len} bytes, not a multiple of {RECORD_BYTES}"),
			));
		}
		let history_len = history
			.metadata()
			.map_err(|error| invalid(history_path, error))?
			.len();
		let mut prefix = [0; PREFIX.len()];
		if history_len < PREFIX.len() as u64
			|| read_at(&history, 0, &mut prefix).is_err()
			|| prefix != PREFIX
		{
			return Err(invalid(history_path, "does not start with {\"history\":["));
		}
		let length = index_len / RECORD_BYTES;
		let mut reader =
			Self { history, index, length, events_end: PREFIX.len() as u64, header: String::new() };
		if length != 0 {
			let first = reader
				.record(0)
				.map_err(|error| invalid(index_path, error))?;
			let last = reader
				.record(length - 1)
				.map_err(|error| invalid(index_path, error))?;
			if first.offset != PREFIX.len() as u64
				|| last.end() > history_len
				|| last.offset < first.offset
			{
				return Err(invalid(index_path, "an index record lies outside the trace artifact"));
			}
			reader.events_end = last.end();
		}
		let mut trailer = vec![0; (history_len - reader.events_end) as usize];
		read_at(&reader.history, reader.events_end, &mut trailer)
			.map_err(|error| invalid(history_path, error))?;
		let header = match trailer.as_slice() {
			[b']', b'}'] => "{}".to_owned(),
			[b']', b',', fields @ .., b'}'] if !fields.is_empty() => {
				let mut header = Vec::with_capacity(fields.len() + 2);
				header.push(b'{');
				header.extend_from_slice(fields);
				header.push(b'}');
				String::from_utf8(header).map_err(|error| invalid(history_path, error))?
			},
			_ => {
				return Err(invalid(history_path, "the trailer after the last event is not `],...}`"));
			},
		};
		serde_json::from_str::<serde::de::IgnoredAny>(&header)
			.map_err(|error| invalid(history_path, format!("the trailer does not parse: {error}")))?;
		reader.header = header;
		Ok(reader)
	}

	/// Events in the artifact.
	pub const fn len(&self) -> u64 {
		self.length
	}

	/// Whether the artifact holds no events.
	pub const fn is_empty(&self) -> bool {
		self.length == 0
	}

	/// The trailer as a `ShellTrace` JSON object without `history`.
	pub fn header(&self) -> &str {
		&self.header
	}

	/// Index record `index`.
	///
	/// # Errors
	/// `index` is past the end, or the read fails.
	pub fn record(&self, index: u64) -> io::Result<Record> {
		let mut records = self.records(index, 1)?;
		records.pop().ok_or_else(|| {
			io::Error::other(format!("event {index} is past the trace's {}", self.length))
		})
	}

	/// Up to `count` index records from `start`.
	///
	/// # Errors
	/// `start` is past the end, or the read fails.
	pub fn records(&self, start: u64, count: u64) -> io::Result<Vec<Record>> {
		if start >= self.length {
			return Err(io::Error::other(format!(
				"event {start} is past the trace's {} events",
				self.length
			)));
		}
		let count = count.min(self.length - start);
		let mut bytes = vec![0; (count * RECORD_BYTES) as usize];
		read_at(&self.index, start * RECORD_BYTES, &mut bytes)?;
		let (records, _) = bytes.as_chunks::<{ RECORD_BYTES as usize }>();
		Ok(records.iter().map(Record::decode).collect())
	}

	/// Visit events `start..end` in order, reading one bounded page at a
	/// time, until `visit` returns `false`.
	///
	/// # Errors
	/// A read fails, a record lies outside the artifact's events or overlaps
	/// the one before it, or an event does not parse.
	pub fn visit(
		&self,
		start: u64,
		end: u64,
		mut visit: impl FnMut(HistoryEvent) -> bool,
	) -> io::Result<()> {
		let end = end.min(self.length);
		let mut next = start;
		let mut buffer = Vec::new();
		while next < end {
			let records = self.records(next, RECORD_PAGE.min(end - next))?;
			let mut group = 0;
			while group < records.len() {
				let first = records[group];
				let mut stop = group + 1;
				while stop < records.len()
					&& records[stop].end().saturating_sub(first.offset) <= EVENT_PAGE
				{
					stop += 1;
				}
				let mut previous_end = first.offset;
				for record in &records[group..stop] {
					if record.offset < previous_end
						|| record.offset < PREFIX.len() as u64
						|| record.end() > self.events_end
					{
						return Err(io::Error::other(format!(
							"index record at offset {} lies outside the trace's events",
							record.offset
						)));
					}
					previous_end = record.end();
				}
				buffer.resize((previous_end - first.offset) as usize, 0);
				read_at(&self.history, first.offset, &mut buffer)?;
				for record in &records[group..stop] {
					let at = (record.offset - first.offset) as usize;
					let event: HistoryEvent =
						serde_json::from_slice(&buffer[at..at + record.len as usize])
							.map_err(io::Error::other)?;
					if !visit(event) {
						return Ok(());
					}
				}
				group = stop;
			}
			next += records.len() as u64;
		}
		Ok(())
	}
}
