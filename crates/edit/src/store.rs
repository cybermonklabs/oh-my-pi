//! Session-scoped snapshots, clipboard registers, and no-op loop state.

use std::{
	collections::{BTreeSet, HashMap, VecDeque},
	path::Path,
	sync::{Arc, Weak},
};

use parking_lot::Mutex;
use xxhash_rust::{xxh32::Xxh32, xxh64::xxh64};

use crate::{engine::Location, scan};

/// A file's version in grep's terms ([`omp_xfs::grep::FileVersion`]), from
/// its metadata.
#[cfg(unix)]
fn file_version(meta: &std::fs::Metadata) -> omp_xfs::grep::FileVersion {
	use std::os::unix::fs::MetadataExt;
	let nanos = |secs: i64, nsec: i64| secs.saturating_mul(1_000_000_000).saturating_add(nsec);
	omp_xfs::grep::FileVersion {
		stamp: omp_xfs::fs::Stamp {
			dev:   meta.dev(),
			ino:   meta.ino(),
			mtime: nanos(meta.mtime(), meta.mtime_nsec()),
			ctime: nanos(meta.ctime(), meta.ctime_nsec()),
		},
		size:  meta.size(),
	}
}

/// `version` when it can tell two reads of `file` apart, as grep's can
/// (omp-xfs's `version_of`): it names a real inode and ctime, and `file`'s
/// filesystem keeps fine local timestamps. `None` otherwise, so grep compares
/// rows instead of trusting them.
#[cfg(unix)]
fn trusted_version(
	file: &std::fs::File,
	version: omp_xfs::grep::FileVersion,
) -> Option<omp_xfs::grep::FileVersion> {
	(version.is_distinct() && omp_vfs::dir_handle::host::stable_stamps_of(file, &version.stamp))
		.then_some(version)
}

/// Retained path count before LRU eviction.
pub const DEFAULT_MAX_PATHS: usize = 256;
/// Full-file versions retained per path.
pub const DEFAULT_MAX_VERSIONS_PER_PATH: usize = 4;
/// Tags remembered per path past version eviction, so an edit under one gets
/// the stale-tag reply instead of the unknown-tag one. Evicting the path
/// forgets them with its versions.
const MAX_ISSUED_TAGS_PER_PATH: usize = 64;
/// Ceiling on one store's retained snapshot allocations, in estimated bytes.
///
/// Hash-map buckets, allocator rounding, and caller-held snapshots are
/// outside this budget. It is paid per live store, and one process holds
/// many: an omp session can hold one for its own prompt mentions, one for its
/// tools and one for each advisor, and a lead and each of its subagents hold
/// their own. Past it the least recently used paths are evicted, and the tag
/// of each evicted version joins the store's dropped tags: an edit that a
/// dropped tag touches is refused until a re-read
/// ([`Provenance::Dropped`]).
pub const DEFAULT_MAX_TOTAL_BYTES: usize = 16 * 1024 * 1024;
/// Files larger than this are never snapshotted from disk: they get a tag
/// (up to [`MAX_TAGGED_FILE_BYTES`]) but no retained text.
pub const MAX_SNAPSHOT_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// Files larger than this get no tag at all: hashing them on every read
/// costs more than anchored edits on them are worth.
pub const MAX_TAGGED_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Consecutive identical no-ops before the guard escalates.
pub const NOOP_HARD_LIMIT: u32 = 3;
/// Displayed-line ranges kept, across all evicted versions, so a version
/// recorded again after eviction regains what the session displayed of it.
const MAX_RETIRED_RANGES: usize = 64 * 1024;
/// Words of the set of dropped tags, one bit for each of the 65,536 tags:
/// 8 KiB a store, allocated at the first eviction.
const DROPPED_TAG_WORDS: usize = (u16::MAX as usize + 1) / 64;
/// Added plus removed lines past which a version change stops aligning the two
/// texts to carry seen lines (a formatter pass, a wholesale rewrite); only the
/// unchanged leading lines, and trailing ones when the line count holds, carry.
/// Bounds the diff to `O(lines × CARRY_MAX_EDITS)`.
const CARRY_MAX_EDITS: usize = 1024;

/// One full-file version observed at a point in time.
///
/// Its displayed lines are private: outside this module a check reads them
/// only through [`EditStore::provenance`]. Neither a field read nor a pattern
/// compiles there:
///
/// ```compile_fail
/// fn shown(snapshot: &omp_edit::store::Snapshot) -> bool {
/// 	snapshot.seen_lines.is_some()
/// }
/// ```
///
/// ```compile_fail
/// fn shown(snapshot: omp_edit::store::Snapshot) -> bool {
/// 	let omp_edit::store::Snapshot { seen_lines, .. } = snapshot;
/// 	seen_lines.is_some()
/// }
/// ```
///
/// The same shapes compile for a public field:
///
/// ```
/// fn tagged(snapshot: omp_edit::store::Snapshot) -> bool {
/// 	let omp_edit::store::Snapshot { hash, .. } = &snapshot;
/// 	!hash.is_empty() && !snapshot.hash.is_empty()
/// }
/// ```
#[derive(Debug, Clone)]
pub struct Snapshot {
	/// Canonical location this version belongs to.
	pub path:   Location,
	/// Full LF-normalized, BOM-stripped text.
	pub text:   Arc<str>,
	/// Four-character content tag.
	pub hash:   String,
	/// Lines displayed from this version, when provenance was recorded. Shared
	/// so lookups hand out snapshots without copying a set that holds one entry
	/// per displayed line. Private: a check reads them through
	/// [`EditStore::provenance`], which also answers for versions that went.
	seen_lines: Option<Arc<BTreeSet<u32>>>,
}

/// What a store can say of the reads behind a text or a tag at a path:
/// [`EditStore::provenance`]'s answer.
///
/// Every check that reads what a read displayed, or decides which file or
/// which version a tag belongs to, takes this one answer: which lines an edit
/// may anchor on, which lines a new version keeps from its parent, a reveal,
/// a read's rows, the wrong-file check, and a missing path's rebind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Provenance {
	/// A retained version: the one with exactly the text, or the newest with
	/// the tag. Its displayed lines: `None` when no provenance was recorded
	/// (an edit may anchor anywhere), an empty set for content the session
	/// wrote, else the lines displayed.
	Known(Option<Arc<BTreeSet<u32>>>),
	/// Not known, and a version under the tag was evicted. Which version, and
	/// so which file and lines, the tag was issued for is lost: every edit,
	/// append, rebind or reveal it touches is refused until a re-read.
	Dropped,
	/// Not known, and no version under the tag was evicted: as after a
	/// restart, which lines were displayed is unknown.
	Unknown,
}

/// What [`EditStore::provenance`] classifies.
#[derive(Debug, Clone, Copy)]
pub enum Subject<'a> {
	/// A text at a path; known when a retained version holds exactly it.
	Text(&'a Location, &'a str),
	/// A tag at a path; known when a retained version there holds it.
	Tag(&'a Location, &'a str),
	/// A tag at no path in particular, for a rebind that must know every file
	/// the tag was issued for: never known, dropped once any version under it
	/// was evicted.
	TagAnywhere(&'a str),
}

/// Clipboard registers threaded through one patch application.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Clipboard {
	/// Latest anonymous cut.
	pub lines:             Option<Vec<String>>,
	/// Named registers, retained between batches.
	pub named:             Option<HashMap<String, Vec<String>>>,
	/// Anonymous cuts not yet consumed.
	pub pending_anon_cuts: Option<Vec<String>>,
}

impl Clipboard {
	/// Start a batch with named registers only.
	pub fn start_batch(source: &Self) -> Self {
		Self { named: source.named.clone(), ..Self::default() }
	}

	/// Make a transactional deep copy.
	pub fn fork(&self) -> Self {
		self.clone()
	}

	/// Merge named registers from a completed transaction.
	pub fn commit_from(&mut self, fork: &Self) {
		let Some(named) = &fork.named else { return };
		self.named.get_or_insert_default().extend(named.clone());
	}
}

/// Compute the four-hex uppercase hashline content tag.
///
/// Hashes the text with trailing spaces, tabs, and CRs stripped from every
/// line. Unchanged runs between stripped spans are fed straight from `text`, so
/// no normalized copy is built.
pub fn file_hash(text: &str) -> String {
	let bytes = text.as_bytes();
	let mut hasher = Xxh32::new(0);
	let mut run_start = 0;
	let mut line_start = 0;
	for segment in text.split_inclusive('\n') {
		let line = segment.strip_suffix('\n').unwrap_or(segment);
		let kept = line.trim_end_matches([' ', '\t', '\r']).len();
		if kept < line.len() {
			hasher.update(&bytes[run_start..line_start + kept]);
			run_start = line_start + line.len();
		}
		line_start += segment.len();
	}
	hasher.update(&bytes[run_start..]);
	format!("{:04X}", hasher.digest() & 0xffff)
}

/// Compute a stable 64-bit key for raw patch input.
pub fn payload_hash(text: &str) -> u64 {
	xxh64(text.as_bytes(), 0)
}

/// Parse displayed boundary line numbers from a hashline-formatted body.
pub fn seen_lines_from_body(body: &str) -> Vec<u32> {
	let mut seen = Vec::new();
	for row in body.split('\n') {
		let row = row.strip_prefix([' ', '*']).unwrap_or(row);
		let Some((first, rest)) = scan::digits(row) else {
			continue;
		};
		let (last, rest) = if let Some(tail) = rest.strip_prefix('-') {
			let Some((last, rest)) = scan::digits(tail) else {
				continue;
			};
			(Some(last), rest)
		} else {
			(None, rest)
		};
		if rest.starts_with(':') {
			seen.extend(first.parse::<u32>().ok());
			seen.extend(last.and_then(|value| value.parse::<u32>().ok()));
		}
	}
	seen
}

#[derive(Clone)]
struct StoredSnapshot {
	snapshot: Snapshot,
	/// Lines carried from the version this one replaced, held back while the
	/// version is unrestricted (no seen set, or an empty one): folding them in
	/// would restrict it. They join the seen set once it holds a line.
	carried:  Vec<u32>,
}

