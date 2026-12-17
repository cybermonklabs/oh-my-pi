//! Session-scoped snapshots, clipboard registers, and no-op loop state.

use std::{
	collections::{BTreeSet, HashMap},
	path::{Path, PathBuf},
	sync::{Arc, LazyLock},
};

use parking_lot::Mutex;
use regex::Regex;
use xxhash_rust::{xxh32::Xxh32, xxh64::xxh64};

/// A file's version in grep's terms ([`pi_walker::grep::FileVersion`]), from
/// its metadata.
#[cfg(unix)]
fn file_version(meta: &std::fs::Metadata) -> pi_walker::grep::FileVersion {
	use std::os::unix::fs::MetadataExt;
	let nanos = |secs: i64, nsec: i64| secs.saturating_mul(1_000_000_000).saturating_add(nsec);
	pi_walker::grep::FileVersion {
		stamp: pi_walker::fs::Stamp {
			dev:   meta.dev(),
			ino:   meta.ino(),
			mtime: nanos(meta.mtime(), meta.mtime_nsec()),
			ctime: nanos(meta.ctime(), meta.ctime_nsec()),
		},
		size:  meta.size(),
	}
}

/// `version` when it can tell two reads of `file` apart, as grep's can
/// (pi-walker's `version_of`): it names a real inode and ctime, and `file`'s
/// filesystem keeps fine local timestamps. `None` otherwise, so grep compares
/// rows instead of trusting them.
#[cfg(unix)]
fn trusted_version(
	file: &std::fs::File,
	version: pi_walker::grep::FileVersion,
) -> Option<pi_walker::grep::FileVersion> {
	(version.is_distinct() && pi_vfs::dir_handle::host::stable_stamps_of(file, &version.stamp))
		.then_some(version)
}

/// Retained path count before LRU eviction.
pub const DEFAULT_MAX_PATHS: usize = 256;
/// Full-file versions retained per path.
pub const DEFAULT_MAX_VERSIONS_PER_PATH: usize = 4;
/// Global ceiling on retained snapshot allocations, measured in estimated
/// bytes. Hash-map buckets, allocator rounding, and caller-held snapshots are
/// outside this budget.
pub const DEFAULT_MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;
/// Files larger than this are never snapshotted from disk.
pub const MAX_SNAPSHOT_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// Consecutive identical no-ops before the guard escalates.
pub const NOOP_HARD_LIMIT: u32 = 3;

/// One full-file version observed at a point in time.
#[derive(Debug, Clone)]
pub struct Snapshot {
	/// Canonical path this version belongs to.
	pub path:       PathBuf,
	/// Full LF-normalized, BOM-stripped text.
	pub text:       Arc<str>,
	/// Four-character content tag.
	pub hash:       String,
	/// Lines displayed from this version, when provenance was recorded. Shared
	/// so lookups hand out snapshots without copying a set that holds one entry
	/// per displayed line.
	pub seen_lines: Option<Arc<BTreeSet<u32>>>,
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

static SEEN_LINE_PREFIX_RE: LazyLock<Regex> =
	LazyLock::new(|| Regex::new(r"^[ *]?(\d+)(?:-(\d+))?:").expect("valid hashline prefix regex"));

/// Parse displayed boundary line numbers from a hashline-formatted body.
pub fn seen_lines_from_body(body: &str) -> Vec<u32> {
	let mut seen = Vec::new();
	for row in body.split('\n') {
		let Some(captures) = SEEN_LINE_PREFIX_RE.captures(row) else {
			continue;
		};
		if let Ok(line) = captures[1].parse() {
			seen.push(line);
		}
		if let Some(end) = captures
			.get(2)
			.and_then(|value| value.as_str().parse().ok())
		{
			seen.push(end);
		}
	}
	seen
}

#[derive(Clone)]
struct StoredSnapshot {
	snapshot: Snapshot,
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
		snapshot.path.capacity() + snapshot.hash.capacity() + text_bytes + seen_bytes
	}
}

#[derive(Clone)]
struct PathHistory {
	versions: Vec<StoredSnapshot>,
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
}

#[derive(Clone)]
struct StoreState {
	histories:       HashMap<PathBuf, PathHistory>,
	clipboard:       Clipboard,
	noop:            HashMap<PathBuf, (u64, u32)>,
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

