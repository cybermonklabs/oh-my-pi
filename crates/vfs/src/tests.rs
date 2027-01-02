//! Regression tests for URL path handling, provider handle semantics, close
//! tracking, cancellation, and uucore canonicalization parity.

use std::{
	collections::BTreeMap,
	ffi::OsStr,
	io::{self, Read, Seek, SeekFrom, Write},
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicUsize, Ordering},
	},
	time::Duration,
};

use async_trait::async_trait;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::*;

#[derive(Debug, Clone)]
enum Node {
	File(Arc<Mutex<Vec<u8>>>),
	Dir,
}

/// In-memory provider for `mem://`; every handle operation yields to the
/// runtime timer so synchronous callers must really drive the reactor.
#[derive(Debug)]
struct MemFs {
	nodes:  Mutex<BTreeMap<PathBuf, Node>>,
	closes: Arc<AtomicUsize>,
}

impl MemFs {
	fn new() -> Arc<Self> {
		let mut nodes = BTreeMap::new();
		nodes.insert(PathBuf::from("mem://"), Node::Dir);
		Arc::new(Self { nodes: Mutex::new(nodes), closes: Arc::default() })
	}
}

#[derive(Debug)]
struct MemHandle {
	data:   Arc<Mutex<Vec<u8>>>,
	pos:    Mutex<u64>,
	append: bool,
	closes: Arc<AtomicUsize>,
}

async fn tick() {
	tokio::time::sleep(Duration::from_millis(1)).await;
}

#[async_trait]
impl FileHandle for MemHandle {
	async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
		tick().await;
		let data = self.data.lock();
		let mut pos = self.pos.lock();
		let start = (*pos as usize).min(data.len());
		let n = buf.len().min(data.len() - start);
		buf[..n].copy_from_slice(&data[start..start + n]);
		*pos += n as u64;
		Ok(n)
	}

	async fn write(&self, buf: &[u8]) -> io::Result<usize> {
		tick().await;
		let mut data = self.data.lock();
		let mut pos = self.pos.lock();
		if self.append {
			*pos = data.len() as u64;
		}
		let start = *pos as usize;
		if data.len() < start + buf.len() {
			data.resize(start + buf.len(), 0);
		}
		data[start..start + buf.len()].copy_from_slice(buf);
		*pos += buf.len() as u64;
		Ok(buf.len())
	}

	async fn seek(&self, seek: SeekFrom) -> io::Result<u64> {
		let len = self.data.lock().len() as i64;
		let mut pos = self.pos.lock();
		let next = match seek {
			SeekFrom::Start(n) => n as i64,
			SeekFrom::End(n) => len + n,
			SeekFrom::Current(n) => *pos as i64 + n,
		};
		*pos = u64::try_from(next).map_err(|_| invalid_argument())?;
		Ok(*pos)
	}

	async fn metadata(&self) -> io::Result<Metadata> {
		let len = self.data.lock().len() as u64;
		Ok(Metadata::new(FileType::from_kind(FileKind::File), len, Permissions::from_mode(0o644)))
	}

	async fn close(&self) -> io::Result<()> {
		tick().await;
		self.closes.fetch_add(1, Ordering::SeqCst);
		Ok(())
	}
}

fn not_found() -> io::Error {
	io::Error::from(io::ErrorKind::NotFound)
}

#[async_trait]
impl FileSystem for MemFs {
	async fn open(&self, path: &Path, options: &OpenOptions) -> io::Result<File> {
		let mut nodes = self.nodes.lock();
		let data = match nodes.get(path) {
			Some(_) if options.is_create_new() => {
				return Err(io::Error::from(io::ErrorKind::AlreadyExists));
			},
			Some(Node::Dir) => return Err(is_a_directory()),
			Some(Node::File(data)) => Arc::clone(data),
			None if options.is_create() || options.is_create_new() => {
				let parent = parent_path(path).ok_or_else(not_found)?;
				if !matches!(nodes.get(parent), Some(Node::Dir)) {
					return Err(not_found());
				}
				let data = Arc::new(Mutex::new(Vec::new()));
				nodes.insert(path.to_path_buf(), Node::File(Arc::clone(&data)));
				data
			},
			None => return Err(not_found()),
		};
		if options.is_truncate() {
			data.lock().clear();
		}
		Ok(File::from_handle(MemHandle {
			data,
			pos: Mutex::new(0),
			append: options.is_append(),
			closes: Arc::clone(&self.closes),
		}))
	}

	async fn metadata(&self, path: &Path) -> io::Result<Metadata> {
		match self.nodes.lock().get(path).ok_or_else(not_found)? {
			Node::Dir => {
				Ok(Metadata::new(FileType::from_kind(FileKind::Dir), 0, Permissions::from_mode(0o755)))
			},
			Node::File(data) => Ok(Metadata::new(
				FileType::from_kind(FileKind::File),
				data.lock().len() as u64,
				Permissions::from_mode(0o644),
			)),
		}
	}

	async fn read_dir(&self, path: &Path) -> io::Result<ReadDir> {
		let nodes = self.nodes.lock();
		let entries: Vec<_> = nodes
			.iter()
			.filter(|(child, _)| child.as_path() != path && parent_path(child) == Some(path))
			.map(|(child, node)| {
				let kind = if matches!(node, Node::Dir) {
					FileKind::Dir
				} else {
					FileKind::File
				};
				let name = file_name(child).unwrap().to_os_string();
				Ok(DirEntry::new(child.clone(), name, Some(FileType::from_kind(kind))))
			})
			.collect();
		Ok(ReadDir::from_entries(entries))
	}

	async fn create_dir(&self, path: &Path, _mode: Option<u32>) -> io::Result<()> {
		let mut nodes = self.nodes.lock();
		if nodes.contains_key(path) {
			return Err(io::Error::from(io::ErrorKind::AlreadyExists));
		}
		if !matches!(parent_path(path).and_then(|parent| nodes.get(parent)), Some(Node::Dir)) {
			return Err(not_found());
		}
		nodes.insert(path.to_path_buf(), Node::Dir);
		Ok(())
	}

	async fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
		if url_scheme(to) != Some("mem") {
			return Err(crosses_devices());
		}
		let mut nodes = self.nodes.lock();
		let node = nodes.remove(from).ok_or_else(not_found)?;
		nodes.insert(to.to_path_buf(), node);
		Ok(())
	}
}

#[test]
fn url_lexical_helpers_keep_the_scheme_root() {
	let p = Path::new;
	assert_eq!(parent_path(p("local://out")), Some(p("local://")));
	assert_eq!(parent_path(p("skill://name/SKILL.md")), Some(p("skill://name")));
	assert_eq!(parent_path(p("skill://name/")), Some(p("skill://")));
	assert_eq!(parent_path(p("local://")), None);
	assert_eq!(parent_path(p("x")), Some(p("")));
	assert_eq!(file_name(p("local://out")).as_deref(), Some(OsStr::new("out")));
	assert_eq!(file_name(p("local://")), None);
	assert_eq!(with_file_name(p("local://a/b.txt"), "b.bak"), p("local://a/b.bak"));
	assert_eq!(with_file_name(p("local://b.txt"), "b.bak"), p("local://b.bak"));
	assert_eq!(join_path(p("local://"), p("a")), p("local://a"));
	assert_eq!(join_path(p("local://a"), p("b/c/")).as_os_str(), "local://a/b/c/");
	assert_eq!(join_path(p(""), p("x")), p("x"));
	assert_eq!(join_path(p("local://tmp"), p("")).as_os_str(), "local://tmp/");
	assert_eq!(absolute_path(p("/work"), p("local://a")), p("local://a"));
	assert_eq!(absolute_path(p("skill://s"), p("../t")), p("skill://s/../t"));
	assert_eq!(normalize_lexically(p("skill://s/../../t/./u/")), p("skill://t/u"));
	assert_eq!(normalize_lexically(p("local://..")), p("local://"));
	assert_eq!(relative_path(p("local://a/b/c"), p("local://a/d")), Some(PathBuf::from("../b/c")));
	assert_eq!(relative_path(p("local://a"), p("skill://a")), None);
	assert_eq!(relative_path(p("/x/y"), p("local://x")), None);
	assert_eq!(relative_path(p("/x/y"), p("/x/y")), Some(PathBuf::from(".")));
}

#[test]
fn raw_names_round_trip_through_url_segments() {
	let p = Path::new;
	let raw = OsStr::new("a?b#c% d\\e");
	let child = child_path(p("local://d"), raw);
	assert_eq!(child, p("local://d/a%3Fb%23c%25%20d%5Ce"));
	assert_eq!(file_name(&child).as_deref(), Some(raw));
	assert_eq!(join_path(p("local://d"), p("x y/z?")), p("local://d/x%20y/z%3F"));
	assert_eq!(with_file_name(&child, "n#1"), p("local://d/n%231"));
	// Typed absolute URLs are already spelled; nothing is re-encoded.
	assert_eq!(join_path(p("local://d"), p("local://a%3Fb")), p("local://a%3Fb"));
	assert_eq!(decode_segment(OsStr::new("100%")), OsStr::new("100%"));
	assert_eq!(child_path(p("/host"), raw), p("/host").join(raw));
	// Drive letters and single-letter schemes stay host paths.
	assert!(!is_virtual_path(p("C://x")));
	assert!(is_virtual_path(p("git+ssh://h/r")));
}

#[cfg(windows)]
#[test]
fn drive_relative_paths_resolve_against_the_shell_cwd_not_the_process_cwd() {
	let p = Path::new;
	let cwd = p(r"C:\Temp\probe");
	// Same drive: the remainder joins onto the shell cwd; `C:` is the cwd
	// itself.
	assert_eq!(absolute_path(cwd, p("C:")), cwd);
	assert_eq!(absolute_path(cwd, p("c:sub")), p(r"C:\Temp\probe\sub"));
	assert_eq!(join_path(p(r"\\?\C:\Temp\probe"), p("C:a")), p(r"\\?\C:\Temp\probe\a"));
	// Another drive (or a URL cwd) has no shell cwd: the drive root stands in.
	assert_eq!(absolute_path(cwd, p("D:sub")), p(r"D:\sub"));
	assert_eq!(absolute_path(p("local://d"), p("C:a")), p(r"C:\a"));
	// Rooted operands are unchanged.
	assert_eq!(absolute_path(cwd, p(r"D:\x")), p(r"D:\x"));
}

