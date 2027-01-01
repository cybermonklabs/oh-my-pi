//! The deliberately small git-CLI escape hatch.
//!
//! Three categories are allowed to spawn `git`, per the hybrid policy:
//! - **Credential-bound network transfers** — clone/fetch/push must reuse the
//!   user's ssh config and credential helpers, which are subprocess-based by
//!   design; no library reaches auth parity (and gitoxide has no send-pack).
//! - **Reftable ref access** — no in-process reftable implementation exists.
//! - **Whole-worktree status/untracked walks** — a subprocess contains gitoxide
//!   worker-thread spawn failures under host resource exhaustion.
//!
//! The runner ports the hardened subprocess contract of the TS wrapper:
//! non-interactive env (`GIT_TERMINAL_PROMPT=0`, askpass rejection, `LC_ALL`
//! handling), `--no-optional-locks` for reads, fsmonitor/untracked-cache
//! disabled for writes, ambient `GIT_DIR`-family vars stripped, bounded output
//! capture, bounded post-exit pipe draining, and deadline + SIGTERM→SIGKILL
//! termination of git and the processes it started on both the async and sync
//! runners (git releases its lock files from its SIGTERM handler only). Reads
//! also run no fsmonitor hook, signature checker or remote transport the
//! repository's config names.

#[cfg(unix)]
use std::os::fd::AsRawFd as AsRawPipe;
#[cfg(windows)]
use std::os::windows::io::AsRawHandle as AsRawPipe;
use std::{
	ffi::OsStr,
	path::Path,
	process::Stdio,
	sync::{Arc, Mutex},
	time::Duration,
};

use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

use super::GitRepo;
use crate::{
	error::{Error, Result},
	types::{CloneOptions, PushOptions},
};

/// Default deadline for local git plumbing via the fallback runner.
pub const COMMAND_TIMEOUT: Duration = Duration::from_mins(5);
/// Default deadline for network transfers (`clone`/`fetch`/`push`); large-repo
/// transfers legitimately outlive [`COMMAND_TIMEOUT`].
pub const NETWORK_TIMEOUT: Duration = Duration::from_mins(30);
/// Deadline for synchronous plumbing on render paths (reftable HEAD reads):
/// a stalled invocation degrades instead of freezing the UI.
pub const SYNC_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum captured bytes per stream before truncation.
pub const OUTPUT_LIMIT_BYTES: usize = 8 * 1024 * 1024;

/// `-c` value that turns fsmonitor off. Git before 2.36 has no boolean here and
/// would run `false` as a hook; every release takes an empty value as unset.
pub(crate) const FSMONITOR_OFF: &str = "core.fsmonitor=";

const TERMINATE_GRACE: Duration = Duration::from_secs(5);
/// Descendants can retain the pipes after git exits; do not wait for their EOF.
const DRAIN_GRACE: Duration = Duration::from_secs(1);
/// Idle synchronous readers must notice output collection without waiting for
/// EOF.
const READER_POLL_INTERVAL: Duration = Duration::from_millis(50);
/// Appended to capped subprocess output; callers must never treat it as
/// complete data.
pub(crate) const TRUNCATION_MARKER: &str =
	"\n[git subprocess output truncated at the capture limit]\n";

/// Publish each chunk so a bounded drain can return the bytes already captured.
#[derive(Default)]
struct OutputCapture {
	retained:  Vec<u8>,
	truncated: bool,
	closed:    bool,
}

impl OutputCapture {
	/// Stop a reader once its caller has collected the output.
	fn append(&mut self, bytes: &[u8], limit: usize) -> bool {
		if self.closed {
			return false;
		}
		if !self.truncated {
			let keep = bytes.len().min(limit - self.retained.len());
			self.retained.extend_from_slice(&bytes[..keep]);
			self.truncated = keep < bytes.len();
		}
		true
	}

	fn take(&mut self) -> String {
		self.closed = true;
		let mut text = String::from_utf8_lossy_owned(std::mem::take(&mut self.retained));
		if self.truncated {
			text.push_str(TRUNCATION_MARKER);
		}
		text
	}
}

/// Captured result of a completed git invocation.
#[derive(Debug, Clone)]
pub(crate) struct CliOutput {
	/// Process exit code (`124` designates a deadline kill).
	pub exit_code: i32,
	/// Captured stdout, possibly truncated.
	pub stdout:    String,
	/// Captured stderr, possibly truncated.
	pub stderr:    String,
}

impl CliOutput {
	/// Convert a non-zero exit into [`Error::Cli`].
	pub fn into_checked(self, args: &[String]) -> Result<Self> {
		if self.exit_code == 0 {
			return Ok(self);
		}
		Err(Error::Cli {
			command:   format!("git {}", args.join(" ")),
			exit_code: self.exit_code,
			stdout:    self.stdout,
			stderr:    self.stderr,
		})
	}
}

/// Options for one fallback invocation.
#[derive(Debug, Default)]
pub(crate) struct RunOptions {
	/// Run as [`Access::Read`] instead of [`Access::Write`].
	pub read_only: bool,
	/// Deadline; [`COMMAND_TIMEOUT`] when unset.
	pub timeout:   Option<Duration>,
	/// Bytes piped to stdin (commit messages, `update-ref --stdin` scripts).
	pub stdin:     Option<Vec<u8>>,
	/// Cooperative cancellation: git and the processes it started are
	/// terminated when triggered, and a token triggered before the call starts
	/// no git.
	pub cancel:    Option<CancellationToken>,
}

/// What an invocation does to the repository, which decides the config it is
/// pinned to.
#[derive(Debug, Clone, Copy)]
enum Access<'a> {
	/// Reads it, without running a program its config names.
	Read,
	/// Runs `git status` with the overrides of a
	/// [`StatusGuard`](super::passive::StatusGuard).
	Status(&'a [String]),
	/// Changes it on the user's behalf.
	Write,
}

/// Build the hardened argv prefix.
///
/// Reads get `--no-optional-locks`, which already keeps them from rewriting
/// the index, so status keeps the built-in fsmonitor and the untracked cache: a
/// whole-worktree status on a large repo polled by every open session is far
/// cheaper with both. Other reads gain nothing from fsmonitor, so they pin it
/// off rather than find out whether it is a hook. Writes pin both off so a
/// transient subprocess never mutates fsmonitor/untracked-cache state in the
/// index.
fn hardened_args(args: &[String], access: Access<'_>) -> Vec<String> {
	let mut out = Vec::with_capacity(args.len() + 5);
	if !matches!(access, Access::Write) && !args.iter().any(|arg| arg == "--no-optional-locks") {
		out.push("--no-optional-locks".to_owned());
	}
	let mut pin = |value: &str| out.extend(["-c".to_owned(), value.to_owned()]);
	match access {
		Access::Read => [FSMONITOR_OFF, "log.showSignature=false"]
			.into_iter()
			.for_each(pin),
		Access::Status(overrides) => overrides.iter().for_each(|value| pin(value)),
		Access::Write => [FSMONITOR_OFF, "core.untrackedCache=false"]
			.into_iter()
			.for_each(pin),
	}
	out.extend(args.iter().cloned());
	out
}

/// Environment sink for the two command builders. `std::process::Command` and
/// `tokio::process::Command` share no trait, and duplicating the contract per
/// builder is how the synchronous path silently lost the `LC_ALL` removal that
/// [`is_dubious_ownership`] depends on.
trait EnvSink {
	fn set(&mut self, key: &str, value: &str);
	fn unset(&mut self, key: &str);
}

impl EnvSink for std::process::Command {
	fn set(&mut self, key: &str, value: &str) {
		self.env(key, value);
	}

	fn unset(&mut self, key: &str) {
		self.env_remove(key);
	}
}

impl EnvSink for tokio::process::Command {
	fn set(&mut self, key: &str, value: &str) {
		self.env(key, value);
	}

	fn unset(&mut self, key: &str) {
		self.env_remove(key);
	}
}

/// Apply the non-interactive environment contract to a command builder:
/// prompts rejected, editors disabled, ambient repo-location and pathspec
/// overrides stripped, `LC_MESSAGES=C` for parseable errors while preserving a
/// UTF-8 character locale. `LC_ALL` must go: it outranks `LC_MESSAGES`, so
/// leaving it inherited would hand back localized diagnostics.
///
/// The `*_PATHSPECS` variables are global pathspec modes, so an inherited
/// `GIT_LITERAL_PATHSPECS=1` would make the `:(literal)` magic this crate
/// builds match a filename containing that prefix (i.e. nothing), and
/// `GIT_ICASE_PATHSPECS=1` would match case variants the caller did not ask
/// for. Explicit magic is only explicit once they are gone.
///
/// `GIT_CONFIG` redirects `git config` and no other command, so config listed
/// under it would not be the config the next command runs with.
fn apply_env(cmd: &mut impl EnvSink) {
	for stripped in [
		"GIT_CONFIG",
		"GIT_DIR",
		"GIT_COMMON_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_LITERAL_PATHSPECS",
		"GIT_GLOB_PATHSPECS",
		"GIT_NOGLOB_PATHSPECS",
		"GIT_ICASE_PATHSPECS",
	] {
		cmd.unset(stripped);
	}
	if let Some(lc_all) = std::env::var_os("LC_ALL") {
		let lc_all = lc_all.to_string_lossy().into_owned();
		if is_utf8_locale(&lc_all) {
			cmd.set("LC_CTYPE", &lc_all);
		}
	}
	cmd.unset("LC_ALL");
	cmd.set("LC_MESSAGES", "C");
	cmd.set("GIT_OPTIONAL_LOCKS", "0");
	cmd.set("GIT_ASKPASS", "true");
	cmd.set("GIT_EDITOR", "true");
	cmd.set("GIT_TERMINAL_PROMPT", "0");
	cmd.set("SSH_ASKPASS", "false");
}

/// Keep a read from fetching objects a partial clone lacks: the repository's
/// config picks the remote and the command that connects to it
/// (`core.sshCommand`, `remote.<name>.uploadpack`). Git before 2.45 does not
/// know `GIT_NO_LAZY_FETCH`; allowing no protocol stops its fetch instead.
fn deny_lazy_fetch(cmd: &mut impl EnvSink) {
	cmd.set("GIT_NO_LAZY_FETCH", "1");
	cmd.set("GIT_ALLOW_PROTOCOL", "");
}

/// Loose match for a UTF-8 character locale (`en_US.UTF-8`, `C.utf8`, …).
fn is_utf8_locale(value: &str) -> bool {
	let lower = value.to_ascii_lowercase();
	["utf-8", "utf8"].iter().any(|needle| {
		lower
			.split(['.', '_', '-', '@'])
			.any(|part| part == *needle)
			|| lower.ends_with(needle)
			|| lower.contains(&format!(".{needle}"))
	})
}

/// Start `cmd` in a new session with no controlling terminal, the embedded
/// shell's policy for externals. Without it git and everything it starts (ssh,
/// credential helpers, signers, hooks) share the host's terminal: any of them
/// can read the user's keystrokes and the terminal's protocol replies out from
/// under the TUI, or prompt on it. Detached, a `/dev/tty` open fails
/// (`ENXIO`), so a prompt errors out instead.
#[cfg(unix)]
pub(crate) fn detach_from_terminal(cmd: &mut std::process::Command) {
	std::os::unix::process::CommandExt::setsid(cmd, true);
}

#[cfg(not(unix))]
#[allow(
	clippy::needless_pass_by_ref_mut,
	reason = "no controlling terminal to detach from off unix; the signature matches the unix \
	          variant"
)]
pub(crate) const fn detach_from_terminal(_cmd: &mut std::process::Command) {}

