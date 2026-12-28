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
	ffi::OsStr,
	path::Path,
	process::Stdio,
	sync::{Arc, Mutex, PoisonError},
	time::Duration,
};

use pi_iso::pipes::ChildIo;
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
/// The longest wait for a synchronous call's pipes before the child's exit
/// status is read again.
const SYNC_POLL: Duration = Duration::from_millis(10);
/// How long a call reads its child's pipes once the child has exited (or, for
/// a synchronous call, been killed). The output is complete at the child's
/// exit, unless a process it started (a hook's background job, a credential
/// helper) still holds a write end; the call must not wait for that process to
/// end. rcopy bounds the same wait (`Limits::drain`).
const PIPE_DRAIN: Duration = Duration::from_secs(5);
const TRUNCATION_MARKER: &str = "\n[git subprocess output truncated at the capture limit]\n";
/// Ends a call's stderr when its pipes were still open [`PIPE_DRAIN`] after git
/// exited and reading stopped: a process git started held them.
const DRAIN_CUT_MARKER: &str =
	"\n[git exited, and a process it started still held its pipes 5 s later; reading stopped]\n";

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
	let mut out = Vec::with_capacity(args.len() + 4);
	if read_only {
		if !args.iter().any(|arg| arg == "--no-optional-locks") {
			out.push("--no-optional-locks".to_owned());
		}
	} else {
		for pin in ["core.fsmonitor=false", "core.untrackedCache=false"] {
			out.push("-c".to_owned());
			out.push(pin.to_owned());
		}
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
/// The repository-local variables (`pi_iso::git_process::LOCAL_GIT_ENV`, what
/// `git rev-parse --local-env-vars` prints) each point git at another
/// repository, index, object store or config than the one this crate names.
///
/// The `*_PATHSPECS` variables are global pathspec modes, so an inherited
/// `GIT_LITERAL_PATHSPECS=1` would make the `:(literal)` magic this crate
/// builds match a filename containing that prefix (i.e. nothing), and
/// `GIT_ICASE_PATHSPECS=1` would match case variants the caller did not ask
/// for. Explicit magic is only explicit once they are gone.
fn apply_env(cmd: &mut impl EnvSink) {
	let pathspecs = [
		"GIT_LITERAL_PATHSPECS",
		"GIT_GLOB_PATHSPECS",
		"GIT_NOGLOB_PATHSPECS",
		"GIT_ICASE_PATHSPECS",
	];
	for stripped in pi_iso::git_process::LOCAL_GIT_ENV
		.into_iter()
		.chain(pathspecs)
	{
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
/// Non-zero exits are returned in [`CliOutput`], not raised.
///
/// The deadline and `options.cancel` cover the whole call: git's run, and the
/// wait for its pipes after it exits. That wait is also bounded by
/// [`PIPE_DRAIN`]; when the bound ends it, the call returns git's exit status
/// and what was read, its stderr marked ([`DRAIN_CUT_MARKER`]).
pub(crate) async fn run(cwd: &Path, args: &[String], options: &RunOptions) -> Result<CliOutput> {
	let argv = hardened_args(args, options.read_only);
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
	let stdout_capture = Arc::new(Mutex::new(Capture::default()));
	let stderr_capture = Arc::new(Mutex::new(Capture::default()));
	let mut stdout_task = tokio::spawn(read_capped(stdout, Arc::clone(&stdout_capture)));
	let mut stderr_task = tokio::spawn(read_capped(stderr, Arc::clone(&stderr_capture)));

	let timeout = options.timeout.unwrap_or(COMMAND_TIMEOUT);
	let deadline = tokio::time::Instant::now() + timeout;
	let cancel = options.cancel.clone().unwrap_or_default();
	let exit = tokio::select! {
		status = tokio::time::timeout_at(deadline, child.wait()) => match status {
			Ok(status) => status.map_err(Error::Io)?,
			Err(_elapsed) => {
				terminate(&mut child).await;
				stdout_task.abort();
				stderr_task.abort();
				return Err(Error::CliTimeout { command: format!("git {}", argv.join(" ")) });
			},
		},
		() = cancel.cancelled() => {
			terminate(&mut child).await;
			stdout_task.abort();
			stderr_task.abort();
			return Err(Error::Canceled);
		},
	};

	// The output is complete once git exits, unless a process it started still
	// holds a write end of a pipe: read on until EOF, for at most `PIPE_DRAIN`,
	// and stop at the call's deadline or cancel.
	enum Drain {
		/// Both pipes reached their end, or a read failed.
		Read(Result<()>),
		/// [`PIPE_DRAIN`] passed first.
		Bound,
		Deadline,
		Canceled,
	}
	let drained_by = tokio::time::Instant::now() + PIPE_DRAIN;
	let read = async {
		for task in [&mut stdout_task, &mut stderr_task] {
			task
				.await
				.map_err(|err| Error::backend("git run", err))?
				.map_err(Error::Io)?;
		}
		Ok::<(), Error>(())
	};
	let drain = tokio::select! {
		read = read => Drain::Read(read),
		() = tokio::time::sleep_until(drained_by.min(deadline)) => {
			if drained_by <= deadline { Drain::Bound } else { Drain::Deadline }
		},
		() = cancel.cancelled() => Drain::Canceled,
	};
	// A task still reading holds its pipe open: abort it (a no-op on one that
	// ended).
	stdout_task.abort();
	stderr_task.abort();
	let drain_cut = match drain {
		Drain::Read(read) => {
			read?;
			false
		},
		Drain::Bound => true,
		Drain::Deadline => {
			return Err(Error::CliTimeout { command: format!("git {}", argv.join(" ")) });
		},
		Drain::Canceled => return Err(Error::Canceled),
	};
	let stdout = Capture::take(&stdout_capture);
	let stderr = Capture::take(&stderr_capture);
	Ok(CliOutput {
		exit_code: exit.code().unwrap_or(-1),
		stdout:    captured_text(stdout.bytes, stdout.truncated, false),
		stderr:    captured_text(stderr.bytes, stderr.truncated, drain_cut),
	})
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

/// Whether `err` describes a CLI that could not do the work at all while the
/// in-process gitoxide path still can.
pub(crate) fn prefers_in_process(err: &Error) -> bool {
	is_spawn_failure(err) || is_dubious_ownership(err)
}

/// Synchronous bounded runner with a caller-chosen deadline; render paths pass
/// [`SYNC_TIMEOUT`] so a stalled git cannot freeze the UI. Stdout/stderr are
/// drained while the child runs, with capped retention, so output larger than
/// the OS pipe buffer can never stall the child into a spurious timeout.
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
	// The calling thread drains stdout and stderr and feeds stdin between reads
	// of the exit status ([`ChildIo`]): a call starts no thread. A helper thread
	// per pipe and call could each get a glibc malloc arena of its own, which
	// keeps the output it read after the thread ends.
	let stdin = write.map(|write| Arc::new(write.stdin.to_vec()));
	let io = match ChildIo::new(
		child.stdout.take(),
		child.stderr.take(),
		child.stdin.take(),
		stdin,
		limit,
	) {
		Ok(io) => io,
		Err(err) => {
			// The pipes are closed: stdin reads as empty, and the child must not
			// act on it.
			let _ = child.kill();
			let _ = child.wait();
			return Err(Error::backend("git set up its pipes", err));
		},
	};
	wait_sync(argv, child, io, timeout)
}

/// Deadline loop and output collection for [`run_sync_impl`]. Between reads of
/// the exit status the pipes are waited on for at most [`SYNC_POLL`]; once the
/// child has exited or been killed they are read to their end, or for at most
/// [`PIPE_DRAIN`] when another process keeps one open. A call whose drain the
/// bound ended says so in its stderr ([`DRAIN_CUT_MARKER`]).
fn wait_sync(
	argv: &[String],
	mut child: std::process::Child,
	mut io: ChildIo,
	timeout: Duration,
) -> Result<CliOutput> {
	enum End {
		Exited(std::process::ExitStatus),
		Deadline,
	}
	let deadline = std::time::Instant::now() + timeout;
	let end = loop {
		match child.try_wait()? {
			Some(status) => break End::Exited(status),
			None if std::time::Instant::now() >= deadline => {
				terminate_sync(&mut child, &mut io, TERMINATE_GRACE);
				break End::Deadline;
			},
			None => {
				if let Err(err) = io.pump(SYNC_POLL) {
					terminate_sync(&mut child, &mut io, TERMINATE_GRACE);
					return Err(Error::backend("git wait for its pipes", err));
				}
			},
		}
	};
	// The output is complete once the child exits, unless a process it started
	// still holds a write end: read on until EOF or `PIPE_DRAIN`. Each pump
	// returns by its bound also while a pipe never runs dry.
	let drained_by = std::time::Instant::now() + PIPE_DRAIN;
	while !io.is_finished() {
		let left = drained_by.saturating_duration_since(std::time::Instant::now());
		if left.is_zero() {
			break;
		}
		io.pump(left)
			.map_err(|err| Error::backend("git wait for its pipes", err))?;
	}
	let drain_cut = !io.is_finished();
	let (stdout_truncated, stderr_truncated) = io.truncated();
	// A child that exits early closes its stdin; its exit status is the answer,
	// not how the write went.
	let (stdout, stderr, _stdin) = io.finish();
	match end {
		End::Exited(status) => Ok(CliOutput {
			exit_code: status.code().unwrap_or(-1),
			stdout:    captured_text(stdout, stdout_truncated, false),
			stderr:    captured_text(stderr, stderr_truncated, drain_cut),
		}),
		End::Deadline => Err(Error::CliTimeout { command: format!("git {}", argv.join(" ")) }),
	}
}

/// SIGTERM, grace period, then SIGKILL — the synchronous twin of [`terminate`].
///
/// git unlinks its lock files (`index.lock`, ref locks) from its SIGTERM
/// handler and cannot on SIGKILL. A deadline that only SIGKILLs leaves a stale
/// lock behind, and every later write in that worktree fails until someone
/// deletes it by hand. `io`'s pipes are drained through the grace period: a
/// handler that writes more than a pipe holds (git's messages, a hook's
/// output) would otherwise wait on the full pipe until the SIGKILL, its lock
/// still held.
fn terminate_sync(child: &mut std::process::Child, io: &mut ChildIo, grace: Duration) {
	#[cfg(unix)]
	{
		// SAFETY: plain kill(2) on a pid we own; no memory is touched.
		unsafe {
			libc::kill(child.id() as i32, libc::SIGTERM);
		}
		let deadline = std::time::Instant::now() + grace;
		// A wait on the pipes that fails stops the draining, not the grace
		// period.
		let mut draining = true;
		while std::time::Instant::now() < deadline {
			if matches!(child.try_wait(), Ok(Some(_))) {
				return;
			}
			if draining {
				draining = io.pump(SYNC_POLL).is_ok();
			} else {
				std::thread::sleep(SYNC_POLL);
			}
		}
	}
	// Off unix there is no SIGTERM to give `grace` to: the kill below is the
	// only signal.
	#[cfg(not(unix))]
	let _ = (grace, io);
	let _ = child.kill();
	let _ = child.wait();
}

/// Text of `retained` output: marked when reading stopped at [`PIPE_DRAIN`]
/// with a pipe still open (`drain_cut`), then when the child gave more than the
/// cap kept (`truncated`; [`is_truncated`] reads that mark at the end).
fn captured_text(retained: Vec<u8>, truncated: bool, drain_cut: bool) -> String {
	let mut text = String::from_utf8_lossy_owned(retained);
	if drain_cut {
		text.push_str(DRAIN_CUT_MARKER);
	}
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

/// What a reader task of [`run`] has read, where the call still finds it when
/// it stops the task before the pipe's end.
#[derive(Default)]
struct Capture {
	/// The first [`OUTPUT_LIMIT_BYTES`] bytes.
	bytes:     Vec<u8>,
	/// Whether more came than `bytes` keeps.
	truncated: bool,
}

impl Capture {
	/// What `capture` holds, leaving it empty.
	fn take(capture: &Mutex<Self>) -> Self {
		std::mem::take(&mut *capture.lock().unwrap_or_else(PoisonError::into_inner))
	}
}

/// Read a stream to completion into `capture`, capping retention at
/// [`OUTPUT_LIMIT_BYTES`] while continuing to drain so the child never blocks
/// on a full pipe.
async fn read_capped(
	mut stream: impl tokio::io::AsyncRead + Unpin,
	capture: Arc<Mutex<Capture>>,
) -> std::io::Result<()> {
	let mut buf = [0u8; 8 * 1024];
	loop {
		let n = stream.read(&mut buf).await?;
		if n == 0 {
			return Ok(());
		}
		let mut kept = capture.lock().unwrap_or_else(PoisonError::into_inner);
		let room = OUTPUT_LIMIT_BYTES - kept.bytes.len();
		if n <= room {
			kept.bytes.extend_from_slice(&buf[..n]);
		} else {
			kept.bytes.extend_from_slice(&buf[..room]);
			kept.truncated = true;
		}
	}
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

/// Clone `url` into `target_dir`, removing the partial clone on any failure.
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
	let parent = absolute
		.parent()
		.map_or_else(|| absolute.clone(), Path::to_owned);
	tokio::fs::create_dir_all(&parent).await?;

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
	args.push(url.to_owned());
	args.push(absolute.to_string_lossy().into_owned());

	let run_options = RunOptions {
		timeout: Some(options.timeout.unwrap_or(NETWORK_TIMEOUT)),
		cancel: cancel.clone(),
		..RunOptions::default()
	};
	let outcome = run_checked(&parent, &args, &run_options).await;
	if let Err(err) = outcome {
		let _ = tokio::fs::remove_dir_all(&absolute).await;
		return Err(err);
	}

	if let Some(sha) = &options.sha {
		let checkout = run_checked(&absolute, &["checkout".to_owned(), sha.clone()], &RunOptions {
			cancel,
			..RunOptions::default()
		})
		.await;
		if checkout.is_err() {
			let _ = tokio::fs::remove_dir_all(&absolute).await;
			return Err(Error::backend(
				"git clone",
				format!("failed to checkout SHA {sha} in cloned repository {url}"),
			));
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
		let mut io = ChildIo::new(None, None, None, None, 0)?;
		let started = std::time::Instant::now();
		terminate_sync(&mut child, &mut io, Duration::from_millis(200));
		assert!(child.try_wait()?.is_some(), "child outlived the grace period");
		assert!(started.elapsed() < Duration::from_secs(5), "took {:?}", started.elapsed());
		Ok(())
	}

	/// Set on a copy of this test binary that runs one test alone (see
	/// [`rerun_alone`]); its value is the test's own.
	#[cfg(unix)]
	const ALONE: &str = "PI_VCS_TEST_ALONE";

	/// Runs the test `name` of this module again, alone, in a copy of this test
	/// binary of its own, with `stubs` first on `PATH` and [`ALONE`] set to
	/// `value`, and checks that it passed and printed `report`. A stub `git`
	/// there runs in place of git, and no other test's threads or children share
	/// that process.
	#[cfg(unix)]
	fn rerun_alone(name: &str, stubs: &Path, value: &OsStr, report: &str) {
		let path = std::env::join_paths(
			std::iter::once(stubs.to_path_buf())
				.chain(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())),
		)
		.expect("PATH");
		let name = format!(
			"{}::{name}",
			module_path!()
				.split_once("::")
				.expect("crate-qualified module path")
				.1
		);
		let child = std::process::Command::new(std::env::current_exe().expect("test binary"))
			.args(["--exact", &name, "--nocapture", "--test-threads=1"])
			.env(ALONE, value)
			.env("PATH", path)
			.output()
			.expect("re-exec test binary");
		let text = format!(
			"{}{}",
			String::from_utf8_lossy(&child.stdout),
			String::from_utf8_lossy(&child.stderr)
		);
		assert!(child.status.success(), "{text}");
		// A filter that matches no test passes too: the report says this one ran.
		assert!(text.contains(report), "UNKNOWN: {name} did not run alone: {text}");
	}

	/// git's SIGTERM handler can write more than a pipe holds before it removes
	/// its lock (git's own messages, a hook's output): the deadline drains the
	/// pipes through the grace period, so the handler finishes and the lock
	/// goes.
	///
	/// A stub `git` holds a lock until SIGTERM; its handler writes 1 MiB to
	/// stderr, then removes the lock.
	#[cfg(unix)]
	#[test]
	fn run_sync_deadline_drains_git_while_its_sigterm_handler_writes() {
		const REPORT: &str = "deadline with a SIGTERM handler that writes 1 MiB:";
		if let Some(dir) = std::env::var_os(ALONE) {
			let dir = Path::new(&dir);
			let started = std::time::Instant::now();
			let err = run_sync(dir, &["status".to_owned()], Duration::from_millis(300)).unwrap_err();
			let elapsed = started.elapsed();
			let entered = dir.join("term-entered").exists();
			let lock = dir.join("index.lock").exists();
			println!("{REPORT} {elapsed:?}, handler entered {entered}, lock left {lock}");
			assert!(matches!(err, Error::CliTimeout { .. }), "{err:?}");
			assert!(entered, "UNKNOWN: the stub's SIGTERM handler never ran");
			assert!(
				!lock,
				"the SIGTERM handler waited on a full pipe and was killed before it removed its lock"
			);
			assert!(elapsed < TERMINATE_GRACE, "the runner waited out the grace period: {elapsed:?}");
			return;
		}
		let dir = tempfile::tempdir().expect("tempdir");
		let stubs = tempfile::tempdir().expect("tempdir");
		let d = dir.path().display();
		crate::testprog::write(
			&stubs.path().join("git"),
			&format!(
				"#!/bin/sh\ntrap 'touch \"{d}/term-entered\"; head -c 1048576 /dev/zero >&2; rm -f \
				 \"{d}/index.lock\"; exit 143' TERM\ntouch \"{d}/index.lock\"\nwhile :; do sleep 0.1; \
				 done\n"
			),
		);
		rerun_alone(
			"run_sync_deadline_drains_git_while_its_sigterm_handler_writes",
			stubs.path(),
			dir.path().as_os_str(),
			REPORT,
		);
	}

	/// Once git exits, a synchronous call returns within [`PIPE_DRAIN`] with
	/// git's output, though a process git started still holds git's stderr, and
	/// its stderr says that reading stopped ([`DRAIN_CUT_MARKER`]).
	///
	/// A stub `git` prints a line and exits, leaving `sleep 30` behind with its
	/// stderr.
	#[cfg(unix)]
	#[test]
	fn run_sync_returns_though_a_process_git_started_holds_its_stderr() {
		const REPORT: &str = "call with a leftover holding stderr:";
		if let Some(dir) = std::env::var_os(ALONE) {
			let dir = Path::new(&dir);
			let started = std::time::Instant::now();
			let out = run_sync(dir, &["status".to_owned()], SYNC_TIMEOUT);
			let elapsed = started.elapsed();
			let pid: Option<libc::pid_t> = std::fs::read_to_string(dir.join("leftover.pid"))
				.ok()
				.and_then(|pid| pid.trim().parse().ok());
			// SAFETY: kill(2) with signal 0 only checks that the process exists.
			let alive = pid.is_some_and(|pid| unsafe { libc::kill(pid, 0) } == 0);
			if let Some(pid) = pid {
				// SAFETY: plain kill(2) on the stub's leftover.
				unsafe {
					libc::kill(pid, libc::SIGKILL);
				}
			}
			println!("{REPORT} {elapsed:?}, leftover alive when it returned {alive}: {out:?}");
			let out = out.expect("the stub exits 0");
			assert_eq!((out.exit_code, out.stdout.as_str()), (0, "out\n"));
			assert_eq!(out.stderr, DRAIN_CUT_MARKER, "the result does not say the drain was cut");
			assert!(
				elapsed < PIPE_DRAIN + Duration::from_secs(5),
				"the call waited for the process that held git's stderr: {elapsed:?}"
			);
			// Checked after the bound: a leftover that ended early would let the
			// call pass the bound without holding anything.
			assert!(alive, "UNKNOWN: the leftover was gone when the call returned");
			return;
		}
		let dir = tempfile::tempdir().expect("tempdir");
		let stubs = tempfile::tempdir().expect("tempdir");
		let d = dir.path().display();
		crate::testprog::write(
			&stubs.path().join("git"),
			&format!(
				"#!/bin/sh\nsleep 30 </dev/null >/dev/null &\necho $! > \"{d}/leftover.pid\"\necho \
				 out\n"
			),
		);
		rerun_alone(
			"run_sync_returns_though_a_process_git_started_holds_its_stderr",
			stubs.path(),
			dir.path().as_os_str(),
			REPORT,
		);
	}

	/// A process git started may keep a pipe from ever running dry: the drain
	/// after git's exit still ends at [`PIPE_DRAIN`], and the call's stderr says
	/// that reading stopped. `/dev/zero` stands for that pipe: a read never
	/// finds it empty, so a reader that reads until the pipe would block never
	/// stops.
	#[cfg(unix)]
	#[test]
	fn run_sync_drain_bound_holds_against_a_pipe_that_never_runs_dry()
	-> std::result::Result<(), Box<dyn std::error::Error>> {
		let child = std::process::Command::new("true").spawn()?;
		let zero = std::process::ChildStdout::from(std::os::fd::OwnedFd::from(std::fs::File::open(
			"/dev/zero",
		)?));
		let io = ChildIo::new(Some(zero), None, None, None, 1024)?;
		let (sent, answer) = std::sync::mpsc::channel();
		let started = std::time::Instant::now();
		// On a thread of its own: a drain that never ends fails this test
		// instead of hanging it.
		std::thread::spawn(move || {
			let _ = sent.send(wait_sync(&["status".to_owned()], child, io, SYNC_TIMEOUT));
		});
		let out = answer
			.recv_timeout(PIPE_DRAIN + Duration::from_secs(10))
			.map_err(|_| {
				"the drain still read a pipe that never runs dry 15 s after the child exited"
			})??;
		let elapsed = started.elapsed();
		println!("drain of a pipe that never runs dry: {elapsed:?}, stderr {:?}", out.stderr);
		assert!(
			elapsed < PIPE_DRAIN + Duration::from_secs(3),
			"the drain outran its bound: {elapsed:?}"
		);
		assert_eq!((out.exit_code, out.stderr.as_str()), (0, DRAIN_CUT_MARKER));
		Ok(())
	}

	/// The asynchronous runner bounds its wait for git's pipes too: once git
	/// exits, a process git started that holds git's stderr ends the wait at
	/// [`PIPE_DRAIN`] (the call returns git's status, its stderr marked), at the
	/// call's deadline (a timeout), or at its cancel.
	///
	/// A stub `git` prints a line and exits, leaving `sleep 30` behind with its
	/// stderr; each call kills the one it left.
	#[cfg(unix)]
	#[test]
	fn async_runner_bounds_the_wait_for_pipes_a_process_git_started_holds() {
		const REPORT: &str = "async calls with a leftover holding stderr:";
		if let Some(dir) = std::env::var_os(ALONE) {
			let dir = Path::new(&dir);
			let runtime = tokio::runtime::Builder::new_current_thread()
				.enable_all()
				.build()
				.expect("runtime");
			// One call; how long it took, and whether the leftover still ran
			// when it returned (then killed).
			let call = |options: RunOptions| {
				runtime.block_on(async {
					let started = std::time::Instant::now();
					let out = run(dir, &["status".to_owned()], &options).await;
					let elapsed = started.elapsed();
					let pid: Option<libc::pid_t> = std::fs::read_to_string(dir.join("leftover.pid"))
						.ok()
						.and_then(|pid| pid.trim().parse().ok());
					// SAFETY: kill(2) with signal 0 only checks that the process
					// exists.
					let alive = pid.is_some_and(|pid| unsafe { libc::kill(pid, 0) } == 0);
					if let Some(pid) = pid {
						// SAFETY: plain kill(2) on the stub's leftover.
						unsafe {
							libc::kill(pid, libc::SIGKILL);
						}
					}
					let _ = std::fs::remove_file(dir.join("leftover.pid"));
					(out, elapsed, alive)
				})
			};
			// Each call's bound is checked before its leftover: one that ended
			// early would let the call pass its bound without holding anything.
			let (bound, bound_ms, alive) = call(RunOptions::default());
			println!("{REPORT} no deadline {bound_ms:?} (leftover alive {alive}): {bound:?}");
			let bound = bound.expect("the stub exits 0");
			assert_eq!((bound.exit_code, bound.stdout.as_str()), (0, "out\n"));
			assert!(
				bound_ms < PIPE_DRAIN + Duration::from_secs(5),
				"the call waited for the process that held git's stderr: {bound_ms:?}"
			);
			assert_eq!(bound.stderr, DRAIN_CUT_MARKER, "the result does not say the drain was cut");
			assert!(alive, "UNKNOWN: the leftover was gone when the call returned");
			let (deadline, deadline_ms, alive) =
				call(RunOptions { timeout: Some(Duration::from_secs(1)), ..RunOptions::default() });
			println!("{REPORT} 1 s deadline {deadline_ms:?} (leftover alive {alive}): {deadline:?}");
			assert!(
				matches!(deadline, Err(Error::CliTimeout { .. }))
					&& deadline_ms < Duration::from_secs(4),
				"the deadline did not cover the wait for git's pipes: {deadline_ms:?}, {deadline:?}"
			);
			assert!(alive, "UNKNOWN: the leftover was gone when the call returned");
			let cancel = CancellationToken::new();
			let canceller = cancel.clone();
			runtime.spawn(async move {
				tokio::time::sleep(Duration::from_millis(500)).await;
				canceller.cancel();
			});
			let (cancelled, cancelled_ms, alive) =
				call(RunOptions { cancel: Some(cancel), ..RunOptions::default() });
			println!(
				"{REPORT} cancel at 0.5 s {cancelled_ms:?} (leftover alive {alive}): {cancelled:?}"
			);
			assert!(
				matches!(cancelled, Err(Error::Canceled)) && cancelled_ms < Duration::from_secs(4),
				"the cancel did not cover the wait for git's pipes: {cancelled_ms:?}, {cancelled:?}"
			);
			assert!(alive, "UNKNOWN: the leftover was gone when the call returned");
			return;
		}
		let dir = tempfile::tempdir().expect("tempdir");
		let stubs = tempfile::tempdir().expect("tempdir");
		let d = dir.path().display();
		crate::testprog::write(
			&stubs.path().join("git"),
			&format!(
				"#!/bin/sh\nsleep 30 </dev/null >/dev/null &\necho $! > \"{d}/leftover.pid\"\necho \
				 out\n"
			),
		);
		rerun_alone(
			"async_runner_bounds_the_wait_for_pipes_a_process_git_started_holds",
			stubs.path(),
			dir.path().as_os_str(),
			REPORT,
		);
	}

	/// Once the child's pipes reach their end, the drain after its exit returns:
	/// it does not sleep out what is left of [`PIPE_DRAIN`]. The child is reaped
	/// first, so the first pump after its exit finds both pipes at their end.
	#[cfg(windows)]
	#[test]
	fn run_sync_drain_returns_as_soon_as_the_pipes_close()
	-> std::result::Result<(), Box<dyn std::error::Error>> {
		let mut child = std::process::Command::new("cmd.exe")
			.args(["/D", "/C", "echo drain-control"])
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.spawn()?;
		assert!(child.wait()?.success(), "UNKNOWN: the child did not exit 0");
		let io = ChildIo::new(child.stdout.take(), child.stderr.take(), None, None, 1024)?;
		let started = std::time::Instant::now();
		let out = wait_sync(&["drain-control".to_owned()], child, io, SYNC_TIMEOUT)?;
		let elapsed = started.elapsed();
		println!("drain of closed pipes: {elapsed:?}: {out:?}");
		assert_eq!(out.stdout.trim(), "drain-control", "UNKNOWN: the child's output was lost");
		assert!(
			elapsed < Duration::from_secs(2),
			"the drain slept after both pipes closed: {elapsed:?}"
		);
		Ok(())
	}

	/// A synchronous git call drains its child's pipes and feeds its stdin on
	/// the calling thread, and starts no thread: a helper thread per pipe and
	/// call could each get a glibc arena of its own, which keeps the output it
	/// read after the thread ends.
	///
	/// A stub `git` first on `PATH` reports its parent's thread count while the
	/// call waits on it. The test runs alone, so no other test's threads are
	/// counted.
	#[cfg(target_os = "linux")]
	#[test]
	fn sync_runner_starts_no_thread() {
		const REPORT: &str = "threads while the call waited on git:";
		if std::env::var_os(ALONE).is_some() {
			let dir = tempfile::tempdir().expect("tempdir");
			let before = std::fs::read_dir("/proc/self/task")
				.expect("list threads")
				.count();
			let out = run_sync_write(dir.path(), &["apply".to_owned()], SYNC_TIMEOUT, &SyncWrite {
				stdin: b"patch",
				env:   &[],
			})
			.expect("the stub exits 0");
			let during: usize = out.stdout.trim().parse().expect("the stub's thread count");
			println!("{REPORT} {during}, before it: {before}");
			assert_eq!(during, before, "{out:?}");
			assert_eq!(out.stderr, "err\n");
			return;
		}
		let stubs = tempfile::tempdir().expect("tempdir");
		// Time for the call to start any thread it starts, the count, output on
		// both pipes, and stdin read to its end.
		crate::testprog::write(
			&stubs.path().join("git"),
			"#!/bin/sh\nsleep 0.3\nls /proc/$PPID/task | wc -l\necho err >&2\ncat >/dev/null\n",
		);
		rerun_alone("sync_runner_starts_no_thread", stubs.path(), OsStr::new("1"), REPORT);
	}
}
