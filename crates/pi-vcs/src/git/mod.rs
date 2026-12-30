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
mod patch;
mod read;
use std::{
	ffi::OsString,
	path::{Path, PathBuf},
	sync::OnceLock,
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
	/// Lazily opened gitoxide repository. `None` until an operation needs
	/// object database, index, or config access. Never populated for reftable
	/// repositories (operations route through the CLI fallback instead).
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
		Ok(Some(Self { info, gix: OnceLock::new() }))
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
/// accepts where there is one that names the same file.
///
/// [`std::fs::canonicalize`] on Windows answers in the verbatim `\\?\C:\…`
/// (or `\\?\UNC\server\share\…`) form, which Git for Windows refuses as an
/// argument ("cannot mkdir \\?\C:\…: Invalid argument"). A resolved path
/// reaches the binary as its working directory ([`cli::run`] and the
/// synchronous runners beside it) and, through [`git_path`], as text
/// git opens, so the verbatim prefix of a disk or UNC path is removed again
/// here — but only where the plain spelling names the same file
/// ([`plain_spelling_git_can_open`]). Every other prefix, and every other
/// platform, keeps `canonicalize`'s own answer.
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
/// through Win32 normalization, which drops a trailing dot or space from
/// each component and sends a reserved device name elsewhere: the directory
/// `\\?\C:\x\checkout.` is opened by `C:\x\checkout.` as its sibling
/// `checkout`. The plain spelling is answered only when no component is
/// read as another name, when it is within [`PLAIN_LIMIT`] — a length
/// `canonicalize` cannot judge, since the standard library converts a long
/// path to the verbatim form of its own accord while git and every other
/// Win32 caller cannot — and when both spellings reach one file.
///
/// That last proof is read on the deepest ancestor that is there, because a
/// clone target and a worktree destination are named before they exist. The
/// names below that ancestor are the ones the lexical rule above has
/// already read, so a name Win32 would rewrite refuses the path wherever it
/// sits; an ancestor whose plain spelling opens another file, or none at
/// all, refuses it too.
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
/// 259 units are carried and 260 are not. This is the bound on a path
/// given to git to open — a clone target, a registration line, a file
/// argument.
///
/// A working directory is bounded lower, at `MAX_PATH - 2` (258), since
/// the current directory keeps room for a trailing separator as well, and
/// the verbatim prefix does not lift it: the plain length is what is read,
/// so neither spelling of a 259-unit directory starts a process (os error
/// 267). That costs this crate nothing, which is a measurement and not an
/// argument: the row
/// `no_length_answers_plain_where_only_the_verbatim_spelling_starts_a_process`
/// holds empty the band where only the verbatim spelling would serve.
#[cfg(windows)]
const PLAIN_LIMIT: usize = 259;

/// Whether a component of `real` keeps its plain spelling from git: Win32
/// normalization reads it as another name, or git cannot open it. A
/// trailing dot or space is dropped from a component or refused by git,
/// and a reserved device name, with or without an extension, is the
/// device. A plain spelling holding one never names the file the verbatim
/// spelling names in git's hands, whatever the directory holds at the
/// moment it is checked, so it is refused on the name alone and no second
/// file can appear beside it in the meantime. A component that is not
/// Unicode text keeps it too: git reads a path as UTF-8, and no text names
/// that component ([`git_path`]).
///
/// The names are the ones Windows gives a device: CON, PRN, AUX, NUL,
/// COM1 to COM9, LPT1 to LPT9, the ISO/IEC 8859-1 superscript digits that
/// Windows reads as digits too (COM¹, COM², COM³, LPT¹, LPT², LPT³), and
/// the two console names CONIN$ and CONOUT$. The first set is Microsoft's
/// documented list (Naming Files, Paths, and Namespaces); the console
/// names are documented as names `CreateFile` opens (Console Handles) and
/// are in the replacement set of An In-Depth Guide to Windows File Paths
/// ("Special DOS Device names"), which the next paragraph follows.
///
/// Which of them a path turns into a device depends on the Windows
/// version, so this answers for the widest supported one. Before Windows
/// 11, the last component of a drive or relative path is read as a device
/// when, after dropping anything from the first dot on and then the
/// trailing spaces, it is one of those names; Windows 11 and Windows
/// Server 2025 keep that only for NUL, and read `C:\dir\COM1` as an
/// ordinary file (the .NET guide to Windows file paths says the same of
/// `GetFullPath` under "Handle legacy devices"; measured on the windows-2025
/// runner in platform-checks run 52602770331). Users run Windows 10, so a
/// name any supported version turns into a device in the last component
/// is refused there.
///
/// Above the last component, no Windows version reads a name as a device,
/// so a name is refused there only where git cannot open the path. The
/// ASCII names are refused in EVERY component, because the caller of this
/// crate is git. Windows 11 and Server 2025 hold a directory called
/// `COM1`, and Win32 reaches a file inside it: the plain spelling writes
/// and reads the bytes. The installed Git for Windows does not. Measured
/// on windows-2025 in platform-checks run 52636226613: `git hash-object` on
/// `...\COM1\checkout\which` answers "fatal: could not open ... No such
/// file or directory" and exits 128, where the same call on a file under
/// an ordinary directory exits 0. A path this crate hands git must be one
/// git opens, so an ASCII device name above the leaf is refused by name
/// rather than written for a call that cannot read it. The superscript
/// names are read in the last component alone: Git for Windows does not
/// reserve them in any component (its `is_valid_win32_path` reads one
/// ASCII digit after COM or LPT), so a checkout under a directory called
/// `COM¹` is one git opens, and it is written for git.
///
/// The trimming rule reads every component, for git again. Above the leaf
/// Win32 drops a single trailing dot from a component (`C:\x\a.\checkout`
/// names `C:\x\a\checkout`) and keeps a trailing space, since trailing
/// spaces are dropped only from the end of a path that does not end in a
/// separator (the .NET guide to Windows file paths, "Trim characters");
/// and Git for Windows refuses any component that ends in a dot or a space
/// (`is_valid_win32_path`). Either way the plain spelling is not one git
/// opens as the file the verbatim spelling names.
///
/// What is dropped before the name is read is what Win32 drops and no
/// more: the dot and the ASCII space U+0020. Normalization "removes all
/// trailing periods and spaces (U+0020)", so every other space is a
/// character of the name and names a file of its own: `COM¹<U+00A0>.txt`
/// and `lpt²<U+2003>.txt` are ordinary files that git opens, and they are
/// written for git as they are. A DOS spelling of a device also carries a
/// colon (`NUL:`), measured on the runner as the device, so the name is
/// read up to the first dot or colon. The rows that begin `win32_` read
/// each character that could be trimmed, on a name no device list holds,
/// and hold this function to what they read. The rows on a device name
/// record what the runner did with the plain spelling and assert this
/// function's answer: a Windows version reads a device name its own way,
/// and the rule holds for every supported one. Win32 on Windows 10 is not
/// measured here (the runners carry Server 2025 alone): for it the rule
/// follows the two sources named above.
#[cfg(windows)]
fn win32_rewrites_a_component(real: &Path) -> bool {
	const DEVICES: [&str; 24] = [
		"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "COM1", "COM2", "COM3", "COM4", "COM5",
		"COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7",
		"LPT8", "LPT9",
	];
	const LAST_COMPONENT_DEVICES: [&str; 6] = ["COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³"];
	let mut parts = real.components().skip(1).peekable();
	while let Some(part) = parts.next() {
		let Some(name) = part.as_os_str().to_str() else {
			return true;
		};
		if name.ends_with('.') || name.ends_with(' ') {
			return true;
		}
		let stem = device_stem(name);
		let reserved = |names: &[&str]| names.iter().any(|device| stem.eq_ignore_ascii_case(device));
		if reserved(&DEVICES) || (parts.peek().is_none() && reserved(&LAST_COMPONENT_DEVICES)) {
			return true;
		}
	}
	false
}

/// The part of the component `name` that Win32 reads a device name from:
/// up to the first dot or colon, less the trailing ASCII spaces.
#[cfg(windows)]
fn device_stem(name: &str) -> &str {
	name
		.split(['.', ':'])
		.next()
		.unwrap_or_default()
		.trim_end_matches(' ')
}

/// The first component of `real` named LPT0, read as a device name is read
/// ([`device_stem`], in any case), which [`git_path`] refuses with a message
/// of its own. Windows reads LPT0 as an ordinary name: the runner writes and
/// reads it through its plain spelling. Git for Windows refuses it in every
/// component: its `is_valid_win32_path` reads any ASCII digit after `LPT` as
/// a device (`compat/mingw.c` at v2.56.1.windows.2, lines 4407-4411), and
/// the runner's git does not open `LPT0` or `LPT0 .txt`. COM0 is not refused:
/// that function takes only 1 to 9 after `COM` (lines 4386-4389), and both
/// Win32 and the runner's git open a file called `COM0`.
#[cfg(windows)]
fn git_refused_lpt0_component(real: &Path) -> Option<&str> {
	real.components().skip(1).find_map(|part| {
		let name = part.as_os_str().to_str()?;
		device_stem(name)
			.eq_ignore_ascii_case("LPT0")
			.then_some(name)
	})
}

/// `real` without its verbatim prefix — a disk or UNC path only — or `None`
/// where there is no such spelling to try.
#[cfg(windows)]
fn without_verbatim_prefix(real: &Path) -> Option<PathBuf> {
	use std::{
		ffi::OsString,
		path::{Component, Prefix},
	};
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

/// `path` as the git binary reads it: an argument of its own, or a
/// `gitdir:` pointer or registration line git opens later
/// ([`git_path_bytes`]).
///
/// The path is given exactly, never as a lossy rendering, which would name
/// another file: a clone target whose name ends in the byte 0xFF would be
/// cloned into its sibling ending in U+FFFD. On Unix the answer is the
/// path's own bytes. Git for Windows reads a path as UTF-8, so on Windows a
/// path that is not Unicode text (it holds a UTF-16 surrogate without its
/// pair) has no text that names it, and is refused, naming the path with
/// the surrogate written as an escape.
///
/// Windows: a verbatim `\\?\…` path, which git cannot open, is written in
/// the plain spelling that names the same file
/// ([`plain_spelling_git_can_open`]) — the rule [`real_path`] follows, held
/// here as well because a clone target and a worktree destination reach git
/// as text of their own, without passing through discovery. A path with no
/// such spelling is refused by name rather than written as one that opens
/// another file, and so is one with a component named LPT0, which Git for
/// Windows refuses ([`git_refused_lpt0_component`]). Separators are the
/// forward slashes git writes itself.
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
		let not_unicode = |path: &Path| {
			Error::backend(
				operation,
				format!(
					"{path:?} is not Unicode text: it holds a UTF-16 surrogate without its pair, and \
					 git reads a path as UTF-8, so this path cannot be given to git"
				),
			)
		};
		let text = path.to_str().ok_or_else(|| not_unicode(path))?;
		if !(text.starts_with(r"\\?\") || text.starts_with(r"\\.\")) {
			return Ok(OsString::from(text.replace('\\', "/")));
		}
		if let Some(name) = git_refused_lpt0_component(path) {
			return Err(Error::backend(
				operation,
				format!(
					"{text} has a component named {name:?}: Git for Windows refuses LPT0 in every \
					 component, though Windows opens it as a file, so this path cannot be given to git"
				),
			));
		}
		let plain = plain_spelling_git_can_open(path).ok_or_else(|| {
			Error::backend(
				operation,
				format!(
					"{text} has no spelling git can open: a plain one would name another file, or is \
					 past the length Win32 carries, so this path cannot be given to git"
				),
			)
		})?;
		plain
			.to_str()
			.map(|plain| OsString::from(plain.replace('\\', "/")))
			.ok_or_else(|| not_unicode(&plain))
	}
	#[cfg(not(windows))]
	{
		let _ = operation;
		Ok(path.as_os_str().to_owned())
	}
}

/// [`git_path`] as the bytes of a file git reads: a `gitdir:` pointer or a
/// registration line. Unix: the path's own bytes; Windows: its UTF-8 text.
#[cfg_attr(
	windows,
	allow(
		clippy::unnecessary_debug_formatting,
		reason = "Debug writes an unpaired surrogate as an escape; Display would write U+FFFD, \
		          which names another path"
	)
)]
pub(crate) fn git_path_bytes(operation: &'static str, path: &Path) -> Result<Vec<u8>> {
	let text = git_path(operation, path)?;
	#[cfg(unix)]
	{
		Ok(std::os::unix::ffi::OsStringExt::into_vec(text))
	}
	#[cfg(not(unix))]
	{
		text.into_string().map(String::into_bytes).map_err(|text| {
			Error::backend(
				operation,
				format!(
					"{:?} is not Unicode text, so this path cannot be given to git",
					Path::new(&text)
				),
			)
		})
	}
}