/// Run `git` asynchronously with bounded capture and a deadline.
/// Non-zero exits are returned in [`CliOutput`], not raised.
pub(crate) async fn run(cwd: &Path, args: &[String], options: &RunOptions) -> Result<CliOutput> {
	run_feeding(cwd, args, options, write_stdin).await
}

/// [`run`] with `feed` writing git's stdin: tests hand it write results.
async fn run_feeding<'o, F: Future<Output = std::io::Result<()>>>(
	cwd: &Path,
	args: &[String],
	options: &'o RunOptions,
	feed: impl FnOnce(Option<&'o [u8]>, Option<tokio::process::ChildStdin>) -> F,
) -> Result<CliOutput> {
	let access = if options.read_only {
		Access::Read
	} else {
		Access::Write
	};
	let argv = hardened_args(args, access);
	let mut cmd = tokio::process::Command::new("git");
	cmd.args(&argv)
		.current_dir(cwd)
		.stdin(if options.stdin.is_some() {
			Stdio::piped()
		} else {
			Stdio::null()
		})
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.kill_on_drop(true);
	apply_env(&mut cmd);
	if options.read_only {
		deny_lazy_fetch(&mut cmd);
	}
	detach_from_terminal(cmd.as_std_mut());
	ProcessTree::prepare(cmd.as_std_mut());
	if options
		.cancel
		.as_ref()
		.is_some_and(CancellationToken::is_cancelled)
	{
		return Err(Error::Canceled);
	}
	let mut child = cmd.spawn().map_err(|err| spawn_error(cwd, err))?;
	let tree = match ProcessTree::of_async(&child) {
		Ok(tree) => tree,
		Err(err) => {
			let _ = child.kill().await;
			return Err(Error::Io(err));
		},
	};

	// The write runs beside the wait, inside this call: the deadline and the
	// cancel still stop a git that stops reading, and the pipe closes before
	// the call returns, even while a process git started holds its other end.
	let mut writing = Box::pin(feed(options.stdin.as_deref(), child.stdin.take()));

	let stdout = child.stdout.take().expect("stdout piped");
	let stderr = child.stderr.take().expect("stderr piped");
	let stdout_capture = Arc::new(Mutex::new(OutputCapture::default()));
	let stderr_capture = Arc::new(Mutex::new(OutputCapture::default()));
	let mut stdout_task = tokio::spawn(read_capped(stdout, Arc::clone(&stdout_capture)));
	let mut stderr_task = tokio::spawn(read_capped(stderr, Arc::clone(&stderr_capture)));

	let timeout = options.timeout.unwrap_or(COMMAND_TIMEOUT);
	let cancel = options.cancel.clone().unwrap_or_default();
	// Each early return stops git before it drops the pipe: git must not read
	// a cut-off input as a whole one.
	let exit = tokio::select! {
		status = tokio::time::timeout(timeout, wait_writing(&mut child, writing.as_mut())) => match status {
			Ok(Ok(status)) => status,
			// The write or the wait failed: stop git and reap it.
			Ok(Err(err)) => {
				tree.kill();
				let _ = child.kill().await;
				stdout_task.abort();
				stderr_task.abort();
				return Err(Error::Io(err));
			},
			Err(_elapsed) => {
				terminate(&mut child, &tree).await;
				stdout_task.abort();
				stderr_task.abort();
				return Err(Error::CliTimeout { command: format!("git {}", argv.join(" ")) });
			},
		},
		() = cancel.cancelled() => {
			terminate(&mut child, &tree).await;
			stdout_task.abort();
			stderr_task.abort();
			return Err(Error::Canceled);
		},
	};
	// Git has exited: what it did not read is not read.
	drop(writing);

	// Both readers run concurrently and share one post-exit deadline, even if
	// descendants retain both pipes. A drain timeout keeps the captured bytes.
	let drained = tokio::time::timeout(DRAIN_GRACE, async {
		(&mut stdout_task)
			.await
			.map_err(|err| Error::backend("git run", err))??;
		(&mut stderr_task)
			.await
			.map_err(|err| Error::backend("git run", err))??;
		Ok::<_, Error>(())
	})
	.await;
	stdout_task.abort();
	stderr_task.abort();
	if let Ok(result) = drained {
		result?;
	}
	let stdout = stdout_capture.lock().unwrap().take();
	let stderr = stderr_capture.lock().unwrap().take();
	Ok(CliOutput { exit_code: exit.code().unwrap_or(-1), stdout, stderr })
}

/// Write `input` to git's stdin, then close it; with no input there is no
/// pipe.
async fn write_stdin(
	input: Option<&[u8]>,
	pipe: Option<tokio::process::ChildStdin>,
) -> std::io::Result<()> {
	use tokio::io::AsyncWriteExt;

	let (Some(input), Some(mut pipe)) = (input, pipe) else {
		return Ok(());
	};
	pipe.write_all(input).await?;
	pipe.shutdown().await
}

/// Wait for `child` while `writing` feeds its stdin. A write that fails
/// because git closed its end of the pipe leaves git's exit status as the
/// answer; any other write error ends the wait at once.
async fn wait_writing<F: Future<Output = std::io::Result<()>>>(
	child: &mut tokio::process::Child,
	mut writing: std::pin::Pin<&mut F>,
) -> std::io::Result<std::process::ExitStatus> {
	let mut written = false;
	loop {
		tokio::select! {
			biased;
			result = writing.as_mut(), if !written => {
				written = true;
				if let Err(err) = result
					&& err.kind() != std::io::ErrorKind::BrokenPipe
				{
					return Err(err);
				}
			},
			status = child.wait() => return status,
		}
	}
}

/// Run `git` asynchronously and map a non-zero exit to [`Error::Cli`].
pub(crate) async fn run_checked(
	cwd: &Path,
	args: &[String],
	options: &RunOptions,
) -> Result<CliOutput> {
	run(cwd, args, options).await?.into_checked(args)
}

/// Whether `err` means the git binary could not be launched at all (missing
/// binary or deleted cwd), as opposed to git running and failing. Callers with
/// an in-process fallback (e.g. porcelain status) branch on this.
pub(crate) fn is_spawn_failure(err: &Error) -> bool {
	matches!(err, Error::Backend { context: "git spawn", .. })
}

/// Whether captured output hit [`OUTPUT_LIMIT_BYTES`] and therefore lost
/// bytes. Callers whose output is a value rather than a diagnostic (path
/// lists) must retry in-process or fail, never return the short result.
pub(crate) fn is_truncated(text: &str) -> bool {
	text.ends_with(TRUNCATION_MARKER)
}

/// Whether git refused the checkout under its `safe.directory` ownership
/// check (`fatal: detected dubious ownership`, exit 128), which happens
/// whenever the process user differs from the checkout owner — a
/// host-mounted repository inside a container is the common case.
///
/// `open::open_options` opens user-chosen checkouts with `Trust::Full` on
/// purpose, so the in-process walk has no such objection: a caller with a
/// gitoxide fallback must take it rather than surface an error the
/// library-backed path would never have produced.
///
/// [`apply_env`] pins `LC_MESSAGES=C` and drops the `LC_ALL` that would
/// outrank it, so the English wording is what git emits. `safe.directory` is
/// matched as well: it is a config key, so it survives translation even if a
/// host manages to localize the diagnostic anyway.
pub(crate) fn is_dubious_ownership(err: &Error) -> bool {
	matches!(
		err,
		Error::Cli { exit_code: 128, stderr, .. }
			if stderr.contains("dubious ownership") || stderr.contains("safe.directory")
	)
}

/// Whether git rejected the command line itself (exit 129), as releases before
/// 2.26 do with the `git config --show-scope` a guarded status starts from.
const fn is_usage_error(err: &Error) -> bool {
	matches!(err, Error::Cli { exit_code: 129, .. })
}

/// Whether `err` describes a CLI that could not do the work at all while the
/// in-process gitoxide path still can.
pub(crate) fn prefers_in_process(err: &Error) -> bool {
	is_spawn_failure(err) || is_dubious_ownership(err) || is_usage_error(err)
}

/// Synchronous bounded runner with a caller-chosen deadline; render paths pass
/// [`SYNC_TIMEOUT`] so a stalled git cannot freeze the UI. Stdout/stderr are
/// drained concurrently with capped retention, so output larger than the OS
/// pipe buffer can never stall the child into a spurious timeout.
pub(crate) fn run_sync(cwd: &Path, args: &[String], timeout: Duration) -> Result<CliOutput> {
	run_sync_capped(cwd, args, timeout, OUTPUT_LIMIT_BYTES)
}

/// [`run_sync`] that a triggered `cancel` stops as it stops [`run_status`].
pub(crate) fn run_sync_cancellable(
	cwd: &Path,
	args: &[String],
	timeout: Duration,
	cancel: Option<&CancellationToken>,
) -> Result<CliOutput> {
	let argv = hardened_args(args, Access::Read);
	run_sync_impl(cwd, &argv, timeout, OUTPUT_LIMIT_BYTES, None, false, cancel)
}

/// Stdin and environment for a [`run_sync_write`] invocation.
pub(crate) struct SyncWrite<'a> {
	/// Bytes piped to the child's stdin, then closed.
	pub stdin: &'a [u8],
	/// Variables set after [`apply_env`], so they win over its contract.
	pub env:   &'a [(&'a str, &'a OsStr)],
}

/// Synchronous runner for local write plumbing (fsmonitor/untracked-cache
/// pinned off) that feeds `input.stdin` and sets `input.env` on the child.
pub(crate) fn run_sync_write(
	cwd: &Path,
	args: &[String],
	timeout: Duration,
	input: &SyncWrite<'_>,
) -> Result<CliOutput> {
	let argv = hardened_args(args, Access::Write);
	run_sync_impl(cwd, &argv, timeout, OUTPUT_LIMIT_BYTES, Some(input), false, None)
}

/// [`run_sync`] with an explicit retention cap. The cap is a parameter rather
/// than a constant read inside the reader threads so a test can exercise the
/// truncation contract on one call without lowering the limit for every other
/// invocation in the process.
pub(crate) fn run_sync_capped(
	cwd: &Path,
	args: &[String],
	timeout: Duration,
	limit: usize,
) -> Result<CliOutput> {
	run_sync_impl(cwd, &hardened_args(args, Access::Read), timeout, limit, None, false, None)
}

/// [`run_sync_capped`] for `git status`, under the `overrides` of its
/// [`StatusGuard`](super::passive::StatusGuard). A triggered `cancel`
/// terminates git and the processes it started, and fails the call with
/// [`Error::Canceled`]; one triggered before the call starts no git.
pub(crate) fn run_status(
	cwd: &Path,
	args: &[String],
	overrides: &[String],
	timeout: Duration,
	limit: usize,
	cancel: Option<&CancellationToken>,
) -> Result<CliOutput> {
	let argv = hardened_args(args, Access::Status(overrides));
	run_sync_impl(cwd, &argv, timeout, limit, None, false, cancel)
}

/// Write-capable runner with an explicit retention cap.
///
/// This keeps the repository's fsmonitor and untracked-cache configuration,
/// just as the user's own git command would. Pinning either off while an index
/// write is allowed would drop its extension from the rewritten index. Callers
/// use this only after a lock-free read has established that the index stat
/// cache needs a refresh. `cancel` stops it as it stops [`run_status`].
pub(crate) fn run_sync_writable_capped(
	cwd: &Path,
	args: &[String],
	timeout: Duration,
	limit: usize,
	cancel: Option<&CancellationToken>,
) -> Result<CliOutput> {
	run_sync_impl(cwd, args, timeout, limit, None, true, cancel)
}