#[test]
fn native_backend_never_resolves_urls_against_the_process_cwd() {
	let fs = BlockingFs::native();
	let err = fs.create("vfs-kernel-test://x").unwrap_err();
	assert_eq!(err.kind(), io::ErrorKind::NotFound);
	assert!(!Path::new("vfs-kernel-test:").exists());
	assert!(!fs.exists("vfs-kernel-test://x"));
	assert!(!fs.is_native_local("vfs-kernel-test://x"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn provider_handles_share_offsets_and_honour_open_flags() {
	let mem = MemFs::new();
	let fs = Fs::new(mem.clone()).blocking();
	tokio::task::spawn_blocking(move || {
		fs.write("mem://f", b"hello").unwrap();

		let err = fs
			.open_with("mem://f", OpenOptions::new().write(true).create_new(true))
			.unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);

		let a = fs.open("mem://f").unwrap();
		let b = a.try_clone().unwrap();
		let mut two = [0; 2];
		(&a).read_exact(&mut two).unwrap();
		let mut rest = String::new();
		(&b).read_to_string(&mut rest).unwrap();
		assert_eq!((&two, rest.as_str()), (b"he", "llo"));
		assert_eq!((&a).stream_position().unwrap(), 5);

		let mut appender = fs
			.open_with("mem://f", OpenOptions::new().append(true))
			.unwrap();
		appender.write_all(b"!").unwrap();
		appender.close().unwrap();
		assert_eq!(fs.read_to_string("mem://f").unwrap(), "hello!");

		fs.create("mem://f").unwrap().close().unwrap();
		assert_eq!(fs.metadata("mem://f").unwrap().len(), 0);

		let err = fs.rename("mem://f", "/tmp/elsewhere").unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::CrossesDevices);
	})
	.await
	.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dropped_provider_files_close_in_background_and_drain() {
	let mem = MemFs::new();
	let fs = Fs::new(mem.clone());
	let file = fs.create("mem://log").await.unwrap();
	file.write_all_async(b"x").await.unwrap();
	let clone = file.try_clone().unwrap();
	drop(file);
	assert_eq!(mem.closes.load(Ordering::SeqCst), 0, "a live clone keeps the handle open");
	drop(clone);
	fs.drain_closes().await.unwrap();
	assert_eq!(mem.closes.load(Ordering::SeqCst), 1);

	let blocking = fs.blocking();
	let closes = Arc::clone(&mem.closes);
	tokio::task::spawn_blocking(move || {
		drop(blocking.open("mem://log").unwrap());
		blocking.drain_closes().unwrap();
		assert_eq!(closes.load(Ordering::SeqCst), 2);
	})
	.await
	.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancellation_is_not_a_retryable_interrupt_and_close_still_runs() {
	let mem = MemFs::new();
	let token = CancellationToken::new();
	let fs = Fs::new(mem.clone()).with_cancellation(token.clone());
	let file = fs.create("mem://c").await.unwrap();
	token.cancel();

	let err = file.write_all_async(b"late").await.unwrap_err();
	assert!(is_cancelled(&err));
	assert_ne!(err.kind(), io::ErrorKind::Interrupted);
	assert!(is_cancelled(&fs.metadata("mem://c").await.unwrap_err()));

	file.close_async().await.unwrap();
	assert_eq!(mem.closes.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn provider_canonicalize_stays_inside_the_url_root() {
	let fs = Fs::new(MemFs::new());
	fs.create_dir_all("mem://a/b").await.unwrap();
	let missing = CanonicalizeOptions::new(MissingHandling::Missing, ResolveMode::Physical);
	assert_eq!(
		fs.canonicalize_with("mem://a/./b/../../../x", &missing)
			.await
			.unwrap(),
		Path::new("mem://x")
	);
	assert_eq!(fs.canonicalize("mem://a/b/").await.unwrap(), Path::new("mem://a/b"));
	let err = fs.canonicalize("mem://a/nope/c").await.unwrap_err();
	assert_eq!(err.kind(), io::ErrorKind::NotFound);
}

struct TempDir(PathBuf);

impl TempDir {
	fn new(tag: &str) -> Self {
		let fs = BlockingFs::native();
		let path = fs
			.create_temp_dir(
				std::env::temp_dir(),
				&TempOptions::new().prefix(format!("pi-vfs-{tag}-")),
			)
			.unwrap();
		Self(std::fs::canonicalize(path).unwrap())
	}
}

impl Drop for TempDir {
	fn drop(&mut self) {
		let _ = std::fs::remove_dir_all(&self.0);
	}
}

#[cfg(windows)]
#[test]
fn native_path_metadata_matches_the_open_file_identity() {
	let dir = TempDir::new("identity");
	let path = dir.0.join("file");
	std::fs::write(&path, "content").unwrap();
	let fs = BlockingFs::native();
	let path_meta = fs.metadata(&path).unwrap();
	let file_meta = fs.open(&path).unwrap().metadata().unwrap();
	assert!(path_meta.same_file(&file_meta));
	assert_eq!(path_meta.len(), file_meta.len());
	let missing_identity =
		Metadata::native_with_handle(std::fs::metadata(&path).unwrap(), crate::native::HandleInfo {
			volume_serial: 1,
			file_index:    0,
			nlink:         1,
		});
	assert!(missing_identity.file_id().is_none());
	assert!(!missing_identity.same_file(&path_meta));
	let link = dir.0.join("link");
	if std::os::windows::fs::symlink_file("file", &link).is_ok() {
		assert!(fs.symlink_metadata(&link).unwrap().is_symlink());
		assert!(fs.metadata(&link).unwrap().same_file(&path_meta));
	}
}

#[cfg(unix)]
#[test]
fn native_canonicalize_matches_uucore_modes() {
	let dir = TempDir::new("canon");
	let fs = BlockingFs::native();
	let file = dir.0.join("file");
	std::fs::write(&file, "x").unwrap();
	std::os::unix::fs::symlink("loop-b", dir.0.join("loop-a")).unwrap();
	std::os::unix::fs::symlink("loop-a", dir.0.join("loop-b")).unwrap();
	std::os::unix::fs::symlink("file", dir.0.join("link")).unwrap();

	let opts = |missing| CanonicalizeOptions::new(missing, ResolveMode::Physical);
	assert_eq!(
		fs.canonicalize_with(dir.0.join("link"), &opts(MissingHandling::Existing))
			.unwrap(),
		file
	);
	// Normal: only the last component may be missing, and its parent must be a
	// directory.
	assert_eq!(
		fs.canonicalize_with(dir.0.join("new"), &opts(MissingHandling::Normal))
			.unwrap(),
		dir.0.join("new")
	);
	let err = fs
		.canonicalize_with(dir.0.join("file/new"), &opts(MissingHandling::Normal))
		.unwrap_err();
	assert_eq!(err.raw_os_error(), Some(libc::ENOTDIR));
	// A trailing slash demands a directory.
	let mut slashed = file.clone().into_os_string();
	slashed.push("/");
	let err = fs
		.canonicalize_with(&slashed, &opts(MissingHandling::Existing))
		.unwrap_err();
	assert_eq!(err.raw_os_error(), Some(libc::ENOTDIR));
	let err = fs
		.canonicalize_with(dir.0.join("loop-a"), &opts(MissingHandling::Missing))
		.unwrap_err();
	assert_eq!(err.to_string(), "Too many levels of symbolic links");
	assert_eq!(
		fs.canonicalize_with(
			dir.0.join("link/../file"),
			&CanonicalizeOptions::new(MissingHandling::Existing, ResolveMode::Logical)
		)
		.unwrap(),
		file
	);
}

/// A creation mask stands in for the process umask on host files,
/// directories, and temp files created through the facade, without touching
/// the process umask.
#[cfg(unix)]
#[test]
fn creation_mask_clears_bits_from_host_creations() {
	use std::os::unix::fs::PermissionsExt;

	let dir = TempDir::new("mask");
	let fs = Fs::native().with_creation_mask(Some(0o077)).blocking();
	let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;

	fs.create(dir.0.join("file")).unwrap();
	fs.create_dir(dir.0.join("dir")).unwrap();
	let (temp, _file) = fs
		.create_temp(&dir.0, &TempOptions::new().prefix("t").mode(0o644))
		.unwrap();
	assert_eq!(mode(&dir.0.join("file")), 0o600);
	assert_eq!(mode(&dir.0.join("dir")), 0o700);
	assert_eq!(mode(&temp), 0o600);

	// Opening an existing file never re-applies the mask.
	std::fs::set_permissions(dir.0.join("file"), std::fs::Permissions::from_mode(0o644)).unwrap();
	fs.open_with(dir.0.join("file"), OpenOptions::new().write(true).create(true))
		.unwrap();
	assert_eq!(mode(&dir.0.join("file")), 0o644);

	// A mask looser than the process umask keeps the bits the umask clears,
	// for every kind of entry, and for each directory a recursive create
	// makes.
	let loose = Fs::native().with_creation_mask(Some(0)).blocking();
	loose.create(dir.0.join("open")).unwrap();
	loose.create_dir(dir.0.join("loose")).unwrap();
	loose.create_dir_all(dir.0.join("deep/er")).unwrap();
	loose
		.make_node(dir.0.join("fifo"), crate::NodeKind::Fifo, 0o666)
		.unwrap();
	assert_eq!(mode(&dir.0.join("open")), 0o666);
	assert_eq!(mode(&dir.0.join("loose")), 0o777);
	assert_eq!(mode(&dir.0.join("deep")), 0o777);
	assert_eq!(mode(&dir.0.join("deep/er")), 0o777);
	assert_eq!(mode(&dir.0.join("fifo")), 0o666);
}

/// A creation mask applies as well to an open that creates through `O_CREAT`
/// among its custom flags (with `O_EXCL`, only a new file), whether it writes
/// or only reads: the new file gets exactly its mode less the mask, whatever
/// the process umask, and an existing file keeps its mode. One mask looser
/// than any process umask and one stricter, so the process umask cannot pass
/// for both.
#[cfg(unix)]
#[test]
fn creation_mask_applies_to_a_custom_o_creat() {
	use std::os::unix::fs::PermissionsExt;

	let dir = TempDir::new("mask-custom");
	let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
	let mut creat = OpenOptions::new();
	creat.write(true).custom_flags(libc::O_CREAT);
	let mut excl = OpenOptions::new();
	excl.write(true).custom_flags(libc::O_CREAT | libc::O_EXCL);
	let mut read_creat = OpenOptions::new();
	read_creat.read(true).custom_flags(libc::O_CREAT);
	let mut read_excl = OpenOptions::new();
	read_excl
		.read(true)
		.custom_flags(libc::O_CREAT | libc::O_EXCL);
	let cases = [
		("write, O_CREAT", &creat),
		("write, O_CREAT | O_EXCL", &excl),
		("read, O_CREAT", &read_creat),
		("read, O_CREAT | O_EXCL", &read_excl),
	];
	let mut wrong = Vec::new();
	for (mask, want) in [(0, 0o666), (0o077, 0o600)] {
		let fs = Fs::native().with_creation_mask(Some(mask)).blocking();
		for (index, (label, options)) in cases.into_iter().enumerate() {
			let path = dir.0.join(format!("new-{mask:o}-{index}"));
			match fs.open_with(&path, options) {
				Ok(_) => {
					let got = mode(&path);
					if got != want {
						wrong.push(format!("{label}, mask {mask:o}: mode {got:o}, not {want:o}"));
					}
				},
				Err(err) => wrong.push(format!("{label}, mask {mask:o}: {err} ({:?})", err.kind())),
			}
		}
	}
	// An existing file: `O_CREAT` opens it and keeps its mode, `O_EXCL`
	// refuses it.
	let fs = Fs::native().with_creation_mask(Some(0o077)).blocking();
	let existing = dir.0.join("existing");
	std::fs::write(&existing, "").unwrap();
	std::fs::set_permissions(&existing, std::fs::Permissions::from_mode(0o644)).unwrap();
	fs.open_with(&existing, &creat).unwrap();
	assert_eq!(mode(&existing), 0o644, "O_CREAT on an existing file changed its mode");
	assert_eq!(
		fs.open_with(&existing, &excl)
			.map(drop)
			.map_err(|err| err.kind()),
		Err(io::ErrorKind::AlreadyExists),
		"O_CREAT | O_EXCL on an existing file"
	);
	assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn descriptor_overlay_shares_the_pinned_file() {
	let dir = TempDir::new("mount");
	let path = dir.0.join("backing");
	std::fs::write(&path, "abcdef").unwrap();
	let pinned = File::from(std::fs::File::open(&path).unwrap());
	let fs = BlockingFs::native().mount_file("/dev/fd/77", pinned);

	let mut first = [0; 3];
	fs.open("/dev/fd/77")
		.unwrap()
		.read_exact(&mut first)
		.unwrap();
	let mut rest = String::new();
	fs.open("/dev/fd/77")
		.unwrap()
		.read_to_string(&mut rest)
		.unwrap();
	assert_eq!((&first, rest.as_str()), (b"abc", "def"));
	assert_eq!(fs.metadata("/dev/fd/77").unwrap().len(), 6);
	assert!(!fs.is_native_local("/dev/fd/77"));
	assert!(fs.remove_file("/dev/fd/77").is_err());
	assert!(path.exists());
}

/// A native walker must not bypass a descriptor mounted below its root.
#[test]
fn descriptor_overlays_disable_native_fast_paths_for_ancestors() {
	let dir = TempDir::new("mount-scope");
	let scope = dir.0.join("scope");
	let path = scope.join("mounted");
	let backing = std::fs::File::create(dir.0.join("backing")).unwrap();
	let plain = Fs::native();
	let mounted = plain.mount_file(&path, File::from(backing));

	assert!(plain.is_native_local(&dir.0));
	assert!(!mounted.is_native_local(&dir.0));
	assert!(!mounted.is_native_local(&scope));
	assert!(!mounted.is_native_local(&path));
	assert!(mounted.is_native_local(scope.join("mount")));
	assert!(mounted.is_native_local(dir.0.join("unrelated")));
	assert!(!mounted.blocking().is_native_local(&scope));
}

/// A host file opened through a cancelled view fails its reads with the
/// cancellation error, never `Interrupted` (which std read loops retry
/// forever); so does a whole-file `read`. The same file through a view
/// without a token reads as before, and a whole-file read through a
/// cancellable view is still one allocation of the file's size.
#[test]
fn host_reads_through_a_cancelled_view_fail_with_the_cancellation_error() {
	let dir = TempDir::new("host-cancel");
	let path = dir.0.join("data");
	std::fs::write(&path, vec![b'x'; 300_000]).unwrap();
	let token = CancellationToken::new();
	let plain = BlockingFs::native();
	let scoped = plain.with_cancellation(token.clone());

	let mut contents = Vec::new();
	scoped
		.open(&path)
		.unwrap()
		.read_to_end(&mut contents)
		.unwrap();
	assert_eq!(contents.len(), 300_000);
	assert_eq!(contents.capacity(), 300_000, "sized from the file, not grown by doubling");
	assert_eq!(scoped.read(&path).unwrap().len(), 300_000);

	let mut opened_before = scoped.open(&path).unwrap();
	token.cancel();
	let errors = [
		opened_before.read(&mut [0; 8]).unwrap_err(),
		scoped
			.open(&path)
			.unwrap()
			.read_to_end(&mut Vec::new())
			.unwrap_err(),
		scoped.read(&path).unwrap_err(),
	];
	for err in errors {
		assert!(is_cancelled(&err), "{err}");
		assert_ne!(err.kind(), io::ErrorKind::Interrupted);
	}

	assert_eq!(plain.read(&path).unwrap().len(), 300_000);
	let mut text = String::new();
	plain
		.open(&path)
		.unwrap()
		.read_to_string(&mut text)
		.unwrap();
	assert_eq!(text.len(), 300_000);
}

/// A FIFO open about to start on this thread, for another thread to act on
/// (connect the other end, cancel the open) once the open waits.
///
/// On Linux the open runs through [`OpenMark::run`] on one CPU fewer than
/// this thread has, one such open at a time ([`MARKED_OPENS`]). A new thread
/// starts on the CPUs of the thread that starts it, and only the helpers of
/// such opens run on exactly those; the helpers of earlier ones (left in
/// `open` by a cancel nothing could release) started before [`Self::new`].
/// So the open's helper is the one thread started since that does, whatever
/// its name. Without CPUs to mark it by (one CPU, or a CPU change that is
/// refused or does not hold), the wait is the time it was.
#[cfg(unix)]
struct FifoOpenWait {
	/// The opening thread.
	#[cfg(target_os = "linux")]
	opener: libc::pid_t,
	/// The threads alive before the open: its helper is not among them.
	#[cfg(target_os = "linux")]
	before: Vec<libc::pid_t>,
	/// The CPUs the open runs on; `None` when this thread has one CPU or may
	/// not change its CPUs.
	#[cfg(target_os = "linux")]
	marked: Option<libc::cpu_set_t>,
}

/// Lets one marked FIFO open run at a time: opens of tests that run at once
/// would get the same CPUs.
#[cfg(target_os = "linux")]
static MARKED_OPENS: Mutex<()> = Mutex::new(());

/// Runs the open of a [`FifoOpenWait`] on the CPUs that mark its helper.
#[cfg(unix)]
struct OpenMark {
	/// The opening thread's CPUs, and the open's.
	#[cfg(target_os = "linux")]
	cpus:           Option<(libc::cpu_set_t, libc::cpu_set_t)>,
	/// Held from [`FifoOpenWait::new`] until the opening thread has its own
	/// CPUs back.
	#[cfg(target_os = "linux")]
	_one_at_a_time: parking_lot::MutexGuard<'static, ()>,
}

#[cfg(target_os = "linux")]
impl FifoOpenWait {
	/// Taken on the thread that is about to open the FIFO.
	fn new() -> (Self, OpenMark) {
		let one_at_a_time = MARKED_OPENS.lock();
		let cpus = cpus_of(0).and_then(|all| {
			let marked = less_one_cpu(&all)?;
			// The change must hold: it is undone at once, and made again for
			// the open.
			let holds = set_cpus(&marked) && cpus_of(0).is_some_and(|now| same_cpus(&now, &marked));
			// A thread this one starts next must not inherit the marked CPUs.
			assert!(set_cpus(&all), "could not give this thread its CPUs back");
			holds.then_some((all, marked))
		});
		let wait = Self {
			opener: current_thread_id(),
			before: thread_ids(),
			marked: cpus.map(|(_, marked)| marked),
		};
		(wait, OpenMark { cpus, _one_at_a_time: one_at_a_time })
	}

	/// Whether thread `tid` may be the open's helper: started since
	/// [`Self::new`], on the open's CPUs, `marked`.
	fn is_helper(&self, tid: libc::pid_t, marked: &libc::cpu_set_t) -> bool {
		!self.before.contains(&tid) && cpus_of(tid).is_some_and(|cpus| same_cpus(&cpus, marked))
	}
}

#[cfg(all(unix, not(target_os = "linux")))]
impl FifoOpenWait {
	/// Taken on the thread that is about to open the FIFO.
	const fn new() -> (Self, OpenMark) {
		(Self {}, OpenMark {})
	}
}

#[cfg(unix)]
#[cfg_attr(
	not(target_os = "linux"),
	allow(clippy::unused_self, reason = "without /proc the waits are fixed times")
)]
impl FifoOpenWait {
	/// Returns once the open waits for the other end: the opener sleeps, and
	/// so does the open's helper (in its `open`). Without `/proc`, or without
	/// CPUs to mark the helper by, after 150 ms instead.
	fn wait(&self) {
		#[cfg(target_os = "linux")]
		if let Some(marked) = &self.marked {
			wait_for("the FIFO open waiting for the other end", || {
				asleep(self.opener)
					&& thread_ids()
						.into_iter()
						.any(|tid| self.is_helper(tid, marked) && asleep(tid))
			});
			return;
		}
		#[cfg(target_os = "linux")]
		eprintln!("no CPUs to mark the FIFO open's helper by: waiting 150 ms instead");
		std::thread::sleep(Duration::from_millis(150));
	}

	/// Returns once the opener has read every byte written to `fifo` (this
	/// thread's end) and sleeps, waiting for more. Without `/proc`, after
	/// 200 ms instead.
	fn wait_until_drained(&self, fifo: &std::fs::File) {
		#[cfg(target_os = "linux")]
		wait_for("the reader waiting for more after reading everything", || {
			unread(fifo) == 0 && asleep(self.opener)
		});
		#[cfg(not(target_os = "linux"))]
		{
			let _ = fifo;
			std::thread::sleep(Duration::from_millis(200));
		}
	}
}

#[cfg(unix)]
#[cfg_attr(
	not(target_os = "linux"),
	allow(clippy::unused_self, reason = "without /proc no CPUs mark the helper")
)]
impl OpenMark {
	/// Runs `open`, the FIFO open, on the CPUs that mark its helper; the
	/// opening thread gets its own back once `open` returns.
	fn run<T>(self, open: impl FnOnce() -> T) -> T {
		#[cfg(target_os = "linux")]
		if let Some((_, marked)) = &self.cpus {
			assert!(set_cpus(marked), "sched_setaffinity: {}", io::Error::last_os_error());
		}
		open()
	}
}

#[cfg(target_os = "linux")]
impl Drop for OpenMark {
	/// Gives the opening thread its own CPUs back, before the next marked
	/// open may start.
	fn drop(&mut self) {
		if let Some((all, _)) = &self.cpus
			&& !set_cpus(all)
			&& !std::thread::panicking()
		{
			panic!("could not give the opening thread its CPUs back: {}", io::Error::last_os_error());
		}
	}
}

/// Whether a thread named `name` sleeps within three seconds, polled with
/// pauses from 1 ms up to 20 ms on the runtime's timer. Without `/proc`,
/// `true` after 200 ms instead.
#[cfg(unix)]
async fn named_thread_sleeps(name: &str) -> bool {
	#[cfg(target_os = "linux")]
	{
		let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
		let named_asleep = |tid: libc::pid_t| thread_name(tid) == name && asleep(tid);
		let mut backoff = Backoff::new();
		while !thread_ids().into_iter().any(named_asleep) {
			if tokio::time::Instant::now() >= deadline {
				return false;
			}
			tokio::time::sleep(backoff.pause()).await;
		}
		true
	}
	#[cfg(not(target_os = "linux"))]
	{
		let _ = name;
		tokio::time::sleep(Duration::from_millis(200)).await;
		true
	}
}

/// The id of the calling thread.
#[cfg(target_os = "linux")]
fn current_thread_id() -> libc::pid_t {
	// SAFETY: `gettid` has no preconditions.
	unsafe { libc::gettid() }
}

/// The ids of this process's threads.
#[cfg(target_os = "linux")]
fn thread_ids() -> Vec<libc::pid_t> {
	std::fs::read_dir("/proc/self/task")
		.unwrap()
		.filter_map(|entry| entry.unwrap().file_name().to_str()?.parse().ok())
		.collect()
}

/// The name of this process's thread `tid`; empty once it has exited.
#[cfg(target_os = "linux")]
fn thread_name(tid: libc::pid_t) -> String {
	let comm = std::fs::read_to_string(format!("/proc/self/task/{tid}/comm")).unwrap_or_default();
	comm.trim_end().to_owned()
}

/// Whether this process's thread `tid` sleeps (state `S`), as a thread that
/// waits in a call or is parked does.
#[cfg(target_os = "linux")]
fn asleep(tid: libc::pid_t) -> bool {
	let stat = std::fs::read_to_string(format!("/proc/self/task/{tid}/stat")).unwrap_or_default();
	// The name, in parentheses, may hold anything: the state follows the last
	// `)`.
	stat
		.rsplit_once(')')
		.is_some_and(|(_, rest)| rest.trim_start().starts_with('S'))
}

/// The CPUs this process's thread `tid` may run on (`0`: the calling
/// thread); `None` when they cannot be read.
#[cfg(target_os = "linux")]
fn cpus_of(tid: libc::pid_t) -> Option<libc::cpu_set_t> {
	// SAFETY: a `cpu_set_t` is plain bits; all zeros is the empty set.
	let mut cpus: libc::cpu_set_t = unsafe { std::mem::zeroed() };
	// SAFETY: `cpus` is valid for writes of one `cpu_set_t` for the call.
	let read = unsafe { libc::sched_getaffinity(tid, size_of::<libc::cpu_set_t>(), &raw mut cpus) };
	(read == 0).then_some(cpus)
}

/// Lets the calling thread run on `cpus` only; `false` when it may not.
#[cfg(target_os = "linux")]
fn set_cpus(cpus: &libc::cpu_set_t) -> bool {
	// SAFETY: `cpus` is valid for reads of one `cpu_set_t` for the call.
	unsafe { libc::sched_setaffinity(0, size_of::<libc::cpu_set_t>(), cpus) == 0 }
}

/// Whether `a` and `b` hold the same CPUs.
#[cfg(target_os = "linux")]
fn same_cpus(a: &libc::cpu_set_t, b: &libc::cpu_set_t) -> bool {
	// SAFETY: `CPU_EQUAL` only reads both sets.
	unsafe { libc::CPU_EQUAL(a, b) }
}

/// `all` without its lowest CPU; `None` when that leaves none.
#[cfg(target_os = "linux")]
fn less_one_cpu(all: &libc::cpu_set_t) -> Option<libc::cpu_set_t> {
	let bits = 8 * size_of::<libc::cpu_set_t>();
	// SAFETY: `CPU_ISSET` only reads `all`, at a bit within it.
	let lowest = (0..bits).find(|&cpu| unsafe { libc::CPU_ISSET(cpu, all) })?;
	let mut less = *all;
	// SAFETY: `lowest` is a bit within `less`.
	unsafe { libc::CPU_CLR(lowest, &mut less) };
	// SAFETY: `CPU_COUNT` only reads `less`.
	(unsafe { libc::CPU_COUNT(&less) } > 0).then_some(less)
}

/// Bytes written to the pipe or FIFO of `file` and not read yet.
#[cfg(target_os = "linux")]
fn unread(file: &std::fs::File) -> libc::c_int {
	use std::os::fd::AsRawFd;
	let mut bytes: libc::c_int = 0;
	// SAFETY: `FIONREAD` stores one `int` through the pointer, valid for the
	// call; the descriptor is borrowed from `file` for the call.
	let done = unsafe { libc::ioctl(file.as_raw_fd(), libc::FIONREAD, &raw mut bytes) };
	assert_eq!(done, 0, "FIONREAD: {}", io::Error::last_os_error());
	bytes
}

/// Polls `ready` until it holds, with pauses from 1 ms up to 20 ms; fails
/// after 20 seconds, naming `what` it never saw.
#[cfg(target_os = "linux")]
fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
	let deadline = std::time::Instant::now() + Duration::from_secs(20);
	let mut backoff = Backoff::new();
	while !ready() {
		assert!(std::time::Instant::now() < deadline, "never saw {what}");
		std::thread::sleep(backoff.pause());
	}
}

/// The pauses between the checks of a wait only polling can see: 1 ms at
/// first, twice as long after each failed check, and at most 20 ms, so a
/// long wait costs almost no CPU.
#[cfg(target_os = "linux")]
struct Backoff(Duration);

#[cfg(target_os = "linux")]
impl Backoff {
	const fn new() -> Self {
		Self(Duration::from_millis(1))
	}

	/// The pause before the next check; it doubles the one after, up to
	/// 20 ms.
	fn pause(&mut self) -> Duration {
		let pause = self.0;
		self.0 = (pause * 2).min(Duration::from_millis(20));
		pause
	}
}

/// Through a cancellable view, opening a FIFO waits for a writer as a
/// blocking open does, so even a reader of the bare descriptor (an external
/// child, `$(< f)`) gets a late writer's data. When no writer comes, the open
/// fails once the token fires and leaves no reader behind for a later writer.
#[cfg(unix)]
#[test]
fn fifo_opens_through_a_cancellable_view_wait_for_a_writer_and_observe_the_token() {
	let dir = TempDir::new("fifo-cancel");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());

	let writer_path = fifo.clone();
	let (open, mark) = FifoOpenWait::new();
	let writer = std::thread::spawn(move || {
		// A late writer: it comes once the open waits for it.
		open.wait();
		std::fs::write(writer_path, "hi").unwrap();
	});
	let opened = mark.run(|| scoped.open(&fifo)).unwrap();
	let mut descriptor = opened.native().unwrap();
	let mut text = String::new();
	descriptor.read_to_string(&mut text).unwrap();
	writer.join().unwrap();
	assert_eq!(text, "hi");
	drop(opened);

	let (open, mark) = FifoOpenWait::new();
	let canceller = std::thread::spawn(move || {
		// The cancel comes once the open waits for a writer.
		open.wait();
		token.cancel();
	});
	// No other test's process spawn or fork is under way while the open waits
	// ([`SPAWNS`]): a child's copy of the writer above would end it, as would
	// a drop's copy of the descriptor table made while the writer was open,
	// which is closed first (`fifo_seam::wait_for_table_copies`). The time
	// the open takes is counted from then, not from before a wait for the
	// lock.
	let no_spawn = SPAWNS.read();
	crate::fs::fifo_seam::wait_for_table_copies();
	let started = std::time::Instant::now();
	let err = mark.run(|| scoped.open(&fifo)).unwrap_err();
	drop(no_spawn);
	canceller.join().unwrap();
	assert!(is_cancelled(&err), "{err}");
	assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
	assert!(!fifo_has_reader(&fifo), "a reader was left open");
}