	/// Record normalized text under a canonical path and return its tag. A
	/// closed store records nothing but still returns the tag.
	pub fn record(&self, path: &Path, text: &str, seen_lines: Option<&[u32]>) -> String {
		let hash = file_hash(text);
		let mut state = self.inner.lock();
		if state.closed {
			return hash;
		}
		state.clock = state.clock.wrapping_add(1);
		let touched = state.clock;
		let max_versions = state.max_versions;
		let mut previous_bytes = 0;
		let entry = state.histories.entry(path.to_owned());
		let path_bytes = entry.key().capacity();
		let history = entry
			.and_modify(|history| previous_bytes = history.retained_bytes(path_bytes))
			.or_insert_with(|| PathHistory { versions: Vec::new(), touched });
		history.touched = touched;
		if let Some(index) = history
			.versions
			.iter()
			.position(|version| version.snapshot.hash == hash && &*version.snapshot.text == text)
		{
			let mut snapshot = history.versions.remove(index);
			merge_seen(&mut snapshot.snapshot, seen_lines);
			history.versions.insert(0, snapshot);
		} else if max_versions > 0 {
			let mut snapshot = Snapshot {
				path:       path.to_owned(),
				text:       Arc::from(text),
				hash:       hash.clone(),
				seen_lines: None,
			};
			merge_seen(&mut snapshot, seen_lines);
			history.versions.insert(0, StoredSnapshot { snapshot });
			history.versions.truncate(max_versions);
		}
		let current_bytes = history.retained_bytes(path_bytes);
		state.retained_bytes = state.retained_bytes - previous_bytes + current_bytes;
		evict(&mut state);
		hash
	}