/// Shared synchronous runner behind [`run_sync_capped`], [`run_sync_write`],
/// [`run_status`] and [`run_sync_writable_capped`], for a hardened `argv`:
/// read-only when `write` is `None` and `allow_index_write` is false.
/// `allow_index_write` takes the caller's argv unhardened and removes the
/// `GIT_OPTIONAL_LOCKS=0` read policy, letting a command that modifies the
/// index report a lock conflict through its exit status.
fn run_sync_impl(
	cwd: &Path,
	argv: &[String],
	timeout: Duration,
	limit: usize,
	write: Option<&SyncWrite<'_>>,
	allow_index_write: bool,
	cancel: Option<&CancellationToken>,
) -> Result<CliOutput> {
	let mut cmd = std::process::Command::new("git");
	cmd.args(argv)
		.current_dir(cwd)
		.stdin(if write.is_some() {
			Stdio::piped()
		} else {
			Stdio::null()
		})
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	apply_env(&mut cmd);
	detach_from_terminal(&mut cmd);
	if let Some(write) = write {
		for (key, value) in write.env {
			cmd.env(key, value);
		}
	} else {
		deny_lazy_fetch(&mut cmd);
	}
	if allow_index_write {
		// `--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0` are the same switch;
		// pinning the environment variable would re-disable the writer.
		cmd.env_remove("GIT_OPTIONAL_LOCKS");
	}
	ProcessTree::prepare(&mut cmd);
	if cancel.is_some_and(CancellationToken::is_cancelled) {
		return Err(Error::Canceled);
	}
	let mut child = cmd.spawn().map_err(|err| spawn_error(cwd, err))?;
	let tree = match ProcessTree::of(&child) {
		Ok(tree) => tree,
		Err(err) => {
			let _ = child.kill();
			let _ = child.wait();
			return Err(Error::Io(err));
		},
	};
	let stdout = spawn_sync_reader("git-cli-stdout", child.stdout.take(), limit);
	let stderr = spawn_sync_reader("git-cli-stderr", child.stderr.take(), limit);
	std::thread::scope(|scope| {
		// The writer runs beside the deadline loop: a child that stops reading
		// must still be killed on time, and the kill closes the pipe, which
		// unblocks the writer before the scope joins it.
		if let Some(write) = write
			&& let Some(mut pipe) = child.stdin.take()
		{
			let writer = std::thread::Builder::new()
				.name("git-cli-stdin".into())
				.spawn_scoped(scope, move || {
					use std::io::Write;
					// A child that exits early closes the pipe; its exit status
					// is the answer, not this write error.
					let _ = pipe.write_all(write.stdin);
				});
			if let Err(err) = writer {
				// The dropped pipe reads as an empty input; the child must not
				// act on it.
				let _ = child.kill();
				let _ = child.wait();
				return Err(Error::backend("git spawn stdin writer", err));
			}
		}
		wait_sync(argv, child, &tree, stdout, stderr, timeout, cancel)
	})
}

/// Deadline loop and output collection for [`run_sync_impl`]. A triggered
/// `cancel` terminates the child's `tree` as the deadline does, and the call
/// fails with [`Error::Canceled`].
fn wait_sync(
	argv: &[String],
	mut child: std::process::Child,
	tree: &ProcessTree,
	stdout: Option<SyncReader>,
	stderr: Option<SyncReader>,
	timeout: Duration,
	cancel: Option<&CancellationToken>,
) -> Result<CliOutput> {
	let deadline = std::time::Instant::now() + timeout;
	let mut registered = cancel.map(|cancel| Cancellable::register(tree, cancel));
	let status = loop {
		match Cancellable::try_wait(registered.as_ref(), &mut child)? {
			Some(status) => break Ok(status),
			None if cancel.is_some_and(CancellationToken::is_cancelled) => {
				// From here this loop stops git itself.
				drop(registered.take());
				terminate_sync(&mut child, tree, TERMINATE_GRACE);
				break Err(Error::Canceled);
			},
			None if std::time::Instant::now() >= deadline => {
				drop(registered.take());
				terminate_sync(&mut child, tree, TERMINATE_GRACE);
				break Err(Error::CliTimeout { command: format!("git {}", argv.join(" ")) });
			},
			None => std::thread::sleep(Duration::from_millis(10)),
		}
	};
	// Git exiting does not imply EOF: descendants can retain either pipe. Give
	// both readers one bounded grace period, then collect their current buffers.
	// Collection closes each capture; polling readers notice it even without
	// EOF.
	let readers = [stdout, stderr];
	let drain_deadline = std::time::Instant::now() + DRAIN_GRACE;
	while readers
		.iter()
		.flatten()
		.any(|reader| !reader.thread.is_finished())
		&& std::time::Instant::now() < drain_deadline
	{
		std::thread::sleep(Duration::from_millis(10));
	}
	let [stdout, stderr] = readers.map(|reader| {
		reader.map_or_default(|reader| {
			if reader.thread.is_finished() {
				let _ = reader.thread.join();
			}
			reader.output.lock().unwrap().take()
		})
	});
	let status = status?;
	Ok(CliOutput { exit_code: status.code().unwrap_or(-1), stdout, stderr })
}

/// The git trees of the synchronous runs a token can cancel, so that
/// [`stop_cancelled_runs`] can stop them from the thread that cancels.
static CANCELLABLE: Mutex<Vec<CancellableRun>> = Mutex::new(Vec::new());

/// One entry of [`CANCELLABLE`].
struct CancellableRun {
	id:    u64,
	token: CancellationToken,
	/// The group git leads.
	#[cfg(unix)]
	group: libc::pid_t,
	/// The job's handle, as an address: the run closes it only after its
	/// entry is gone.
	#[cfg(windows)]
	job:   usize,
}

/// Stop git, and the processes it started, in every synchronous run whose
/// cancel token is triggered: SIGTERM to its process group on unix, the end
/// of its job on Windows.
///
/// A run's own loop sees its token at its next poll, on its own thread. Call
/// this on the thread that triggers the token, right after it: a process that
/// ends before the run's loop sees the token would leave git running.
pub fn stop_cancelled_runs() {
	let runs = CANCELLABLE
		.lock()
		.unwrap_or_else(std::sync::PoisonError::into_inner);
	for run in runs.iter().filter(|run| run.token.is_cancelled()) {
		#[cfg(unix)]
		// SAFETY: kill(2) on the group the run's git leads. The run takes its
		// entry out under this lock when it reaps git, so the id is still
		// git's.
		unsafe {
			libc::kill(-run.group, libc::SIGTERM);
		}
		#[cfg(windows)]
		// SAFETY: the run closes the job only after its entry is gone, and
		// the entry is read under the lock; the call only ends the job's
		// processes.
		unsafe {
			windows_sys::Win32::System::JobObjects::TerminateJobObject(run.job as _, 1);
		}
	}
}

/// A synchronous run's entry in [`CANCELLABLE`]; dropping it takes the entry
/// out.
struct Cancellable(Option<u64>);

impl Cancellable {
	/// Enter the run of `tree` under `token`.
	fn register(tree: &ProcessTree, token: &CancellationToken) -> Self {
		static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
		#[cfg(unix)]
		let Some(group) = tree.group else {
			return Self(None);
		};
		let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
		let run = CancellableRun {
			id,
			token: token.clone(),
			#[cfg(unix)]
			group,
			#[cfg(windows)]
			job: std::os::windows::io::AsRawHandle::as_raw_handle(&tree.job) as usize,
		};
		CANCELLABLE
			.lock()
			.unwrap_or_else(std::sync::PoisonError::into_inner)
			.push(run);
		Self(Some(id))
	}

	/// `child.try_wait()`, under the lock [`stop_cancelled_runs`] signals
	/// under: the entry leaves with the reap, so no stop reaches a group id
	/// git no longer holds.
	fn try_wait(
		this: Option<&Self>,
		child: &mut std::process::Child,
	) -> std::io::Result<Option<std::process::ExitStatus>> {
		let Some(&Self(Some(id))) = this else {
			return child.try_wait();
		};
		let mut runs = CANCELLABLE
			.lock()
			.unwrap_or_else(std::sync::PoisonError::into_inner);
		let status = child.try_wait()?;
		if status.is_some() {
			runs.retain(|run| run.id != id);
		}
		Ok(status)
	}
}

impl Drop for Cancellable {
	fn drop(&mut self) {
		if let Some(id) = self.0 {
			CANCELLABLE
				.lock()
				.unwrap_or_else(std::sync::PoisonError::into_inner)
				.retain(|run| run.id != id);
		}
	}
}

struct SyncReader {
	thread: std::thread::JoinHandle<()>,
	output: Arc<Mutex<OutputCapture>>,
}

/// Git and every process it started. A deadline or cancel stops them together:
/// git leaves its children running when it is stopped, so a submodule's `git
/// status` would outlive the status that started it.
///
/// On unix git leads a process group of its own ([`detach_from_terminal`]
/// starts it in a new session) and its children join that group. On Windows
/// git starts suspended ([`ProcessTree::prepare`]), joins a job object, and
/// only then runs, so every process it starts is in the job. A job git cannot
/// join fails the call: a stop would then reach git alone.
struct ProcessTree {
	#[cfg(unix)]
	group: Option<libc::pid_t>,
	#[cfg(windows)]
	job:   std::os::windows::io::OwnedHandle,
}

impl ProcessTree {
	/// Make `cmd` start git in a state [`Self::of`] can take its whole tree
	/// from: on Windows git starts suspended, and the tree lets it run.
	#[cfg(windows)]
	fn prepare(cmd: &mut std::process::Command) {
		std::os::windows::process::CommandExt::creation_flags(
			cmd,
			windows_sys::Win32::System::Threading::CREATE_SUSPENDED,
		);
	}

	#[cfg(not(windows))]
	#[allow(
		clippy::needless_pass_by_ref_mut,
		reason = "off Windows git's tree needs nothing set before the spawn; the signature matches \
		          the Windows variant"
	)]
	const fn prepare(_cmd: &mut std::process::Command) {}

	/// The tree of `child`, a git the sync runner just started from a command
	/// [`Self::prepare`] set. On Windows git runs from here on, or the call
	/// ended it and fails.
	#[cfg_attr(
		unix,
		allow(clippy::unnecessary_wraps, reason = "only the Windows job can fail; one signature")
	)]
	fn of(child: &std::process::Child) -> std::io::Result<Self> {
		#[cfg(unix)]
		{
			Ok(Self::adopt(Some(child.id())))
		}
		#[cfg(windows)]
		{
			Self::adopt(std::os::windows::io::AsRawHandle::as_raw_handle(child), child.id())
		}
	}

	/// The tree of `child`, a git the async runner just started; as
	/// [`Self::of`].
	#[cfg_attr(
		unix,
		allow(clippy::unnecessary_wraps, reason = "only the Windows job can fail; one signature")
	)]
	fn of_async(child: &tokio::process::Child) -> std::io::Result<Self> {
		#[cfg(unix)]
		{
			Ok(Self::adopt(child.id()))
		}
		#[cfg(windows)]
		{
			let (Some(process), Some(pid)) = (child.raw_handle(), child.id()) else {
				return Err(std::io::Error::other("git was reaped before it ran"));
			};
			Self::adopt(process, pid)
		}
	}

	#[cfg(unix)]
	fn adopt(leader: Option<u32>) -> Self {
		Self { group: leader.and_then(|pid| libc::pid_t::try_from(pid).ok()) }
	}

	/// Put `process`, git started suspended as `pid`, in a job of its own, then
	/// let it run. On any failure git is ended before it ran.
	#[cfg(windows)]
	fn adopt(process: std::os::windows::io::RawHandle, pid: u32) -> std::io::Result<Self> {
		let job = join_new_job(process).and_then(|job| resume_main_thread(pid).map(|()| job));
		if job.is_err() {
			// SAFETY: the process handle is open; the call only ends git, which
			// has not run.
			unsafe {
				windows_sys::Win32::System::Threading::TerminateProcess(process, 1);
			}
		}
		job.map(|job| Self { job })
	}

	/// Send `signal` to every process of the group.
	#[cfg(unix)]
	fn signal(&self, signal: libc::c_int) {
		if let Some(group) = self.group {
			// SAFETY: kill(2) on the group the runner's git leads; no memory is
			// touched. The group id cannot name another group while a member
			// of this one lives, and with none left the call fails with ESRCH.
			unsafe {
				libc::kill(-group, signal);
			}
		}
	}

	/// Whether a process of the group is still there, git included until it is
	/// reaped.
	#[cfg(unix)]
	fn alive(&self) -> bool {
		let Some(group) = self.group else {
			return false;
		};
		// SAFETY: signal 0 only probes the group.
		let probed = unsafe { libc::kill(-group, 0) };
		probed == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
	}

	/// Stop every process of the tree at once.
	fn kill(&self) {
		#[cfg(unix)]
		self.signal(libc::SIGKILL);
		#[cfg(windows)]
		{
			use std::os::windows::io::AsRawHandle;
			// SAFETY: the job handle is open; the call only ends its processes.
			unsafe {
				windows_sys::Win32::System::JobObjects::TerminateJobObject(self.job.as_raw_handle(), 1);
			}
		}
	}
}

