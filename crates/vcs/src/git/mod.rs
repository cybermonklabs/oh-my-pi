//! Git backend: gitoxide-powered repository operations.
//!
//! Git subprocesses are reserved for credential-bound network transfers,
//! reftable repositories, whole-worktree status/untracked walks whose resource
//! failures must stay outside the driving process, and commit signing, which
//! must use the user's configured Git signing program.
//!
//! Repository discovery is a pure filesystem walk (no subprocess, no gix open):
//! it mirrors the battle-tested TypeScript walk it replaces — `.git` pointer
//! files, `commondir` indirection, reftable detection — and is cheap enough for
//! synchronous render paths.

mod cli;
mod diff;
mod filter;
mod mutate;
mod open;
mod passive;
mod patch;
mod read;
use std::{
	ffi::OsString,
	path::{Path, PathBuf},
	sync::OnceLock,
	time::Duration,
};

pub use cli::{COMMAND_TIMEOUT, NETWORK_TIMEOUT, OUTPUT_LIMIT_BYTES, SYNC_TIMEOUT, clone};
pub use mutate::detach_git_dir;
pub use patch::{join_patches, validate_hunk_selections};

use crate::{
	error::{Error, Result},
	types::{GitRepoInfo, LinkedWorktree},
};

/// An opened git repository.
///
/// Construction is filesystem-only; the gitoxide handle is opened lazily on
/// first object/index access and shared across threads.
pub struct GitRepo {
	info:           GitRepoInfo,
	/// Deadline of the git a read through this handle runs, where the read
	/// asks git (reftable refs, and the reads with no in-process path).
	/// [`SYNC_TIMEOUT`] unless [`GitRepo::with_read_timeout`] sets another.
	read_timeout:   Duration,
	/// Lazily opened gitoxide repository. `None` until an operation needs
	/// object database, index, or config access. On a reftable repository it
	/// serves objects and the index only ([`GitRepo::gix_objects`]); refs
	/// route through the CLI.
	pub(crate) gix: OnceLock<gix::ThreadSafeRepository>,
}

impl std::fmt::Debug for GitRepo {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("GitRepo")
			.field("info", &self.info)
			.finish_non_exhaustive()
	}
}

impl GitRepo {
	/// Discover the repository containing `dir` by walking toward the root.
	///
	/// A `.git` entry only counts when its resolved git dir contains `HEAD`;
	/// unpopulated `.git` directories are skipped, as `git rev-parse` does.
	/// Returns `Ok(None)` when `dir` is outside any git repository, or when a
	/// `.git` pointer file is unreadable due to permissions (matching the
	/// historical wrapper, which treated that as "not a repo" rather than an
	/// error).
	pub fn discover(dir: &Path) -> Result<Option<Self>> {
		let Some(info) = discover_info(dir)? else {
			return Ok(None);
		};
		Ok(Some(Self::opened(info)))
	}

	/// Like [`GitRepo::discover`], but a git directory the walk reaches — a
	/// bare repository, or a checkout's `.git` directory — is the repository
	/// itself, as git discovers it, rather than a step toward an enclosing
	/// checkout. Such a repository has no work tree
	/// ([`GitRepo::has_worktree`]); callers use it only for operations that
	/// need none, such as [`GitRepo::worktree_add`].
	pub fn discover_with_git_dirs(dir: &Path) -> Result<Option<Self>> {
		let Some(info) = discover_info_with(dir, true)? else {
			return Ok(None);
		};
		Ok(Some(Self::opened(info)))
	}

	const fn opened(info: GitRepoInfo) -> Self {
		Self { info, read_timeout: SYNC_TIMEOUT, gix: OnceLock::new() }
	}

	/// This handle with `timeout` as the deadline of the git its reads run.
	///
	/// A handle starts with [`SYNC_TIMEOUT`], for render paths: a git that
	/// stalls makes the read fail soon, and the display shows less instead of
	/// waiting. A caller that the user waits on for a command (a commit, a
	/// publish of selected changes, a diff or a review) passes
	/// [`COMMAND_TIMEOUT`]: git can need more than a few seconds for a read on
	/// a loaded host, and a read that gives up fails the command, or gives it
	/// a wrong answer.
	#[must_use]
	pub const fn with_read_timeout(mut self, timeout: Duration) -> Self {
		self.read_timeout = timeout;
		self
	}

	/// The deadline of the git this handle's reads run; see
	/// [`GitRepo::with_read_timeout`].
	pub const fn read_timeout(&self) -> Duration {
		self.read_timeout
	}

	/// Whether the repository has a work tree here: false when discovery
	/// stopped at a git directory ([`GitRepo::discover_with_git_dirs`]).
	pub fn has_worktree(&self) -> bool {
		self.info.repo_root != self.info.git_dir
	}

	/// Like [`GitRepo::discover`], but errors with [`Error::NotARepository`]
	/// when `dir` is outside any repository.
	pub fn require(dir: &Path) -> Result<Self> {
		Self::discover(dir)?.ok_or_else(|| Error::NotARepository { path: dir.to_owned() })
	}

	/// Resolved repository metadata.
	pub const fn info(&self) -> &GitRepoInfo {
		&self.info
	}

	/// Checkout root (may be a linked worktree root).
	pub fn root(&self) -> &Path {
		&self.info.repo_root
	}

	/// Primary checkout root, or the shared common dir for bare-repo worktrees.
	pub fn primary_root(&self) -> PathBuf {
		if self
			.info
			.common_dir
			.file_name()
			.is_some_and(|name| name == ".git")
		{
			return self
				.info
				.common_dir
				.parent()
				.unwrap_or(&self.info.common_dir)
				.to_owned();
		}
		// A common dir that is not literally `.git` is a relocated git dir —
		// a submodule's internal store (`<super>/.git/modules/<name>`) or a
		// `--separate-git-dir` checkout — whether reached directly or through
		// one of its linked worktrees. Prefer its explicit `core.worktree`
		// pointer, the indirection git itself follows. `--separate-git-dir`
		// alone (with no further override) writes no `core.worktree`, so a
		// direct access has no way to recover its own checkout path from the
		// common dir's config, and neither does a linked worktree of it —
		// both resolve to the common dir path itself, matching what `git
		// worktree list` itself reports for that checkout, so they still
		// agree. Bare repositories carry no `core.worktree` either, so their
		// worktrees keep collapsing on the shared common dir the same way.
		if let Some(worktree) = configured_worktree(&self.info.common_dir) {
			return worktree;
		}
		self.info.common_dir.clone()
	}

