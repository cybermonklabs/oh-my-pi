//! Cross-platform fallback isolation: git worktree, or plain recursive copy.
//!
//! When `lower` is a git working tree, [`start`](IsolationBackend::start)
//! registers `merged` via
//! `git worktree add --detach --no-checkout <merged> <HEAD>` under the
//! repository's registration lock (`crate::registration`), then checks it out
//! with `git reset --hard` outside the lock and runs the `post-checkout` hook
//! as that add would have (`crate::hooks`).
//! Stop tears it down with `git worktree remove --force`. This lets git
//! itself manage refs/index/HEAD inside `merged`, keeping
//! [`diff`](IsolationBackend::diff) on the `git diff` path. Every git call
//! names its repository and runs without omp's repository-local Git
//! variables (`crate::git_process`).
//!
//! Otherwise we do a vanilla recursive copy, preserving file modes and
//! mtimes so the default mtime-skipping diff path stays fast. There is no
//! file-system magic; the caller pays full filesystem-copy cost up front
//! and an `rm -rf` on teardown.

use std::{
	ffi::{OsStr, OsString},
	fmt,
	fs::FileType,
	io,
	path::{Path, PathBuf},
	process::{Command, Output},
	sync::Arc,
	time::{Duration, Instant},
};

use async_trait::async_trait;

use crate::{
	BackendKind, CloneExclusions, IsoError, IsoResult, IsolationBackend, ProbeResult,
	command_failed,
	git_process::{Spawned, spawn_piped},
	pipes::{self, ChildIo},
	tree::{self, TreeCopy},
};

pub struct RcopyBackend;

#[async_trait]
impl IsolationBackend for RcopyBackend {
	fn kind(&self) -> BackendKind {
		BackendKind::Rcopy
	}

	fn probe(&self) -> ProbeResult {
		// Pure-stdlib fallback path is always available. We don't probe for
		// `git` here because the non-git branch doesn't need it; the git
		// branch will surface a clear unavailable-error if `lower` is a git
		// tree but `git` is missing from PATH.
		ProbeResult::available()
	}

	fn start(&self, lower: &Path, merged: &Path) -> IsoResult<()> {
		// Spelled without a Windows `\\?\` prefix: every git call below names it.
		let lower = crate::git_process::git_spelling(&tree::canonical_existing_dir(
			lower,
			"rcopy source",
			IsoError::other,
		)?);
		let merged = std::path::absolute(merged).unwrap_or_else(|_| merged.to_path_buf());
		tree::prepare_destination(&merged, "rcopy", tree::remove_existing)?;
		if is_git_worktree(&lower) {
			let source = Source::read(&lower)?;
			// Only the registration is written under the repository's lock
			// (`crate::registration`); the checkout of every file and the
			// post-checkout hook run outside it, so isolated runs of one
			// repository still check out together.
			{
				let mut registration = crate::lock_worktree_registrations(&source.common_dir)?;
				registration.intend_add(&merged).map_err(|err| {
					crate::IsoError::other(format!(
						"record the intent of the worktree registration: {err}"
					))
				})?;
				if let Err(err) = git_worktree_add(&lower, &merged, &source.head) {
					// An add dies on a half-written registration, which a git
					// outside omp may be writing: the start hears of it now.
					registration.tell_after_failed_add();
					return Err(err);
				}
			}
			git_checkout(&merged)?;
			if let Some(hook) =
				crate::hooks::run_post_checkout_hook(&source.hook, &merged, &source.head)?
			{
				checked("post-checkout hook", hook)?;
			}
			// `worktree add --detach HEAD` lands on a clean checkout. omp
			// (and friends) expect `merged` to mirror `lower`'s **live**
			// working tree, so seed the index + working tree + untracked
			// files exactly as they exist in lower. No applyBaseline call
			// in the caller — every backend's post-`start` invariant is
			// the same.
			seed_dirty_state(&lower, &merged)
		} else {
			recursive_copy(&lower, &merged)
		}
	}

	fn stop(&self, merged: &Path) -> IsoResult<()> {
		// Best-effort: if we recognise this path as a registered worktree,
		// use git to remove it (so the parent repo's worktree list stays
		// consistent). Otherwise just rm -rf.
		if is_git_worktree(merged) {
			// A workspace still registered in its source repository: its
			// removal deletes that registration, under the lock. Without the
			// lock in time the registration stays, whole, for a prune.
			let registration = git_common_dir(merged)
				.ok()
				.and_then(|common| crate::lock_worktree_registrations_to_clean_up(&common).ok());
			if registration.is_some() {
				let _ = git_worktree_remove(merged);
			}
			drop(registration);
		}
		match std::fs::remove_dir_all(merged) {
			Ok(()) => Ok(()),
			Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
			Err(err) => Err(IsoError::other(format!("unable to remove {}: {err}", merged.display()))),
		}
	}
}

fn is_git_worktree(path: &Path) -> bool {
	// A regular working tree has `.git` as a dir; a linked worktree has it
	// as a `gitdir: …` text file. Either way, presence of `.git` is the
	// signal git itself uses.
	std::fs::symlink_metadata(path.join(".git")).is_ok()
}

/// What a start reads of its source checkout, in one `git rev-parse`.
struct Source {
	/// Its common git dir (a linked worktree's is its main repository's),
	/// absolute.
	common_dir: PathBuf,
	/// Where `find_hook` looks for `post-checkout` in a `git worktree add` run
	/// there (`crate::hooks`), absolute.
	hook:       PathBuf,
	/// The commit `HEAD` names.
	head:       String,
}

