//! Reading a run's trace artifact: validating its seek index, and rebuilding
//! an index that is absent or damaged.
//!
//! [`ArtifactSource::open`] takes a sealed artifact and its index as given.
//! The trailer (the history's `]`, then `,"v":` and the trace's other fields)
//! must start where the index says the events end; it is read forward from
//! there, and a second `history` field stops the read at once. Then every
//! index record is checked against the artifact, and their digest against
//! the one the trailer holds (`indexDigest`), so an index that does not
//! describe the artifact, in any field, is refused. It reads no event.
//!
//! [`ArtifactSource::open_or_rebuild`] does the same; when the index is
//! absent, empty or damaged, or the artifact was saved before seek indexes
//! (one `ShellTrace` object, `history` at any key position), one streaming
//! pass over the artifact writes a new index into an unlinked temporary file
//! and collects the trace's other fields. The pass holds a read buffer, one
//! event and those fields, never the history. A trailer that holds a second
//! `history` is the artifact's own damage, which no index repairs, so the
//! reopen refuses it where the trailer read found it instead of reading
//! every event to refuse the same field.

use std::{
	fs::{self, File, OpenOptions},
	io::{self, BufWriter, Read, Seek, SeekFrom, Write},
	ops::Range,
	path::{Path, PathBuf},
	sync::atomic::{AtomicU64, Ordering},
	time::{SystemTime, UNIX_EPOCH},
};

use super::{
	artifact::{DIGEST_KEY, DIGEST_SEED, PREFIX, RECORD_BYTES, Record, TRAILER_LIMIT, digest_step},
	history::HistoryEvent,
};

/// Index records read at once.
const RECORD_PAGE: u64 = 1024;
/// Event bytes read at once (one event alone may be longer).
const EVENT_PAGE: u64 = 1024 * 1024;
/// Artifact bytes read from its end, to check that it closes the trace.
const TRAILER_PAGE: u64 = 16 * 1024;
/// Read buffer of the trailer's forward read.
const TRAILER_BUFFER: usize = 64 * 1024;
/// How the trailer starts: the history's `]`, then the trace's first field,
/// `v`, which the writer always puts first.
const BOUNDARY: &[u8] = b"],\"v\":";
/// Most bytes of the trace's fields besides `history`: the trailer, or the
/// fields a rebuild collects. The writer never writes a longer trailer.
pub const FIELDS_LIMIT: u64 = TRAILER_LIMIT;
/// Most bytes of one event's JSON.
pub const EVENT_LIMIT: u64 = 16 * 1024 * 1024;
/// Most bytes of one field name a rebuild reads.
const KEY_LIMIT: u64 = 64 * 1024;
/// Read buffer of the rebuild's streaming pass.
const STREAM_BUFFER: usize = 1024 * 1024;
/// Write buffer of a rebuilt index.
const INDEX_BUFFER: usize = 64 * 1024;
/// Why an index was rebuilt when the artifact predates seek indexes.
pub const PRE_INDEX: &str = "pre-index artifact";

/// Why a read of a trace artifact or its index failed, told by the error's
/// kind, never by its text: a file name can hold any text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
	/// The system refused the read (an OS error: no such file, no free file
	/// handles, no permission): another read may succeed.
	Unreadable,
	/// The bytes are not a whole trace (a file shorter than its index says,
	/// a malformed field): every read meets the same bytes.
	Damaged,
}

impl Fault {
	/// The fault of `error`: [`Self::Unreadable`] for an error the OS
	/// returned, the fault of a [`ReadError`] it wraps, else
	/// [`Self::Damaged`] (as `UnexpectedEof`, a short read).
	pub fn of(error: &io::Error) -> Self {
		if error.raw_os_error().is_some() {
			return Self::Unreadable;
		}
		error
			.get_ref()
			.and_then(|inner| inner.downcast_ref::<ReadError>())
			.map_or(Self::Damaged, |read| read.fault)
	}
}

/// A failed read of a trace artifact or its index: what failed, and its
/// [`Fault`].
#[derive(Debug)]
pub struct ReadError {
	pub fault:   Fault,
	pub message: String,
}

impl ReadError {
	/// `error`, met while reading, as `message` says.
	pub fn io(error: &io::Error, message: String) -> Self {
		Self { fault: Fault::of(error), message }
	}

	/// The damage `message` names.
	pub const fn damaged(message: String) -> Self {
		Self { fault: Fault::Damaged, message }
	}

	/// The same fault, as `message` says.
	fn with(self, message: String) -> Self {
		Self { message, ..self }
	}
}

impl std::fmt::Display for ReadError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str(&self.message)
	}
}

impl std::error::Error for ReadError {}

impl From<String> for ReadError {
	fn from(message: String) -> Self {
		Self::damaged(message)
	}
}

impl From<&str> for ReadError {
	fn from(message: &str) -> Self {
		Self::damaged(message.to_owned())
	}
}

impl From<io::Error> for ReadError {
	fn from(error: io::Error) -> Self {
		Self::io(&error, error.to_string())
	}
}