	/// Linked-worktree metadata, or `None` for the primary checkout.
	pub fn linked_worktree(&self) -> Option<LinkedWorktree> {
		if !self.is_linked_worktree() {
			return None;
		}
		Some(LinkedWorktree {
			root:         self.info.repo_root.clone(),
			primary_root: self.primary_root(),
		})
	}

	/// Whether this checkout is a linked worktree sharing a primary repo's
	/// metadata through a `commondir` pointer file.
	pub fn is_linked_worktree(&self) -> bool {
		self.info.git_dir != self.info.common_dir && self.info.git_dir.join("commondir").is_file()
	}

	/// Whether refs live in the reftable format. Operations on such repos fall
	/// back to the git CLI for ref access.
	pub const fn is_reftable(&self) -> bool {
		self.info.is_reftable
	}

	/// Path of `dir` relative to the checkout root with a trailing slash —
	/// `git rev-parse --show-prefix` equivalent. Empty for the root itself;
	/// `None` when `dir` is outside the checkout.
	pub fn prefix_of(&self, dir: &Path) -> Option<String> {
		relative_prefix(&self.info.repo_root, dir)
	}
}

/// Pin the worktree index mtime to reproduce same-tick snapshot races in tests.
#[cfg(test)]
pub(crate) fn pin_index_mtime(repo: &GitRepo) {
	let pinned = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
	std::fs::File::options()
		.write(true)
		.open(repo.info().git_dir.join("index"))
		.expect("open index")
		.set_modified(pinned)
		.expect("pin index mtime");
}

/// `path` with every symbolic link resolved, in a spelling the git binary
/// opens where there is one that names the same file.
///
/// [`std::fs::canonicalize`] on Windows answers in the verbatim `\\?\C:\…`
/// (or `\\?\UNC\server\share\…`) form, which Git for Windows cannot open
/// ("could not create work tree dir '\\?\C:\…': Invalid argument"). A
/// resolved path is the root discovery answers, and the paths a worktree add
/// writes for git to open later are made from it, so the verbatim prefix of a
/// disk or UNC path is removed again here, but only where the plain spelling
/// names the same file ([`plain_spelling_git_can_open`]). Every other prefix,
/// and every other platform, keeps `canonicalize`'s own answer.
pub(crate) fn real_path(path: &Path) -> std::io::Result<PathBuf> {
	#[cfg(windows)]
	{
		std::fs::canonicalize(path).map(|real| plain_spelling_git_can_open(&real).unwrap_or(real))
	}
	#[cfg(not(windows))]
	{
		std::fs::canonicalize(path)
	}
}

/// `path`'s plain spelling where that spelling names the same file, and
/// `None` where it names another file or Win32 cannot carry it.
///
/// Windows opens a verbatim `\\?\…` path exactly as written and a plain one
/// through Win32 normalization, which drops a trailing dot or space from a
/// component and sends a reserved device name to the device: the directory
/// `\\?\C:\x\checkout.` is opened by `C:\x\checkout.` as its sibling
/// `checkout`. The plain spelling is answered only when no component is read
/// as another name ([`win32_rewrites_a_component`]), when it is within
/// [`PLAIN_LIMIT`], and when both spellings reach one file. That last proof
/// is read on the deepest ancestor that is there, because a clone target and
/// a worktree destination are named before they exist; the names below that
/// ancestor are the ones the lexical rule has already read.
#[cfg(windows)]
fn plain_spelling_git_can_open(path: &Path) -> Option<PathBuf> {
	use std::os::windows::ffi::OsStrExt;

	let plain = without_verbatim_prefix(path)?;
	if plain.as_os_str().encode_wide().count() > PLAIN_LIMIT || win32_rewrites_a_component(path) {
		return None;
	}
	let (mut verbatim_so_far, mut plain_so_far) = (path.to_path_buf(), plain.clone());
	loop {
		if let Ok(verbatim_names) = std::fs::canonicalize(&verbatim_so_far) {
			return std::fs::canonicalize(&plain_so_far)
				.is_ok_and(|plain_names| plain_names == verbatim_names)
				.then_some(plain);
		}
		if !(verbatim_so_far.pop() && plain_so_far.pop()) {
			return None;
		}
	}
}

/// Longest path, in UTF-16 units, that a Win32 call opens without the
/// verbatim prefix: `MAX_PATH` is 260 and counts the terminating null, so
/// 259 units are carried and 260 are not. This bounds a path given to git to
/// open: a clone target or a worktree registration line.
#[cfg(windows)]
const PLAIN_LIMIT: usize = 259;

/// Whether a component of `real` keeps its plain spelling from git: Win32
/// normalization reads it as another name, or git cannot open it.
///
/// - A component that holds a `/`: a verbatim path keeps it in the name, which
///   no directory can have, and Win32 reads it as a separator, so the plain
///   spelling of `\\?\C:\x\./clone` is `C:\x\clone` and that of
///   `\\?\C:\x\sub/../y` is `C:\x\y`.
/// - A component that ends in a dot or a space: Win32 drops it from the last
///   component and a single dot from one above it, and Git for Windows refuses
///   such a component (`is_valid_win32_path`). `.` and `..` end in a dot.
/// - A reserved device name, read up to the first dot or colon less its
///   trailing ASCII spaces ([`device_stem`]): CON, PRN, AUX, NUL, CONIN$,
///   CONOUT$, COM1 to COM9 and LPT0 to LPT9 in every component, since Git for
///   Windows cannot open a path through a directory of that name (it reads any
///   digit after LPT and 1 to 9 after COM, `is_valid_win32_path`); and, in the
///   last component alone, COM¹, COM², COM³, LPT¹, LPT² and LPT³, which Windows
///   10 reads as the devices COM1 to LPT3 (Naming Files, Paths, and
///   Namespaces). Windows 11 reads most of them as ordinary names; the rule
///   holds for every supported version, so a clone or a worktree never goes to
///   a device on Windows 10.
/// - A component that is not Unicode text: git reads a path as UTF-8.
#[cfg(windows)]
fn win32_rewrites_a_component(real: &Path) -> bool {
	let mut parts = real.components().skip(1).peekable();
	while let Some(part) = parts.next() {
		if win32_rewrites_name(part.as_os_str(), parts.peek().is_none()) {
			return true;
		}
	}
	false
}