/// A cancel releases a waiting FIFO open by opening the FIFO for writing,
/// which this process may not do to a FIFO it can only read. Such an open
/// must still return as a blocking open does: as soon as a writer connects,
/// before it writes (a producer may wait for the consumer to act first). It
/// hands back a blocking descriptor that reads all of the writer's data, and
/// a cancel still ends the open.
#[cfg(unix)]
#[test]
fn fifo_this_process_cannot_write_still_opens_on_connect_and_observes_the_token() {
	use std::{
		io::Write,
		os::unix::{ffi::OsStrExt, fs::PermissionsExt},
		sync::mpsc,
	};
	let set_mode = |path: &std::path::Path, mode: u32| {
		std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
	};
	let dir = TempDir::new("fifo-read-only");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	set_mode(&fifo, 0o400);
	let c_path = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
	// SAFETY: `c_path` is a NUL-terminated string alive for the call.
	if unsafe { libc::faccessat(libc::AT_FDCWD, c_path.as_ptr(), libc::W_OK, libc::AT_EACCESS) } == 0
	{
		eprintln!(
			"skipped: this process may write a mode 0400 FIFO (root), so the case cannot arise"
		);
		return;
	}
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());

	// The writer connects once the open waits for it, writes only once the
	// reader's open has returned, and holds its second write until the reader
	// has read the first and waits for more, so a descriptor left
	// non-blocking fails that read with `WouldBlock`.
	let (opened_tx, opened_rx) = mpsc::channel::<()>();
	let writer_path = fifo.clone();
	let (open, mark) = FifoOpenWait::new();
	let writer = std::thread::spawn(move || {
		open.wait();
		set_mode(&writer_path, 0o600);
		let mut file = std::fs::OpenOptions::new()
			.write(true)
			.open(&writer_path)
			.unwrap();
		set_mode(&writer_path, 0o400);
		let waited = opened_rx.recv_timeout(Duration::from_secs(2));
		file.write_all(b"h").unwrap();
		open.wait_until_drained(&file);
		file.write_all(b"i").unwrap();
		waited
	});
	let opened = mark.run(|| scoped.open(&fifo)).unwrap();
	let _ = opened_tx.send(());
	let mut descriptor = opened.native().unwrap();
	let mut text = String::new();
	descriptor.read_to_string(&mut text).unwrap();
	let waited = writer.join().unwrap();
	assert!(waited.is_ok(), "the open waited for the writer's first byte, not its connection");
	assert_eq!(text, "hi");
	drop(opened);

	let (open, mark) = FifoOpenWait::new();
	let canceller = std::thread::spawn(move || {
		// The cancel comes once the open waits for a writer.
		open.wait();
		token.cancel();
	});
	let started = std::time::Instant::now();
	let err = mark.run(|| scoped.open(&fifo)).unwrap_err();
	canceller.join().unwrap();
	assert!(is_cancelled(&err), "{err}");
	assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
}

/// An async whole-file read of a host file under a token can wait without
/// yielding: `Fs::read` for a FIFO's writer that never comes,
/// `File::read_to_end_async` for data from a writer that connected and never
/// writes. On a current-thread runtime the task that cancels the token then
/// never ran, so the read never ended. Both end at the token now.
#[cfg(unix)]
#[test]
fn async_whole_file_reads_end_at_the_token_on_a_current_thread_runtime() {
	use std::sync::mpsc;
	let dir = TempDir::new("fifo-current-thread");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();

	for idle_writer in [false, true] {
		let token = CancellationToken::new();
		let writer = idle_writer.then(|| {
			let path = fifo.clone();
			std::thread::spawn(move || std::fs::OpenOptions::new().write(true).open(path).unwrap())
		});
		let (done_tx, done_rx) = mpsc::channel();
		let (path, task_token) = (fifo.clone(), token.clone());
		// The runtime's blocking pool, where the read waits, by a name of its
		// own.
		let pool = format!("fifo-read-{}", u8::from(idle_writer));
		std::thread::spawn(move || {
			let runtime = tokio::runtime::Builder::new_current_thread()
				.enable_all()
				.thread_name(pool.clone())
				.build()
				.unwrap();
			let result = runtime.block_on(async move {
				let fs = Fs::native().with_cancellation(task_token.clone());
				let canceller = tokio::spawn(async move {
					// The cancel comes once the read waits on the blocking pool,
					// for the writer or for its data.
					let waited = named_thread_sleeps(&pool).await;
					task_token.cancel();
					waited
				});
				let read = async {
					if idle_writer {
						fs.open(&path)
							.await?
							.read_to_end_async(&mut Vec::new())
							.await
					} else {
						fs.read(&path).await.map(|contents| contents.len())
					}
				}
				.await;
				(read, canceller.await.unwrap())
			});
			let _ = done_tx.send(result);
		});
		let result = done_rx.recv_timeout(Duration::from_secs(5));
		// Ends a read that ignored the runtime's cancellation.
		token.cancel();
		if let Some(writer) = writer {
			drop(writer.join().unwrap());
		}
		let (read, waited) =
			result.unwrap_or_else(|_| panic!("idle_writer={idle_writer}: the read ignored its token"));
		assert!(waited, "idle_writer={idle_writer}: the read was never seen waiting");
		let err = read.unwrap_err();
		assert!(is_cancelled(&err), "idle_writer={idle_writer}: {err}");
	}
}

/// `Fs::write` to a host FIFO waits for room while the reader drains it.
/// On a current-thread runtime that reader is a task on the same thread, so
/// a write inline in the async fn holds the only thread and the reader never
/// runs: the write must run off the runtime worker.
#[cfg(unix)]
#[test]
fn async_write_to_a_fifo_lets_a_reader_on_the_same_runtime_drain_it() {
	use std::{io::Read as _, os::unix::fs::OpenOptionsExt as _, sync::mpsc};

	const TOTAL: usize = 1 << 20;
	let dir = TempDir::new("fifo-async-write");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let reader = std::fs::OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(&fifo)
		.unwrap();
	let (done_tx, done_rx) = mpsc::channel();
	let path = fifo;
	std::thread::spawn(move || {
		let runtime = tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.build()
			.unwrap();
		let result = runtime.block_on(async move {
			let drain = async {
				let mut reader = reader;
				let mut got = 0;
				let mut buf = vec![0; 64 << 10];
				// A non-blocking FIFO read gives 0 until a writer opens, and
				// would-block once one has: both mean "not yet" until all of
				// it arrived. The reader stays open throughout, so the write's
				// open finds it.
				while got < TOTAL {
					match reader.read(&mut buf) {
						Ok(n) if n > 0 => got += n,
						Ok(_) => tokio::time::sleep(Duration::from_millis(1)).await,
						Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
							tokio::time::sleep(Duration::from_millis(1)).await;
						},
						Err(e) => panic!("{e}"),
					}
				}
				got
			};
			let fs = Fs::native();
			let (written, got) = tokio::join!(fs.write(&path, vec![b'x'; TOTAL]), drain);
			written.map(|()| got)
		});
		let _ = done_tx.send(result);
	});
	let got = done_rx
		.recv_timeout(Duration::from_secs(10))
		.expect("DEADLINE fired: the FIFO write held the runtime's only thread")
		.unwrap();
	assert_eq!(got, TOTAL);
}

/// A FIFO opened non-blocking (`dd iflag=nonblock`) must read without
/// waiting. On Linux such a FIFO with no writer reports no readiness, so a
/// read that first waited for readiness blocked until the token fired
/// instead of returning EOF at once.
#[cfg(unix)]
#[test]
fn fifo_opened_non_blocking_reads_without_waiting() {
	let dir = TempDir::new("fifo-nonblock");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());
	let mut options = OpenOptions::new();
	options.read(true).custom_flags(libc::O_NONBLOCK);
	let mut file = scoped.open_with(&fifo, &options).unwrap();

	// Ends a read that waits for readiness, two seconds in; a read that has
	// returned ends this wait at once.
	let (returned_tx, returned_rx) = std::sync::mpsc::channel::<()>();
	let canceller = std::thread::spawn(move || {
		let _ = returned_rx.recv_timeout(Duration::from_secs(2));
		token.cancel();
	});
	let started = std::time::Instant::now();
	let read = file.read(&mut [0; 8]);
	let elapsed = started.elapsed();
	drop(returned_tx);
	assert_eq!(read.ok(), Some(0), "EOF at once");
	assert!(elapsed < Duration::from_secs(1), "{elapsed:?}");
	canceller.join().unwrap();
}

/// A write-only open of a FIFO (`echo hi > f`) waits for a reader. Through a
/// cancellable view it still hands the reader its data, and with no reader it
/// fails once the token fires. With mode 0600 a non-blocking read open
/// releases the wait, so no writer is left behind: a later reader reads EOF at
/// once instead of waiting. Mode 0200, which this process may not read,
/// cannot be released, and the open still ends.
#[cfg(unix)]
#[test]
fn fifo_write_opens_through_a_cancellable_view_wait_for_a_reader_and_observe_the_token() {
	use std::os::unix::{ffi::OsStrExt, fs::PermissionsExt};
	for mode in [0o600, 0o200] {
		let dir = TempDir::new("fifo-write");
		let fifo = dir.0.join("fifo");
		BlockingFs::native()
			.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
			.unwrap();
		std::fs::set_permissions(&fifo, std::fs::Permissions::from_mode(mode)).unwrap();
		let c_path = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
		// SAFETY: `c_path` is a NUL-terminated string alive for the call.
		let readable =
			unsafe { libc::faccessat(libc::AT_FDCWD, c_path.as_ptr(), libc::R_OK, libc::AT_EACCESS) }
				== 0;
		if mode == 0o200 && readable {
			eprintln!("skipped mode 0200: this process may read it (root), so the case cannot arise");
			continue;
		}
		let token = CancellationToken::new();
		let scoped = BlockingFs::native().with_cancellation(token.clone());
		let mut redirect = OpenOptions::new();
		redirect.write(true).create(true).truncate(true);

		let reader_path = fifo.clone();
		let (open, mark) = FifoOpenWait::new();
		let reader = std::thread::spawn(move || {
			// The reader comes once the write open waits for it.
			open.wait();
			let set = |mode| {
				std::fs::set_permissions(&reader_path, std::fs::Permissions::from_mode(mode)).unwrap();
			};
			set(0o600);
			let mut file = std::fs::File::open(&reader_path).unwrap();
			set(mode);
			let mut text = String::new();
			file.read_to_string(&mut text).unwrap();
			text
		});
		let mut writer = mark.run(|| scoped.open_with(&fifo, &redirect)).unwrap();
		writer.write_all(b"hi").unwrap();
		drop(writer);
		assert_eq!(reader.join().unwrap(), "hi", "mode {mode:o}");

		let (open, mark) = FifoOpenWait::new();
		let canceller = std::thread::spawn(move || {
			// The cancel comes once the open waits for a reader.
			open.wait();
			token.cancel();
		});
		// No other test's process spawn or fork is under way while the open
		// waits ([`SPAWNS`]): a child's copy of the reader above would end it,
		// as would a drop's copy of the descriptor table made while the reader
		// was open, which is closed first (`fifo_seam::wait_for_table_copies`).
		// The time the open takes is counted from then.
		let no_spawn = SPAWNS.read();
		crate::fs::fifo_seam::wait_for_table_copies();
		let started = std::time::Instant::now();
		let err = mark.run(|| scoped.open_with(&fifo, &redirect)).unwrap_err();
		drop(no_spawn);
		canceller.join().unwrap();
		assert!(is_cancelled(&err), "mode {mode:o}: {err}");
		assert!(started.elapsed() < Duration::from_secs(2), "mode {mode:o}: {:?}", started.elapsed());
		if mode == 0o600 {
			assert!(!fifo_has_writer(&fifo), "mode {mode:o}: a writer was left open");
		}
	}
}

/// Records what a [`ChangeSink`] is told, as `name: before -> after` lines
/// (`-` for no file), and refuses paths named `ignored`.
#[derive(Default)]
struct ChangeLog(Mutex<Vec<String>>);

impl ChangeSink for ChangeLog {
	fn wants(&self, path: &Path) -> bool {
		path.file_name() != Some(OsStr::new("ignored"))
	}

	fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
		let text = |side: Option<Vec<u8>>| {
			side.map_or_else(|| "-".to_owned(), |b| String::from_utf8(b).unwrap())
		};
		let name = path.file_name().unwrap().to_string_lossy().into_owned();
		self
			.0
			.lock()
			.push(format!("{name}: {} -> {}", text(before), text(after)));
	}
}

impl ChangeLog {
	/// What one unit of work on `dir` reports, sorted.
	fn of(work: impl FnOnce(&BlockingFs)) -> Vec<String> {
		let log = Arc::new(Self::default());
		let fs = Fs::native().with_change_sink(log.clone()).blocking();
		work(&fs.begin_changes());
		let mut lines = std::mem::take(&mut *log.0.lock());
		lines.sort();
		lines
	}
}

#[test]
fn change_scope_does_not_snapshot_files_the_read_guard_refuses() {
	let dir = TempDir::new("change-read-guard");
	let held = dir.0.join("held");
	let control = dir.0.join("control");
	std::fs::write(&held, "old").unwrap();
	std::fs::write(&control, "old").unwrap();
	let log = Arc::new(ChangeLog::default());
	let fs = Fs::native()
		.with_native_read_guard(
			|path| {
				if path.file_name() == Some(OsStr::new("held")) {
					Err(io::ErrorKind::PermissionDenied.into())
				} else {
					Ok(())
				}
			},
			|| true,
		)
		.with_change_sink(log.clone())
		.begin_changes();

	fs.note_change(&dir.0);
	std::fs::write(&held, "new").unwrap();
	std::fs::write(&control, "new").unwrap();
	drop(fs);

	assert_eq!(log.0.lock().as_slice(), ["control: old -> new"]);
}

#[test]
fn change_scope_reports_net_file_changes_once_its_views_are_dropped() {
	let dir = TempDir::new("changes");
	let at = |name: &str| dir.0.join(name);
	for name in ["edited", "appended", "removed", "untouched", "same", "ignored"] {
		std::fs::write(at(name), name).unwrap();
	}
	std::fs::write(at("binary"), b"\0old").unwrap();

	let lines = ChangeLog::of(|fs| {
		// A temporary file renamed over its target is one change, of the target.
		let (temp, mut file) = fs.create_temp(&dir.0, &TempOptions::new()).unwrap();
		file.write_all(b"rewritten").unwrap();
		drop(file);
		fs.rename(&temp, at("edited")).unwrap();
		let mut append = fs
			.open_with(at("appended"), OpenOptions::new().append(true))
			.unwrap();
		append.write_all(b"+more").unwrap();
		fs.remove_file(at("removed")).unwrap();
		fs.write(at("created"), "new").unwrap();
		fs.write(at("same"), "same").unwrap();
		fs.write(at("ignored"), "changed").unwrap();
		fs.write(at("binary"), b"\0new").unwrap();
		fs.copy(at("untouched"), at("copied")).unwrap();
	});

	assert_eq!(lines, [
		"appended: appended -> appended+more",
		"copied: - -> untouched",
		"created: - -> new",
		"edited: edited -> rewritten",
		"removed: removed -> -",
	]);
}

/// Read-only custom opens still report the files they create or truncate.
#[cfg(target_os = "linux")]
#[test]
fn read_only_custom_creates_and_truncates_are_reported_as_file_changes() {
	let dir = TempDir::new("changes-read-only");
	let created = dir.0.join("created");
	let truncated = dir.0.join("truncated");
	std::fs::write(&truncated, "old").unwrap();
	let lines = ChangeLog::of(|fs| {
		fs.open_with(&created, OpenOptions::new().read(true).custom_flags(libc::O_CREAT))
			.unwrap();
		fs.open_with(&truncated, OpenOptions::new().read(true).custom_flags(libc::O_TRUNC))
			.unwrap();
	});
	assert_eq!(lines, ["created: - -> ", "truncated: old -> "]);
}