impl Source {
	fn read(lower: &Path) -> IsoResult<Self> {
		let out = git_capture(lower, &[
			"rev-parse",
			"--git-common-dir",
			"--git-path",
			"hooks/post-checkout",
			"HEAD",
		])?;
		let text = String::from_utf8(out)
			.map_err(|err| IsoError::other(format!("git rev-parse printed no UTF-8: {err}")))?;
		let mut lines = text.lines().map(|line| line.trim_end_matches('\r'));
		let (Some(common_dir), Some(hook), Some(head)) = (lines.next(), lines.next(), lines.next())
		else {
			return Err(IsoError::other(format!("git rev-parse printed too little: {text:?}")));
		};
		// Git prints a path relative to the checkout's root, where it runs.
		Ok(Self {
			common_dir: lower.join(common_dir),
			hook:       lower.join(hook),
			head:       head.to_owned(),
		})
	}
}

/// Register `merged` as a linked worktree of `lower` at `head`, detached,
/// with nothing checked out yet ([`git_checkout`] fills it).
fn git_worktree_add(lower: &Path, merged: &Path, head: &str) -> IsoResult<()> {
	let args = [
		OsStr::new("worktree"),
		OsStr::new("add"),
		OsStr::new("--detach"),
		OsStr::new("--no-checkout"),
		merged.as_os_str(),
		OsStr::new(head),
	];
	checked("git worktree add", run_registration_git(lower, &args)?).map(drop)
}

/// Check out `HEAD` into the worktree [`git_worktree_add`] registered: the
/// command `git worktree add` itself runs for its checkout.
fn git_checkout(merged: &Path) -> IsoResult<()> {
	let args = ["reset", "--hard", "--no-recurse-submodules", "--quiet"];
	checked("git reset --hard", run_git(merged, &args, None)?).map(drop)
}

/// The common git dir of the checkout `repo` (a linked worktree's is its
/// main repository's), absolute.
fn git_common_dir(repo: &Path) -> IsoResult<PathBuf> {
	let out = git_capture(repo, &["rev-parse", "--git-common-dir"])?;
	let text = String::from_utf8(out)
		.map_err(|err| IsoError::other(format!("git common dir is not valid UTF-8: {err}")))?;
	Ok(repo.join(text.trim_end_matches(['\r', '\n'])))
}

/// Where `find_hook` looks for `post-checkout` in a `git worktree add` run in
/// the checkout `repo` (`crate::hooks`), absolute.
pub(crate) fn post_checkout_hook_path(repo: &Path) -> IsoResult<PathBuf> {
	let out = git_capture(repo, &["rev-parse", "--git-path", "hooks/post-checkout"])?;
	let text = String::from_utf8(out)
		.map_err(|err| IsoError::other(format!("git hooks path is not valid UTF-8: {err}")))?;
	Ok(repo.join(text.trim_end_matches(['\r', '\n'])))
}

fn git_worktree_remove(merged: &Path) -> IsoResult<()> {
	let args =
		[OsStr::new("worktree"), OsStr::new("remove"), OsStr::new("--force"), merged.as_os_str()];
	checked("git worktree remove", run_registration_git(merged, &args)?).map(drop)
}

/// Replicate `lower`'s live working tree on top of a freshly-checked-out
/// worktree at `merged`. Three passes mirror what `git status` would
/// report at `lower`:
///
///  1. **Staged** — `git diff --binary --cached` from lower, applied to both
///     the index and the working tree of `merged`.
///  2. **Unstaged** — `git diff --binary` from lower, applied to the working
///     tree only.
///  3. **Untracked** — every path listed by `git ls-files --others
///     --exclude-standard -z` from lower, recursively copied into the same
///     relative location under `merged`.
///
/// Result: `git status` inside `merged` reports the same dirty set as
/// `lower` at the moment `start()` was called, so the rest of the PAL
/// contract ("merged mirrors lower's live working tree") holds for
/// rcopy on git inputs too.
fn seed_dirty_state(lower: &Path, merged: &Path) -> IsoResult<()> {
	let staged = Arc::new(git_capture(lower, &["diff", "--binary", "--no-color", "--cached"])?);
	if !staged.is_empty() {
		git_apply(merged, &staged, &["--cached"])?;
		git_apply(merged, &staged, &[])?;
	}

	let unstaged = Arc::new(git_capture(lower, &["diff", "--binary", "--no-color"])?);
	if !unstaged.is_empty() {
		git_apply(merged, &unstaged, &[])?;
	}

	let untracked = git_capture(lower, &["ls-files", "--others", "--exclude-standard", "-z"])?;
	for path_bytes in untracked.split(|b| *b == 0) {
		if path_bytes.is_empty() {
			continue;
		}
		let rel = std::str::from_utf8(path_bytes)
			.map_err(|err| IsoError::other(format!("untracked path is not valid UTF-8: {err}")))?;
		let src = lower.join(rel);
		let dst = merged.join(rel);
		if let Some(parent) = dst.parent() {
			std::fs::create_dir_all(parent)
				.map_err(|err| IsoError::other(format!("create {}: {err}", parent.display())))?;
		}
		copy_path(&src, &dst)?;
	}

	Ok(())
}

fn git_capture(cwd: &Path, args: &[&str]) -> IsoResult<Vec<u8>> {
	checked(format_args!("git {}", args.join(" ")), run_git(cwd, args, None)?)
}

fn git_apply(cwd: &Path, patch: &Arc<Vec<u8>>, extra: &[&str]) -> IsoResult<()> {
	let mut args = vec!["apply", "--binary", "--whitespace=nowarn"];
	args.extend_from_slice(extra);
	checked("git apply", run_git(cwd, &args, Some(Arc::clone(patch)))?).map(drop)
}

/// Stdout of a successful `output`; [`command_failed`] labelled `what`
/// otherwise.
fn checked(what: impl fmt::Display, output: Output) -> IsoResult<Vec<u8>> {
	if output.status.success() {
		return Ok(output.stdout);
	}
	Err(command_failed(what, output.status.code().unwrap_or(-1), &output.stderr))
}

