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
//! handling), `--no-optional-locks` for reads, ambient `GIT_DIR`-family vars
//! stripped, bounded output capture, and deadline + SIGTERM→SIGKILL termination
//! on both the async and sync runners (git releases its lock files from its
//! SIGTERM handler only).

use std::{
	ffi::{OsStr, OsString},
	path::Path,
	process::Stdio,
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

const TERMINATE_GRACE: Duration = Duration::from_secs(5);
const TRUNCATION_MARKER: &str = "\n[git subprocess output truncated at the capture limit]\n";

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
	pub fn into_checked<A: AsRef<OsStr>>(self, args: &[A]) -> Result<Self> {
		if self.exit_code == 0 {
			return Ok(self);
		}
		Err(Error::Cli {
			command:   command_line(args),
			exit_code: self.exit_code,
			stdout:    self.stdout,
			stderr:    self.stderr,
		})
	}
}

/// Options for one fallback invocation.
#[derive(Debug, Default)]
pub(crate) struct RunOptions {
	/// Prefix `--no-optional-locks` instead of pinning fsmonitor/untracked-cache
	/// off.
	pub read_only: bool,
	/// Deadline; [`COMMAND_TIMEOUT`] when unset.
	pub timeout:   Option<Duration>,
	/// Bytes piped to stdin (commit messages, `update-ref --stdin` scripts).
	pub stdin:     Option<Vec<u8>>,
	/// Cooperative cancellation: the child is terminated when triggered.
	pub cancel:    Option<CancellationToken>,
}

/// Build the hardened argv prefix.
///
/// Reads get `--no-optional-locks`, which already keeps them from rewriting
/// the index, so they keep the repository's fsmonitor and untracked cache: a
/// whole-worktree status on a large repo polled by every open session is far
/// cheaper with both. Writes pin both off so a transient subprocess never
/// mutates fsmonitor/untracked-cache state in the index.
fn hardened_args(args: &[String], read_only: bool) -> Vec<String> {
	let mut out = hardened_prefix(args, read_only);
	out.extend(args.iter().cloned());
	out
}

/// What [`hardened_args`] puts before `args`.
fn hardened_prefix<A: AsRef<OsStr>>(args: &[A], read_only: bool) -> Vec<String> {
	let mut out = Vec::with_capacity(4);
	if read_only {
		if !args.iter().any(|arg| arg.as_ref() == "--no-optional-locks") {
			out.push("--no-optional-locks".to_owned());
		}
	} else {
		for pin in ["core.fsmonitor=false", "core.untrackedCache=false"] {
			out.push("-c".to_owned());
			out.push(pin.to_owned());
		}
	}
	out
}