/// Whether Win32 normalization or Git for Windows reads the one component
/// `name` as another name: [`win32_rewrites_a_component`]'s rule for one
/// component, `last` where it ends the path.
#[cfg(windows)]
fn win32_rewrites_name(name: &std::ffi::OsStr, last: bool) -> bool {
	const DEVICES: [&str; 25] = [
		"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "COM1", "COM2", "COM3", "COM4", "COM5",
		"COM6", "COM7", "COM8", "COM9", "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6",
		"LPT7", "LPT8", "LPT9",
	];
	const LAST_COMPONENT_DEVICES: [&str; 6] = ["COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³"];
	let Some(name) = name.to_str() else {
		return true;
	};
	if name.contains('/') || name.ends_with('.') || name.ends_with(' ') {
		return true;
	}
	let stem = device_stem(name);
	let reserved = |names: &[&str]| names.iter().any(|device| stem.eq_ignore_ascii_case(device));
	reserved(&DEVICES) || (last && reserved(&LAST_COMPONENT_DEVICES))
}

/// The part of the component `name` that Win32 reads a device name from: up
/// to the first dot or colon, less the trailing ASCII spaces.
#[cfg(windows)]
fn device_stem(name: &str) -> &str {
	name
		.split(['.', ':'])
		.next()
		.unwrap_or_default()
		.trim_end_matches(' ')
}

/// `real` without its verbatim prefix (a disk or UNC path only), or `None`
/// where there is no such spelling to try.
#[cfg(windows)]
fn without_verbatim_prefix(real: &Path) -> Option<PathBuf> {
	use std::path::{Component, Prefix};

	let Some(Component::Prefix(prefix)) = real.components().next() else {
		return None;
	};
	let head = match prefix.kind() {
		Prefix::VerbatimDisk(letter) => OsString::from(format!("{}:\\", char::from(letter))),
		Prefix::VerbatimUNC(server, share) => {
			let mut plain = OsString::from(r"\\");
			plain.push(server);
			plain.push("\\");
			plain.push(share);
			plain
		},
		_ => return None,
	};
	let mut plain = PathBuf::from(head);
	plain.extend(
		real
			.components()
			.skip(1)
			.filter(|part| !matches!(part, Component::RootDir)),
	);
	Some(plain)
}

/// `path` as the git binary reads it: an argument of its own (a clone
/// target), or a line git opens later (a worktree's `gitdir:` pointer or
/// registration).
///
/// On Windows a verbatim `\\?\…` path, which git cannot open, is written in
/// the plain spelling that names the same file
/// ([`plain_spelling_git_can_open`]), the rule [`real_path`] follows, held
/// here too because a clone target and a worktree destination reach git as
/// text of their own, without passing through discovery. A verbatim path
/// with no such spelling, a device name at its end among them, is refused by
/// name rather than written as one that opens another file or a device.
/// Separators are the forward slashes git writes itself. Elsewhere the path
/// is given as it is.
#[cfg_attr(
	not(windows),
	allow(
		clippy::unnecessary_wraps,
		reason = "the Result carries the Windows refusal; one signature serves every platform"
	)
)]
#[cfg_attr(
	windows,
	allow(
		clippy::unnecessary_debug_formatting,
		reason = "Debug writes an unpaired surrogate as an escape; Display would write U+FFFD, \
		          which names another path"
	)
)]
pub(crate) fn git_path(operation: &'static str, path: &Path) -> Result<OsString> {
	#[cfg(windows)]
	{
		let Some(text) = path.to_str() else {
			return Err(Error::backend(
				operation,
				format!(
					"{path:?} is not Unicode text, and git reads a path as UTF-8, so this path cannot \
					 be given to git"
				),
			));
		};
		if !(text.starts_with(r"\\?\") || text.starts_with(r"\\.\")) {
			return Ok(OsString::from(text.replace('\\', "/")));
		}
		plain_spelling_git_can_open(path)
			.and_then(|plain| {
				plain
					.to_str()
					.map(|plain| OsString::from(plain.replace('\\', "/")))
			})
			.ok_or_else(|| {
				Error::backend(
					operation,
					format!(
						"{text} has no spelling git can open: a plain one would name another file or a \
						 device, or is past the length Win32 carries, so this path cannot be given to \
						 git"
					),
				)
			})
	}
	#[cfg(not(windows))]
	{
		let _ = operation;
		Ok(path.as_os_str().to_owned())
	}
}

/// Discover repository metadata for `dir` without opening gitoxide.
///
/// The walk goes up `dir`'s real path, as git does: a shell reports the
/// directory it reached through a symbolic link (`$PWD`), whose parents as
/// spelled may lie outside the checkout the link leads into, or in another
/// one. The repository found comes back as spelled only when the spelled
/// walk reaches the same checkout root. The real path, and the root found up
/// it, are answered in a spelling the git binary opens where one names the
/// same file ([`real_path`]).
pub fn discover_info(dir: &Path) -> Result<Option<GitRepoInfo>> {
	discover_info_with(dir, false)
}

/// [`discover_info`], also stopping at a git directory when `git_dirs` is set.
fn discover_info_with(dir: &Path, git_dirs: bool) -> Result<Option<GitRepoInfo>> {
	let spelled = std::path::absolute(dir)?;
	let real = match real_path(&spelled) {
		Ok(real) if real != spelled => real,
		// A verbatim start past the plain limit is its own real path, and the
		// walk up it answers the root in that spelling.
		_ => return Ok(walk_up(spelled, git_dirs)?.map(|found| openable(found, git_dirs))),
	};
	let Some(found) = walk_up(real, git_dirs)? else {
		return Ok(None);
	};
	let found = openable(found, git_dirs);
	if let Ok(Some(as_spelled)) = walk_up(spelled, git_dirs)
		&& real_path(&as_spelled.repo_root).is_ok_and(|root| root == found.repo_root)
	{
		return Ok(Some(openable(as_spelled, git_dirs)));
	}
	Ok(Some(found))
}

/// `found`, from the walk up a real path, in the spelling the git binary
/// opens.
///
/// [`real_path`] keeps `canonicalize`'s verbatim answer for a start past
/// [`PLAIN_LIMIT`], and the walk up from it answers the checkout root in that
/// spelling, also where the root, nearer the drive, has a plain one. On
/// Windows the walk is made again from the root's plain spelling
/// ([`plain_spelling_git_can_open`]) and answered where it reaches that same
/// root. A root with no plain spelling, and every root elsewhere, is
/// answered as found.
#[cfg_attr(
	not(windows),
	allow(
		clippy::missing_const_for_fn,
		reason = "the Windows walk is not const; one signature serves every platform"
	)
)]
fn openable(found: GitRepoInfo, git_dirs: bool) -> GitRepoInfo {
	#[cfg(windows)]
	if let Some(plain) = plain_spelling_git_can_open(&found.repo_root)
		&& let Ok(Some(info)) = walk_up(plain.clone(), git_dirs)
		&& info.repo_root == plain
	{
		return info;
	}
	#[cfg(not(windows))]
	let _ = git_dirs;
	found
}