/// Why an artifact and its index did not open as given.
#[derive(Debug)]
pub enum OpenError {
	/// The artifact is unreadable, or is not a sealed trace artifact: its
	/// start, or the trailer after its history.
	Artifact(ReadError),
	/// The artifact holds a second `history`: damage a rebuilt index does
	/// not repair, so a reopen refuses it rather than rebuilding.
	Duplicate(String),
	/// The index is unreadable or does not describe the artifact.
	Index(ReadError),
}

impl OpenError {
	/// The error naming the file it is about, with its fault.
	pub fn read_error(self, history_path: &Path, index_path: &Path) -> ReadError {
		match self {
			Self::Artifact(what) => {
				let message = format!("trace artifact {}: {}", history_path.display(), what.message);
				what.with(message)
			},
			Self::Duplicate(what) => {
				ReadError::damaged(format!("trace artifact {}: {what}", history_path.display()))
			},
			Self::Index(what) => {
				let message = format!("trace index {}: {}", index_path.display(), what.message);
				what.with(message)
			},
		}
	}
}

/// A trace artifact read through a seek index: the trace's other fields
/// once, index records and events one bounded page at a time.
#[derive(Debug)]
pub struct ArtifactSource {
	history: File,
	index:   File,
	/// Events in the artifact.
	length:  u64,
	/// Where the events lie: from the first one's `{` to the byte after the
	/// last one.
	events:  Range<u64>,
	/// The trace as a JSON object without `history`.
	header:  String,
	/// Why the index was rebuilt; `None` when the given one was used.
	rebuilt: Option<String>,
	/// "trace artifact <path>": what an error reading an event starts with.
	name:    String,
	/// The largest `t_ns` of each page of index records, taken when the
	/// index was checked or built ([`Self::first_past`]).
	clock:   Clock,
}

/// The largest `t_ns` of each [`RECORD_PAGE`] index records (a page), in a
/// tree of maxima, so the first page from a given one that holds an event
/// past a clock is found in `log2` of the pages, with no read
/// ([`ArtifactSource::first_past`]). At most 32 bytes per page.
#[derive(Debug)]
struct Clock {
	/// Node `i`'s children are `2i` and `2i + 1`, each node the larger of
	/// them; page `p` is leaf `leaves + p`, and a leaf past the last page
	/// is 0. Node 0 is unused.
	tree:   Vec<u64>,
	leaves: usize,
}

impl Clock {
	/// The tree of `pages`, each the largest `t_ns` of its page.
	fn new(pages: &[u64]) -> Self {
		let leaves = pages.len().next_power_of_two();
		let mut tree = vec![0; 2 * leaves];
		tree[leaves..leaves + pages.len()].copy_from_slice(pages);
		for node in (1..leaves).rev() {
			tree[node] = tree[2 * node].max(tree[2 * node + 1]);
		}
		Self { tree, leaves }
	}

	/// The first page at or after `page` that holds an event whose `t_ns`
	/// is past `ns`.
	fn first_past(&self, page: usize, ns: u64) -> Option<usize> {
		if page >= self.leaves {
			return None;
		}
		let mut node = self.leaves + page;
		// Each step moves to the subtree right after every page looked at.
		while self.tree[node] <= ns {
			while node & 1 == 1 {
				node >>= 1;
			}
			if node == 0 {
				return None;
			}
			node += 1;
		}
		while node < self.leaves {
			node = if self.tree[2 * node] > ns {
				2 * node
			} else {
				2 * node + 1
			};
		}
		Some(node - self.leaves)
	}
}

fn read_at(mut file: &File, offset: u64, buf: &mut [u8]) -> io::Result<()> {
	file.seek(SeekFrom::Start(offset))?;
	file.read_exact(buf)
}

/// Up to `count` records of `index` from `start`.
fn read_records(index: &File, start: u64, count: u64) -> io::Result<Vec<Record>> {
	let mut bytes = vec![0; (count * RECORD_BYTES) as usize];
	read_at(index, start * RECORD_BYTES, &mut bytes)?;
	let (records, _) = bytes.as_chunks::<{ RECORD_BYTES as usize }>();
	Ok(records.iter().map(Record::decode).collect())
}

const fn is_space(byte: u8) -> bool {
	matches!(byte, b' ' | b'\t' | b'\n' | b'\r')
}

impl ArtifactSource {
	/// Open a sealed artifact through its index as given. A bounded read
	/// backward from the artifact's end finds the trailer, never below where
	/// the index says the events end (so an empty index never makes it read
	/// the events); then every index record is checked: record 0 starts right
	/// after the prefix, each next one a byte (the comma) after the one before
	/// ends, `seq` never decreases, and the last one ends where the trailer
	/// starts. `t_ns` is not checked: an output callback's clock can read a
	/// little before the engine event the journal took just before it. Reads
	/// no event.
	///
	/// # Errors
	/// [`OpenError::Artifact`] when the artifact is unreadable or its start or
	/// trailer is malformed, [`OpenError::Duplicate`] when its trailer holds a
	/// second `history`; [`OpenError::Index`] when the index is unreadable or
	/// a record does not match the artifact.
	pub fn open(history_path: &Path, index_path: &Path) -> Result<Self, OpenError> {
		let history = File::open(history_path).map_err(|error| OpenError::Artifact(error.into()))?;
		let index = File::open(index_path).map_err(|error| OpenError::Index(error.into()))?;
		Self::validated(history, index).map(|source| source.named(history_path))
	}