#[test]
fn change_scope_reports_the_files_of_moved_and_removed_directories() {
	let dir = TempDir::new("change-dirs");
	std::fs::create_dir_all(dir.0.join("old/sub")).unwrap();
	std::fs::create_dir(dir.0.join("gone")).unwrap();
	std::fs::write(dir.0.join("old/a"), "a").unwrap();
	std::fs::write(dir.0.join("old/sub/b"), "b").unwrap();
	std::fs::write(dir.0.join("gone/c"), "c").unwrap();

	let lines = ChangeLog::of(|fs| {
		fs.rename(dir.0.join("old"), dir.0.join("new")).unwrap();
		// A caller removing a tree by descriptor declares it first.
		fs.note_change(dir.0.join("gone"));
		std::fs::remove_dir_all(dir.0.join("gone")).unwrap();
	});

	// Each moved file is reported at both of its paths.
	assert_eq!(lines, ["a: - -> a", "a: a -> -", "b: - -> b", "b: b -> -", "c: c -> -"]);
}

/// Reads `n` bytes of `file` as text.
#[cfg(unix)]
fn take(mut file: &File, n: usize) -> String {
	let mut buf = vec![0; n];
	file.read_exact(&mut buf).unwrap();
	String::from_utf8(buf).unwrap()
}

/// `cat f f`, `paste f f`: the opens a unit of work shares one file between
/// keep their own positions and access, as separate opens would.
#[cfg(unix)]
#[test]
fn opens_sharing_a_pooled_file_keep_their_own_positions_and_access() {
	let dir = TempDir::new("pool-opens");
	let path = dir.0.join("file");
	std::fs::write(&path, "abcdef").unwrap();
	let fs = BlockingFs::native().begin_changes();

	let first = fs.open(&path).unwrap();
	assert_eq!(take(&first, 3), "abc");
	let second = fs.open(&path).unwrap();
	assert_eq!(take(&second, 2), "ab");
	assert_eq!(take(&first, 3), "def");

	// A truncating writer needs more access than the readers' file has.
	let writer = fs
		.open_with(&path, OpenOptions::new().write(true).truncate(true))
		.unwrap();
	(&writer).write_all(b"xyz").unwrap();
	assert_eq!(take(&second, 1), "z");
	// A reader served by the writer's file still cannot write.
	let reader = fs.open(&path).unwrap();
	let denied = (&reader).write(b"!").unwrap_err();
	assert_eq!(denied.raw_os_error(), Some(libc::EBADF));
	assert_eq!(take(&reader, 3), "xyz");
	// A truncating open the writer's file serves truncates it too.
	let again = fs
		.open_with(&path, OpenOptions::new().write(true).truncate(true))
		.unwrap();
	(&again).write_all(b"1").unwrap();
	let exclusive = fs.open_with(&path, OpenOptions::new().write(true).create_new(true));
	assert_eq!(exclusive.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
	assert_eq!(std::fs::read_to_string(&path).unwrap(), "1");
}

/// `tail -F` after a rotation: a path that names another file by now, or
/// whose mode changed, opens as a fresh open would.
#[cfg(unix)]
#[test]
fn a_pooled_path_replaced_or_made_unreadable_opens_afresh() {
	use std::os::unix::fs::PermissionsExt;

	let dir = TempDir::new("pool-stale");
	let path = dir.0.join("log");
	std::fs::write(&path, "old").unwrap();
	let fs = BlockingFs::native().begin_changes();
	let held = fs.open(&path).unwrap();

	std::fs::write(dir.0.join("rotated"), "new").unwrap();
	std::fs::rename(dir.0.join("rotated"), &path).unwrap();
	assert_eq!(fs.read_to_string(&path).unwrap(), "new");
	assert_eq!(take(&held, 3), "old");

	std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o200)).unwrap();
	// SAFETY: plain ID query.
	if unsafe { libc::geteuid() } != 0 {
		assert_eq!(fs.open(&path).unwrap_err().kind(), io::ErrorKind::PermissionDenied);
	}
}

/// A child's stdio or a `flock` gets a descriptor of its own: it continues
/// from the open's position, moves no other open, and its lock ends when the
/// file closes, though the pool still holds the path.
#[cfg(unix)]
#[test]
fn the_descriptor_of_a_pooled_open_is_its_own() {
	let dir = TempDir::new("pool-native");
	let path = dir.0.join("file");
	std::fs::write(&path, "abcdef").unwrap();
	let fs = BlockingFs::native().begin_changes();

	let reader = fs.open(&path).unwrap();
	assert_eq!(take(&reader, 2), "ab");
	let other = fs.open(&path).unwrap();
	let mut native = reader.into_native().unwrap();
	let mut rest = String::new();
	native.read_to_string(&mut rest).unwrap();
	assert_eq!(rest, "cdef");
	assert_eq!(take(&other, 6), "abcdef");

	let locker = fs
		.open_with(&path, OpenOptions::new().read(true).write(true))
		.unwrap();
	locker.native().unwrap().lock().unwrap();
	drop(locker);
	let _reopened = fs.open(&path).unwrap();
	std::fs::File::open(&path).unwrap().try_lock().unwrap();
}

/// `sort`'s spill files: a pooled file removed through the view closes at
/// once, so its space is freed while the command still runs. The count goes
/// by device and inode ([`descriptors_on`]), and a file's inode number goes
/// to the next file made once the file is freed: a second name, made before
/// the removal, keeps the file, so no other test's new file takes its number
/// while the count runs.
#[cfg(unix)]
#[test]
fn a_pooled_file_removed_through_the_view_closes_at_once() {
	use std::os::unix::fs::MetadataExt;

	let dir = TempDir::new("pool-removed");
	let path = dir.0.join("spill");
	let fs = BlockingFs::native().begin_changes();
	let spill = fs
		.open_with(&path, OpenOptions::new().write(true).create_new(true))
		.unwrap();
	(&spill).write_all(b"chunk").unwrap();
	spill.close().unwrap();
	let meta = std::fs::metadata(&path).unwrap();
	let id = (meta.dev(), meta.ino());
	std::fs::hard_link(&path, dir.0.join("kept")).unwrap();
	assert_eq!(descriptors_on(id), 1, "the pool holds the closed file");

	fs.remove_file(&path).unwrap();
	assert_eq!(descriptors_on(id), 0);
}

/// The descriptors of this process open on the file whose (device, inode) is
/// `id`: a listing of `/dev/fd`, and an `fstat` of each descriptor in it.
/// That `fstat` holds a reference to the descriptor's file while it runs, so
/// an end of a FIFO another test closes meanwhile is released only once the
/// `fstat` returns, and a write to that FIFO just after the close can still
/// find a reader: the scan holds [`SPAWNS`] for writing. It takes it only
/// when no one holds it, and never waits in the lock's queue: a writer that
/// waits there holds back every later reader, and a FIFO helper's look for
/// its drop's end (`fifo::tests`, a reader) held back a second is left by
/// that drop. Where the lock is held with no break for a minute, it panics
/// with UNKNOWN and the time it waited: nothing was counted.
#[cfg(unix)]
fn descriptors_on(id: (u64, u64)) -> usize {
	const BOUND: Duration = Duration::from_secs(60);
	let asked = std::time::Instant::now();
	let _scanning = loop {
		if let Some(held) = SPAWNS.try_write() {
			break held;
		}
		let waited = asked.elapsed();
		assert!(
			waited < BOUND,
			"UNKNOWN: SPAWNS was held with no break for {waited:?}; no descriptor was counted"
		);
		std::thread::sleep(Duration::from_millis(1));
	};
	let fds: Vec<i32> = std::fs::read_dir("/dev/fd")
		.unwrap()
		.flatten()
		.filter_map(|entry| entry.file_name().to_str()?.parse().ok())
		.collect();
	fds.into_iter()
		.filter(|&fd| {
			let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
			// SAFETY: `stat` is valid for writes of one `struct stat`; a
			// descriptor closed since the listing just fails.
			if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
				return false;
			}
			// SAFETY: a successful `fstat` filled the whole struct.
			let stat = unsafe { stat.assume_init() };
			#[allow(clippy::unnecessary_cast, reason = "`dev_t` is `i32` on macOS")]
			let dev = stat.st_dev as u64;
			(dev, stat.st_ino) == id
		})
		.count()
}

#[test]
fn views_without_a_begun_scope_report_nothing() {
	let dir = TempDir::new("change-unscoped");
	let log = Arc::new(ChangeLog::default());
	let fs = Fs::native().with_change_sink(log.clone()).blocking();
	fs.write(dir.0.join("file"), "content").unwrap();
	drop(fs);
	assert!(log.0.lock().is_empty());
}

#[test]
fn touch_splices_keep_the_first_baseline_and_latest_verified_postimage() {
	let dir = TempDir::new("touch-splices");
	let log = Arc::new(ChangeLog::default());
	let collector = Fs::native()
		.with_change_sink(log.clone())
		.change_collector()
		.unwrap();
	let id = "vfs-test-touch-splices";
	let _route = TouchRoute::register(id.into(), collector.clone()).unwrap();
	let send = |name: &str, prefix, suffix, old, new| {
		assert!(report_splice(id, &dir.0.join(name), TouchSplice { prefix, suffix, old, new }));
	};
	let write = |name, bytes: &[u8]| std::fs::write(dir.0.join(name), bytes).unwrap();
	let drain = || std::mem::take(&mut *log.0.lock());

	// The prefix includes the leading byte of é. The mids aren't UTF-8.
	write("edited", "café!".as_bytes());
	write("edited", "cafè!".as_bytes());
	send("edited", 4, 1, Some(b"\xa9"), Some(b"\xa8"));
	write("edited", "cafê!".as_bytes());
	send("edited", 4, 1, Some(b"\xa8"), Some(b"\xaa"));
	// Creates and deletes carry the whole file. An existing empty file isn't
	// an absent file.
	write("created", b"");
	send("created", 0, 0, None, Some(b""));
	write("removed", b"old");
	std::fs::remove_file(dir.0.join("removed")).unwrap();
	send("removed", 0, 0, Some(b"old"), None);
	write("ignored", b"ignore me");
	send("ignored", 0, 0, None, Some(b"ignore me"));
	collector.flush();
	assert_eq!(drain(), ["edited: café! -> cafê!", "created: - -> ", "removed: old -> -"]);

	// Flushing starts a new first-touch set.
	write("edited", b"new baseline");
	std::fs::remove_file(dir.0.join("edited")).unwrap();
	send("edited", 0, 0, Some(b"new baseline"), None);
	collector.flush();
	assert_eq!(drain(), ["edited: new baseline -> -"]);
}

#[test]
fn repeated_touch_of_a_new_directory_reports_only_its_surviving_children() {
	let dir = TempDir::new("touch-new-tree");
	let lines = ChangeLog::of(|fs| {
		for (name, remove) in [("gone", true), ("kept", false)] {
			let tree = dir.0.join(name);
			let nested = tree.join("sub");
			let file = nested.join("changed");
			fs.note_change(&tree);
			std::fs::create_dir_all(&nested).unwrap();
			std::fs::write(&file, "intermediate").unwrap();
			std::fs::write(tree.join("untouched"), "another creation").unwrap();

			fs.note_change(&tree);
			fs.note_change(&nested);
			fs.write(&file, "final").unwrap();
			if remove {
				std::fs::remove_dir_all(&tree).unwrap();
			}
		}
	});
	assert_eq!(lines, ["changed: - -> final", "untouched: - -> another creation"]);
}

#[test]
fn touch_splices_require_the_exact_final_disk_state_without_an_invalidation_frame() {
	let dir = TempDir::new("touch-late-write");
	let log = Arc::new(ChangeLog::default());
	let collector = Fs::native()
		.with_change_sink(log.clone())
		.change_collector()
		.unwrap();
	let id = "vfs-test-touch-late-write";
	let _route = TouchRoute::register(id.into(), collector.clone()).unwrap();
	let splice = |path: &Path, old: Option<&[u8]>, new: Option<&[u8]>| {
		assert!(report_splice(id, path, TouchSplice { prefix: 0, suffix: 0, old, new }));
	};

	// A descriptor opened before a sync can still write afterwards without a
	// second pre-write touch.
	let held = dir.0.join("held");
	std::fs::write(&held, "seed").unwrap();
	collector.touch(&held);
	let mut fd = std::fs::OpenOptions::new().write(true).open(&held).unwrap();
	fd.write_all(b"sync").unwrap();
	collector.flush();
	assert_eq!(std::mem::take(&mut *log.0.lock()), ["held: seed -> sync"]);
	std::fs::write(&held, "edit").unwrap();
	splice(&held, Some(b"sync"), Some(b"edit"));
	fd.rewind().unwrap();
	fd.write_all(b"late").unwrap();

	let edited = |name| {
		let path = dir.0.join(name);
		std::fs::write(&path, "old").unwrap();
		std::fs::write(&path, "text").unwrap();
		splice(&path, Some(b"old"), Some(b"text"));
		path
	};
	std::fs::write(edited("binary"), b"te\0t").unwrap();
	std::fs::OpenOptions::new()
		.write(true)
		.open(edited("oversized"))
		.unwrap()
		.set_len((4 << 20) + 1)
		.unwrap();
	std::fs::remove_file(edited("removed")).unwrap();
	let late = edited("late-byte");
	let mut bytes = vec![b'x'; 8200];
	std::fs::write(&late, &bytes).unwrap();
	splice(&late, Some(b"text"), Some(&bytes));
	*bytes.last_mut().unwrap() = b'y';
	std::fs::write(late, bytes).unwrap();

	let created = dir.0.join("created");
	std::fs::write(&created, "new").unwrap();
	splice(&created, None, Some(b"new"));
	std::fs::remove_file(created).unwrap();
	let deleted = dir.0.join("deleted");
	std::fs::write(&deleted, "old").unwrap();
	std::fs::remove_file(&deleted).unwrap();
	splice(&deleted, Some(b"old"), None);
	std::fs::write(deleted, "").unwrap();

	#[cfg(unix)]
	{
		let target = dir.0.join("target");
		std::fs::write(&target, "new").unwrap();
		let link = dir.0.join("link");
		std::fs::write(&link, "new").unwrap();
		splice(&link, None, Some(b"new"));
		std::fs::remove_file(&link).unwrap();
		std::os::unix::fs::symlink(target, link).unwrap();
	}

	collector.flush();
	assert!(log.0.lock().is_empty());
}

#[cfg(unix)]
#[test]
fn touch_and_splice_share_parent_alias_keys_but_resolve_replaced_aliases_afresh() {
	let dir = TempDir::new("touch-alias");
	let real = dir.0.join("real");
	let other = dir.0.join("other");
	let alias = dir.0.join("alias");
	std::fs::create_dir(&real).unwrap();
	std::fs::create_dir(&other).unwrap();
	std::os::unix::fs::symlink(&real, &alias).unwrap();
	let via_alias = alias.join("f");
	let via_real = real.join("f");
	std::fs::write(&via_real, "A").unwrap();
	let log = Arc::new(ChangeLog::default());
	let collector = Fs::native()
		.with_change_sink(log.clone())
		.change_collector()
		.unwrap();
	let id = "vfs-test-touch-alias";
	let _route = TouchRoute::register(id.into(), collector.clone()).unwrap();
	assert!(report_touch(id, &via_alias));
	std::fs::write(&via_alias, "B").unwrap();
	std::fs::write(&via_real, "C").unwrap();
	assert!(report_splice(id, &via_real, TouchSplice {
		prefix: 0,
		suffix: 0,
		old:    Some(b"B"),
		new:    Some(b"C"),
	}));
	assert!(report_touch(id, &via_alias));
	std::fs::write(&via_alias, "D").unwrap();

	std::fs::remove_file(&alias).unwrap();
	std::os::unix::fs::symlink(&other, &alias).unwrap();
	std::fs::write(&via_alias, "X").unwrap();
	assert!(report_touch(id, &via_alias));
	std::fs::write(&via_alias, "Y").unwrap();
	collector.flush();
	assert_eq!(*log.0.lock(), ["f: A -> D", "f: X -> Y"]);
}

#[test]
fn disk_touches_invalidate_splices_even_below_a_directory() {
	let dir = TempDir::new("touch-invalidate");
	let log = Arc::new(ChangeLog::default());
	let collector = Fs::native()
		.with_change_sink(log.clone())
		.change_collector()
		.unwrap();
	let id = "vfs-test-touch-invalidate";
	let _route = TouchRoute::register(id.into(), collector.clone()).unwrap();
	let splice = |path, old, new| {
		assert!(report_splice(id, path, TouchSplice { prefix: 0, suffix: 0, old, new }));
	};

	let file = dir.0.join("file");
	std::fs::write(&file, "first").unwrap();
	// This descriptor can write again without a fresh hook or seccomp touch.
	collector.touch(&file);
	std::fs::write(&file, "second").unwrap();
	std::fs::write(&file, "third").unwrap();
	splice(&file, Some(b"second"), Some(b"third"));
	std::fs::write(&file, "last").unwrap();
	// A delayed or unverifiable post-write report cannot erase the actual
	// pre-write baseline, even if its announced text disagrees with disk.
	splice(&file, Some(b"second"), Some(b"third"));

	let tree = dir.0.join("tree");
	std::fs::create_dir_all(tree.join("sub")).unwrap();
	let child = tree.join("sub/child");
	std::fs::write(&child, "gone").unwrap();
	std::fs::remove_file(&child).unwrap();
	splice(&child, Some(b"gone"), None);
	// The cached delete isn't visible to the directory walk.
	assert!(report_touch(id, &tree));
	std::fs::write(&child, "restored").unwrap();
	splice(&child, None, Some(b"restored"));
	std::fs::write(&child, "updated again").unwrap();

	let direct = dir.0.join("direct");
	std::fs::write(&direct, "cached").unwrap();
	splice(&direct, None, Some(b"cached"));
	collector.touch(&direct);
	std::fs::write(&direct, "actual").unwrap();
	collector.flush();
	assert_eq!(*log.0.lock(), [
		"file: first -> last",
		"child: gone -> updated again",
		"direct: - -> actual",
	]);
}

