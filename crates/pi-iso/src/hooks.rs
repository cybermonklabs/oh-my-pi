//! The `post-checkout` hook of a new linked worktree, run as `git worktree
//! add` runs it (`builtin/worktree.c`, `hook.c`, `run-command.c`, Git 2.47).
//!
//! rcopy registers its worktree with `--no-checkout` under the registration
//! lock and checks it out afterwards, so git's add runs no hook; this module
//! runs it in the add's place, outside the lock. Not through `git hook run`,
//! which leaves `GIT_DIR` (the new worktree's registration) set for the hook
//! and resolves a relative `core.hooksPath` against the new checkout. What the
//! add gives its hook, and so what it gets here:
//!
//! - the file `find_hook` finds: `<hooks dir>/post-checkout` (or with `.exe` on
//!   Windows), executable (on Windows any file: Git for Windows' `access`
//!   ignores `X_OK`). The hooks dir is what `git rev-parse --git-path hooks`
//!   prints in the source checkout, where the add runs: `core.hooksPath` (a
//!   relative one against the source checkout's root) or the common dir's
//!   `hooks`. No hook, or one that is not executable, runs nothing;
//! - argv `<hook path> <null id> <commit> 1`, cwd the new checkout, stdin
//!   empty;
//! - the add's environment without `GIT_DIR` and `GIT_WORK_TREE`. omp starts
//!   its git without any repository-local variable (`crate::git_process`), so
//!   that is omp's environment without them, plus what git sets for its
//!   children: `GIT_EXEC_PATH`, `PATH` led by the exec path, and an empty
//!   `GIT_PREFIX`;
//! - a script without `#!` runs under `/bin/sh` (git's `ENOEXEC` fallback); on
//!   Windows its `#!` line names the interpreter, looked up on that `PATH` as
//!   Git for Windows' `parse_interpreter` does, and else beside git;
//! - its exit status is the add's: a hook that fails fails the start.

use std::{
	ffi::{OsStr, OsString},
	path::{Path, PathBuf},
	process::{Command, Output, Stdio},
	sync::LazyLock,
};

use crate::{
	IsoError, IsoResult,
	git_process::clear_local_git_env,
	rcopy::{HOOK_LIMITS, RunFailure, run_command},
};

/// What `git --exec-path` prints, read once per process; `None` when git
/// cannot say.
static EXEC_PATH: LazyLock<Option<OsString>> = LazyLock::new(|| {
	let mut cmd = Command::new("git");
	clear_local_git_env(&mut cmd);
	let output = cmd.arg("--exec-path").stdin(Stdio::null()).output().ok()?;
	let text = String::from_utf8(output.stdout).ok()?;
	let path = text.trim_end_matches(['\r', '\n']);
	(output.status.success() && !path.is_empty()).then(|| OsString::from(path))
});

/// Separator of `PATH` entries.
const PATH_SEPARATOR: &str = if cfg!(windows) { ";" } else { ":" };

/// Run the `post-checkout` hook of the checkout `source` for a new linked
/// worktree of it at `checkout` with `head` checked out, as `git worktree add`
/// run in `source` runs it. `None` when there is no hook to run; otherwise
/// its output, exit status included.
pub fn run_post_checkout(source: &Path, checkout: &Path, head: &str) -> IsoResult<Option<Output>> {
	run_post_checkout_hook(&crate::rcopy::post_checkout_hook_path(source)?, checkout, head)
}

/// Run the `post-checkout` hook at `hook` (where `git rev-parse --git-path
/// hooks/post-checkout` in the source checkout points, made absolute against
/// that checkout's root) for a new worktree at `checkout` with `head` checked
/// out. `None` when there is no hook to run; otherwise its output, exit status
/// included, for the caller to fail on.
pub(crate) fn run_post_checkout_hook(
	hook: &Path,
	checkout: &Path,
	head: &str,
) -> IsoResult<Option<Output>> {
	let Some(hook) = runnable(hook) else {
		return Ok(None);
	};
	let null = "0".repeat(head.len());
	let args = [OsStr::new(&null), OsStr::new(head), OsStr::new("1")];
	let label = format!("post-checkout hook {}", hook.display());
	let run = |program: &Path, leading: Option<&Path>| {
		let mut cmd = Command::new(program);
		hook_environment(&mut cmd);
		cmd.args(leading).args(args).current_dir(checkout);
		run_command(cmd, &label, None, HOOK_LIMITS, Command::spawn)
	};
	#[cfg(windows)]
	let result = match interpreter(&hook) {
		Some(interpreter) => run(&interpreter, Some(&script_argument(&hook))),
		None => run(&hook, None),
	};
	#[cfg(not(windows))]
	let result = match run(&hook, None) {
		#[cfg(unix)]
		Err(RunFailure::Spawn(err)) if err.raw_os_error() == Some(libc::ENOEXEC) => {
			run(Path::new("/bin/sh"), Some(&hook))
		},
		result => result,
	};
	result.map(Some).map_err(|failure| match failure {
		RunFailure::Spawn(err) => IsoError::other(format!("start the {label}: {err}")),
		RunFailure::Run(err) => err,
	})
}

