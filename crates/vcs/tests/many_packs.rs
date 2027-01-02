//! The reads a commit draft makes (changed paths, tree modes, commit details,
//! blobs and `rev:path` ids) in a clone of thousands of small packs, as a
//! clone that fetches often and repacks rarely has. The vendored gix-odb
//! (crates/vendor/gix-odb/README.md) keeps such a read from rescanning the
//! pack directory; before it, each read by full id rescanned it, at a cost
//! that grows with the number of index files times the number of packs in
//! the multi-pack-index.
//!
//! The other rows compare the same reads with git's own output in a
//! repository with a rename, a submodule and a symlink, with an unborn HEAD,
//! with the reftable backend, and after a fetch adds a pack to a repository
//! whose object store is already open.

use std::{
	fs,
	io::Write,
	path::Path,
	process::{Command, Stdio},
	time::{Duration, Instant},
};

use omp_vcs::{DiffOptions, git::GitRepo};
use tempfile::TempDir;

/// Packs in the multi-pack-index, then packs written after it.
const PACKS_IN_MIDX: usize = 4_000;
const PACKS_AFTER_MIDX: usize = 1_000;
/// A lookup of an id that no object has. Before and after the fix alike, it
/// searches every loaded index and then rescans the pack directory once,
/// for a pack written since the last scan.
const ABSENT_ID: &str = "0123456789abcdef0123456789abcdef01234567";
/// A read that rescans costs about as much as the lookup of an absent id; a
/// read that does not rescan costs a small part of it.
const RESCAN_RATIO: u32 = 4;

fn git_in(dir: &Path, args: &[&str], input: Option<&[u8]>) -> String {
	let mut child = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args([
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.org",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.autocrlf=false",
			"-c",
			"maintenance.auto=false",
			"-c",
			"gc.auto=0",
			"-c",
			"protocol.file.allow=always",
		])
		.args(args)
		.stdin(if input.is_some() {
			Stdio::piped()
		} else {
			Stdio::null()
		})
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.unwrap();
	if let Some(input) = input {
		child.stdin.take().unwrap().write_all(input).unwrap();
	}
	let output = child.wait_with_output().unwrap();
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	String::from_utf8(output.stdout).unwrap()
}

fn git(dir: &Path, args: &[&str]) -> String {
	git_in(dir, args, None).trim_end().to_owned()
}

fn git_bytes(dir: &Path, args: &[&str]) -> Vec<u8> {
	let output = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(args)
		.output()
		.unwrap();
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	output.stdout
}

/// The commit `main` points at, or `None` before its first commit.
fn tip(dir: &Path) -> Option<String> {
	let output = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(["rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"])
		.output()
		.unwrap();
	// `--verify --quiet` exits 1, printing nothing, for a ref that does not
	// exist.
	assert!(output.status.success() || output.stdout.is_empty(), "git rev-parse failed");
	output
		.status
		.success()
		.then(|| String::from_utf8(output.stdout).unwrap().trim().to_owned())
}

/// Appends `count` commits to `main`, each in a pack of its own, each
/// changing one of 50 files under `d/`. `first` numbers the commits.
fn commit_in_own_packs(dir: &Path, first: usize, count: usize) {
	let parent = tip(dir);
	let mut input = Vec::new();
	for i in first..first + count {
		let message = format!("c{i}\n");
		let data = format!("line {i}\n");
		write!(
			input,
			"commit refs/heads/main\ncommitter T <t@example.org> {} +0000\ndata {}\n{message}",
			1_700_000_000 + i,
			message.len()
		)
		.unwrap();
		if let (true, Some(parent)) = (i == first, &parent) {
			writeln!(input, "from {parent}").unwrap();
		}
		write!(
			input,
			"M 100644 inline d/f{}.txt\ndata {}\n{data}\ncheckpoint\n\n",
			i % 50,
			data.len()
		)
		.unwrap();
	}
	input.extend_from_slice(b"done\n");
	git_in(
		dir,
		&["-c", "fastimport.unpackLimit=0", "fast-import", "--quiet", "--done"],
		Some(&input),
	);
}