/// Deadlines for one `git` invocation, see [`GIT_LIMITS`].
#[derive(Clone, Copy)]
pub(crate) struct Limits {
	/// How long the child may run before it is killed.
	exit:  Duration,
	/// How long stdout/stderr may stay open once the child has exited.
	drain: Duration,
}

/// Limits for every rcopy `git` call.
///
/// `exit` is generous because a Windows checkout of a very large repository
/// legitimately takes minutes; it exists so a `git` that never exits fails the
/// isolation instead of parking a blocking thread, and the task that awaits
/// it, forever (#17901). `drain` covers pipes that outlive the child: every
/// process holding an inherited write end keeps them open, whether a lingering
/// git grandchild or, on Windows, where handle inheritance is process-wide, an
/// unrelated child the host spawned while the pipes were inheritable. The
/// child's output is complete once it exits, so EOF is not awaited past
/// `drain`.
const GIT_LIMITS: Limits = Limits { exit: Duration::from_mins(10), drain: Duration::from_secs(5) };

/// Limits for a post-checkout hook (`crate::hooks`): git waits for its hook
/// however long it runs, and so does a start. Output a process the hook left
/// running still holds open is not awaited past `drain`.
pub(crate) const HOOK_LIMITS: Limits =
	Limits { exit: Duration::MAX, drain: Duration::from_secs(5) };

/// The longest wait for the child's pipes before its exit status is read
/// again, while waiting under [`Limits::exit`].
const EXIT_POLL: Duration = Duration::from_millis(10);

/// Run `git` in the checkout `repo` with `args` under [`GIT_LIMITS`],
/// feeding `stdin` when given. The repository is named, not looked for:
/// `--git-dir=<repo>/.git --work-tree=<repo>` (a `.git` file of a linked
/// worktree included), so neither a variable of this process's environment
/// nor a repository above `repo` can stand in for it. A non-zero exit is
/// returned, not raised; see [`run_program`] for the errors.
fn run_git(
	repo: &Path,
	args: &[impl AsRef<OsStr>],
	stdin: Option<Arc<Vec<u8>>>,
) -> IsoResult<Output> {
	run_git_spawned(repo, args, stdin, spawn_piped)
}

/// [`run_git`] for a git that writes or deletes a registration (`worktree
/// add`, `worktree remove`), which dies with this process
/// ([`crate::git_process::spawn_dying_with_this_process`]): one that outlived
/// omp would go on writing after the registration lock was released with omp.
/// The other git processes of a start write no registration and spawn
/// plainly.
fn run_registration_git(repo: &Path, args: &[impl AsRef<OsStr>]) -> IsoResult<Output> {
	run_git_spawned(repo, args, None, crate::git_process::spawn_dying_with_this_process)
}

/// How [`run_command`] starts its child: `cmd`, its stdout and stderr to
/// pipes, its stdin to a pipe when the flag says so, else to the null device
/// ([`spawn_piped`], [`crate::git_process::spawn_dying_with_this_process`]).
pub(crate) type Spawn = fn(&mut Command, bool) -> io::Result<Spawned>;

/// [`run_git`], started by `spawn`.
fn run_git_spawned(
	repo: &Path,
	args: &[impl AsRef<OsStr>],
	stdin: Option<Arc<Vec<u8>>>,
	spawn: Spawn,
) -> IsoResult<Output> {
	let repo = crate::git_process::git_spelling(repo);
	let mut git_dir = OsString::from("--git-dir=");
	git_dir.push(repo.join(".git"));
	let mut work_tree = OsString::from("--work-tree=");
	work_tree.push(&repo);
	let mut named = vec![git_dir, work_tree];
	named.extend(args.iter().map(|arg| arg.as_ref().to_owned()));
	run_program(Path::new("git"), &repo, &named, stdin, GIT_LIMITS, spawn)
}

/// Run `<program> -C <cwd> <args>` (git, or a stand-in for it), feeding
/// `stdin` when given, with none of the repository-local Git variables of
/// this process's environment (`crate::git_process`), started by `spawn`.
///
/// # Errors
/// - [`IsoError::Unavailable`] when `program` is not on `PATH`.
/// - [`IsoError::Other`] when the child cannot be spawned or waited on, its
///   pipes cannot be set up or waited on, it is still running after
///   `limits.exit` (it is killed; on Windows the job it ran in goes with omp),
///   or it exits 0 without consuming all of `stdin`.
fn run_program(
	program: &Path,
	cwd: &Path,
	args: &[impl AsRef<OsStr>],
	stdin: Option<Arc<Vec<u8>>>,
	limits: Limits,
	spawn: Spawn,
) -> IsoResult<Output> {
	let mut label = String::from("git");
	for arg in args {
		label.push(' ');
		label.push_str(&arg.as_ref().to_string_lossy());
	}
	let mut cmd = Command::new(program);
	crate::git_process::clear_local_git_env(&mut cmd);
	cmd.arg("-C").arg(cwd).args(args);
	run_command(cmd, &label, stdin, limits, spawn).map_err(|failure| match failure {
		RunFailure::Spawn(err) if err.kind() == io::ErrorKind::NotFound => IsoError::unavailable(
			"`git` not on PATH; rcopy cannot materialise a worktree from a git source",
		),
		RunFailure::Spawn(err) => IsoError::other(format!("spawn {label}: {err}")),
		RunFailure::Run(err) => err,
	})
}

/// Why [`run_command`] has no output.
pub(crate) enum RunFailure {
	/// The program could not be started.
	Spawn(io::Error),
	/// It started, and then could not be waited on or read, or ran too long.
	Run(IsoError),
}