impl StoredSnapshot {
	fn retained_bytes(&self) -> usize {
		let snapshot = &self.snapshot;
		let text_bytes =
			(snapshot.text.len() + 2 * size_of::<usize>()).next_multiple_of(size_of::<usize>());
		let seen_bytes = snapshot.seen_lines.as_ref().map_or(0, |lines| {
			// BTreeSet does not expose its nodes. Half-full u32 leaves (56 B, 5 of
			// 11 keys) cost about 11 B per key and internal nodes at most 6 B
			// more, so 20 B per line is an upper bound; sorted inserts
			// pack nodes and overcount up to 4×, which only evicts
			// sooner.
			2 * size_of::<usize>()
				+ size_of::<BTreeSet<u32>>()
				+ lines.len() * (size_of::<u32>() + 2 * size_of::<usize>())
		});
		snapshot.path.capacity()
			+ snapshot.hash.capacity()
			+ text_bytes
			+ seen_bytes
			+ self.carried.capacity() * size_of::<u32>()
	}
}

#[derive(Clone)]
struct PathHistory {
	versions: Vec<StoredSnapshot>,
	/// Tags issued for this path, oldest first; at most
	/// [`MAX_ISSUED_TAGS_PER_PATH`], outside the byte budget.
	issued:   Vec<u16>,
	touched:  u64,
}

impl PathHistory {
	fn retained_bytes(&self, path_bytes: usize) -> usize {
		path_bytes
			+ self.versions.capacity() * size_of::<StoredSnapshot>()
			+ self
				.versions
				.iter()
				.map(StoredSnapshot::retained_bytes)
				.sum::<usize>()
	}

	fn note_issued(&mut self, tags: impl IntoIterator<Item = u16>) {
		for tag in tags {
			self.issued.retain(|&issued| issued != tag);
			if self.issued.len() >= MAX_ISSUED_TAGS_PER_PATH {
				self.issued.remove(0);
			}
			self.issued.push(tag);
		}
	}
}

/// The 16 bits a four-hex tag names; `None` for an untagged header's empty tag.
fn tag_bits(hash: &str) -> Option<u16> {
	u16::from_str_radix(hash, 16).ok()
}

/// Provenance of an evicted version: what the session displayed of one exact
/// text, kept after its text is dropped. Recording that text again (a re-read
/// after eviction) restores the lines instead of starting from the new
/// display alone, which would narrow what earlier reads showed.
#[derive(Clone)]
struct RetiredProvenance {
	path:      Location,
	/// 64-bit hash of the full text; the 16-bit tag is too weak to key on.
	text_hash: u64,
	/// Displayed lines as inclusive ranges.
	seen:      Vec<(u32, u32)>,
}

#[derive(Clone)]
struct StoreState {
	histories:       HashMap<Location, PathHistory>,
	retired:         VecDeque<RetiredProvenance>,
	retired_ranges:  usize,
	/// One bit a tag: set when a version under the tag is evicted (by the
	/// byte ceiling, the path limit, the per-path version limit, or a move
	/// that leaves it no slot), and only [`EditStore::clear`] or the store's
	/// end empties it. Empty until the first eviction, then
	/// [`DROPPED_TAG_WORDS`] words. Read by [`classify`] alone.
	dropped_tags:    Vec<u64>,
	clipboard:       Clipboard,
	noop:            HashMap<Location, (u64, u32)>,
	clock:           u64,
	max_paths:       usize,
	max_versions:    usize,
	max_total_bytes: usize,
	retained_bytes:  usize,
	/// Set by [`EditStore::close`]: the owner released the store, so every
	/// later write is dropped.
	closed:          bool,
}

impl Default for StoreState {
	fn default() -> Self {
		Self {
			histories:       HashMap::new(),
			retired:         VecDeque::new(),
			retired_ranges:  0,
			dropped_tags:    Vec::new(),
			clipboard:       Clipboard::default(),
			noop:            HashMap::new(),
			clock:           0,
			max_paths:       DEFAULT_MAX_PATHS,
			max_versions:    DEFAULT_MAX_VERSIONS_PER_PATH,
			max_total_bytes: DEFAULT_MAX_TOTAL_BYTES,
			retained_bytes:  0,
			closed:          false,
		}
	}
}

/// Thread-safe state shared for the lifetime of an edit session.
#[derive(Default, Clone)]
pub struct EditStore {
	inner: Arc<Mutex<StoreState>>,
}

/// A handle on an [`EditStore`] that does not keep it alive: a count of the
/// live stores holds these, so it never extends a store's life.
#[derive(Clone)]
pub struct WeakEditStore(Weak<Mutex<StoreState>>);

impl WeakEditStore {
	/// Whether the store is still alive (some [`EditStore`] handle holds it).
	pub fn is_live(&self) -> bool {
		self.0.strong_count() > 0
	}

	/// The store's [`EditStore::retained_bytes`], or `None` once it was
	/// dropped.
	pub fn retained_bytes(&self) -> Option<usize> {
		self.0.upgrade().map(|inner| inner.lock().retained_bytes)
	}
}

impl EditStore {
	/// Construct a store with production retention limits.
	pub fn new() -> Self {
		Self::default()
	}

	/// Construct a store with explicit limits.
	pub fn with_limits(max_paths: usize, max_versions: usize, max_total_bytes: usize) -> Self {
		let state = StoreState { max_paths, max_versions, max_total_bytes, ..StoreState::default() };
		Self { inner: Arc::new(Mutex::new(state)) }
	}

	/// Independent copy of the current state (snapshot texts are shared, not
	/// copied). A dry-run staging pass works against a fork: staging records
	/// reveals, reply provenance, and clipboard registers, and none of that may
	/// outlive a probe — a consumed unseen-lines reveal would let the real
	/// apply through.
	pub fn fork(&self) -> Self {
		Self { inner: Arc::new(Mutex::new(self.inner.lock().clone())) }
	}

	/// A handle that does not keep this store alive.
	pub fn downgrade(&self) -> WeakEditStore {
		WeakEditStore(Arc::downgrade(&self.inner))
	}

	/// Record normalized text under a canonical path and return its tag. A
	/// closed store records nothing but still returns the tag.
	///
	/// Content that differs from the path's current version is a change made
	/// outside the edit tool (formatter, build step, another writer): the lines
	/// the current version displayed keep counting as displayed where they keep
	/// their number and content.
	pub fn record(&self, path: &Location, text: &str, seen_lines: Option<&[u32]>) -> String {
		self.record_version(path, text, seen_lines, None)
	}

	/// Record `after`, which an edit wrote over `before`, and return its tag.
	/// Lines displayed from `before` keep counting as displayed where they keep
	/// their number and content, and restrict the new version the edit's
	/// response rows then join. With no retained version of `before` (or an
	/// unrestricted one) the edit could anchor anywhere, so every such line
	/// carries, unless a version under its tag was evicted
	/// ([`Provenance::Dropped`]): then none carries.
	pub fn record_edit(&self, path: &Location, before: &str, after: &str) -> String {
		self.record_version(path, after, None, Some(before))
	}

	/// `parent` names the text `text` was derived from; `None` takes the
	/// path's current version.
	fn record_version(
		&self,
		path: &Location,
		text: &str,
		seen_lines: Option<&[u32]>,
		parent: Option<&str>,
	) -> String {
		let hash = file_hash(text);
		// Diffed outside the lock: the version change may span a large file.
		let carried = self.carried_from_parent(path, text, parent);
		let mut state = self.inner.lock();
		if state.closed {
			return hash;
		}
		state.clock = state.clock.wrapping_add(1);
		let touched = state.clock;
		let max_versions = state.max_versions;
		let restored = take_retired(&mut state, path, text);
		let mut previous_bytes = 0;
		let mut evicted = Vec::new();
		let entry = state.histories.entry(path.to_owned());
		let path_bytes = entry.key().capacity();
		let history = entry
			.and_modify(|history| previous_bytes = history.retained_bytes(path_bytes))
			.or_insert_with(|| PathHistory { versions: Vec::new(), issued: Vec::new(), touched });
		history.touched = touched;
		history.note_issued(tag_bits(&hash));
		let stored = if let Some(index) = history
			.versions
			.iter()
			.position(|version| version.snapshot.hash == hash && &*version.snapshot.text == text)
		{
			let snapshot = history.versions.remove(index);
			history.versions.insert(0, snapshot);
			history.versions.first_mut()
		} else if max_versions > 0 {
			history.versions.insert(0, StoredSnapshot {
				snapshot: Snapshot {
					path:       path.to_owned(),
					text:       Arc::from(text),
					hash:       hash.clone(),
					seen_lines: None,
				},
				carried:  Vec::new(),
			});
			// The versions past the limit go, and their tags with them.
			let kept = max_versions.min(history.versions.len());
			evicted.extend(
				history
					.versions
					.drain(kept..)
					.map(|version| version.snapshot.hash),
			);
			history.versions.first_mut()
		} else {
			None
		};
		if let Some(stored) = stored {
			merge_seen(stored, restored.as_deref());
			merge_seen(stored, seen_lines);
			if parent.is_some() && !carried.is_empty() {
				merge_seen(stored, Some(&carried));
			} else {
				carry_into(stored, carried);
			}
		}
		let current_bytes = history.retained_bytes(path_bytes);
		state.retained_bytes = state.retained_bytes - previous_bytes + current_bytes;
		drop_tags(&mut state, evicted.iter().map(String::as_str));
		evict(&mut state);
		hash
	}

	/// Lines of the parent version (`parent`, else the current version) that
	/// `text` keeps at the same number with the same content, filtered by what
	/// the parent displayed ([`Provenance`]).
	fn carried_from_parent(&self, path: &Location, text: &str, parent: Option<&str>) -> Vec<u32> {
		let (head, parent_provenance) = {
			let state = self.inner.lock();
			// A closed store keeps nothing: skip the diff.
			if state.closed {
				return Vec::new();
			}
			match parent {
				Some(before) => (None, provenance(&state, Subject::Text(path, before))),
				None => match state
					.histories
					.get(path)
					.and_then(|history| history.versions.first())
				{
					Some(version) => {
						let head = version.snapshot.text.clone();
						let found = provenance(&state, Subject::Text(path, &head));
						(Some(head), found)
					},
					None => return Vec::new(),
				},
			}
		};
		let Some(parent) = parent.or(head.as_deref()) else {
			return Vec::new();
		};
		if parent == text {
			return Vec::new();
		}
		match parent_provenance {
			Provenance::Known(seen) => carried_seen_lines(parent, text, seen.as_deref()),
			// Only an edit's parent can be dropped (the current version is
			// retained). None of its lines carries, and line 0, which no edit
			// anchors, keeps the new version restricted until rows join it.
			Provenance::Dropped => vec![0],
			Provenance::Unknown => carried_seen_lines(parent, text, None),
		}
	}