	/// As [`Self::open`]; when the index is absent (`None`, or no file),
	/// empty or damaged, or the artifact was saved before seek indexes, one
	/// streaming pass over the artifact rebuilds the index into an unlinked
	/// temporary file ([`Self::rebuilt`] says why). A trailer that holds a
	/// second `history` ends it there instead ([`OpenError::Duplicate`]): no
	/// index describes an artifact with two histories, and the streaming
	/// pass would read every event to refuse the same field.
	///
	/// # Errors
	/// The artifact is unreadable or is not one whole trace; the message
	/// names the damage, and the fault says which.
	pub fn open_or_rebuild(
		history_path: &Path,
		index_path: Option<&Path>,
	) -> Result<Self, ReadError> {
		let artifact = |what: ReadError| {
			let message = format!("trace artifact {}: {}", history_path.display(), what.message);
			what.with(message)
		};
		let reason = match index_path.map(File::open) {
			None => "absent".to_owned(),
			Some(Err(error)) if error.kind() == io::ErrorKind::NotFound => "absent".to_owned(),
			Some(Err(error)) => error.to_string(),
			Some(Ok(index)) => {
				let history = File::open(history_path).map_err(|error| artifact(error.into()))?;
				match Self::validated(history, index) {
					Ok(source) => return Ok(source.named(history_path)),
					Err(OpenError::Duplicate(what)) => return Err(artifact(what.into())),
					Err(OpenError::Index(what) | OpenError::Artifact(what)) => what.message,
				}
			},
		};
		let history = File::open(history_path).map_err(|error| artifact(error.into()))?;
		let rebuilt = rebuild(&history, history_path).map_err(artifact)?;
		Ok(Self {
			history,
			index: rebuilt.index,
			length: rebuilt.length,
			events: rebuilt.events,
			header: rebuilt.header,
			rebuilt: Some(if rebuilt.sealed {
				reason
			} else {
				PRE_INDEX.to_owned()
			}),
			name: String::new(),
			clock: Clock::new(&rebuilt.pages),
		}
		.named(history_path))
	}

	fn named(mut self, history_path: &Path) -> Self {
		self.name = format!("trace artifact {}", history_path.display());
		self
	}

	fn validated(history: File, index: File) -> Result<Self, OpenError> {
		let history_len = history
			.metadata()
			.map_err(|error| OpenError::Artifact(error.into()))?
			.len();
		let first = PREFIX.len() as u64;
		let mut prefix = [0; PREFIX.len()];
		let not_trace = || OpenError::Artifact("does not start with {\"history\":[".into());
		if history_len < first {
			return Err(not_trace());
		}
		read_at(&history, 0, &mut prefix).map_err(|error| {
			OpenError::Artifact(ReadError::io(&error, format!("its start cannot be read: {error}")))
		})?;
		if prefix != PREFIX {
			return Err(not_trace());
		}
		let index_len = index
			.metadata()
			.map_err(|error| OpenError::Index(error.into()))?
			.len();
		if !index_len.is_multiple_of(RECORD_BYTES) {
			return Err(OpenError::Index(
				format!("index is {index_len} bytes, not a multiple of {RECORD_BYTES}").into(),
			));
		}
		let length = index_len / RECORD_BYTES;
		let claimed = match length.checked_sub(1) {
			None => first,
			Some(last) => {
				read_records(&index, last, 1).map_err(|error| OpenError::Index(error.into()))?[0].end()
			},
		};
		let (trailer_at, header, expected) = trailer(&history, history_len, claimed, length)?;
		let (digest, pages) = check_records(&index, length, first, trailer_at)?;
		match expected {
			None => {
				return Err(OpenError::Index(
					format!("the artifact's trailer holds no `{DIGEST_KEY}` to check the index against")
						.into(),
				));
			},
			Some(expected) if expected != digest => {
				return Err(OpenError::Index(
					format!(
						"the index's records digest to {digest:016x}, but the artifact's trailer says \
						 {expected:016x}: the index does not describe this artifact"
					)
					.into(),
				));
			},
			Some(_) => {},
		}
		Ok(Self {
			history,
			index,
			length,
			events: first..trailer_at,
			header,
			rebuilt: None,
			name: String::new(),
			clock: Clock::new(&pages),
		})
	}

	/// Events in the artifact.
	pub const fn len(&self) -> u64 {
		self.length
	}

	/// Whether the artifact holds no events.
	pub const fn is_empty(&self) -> bool {
		self.length == 0
	}

	/// The trace as a `ShellTrace` JSON object without `history`.
	pub fn header(&self) -> &str {
		&self.header
	}

	/// Why the index was rebuilt (`"absent"`, `"empty"`, the damage, or
	/// [`PRE_INDEX`]); `None` when the given index was used.
	pub fn rebuilt(&self) -> Option<&str> {
		self.rebuilt.as_deref()
	}