fn init(dir: &Path, extra: &[&str]) {
	fs::create_dir_all(dir).unwrap();
	let mut args = vec!["init", "-q", "-b", "main"];
	args.extend_from_slice(extra);
	git(dir, &args);
}

fn count_packs(dir: &Path) -> usize {
	fs::read_dir(dir.join(".git/objects/pack"))
		.unwrap()
		.filter(|entry| {
			entry
				.as_ref()
				.unwrap()
				.path()
				.extension()
				.is_some_and(|ext| ext == "idx")
		})
		.count()
}

/// The result of `read` and the least time of three runs of it, so that a
/// moment of load on the machine does not count.
fn fastest<T>(mut read: impl FnMut() -> T) -> (T, Duration) {
	let mut least = Duration::MAX;
	let mut out = None;
	for _ in 0..3 {
		let start = Instant::now();
		out = Some(read());
		least = least.min(start.elapsed());
	}
	(out.unwrap(), least)
}

/// Runs `read` and asserts that it does not rescan the pack directory: it
/// costs under 1/`RESCAN_RATIO` of a lookup of an absent id, measured next to
/// it in the same process.
fn without_rescan<T>(repo: &GitRepo, what: &str, read: impl FnMut() -> T) -> T {
	let (out, took) = fastest(read);
	let ((), miss) = fastest(|| assert_eq!(repo.resolve_ref(ABSENT_ID).unwrap(), None));
	assert!(
		took * RESCAN_RATIO < miss,
		"{what} took {took:?} against {miss:?} for an absent id: it rescans the pack directory"
	);
	out
}

#[test]
fn draft_reads_in_a_clone_of_thousands_of_packs_do_not_rescan_them() {
	let temp = TempDir::new().unwrap();
	let root = temp.path().join("many");
	init(&root, &[]);
	commit_in_own_packs(&root, 0, PACKS_IN_MIDX);
	git(&root, &["multi-pack-index", "write"]);
	commit_in_own_packs(&root, PACKS_IN_MIDX, PACKS_AFTER_MIDX);
	git(&root, &["reset", "-q", "--hard"]);
	assert_eq!(count_packs(&root), PACKS_IN_MIDX + PACKS_AFTER_MIDX);
	fs::write(root.join("d/f1.txt"), "staged\n").unwrap();
	git(&root, &["add", "d/f1.txt"]);
	let head = git(&root, &["rev-parse", "HEAD"]);
	let parent = git(&root, &["rev-parse", "HEAD~1"]);
	let path = "d/f1.txt";

	let repo = GitRepo::require(&root).unwrap();
	// The first read opens the store: one scan of the pack directory, as git
	// makes at every start.
	let cached = DiffOptions { cached: true, ..DiffOptions::default() };
	assert_eq!(repo.changed_files(&cached).unwrap(), [path]);

	let modes = without_rescan(&repo, "ls_tree(head, [path])", || {
		repo.ls_tree(&head, &[path.to_owned()]).unwrap()
	});
	assert_eq!(modes.len(), 1);
	let details =
		without_rescan(&repo, "commit_details(head)", || repo.commit_details(&head).unwrap());
	assert_eq!(details.parents, std::slice::from_ref(&parent));
	let older =
		without_rescan(&repo, "commit_details(parent)", || repo.commit_details(&parent).unwrap());
	assert_eq!(older.sha, parent);
	let spec = format!("{head}:{path}");
	let blob =
		without_rescan(&repo, "show_blob(head:path)", || repo.show_blob(&spec, None).unwrap());
	assert_eq!(blob.bytes, git_bytes(&root, &["cat-file", "blob", &spec]));
	for rev in [&head, &parent] {
		let spec = format!("{rev}:{path}");
		let id = without_rescan(&repo, "resolve_ref(rev:path)", || repo.resolve_ref(&spec).unwrap());
		assert_eq!(id.as_deref(), Some(git(&root, &["rev-parse", &spec]).as_str()));
	}
	let changed =
		without_rescan(&repo, "changed_files(cached)", || repo.changed_files(&cached).unwrap());
	assert_eq!(changed, [path]);
}