	/// Read, normalize, and record a file if it is readable and at most 4 MiB.
	///
	/// A larger file (up to [`MAX_TAGGED_FILE_BYTES`]) only gets its tag: no
	/// text or provenance is retained, so an edit under that tag applies while
	/// the live file still hashes to it, with no stale-tag recovery and no
	/// seen-line check beyond the display column cap. A closed store returns
	/// `None` without reading the file.
	pub fn record_file(&self, absolute: &Path, seen_lines: Option<&[u32]>) -> Option<String> {
		self
			.record_file_versioned(absolute, seen_lines)
			.map(|(tag, _)| tag)
	}

	/// [`Self::record_file`], also returning the file as the read left it:
	/// its version from the open file after the read, so a write during the
	/// read shows in it. The version is `None` where it cannot tell two reads
	/// apart, as grep's is: off Unix, on a filesystem without fine local
	/// timestamps, or when it reports no inode or ctime. A closed store returns
	/// `None` without reading the file.
	pub fn record_file_versioned(
		&self,
		absolute: &Path,
		seen_lines: Option<&[u32]>,
	) -> Option<(String, Option<omp_xfs::grep::FileVersion>)> {
		use std::io::Read;
		if self.inner.lock().closed {
			return None;
		}
		let mut file = std::fs::File::open(absolute).ok()?;
		let size = file.metadata().ok()?.len();
		if size > MAX_TAGGED_FILE_BYTES {
			return None;
		}
		// Sized up front as `std::fs::read_to_string` does: a growing buffer
		// copies a large file several times over.
		let mut raw = String::with_capacity(size as usize + 1);
		file.read_to_string(&mut raw).ok()?;
		#[cfg(unix)]
		let version = file
			.metadata()
			.ok()
			.and_then(|meta| trusted_version(&file, file_version(&meta)));
		// No file identity off Unix: grep compares rows instead of trusting them.
		#[cfg(not(unix))]
		let version = None;
		let (_, without_bom) = crate::text::strip_bom(&raw);
		let normalized = crate::text::normalize_to_lf(without_bom);
		if raw.len() as u64 > MAX_SNAPSHOT_FILE_BYTES {
			return Some((file_hash(&normalized), version));
		}
		let key = Location::Disk(crate::path_policy::canonical_key(absolute));
		Some((self.record(&key, &normalized, seen_lines), version))
	}

	/// Union displayed lines into the most recent version matching a tag. A
	/// read's rows that arrive after its own version was evicted join nothing:
	/// the tag is dropped, and an edit under it waits for a re-read.
	pub fn record_seen_lines(&self, path: &Location, hash: &str, lines: &[u32]) {
		self.merge_seen_into(Subject::Tag(path, hash), lines);
	}

	/// Union revealed lines into the retained version of exactly `text` at
	/// `path` (the version a reveal showed them from), so the edit the reveal
	/// answers goes through when it is sent again.
	pub fn record_seen_lines_of(&self, path: &Location, text: &str, lines: &[u32]) {
		self.merge_seen_into(Subject::Text(path, text), lines);
	}

	/// Union `lines` into the retained version [`classify`] finds for
	/// `subject`; nothing when it finds none.
	fn merge_seen_into(&self, subject: Subject<'_>, lines: &[u32]) {
		let (Subject::Text(path, _) | Subject::Tag(path, _)) = subject else {
			return;
		};
		let mut state = self.inner.lock();
		if state.closed {
			return;
		}
		touch(&mut state, path);
		let Found::Retained(_, index) = classify(&state, subject) else {
			return;
		};
		let Some(version) = state
			.histories
			.get_mut(path)
			.and_then(|history| history.versions.get_mut(index))
		else {
			return;
		};
		let previous_bytes = version.retained_bytes();
		merge_seen(version, Some(lines));
		let current_bytes = version.retained_bytes();
		state.retained_bytes = state.retained_bytes - previous_bytes + current_bytes;
		evict(&mut state);
	}

	/// What the session's reads displayed of `subject` ([`Provenance`]): the
	/// one route by which a check reads displayed lines or learns whether a
	/// tag's version went. Refreshes path recency like [`Self::by_content`].
	pub fn provenance(&self, subject: Subject<'_>) -> Provenance {
		let mut state = self.inner.lock();
		if let Subject::Text(path, _) | Subject::Tag(path, _) = subject {
			touch(&mut state, path);
		}
		provenance(&state, subject)
	}

	/// Return the current version and refresh path recency.
	pub fn head(&self, path: &Location) -> Option<Snapshot> {
		let mut state = self.inner.lock();
		touch(&mut state, path);
		state
			.histories
			.get(path)?
			.versions
			.first()
			.map(|v| v.snapshot.clone())
	}

	/// Return the current version's tag and refresh path recency.
	pub fn head_hash(&self, path: &Location) -> Option<String> {
		let mut state = self.inner.lock();
		touch(&mut state, path);
		state
			.histories
			.get(path)?
			.versions
			.first()
			.map(|v| v.snapshot.hash.clone())
	}

	/// Every retained snapshot for a path, newest first.
	pub fn versions(&self, path: &Location) -> Vec<Snapshot> {
		let mut state = self.inner.lock();
		touch(&mut state, path);
		state.histories.get(path).map_or_default(|history| {
			history
				.versions
				.iter()
				.map(|version| version.snapshot.clone())
				.collect()
		})
	}

	/// Return the most recent version matching a tag and refresh path recency.
	pub fn by_hash(&self, path: &Location, hash: &str) -> Option<Snapshot> {
		let mut state = self.inner.lock();
		touch(&mut state, path);
		state
			.histories
			.get(path)?
			.versions
			.iter()
			.find(|v| v.snapshot.hash == hash)
			.map(|v| v.snapshot.clone())
	}

	/// Whether a version matching a tag is retained; refreshes path recency
	/// like [`Self::by_hash`].
	pub fn has_hash(&self, path: &Location, hash: &str) -> bool {
		let mut state = self.inner.lock();
		touch(&mut state, path);
		state
			.histories
			.get(path)
			.is_some_and(|history| history.versions.iter().any(|v| v.snapshot.hash == hash))
	}

	/// Whether this session issued a tag for the path, even if the version it
	/// names has since been evicted; refreshes path recency like
	/// [`Self::has_hash`]. Use it only to choose a rejection's wording: an
	/// evicted version has no seen lines to check an edit against.
	pub fn issued_hash(&self, path: &Location, hash: &str) -> bool {
		let mut state = self.inner.lock();
		touch(&mut state, path);
		state
			.histories
			.get(path)
			.is_some_and(|history| tag_bits(hash).is_some_and(|tag| history.issued.contains(&tag)))
	}

	/// Return the version with exactly equal text and refresh path recency.
	pub fn by_content(&self, path: &Location, text: &str) -> Option<Snapshot> {
		let mut state = self.inner.lock();
		touch(&mut state, path);
		state
			.histories
			.get(path)?
			.versions
			.iter()
			.find(|v| &*v.snapshot.text == text)
			.map(|v| v.snapshot.clone())
	}

	/// Location of every retained version matching a tag (one entry per
	/// version).
	pub fn paths_with_hash(&self, hash: &str) -> Vec<Location> {
		let state = self.inner.lock();
		state
			.histories
			.values()
			.flat_map(|h| h.versions.iter())
			.filter(|v| v.snapshot.hash == hash)
			.map(|v| v.snapshot.path.clone())
			.collect()
	}

	/// Estimated bytes the store's snapshots retain, with the displayed lines
	/// recorded on them: the figure its byte ceiling bounds. The displayed-line
	/// ranges kept for evicted snapshots are outside it.
	pub fn retained_bytes(&self) -> usize {
		self.inner.lock().retained_bytes
	}

	/// Remove one path's history.
	pub fn invalidate(&self, path: &Location) {
		let mut state = self.inner.lock();
		if let Some((path, history)) = state.histories.remove_entry(path) {
			state.retained_bytes -= history.retained_bytes(path.capacity());
		}
		let mut dropped = 0;
		state.retired.retain(|retired| {
			let keep = &retired.path != path;
			if !keep {
				dropped += retired.seen.len();
			}
			keep
		});
		state.retired_ranges -= dropped;
	}

	/// Move source history and provenance to a destination path.
	pub fn relocate(&self, from: &Location, to: &Location) {
		let mut state = self.inner.lock();
		state.clock = state.clock.wrapping_add(1);
		let touched = state.clock;
		let max_versions = state.max_versions;
		let Some((source_path, mut source)) = state.histories.remove_entry(from) else {
			return;
		};
		state.retained_bytes -= source.retained_bytes(source_path.capacity());
		for version in &mut source.versions {
			version.snapshot.path.clone_from(to);
		}
		let mut merged = source.versions;
		let issued = if let Some((destination_path, destination)) = state.histories.remove_entry(to) {
			state.retained_bytes -= destination.retained_bytes(destination_path.capacity());
			merged.extend(destination.versions);
			destination.issued
		} else {
			Vec::new()
		};
		// A version the move leaves no slot for, or another text under a tag
		// the merged history already holds, goes, and its tag is dropped.
		let mut evicted = Vec::new();
		let mut kept_texts: HashMap<String, Arc<str>> = HashMap::new();
		merged.retain(|version| {
			let snapshot = &version.snapshot;
			match kept_texts.get(&snapshot.hash) {
				None => {
					kept_texts.insert(snapshot.hash.clone(), snapshot.text.clone());
					true
				},
				Some(kept) => {
					if *kept != snapshot.text {
						evicted.push(snapshot.hash.clone());
					}
					false
				},
			}
		});
		let kept = max_versions.min(merged.len());
		evicted.extend(merged.drain(kept..).map(|version| version.snapshot.hash));
		drop_tags(&mut state, evicted.iter().map(String::as_str));
		// `extend` can leave room for both histories; keep only the slots a path
		// may use.
		merged.shrink_to(max_versions);
		let mut history = PathHistory { versions: merged, issued, touched };
		history.note_issued(source.issued);
		let path = to.to_owned();
		state.retained_bytes += history.retained_bytes(path.capacity());
		state.histories.insert(path, history);
		evict(&mut state);
	}

	/// Remove all snapshots, clipboard state, and no-op counters. A closed
	/// store stays closed.
	pub fn clear(&self) {
		let mut state = self.inner.lock();
		*state = StoreState { closed: state.closed, ..StoreState::default() };
	}