/// The repository holding `current` (an absolute path), up its parents as
/// spelled. With `git_dirs`, a git directory on the way (git's
/// `is_git_directory`) is the repository, with no work tree.
fn walk_up(mut current: PathBuf, git_dirs: bool) -> Result<Option<GitRepoInfo>> {
	let info = |repo_root: PathBuf, git_entry_path: PathBuf, git_dir: PathBuf| {
		let common_dir = resolve_common_dir(&git_dir);
		let is_reftable = read_optional(&common_dir.join("config"))
			.is_some_and(|config| config_has_reftable(&config));
		GitRepoInfo {
			repo_root,
			git_entry_path,
			head_path: git_dir.join("HEAD"),
			git_dir,
			common_dir,
			is_reftable,
		}
	};
	loop {
		let git_entry_path = current.join(".git");
		// Historically a marker (or its HEAD) that cannot be inspected is
		// skipped. Only errors *reading a gitfile* affect the whole walk.
		match git_dir_at(&git_entry_path, |p| Ok(std::fs::metadata(p).ok()), |_| Ok(())) {
			Ok(Some(git_dir)) => return Ok(Some(info(current, git_entry_path, git_dir))),
			Ok(None) => {},
			Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => return Ok(None),
			Err(err) => return Err(err.into()),
		}
		if git_dirs && is_git_directory(&current) {
			return Ok(Some(info(current.clone(), current.clone(), current)));
		}
		if !current.pop() {
			return Ok(None);
		}
	}
}

/// Probe just `dir` for a worktree root, without climbing its ancestors,
/// reading the index or opening a repository. Linked worktrees return the
/// shared metadata directory containing `info/exclude`.
pub fn worktree_common_dir_at(
	dir: &Path,
	guard_read: impl Fn(&Path) -> std::io::Result<()>,
) -> std::io::Result<Option<PathBuf>> {
	let Some(git_dir) = git_dir_at(&dir.join(".git"), metadata_at, &guard_read)? else {
		return Ok(None);
	};
	guard_read(&git_dir.join("commondir"))?;
	Ok(Some(resolve_common_dir(&git_dir)))
}

/// Whether `dir` is itself a git directory, as git's `is_git_directory`
/// decides: a `HEAD` file plus `objects` and `refs` directories in its common
/// dir (itself, unless it is a linked worktree's admin directory).
fn is_git_directory(dir: &Path) -> bool {
	if !dir.join("HEAD").is_file() {
		return false;
	}
	let common = resolve_common_dir(dir);
	common.join("objects").is_dir() && common.join("refs").is_dir()
}

fn metadata_at(path: &Path) -> std::io::Result<Option<std::fs::Metadata>> {
	match std::fs::metadata(path) {
		Ok(meta) => Ok(Some(meta)),
		Err(err)
			if matches!(
				err.kind(),
				std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
			) =>
		{
			Ok(None)
		},
		Err(err) => Err(err),
	}
}

/// Resolve a directory or gitfile marker. An empty `.git` is not a
/// repository; a fresh checkout with an unborn HEAD is.
fn git_dir_at(
	git_entry: &Path,
	metadata: impl Fn(&Path) -> std::io::Result<Option<std::fs::Metadata>>,
	guard_read: impl Fn(&Path) -> std::io::Result<()>,
) -> std::io::Result<Option<PathBuf>> {
	let Some(meta) = metadata(git_entry)? else {
		return Ok(None);
	};
	let git_dir = if meta.is_dir() {
		git_entry.to_owned()
	} else if meta.is_file() {
		guard_read(git_entry)?;
		let content = std::fs::read_to_string(git_entry)?;
		let Some(target) = parse_gitdir_pointer(&content) else {
			return Ok(None);
		};
		normalize_path(&git_entry.with_file_name(target))
	} else {
		return Ok(None);
	};
	Ok(metadata(&git_dir.join("HEAD"))?
		.is_some_and(|m| m.is_file())
		.then_some(git_dir))
}

/// Parse the `gitdir: <path>` pointer written into linked-worktree `.git`
/// files.
fn parse_gitdir_pointer(content: &str) -> Option<&str> {
	let rest = content.trim().strip_prefix("gitdir:")?;
	let target = rest.trim();
	(!target.is_empty()).then_some(target)
}