#[test]
fn a_pack_fetched_after_the_store_opened_is_found_by_full_id_short_id_and_rev_path() {
	let temp = TempDir::new().unwrap();
	let origin = temp.path().join("origin");
	init(&origin, &[]);
	commit_in_own_packs(&origin, 0, 20);
	let clone = temp.path().join("clone");
	git(temp.path(), &[
		"clone",
		"-q",
		"--no-local",
		origin.to_str().unwrap(),
		clone.to_str().unwrap(),
	]);
	let repo = GitRepo::require(&clone).unwrap();
	let head = git(&clone, &["rev-parse", "HEAD"]);
	assert_eq!(repo.commit_details(&head).unwrap().sha, head);

	// One pack per fetch: transfer.unpackLimit=1 keeps git from exploding a
	// small fetch into loose objects.
	let mut fetched = Vec::new();
	for first in [20, 21, 22] {
		commit_in_own_packs(&origin, first, 1);
		let packs = count_packs(&clone);
		git(&clone, &["-c", "transfer.unpackLimit=1", "fetch", "-q", "origin", "main"]);
		assert_eq!(count_packs(&clone), packs + 1, "the fetch wrote one pack");
		fetched.push(git(&clone, &["rev-parse", "FETCH_HEAD"]));
	}

	let by_full = repo.commit_details(&fetched[0]).unwrap();
	assert_eq!(by_full.sha, fetched[0]);
	let by_short = repo.commit_details(&fetched[1][..12]).unwrap();
	assert_eq!(by_short.sha, fetched[1]);
	let spec = format!("{}:d/f22.txt", fetched[2]);
	assert_eq!(
		repo.resolve_ref(&spec).unwrap().as_deref(),
		Some(git(&clone, &["rev-parse", &spec]).as_str())
	);
	let blob = repo.show_blob(&spec, None).unwrap();
	assert_eq!(blob.bytes, b"line 22\n");
}

/// The draft's reads of `repo` at `root` equal git's: tree modes, commit
/// details, staged paths, and the blob and id of each `HEAD:path`.
fn assert_reads_match_git(root: &Path, repo: &GitRepo, paths: &[&str]) {
	let tree = git(root, &["ls-tree", "-r", "-z", "HEAD"]);
	let expected: Vec<(String, u32)> = tree
		.split('\0')
		.filter(|record| !record.is_empty())
		.map(|record| {
			let (meta, path) = record.split_once('\t').unwrap();
			(path.to_owned(), u32::from_str_radix(meta.split(' ').next().unwrap(), 8).unwrap())
		})
		.collect();
	let listed: Vec<(String, u32)> = repo
		.ls_tree("HEAD", &[])
		.unwrap()
		.into_iter()
		.map(|entry| (entry.path, entry.mode))
		.collect();
	assert_eq!(listed, expected);

	let raw = git(root, &["show", "-s", "--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%B", "HEAD"]);
	let fields: Vec<&str> = raw.splitn(6, '\0').collect();
	let details = repo.commit_details("HEAD").unwrap();
	assert_eq!(details.sha, fields[0]);
	assert_eq!(details.parents.join(" "), fields[1]);
	assert_eq!(
		(details.author.name.as_str(), details.author.email.as_str()),
		(fields[2], fields[3])
	);
	assert_eq!(details.message.trim_end(), fields[5].trim_end());

	let staged: Vec<String> = git(root, &["diff", "--cached", "--name-only", "-z"])
		.split('\0')
		.filter(|path| !path.is_empty())
		.map(str::to_owned)
		.collect();
	let changed = repo
		.changed_files(&DiffOptions { cached: true, ..DiffOptions::default() })
		.unwrap();
	assert_eq!(changed, staged);

	for path in paths {
		let spec = format!("HEAD:{path}");
		let id = git(root, &["rev-parse", &spec]);
		assert_eq!(repo.resolve_ref(&spec).unwrap().as_deref(), Some(id.as_str()), "{spec}");
		// A gitlink names a commit of the submodule, which this object store does
		// not hold: compare blob bytes only for a blob's mode.
		let mode = expected
			.iter()
			.find(|(listed, _)| listed == path)
			.map_or_else(|| panic!("{path} is not in HEAD's tree"), |(_, mode)| *mode);
		if matches!(mode, 0o100644 | 0o100755 | 0o120000) {
			assert_eq!(
				repo.show_blob(&spec, None).unwrap().bytes,
				git_bytes(root, &["cat-file", "blob", &spec])
			);
		}
	}
}