	/// Read, normalize, and record a file if it is readable and at most 4 MiB.
	/// A closed store returns `None` without reading the file.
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
	) -> Option<(String, Option<pi_walker::grep::FileVersion>)> {
		use std::io::Read;
		if self.inner.lock().closed {
			return None;
		}
		let mut file = std::fs::File::open(absolute).ok()?;
		let len = file.metadata().ok()?.len();
		if len > MAX_SNAPSHOT_FILE_BYTES {
			return None;
		}
		// Sized up front as `std::fs::read_to_string` does: a growing buffer
		// copies a large file several times over.
		let mut raw = String::with_capacity(len as usize + 1);
		file.read_to_string(&mut raw).ok()?;
		if raw.len() as u64 > MAX_SNAPSHOT_FILE_BYTES {
			return None;
		}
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
		let key = crate::path_policy::canonical_key(absolute);
		Some((self.record(&key, &normalized, seen_lines), version))
	}

	/// Union displayed lines into the most recent version matching a tag.
	pub fn record_seen_lines(&self, path: &Path, hash: &str, lines: &[u32]) {
		let mut state = self.inner.lock();
		if state.closed {
			return;
		}
		touch(&mut state, path);
		if let Some(version) = state
			.histories
			.get_mut(path)
			.and_then(|h| h.versions.iter_mut().find(|v| v.snapshot.hash == hash))
		{
			let previous_bytes = version.retained_bytes();
			merge_seen(&mut version.snapshot, Some(lines));
			let current_bytes = version.retained_bytes();
			state.retained_bytes = state.retained_bytes - previous_bytes + current_bytes;
			evict(&mut state);
		}
	}

	/// Return the current version and refresh path recency.
	pub fn head(&self, path: &Path) -> Option<Snapshot> {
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
	pub fn head_hash(&self, path: &Path) -> Option<String> {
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
	pub fn versions(&self, path: &Path) -> Vec<Snapshot> {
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
	pub fn by_hash(&self, path: &Path, hash: &str) -> Option<Snapshot> {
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
	pub fn has_hash(&self, path: &Path, hash: &str) -> bool {
		let mut state = self.inner.lock();
		touch(&mut state, path);
		state
			.histories
			.get(path)
			.is_some_and(|history| history.versions.iter().any(|v| v.snapshot.hash == hash))
	}

	/// Return the version with exactly equal text and refresh path recency.
	pub fn by_content(&self, path: &Path, text: &str) -> Option<Snapshot> {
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

	/// Path of every retained version matching a tag (one entry per version).
	pub fn paths_with_hash(&self, hash: &str) -> Vec<PathBuf> {
		let state = self.inner.lock();
		state
			.histories
			.values()
			.flat_map(|h| h.versions.iter())
			.filter(|v| v.snapshot.hash == hash)
			.map(|v| v.snapshot.path.clone())
			.collect()
	}

	/// Remove one path's history.
	pub fn invalidate(&self, path: &Path) {
		let mut state = self.inner.lock();
		if let Some((path, history)) = state.histories.remove_entry(path) {
			state.retained_bytes -= history.retained_bytes(path.capacity());
		}
	}

	/// Move source history and provenance to a destination path.
	pub fn relocate(&self, from: &Path, to: &Path) {
		let mut state = self.inner.lock();
		state.clock = state.clock.wrapping_add(1);
		let touched = state.clock;
		let max_versions = state.max_versions;
		let Some((source_path, mut source)) = state.histories.remove_entry(from) else {
			return;
		};
		state.retained_bytes -= source.retained_bytes(source_path.capacity());
		for version in &mut source.versions {
			to.clone_into(&mut version.snapshot.path);
		}
		let mut merged = source.versions;
		if let Some((destination_path, destination)) = state.histories.remove_entry(to) {
			state.retained_bytes -= destination.retained_bytes(destination_path.capacity());
			merged.extend(destination.versions);
		}
		let mut hashes = BTreeSet::new();
		merged.retain(|version| hashes.insert(version.snapshot.hash.clone()));
		merged.truncate(max_versions);
		// `extend` can leave room for both histories; keep only the slots a path
		// may use.
		merged.shrink_to(max_versions);
		let history = PathHistory { versions: merged, touched };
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

	/// Record an identical no-op and return its consecutive count and escalation
	/// state.
	pub fn record_noop(&self, path: &Path, payload: u64) -> (u32, bool) {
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
	pub fn reset_noop(&self, path: &Path) {
		self.inner.lock().noop.remove(path);
	}
}

fn merge_seen(snapshot: &mut Snapshot, lines: Option<&[u32]>) {
	let Some(lines) = lines else { return };
	// Copies the set only while a lookup still holds the previous version.
	Arc::make_mut(snapshot.seen_lines.get_or_insert_default()).extend(lines.iter().copied());
}

fn touch(state: &mut StoreState, path: &Path) {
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
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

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
			Arc::new(pi_walker::grep::Engine::compile("needle", false, false).expect("pattern"));
		let grep_version = |root: PathBuf| {
			let engine = Arc::clone(&engine);
			async move {
				let result = pi_walker::grep::grep(
					&pi_walker::Fs::native(),
					&root,
					pi_walker::grep::GrepOptions::new(engine),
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
		let path = Path::new("a.ts");
		let first = store.record(path, "one", Some(&[1]));
		store.record(path, "two", Some(&[2]));
		assert_eq!(&*store.head(path).unwrap().text, "two");
		assert_eq!(store.record(path, "one", Some(&[3])), first);
		let head = store.head(path).unwrap();
		assert_eq!(&*head.text, "one");
		assert_eq!(*head.seen_lines.unwrap(), BTreeSet::from([1, 3]));
	}

	#[test]
	fn snapshot_lookups_share_seen_line_provenance() {
		let store = EditStore::new();
		let path = Path::new("source.rs");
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
		let old = Path::new("old");
		let current = Path::new("current");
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
		let path = Path::new("a.ts");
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
			store.record(Path::new("a"), text, None);
		}
		assert!(store.by_content(Path::new("a"), "one").is_none());
		store.record(Path::new("b"), "b", None);
		store.head(Path::new("a"));
		store.record(Path::new("c"), "c", None);
		assert!(store.head(Path::new("b")).is_none());
		assert!(store.head(Path::new("a")).is_some());
	}

	#[test]
	fn unicode_snapshot_eviction_counts_utf8_storage() {
		let store = EditStore::with_limits(10, 4, 4_096);
		store.record(Path::new("ascii"), &"a".repeat(2_000), None);
		assert!(store.head(Path::new("ascii")).is_some());
		store.record(Path::new("cjk"), &"文".repeat(2_000), None);
		assert!(store.head(Path::new("cjk")).is_none());
		store.record(Path::new("emoji"), &"😀".repeat(1_100), None);
		assert!(store.head(Path::new("emoji")).is_none());
	}

	#[test]
	fn snapshot_metadata_and_initial_provenance_use_the_budget() {
		let store = EditStore::with_limits(10, 4, 2);
		store.record(Path::new("empty"), "", None);
		assert!(store.head(Path::new("empty")).is_none());

		let store = EditStore::with_limits(10, 4, 4_096);
		let path = Path::new("read");
		store.record(path, "x", Some(&(1..=300).collect::<Vec<_>>()));
		assert!(store.head(path).is_none());
		let long_path = PathBuf::from("x".repeat(5_000));
		store.record(&long_path, "x", None);
		assert!(store.head(&long_path).is_none());
	}

	#[test]
	fn relocation_merges_and_rewrites_paths() {
		let store = EditStore::new();
		let shared = store.record(Path::new("from"), "same", Some(&[1]));
		store.record(Path::new("to"), "older", None);
		store.relocate(Path::new("from"), Path::new("to"));
		assert!(store.head(Path::new("from")).is_none());
		assert_eq!(store.by_hash(Path::new("to"), &shared).unwrap().path, Path::new("to"));
	}

	#[test]
	fn unicode_budget_survives_promotion_and_version_truncation() {
		// 64-bit: a + b = 6_000 text + 125 metadata + 8 slots; c adds 1_310 B.
		let store = EditStore::with_limits(10, 2, 6_125 + 8 * size_of::<StoredSnapshot>());
		let a = Path::new("a");
		let b = Path::new("b");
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
		store.record(Path::new("c"), &"c".repeat(1_000), None);
		assert!(store.head(b).is_none());
		assert_eq!(&*store.head(a).unwrap().text, replacement);
		assert!(store.head(Path::new("c")).is_some());
	}

	#[test]
	fn invalidation_and_eviction_release_their_budget() {
		// 64-bit: next + last = 3_400 text + 120 metadata + 8 slots.
		let store = EditStore::with_limits(10, 2, 3_520 + 8 * size_of::<StoredSnapshot>());
		store.record(Path::new("old"), &"😀".repeat(600), None);
		store.record(Path::new("next"), &"é".repeat(1_200), None);
		assert!(store.head(Path::new("old")).is_none());
		store.record(Path::new("last"), &"x".repeat(1_000), None);
		assert!(store.head(Path::new("next")).is_some());
		assert!(store.head(Path::new("last")).is_some());
		store.invalidate(Path::new("next"));
		store.invalidate(Path::new("next")); // An absent history releases nothing.
		store.record(Path::new("replacement"), &"😀".repeat(600), None);
		assert!(store.head(Path::new("last")).is_some());
		assert!(store.head(Path::new("replacement")).is_some());
	}

	#[test]
	fn relocation_releases_duplicate_and_truncated_versions() {
		// 64-bit: initially 8_632 data + 12 slots, 504 B less two slots under the
		// limit. Relocation leaves `to` two slots, so after the filler
		// 9_112 data + 10 slots sit 24 B under it.
		let store = EditStore::with_limits(10, 2, 9_136 + 10 * size_of::<StoredSnapshot>());
		let from = Path::new("from");
		let to = Path::new("to");
		let emoji = "😀".repeat(500);
		let accented = "é".repeat(500);
		store.record(from, &emoji, None);
		store.record(from, &accented, None);
		store.record(to, &emoji, None);
		store.record(to, &"abc".repeat(500), None);
		store.record(Path::new("other"), &"wxyz".repeat(500), None);
		store.relocate(from, to);
		store.relocate(to, to); // Self-relocation preserves the budget.
		store.relocate(Path::new("missing"), to);
		store.record(Path::new("filler"), &"1234".repeat(1_000), None);
		assert!(store.head(from).is_none());
		assert!(store.by_content(to, &"abc".repeat(500)).is_none());
		assert_eq!(store.by_content(to, &emoji).unwrap().path, to);
		assert_eq!(&*store.head(to).unwrap().text, accented);
		assert!(store.head(Path::new("other")).is_some());
		assert!(store.head(Path::new("filler")).is_some());
	}

	#[test]
	fn zero_limits_reject_snapshots_and_clear_restores_default_limits() {
		for (max_paths, max_versions, max_bytes) in [(0, 2, 10), (10, 0, 1), (10, 2, 0)] {
			let store = EditStore::with_limits(max_paths, max_versions, max_bytes);
			store.record(Path::new("empty"), "", None);
			assert!(store.head(Path::new("empty")).is_none());
			store.relocate(Path::new("empty"), Path::new("moved"));
			store.clear();
			store.record(Path::new("after-clear"), "😀", None);
			assert_eq!(&*store.head(Path::new("after-clear")).unwrap().text, "😀");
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
		let path = Path::new("a");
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
		let path = Path::new("a.ts");
		store.record(path, "before close", Some(&[1]));
		store.close();
		assert!(store.head(path).is_none());

		assert_eq!(store.record(path, "after close", Some(&[1])), file_hash("after close"));
		store.record_seen_lines(path, &file_hash("after close"), &[2]);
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
	fn oversized_file_is_not_read() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("large");
		let file = std::fs::File::create(&path).unwrap();
		file.set_len(MAX_SNAPSHOT_FILE_BYTES + 1).unwrap();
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
				.head(&crate::path_policy::canonical_key(&path))
				.unwrap();
			assert_eq!(&*head.text, snapshot, "{name}");
		}
	}
}