/// A new job holding `process`.
#[cfg(windows)]
fn join_new_job(
	process: std::os::windows::io::RawHandle,
) -> std::io::Result<std::os::windows::io::OwnedHandle> {
	use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

	use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW};

	// SAFETY: an unnamed job with default security; a null handle is checked
	// before use.
	let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
	if raw.is_null() {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: `raw` is a job handle this call created and now owns.
	let job = unsafe { OwnedHandle::from_raw_handle(raw) };
	// SAFETY: both handles are open for the duration of the call.
	if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process) } == 0 {
		return Err(std::io::Error::last_os_error());
	}
	Ok(job)
}

/// Let `pid`, a process started suspended, run. std keeps no handle to its one
/// thread, so the thread is found in a snapshot of the system's threads.
#[cfg(windows)]
fn resume_main_thread(pid: u32) -> std::io::Result<()> {
	use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

	use windows_sys::Win32::{
		Foundation::INVALID_HANDLE_VALUE,
		System::{
			Diagnostics::ToolHelp::{
				CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
			},
			Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME},
		},
	};

	// SAFETY: a snapshot of every thread; the handle is checked before use.
	let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
	if raw == INVALID_HANDLE_VALUE {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: `raw` is a snapshot handle this call created and now owns.
	let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
	let mut entry =
		THREADENTRY32 { dwSize: size_of::<THREADENTRY32>() as u32, ..Default::default() };
	// SAFETY: an open snapshot and an entry whose size field is set.
	let mut listed = unsafe { Thread32First(snapshot.as_raw_handle(), &raw mut entry) } != 0;
	while listed {
		if entry.th32OwnerProcessID == pid {
			// SAFETY: opens the thread by id; a null handle is checked before use.
			let raw = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
			if raw.is_null() {
				return Err(std::io::Error::last_os_error());
			}
			// SAFETY: `raw` is a thread handle this call opened and now owns.
			let thread = unsafe { OwnedHandle::from_raw_handle(raw) };
			// SAFETY: the thread handle is open with suspend/resume access.
			if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
				return Err(std::io::Error::last_os_error());
			}
			return Ok(());
		}
		// SAFETY: as for the first entry.
		listed = unsafe { Thread32Next(snapshot.as_raw_handle(), &raw mut entry) } != 0;
	}
	Err(std::io::Error::other(format!("no thread of process {pid} to resume")))
}

/// SIGTERM, grace period, then SIGKILL to git's `tree` — the synchronous twin
/// of [`terminate`].
///
/// git unlinks its lock files (`index.lock`, ref locks) from its SIGTERM
/// handler and cannot on SIGKILL. A deadline that only SIGKILLs leaves a stale
/// lock behind, and every later write in that worktree fails until someone
/// deletes it by hand. The processes git started get the same grace.
fn terminate_sync(child: &mut std::process::Child, tree: &ProcessTree, grace: Duration) {
	#[cfg(unix)]
	{
		tree.signal(libc::SIGTERM);
		let deadline = std::time::Instant::now() + grace;
		let mut exited = false;
		while std::time::Instant::now() < deadline {
			exited = exited || matches!(child.try_wait(), Ok(Some(_)));
			if exited && !tree.alive() {
				return;
			}
			std::thread::sleep(Duration::from_millis(10));
		}
	}
	// Off unix there is no SIGTERM to give `grace` to: the kill below is the
	// only signal.
	#[cfg(not(unix))]
	let _ = grace;
	tree.kill();
	let _ = child.kill();
	let _ = child.wait();
}

/// Drain a child stream on a helper thread, mirroring [`read_capped`].
///
/// `None` when the stream is absent or the thread cannot be spawned (e.g.
/// under the same memory pressure that motivates the CLI path); dropping the
/// stream then closes the pipe, so a chatty child fails with EPIPE and
/// surfaces as a non-zero exit instead of a hang.
fn spawn_sync_reader(
	name: &'static str,
	stream: Option<impl std::io::Read + AsRawPipe + Send + 'static>,
	limit: usize,
) -> Option<SyncReader> {
	let stream = stream?;
	let output = Arc::new(Mutex::new(OutputCapture::default()));
	let capture = Arc::clone(&output);
	let thread = std::thread::Builder::new()
		.name(name.into())
		.spawn(move || read_capped_sync(stream, limit, &capture))
		.ok()?;
	Some(SyncReader { thread, output })
}

/// Synchronous mirror of [`read_capped`]: drain without blocking the child,
/// checking for collection between bounded waits even when the pipe stays open.
fn read_capped_sync(
	mut stream: impl std::io::Read + AsRawPipe,
	limit: usize,
	output: &Mutex<OutputCapture>,
) {
	let mut buf = [0u8; 8 * 1024];
	while !output.lock().unwrap().closed {
		match sync_pipe_ready(&stream) {
			Ok(true) => {},
			Ok(false) => continue,
			Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
			Err(_) => break,
		}
		let n = match stream.read(&mut buf) {
			Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
			Ok(0) | Err(_) => break,
			Ok(n) => n,
		};
		if !output.lock().unwrap().append(&buf[..n], limit) {
			break;
		}
	}
}

/// Only this thread reads the pipe, so readable bytes cannot be consumed
/// between the readiness check and `read`.
#[cfg(unix)]
fn sync_pipe_ready(stream: &impl AsRawPipe) -> std::io::Result<bool> {
	let mut fd = libc::pollfd { fd: stream.as_raw_fd(), events: libc::POLLIN, revents: 0 };
	// SAFETY: fd points to one initialized pollfd; the stream owns its
	// descriptor throughout this bounded wait.
	let ready =
		unsafe { libc::poll(&raw mut fd, 1, READER_POLL_INTERVAL.as_millis() as libc::c_int) };
	if ready < 0 {
		Err(std::io::Error::last_os_error())
	} else {
		Ok(ready > 0)
	}
}

#[cfg(windows)]
fn sync_pipe_ready(stream: &impl AsRawPipe) -> std::io::Result<bool> {
	let mut available = 0;
	// SAFETY: the stream owns this pipe handle. A zero-size peek writes only
	// the byte count, without consuming data or waiting for a writer.
	let ok = unsafe {
		windows_sys::Win32::System::Pipes::PeekNamedPipe(
			stream.as_raw_handle(),
			std::ptr::null_mut(),
			0,
			std::ptr::null_mut(),
			&raw mut available,
			std::ptr::null_mut(),
		)
	};
	if ok == 0 {
		return Err(std::io::Error::last_os_error());
	}
	if available == 0 {
		std::thread::sleep(READER_POLL_INTERVAL);
	}
	Ok(available > 0)
}

fn spawn_error(cwd: &Path, err: std::io::Error) -> Error {
	if err.kind() == std::io::ErrorKind::NotFound {
		// A deleted cwd also surfaces as spawn ENOENT; only blame the binary
		// when the working directory actually exists.
		let message = if cwd.exists() {
			"git is not installed.".to_owned()
		} else {
			format!("working directory does not exist: {}", cwd.display())
		};
		return Error::backend("git spawn", message);
	}
	Error::Io(err)
}

/// Read a stream to completion, capping retention at [`OUTPUT_LIMIT_BYTES`]
/// while continuing to drain so the child never blocks on a full pipe.
async fn read_capped(
	mut stream: impl tokio::io::AsyncRead + Unpin,
	output: Arc<Mutex<OutputCapture>>,
) -> Result<()> {
	let mut buf = [0u8; 8 * 1024];
	loop {
		let n = stream.read(&mut buf).await.map_err(Error::Io)?;
		if n == 0 {
			break;
		}
		if !output.lock().unwrap().append(&buf[..n], OUTPUT_LIMIT_BYTES) {
			break;
		}
	}
	Ok(())
}

/// SIGTERM, grace period, then SIGKILL to git's `tree`.
async fn terminate(child: &mut tokio::process::Child, tree: &ProcessTree) {
	#[cfg(unix)]
	{
		tree.signal(libc::SIGTERM);
		let deadline = tokio::time::Instant::now() + TERMINATE_GRACE;
		if tokio::time::timeout_at(deadline, child.wait())
			.await
			.is_ok()
		{
			while tree.alive() && tokio::time::Instant::now() < deadline {
				tokio::time::sleep(Duration::from_millis(10)).await;
			}
			if !tree.alive() {
				return;
			}
		}
	}
	tree.kill();
	let _ = child.kill().await;
	let _ = tokio::time::timeout(TERMINATE_GRACE, child.wait()).await;
}

// ═══════════════════════════════════════════════════════════════════════════
// Network operations (public API)
// ═══════════════════════════════════════════════════════════════════════════

impl GitRepo {
	/// Push the current branch (branch-scoped: never follows tags).
	///
	/// `--no-follow-tags` overrides a user's `push.followTags = true`, which
	/// would otherwise ride every reachable annotated tag along with the
	/// branch — rejected refs on remotes the user cannot tag (e.g. PR-head
	/// forks) would fail the call after the branch itself already updated.
	pub async fn push(
		&self,
		options: &PushOptions,
		cancel: Option<CancellationToken>,
	) -> Result<()> {
		let mut args = vec!["push".to_owned(), "--no-follow-tags".to_owned()];
		if options.force_with_lease {
			args.push("--force-with-lease".to_owned());
		}
		if let Some(remote) = &options.remote {
			args.push(remote.clone());
		}
		if let Some(refspec) = &options.refspec {
			args.push(refspec.clone());
		}
		run_checked(self.root(), &args, &RunOptions {
			timeout: Some(NETWORK_TIMEOUT),
			cancel,
			..RunOptions::default()
		})
		.await?;
		Ok(())
	}

	/// Fetch `+source:target` from a remote.
	pub async fn fetch(
		&self,
		remote: &str,
		source: &str,
		target: &str,
		timeout: Option<Duration>,
		cancel: Option<CancellationToken>,
	) -> Result<()> {
		let args = vec!["fetch".to_owned(), remote.to_owned(), format!("+{source}:{target}")];
		run_checked(self.root(), &args, &RunOptions {
			timeout: Some(timeout.unwrap_or(NETWORK_TIMEOUT)),
			cancel,
			..RunOptions::default()
		})
		.await?;
		Ok(())
	}
}