/// The environment of the hook: this process's, without any repository-local
/// Git variable, with what git sets for the processes it starts.
fn hook_environment(cmd: &mut Command) {
	clear_local_git_env(cmd);
	if let Some(exec_path) = EXEC_PATH.as_ref() {
		let mut path = exec_path.clone();
		path.push(PATH_SEPARATOR);
		match std::env::var_os("PATH") {
			Some(old) => path.push(old),
			None => path.push("/usr/local/bin:/usr/bin:/bin"),
		}
		cmd.env("PATH", path).env("GIT_EXEC_PATH", exec_path);
	}
	cmd.env("GIT_PREFIX", "");
}

/// The hook file `find_hook` would run for `hook`, if any.
fn runnable(hook: &Path) -> Option<PathBuf> {
	#[cfg(unix)]
	{
		use std::os::unix::ffi::OsStrExt as _;
		let path = std::ffi::CString::new(hook.as_os_str().as_bytes()).ok()?;
		// SAFETY: `path` is a NUL-terminated string that outlives the call.
		(unsafe { libc::access(path.as_ptr(), libc::X_OK) } == 0).then(|| hook.to_path_buf())
	}
	#[cfg(not(unix))]
	{
		if hook.exists() {
			return Some(hook.to_path_buf());
		}
		let mut exe = hook.as_os_str().to_owned();
		exe.push(".exe");
		let exe = PathBuf::from(exe);
		exe.exists().then_some(exe)
	}
}

/// The program Git for Windows runs `hook` with (`parse_interpreter`,
/// `compat/mingw.c`): the interpreter its `#!` line names (the name after the
/// line's last `/`, or else its last `\`, up to a space), looked up as git
/// looks it up: on git's `PATH`, which the exec path leads, followed by what
/// the `cmd\git.exe` launcher puts first (`<prefix>\bin`, `<install>\usr\bin`),
/// then this process's `PATH`. `None` for a `.exe` or a file without that
/// line, which runs itself.
#[cfg(windows)]
fn interpreter(hook: &Path) -> Option<PathBuf> {
	use std::io::Read as _;
	if hook
		.extension()
		.is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
	{
		return None;
	}
	let mut head = [0u8; 99];
	let read = std::fs::File::open(hook)
		.and_then(|mut file| file.read(&mut head))
		.ok()?;
	let head = &head[..read];
	if read < 4 || !head.starts_with(b"#!") {
		return None;
	}
	let line = &head[..head.iter().position(|&b| b == b'\r' || b == b'\n')?];
	let rest = &line[2..];
	let slash = rest
		.iter()
		.rposition(|&b| b == b'/')
		.or_else(|| rest.iter().rposition(|&b| b == b'\\'))?;
	let name = rest[slash + 1..].split(|&b| b == b' ').next()?;
	let name = std::str::from_utf8(name).ok()?;
	let file = format!("{name}.exe");
	let mut dirs: Vec<PathBuf> = Vec::new();
	if let Some(exec_path) = EXEC_PATH.as_ref().map(Path::new) {
		dirs.push(exec_path.to_path_buf());
		// `<install>/<prefix>/libexec/git-core`.
		if let Some(prefix) = exec_path.ancestors().nth(2) {
			dirs.push(prefix.join("bin"));
		}
		if let Some(install) = exec_path.ancestors().nth(3) {
			dirs.push(install.join("usr").join("bin"));
			dirs.push(install.join("bin"));
		}
	}
	if let Some(path) = std::env::var_os("PATH") {
		dirs.extend(std::env::split_paths(&path));
	}
	dirs
		.into_iter()
		.map(|dir| dir.join(&file))
		.find(|candidate| candidate.is_file())
}

/// `hook` as Git for Windows hands it to the interpreter: with forward
/// slashes, as git spells its paths, and without the `\\?\` prefix of a
/// canonical path. The MSYS runtime of Git's `sh` reads a backslash in an
/// argument as an escape, and cannot open a `\\?\` path.
#[cfg(windows)]
fn script_argument(hook: &Path) -> PathBuf {
	if !hook.as_os_str().is_empty() {
		return hook.to_path_buf();
	}
	let Some(text) = hook.to_str() else {
		return hook.to_path_buf();
	};
	let text = match text.strip_prefix(r"\\?\UNC\") {
		Some(share) => format!(r"\\{share}"),
		None => text.strip_prefix(r"\\?\").unwrap_or(text).to_owned(),
	};
	PathBuf::from(text.replace('\\', "/"))
}