/// `git` and `args` as one line for a message. Only a message reads it:
/// git is given the arguments themselves, so a byte that is not UTF-8
/// reads as U+FFFD here and nowhere else.
fn command_line<A: AsRef<OsStr>>(args: &[A]) -> String {
	let mut line = String::from("git");
	for arg in args {
		line.push(' ');
		line.push_str(&arg.as_ref().to_string_lossy());
	}
	line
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
fn apply_env(cmd: &mut impl EnvSink) {
	for stripped in [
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
/// Non-zero exits are returned in [`CliOutput`], not raised. The arguments
/// reach git as they are, a path that is not UTF-8 included.
pub(crate) async fn run<A: AsRef<OsStr> + Sync>(
	cwd: &Path,
	args: &[A],
	options: &RunOptions,
) -> Result<CliOutput> {
	let argv: Vec<OsString> = hardened_prefix(args, options.read_only)
		.into_iter()
		.map(OsString::from)
		.chain(args.iter().map(|arg| arg.as_ref().to_owned()))
		.collect();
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
	detach_from_terminal(cmd.as_std_mut());
	let mut child = cmd.spawn().map_err(|err| spawn_error(cwd, err))?;

	if let Some(stdin) = &options.stdin
		&& let Some(mut pipe) = child.stdin.take()
	{
		use tokio::io::AsyncWriteExt;
		// A child that exits early (e.g. usage error) closes the pipe;
		// that is its answer, not ours to fail on.
		let _ = pipe.write_all(stdin).await;
		let _ = pipe.shutdown().await;
	}

	let stdout = child.stdout.take().expect("stdout piped");
	let stderr = child.stderr.take().expect("stderr piped");
	let stdout_task = tokio::spawn(read_capped(stdout));
	let stderr_task = tokio::spawn(read_capped(stderr));

	let timeout = options.timeout.unwrap_or(COMMAND_TIMEOUT);
	let cancel = options.cancel.clone().unwrap_or_default();
	let exit = tokio::select! {
		status = tokio::time::timeout(timeout, child.wait()) => match status {
			Ok(status) => status.map_err(Error::Io)?,
			Err(_elapsed) => {
				terminate(&mut child).await;
				stdout_task.abort();
				stderr_task.abort();
				return Err(Error::CliTimeout { command: command_line(&argv) });
			},
		},
		() = cancel.cancelled() => {
			terminate(&mut child).await;
			stdout_task.abort();
			stderr_task.abort();
			return Err(Error::Canceled);
		},
	};

	let stdout = stdout_task
		.await
		.map_err(|err| Error::backend("git run", err))??;
	let stderr = stderr_task
		.await
		.map_err(|err| Error::backend("git run", err))??;
	Ok(CliOutput { exit_code: exit.code().unwrap_or(-1), stdout, stderr })
}

/// Run `git` asynchronously and map a non-zero exit to [`Error::Cli`].
pub(crate) async fn run_checked<A: AsRef<OsStr> + Sync>(
	cwd: &Path,
	args: &[A],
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

/// Whether `err` describes a CLI that could not do the work at all while the
/// in-process gitoxide path still can.
pub(crate) fn prefers_in_process(err: &Error) -> bool {
	is_spawn_failure(err) || is_dubious_ownership(err)
}

/// Synchronous bounded runner with a caller-chosen deadline; render paths pass
/// [`SYNC_TIMEOUT`] so a stalled git cannot freeze the UI. Stdout/stderr are
/// drained concurrently with capped retention, so output larger than the OS
/// pipe buffer can never stall the child into a spurious timeout.
pub(crate) fn run_sync(cwd: &Path, args: &[String], timeout: Duration) -> Result<CliOutput> {
	run_sync_capped(cwd, args, timeout, OUTPUT_LIMIT_BYTES)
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
	run_sync_impl(cwd, args, timeout, OUTPUT_LIMIT_BYTES, Some(input), false)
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
	run_sync_impl(cwd, args, timeout, limit, None, false)
}

/// Write-capable runner with an explicit retention cap.
///
/// This keeps the repository's fsmonitor and untracked-cache configuration,
/// just as the user's own git command would. Pinning either off while an index
/// write is allowed would drop its extension from the rewritten index. Callers
/// use this only after a lock-free read has established that the index stat
/// cache needs a refresh.
pub(crate) fn run_sync_writable_capped(
	cwd: &Path,
	args: &[String],
	timeout: Duration,
	limit: usize,
) -> Result<CliOutput> {
	run_sync_impl(cwd, args, timeout, limit, None, true)
}

/// Shared synchronous runner behind [`run_sync_capped`], [`run_sync_write`]
/// and [`run_sync_writable_capped`]: read-only when `write` is `None` and
/// `allow_index_write` is false. `allow_index_write` passes the caller's argv
/// unhardened and removes the `GIT_OPTIONAL_LOCKS=0` read policy, letting a
/// command that modifies the index report a lock conflict through its exit
/// status.
fn run_sync_impl(
	cwd: &Path,
	args: &[String],
	timeout: Duration,
	limit: usize,
	write: Option<&SyncWrite<'_>>,
	allow_index_write: bool,
) -> Result<CliOutput> {
	let hardened = (!allow_index_write).then(|| hardened_args(args, write.is_none()));
	let argv = hardened.as_deref().unwrap_or(args);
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
	}
	if allow_index_write {
		// `--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0` are the same switch;
		// pinning the environment variable would re-disable the writer.
		cmd.env_remove("GIT_OPTIONAL_LOCKS");
	}
	let mut child = cmd.spawn().map_err(|err| spawn_error(cwd, err))?;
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
		wait_sync(argv, child, stdout, stderr, timeout)
	})
}

/// Deadline loop and output collection for [`run_sync_impl`].
fn wait_sync(
	argv: &[String],
	mut child: std::process::Child,
	stdout: Option<std::thread::JoinHandle<String>>,
	stderr: Option<std::thread::JoinHandle<String>>,
	timeout: Duration,
) -> Result<CliOutput> {
	let deadline = std::time::Instant::now() + timeout;
	let status = loop {
		match child.try_wait()? {
			Some(status) => break Some(status),
			None if std::time::Instant::now() >= deadline => {
				terminate_sync(&mut child, TERMINATE_GRACE);
				break None;
			},
			None => std::thread::sleep(Duration::from_millis(10)),
		}
	};
	// The child has exited (or been killed), so the pipes reach EOF and the
	// readers terminate; join can only block briefly on the final drain.
	let stdout = stdout.map_or_default(|h| h.join().unwrap_or_default());
	let stderr = stderr.map_or_default(|h| h.join().unwrap_or_default());
	let Some(status) = status else {
		return Err(Error::CliTimeout { command: format!("git {}", argv.join(" ")) });
	};
	Ok(CliOutput { exit_code: status.code().unwrap_or(-1), stdout, stderr })
}

/// SIGTERM, grace period, then SIGKILL — the synchronous twin of [`terminate`].
///
/// git unlinks its lock files (`index.lock`, ref locks) from its SIGTERM
/// handler and cannot on SIGKILL. A deadline that only SIGKILLs leaves a stale
/// lock behind, and every later write in that worktree fails until someone
/// deletes it by hand.
fn terminate_sync(child: &mut std::process::Child, grace: Duration) {
	#[cfg(unix)]
	{
		// SAFETY: plain kill(2) on a pid we own; no memory is touched.
		unsafe {
			libc::kill(child.id() as i32, libc::SIGTERM);
		}
		let deadline = std::time::Instant::now() + grace;
		while std::time::Instant::now() < deadline {
			if matches!(child.try_wait(), Ok(Some(_))) {
				return;
			}
			std::thread::sleep(Duration::from_millis(10));
		}
	}
	// Off unix there is no SIGTERM to give `grace` to: the kill below is the
	// only signal.
	#[cfg(not(unix))]
	let _ = grace;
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
	stream: Option<impl std::io::Read + Send + 'static>,
	limit: usize,
) -> Option<std::thread::JoinHandle<String>> {
	let stream = stream?;
	std::thread::Builder::new()
		.name(name.into())
		.spawn(move || read_capped_sync(stream, limit))
		.ok()
}

/// Synchronous mirror of [`read_capped`]: cap retention at `limit` while
/// draining to EOF so the child never blocks.
fn read_capped_sync(mut stream: impl std::io::Read, limit: usize) -> String {
	let mut retained: Vec<u8> = Vec::new();
	let mut buf = [0u8; 8 * 1024];
	let mut truncated = false;
	loop {
		let n = match stream.read(&mut buf) {
			Ok(0) | Err(_) => break,
			Ok(n) => n,
		};
		if truncated {
			continue;
		}
		let remaining = limit - retained.len();
		if n <= remaining {
			retained.extend_from_slice(&buf[..n]);
		} else {
			retained.extend_from_slice(&buf[..remaining]);
			truncated = true;
		}
	}
	let mut text = String::from_utf8_lossy_owned(retained);
	if truncated {
		text.push_str(TRUNCATION_MARKER);
	}
	text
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
async fn read_capped(mut stream: impl tokio::io::AsyncRead + Unpin) -> Result<String> {
	let mut retained: Vec<u8> = Vec::new();
	let mut buf = [0u8; 8 * 1024];
	let mut truncated = false;
	loop {
		let n = stream.read(&mut buf).await.map_err(Error::Io)?;
		if n == 0 {
			break;
		}
		if truncated {
			continue;
		}
		let remaining = OUTPUT_LIMIT_BYTES - retained.len();
		if n <= remaining {
			retained.extend_from_slice(&buf[..n]);
		} else {
			retained.extend_from_slice(&buf[..remaining]);
			truncated = true;
		}
	}
	let mut text = String::from_utf8_lossy_owned(retained);
	if truncated {
		text.push_str(TRUNCATION_MARKER);
	}
	Ok(text)
}

/// SIGTERM, grace period, then SIGKILL.
async fn terminate(child: &mut tokio::process::Child) {
	#[cfg(unix)]
	if let Some(pid) = child.id() {
		// SAFETY: plain kill(2) on a pid we own; no memory is touched.
		unsafe {
			libc::kill(pid as i32, libc::SIGTERM);
		}
		if tokio::time::timeout(TERMINATE_GRACE, child.wait())
			.await
			.is_ok()
		{
			return;
		}
	}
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

/// Clone `url` into `target_dir`.
///
/// A failure removes only what this call made: the target directory where
/// it was not there before the call, and where the clone went into an empty
/// directory that was there, what the clone wrote into it. A target that
/// was there before the call is never removed, and one git refuses (a
/// directory that holds anything, a file, a symbolic link) is left as it
/// was.
///
/// Shallow (`--depth 1 --single-branch`) unless a specific SHA is pinned:
/// a shallow clone only fetches the tip, so checking out a non-tip commit
/// would fail with "reference is not a tree".
pub async fn clone(
	url: &str,
	target_dir: &Path,
	options: &CloneOptions,
	cancel: Option<CancellationToken>,
) -> Result<()> {
	let absolute = std::path::absolute(target_dir)?;
	// The target as git reads it, read before anything is made, so a
	// refusal leaves the filesystem as it was.
	let target = super::git_path("git clone", &absolute)?;
	let parent = absolute
		.parent()
		.map_or_else(|| absolute.clone(), Path::to_owned);
	tokio::fs::create_dir_all(&parent).await?;
	// The target is made here, so the call knows which directory is its
	// own: git clones into an empty directory that is there as into one it
	// makes itself, and a target that was there stays whatever git does.
	let made = match tokio::fs::create_dir(&absolute).await {
		Ok(()) => true,
		Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => false,
		Err(err) => return Err(err.into()),
	};

	let shallow = options.sha.is_none();
	let mut args: Vec<OsString> = vec!["clone".into()];
	if shallow {
		args.push("--depth".into());
		args.push("1".into());
	}
	if let Some(ref_name) = &options.ref_name {
		args.push("--branch".into());
		args.push(ref_name.into());
		args.push("--single-branch".into());
	} else if shallow {
		args.push("--single-branch".into());
	}
	args.push(url.into());
	args.push(target);

	let run_options = RunOptions {
		timeout: Some(options.timeout.unwrap_or(NETWORK_TIMEOUT)),
		cancel: cancel.clone(),
		..RunOptions::default()
	};
	let outcome = run_checked(&parent, &args, &run_options).await;
	if let Err(err) = outcome {
		// What git wrote into an empty directory that was there, git
		// removes itself; one that held anything, git refused.
		if made {
			let _ = tokio::fs::remove_dir_all(&absolute).await;
		}
		return Err(err);
	}

	if let Some(sha) = &options.sha {
		let checkout = run_checked(&absolute, &["checkout".to_owned(), sha.clone()], &RunOptions {
			cancel,
			..RunOptions::default()
		})
		.await;
		if checkout.is_err() {
			// git cloned into the target only because it was empty, so all
			// it holds now is the clone's.
			let _ = if made {
				tokio::fs::remove_dir_all(&absolute).await
			} else {
				remove_contents(&absolute).await
			};
			return Err(Error::backend(
				"git clone",
				format!("failed to checkout SHA {sha} in cloned repository {url}"),
			));
		}
	}
	Ok(())
}

/// Removes everything in the directory `dir`, keeping the directory.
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

#[cfg(test)]
mod tests {
	use super::*;

	/// Set on the re-executed child; carries the fixture repository it should
	/// probe. Its presence is what tells the test body which side it is on.
	const ENV_PROBE_REPO: &str = "PI_VCS_TEST_ENV_PROBE_REPO";

	/// A clone target spelled verbatim is an ordinary directory that has a
	/// plain spelling, and the clone must write that spelling to git rather
	/// than refuse the path: end to end, a real `git clone` into a
	/// `\\?\C:\…` target that is not there yet.
	#[cfg(windows)]
	#[tokio::test]
	async fn clone_takes_an_ordinary_verbatim_target() {
		let temp = tempfile::tempdir().expect("tempdir");
		let verbatim = std::fs::canonicalize(temp.path()).expect("canonical tempdir");
		assert!(
			verbatim.as_os_str().to_string_lossy().starts_with(r"\\?\"),
			"canonicalize answers the verbatim spelling: {}",
			verbatim.display()
		);
		let source = crate::git::real_path(temp.path())
			.expect("plain temporary root")
			.join("source");
		std::fs::create_dir(&source).expect("source directory");
		for args in [
			vec!["init".to_owned(), "-q".to_owned(), "-b".to_owned(), "main".to_owned()],
			vec!["config".to_owned(), "user.name".to_owned(), "Test".to_owned()],
			vec!["config".to_owned(), "user.email".to_owned(), "test@example.com".to_owned()],
			vec![
				"commit".to_owned(),
				"-q".to_owned(),
				"--allow-empty".to_owned(),
				"-m".to_owned(),
				"base".to_owned(),
			],
		] {
			let out = run_sync(&source, &args, SYNC_TIMEOUT).expect("git in the source");
			assert_eq!(out.exit_code, 0, "git {args:?}: {out:?}");
		}

		let target = verbatim.join("clone");
		clone(&source.to_string_lossy().replace('\\', "/"), &target, &CloneOptions::default(), None)
			.await
			.expect("clone into an ordinary verbatim target");
		assert!(target.join(".git").is_dir(), "the clone left no checkout at {}", target.display());
		let head = run_sync(&target, &["rev-parse".to_owned(), "HEAD".to_owned()], SYNC_TIMEOUT)
			.expect("git in the clone");
		assert_eq!(head.exit_code, 0, "git in the clone: {head:?}");

		// The control: a target Win32 reads as another directory is still
		// refused by name, before any git runs.
		let dotted = verbatim.join("checkout.");
		let refused = clone(
			&source.to_string_lossy().replace('\\', "/"),
			&dotted,
			&CloneOptions::default(),
			None,
		)
		.await
		.expect_err("a target with no plain spelling must be refused")
		.to_string();
		assert!(refused.contains("cannot be given to git"), "{refused}");
		assert!(
			!verbatim.join("checkout").exists(),
			"the refused target was cloned into its Win32 sibling"
		);
	}

	/// Runs git in `dir` and requires it to succeed.
	fn git_in(dir: &Path, args: &[&str]) {
		let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
		let out = run_sync(dir, &args, SYNC_TIMEOUT).expect("git runs");
		assert_eq!(out.exit_code, 0, "git {args:?}: {out:?}");
	}

	/// A repository with one commit at `dir/source`, and the URL a clone
	/// reads it by.
	fn a_source_repository(dir: &Path) -> String {
		let source = dir.join("source");
		std::fs::create_dir(&source).expect("source directory");
		git_in(&source, &["init", "-q", "-b", "main"]);
		git_in(&source, &["config", "user.name", "Test"]);
		git_in(&source, &["config", "user.email", "test@example.com"]);
		git_in(&source, &["config", "commit.gpgsign", "false"]);
		git_in(&source, &["commit", "-q", "--allow-empty", "-m", "base"]);
		source
			.to_str()
			.expect("the temporary directory is Unicode text")
			.replace('\\', "/")
	}

	/// git refuses a clone into a directory that holds anything. The
	/// directory was the caller's before the call, so the refusal leaves it,
	/// and what it holds, as it was. The control, in the same row: a clone
	/// into a target that is not there succeeds.
	#[tokio::test]
	async fn a_refused_clone_leaves_the_destination_that_was_there() {
		let temp = tempfile::tempdir().expect("tempdir");
		let url = a_source_repository(temp.path());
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
	}

	/// A clone that fails removes what it made and nothing else. Where the
	/// target was not there, it goes (the control: the cleanup still runs);
	/// where an empty directory was there, it stays, empty. Two failures: git
	/// cannot read the source, and the commit pinned is not in the clone.
	#[tokio::test]
	async fn a_failed_clone_removes_only_the_directory_it_made() {
		let temp = tempfile::tempdir().expect("tempdir");
		let url = a_source_repository(temp.path());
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
				"{case}: the failed clone left the directory it made"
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

	/// A target whose name is not UTF-8 is cloned under that name: git is
	/// given the path's own bytes, where a lossy rendering would name the
	/// sibling ending in U+FFFD. The control: a Unicode name, the same way.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn a_clone_target_that_is_not_utf8_is_cloned_under_its_own_name() {
		use std::os::unix::ffi::OsStrExt;
		let temp = tempfile::tempdir().expect("tempdir");
		let url = a_source_repository(temp.path());
		let unicode = temp.path().join("clone-\u{e9}");
		clone(&url, &unicode, &CloneOptions::default(), None)
			.await
			.expect("control: a clone into a Unicode name");
		assert!(unicode.join(".git").is_dir(), "control: nothing was cloned under the Unicode name");

		let raw = temp.path().join(OsStr::from_bytes(b"clone-\xff"));
		clone(&url, &raw, &CloneOptions::default(), None)
			.await
			.expect("a clone into a name that is not UTF-8");
		assert!(raw.join(".git").is_dir(), "nothing was cloned under the name asked for");
		assert!(
			std::fs::symlink_metadata(temp.path().join("clone-\u{fffd}")).is_err(),
			"the clone went to the sibling a lossy rendering names"
		);
	}

	/// Git for Windows reads a path as UTF-8, and a UTF-16 surrogate without
	/// its pair has no UTF-8 text, so such a target is refused by name before
	/// anything is made. The control: a character outside the Basic
	/// Multilingual Plane is a surrogate pair, and is cloned under its name.
	#[cfg(windows)]
	#[tokio::test]
	async fn a_clone_target_with_an_unpaired_surrogate_is_refused_by_name() {
		use std::os::windows::ffi::OsStringExt;
		let temp = tempfile::tempdir().expect("tempdir");
		let url = a_source_repository(temp.path());
		let paired = temp.path().join("clone-\u{1f600}");
		clone(&url, &paired, &CloneOptions::default(), None)
			.await
			.expect("control: a clone into a name outside the Basic Multilingual Plane");
		assert!(paired.join(".git").is_dir(), "control: nothing was cloned under that name");

		let mut units: Vec<u16> = "clone-".encode_utf16().collect();
		units.push(0xd800);
		let unpaired = temp
			.path()
			.join("missing-parent")
			.join(std::ffi::OsString::from_wide(&units));
		let refused = clone(&url, &unpaired, &CloneOptions::default(), None)
			.await
			.expect_err("a target that is not Unicode text was given to git")
			.to_string();
		assert!(
			refused.contains(r"\u{d800}") && refused.contains("cannot be given to git"),
			"the refusal must name the surrogate and the reason: {refused}"
		);
		assert!(
			std::fs::symlink_metadata(temp.path().join("missing-parent")).is_err(),
			"the refused target's parent was made, or the target cloned into its lossy sibling"
		);
	}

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
		let mut child = std::process::Command::new("sh")
			.args(["-c", "trap '' TERM; sleep 60"])
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null())
			.spawn()?;
		let started = std::time::Instant::now();
		terminate_sync(&mut child, Duration::from_millis(200));
		assert!(child.try_wait()?.is_some(), "child outlived the grace period");
		assert!(started.elapsed() < Duration::from_secs(5), "took {:?}", started.elapsed());
		Ok(())
	}
}
