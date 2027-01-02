//! Cross-platform fallback isolation: git worktree, or plain recursive copy.
//!
//! When `lower` is a git working tree, [`start`](IsolationBackend::start)
//! makes `merged` the linked worktree `git worktree add --detach <merged>
//! HEAD` makes, in three steps:
//! 1. Under the repository's registration lock
//!    (`crate::worktree_registration`), `git worktree add --detach
//!    --no-checkout` registers it, and the registration is checked: the tree's
//!    `.git` names it, and it names the tree and the repository back.
//! 2. Outside the lock, the `git reset --hard` that add runs checks it out,
//!    with the `GIT_DIR` and `GIT_WORK_TREE` add gives it. A checkout that
//!    fails takes its registration (under the lock) and its tree away again, as
//!    add does.
//! 3. The `post-checkout` hook that the source repository names runs in the
//!    tree, as add runs it.
//!
//! A git older than 2.36 has no `git hook run`: there the whole add, checkout
//! and hook included, runs under the lock. Stop tears it down with `git
//! worktree remove --force`, under the same lock. This lets git itself manage
//! refs/index/HEAD inside `merged`, keeping [`diff`](IsolationBackend::diff)
//! on the `git diff` path. Git commands run under the lock carry
//! [`HOLDER_ENV`](worktree_registration::HOLDER_ENV), so an omp step that one
//! of their hooks runs takes the lock under this holder's, instead of waiting
//! for a lock its own git command holds.
//!
//! Otherwise we do a vanilla recursive copy, preserving file modes and
//! mtimes so the default mtime-skipping diff path stays fast. There is no
//! file-system magic; the caller pays full filesystem-copy cost up front
//! and an `rm -rf` on teardown.

use std::{
	ffi::{OsStr, OsString},
	fmt,
	fs::FileType,
	io::{self, Write as _},
	path::{Path, PathBuf},
	process::{Child, ChildStdin, Command, Output, Stdio},
	sync::{
		Arc, Condvar, Mutex, OnceLock, PoisonError,
		mpsc::{self, Receiver},
	},
	thread,
	time::{Duration, Instant},
};

use async_trait::async_trait;