/// Clone `url` into `target_dir`. On a failure it removes only what it made:
/// a target that was there before the call is the caller's and stays.
///
/// Shallow (`--depth 1 --single-branch`) unless a specific SHA is pinned:
/// a shallow clone only fetches the tip, so checking out a non-tip commit
/// would fail with "reference is not a tree".
///
/// A pin must be a full object id, and the clone fails unless HEAD ends up on
/// exactly that commit: the remote controls its ref names, so any name git can
/// resolve to a ref lets it substitute other code (CVE-2026-86063).
pub async fn clone(
	url: &str,
	target_dir: &Path,
	options: &CloneOptions,
	cancel: Option<CancellationToken>,
) -> Result<()> {
	if let Some(sha) = &options.sha
		&& !(matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit()))
	{
		return Err(Error::backend(
			"git clone",
			format!("pinned SHA {sha:?} for {url} must be a full 40- or 64-character commit SHA"),
		));
	}

	let absolute = std::path::absolute(target_dir)?;
	let parent = absolute
		.parent()
		.map_or_else(|| absolute.clone(), Path::to_owned);
	// git is given the target as text. A name that is not Unicode text would
	// reach git as another name: git would clone there, and the clean-up below
	// would then work on the caller's path.
	if absolute.to_str().is_none() {
		return Err(Error::backend(
			"git clone",
			format!("target {} is not Unicode text, so git cannot be given it", absolute.display()),
		));
	}
	tokio::fs::create_dir_all(&parent).await?;
	// The target is made here, so the call knows which directory is its own:
	// git clones into an empty directory that is there as into one it makes
	// itself. Anything that was already at the path (a directory, empty or
	// not, a file or a link) is the caller's.
	let made = match tokio::fs::create_dir(&absolute).await {
		Ok(()) => true,
		Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => false,
		Err(err) => return Err(err.into()),
	};
	let was_empty = !made && is_empty_dir(&absolute);

	let shallow = options.sha.is_none();
	let mut args = vec!["clone".to_owned()];
	if shallow {
		args.push("--depth".to_owned());
		args.push("1".to_owned());
	}
	if let Some(ref_name) = &options.ref_name {
		args.push("--branch".to_owned());
		args.push(ref_name.clone());
		args.push("--single-branch".to_owned());
	} else if shallow {
		args.push("--single-branch".to_owned());
	}
	// A url that starts with `-` is the source, not an option.
	args.push("--".to_owned());
	args.push(url.to_owned());
	args.push(absolute.to_string_lossy().into_owned());

	let run_options = RunOptions {
		timeout: Some(options.timeout.unwrap_or(NETWORK_TIMEOUT)),
		cancel: cancel.clone(),
		..RunOptions::default()
	};
	let outcome = run_checked(&parent, &args, &run_options).await;
	if let Err(err) = outcome {
		// git refused a target that held anything, and whatever is in a
		// target that was there may be another writer's by now: only a
		// target this call made goes. A failing hook or a kill can leave the
		// clone's files in an empty directory that was there.
		if made {
			let _ = tokio::fs::remove_dir_all(&absolute).await;
		}
		return Err(err);
	}

	if let Some(sha) = &options.sha
		&& let Err(err) = checkout_pinned(&absolute, sha, cancel).await
	{
		discard_clone(&absolute, made, was_empty).await;
		return Err(Error::backend(
			"git clone",
			format!("failed to checkout SHA {sha} in cloned repository {url}: {err}"),
		));
	}
	Ok(())
}

/// Remove what a clone whose pinned checkout failed left at `target`: all of
/// it where the call made the directory, and what it holds where an empty
/// directory (not a link) was there, which git checked was empty before it
/// cloned into it. Any other target is the caller's and stays as it is.
async fn discard_clone(target: &Path, made: bool, was_empty: bool) {
	let _ = if made {
		tokio::fs::remove_dir_all(target).await
	} else if was_empty {
		remove_contents(target).await
	} else {
		Ok(())
	};
}

/// Whether `dir` is a directory that holds nothing, read without following a
/// link at its last component (a trailing separator is dropped first, so it
/// cannot make the read follow one).
fn is_empty_dir(dir: &Path) -> bool {
	let dir: std::path::PathBuf = dir.components().collect();
	std::fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir())
		&& std::fs::read_dir(&dir).is_ok_and(|mut entries| entries.next().is_none())
}

/// Remove everything in the directory `dir`, keeping the directory.
async fn remove_contents(dir: &Path) -> std::io::Result<()> {
	let mut entries = tokio::fs::read_dir(dir).await?;
	while let Some(entry) = entries.next_entry().await? {
		if entry.file_type().await?.is_dir() {
			tokio::fs::remove_dir_all(entry.path()).await?;
		} else {
			tokio::fs::remove_file(entry.path()).await?;
		}
	}
	Ok(())
}