	/// Index record `index`.
	///
	/// # Errors
	/// `index` is past the end, or the read fails.
	pub fn record(&self, index: u64) -> io::Result<Record> {
		let mut records = self.records(index, 1)?;
		records.pop().ok_or_else(|| {
			io::Error::other(format!("event {index} is past the trace's {} events", self.length))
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
		read_records(&self.index, start, count.min(self.length - start))
	}

	/// The first event at or after `start` whose `t_ns` is past `ns`, else
	/// [`Self::len`]: what a walk from `start` that stops at the first such
	/// event finds, though `t_ns` may go back a little ([`Self::open`]). It
	/// reads at most two pages of index records: the rest of `start`'s page
	/// when that page holds an event past `ns`, and the first later page
	/// that does; it passes every page between them unread ([`Clock`]).
	///
	/// # Errors
	/// A read fails.
	pub fn first_past(&self, start: u64, ns: u64) -> io::Result<u64> {
		let mut at = start.min(self.length);
		while at < self.length {
			let page = at / RECORD_PAGE;
			let Some(found) = self.clock.first_past(page as usize, ns) else {
				break;
			};
			if found as u64 != page {
				at = found as u64 * RECORD_PAGE;
			}
			let end = ((at / RECORD_PAGE + 1) * RECORD_PAGE).min(self.length);
			let records = read_records(&self.index, at, end - at)?;
			if let Some(past) = records.iter().position(|record| record.t_ns > ns) {
				return Ok(at + past as u64);
			}
			at = end;
		}
		Ok(self.length)
	}

	/// Visit events `start..end` in order, each with its index record,
	/// reading one bounded page at a time, until `visit` returns `false`.
	///
	/// # Errors
	/// A read fails, a record lies outside the artifact's events or overlaps
	/// the one before it, or an event does not parse.
	pub fn visit(
		&self,
		start: u64,
		end_at: u64,
		mut visit: impl FnMut(HistoryEvent, Record) -> bool,
	) -> io::Result<()> {
		let end_at = end_at.min(self.length);
		let mut next = start;
		let mut buffer = Vec::new();
		while next < end_at {
			let records = self.records(next, RECORD_PAGE.min(end_at - next))?;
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
				for &record in &records[group..stop] {
					if record.offset < previous_end
						|| record.offset < self.events.start
						|| record.end() > self.events.end
					{
						return Err(io::Error::other(format!(
							"{}: index record at offset {} lies outside the trace's events",
							self.name, record.offset
						)));
					}
					previous_end = record.end();
				}
				buffer.resize((previous_end - first.offset) as usize, 0);
				read_at(&self.history, first.offset, &mut buffer).map_err(|error| {
					io::Error::other(ReadError::io(&error, format!("{}: {error}", self.name)))
				})?;
				for record in &records[group..stop] {
					let at = (record.offset - first.offset) as usize;
					let event: HistoryEvent = serde_json::from_slice(
						&buffer[at..at + record.len as usize],
					)
					.map_err(|error| {
						io::Error::other(format!(
							"{}: the event at byte {} does not parse: {error}",
							self.name, record.offset
						))
					})?;
					if !visit(event, *record) {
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

/// Read the trailer forward from `claimed` (where the index's events end,
/// or the prefix's end for an empty index) and return where it starts, the
/// trace's other fields as one JSON object and the index digest it holds.
/// First a bounded read of the artifact's end checks that it closes the
/// trace; then the bytes at `claimed` must start a trailer, so an empty or
/// wrong index never makes it read the events. A second `history` field
/// stops the read where it starts, as [`OpenError::Duplicate`]: a rebuilt
/// index does not repair an artifact that holds two histories.
fn trailer(
	history: &File,
	history_len: u64,
	claimed: u64,
	records: u64,
) -> Result<(u64, String, Option<u64>), OpenError> {
	let mismatch = || {
		OpenError::Index(
			match records.checked_sub(1) {
				None => "empty".to_owned(),
				Some(last) => {
					format!("record {last} ends at byte {claimed}, where the trailer does not start")
				},
			}
			.into(),
		)
	};
	let damaged = |what: ReadError| {
		let message = format!("the trailer {}", what.message);
		OpenError::Artifact(what.with(message))
	};
	if claimed > history_len {
		return Err(mismatch());
	}
	let end_start = history_len.saturating_sub(TRAILER_PAGE);
	let mut end = vec![0; (history_len - end_start) as usize];
	read_at(history, end_start, &mut end).map_err(|error| OpenError::Artifact(error.into()))?;
	if end.iter().rev().find(|&&byte| !is_space(byte)) != Some(&b'}') {
		return Err(damaged("does not end with `}`".into()));
	}
	let mut start = [0; BOUNDARY.len()];
	if claimed + BOUNDARY.len() as u64 > history_len {
		return Err(mismatch());
	}
	read_at(history, claimed, &mut start).map_err(|error| OpenError::Artifact(error.into()))?;
	if start != BOUNDARY {
		return Err(mismatch());
	}
	// `],"v":...}` becomes `{"v":...}`: the trailer's own `],` is not a field.
	let mut stream = Stream::at(history, claimed + 2, TRAILER_BUFFER).map_err(damaged)?;
	let mut header = vec![b'{'];
	let mut key = Vec::new();
	let mut digest = None;
	loop {
		stream.skip_space().map_err(damaged)?;
		let at = stream.position();
		let found = stream.peek().map_err(damaged)?;
		if found != Some(b'"') {
			return Err(damaged(unexpected(found, at, "a field name").into()));
		}
		key.clear();
		stream
			.value(&mut key, KEY_LIMIT, "a field name")
			.map_err(damaged)?;
		let name: String = serde_json::from_slice(&key).map_err(|error| {
			damaged(format!("has a field name at byte {at} that does not parse: {error}").into())
		})?;
		stream.skip_space().map_err(damaged)?;
		stream.expect(b':', "`:`").map_err(damaged)?;
		stream.skip_space().map_err(damaged)?;
		if name == "history" {
			return Err(OpenError::Duplicate(format!(
				"the trailer holds a second history at byte {at}"
			)));
		}
		if header.len() > 1 {
			header.push(b',');
		}
		header.extend_from_slice(&key);
		header.push(b':');
		let value_at = header.len();
		let room = FIELDS_LIMIT.saturating_sub(header.len() as u64);
		stream
			.value(&mut header, room, "its value")
			.map_err(|what| {
				let message = format!("holds {}; at most {FIELDS_LIMIT} bytes are read", what.message);
				damaged(what.with(message))
			})?;
		if name == DIGEST_KEY {
			digest = serde_json::from_slice::<String>(&header[value_at..])
				.ok()
				.filter(|hex| hex.len() == 16)
				.and_then(|hex| u64::from_str_radix(&hex, 16).ok());
			if digest.is_none() {
				return Err(damaged(
					format!("holds a `{DIGEST_KEY}` at byte {at} that is not 16 hex digits").into(),
				));
			}
		}
		stream.skip_space().map_err(damaged)?;
		let at = stream.position();
		match stream.next().map_err(damaged)? {
			Some(b',') => {},
			Some(b'}') => break,
			found => return Err(damaged(unexpected(found, at, "`,` or `}` after a field").into())),
		}
	}
	stream.skip_space().map_err(damaged)?;
	if stream.peek().map_err(damaged)?.is_some() {
		return Err(damaged(
			format!("holds bytes past the trace's end, from byte {}", stream.position()).into(),
		));
	}
	header.push(b'}');
	let header = String::from_utf8(header)
		.map_err(|error| damaged(format!("is not UTF-8: {error}").into()))?;
	serde_json::from_str::<serde::de::IgnoredAny>(&header)
		.map_err(|error| damaged(format!("does not parse: {error}").into()))?;
	Ok((claimed, header, digest))
}

/// Check every index record against the artifact: record 0 starts at
/// `first`, each next one a byte (the comma) after the one before ends,
/// `seq` never decreases (`t_ns` may), and the last one ends at
/// `trailer_at`. Returns the records' digest and the largest `t_ns` of
/// each [`RECORD_PAGE`] of them ([`Clock`]).
fn check_records(
	index: &File,
	length: u64,
	first: u64,
	trailer_at: u64,
) -> Result<(u64, Vec<u64>), OpenError> {
	let mut previous: Option<Record> = None;
	let mut digest = DIGEST_SEED;
	let mut pages = Vec::with_capacity(length.div_ceil(RECORD_PAGE) as usize);
	let mut start = 0;
	while start < length {
		let count = RECORD_PAGE.min(length - start);
		let records =
			read_records(index, start, count).map_err(|error| OpenError::Index(error.into()))?;
		pages.push(records.iter().map(|record| record.t_ns).max().unwrap_or(0));
		for (offset, record) in records.into_iter().enumerate() {
			let at = start + offset as u64;
			let damage = if record.len < 2 || record.len > EVENT_LIMIT {
				Some(format!("record {at} is {} bytes long, not an event's length", record.len))
			} else {
				match previous {
					None if record.offset != first => {
						Some(format!("record 0 starts at byte {}, not {first}", record.offset))
					},
					Some(before) if record.offset != before.end().saturating_add(1) => Some(format!(
						"record {at} starts at byte {}, not one byte after record {} ends at byte {}",
						record.offset,
						at - 1,
						before.end()
					)),
					Some(before) if record.seq < before.seq => Some(format!(
						"record {at} has seq {}, less than record {}'s {}",
						record.seq,
						at - 1,
						before.seq
					)),
					_ => None,
				}
			};
			if let Some(damage) = damage {
				return Err(OpenError::Index(damage.into()));
			}
			digest = digest_step(digest, &record.encode());
			previous = Some(record);
		}
		start += count;
	}
	if let Some(last) = previous
		&& last.end() != trailer_at
	{
		return Err(OpenError::Index(
			format!(
				"record {} ends at byte {}, but the trailer starts at byte {trailer_at}",
				length - 1,
				last.end()
			)
			.into(),
		));
	}
	Ok((digest, pages))
}

/// An index a streaming pass built.
struct Rebuilt {
	/// The unlinked temporary file holding it.
	index:  File,
	length: u64,
	events: Range<u64>,
	/// The largest `t_ns` of each [`RECORD_PAGE`] records it wrote.
	pages:  Vec<u64>,
	/// The trace's other fields, as one JSON object.
	header: String,
	/// The artifact has the sealed layout: `history` first, right after
	/// `{`, and `v` next.
	sealed: bool,
}

/// What a byte where `wanted` belongs says about the artifact.
fn unexpected(found: Option<u8>, at: u64, wanted: &str) -> String {
	match found {
		Some(byte) => format!("holds byte {byte:#04x} at byte {at}, where {wanted} belongs"),
		None => format!("ends at byte {at}, before {wanted}"),
	}
}

/// The artifact read front to back through one buffer, at a known offset.
struct Stream<'f> {
	file:   &'f File,
	buffer: Vec<u8>,
	/// File offset of `buffer[0]`.
	base:   u64,
	/// The next byte in `buffer`.
	at:     usize,
	/// Bytes of `buffer` read.
	filled: usize,
}

impl<'f> Stream<'f> {
	fn new(file: &'f File) -> Result<Self, ReadError> {
		Self::at(file, 0, STREAM_BUFFER)
	}

	/// The artifact from byte `offset`, read `buffer` bytes at a time.
	fn at(file: &'f File, offset: u64, buffer: usize) -> Result<Self, ReadError> {
		let mut rewind = file;
		rewind.seek(SeekFrom::Start(offset))?;
		Ok(Self { file, buffer: vec![0; buffer], base: offset, at: 0, filled: 0 })
	}

	const fn position(&self) -> u64 {
		self.base + self.at as u64
	}

	fn peek(&mut self) -> Result<Option<u8>, ReadError> {
		if self.at == self.filled {
			self.base += self.filled as u64;
			self.at = 0;
			let mut file = self.file;
			self.filled = loop {
				match file.read(&mut self.buffer) {
					Ok(read) => break read,
					Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
					Err(error) => return Err(error.into()),
				}
			};
		}
		Ok((self.at < self.filled).then(|| self.buffer[self.at]))
	}

	fn next(&mut self) -> Result<Option<u8>, ReadError> {
		let byte = self.peek()?;
		if byte.is_some() {
			self.at += 1;
		}
		Ok(byte)
	}

	fn skip_space(&mut self) -> Result<(), ReadError> {
		while let Some(byte) = self.peek()? {
			if !is_space(byte) {
				break;
			}
			self.at += 1;
		}
		Ok(())
	}

	fn expect(&mut self, want: u8, wanted: &str) -> Result<(), ReadError> {
		let at = self.position();
		match self.next()? {
			Some(byte) if byte == want => Ok(()),
			found => Err(unexpected(found, at, wanted).into()),
		}
	}

	/// Copy one JSON value, its first byte next, to `out`: an object or an
	/// array whole, a string, or a scalar. serde validates what it copied;
	/// this only finds where the value ends.
	fn value(&mut self, out: &mut Vec<u8>, limit: u64, what: &str) -> Result<(), ReadError> {
		let start = self.position();
		let first = out.len();
		let mut depth: u32 = 0;
		let mut string = false;
		let mut escaped = false;
		loop {
			let at = self.position();
			let Some(byte) = self.peek()? else {
				return if depth == 0 && !string && out.len() > first {
					Ok(())
				} else {
					Err(format!("ends at byte {at}, inside {what} that starts at byte {start}").into())
				};
			};
			if string {
				if escaped {
					escaped = false;
				} else if byte == b'\\' {
					escaped = true;
				} else if byte == b'"' {
					string = false;
				}
			} else if depth == 0
				&& out.len() > first
				&& (matches!(byte, b',' | b'}' | b']') || is_space(byte))
			{
				// The end of a scalar.
				return Ok(());
			} else {
				match byte {
					b'"' => string = true,
					b'{' | b'[' => depth += 1,
					b'}' | b']' => {
						depth = depth
							.checked_sub(1)
							.ok_or_else(|| unexpected(Some(byte), at, what))?;
					},
					_ => {},
				}
			}
			out.push(byte);
			self.at += 1;
			if (out.len() - first) as u64 > limit {
				return Err(format!("{what} at byte {start} is longer than {limit} bytes").into());
			}
			if depth == 0 && !string && matches!(byte, b'}' | b']' | b'"') {
				return Ok(());
			}
		}
	}
}

/// Rebuild the index of the artifact `history` by one streaming pass: each
/// event of its `history` array (at any key position) gets a record in an
/// unlinked temporary file; the other fields make the header.
fn rebuild(history: &File, near: &Path) -> Result<Rebuilt, ReadError> {
	let index = unlinked_temp(near)
		.map_err(|error| ReadError::io(&error, format!("cannot make a temporary index: {error}")))?;
	let mut writer = BufWriter::with_capacity(INDEX_BUFFER, index);
	let mut stream = Stream::new(history)?;
	let mut header = vec![b'{'];
	let mut key = Vec::new();
	// The history's key position, its event count and where its events lie.
	let mut found: Option<(usize, (u64, Range<u64>))> = None;
	// The largest `t_ns` of each page of the events' records.
	let mut pages = Vec::new();
	let mut array_at = 0;
	let mut v_next = false;
	let mut keys = 0;
	stream.skip_space()?;
	stream.expect(b'{', "the trace's `{`")?;
	stream.skip_space()?;
	if stream.peek()? == Some(b'}') {
		return Err("holds no history".into());
	}
	loop {
		stream.skip_space()?;
		let at = stream.position();
		if stream.peek()? != Some(b'"') {
			return Err(unexpected(stream.peek()?, at, "a field name").into());
		}
		key.clear();
		stream.value(&mut key, KEY_LIMIT, "a field name")?;
		let name: String = serde_json::from_slice(&key)
			.map_err(|error| format!("the field name at byte {at} does not parse: {error}"))?;
		stream.skip_space()?;
		stream.expect(b':', "`:`")?;
		stream.skip_space()?;
		if name == "history" {
			if found.is_some() {
				return Err(format!("holds a second history at byte {at}").into());
			}
			array_at = stream.position();
			found = Some((keys, events(&mut stream, &mut writer, &mut pages)?));
		} else {
			if let Some((history_key, ..)) = found
				&& history_key + 1 == keys
			{
				v_next = name == "v";
			}
			if header.len() > 1 {
				header.push(b',');
			}
			header.extend_from_slice(&key);
			header.push(b':');
			let room = FIELDS_LIMIT.saturating_sub(header.len() as u64);
			stream.value(&mut header, room, "the trace's other fields")?;
		}
		keys += 1;
		stream.skip_space()?;
		let at = stream.position();
		match stream.next()? {
			Some(b',') => {},
			Some(b'}') => break,
			found => return Err(unexpected(found, at, "`,` or `}` after a field").into()),
		}
	}
	stream.skip_space()?;
	if stream.peek()?.is_some() {
		return Err(
			format!("holds bytes past the trace's end, from byte {}", stream.position()).into(),
		);
	}
	let Some((history_key, (length, events))) = found else {
		return Err("holds no history".into());
	};
	header.push(b'}');
	let header =
		String::from_utf8(header).map_err(|error| format!("its fields are not UTF-8: {error}"))?;
	serde_json::from_str::<serde::de::IgnoredAny>(&header)
		.map_err(|error| format!("its fields besides history do not parse: {error}"))?;
	writer.flush().map_err(|error| {
		ReadError::io(&error, format!("cannot write the temporary index: {error}"))
	})?;
	let index = writer.into_inner().map_err(|error| {
		ReadError::io(error.error(), format!("cannot write the temporary index: {}", error.error()))
	})?;
	let sealed = history_key == 0 && array_at + 1 == PREFIX.len() as u64 && v_next;
	Ok(Rebuilt { index, length, events, header, sealed, pages })
}

/// Read the history array (its `[` next): a record for each event, written
/// to `writer`, and the largest `t_ns` of each [`RECORD_PAGE`] of them
/// added to `pages`. Returns the event count and where the events lie.
fn events(
	stream: &mut Stream<'_>,
	writer: &mut BufWriter<File>,
	pages: &mut Vec<u64>,
) -> Result<(u64, Range<u64>), ReadError> {
	stream.expect(b'[', "the history's `[`")?;
	let mut events = stream.position()..stream.position();
	let mut length: u64 = 0;
	let mut event = Vec::new();
	stream.skip_space()?;
	if stream.peek()? == Some(b']') {
		stream.at += 1;
		return Ok((0, events));
	}
	loop {
		stream.skip_space()?;
		let offset = stream.position();
		event.clear();
		stream.value(&mut event, EVENT_LIMIT, "an event")?;
		let parsed: HistoryEvent = serde_json::from_slice(&event).map_err(|error| {
			format!("event {length} at byte {offset} is not a trace event: {error}")
		})?;
		let record = Record { offset, len: event.len() as u64, t_ns: parsed.t_ns, seq: parsed.seq };
		writer.write_all(&record.encode()).map_err(|error| {
			ReadError::io(&error, format!("cannot write the temporary index: {error}"))
		})?;
		if length.is_multiple_of(RECORD_PAGE) {
			pages.push(record.t_ns);
		} else if let Some(page) = pages.last_mut() {
			*page = (*page).max(record.t_ns);
		}
		if length == 0 {
			events.start = offset;
		}
		events.end = record.end();
		length += 1;
		stream.skip_space()?;
		let at = stream.position();
		match stream.next()? {
			Some(b',') => {},
			Some(b']') => return Ok((length, events)),
			found => return Err(unexpected(found, at, "`,` or `]` after an event").into()),
		}
	}
}

/// A new file that no other process can open: created in the temporary
/// directory (else beside `near`) and unlinked at once.
fn unlinked_temp(near: &Path) -> io::Result<File> {
	static NEXT: AtomicU64 = AtomicU64::new(0);
	let nanos = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |elapsed| elapsed.subsec_nanos());
	let mut last = io::Error::other("no directory for a temporary index");
	let beside = near.parent().map(Path::to_path_buf);
	for dir in [Some(std::env::temp_dir()), beside].into_iter().flatten() {
		for _ in 0..8 {
			let path: PathBuf = dir.join(format!(
				".omp-trace-index-{}-{}-{nanos}",
				std::process::id(),
				NEXT.fetch_add(1, Ordering::Relaxed)
			));
			match OpenOptions::new()
				.read(true)
				.write(true)
				.create_new(true)
				.open(&path)
			{
				Ok(file) => {
					fs::remove_file(&path)?;
					return Ok(file);
				},
				Err(error) if error.kind() == io::ErrorKind::AlreadyExists => last = error,
				Err(error) => {
					last = error;
					break;
				},
			}
		}
	}
	Err(last)
}

#[cfg(test)]
mod clock_tests {
	use super::Clock;

	/// What [`Clock::first_past`] must answer: a walk over the pages.
	fn walked(pages: &[u64], page: usize, ns: u64) -> Option<usize> {
		(page..pages.len()).find(|&p| pages[p] > ns)
	}

	#[test]
	fn the_tree_answers_as_a_walk_over_the_pages() {
		let shapes: [&[u64]; 6] =
			[&[], &[0], &[7], &[1, 2, 3, 4, 5], &[9, 1, 1, 8, 2, 2, 2, 10, 3], &[5, 5, 0, 5, 0, 0, 6]];
		for pages in shapes {
			let clock = Clock::new(pages);
			for page in 0..=pages.len() + 2 {
				for ns in 0..=11 {
					assert_eq!(
						clock.first_past(page, ns),
						walked(pages, page, ns),
						"pages {pages:?}, from page {page}, past {ns}"
					);
				}
			}
		}
	}

	#[test]
	fn a_large_tree_answers_as_a_walk() {
		let pages: Vec<u64> = (0..3000_u64).map(|p| (p * 7919) % 1000).collect();
		let clock = Clock::new(&pages);
		for page in (0..3000).step_by(37) {
			for ns in [0, 499, 990, 998, 999, u64::MAX] {
				assert_eq!(clock.first_past(page, ns), walked(&pages, page, ns));
			}
		}
	}
}

#[cfg(test)]
mod fault_tests {
	use std::{fs, io, path::PathBuf};

	use super::{ArtifactSource, Fault, OpenError, ReadError};

	/// A new empty directory for one test.
	fn scratch(name: &str) -> PathBuf {
		let dir = std::env::temp_dir().join(format!("omp-fault-{name}-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).expect("scratch directory");
		dir
	}

	#[test]
	fn the_kind_decides_never_the_text() {
		assert_eq!(Fault::of(&io::Error::from_raw_os_error(24)), Fault::Unreadable);
		assert_eq!(
			Fault::of(&io::Error::from(io::ErrorKind::UnexpectedEof)),
			Fault::Damaged,
			"a short read is damage"
		);
		assert_eq!(
			Fault::of(&io::Error::other("inbox (os error 2).json: the trailer does not end")),
			Fault::Damaged,
			"OS-error text in a message is not an OS error"
		);
		let refused = io::Error::from_raw_os_error(13);
		let wrapped =
			io::Error::other(ReadError::io(&refused, format!("trace artifact x: {refused}")));
		assert_eq!(Fault::of(&wrapped), Fault::Unreadable, "a wrapped read error keeps its fault");
		let damaged = io::Error::other(ReadError::damaged("(os error 13)".into()));
		assert_eq!(Fault::of(&damaged), Fault::Damaged);
	}

	#[test]
	fn a_truncated_trailer_under_an_os_error_name_is_damaged() {
		let dir = scratch("truncated");
		let history = dir.join("inbox (os error 2).json");
		let index = dir.join("inbox (os error 2).idx");
		fs::write(&history, br#"{"history":[{"seq":1,"#).expect("artifact");
		fs::write(&index, b"").expect("index");
		match ArtifactSource::open(&history, &index) {
			Err(error @ OpenError::Artifact(_)) => {
				let error = error.read_error(&history, &index);
				assert!(error.message.contains("(os error 2)"), "{}", error.message);
				assert_eq!(error.fault, Fault::Damaged, "{}", error.message);
			},
			other => panic!("expected artifact damage, got {other:?}"),
		}
		let error = ArtifactSource::open_or_rebuild(&history, Some(&index))
			.expect_err("a truncated artifact does not rebuild");
		assert!(error.message.contains("(os error 2)"), "{}", error.message);
		assert_eq!(error.fault, Fault::Damaged, "{}", error.message);
		fs::remove_dir_all(&dir).expect("cleanup");
	}

	#[test]
	fn a_missing_artifact_is_unreadable() {
		let dir = scratch("missing");
		let history = dir.join("gone.json");
		let index = dir.join("gone.idx");
		fs::write(&index, b"").expect("index");
		match ArtifactSource::open(&history, &index) {
			Err(error @ OpenError::Artifact(_)) => {
				assert_eq!(error.read_error(&history, &index).fault, Fault::Unreadable);
			},
			other => panic!("expected an unreadable artifact, got {other:?}"),
		}
		let error = ArtifactSource::open_or_rebuild(&history, None)
			.expect_err("a missing artifact does not open");
		assert_eq!(error.fault, Fault::Unreadable, "{}", error.message);
		fs::remove_dir_all(&dir).expect("cleanup");
	}
}