#[test]
fn reads_match_git_with_a_staged_rename_a_submodule_and_a_symlink() {
	let temp = TempDir::new().unwrap();
	let module = temp.path().join("module");
	init(&module, &[]);
	fs::write(module.join("m.txt"), "module\n").unwrap();
	git(&module, &["add", "m.txt"]);
	git(&module, &["commit", "-qm", "module"]);

	let root = temp.path().join("repo");
	init(&root, &[]);
	fs::write(root.join("old.txt"), "moved content, long enough to be found as a rename\n").unwrap();
	fs::write(root.join("target.txt"), "target\n").unwrap();
	#[cfg(unix)]
	std::os::unix::fs::symlink("target.txt", root.join("link")).unwrap();
	git(&root, &["add", "."]);
	git(&root, &["submodule", "add", "-q", module.to_str().unwrap(), "sub"]);
	git(&root, &["commit", "-qm", "base"]);
	git(&root, &["mv", "old.txt", "new.txt"]);

	let repo = GitRepo::require(&root).unwrap();
	let mut paths = vec!["old.txt", "target.txt", "sub", ".gitmodules"];
	if cfg!(unix) {
		paths.push("link");
	}
	assert_reads_match_git(&root, &repo, &paths);
	assert_eq!(
		repo
			.changed_files(&DiffOptions { cached: true, ..DiffOptions::default() })
			.unwrap(),
		["new.txt"]
	);
}

#[test]
fn reads_match_git_with_an_unborn_head() {
	let temp = TempDir::new().unwrap();
	let root = temp.path().join("repo");
	init(&root, &[]);
	fs::write(root.join("a.txt"), "a\n").unwrap();
	git(&root, &["add", "a.txt"]);
	let repo = GitRepo::require(&root).unwrap();

	assert!(repo.commit_details("HEAD").is_err());
	assert!(repo.ls_tree("HEAD", &[]).is_err());
	assert_eq!(repo.resolve_ref("HEAD").unwrap(), None);
	assert_eq!(
		repo
			.changed_files(&DiffOptions { cached: true, ..DiffOptions::default() })
			.unwrap(),
		["a.txt"]
	);
	let blob = git(&root, &["rev-parse", ":a.txt"]);
	assert_eq!(repo.show_blob(&blob, None).unwrap().bytes, b"a\n");
}

#[test]
fn reads_match_git_in_a_reftable_repository() {
	let temp = TempDir::new().unwrap();
	let root = temp.path().join("repo");
	init(&root, &["--ref-format=reftable"]);
	fs::write(root.join("a.txt"), "a\n").unwrap();
	git(&root, &["add", "a.txt"]);
	git(&root, &["commit", "-qm", "one"]);
	fs::write(root.join("a.txt"), "b\n").unwrap();
	git(&root, &["add", "a.txt"]);
	let repo = GitRepo::require(&root).unwrap();
	assert_reads_match_git(&root, &repo, &["a.txt"]);
}