fn resolve_common_dir(git_dir: &Path) -> PathBuf {
	match read_optional(&git_dir.join("commondir")) {
		Some(content) => {
			let relative = content.trim();
			if relative.is_empty() {
				git_dir.to_owned()
			} else {
				normalize_path(&git_dir.join(relative))
			}
		},
		None => git_dir.to_owned(),
	}
}

fn read_optional(path: &Path) -> Option<String> {
	std::fs::read_to_string(path).ok()
}

/// Resolve a git dir's explicit `core.worktree` override to an absolute
/// path — the mechanism `git submodule` and `git init --separate-git-dir`
/// both use to point a git dir at a work tree that is not its own parent
/// directory. `None` when unset, the ordinary case. Read textually: the
/// discovery paths this serves must stay gix-free.
fn configured_worktree(git_dir: &Path) -> Option<PathBuf> {
	let content = read_optional(&git_dir.join("config"))?;
	let worktree = parse_core_worktree(&content)?;
	let path = Path::new(&worktree);
	if path.is_absolute() {
		Some(normalize_path(path))
	} else {
		Some(normalize_path(&git_dir.join(path)))
	}
}

/// Parse `core.worktree` out of git-config text. Sections and keys compare
/// case-insensitively; subsections (`[core "x"]`) never match; git's
/// backslash escapes decode regardless of whether the value is quoted, and
/// an unquoted `#`/`;` starts a trailing comment. A leading UTF-8 BOM is
/// skipped, as git does. Scans the whole file and keeps the last assignment
/// seen — git's own precedence for a repeated scalar key — rather than
/// stopping at the first match.
fn parse_core_worktree(content: &str) -> Option<String> {
	let content = content.strip_prefix('\u{feff}').unwrap_or(content);
	let mut in_core = false;
	let mut worktree = None;
	let mut lines = content.lines();
	while let Some(raw) = lines.next() {
		let line = raw.trim();
		if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
			continue;
		}
		if let Some(rest) = line.strip_prefix('[') {
			in_core = match rest.split_once(']') {
				Some((name, trailer)) => {
					let trailer = trailer.trim_start();
					(trailer.is_empty() || trailer.starts_with('#') || trailer.starts_with(';'))
						&& name.trim().eq_ignore_ascii_case("core")
				},
				None => false,
			};
		}
		if !in_core {
			continue;
		}
		let Some((key, value)) = line.split_once('=') else {
			continue;
		};
		if !key.trim().eq_ignore_ascii_case("worktree") {
			continue;
		}
		let value = decode_config_value(value.trim(), &mut lines);
		worktree = if value.is_empty() { None } else { Some(value) };
	}
	worktree
}

/// Decode a `core.worktree` value per git's config value grammar: a double
/// quote toggles a verbatim region that may contain leading/trailing
/// whitespace and `#`/`;` literally, and — inside or outside quotes — a
/// backslash escapes the following character: `\"` and `\\` for the quote
/// and backslash themselves, `\n`/`\t`/`\b` for the named control
/// characters. Any other `\x` keeps `x`; git itself rejects such a file as
/// a bad config line, so no value git accepts depends on it. Git 2.43
/// writes a submodule's `core.worktree` unquoted with the quote character
/// backslash-escaped (`worktree = ../../../sub\"quote`) whenever the path
/// only needs that one escape, so escape decoding cannot be gated on the
/// value being quoted. A backslash ending a line continues the value on the
/// next line of `continuation`, which is consumed so the caller does not
/// parse it as a line of its own. An unescaped `#`/`;` outside quotes
/// starts a trailing comment; unquoted trailing whitespace before it (or
/// before end of value) is trimmed, same as git, while whitespace inside
/// quotes is kept.
fn decode_config_value<'a>(
	value: &'a str,
	continuation: &mut impl Iterator<Item = &'a str>,
) -> String {
	let mut out = String::with_capacity(value.len());
	let mut chars = value.chars();
	let mut quoted = false;
	let mut trim_from: Option<usize> = None;
	while let Some(ch) = chars.next() {
		match ch {
			'"' => {
				quoted = !quoted;
				trim_from = None;
			},
			'\\' => {
				trim_from = None;
				match chars.next() {
					Some('n') => out.push('\n'),
					Some('t') => out.push('\t'),
					Some('b') => out.push('\u{8}'),
					Some(escaped) => out.push(escaped),
					None => match continuation.next() {
						Some(next) => chars = next.chars(),
						None => break,
					},
				}
			},
			'#' | ';' if !quoted => break,
			ch if !quoted && ch.is_whitespace() => {
				trim_from.get_or_insert(out.len());
				out.push(ch);
			},
			ch => {
				trim_from = None;
				out.push(ch);
			},
		}
	}
	if let Some(index) = trim_from {
		out.truncate(index);
	}
	out
}

/// Lexically normalize `.`/`..` segments without touching the filesystem, so
/// relative `gitdir`/`commondir` pointers resolve the same way git does.
pub(crate) fn normalize_path(path: &Path) -> PathBuf {
	let mut out = PathBuf::new();
	for component in path.components() {
		match component {
			std::path::Component::CurDir => {},
			std::path::Component::ParentDir => {
				if !out.pop() {
					out.push(component);
				}
			},
			other => out.push(other),
		}
	}
	out
}
/// Return `dir` relative to `root` with a trailing slash.
pub(crate) fn relative_prefix(root: &Path, dir: &Path) -> Option<String> {
	let absolute = std::path::absolute(dir).ok()?;
	let relative = absolute.strip_prefix(root).ok()?;
	if relative.is_empty() {
		return Some(String::new());
	}
	let mut prefix = relative
		.to_string_lossy()
		.replace(std::path::MAIN_SEPARATOR, "/");
	prefix.push('/');
	Some(prefix)
}