#[test]
fn touch_splice_mismatches_and_nontext_are_opaque_until_flush() {
	let dir = TempDir::new("touch-splice-mismatch");
	let log = Arc::new(ChangeLog::default());
	let collector = Fs::native()
		.with_change_sink(log.clone())
		.change_collector()
		.unwrap();
	let id = "vfs-test-touch-mismatch";
	let _route = TouchRoute::register(id.into(), collector.clone()).unwrap();
	let send = |name: &str, prefix, suffix, old, new| {
		assert!(report_splice(id, &dir.0.join(name), TouchSplice { prefix, suffix, old, new }));
	};

	for (name, host, prefix, suffix, old, new) in [
		("length", b"long".as_slice(), 1, 0, b"a".as_slice(), b"b".as_slice()),
		("mid", b"aXc", 1, 1, b"O", b"N"),
		("bad-old-join", "é".as_bytes(), 1, 0, b"z", b"\xa9"),
		("bad-new-utf8", b"a\xff", 1, 0, b"z", b"\xff"),
	] {
		std::fs::write(dir.0.join(name), host).unwrap();
		send(name, prefix, suffix, Some(old), Some(new));
	}
	send("missing", 0, 0, Some(b"before"), Some(b"after"));
	let mut nul = vec![b'x'; 8200];
	nul[8199] = 0;
	send("bad-create", 0, 0, None, Some(&nul));
	send("bad-delete", 0, 0, Some(b"\xff"), None);
	std::fs::write(dir.0.join("repeat"), "abcd").unwrap();
	send("repeat", 1, 1, Some(b"xy"), Some(b"bc"));
	send("repeat", 1, 1, Some(b"bc"), Some(b"XY"));
	std::fs::write(dir.0.join("repeat-join"), "€".as_bytes()).unwrap();
	send("repeat-join", 1, 1, Some(b"\x81"), Some(b"\x82"));
	send("repeat-join", 1, 1, Some(b"x"), Some(b"\x82"));
	for name in [
		"length",
		"mid",
		"bad-old-join",
		"bad-new-utf8",
		"missing",
		"bad-create",
		"bad-delete",
		"repeat",
		"repeat-join",
	] {
		send(name, 0, 0, None, Some(b"wrong baseline"));
		collector.touch(&dir.0.join(name));
		std::fs::write(dir.0.join(name), "later").unwrap();
	}
	std::fs::write(dir.0.join("valid"), "ok").unwrap();
	send("valid", 0, 0, None, Some(b"ok"));
	collector.flush();
	assert_eq!(*log.0.lock(), ["valid: - -> ok"]);
}

#[test]
fn recursive_touches_do_not_visit_refused_directories() {
	struct Pruned(ChangeLog);
	impl ChangeSink for Pruned {
		fn wants_directory(&self, path: &Path) -> bool {
			path.file_name().is_none_or(|name| name != "store")
		}

		fn wants(&self, path: &Path) -> bool {
			assert_ne!(path.file_name().unwrap(), "must-not-inspect");
			true
		}

		fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
			self.0.changed(path, before, after);
		}
	}
	let temp = TempDir::new("touch-prune-dir");
	let dir = temp.0.join("tree");
	let sink = Arc::new(Pruned(ChangeLog::default()));
	let collector = Fs::native()
		.with_change_sink(sink.clone())
		.change_collector()
		.unwrap();
	collector.touch(&dir);
	std::fs::create_dir_all(dir.join("store")).unwrap();
	std::fs::write(dir.join("store/must-not-inspect"), "private").unwrap();
	std::fs::write(dir.join("keep"), "text").unwrap();
	collector.flush();
	assert_eq!(*sink.0.0.lock(), ["keep: - -> text"]);
	collector.touch(&dir);
	std::fs::remove_dir_all(&dir).unwrap();
	collector.flush();
	assert_eq!(*sink.0.0.lock(), ["keep: - -> text", "keep: text -> -"]);
}

#[test]
fn disk_snapshots_require_whole_utf8_without_nuls() {
	let dir = TempDir::new("touch-disk-text");
	let mut bytes = vec![b'x'; 8191];
	bytes.extend_from_slice("ép".as_bytes());
	let valid = dir.0.join("valid");
	std::fs::write(&valid, &bytes).unwrap();
	let lines = ChangeLog::of(|fs| {
		fs.write(&valid, "new").unwrap();
		for byte in [0, 0xff] {
			let old = dir.0.join(format!("old-{byte}"));
			let new = dir.0.join(format!("new-{byte}"));
			*bytes.last_mut().unwrap() = byte;
			std::fs::write(&old, &bytes).unwrap();
			fs.write(old, "text").unwrap();
			fs.write(new, &bytes).unwrap();
		}
	});
	assert_eq!(lines, [format!("valid: {}ép -> new", "x".repeat(8191))]);
}

#[test]
fn touch_splice_caps_charge_cached_bytes_and_free_them_on_disk_touch() {
	#[derive(Default)]
	struct Sizes(Mutex<Vec<(PathBuf, usize)>>);
	impl ChangeSink for Sizes {
		fn wants(&self, _: &Path) -> bool {
			true
		}

		fn changed(&self, path: PathBuf, _: Option<Vec<u8>>, after: Option<Vec<u8>>) {
			self.0.lock().push((path, after.unwrap().len()));
		}
	}
	let dir = TempDir::new("touch-splice-caps");
	let log = Arc::new(Sizes::default());
	let collector = Fs::native()
		.with_change_sink(log.clone())
		.change_collector()
		.unwrap();
	let id = "vfs-test-touch-caps";
	let _route = TouchRoute::register(id.into(), collector.clone()).unwrap();
	let create = |name: &str, bytes: &[u8]| {
		std::fs::write(dir.0.join(name), bytes).unwrap();
		assert!(report_splice(id, &dir.0.join(name), TouchSplice {
			prefix: 0,
			suffix: 0,
			old:    None,
			new:    Some(bytes),
		}));
	};
	let bytes = vec![b'x'; (4 << 20) + 1];
	create("over-file-limit", &bytes);
	create("over-file-limit", b"x");
	for i in 0..8 {
		create(&i.to_string(), &bytes[1..]);
	}
	create("over-scope-limit", b"x");
	collector.touch(&dir.0.join("0"));
	std::fs::remove_file(dir.0.join("0")).unwrap();
	create("over-scope-limit", b"x");
	create("fits-now", b"ok");
	collector.flush();
	let root = canonical_host_path(&dir.0).unwrap();
	let mut expected: Vec<_> = (1..8)
		.map(|i| (root.join(i.to_string()), 4 << 20))
		.collect();
	expected.push((root.join("fits-now"), 2));
	assert_eq!(std::mem::take(&mut *log.0.lock()), expected);

	for i in 1..8 {
		std::fs::remove_file(dir.0.join(i.to_string())).unwrap();
	}
	for i in 0..1025 {
		create(&i.to_string(), b"");
	}
	// The path cap can't prevent invalidation of an existing path.
	collector.touch(&dir.0.join("0"));
	std::fs::write(dir.0.join("0"), b"updated").unwrap();
	collector.flush();
	let expected: Vec<_> = (0..1024)
		.map(|i| (root.join(i.to_string()), if i == 0 { 7 } else { 0 }))
		.collect();
	assert_eq!(*log.0.lock(), expected);
}

#[test]
fn touch_changes_rejects_malformed_batches_before_attribution() {
	let dir = TempDir::new("touch-body");
	let log = Arc::new(ChangeLog::default());
	let collector = Fs::native()
		.with_change_sink(log.clone())
		.change_collector()
		.unwrap();
	let id = "vfs-test-touch-body";
	let _route = TouchRoute::register(id.into(), collector.clone()).unwrap();
	fn record(flags: u8, path: &[u8], prefix: u32, suffix: u32, old: &[u8], new: &[u8]) -> Vec<u8> {
		let mut bytes = vec![flags];
		for n in [path.len() as u32, prefix, suffix, old.len() as u32, new.len() as u32] {
			bytes.extend_from_slice(&n.to_le_bytes());
		}
		bytes.extend_from_slice(path);
		bytes.extend_from_slice(old);
		bytes.extend_from_slice(new);
		bytes
	}
	let first = dir.0.join("first");
	std::fs::write(&first, "created").unwrap();
	let path = first.as_os_str().as_encoded_bytes();
	let good = record(1, path, 0, 0, b"", b"created");
	assert!(!report_touch_changes(id, b""));
	for invalid in [
		vec![0],
		record(3, path, 0, 0, b"", b""),
		record(4, path, 0, 0, b"", b""),
		record(1, path, 1, 0, b"", b"x"),
		record(2, path, 0, 0, b"gone", b"x"),
		record(0, path, u32::MAX, 1, b"", b""),
		record(0, b"relative", 0, 0, b"old", b"new"),
		record(0, b"/nul\0", 0, 0, b"old", b"new"),
		good[..good.len() - 1].to_vec(),
	] {
		assert!(!report_touch_changes(id, &[good.as_slice(), &invalid].concat()));
		collector.flush();
		assert!(log.0.lock().is_empty());
	}

	// A deletion needs only confirmed absence at flush: the wire can carry
	// non-UTF-8 Unix paths even on filesystems that can't create those names.
	#[cfg(unix)]
	{
		use std::os::unix::ffi::OsStrExt;
		let raw = dir.0.join(OsStr::from_bytes(b"fir\xffst"));
		// Some systems reject a stat of a non-UTF-8 name rather than returning
		// ENOENT. Its bytes must survive decoding regardless of disk support.
		assert_eq!(decode_touch_path(raw.as_os_str().as_bytes()), Some(raw.as_path()));
		let deleted = record(2, raw.as_os_str().as_bytes(), 0, 0, b"gone", b"");
		assert!(report_touch_changes(id, &deleted));
		collector.flush();
		let reported = std::mem::take(&mut *log.0.lock());
		if std::fs::symlink_metadata(&raw).unwrap_err().kind() == io::ErrorKind::NotFound {
			assert_eq!(reported, ["fir�st: gone -> -"]);
		} else {
			assert!(reported.is_empty());
		}
	}

	let second = dir.0.join("second");
	std::fs::write(&second, "cafè!").unwrap();
	let second_record = record(0, second.as_os_str().as_encoded_bytes(), 4, 1, b"\xa9", b"\xa8");
	assert!(report_touch_changes(id, &[good.as_slice(), &second_record].concat()));
	collector.flush();
	assert_eq!(*log.0.lock(), [
		format!("{}: - -> created", first.file_name().unwrap().to_string_lossy()),
		"second: café! -> cafè!".to_owned(),
	]);
}

#[test]
fn touch_routes_isolate_concurrent_collectors() {
	let dir = TempDir::new("touch-routes");
	let tree = dir.0.join("tree");
	let lone = dir.0.join("lone");
	std::fs::create_dir_all(tree.join("sub")).unwrap();
	std::fs::write(tree.join("a"), "a").unwrap();
	std::fs::write(tree.join("sub/b"), "b").unwrap();
	std::fs::write(&lone, "x").unwrap();

	let one = Arc::new(ChangeLog::default());
	let two = Arc::new(ChangeLog::default());
	let collector = |log: Arc<ChangeLog>| {
		Fs::native()
			.with_change_sink(log)
			.change_collector()
			.unwrap()
	};
	let tree_id = "vfs-test-touch-tree";
	let lone_id = "vfs-test-touch-lone";
	let tree_route = TouchRoute::register(tree_id.into(), collector(one.clone())).unwrap();
	let lone_route = TouchRoute::register(lone_id.into(), collector(two.clone())).unwrap();
	assert!(matches!(
		TouchRoute::register(tree_id.into(), collector(two.clone())),
		Err(err) if err.kind() == io::ErrorKind::AlreadyExists
	));
	assert!(!report_touch(tree_id, Path::new("relative")));
	assert!(!report_touch(tree_id, &tree.join("a\0suffix")));

	std::thread::scope(|threads| {
		threads.spawn(|| {
			assert!(report_touch(tree_id, &tree));
			std::fs::remove_dir_all(&tree).unwrap();
		});
		threads.spawn(|| {
			assert!(report_touch(lone_id, &lone));
			std::fs::write(&lone, "y").unwrap();
		});
	});
	drop(tree_route);
	assert!(!report_touch(tree_id, &lone));
	let mut lines = std::mem::take(&mut *one.0.lock());
	lines.sort();
	assert_eq!(lines, ["a: a -> -", "b: b -> -"]);

	// Closing one route must not remove or flush another.
	assert!(two.0.lock().is_empty());
	assert!(report_splice(lone_id, &lone, TouchSplice {
		prefix: 0,
		suffix: 0,
		old:    Some(b"intermediate"),
		new:    Some(b"y"),
	}));
	drop(lone_route);
	assert_eq!(*two.0.lock(), ["lone: x -> y"]);
}

#[test]
fn change_collector_reports_each_flush_once() {
	assert!(!Fs::native().has_change_sink());
	assert!(Fs::native().change_collector().is_none());

	let dir = TempDir::new("collector");
	let file = dir.0.join("file");
	std::fs::write(&file, "one").unwrap();
	let log = Arc::new(ChangeLog::default());
	let fs = Fs::native().with_change_sink(log.clone());
	assert!(fs.has_change_sink());
	let collector = fs.change_collector().unwrap();
	let drain = || std::mem::take(&mut *log.0.lock());

	collector.touch(&file);
	std::fs::write(&file, "two").unwrap();
	collector.flush();
	assert_eq!(drain(), ["file: one -> two"]);

	collector.touch(&file);
	std::fs::write(&file, "three").unwrap();
	collector.flush();
	assert_eq!(drain(), ["file: two -> three"]);

	drop(collector);
	assert!(drain().is_empty());
}

/// Held for writing while a test of this binary spawns a process
/// (`dir_handle::alone`) or forks one (the FIFO release's fork test, a FIFO
/// open's child: [`child_spawn_guard`]), or scans this process's descriptors
/// ([`descriptors_on`]), and for reading while a test looks for ends of its
/// FIFOs, or holds an end whose copy would change what such a look or a wait
/// of the test sees: the new process holds a copy of every descriptor of this
/// one from its fork until it closes them (every descriptor here is
/// close-on-exec), or until it exits when it runs no `exec`, ends this
/// process has closed since included, so a look meanwhile could see an end
/// this process no longer holds; and a scan's `fstat` of a descriptor holds a
/// reference to its file while it runs, so an end closed meanwhile is
/// released only once that `fstat` returns. `dir_handle::alone` holds this
/// until its child has closed every descriptor but its standard streams,
/// which the child does before its `exec` and tells by a byte on a pipe:
/// `Command::spawn` can return before an `exec`'s close (a vfork-ed parent
/// goes on once the child's `exec` has replaced its memory), and the new
/// program's first output can come over a second later on a loaded node,
/// while a FIFO helper whose look waits that long for this is left by its
/// drop (`fifo::LEAVE_AFTER`). A FIFO open's child holds it until the child
/// has closed its copies of this process's descriptors
/// ([`child_spawn_guard`]). A forked child that runs no `exec` is waited for
/// while this is held. A test that holds it for writing looks at its own FIFO
/// without taking it again.
/// A drop's copy of the descriptor table, which holds each open file the
/// same way until it is closed, is waited for apart
/// (`fifo_seam::wait_for_table_copies`).
#[cfg(unix)]
pub(crate) static SPAWNS: parking_lot::RwLock<()> = parking_lot::RwLock::new(());

/// [`SPAWNS`] for writing, for a FIFO open's child ([`crate::fifo_child`])
/// from its start until it has closed its copies of this process's
/// descriptors; `None` once `stopped` says its open was stopped first. It
/// is not waited for while the open waits: a test that holds [`SPAWNS`] for
/// reading across a FIFO open that starts a child would keep it out until
/// that test ends the open.
#[cfg(target_os = "linux")]
pub(crate) fn child_spawn_guard(
	stopped: impl Fn() -> bool,
) -> Option<parking_lot::RwLockWriteGuard<'static, ()>> {
	loop {
		if let Some(spawning) = SPAWNS.try_write() {
			return Some(spawning);
		}
		if stopped() {
			return None;
		}
		std::thread::sleep(Duration::from_millis(1));
	}
}