	/// Remove everything, as [`Self::clear`] does, and drop every later write:
	/// the owner released the store, and a call still in flight that records
	/// afterwards would otherwise keep its snapshot until the store is dropped.
	pub fn close(&self) {
		*self.inner.lock() = StoreState { closed: true, ..StoreState::default() };
	}

	/// Start a clipboard batch with persisted named registers.
	pub fn start_clipboard_batch(&self) -> Clipboard {
		Clipboard::start_batch(&self.inner.lock().clipboard)
	}

	/// Publish named registers from a batch fork.
	pub fn commit_clipboard(&self, fork: &Clipboard) {
		let mut state = self.inner.lock();
		if !state.closed {
			state.clipboard.commit_from(fork);
		}
	}

	/// The consecutive count and escalation state [`Self::record_noop`] would
	/// return, without recording anything.
	pub fn peek_noop(&self, path: &Location, payload: u64) -> (u32, bool) {
		let count = self
			.inner
			.lock()
			.noop
			.get(path)
			.filter(|(hash, _)| *hash == payload)
			.map_or(1, |(_, count)| count + 1);
		(count, count >= NOOP_HARD_LIMIT)
	}

	/// Record an identical no-op and return its consecutive count and escalation
	/// state.
	pub fn record_noop(&self, path: &Location, payload: u64) -> (u32, bool) {
		let mut state = self.inner.lock();
		let count = state
			.noop
			.get(path)
			.filter(|(hash, _)| *hash == payload)
			.map_or(1, |(_, count)| count + 1);
		if !state.closed {
			state.noop.insert(path.to_owned(), (payload, count));
		}
		(count, count >= NOOP_HARD_LIMIT)
	}

	/// Clear one path's no-op counter.
	pub fn reset_noop(&self, path: &Location) {
		self.inner.lock().noop.remove(path);
	}
}

/// Union displayed lines into a version; held-back carried lines join once the
/// set restricts anchors.
///
/// An empty set is authored content (a `write`): the model knows every line,
/// so a later partial display of the same content must not narrow it to the
/// rows that display showed.
fn merge_seen(stored: &mut StoredSnapshot, lines: Option<&[u32]>) {
	let Some(lines) = lines else { return };
	if stored
		.snapshot
		.seen_lines
		.as_ref()
		.is_some_and(|seen| seen.is_empty())
	{
		return;
	}
	// Copies the set only while a lookup still holds the previous version.
	let seen = Arc::make_mut(stored.snapshot.seen_lines.get_or_insert_default());
	seen.extend(lines.iter().copied());
	if !seen.is_empty() {
		seen.extend(std::mem::take(&mut stored.carried));
	}
}

/// Credit a version with lines carried from the version it replaced: into a
/// restricted seen set directly, held back on a version with no provenance
/// yet, dropped on authored content (an empty set), which stays unrestricted.
fn carry_into(stored: &mut StoredSnapshot, carried: Vec<u32>) {
	if carried.is_empty() {
		return;
	}
	match stored.snapshot.seen_lines.as_mut() {
		Some(seen) if !seen.is_empty() => Arc::make_mut(seen).extend(carried),
		Some(_) => {},
		None => {
			stored.carried.extend(carried);
			stored.carried.sort_unstable();
			stored.carried.dedup();
		},
	}
}

/// Parent lines that keep both their number and content in `child`: every
/// unchanged run the change did not shift (the leading run, plus runs below
/// line-neutral hunks), filtered by `seen`. A missing or empty `seen` is an
/// unrestricted parent, whose every such line carries. Shifted lines never
/// carry: their old numbers name other content.
fn carried_seen_lines(parent: &str, child: &str, seen: Option<&BTreeSet<u32>>) -> Vec<u32> {
	let seen = seen.filter(|seen| !seen.is_empty());
	let old_lines: Vec<&str> = parent.split('\n').collect();
	let new_lines: Vec<&str> = child.split('\n').collect();
	let (old_ids, new_ids) = omp_diff::intern(&old_lines, &new_lines);
	let mut unshifted = Vec::new();
	if let Some(runs) = omp_diff::myers_diff_within(&old_ids, &new_ids, CARRY_MAX_EDITS) {
		let (mut old_line, mut new_line) = (1_u32, 1_u32);
		for run in runs {
			if run.added {
				new_line += run.count;
			} else if run.removed {
				old_line += run.count;
			} else {
				if old_line == new_line {
					unshifted.push(old_line..old_line + run.count);
				}
				old_line += run.count;
				new_line += run.count;
			}
		}
	} else {
		let prefix = old_ids
			.iter()
			.zip(&new_ids)
			.take_while(|(old, new)| old == new)
			.count() as u32;
		unshifted.push(1..prefix + 1);
		if old_ids.len() == new_ids.len() {
			let len = old_ids.len() as u32;
			let suffix = old_ids
				.iter()
				.rev()
				.zip(new_ids.iter().rev())
				.take_while(|(old, new)| old == new)
				.count() as u32;
			unshifted.push(len - suffix + 1..len + 1);
		}
	}
	let mut carried = Vec::new();
	for range in unshifted {
		match seen {
			Some(seen) => carried.extend(seen.range(range)),
			None => carried.extend(range),
		}
	}
	carried
}

fn touch(state: &mut StoreState, path: &Location) {
	if state.histories.contains_key(path) {
		state.clock = state.clock.wrapping_add(1);
		state
			.histories
			.get_mut(path)
			.expect("checked above")
			.touched = state.clock;
	}
}

fn evict(state: &mut StoreState) {
	while state.histories.len() > state.max_paths || state.retained_bytes > state.max_total_bytes {
		let Some(oldest) = state
			.histories
			.iter()
			.min_by_key(|(_, history)| history.touched)
			.map(|(path, _)| path.clone())
		else {
			break;
		};
		if let Some((path, history)) = state.histories.remove_entry(&oldest) {
			state.retained_bytes -= history.retained_bytes(path.capacity());
			retire(state, &path, &history);
		}
	}
}

/// Keep what the session displayed of each version of an evicted history,
/// for a later record of exactly its text, and drop each version's tag.
fn retire(state: &mut StoreState, path: &Location, history: &PathHistory) {
	drop_tags(
		state,
		history
			.versions
			.iter()
			.map(|version| version.snapshot.hash.as_str()),
	);
	for version in &history.versions {
		let Some(seen) = version
			.snapshot
			.seen_lines
			.as_ref()
			.filter(|seen| !seen.is_empty())
		else {
			continue;
		};
		let mut ranges: Vec<(u32, u32)> = Vec::new();
		for &line in seen.iter() {
			match ranges.last_mut() {
				Some((_, end)) if *end + 1 == line => *end = line,
				_ => ranges.push((line, line)),
			}
		}
		if ranges.len() > MAX_RETIRED_RANGES {
			continue;
		}
		state.retired_ranges += ranges.len();
		state.retired.push_back(RetiredProvenance {
			path:      path.to_owned(),
			text_hash: xxh64(version.snapshot.text.as_bytes(), 0),
			seen:      ranges,
		});
	}
	while state.retired_ranges > MAX_RETIRED_RANGES {
		let Some(oldest) = state.retired.pop_front() else {
			break;
		};
		state.retired_ranges -= oldest.seen.len();
	}
}

/// Displayed lines an evicted version of exactly `text` at `path` kept, taken
/// out of the retired list.
fn take_retired(state: &mut StoreState, path: &Location, text: &str) -> Option<Vec<u32>> {
	if !state.retired.iter().any(|retired| &retired.path == path) {
		return None;
	}
	let text_hash = xxh64(text.as_bytes(), 0);
	let index = state
		.retired
		.iter()
		.position(|retired| &retired.path == path && retired.text_hash == text_hash)?;
	let retired = state.retired.remove(index)?;
	state.retired_ranges -= retired.seen.len();
	Some(
		retired
			.seen
			.into_iter()
			.flat_map(|(start, end)| start..=end)
			.collect(),
	)
}

/// Note the tags of evicted versions in the dropped set.
fn drop_tags<'a>(state: &mut StoreState, hashes: impl IntoIterator<Item = &'a str>) {
	for tag in hashes.into_iter().filter_map(tag_bits) {
		if state.dropped_tags.is_empty() {
			state.dropped_tags = vec![0; DROPPED_TAG_WORDS];
		}
		state.dropped_tags[usize::from(tag) / 64] |= 1 << (tag % 64);
	}
}

/// Where [`classify`] found a subject.
enum Found<'a> {
	/// The retained version at this index of the path's history.
	Retained(&'a Location, usize),
	/// No retained version, and a version under the tag was evicted.
	Dropped,
	/// No retained version, and no version under the tag was evicted.
	Unknown,
}

/// The classifier behind [`Provenance`]: the retained version of a text (the
/// one with exactly that text) or of a tag (the newest under it) at a path;
/// else [`Found::Dropped`] when the tag is in the dropped set, else
/// [`Found::Unknown`]. It alone reads the dropped set, and it alone matches
/// a version to a text or a tag for a check.
fn classify<'a>(state: &StoreState, subject: Subject<'a>) -> Found<'a> {
	let versions = |path: &Location| {
		state
			.histories
			.get(path)
			.map_or(&[][..], |history| history.versions.as_slice())
	};
	let hash;
	let tag = match subject {
		Subject::Text(path, text) => {
			if let Some(index) = versions(path)
				.iter()
				.position(|version| &*version.snapshot.text == text)
			{
				return Found::Retained(path, index);
			}
			hash = file_hash(text);
			hash.as_str()
		},
		Subject::Tag(path, tag) => {
			if let Some(index) = versions(path)
				.iter()
				.position(|version| version.snapshot.hash == tag)
			{
				return Found::Retained(path, index);
			}
			tag
		},
		Subject::TagAnywhere(tag) => tag,
	};
	let dropped = tag_bits(tag).is_some_and(|tag| {
		state
			.dropped_tags
			.get(usize::from(tag) / 64)
			.is_some_and(|word| word & (1 << (tag % 64)) != 0)
	});
	if dropped {
		Found::Dropped
	} else {
		Found::Unknown
	}
}