/// Whether a git config file selects the reftable ref storage.
///
/// Minimal INI scan of `[extensions] refstorage`, honoring quoted values and
/// `;`/`#` comments outside quotes — enough to classify a repo without a full
/// config parser (reftable repos never reach gitoxide, so its parser is not
/// available for them by construction).
fn config_has_reftable(content: &str) -> bool {
	let mut in_extensions = false;
	for line in content.lines() {
		let line = strip_config_comment(line);
		let line = line.trim();
		if let Some(section) = line.strip_circumfix('[', ']') {
			in_extensions = section.trim().eq_ignore_ascii_case("extensions");
			continue;
		}
		if !in_extensions {
			continue;
		}
		let Some((key, value)) = line.split_once('=') else {
			continue;
		};
		if !key.trim().eq_ignore_ascii_case("refstorage") {
			continue;
		}
		let mut value = value.trim();
		if let Some(inner) = value.strip_circumfix('"', '"') {
			value = inner.trim();
		}
		let value = value.to_ascii_lowercase();
		if value == "reftable" || value.starts_with("reftable:") {
			return true;
		}
	}
	false
}

/// Truncate a config line at the first `;`/`#` outside double quotes.
fn strip_config_comment(line: &str) -> &str {
	let mut in_quotes = false;
	for (index, ch) in line.char_indices() {
		match ch {
			'"' => in_quotes = !in_quotes,
			';' | '#' if !in_quotes => return &line[..index],
			_ => {},
		}
	}
	line
}

#[cfg(test)]
mod tests {
	use std::{fs, process::Command};

	use super::*;

	fn run_git(root: &Path, args: &[&str]) {
		let output = Command::new("git")
			.current_dir(root)
			.args(args)
			.output()
			.unwrap();
		assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	}