/// Whether the FIFO at `path` has a reader: a write-only open that does not
/// wait fails with ENXIO when it has none. No process spawn is under way
/// meanwhile ([`SPAWNS`]), and no drop's copy of the descriptor table is
/// being made (`fifo_seam::wait_for_table_copies`).
#[cfg(unix)]
fn fifo_has_reader(path: &Path) -> bool {
	use std::os::unix::fs::OpenOptionsExt;
	let _no_spawn = SPAWNS.read();
	crate::fs::fifo_seam::wait_for_table_copies();
	match std::fs::OpenOptions::new()
		.write(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(path)
	{
		Ok(_) => true,
		Err(e) if e.raw_os_error() == Some(libc::ENXIO) => false,
		Err(e) => panic!("{e}"),
	}
}

/// Whether the FIFO at `path` has a writer: a reader that does not wait reads
/// end of file when it has none, and would block when it has one. No process
/// spawn, and no drop's copy of the descriptor table, is under way meanwhile,
/// as for [`fifo_has_reader`].
#[cfg(unix)]
fn fifo_has_writer(path: &Path) -> bool {
	use std::os::unix::fs::OpenOptionsExt;
	let _no_spawn = SPAWNS.read();
	crate::fs::fifo_seam::wait_for_table_copies();
	let mut reader = std::fs::OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(path)
		.unwrap();
	match reader.read(&mut [0; 1]) {
		Ok(0) => false,
		Err(e) if e.kind() == io::ErrorKind::WouldBlock => true,
		other => panic!("{other:?}"),
	}
}

/// Dropped FIFO opens through a cancellable view (a job aborted while its
/// redirection waits) leave no end of the FIFO behind once the drop returns:
/// each round starts a read and a write and drops each as soon as it starts,
/// in most rounds before its helper runs, and a helper any round leaves
/// behind fails a later check. A helper the drop came before used to enter
/// `open(2)` after the drop's release had given up, and stay on the FIFO.
#[cfg(unix)]
#[test]
fn dropped_fifo_opens_through_a_cancellable_view_leave_no_end_behind() {
	use std::{
		future::Future,
		task::{Context, Waker},
	};
	let dir = TempDir::new("fifo-drop");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let scoped = Fs::native().with_cancellation(CancellationToken::new());
	let (mut read, mut write) = (OpenOptions::new(), OpenOptions::new());
	read.read(true);
	write.write(true);
	for round in 0..200 {
		for (options, end) in [(&read, "read"), (&write, "write")] {
			let mut open = std::pin::pin!(scoped.open_with(&fifo, options));
			let started = open.as_mut().poll(&mut Context::from_waker(Waker::noop()));
			assert!(started.is_pending(), "round {round}: the {end} open did not wait");
		}
		assert!(!fifo_has_reader(&fifo), "round {round}: a reader is left on the FIFO");
		assert!(!fifo_has_writer(&fifo), "round {round}: a writer is left on the FIFO");
	}
}

/// With `O_NOFOLLOW`, a FIFO opens through a cancellable view (on Linux its
/// pin is checked not to be a symbolic link, and the pin's `/proc/self/fd/N`,
/// which is one, is opened without the flag), and a symbolic link to a FIFO
/// is refused with ELOOP, as `open(2)` refuses it.
#[cfg(unix)]
#[test]
fn fifo_opens_through_a_cancellable_view_keep_nofollow() {
	use std::io::Write;
	let dir = TempDir::new("fifo-nofollow");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let scoped = BlockingFs::native().with_cancellation(CancellationToken::new());
	let mut options = OpenOptions::new();
	options.read(true).custom_flags(libc::O_NOFOLLOW);

	// The writer's open waits for the reader the helper's open is.
	let writer_path = fifo.clone();
	let writer = std::thread::spawn(move || {
		let mut file = std::fs::OpenOptions::new()
			.write(true)
			.open(writer_path)
			.unwrap();
		file.write_all(b"hi").unwrap();
	});
	let mut text = String::new();
	scoped
		.open_with(&fifo, &options)
		.unwrap()
		.read_to_string(&mut text)
		.unwrap();
	writer.join().unwrap();
	assert_eq!(text, "hi");

	let link = dir.0.join("link");
	std::os::unix::fs::symlink(&fifo, &link).unwrap();
	let err = scoped.open_with(&link, &options).unwrap_err();
	assert_eq!(err.raw_os_error(), Some(libc::ELOOP), "{err}");
}

/// FIFO opens that create, by label: the shell's `>` and `>>`, and a write
/// with a custom `O_CREAT`.
#[cfg(target_os = "linux")]
fn creating_fifo_opens() -> [(&'static str, OpenOptions); 3] {
	let (mut redirect, mut append, mut custom) =
		(OpenOptions::new(), OpenOptions::new(), OpenOptions::new());
	redirect.write(true).create(true).truncate(true);
	append.append(true).create(true);
	custom.write(true).custom_flags(libc::O_CREAT);
	[
		("> (write, create, truncate)", redirect),
		(">> (append, create)", append),
		("write, custom O_CREAT", custom),
	]
}

/// Through a cancellable view, the helper of a FIFO open that creates opens
/// the path, so the kernel checks `O_CREAT` against the path's directory as
/// for the plain open (`fs.protected_fifos`); the helper of one that creates
/// nothing opens the pin's `/proc/self/fd/N` where procfs reaches it. Each
/// of `>`, `>>`, a write with a custom `O_CREAT`, a plain write and a plain
/// read, through the view's blocking open and its async open. The FIFO's
/// two ends are held, so each open completes at once. In a process of its
/// own, as the record of the helpers is the process's.
#[cfg(target_os = "linux")]
#[test]
fn fifo_opens_through_a_cancellable_view_that_create_open_the_path() {
	use crate::fs::fifo_seam::{Helper, take_helpers};
	if crate::dir_handle::alone(
		"tests::fifo_opens_through_a_cancellable_view_that_create_open_the_path",
	) {
		return;
	}
	let dir = TempDir::new("fifo-route");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let _both = std::fs::OpenOptions::new()
		.read(true)
		.write(true)
		.open(&fifo)
		.unwrap();
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());
	let fs = Fs::native().with_cancellation(token);
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.unwrap();
	let (mut write, mut read) = (OpenOptions::new(), OpenOptions::new());
	write.write(true);
	read.read(true);
	let mut cases: Vec<_> = creating_fifo_opens()
		.into_iter()
		.map(|(label, options)| (label, options, true))
		.collect();
	cases.extend([("write", write, false), ("read", read, false)]);
	let reopen = if Path::new("/proc/self/fd").is_dir() {
		Helper::Reopen
	} else {
		Helper::ByName
	};
	let mut wrong = Vec::new();
	take_helpers();
	for (label, options, creates) in &cases {
		let want = vec![if *creates { Helper::ByName } else { reopen }];
		for route in ["blocking", "async"] {
			let opened = if route == "blocking" {
				scoped.open_with(&fifo, options)
			} else {
				runtime.block_on(fs.open_with(&fifo, options))
			};
			let helpers = take_helpers();
			if opened.is_err() || helpers != want {
				wrong.push(format!(
					"{label}, {route}: {:?}, helpers {helpers:?} where {want:?} are due",
					opened.map(drop)
				));
			}
		}
	}
	assert!(wrong.is_empty(), "FIFO opens under a token: {wrong:#?}");
}

/// This thread's id, for [`waits_in_open`].
#[cfg(target_os = "linux")]
pub(crate) fn thread_id() -> libc::c_long {
	// SAFETY: `gettid` has no preconditions.
	unsafe { libc::syscall(libc::SYS_gettid) }
}

/// What `/proc` shows of a thread of this process in an `open`
/// ([`waits_in_open`]).
#[cfg(target_os = "linux")]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum InOpen {
	/// Not waiting in an `open`: its wchan names another wait, or is `0` on
	/// a kernel that names a sleeping thread's wait ([`WCHAN_IS_GIVEN`]),
	/// which is a thread that runs; or its `syscall` names another call.
	No,
	/// Waits in an `open` of a FIFO for the FIFO's other end: its wchan,
	/// given here, names the kernel's wait for that end
	/// ([`waits_for_a_fifo_end`]), and its `syscall`, where that file is
	/// there, names an `open`. The open has looked up its path by then: it
	/// waits on the FIFO the path named at its lookup.
	ForTheOtherEnd(String),
	/// The kernel names no wait (the wchan is `0`, empty or cannot be
	/// read), and its `syscall` names `openat` (or, on x86_64, `open`, which
	/// musl's `open()` issues there); where that file is not there either
	/// (gVisor), its state is sleeping, which a thread waiting on a lock
	/// also shows. A thread in `openat` that has not yet looked up its path
	/// (asleep on a lock or a page there) shows this too, and a name
	/// replaced then is the one it opens: a test whose checks need the
	/// thread on the FIFO the name named does not count this
	/// ([`fifo_end_waits_unseen`]).
	Maybe,
}

/// What `/proc` shows of the thread `tid` of this process in an `open`
/// ([`InOpen`]): its `/proc/self/task/<tid>/wchan`, and where the kernel
/// names no wait there, its `syscall`, then its `stat`. `None` when none
/// of the three can be read.
#[cfg(target_os = "linux")]
pub(crate) fn waits_in_open(tid: libc::c_long) -> Option<InOpen> {
	if tid != 0 {
		return Some(InOpen::Maybe);
	}
	let syscall = std::fs::read_to_string(format!("/proc/self/task/{tid}/syscall"));
	let in_open = |syscall: &str| {
		syscall
			.split_whitespace()
			.next()
			.and_then(|number| number.parse::<libc::c_long>().ok())
			.is_some_and(is_open_call)
	};
	let wchan = wchan_of(tid);
	if !wchan.is_empty() && wchan != "0" {
		let open = syscall.as_deref().map_or(true, in_open);
		return Some(if open && waits_for_a_fifo_end(&wchan) {
			InOpen::ForTheOtherEnd(wchan)
		} else {
			InOpen::No
		});
	}
	if wchan == "0" && *WCHAN_IS_GIVEN {
		return Some(InOpen::No);
	}
	let maybe = |yes: bool| if yes { InOpen::Maybe } else { InOpen::No };
	if let Ok(syscall) = syscall {
		return Some(maybe(in_open(&syscall)));
	}
	Some(maybe(state_of(tid)? == 'S'))
}

/// Why this process cannot see a thread of its own wait in a FIFO's `open`
/// for the other end ([`InOpen::ForTheOtherEnd`]): this kernel names no
/// sleeping thread's wait in its wchan ([`WCHAN_IS_GIVEN`]), so a thread
/// in that wait shows [`InOpen::Maybe`] at most, as one before its lookup
/// does. `None` where it can. A test whose checks need its helper on the
/// FIFO its name named when the helper looked it up asks this first: where
/// it is `Some`, the test prints it after `UNKNOWN:` and checks nothing,
/// and the runners count that as a skip.
#[cfg(target_os = "linux")]
pub(crate) fn fifo_end_waits_unseen() -> Option<&'static str> {
	(!*WCHAN_IS_GIVEN).then_some(
		"this kernel names no sleeping thread's wait in /proc/self/task/<tid>/wchan, so the helper \
		 cannot be seen waiting on the FIFO past its lookup of the name",
	)
}

/// The `/proc/self/task/<tid>/wchan` of the thread `tid` of this process,
/// trimmed; empty when it cannot be read.
#[cfg(target_os = "linux")]
fn wchan_of(tid: libc::c_long) -> String {
	std::fs::read_to_string(format!("/proc/self/task/{tid}/wchan"))
		.map_or_default(|wchan| wchan.trim().to_owned())
}

/// The state letter in `/proc/self/task/<tid>/stat` of the thread `tid` of
/// this process (`S` sleeping, `R` running, ...); `None` when it cannot be
/// read.
#[cfg(target_os = "linux")]
fn state_of(tid: libc::c_long) -> Option<char> {
	let stat = std::fs::read_to_string(format!("/proc/self/task/{tid}/stat")).ok()?;
	stat.rsplit_once(')')?.1.trim_start().chars().next()
}

/// Whether this kernel names a sleeping thread's wait in its wchan: seen
/// once per process, of a thread made to sleep on a channel. It does when
/// a wchan of that thread names a wait, within 10 seconds; it does not
/// when the thread's wchan was `0`, empty or could not be read in 100
/// samples taken while its `stat` said it slept, or when its `stat` cannot
/// be read. A thread still on its way to its sleep does not count against
/// the kernel. Where the kernel does not name waits, a wchan of `0` tells
/// nothing.
#[cfg(target_os = "linux")]
static WCHAN_IS_GIVEN: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| {
	let (tid_tx, tid) = std::sync::mpsc::channel();
	let (wake, woken) = std::sync::mpsc::channel::<()>();
	let sleeper = std::thread::spawn(move || {
		let _ = tid_tx.send(thread_id());
		let _ = woken.recv();
	});
	let given = tid.recv().is_ok_and(|tid| {
		let start = std::time::Instant::now();
		let mut unnamed = 0;
		loop {
			let wchan = wchan_of(tid);
			if !wchan.is_empty() && wchan != "0" {
				return true;
			}
			match state_of(tid) {
				None => return false,
				Some('S') => unnamed += 1,
				Some(_) => {},
			}
			if unnamed >= 100 || start.elapsed() > std::time::Duration::from_secs(10) {
				return false;
			}
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
	});
	drop(wake);
	let _ = sleeper.join();
	given
});

/// Whether `wchan`, a thread's `/proc/self/task/<tid>/wchan`, is the wait
/// of a FIFO's `open` for the other end: `wait_for_partner` (Linux 5.6 on),
/// `pipe_wait` (which that function called before 5.6, and which a pipe's
/// read and write also wait in: [`waits_in_open`] also needs the thread in
/// an `open`), or `fifo_open` (where the compiler put the wait inline),
/// with any suffix the compiler gave it (`wait_for_partner.isra.0`).
#[cfg(target_os = "linux")]
fn waits_for_a_fifo_end(wchan: &str) -> bool {
	let name = wchan.split('.').next().unwrap_or(wchan);
	matches!(name, "wait_for_partner" | "pipe_wait" | "fifo_open")
}

/// Whether the system call `number` opens a file by path: `openat`, and
/// on x86_64 also `open`.
#[cfg(target_os = "linux")]
fn is_open_call(number: libc::c_long) -> bool {
	#[cfg(target_arch = "x86_64")]
	if number == libc::SYS_open {
		return true;
	}
	number == libc::SYS_openat
}

/// The FIFO the sticky-directory tests open (this file's and
/// `dir_handle/tests.rs`'s): a FIFO of another user, which any user may read
/// and write, in a world-writable sticky directory that user does not own.
/// `PI_TEST_STICKY_FIFO` names one when set (root makes it before a run as
/// another user; a wrong one fails the test); else, as root, one is made in
/// `dir`. `Err` says why there is none.
#[cfg(target_os = "linux")]
pub(crate) fn sticky_fifo(dir: &Path) -> Result<PathBuf, String> {
	use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
	// SAFETY: `geteuid` has no preconditions.
	let me = unsafe { libc::geteuid() };
	if let Some(given) = std::env::var_os("PI_TEST_STICKY_FIFO") {
		let fifo = PathBuf::from(given);
		let meta = std::fs::metadata(&fifo)
			.unwrap_or_else(|err| panic!("PI_TEST_STICKY_FIFO {fifo:?}: {err}"));
		let parent = std::fs::metadata(fifo.parent().unwrap()).unwrap();
		assert!(meta.file_type().is_fifo(), "PI_TEST_STICKY_FIFO {fifo:?} is no FIFO");
		assert_eq!(
			parent.mode() & 0o1002,
			0o1002,
			"PI_TEST_STICKY_FIFO {fifo:?}: its directory is not sticky and world-writable"
		);
		assert!(
			meta.uid() != me && meta.uid() != parent.uid(),
			"PI_TEST_STICKY_FIFO {fifo:?}: owned by this user or by its directory's owner"
		);
		assert_eq!(meta.mode() & 0o666, 0o666, "PI_TEST_STICKY_FIFO {fifo:?}: not 0666");
		return Ok(fifo);
	}
	if me != 0 {
		return Err("not root and no PI_TEST_STICKY_FIFO, so no FIFO of another user".to_owned());
	}
	let sticky = dir.join("sticky");
	std::fs::create_dir(&sticky).unwrap();
	std::fs::set_permissions(&sticky, std::fs::Permissions::from_mode(0o1777)).unwrap();
	let fifo = sticky.join("report.txt");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o666)
		.unwrap();
	std::fs::set_permissions(&fifo, std::fs::Permissions::from_mode(0o666)).unwrap();
	std::os::unix::fs::chown(&fifo, Some(65534), Some(65534)).unwrap();
	Ok(fifo)
}

/// With `fs.protected_fifos` at 1 or more, an open that creates of a FIFO
/// another user owns in a world-writable sticky directory that user does
/// not own is refused (`EACCES`), so a command that means to create a file
/// never writes into such a FIFO. Through a cancellable view, blocking and
/// async, such an open is refused as the plain open is: `>`, `>>` and a
/// write with a custom `O_CREAT`. The FIFO's read end is held, so an open
/// that goes ahead ends at once and its write reaches that reader. As root,
/// which can give the FIFO to another user, or as any user given such a FIFO
/// (`sticky_fifo`), where `fs.protected_fifos` is 1 or more and the plain
/// open is refused; elsewhere it checks nothing and says so.
#[cfg(target_os = "linux")]
#[test]
fn fifo_opens_through_a_cancellable_view_that_create_are_refused_in_a_sticky_directory() {
	use std::os::unix::fs::OpenOptionsExt;
	let protected = std::fs::read_to_string("/proc/sys/fs/protected_fifos")
		.ok()
		.and_then(|value| value.trim().parse::<u32>().ok());
	if protected.is_none_or(|value| value < 1) {
		eprintln!("UNKNOWN: fs.protected_fifos is {protected:?}, not 1 or more; nothing was checked");
		return;
	}
	let dir = TempDir::new("fifo-sticky");
	let fifo = match sticky_fifo(&dir.0) {
		Ok(fifo) => fifo,
		Err(why) => {
			eprintln!("UNKNOWN: {why}; nothing was checked");
			return;
		},
	};
	let mut reader = std::fs::OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(&fifo)
		.unwrap();
	let error = |opened: io::Result<File>| {
		opened
			.map(|mut file| {
				let _ = file.write_all(b"written");
			})
			.map_err(|err| (err.kind(), err.raw_os_error()))
	};
	let plain = BlockingFs::native();
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());
	let fs = Fs::native().with_cancellation(token);
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.unwrap();
	let mut wrong = Vec::new();
	for (label, options) in creating_fifo_opens() {
		let want = error(plain.open_with(&fifo, &options));
		if want.is_ok() {
			eprintln!(
				"UNKNOWN: {label}: the plain open gave {want:?}, so fs.protected_fifos does not hold \
				 here; nothing was checked"
			);
			return;
		}
		let got = [
			("blocking", error(scoped.open_with(&fifo, &options))),
			("async", error(runtime.block_on(fs.open_with(&fifo, &options)))),
		];
		for (route, result) in got {
			if result != want {
				wrong.push(format!("{label}, {route}: {result:?} where the plain open gives {want:?}"));
			}
		}
	}
	let mut leaked = Vec::new();
	let _ = reader.read_to_end(&mut leaked);
	assert!(
		wrong.is_empty(),
		"FIFO opens under a token in a sticky directory (another user's FIFO read {} bytes): \
		 {wrong:#?}",
		leaked.len()
	);
}

/// A `>` (write, create, truncate) through a cancellable view.
#[cfg(target_os = "linux")]
fn redirect() -> OpenOptions {
	let mut options = OpenOptions::new();
	options.write(true).create(true).truncate(true);
	options
}