/// Run `cmd` (labelled `label` in errors) under `limits` with piped output,
/// started by `spawn`, feeding `stdin` when given. A non-zero exit is
/// returned, not raised.
///
/// The calling thread drains the child's stdout and stderr and writes its
/// stdin ([`ChildIo`]), between reads of its exit status: a call starts no
/// thread.
pub(crate) fn run_command(
	mut cmd: Command,
	label: &str,
	stdin: Option<Arc<Vec<u8>>>,
	limits: Limits,
	spawn: Spawn,
) -> Result<Output, RunFailure> {
	let mut child = spawn(&mut cmd, stdin.is_some()).map_err(RunFailure::Spawn)?;
	let mut io = ChildIo::attach(&mut child, stdin).map_err(|err| {
		reap(&mut child);
		RunFailure::Run(IsoError::other(format!("{label}: set up its pipes: {err}")))
	})?;
	let started = Instant::now();
	let status = loop {
		match child.try_wait() {
			Ok(Some(status)) => break status,
			Ok(None) if started.elapsed() < limits.exit => {
				if let Err(err) = io.pump(EXIT_POLL) {
					reap(&mut child);
					return Err(RunFailure::Run(IsoError::other(format!(
						"wait for the pipes of {label}: {err}"
					))));
				}
			},
			Ok(None) => {
				reap(&mut child);
				return Err(RunFailure::Run(IsoError::other(format!(
					"{label} did not exit within {:?}; killed it",
					limits.exit
				))));
			},
			Err(err) => {
				reap(&mut child);
				return Err(RunFailure::Run(IsoError::other(format!("wait {label}: {err}"))));
			},
		}
	};
	// The output is complete once the child exits, unless another process
	// still holds a write end: read on until EOF or `limits.drain`.
	let deadline = Instant::now() + limits.drain;
	while !io.is_finished() {
		let left = deadline.saturating_duration_since(Instant::now());
		if left.is_zero() {
			break;
		}
		io.pump(left).map_err(|err| {
			RunFailure::Run(IsoError::other(format!("wait for the pipes of {label}: {err}")))
		})?;
	}
	let (stdout, stderr, written) = io.finish();
	if status.success() {
		match written {
			pipes::Stdin::None | pipes::Stdin::Written => {},
			pipes::Stdin::Failed(err) => {
				return Err(RunFailure::Run(IsoError::other(format!("write stdin to {label}: {err}"))));
			},
			pipes::Stdin::Unfinished => {
				return Err(RunFailure::Run(IsoError::other(format!(
					"{label} exited before reading all of stdin"
				))));
			},
		}
	}
	Ok(Output { status, stdout, stderr })
}

/// Kill `child` and reap it. Only the direct child: on Windows a killed `git`
/// launcher leaves its descendants running.
fn reap(child: &mut Spawned) {
	let _ = child.kill();
	let _ = child.wait();
}

/// Copy a single path (regular file, symlink, or directory) from `src`
/// to `dst`, preserving mtime. Used by the untracked-files pass;
/// directories are recursed via [`tree::copy_dir_contents`].
fn copy_path(src: &Path, dst: &Path) -> IsoResult<()> {
	let meta = std::fs::symlink_metadata(src)
		.map_err(|err| IsoError::other(format!("stat {}: {err}", src.display())))?;
	if meta.file_type().is_symlink() {
		tree::copy_symlink(src, dst, meta.file_type())
	} else if meta.file_type().is_dir() {
		std::fs::create_dir_all(dst)
			.map_err(|err| IsoError::other(format!("create {}: {err}", dst.display())))?;
		tree::copy_dir_contents(src, dst, &CloneExclusions::default(), &Rcopy)?;
		Rcopy.finish_dir(src, dst)
	} else {
		Rcopy.file(src, dst, meta.file_type())
	}
}

/// Recursive copy preserving file modes (via `std::fs::copy`) and mtimes.
/// `copy` already preserves mtime on the macOS/Linux platforms we care
/// about, but we still set it explicitly to keep behaviour consistent
/// across hosts where the stdlib promise is weaker.
fn recursive_copy(lower: &Path, merged: &Path) -> IsoResult<()> {
	std::fs::create_dir_all(merged)
		.map_err(|err| IsoError::other(format!("create {}: {err}", merged.display())))?;
	tree::copy_dir_contents(lower, merged, &CloneExclusions::default(), &Rcopy).map(drop)
}

struct Rcopy;

impl TreeCopy for Rcopy {
	fn symlink(&self, src: &Path, dst: &Path, file_type: FileType) -> IsoResult<()> {
		tree::copy_symlink(src, dst, file_type)
	}

	fn file(&self, src: &Path, dst: &Path, _file_type: FileType) -> IsoResult<()> {
		std::fs::copy(src, dst).map_err(|err| {
			IsoError::other(format!("copy {} -> {}: {err}", src.display(), dst.display()))
		})?;
		copy_mtime(src, dst);
		Ok(())
	}

	fn finish_dir(&self, src: &Path, dst: &Path) -> IsoResult<()> {
		copy_mtime(src, dst);
		Ok(())
	}
}

/// Mirror `src`'s mtime onto the file or directory `dst`. Failures are
/// silently ignored — the mtime hint is an optimisation for [`crate::diff`],
/// not a correctness requirement.
fn copy_mtime(src: &Path, dst: &Path) {
	let Ok(mtime) = std::fs::metadata(src).and_then(|meta| meta.modified()) else {
		return;
	};
	let _ = set_mtime(dst, mtime);
}

/// One path-based time update: rcopy holds no handle to `dst`
/// (`std::fs::copy` closes it), so opening one for `futimens` would add an
/// open and a close per copied entry. `dst` is never a symlink here, but not
/// following keeps a swapped-in link from redirecting the write. Pre-epoch
/// times are not mirrored.
#[cfg(unix)]
fn set_mtime(path: &Path, mtime: std::time::SystemTime) -> std::io::Result<()> {
	mtime
		.duration_since(std::time::UNIX_EPOCH)
		.map_err(std::io::Error::other)?;
	std::fs::set_times_nofollow(path, std::fs::FileTimes::new().set_modified(mtime))
}