	/// A clone target and a worktree destination reach git as text of their
	/// own. An ordinary verbatim path has a plain spelling that opens the
	/// same directory and is written in it, with forward slashes; a path that
	/// is already plain is written as it is.
	#[cfg(windows)]
	#[test]
	fn git_path_writes_an_ordinary_verbatim_path_in_its_plain_spelling() {
		let temp = tempfile::tempdir().unwrap();
		let verbatim = fs::canonicalize(temp.path()).unwrap();
		assert!(verbatim.to_string_lossy().starts_with(r"\\?\"), "{}", verbatim.display());
		for leaf in ["there", "missing", "COM\u{b9}-backup", "COM0"] {
			if leaf == "there" {
				fs::create_dir(verbatim.join(leaf)).unwrap();
			}
			let text = git_path("git clone", &verbatim.join(leaf)).unwrap();
			let text = text.to_str().unwrap();
			assert!(!text.contains('?') && !text.contains('\\'), "{leaf}: {text}");
			assert!(text.ends_with(&format!("/{leaf}")), "{leaf}: {text}");
			assert_eq!(
				fs::canonicalize(text).unwrap_or_default(),
				fs::canonicalize(verbatim.join(leaf)).unwrap_or_default(),
				"{leaf}: the plain spelling names another file"
			);
		}
		let plain = temp.path().join("plain");
		let text = git_path("git clone", &plain).unwrap();
		assert_eq!(text.to_str().unwrap(), plain.to_str().unwrap().replace('\\', "/"));
	}

	/// A verbatim path whose plain spelling Win32 reads as another name, or
	/// git as a device, is refused by name, wherever the name sits, and
	/// nothing is made: a device at the end (`COM¹`, `lpt²`, `NUL`, `LPT0`,
	/// each with or without an extension, a trailing dot or a space, or a
	/// colon), a device or a trailing dot or space in any component, and a
	/// component holding a `/`, which a verbatim path keeps in the name and
	/// Win32 reads as a separator. The control in the same directory is
	/// written for git.
	#[cfg(windows)]
	#[test]
	fn git_path_refuses_a_verbatim_path_whose_plain_spelling_names_another_file() {
		let temp = tempfile::tempdir().unwrap();
		let verbatim = fs::canonicalize(temp.path()).unwrap();
		git_path("git clone", &verbatim.join("ordinary")).expect("control: an ordinary name");
		let mut written = Vec::new();
		for name in [
			"COM\u{b9}",
			"com\u{b2}",
			"LPT\u{b3}",
			"lpt\u{b2}.txt",
			"COM\u{b9}.",
			"LPT\u{b9} ",
			"COM\u{b3} .txt",
			"NUL",
			"nul.txt",
			"NUL:",
			"COM1",
			"LPT0",
			"lpt0.txt",
			"CONIN$",
			"dotted.",
			"spaced ",
		] {
			for operation in ["git clone", "git worktree add"] {
				match git_path(operation, &verbatim.join(name)) {
					Ok(text) => written.push(format!("{operation} {name}: {}", text.to_string_lossy())),
					Err(err) => assert!(
						err.to_string().contains("cannot be given to git"),
						"{name}: the refusal must name the reason: {err}"
					),
				}
			}
			assert!(!verbatim.join(name).exists(), "{name} was made on the way");
		}
		let mut deeper = vec![
			verbatim.join("dotted.").join("leaf"),
			verbatim.join("NUL").join("leaf"),
			verbatim.join("LPT0").join("leaf"),
		];
		// `join` would resolve the `/`, `.` and `..` of a component it adds
		// to a verbatim path, so these are written as a caller writes them.
		for component in ["./leaf", "sub/../leaf", "sub/leaf"] {
			let mut path = verbatim.as_os_str().to_owned();
			path.push(r"\");
			path.push(component);
			deeper.push(PathBuf::from(path));
		}
		for path in deeper {
			if let Ok(text) = git_path("git clone", &path) {
				written.push(format!("{}: {}", path.display(), text.to_string_lossy()));
			}
		}
		assert!(written.is_empty(), "paths whose plain spelling names another file: {written:#?}");
	}

	#[test]
	fn reftable_detection_honors_quotes_and_comments() {
		assert!(config_has_reftable("[extensions]\n\trefStorage = reftable\n"));
		assert!(config_has_reftable("[extensions]\nrefstorage = \"reftable\" ; comment\n"));
		assert!(!config_has_reftable("[extensions]\nrefstorage = files\n"));
		assert!(!config_has_reftable("[core]\nrefstorage = reftable\n"));
		assert!(!config_has_reftable("[extensions]\n# refstorage = reftable\n"));
	}

	#[test]
	fn gitdir_pointer_parsing() {
		assert_eq!(
			parse_gitdir_pointer("gitdir: /a/b/.git/worktrees/x\n"),
			Some("/a/b/.git/worktrees/x")
		);
		assert_eq!(parse_gitdir_pointer("gitdir:../relative"), Some("../relative"));
		assert_eq!(parse_gitdir_pointer("not a pointer"), None);
		assert_eq!(parse_gitdir_pointer("gitdir:   "), None);
	}

	#[test]
	fn discovery_ignores_an_empty_dot_git_directory() {
		let temp = tempfile::tempdir().unwrap();
		let fence = temp.path().join("fence");
		fs::create_dir_all(fence.join(".git")).unwrap();
		let project = fence.join("project");
		fs::create_dir_all(&project).unwrap();

		// `git rev-parse` walks past a `.git` directory without `HEAD`; with no
		// repository above the temp dir, discovery must come up empty instead of
		// adopting the fence and failing later on the missing `HEAD`.
		let found = discover_info(&project).unwrap();
		assert!(found.is_none(), "unpopulated `.git` reported as a repository: {found:?}");
	}

	#[test]
	fn discovery_walks_past_an_empty_dot_git_to_the_enclosing_repository() {
		let temp = tempfile::tempdir().unwrap();
		run_git(temp.path(), &["init", "-q", "-b", "main"]);
		let fence = temp.path().join("fence");
		fs::create_dir_all(fence.join(".git")).unwrap();
		let project = fence.join("project");
		fs::create_dir_all(&project).unwrap();

		let info = discover_info(&project)
			.unwrap()
			.expect("enclosing repository");
		assert_eq!(info.repo_root, std::path::absolute(temp.path()).unwrap());
		assert_eq!(info.git_dir, info.repo_root.join(".git"));
	}

	#[cfg(unix)]
	#[test]
	fn discovery_walks_past_a_cyclic_marker_but_exact_probes_are_inconclusive() {
		let temp = tempfile::tempdir().unwrap();
		fs::create_dir(temp.path().join(".git")).unwrap();
		fs::write(temp.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
		let nested = temp.path().join("nested");
		fs::create_dir(&nested).unwrap();
		std::os::unix::fs::symlink(".git", nested.join(".git")).unwrap();

		assert!(worktree_common_dir_at(&nested, |_| Ok(())).is_err());
		let info = discover_info(&nested).unwrap().expect("enclosing checkout");
		assert_eq!(info.repo_root, std::path::absolute(temp.path()).unwrap());
	}

	#[test]
	fn discovery_ignores_a_gitfile_whose_target_has_no_head() {
		let temp = tempfile::tempdir().unwrap();
		let fence = temp.path().join("fence");
		let project = fence.join("project");
		fs::create_dir_all(&project).unwrap();
		fs::create_dir_all(fence.join("store")).unwrap();
		fs::write(fence.join(".git"), "gitdir: store\n").unwrap();

		let found = discover_info(&project).unwrap();
		assert!(
			found.is_none(),
			"gitfile to an unpopulated directory reported as a repository: {found:?}"
		);
	}

	#[test]
	fn discovery_accepts_a_fresh_repository_with_an_unborn_head() {
		let temp = tempfile::tempdir().unwrap();
		run_git(temp.path(), &["init", "-q", "-b", "main"]);
		let nested = temp.path().join("src");
		fs::create_dir_all(&nested).unwrap();

		let info = discover_info(&nested).unwrap().expect("primary checkout");
		let root = std::path::absolute(temp.path()).unwrap();
		assert_eq!(info.repo_root, root);
		assert_eq!(info.git_dir, root.join(".git"));
		assert_eq!(info.common_dir, info.git_dir);
		assert!(info.head_path.is_file());
		assert!(
			!GitRepo::discover(&nested)
				.unwrap()
				.unwrap()
				.is_linked_worktree()
		);
	}

	#[cfg(unix)]
	#[test]
	fn discovery_follows_a_symlink_into_a_checkouts_subdirectory() {
		let temp = tempfile::tempdir().unwrap();
		let repo = temp.path().join("monorepo");
		fs::create_dir_all(repo.join("projects/app")).unwrap();
		run_git(&repo, &["init", "-q", "-b", "main"]);
		// `cd ~/app` through `~/app -> ~/monorepo/projects/app`: the shell's
		// `$PWD` keeps the link, whose parents hold no `.git`.
		let link = temp.path().join("app");
		std::os::unix::fs::symlink(repo.join("projects/app"), &link).unwrap();

		let info = discover_info(&link)
			.unwrap()
			.expect("the checkout the link leads into");
		assert_eq!(info.repo_root, fs::canonicalize(&repo).unwrap());
	}

	#[cfg(unix)]
	#[test]
	fn discovery_through_a_symlink_into_another_checkout_finds_that_checkout() {
		let temp = tempfile::tempdir().unwrap();
		let a = temp.path().join("repos/A");
		let b = temp.path().join("repos/B");
		fs::create_dir_all(&a).unwrap();
		fs::create_dir_all(b.join("subdir")).unwrap();
		run_git(&a, &["init", "-q", "-b", "main"]);
		run_git(&b, &["init", "-q", "-b", "main"]);
		// `cd /repos/A/link` through `link -> /repos/B/subdir`: the spelled
		// parents reach A, but the shell works in B, as git sees it.
		let link = a.join("link");
		std::os::unix::fs::symlink(b.join("subdir"), &link).unwrap();

		let info = discover_info(&link)
			.unwrap()
			.expect("the checkout the link leads into");
		assert_eq!(info.repo_root, fs::canonicalize(&b).unwrap());
		let info = discover_info(&a).unwrap().expect("checkout A");
		assert_eq!(
			info.repo_root,
			std::path::absolute(&a).unwrap(),
			"spelled when it is the same checkout"
		);
	}

	#[test]
	fn discovery_accepts_a_linked_worktree_gitfile() {
		let temp = tempfile::tempdir().unwrap();
		let main = temp.path().join("main");
		fs::create_dir_all(&main).unwrap();
		run_git(&main, &["init", "-q", "-b", "main"]);
		run_git(&main, &["config", "user.name", "VCS Test"]);
		run_git(&main, &["config", "user.email", "vcs@example.com"]);
		run_git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
		let linked = temp.path().join("linked");
		run_git(&main, &["worktree", "add", "-q", linked.to_str().unwrap(), "-b", "wt"]);
		assert!(linked.join(".git").is_file(), "linked worktree `.git` is a gitfile");

		let info = discover_info(&linked).unwrap().expect("linked worktree");
		assert_eq!(info.repo_root, std::path::absolute(&linked).unwrap());
		assert!(info.head_path.is_file());
		assert_ne!(info.git_dir, info.common_dir);
		assert!(
			GitRepo::discover(&linked)
				.unwrap()
				.unwrap()
				.is_linked_worktree()
		);
	}

	#[test]
	fn gix_opens_checkouts_whose_directory_name_ends_in_dot_git() {
		let temp = tempfile::tempdir().unwrap();
		let main = temp.path().join("repo.git");
		fs::create_dir_all(&main).unwrap();
		run_git(&main, &["init", "-q", "-b", "main"]);
		run_git(&main, &["config", "user.name", "VCS Test"]);
		run_git(&main, &["config", "user.email", "vcs@example.com"]);
		run_git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
		let linked = temp.path().join("linked.git");
		run_git(&main, &["worktree", "add", "-q", linked.to_str().unwrap(), "-b", "wt"]);

		// gix treats a `*.git` path as the metadata directory itself, so the
		// checkout root must never be handed to it in place of the `.git` entry.
		for (root, git_dir) in
			[(&main, main.join(".git")), (&linked, main.join(".git/worktrees/linked.git"))]
		{
			let repo = GitRepo::discover(root).unwrap().expect("checkout");
			for opened in [repo.gix().unwrap(), repo.gix_fresh().unwrap()] {
				assert_eq!(
					fs::canonicalize(opened.git_dir()).unwrap(),
					fs::canonicalize(&git_dir).unwrap()
				);
				assert_eq!(
					fs::canonicalize(opened.workdir().expect("non-bare checkout")).unwrap(),
					fs::canonicalize(root).unwrap()
				);
				opened.head_id().expect("HEAD resolves");
			}
		}
	}

	#[test]
	fn core_worktree_repeated_key_honors_last_occurrence() {
		// Git itself applies a repeated scalar key in file order, last wins —
		// `git config --get core.worktree` on this exact text returns `/main`.
		assert_eq!(
			parse_core_worktree("[core]\n\tworktree = /wrong\n\tworktree = /main\n"),
			Some("/main".to_owned())
		);
	}

	#[test]
	fn core_worktree_recognizes_section_header_with_trailing_hash_comment() {
		// Git accepts a comment after a section header's closing `]` on the
		// same line. A relocated git directory (submodule, `--separate-git-dir`)
		// whose `config` was hand-edited or written with such a comment must
		// still have its `core.worktree` recognized, or the resolver falls back
		// to the common dir and a linked worktree derives a different Mnemopi
		// bank root than direct access to the same checkout.
		assert_eq!(
			parse_core_worktree("[core] # relocated by git-submodule\n\tworktree = /main\n"),
			Some("/main".to_owned())
		);
	}

	#[test]
	fn core_worktree_recognizes_section_header_with_trailing_semicolon_comment() {
		// Same as the `#` case above, but with git's other valid inline-comment
		// marker.
		assert_eq!(
			parse_core_worktree("[core]; relocated by git-submodule\n\tworktree = /main\n"),
			Some("/main".to_owned())
		);
	}

	#[test]
	fn core_worktree_decodes_quoted_escapes() {
		// A submodule checkout named `sub"quote` produces this literal text
		// (verified against real git 2.43): the quote is escaped, and the
		// backslash preceding it must not survive into the resolved path.
		assert_eq!(
			parse_core_worktree("[core]\n\tworktree = \"../../../sub\\\"quote\"\n"),
			Some(r#"../../../sub"quote"#.to_owned())
		);
	}

	#[test]
	fn core_worktree_decodes_unquoted_escapes() {
		// Git 2.43 writes exactly this unquoted form for a submodule checkout
		// named `sub"quote`: the embedded quote is backslash-escaped without
		// wrapping the whole value in quotes, so escape decoding must not be
		// gated on the value being fully quoted.
		assert_eq!(
			parse_core_worktree("[core]\n\tworktree = ../../../sub\\\"quote\n"),
			Some(r#"../../../sub"quote"#.to_owned())
		);
	}

	#[test]
	fn core_worktree_skips_a_leading_utf8_bom() {
		// Git skips a UTF-8 byte-order mark at the start of a config file, so
		// `git config --file <config> --get core.worktree` on this text returns
		// `/main`. Without skipping it the first `[core]` header goes
		// unrecognized and `primary_root()` falls back to the common dir.
		assert_eq!(
			parse_core_worktree("\u{feff}[core]\n\tworktree = /main\n"),
			Some("/main".to_owned())
		);
	}

	#[test]
	fn core_worktree_joins_backslash_continued_lines() {
		// A backslash at the end of a line continues the value on the next
		// line, inside or outside quotes. Git 2.43's `git config --file
		// <config> --get core.worktree` returns `/path/main` for both texts; a
		// truncated `/path/ma` would point `primary_root()` at a path that
		// does not exist.
		assert_eq!(
			parse_core_worktree("[core]\n\tworktree = /path/ma\\\nin\n"),
			Some("/path/main".to_owned())
		);
		assert_eq!(
			parse_core_worktree("[core]\n\tworktree = \"/path/ma\\\nin\" # note\n"),
			Some("/path/main".to_owned())
		);
	}
}