/// [`classify`]'s answer for `subject`, with the displayed lines of the
/// retained version it found.
fn provenance(state: &StoreState, subject: Subject<'_>) -> Provenance {
	match classify(state, subject) {
		Found::Retained(path, index) => Provenance::Known(
			state.histories[path].versions[index]
				.snapshot
				.seen_lines
				.clone(),
		),
		Found::Dropped => Provenance::Dropped,
		Found::Unknown => Provenance::Unknown,
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn disk(path: impl Into<std::path::PathBuf>) -> Location {
		Location::Disk(path.into())
	}

	#[test]
	fn file_hash_matches_typescript() {
		assert_eq!(file_hash("a \n b\t\r\nc"), "80BA");
		assert_eq!(file_hash("hello\n"), "5BF9");
		assert_eq!(file_hash(""), "5D05");
	}

	/// The version native grep reports for a match and the one a file
	/// snapshot's read reports agree for an unchanged file, whether grep
	/// opened it as the root or found it in a directory, and differ after a
	/// write in place: grep trusts rows unread only when the two are equal. The
	/// mtime is set back first, so a version that reported the mtime as the
	/// ctime would disagree with grep's, and set back again after the rewrite,
	/// so only the ctime tells the two apart.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn record_file_versioned_reports_the_version_grep_reads() {
		let dir = tempfile::tempdir().expect("temp dir");
		let path = dir.path().join("a.txt");
		let set_back = |path: &Path| {
			std::fs::File::options()
				.write(true)
				.open(path)
				.and_then(|file| {
					file.set_modified(
						std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000),
					)
				})
				.expect("set the mtime back");
		};
		std::fs::write(&path, "keep\nneedle\n").expect("write");
		set_back(&path);
		let engine =
			Arc::new(omp_xfs::grep::Engine::compile("needle", false, false).expect("pattern"));
		let grep_version = |root: std::path::PathBuf| {
			let engine = Arc::clone(&engine);
			async move {
				let result = omp_xfs::grep::grep(
					&omp_xfs::Fs::native(),
					&root,
					omp_xfs::grep::GrepOptions::new(engine),
				)
				.await
				.expect("grep");
				result.matches[0]
					.version
					.expect("a match carries its file's version")
			}
		};
		let store = EditStore::default();
		let (_, recorded) = store.record_file_versioned(&path, None).expect("recorded");
		let recorded = recorded.expect("a version on unix");
		assert_eq!(grep_version(path.clone()).await, recorded);
		assert_eq!(grep_version(dir.path().to_owned()).await, recorded);
		assert_ne!(recorded.stamp.mtime, recorded.stamp.ctime);
		std::fs::write(&path, "kEep\nneedle\n").expect("rewrite, same size");
		set_back(&path);
		let (_, rewritten) = store
			.record_file_versioned(&path, None)
			.expect("recorded again");
		assert_ne!(rewritten.expect("a version on unix"), recorded);
		assert_eq!(grep_version(path).await, rewritten.expect("a version on unix"));
	}

	/// Hashes a normalized copy — the reference `file_hash` must stay
	/// bit-identical to.
	fn file_hash_of_normalized_copy(text: &str) -> String {
		let mut normalized = String::with_capacity(text.len());
		for segment in text.split_inclusive('\n') {
			let (line, newline) = segment
				.strip_suffix('\n')
				.map_or((segment, ""), |line| (line, "\n"));
			normalized.push_str(line.trim_end_matches([' ', '\t', '\r']));
			normalized.push_str(newline);
		}
		format!("{:04X}", xxhash_rust::xxh32::xxh32(normalized.as_bytes(), 0) & 0xffff)
	}

	#[test]
	fn file_hash_streams_the_normalized_text() {
		let long_line = "x".repeat(100);
		let cases = [
			String::new(),
			"\n".to_owned(),
			"\r\n".to_owned(),
			" \t\r".to_owned(),
			"no final newline".to_owned(),
			"no final newline with trailing space \t".to_owned(),
			"crlf\r\nlines\r\nend\r\n".to_owned(),
			"crlf without final\r\nnewline\r".to_owned(),
			"trailing  \nwhitespace\t\t\n  only indent kept\n   \n\t\n".to_owned(),
			"lone\rcarriage\r\rreturns \r\r\n".to_owned(),
			"mixed 😀 \t\r\nünïcödé  \n中文\r".to_owned(),
			format!("{long_line} \n{long_line}\r\n{long_line}\n{long_line}\t"),
			(0..200)
				.map(|n| format!("line {n}{}", ["", " ", "\t", "\r", " \r"][n % 5]))
				.collect::<Vec<_>>()
				.join("\n"),
		];
		for text in &cases {
			assert_eq!(file_hash(text), file_hash_of_normalized_copy(text), "{text:?}");
		}
	}

	#[test]
	fn snapshots_deduplicate_promote_and_union_seen_lines() {
		let store = EditStore::new();
		let path = &disk("a.ts");
		let first = store.record(path, "one", Some(&[1]));
		store.record(path, "two", Some(&[2]));
		assert_eq!(&*store.head(path).unwrap().text, "two");
		assert_eq!(store.record(path, "one", Some(&[3])), first);
		let head = store.head(path).unwrap();
		assert_eq!(&*head.text, "one");
		assert_eq!(*head.seen_lines.unwrap(), BTreeSet::from([1, 3]));
	}

	fn lines(count: u32, edit: impl Fn(u32) -> Option<String>) -> String {
		(1..=count)
			.map(|n| edit(n).unwrap_or_else(|| format!("line {n}")))
			.collect::<Vec<_>>()
			.join("\n")
	}

	#[test]
	fn outside_change_carries_only_unshifted_unchanged_seen_lines() {
		let path = &disk("f.txt");
		let partial_read: Vec<u32> = (47..=55).collect();
		let read_after = |changed: String| {
			let store = EditStore::new();
			store.record(path, &lines(60, |_| None), Some(&(1..=60).collect::<Vec<_>>()));
			store.record(path, &changed, Some(&partial_read));
			store.head(path).unwrap().seen_lines.unwrap()
		};

		let line_50 = read_after(lines(60, |n| (n == 50).then(|| "line FIFTY".into())));
		assert!(line_50.contains(&5) && line_50.contains(&60), "unchanged lines keep their numbers");

		let shifted = read_after(format!("new top\n{}", lines(60, |_| None)));
		assert!(!shifted.contains(&5), "an insertion above shifts line 5");
		assert!(shifted.contains(&50), "the partial read itself still counts");

		let rewritten = read_after(lines(60, |n| (n == 5).then(|| "line FIVE".into())));
		assert!(!rewritten.contains(&5), "a changed line carries nothing");
	}

	#[test]
	fn version_without_provenance_holds_carried_lines_until_it_is_restricted() {
		let store = EditStore::new();
		let path = &disk("f.txt");
		store.record(path, &lines(10, |_| None), Some(&[5]));
		let changed = lines(10, |n| (n == 9).then(|| "line NINE".into()));
		let tag = store.record(path, &changed, None);
		assert!(
			store.head(path).unwrap().seen_lines.is_none(),
			"carrying must not restrict a version before it is displayed"
		);
		store.record_seen_lines(path, &tag, &[9]);
		assert_eq!(*store.head(path).unwrap().seen_lines.unwrap(), BTreeSet::from([5, 9]));
	}

	#[test]
	fn rereading_an_evicted_version_restores_what_earlier_reads_displayed() {
		let store = EditStore::with_limits(1, 4, DEFAULT_MAX_TOTAL_BYTES);
		let path = &disk("read.txt");
		let text = lines(100, |_| None);
		store.record(path, &text, Some(&(1..=60).collect::<Vec<_>>()));
		store.record(&disk("other.txt"), "other", Some(&[1]));
		assert!(store.head(path).is_none(), "the one-path limit evicts read.txt");
		store.record(path, &text, Some(&[90]));
		let seen = store.head(path).unwrap().seen_lines.unwrap();
		assert!(seen.contains(&1) && seen.contains(&60) && seen.contains(&90));
		assert!(!seen.contains(&61));

		let changed = lines(100, |n| (n == 5).then(|| "line FIVE".into()));
		store.record(&disk("other.txt"), "other", Some(&[1]));
		store.record(path, &changed, Some(&[90]));
		assert_eq!(
			*store.head(path).unwrap().seen_lines.unwrap(),
			BTreeSet::from([90]),
			"other content regains nothing"
		);
	}

	#[test]
	fn authored_version_stays_unrestricted_after_a_partial_display() {
		let store = EditStore::new();
		let path = &disk("f.txt");
		store.record(path, &lines(10, |_| None), Some(&[5]));
		let written = lines(10, |n| (n == 9).then(|| "line NINE".into()));
		let tag = store.record(path, &written, Some(&[]));
		store.record_seen_lines(path, &tag, &[2, 3]);
		store.record(path, &written, Some(&[4]));
		assert!(store.head(path).unwrap().seen_lines.unwrap().is_empty());
	}

	#[test]
	fn rewrite_past_the_diff_bound_carries_only_the_unchanged_head_and_tail() {
		let store = EditStore::new();
		let path = &disk("f.txt");
		let count = 3 * CARRY_MAX_EDITS as u32;
		store.record(path, &lines(count, |_| None), Some(&(1..=count).collect::<Vec<_>>()));
		let rewritten =
			lines(count, |n| (n > 100 && n <= count - 100 && n % 2 == 0).then(|| format!("{n}!")));
		store.record(path, &rewritten, Some(&[0]));
		let seen = store.head(path).unwrap().seen_lines.unwrap();
		let expected: BTreeSet<u32> = (0..=101).chain(count - 99..=count).collect();
		assert_eq!(*seen, expected);
	}

	#[test]
	fn snapshot_lookups_share_seen_line_provenance() {
		let store = EditStore::new();
		let path = &disk("source.rs");
		let text = "source";
		let hash = store.record(path, text, Some(&(1..=5_000).collect::<Vec<_>>()));
		let head = store.head(path).unwrap();
		let seen = head.seen_lines.as_ref().unwrap();
		let by_hash = store.by_hash(path, &hash).unwrap();
		let by_content = store.by_content(path, text).unwrap();
		let versions = store.versions(path);
		for snapshot in [&by_hash, &by_content, &versions[0]] {
			assert!(Arc::ptr_eq(seen, snapshot.seen_lines.as_ref().unwrap()));
		}
	}

	#[test]
	fn provenance_growth_evicts_older_history_without_discarding_current() {
		// 64-bit: 8_004 text + 124 metadata + 8 slots; 299 lines add 5_980 B.
		let store = EditStore::with_limits(10, 4, 8_128 + 8 * size_of::<StoredSnapshot>());
		let old = &disk("old");
		let current = &disk("current");
		store.record(old, &"x".repeat(8_000), None);
		let hash = store.record(current, "read", Some(&[1]));
		let held = store.head(current).unwrap();
		assert!(store.head(old).is_some());
		store.record_seen_lines(current, &hash, &(2..=300).collect::<Vec<_>>());
		assert!(store.head(old).is_none());
		assert_eq!(store.head(current).unwrap().seen_lines.unwrap().len(), 300);
		assert_eq!(held.seen_lines.unwrap().len(), 1);
		for _ in 0..4 {
			store.record_seen_lines(current, &hash, &(2..=300).collect::<Vec<_>>());
		}
		assert_eq!(store.head(current).unwrap().seen_lines.unwrap().len(), 300);
	}

	#[test]
	fn versions_lists_newest_first() {
		let store = EditStore::new();
		let path = &disk("a.ts");
		store.record(path, "one", Some(&[1]));
		store.record(path, "two", Some(&[2]));
		let texts: Vec<String> = store
			.versions(path)
			.iter()
			.map(|snapshot| snapshot.text.to_string())
			.collect();
		assert_eq!(texts, ["two", "one"]);
	}

	#[test]
	fn version_and_lru_limits_are_enforced() {
		let store = EditStore::with_limits(2, 2, usize::MAX);
		for text in ["one", "two", "three"] {
			store.record(&disk("a"), text, None);
		}
		assert!(store.by_content(&disk("a"), "one").is_none());
		store.record(&disk("b"), "b", None);
		store.head(&disk("a"));
		store.record(&disk("c"), "c", None);
		assert!(store.head(&disk("b")).is_none());
		assert!(store.head(&disk("a")).is_some());
	}

	#[test]
	fn unicode_snapshot_eviction_counts_utf8_storage() {
		let store = EditStore::with_limits(10, 4, 4_096);
		store.record(&disk("ascii"), &"a".repeat(2_000), None);
		assert!(store.head(&disk("ascii")).is_some());
		store.record(&disk("cjk"), &"文".repeat(2_000), None);
		assert!(store.head(&disk("cjk")).is_none());
		store.record(&disk("emoji"), &"😀".repeat(1_100), None);
		assert!(store.head(&disk("emoji")).is_none());
	}

	#[test]
	fn retained_bytes_follow_records_lookups_and_clear() {
		let store = EditStore::new();
		assert_eq!(store.retained_bytes(), 0);
		store.record(&disk("a"), &"a".repeat(4_096), Some(&[1, 2, 3]));
		let one = store.retained_bytes();
		assert!(one >= 4_096);
		// A lookup changes nothing it holds; a second identical display neither.
		assert!(store.head(&disk("a")).is_some());
		store.record_seen_lines(&disk("a"), &file_hash(&"a".repeat(4_096)), &[1, 2, 3]);
		assert_eq!(store.retained_bytes(), one);
		store.record(&disk("b"), &"b".repeat(4_096), None);
		assert!(store.retained_bytes() > one);
		store.clear();
		assert_eq!(store.retained_bytes(), 0);
	}

	#[test]
	fn weak_handle_reads_bytes_without_keeping_the_store_alive() {
		let store = EditStore::new();
		let weak = store.downgrade();
		store.record(&disk("a"), &"a".repeat(4_096), None);
		assert!(weak.is_live());
		assert_eq!(weak.retained_bytes(), Some(store.retained_bytes()));
		// A clone is the same store; only the last handle's drop ends it.
		let other = store.clone();
		drop(store);
		assert!(weak.is_live());
		drop(other);
		assert!(!weak.is_live());
		assert_eq!(weak.retained_bytes(), None);
	}

	#[test]
	fn snapshot_metadata_and_initial_provenance_use_the_budget() {
		let store = EditStore::with_limits(10, 4, 2);
		store.record(&disk("empty"), "", None);
		assert!(store.head(&disk("empty")).is_none());

		let store = EditStore::with_limits(10, 4, 4_096);
		let path = &disk("read");
		store.record(path, "x", Some(&(1..=300).collect::<Vec<_>>()));
		assert!(store.head(path).is_none());
		let long_path = disk("x".repeat(5_000));
		store.record(&long_path, "x", None);
		assert!(store.head(&long_path).is_none());
	}

	#[test]
	fn relocation_merges_and_rewrites_paths() {
		let store = EditStore::new();
		let shared = store.record(&disk("from"), "same", Some(&[1]));
		store.record(&disk("to"), "older", None);
		store.relocate(&disk("from"), &disk("to"));
		assert!(store.head(&disk("from")).is_none());
		assert_eq!(store.by_hash(&disk("to"), &shared).unwrap().path, disk("to"));
	}

	/// A file is read, the store evicts that version, and `MV` moves the file.
	/// An edit under the read's tag must still get the stale-tag reply at the
	/// new path.
	#[test]
	fn relocation_keeps_tags_issued_for_evicted_versions() {
		let store = EditStore::with_limits(10, 1, usize::MAX);
		let first = store.record(&disk("from"), "first", None);
		store.record(&disk("from"), "second", None);
		assert!(store.by_hash(&disk("from"), &first).is_none());
		store.relocate(&disk("from"), &disk("to"));
		assert!(store.issued_hash(&disk("to"), &first));
	}

	/// Past the cap, the store forgets the oldest issued tag. A relocation onto
	/// a path that has tags of its own drops the destination's tags before the
	/// moved file's.
	#[test]
	fn issued_tags_keep_the_newest_up_to_the_cap() {
		let store = EditStore::with_limits(10, 1, usize::MAX);
		let (from, to) = (&disk("from"), &disk("to"));
		let tags: Vec<String> = (0..=MAX_ISSUED_TAGS_PER_PATH)
			.map(|n| store.record(from, &n.to_string(), None))
			.collect();
		assert_eq!(tags.iter().collect::<BTreeSet<_>>().len(), tags.len());
		assert!(!store.issued_hash(from, &tags[0]));
		assert!(store.issued_hash(from, &tags[1]));
		let destination = store.record(to, "destination", None);
		assert!(!tags.contains(&destination));
		store.relocate(from, to);
		assert!(!store.issued_hash(to, &destination));
		assert!(store.issued_hash(to, &tags[1]));
	}

	#[test]
	fn unicode_budget_survives_promotion_and_version_truncation() {
		// 64-bit: a + b = 6_000 text + 125 metadata + 8 slots; c adds 1_310 B.
		let store = EditStore::with_limits(10, 2, 6_125 + 8 * size_of::<StoredSnapshot>());
		let a = &disk("a");
		let b = &disk("b");
		let emoji = "😀".repeat(500);
		let accented = "é".repeat(500);
		let replacement = "x".repeat(1_000);
		store.record(a, &emoji, None);
		store.record(a, &accented, None);
		store.record(b, &"abc".repeat(1_000), None);
		store.record(a, &emoji, None); // Promotion does not add a version.
		store.record(a, &replacement, None);
		assert!(store.by_content(a, &accented).is_none());
		assert!(store.by_content(a, &emoji).is_some());
		assert!(store.head(b).is_some());
		store.record_seen_lines(a, &file_hash(&replacement), &[1]);
		assert!(store.head(b).is_some());
		assert!(store.head(a).is_some());
		store.record(&disk("c"), &"c".repeat(1_000), None);
		assert!(store.head(b).is_none());
		assert_eq!(&*store.head(a).unwrap().text, replacement);
		assert!(store.head(&disk("c")).is_some());
	}

	#[test]
	fn invalidation_and_eviction_release_their_budget() {
		// 64-bit: next + last = 3_400 text + 120 metadata + 8 slots.
		let store = EditStore::with_limits(10, 2, 3_520 + 8 * size_of::<StoredSnapshot>());
		store.record(&disk("old"), &"😀".repeat(600), None);
		store.record(&disk("next"), &"é".repeat(1_200), None);
		assert!(store.head(&disk("old")).is_none());
		store.record(&disk("last"), &"x".repeat(1_000), None);
		assert!(store.head(&disk("next")).is_some());
		assert!(store.head(&disk("last")).is_some());
		store.invalidate(&disk("next"));
		store.invalidate(&disk("next")); // An absent history releases nothing.
		store.record(&disk("replacement"), &"😀".repeat(600), None);
		assert!(store.head(&disk("last")).is_some());
		assert!(store.head(&disk("replacement")).is_some());
	}

	#[test]
	fn relocation_releases_duplicate_and_truncated_versions() {
		// 64-bit: initially 8_632 data + 12 slots, 504 B less two slots under the
		// limit. Relocation leaves `to` two slots, so after the filler
		// 9_112 data + 10 slots sit 24 B under it.
		let store = EditStore::with_limits(10, 2, 9_136 + 10 * size_of::<StoredSnapshot>());
		let from = &disk("from");
		let to = &disk("to");
		let emoji = "😀".repeat(500);
		let accented = "é".repeat(500);
		store.record(from, &emoji, None);
		store.record(from, &accented, None);
		store.record(to, &emoji, None);
		store.record(to, &"abc".repeat(500), None);
		store.record(&disk("other"), &"wxyz".repeat(500), None);
		store.relocate(from, to);
		store.relocate(to, to); // Self-relocation preserves the budget.
		store.relocate(&disk("missing"), to);
		store.record(&disk("filler"), &"1234".repeat(1_000), None);
		assert!(store.head(from).is_none());
		assert!(store.by_content(to, &"abc".repeat(500)).is_none());
		assert_eq!(&store.by_content(to, &emoji).unwrap().path, to);
		assert_eq!(&*store.head(to).unwrap().text, accented);
		assert!(store.head(&disk("other")).is_some());
		assert!(store.head(&disk("filler")).is_some());
	}

	#[test]
	fn zero_limits_reject_snapshots_and_clear_restores_default_limits() {
		for (max_paths, max_versions, max_bytes) in [(0, 2, 10), (10, 0, 1), (10, 2, 0)] {
			let store = EditStore::with_limits(max_paths, max_versions, max_bytes);
			store.record(&disk("empty"), "", None);
			assert!(store.head(&disk("empty")).is_none());
			store.relocate(&disk("empty"), &disk("moved"));
			store.clear();
			store.record(&disk("after-clear"), "😀", None);
			assert_eq!(&*store.head(&disk("after-clear")).unwrap().text, "😀");
		}
	}

	#[test]
	fn parses_seen_line_boundaries_only() {
		assert_eq!(seen_lines_from_body("1:x\n*20-30:{ … }\n nope\n 7:y"), vec![1, 20, 30, 7]);
	}

	#[test]
	fn clipboard_batch_fork_and_commit_preserve_named_only() {
		let store = EditStore::new();
		let initial = Clipboard {
			named: Some(HashMap::from([("a".into(), vec!["one".into()])])),
			lines: Some(vec!["anonymous".into()]),
			..Default::default()
		};
		store.commit_clipboard(&initial);
		let mut batch = store.start_clipboard_batch();
		assert!(batch.lines.is_none());
		let mut fork = batch.fork();
		fork
			.named
			.as_mut()
			.unwrap()
			.insert("b".into(), vec!["two".into()]);
		store.commit_clipboard(&fork);
		batch = store.start_clipboard_batch();
		assert_eq!(batch.named.unwrap().len(), 2);
	}

	#[test]
	fn noop_counter_resets_for_new_payload_and_commit() {
		let store = EditStore::new();
		let path = &disk("a");
		let hash = payload_hash("edit");
		assert_eq!(store.record_noop(path, hash), (1, false));
		assert_eq!(store.record_noop(path, hash), (2, false));
		assert_eq!(store.record_noop(path, hash), (3, true));
		assert_eq!(store.record_noop(path, payload_hash("different")), (1, false));
		store.reset_noop(path);
		assert_eq!(store.record_noop(path, hash), (1, false));
	}

	#[test]
	fn closed_store_drops_later_writes_and_still_returns_tags() {
		let store = EditStore::new();
		let path = &disk("a.ts");
		store.record(path, "before close", Some(&[1]));
		store.close();
		assert!(store.head(path).is_none());

		assert_eq!(store.record(path, "after close", Some(&[1])), file_hash("after close"));
		assert_eq!(store.record_edit(path, "after close", "edited"), file_hash("edited"));
		store.record_seen_lines(path, &file_hash("edited"), &[2]);
		assert!(store.versions(path).is_empty());

		let dir = tempfile::tempdir().unwrap();
		let file = dir.path().join("a.txt");
		std::fs::write(&file, "on disk\n").unwrap();
		assert_eq!(EditStore::new().record_file(&file, None), Some(file_hash("on disk\n")));
		assert_eq!(store.record_file(&file, None), None);

		store.commit_clipboard(&Clipboard {
			named: Some(HashMap::from([("a".into(), vec!["one".into()])])),
			..Default::default()
		});
		assert!(store.start_clipboard_batch().named.is_none());

		let payload = payload_hash("edit");
		assert_eq!(store.record_noop(path, payload), (1, false));
		assert_eq!(store.record_noop(path, payload), (1, false));

		// Clearing does not reopen a closed store.
		store.clear();
		store.record(path, "after clear", None);
		assert!(store.head(path).is_none());
	}

	/// grep tags files through `record_file_versioned`, which keeps the
	/// closed check: a closed store reads no file there either, while an open
	/// one returns the tag.
	#[test]
	fn closed_store_records_no_versioned_file() {
		let dir = tempfile::tempdir().unwrap();
		let file = dir.path().join("a.txt");
		std::fs::write(&file, "on disk\n").unwrap();
		let (tag, _) = EditStore::new()
			.record_file_versioned(&file, None)
			.expect("an open store records the file");
		assert_eq!(tag, file_hash("on disk\n"));
		let store = EditStore::new();
		store.close();
		assert!(store.record_file_versioned(&file, None).is_none());
	}

	/// A file on a filesystem without fine local timestamps (procfs) is
	/// recorded with no version, so grep compares its rows.
	#[cfg(target_os = "linux")]
	#[test]
	fn record_file_versioned_gives_no_version_without_fine_stamps() {
		let (_, version) = EditStore::new()
			.record_file_versioned(Path::new("/proc/self/status"), None)
			.expect("procfs is readable");
		assert_eq!(version, None);
	}

	/// The store gives a file no version when its version names no inode or
	/// no ctime, as some FUSE and virtual filesystems report: every version
	/// of such a file looks the same.
	#[cfg(unix)]
	#[test]
	fn a_version_naming_no_inode_or_ctime_is_not_trusted() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("a.txt");
		std::fs::write(&path, "text\n").unwrap();
		let file = std::fs::File::open(&path).unwrap();
		let version = file_version(&file.metadata().unwrap());
		assert_eq!(trusted_version(&file, version), Some(version));
		let mut no_inode = version;
		no_inode.stamp.ino = 0;
		assert_eq!(trusted_version(&file, no_inode), None);
		let mut no_ctime = version;
		no_ctime.stamp.ctime = 0;
		assert_eq!(trusted_version(&file, no_ctime), None);
	}

	#[test]
	fn oversized_file_is_tagged_without_a_snapshot() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("large.txt");
		let text = "row\n".repeat(MAX_SNAPSHOT_FILE_BYTES as usize / 4 + 1);
		std::fs::write(&path, &text).unwrap();
		let store = EditStore::new();
		assert_eq!(store.record_file(&path, Some(&[1])), Some(file_hash(&text)));
		assert!(
			store
				.head(&Location::Disk(crate::path_policy::canonical_key(&path)))
				.is_none()
		);
	}

	#[test]
	fn file_past_the_tag_limit_is_not_read() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("large");
		let file = std::fs::File::create(&path).unwrap();
		file.set_len(MAX_TAGGED_FILE_BYTES + 1).unwrap();
		assert!(EditStore::new().record_file(&path, None).is_none());
	}

	#[test]
	fn a_lone_cr_stays_inside_its_line_in_the_snapshot() {
		let dir = tempfile::tempdir().unwrap();
		let store = EditStore::new();
		for (name, content, snapshot) in [
			("lone", "one\rtwo\nthree\r", "one\rtwo\nthree\r"),
			("crlf", "one\r\ntwo\r\n", "one\ntwo\n"),
		] {
			let path = dir.path().join(name);
			std::fs::write(&path, content).unwrap();
			store.record_file(&path, None).unwrap();
			let head = store
				.head(&Location::Disk(crate::path_policy::canonical_key(&path)))
				.unwrap();
			assert_eq!(&*head.text, snapshot, "{name}");
		}
	}

	/// Two texts with the same tag.
	fn same_tag_pair() -> (String, String) {
		let first = "line 0\n".to_owned();
		let tag = file_hash(&first);
		let second = (1..10_000_000_u32)
			.map(|n| format!("line {n}\n"))
			.find(|text| file_hash(text) == tag)
			.expect("a same-tag text");
		(first, second)
	}

	fn of(store: &EditStore, path: &Location, text: &str) -> Provenance {
		store.provenance(Subject::Text(path, text))
	}

	fn seen(lines: &[u32]) -> Provenance {
		Provenance::Known(Some(Arc::new(lines.iter().copied().collect())))
	}

	/// Every way a version leaves the store other than an explicit removal
	/// drops its tag: the byte ceiling, the path limit, the per-path version
	/// limit, and a move that leaves it no slot or merges another text under
	/// its tag. A retained text stays known.
	#[test]
	fn every_eviction_drops_the_tag_of_each_version_it_removes() {
		let (a, b) = (disk("/tmp/a.ts"), disk("/tmp/b.ts"));
		// The byte ceiling: seventeen 1 MiB versions evict the first path.
		let store = EditStore::new();
		store.record(&a, "first\n", Some(&[1]));
		let megabyte = format!("{}\n", "x".repeat(1024 * 1024 - 1));
		for index in 0..17 {
			store.record(&disk(format!("/tmp/filler-{index}")), &megabyte, None);
		}
		assert!(store.head(&a).is_none());
		assert_eq!(of(&store, &a, "first\n"), Provenance::Dropped);
		// The path limit.
		let store = EditStore::with_limits(1, 4, usize::MAX);
		store.record(&a, "first\n", Some(&[1]));
		store.record(&b, "second\n", Some(&[1]));
		assert_eq!(of(&store, &a, "first\n"), Provenance::Dropped);
		assert_eq!(of(&store, &b, "second\n"), seen(&[1]));
		// The per-path version limit.
		let store = EditStore::with_limits(10, 1, usize::MAX);
		store.record(&a, "one\n", Some(&[1]));
		store.record(&a, "two\n", Some(&[1]));
		assert_eq!(of(&store, &a, "one\n"), Provenance::Dropped);
		assert_eq!(of(&store, &a, "two\n"), seen(&[1]));
		// A move with no slot left for the destination's version.
		let store = EditStore::with_limits(10, 1, usize::MAX);
		store.record(&a, "source\n", Some(&[1]));
		store.record(&b, "destination\n", Some(&[1]));
		store.relocate(&a, &b);
		assert_eq!(of(&store, &b, "destination\n"), Provenance::Dropped);
		assert_eq!(of(&store, &b, "source\n"), seen(&[1]));
		// A move that merges another text under the same tag.
		let (first, second) = same_tag_pair();
		let store = EditStore::with_limits(10, 4, usize::MAX);
		store.record(&a, &first, Some(&[1]));
		store.record(&b, &second, Some(&[2]));
		store.relocate(&a, &b);
		assert_eq!(of(&store, &b, &second), Provenance::Dropped);
		assert_eq!(of(&store, &b, &first), seen(&[1]));
	}

	/// An explicit removal (a deleted file, an auto-repair) and a move that
	/// merges the same text drop no tag; `clear` empties the set.
	#[test]
	fn removals_drop_no_tag_and_clear_empties_the_set() {
		let (a, b) = (disk("/tmp/a.ts"), disk("/tmp/b.ts"));
		let store = EditStore::with_limits(10, 4, usize::MAX);
		let gone = store.record(&a, "gone\n", Some(&[1]));
		store.invalidate(&a);
		assert_eq!(store.provenance(Subject::TagAnywhere(&gone)), Provenance::Unknown);
		let same = store.record(&a, "same\n", Some(&[1]));
		store.record(&b, "same\n", Some(&[1]));
		store.relocate(&a, &b);
		assert_eq!(store.provenance(Subject::TagAnywhere(&same)), Provenance::Unknown);
		let store = EditStore::with_limits(10, 1, usize::MAX);
		let first = store.record(&a, "one\n", None);
		store.record(&a, "two\n", None);
		assert_eq!(store.provenance(Subject::TagAnywhere(&first)), Provenance::Dropped);
		store.clear();
		assert_eq!(store.provenance(Subject::TagAnywhere(&first)), Provenance::Unknown);
		assert!(store.inner.lock().dropped_tags.is_empty());
	}

	/// A retained text is known whatever its tag's other texts did, and an
	/// evicted text stays dropped while another text holds its tag.
	#[test]
	fn a_retained_text_is_known_beside_an_evicted_text_under_its_tag() {
		let a = disk("/tmp/a.ts");
		let (first, second) = same_tag_pair();
		let store = EditStore::with_limits(10, 2, usize::MAX);
		let tag = store.record(&a, &first, Some(&[1]));
		store.record(&a, "other\n", Some(&[1]));
		store.record(&a, &second, Some(&[2]));
		assert_eq!(of(&store, &a, &first), Provenance::Dropped);
		assert_eq!(of(&store, &a, &second), seen(&[2]));
		assert_eq!(store.provenance(Subject::Tag(&a, &tag)), seen(&[2]));
		assert_eq!(store.provenance(Subject::TagAnywhere(&tag)), Provenance::Dropped);
		// A re-read retains the text again, with the lines it showed.
		store.record(&a, &first, Some(&[1]));
		assert!(matches!(of(&store, &a, &first), Provenance::Known(Some(seen)) if seen.contains(&1)));
	}

	/// A reveal joins the version it showed, not another text under its tag;
	/// a read's rows that arrive after its version was evicted join nothing.
	#[test]
	fn reveals_and_rows_join_only_the_retained_version_they_name() {
		let a = disk("/tmp/a.ts");
		let (first, second) = same_tag_pair();
		let store = EditStore::with_limits(10, 4, usize::MAX);
		store.record(&a, &first, Some(&[1]));
		store.record(&a, &second, Some(&[2]));
		store.record_seen_lines_of(&a, &first, &[5]);
		assert_eq!(of(&store, &a, &first), seen(&[1, 5]));
		assert_eq!(of(&store, &a, &second), seen(&[2]));
		let store = EditStore::with_limits(1, 4, usize::MAX);
		let tag = store.record(&a, &first, None);
		store.record(&disk("/tmp/b.ts"), "b\n", None);
		store.record_seen_lines(&a, &tag, &[3]);
		assert_eq!(of(&store, &a, &first), Provenance::Dropped);
		store.record(&a, &first, Some(&[1]));
		assert_eq!(of(&store, &a, &first), seen(&[1]));
	}

	/// An edit made from a text whose version was evicted carries none of its
	/// lines (line 0 keeps the new version restricted); one made from a text
	/// the store never held carries every unchanged line, as on a restart.
	#[test]
	fn an_edit_from_an_evicted_text_carries_none_of_its_lines() {
		let a = disk("/tmp/a.ts");
		let before = "one\ntwo\nthree\n";
		let after = "one\ntwo\nthree\nfour\n";
		let store = EditStore::with_limits(10, 1, usize::MAX);
		store.record(&a, before, None);
		store.record(&a, "x\n", None);
		store.record_edit(&a, before, after);
		assert_eq!(of(&store, &a, after), seen(&[0]));
		let fresh = EditStore::new();
		fresh.record_edit(&a, before, after);
		assert_eq!(of(&fresh, &a, after), seen(&[1, 2, 3]));
	}

	/// The set is 8 KiB, allocated at the first eviction.
	#[test]
	fn the_dropped_set_is_8_kib_from_the_first_eviction() {
		let store = EditStore::with_limits(1, 4, usize::MAX);
		store.record(&disk("/tmp/a.ts"), "a\n", None);
		assert_eq!(store.inner.lock().dropped_tags.capacity(), 0);
		store.record(&disk("/tmp/b.ts"), "b\n", None);
		store.record(&disk("/tmp/c.ts"), "c\n", None);
		let state = store.inner.lock();
		assert_eq!(state.dropped_tags.len() * size_of::<u64>(), 8 * 1024);
		assert_eq!(state.dropped_tags.capacity(), state.dropped_tags.len());
	}

	/// The last byte of the string, char literal or line comment that starts
	/// at `at`, or `None` when none does.
	fn literal_end(bytes: &[u8], at: usize) -> Option<usize> {
		let ident = |at: usize| bytes[at].is_ascii_alphanumeric() || bytes[at] == b'_';
		let raw_prefix =
			at == 0 || !ident(at - 1) || (bytes[at - 1] == b'b' && (at < 2 || !ident(at - 2)));
		match bytes[at] {
			b'r' if raw_prefix && matches!(bytes[at + 1], b'"' | b'#') => {
				let hashes = bytes[at + 1..]
					.iter()
					.take_while(|&&byte| byte == b'#')
					.count();
				let open = at + 1 + hashes;
				if bytes[open] != b'"' {
					return None;
				}
				let close = [&b"\""[..], &vec![b'#'; hashes]].concat();
				let found = bytes[open + 1..]
					.windows(close.len())
					.position(|window| window == close)?;
				Some(open + found + close.len())
			},
			b'"' => {
				let mut end = at + 1;
				while bytes[end] != b'"' {
					end += if bytes[end] == b'\\' { 2 } else { 1 };
				}
				Some(end)
			},
			b'\'' if bytes[at + 1] == b'\\' => {
				let mut end = at + 3;
				while bytes[end] != b'\'' {
					end += 1;
				}
				Some(end)
			},
			b'\'' if bytes[at + 2] == b'\'' => Some(at + 2),
			b'/' if bytes[at + 1] == b'/' => {
				Some(at + bytes[at..].iter().position(|&byte| byte == b'\n')?)
			},
			_ => None,
		}
	}

	/// The `}` that closes the `{` at `open`.
	fn matching_brace(bytes: &[u8], open: usize) -> usize {
		let (mut at, mut depth) = (open, 0);
		loop {
			if let Some(end) = literal_end(bytes, at) {
				at = end + 1;
				continue;
			}
			match bytes[at] {
				b'{' => depth += 1,
				b'}' => {
					depth -= 1;
					if depth == 0 {
						return at;
					}
				},
				_ => {},
			}
			at += 1;
		}
	}

	/// Where the item starting at `at` ends (its `;` or its closing brace) and
	/// where its body opens, if it has one.
	fn item_extent(bytes: &[u8], mut at: usize) -> (usize, Option<usize>) {
		let mut depth = 0_i32;
		loop {
			if let Some(end) = literal_end(bytes, at) {
				at = end + 1;
				continue;
			}
			match bytes[at] {
				b'(' | b'[' => depth += 1,
				b')' | b']' => depth -= 1,
				b';' if depth <= 0 => return (at, None),
				b'{' if depth <= 0 => return (matching_brace(bytes, at), Some(at)),
				_ => {},
			}
			at += 1;
		}
	}

	/// Each production function of `source` with its body. An item under
	/// `#[cfg(test)]` (a test module, a test helper) is skipped.
	fn function_bodies(source: &str) -> Vec<(String, String)> {
		const PREFIXES: [&str; 10] = [
			"fn ",
			"pub fn ",
			"pub(crate) fn ",
			"pub(super) fn ",
			"const fn ",
			"pub const fn ",
			"pub(crate) const fn ",
			"async fn ",
			"pub async fn ",
			"pub(crate) async fn ",
		];
		let bytes = source.as_bytes();
		let mut functions = Vec::new();
		let (mut start, mut skip_to, mut test_item) = (0, 0, false);
		for line in source.split_inclusive('\n') {
			let line_start = start;
			start += line.len();
			let trimmed = line.trim_start();
			if line_start < skip_to {
				continue;
			}
			if trimmed.starts_with("#[cfg(test)]") {
				test_item = true;
				continue;
			}
			if trimmed.starts_with("#[") || trimmed.starts_with("//") || trimmed.trim().is_empty() {
				continue;
			}
			let at = line_start + line.len() - trimmed.len();
			if std::mem::take(&mut test_item) {
				skip_to = item_extent(bytes, at).0 + 1;
				continue;
			}
			let Some(after) = PREFIXES
				.iter()
				.find_map(|prefix| trimmed.strip_prefix(prefix))
			else {
				continue;
			};
			let name: String = after
				.chars()
				.take_while(|c| c.is_alphanumeric() || *c == '_')
				.collect();
			if let (close, Some(open)) = item_extent(bytes, at) {
				functions.push((name, source[open..=close].to_owned()));
			}
		}
		functions
	}

	/// Whether `body` names the identifier `ident` in any form (a field read,
	/// a pattern, a struct literal, a local), other than as a call.
	fn mentions(body: &str, ident: &str) -> bool {
		let word = |c: char| c.is_alphanumeric() || c == '_';
		body.match_indices(ident).any(|(at, _)| {
			!body[..at].chars().next_back().is_some_and(word)
				&& !body[at + ident.len()..]
					.chars()
					.next()
					.is_some_and(|next| word(next) || next == '(')
		})
	}

	/// The second guard beside the private field (the compile-fail examples
	/// on [`Snapshot`]): inside this module, which the field's privacy does
	/// not cover, every production function that names the displayed lines
	/// or the dropped set is listed. A new one fails this test until it goes
	/// through [`classify`], or is added here and reviewed.
	#[test]
	fn every_reader_of_displayed_lines_or_dropped_tags_is_listed() {
		let names = |names: &[&str]| {
			names
				.iter()
				.map(|name| (*name).to_owned())
				.collect::<BTreeSet<_>>()
		};
		let functions = function_bodies(include_str!("store.rs"));
		// The scan sees the functions it must: an empty scan would pass.
		for name in ["classify", "provenance", "carried_from_parent", "merge_seen", "default"] {
			assert!(functions.iter().any(|(found, _)| found == name), "{name} not found");
		}
		let readers = |ident: &str| {
			functions
				.iter()
				.filter(|(_, body)| mentions(body, ident))
				.map(|(name, _)| name.clone())
				.collect::<BTreeSet<_>>()
		};
		// The dropped set: read by the classifier alone; set by evictions.
		assert_eq!(readers("dropped_tags"), names(&["classify", "default", "drop_tags"]));
		// The classifier answers through `provenance` and the merge of a reveal
		// or a read's rows.
		let callers = functions
			.iter()
			.filter(|(_, body)| body.contains("classify("))
			.map(|(name, _)| name.clone())
			.collect::<BTreeSet<_>>();
		assert_eq!(callers, names(&["merge_seen_into", "provenance"]));
		// Displayed lines: answered by `provenance`; recorded, merged, carried,
		// counted and kept past eviction by the rest. `record`, `record_file`
		// and `record_file_versioned` pass a read's lines in.
		assert_eq!(
			readers("seen_lines"),
			names(&[
				"carry_into",
				"merge_seen",
				"provenance",
				"record",
				"record_file",
				"record_file_versioned",
				"record_version",
				"retained_bytes",
				"retire",
			])
		);
	}
}