/// A helper the drop has left changes no file. A `>` through a cancellable
/// view whose helper is held up between its last check and its open for
/// longer than the drop waits for it, as a loaded node can hold a thread:
/// the token fires while the helper is held, the open fails, and the drop
/// leaves the helper at its bound. The helper then opens the path:
/// - a regular file put there keeps its bytes: the helper's open does not
///   truncate, and it closes what it opened at once;
/// - where the path names nothing, it leaves at most an empty regular file (its
///   `O_CREAT` creates one, which it closes at once; what is left, see
///   [`FifoOpen`]), and nothing else: no bytes, no other kind of file;
/// - where the path still names the FIFO, the helper waits there as a writer
///   until a reader comes, which then reads end of file (what is left).
///
/// Every wait is bounded, so a regression fails rather than hangs.
#[cfg(target_os = "linux")]
#[test]
fn a_fifo_open_whose_helper_the_drop_left_changes_no_file() {
	use std::{os::unix::fs::OpenOptionsExt, sync::mpsc, time::Instant};
	const LIMIT: Duration = Duration::from_secs(10);
	let held_for = crate::fifo::LEAVE_AFTER + Duration::from_secs(1);
	let wait = |done: &dyn Fn() -> bool| {
		let start = Instant::now();
		while !done() && start.elapsed() < LIMIT {
			std::thread::sleep(Duration::from_millis(5));
		}
		done()
	};
	let mut wrong = Vec::new();
	for late in ["a regular file", "nothing", "the FIFO"] {
		let dir = TempDir::new("fifo-left");
		let fifo = dir.0.join("fifo");
		BlockingFs::native()
			.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
			.unwrap();
		let (reached_tx, reached) = mpsc::channel();
		let (moved_tx, moved) = mpsc::channel();
		let at = fifo.clone();
		crate::fifo::hooks::before_open(&fifo, move || {
			let _ = reached_tx.send(());
			std::thread::sleep(held_for);
			match late {
				"a regular file" => {
					std::fs::rename(&at, at.with_extension("old")).unwrap();
					std::fs::write(&at, "kept").unwrap();
				},
				"nothing" => std::fs::rename(&at, at.with_extension("old")).unwrap(),
				_ => {},
			}
			let _ = moved_tx.send(());
		});
		let token = CancellationToken::new();
		let scoped = BlockingFs::native().with_cancellation(token.clone());
		let path = fifo.clone();
		let opener = std::thread::spawn(move || scoped.open_with(&path, &redirect()).map(drop));
		if reached.recv_timeout(LIMIT).is_err() {
			wrong.push(format!("{late}: the helper had not reached its open after {LIMIT:?}"));
		}
		token.cancel();
		if !wait(&|| opener.is_finished()) {
			wrong.push(format!("{late}: the open had not returned {LIMIT:?} after the token fired"));
		}
		if moved.recv_timeout(LIMIT).is_err() {
			wrong.push(format!("{late}: the helper's hold had not ended after {LIMIT:?}"));
		}
		let reader = (late == "the FIFO").then(|| {
			std::thread::sleep(Duration::from_millis(200));
			if crate::fifo::hooks::ended(&fifo) {
				wrong.push(format!("{late}: the helper ended with no reader"));
			}
			std::fs::OpenOptions::new()
				.read(true)
				.custom_flags(libc::O_NONBLOCK)
				.open(&fifo)
				.unwrap()
		});
		if !wait(&|| crate::fifo::hooks::ended(&fifo)) {
			wrong.push(format!("{late}: the helper had not ended after {LIMIT:?}"));
		}
		match (late, reader) {
			("a regular file", _) => {
				let got = std::fs::read_to_string(&fifo).unwrap();
				if got != "kept" {
					wrong.push(format!("{late}: the file holds {got:?}, not \"kept\""));
				}
			},
			("nothing", _) => match std::fs::symlink_metadata(&fifo) {
				Err(err) if err.kind() == io::ErrorKind::NotFound => {},
				Ok(m) if m.is_file() && m.len() == 0 => {},
				other => wrong.push(format!(
					"{late}: the path names {other:?}, not nothing or an empty regular file"
				)),
			},
			(_, Some(mut reader)) => {
				let mut got = Vec::new();
				if !matches!(reader.read_to_end(&mut got), Ok(0)) {
					wrong.push(format!("{late}: the reader got {got:?}, not end of file"));
				}
			},
			_ => unreachable!(),
		}
		if opener.is_finished() && opener.join().unwrap().is_ok() {
			wrong.push(format!("{late}: the open succeeded though its token fired"));
		}
	}
	assert!(wrong.is_empty(), "{wrong:#?}");
}

/// A `>` through a cancellable view whose FIFO is replaced by a regular file
/// just before its helper's open, while the call still waits for it, opens
/// that file and truncates it, as `open(2)` of the path with `O_TRUNC` does.
/// An open that waits instead (its helper on the FIFO the path no longer
/// names) fails the test within its bound: the token then ends the open.
#[cfg(target_os = "linux")]
#[test]
fn a_fifo_open_whose_path_names_a_regular_file_by_its_open_truncates_it() {
	const LIMIT: Duration = Duration::from_secs(10);
	let dir = TempDir::new("fifo-live");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let at = fifo.clone();
	crate::fifo::hooks::before_open(&fifo, move || {
		std::fs::rename(&at, at.with_extension("old")).unwrap();
		std::fs::write(&at, "replaced").unwrap();
	});
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());
	let path = fifo.clone();
	let opener = std::thread::spawn(move || {
		let mut file = scoped.open_with(&path, &redirect())?;
		file.write_all(b"new")
	});
	let start = std::time::Instant::now();
	while !opener.is_finished() && start.elapsed() < LIMIT {
		std::thread::sleep(Duration::from_millis(5));
	}
	let returned = opener.is_finished();
	if !returned {
		token.cancel();
	}
	let written = opener.join().unwrap();
	assert!(
		returned,
		"the open had not returned after {LIMIT:?}: its helper waits on a FIFO, not the regular \
		 file at the path"
	);
	written.unwrap();
	assert_eq!(std::fs::read_to_string(&fifo).unwrap(), "new", "the regular file was not truncated");
}

/// A read-only FIFO open that asks for `O_TRUNC` keeps it when its helper
/// opens the path (an open that creates), so the kernel asks the write
/// permission `O_TRUNC` asks, as of the plain open: a FIFO this process may
/// only read is refused (`EACCES`). Root may write it, so as root both open.
/// Both of the FIFO's ends are held, so each open ends at once.
#[cfg(target_os = "linux")]
#[test]
fn a_read_only_fifo_open_that_truncates_asks_the_write_permission_of_the_plain_open() {
	use std::os::unix::fs::PermissionsExt;
	let dir = TempDir::new("fifo-read-trunc");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let _both = std::fs::OpenOptions::new()
		.read(true)
		.write(true)
		.open(&fifo)
		.unwrap();
	std::fs::set_permissions(&fifo, std::fs::Permissions::from_mode(0o444)).unwrap();
	let mut options = OpenOptions::new();
	options
		.read(true)
		.custom_flags(libc::O_CREAT | libc::O_TRUNC);
	let outcome = |opened: io::Result<File>| opened.map(drop).map_err(|err| err.raw_os_error());
	let plain = outcome(BlockingFs::native().open_with(&fifo, &options));
	let scoped = BlockingFs::native().with_cancellation(CancellationToken::new());
	assert_eq!(outcome(scoped.open_with(&fifo, &options)), plain, "through a cancellable view");
	// SAFETY: `geteuid` has no preconditions.
	if unsafe { libc::geteuid() } != 0 {
		assert_eq!(plain, Err(Some(libc::EACCES)), "the plain open");
	}
}

/// The helper thread of a FIFO open runs with every signal blocked but
/// those a fault raises in the faulting thread, so a signal sent to the
/// process goes to a thread of the caller's, never to the helper (omp-shell
/// starts each of its helper threads so, and its signal handlers count on
/// it). The mask is read on the helper itself, inside the open it runs; the
/// open then waits for a writer that never comes, and the drop releases it.
#[cfg(unix)]
#[test]
fn a_fifo_opens_helper_thread_runs_with_the_callers_signals_blocked() {
	use std::sync::mpsc;
	let dir = TempDir::new("fifo-mask");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let meta = std::fs::metadata(&fifo).unwrap();
	let (tx, rx) = mpsc::channel();
	let open = FifoOpen::start(&fifo, &meta, false, false, false, move |path, _| {
		// SAFETY: plain data, filled by pthread_sigmask.
		let mut mask: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: a null new set only reads this thread's mask into `mask`.
		unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, std::ptr::null(), &raw mut mask) };
		// SAFETY: `mask` is a valid set and each number a valid signal.
		let blocked = |sig| unsafe { libc::sigismember(&raw const mask, sig) } == 1;
		let open_ones: Vec<libc::c_int> = [
			libc::SIGINT,
			libc::SIGQUIT,
			libc::SIGTERM,
			libc::SIGHUP,
			libc::SIGWINCH,
			libc::SIGCHLD,
			libc::SIGUSR1,
		]
		.into_iter()
		.filter(|&s| !blocked(s))
		.collect();
		let blocked_faults: Vec<libc::c_int> =
			[libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGFPE, libc::SIGTRAP, libc::SIGSYS]
				.into_iter()
				.filter(|&s| blocked(s))
				.collect();
		tx.send((open_ones, blocked_faults)).unwrap();
		std::fs::File::open(path)
	});
	let (open_ones, blocked_faults) = rx
		.recv_timeout(Duration::from_secs(30))
		.expect("the helper ran the open within 30 s");
	drop(open);
	assert!(open_ones.is_empty(), "signals open on the helper: {open_ones:?}");
	assert!(blocked_faults.is_empty(), "fault signals blocked on the helper: {blocked_faults:?}");
}

/// Failure mode: starting a FIFO open's helper thread puts the calling
/// thread's mask back through glibc's `pthread_sigmask`, which leaves glibc's
/// own signals 32 and 33 out of a set it sets: a thread that blocks them with
/// the system call has them unblocked once the open has started.
#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn starting_a_fifo_open_keeps_the_callers_block_on_signals_32_and_33() {
	/// `rt_sigprocmask(how, set)` on the calling thread with the kernel's
	/// 64-signal set (`pthread_sigmask` leaves glibc's own signals out); the
	/// mask before the call. A null `set` only reads.
	fn kernel_mask(how: libc::c_int, set: Option<u64>) -> u64 {
		let mut old = 0u64;
		let set = set.as_ref().map_or(std::ptr::null(), std::ptr::from_ref);
		// SAFETY: `set` is null or a valid set, `old` is writable, and the
		// size is the kernel's.
		let rc = unsafe {
			libc::syscall(libc::SYS_rt_sigprocmask, how, set, &raw mut old, size_of::<u64>())
		};
		assert_eq!(rc, 0, "rt_sigprocmask: {}", std::io::Error::last_os_error());
		old
	}
	/// glibc's own signals 32 and 33: bit `n - 1` for signal `n`.
	const GLIBC_SIGNALS: u64 = (1 << (32 - 1)) | (1 << (33 - 1));
	let dir = TempDir::new("fifo-mask-32-33");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let meta = std::fs::metadata(&fifo).unwrap();
	let (held, after) = std::thread::spawn(move || {
		kernel_mask(libc::SIG_BLOCK, Some(GLIBC_SIGNALS));
		let held = kernel_mask(libc::SIG_BLOCK, None);
		assert_eq!(held & GLIBC_SIGNALS, GLIBC_SIGNALS, "the raw block took");
		// The helper gives up at once: only the mask around its start counts.
		let open = FifoOpen::start(&fifo, &meta, false, false, false, |_, _| {
			Err::<std::fs::File, _>(std::io::Error::from(std::io::ErrorKind::Unsupported))
		});
		drop(open);
		(held, kernel_mask(libc::SIG_BLOCK, None))
	})
	.join()
	.unwrap();
	assert_eq!(after, held, "the calling thread's mask {held:#x} became {after:#x}");
}

#[cfg(unix)]
#[test]
fn open_native_at_pools_and_reopens_by_retained_parent_authority() {
	use std::{ffi::CString, os::fd::OwnedFd};

	let dir = TempDir::new("pool-at-rename");
	let parent = dir.0.join("parent");
	let renamed = dir.0.join("renamed");
	std::fs::create_dir(&parent).unwrap();
	let display = parent.join("file");
	std::fs::write(&display, "abcdef").unwrap();

	let parent_fd = Arc::new(OwnedFd::from(std::fs::File::open(&parent).unwrap()));
	let fs = BlockingFs::native().begin_changes();
	let mut read = OpenOptions::new();
	read.read(true);
	let first = fs
		.open_native_at(
			Arc::clone(&parent_fd),
			CString::new("file").unwrap(),
			&display,
			&read,
			|| Ok(()),
		)
		.unwrap();
	assert_eq!(take(&first, 2), "ab");

	// Move the parent away so `display` no longer resolves, then verify reuse
	// and reopen through the retained directory authority.
	std::fs::rename(&parent, &renamed).unwrap();
	let second = fs
		.open_native_at(
			Arc::clone(&parent_fd),
			CString::new("file").unwrap(),
			&display,
			&read,
			|| Ok(()),
		)
		.unwrap();
	let mut owned = first.into_native().unwrap();
	let mut rest = String::new();
	owned.read_to_string(&mut rest).unwrap();
	assert_eq!(rest, "cdef");
	assert_eq!(take(&second, 6), "abcdef");

	// Unique native claim retires the pool's parent authority so ancestor
	// descriptors are never retained in the cache.
	let _ = second.native().unwrap();
	assert_eq!(Arc::strong_count(&parent_fd), 1);
	drop(second);
	drop(owned);
}

#[cfg(unix)]
#[test]
fn open_native_at_fifo_waits_observes_cancel_and_runs_before_fifo() {
	use std::{
		ffi::CString,
		os::fd::OwnedFd,
		sync::atomic::{AtomicUsize, Ordering},
	};

	let dir = TempDir::new("fifo-at-cancel");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let parent_fd = Arc::new(OwnedFd::from(std::fs::File::open(&dir.0).unwrap()));
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());
	let mut read = OpenOptions::new();
	read.read(true);
	let hooks = AtomicUsize::new(0);

	let writer_path = fifo.clone();
	let writer = std::thread::spawn(move || {
		std::thread::sleep(Duration::from_millis(150));
		std::fs::write(writer_path, "hi").unwrap();
	});
	let opened = scoped
		.open_native_at(Arc::clone(&parent_fd), CString::new("fifo").unwrap(), &fifo, &read, || {
			hooks.fetch_add(1, Ordering::Relaxed);
			Ok(())
		})
		.unwrap();
	let mut descriptor = opened.native().unwrap();
	let mut text = String::new();
	descriptor.read_to_string(&mut text).unwrap();
	writer.join().unwrap();
	assert_eq!(text, "hi");
	assert_eq!(hooks.load(Ordering::Relaxed), 1);
	drop(opened);
	assert_eq!(Arc::strong_count(&parent_fd), 1);

	let canceller = std::thread::spawn(move || {
		std::thread::sleep(Duration::from_millis(150));
		token.cancel();
	});
	let started = std::time::Instant::now();
	let err = scoped
		.open_native_at(Arc::clone(&parent_fd), CString::new("fifo").unwrap(), &fifo, &read, || {
			hooks.fetch_add(1, Ordering::Relaxed);
			Ok(())
		})
		.unwrap_err();
	canceller.join().unwrap();
	assert!(is_cancelled(&err), "{err}");
	assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
	assert_eq!(hooks.load(Ordering::Relaxed), 2);
	// Under [`SPAWNS`] ([`fifo_has_reader`]): another test's spawn that
	// copied the first open's reader holds it until its `exec`.
	assert!(!fifo_has_reader(&fifo), "a reader was left open");
	assert_eq!(Arc::strong_count(&parent_fd), 1);
}

/// Ordinary and nonblocking opens do not retire a traversal's cursors. A
/// failing FIFO hook is returned before any helper can take a connection.
/// The check for a reader holds [`SPAWNS`] ([`fifo_has_reader`]): another
/// test's spawn that copied the nonblocking reader while it was open, or a
/// scan whose `fstat` held it at its close, has let go of it by then.
#[cfg(unix)]
#[tokio::test]
async fn fifo_path_hook_only_precedes_a_cancellable_wait() {
	let dir = TempDir::new("fifo-path-hook");
	let path = dir.0.join("file");
	let fifo = dir.0.join("fifo");
	std::fs::write(&path, "payload").unwrap();
	BlockingFs::native().make_fifo(&fifo, 0o600).unwrap();
	let fs = Fs::native().with_cancellation(CancellationToken::new());
	let hooks = AtomicUsize::new(0);
	let before_fifo = || {
		hooks.fetch_add(1, Ordering::Relaxed);
		Err(io::Error::from_raw_os_error(libc::EIO))
	};
	let mut read = OpenOptions::new();
	read.read(true);
	let file = fs
		.open_with_before_fifo(&path, &read, before_fifo)
		.await
		.unwrap();
	let mut data = String::new();
	file.read_to_string_async(&mut data).await.unwrap();
	assert_eq!(data, "payload");
	let mut nonblocking = read.clone();
	nonblocking.custom_flags(libc::O_NONBLOCK);
	let file = fs
		.open_with_before_fifo(&fifo, &nonblocking, before_fifo)
		.await
		.unwrap();
	drop(file);
	assert_eq!(hooks.load(Ordering::Relaxed), 0);
	let error = fs
		.open_with_before_fifo(&fifo, &read, before_fifo)
		.await
		.unwrap_err();
	assert_eq!(error.raw_os_error(), Some(libc::EIO));
	assert_eq!(hooks.load(Ordering::Relaxed), 1);
	assert!(!fifo_has_reader(&fifo), "the failed hook started no reader");
}
/// A read-only FIFO open through a cancellable view goes through
/// `FifoOpen::start_reading`: under gVisor bytes another reader left, with
/// no writer, end it (the look's first limit, which only a look gives); on
/// Linux it waits for a writer, here until the token fires. The kernel is
/// named by `PI_VFS_TEST_KERNEL` (the Jobs set it from the pod's runtime);
/// unset, nothing is checked.
#[cfg(unix)]
#[test]
fn fifo_read_opens_through_a_cancellable_view_are_looked_at_only_on_gvisor() {
	use std::{io::Write, os::unix::fs::OpenOptionsExt};
	let Ok(kernel) = std::env::var("PI_VFS_TEST_KERNEL") else {
		eprintln!("UNKNOWN: PI_VFS_TEST_KERNEL is not set; nothing was checked");
		return;
	};
	let dir = TempDir::new("fifo-looked");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	let other = std::fs::OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(&fifo)
		.unwrap();
	{
		// No other test's process spawn or fork is under way while the writer
		// is open ([`SPAWNS`]): a child that holds a copy of it would end the
		// open on Linux too, as would a drop's copy of the descriptor table
		// made meanwhile, which is closed before the open
		// (`fifo_seam::wait_for_table_copies`).
		let _no_spawn = SPAWNS.read();
		let mut writer = std::fs::OpenOptions::new()
			.write(true)
			.custom_flags(libc::O_NONBLOCK)
			.open(&fifo)
			.unwrap();
		writer.write_all(b"ab").unwrap();
		drop(writer);
		crate::fs::fifo_seam::wait_for_table_copies();
	}
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());
	let canceller = std::thread::spawn(move || {
		std::thread::sleep(Duration::from_secs(2));
		token.cancel();
	});
	let opened = scoped.open(&fifo);
	canceller.join().unwrap();
	drop(other);
	assert_eq!(
		opened.is_ok(),
		kernel == "gvisor",
		"the open ended with no writer ({:?}), with PI_VFS_TEST_KERNEL={kernel}",
		opened.as_ref().err()
	);
}

/// Whether this process runs under gVisor: the release uname(2) gives ends
/// in `-gvisor` (`4.19.0-gvisor`).
#[cfg(target_os = "linux")]
fn on_gvisor() -> bool {
	let mut name = std::mem::MaybeUninit::<libc::utsname>::uninit();
	// SAFETY: uname fills the struct it is handed, which outlives the call.
	if unsafe { libc::uname(name.as_mut_ptr()) } != 0 {
		return false;
	}
	// SAFETY: uname succeeded, so it filled the struct.
	let name = unsafe { name.assume_init() };
	// SAFETY: uname's `release` is a NUL-terminated string in the struct.
	let release = unsafe { std::ffi::CStr::from_ptr(name.release.as_ptr()) };
	release.to_bytes().ends_with(b"-gvisor")
}