/// `fs::set_times` opens `path` with just write-attributes access and backup
/// semantics, so it works on readonly files and directories.
#[cfg(windows)]
fn set_mtime(path: &Path, mtime: std::time::SystemTime) -> std::io::Result<()> {
	std::fs::set_times(path, std::fs::FileTimes::new().set_modified(mtime))
}

#[cfg(not(any(unix, windows)))]
fn set_mtime(path: &Path, mtime: std::time::SystemTime) -> std::io::Result<()> {
	std::fs::File::open(path)?.set_modified(mtime)
}

#[cfg(test)]
mod tests {
	use std::{
		fs,
		path::{Path, PathBuf},
		process::Stdio,
		sync::atomic::{AtomicU64, Ordering},
		time::{SystemTime, UNIX_EPOCH},
	};

	use super::*;

	/// The non-git `start` path mirrors file and directory mtimes, including
	/// on readonly files, so the mtime-skipping diff stays fast.
	#[cfg(unix)]
	#[test]
	fn rcopy_preserves_file_and_dir_mtimes() {
		use std::os::unix::fs::PermissionsExt as _;

		let root = TempDirGuard::new();
		let lower = root.path().join("lower");
		let sub = lower.join("sub");
		fs::create_dir_all(&sub).expect("create lower/sub");
		let file = sub.join("file.txt");
		fs::write(&file, b"hello").expect("write lower file");
		let file_mtime = UNIX_EPOCH + std::time::Duration::new(1_000_000_000, 123_456_789);
		let dir_mtime = UNIX_EPOCH + std::time::Duration::new(1_100_000_000, 0);
		fs::File::open(&file)
			.and_then(|f| f.set_modified(file_mtime))
			.expect("set file mtime");
		fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).expect("make file readonly");
		fs::File::open(&sub)
			.and_then(|d| d.set_modified(dir_mtime))
			.expect("set dir mtime");

		let merged = root.path().join("merged");
		RcopyBackend.start(&lower, &merged).expect("rcopy start");