/// Discover repository metadata for `dir` without opening gitoxide.
///
/// The walk goes up `dir`'s real path, as git does: a shell reports the
/// directory it reached through a symbolic link (`$PWD`), whose parents as
/// spelled may lie outside the checkout the link leads into, or in another
/// one. The repository found comes back as spelled only when the spelled
/// walk reaches the same checkout root. The real path is one the git binary
/// accepts ([`real_path`]): it is the answer when the spelled walk does not
/// reach the same root, and it is the working directory of every git call
/// the repository then makes.
pub fn discover_info(dir: &Path) -> Result<Option<GitRepoInfo>> {
	let spelled = std::path::absolute(dir)?;
	let real = match real_path(&spelled) {
		Ok(real) if real != spelled => real,
		_ => return walk_up(spelled),
	};
	let Some(found) = walk_up(real)? else {
		return Ok(None);
	};
	if let Ok(Some(as_spelled)) = walk_up(spelled)
		&& real_path(&as_spelled.repo_root).is_ok_and(|root| root == found.repo_root)
	{
		return Ok(Some(as_spelled));
	}
	Ok(Some(found))
}

/// The repository holding `current` (an absolute path), up its parents as
/// spelled.
fn walk_up(mut current: PathBuf) -> Result<Option<GitRepoInfo>> {
	loop {
		let git_entry = current.join(".git");
		if let Some(entry) = entry_type(&git_entry) {
			match resolve_info(&current, &git_entry, entry) {
				Ok(Some(info)) => return Ok(Some(info)),
				Ok(None) => {},
				Err(err)
					if entry == EntryType::File
						&& err.kind() == std::io::ErrorKind::PermissionDenied =>
				{
					return Ok(None);
				},
				Err(err) => return Err(err.into()),
			}
		}
		if !current.pop() {
			return Ok(None);
		}
	}
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EntryType {
	Directory,
	File,
}

fn entry_type(path: &Path) -> Option<EntryType> {
	let meta = std::fs::metadata(path).ok()?;
	if meta.is_dir() {
		Some(EntryType::Directory)
	} else if meta.is_file() {
		Some(EntryType::File)
	} else {
		None
	}
}

fn resolve_info(
	repo_root: &Path,
	git_entry: &Path,
	entry: EntryType,
) -> std::io::Result<Option<GitRepoInfo>> {
	let git_dir = match entry {
		EntryType::Directory => git_entry.to_owned(),
		EntryType::File => {
			let content = std::fs::read(git_entry)?;
			let Some(target) = parse_gitdir_pointer(&content) else {
				return Ok(None);
			};
			let resolved = normalize_path(&git_entry.parent().unwrap_or(repo_root).join(target));
			if entry_type(&resolved) != Some(EntryType::Directory) {
				return Ok(None);
			}
			resolved
		},
	};
	// Match git's `is_git_directory()`: a `.git` directory (or gitfile target)
	// without `HEAD` was never populated by git — typically an empty `.git`
	// planted as a walk fence or left behind by a wiped store — so it is not a
	// repository. Returning `None` keeps the walk moving toward the root, as
	// `git rev-parse` does, instead of adopting the entry and failing later
	// with a raw ENOENT on the first `HEAD` read. Checking the resolved dir
	// keeps linked worktrees and submodules valid: their `HEAD` lives there.
	if !git_dir.join("HEAD").is_file() {
		return Ok(None);
	}
	let common_dir = resolve_common_dir(&git_dir);
	let is_reftable =
		read_optional(&common_dir.join("config")).is_some_and(|config| config_has_reftable(&config));
	Ok(Some(GitRepoInfo {
		repo_root: repo_root.to_owned(),
		git_entry_path: git_entry.to_owned(),
		head_path: git_dir.join("HEAD"),
		git_dir,
		common_dir,
		is_reftable,
	}))
}

/// Parse the `gitdir: <path>` pointer written into linked-worktree `.git`
/// files, read as the path bytes git wrote ([`git_file_path`]).
fn parse_gitdir_pointer(content: &[u8]) -> Option<PathBuf> {
	let target = git_file_path(content.trim_ascii().strip_prefix(b"gitdir:")?)?;
	(!target.as_os_str().is_empty()).then_some(target)
}

/// The path a file git writes holds on a line of its own: a registration's
/// `gitdir`, or a `.git` pointer once `gitdir:` is read off. It is read as
/// git wrote it, never decoded on Unix, where a path need not be UTF-8: the
/// bytes are the path. Git for Windows writes UTF-8 text, and a file that
/// is not is `None`. ASCII whitespace around the path is not part of it.
#[cfg_attr(
	unix,
	allow(
		clippy::unnecessary_wraps,
		reason = "the Option carries the Windows refusal of a file that is not UTF-8; one signature \
		          serves every platform"
	)
)]
pub(crate) fn git_file_path(bytes: &[u8]) -> Option<PathBuf> {
	let bytes = bytes.trim_ascii();
	#[cfg(unix)]
	{
		Some(PathBuf::from(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(bytes)))
	}
	#[cfg(not(unix))]
	{
		std::str::from_utf8(bytes).ok().map(PathBuf::from)
	}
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

	/// What [`git_path`] answers, as text: on Windows the answer is Unicode
	/// text, or a refusal.
	#[cfg(windows)]
	fn git_path_text(operation: &'static str, path: &Path) -> crate::error::Result<String> {
		git_path(operation, path).map(|text| {
			text
				.into_string()
				.expect("git_path answered text that is not Unicode")
		})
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
			parse_gitdir_pointer(b"gitdir: /a/b/.git/worktrees/x\n"),
			Some(PathBuf::from("/a/b/.git/worktrees/x"))
		);
		assert_eq!(parse_gitdir_pointer(b"gitdir:../relative"), Some(PathBuf::from("../relative")));
		assert_eq!(parse_gitdir_pointer(b"not a pointer"), None);
		assert_eq!(parse_gitdir_pointer(b"gitdir:   "), None);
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

	/// A junction `link` to `target`, made as a user without the privilege a
	/// directory symbolic link needs.
	#[cfg(windows)]
	fn junction(link: &Path, target: &Path) {
		// Each component joined on its own: `mklink` reads the `/app` of a
		// path spelled `projects/app` as a switch of its own.
		let made = Command::new("cmd")
			.args(["/C", "mklink", "/J"])
			.arg(link)
			.arg(target)
			.output()
			.unwrap();
		assert!(
			made.status.success(),
			"mklink /J {} {}: {}{}",
			link.display(),
			target.display(),
			String::from_utf8_lossy(&made.stdout),
			String::from_utf8_lossy(&made.stderr)
		);
	}

	/// A link at `link` that reaches `target`, in whichever spelling this
	/// runner carries there. `mklink /J` normalizes a trailing dot out of
	/// the target it stores, so a junction cannot address the directory
	/// `checkout.` at all, and a symbolic link keeps only some spellings of
	/// it. Each one is read back with `canonicalize` before the row uses
	/// the link, and a runner that carries none of them stops the row as
	/// UNKNOWN rather than let a link into the wrong directory read as a
	/// fault of the product.
	#[cfg(windows)]
	fn link_reaching(link: &Path, target: &Path, relative: &str) {
		use std::os::windows::fs::symlink_dir;

		let mut tried = Vec::new();
		for choice in [Path::new(relative), target] {
			match symlink_dir(choice, link) {
				Ok(()) => match fs::canonicalize(link) {
					Ok(found) if found == target => return,
					other => {
						tried.push(format!("{} reached {other:?}", choice.display()));
						fs::remove_dir(link).unwrap();
					},
				},
				Err(error) => tried.push(format!("{}: {error}", choice.display())),
			}
		}
		panic!("UNKNOWN: no link this runner makes reaches {}: {tried:?}", target.display());
	}

	/// Both spellings of one directory resolve to the same path, and that path
	/// is one the git binary accepts: `std::fs::canonicalize`'s verbatim
	/// `\\?\C:\…` answer is not. The verbatim spelling comes from
	/// `canonicalize`, never from a `\\?\` written in front of a path that may
	/// carry one already (a runner whose `TMP` is verbatim).
	#[cfg(windows)]
	#[test]
	fn real_path_answers_in_the_spelling_git_accepts() {
		let temp = tempfile::tempdir().unwrap();
		run_git(temp.path(), &["init", "-q", "-b", "main"]);
		let verbatim = fs::canonicalize(temp.path()).unwrap();
		assert!(
			verbatim.as_os_str().to_string_lossy().starts_with(r"\\?\"),
			"canonicalize answers the verbatim spelling: {}",
			verbatim.display()
		);
		assert!(verbatim.is_dir(), "verbatim spelling reaches the directory: {}", verbatim.display());

		let plain = real_path(temp.path()).unwrap();
		assert_eq!(real_path(&verbatim).unwrap(), plain, "both spellings, one answer");
		assert!(
			!plain.as_os_str().to_string_lossy().starts_with(r"\\?\"),
			"verbatim answer git refuses: {}",
			plain.display()
		);
		let shown = Command::new("git")
			.current_dir(&plain)
			.args(["rev-parse", "--show-toplevel"])
			.output()
			.unwrap();
		assert!(
			shown.status.success(),
			"git in {}: {}",
			plain.display(),
			String::from_utf8_lossy(&shown.stderr)
		);
	}

	/// Win32 drops a trailing dot, so `C:\…\checkout.` opens the sibling
	/// `checkout`: dropping the verbatim prefix of such a path would answer
	/// with a different directory. The control beside it is the same
	/// directory without the dot, whose prefix must still go.
	#[cfg(windows)]
	#[test]
	fn real_path_keeps_a_literal_trailing_dot_directory() {
		let temp = tempfile::tempdir().unwrap();
		let root = fs::canonicalize(temp.path()).unwrap();
		let ordinary = root.join("checkout");
		let dotted = root.join("checkout.");
		fs::create_dir(&ordinary).unwrap();
		fs::create_dir(&dotted).unwrap();
		fs::write(ordinary.join("which"), "ordinary").unwrap();
		fs::write(dotted.join("which"), "literal").unwrap();
		assert_ne!(
			fs::canonicalize(&dotted).unwrap(),
			fs::canonicalize(&ordinary).unwrap(),
			"control: two directories, not one"
		);

		let answer = real_path(&dotted).unwrap();
		assert_eq!(
			fs::read_to_string(answer.join("which")).unwrap(),
			"literal",
			"real_path answered a path that opens another directory: {}",
			answer.display()
		);
		assert_eq!(fs::canonicalize(&answer).unwrap(), dotted, "answer {}", answer.display());

		// The control: an ordinary name loses the prefix, so a product that
		// never strips is caught here.
		let plain = real_path(&ordinary).unwrap();
		assert!(
			!plain.as_os_str().to_string_lossy().starts_with(r"\\?\"),
			"an ordinary name keeps the verbatim prefix: {}",
			plain.display()
		);
		assert_eq!(fs::read_to_string(plain.join("which")).unwrap(), "ordinary");
	}

	/// A path past the Win32 limit has no plain spelling a Win32 caller can
	/// carry: the standard library converts a long path to the verbatim form
	/// of its own accord, so `canonicalize` of the plain spelling would still
	/// answer, while git and every other Win32 caller cannot use it. The
	/// verbatim spelling is kept. (Git for Windows starts in neither spelling
	/// past that length; that is a limit of the platform, not of this
	/// answer.)
	#[cfg(windows)]
	#[test]
	fn real_path_keeps_a_path_past_the_win32_limit() {
		use std::os::windows::ffi::OsStrExt;

		let temp = tempfile::tempdir().unwrap();
		let root = fs::canonicalize(temp.path()).unwrap();
		let mut deep = root.clone();
		while deep.as_os_str().encode_wide().count() < 300 {
			deep.push("long-directory-component");
		}
		fs::create_dir_all(&deep).unwrap();

		let answer = real_path(&deep).unwrap();
		assert!(
			answer.as_os_str().to_string_lossy().starts_with(r"\\?\"),
			"a path of {} UTF-16 units lost the prefix Win32 needs it to keep: {}",
			answer.as_os_str().encode_wide().count(),
			answer.display()
		);
		assert!(answer.is_dir(), "the kept spelling still reaches the directory");

		// The control: a short path under the same root loses the prefix.
		let short = root.join("short");
		fs::create_dir(&short).unwrap();
		let plain = real_path(&short).unwrap();
		assert!(
			!plain.as_os_str().to_string_lossy().starts_with(r"\\?\"),
			"a short path kept the verbatim prefix: {}",
			plain.display()
		);
	}

	/// Discovery through a link into a checkout whose own name ends in a
	/// dot: the answer must still address that checkout, not the sibling
	/// Win32 would open without the prefix.
	#[cfg(windows)]
	#[test]
	fn discovery_through_a_link_keeps_a_literal_checkouts_identity() {
		let temp = tempfile::tempdir().unwrap();
		let root = fs::canonicalize(temp.path()).unwrap();
		let ordinary = root.join("checkout");
		let staging = root.join("staging");
		fs::create_dir(&ordinary).unwrap();
		fs::create_dir(&staging).unwrap();
		run_git(&ordinary, &["init", "-q", "-b", "ordinary"]);
		run_git(&staging, &["init", "-q", "-b", "literal"]);
		fs::create_dir(staging.join("child")).unwrap();
		let dotted = root.join("checkout.");
		fs::rename(&staging, &dotted).unwrap();
		assert_eq!(
			fs::read_to_string(ordinary.join(".git").join("HEAD"))
				.unwrap()
				.trim(),
			"ref: refs/heads/ordinary",
			"control: the sibling is a checkout of its own"
		);

		let link = root.join("link");
		link_reaching(&link, &dotted.join("child"), r"checkout.\child");
		let info = discover_info(&link)
			.unwrap()
			.expect("the checkout the link leads into");
		assert_eq!(
			fs::read_to_string(&info.head_path).unwrap().trim(),
			"ref: refs/heads/literal",
			"discovery answered {}, which opens the sibling checkout",
			info.repo_root.display()
		);
		assert_eq!(fs::canonicalize(&info.repo_root).unwrap(), dotted);
	}

	/// Every row that builds a temporary directory of its own reads `TMP`,
	/// which on a runner can already be the verbatim spelling. Each of these
	/// rows is run again here under both spellings of one directory.
	#[cfg(windows)]
	#[test]
	fn the_windows_path_rows_run_under_either_spelling_of_tmp() {
		let temp = tempfile::tempdir().unwrap();
		let verbatim = fs::canonicalize(temp.path()).unwrap();
		let plain = real_path(temp.path()).unwrap();
		assert!(verbatim.as_os_str().to_string_lossy().starts_with(r"\\?\"));
		assert!(!plain.as_os_str().to_string_lossy().starts_with(r"\\?\"));

		let mut failures = Vec::new();
		for spelling in [&plain, &verbatim] {
			for row in [
				"git::tests::real_path_answers_in_the_spelling_git_accepts",
				"git::tests::real_path_keeps_a_literal_trailing_dot_directory",
				"git::open::tests::the_scopes_are_read_under_a_verbatim_temporary_root",
				"git::open::tests::global_file_replaces_the_home_files_between_system_and_repository",
			] {
				let run = Command::new(std::env::current_exe().unwrap())
					.args(["--exact", row, "--nocapture"])
					.env("TMP", spelling)
					.env("TEMP", spelling)
					.output()
					.unwrap();
				let out = String::from_utf8_lossy(&run.stdout);
				assert!(out.contains("running 1 test"), "no row selected for {row}: {out}");
				if !run.status.success() {
					failures.push(format!(
						"{row} with TMP={}: {out}{}",
						spelling.display(),
						String::from_utf8_lossy(&run.stderr)
					));
				}
			}
		}
		assert!(failures.is_empty(), "{}", failures.join("\n"));
	}

	/// What this runner's Win32 does with the plain spelling of `leaf`:
	/// whether it was written at all, and whether the bytes landed in the
	/// file the verbatim spelling names. Measured, never assumed: Win32
	/// reads a name one way on one Windows version and another way on the
	/// next, so the rows below read it here and say where the rule they
	/// hold the guard to comes from.
	#[cfg(windows)]
	fn win32_reads_the_plain_spelling(
		plain_root: &Path,
		verbatim_root: &Path,
		leaf: &str,
	) -> (bool, bool) {
		const BYTES: &[u8] = b"the caller's bytes";
		let wrote = fs::write(plain_root.join(leaf), BYTES).is_ok();
		let reached = fs::read(verbatim_root.join(leaf)).ok().as_deref() == Some(BYTES);
		(wrote, reached)
	}

	/// The runner's reading of `leaf`, written into the row's output and
	/// returned: what this Windows did with the plain spelling is recorded,
	/// never required, since each Windows version reads a device name its
	/// own way and the rule holds for every supported one. The row's own
	/// assertion is the guard's answer.
	#[cfg(windows)]
	fn the_runners_reading(plain_root: &Path, verbatim_root: &Path, leaf: &str) -> (bool, bool) {
		let reading = win32_reads_the_plain_spelling(plain_root, verbatim_root, leaf);
		println!(
			"win32 read {leaf:?} as (wrote, reached) = {reading:?}; the directory then held {:?}",
			directory_entries(verbatim_root)
		);
		reading
	}

	/// The names the directory holds, sorted.
	#[cfg(windows)]
	fn directory_entries(verbatim_root: &Path) -> Vec<String> {
		let mut names = fs::read_dir(verbatim_root)
			.unwrap()
			.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
			.collect::<Vec<_>>();
		names.sort();
		names
	}

	/// A refusal is a refusal by name, for both call sites, and never a
	/// path of another file.
	#[cfg(windows)]
	fn is_refused_by_name(verbatim_root: &Path, leaf: &str) {
		for operation in ["git clone", "git worktree add"] {
			let refusal = git_path_text(operation, &verbatim_root.join(leaf))
				.expect_err(&format!("{leaf:?} was written for git by {operation}"));
			let said = refusal.to_string();
			assert!(
				said.contains("has no spelling git can open")
					&& said.contains("cannot be given to git"),
				"{leaf:?} was refused by something other than its name: {said}"
			);
		}
	}

	/// An accepted name reaches git in its plain spelling, for both call
	/// sites.
	#[cfg(windows)]
	fn is_written_for_git(verbatim_root: &Path, leaf: &str) {
		for operation in ["git clone", "git worktree add"] {
			let text = git_path_text(operation, &verbatim_root.join(leaf))
				.unwrap_or_else(|err| panic!("{leaf:?} was refused by {operation}: {err}"));
			assert!(text.ends_with(leaf), "{text} is not the plain spelling of {leaf:?}");
			assert!(!text.contains('?'), "{text} is still a verbatim spelling");
		}
	}

	/// A temporary directory in both spellings, with the control every row
	/// below reads first: an ordinary leaf is written through the plain
	/// spelling, lands in the file the verbatim spelling names, and is
	/// written for git. An instrument that cannot read a name it reached
	/// reads nothing of the names after it.
	#[cfg(windows)]
	fn a_directory_in_both_spellings() -> (tempfile::TempDir, PathBuf, PathBuf) {
		let temp = tempfile::tempdir().unwrap();
		let verbatim_root = fs::canonicalize(temp.path()).unwrap();
		assert!(
			verbatim_root
				.as_os_str()
				.to_string_lossy()
				.starts_with(r"\\?\"),
			"canonicalize answers the verbatim spelling: {}",
			verbatim_root.display()
		);
		// The plain root comes from the verbatim one, not from TMP, so the
		// rows read one directory in both spellings whichever spelling TMP
		// carries.
		let plain_root = without_verbatim_prefix(&verbatim_root)
			.expect("UNKNOWN: this runner's temporary root has no plain spelling");
		assert!(
			!plain_root
				.as_os_str()
				.to_string_lossy()
				.starts_with(r"\\?\"),
			"without_verbatim_prefix answered a verbatim path: {}",
			plain_root.display()
		);
		assert_eq!(
			win32_reads_the_plain_spelling(&plain_root, &verbatim_root, "ordinary.txt"),
			(true, true),
			"the plain spelling of an ordinary leaf did not reach the file it names"
		);
		is_written_for_git(&verbatim_root, "ordinary.txt");
		assert!(
			git_opens(&plain_root, &plain_root.join("ordinary.txt")),
			"the installed git did not open an ordinary file"
		);
		assert!(
			!git_opens(&plain_root, &plain_root.join("ordinary-missing.txt")),
			"the installed git read a file that is not there: the git leg below cannot fail"
		);
		(temp, plain_root, verbatim_root)
	}

	/// Whether the installed git opens the file a plain spelling names.
	#[cfg(windows)]
	fn git_opens(plain_root: &Path, plain: &Path) -> bool {
		Command::new("git")
			.current_dir(plain_root)
			.args(["hash-object", "--no-filters", "--"])
			.arg(plain)
			.output()
			.is_ok_and(|result| result.status.success())
	}

	/// Win32 removes "all trailing periods and spaces (U+0020)" from a path
	/// that does not end in a separator (File path formats on Windows
	/// systems, "Trim characters"), so a name that ends in one is another
	/// name once git reads it, device or not. One row for each character
	/// that could be trimmed, on a name no device list holds, so that the
	/// trimming alone is read.
	#[cfg(windows)]
	#[test]
	fn win32_trims_a_trailing_space_and_the_guard_refuses_it() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		let (wrote, reached) = win32_reads_the_plain_spelling(&plain_root, &verbatim_root, "beside ");
		assert!(wrote, "the plain spelling of \"beside \" was not written at all");
		assert!(!reached, "this runner kept the trailing space, and did not trim it");
		is_refused_by_name(&verbatim_root, "beside ");
	}

	#[cfg(windows)]
	#[test]
	fn win32_trims_a_trailing_dot_and_the_guard_refuses_it() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		let (wrote, reached) = win32_reads_the_plain_spelling(&plain_root, &verbatim_root, "beside.");
		assert!(wrote, "the plain spelling of \"beside.\" was not written at all");
		assert!(!reached, "this runner kept the trailing dot, and did not trim it");
		is_refused_by_name(&verbatim_root, "beside.");
	}

	#[cfg(windows)]
	#[test]
	fn win32_keeps_a_trailing_no_break_space_and_so_does_the_guard() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		let leaf = "beside\u{a0}";
		let (wrote, reached) = win32_reads_the_plain_spelling(&plain_root, &verbatim_root, leaf);
		assert!(wrote && reached, "the no-break space was trimmed: wrote {wrote}, reached {reached}");
		is_written_for_git(&verbatim_root, leaf);
	}

	#[cfg(windows)]
	#[test]
	fn win32_keeps_a_trailing_em_space_and_so_does_the_guard() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		let leaf = "beside\u{2003}";
		let (wrote, reached) = win32_reads_the_plain_spelling(&plain_root, &verbatim_root, leaf);
		assert!(wrote && reached, "the em space was trimmed: wrote {wrote}, reached {reached}");
		is_written_for_git(&verbatim_root, leaf);
	}

	/// A tab is a C0 control code, which the filesystems disallow in a name
	/// (An In-Depth Guide to Windows File Paths, "Disallowed characters"),
	/// so neither spelling names a file and the two fail alike. Nothing is
	/// trimmed, so the guard answers the plain spelling and leaves the
	/// failure to the filesystem, which gives it by name.
	#[cfg(windows)]
	#[test]
	fn win32_names_no_file_with_a_tab_in_either_spelling() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		let leaf = "beside\t";
		let (wrote, reached) = win32_reads_the_plain_spelling(&plain_root, &verbatim_root, leaf);
		assert!(!wrote && !reached, "the plain spelling of a tab name was written");
		assert!(
			fs::write(verbatim_root.join(leaf), b"the caller's bytes").is_err(),
			"the verbatim spelling of a tab name was written"
		);
		is_written_for_git(&verbatim_root, leaf);
	}

	/// Before Windows 11 the last component is read as a device once
	/// anything from the first dot on, and then the trailing spaces, are
	/// dropped (An In-Depth Guide to Windows File Paths, "Windows 10 and
	/// earlier"), so `COM¹ .txt` and `COM¹..txt` are the device there.
	/// Windows 11 and Server 2025 keep that for NUL alone, which is what
	/// the runner reads below: the same names are ordinary files here. The
	/// guard answers for the widest supported version and refuses them.
	#[cfg(windows)]
	#[test]
	fn a_device_stem_with_a_space_before_its_extension_is_refused_by_name() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		for leaf in ["COM\u{b9} .txt", "NUL .txt"] {
			the_runners_reading(&plain_root, &verbatim_root, leaf);
			is_refused_by_name(&verbatim_root, leaf);
		}
	}

	#[cfg(windows)]
	#[test]
	fn a_device_stem_with_a_dot_before_its_extension_is_refused_by_name() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		for leaf in ["COM\u{b9}..txt", "NUL..txt"] {
			the_runners_reading(&plain_root, &verbatim_root, leaf);
			is_refused_by_name(&verbatim_root, leaf);
		}
	}

	/// No Windows version trims a space that is not U+0020 before it reads
	/// the device name, so these are ordinary files that git opens, and
	/// they go to git as they are.
	#[cfg(windows)]
	#[test]
	fn a_no_break_space_before_the_extension_is_an_ordinary_name_on_win32() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		for leaf in ["COM\u{b9}\u{a0}.txt", "NUL\u{a0}.txt"] {
			the_runners_reading(&plain_root, &verbatim_root, leaf);
			let plain = plain_root.join(leaf);
			println!(
				"win32 answered {:?} for {leaf:?}, and the installed git {} open it",
				std::path::absolute(&plain),
				if git_opens(&plain_root, &plain) {
					"did"
				} else {
					"did not"
				}
			);
			is_written_for_git(&verbatim_root, leaf);
		}
	}

	#[cfg(windows)]
	#[test]
	fn an_em_space_before_the_extension_is_an_ordinary_name_on_win32() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		for leaf in ["lpt\u{b2}\u{2003}.txt", "NUL\u{2003}.txt"] {
			the_runners_reading(&plain_root, &verbatim_root, leaf);
			let plain = plain_root.join(leaf);
			println!(
				"win32 answered {:?} for {leaf:?}, and the installed git {} open it",
				std::path::absolute(&plain),
				if git_opens(&plain_root, &plain) {
					"did"
				} else {
					"did not"
				}
			);
			is_written_for_git(&verbatim_root, leaf);
		}
	}

	#[cfg(windows)]
	#[test]
	fn a_tab_before_the_extension_is_an_ordinary_name_on_win32() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		let leaf = "COM\u{b9}\t.txt";
		the_runners_reading(&plain_root, &verbatim_root, leaf);
		is_written_for_git(&verbatim_root, leaf);
	}

	/// The DOS spelling of a device carries a colon. Each row records what
	/// this runner did with its spelling and asserts the refusal. The
	/// readings of 2026-12-29 (platform-checks run 52608435330): `NUL:`,
	/// `nul:` and `NUL :` take the bytes, leave the directory as it was and
	/// answer `\\.\NUL`, so they are the device; `COM1:` names nothing a
	/// filesystem holds; `NUL:.txt` makes an alternate data stream of a
	/// file called NUL, so the directory gains `NUL` and the leaf the
	/// caller named is not what the plain spelling reached. Before Windows
	/// 11 everything from the first dot on is dropped first, which leaves
	/// `NUL:` again, so the name is read up to the first dot or colon.
	#[cfg(windows)]
	#[test]
	fn a_device_with_a_colon_is_refused_by_name() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		the_runners_reading(&plain_root, &verbatim_root, "NUL:");
		let plain = plain_root.join("NUL:");
		println!(
			"win32 answered {:?} for \"NUL:\", and the installed git {} open it",
			std::path::absolute(&plain),
			if git_opens(&plain_root, &plain) {
				"did"
			} else {
				"did not"
			}
		);
		is_refused_by_name(&verbatim_root, "NUL:");
	}

	#[cfg(windows)]
	#[test]
	fn a_lower_case_device_with_a_colon_is_refused_by_name() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		the_runners_reading(&plain_root, &verbatim_root, "nul:");
		println!("win32 answered {:?} for \"nul:\"", std::path::absolute(plain_root.join("nul:")));
		is_refused_by_name(&verbatim_root, "nul:");
	}

	#[cfg(windows)]
	#[test]
	fn a_serial_device_with_a_colon_is_refused_by_name() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		the_runners_reading(&plain_root, &verbatim_root, "COM1:");
		is_refused_by_name(&verbatim_root, "COM1:");
	}

	#[cfg(windows)]
	#[test]
	fn a_device_with_a_colon_and_an_extension_is_refused_by_name() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		// On this runner the write landed in an alternate data stream of a
		// file called NUL, which the recorded directory shows: the leaf the
		// caller named is not what the plain spelling reached.
		the_runners_reading(&plain_root, &verbatim_root, "NUL:.txt");
		is_refused_by_name(&verbatim_root, "NUL:.txt");
	}

	#[cfg(windows)]
	#[test]
	fn a_device_with_a_space_before_its_colon_is_refused_by_name() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		the_runners_reading(&plain_root, &verbatim_root, "NUL :");
		println!("win32 answered {:?} for \"NUL :\"", std::path::absolute(plain_root.join("NUL :")));
		is_refused_by_name(&verbatim_root, "NUL :");
	}

	/// CONIN$ and CONOUT$ open the console input and output buffers
	/// (Microsoft, Console Handles), and they are in the replacement set of
	/// An In-Depth Guide to Windows File Paths; Microsoft's filename list
	/// leaves them out. Windows 11 reads them as ordinary files, which the
	/// recorded reading shows, so they are refused here for the versions
	/// that replace them: an ordinary file of that name on Server 2025 is
	/// refused as well, which is the cost of one rule for every supported
	/// version.
	#[cfg(windows)]
	#[test]
	fn a_console_handle_name_is_refused_by_name() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		for leaf in ["CONIN$", "CONOUT$", "CONIN$.txt", "conout$"] {
			the_runners_reading(&plain_root, &verbatim_root, leaf);
			is_refused_by_name(&verbatim_root, leaf);
		}
	}

	/// The boundary of the rule: CLOCK$ is in neither list, so no supported
	/// Windows version is documented to replace a path that ends in it; the
	/// runner reads it as a file, and it goes to git as it is.
	#[cfg(windows)]
	#[test]
	fn a_name_the_device_lists_leave_out_is_written_for_git_on_win32() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		the_runners_reading(&plain_root, &verbatim_root, "CLOCK$");
		is_written_for_git(&verbatim_root, "CLOCK$");
	}

	/// LPT0 is refused by name, at the leaf and above it, with a message of
	/// its own: Git for Windows refuses it ([`git_refused_lpt0_component`]).
	/// The row records what this runner's Win32 and its git do with each
	/// name and asserts the refusal.
	#[cfg(windows)]
	#[test]
	fn lpt0_is_refused_with_a_message_of_its_own() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		for leaf in ["LPT0", "lpt0.txt", "LPT0 .txt"] {
			the_runners_reading(&plain_root, &verbatim_root, leaf);
			println!(
				"the installed git {} open {leaf:?}",
				if git_opens(&plain_root, &plain_root.join(leaf)) {
					"did"
				} else {
					"did not"
				}
			);
			for path in [verbatim_root.join(leaf), verbatim_root.join(leaf).join("checkout")] {
				for operation in ["git clone", "git worktree add"] {
					let said = git_path_text(operation, &path)
						.expect_err(&format!("{} was written for {operation}", path.display()))
						.to_string();
					assert!(
						said.contains("Git for Windows refuses LPT0")
							&& said.contains("cannot be given to git"),
						"{} was refused without the message of its own: {said}",
						path.display()
					);
				}
			}
		}
	}

	/// COM0 is an ordinary name for Win32 and for Git for Windows, whose
	/// `is_valid_win32_path` reserves COM1 to COM9 alone, so it is written for
	/// git at the leaf and above it. The row reads the round trip on the
	/// runner: through the plain spelling Win32 reaches the file the verbatim
	/// spelling names, the installed git opens it, and the path git is given
	/// is that plain spelling.
	#[cfg(windows)]
	#[test]
	fn com0_is_written_for_git_and_round_trips() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		for leaf in ["COM0", "com0.txt"] {
			assert_eq!(
				the_runners_reading(&plain_root, &verbatim_root, leaf),
				(true, true),
				"Win32 did not reach {leaf:?} through its plain spelling"
			);
			assert!(
				git_opens(&plain_root, &plain_root.join(leaf)),
				"the installed git did not open {leaf:?}"
			);
			is_written_for_git(&verbatim_root, leaf);
		}
		for parent in ["COM0", "com0.d"] {
			let verbatim = verbatim_root.join("above").join(parent);
			let plain = plain_root.join("above").join(parent);
			fs::create_dir_all(&verbatim).unwrap();
			fs::write(plain.join("which"), b"the checkout under COM0").unwrap();
			assert_eq!(
				fs::read(verbatim.join("which")).ok(),
				Some(b"the checkout under COM0".to_vec()),
				"Win32 did not reach the file under {parent:?} through its plain spelling"
			);
			assert!(
				git_opens(&plain_root, &plain.join("which")),
				"the installed git did not open a file under a directory called {parent:?}"
			);
			for operation in ["git clone", "git worktree add"] {
				let text = git_path_text(operation, &verbatim.join("checkout")).unwrap_or_else(|err| {
					panic!("a checkout under {parent:?} was refused by {operation}: {err}")
				});
				assert!(
					text.ends_with(&format!("above/{parent}/checkout")) && !text.contains('?'),
					"{text} is not the plain spelling of the checkout under {parent:?}"
				);
			}
		}
	}

	/// No Windows version reads a component above the leaf as a device, and
	/// Git for Windows does not reserve the superscript names, so a checkout
	/// under a directory called `COM¹` is written for git, and the installed
	/// git opens a file in it. The control: at the leaf the same names stay
	/// refused, since Windows 10 reads them there as the device.
	#[cfg(windows)]
	#[test]
	fn a_checkout_under_a_superscript_device_directory_is_written_for_git() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		let mut read = 0;
		for parent in ["COM\u{b9}", "lpt\u{b3}", "COM\u{b2}.d"] {
			let made = fs::create_dir(verbatim_root.join(parent));
			if made.is_err() {
				println!("UNKNOWN: this runner made no directory called {parent:?}: {made:?}");
				continue;
			}
			read += 1;
			let verbatim = verbatim_root.join(parent).join("checkout");
			let plain = plain_root.join(parent).join("checkout");
			fs::create_dir(&verbatim).unwrap();
			fs::write(plain.join("which"), b"the checkout under a superscript name").unwrap();
			assert_eq!(
				fs::read_to_string(verbatim.join("which")).ok().as_deref(),
				Some("the checkout under a superscript name"),
				"Win32 did not reach the file under {parent:?} through its plain spelling"
			);
			assert!(
				git_opens(&plain_root, &plain.join("which")),
				"the installed git did not open a file under a directory called {parent:?}"
			);
			for operation in ["git clone", "git worktree add"] {
				let text = git_path_text(operation, &verbatim).unwrap_or_else(|err| {
					panic!("a checkout under {parent:?} was refused by {operation}: {err}")
				});
				assert!(
					text.ends_with(&format!("{parent}/checkout")) && !text.contains('?'),
					"{text} is not the plain spelling of the checkout under {parent:?}"
				);
			}
			is_refused_by_name(&verbatim_root, parent);
		}
		assert!(
			read > 0,
			"UNKNOWN: no directory with a superscript name could be made on this runner"
		);
	}

	/// Git for Windows reads a path as UTF-8, and a UTF-16 surrogate without
	/// its pair has no UTF-8 text, so a path holding one is refused, in
	/// either spelling, naming the surrogate; a lossy rendering would name
	/// the sibling ending in U+FFFD. The control: a character outside the
	/// Basic Multilingual Plane is a surrogate pair, Unicode text, and it is
	/// written for git as it is.
	#[cfg(windows)]
	#[test]
	fn a_path_with_an_unpaired_surrogate_is_refused_by_name() {
		use std::os::windows::ffi::OsStringExt;
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();
		is_written_for_git(&verbatim_root, "beside-\u{1f600}");
		let mut units: Vec<u16> = "beside-".encode_utf16().collect();
		units.push(0xdc00);
		let name = std::ffi::OsString::from_wide(&units);
		for root in [&plain_root, &verbatim_root] {
			for operation in ["git clone", "git worktree add"] {
				let path = root.join(&name);
				let said = git_path_text(operation, &path)
					.expect_err(&format!("{path:?} was written for {operation}"))
					.to_string();
				assert!(
					said.contains(r"\u{dc00}") && said.contains("cannot be given to git"),
					"the refusal of {path:?} must name the surrogate and the reason: {said}"
				);
			}
		}
	}

	/// A directory may be called COM1 or CONIN$ on Windows 11 and Server
	/// 2025, and Win32 reaches a file inside it, so a reader asked whether
	/// refusing a checkout under such a directory refuses an ordinary
	/// path. This row reads the answer: it writes through the plain
	/// spelling under the device-named directory, reads the bytes back
	/// through the verbatim one, and then asks the installed git to open
	/// the file. Git cannot (platform-checks run 52636226613: "fatal: could
	/// not open ... No such file or directory", exit 128), while the same
	/// call on a file under an ordinary directory of the same root exits 0.
	/// The refusal is therefore the answer the caller needs, and the row
	/// holds all three readings: Win32 reaches the file, git does not, and
	/// the path is refused by name.
	#[cfg(windows)]
	#[test]
	fn a_checkout_under_a_directory_named_for_a_device_is_refused_because_git_cannot_open_it() {
		let (_temp, plain_root, verbatim_root) = a_directory_in_both_spellings();

		// The control: git opens a file under an ordinary directory of this
		// same root, so a git leg that cannot fail is not read below.
		let ordinary = plain_root.join("ordinary-parent").join("checkout");
		fs::create_dir_all(&ordinary).unwrap();
		fs::write(ordinary.join("which"), b"the control").unwrap();
		assert!(
			git_opens(&plain_root, &ordinary.join("which")),
			"control: the installed git opens a file under an ordinary directory"
		);

		let mut read = 0;
		for parent in ["COM1", "CONIN$"] {
			let made = fs::create_dir(verbatim_root.join(parent));
			if made.is_err() {
				println!("UNKNOWN: this runner made no directory called {parent:?}: {made:?}");
				continue;
			}
			read += 1;
			let verbatim = verbatim_root.join(parent).join("checkout");
			let plain = plain_root.join(parent).join("checkout");
			fs::create_dir(&verbatim).unwrap();
			fs::write(plain.join("which"), b"the checkout under a device name").unwrap();
			assert_eq!(
				fs::read_to_string(verbatim.join("which")).ok().as_deref(),
				Some("the checkout under a device name"),
				"Win32 did not reach the file under {parent:?} through its plain spelling"
			);
			assert!(
				!git_opens(&plain_root, &plain.join("which")),
				"the installed git opened a file under a directory called {parent:?}, so this crate \
				 could hand git the path instead of refusing it"
			);
			for operation in ["git clone", "git worktree add"] {
				let refusal = git_path_text(operation, &verbatim)
					.expect_err(&format!("a checkout under {parent:?} was written for {operation}"));
				let said = refusal.to_string();
				assert!(
					said.contains("has no spelling git can open")
						&& said.contains("cannot be given to git"),
					"the refusal must name the reason: {said}"
				);
			}

			// The second control: a trailing dot in the component above the
			// leaf is refused by the trimming rule, which reads every
			// component as well.
			let dotted = verbatim_root.join(format!("{parent}.")).join("checkout");
			git_path_text("git clone", &dotted)
				.expect_err("a component with a trailing dot was written for git");
		}
		assert!(read > 0, "UNKNOWN: no directory named for a device could be made on this runner");
	}

	/// A destination named for a reserved device, under a directory that is
	/// there, in the four spellings Windows reads as the device: the name
	/// itself, the name with an extension, and each of those with a
	/// trailing dot or space, which Win32 drops. None of them may be
	/// written for git, whether or not anything of that name exists yet: a
	/// clone target and a worktree destination are named before they exist,
	/// and the ancestor proof says only that the directory above them is
	/// the one the caller meant.
	#[cfg(windows)]
	fn a_reserved_leaf_is_refused_by_name(alias: &str) {
		let temp = tempfile::tempdir().unwrap();
		let verbatim = fs::canonicalize(temp.path()).unwrap();
		assert!(
			verbatim.as_os_str().to_string_lossy().starts_with(r"\\?\"),
			"canonicalize answers the verbatim spelling: {}",
			verbatim.display()
		);

		// The control, in the same directory and read first: an ordinary
		// missing leaf is written for git, so a refusal below is the name
		// and not the missing file or the directory above it.
		let ordinary = git_path_text("git clone", &verbatim.join("ordinary.txt")).unwrap();
		assert!(ordinary.ends_with("/ordinary.txt") && !ordinary.contains('?'), "{ordinary}");

		for leaf in
			[alias.to_owned(), format!("{alias}.txt"), format!("{alias}."), format!("{alias} ")]
		{
			let named = verbatim.join(&leaf);
			let refused = git_path_text("git clone", &named).unwrap_err().to_string();
			assert!(
				refused.contains("cannot be given to git"),
				"the clone target {leaf} was written for git: {refused}"
			);
			let registered = git_path_text("git worktree add", &named)
				.unwrap_err()
				.to_string();
			assert!(
				registered.contains("cannot be given to git"),
				"the worktree destination {leaf} was written for git: {registered}"
			);
			assert!(
				!verbatim.join(leaf.trim_end_matches(['.', ' '])).exists(),
				"the refused name {leaf} was made on the way"
			);
		}

		// A name that only begins with the device is an ordinary name.
		let beside = git_path_text("git clone", &verbatim.join(format!("{alias}-backup")))
			.unwrap_or_else(|err| panic!("{alias}-backup is no device: {err}"));
		assert!(beside.ends_with("-backup"), "{beside}");
	}

	/// Windows 10 reads the ISO/IEC 8859-1 superscript digits as digits in a
	/// device name, so `COM¹` as the last component is the serial device, as
	/// `COM1` is. One row for each of the six names that reading adds.
	#[cfg(windows)]
	#[test]
	fn a_destination_named_com_superscript_one_is_refused_by_name() {
		a_reserved_leaf_is_refused_by_name("COM¹");
	}

	#[cfg(windows)]
	#[test]
	fn a_destination_named_com_superscript_two_is_refused_by_name() {
		a_reserved_leaf_is_refused_by_name("COM²");
	}

	#[cfg(windows)]
	#[test]
	fn a_destination_named_com_superscript_three_is_refused_by_name() {
		a_reserved_leaf_is_refused_by_name("COM³");
	}

	#[cfg(windows)]
	#[test]
	fn a_destination_named_lpt_superscript_one_is_refused_by_name() {
		a_reserved_leaf_is_refused_by_name("LPT¹");
	}

	#[cfg(windows)]
	#[test]
	fn a_destination_named_lpt_superscript_two_is_refused_by_name() {
		a_reserved_leaf_is_refused_by_name("LPT²");
	}

	#[cfg(windows)]
	#[test]
	fn a_destination_named_lpt_superscript_three_is_refused_by_name() {
		a_reserved_leaf_is_refused_by_name("LPT³");
	}

	/// The names this crate refused before the superscripts were read, in
	/// the same four spellings: they stay refused, in either case. This row
	/// passes at the head this round replaces as well, so a leg that reds
	/// the six rows above is a leg that could have passed.
	#[cfg(windows)]
	#[test]
	fn every_ascii_reserved_name_is_refused_by_name() {
		for alias in [
			"CON", "PRN", "AUX", "NUL", "COM1", "COM5", "COM9", "LPT1", "LPT5", "LPT9", "com1", "lpt9",
		] {
			a_reserved_leaf_is_refused_by_name(alias);
		}
	}

	/// Windows names files without case, and the superscript names are no
	/// different.
	#[cfg(windows)]
	#[test]
	fn a_lower_case_superscript_device_is_refused_by_name() {
		for alias in ["com¹", "com²", "com³", "lpt¹", "lpt²", "lpt³"] {
			a_reserved_leaf_is_refused_by_name(alias);
		}
	}

	/// A clone target and a worktree destination reach git as text of their
	/// own. An ordinary verbatim path has a plain spelling that opens the
	/// same directory, so it is written as that spelling, and the text git
	/// is given must reach the directory the caller named.
	#[cfg(windows)]
	#[test]
	fn git_path_text_takes_an_ordinary_verbatim_path() {
		let temp = tempfile::tempdir().unwrap();
		let verbatim = fs::canonicalize(temp.path()).unwrap();
		assert!(
			verbatim.as_os_str().to_string_lossy().starts_with(r"\\?\"),
			"canonicalize answers the verbatim spelling: {}",
			verbatim.display()
		);
		fs::write(verbatim.join("which"), "the named directory").unwrap();

		let written = git_path_text("git clone", &verbatim).unwrap();
		assert!(!written.contains(r"\\?\") && !written.contains("//?/"), "{written}");
		assert_eq!(
			fs::read_to_string(Path::new(&written.replace('/', "\\")).join("which")).unwrap(),
			"the named directory",
			"the text given to git opens another directory: {written}"
		);

		// A target that is not there yet is the clone case: the proof is read
		// on the directory it will be made in.
		let target = verbatim.join("clone-target");
		let named = git_path_text("git clone", &target).unwrap();
		assert!(named.ends_with("/clone-target"), "{named}");
		assert!(!named.contains('?'), "{named}");

		// The control: a name Win32 reads as another file is still refused,
		// wherever it sits in the path.
		let dotted = verbatim.join("checkout.");
		fs::create_dir(&dotted).unwrap();
		let refused = git_path_text("git clone", &dotted).unwrap_err().to_string();
		assert!(
			refused.contains("checkout.") && refused.contains("cannot be given to git"),
			"the refusal must name the path and the reason: {refused}"
		);
		let under = git_path_text("git worktree add", &dotted.join("inside"))
			.unwrap_err()
			.to_string();
		assert!(under.contains("cannot be given to git"), "{under}");
	}

	/// `MAX_PATH` is 260 UTF-16 units and counts the terminating null, so a
	/// plain spelling of 259 units is one Win32 carries and 260 is not. The
	/// boundary is read on all three lengths, since an off-by-one here
	/// either hands git a path it cannot open or keeps a verbatim one it
	/// could have taken.
	#[cfg(windows)]
	#[test]
	fn real_path_reads_the_win32_length_boundary_at_259() {
		use std::os::windows::ffi::OsStrExt;

		let temp = tempfile::tempdir().unwrap();
		let verbatim_root = fs::canonicalize(temp.path()).unwrap();
		let plain_root = real_path(temp.path()).unwrap();
		assert!(
			!plain_root
				.as_os_str()
				.to_string_lossy()
				.starts_with(r"\\?\"),
			"UNKNOWN: this runner's temporary root has no plain spelling, so no length boundary can \
			 be built under it: {}",
			plain_root.display()
		);
		let root_units = plain_root.as_os_str().encode_wide().count();

		// Components that bring the plain spelling to exactly `units`: each
		// one costs its own length and the separator before it.
		let spelled = |units: usize| {
			let mut left = units - root_units;
			let mut relative = PathBuf::new();
			while left > 201 {
				relative.push("x".repeat(200));
				left -= 201;
			}
			assert!(left >= 2, "the temporary root leaves no room for a component");
			relative.push("x".repeat(left - 1));
			relative
		};

		for (units, keeps_the_prefix) in [(258usize, false), (259, false), (260, true)] {
			let relative = spelled(units);
			let plain = plain_root.join(&relative);
			let verbatim = verbatim_root.join(&relative);
			assert_eq!(
				plain.as_os_str().encode_wide().count(),
				units,
				"the fixture built another length: {}",
				plain.display()
			);
			fs::create_dir_all(&verbatim).unwrap();

			let answer = real_path(&verbatim).unwrap();
			assert_eq!(
				answer.as_os_str().to_string_lossy().starts_with(r"\\?\"),
				keeps_the_prefix,
				"{units} units answered {}",
				answer.display()
			);
			if keeps_the_prefix {
				let refused = git_path_text("git clone", &answer).unwrap_err().to_string();
				assert!(refused.contains("cannot be given to git"), "{refused}");
			} else {
				assert_eq!(answer, plain);
				assert!(answer.is_dir(), "the plain answer reaches the directory");
			}
		}
	}

	/// The boundary against the binary itself: Git for Windows must open the
	/// longest plain spelling this crate hands it, 259 UTF-16 units. The
	/// path is given as an argument, which is how `git clone` and the
	/// worktree registration give it, and which is the call [`PLAIN_LIMIT`]
	/// bounds. A working directory is a different call with a lower bound
	/// (258, the row beside this one), so this row says nothing about one.
	/// A runner whose git cannot open the path leaves the rule unproved,
	/// and says so.
	#[cfg(windows)]
	#[test]
	fn git_opens_the_longest_plain_path_this_crate_gives_it() {
		use std::os::windows::ffi::OsStrExt;

		let temp = tempfile::tempdir().unwrap();
		let verbatim_root = fs::canonicalize(temp.path()).unwrap();
		let plain_root = real_path(temp.path()).unwrap();
		run_git(&plain_root, &["init", "-q", "-b", "main"]);

		// A file inside that repository whose plain spelling is 259 units.
		let mut relative = PathBuf::new();
		let mut left = 259 - plain_root.as_os_str().encode_wide().count();
		while left > 201 {
			relative.push("x".repeat(200));
			left -= 201;
		}
		relative.push("x".repeat(left - 1));
		let deep = plain_root.join(&relative);
		assert_eq!(deep.as_os_str().encode_wide().count(), 259);
		let verbatim = verbatim_root.join(&relative);
		fs::create_dir_all(verbatim.parent().unwrap()).unwrap();
		fs::write(&verbatim, "the one file\n").unwrap();

		let read = |path: &Path| {
			Command::new("git")
				.arg("-C")
				.arg(&plain_root)
				.arg("hash-object")
				.arg("--")
				.arg(path)
				.output()
				.unwrap()
		};
		// The control: the same call on a path that names nothing must fail,
		// so a pass below is git reading the file and not an empty answer.
		let missing = read(&plain_root.join("nothing"));
		assert!(!missing.status.success(), "git read a file that is not there: {missing:?}");

		let shown = read(&deep);
		assert!(
			shown.status.success(),
			"UNKNOWN: this runner's Git for Windows refused a 259-unit path ({}): {}",
			shown.status,
			String::from_utf8_lossy(&shown.stderr)
		);
		let id = String::from_utf8_lossy(&shown.stdout).trim().to_owned();
		let short = {
			let beside = plain_root.join("beside");
			fs::write(&beside, "the one file\n").unwrap();
			let out = read(&beside);
			assert!(out.status.success(), "{out:?}");
			String::from_utf8_lossy(&out.stdout).trim().to_owned()
		};
		assert_eq!(id, short, "git read other bytes through the 259-unit path");
	}

	/// A short-name (8.3) alias is a second spelling of one directory, so
	/// the answer must be the long one: the alias opens the same file, but
	/// no path comparison of this crate's holds between the two spellings,
	/// and a volume that stops keeping aliases loses it. The control that
	/// can fail is the marker file read through the answer, and the row
	/// stops with UNKNOWN where the runner keeps no alias to resolve.
	#[cfg(windows)]
	#[test]
	fn real_path_answers_a_short_name_alias_as_the_long_spelling() {
		let temp = tempfile::tempdir().unwrap();
		let plain = real_path(temp.path()).unwrap();
		fs::write(plain.join("which"), "the one directory").unwrap();

		let short = an_8_3_name_set_on(&plain);
		let Some(alias) = an_8_3_alias_of(&plain, &short, "which", "the one directory") else {
			println!(
				"UNKNOWN: this volume kept no 8.3 alias for {} and would set none, so the row read \
				 nothing",
				plain.display()
			);
			return;
		};

		let answer = real_path(&alias).unwrap();
		assert_eq!(
			answer,
			plain,
			"the alias {} answered as itself, not as the directory it names",
			alias.display()
		);
		assert_eq!(
			fs::read_to_string(answer.join("which")).unwrap(),
			"the one directory",
			"the answer opens another directory: {}",
			answer.display()
		);
	}

	/// Names an 8.3 alias for a directory with `fsutil file setshortname`,
	/// rather than read one from the volume. Short-name generation belongs
	/// to the volume, and on this image it answered the long name for
	/// about one read in twenty (platform-checks run 52621963875), so the
	/// fixture names the alias itself on every run. It is set through the
	/// directory's drive path: fsutil refuses it through a subst drive
	/// (exit 1 on every one of twenty repeats, platform-checks run
	/// 52651723510). A short name is unique within its parent, and rows in
	/// other processes may ask in the same parent, so the name carries this
	/// process's id: eight hex digits are a valid 8.3 name.
	#[cfg(windows)]
	fn an_8_3_name_set_on(directory: &Path) -> String {
		let short = format!("{:08X}", std::process::id());
		let asked = Command::new("fsutil")
			.args(["file", "setshortname"])
			.arg(directory)
			.arg(&short)
			.output()
			.unwrap();
		println!(
			"fsutil file setshortname {} {short}: {} {} {}",
			directory.display(),
			asked.status,
			String::from_utf8_lossy(&asked.stdout).trim(),
			String::from_utf8_lossy(&asked.stderr).trim()
		);
		short
	}

	/// The 8.3 alias of `directory` as cmd reads it, read back through a
	/// file inside the directory before any row asserts on it. Where the
	/// alias is not the one `short` names, that is said; where there is no
	/// alias at all, this answers None and the row says UNKNOWN and stops:
	/// nothing read is no defect found.
	#[cfg(windows)]
	fn an_8_3_alias_of(
		directory: &Path,
		short: &str,
		marker_path: &str,
		marker: &str,
	) -> Option<PathBuf> {
		use std::{ffi::OsString, os::windows::process::CommandExt};

		// `for %I in ("path") do @echo %~sI` is cmd's own short-name read.
		let mut read = OsString::from("for %I in (\"");
		read.push(directory);
		read.push("\") do @echo %~sI");
		let shown = Command::new("cmd")
			.args(["/D", "/C"])
			.raw_arg(read)
			.output()
			.unwrap();
		assert!(
			shown.status.success(),
			"cmd read no short name: {}",
			String::from_utf8_lossy(&shown.stderr)
		);
		let alias = PathBuf::from(String::from_utf8_lossy(&shown.stdout).trim());
		let set_here = alias
			.file_name()
			.is_some_and(|name| name.eq_ignore_ascii_case(short));
		println!(
			"the alias of {} read back is {} ({})",
			directory.display(),
			alias.display(),
			if set_here {
				"the one set here"
			} else {
				"not the one set here"
			}
		);
		if alias == directory {
			return None;
		}
		assert_eq!(
			fs::read_to_string(alias.join(marker_path)).ok().as_deref(),
			Some(marker),
			"control: the alias {} reaches the directory it names",
			alias.display()
		);
		Some(alias)
	}

	/// A `subst` mapping, taken away whichever assertion ends the row, and
	/// only where the letter still answers the directory this row mapped:
	/// a letter freed earlier belongs to whoever took it next.
	#[cfg(windows)]
	struct Mapping {
		drive:       String,
		marker_path: String,
		marker:      String,
	}

	#[cfg(windows)]
	impl Mapping {
		fn answers_this_row(&self) -> bool {
			let root = PathBuf::from(format!("{}\\", self.drive));
			fs::read_to_string(root.join(&self.marker_path))
				.ok()
				.as_deref()
				== Some(self.marker.as_str())
		}
	}

	#[cfg(windows)]
	impl Drop for Mapping {
		fn drop(&mut self) {
			if self.answers_this_row() {
				let _ = Command::new("subst")
					.args([self.drive.as_str(), "/d"])
					.output();
			}
		}
	}

	/// A free drive letter mapped to `plain`, with the root it answers. A
	/// drive letter is a name of the whole machine and nextest gives each
	/// row and each repeat its own process, so the claim is the mapping
	/// itself: `subst` fails on a letter another process holds, and this
	/// never reads a letter as free and maps it afterwards. The mapping is
	/// then read back through the marker the row wrote, and a letter that
	/// answers anything else is left alone and the next one tried.
	#[cfg(windows)]
	fn a_subst_drive(plain: &Path, marker_path: &str, marker: &str) -> (Mapping, PathBuf) {
		for letter in ('D'..='Z').rev() {
			let drive = format!("{letter}:");
			let made = Command::new("subst")
				.arg(&drive)
				.arg(plain)
				.output()
				.unwrap();
			if !made.status.success() {
				continue;
			}
			let mapping = Mapping {
				drive:       drive.clone(),
				marker_path: marker_path.to_owned(),
				marker:      marker.to_owned(),
			};
			if mapping.answers_this_row() {
				return (mapping, PathBuf::from(format!("{drive}\\")));
			}
			drop(mapping);
		}
		panic!("UNKNOWN: no drive letter on this runner could be mapped to this row's directory");
	}

	/// The other half of the subst fix: a row gives back a drive letter only
	/// while that letter still answers the directory the row mapped. Once a
	/// letter is freed, another row may take it, and a give-back by letter
	/// alone would take that row's mapping away under it. The row frees its
	/// own letter, maps the same letter to a second directory as another
	/// row would, and then lets its own mapping go: the letter must still
	/// answer the second directory, and the second mapping's own give-back
	/// must free it.
	#[cfg(windows)]
	#[test]
	fn a_subst_mapping_is_given_back_only_while_its_letter_answers_this_row() {
		let first = tempfile::tempdir().unwrap();
		let first_plain = real_path(first.path()).unwrap();
		// Each marker names its own directory, so no row in another process
		// writes the same one.
		let first_marker = format!("the first directory {}", first_plain.display());
		fs::write(first_plain.join("which"), &first_marker).unwrap();
		let second = tempfile::tempdir().unwrap();
		let second_plain = real_path(second.path()).unwrap();
		let second_marker = format!("the second directory {}", second_plain.display());
		fs::write(second_plain.join("which"), &second_marker).unwrap();

		let (mapping, root) = a_subst_drive(&first_plain, "which", &first_marker);
		let drive = mapping.drive.clone();
		let freed = Command::new("subst")
			.args([drive.as_str(), "/d"])
			.output()
			.unwrap();
		assert!(
			freed.status.success(),
			"control: {drive} was not freed: {}",
			String::from_utf8_lossy(&freed.stderr)
		);
		let taken = Command::new("subst")
			.arg(&drive)
			.arg(&second_plain)
			.output()
			.unwrap();
		if !taken.status.success() {
			println!("UNKNOWN: another process took {drive} first, so the row read nothing");
			return;
		}
		let other = Mapping {
			drive:       drive.clone(),
			marker_path: "which".to_owned(),
			marker:      second_marker.clone(),
		};
		assert_eq!(
			fs::read_to_string(root.join("which")).ok().as_deref(),
			Some(second_marker.as_str()),
			"control: {drive} answers the second directory"
		);

		drop(mapping);
		assert_eq!(
			fs::read_to_string(root.join("which")).ok().as_deref(),
			Some(second_marker.as_str()),
			"letting this row's mapping go took {drive} away from the row that holds it now"
		);

		drop(other);
		assert_ne!(
			fs::read_to_string(root.join("which")).ok().as_deref(),
			Some(second_marker.as_str()),
			"control: the holder's own give-back frees {drive}"
		);
	}

	/// A `subst` drive is a third spelling, and the shortest-lived one: the
	/// letter is one process's mapping, which `subst /d` takes away. The
	/// answer must name the directory on its own volume, and the control
	/// that can fail reads the marker through the answer after the mapping
	/// is gone.
	#[cfg(windows)]
	#[test]
	fn real_path_answers_a_subst_drive_as_the_directory_it_names() {
		let temp = tempfile::tempdir().unwrap();
		let plain = real_path(temp.path()).unwrap();
		// The marker names this row's own directory, so no row in another
		// process writes the same one: the drive letter is the whole
		// machine's, and only the marker says whose directory it answers.
		let marker = format!("the named directory {}", plain.display());
		fs::write(plain.join("which"), &marker).unwrap();

		let (mapping, alias) = a_subst_drive(&plain, "which", &marker);
		assert_eq!(
			fs::read_to_string(alias.join("which")).unwrap(),
			marker,
			"control: the drive reaches the directory"
		);

		let answer = real_path(&alias).unwrap();
		assert_eq!(
			answer,
			plain,
			"the drive {} answered as itself, not as the directory it names",
			alias.display()
		);

		drop(mapping);
		// Another row may take the freed letter at once (platform-checks run
		// 52655424019), so the control reads that the letter no longer answers
		// this row's directory, not that it answers nothing.
		assert_ne!(
			fs::read_to_string(alias.join("which")).ok().as_deref(),
			Some(marker.as_str()),
			"control: the mapping is gone, so {} no longer reaches this row's directory",
			alias.display()
		);
		assert_eq!(
			fs::read_to_string(answer.join("which")).unwrap(),
			marker,
			"the answer did not outlive the mapping: {}",
			answer.display()
		);
	}

	/// The other Win32 bound, and why it is not [`PLAIN_LIMIT`]: a path
	/// given to a call that opens it may be 259 units (`MAX_PATH` counts
	/// the terminating null), but a working directory may not, because the
	/// current directory keeps room for a trailing separator as well
	/// (`MAX_PATH - 2`, so 258). The verbatim prefix does not lift that
	/// bound: it is the plain length that is read, so a 262-unit verbatim
	/// spelling of a 258-unit directory starts a process and a 263-unit one
	/// of a 259-unit directory does not.
	///
	/// What matters to this crate is the band where the two disagree — the
	/// verbatim spelling can be a working directory and the plain one
	/// cannot — since a plain answer there would be a directory no git
	/// could be started in. A reader measured every length from 200 to 262
	/// units and found that band empty (platform-checks run 52555103634,
	/// row `probe_measurement_win32_working_directory_lengths`: plain 258
	/// starts and plain 259 does not, verbatim 262 starts and verbatim 263
	/// does not). This row keeps it empty, and says UNKNOWN where the sweep
	/// crosses no boundary at all.
	#[cfg(windows)]
	#[test]
	fn no_length_answers_plain_where_only_the_verbatim_spelling_starts_a_process() {
		use std::os::windows::ffi::OsStrExt;

		let temp = tempfile::tempdir().unwrap();
		let verbatim_root = fs::canonicalize(temp.path()).unwrap();
		let plain_root = real_path(temp.path()).unwrap();
		let root_units = plain_root.as_os_str().encode_wide().count();
		let starts_in = |dir: &Path| {
			Command::new("cmd")
				.args(["/D", "/C", "exit", "0"])
				.current_dir(dir)
				.output()
				.is_ok_and(|out| out.status.success())
		};

		let mut readings = Vec::new();
		for units in [200usize, 240, 254, 258, 259, 260, 262] {
			assert!(units > root_units + 1, "UNKNOWN: the temporary root is {root_units} units");
			let mut left = units - root_units;
			let mut relative = PathBuf::new();
			while left > 201 {
				relative.push("x".repeat(200));
				left -= 201;
			}
			relative.push("x".repeat(left - 1));
			let plain = plain_root.join(&relative);
			let verbatim = verbatim_root.join(&relative);
			fs::create_dir_all(&verbatim).unwrap();
			readings.push((
				units,
				starts_in(&plain),
				starts_in(&verbatim),
				real_path(&verbatim).unwrap() == plain,
			));
		}

		// The control: at 200 units a process starts in either spelling and
		// the plain one is answered. A runner that starts nothing, or whose
		// temporary root has no plain spelling, fails here rather than
		// reading an empty band as a pass.
		assert_eq!(
			readings[0],
			(200, true, true, true),
			"control: at 200 units (plain starts, verbatim starts, plain answered); read {readings:?}"
		);
		assert!(
			readings.iter().any(|&(_, plain_cwd, ..)| !plain_cwd),
			"UNKNOWN: a process started at every length swept, so no boundary was crossed: \
			 {readings:?}"
		);
		let band: Vec<_> = readings
			.iter()
			.filter(|&&(_, plain_cwd, verbatim_cwd, answered_plain)| {
				verbatim_cwd && !plain_cwd && answered_plain
			})
			.collect();
		assert!(
			band.is_empty(),
			"a plain answer that is no working directory, where the verbatim spelling is one: \
			 {band:?}"
		);
		// The prefix does not lift the bound, which is what keeps that band
		// empty: both spellings of one directory start a process, or neither
		// does.
		for &(units, plain_cwd, verbatim_cwd, _) in &readings {
			assert_eq!(
				plain_cwd, verbatim_cwd,
				"at {units} units the two spellings of one directory differ as working directories"
			);
		}
	}

	/// The two aliased spellings together, which no row read separately: an
	/// 8.3 short name inside a `subst` drive. The answer must be the long
	/// spelling on the volume that holds the directory, so it outlives the
	/// mapping; a reader probed this and found no defect (platform-checks
	/// run 52556974053), and the row keeps it.
	#[cfg(windows)]
	#[test]
	fn real_path_answers_a_short_name_in_a_subst_drive_as_the_directory_it_names() {
		let temp = tempfile::tempdir().unwrap();
		let plain = real_path(temp.path()).unwrap();
		// A name long enough that the volume keeps an 8.3 alias for it.
		let named = plain.join("a checkout of the monorepo");
		fs::create_dir(&named).unwrap();
		// The marker names this row's own directory, so no row in another
		// process writes the same one.
		let marker = format!("the named directory inside the drive {}", named.display());
		fs::write(named.join("which"), &marker).unwrap();
		let short = an_8_3_name_set_on(&named);

		let (mapping, drive_root) =
			a_subst_drive(&plain, "a checkout of the monorepo\\which", &marker);

		let in_drive = drive_root.join("a checkout of the monorepo");
		assert!(
			fs::read_to_string(in_drive.join("which")).is_ok(),
			"control: the drive reaches the named directory before the alias is read"
		);
		let Some(alias) = an_8_3_alias_of(&in_drive, &short, "which", &marker) else {
			println!(
				"UNKNOWN: this volume kept no 8.3 alias for {} and would set none, so the row read \
				 nothing",
				in_drive.display()
			);
			return;
		};

		let answer = real_path(&alias).unwrap();
		assert_eq!(
			answer,
			named,
			"the short name {} in the drive answered as itself, not as the directory it names",
			alias.display()
		);

		drop(mapping);
		// Another row may take the freed letter at once, so the control reads
		// that the alias no longer answers this row's directory.
		assert_ne!(
			fs::read_to_string(alias.join("which")).ok().as_deref(),
			Some(marker.as_str()),
			"control: the mapping is gone, so {} no longer reaches this row's directory",
			alias.display()
		);
		assert_eq!(
			fs::read_to_string(answer.join("which")).unwrap(),
			marker,
			"the answer did not outlive the mapping: {}",
			answer.display()
		);
	}

	/// A junction is Windows's `cd ~/app` through `~/app -> ~/monorepo/…`: the
	/// spelled parents hold no `.git`, so discovery answers with the real path,
	/// and every git call of that repository then runs in it. The answer must
	/// be a path the git binary accepts, not `fs::canonicalize`'s verbatim one.
	#[cfg(windows)]
	#[test]
	fn discovery_through_a_junction_answers_a_path_git_accepts() {
		let temp = tempfile::tempdir().unwrap();
		let repo = temp.path().join("monorepo");
		let target = repo.join("projects").join("app");
		fs::create_dir_all(&target).unwrap();
		run_git(&repo, &["init", "-q", "-b", "main"]);
		let link = temp.path().join("app");
		junction(&link, &target);

		let info = discover_info(&link)
			.unwrap()
			.expect("the checkout the junction leads into");
		let shown = Command::new("git")
			.current_dir(&info.repo_root)
			.args(["rev-parse", "--show-toplevel"])
			.output()
			.unwrap();
		assert!(
			shown.status.success(),
			"git in the discovered root {}: {}",
			info.repo_root.display(),
			String::from_utf8_lossy(&shown.stderr)
		);
		assert!(
			!info
				.repo_root
				.as_os_str()
				.to_string_lossy()
				.starts_with(r"\\?\"),
			"discovery answered the verbatim path git refuses: {}",
			info.repo_root.display()
		);
		assert_eq!(
			fs::canonicalize(String::from_utf8_lossy(&shown.stdout).trim()).unwrap(),
			fs::canonicalize(&repo).unwrap(),
			"git reached the checkout the junction leads into"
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
		// `git commit` starts a detached auto maintenance whose worktree-prune
		// task removes a `worktrees/<id>` directory that has neither `locked` nor
		// `gitdir`, as a worktree add (git's or ours) has for a moment between
		// its `mkdir` and its lock.
		run_git(&main, &["config", "maintenance.auto", "false"]);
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
		run_git(&main, &["config", "maintenance.auto", "false"]);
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