/// Detach HEAD at the commit `sha`, failing if it lands anywhere else.
async fn checkout_pinned(repo: &Path, sha: &str, cancel: Option<CancellationToken>) -> Result<()> {
	let options = RunOptions { cancel, ..RunOptions::default() };
	// `git checkout <sha>` (even with `--detach`) prefers `refs/heads/<sha>`;
	// the peel suffix cannot be part of a branch name.
	let checkout = ["checkout".to_owned(), "--detach".to_owned(), format!("{sha}^{{commit}}")];
	run_checked(repo, &checkout, &options).await?;
	// A 40-digit pin is an ordinary ref name in a SHA-256 repository.
	let rev_parse = ["rev-parse".to_owned(), "--verify".to_owned(), "HEAD".to_owned()];
	let head = run_checked(repo, &rev_parse, &options).await?.stdout;
	let head = head.trim();
	if head.eq_ignore_ascii_case(sha) {
		Ok(())
	} else {
		Err(Error::backend("git checkout", format!("HEAD is {head}, not the pinned commit")))
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	async fn git(repo: &Path, args: &[&str]) -> String {
		let mut full: Vec<String> =
			["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"]
				.map(str::to_owned)
				.to_vec();
		full.extend(args.iter().map(|&arg| arg.to_owned()));
		let out = run_checked(repo, &full, &RunOptions::default())
			.await
			.expect("fixture git command");
		out.stdout.trim().to_owned()
	}

	/// Upstream with a reviewed commit followed by a malicious one.
	async fn hostile_upstream(repo: &Path, object_format: &str) -> (String, String) {
		std::fs::create_dir(repo).expect("create upstream");
		let format = format!("--object-format={object_format}");
		git(repo, &["init", "-q", "-b", "main", &format]).await;
		let mut commits = Vec::new();
		for content in ["reviewed", "malicious"] {
			std::fs::write(repo.join("plugin.txt"), content).expect("write plugin");
			git(repo, &["add", "plugin.txt"]).await;
			git(repo, &["commit", "-q", "-m", content]).await;
			commits.push(git(repo, &["rev-parse", "HEAD"]).await);
		}
		let malicious = commits.pop().expect("malicious commit");
		(commits.pop().expect("reviewed commit"), malicious)
	}

	/// Make a branch called `name` at `commit` the upstream's default.
	async fn default_branch(repo: &Path, name: &str, commit: &str) {
		let branch = format!("refs/heads/{name}");
		git(repo, &["update-ref", &branch, commit]).await;
		git(repo, &["symbolic-ref", "HEAD", &branch]).await;
	}

	async fn clone_pinned(upstream: &Path, target: &Path, sha: &str) -> Result<()> {
		let options = CloneOptions { sha: Some(sha.to_owned()), ..CloneOptions::default() };
		clone(&upstream.to_string_lossy(), target, &options, None).await
	}

	#[tokio::test]
	async fn clone_pin_ignores_a_default_branch_named_after_it() {
		let dir = tempfile::tempdir().expect("tempdir");
		let (upstream, target) = (dir.path().join("upstream"), dir.path().join("target"));
		let (reviewed, malicious) = hostile_upstream(&upstream, "sha1").await;
		default_branch(&upstream, &reviewed, &malicious).await;

		clone_pinned(&upstream, &target, &reviewed)
			.await
			.expect("clone pinned commit");
		assert_eq!(git(&target, &["rev-parse", "HEAD"]).await, reviewed);
		let content = std::fs::read_to_string(target.join("plugin.txt")).expect("read plugin");
		assert_eq!(content, "reviewed");
	}

	#[tokio::test]
	async fn clone_pin_rejects_a_ref_posing_as_a_sha1_in_a_sha256_repository() {
		let dir = tempfile::tempdir().expect("tempdir");
		let (upstream, target) = (dir.path().join("upstream"), dir.path().join("target"));
		let (_, malicious) = hostile_upstream(&upstream, "sha256").await;
		let pin = "a".repeat(40);
		default_branch(&upstream, &pin, &malicious).await;
		git(&upstream, &["update-ref", &format!("refs/tags/{pin}"), &malicious]).await;

		let err = clone_pinned(&upstream, &target, &pin)
			.await
			.expect_err("ref must not satisfy the pin");
		assert!(err.to_string().contains("not the pinned commit"), "{err}");
		assert!(!target.exists(), "rejected clone left on disk");
	}

	#[tokio::test]
	async fn clone_pin_rejects_abbreviated_and_symbolic_names() {
		let dir = tempfile::tempdir().expect("tempdir");
		let (upstream, target) = (dir.path().join("upstream"), dir.path().join("target"));
		let (reviewed, _) = hostile_upstream(&upstream, "sha1").await;

		for pin in [&reviewed[..7], "main", ""] {
			let err = clone_pinned(&upstream, &target, pin)
				.await
				.expect_err("pin is not a full SHA");
			assert!(err.to_string().contains("full 40- or 64-character"), "{err}");
			assert!(!target.exists(), "rejected pin was cloned");
		}
	}

	/// A repository with one commit at `dir/source`, and the URL a clone
	/// reads it by.
	async fn a_source_repository(dir: &Path) -> String {
		let source = dir.join("source");
		std::fs::create_dir(&source).expect("create source");
		git(&source, &["init", "-q", "-b", "main"]).await;
		git(&source, &["commit", "-q", "--allow-empty", "-m", "base"]).await;
		source
			.to_str()
			.expect("the temporary directory is Unicode text")
			.replace('\\', "/")
	}

	/// git refuses a clone into a directory that holds anything, or into a
	/// file. What was at the target is the caller's, so the refusal must
	/// leave it and what it holds. The control: a clone into a target that
	/// is not there succeeds.
	#[tokio::test]
	async fn a_refused_clone_leaves_the_destination_that_was_there() {
		let temp = tempfile::tempdir().expect("tempdir");
		let url = a_source_repository(temp.path()).await;
		let fresh = temp.path().join("fresh");
		clone(&url, &fresh, &CloneOptions::default(), None)
			.await
			.expect("control: a clone into a target that is not there");
		assert!(fresh.join(".git").is_dir(), "control: the clone left no checkout");

		let occupied = temp.path().join("occupied");
		std::fs::create_dir(&occupied).unwrap();
		std::fs::write(occupied.join("caller-owned.txt"), b"the caller's bytes").unwrap();
		let refused = clone(&url, &occupied, &CloneOptions::default(), None)
			.await
			.expect_err("git cloned into a directory that holds a file")
			.to_string();
		assert!(refused.contains("already exists"), "git refused for another reason: {refused}");
		assert_eq!(
			std::fs::read(occupied.join("caller-owned.txt"))
				.ok()
				.as_deref(),
			Some(&b"the caller's bytes"[..]),
			"the refused clone removed what the caller had in the destination"
		);

		let file = temp.path().join("a-file");
		std::fs::write(&file, b"the caller's file").unwrap();
		let refused = clone(&url, &file, &CloneOptions::default(), None)
			.await
			.expect_err("git cloned over a file")
			.to_string();
		assert!(refused.contains("already exists"), "git refused for another reason: {refused}");
		assert_eq!(
			std::fs::read(&file).ok().as_deref(),
			Some(&b"the caller's file"[..]),
			"the refused clone removed the caller's file"
		);
	}

	/// A link at the target to a directory that holds anything is refused
	/// as that directory is, and the link is the caller's: it must stay.
	#[cfg(unix)]
	#[tokio::test]
	async fn a_refused_clone_leaves_a_link_that_was_there() {
		let temp = tempfile::tempdir().expect("tempdir");
		let url = a_source_repository(temp.path()).await;
		let full = temp.path().join("full");
		std::fs::create_dir(&full).unwrap();
		std::fs::write(full.join("caller-owned.txt"), b"the caller's bytes").unwrap();
		let link = temp.path().join("link");
		std::os::unix::fs::symlink(&full, &link).unwrap();

		clone(&url, &link, &CloneOptions::default(), None)
			.await
			.expect_err("git cloned into a link to a directory that holds a file");
		assert!(
			std::fs::symlink_metadata(&link).is_ok_and(|meta| meta.file_type().is_symlink()),
			"the refused clone removed the caller's link"
		);
		assert_eq!(
			std::fs::read(full.join("caller-owned.txt")).ok().as_deref(),
			Some(&b"the caller's bytes"[..]),
			"control: the directory behind the link keeps its file"
		);
	}

	/// A clone that fails removes what it made and nothing else. Where the
	/// target was not there, it goes (the control: the cleanup runs); where
	/// an empty directory was there, it stays, empty. Two failures: git
	/// cannot read the source, and the pinned commit is not in the clone.
	#[tokio::test]
	async fn a_failed_clone_removes_only_the_directory_it_made() {
		let temp = tempfile::tempdir().expect("tempdir");
		let url = a_source_repository(temp.path()).await;
		let missing = temp
			.path()
			.join("no-such-source")
			.to_str()
			.expect("the temporary directory is Unicode text")
			.replace('\\', "/");
		let pinned = CloneOptions {
			sha: Some("0123456789abcdef0123456789abcdef01234567".to_owned()),
			..CloneOptions::default()
		};
		for (case, source, options) in [
			("unreadable-source", missing.as_str(), CloneOptions::default()),
			("missing-commit", url.as_str(), pinned),
		] {
			let made = temp.path().join(format!("made-{case}"));
			clone(source, &made, &options, None)
				.await
				.expect_err(&format!("{case}: the clone succeeded"));
			assert!(
				std::fs::symlink_metadata(&made).is_err(),
				"control, {case}: the failed clone left the directory it made"
			);

			let kept = temp.path().join(format!("kept-{case}"));
			std::fs::create_dir(&kept).unwrap();
			clone(source, &kept, &options, None)
				.await
				.expect_err(&format!("{case}: the clone succeeded"));
			assert_eq!(
				std::fs::read_dir(&kept).map(Iterator::count).ok(),
				Some(0),
				"{case}: the failed clone removed the directory that was there, or left something in \
				 it"
			);
		}
	}

	/// A link at the target to an empty directory is the caller's: git clones
	/// through it, and when the pinned checkout then fails, the link and the
	/// directory behind it stay. The control: the clone went through the link.
	#[cfg(unix)]
	#[tokio::test]
	async fn a_failed_pinned_clone_through_a_link_to_an_empty_directory_keeps_the_link() {
		let temp = tempfile::tempdir().expect("tempdir");
		let url = a_source_repository(temp.path()).await;
		let dir = temp.path().join("empty");
		std::fs::create_dir(&dir).unwrap();
		let link = temp.path().join("link");
		std::os::unix::fs::symlink(&dir, &link).unwrap();
		let pinned = CloneOptions {
			sha: Some("0123456789abcdef0123456789abcdef01234567".to_owned()),
			..CloneOptions::default()
		};
		let err = clone(&url, &link, &pinned, None)
			.await
			.expect_err("a pinned clone of a commit the source lacks succeeded")
			.to_string();
		assert!(err.contains("failed to checkout"), "control: the clone itself failed: {err}");
		assert!(
			std::fs::symlink_metadata(&link).is_ok_and(|meta| meta.file_type().is_symlink()),
			"the failed clone removed the caller's link"
		);
		assert!(dir.is_dir(), "the failed clone removed the directory behind the link");
	}

	/// A url git reads as an option must reach git as the source it is.
	/// Read as `--bare`, `git clone` took the caller's checkout at the target
	/// as its source and cloned it beside the target; the pinned checkout
	/// then failed in the caller's checkout, and the clean-up removed it.
	/// The control: the caller's checkout is a repository git reads.
	#[tokio::test]
	async fn a_failed_pinned_clone_whose_url_reads_as_an_option_leaves_the_caller_checkout() {
		let temp = tempfile::tempdir().expect("tempdir");
		let checkout = temp.path().join("checkout");
		std::fs::create_dir(&checkout).unwrap();
		git(&checkout, &["init", "-q", "-b", "main"]).await;
		std::fs::write(checkout.join("caller-owned.txt"), b"the caller's bytes").unwrap();
		git(&checkout, &["add", "caller-owned.txt"]).await;
		git(&checkout, &["commit", "-q", "-m", "caller"]).await;
		assert_eq!(
			git(&checkout, &["rev-parse", "--is-inside-work-tree"]).await,
			"true",
			"control: the caller's checkout"
		);

		let pinned = CloneOptions {
			sha: Some("0123456789abcdef0123456789abcdef01234567".to_owned()),
			..CloneOptions::default()
		};
		clone("--bare", &checkout, &pinned, None)
			.await
			.expect_err("a pinned clone of the source --bare succeeded");
		assert_eq!(
			std::fs::read(checkout.join("caller-owned.txt"))
				.ok()
				.as_deref(),
			Some(&b"the caller's bytes"[..]),
			"the failed clone removed the caller's checkout"
		);
		assert!(checkout.join(".git").is_dir(), "the failed clone removed the caller's .git");
	}

	/// git is given the target as text. A target whose name is not UTF-8
	/// reached git as another name (U+FFFD for the byte), git cloned there,
	/// the pinned checkout then failed in the caller's directory, and the
	/// clean-up removed it. The control: the caller's directory holds its
	/// file before the call.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn a_failed_pinned_clone_into_a_name_that_is_not_utf8_leaves_the_caller_directory() {
		use std::os::unix::ffi::OsStrExt;
		let temp = tempfile::tempdir().expect("tempdir");
		let url = a_source_repository(temp.path()).await;
		let caller = temp
			.path()
			.join(std::ffi::OsStr::from_bytes(b"caller-\xff"));
		std::fs::create_dir(&caller).unwrap();
		std::fs::write(caller.join("caller-owned.txt"), b"the caller's bytes").unwrap();
		assert!(caller.join("caller-owned.txt").is_file(), "control: the caller's file");

		let pinned = CloneOptions {
			sha: Some("0123456789abcdef0123456789abcdef01234567".to_owned()),
			..CloneOptions::default()
		};
		clone(&url, &caller, &pinned, None)
			.await
			.expect_err("a pinned clone of a commit the source lacks succeeded");
		assert_eq!(
			std::fs::read(caller.join("caller-owned.txt"))
				.ok()
				.as_deref(),
			Some(&b"the caller's bytes"[..]),
			"the failed clone removed what the caller had in a directory whose name is not UTF-8"
		);
	}

	#[cfg(unix)]
	struct PipeHolder(tempfile::TempDir);

	#[cfg(unix)]
	impl PipeHolder {
		fn new() -> Self {
			Self(tempfile::tempdir().expect("tempdir"))
		}

		fn args() -> [String; 3] {
			[
				"-c".to_owned(),
				r#"alias.leak=!sh -c 'printf "out\n"; printf "err\n" >&2; sleep 20 & echo $! > sleep.pid'"#
					.to_owned(),
				"leak".to_owned(),
			]
		}
	}

	#[cfg(unix)]
	impl Drop for PipeHolder {
		fn drop(&mut self) {
			if let Ok(pid) = std::fs::read_to_string(self.0.path().join("sleep.pid"))
				&& let Ok(pid) = pid.trim().parse::<libc::pid_t>()
				&& pid > 0
			{
				// SAFETY: the pid belongs to the fixture's background sleep.
				unsafe {
					libc::kill(pid, libc::SIGKILL);
				}
			}
		}
	}

	#[cfg(unix)]
	#[test]
	fn sync_runner_bounds_drain_when_a_descendant_holds_pipes() {
		let fixture = PipeHolder::new();
		let started = std::time::Instant::now();
		let out = run_sync(fixture.0.path(), &PipeHolder::args(), SYNC_TIMEOUT).expect("run alias");
		assert!(started.elapsed() < Duration::from_secs(10), "drain outlived git");
		assert_eq!(out.exit_code, 0, "alias failed: {out:?}");
		assert_eq!(out.stdout, "out\n");
		assert_eq!(out.stderr, "err\n");
	}

	#[cfg(unix)]
	#[test]
	fn sync_readers_exit_after_repeated_calls_while_descendant_holds_pipes() {
		let fixtures = [PipeHolder::new(), PipeHolder::new(), PipeHolder::new()];
		let mut captures = Vec::new();
		for fixture in &fixtures {
			let args = PipeHolder::args();
			let mut cmd = std::process::Command::new("git");
			cmd.args(&args)
				.current_dir(fixture.0.path())
				.stdin(Stdio::null())
				.stdout(Stdio::piped())
				.stderr(Stdio::piped());
			apply_env(&mut cmd);
			detach_from_terminal(&mut cmd);
			ProcessTree::prepare(&mut cmd);
			let mut child = cmd.spawn().expect("spawn alias");
			let tree = ProcessTree::of(&child).expect("process tree");
			let stdout = spawn_sync_reader("git-cli-stdout", child.stdout.take(), OUTPUT_LIMIT_BYTES)
				.expect("stdout reader");
			let stderr = spawn_sync_reader("git-cli-stderr", child.stderr.take(), OUTPUT_LIMIT_BYTES)
				.expect("stderr reader");
			captures.extend([Arc::clone(&stdout.output), Arc::clone(&stderr.output)]);
			let out = wait_sync(&args, child, &tree, Some(stdout), Some(stderr), SYNC_TIMEOUT, None)
				.expect("wait for alias");
			assert_eq!(out.exit_code, 0, "alias failed: {out:?}");
			assert_eq!(out.stdout, "out\n");
			assert_eq!(out.stderr, "err\n");
		}
		let deadline = std::time::Instant::now() + Duration::from_secs(1);
		// After wait_sync drops its readers, only this test and any still-live
		// reader threads own the captures. No global counter races other tests.
		while captures
			.iter()
			.any(|capture| Arc::strong_count(capture) > 1)
			&& std::time::Instant::now() < deadline
		{
			std::thread::sleep(Duration::from_millis(10));
		}
		let live_readers = captures
			.iter()
			.filter(|capture| Arc::strong_count(capture) > 1)
			.count();
		assert_eq!(live_readers, 0, "reader threads survived output collection");
		for fixture in &fixtures {
			let pid: libc::pid_t = std::fs::read_to_string(fixture.0.path().join("sleep.pid"))
				.expect("sleep pid")
				.trim()
				.parse()
				.expect("numeric pid");
			// SAFETY: signal 0 only probes the fixture process, without killing
			// it.
			assert_eq!(unsafe { libc::kill(pid, 0) }, 0, "pipe holder exited before readers");
		}
	}

	#[test]
	fn sync_reader_exits_after_collection_while_pipe_stays_open() {
		use std::io::Write;

		let (read, mut write) = std::io::pipe().expect("pipe");
		let reader =
			spawn_sync_reader("git-cli-test", Some(read), OUTPUT_LIMIT_BYTES).expect("reader");
		write.write_all(b"out\n").expect("write output");
		let deadline = std::time::Instant::now() + Duration::from_secs(1);
		while reader.output.lock().unwrap().retained.len() < 4 && std::time::Instant::now() < deadline
		{
			std::thread::sleep(Duration::from_millis(10));
		}
		assert_eq!(reader.output.lock().unwrap().take(), "out\n");
		let deadline = std::time::Instant::now() + Duration::from_secs(1);
		while !reader.thread.is_finished() && std::time::Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(10));
		}
		assert!(reader.thread.is_finished(), "reader thread survived output collection");
		reader.thread.join().expect("reader finished");
		drop(write);
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn async_runner_bounds_drain_when_a_descendant_holds_pipes() {
		let fixture = PipeHolder::new();
		let started = std::time::Instant::now();
		let out = run(fixture.0.path(), &PipeHolder::args(), &RunOptions {
			read_only: true,
			timeout: Some(SYNC_TIMEOUT),
			..RunOptions::default()
		})
		.await
		.expect("run alias");
		assert!(started.elapsed() < Duration::from_secs(10), "drain outlived git");
		assert_eq!(out.exit_code, 0, "alias failed: {out:?}");
		assert_eq!(out.stdout, "out\n");
		assert_eq!(out.stderr, "err\n");
	}

	/// Set on the re-executed child; carries the fixture repository it should
	/// probe. Its presence is what tells the test body which side it is on.
	const ENV_PROBE_REPO: &str = "PI_VCS_TEST_ENV_PROBE_REPO";

	/// Asks git to report the ambient variables it was started with. A `!`-alias
	/// is the only way to make git print its own environment.
	const ENV_PROBE_ALIAS: &str = r#"!printf 'LC_ALL=[%s] LC_CTYPE=[%s] LC_MESSAGES=[%s] LITERAL=[%s] ICASE=[%s]' "$LC_ALL" "$LC_CTYPE" "$LC_MESSAGES" "$GIT_LITERAL_PATHSPECS" "$GIT_ICASE_PATHSPECS""#;

	/// A git left in the host's process group shares its terminal and can read
	/// the TUI's keystrokes and terminal replies (Tern TSP events leaked into
	/// the composer with their leading bytes missing). Both runners must start
	/// it in its own session.
	#[cfg(unix)]
	#[tokio::test]
	async fn runners_start_git_outside_the_host_process_group() {
		let dir = tempfile::tempdir().expect("tempdir");
		let args = ["-c".to_owned(), "alias.pgid=!ps -o pgid= -p $$".to_owned(), "pgid".to_owned()];
		// SAFETY: getpgrp has no preconditions.
		let host = unsafe { libc::getpgrp() };
		let sync = run_sync(dir.path(), &args, SYNC_TIMEOUT).expect("sync runner");
		let spawned = run(dir.path(), &args, &RunOptions::default())
			.await
			.expect("async runner");
		for out in [sync, spawned] {
			assert_eq!(out.exit_code, 0, "alias failed: {out:?}");
			let pgid: i32 = out.stdout.trim().parse().expect("pgid");
			assert_ne!(pgid, host, "git shares the host's process group: {out:?}");
		}
	}

	/// Two guarantees this crate builds on top of, both of which depend on what
	/// the child process actually receives:
	///
	/// - The ownership fallback reads git's diagnostic, and `LC_ALL` outranks
	///   `LC_MESSAGES`, so an inherited one hands back a translated message that
	///   [`is_dubious_ownership`] cannot match.
	/// - The `:(literal)` magic this crate builds is only explicit once the
	///   global pathspec modes are gone; `GIT_LITERAL_PATHSPECS=1` would turn
	///   the prefix into filename text and match nothing.
	///
	/// Asserted through [`run_sync`] rather than [`apply_env`] directly, because
	/// the regression this covers was the synchronous builder not calling the
	/// helper. The variables have to be present before the process starts, and
	/// `set_var` in a running test binary is observable by every other thread,
	/// so the probe runs in a re-executed copy of this test binary spawned with
	/// them already in its environment.
	#[test]
	fn sync_runner_pins_message_locale_and_scrubs_pathspec_modes() {
		if let Some(repo) = std::env::var_os(ENV_PROBE_REPO) {
			let out = run_sync(
				Path::new(&repo),
				&["-c".to_owned(), format!("alias.envprobe={ENV_PROBE_ALIAS}"), "envprobe".to_owned()],
				SYNC_TIMEOUT,
			)
			.expect("run alias");

			assert_eq!(out.exit_code, 0, "alias failed: {out:?}");
			assert!(out.stdout.contains("LC_ALL=[]"), "LC_ALL leaked: {out:?}");
			assert!(out.stdout.contains("LC_MESSAGES=[C]"), "messages not pinned: {out:?}");
			// The character locale is preserved so paths keep round-tripping as
			// UTF-8; only the message locale is forced.
			assert!(
				out.stdout.contains("LC_CTYPE=[fr_FR.UTF-8]"),
				"UTF-8 character locale dropped: {out:?}"
			);
			assert!(out.stdout.contains("LITERAL=[]"), "literal pathspec mode leaked: {out:?}");
			assert!(out.stdout.contains("ICASE=[]"), "icase pathspec mode leaked: {out:?}");
			return;
		}

		let dir = tempfile::tempdir().expect("tempdir");
		let init = std::process::Command::new("git")
			.args(["init", "-q", "-b", "main"])
			.current_dir(dir.path())
			.status()
			.expect("spawn git init");
		assert!(init.success(), "git init failed");

		let name = format!(
			"{}::sync_runner_pins_message_locale_and_scrubs_pathspec_modes",
			module_path!()
				.split_once("::")
				.expect("crate-qualified module path")
				.1
		);
		let child = std::process::Command::new(std::env::current_exe().expect("test binary"))
			.args(["--exact", &name, "--nocapture", "--test-threads=1"])
			.env(ENV_PROBE_REPO, dir.path())
			.env("LC_ALL", "fr_FR.UTF-8")
			.env("GIT_LITERAL_PATHSPECS", "1")
			.env("GIT_ICASE_PATHSPECS", "1")
			.output()
			.expect("re-exec test binary");
		assert!(
			child.status.success(),
			"environment probe failed:\n{}{}",
			String::from_utf8_lossy(&child.stdout),
			String::from_utf8_lossy(&child.stderr)
		);
	}

	/// A deadline-killed git must receive SIGTERM before SIGKILL. git unlinks
	/// its lock files (`index.lock`, ref locks) from its SIGTERM handler and
	/// cannot on SIGKILL, so a SIGKILL-only deadline leaves a stale lock that
	/// fails every later write in that worktree until a human deletes it.
	///
	/// A `!` alias stands in for git holding `index.lock`: git runs the alias
	/// shell with `clean_on_exit`, forwarding the SIGTERM it receives to the
	/// shell and waiting for it — the same handler that unlinks its own locks.
	#[cfg(unix)]
	#[test]
	fn run_sync_deadline_lets_git_release_its_locks()
	-> std::result::Result<(), Box<dyn std::error::Error>> {
		let dir = tempfile::tempdir()?;
		let lock = dir.path().join("index.lock");
		let script = dir.path().join("hold-lock.sh");
		const HOLD_LOCK: &str = "#!/bin/sh
trap 'rm -f \"$1\"; kill $sleeper; exit 143' TERM
touch \"$1\"
sleep 60 & sleeper=$!
wait $sleeper
";
		// A child writes the script (`testprog`), so no fork by another
		// test's thread can keep it busy when git runs it.
		crate::testprog::write(&script, HOLD_LOCK);
		let args = [
			"-c".to_owned(),
			format!("alias.hold-lock=!{}", script.display()),
			"hold-lock".to_owned(),
			lock.display().to_string(),
		];
		let started = std::time::Instant::now();
		let err = run_sync(dir.path(), &args, Duration::from_millis(300)).unwrap_err();
		assert!(matches!(err, Error::CliTimeout { .. }), "{err:?}");
		assert!(
			!lock.exists(),
			"git never got to run its SIGTERM handler: the lock it held survived the deadline"
		);
		assert!(
			started.elapsed() < TERMINATE_GRACE,
			"child honoured SIGTERM but the runner still waited out the grace period"
		);
		Ok(())
	}

	/// A child that ignores SIGTERM is still killed once the grace period
	/// elapses; the deadline stays a bound, not a request.
	#[cfg(unix)]
	#[test]
	fn terminate_sync_kills_a_child_that_ignores_sigterm()
	-> std::result::Result<(), Box<dyn std::error::Error>> {
		let mut cmd = std::process::Command::new("sh");
		cmd.args(["-c", "trap '' TERM; sleep 60"])
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null());
		detach_from_terminal(&mut cmd);
		ProcessTree::prepare(&mut cmd);
		let mut child = cmd.spawn()?;
		let tree = ProcessTree::of(&child)?;
		let started = std::time::Instant::now();
		terminate_sync(&mut child, &tree, Duration::from_millis(200));
		assert!(child.try_wait()?.is_some(), "child outlived the grace period");
		assert!(started.elapsed() < Duration::from_secs(5), "took {:?}", started.elapsed());
		Ok(())
	}

	/// A cancel stops what git started too, on both runners: git leaves its
	/// children running when it is stopped.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn a_cancel_stops_the_processes_git_started() {
		for sync in [true, false] {
			let dir = tempfile::tempdir().expect("tempdir");
			let pid_file = dir.path().join("sleep.pid");
			let args = [
				"-c".to_owned(),
				"alias.nest=!sleep 60 & echo $! > sleep.pid; wait".to_owned(),
				"nest".to_owned(),
			];
			let cancel = CancellationToken::new();
			let trigger = std::thread::spawn({
				let (cancel, pid_file) = (cancel.clone(), pid_file.clone());
				move || {
					// A loaded machine can take seconds to start git; the bound
					// only limits a failure.
					let deadline = std::time::Instant::now() + Duration::from_secs(60);
					while !std::fs::read_to_string(&pid_file).is_ok_and(|pid| pid.ends_with('\n'))
						&& std::time::Instant::now() < deadline
					{
						std::thread::sleep(Duration::from_millis(10));
					}
					cancel.cancel();
				}
			});
			let out = if sync {
				run_sync_cancellable(dir.path(), &args, COMMAND_TIMEOUT, Some(&cancel))
			} else {
				let options = RunOptions { cancel: Some(cancel.clone()), ..RunOptions::default() };
				run(dir.path(), &args, &options).await
			};
			trigger.join().expect("trigger");
			assert!(matches!(out, Err(Error::Canceled)), "sync {sync}: {out:?}");
			let pid: libc::pid_t = std::fs::read_to_string(&pid_file)
				.expect("sleep pid")
				.trim()
				.parse()
				.expect("numeric pid");
			// Gone, or exited and not yet reaped by the process that adopted it.
			let stopped = || {
				std::fs::read_to_string(format!("/proc/{pid}/stat")).map_or(true, |stat| {
					stat
						.rsplit_once(") ")
						.is_some_and(|(_, rest)| rest.starts_with('Z'))
				})
			};
			let deadline = std::time::Instant::now() + Duration::from_secs(5);
			while !stopped() && std::time::Instant::now() < deadline {
				std::thread::sleep(Duration::from_millis(10));
			}
			let left = !stopped();
			if left {
				// SAFETY: kill(2) on the sleep this test started.
				unsafe {
					libc::kill(pid, libc::SIGKILL);
				}
			}
			assert!(!left, "sync {sync}: the sleep git started outlived the cancel");
		}
	}

	/// A cancel stops a git that reads none of its input: the async runner
	/// writes stdin beside the wait, not before it.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn a_cancel_stops_a_git_that_reads_no_stdin() {
		let dir = tempfile::tempdir().expect("tempdir");
		let started = dir.path().join("started");
		let args = [
			"-c".to_owned(),
			"alias.idle=!echo > started; exec sleep 30".to_owned(),
			"idle".to_owned(),
		];
		let cancel = CancellationToken::new();
		let trigger = std::thread::spawn({
			let (cancel, started) = (cancel.clone(), started.clone());
			move || {
				// A loaded machine can take seconds to start git; the bound only
				// limits a failure.
				let deadline = std::time::Instant::now() + Duration::from_secs(60);
				while !started.exists() && std::time::Instant::now() < deadline {
					std::thread::sleep(Duration::from_millis(10));
				}
				cancel.cancel();
				std::time::Instant::now()
			}
		});
		// More than a pipe holds: the write blocks until git reads or ends.
		let options = RunOptions {
			stdin: Some(vec![b'x'; 4 << 20]),
			cancel: Some(cancel),
			..RunOptions::default()
		};
		let out = run(dir.path(), &args, &options).await;
		let ended = std::time::Instant::now();
		let cancelled = trigger.join().expect("trigger");
		assert!(started.exists(), "git never started");
		assert!(matches!(out, Err(Error::Canceled)), "{out:?}");
		let after = ended.saturating_duration_since(cancelled);
		assert!(after < Duration::from_secs(10), "the call outlived the cancel by {after:?}");
	}

	/// The async runner lets go of git's stdin before it returns, also while a
	/// process git started holds the pipe's other end and reads none of it.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn the_async_runner_lets_go_of_stdin_a_descendant_holds() {
		let dir = tempfile::tempdir().expect("tempdir");
		// An asynchronous list reads /dev/null unless told otherwise: fd 3
		// hands git's stdin to the sleep.
		let args = [
			"-c".to_owned(),
			"alias.hold=!exec 3<&0; sleep 30 <&3 3<&- >/dev/null 2>&1 & echo $! > sleep.pid"
				.to_owned(),
			"hold".to_owned(),
		];
		// More than a pipe holds: the write blocks while nothing reads.
		let options = RunOptions { stdin: Some(vec![b'x'; 4 << 20]), ..RunOptions::default() };
		let out = run(dir.path(), &args, &options).await;
		let pid: libc::pid_t = std::fs::read_to_string(dir.path().join("sleep.pid"))
			.expect("sleep pid")
			.trim()
			.parse()
			.expect("numeric pid");
		let pipe = std::fs::read_link(format!("/proc/{pid}/fd/0"));
		// Whether this process still holds an end of the pipe the sleep reads.
		let held = pipe.as_ref().is_ok_and(|pipe| {
			std::fs::read_dir("/proc/self/fd").is_ok_and(|fds| {
				fds.flatten()
					.any(|fd| std::fs::read_link(fd.path()).is_ok_and(|target| target == *pipe))
			})
		});
		// SAFETY: kill(2) on the sleep this test started.
		unsafe {
			libc::kill(pid, libc::SIGKILL);
		}
		let pipe = pipe.expect("the sleep's stdin");
		assert!(
			pipe.to_string_lossy().starts_with("pipe:"),
			"the sleep reads {pipe:?}, not git's stdin"
		);
		assert!(matches!(&out, Ok(out) if out.exit_code == 0), "{out:?}");
		assert!(!held, "the runner still holds git's stdin ({pipe:?}) after it returned");
	}

	/// The directory [`exit_after_cancel_child`] runs its git in.
	#[cfg(target_os = "linux")]
	const ENV_EXIT_AFTER_CANCEL: &str = "OMP_VCS_TEST_EXIT_AFTER_CANCEL_DIR";

	/// Re-executed by [`a_cancel_stops_git_before_the_process_exits`]: it runs
	/// a git that starts a `sleep` on a thread, and on its first stdin line
	/// triggers the token, calls [`stop_cancelled_runs`] and exits at once,
	/// before the run's loop can see the token. Run alone, it does nothing.
	#[cfg(target_os = "linux")]
	#[test]
	fn exit_after_cancel_child() {
		let Some(dir) = std::env::var_os(ENV_EXIT_AFTER_CANCEL) else {
			return;
		};
		let cancel = CancellationToken::new();
		std::thread::spawn({
			let cancel = cancel.clone();
			move || {
				let args = [
					"-c".to_owned(),
					"alias.nest=!sleep 60 & echo $! > sleep.pid; wait".to_owned(),
					"nest".to_owned(),
				];
				let _ = run_sync_cancellable(Path::new(&dir), &args, COMMAND_TIMEOUT, Some(&cancel));
			}
		});
		let mut line = String::new();
		let _ = std::io::stdin().read_line(&mut line);
		cancel.cancel();
		stop_cancelled_runs();
		std::process::exit(0);
	}

	/// A cancel stops git on the thread that triggers it when that thread
	/// calls [`stop_cancelled_runs`]: a process that exits right after it
	/// leaves no git running, though the run's own loop never saw the token.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_cancel_stops_git_before_the_process_exits() {
		let dir = tempfile::tempdir().expect("tempdir");
		let pid_file = dir.path().join("sleep.pid");
		let name = format!(
			"{}::exit_after_cancel_child",
			module_path!()
				.split_once("::")
				.expect("crate-qualified module path")
				.1
		);
		let mut fixture = std::process::Command::new(std::env::current_exe().expect("test binary"))
			.args(["--exact", &name, "--nocapture", "--test-threads=1"])
			.env(ENV_EXIT_AFTER_CANCEL, dir.path())
			.stdin(Stdio::piped())
			.stdout(Stdio::null())
			.spawn()
			.expect("fixture");
		// A loaded machine can take seconds to start git; the bound only limits
		// a failure.
		let deadline = std::time::Instant::now() + Duration::from_secs(60);
		while !std::fs::read_to_string(&pid_file).is_ok_and(|pid| pid.ends_with('\n'))
			&& std::time::Instant::now() < deadline
		{
			std::thread::sleep(Duration::from_millis(10));
		}
		let sleep: libc::pid_t = std::fs::read_to_string(&pid_file)
			.expect("sleep pid")
			.trim()
			.parse()
			.expect("numeric pid");
		let stat = |pid: libc::pid_t| std::fs::read_to_string(format!("/proc/{pid}/stat")).ok();
		// The sleep is in the group git leads: field 5 of its stat.
		let group: libc::pid_t = stat(sleep)
			.and_then(|stat| stat.rsplit_once(") ")?.1.split(' ').nth(2)?.parse().ok())
			.expect("the sleep's process group");
		{
			use std::io::Write;
			let mut input = fixture.stdin.take().expect("fixture stdin");
			writeln!(input, "cancel").expect("fixture input");
		}
		let exited = fixture.wait().expect("fixture exit");
		// Gone, or exited and not yet reaped by the process that adopted it.
		let stopped = |pid: libc::pid_t| {
			stat(pid).is_none_or(|stat| {
				stat
					.rsplit_once(") ")
					.is_some_and(|(_, rest)| rest.starts_with('Z'))
			})
		};
		let deadline = std::time::Instant::now() + Duration::from_secs(5);
		while !(stopped(sleep) && stopped(group)) && std::time::Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(10));
		}
		let left: Vec<_> = [group, sleep]
			.into_iter()
			.filter(|&pid| !stopped(pid))
			.collect();
		if !left.is_empty() {
			// SAFETY: kill(2) on the group this test's fixture started, a member
			// of which still runs.
			unsafe {
				libc::kill(-group, libc::SIGKILL);
			}
		}
		assert!(exited.success(), "fixture {exited:?}");
		assert!(
			left.is_empty(),
			"git and its sleep outlived the process that cancelled them: {left:?}"
		);
	}

	/// A write error other than a broken pipe stops git and fails the call at
	/// once, with that error: it does not wait for git to end or for the
	/// deadline.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn a_write_error_stops_git_at_once() {
		let dir = tempfile::tempdir().expect("tempdir");
		let pid_file = dir.path().join("sleep.pid");
		let args = [
			"-c".to_owned(),
			"alias.nest=!sleep 60 & echo $! > sleep.pid; wait".to_owned(),
			"nest".to_owned(),
		];
		let options = RunOptions { timeout: Some(Duration::from_secs(30)), ..RunOptions::default() };
		let failed_at = Arc::new(Mutex::new(None));
		let feed = {
			let (pid_file, failed_at) = (pid_file.clone(), Arc::clone(&failed_at));
			move |_: Option<&[u8]>, _: Option<tokio::process::ChildStdin>| async move {
				// A loaded machine can take seconds to start git; the bound only
				// limits a failure.
				let deadline = std::time::Instant::now() + Duration::from_secs(60);
				while !std::fs::read_to_string(&pid_file).is_ok_and(|pid| pid.ends_with('\n'))
					&& std::time::Instant::now() < deadline
				{
					tokio::time::sleep(Duration::from_millis(10)).await;
				}
				*failed_at.lock().unwrap() = Some(std::time::Instant::now());
				Err::<(), _>(std::io::Error::other("injected write error"))
			}
		};
		let out = run_feeding(dir.path(), &args, &options, feed).await;
		let ended = std::time::Instant::now();
		let failed_at = failed_at.lock().unwrap().expect("the write ran");
		let pid: libc::pid_t = std::fs::read_to_string(&pid_file)
			.expect("sleep pid")
			.trim()
			.parse()
			.expect("numeric pid");
		// Gone, or exited and not yet reaped by the process that adopted it.
		let stopped = || {
			std::fs::read_to_string(format!("/proc/{pid}/stat")).map_or(true, |stat| {
				stat
					.rsplit_once(") ")
					.is_some_and(|(_, rest)| rest.starts_with('Z'))
			})
		};
		let deadline = std::time::Instant::now() + Duration::from_secs(5);
		while !stopped() && std::time::Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(10));
		}
		let left = !stopped();
		if left {
			// SAFETY: kill(2) on the sleep this test started.
			unsafe {
				libc::kill(pid, libc::SIGKILL);
			}
		}
		assert!(
			matches!(&out, Err(Error::Io(err)) if err.to_string() == "injected write error"),
			"{out:?}"
		);
		let after = ended.saturating_duration_since(failed_at);
		assert!(after < Duration::from_secs(10), "the call outlived the write error by {after:?}");
		assert!(!left, "the sleep git started outlived the write error");
	}

	/// A broken pipe is git's answer to input it does not read: the call
	/// waits for git and returns its exit status.
	#[cfg(unix)]
	#[tokio::test]
	async fn a_broken_pipe_leaves_git_s_exit_status() {
		let dir = tempfile::tempdir().expect("tempdir");
		let args = ["-c".to_owned(), "alias.late=!sleep 1; exit 3".to_owned(), "late".to_owned()];
		let feed = |_: Option<&[u8]>, _: Option<tokio::process::ChildStdin>| async {
			Err::<(), _>(std::io::Error::from(std::io::ErrorKind::BrokenPipe))
		};
		// The bound only limits a failure: a loaded machine can take seconds to
		// start git.
		let options = RunOptions { timeout: Some(Duration::from_secs(30)), ..RunOptions::default() };
		let out = run_feeding(dir.path(), &args, &options, feed).await;
		assert!(matches!(&out, Ok(out) if out.exit_code == 3), "{out:?}");
	}

	/// A cancel triggered before the call starts no git: the spawn would fail
	/// in a directory that does not exist, and the call reports the cancel
	/// instead.
	#[tokio::test]
	async fn a_cancel_before_the_call_starts_no_git() {
		let dir = tempfile::tempdir().expect("tempdir");
		let missing = dir.path().join("missing");
		let cancel = CancellationToken::new();
		cancel.cancel();
		let args = ["status".to_owned()];
		let sync = run_status(&missing, &args, &[], SYNC_TIMEOUT, OUTPUT_LIMIT_BYTES, Some(&cancel));
		assert!(matches!(sync, Err(Error::Canceled)), "{sync:?}");
		let options = RunOptions { cancel: Some(cancel), ..RunOptions::default() };
		let spawned = run(&missing, &args, &options).await;
		assert!(matches!(spawned, Err(Error::Canceled)), "{spawned:?}");
	}
}