		let mtime = |path: &Path| {
			fs::metadata(path)
				.and_then(|m| m.modified())
				.expect("mtime")
		};
		assert_eq!(mtime(&merged.join("sub/file.txt")), file_mtime);
		assert_eq!(mtime(&merged.join("sub")), dir_mtime);
	}

	/// A directory symlink must be recreated as a directory link; Windows
	/// cannot traverse a file link that points at a directory.
	#[cfg(windows)]
	#[test]
	fn rcopy_recreates_directory_symlink_as_directory_link() {
		use std::os::windows::fs::FileTypeExt as _;

		let root = TempDirGuard::new();
		let lower = root.path().join("lower");
		fs::create_dir_all(lower.join("target")).expect("create lower/target");
		fs::write(lower.join("target/inner.txt"), b"inner").expect("write inner file");
		if let Err(err) = std::os::windows::fs::symlink_dir("target", lower.join("link")) {
			// Creating symlinks needs Developer Mode or the symlink privilege.
			eprintln!("skipping: cannot create directory symlink: {err}");
			return;
		}

		let merged = root.path().join("merged");
		RcopyBackend.start(&lower, &merged).expect("rcopy start");

		let link = merged.join("link");
		let file_type = fs::symlink_metadata(&link)
			.expect("link metadata")
			.file_type();
		assert!(file_type.is_symlink_dir(), "expected a directory link, got {file_type:?}");
		assert_eq!(fs::read(link.join("inner.txt")).expect("read through link"), b"inner");
	}

	struct TempDirGuard(PathBuf);

	impl TempDirGuard {
		fn new() -> Self {
			static COUNTER: AtomicU64 = AtomicU64::new(0);
			let nanos = SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time should be after epoch")
				.as_nanos();
			let dir = std::env::temp_dir().join(format!(
				"pi-iso-rcopy-test-{}-{nanos}-{}",
				std::process::id(),
				COUNTER.fetch_add(1, Ordering::Relaxed)
			));
			fs::create_dir_all(&dir).expect("create temp test directory");
			Self(dir)
		}

		fn path(&self) -> &Path {
			&self.0
		}
	}

	impl Drop for TempDirGuard {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.0);
		}
	}

	/// An executable stub standing in for `git`, which runs `script`.
	///
	/// A child writes it ([`crate::testprog`]): written here, a fork by
	/// another test's thread could keep it open for writing, and running it
	/// would fail with `ETXTBSY`.
	#[cfg(unix)]
	fn stub(root: &TempDirGuard, script: &str) -> PathBuf {
		let path = root.path().join("git");
		crate::testprog::write(&path, &format!("#!/bin/sh\n{script}\n"));
		path
	}

	#[cfg(unix)]
	#[test]
	fn run_program_drains_stderr_while_writing_stdin() {
		let root = TempDirGuard::new();
		let git = stub(
			&root,
			"printf 'simulated apply failure\\n' >&2\nyes x | head -c 4194304 >&2\ncat \
			 >/dev/null\nexit 42",
		);

		let patch = Arc::new(vec![b'p'; 4 * 1024 * 1024]);
		let output = run_program(
			&git,
			root.path(),
			&["apply"],
			Some(patch),
			GIT_LIMITS,
			crate::git_process::spawn_dying_with_this_process,
		)
		.expect("stub consumes stdin and exits");
		let err = checked("git apply", output).expect_err("exit 42 is a failure");
		assert!(
			err.to_string()
				.starts_with("git apply (exit 42): simulated apply failure")
		);
	}

	/// A `git` that never exits is killed at the deadline instead of blocking
	/// isolation setup forever (#17901).
	#[cfg(unix)]
	#[test]
	fn run_program_kills_a_child_that_never_exits() {
		let root = TempDirGuard::new();
		let git = stub(&root, "exec sleep 30");
		let limits = Limits { exit: Duration::from_millis(200), drain: Duration::from_secs(5) };

		let started = Instant::now();
		let err = run_program(
			&git,
			root.path(),
			&["worktree", "add"],
			None,
			limits,
			crate::git_process::spawn_dying_with_this_process,
		)
		.expect_err("stalled child must fail");
		assert!(started.elapsed() < Duration::from_secs(10), "took {:?}", started.elapsed());
		assert!(err.to_string().contains("did not exit within 200ms"), "{err}");
	}

	/// Output pipes that another process still holds after `git` exits must not
	/// keep the caller waiting for EOF (#17901).
	#[cfg(unix)]
	#[test]
	fn run_program_returns_when_pipes_outlive_the_child() {
		let root = TempDirGuard::new();
		let pid_file = root.path().join("holder.pid");
		let git = stub(
			&root,
			&format!("printf out\nsleep 30 &\necho $! > '{}'\nexit 0", pid_file.display()),
		);
		let limits = Limits { exit: Duration::from_secs(10), drain: Duration::from_millis(200) };

		let started = Instant::now();
		let result = run_program(
			&git,
			root.path(),
			&["worktree", "add"],
			None,
			limits,
			crate::git_process::spawn_dying_with_this_process,
		);
		let elapsed = started.elapsed();
		if let Ok(pid) = fs::read_to_string(&pid_file) {
			let _ = Command::new("kill").arg(pid.trim()).status();
		}
		let output = result.expect("child exited 0");
		assert!(elapsed < Duration::from_secs(10), "took {elapsed:?}");
		assert!(output.status.success());
		assert_eq!(output.stdout, b"out");
	}

	/// A `git` call drains the child's pipes on the calling thread and starts
	/// no thread, however it is spawned: a helper thread per pipe and call
	/// could each get a glibc arena of its own, which keeps its memory after
	/// the thread ends.
	///
	/// The stub reports its parent's thread count while the call waits on it.
	/// The test runs alone, in a test process of its own, so no other test's
	/// threads are counted.
	#[cfg(target_os = "linux")]
	#[test]
	fn run_program_starts_no_thread() {
		const ALONE: &str = "PI_ISO_RUN_PROGRAM_ALONE";
		const NAME: &str = "rcopy::tests::run_program_starts_no_thread";
		const REPORT: &str = "threads while the call waited on the child:";
		if std::env::var_os(ALONE).is_none() {
			let exe = std::env::current_exe().expect("the test binary");
			let output = Command::new(exe)
				.args(["--exact", NAME, "--test-threads=1", "--nocapture"])
				.env(ALONE, "1")
				.output()
				.expect("run the test alone");
			let text = format!(
				"{}{}",
				String::from_utf8_lossy(&output.stdout),
				String::from_utf8_lossy(&output.stderr)
			);
			assert!(output.status.success(), "{text}");
			// A filter that matches no test passes too: the report says this one
			// ran.
			assert!(text.contains(REPORT), "UNKNOWN: the test did not run alone: {text}");
			return;
		}
		let root = TempDirGuard::new();
		// Time for the call to start any thread it starts, the count, output on
		// both pipes, and stdin read to its end.
		let git = stub(&root, "sleep 0.3\nls /proc/$PPID/task | wc -l\necho err >&2\ncat >/dev/null");
		let spawns: [(&str, Spawn); 2] = [
			("spawn_piped", spawn_piped),
			("spawn_dying_with_this_process", crate::git_process::spawn_dying_with_this_process),
		];
		for (name, spawn) in spawns {
			let before = fs::read_dir("/proc/self/task")
				.expect("list threads")
				.count();
			let output = run_program(
				&git,
				root.path(),
				&["apply"],
				Some(Arc::new(b"patch".to_vec())),
				GIT_LIMITS,
				spawn,
			)
			.expect("the stub exits 0");
			let during: usize = String::from_utf8_lossy(&output.stdout)
				.trim()
				.parse()
				.expect("the stub's thread count");
			println!("{REPORT} {during}, before it: {before} ({name})");
			assert_eq!(during, before, "{name}");
			assert_eq!(output.stderr, b"err\n", "{name}");
		}
	}

	/// Run the installed git in `repo` (this test process has no Git
	/// variables of its own); its stdout, trimmed.
	fn git_in(repo: &Path, args: &[&str]) -> String {
		let output = Command::new("git")
			.arg("-C")
			.arg(repo)
			.args(["-c", "user.name=t", "-c", "user.email=t@e.x"])
			.args(args)
			.output()
			.expect("run git");
		assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout)
			.expect("git prints UTF-8")
			.trim_end()
			.to_owned()
	}

	/// A repository at `<root>/lower` with `tracked.txt` committed.
	fn repository(root: &TempDirGuard) -> PathBuf {
		let lower = root.path().join("lower");
		fs::create_dir_all(&lower).expect("create lower");
		git_in(&lower, &["init", "-q"]);
		fs::write(lower.join("tracked.txt"), "committed\n").expect("write tracked.txt");
		git_in(&lower, &["add", "tracked.txt"]);
		git_in(&lower, &["commit", "-q", "-m", "base"]);
		lower
	}

	/// Where the hooks below record what they saw, in the checkout they run
	/// in.
	const RECORD: &str = "post-checkout-record";

	/// A `post-checkout` hook that records, in its cwd, which hook it is
	/// (`tag`), its arguments, the Git variables it was given, the first
	/// `PATH` entry, the checkout a `git` it runs works on, and its stdin;
	/// then exits `exit`.
	fn recording_hook(tag: &str, exit: i32) -> String {
		format!(
			r#"#!/bin/sh
{{
	echo "hook={tag}"
	echo "args=$1 $2 $3"
	for name in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX GIT_EXEC_PATH; do
		eval "echo \"$name=\${{$name-<unset>}}\""
	done
	echo "path0=${{PATH%%:*}}"
	here=$(pwd -P)
	top=$(cd "$(git rev-parse --show-toplevel)" && pwd -P)
	if [ "$here" = "$top" ]; then echo "git-sees=this checkout"; else echo "git-sees=$top"; fi
	if read -r line; then echo "stdin=$line"; else echo "stdin=empty"; fi
}} > {RECORD}
exit {exit}
"#
		)
	}

	/// Write `script` at `path`; executable unless `executable` is false
	/// (Windows has no such bit).
	fn write_hook(path: &Path, script: &str, executable: bool) {
		fs::create_dir_all(path.parent().expect("a hook has a dir")).expect("create the hooks dir");
		#[cfg(unix)]
		if executable {
			crate::testprog::write(path, script);
			return;
		}
		let _ = executable;
		fs::write(path, script).expect("write the hook");
	}

	/// The start of a checkout of `lower` by stock `git worktree add
	/// --detach` (the control) and by rcopy: for each, what its hook
	/// recorded (`None`: no hook ran) and whether the start failed.
	fn start_beside_stock_git(root: &TempDirGuard, lower: &Path) -> [(Option<String>, bool); 2] {
		let control = root.path().join("control");
		let stock = Command::new("git")
			.arg("-C")
			.arg(lower)
			.args(["worktree", "add", "--detach"])
			.arg(&control)
			.arg("HEAD")
			.stdin(Stdio::null())
			.output()
			.expect("run git worktree add");
		let merged = root.path().join("merged");
		let ours = RcopyBackend.start(lower, &merged);
		if let Err(err) = &ours {
			eprintln!("rcopy start failed: {err}");
		}
		if !stock.status.success() {
			eprintln!("stock git worktree add failed: {}", String::from_utf8_lossy(&stock.stderr));
		}
		let record = |checkout: &Path| fs::read_to_string(checkout.join(RECORD)).ok();
		[(record(&control), !stock.status.success()), (record(&merged), ours.is_err())]
	}

	/// The hook in the common dir's `hooks` runs as `git worktree add` runs
	/// it: in the new checkout, with the null object id, the commit and `1`,
	/// stdin empty, without `GIT_DIR` or `GIT_WORK_TREE`, so a `git` it runs
	/// works on the new checkout.
	#[test]
	fn the_post_checkout_hook_runs_as_stock_worktree_add_runs_it() {
		let root = TempDirGuard::new();
		let lower = repository(&root);
		write_hook(&lower.join(".git/hooks/post-checkout"), &recording_hook("common", 0), true);

		let [stock, ours] = start_beside_stock_git(&root, &lower);
		let head = git_in(&lower, &["rev-parse", "HEAD"]);
		let record = stock.0.as_deref().expect("control: stock git ran the hook");
		assert!(record.contains(&format!("args={} {head} 1\n", "0".repeat(head.len()))), "{record}");
		assert!(record.contains("GIT_DIR=<unset>\nGIT_WORK_TREE=<unset>\n"), "{record}");
		assert!(record.contains("git-sees=this checkout\n"), "{record}");
		assert_eq!(ours, stock, "rcopy ran the hook otherwise than stock git");
	}

	/// A relative `core.hooksPath` names a dir of the source checkout, as
	/// for stock git: the hook there runs, not the one committed at that
	/// path, which the new checkout holds.
	#[test]
	fn a_relative_hooks_path_is_read_from_the_source_checkout() {
		let root = TempDirGuard::new();
		let lower = repository(&root);
		let hook = lower.join(".githooks/post-checkout");
		write_hook(&hook, &recording_hook("committed", 0), true);
		git_in(&lower, &["add", ".githooks"]);
		git_in(&lower, &["commit", "-q", "-m", "hooks"]);
		git_in(&lower, &["config", "core.hooksPath", ".githooks"]);
		write_hook(&hook, &recording_hook("source", 0), true);

		let [stock, ours] = start_beside_stock_git(&root, &lower);
		let record = stock.0.as_deref().expect("control: stock git ran a hook");
		assert!(record.starts_with("hook=source\n"), "control: stock git ran {record}");
		assert_eq!(ours, stock, "rcopy ran another hook than stock git");
	}

	/// An absolute `core.hooksPath` is where the hook is.
	#[test]
	fn an_absolute_hooks_path_is_where_the_hook_is() {
		let root = TempDirGuard::new();
		let lower = repository(&root);
		let hooks = root.path().join("hooks");
		write_hook(&hooks.join("post-checkout"), &recording_hook("absolute", 0), true);
		write_hook(&lower.join(".git/hooks/post-checkout"), &recording_hook("common", 0), true);
		git_in(&lower, &["config", "core.hooksPath", hooks.to_str().expect("a UTF-8 path")]);

		let [stock, ours] = start_beside_stock_git(&root, &lower);
		let record = stock.0.as_deref().expect("control: stock git ran a hook");
		assert!(record.starts_with("hook=absolute\n"), "control: stock git ran {record}");
		assert_eq!(ours, stock, "rcopy ran another hook than stock git");
	}

	/// A hook that fails fails the start, as it fails stock git's add.
	#[test]
	fn a_failing_hook_fails_the_start() {
		let root = TempDirGuard::new();
		let lower = repository(&root);
		write_hook(&lower.join(".git/hooks/post-checkout"), &recording_hook("common", 3), true);

		let [stock, ours] = start_beside_stock_git(&root, &lower);
		assert!(
			stock.0.is_some() && stock.1,
			"control: stock git ran the hook and failed: {stock:?}"
		);
		assert_eq!(ours, stock, "rcopy ended otherwise than stock git");
	}

	/// A hook file without the executable bit does not run, and one without a
	/// `#!` line runs under `/bin/sh`, as for stock git.
	#[cfg(unix)]
	#[test]
	fn hooks_run_or_not_by_their_mode_and_first_line_as_for_stock_git() {
		for (executable, shebang) in [(false, true), (true, false)] {
			let root = TempDirGuard::new();
			let lower = repository(&root);
			let script = recording_hook("common", 0);
			let script = if shebang {
				script.as_str()
			} else {
				script.split_once('\n').unwrap().1
			};
			write_hook(&lower.join(".git/hooks/post-checkout"), script, executable);

			let [stock, ours] = start_beside_stock_git(&root, &lower);
			assert_eq!(stock.0.is_some(), executable, "control: stock git, executable {executable}");
			assert_eq!(ours, stock, "executable {executable}, #! line {shebang}");
		}
	}

	/// Where [`a_start_under_a_dirty_git_environment_leaves_the_source_alone`]
	/// tells its child the source checkout.
	const DIRTY_SOURCE: &str = "PI_ISO_TEST_RCOPY_DIRTY_SOURCE";

	/// omp started with the source's `GIT_DIR`, `GIT_WORK_TREE` and
	/// `GIT_INDEX_FILE` (from a git hook, say) starts a checkout of it that
	/// mirrors its staged and unstaged changes, and leaves the source as it
	/// was: no git call of the start works on the source in place of the new
	/// checkout.
	#[test]
	fn a_start_under_a_dirty_git_environment_leaves_the_source_alone() {
		let root = TempDirGuard::new();
		let lower = repository(&root);
		fs::write(lower.join("staged.txt"), "staged\n").expect("write staged.txt");
		git_in(&lower, &["add", "staged.txt"]);
		fs::write(lower.join("tracked.txt"), "unstaged\n").expect("change tracked.txt");
		let status = git_in(&lower, &["status", "--porcelain"]);
		assert_eq!(status, "A  staged.txt\n M tracked.txt", "control: the source is dirty");

		let git_dir = lower.join(".git");
		let output = Command::new(std::env::current_exe().expect("this test binary"))
			.args([
				"--exact",
				"rcopy::tests::start_with_the_environment_given",
				"--ignored",
				"--nocapture",
				"--test-threads=1",
			])
			.env(DIRTY_SOURCE, &lower)
			.env("GIT_DIR", &git_dir)
			.env("GIT_WORK_TREE", &lower)
			.env("GIT_INDEX_FILE", git_dir.join("index"))
			.stdin(Stdio::null())
			.output()
			.expect("run the start in a child");
		assert!(
			output.status.success(),
			"{}\n{}",
			String::from_utf8_lossy(&output.stdout),
			String::from_utf8_lossy(&output.stderr)
		);

		assert_eq!(git_in(&lower, &["status", "--porcelain"]), status, "the source changed");
		assert_eq!(fs::read_to_string(lower.join("tracked.txt")).unwrap(), "unstaged\n");
		let merged = root.path().join("merged");
		assert_eq!(
			git_in(&merged, &["status", "--porcelain"]),
			status,
			"the checkout mirrors the source"
		);
	}

	/// Run by [`a_start_under_a_dirty_git_environment_leaves_the_source_alone`],
	/// in a child process given the source's Git variables.
	#[test]
	#[ignore = "run by a_start_under_a_dirty_git_environment_leaves_the_source_alone, in a child"]
	fn start_with_the_environment_given() {
		let lower = PathBuf::from(std::env::var_os(DIRTY_SOURCE).expect("run by its parent test"));
		let merged = lower.parent().expect("lower has a parent").join("merged");
		RcopyBackend.start(&lower, &merged).expect("rcopy start");
	}

	/// A start whose `git worktree add` dies on a half-written registration
	/// that no intent names, as a `git worktree add` outside omp leaves it
	/// while it runs, says which with its failure, though the repository's
	/// last look over its registrations was moments ago.
	#[test]
	fn a_start_whose_add_dies_on_a_half_written_registration_says_which() {
		let root = TempDirGuard::new();
		let lower = repository(&root);
		let common = lower.join(".git");
		let heard = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
		let sink = std::sync::Arc::clone(&heard);
		let hooks = crate::WaitHooks::new(
			|| false,
			move |message| sink.lock().unwrap().push(message.to_owned()),
		);
		// The repository's look, with nothing half written yet.
		crate::with_wait_hooks(hooks.clone(), || {
			drop(crate::lock_worktree_registrations(&common).expect("the lock"));
		});
		let outside = common.join("worktrees").join("outside");
		fs::create_dir_all(&outside).expect("create the registration");
		fs::write(outside.join("locked"), "initializing\n").expect("write locked");
		let gitdir = root.path().join("outside").join(".git");
		fs::write(outside.join("gitdir"), format!("{}\n", gitdir.display())).expect("write gitdir");
		let head = git_in(&lower, &["rev-parse", "HEAD"]);
		fs::write(outside.join("HEAD"), format!("{head}\n")).expect("write HEAD");
		fs::write(outside.join("commondir"), "").expect("write commondir");
		let stock = Command::new("git")
			.arg("-C")
			.arg(&lower)
			.args(["worktree", "add", "--detach"])
			.arg(root.path().join("control"))
			.arg("HEAD")
			.stdin(Stdio::null())
			.output()
			.expect("run git worktree add");
		assert!(
			!stock.status.success(),
			"control: stock git worktree add did not die on the registration"
		);
		let merged = root.path().join("merged");
		let started = crate::with_wait_hooks(hooks, || RcopyBackend.start(&lower, &merged));
		assert!(started.is_err(), "the start did not fail");
		let notices = heard.lock().unwrap().clone();
		let told = format!(
			"left the incomplete worktree registration {} (",
			crate::git_process::git_spelling(&fs::canonicalize(&outside).expect("canonical"))
				.display()
		);
		assert!(
			notices.iter().any(|notice| notice.starts_with(&told)),
			"no notice begins {told:?}: {notices:?}"
		);
	}
}