use crate::{
	BackendKind, CloneExclusions, IsoError, IsoResult, IsolationBackend, ProbeResult,
	command_failed,
	tree::{self, TreeCopy},
	worktree_registration::{self, RegistrationGuard},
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
		let lower = tree::canonical_existing_dir(lower, "rcopy source", IsoError::other)?;
		let merged = std::path::absolute(merged).unwrap_or_else(|_| merged.to_path_buf());
		tree::prepare_destination(&merged, "rcopy", tree::remove_existing)?;
		if is_git_worktree(&lower) {
			git_worktree_start(&lower, &merged, git_has_hook_run(&lower))?;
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
		// Best-effort: if we recognise this path as a linked worktree that its
		// repository still registers, use git to remove it (so the parent
		// repo's worktree list stays consistent). Otherwise just rm -rf.
		if is_git_worktree(merged)
			&& let Some(common) = registering_common_dir(merged)
		{
			// The removal deletes the registration: under the repository's
			// lock, or not at all.
			let registration = lock_registrations(&common)?;
			let _ = git_worktree_remove(merged, &registration);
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

/// Makes `merged` the linked worktree of `lower` that `git worktree add
/// --detach <merged> HEAD` makes. Split ([`whole_add`] false), only the
/// registration is written under the repository's lock: the checkout of
/// every file runs outside it, so isolated runs of one repository still check
/// out together. Whole, the add itself runs under the lock.
fn git_worktree_start(lower: &Path, merged: &Path, hook_run: bool) -> IsoResult<()> {
	// Git takes no lock while it writes a registration: an add of the same
	// repository that runs at the same time reads this one half written and
	// dies, and its isolated run never starts.
	let common = git_common_dir(lower)?;
	if whole_add(lower, hook_run)? {
		// Its hooks run under this lock; an omp step they run takes it
		// through HOLDER_ENV.
		let registration = lock_registrations(&common)?;
		git_worktree_add(lower, merged, true, &registration)?;
		return check_registration_or_release(merged, &common, Some(&registration));
	}
	{
		let registration = lock_registrations(&common)?;
		git_worktree_add(lower, merged, false, &registration)?;
		check_registration_or_release(merged, &common, Some(&registration))?;
	}
	if let Err(err) = git_checkout(merged) {
		return Err(match remove_failed_checkout(merged, &common) {
			Ok(()) => err,
			Err(cleanup) => IsoError::other(format!("{err}; removing the failed checkout: {cleanup}")),
		});
	}
	// A hook that fails fails the start, as it fails add, and the tree stays,
	// as add leaves it.
	git_post_checkout(lower, merged)?;
	// Again after the checkout and the hook, which ran without the lock.
	check_registration_or_release(merged, &common, None)
}

/// Whether the start runs the whole `git worktree add` under the lock, which
/// checks out every file and runs `post-checkout` as add runs them, rather
/// than split.
///
/// Limit: a git older than 2.36 has no `git hook run`, so isolated starts of
/// one repository check out one at a time there. And only add itself runs a
/// `post-checkout` hook that the configuration names (`hook.<id>.event`, git
/// 2.54), read from the source's configuration, which a configuration only
/// the source includes (`includeIf.gitdir`) may alone name; starts of such a
/// repository check out one at a time too.
fn whole_add(lower: &Path, hook_run: bool) -> IsoResult<bool> {
	Ok(!hook_run || hook_configured(lower, "post-checkout")?)
}

/// The repository's registration lock. When it cannot be taken the start or
/// the stop fails: a registration is never written or deleted without it.
fn lock_registrations(common: &Path) -> IsoResult<RegistrationGuard> {
	worktree_registration::lock_worktree_registrations(common)
		.map_err(|err| IsoError::other(err.to_string()))
}

/// Give `command`, run while `registration` is held, the variable that lets
/// an omp step its hooks run take the lock under this holder's.
fn under_lock(command: &mut Command, registration: &RegistrationGuard) {
	if let Some((name, value)) = registration.holder_env() {
		command.env(name, value);
	}
}

/// Register `merged` as a linked worktree of `lower` at `HEAD`, detached,
/// while `registration` is held. With `checkout`, the add also checks it out
/// and runs the `post-checkout` hook; without, nothing is checked out yet
/// ([`git_checkout`] fills it). Either way git runs `reference-transaction`
/// for the tree's `HEAD`.
fn git_worktree_add(
	lower: &Path,
	merged: &Path,
	checkout: bool,
	registration: &RegistrationGuard,
) -> IsoResult<()> {
	let mut args = vec![OsStr::new("worktree"), OsStr::new("add"), OsStr::new("--detach")];
	if !checkout {
		args.push(OsStr::new("--no-checkout"));
	}
	args.extend([merged.as_os_str(), OsStr::new("HEAD")]);
	let mut command = git_command(Path::new("git"), lower, &args);
	under_lock(&mut command, registration);
	checked("git worktree add", run_command(command, None, GIT_LIMITS)?).map(drop)
}

/// Check out `HEAD` into the worktree [`git_worktree_add`] registered: the
/// command `git worktree add` itself runs for its checkout, with the
/// `GIT_DIR` (the tree's `.git`) and `GIT_WORK_TREE` it gives that command.
fn git_checkout(merged: &Path) -> IsoResult<()> {
	let args = ["reset", "--hard", "--no-recurse-submodules", "--quiet"];
	let mut command = git_command(Path::new("git"), merged, &args);
	command
		.env("GIT_DIR", merged.join(".git"))
		.env("GIT_WORK_TREE", merged);
	checked("git reset --hard", run_command(command, None, GIT_LIMITS)?).map(drop)
}

/// Remove the registration and the tree of a start whose checkout failed, as
/// `git worktree add` removes both when its own checkout fails: the
/// registration under the repository's lock, and only while it names
/// `merged`.
fn remove_failed_checkout(merged: &Path, common: &Path) -> IsoResult<()> {
	{
		let _registration = lock_registrations(common)?;
		if let Ok(admin) = worktree_registration::read_gitfile(&merged.join(".git"))
			&& worktree_registration::registered_checkout(&admin)
				.is_ok_and(|checkout| crate::identity::same_file(&checkout, merged).unwrap_or(false))
		{
			std::fs::remove_dir_all(&admin).map_err(|err| {
				IsoError::other(format!("unable to remove {}: {err}", admin.display()))
			})?;
		}
	}
	match std::fs::remove_dir_all(merged) {
		Ok(()) => Ok(()),
		Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
		Err(err) => Err(IsoError::other(format!("unable to remove {}: {err}", merged.display()))),
	}
}

/// Run the `post-checkout` hook as `git worktree add` runs it after its
/// checkout: the hook the source repository names (read in `lower`, as add
/// reads it, so its `core.hooksPath` and the configuration only `lower`
/// includes apply), run in `merged` with the null object id, the commit
/// checked out and `1`, without `GIT_DIR`, `GIT_WORK_TREE` or stdin. None
/// there runs nothing; one that fails fails the start, as it fails that add.
/// A hook the configuration names never comes here ([`whole_add`]).
fn git_post_checkout(lower: &Path, merged: &Path) -> IsoResult<()> {
	let head = String::from_utf8(git_capture(merged, &["rev-parse", "HEAD"])?)
		.map_err(|err| IsoError::other(format!("git HEAD is not valid UTF-8: {err}")))?;
	let head = head.trim_end();
	let null = "0".repeat(head.len());
	let hook_args = [null.as_str(), head, "1"];
	let hook = source_hook(lower, "post-checkout")?;
	if cfg!(unix) {
		if !hook_is_executable(&hook) {
			return Ok(());
		}
		let mut command = Command::new(&hook);
		command.args(hook_args).current_dir(merged);
		strip_repository_env(&mut command);
		export_git_exec_path(&mut command, lower);
		let output = run_command(command, None, GIT_LIMITS)?;
		if output.status.success() {
			return Ok(());
		}
		// Add sends the hook's stdout to its stderr.
		let mut said = output.stdout;
		said.extend_from_slice(&output.stderr);
		return Err(command_failed("post-checkout hook", output.status.code().unwrap_or(-1), &said));
	}
	// Limit: CreateProcess cannot run a shebang script, so here git runs the
	// hook, from the directory the source names. `git hook run` gives the
	// hook `GIT_DIR`, naming the registration, where add unsets it; and it
	// also runs a hook that only the tree's own configuration names (one
	// that an `includeIf.gitdir` of the tree's git dir alone includes),
	// which add does not run.
	let mut hooks_path = OsString::from("core.hooksPath=");
	hooks_path.push(hook.parent().unwrap_or(lower));
	let mut args = vec![
		OsStr::new("-c"),
		&hooks_path,
		OsStr::new("hook"),
		OsStr::new("run"),
		OsStr::new("--ignore-missing"),
		OsStr::new("post-checkout"),
		OsStr::new("--"),
	];
	args.extend(hook_args.map(OsStr::new));
	checked("git hook run post-checkout", run_git(merged, &args, None)?).map(drop)
}

/// Where the repository at `lower` keeps its hook `name`: `git rev-parse
/// --git-path hooks/<name>` reads `core.hooksPath` there as git's own hooks
/// do, relative to `lower`.
fn source_hook(lower: &Path, name: &str) -> IsoResult<PathBuf> {
	let out = git_capture(lower, &["rev-parse", "--git-path", &format!("hooks/{name}")])?;
	let path = worktree_registration::path_from_bytes(trim_line_end(&out))
		.map_err(|err| IsoError::other(format!("git hook path: {err}")))?;
	Ok(lower.join(path))
}

/// Whether any `hook.<id>.event` of the repository at `lower` names the hook
/// `name`: git 2.54 and later run such hooks besides the hooks directory's.
fn hook_configured(lower: &Path, name: &str) -> IsoResult<bool> {
	let args = ["config", "--get-regexp", r"^hook\..*\.event$"];
	let output = run_git(lower, &args, None)?;
	// 1: no such key.
	if output.status.code() == Some(1) {
		return Ok(false);
	}
	let listed = checked("git config --get-regexp", output)?;
	Ok(listed
		.split(|byte| *byte == b'\n')
		.any(|line| line.splitn(2, |byte| *byte == b' ').nth(1) == Some(name.as_bytes())))
}

/// Whether git runs the hook at `path`: a file, executable where files have
/// modes, as git's `find_hook` tests it.
fn hook_is_executable(path: &Path) -> bool {
	let Ok(metadata) = std::fs::metadata(path) else {
		return false;
	};
	#[cfg(unix)]
	{
		use std::os::unix::fs::PermissionsExt as _;
		metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
	}
	#[cfg(not(unix))]
	{
		metadata.is_file()
	}
}

/// Give `command`, a hook, what git's `setup_path()` exports to every hook it
/// runs: `GIT_EXEC_PATH`, and that directory first on `PATH`. Both stay as
/// inherited when [`git_exec_path`] gives no answer.
fn export_git_exec_path(command: &mut Command, cwd: &Path) {
	let Some(exec_path) = git_exec_path(cwd) else {
		return;
	};
	let inherited = std::env::var_os("PATH").unwrap_or_default();
	let Ok(path) = std::env::join_paths(
		std::iter::once(exec_path.clone()).chain(std::env::split_paths(&inherited)),
	) else {
		return;
	};
	command.env("GIT_EXEC_PATH", exec_path).env("PATH", path);
}

/// Git's exec directory: a non-empty `GIT_EXEC_PATH`, else what `git
/// --exec-path` reports in `cwd`. `None` when git gives no answer.
///
/// Only a directory that git reported is kept, for the process. A probe that
/// gives no answer (git could not start, failed, or ran past its limit) is
/// not kept, so the next hook asks git again. One probe runs at a time: a
/// caller that asks while one runs waits for that probe and takes its
/// answer, also when it gave none, even if a later probe starts before it
/// wakes.
fn git_exec_path(cwd: &Path) -> Option<PathBuf> {
	if let Some(path) = std::env::var_os("GIT_EXEC_PATH").filter(|path| !path.is_empty()) {
		return Some(PathBuf::from(path));
	}
	static STATE: Mutex<ExecPath> = Mutex::new(ExecPath { built_in: None, running: None });
	let mut state = STATE.lock().unwrap_or_else(PoisonError::into_inner);
	if let Some(path) = &state.built_in {
		return Some(path.clone());
	}
	if let Some(probe) = state.running.clone() {
		drop(state);
		#[cfg(test)]
		tests::seam(tests::Seam::Joined);
		return probe.answer();
	}
	let probe = Arc::new(ExecPathProbe::default());
	state.running = Some(Arc::clone(&probe));
	drop(state);
	// Git runs without the lock, so a caller can join the probe meanwhile.
	let mut end = EndProbe { state: &STATE, probe, answer: None };
	let out = git_capture(cwd, &["--exec-path"]);
	#[cfg(test)]
	tests::seam(tests::Seam::Probed);
	end.answer = out.ok().and_then(|out| {
		let path = worktree_registration::path_from_bytes(trim_line_end(&out)).ok()?;
		(!path.as_os_str().is_empty()).then_some(path)
	});
	end.answer.clone()
}

/// What the hooks of this process know of git's exec directory.
struct ExecPath {
	/// The directory that a probe reported, kept for the process.
	built_in: Option<PathBuf>,
	/// The probe that runs. A caller that asks meanwhile holds this probe and
	/// waits for its answer alone.
	running:  Option<Arc<ExecPathProbe>>,
}

/// One `git --exec-path` probe: its answer once it ended.
#[derive(Default)]
struct ExecPathProbe {
	answer: Mutex<ProbeAnswer>,
	ended:  Condvar,
}

/// Where one probe is.
#[derive(Default)]
enum ProbeAnswer {
	/// Git runs.
	#[default]
	Running,
	/// The probe ended, with the directory that git reported or without one.
	Ended(Option<PathBuf>),
}

impl ExecPathProbe {
	/// The answer of this probe, once it ended.
	fn answer(&self) -> Option<PathBuf> {
		let mut answer = self.answer.lock().unwrap_or_else(PoisonError::into_inner);
		loop {
			if let ProbeAnswer::Ended(path) = &*answer {
				return path.clone();
			}
			#[cfg(test)]
			tests::seam(tests::Seam::Asleep);
			answer = self
				.ended
				.wait(answer)
				.unwrap_or_else(PoisonError::into_inner);
		}
	}
}

/// Ends the running probe when its caller is done with git, also by a panic,
/// so that its waiters wake. Under the state lock it keeps a directory that
/// git reported, takes the probe out of the state and gives its answer to its
/// waiters, so a later caller starts another probe only after that.
struct EndProbe<'a> {
	state:  &'a Mutex<ExecPath>,
	probe:  Arc<ExecPathProbe>,
	answer: Option<PathBuf>,
}

impl Drop for EndProbe<'_> {
	fn drop(&mut self) {
		// CONTROL Pc5: a probe that ends by a panic is not ended.
		if std::thread::panicking() {
			return;
		}
		let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
		state.running = None;
		if self.answer.is_some() {
			state.built_in.clone_from(&self.answer);
		}
		*self
			.probe
			.answer
			.lock()
			.unwrap_or_else(PoisonError::into_inner) = ProbeAnswer::Ended(self.answer.clone());
		self.probe.ended.notify_all();
	}
}

/// The first git release with `git hook run --ignore-missing`.
const HOOK_RUN_SINCE: (u32, u32) = (2, 36);

/// Whether the `git` on `PATH` has `git hook run` ([`HOOK_RUN_SINCE`]). Asked
/// once per process; a `git version` that fails or cannot be read counts as
/// an older git.
fn git_has_hook_run(cwd: &Path) -> bool {
	static ANSWER: OnceLock<bool> = OnceLock::new();
	*ANSWER.get_or_init(|| {
		run_git(cwd, &["version"], None).is_ok_and(|out| {
			out.status.success()
				&& git_version_at_least(&String::from_utf8_lossy(&out.stdout), HOOK_RUN_SINCE)
		})
	})
}

/// Whether `version`, what `git version` prints (`git version 2.39.3 (Apple
/// Git-145)`, `git version 2.45.1.windows.1`), names release `since` or a
/// later one.
fn git_version_at_least(version: &str, since: (u32, u32)) -> bool {
	let mut numbers = version
		.trim()
		.strip_prefix("git version ")
		.unwrap_or_default()
		.split(|c: char| !c.is_ascii_digit())
		.map(str::parse::<u32>);
	let (Some(Ok(major)), Some(Ok(minor))) = (numbers.next(), numbers.next()) else {
		return false;
	};
	(major, minor) >= since
}

/// The common git dir of the repository `cwd` is in (a linked worktree's is
/// its main repository's), absolute.
fn git_common_dir(cwd: &Path) -> IsoResult<PathBuf> {
	let out = git_capture(cwd, &["rev-parse", "--git-common-dir"])?;
	let path = worktree_registration::path_from_bytes(trim_line_end(&out))
		.map_err(|err| IsoError::other(format!("git common dir: {err}")))?;
	Ok(cwd.join(path))
}

/// The common dir of the repository that registers the linked worktree
/// `tree`, read from the files that tie the two (as git reads them): `None`
/// unless `tree`'s `.git` names a registration that names `tree` back and
/// names a common dir.
fn registering_common_dir(tree: &Path) -> Option<PathBuf> {
	let admin = worktree_registration::read_gitfile(&tree.join(".git")).ok()?;
	let checkout = worktree_registration::registered_checkout(&admin).ok()?;
	crate::identity::same_file(&checkout, tree)
		.ok()?
		.then(|| worktree_registration::registered_common_dir(&admin).ok())?
}

/// Fails with `WorktreeRegistrationLost` unless `merged` is still the linked
/// worktree `git worktree add` just made, read as git reads it: its `.git`
/// file names a registration in the `worktrees/` of the repository whose
/// common dir is `common`, and that registration names `merged` back and
/// `common` as its repository.
///
/// Git exits 0 even when its registration went while it ran: its own
/// background `git worktree prune` (git 2.54 and later start one after a
/// commit) deletes a registration it reads between git making it and git
/// writing its `locked` file. A start that went on would hand its run a
/// checkout whose git metadata is gone or is another tree's.
fn check_registration(merged: &Path, common: &Path) -> IsoResult<()> {
	let git_file = merged.join(".git");
	let lost = |what: String| {
		IsoError::other(format!("WorktreeRegistrationLost: git worktree add exited 0, but {what}"))
	};
	let admin = worktree_registration::read_gitfile(&git_file)
		.map_err(|err| lost(format!("{} names no registration: {err}", git_file.display())))?;
	let checkout = worktree_registration::registered_checkout(&admin).map_err(|err| {
		lost(format!(
			"the registration {} of {} is gone or names no tree: {err}",
			admin.display(),
			merged.display()
		))
	})?;
	if !crate::identity::same_file(&checkout, merged).unwrap_or(false) {
		return Err(lost(format!(
			"the registration {} names {}, not {}",
			admin.display(),
			checkout.join(".git").display(),
			git_file.display()
		)));
	}
	let registrations = common.join("worktrees");
	if !admin
		.parent()
		.is_some_and(|parent| crate::identity::same_file(parent, &registrations).unwrap_or(false))
	{
		return Err(lost(format!(
			"the registration {} of {} is not in {}",
			admin.display(),
			merged.display(),
			registrations.display()
		)));
	}
	let named = worktree_registration::registered_common_dir(&admin).map_err(|err| {
		lost(format!("the registration {} names no repository: {err}", admin.display()))
	})?;
	if !crate::identity::same_file(&named, common).unwrap_or(false) {
		return Err(lost(format!(
			"the registration {} names the repository {}, not {}",
			admin.display(),
			named.display(),
			common.display()
		)));
	}
	Ok(())
}

/// [`check_registration`], and when it fails with `merged`'s `.git` gone,
/// removes the registration that still names `merged` before it returns
/// the failure: a start once more at `merged` would otherwise meet it, and
/// git refuses to add a tree that a registration names ("missing but
/// already registered worktree"). The removal runs under the repository's
/// lock: `held`, the guard of this start's add, or taken here when `None`,
/// and then `.git` is looked for again under it: one that came back is a
/// tree's again, and nothing is removed. Only a registration that names
/// `merged` itself ([`worktree_registration::names_tree`], which also
/// matches once the whole tree is gone) is removed; one that names another
/// tree stays. Any other failure removes nothing: the registration the
/// tree's `.git` names may be another tree's.
///
/// Limit: git commands that are not omp's take no lock. A stock add of
/// `merged` (after a stock prune) that wrote its registration, but not yet
/// `merged/.git`, when the start moves the registration out loses it, and
/// that add then fails.
fn check_registration_or_release(
	merged: &Path,
	common: &Path,
	held: Option<&RegistrationGuard>,
) -> IsoResult<()> {
	let Err(lost) = check_registration(merged, common) else {
		return Ok(());
	};
	if !git_file_gone(merged) {
		return Err(lost);
	}
	let cleanup = |lost: IsoError, err: &dyn std::fmt::Display| {
		IsoError::other(format!("{lost}; removing the registration that names the tree: {err}"))
	};
	let _taken_here = if held.is_some() {
		None
	} else {
		let registration = match lock_registrations(common) {
			Ok(registration) => registration,
			Err(err) => return Err(cleanup(lost, &err)),
		};
		if !git_file_gone(merged) {
			return Err(lost);
		}
		Some(registration)
	};
	let removed = match remove_registrations_naming(merged, common) {
		Ok(removed) => removed,
		Err(err) => return Err(cleanup(lost, &err)),
	};
	if removed.is_empty() {
		return Err(lost);
	}
	let names = removed
		.iter()
		.map(|admin| admin.display().to_string())
		.collect::<Vec<_>>()
		.join(", ");
	Err(IsoError::other(format!("{lost}; removed {names}, which still named the tree")))
}

/// Whether the tree `merged` has no `.git` (nor is there a tree at all).
fn git_file_gone(merged: &Path) -> bool {
	matches!(
		std::fs::symlink_metadata(merged.join(".git")),
		Err(err) if err.kind() == io::ErrorKind::NotFound
	)
}

/// Remove each registration in the `worktrees/` of `common` that names the
/// tree `merged` back, and return where each was; the caller holds the
/// repository's lock. Once an add of `merged` succeeded, that is the add's
/// own: git refuses to add a tree that a registration already names. Each
/// is moved out of `worktrees/` first and checked again there
/// ([`worktree_registration::take_registration`]): stock git may have
/// replaced it by then with another tree's, which goes back. And a
/// `merged/.git` that is there again once it is moved out is a stock add's
/// of the same path, after a stock prune: the registration goes back too.
fn remove_registrations_naming(merged: &Path, common: &Path) -> io::Result<Vec<PathBuf>> {
	let registrations = common.join("worktrees");
	let entries = match std::fs::read_dir(&registrations) {
		Ok(entries) => entries,
		Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
		Err(err) => return Err(err),
	};
	let mut removed = Vec::new();
	for entry in entries {
		let admin = entry?.path();
		if !worktree_registration::registered_checkout(&admin)
			.is_ok_and(|checkout| worktree_registration::names_tree(&checkout, merged))
		{
			continue;
		}
		#[cfg(test)]
		tests::release_gap();
		if let Some((taken, admin)) =
			worktree_registration::take_registration(&admin, merged, common)?
		{
			if !git_file_gone(merged) {
				worktree_registration::return_registration(&taken, &admin)?;
				continue;
			}
			std::fs::remove_dir_all(&taken)?;
			// Gone once no other step holds a registration there.
			let _ = taken.parent().map(std::fs::remove_dir);
			removed.push(admin);
		}
	}
	Ok(removed)
}

fn git_worktree_remove(merged: &Path, registration: &RegistrationGuard) -> IsoResult<()> {
	let args =
		[OsStr::new("worktree"), OsStr::new("remove"), OsStr::new("--force"), merged.as_os_str()];
	let mut command = git_command(Path::new("git"), merged, &args);
	under_lock(&mut command, registration);
	checked("git worktree remove", run_command(command, None, GIT_LIMITS)?).map(drop)
}

/// `bytes` less every trailing `\n` and `\r`.
const fn trim_line_end(mut bytes: &[u8]) -> &[u8] {
	while let [rest @ .., b'\n' | b'\r'] = bytes {
		bytes = rest;
	}
	bytes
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
struct Limits {
	/// How long the child may run before it is killed. The call then waits
	/// for the killed child to end, so it returns once the kill took effect.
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

/// Exit-status poll interval while waiting under [`Limits::exit`].
const EXIT_POLL: Duration = Duration::from_millis(10);

/// Repository-location variables no rcopy command inherits. Each git command
/// names its repository with `-C`. An inherited `GIT_DIR` (git exports it to
/// every hook it runs, and a hook can run omp) would point it at another
/// repository, and with `GIT_WORK_TREE` the checkout would write the source's
/// files over the source's own edits.
const REPOSITORY_ENV: [&str; 6] = [
	"GIT_DIR",
	"GIT_COMMON_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

fn strip_repository_env(command: &mut Command) {
	for name in REPOSITORY_ENV {
		command.env_remove(name);
	}
}

/// `<program> -C <cwd> <args>` without [`REPOSITORY_ENV`]: `program` is
/// `git`, or a stand-in for it in tests.
fn git_command(program: &Path, cwd: &Path, args: &[impl AsRef<OsStr>]) -> Command {
	let mut command = Command::new(program);
	command.arg("-C").arg(cwd).args(args);
	strip_repository_env(&mut command);
	command
}

/// Run `git -C <cwd> <args>` under [`GIT_LIMITS`], feeding `stdin` when
/// given. A non-zero exit is returned, not raised; see [`run_command`] for
/// the errors.
fn run_git(
	cwd: &Path,
	args: &[impl AsRef<OsStr>],
	stdin: Option<Arc<Vec<u8>>>,
) -> IsoResult<Output> {
	run_command(git_command(Path::new("git"), cwd, args), stdin, GIT_LIMITS)
}

/// Run `command` under `limits`, feeding it `stdin` when given (no stdin
/// otherwise) and capturing its stdout and stderr. A non-zero exit is
/// returned, not raised.
///
/// # Errors
/// - [`IsoError::Unavailable`] when the program is `git` and not on `PATH`.
/// - [`IsoError::Other`] when the child cannot be spawned or waited on, its
///   pipe threads cannot start, it is still running after `limits.exit` (it is
///   killed, see [`reap`] for which of its descendants go with it), or it exits
///   0 without consuming all of `stdin`. When the wait fails, nothing is
///   signalled on Unix: the child may have been reaped elsewhere.
fn run_command(command: Command, stdin: Option<Arc<Vec<u8>>>, limits: Limits) -> IsoResult<Output> {
	let mut label = command.get_program().to_string_lossy().into_owned();
	for arg in command.get_args() {
		label.push(' ');
		label.push_str(&arg.to_string_lossy());
	}
	let is_git = command.get_program() == "git";
	let mut child = spawn(command, stdin.is_some()).map_err(|err| {
		if is_git && err.kind() == io::ErrorKind::NotFound {
			IsoError::unavailable(
				"`git` not on PATH; rcopy cannot materialise a worktree from a git source",
			)
		} else {
			IsoError::other(format!("spawn {label}: {err}"))
		}
	})?;
	let pipes = Pipes::attach(&mut child, stdin).map_err(|err| {
		reap(&mut child);
		IsoError::other(format!("{label}: start pipe threads: {err}"))
	})?;
	let started = Instant::now();
	let status = loop {
		match child.try_wait() {
			Ok(Some(status)) => break status,
			Ok(None) if started.elapsed() < limits.exit => thread::sleep(EXIT_POLL),
			Ok(None) => {
				let ended = if reap(&mut child) {
					"killed it"
				} else {
					"left it running: this process has the kernel reap its children"
				};
				return Err(IsoError::other(format!(
					"{label} did not exit within {:?}; {ended}",
					limits.exit
				)));
			},
			Err(err) => {
				// The wait fails when the child was reaped elsewhere: the host
				// ignores SIGCHLD, or another thread waited for it. On Unix its
				// pid, and its group's number, may then name another process,
				// so nothing is signalled there. A Windows handle still names
				// the child.
				#[cfg(not(unix))]
				reap(&mut child);
				return Err(IsoError::other(format!("wait {label}: {err}")));
			},
		}
	};
	let deadline = Instant::now() + limits.drain;
	let stdout = pipes.stdout.collect(deadline);
	let stderr = pipes.stderr.collect(deadline);
	if status.success()
		&& let Some(written) = pipes.stdin
	{
		match written.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
			Ok(Ok(())) => {},
			Ok(Err(err)) => return Err(IsoError::other(format!("write stdin to {label}: {err}"))),
			Err(_) => {
				return Err(IsoError::other(format!("{label} exited before reading all of stdin")));
			},
		}
	}
	Ok(Output { status, stdout, stderr })
}

/// Start `command` as [`run_command`] runs it: in a new session
/// ([`new_session`]), stdin piped when `piped_stdin` (none otherwise), stdout
/// and stderr piped.
fn spawn(mut command: Command, piped_stdin: bool) -> io::Result<Child> {
	new_session(&mut command);
	command
		.stdin(if piped_stdin {
			Stdio::piped()
		} else {
			Stdio::null()
		})
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
}

/// Start `command` in a new session on Unix, as the omp-vcs git runner does.
/// The child leads a new process group, which every process it starts joins
/// unless that process moves to a group of its own, so [`reap`] can signal
/// them together. The session has no controlling terminal while its leader
/// opens none: a `/dev/tty` open fails instead of reading the user's keys,
/// and a Ctrl-C at the host's terminal does not reach the group. Nor does a
/// signal to the host's group: if the host dies, or only its group is
/// signalled, git's group runs on until it ends or something signals it.
#[cfg(unix)]
fn new_session(command: &mut Command) {
	std::os::unix::process::CommandExt::setsid(command, true);
}

#[cfg(not(unix))]
#[allow(
	clippy::needless_pass_by_ref_mut,
	reason = "no session to start off unix; the signature matches the unix variant"
)]
const fn new_session(_command: &mut Command) {}

/// Kill `child` and reap it; whether it did. On Unix its process group is sent
/// SIGKILL first ([`new_session`]): that reaches the child and the descendants
/// still in its group that the host may signal, not one that moved to a group
/// of its own (as a daemon does). Only the child is reaped here; whoever
/// inherits the others reaps them. On Windows only the child is killed: a
/// killed `git` launcher leaves its descendants running.
///
/// A Unix process that has the kernel reap its children
/// ([`children_are_reaped_for_us`]) gets no signal and no wait: the child
/// runs on, and the kernel reaps it when it ends.
fn reap(child: &mut Child) -> bool {
	// A signal goes by number. The number names this child, and its group,
	// only until the child is reaped. Here only this `Child` reaps it, in its
	// wait below: the kernel does not (checked here), and rcopy assumes that
	// the host keeps that SIGCHLD disposition while git runs, and that no
	// thread of the host waits for any child, which would break every
	// `Child::wait` as well. So from the last poll to the wait the number is
	// this child's, and the group's.
	#[cfg(unix)]
	if children_are_reaped_for_us() {
		return false;
	}
	#[cfg(unix)]
	if let Ok(group) = libc::pid_t::try_from(child.id()) {
		// SAFETY: kill(2) of the process group this child leads; no memory is
		// touched.
		unsafe {
			libc::kill(-group, libc::SIGKILL);
		}
	}
	let _ = child.kill();
	let _ = child.wait();
	true
}

/// Whether this process has the kernel reap its children, with SIGCHLD
/// ignored or `SA_NOCLDWAIT` set: a child's number is then freed the moment
/// it exits, so no signal by number can be sure to reach it.
#[cfg(unix)]
fn children_are_reaped_for_us() -> bool {
	let mut current = std::mem::MaybeUninit::<libc::sigaction>::zeroed();
	// SAFETY: a null new action only reads the current one into `current`.
	let read = unsafe { libc::sigaction(libc::SIGCHLD, std::ptr::null(), current.as_mut_ptr()) };
	if read != 0 {
		return false;
	}
	// SAFETY: `sigaction` filled it in.
	let current = unsafe { current.assume_init() };
	current.sa_sigaction == libc::SIG_IGN || (current.sa_flags & libc::SA_NOCLDWAIT) != 0
}

/// Helper threads that own a child's pipes, so a pipe that never closes parks
/// only its thread, never the caller.
struct Pipes {
	stdout: Drain,
	stderr: Drain,
	/// Result of writing stdin, when the child was given any.
	stdin:  Option<Receiver<io::Result<()>>>,
}

impl Pipes {
	fn attach(child: &mut Child, stdin: Option<Arc<Vec<u8>>>) -> io::Result<Self> {
		let stdout = Drain::spawn("pi-iso-git-stdout", child.stdout.take())?;
		let stderr = Drain::spawn("pi-iso-git-stderr", child.stderr.take())?;
		let stdin = match (stdin, child.stdin.take()) {
			(Some(bytes), Some(pipe)) => Some(feed(pipe, bytes)?),
			_ => None,
		};
		Ok(Self { stdout, stderr, stdin })
	}
}

/// Write `bytes` to `pipe` on a helper thread, then close it.
fn feed(mut pipe: ChildStdin, bytes: Arc<Vec<u8>>) -> io::Result<Receiver<io::Result<()>>> {
	let (tx, rx) = mpsc::channel();
	thread::Builder::new()
		.name("pi-iso-git-stdin".into())
		.spawn(move || {
			// A child that exits early closes the pipe; its exit status is the
			// answer, so the receiver may already be gone.
			let _ = tx.send(pipe.write_all(&bytes));
		})?;
	Ok(rx)
}

/// One child output stream, accumulated on a helper thread.
struct Drain {
	bytes: Arc<Mutex<Vec<u8>>>,
	/// Disconnects when the thread reaches EOF.
	eof:   Receiver<()>,
}

impl Drain {
	fn spawn(name: &str, stream: Option<impl io::Read + Send + 'static>) -> io::Result<Self> {
		let bytes = Arc::new(Mutex::new(Vec::new()));
		let (done, eof) = mpsc::channel();
		if let Some(mut stream) = stream {
			let sink = Arc::clone(&bytes);
			thread::Builder::new().name(name.into()).spawn(move || {
				let _done = done;
				let mut buf = [0u8; 8 * 1024];
				loop {
					match stream.read(&mut buf) {
						Ok(0) => break,
						Ok(n) => sink
							.lock()
							.unwrap_or_else(PoisonError::into_inner)
							.extend_from_slice(&buf[..n]),
						Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
						Err(_) => break,
					}
				}
			})?;
		}
		Ok(Self { bytes, eof })
	}

	/// Everything read by EOF or `deadline`, whichever comes first.
	fn collect(self, deadline: Instant) -> Vec<u8> {
		let _ = self
			.eof
			.recv_timeout(deadline.saturating_duration_since(Instant::now()));
		std::mem::take(&mut *self.bytes.lock().unwrap_or_else(PoisonError::into_inner))
	}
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
		let output = run_program(&git, root.path(), &["apply"], Some(patch), GIT_LIMITS)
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
		let err = run_program(&git, root.path(), &["worktree", "add"], None, limits)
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
		let result = run_program(&git, root.path(), &["worktree", "add"], None, limits);
		let elapsed = started.elapsed();
		if let Ok(pid) = fs::read_to_string(&pid_file) {
			let _ = Command::new("kill").arg(pid.trim()).status();
		}
		let output = result.expect("child exited 0");
		assert!(elapsed < Duration::from_secs(10), "took {elapsed:?}");
		assert!(output.status.success());
		assert_eq!(output.stdout, b"out");
	}

	/// Runs `git -C <dir> <args>` and asserts it exits 0.
	fn git_in(dir: &Path, args: &[&str]) {
		let output = Command::new("git")
			.arg("-C")
			.arg(dir)
			.args(args)
			.output()
			.expect("run git");
		assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	}

	/// `git -C <dir> <args>`, run to its end.
	fn git_output(dir: &Path, args: &[&str]) -> Output {
		Command::new("git")
			.arg("-C")
			.arg(dir)
			.args(args)
			.output()
			.expect("run git")
	}

	/// A repository at `root/lower` with one commit (`a.txt`) and no hooks.
	/// Background maintenance is off: git 2.54 and later start a detached
	/// `git maintenance run --auto` after a commit, whose `worktree prune` can
	/// take a registration git is still writing.
	fn lower_repo(root: &TempDirGuard) -> PathBuf {
		let lower = root.path().join("lower");
		fs::create_dir_all(&lower).expect("create lower");
		git_in(&lower, &["init", "-q"]);
		for (key, value) in [
			("user.name", "Test"),
			("user.email", "test@example.com"),
			("commit.gpgsign", "false"),
			("maintenance.auto", "false"),
			("gc.auto", "0"),
			("core.autocrlf", "false"),
		] {
			git_in(&lower, &["config", key, value]);
		}
		fs::write(lower.join("a.txt"), "tracked\n").expect("write a.txt");
		git_in(&lower, &["add", "."]);
		git_in(&lower, &["commit", "-qm", "base"]);
		lower
	}

	/// An executable shell script at `path` that runs `body`.
	fn write_script(path: &Path, body: &str) {
		fs::write(path, format!("#!/bin/sh\n{body}\n")).expect("write script");
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt as _;
			fs::set_permissions(path, fs::Permissions::from_mode(0o755)).expect("make executable");
		}
	}

	/// [`lower_repo`], whose `post-checkout` hook runs `hook` in the new tree
	/// after `git worktree add` has made it.
	fn lower_with_post_checkout(root: &TempDirGuard, hook: &str) -> PathBuf {
		let lower = lower_repo(root);
		let hooks = lower.join(".git").join("hooks");
		fs::create_dir_all(&hooks).expect("create hooks");
		git_in(&lower, &["config", "core.hooksPath", hooks.to_str().expect("UTF-8 temp path")]);
		write_script(&hooks.join("post-checkout"), hook);
		lower
	}

	/// The number of registrations in the `worktrees/` of the repository
	/// whose checkout is `lower`.
	fn registrations(lower: &Path) -> usize {
		fs::read_dir(lower.join(".git").join("worktrees")).map_or(0, Iterator::count)
	}

	/// The registration the tree's `.git` names.
	fn named_registration(merged: &Path) -> PathBuf {
		let pointer = fs::read_to_string(merged.join(".git")).expect("read .git");
		PathBuf::from(
			pointer
				.strip_prefix("gitdir: ")
				.expect("a gitfile")
				.trim_end(),
		)
	}

	/// Control: a hook that only records that it ran leaves the add whole,
	/// and the start succeeds.
	#[test]
	fn a_start_whose_add_kept_its_registration_succeeds() {
		let root = TempDirGuard::new();
		let ran = root.path().join("hook-ran");
		let lower = lower_with_post_checkout(&root, &format!("printf ran > '{}'", ran.display()));
		let merged = root.path().join("merged");
		RcopyBackend.start(&lower, &merged).expect("rcopy start");
		assert!(ran.exists(), "the post-checkout hook did not run");
		let registration = named_registration(&merged);
		assert!(registration.join("gitdir").exists(), "{} is gone", registration.display());
	}

	/// An add that exits 0 after its registration went (a `git worktree
	/// prune` that read it before git locked it) fails the start, naming it.
	#[test]
	fn a_start_whose_add_lost_its_registration_fails_naming_it() {
		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(&root, "rm -rf \"$(git rev-parse --absolute-git-dir)\"");
		let merged = root.path().join("merged");
		let started = RcopyBackend.start(&lower, &merged);
		let registration = named_registration(&merged);
		assert!(!registration.exists(), "the hook did not remove {}", registration.display());
		let err = started.expect_err("a start whose registration is gone succeeded");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert!(message.contains(&registration.display().to_string()), "{message}");
	}

	/// An add that exits 0 with its registration naming another tree (one
	/// made again in its place) fails the start, naming both.
	#[test]
	fn a_start_whose_registration_names_another_tree_fails_naming_both() {
		let root = TempDirGuard::new();
		let elsewhere = root.path().join("elsewhere").join(".git");
		let lower = lower_with_post_checkout(
			&root,
			&format!(
				"printf '%s\\n' '{}' > \"$(git rev-parse --absolute-git-dir)/gitdir\"",
				elsewhere.display()
			),
		);
		let merged = root.path().join("merged");
		let started = RcopyBackend.start(&lower, &merged);
		let registration = named_registration(&merged);
		let names = fs::read_to_string(registration.join("gitdir")).expect("read gitdir");
		assert_eq!(names.trim_end(), elsewhere.display().to_string(), "the hook did not run");
		let err = started.expect_err("a start whose registration names another tree succeeded");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert!(message.contains(&registration.display().to_string()), "{message}");
		assert!(message.contains(&elsewhere.display().to_string()), "{message}");
	}

	/// An add that exits 0 with the tree's `.git` gone fails the start,
	/// naming the tree.
	#[test]
	fn a_start_whose_tree_lost_its_git_file_fails_naming_it() {
		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(&root, "rm -f .git");
		let merged = root.path().join("merged");
		let started = RcopyBackend.start(&lower, &merged);
		assert!(!merged.join(".git").exists(), "the hook did not remove the tree's .git");
		let err = started.expect_err("a start whose tree lost its .git succeeded");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert!(message.contains(&merged.join(".git").display().to_string()), "{message}");
	}

	/// [`lower_with_post_checkout`] whose hook runs `removal` in the new tree
	/// once, when the returned flag file is there.
	fn lower_dropping_once(root: &TempDirGuard, removal: &str) -> (PathBuf, PathBuf) {
		let flag = root.path().join("drop");
		let lower = lower_with_post_checkout(
			root,
			&format!("if [ -e '{0}' ]; then rm -f '{0}'; {removal}; fi", flag.display()),
		);
		(lower, flag)
	}

	/// `fs::remove_dir_all`, where a tree that is gone already is no error.
	fn remove_tree(tree: &Path) {
		match fs::remove_dir_all(tree) {
			Err(err) if err.kind() != io::ErrorKind::NotFound => panic!("remove {tree:?}: {err}"),
			_ => {},
		}
	}

	/// A start whose tree lost its `.git`, by the hook's `removal` (git or the
	/// start runs it after the add), fails, and removes the registration that
	/// still names the tree, so that a start once more at that path starts.
	/// Git's own add, the control, leaves that registration, and git then
	/// refuses the tree's path; that registration, another tree's, stays.
	fn a_start_whose_tree_lost_its_git_file_removes_its_registration(
		removal: &str,
		start: impl Fn(&Path, &Path) -> IsoResult<()>,
	) {
		let root = TempDirGuard::new();
		let (lower, flag) = lower_dropping_once(&root, removal);
		let whole = root.path().join("whole");
		let whole_text = whole.to_str().expect("UTF-8 temp path");
		fs::write(&flag, "").unwrap();
		git_in(&lower, &["worktree", "add", "-q", "--detach", whole_text, "HEAD"]);
		assert!(!whole.join(".git").exists() && !flag.exists(), "control: the hook did not run");
		remove_tree(&whole);
		let again = git_output(&lower, &["worktree", "add", "-q", "--detach", whole_text, "HEAD"]);
		assert!(
			!again.status.success() && registrations(&lower) == 1,
			"control: git added the path of a registration that its add left"
		);
		let merged = root.path().join("merged");
		fs::write(&flag, "").unwrap();
		let started = start(&lower, &merged);
		assert!(!flag.exists(), "the hook did not run");
		let err = started.expect_err("a start whose tree lost its .git succeeded");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert_eq!(registrations(&lower), 1, "the start left its registration or took another's");
		// By name: git wrote the resolved path, and `whole` is gone.
		let names = fs::read_dir(lower.join(".git").join("worktrees"))
			.unwrap()
			.map(|entry| fs::read_to_string(entry.unwrap().path().join("gitdir")).unwrap())
			.map(|gitdir| {
				let gitdir = PathBuf::from(gitdir.trim_end());
				gitdir
					.parent()
					.and_then(Path::file_name)
					.map(std::ffi::OsStr::to_os_string)
			})
			.collect::<Vec<_>>();
		assert_eq!(names, [Some("whole".into())], "another tree's registration went");
		remove_tree(&merged);
		start(&lower, &merged).expect("a start once more at the path");
		assert!(named_registration(&merged).join("gitdir").is_file(), "the registration is gone");
	}

	/// The split start checks the tree out outside the lock, and takes the
	/// lock again to remove the registration.
	#[test]
	fn a_split_start_whose_tree_lost_its_git_file_removes_its_registration() {
		a_start_whose_tree_lost_its_git_file_removes_its_registration(
			"rm -f .git",
			|lower, merged| RcopyBackend.start(lower, merged),
		);
	}

	/// The whole tree gone (the hook removes it): the registration names a
	/// path that is no file any more, and is matched by its parent and name.
	/// Unix only: Windows cannot remove the hook's own working directory.
	#[cfg(unix)]
	#[test]
	fn a_split_start_whose_whole_tree_went_removes_its_registration() {
		a_start_whose_tree_lost_its_git_file_removes_its_registration(
			"rm -rf \"$(pwd -P)\"",
			|lower, merged| RcopyBackend.start(lower, merged),
		);
	}

	/// The whole add removes the registration under the lock it holds.
	#[test]
	fn a_whole_start_whose_tree_lost_its_git_file_removes_its_registration() {
		a_start_whose_tree_lost_its_git_file_removes_its_registration(
			"rm -f .git",
			|lower, merged| git_worktree_start(lower, merged, false),
		);
	}

	/// What `git version` prints for git releases and vendor builds of them.
	#[test]
	fn git_version_at_least_reads_releases_and_vendor_builds() {
		for (version, has) in [
			("git version 2.35.8\n", false),
			("git version 2.36.0\n", true),
			("git version 2.39.5 (Apple Git-154)\n", true),
			("git version 2.47.1.windows.2\n", true),
			("git version 3.0.0\n", true),
			("git version 1.99.9\n", false),
			("not git\n", false),
		] {
			assert_eq!(git_version_at_least(version, HOOK_RUN_SINCE), has, "{version}");
		}
	}

	/// A git checkout runs the repository's `post-checkout` hook as
	/// `git worktree add` runs it: in the new worktree, with the null object
	/// id, the commit checked out and `1`.
	#[test]
	fn rcopy_runs_the_post_checkout_hook_as_worktree_add_does() {
		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(
			&root,
			"printf '%s %s %s\\n' \"$1\" \"$2\" \"$3\" > post-checkout-args",
		);
		let merged = root.path().join("merged");
		RcopyBackend.start(&lower, &merged).expect("rcopy start");
		let head = Command::new("git")
			.arg("-C")
			.arg(&lower)
			.args(["rev-parse", "HEAD"])
			.output()
			.expect("run git");
		let head = String::from_utf8(head.stdout).expect("git prints UTF-8");
		let head = head.trim_end();
		let args = fs::read_to_string(merged.join("post-checkout-args"))
			.expect("the post-checkout hook ran in the new worktree");
		assert_eq!(args, format!("{} {head} 1\n", "0".repeat(head.len())));
	}

	/// The hook the source names, and only through a `core.hooksPath` that
	/// only the source's git dir includes, runs as `git worktree add` runs
	/// it: in the new tree, with the null object id, the commit checked out
	/// and `1`, without `GIT_DIR` or `GIT_WORK_TREE`, with git's
	/// `GIT_EXEC_PATH`. Git's own add of the same repository is the control:
	/// both hooks write the same record.
	///
	/// Unix only: elsewhere `git hook run` runs the hook, which hands it
	/// `GIT_DIR` (a limit of `git_post_checkout`).
	#[cfg(unix)]
	#[test]
	fn rcopy_runs_the_post_checkout_hook_the_source_names_as_worktree_add_does() {
		let root = TempDirGuard::new();
		let lower = lower_repo(&root);
		let hooks = root.path().join("source-only-hooks");
		fs::create_dir(&hooks).expect("create hooks");
		write_script(
			&hooks.join("post-checkout"),
			"printf 'pwd=%s\\nGIT_DIR=%s\\nGIT_WORK_TREE=%s\\nargs=%s %s %s\\nGIT_EXEC_PATH=%s\\n' \
			 \"$(pwd -P)\" \"${GIT_DIR-unset}\" \"${GIT_WORK_TREE-unset}\" \"$1\" \"$2\" \"$3\" \
			 \"${GIT_EXEC_PATH:+set}\" > hook-record",
		);
		let include = root.path().join("source-only.gitconfig");
		let include_text = include.to_str().expect("UTF-8 temp path");
		git_in(&lower, &[
			"config",
			"--file",
			include_text,
			"core.hooksPath",
			hooks.to_str().unwrap(),
		]);
		let git_dir = fs::canonicalize(lower.join(".git")).unwrap();
		let condition = format!("includeIf.gitdir:{}.path", git_dir.display());
		git_in(&lower, &["config", &condition, include_text]);
		let whole = root.path().join("whole");
		git_in(&lower, &["worktree", "add", "-q", "--detach", whole.to_str().unwrap(), "HEAD"]);
		let merged = root.path().join("merged");
		RcopyBackend.start(&lower, &merged).expect("rcopy start");
		let record = |tree: &Path| {
			fs::read_to_string(tree.join("hook-record"))
				.unwrap_or_else(|err| panic!("the hook did not run in {tree:?}: {err}"))
				.replace(&fs::canonicalize(tree).unwrap().display().to_string(), "<tree>")
		};
		let stock = record(&whole);
		assert!(
			stock.starts_with("pwd=<tree>\nGIT_DIR=unset\nGIT_WORK_TREE=unset\nargs=0000"),
			"control: git's add ran its hook so: {stock}"
		);
		assert_eq!(record(&merged), stock);
		let own = git_output(&merged, &["config", "core.hooksPath"]);
		assert!(!own.status.success(), "control: the tree's own configuration names core.hooksPath");
	}

	/// Where a child process of this test binary finds the step it runs
	/// ([`rcopy_step_in_a_child`]): `start`, `start twice` (a start of the
	/// tree, then of the tree's name with the extension `again`) or `stop`,
	/// its source and tree, the common dir whose lock it reports waiting for,
	/// and the directory it reports in.
	const CHILD_STEP: &str = "OMP_ISO_TEST_RCOPY_STEP";
	const CHILD_LOWER: &str = "OMP_ISO_TEST_RCOPY_LOWER";
	const CHILD_MERGED: &str = "OMP_ISO_TEST_RCOPY_MERGED";
	const CHILD_COMMON: &str = "OMP_ISO_TEST_RCOPY_COMMON";
	const CHILD_REPORT: &str = "OMP_ISO_TEST_RCOPY_REPORT";

	/// Runs the rcopy `step` in a child process of this test binary, with
	/// `env` in its environment. The child writes `waiting` in `report` once
	/// one of its threads waits for the registration lock of `common`, and
	/// `result` once the step returns.
	fn child_step(
		step: &str,
		lower: &Path,
		merged: &Path,
		common: &Path,
		report: &Path,
		env: &[(&str, &OsStr)],
	) -> Child {
		fs::create_dir_all(report).expect("create the report dir");
		let mut command = Command::new(std::env::current_exe().expect("this test binary"));
		command
			.args([
				"--exact",
				"rcopy::tests::rcopy_step_in_a_child",
				"--ignored",
				"--nocapture",
				"--test-threads=1",
			])
			.env(CHILD_STEP, step)
			.env(CHILD_LOWER, lower)
			.env(CHILD_MERGED, merged)
			.env(CHILD_COMMON, common)
			.env(CHILD_REPORT, report)
			.env_remove(worktree_registration::HOLDER_ENV)
			.envs(env.iter().copied())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped());
		command.spawn().expect("run this test binary")
	}

	/// Waits until the child reports it waits for the lock, or exits. True
	/// when it waits.
	#[cfg(unix)]
	fn child_waits(child: &mut Child, report: &Path) -> bool {
		loop {
			if report.join("waiting").exists() {
				return true;
			}
			if child.try_wait().expect("poll the child").is_some() {
				return report.join("waiting").exists();
			}
			thread::sleep(Duration::from_millis(2));
		}
	}

	/// What the child's step returned, once the child exited 0.
	fn child_result(child: Child, report: &Path) -> String {
		let output = child.wait_with_output().expect("wait for the child");
		let stdout = String::from_utf8_lossy(&output.stdout);
		assert!(output.status.success(), "{stdout}{}", String::from_utf8_lossy(&output.stderr));
		assert!(stdout.contains("1 passed"), "the child ran no test: {stdout}");
		fs::read_to_string(report.join("result")).expect("the child's result")
	}

	/// Run by other rows in a child process: see [`child_step`].
	#[test]
	#[ignore = "run by other rows, in a child process"]
	fn rcopy_step_in_a_child() {
		let var = |name: &str| PathBuf::from(std::env::var_os(name).expect("run by another row"));
		let (lower, merged, common, report) =
			(var(CHILD_LOWER), var(CHILD_MERGED), var(CHILD_COMMON), var(CHILD_REPORT));
		let watcher = {
			let report = report.clone();
			thread::spawn(move || {
				while !report.join("result").exists() {
					if worktree_registration::threads_waiting_for(&common) > 0 {
						fs::write(report.join("waiting"), "").expect("report waiting");
						return;
					}
					thread::sleep(Duration::from_millis(1));
				}
			})
		};
		let result = match std::env::var(CHILD_STEP).as_deref() {
			Ok("start") => RcopyBackend.start(&lower, &merged),
			Ok("start twice") => RcopyBackend
				.start(&lower, &merged)
				.and_then(|()| RcopyBackend.start(&lower, &merged.with_extension("again"))),
			Ok("stop") => RcopyBackend.stop(&merged),
			step => panic!("no such step: {step:?}"),
		};
		fs::write(report.join("result"), format!("{result:?}")).expect("report the result");
		watcher.join().expect("the watcher");
	}

	/// An omp that a git hook starts inherits `GIT_DIR` and `GIT_WORK_TREE`
	/// naming the source. `git worktree add` gives its own checkout the new
	/// tree's; a start whose checkout inherited the source's wrote the commit
	/// over the source's edits and left the tree empty. The start runs in a
	/// child process whose environment holds both; git's own add under the
	/// same environment is the control.
	#[test]
	fn a_start_under_the_sources_git_dir_and_work_tree_keeps_the_sources_edits() {
		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(&root, ":");
		let edit = "unsaved source edit\n";
		fs::write(lower.join("a.txt"), edit).expect("edit a.txt");
		let git_dir = lower.join(".git");
		let env = [("GIT_DIR", git_dir.as_os_str()), ("GIT_WORK_TREE", lower.as_os_str())];
		let whole = root.path().join("whole");
		let stock = Command::new("git")
			.arg("-C")
			.arg(&lower)
			.args(["worktree", "add", "-q", "--detach"])
			.arg(&whole)
			.arg("HEAD")
			.envs(env)
			.output()
			.expect("run git");
		assert!(stock.status.success(), "control: {}", String::from_utf8_lossy(&stock.stderr));
		assert_eq!(fs::read_to_string(lower.join("a.txt")).unwrap(), edit, "control: git lost it");
		assert_eq!(fs::read_to_string(whole.join("a.txt")).unwrap(), "tracked\n", "control");
		let merged = root.path().join("merged");
		let report = root.path().join("report");
		let child = child_step("start", &lower, &merged, &git_dir, &report, &env);
		assert_eq!(child_result(child, &report), "Ok(())");
		assert_eq!(
			fs::read_to_string(lower.join("a.txt")).unwrap(),
			edit,
			"the start wrote the commit over the source's edit"
		);
		assert_eq!(
			fs::read_to_string(merged.join("a.txt")).ok().as_deref(),
			Some(edit),
			"the tree does not mirror the source's live tree"
		);
	}

	/// An omp started where `GIT_OBJECT_DIRECTORY` names a directory that is
	/// not there runs its git commands without that variable, and the
	/// registration check reads the disk alone: the start of an intact tree
	/// succeeds. A check that read the variable of omp's own process failed
	/// a start whose tree git takes (the control: `git status` in the tree,
	/// without the variable).
	#[test]
	fn a_start_where_git_object_directory_names_nothing_starts() {
		let root = TempDirGuard::new();
		let lower = lower_repo(&root);
		let missing = root.path().join("no-objects");
		let env = [("GIT_OBJECT_DIRECTORY", missing.as_os_str())];
		let merged = root.path().join("merged");
		let report = root.path().join("report");
		let child = child_step("start", &lower, &merged, &lower.join(".git"), &report, &env);
		assert_eq!(child_result(child, &report), "Ok(())");
		let status = Command::new("git")
			.arg("-C")
			.arg(&merged)
			.args(["status", "--porcelain"])
			.output()
			.expect("run git");
		assert!(status.status.success(), "control: {}", String::from_utf8_lossy(&status.stderr));
	}

	/// A checkout that fails (a required smudge filter that fails) takes its
	/// registration and its tree away again, as `git worktree add` does: a
	/// retry at that path meets no registration of the failed start.
	#[test]
	fn a_checkout_that_fails_takes_its_registration_and_tree_away_as_add_does() {
		let root = TempDirGuard::new();
		let lower = lower_repo(&root);
		fs::write(lower.join(".gitattributes"), "a.txt filter=refuse\n").unwrap();
		git_in(&lower, &["add", ".gitattributes"]);
		git_in(&lower, &["commit", "-qm", "attributes"]);
		git_in(&lower, &["config", "filter.refuse.smudge", "false"]);
		git_in(&lower, &["config", "filter.refuse.required", "true"]);
		let whole = root.path().join("whole");
		let stock =
			git_output(&lower, &["worktree", "add", "--detach", whole.to_str().unwrap(), "HEAD"]);
		assert!(
			!stock.status.success() && !whole.exists() && registrations(&lower) == 0,
			"control: git's add left {whole:?} or its registration"
		);
		let merged = root.path().join("merged");
		let err = RcopyBackend
			.start(&lower, &merged)
			.expect_err("a start whose checkout failed succeeded");
		assert!(err.to_string().contains("git reset --hard"), "{err}");
		assert_eq!(registrations(&lower), 0, "the failed checkout's registration is still there");
		assert!(!merged.exists(), "the failed checkout's tree is still there");
	}

	/// A `post-checkout` hook that fails fails the start, and the tree and its
	/// registration stay, as `git worktree add` leaves them.
	#[test]
	fn a_post_checkout_hook_that_fails_fails_the_start_and_keeps_the_tree_as_add_does() {
		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(&root, "exit 3");
		let whole = root.path().join("whole");
		let stock =
			git_output(&lower, &["worktree", "add", "--detach", whole.to_str().unwrap(), "HEAD"]);
		assert!(
			!stock.status.success()
				&& whole.join("a.txt").is_file()
				&& named_registration(&whole).join("gitdir").is_file(),
			"control: git's add took its tree or its registration away"
		);
		let merged = root.path().join("merged");
		let err = RcopyBackend
			.start(&lower, &merged)
			.expect_err("a start whose hook failed succeeded");
		assert!(err.to_string().contains("post-checkout"), "{err}");
		assert!(merged.join("a.txt").is_file(), "the start took the tree away");
		assert!(
			named_registration(&merged).join("gitdir").is_file(),
			"the start took the registration away"
		);
	}

	/// A registration whose `commondir` went names no repository git can
	/// open: the start fails, naming it.
	#[test]
	fn a_start_whose_registration_lost_its_commondir_fails_naming_it() {
		let root = TempDirGuard::new();
		let lower =
			lower_with_post_checkout(&root, "rm \"$(git rev-parse --absolute-git-dir)/commondir\"");
		let merged = root.path().join("merged");
		let started = RcopyBackend.start(&lower, &merged);
		let registration = named_registration(&merged);
		assert!(!registration.join("commondir").exists(), "the hook did not remove commondir");
		assert!(
			!git_output(&merged, &["status", "--porcelain"])
				.status
				.success(),
			"control: git still opens the tree"
		);
		let err = started.expect_err("a start whose registration lost commondir succeeded");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert!(message.contains(&registration.display().to_string()), "{message}");
	}

	/// A registration whose `HEAD` went is no git directory git opens: the
	/// start fails, naming it.
	#[test]
	fn a_start_whose_registration_lost_its_head_fails_naming_it() {
		let root = TempDirGuard::new();
		let lower =
			lower_with_post_checkout(&root, "rm \"$(git rev-parse --absolute-git-dir)/HEAD\"");
		let merged = root.path().join("merged");
		let started = RcopyBackend.start(&lower, &merged);
		let registration = named_registration(&merged);
		assert!(!registration.join("HEAD").exists(), "the hook did not remove HEAD");
		assert!(registration.join("commondir").is_file(), "control: commondir went too");
		assert!(
			!git_output(&merged, &["status", "--porcelain"])
				.status
				.success(),
			"control: git still opens the tree"
		);
		let err = started.expect_err("a start whose registration lost HEAD succeeded");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert!(message.contains(&registration.display().to_string()), "{message}");
	}

	/// Git 2.54 and later also run the hooks the configuration names
	/// (`hook.<id>.event`), and `git worktree add` reads them from the source
	/// repository's configuration, which a configuration only the source's
	/// git dir includes may alone name. The whole add runs such a hook
	/// ([`whole_add`]), as git's own add, the control, runs it. An older git
	/// runs no such hook: then only the choice of the whole add is checked,
	/// and the row says so (UNKNOWN).
	#[cfg(unix)]
	#[test]
	fn a_post_checkout_hook_only_the_sources_configuration_names_runs_as_add_runs_it() {
		let root = TempDirGuard::new();
		let lower = lower_repo(&root);
		assert!(!whole_add(&lower, true).expect("read the configuration"), "control: no hook");
		let script = root.path().join("record-hook");
		write_script(
			&script,
			"printf 'pwd=%s\\nargs=%s %s %s\\n' \"$(pwd -P)\" \"$1\" \"$2\" \"$3\" > hook-record",
		);
		let include = root.path().join("source-only.gitconfig");
		let include_text = include.to_str().expect("UTF-8 temp path");
		for (key, value) in [
			("hook.record.event", "post-checkout"),
			("hook.record.command", script.to_str().expect("UTF-8 temp path")),
		] {
			git_in(&lower, &["config", "--file", include_text, key, value]);
		}
		let git_dir = fs::canonicalize(lower.join(".git")).unwrap();
		let condition = format!("includeIf.gitdir:{}.path", git_dir.display());
		git_in(&lower, &["config", &condition, include_text]);
		assert!(whole_add(&lower, true).expect("read the configuration"), "a split start");
		let whole = root.path().join("whole");
		git_in(&lower, &["worktree", "add", "-q", "--detach", whole.to_str().unwrap(), "HEAD"]);
		let own = git_output(&whole, &["config", "--get-regexp", r"^hook\."]);
		assert!(!own.status.success(), "control: the tree's own configuration names the hook");
		let merged = root.path().join("merged");
		RcopyBackend.start(&lower, &merged).expect("rcopy start");
		let record = |tree: &Path| {
			let tree_text = fs::canonicalize(tree).unwrap().display().to_string();
			fs::read_to_string(tree.join("hook-record"))
				.ok()
				.map(|text| text.replace(&tree_text, "<tree>"))
		};
		let stock = record(&whole);
		if stock.is_none() {
			eprintln!(
				"UNKNOWN: this git runs no hook the configuration names; only the choice of the whole \
				 add is checked"
			);
		}
		assert_eq!(record(&merged), stock);
	}

	/// A `.git` file that git refuses (a space after the path, which git
	/// takes as part of it) names no registration: the start fails, naming
	/// the tree. Unix only: Windows drops a trailing space from a path, so
	/// git opens such a tree there.
	#[cfg(unix)]
	#[test]
	fn a_start_whose_git_file_git_refuses_fails_naming_the_tree() {
		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(&root, "sed 's/$/ /' .git > broken && mv broken .git");
		let merged = root.path().join("merged");
		let started = RcopyBackend.start(&lower, &merged);
		let pointer = fs::read(merged.join(".git")).expect("read .git");
		assert!(pointer.ends_with(b" \n"), "the hook did not append a space: {pointer:?}");
		assert!(
			!git_output(&merged, &["status", "--porcelain"])
				.status
				.success(),
			"control: git still opens the tree"
		);
		let err = started.expect_err("a start whose .git git refuses succeeded");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert!(message.contains(&merged.display().to_string()), "{message}");
	}

	/// Trees whose names end in a tab or are not UTF-8 start: git writes such
	/// paths as they are, and on Unix any bytes name a path.
	#[cfg(unix)]
	#[test]
	fn trees_whose_names_end_in_a_tab_or_are_not_utf8_start() {
		use std::os::unix::ffi::OsStrExt as _;

		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(&root, ":");
		for name in [b"tab\t".as_slice(), b"odd_\xff".as_slice()] {
			let merged = root.path().join(OsStr::from_bytes(name));
			if let Err(err) = fs::create_dir(&merged).and_then(|()| fs::remove_dir(&merged)) {
				eprintln!("UNKNOWN: the file system refuses {merged:?} ({err}); untested");
				continue;
			}
			RcopyBackend
				.start(&lower, &merged)
				.unwrap_or_else(|err| panic!("{merged:?}: {err}"));
			let status = Command::new("git")
				.arg("-C")
				.arg(&merged)
				.args(["status", "--porcelain"])
				.output()
				.expect("run git");
			assert!(
				status.status.success(),
				"{merged:?}: {}",
				String::from_utf8_lossy(&status.stderr)
			);
		}
	}

	/// A registration lock that cannot be taken (its file cannot be opened)
	/// refuses the start and the stop, which write and delete nothing: there
	/// is no lock of this process alone to fall back to.
	#[test]
	fn a_registration_lock_that_cannot_be_taken_refuses_the_start_and_the_stop() {
		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(&root, ":");
		let started = root.path().join("started");
		RcopyBackend.start(&lower, &started).expect("rcopy start");
		let registration = named_registration(&started);
		let lock = lower.join(".git").join(worktree_registration::LOCK_FILE);
		let _ = fs::remove_file(&lock);
		fs::create_dir(&lock).expect("make the lock file a directory");
		let merged = root.path().join("merged");
		let err = RcopyBackend
			.start(&lower, &merged)
			.expect_err("a start without the registration lock");
		assert!(err.to_string().contains(worktree_registration::LOCK_FILE), "{err}");
		assert!(!merged.join(".git").exists(), "the start registered a tree without the lock");
		assert_eq!(registrations(&lower), 1, "a registration without the lock");
		let err = RcopyBackend
			.stop(&started)
			.expect_err("a stop without the registration lock");
		assert!(err.to_string().contains(worktree_registration::LOCK_FILE), "{err}");
		assert!(
			started.join(".git").is_file() && registration.join("gitdir").is_file(),
			"the stop deleted without the lock"
		);
	}

	/// The stop deletes the registration under the lock even when git cannot
	/// name the repository's common dir (a `git` whose `rev-parse
	/// --git-common-dir` fails, on `PATH` first): it waits for the lock
	/// another process holds, with the registration still there. Unix only:
	/// that `git` is a shell script.
	#[cfg(unix)]
	#[test]
	fn a_stop_waits_for_the_registration_lock_even_when_git_cannot_name_the_common_dir() {
		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(&root, ":");
		let merged = root.path().join("merged");
		RcopyBackend.start(&lower, &merged).expect("rcopy start");
		let registration = named_registration(&merged);
		let common = lower.join(".git");
		let inherited = std::env::var_os("PATH").unwrap_or_default();
		let real = std::env::split_paths(&inherited)
			.map(|dir| dir.join("git"))
			.find(|git| fs::metadata(git).is_ok_and(|meta| meta.is_file()))
			.expect("git on PATH");
		let bin = root.path().join("bin");
		fs::create_dir(&bin).expect("create bin");
		write_script(
			&bin.join("git"),
			&format!(
				"if [ \"$3\" = rev-parse ] && [ \"$4\" = --git-common-dir ]; then exit 23; fi\nexec \
				 '{}' \"$@\"",
				real.display()
			),
		);
		let path = std::env::join_paths(
			std::iter::once(bin.clone()).chain(std::env::split_paths(&inherited)),
		)
		.expect("join PATH");
		let control = Command::new(bin.join("git"))
			.arg("-C")
			.arg(&merged)
			.args(["rev-parse", "--git-common-dir"])
			.output()
			.expect("run the stand-in git");
		assert_eq!(control.status.code(), Some(23), "control: the stand-in git named the common dir");
		let held = worktree_registration::lock_worktree_registrations(&common).expect("the lock");
		let report = root.path().join("report");
		let mut child =
			child_step("stop", &lower, &merged, &common, &report, &[("PATH", path.as_os_str())]);
		let waited = child_waits(&mut child, &report);
		let kept = registration.join("gitdir").is_file();
		drop(held);
		let result = child_result(child, &report);
		assert!(waited, "the stop did not wait for the lock this process held");
		assert!(kept, "the stop deleted the registration while this process held the lock");
		assert_eq!(result, "Ok(())");
		assert!(!registration.exists(), "the stop left the registration");
		assert!(!merged.exists(), "the stop left the tree");
	}

	/// Control: a git without `git hook run` runs the whole add under the lock,
	/// and it starts the same whole tree, its `post-checkout` hook run by git.
	#[test]
	fn the_whole_add_under_the_lock_starts_a_whole_tree() {
		let root = TempDirGuard::new();
		let ran = root.path().join("hook-ran");
		let lower = lower_with_post_checkout(&root, &format!("printf ran > '{}'", ran.display()));
		let merged = root.path().join("merged");
		git_worktree_start(&lower, &merged, false).expect("the whole add");
		assert!(ran.exists(), "the post-checkout hook did not run");
		assert_eq!(fs::read_to_string(merged.join("a.txt")).unwrap(), "tracked\n");
		assert!(named_registration(&merged).join("gitdir").is_file(), "the registration is gone");
	}

	thread_local! {
		/// What [`release_gap`] runs next on this thread.
		static RELEASE_GAP: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
	}

	/// Run by the removal of a lost tree's registration between reading that
	/// it names the tree and moving it: where stock git, which takes no
	/// registration lock, could prune it and add another tree in its name.
	pub(super) fn release_gap() {
		if let Some(run) = RELEASE_GAP.with(|gap| gap.borrow_mut().take()) {
			run();
		}
	}

	/// A registration that stock git gave another tree after the removal read
	/// it (a prune of the lost tree's, then an add of another tree under the
	/// freed name, in a test seam) stays: the removal moves it out first,
	/// finds that it names another tree, and moves it back.
	#[test]
	fn a_registration_stock_git_gave_another_tree_meanwhile_stays() {
		let root = TempDirGuard::new();
		let (lower, flag) = lower_dropping_once(&root, "rm -f .git");
		let merged = root.path().join("t").join("m");
		let other = root.path().join("other").join("m");
		for tree in [&merged, &other] {
			fs::create_dir_all(tree.parent().unwrap()).unwrap();
		}
		let (gap_lower, gap_other) = (lower.clone(), other.clone());
		RELEASE_GAP.with(|gap| {
			*gap.borrow_mut() = Some(Box::new(move || {
				git_in(&gap_lower, &["worktree", "prune", "--expire", "now"]);
				let other = gap_other.to_str().expect("UTF-8 temp path");
				git_in(&gap_lower, &["worktree", "add", "-q", "--detach", other, "HEAD"]);
			}));
		});
		fs::write(&flag, "").unwrap();
		let err = RcopyBackend
			.start(&lower, &merged)
			.expect_err("a start whose tree lost its .git succeeded");
		assert!(RELEASE_GAP.with(|gap| gap.borrow().is_none()), "control: the gap never ran");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert!(!message.contains("which still named the tree"), "{message}");
		assert_eq!(
			named_registration(&other).file_name(),
			Some(OsStr::new("m")),
			"control: the other tree's add took another name"
		);
		assert!(
			git_output(&other, &["status", "--porcelain"])
				.status
				.success(),
			"the other tree's registration went"
		);
	}

	/// A registration that a stock prune and add of the same path made after
	/// the removal read the old one (in the test seam; the add may take the
	/// freed name) stays: once the registration is moved out,
	/// `merged/.git` is there, and it goes back.
	#[test]
	fn a_registration_stock_git_gave_the_same_path_meanwhile_stays() {
		let root = TempDirGuard::new();
		let (lower, flag) = lower_dropping_once(&root, "rm -f .git");
		let merged = root.path().join("merged");
		let (gap_lower, gap_merged) = (lower.clone(), merged.clone());
		RELEASE_GAP.with(|gap| {
			*gap.borrow_mut() = Some(Box::new(move || {
				fs::remove_dir_all(&gap_merged).unwrap();
				git_in(&gap_lower, &["worktree", "prune", "--expire", "now"]);
				let merged = gap_merged.to_str().expect("UTF-8 temp path");
				git_in(&gap_lower, &["worktree", "add", "-q", "--detach", merged, "HEAD"]);
			}));
		});
		fs::write(&flag, "").unwrap();
		let err = RcopyBackend
			.start(&lower, &merged)
			.expect_err("a start whose tree lost its .git succeeded");
		assert!(RELEASE_GAP.with(|gap| gap.borrow().is_none()), "control: the gap never ran");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert!(!message.contains("which still named the tree"), "{message}");
		assert!(
			git_output(&merged, &["status", "--porcelain"])
				.status
				.success(),
			"the registration of stock git's add went"
		);
		assert_eq!(registrations(&lower), 1, "a registration went or stayed twice");
	}

	/// The split start decides under the lock that the tree's `.git` is gone:
	/// one that came back while it waited for the lock keeps the
	/// registration, and the start reads no registration for removal (the
	/// test seam, on the start's thread, marks it when it does; the look
	/// after the move would keep the registration too). The hook removes
	/// `.git` and waits; this test takes the lock, lets the hook end, waits
	/// until the start waits for the lock
	/// ([`worktree_registration::threads_waiting_for`]), puts `.git` back and
	/// lets go.
	#[cfg(unix)]
	#[test]
	fn a_git_file_back_before_the_lock_keeps_the_registration() {
		let root = TempDirGuard::new();
		let saved = root.path().join("saved-git");
		let ran = root.path().join("hook-ran");
		let go = root.path().join("go");
		let lower = lower_with_post_checkout(
			&root,
			&format!(
				"cp .git '{}' && rm -f .git && : > '{}' && while [ ! -e '{}' ]; do sleep 0.01; done",
				saved.display(),
				ran.display(),
				go.display()
			),
		);
		let merged = root.path().join("merged");
		let common = fs::canonicalize(lower.join(".git")).unwrap();
		let gap_ran = root.path().join("gap-ran");
		let start = {
			let (merged, gap_ran) = (merged.clone(), gap_ran.clone());
			thread::spawn(move || {
				RELEASE_GAP.with(|gap| {
					*gap.borrow_mut() = Some(Box::new(move || fs::write(&gap_ran, "").unwrap()));
				});
				RcopyBackend.start(&lower, &merged)
			})
		};
		while !ran.exists() {
			assert!(!start.is_finished(), "the start ended before its hook ran");
			thread::sleep(Duration::from_millis(5));
		}
		let held =
			worktree_registration::lock_worktree_registrations(&common).expect("take the lock");
		fs::write(&go, "").unwrap();
		while worktree_registration::threads_waiting_for(&common) == 0 {
			assert!(!start.is_finished(), "the start ended without waiting for the lock");
			thread::sleep(Duration::from_millis(1));
		}
		fs::copy(&saved, merged.join(".git")).unwrap();
		drop(held);
		let err = start
			.join()
			.expect("the start")
			.expect_err("a start whose check failed succeeded");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLost:"), "{message}");
		assert!(!message.contains("which still named the tree"), "{message}");
		assert!(
			!gap_ran.exists(),
			"the start read the registrations for removal after `.git` came back"
		);
		assert!(
			git_output(&merged, &["status", "--porcelain"])
				.status
				.success(),
			"the registration went"
		);
	}

	/// A tree that stock `git worktree add` made from [`lower_repo`], whose
	/// registration [`worktree_registration::take_registration`] then moved
	/// out, as [`remove_registrations_naming`] moves it.
	struct TakenRegistration {
		lower:  PathBuf,
		merged: PathBuf,
		common: PathBuf,
		/// Where the registration is now.
		taken:  PathBuf,
		/// Where it was, in `worktrees/`.
		admin:  PathBuf,
	}

	fn taken_registration(root: &TempDirGuard) -> TakenRegistration {
		let lower = lower_repo(root);
		let merged = root.path().join("merged");
		let tree = merged.to_str().expect("UTF-8 temp path");
		git_in(&lower, &["worktree", "add", "-q", "--detach", tree]);
		let common = fs::canonicalize(lower.join(".git")).unwrap();
		let (taken, admin) =
			worktree_registration::take_registration(&named_registration(&merged), &merged, &common)
				.expect("move the registration out")
				.expect("the registration names the tree");
		TakenRegistration { lower, merged, common, taken, admin }
	}

	/// A registration that goes back after it was moved out goes back also
	/// when a stock `git worktree prune` deleted the `worktrees/` the move
	/// left empty (git's `delete_worktrees_dir_if_empty`): the return makes it
	/// again. The prune runs between the take and the return, as it can
	/// between the two in [`remove_registrations_naming`].
	#[test]
	fn a_registration_goes_back_after_a_stock_prune_deleted_worktrees() {
		let root = TempDirGuard::new();
		let TakenRegistration { lower, merged, common, taken, admin } = taken_registration(&root);
		git_in(&lower, &["worktree", "prune"]);
		assert!(!common.join("worktrees").exists(), "control: the prune left `worktrees/`");
		worktree_registration::return_registration(&taken, &admin)
			.expect("the registration goes back");
		assert!(!taken.exists(), "the registration stayed out");
		assert_eq!(registrations(&lower), 1, "the registration is not back");
		assert!(
			git_output(&merged, &["status", "--porcelain"])
				.status
				.success(),
			"the tree has no registration"
		);
	}

	/// A registration that goes back replaces nothing: an empty directory at
	/// its name (a stock add of another tree that took the name once the
	/// registration was out, and has not yet written its files) fails the
	/// return, and both stay as they are. `fs::rename` would replace the
	/// empty directory on Unix, and the two trees would share one
	/// registration.
	#[test]
	fn a_registration_going_back_replaces_no_empty_registration() {
		let root = TempDirGuard::new();
		let TakenRegistration { taken, admin, .. } = taken_registration(&root);
		fs::create_dir(&admin).unwrap();
		let err = worktree_registration::return_registration(&taken, &admin)
			.expect_err("the registration replaced an empty one");
		assert_eq!(err.kind(), io::ErrorKind::AlreadyExists, "{err}");
		assert!(err.to_string().contains(&taken.display().to_string()), "{err}");
		assert!(fs::read_dir(&admin).unwrap().next().is_none(), "the empty registration changed");
		assert!(taken.join("gitdir").is_file(), "the moved registration went");
	}

	/// Where the file system has no rename that replaces nothing (a test
	/// seam), the registration does not go back: the return fails, and the
	/// registration stays where it was moved, which the error names.
	#[test]
	fn a_registration_stays_out_where_no_rename_replaces_nothing() {
		let root = TempDirGuard::new();
		let TakenRegistration { taken, admin, .. } = taken_registration(&root);
		worktree_registration::test_hooks::set_exclusive_rename_unsupported(true);
		let back = worktree_registration::return_registration(&taken, &admin);
		worktree_registration::test_hooks::set_exclusive_rename_unsupported(false);
		let err = back.expect_err("the registration went back with no rename that replaces nothing");
		assert_eq!(err.kind(), io::ErrorKind::Unsupported, "{err}");
		assert!(err.to_string().contains(&taken.display().to_string()), "{err}");
		assert!(taken.join("gitdir").is_file(), "the moved registration went");
		assert!(!admin.exists(), "something is at the registration's name");
	}

	/// The `git` on `PATH`, to which a stand-in passes the calls it does not
	/// answer itself.
	#[cfg(unix)]
	fn real_git() -> PathBuf {
		let inherited = std::env::var_os("PATH").unwrap_or_default();
		std::env::split_paths(&inherited)
			.map(|dir| dir.join("git"))
			.find(|git| fs::metadata(git).is_ok_and(|meta| meta.is_file()))
			.expect("git on PATH")
	}

	/// `PATH` with `bin` first.
	#[cfg(unix)]
	fn path_with_first(bin: &Path) -> OsString {
		let inherited = std::env::var_os("PATH").unwrap_or_default();
		std::env::join_paths(
			std::iter::once(bin.to_path_buf()).chain(std::env::split_paths(&inherited)),
		)
		.expect("join PATH")
	}

	/// What `git --exec-path` prints when no `GIT_EXEC_PATH` is set.
	#[cfg(unix)]
	fn built_in_exec_path() -> String {
		let out = Command::new("git")
			.arg("--exec-path")
			.env_remove("GIT_EXEC_PATH")
			.output()
			.expect("run git");
		assert!(out.status.success(), "{out:?}");
		String::from_utf8(out.stdout)
			.expect("git prints UTF-8")
			.trim_end()
			.to_owned()
	}

	/// A `git --exec-path` that fails once does not take `GIT_EXEC_PATH` from
	/// every later hook: the next start asks git again and gives its hook the
	/// directory. Two starts run in one child process, whose `git` is a
	/// stand-in first on `PATH` that fails its first `--exec-path` and passes
	/// every other call to git. The first hook, which runs without the
	/// variable, is the control that the stand-in failed that probe. The
	/// child gets an empty `GIT_EXEC_PATH`, which git and rcopy read as none,
	/// so it asks git even when a git that runs this test exported one.
	#[cfg(unix)]
	#[test]
	fn a_hook_after_a_failed_exec_path_probe_gets_git_exec_path() {
		let version = Command::new(real_git())
			.arg("version")
			.output()
			.expect("run git version");
		let version = String::from_utf8_lossy(&version.stdout);
		if !git_version_at_least(&version, HOOK_RUN_SINCE) {
			// Such a git has no `git hook run`: rcopy adds the tree whole, git
			// runs the hook itself, and rcopy asks git for no exec directory.
			eprintln!("UNKNOWN: {} has no `git hook run`; untested", version.trim());
			return;
		}
		let root = TempDirGuard::new();
		let lower = lower_with_post_checkout(
			&root,
			"if [ -n \"$GIT_EXEC_PATH\" ]; then printf '%s' \"$GIT_EXEC_PATH\"; else printf unset; \
			 fi > exec-path-record",
		);
		let bin = root.path().join("bin");
		fs::create_dir(&bin).expect("create bin");
		let probes = root.path().join("probes");
		let failed = root.path().join("failed-once");
		crate::testprog::write(
			&bin.join("git"),
			&format!(
				"#!/bin/sh\nif [ \"$3\" = --exec-path ]; then\n\techo probe >> '{}'\n\tif [ ! -e '{}' \
				 ]; then : > '{}'; exit 23; fi\nfi\nexec '{}' \"$@\"\n",
				probes.display(),
				failed.display(),
				failed.display(),
				real_git().display()
			),
		);
		let merged = root.path().join("merged");
		let report = root.path().join("report");
		let path = path_with_first(&bin);
		let env = [("PATH", path.as_os_str()), ("GIT_EXEC_PATH", OsStr::new(""))];
		let child = child_step("start twice", &lower, &merged, &lower.join(".git"), &report, &env);
		assert_eq!(child_result(child, &report), "Ok(())");
		let record = |tree: &Path| {
			fs::read_to_string(tree.join("exec-path-record"))
				.unwrap_or_else(|err| panic!("the hook did not run in {tree:?}: {err}"))
		};
		assert_eq!(
			record(&merged),
			"unset",
			"control: the stand-in git did not fail the first probe"
		);
		assert_eq!(
			record(&merged.with_extension("again")),
			built_in_exec_path(),
			"the hook after a failed probe ran without git's exec directory"
		);
		let asked = fs::read_to_string(&probes).unwrap_or_default();
		assert_eq!(asked.lines().count(), 2, "the probes that reached git: {asked:?}");
	}

	/// A point in [`git_exec_path`] where a row acts on the thread that gets
	/// there.
	#[derive(Clone, Copy)]
	pub(super) enum Seam {
		/// A caller joined the running probe, before it waits for its answer.
		Joined,
		/// A caller found the probe it waits for still running and holds the
		/// probe's answer lock, before the wait on the probe frees that lock:
		/// the probe can end only once the caller sleeps.
		Asleep,
		/// Git answered the probe, before its answer is taken.
		Probed,
	}

	type SeamHook = std::cell::Cell<Option<Box<dyn FnOnce()>>>;

	thread_local! {
		static JOINED: SeamHook = const { std::cell::Cell::new(None) };
		static ASLEEP: SeamHook = const { std::cell::Cell::new(None) };
		static PROBED: SeamHook = const { std::cell::Cell::new(None) };
	}

	fn seam_hook(at: Seam) -> &'static std::thread::LocalKey<SeamHook> {
		match at {
			Seam::Joined => &JOINED,
			Seam::Asleep => &ASLEEP,
			Seam::Probed => &PROBED,
		}
	}

	/// Runs once what a row set for `at` on this thread ([`set_seam`]).
	pub(super) fn seam(at: Seam) {
		if let Some(hook) = seam_hook(at).take() {
			hook();
		}
	}

	#[cfg(unix)]
	fn set_seam(at: Seam, hook: impl FnOnce() + 'static) {
		seam_hook(at).set(Some(Box::new(hook)));
	}

	/// Probes that
	/// [`an_exec_path_waiter_takes_the_answer_of_the_probe_it_joined`]
	/// releases when it ends: its three, and one that a caller starts after the
	/// answer was kept when the answer is not kept.
	#[cfg(unix)]
	const EXEC_PATH_PROBES: usize = 4;

	/// How long a step of the rows below waits for its event before the row
	/// fails, naming what it waited for and what it saw.
	#[cfg(unix)]
	const STEP: Duration = Duration::from_secs(60);

	/// How long a row that runs in a child process of this test binary
	/// ([`child_row`]) waits for it; the child's own steps are bounded by
	/// [`STEP`].
	#[cfg(unix)]
	const CHILD_PROCESS: Duration = Duration::from_secs(200);

	/// Runs row `test` of this test binary in a child process, set up by
	/// `configure`, with its output in `dir`. Waits at most
	/// [`CHILD_PROCESS`], then kills it. Its exit status (`None` when it was
	/// killed), its stdout and its stderr.
	#[cfg(unix)]
	fn child_row(
		test: &str,
		dir: &Path,
		configure: impl FnOnce(&mut Command),
	) -> (Option<std::process::ExitStatus>, String, String) {
		let (out, err) = (dir.join("child.out"), dir.join("child.err"));
		let mut command = Command::new(std::env::current_exe().expect("this test binary"));
		command
			.args(["--exact", test, "--nocapture"])
			.stdout(fs::File::create(&out).expect("create child.out"))
			.stderr(fs::File::create(&err).expect("create child.err"));
		configure(&mut command);
		let mut child = command.spawn().expect("run this test binary");
		let deadline = Instant::now() + CHILD_PROCESS;
		let status = loop {
			if let Some(status) = child.try_wait().expect("poll the child") {
				break Some(status);
			}
			if Instant::now() >= deadline {
				let _ = child.kill();
				let _ = child.wait();
				break None;
			}
			thread::sleep(Duration::from_millis(50));
		};
		let stdout = fs::read_to_string(&out).unwrap_or_default();
		let stderr = fs::read_to_string(&err).unwrap_or_default();
		(status, stdout, stderr)
	}

	/// Fails the row unless its child process ([`child_row`]) ended and passed
	/// the one row it ran.
	#[cfg(unix)]
	fn assert_child_row_passed(
		(status, stdout, stderr): (Option<std::process::ExitStatus>, String, String),
	) {
		let Some(status) = status else {
			panic!("waited {CHILD_PROCESS:?} for the child to end; killed it:\n{stdout}{stderr}");
		};
		// A renamed row would run nothing and pass.
		assert!(status.success() && stdout.contains(" 1 passed;"), "{stdout}{stderr}");
	}

	/// Callers that ask for git's exec directory while a probe runs take the
	/// answer of that probe. In a child process, whose `git` is a stand-in
	/// first on `PATH` that holds each `--exec-path` until the row releases it
	/// and fails it when the row says so:
	/// 1. The first probe panics once git answered. A caller asleep on it wakes
	///    without an answer, and the next caller starts a probe.
	/// 2. The second probe fails. A caller asleep on it wakes with the failure.
	///    A caller that joined it, held by a seam until the thread of that probe
	///    asked again and started a third probe, returns the failure while the
	///    third still runs.
	/// 3. The third answers, and its answer is kept: a later caller starts no
	///    probe.
	///
	/// Each step waits at most [`STEP`] for its event and says on stderr
	/// which step it reached; a step whose event does not come fails the row
	/// with what it waited for and what it saw. The row waits at most
	/// [`CHILD_PROCESS`] for the child, then kills it. A stand-in that is
	/// not released gives up after five minutes or more, and the row releases
	/// every probe once the child ended.
	#[cfg(unix)]
	#[test]
	fn an_exec_path_waiter_takes_the_answer_of_the_probe_it_joined() {
		const TEST: &str =
			"rcopy::tests::an_exec_path_waiter_takes_the_answer_of_the_probe_it_joined";
		const DIR: &str = "OMP_ISO_TEST_EXEC_PATH_DIR";
		const EXPECTED: &str = "OMP_ISO_TEST_EXEC_PATH_EXPECTED";
		if let (Some(dir), Some(expected)) = (std::env::var_os(DIR), std::env::var_os(EXPECTED)) {
			exec_path_waiters(Path::new(&dir), Path::new(&expected));
			return;
		}
		let root = TempDirGuard::new();
		let bin = root.path().join("bin");
		fs::create_dir(&bin).expect("create bin");
		let dir = root.path().display().to_string();
		crate::testprog::write(
			&bin.join("git"),
			&format!(
				"#!/bin/sh\nif [ \"$3\" = --exec-path ]; then\n\techo probe >> \
				 '{dir}/probes'\n\tn=$(($(wc -l < '{dir}/probes')))\n\ti=0\n\twhile [ ! -e \
				 \"{dir}/release-$n\" ]; do\n\t\t[ $i -lt 3000 ] || exit 24\n\t\t[ -d '{dir}' ] || \
				 exit 25\n\t\ti=$((i + 1))\n\t\tsleep 0.1\n\tdone\n\tif [ -e \"{dir}/fail-$n\" ]; \
				 then exit 23; fi\nfi\nexec '{}' \"$@\"\n",
				real_git().display()
			),
		);
		// A new process: the answer is kept for the process.
		let ran = child_row(TEST, root.path(), |command| {
			command
				.env("PATH", path_with_first(&bin))
				.env(DIR, root.path())
				.env(EXPECTED, built_in_exec_path())
				.env_remove("GIT_EXEC_PATH");
		});
		// A stand-in that the child left waiting ends now.
		for probe in 1..=EXEC_PATH_PROBES {
			let _ = fs::write(root.path().join(format!("release-{probe}")), "");
		}
		assert_child_row_passed(ran);
	}

	/// The steps of
	/// [`an_exec_path_waiter_takes_the_answer_of_the_probe_it_joined`], in its
	/// child process. `dir` holds the stand-in's files; `expected` is git's
	/// exec directory.
	#[cfg(unix)]
	fn exec_path_waiters(dir: &Path, expected: &Path) {
		/// Releases every probe when the steps end, also by a failed assert,
		/// so no stand-in waits on.
		struct ReleaseAll<'a>(&'a Path);
		impl Drop for ReleaseAll<'_> {
			fn drop(&mut self) {
				for probe in 1..=EXEC_PATH_PROBES {
					let _ = fs::write(self.0.join(format!("release-{probe}")), "");
				}
			}
		}
		type Hook = Box<dyn FnOnce() + Send>;
		/// The next message on `rx` within [`STEP`]; else the row fails with
		/// `what` it waited for and what it `saw`.
		fn within_step<T>(rx: &mpsc::Receiver<T>, what: &str, saw: &dyn Fn() -> String) -> T {
			match rx.recv_timeout(STEP) {
				Ok(value) => value,
				Err(mpsc::RecvTimeoutError::Timeout) => {
					panic!("waited {STEP:?} for {what}; it did not come: {}", saw())
				},
				Err(mpsc::RecvTimeoutError::Disconnected) => {
					panic!("waited for {what}; its thread ended without it: {}", saw())
				},
			}
		}
		let _release_all = ReleaseAll(dir);
		let step = |what: &str| eprintln!("exec-path row: {what}");
		let probes = || fs::read_to_string(dir.join("probes")).map_or(0, |text| text.lines().count());
		let saw = || format!("{} probes started", probes());
		// Until `count` probes started, at most [`STEP`]; each then waits for
		// its release.
		let started = |count: usize, what: &str| {
			let deadline = Instant::now() + STEP;
			while probes() < count {
				assert!(Instant::now() < deadline, "waited {STEP:?} for {what} to start: {}", saw());
				thread::sleep(Duration::from_millis(20));
			}
		};
		let release = |probe: usize| {
			fs::write(dir.join(format!("release-{probe}")), "").expect("release a probe");
		};
		// A caller on a thread of its own, with `seams` set there. Its answer
		// comes on the receiver, `None` when it panicked.
		let ask = |seams: Vec<(Seam, Hook)>| {
			let (answer, answered) = mpsc::channel();
			let dir = dir.to_path_buf();
			thread::spawn(move || {
				for (at, hook) in seams {
					set_seam(at, hook);
				}
				let _ = answer.send(std::panic::catch_unwind(|| git_exec_path(&dir)).ok());
			});
			answered
		};
		let signal = |tx: mpsc::Sender<()>| -> Hook {
			Box::new(move || {
				let _ = tx.send(());
			})
		};

		step("1: the first probe panics once git answered");
		let panicked = ask(vec![(Seam::Probed, Box::new(|| panic!("the row's panic in the probe")))]);
		started(1, "the first probe");
		let (asleep_tx, asleep) = mpsc::channel();
		let waiter = ask(vec![(Seam::Asleep, signal(asleep_tx))]);
		within_step(&asleep, "a caller to sleep on the first probe", &saw);
		step("1: a caller sleeps on the first probe; releasing it");
		release(1);
		let ran = within_step(&panicked, "the caller of the first probe to end", &saw);
		assert_eq!(ran, None, "control: the first probe did not panic");
		step("1: the probe panicked; waiting for the caller asleep on it");
		let woke = within_step(&waiter, "the caller asleep on the first probe to return", &saw);
		assert_eq!(woke, Some(None), "the caller asleep on the probe that panicked");

		step("2: the second probe fails");
		fs::write(dir.join("fail-2"), "").expect("fail the second probe");
		let (first_tx, first) = mpsc::channel();
		{
			let dir = dir.to_path_buf();
			thread::spawn(move || {
				let failure = git_exec_path(&dir);
				let _ = first_tx.send((failure, git_exec_path(&dir)));
			});
		}
		// After the panic a caller starts a probe: the panic left none running.
		started(2, "a second probe after the panic");
		let (asleep_tx, asleep) = mpsc::channel();
		let waiter = ask(vec![(Seam::Asleep, signal(asleep_tx))]);
		within_step(&asleep, "a caller to sleep on the second probe", &saw);
		let (joined_tx, joined) = mpsc::channel();
		let (go, held) = mpsc::channel::<()>();
		let held_caller = ask(vec![(
			Seam::Joined,
			Box::new(move || {
				let _ = joined_tx.send(());
				let _ = held.recv_timeout(STEP);
			}),
		)]);
		within_step(&joined, "a caller to join the second probe", &saw);
		assert_eq!(probes(), 2, "the held caller joined a later probe");
		step("2: one caller sleeps on the second probe, one is held; releasing it");
		release(2);
		let woke = within_step(&waiter, "the caller asleep on the second probe to return", &saw);
		assert_eq!(woke, Some(None), "the caller asleep on the failed probe");
		step("2: the failure woke its waiter; waiting for the third probe");
		started(3, "a third probe from the caller of the second");
		drop(go);
		step("2: the third probe runs; waiting for the held caller");
		let held_answer =
			within_step(&held_caller, "the held caller to return while the third probe runs", &saw);
		assert_eq!(held_answer, Some(None), "the held caller took the answer of a later probe");

		step("3: the held caller took the failure; releasing the third probe");
		release(3);
		let (failure, retry) = within_step(&first, "the caller of the third probe to return", &saw);
		assert_eq!(failure, None, "control: the stand-in did not fail the second probe");
		assert_eq!(retry.as_deref(), Some(expected), "the probe after a failure gave no answer");
		// A caller that asks git again finds its probe released.
		release(4);
		assert_eq!(git_exec_path(dir).as_deref(), Some(expected));
		assert_eq!(probes(), 3, "a caller asked git again after an answer");
		step("3: done");
	}

	/// What this test process sees of a process.
	#[cfg(unix)]
	#[derive(Debug, PartialEq, Eq)]
	enum Seen {
		/// It runs. Off Linux it may be a zombie: launchd reaps an orphan's at
		/// once.
		Runs,
		/// It is gone, or a zombie left for its parent to reap.
		Gone,
		/// This process cannot tell, and why.
		Blind(String),
	}

	/// What this test process sees of `pid`: on Linux in `/proc/<pid>/stat`,
	/// elsewhere by `kill(pid, 0)`.
	#[cfg(unix)]
	fn seen(pid: libc::pid_t) -> Seen {
		if cfg!(target_os = "linux") {
			return match fs::read_to_string(format!("/proc/{pid}/stat")) {
				// The state follows the command name, which is in parentheses.
				Ok(stat) => match stat.rsplit_once(") ") {
					Some((_, rest)) if rest.starts_with(['Z', 'X']) => Seen::Gone,
					Some(_) => Seen::Runs,
					None => Seen::Blind(format!("/proc/{pid}/stat reads {stat:?}")),
				},
				Err(err) if err.kind() == io::ErrorKind::NotFound => Seen::Gone,
				Err(err) => Seen::Blind(format!("/proc/{pid}/stat: {err}")),
			};
		}
		// SAFETY: signal 0 only asks whether the process exists.
		if unsafe { libc::kill(pid, 0) } == 0 {
			return Seen::Runs;
		}
		let err = io::Error::last_os_error();
		if err.raw_os_error() == Some(libc::ESRCH) {
			Seen::Gone
		} else {
			Seen::Blind(format!("kill({pid}, 0): {err}"))
		}
	}

	/// Tells a fixture's processes to end, by a file they poll, when the row
	/// ends (also by a failed assert), then waits at most [`STEP`] until this
	/// test sees the ones it watches gone: the file stays until they could
	/// read it, and no process is signalled by its number. The fixtures also
	/// end once the row's directory is gone, for a process the row never
	/// came to watch.
	#[cfg(unix)]
	struct FixtureDone {
		path:    PathBuf,
		watched: Vec<libc::pid_t>,
	}

	#[cfg(unix)]
	impl FixtureDone {
		const fn new(path: PathBuf) -> Self {
			Self { path, watched: Vec::new() }
		}

		fn watch(&mut self, pids: &[libc::pid_t]) {
			self.watched.extend_from_slice(pids);
		}
	}

	#[cfg(unix)]
	impl Drop for FixtureDone {
		fn drop(&mut self) {
			let _ = fs::write(&self.path, "");
			let deadline = Instant::now() + STEP;
			while self.watched.iter().any(|&pid| seen(pid) == Seen::Runs) && Instant::now() < deadline
			{
				thread::sleep(Duration::from_millis(20));
			}
		}
	}

	/// A git that the runner kills at its exit limit goes with the processes
	/// it started: here the `post-checkout` hook it runs and a process that
	/// hook starts, which both outlive a kill of git alone. A process this
	/// test starts beside it keeps running.
	///
	/// The row starts git as [`run_command`] does ([`spawn`]) and, once the
	/// hook has started its child, kills it as [`run_command`] does at the
	/// limit ([`reap`]); `run_program_kills_a_child_that_never_exits` covers
	/// the limit itself. Before the kill the row sees both of the hook's
	/// processes run: the control that this test can see them, so that their
	/// end is no blind read. After it, the row waits at most [`STEP`] to see
	/// both gone; they stay while only git was killed, and the row fails
	/// naming them. They end by themselves once the row writes `done`
	/// ([`FixtureDone`]), or after five minutes or more. A process this test
	/// cannot see is UNKNOWN.
	#[cfg(unix)]
	#[test]
	fn a_git_killed_at_its_exit_limit_takes_its_hook_and_the_hooks_child() {
		/// A process this test starts beside git, killed and reaped when the
		/// row ends, also by a failed assert.
		struct Beside(Child);
		impl Drop for Beside {
			fn drop(&mut self) {
				let _ = self.0.kill();
				let _ = self.0.wait();
			}
		}
		// How long git may take to run its hook: a real git on a loaded host.
		const READY: Duration = Duration::from_mins(2);
		let root = TempDirGuard::new();
		let pids = root.path().join("pids");
		let mut done = FixtureDone::new(root.path().join("done"));
		let lower = lower_with_post_checkout(
			&root,
			&format!(
				"(i=0; while [ ! -e '{done}' ] && [ -d '{root}' ] && [ $i -lt 3000 ]; do i=$((i + \
				 1)); sleep 0.1; done) &\nprintf '%s %s\\n' $$ $! > '{pids}.tmp' && mv '{pids}.tmp' \
				 '{pids}'\nwait",
				done = done.path.display(),
				root = root.path().display(),
				pids = pids.display()
			),
		);
		let merged = root.path().join("merged");
		let merged_text = merged.to_str().expect("UTF-8 temp path");
		let args = ["worktree", "add", "--detach", merged_text, "HEAD"];
		let mut git = spawn(git_command(Path::new("git"), &lower, &args), false).expect("start git");
		let deadline = Instant::now() + READY;
		let started: Vec<libc::pid_t> = loop {
			if let Ok(text) = fs::read_to_string(&pids) {
				break text
					.split_whitespace()
					.filter_map(|pid| pid.parse().ok())
					.collect();
			}
			if let Some(status) = git.try_wait().expect("poll git") {
				panic!("git ended ({status}) before its hook started its child");
			}
			if Instant::now() >= deadline {
				reap(&mut git);
				panic!("waited {READY:?} for git's hook to start its child; it did not");
			}
			thread::sleep(Duration::from_millis(20));
		};
		done.watch(&started);
		let before: Vec<Seen> = started.iter().map(|&pid| seen(pid)).collect();
		if started.len() != 2 || before.iter().any(|seen| *seen != Seen::Runs) {
			reap(&mut git);
			panic!(
				"UNKNOWN: before the kill this test saw the hook and its child {started:?} as \
				 {before:?}"
			);
		}
		let mut beside = Beside(
			Command::new("sleep")
				.arg("600")
				.spawn()
				.expect("start sleep"),
		);
		assert!(reap(&mut git), "the runner did not kill git");
		assert!(
			beside.0.try_wait().expect("poll sleep").is_none(),
			"the kill took a process outside git's process group"
		);
		let deadline = Instant::now() + STEP;
		loop {
			let now: Vec<Seen> = started.iter().map(|&pid| seen(pid)).collect();
			if let Some(Seen::Blind(why)) = now.iter().find(|seen| matches!(seen, Seen::Blind(_))) {
				panic!("UNKNOWN: {why}");
			}
			if now.iter().all(|seen| *seen == Seen::Gone) {
				break;
			}
			assert!(
				Instant::now() < deadline,
				"waited {STEP:?} for the hook and its child {started:?} to end after git was killed; \
				 they are {now:?}"
			);
			thread::sleep(Duration::from_millis(20));
		}
	}

	/// A process that has the kernel reap its children gets no signal from
	/// the runner at a child's exit limit, since the child's number may name
	/// another process by then: the runner leaves the child running and says
	/// so. In a child process of this test, which sets `SA_NOCLDWAIT` for
	/// SIGCHLD, a stand-in `git` runs past its limit until the row writes
	/// `done` ([`FixtureDone`]).
	#[cfg(unix)]
	#[test]
	fn a_host_that_reaps_its_children_gets_no_signal_at_the_exit_limit() {
		const TEST: &str =
			"rcopy::tests::a_host_that_reaps_its_children_gets_no_signal_at_the_exit_limit";
		const DIR: &str = "OMP_ISO_TEST_REAPED_DIR";
		if let Some(dir) = std::env::var_os(DIR) {
			children_reaped_for_us_row(Path::new(&dir));
			return;
		}
		let root = TempDirGuard::new();
		let ran = child_row(TEST, root.path(), |command| {
			command.env(DIR, root.path());
		});
		// A stand-in that the child left running ends now.
		let _ = fs::write(root.path().join("done"), "");
		assert_child_row_passed(ran);
	}

	/// The steps of
	/// [`a_host_that_reaps_its_children_gets_no_signal_at_the_exit_limit`], in
	/// its child process, with its files in `dir`.
	#[cfg(unix)]
	fn children_reaped_for_us_row(dir: &Path) {
		let pid_file = dir.join("pid");
		let mut done = FixtureDone::new(dir.join("done"));
		let stand_in = dir.join("stand-in");
		crate::testprog::write(
			&stand_in,
			&format!(
				"#!/bin/sh\necho $$ > '{pid}.tmp' && mv '{pid}.tmp' '{pid}'\ni=0\nwhile [ ! -e \
				 '{done}' ] && [ -d '{dir}' ] && [ $i -lt 3000 ]; do i=$((i + 1)); sleep 0.1; done\n",
				pid = pid_file.display(),
				done = done.path.display(),
				dir = dir.display()
			),
		);
		// After the stand-in is written, since that waits for a child. The
		// flag, unlike an ignored SIGCHLD, does not pass to the programs this
		// process runs, so the stand-in's shell waits for its own children.
		// SAFETY: a zeroed `sigaction` with a default handler, an empty mask
		// and one flag; the process runs this row alone.
		let set = unsafe {
			let mut action: libc::sigaction = std::mem::zeroed();
			action.sa_sigaction = libc::SIG_DFL;
			action.sa_flags = libc::SA_NOCLDWAIT;
			libc::sigaction(libc::SIGCHLD, &raw const action, std::ptr::null_mut())
		};
		assert_eq!(set, 0, "set SA_NOCLDWAIT: {}", io::Error::last_os_error());
		assert!(children_are_reaped_for_us(), "control: this process has its children reaped");
		let limits = Limits { exit: Duration::from_secs(5), drain: Duration::from_secs(5) };
		let err = run_program(&stand_in, dir, &[], None, limits).expect_err("the stand-in runs on");
		assert!(err.to_string().contains("left it running"), "{err}");
		let deadline = Instant::now() + STEP;
		let pid: libc::pid_t = loop {
			if let Some(pid) = fs::read_to_string(&pid_file)
				.ok()
				.and_then(|text| text.trim().parse().ok())
			{
				break pid;
			}
			assert!(
				Instant::now() < deadline,
				"waited {STEP:?} for the stand-in's pid; it wrote none"
			);
			thread::sleep(Duration::from_millis(20));
		};
		done.watch(&[pid]);
		assert_eq!(seen(pid), Seen::Runs, "the stand-in did not outlive its exit limit");
	}

	/// [`run_command`] of `<program> -C <cwd> <args>`, as [`run_git`] runs
	/// git. A stub this test binary just wrote can be busy for a moment
	/// (`ETXTBSY`): another test's child, forked before it execs, still holds
	/// the stub's write descriptor. The spawn is retried then.
	#[cfg(unix)]
	fn run_program(
		program: &Path,
		cwd: &Path,
		args: &[&str],
		stdin: Option<Arc<Vec<u8>>>,
		limits: Limits,
	) -> IsoResult<Output> {
		let mut tries = 0;
		loop {
			let result = run_command(git_command(program, cwd, args), stdin.clone(), limits);
			match result {
				Err(err) if err.to_string().contains("os error 26") && tries < 100 => {
					tries += 1;
					thread::sleep(Duration::from_millis(10));
				},
				result => return result,
			}
		}
	}
}