/// Ends a read-only open of a FIFO of mode `mode` with no writer, in each way
/// an open can end unopened: its token fires (a blocking caller), or its
/// future is dropped (an aborted job). After each, a non-blocking write-only
/// open, the next writer, must find no reader (`ENXIO`): a reader the open
/// left would take that writer's connection and close it unread, and the
/// bytes the writer wrote would be lost. Where the open waits in a child
/// ([`crate::fifo_child`]), it ends once the child has started; with
/// `refuse`, no open starts one, as where none can be made. No process spawn
/// is under way from just before the open ends to the writer's open
/// ([`SPAWNS`]): a child's copy of an end the open held would be such a
/// reader until its `exec`, as would a drop's copy of the descriptor table
/// made while the open held its end, which is closed before the writer's
/// open (`fifo_seam::wait_for_table_copies`). The ways whose next writer
/// found a reader, and how many children the opens started; `None`, after it
/// says why, where the case cannot be checked.
#[cfg(target_os = "linux")]
fn writers_after_unopened_reads(mode: u32, refuse: bool) -> Option<(Vec<String>, usize)> {
	use std::os::unix::{ffi::OsStrExt as _, fs::OpenOptionsExt as _};
	let dir = TempDir::new("fifo-unopened");
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	if mode & 0o200 == 0 {
		set_fifo_mode(&fifo, mode);
		let c_path = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
		// SAFETY: `c_path` is a NUL-terminated string alive for the call.
		let writable =
			unsafe { libc::faccessat(libc::AT_FDCWD, c_path.as_ptr(), libc::W_OK, libc::AT_EACCESS) };
		if writable == 0 {
			eprintln!(
				"UNKNOWN: this process may write a mode {mode:o} FIFO (root); nothing was checked"
			);
			return None;
		}
		if on_gvisor() {
			eprintln!(
				"KNOWN: under gVisor a read-only FIFO open still waits in open(2), and one that ends \
				 unopened on a FIFO this process may not write leaves that wait; nothing was checked"
			);
			return None;
		}
	}
	let watch = crate::fifo_child::seam::watch(&fifo);
	if refuse {
		watch.refuse();
	}
	let child = mode & 0o200 == 0 && !refuse;
	let mut found = Vec::new();
	for how in ["token", "drop"] {
		set_fifo_mode(&fifo, mode);
		let before = watch.started();
		let refused_before = watch.refused();
		// The open's child, where one is wanted, has started, and has had a
		// moment to reach `open(2)`; where the child is refused, the open was
		// refused it, and has had a moment to reach its own `open(2)`.
		let started = || {
			if child {
				assert!(children_started(&watch, before + 1), "{how}: no child started");
			} else if refuse {
				let deadline = std::time::Instant::now() + Duration::from_secs(10);
				while watch.refused() == refused_before {
					assert!(std::time::Instant::now() < deadline, "{how}: no open was refused a child");
					std::thread::sleep(Duration::from_millis(1));
				}
				std::thread::sleep(Duration::from_millis(100));
			}
		};
		let no_spawn = if how == "token" {
			let token = CancellationToken::new();
			let scoped = BlockingFs::native().with_cancellation(token.clone());
			let opener = {
				let fifo = fifo.clone();
				std::thread::spawn(move || scoped.open(&fifo))
			};
			std::thread::sleep(Duration::from_millis(150));
			started();
			let no_spawn = SPAWNS.read();
			token.cancel();
			let err = opener.join().unwrap().unwrap_err();
			assert!(is_cancelled(&err), "{how}: {err}");
			no_spawn
		} else {
			let runtime = tokio::runtime::Builder::new_current_thread()
				.enable_all()
				.build()
				.unwrap();
			let fs = Fs::native().with_cancellation(CancellationToken::new());
			let mut open = Box::pin(fs.open(&fifo));
			let waited = runtime
				.block_on(async { tokio::time::timeout(Duration::from_millis(150), &mut open).await });
			assert!(waited.is_err(), "{how}: the open returned with no writer");
			started();
			let no_spawn = SPAWNS.read();
			runtime.block_on(async move { drop(open) });
			no_spawn
		};
		crate::fs::fifo_seam::wait_for_table_copies();
		set_fifo_mode(&fifo, 0o600);
		match std::fs::OpenOptions::new()
			.write(true)
			.custom_flags(libc::O_NONBLOCK)
			.open(&fifo)
		{
			Err(err) if err.raw_os_error() == Some(libc::ENXIO) => {},
			Err(err) => panic!("{how}: the next writer's open: {err}"),
			// Its close lets a reader the open left go.
			Ok(_writer) => found.push(format!("{how}: the next writer found a reader the open left")),
		}
		drop(no_spawn);
	}
	Some((found, watch.started()))
}

/// The control of the row below: on a FIFO this process may write, a
/// read-only open that ends unopened leaves no reader for the next writer
/// (its helper's wait is released by a writer opened and closed at once),
/// and starts no child.
#[cfg(target_os = "linux")]
#[test]
fn a_read_open_ended_unopened_leaves_no_reader_on_a_fifo_it_may_write() {
	if let Some((found, children)) = writers_after_unopened_reads(0o600, false) {
		assert!(found.is_empty(), "{found:?}");
		assert_eq!(children, 0);
	}
}

/// On a FIFO this process may read but not write (mode 0400), a read-only
/// open that ends unopened leaves no reader either. No writer can be opened
/// to release a wait in `open(2)`, so the open waits in a child
/// ([`crate::fifo_child`]), which the end of the open kills.
#[cfg(target_os = "linux")]
#[test]
fn a_read_open_ended_unopened_leaves_no_reader_on_a_fifo_it_may_not_write() {
	if let Some((found, children)) = writers_after_unopened_reads(0o400, false) {
		assert!(found.is_empty(), "{found:?}");
		assert_eq!(children, 2, "each way's open waits in a child");
	}
}

/// Where no child can be made, a read-only open of a FIFO this process may
/// not write goes on as before children, in its helper's own `open(2)`, and
/// opens nothing first: the open that ends unopened leaves that `open(2)`,
/// whose reader the next writer finds (the loss the child removes).
#[cfg(target_os = "linux")]
#[test]
fn a_read_open_with_no_child_waits_in_its_own_open_as_before() {
	if let Some((found, children)) = writers_after_unopened_reads(0o400, true) {
		assert_eq!(found.len(), 2, "{found:?}");
		assert_eq!(children, 0);
	}
}

#[cfg(target_os = "linux")]
fn set_fifo_mode(path: &Path, mode: u32) {
	use std::os::unix::fs::PermissionsExt as _;
	std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

/// An end of the FIFO at `path`, opened without waiting: a reader, or with
/// `write` a writer (`ENXIO` with no reader).
#[cfg(target_os = "linux")]
fn fifo_end(path: &Path, write: bool) -> io::Result<std::fs::File> {
	use std::os::unix::fs::OpenOptionsExt as _;
	std::fs::OpenOptions::new()
		.read(!write)
		.write(write)
		.custom_flags(libc::O_NONBLOCK)
		.open(path)
}

/// A FIFO of mode 0400, which this process may read but not write, in a
/// directory of its own, and the seams of its opens in a child
/// ([`crate::fifo_child::seam`]); `None`, after it says why, where that
/// cannot be checked.
#[cfg(target_os = "linux")]
fn fifo_it_may_not_write(name: &str) -> Option<(TempDir, PathBuf, crate::fifo_child::seam::Watch)> {
	use std::os::unix::ffi::OsStrExt as _;
	let dir = TempDir::new(name);
	let fifo = dir.0.join("fifo");
	BlockingFs::native()
		.make_node(&fifo, crate::NodeKind::Fifo, 0o600)
		.unwrap();
	set_fifo_mode(&fifo, 0o400);
	let c_path = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
	// SAFETY: `c_path` is a NUL-terminated string alive for the call.
	if unsafe { libc::faccessat(libc::AT_FDCWD, c_path.as_ptr(), libc::W_OK, libc::AT_EACCESS) } == 0
	{
		eprintln!("UNKNOWN: this process may write a mode 400 FIFO (root); nothing was checked");
		return None;
	}
	if on_gvisor() {
		eprintln!(
			"KNOWN: under gVisor a read-only FIFO open waits in its own open(2); nothing was checked"
		);
		return None;
	}
	let watch = crate::fifo_child::seam::watch(&fifo);
	Some((dir, fifo, watch))
}

/// Whether `watch` saw `count` children start within 10 s; then a moment
/// for the last to reach `open(2)`.
#[cfg(target_os = "linux")]
fn children_started(watch: &crate::fifo_child::seam::Watch, count: usize) -> bool {
	let deadline = std::time::Instant::now() + Duration::from_secs(10);
	while watch.started() < count {
		if std::time::Instant::now() >= deadline {
			return false;
		}
		std::thread::sleep(Duration::from_millis(1));
	}
	std::thread::sleep(Duration::from_millis(50));
	true
}

/// How many descriptors of this process are ends of the FIFO at `path`:
/// open for reading or writing (an `O_PATH` descriptor is no end).
#[cfg(target_os = "linux")]
fn fifo_ends_held(path: &Path) -> usize {
	use std::os::unix::fs::MetadataExt as _;
	let meta = std::fs::metadata(path).unwrap();
	let id = (meta.dev(), meta.ino());
	std::fs::read_dir("/proc/self/fd")
		.unwrap()
		.filter_map(Result::ok)
		.filter(|entry| {
			let Ok(held) = std::fs::metadata(entry.path()) else {
				return false;
			};
			let info = Path::new("/proc/self/fdinfo").join(entry.file_name());
			let flags = std::fs::read_to_string(info).ok().and_then(|info| {
				info
					.lines()
					.find_map(|line| line.strip_prefix("flags:"))
					.and_then(|flags| i32::from_str_radix(flags.trim(), 8).ok())
			});
			(held.dev(), held.ino()) == id && flags.is_some_and(|flags| flags & libc::O_PATH == 0)
		})
		.count()
}

/// A writer that connected before a read-only open in a child ended is the
/// open's own: the end the child opened for it is closed unread when the
/// open is cancelled, as a result nobody took is. Bytes the writer wrote
/// while the open was held stay in the FIFO; its next write fails with
/// `EPIPE`, and the FIFO's next reader reads those bytes, then its later ones.
/// The open's thread is held once the child's end has come back
/// ([`crate::fifo_child::seam`]), so the cancel lands after the child's open.
/// A drop's copy of the descriptor table made while the reader, or the end
/// the child opened, was open is closed before the writer's next write
/// (`fifo_seam::wait_for_table_copies`).
#[cfg(target_os = "linux")]
#[test]
fn a_cancel_after_the_childs_open_closes_its_end_unread() {
	let Some((_dir, fifo, watch)) = fifo_it_may_not_write("fifo-child-cancel") else {
		return;
	};
	// A writer that waits for nothing: opened while a reader that goes at
	// once is there.
	set_fifo_mode(&fifo, 0o600);
	let no_spawn = SPAWNS.read();
	let reader = fifo_end(&fifo, false).unwrap();
	let mut writer = fifo_end(&fifo, true).unwrap();
	drop(reader);
	crate::fs::fifo_seam::wait_for_table_copies();
	drop(no_spawn);
	set_fifo_mode(&fifo, 0o400);
	let reached = watch.hold_after_open();
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());
	let opener = {
		let fifo = fifo.clone();
		std::thread::spawn(move || scoped.open(&fifo))
	};
	reached
		.recv_timeout(Duration::from_secs(10))
		.expect("the child's open did not return its end");
	writer.write_all(b"before ").unwrap();
	let no_spawn = SPAWNS.read();
	token.cancel();
	let err = opener.join().unwrap().unwrap_err();
	assert!(is_cancelled(&err), "{err}");
	crate::fs::fifo_seam::wait_for_table_copies();
	let lost = writer.write(b"x").map_err(|err| err.raw_os_error());
	assert_eq!(lost, Err(Some(libc::EPIPE)), "the cancelled open left a reader");
	let mut next = fifo_end(&fifo, false).unwrap();
	writer.write_all(b"after").unwrap();
	drop(writer);
	let mut got = String::new();
	next.read_to_string(&mut got).unwrap();
	drop(no_spawn);
	assert_eq!(got, "before after", "the cancelled open read the FIFO");
	assert_eq!(watch.started(), 1);
}

/// Bytes a reader left in a FIFO with no writer do not end a read-only open
/// in a child: as a blocking open, it waits for a writer, and then reads
/// those bytes and the writer's. A drop's copy of the descriptor table made
/// while the first writer was open is closed before the open
/// (`fifo_seam::wait_for_table_copies`).
#[cfg(target_os = "linux")]
#[test]
fn a_childs_open_waits_for_a_writer_past_bytes_a_reader_left() {
	let Some((_dir, fifo, watch)) = fifo_it_may_not_write("fifo-child-leftover") else {
		return;
	};
	set_fifo_mode(&fifo, 0o600);
	let no_spawn = SPAWNS.read();
	let other = fifo_end(&fifo, false).unwrap();
	let mut writer = fifo_end(&fifo, true).unwrap();
	writer.write_all(b"old").unwrap();
	drop(writer);
	crate::fs::fifo_seam::wait_for_table_copies();
	drop(no_spawn);
	set_fifo_mode(&fifo, 0o400);
	let scoped = BlockingFs::native().with_cancellation(CancellationToken::new());
	let (sent, opened) = std::sync::mpsc::channel();
	let opener = {
		let fifo = fifo.clone();
		std::thread::spawn(move || {
			let _ = sent.send(scoped.open(&fifo));
		})
	};
	assert!(children_started(&watch, 1), "no child started");
	assert!(
		opened.recv_timeout(Duration::from_millis(300)).is_err(),
		"the open returned with no writer"
	);
	set_fifo_mode(&fifo, 0o600);
	let no_spawn = SPAWNS.read();
	let mut writer = fifo_end(&fifo, true).unwrap();
	writer.write_all(b"new").unwrap();
	drop(writer);
	drop(no_spawn);
	let mut end = opened
		.recv_timeout(Duration::from_secs(10))
		.expect("the open did not return for its writer")
		.unwrap();
	opener.join().unwrap();
	let mut got = String::new();
	end.read_to_string(&mut got).unwrap();
	assert_eq!(got, "oldnew");
	drop(other);
}

/// A writer already there ends a read-only open in a child at once, as it
/// ends a blocking open; the end it returns reads the writer's bytes.
#[cfg(target_os = "linux")]
#[test]
fn a_childs_open_returns_at_once_for_a_writer_already_there() {
	let Some((_dir, fifo, watch)) = fifo_it_may_not_write("fifo-child-writer") else {
		return;
	};
	set_fifo_mode(&fifo, 0o600);
	let no_spawn = SPAWNS.read();
	let reader = fifo_end(&fifo, false).unwrap();
	let mut writer = fifo_end(&fifo, true).unwrap();
	drop(reader);
	drop(no_spawn);
	set_fifo_mode(&fifo, 0o400);
	let scoped = BlockingFs::native().with_cancellation(CancellationToken::new());
	let started = std::time::Instant::now();
	let mut end = scoped.open(&fifo).unwrap();
	// An open that waited for another writer would not return at all; 10 s
	// leaves room for a loaded machine.
	assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
	assert_eq!(watch.started(), 1);
	writer.write_all(b"idle").unwrap();
	drop(writer);
	let mut got = String::new();
	end.read_to_string(&mut got).unwrap();
	assert_eq!(got, "idle");
}

/// While a read-only open in a child waits, this process holds no end of
/// the FIFO (its pin, where it has one, is an `O_PATH` descriptor, no end),
/// so a process another thread forks meanwhile copies none. The control: an
/// end opened meanwhile is seen.
#[cfg(target_os = "linux")]
#[test]
fn a_read_open_in_a_child_holds_no_end_while_it_waits() {
	let Some((_dir, fifo, watch)) = fifo_it_may_not_write("fifo-child-held") else {
		return;
	};
	let token = CancellationToken::new();
	let scoped = BlockingFs::native().with_cancellation(token.clone());
	let opener = {
		let fifo = fifo.clone();
		std::thread::spawn(move || scoped.open(&fifo))
	};
	assert!(children_started(&watch, 1), "no child started");
	let control = fifo_end(&fifo, false).unwrap();
	assert_eq!(fifo_ends_held(&fifo), 1, "control: an end this process holds is not seen");
	drop(control);
	assert_eq!(fifo_ends_held(&fifo), 0, "the open holds an end of the FIFO while it waits");
	token.cancel();
	let err = opener.join().unwrap().unwrap_err();
	assert!(is_cancelled(&err), "{err}");
}

/// A writer that opens, writes and closes at once ends a read-only open in a
/// child, as it ends a blocking open: the end it returns reads those bytes,
/// with no second writer.
#[cfg(target_os = "linux")]
#[test]
fn a_childs_open_reads_a_writer_that_came_and_went() {
	let Some((_dir, fifo, watch)) = fifo_it_may_not_write("fifo-child-came") else {
		return;
	};
	let scoped = BlockingFs::native().with_cancellation(CancellationToken::new());
	let (sent, opened) = std::sync::mpsc::channel();
	let opener = {
		let fifo = fifo.clone();
		std::thread::spawn(move || {
			let _ = sent.send(scoped.open(&fifo));
		})
	};
	assert!(children_started(&watch, 1), "no child started");
	set_fifo_mode(&fifo, 0o600);
	// The child in `open(2)` is the reader the writer's open needs.
	let deadline = std::time::Instant::now() + Duration::from_secs(10);
	loop {
		let no_spawn = SPAWNS.read();
		match fifo_end(&fifo, true) {
			Ok(mut writer) => {
				writer.write_all(b"first").unwrap();
				drop(writer);
				drop(no_spawn);
				break;
			},
			Err(err)
				if err.raw_os_error() == Some(libc::ENXIO) && std::time::Instant::now() < deadline =>
			{
				drop(no_spawn);
				std::thread::sleep(Duration::from_millis(1));
			},
			Err(err) => panic!("the writer's open: {err}"),
		}
	}
	let mut end = opened
		.recv_timeout(Duration::from_secs(10))
		.expect("the open did not return for its writer")
		.unwrap();
	opener.join().unwrap();
	let mut got = String::new();
	end.read_to_string(&mut got).unwrap();
	assert_eq!(got, "first");
}
