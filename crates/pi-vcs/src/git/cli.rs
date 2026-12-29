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
//! SIGTERM handler only). The sync runner ends git's whole process tree (its
//! process group on unix, a Job Object on Windows), and a [`GitCancel`] ends it
//! at the moment the caller cancels.

use std::{
	ffi::OsStr,
	path::Path,
	process::Stdio,
	sync::{
		Arc, Mutex, PoisonError,
		atomic::{AtomicBool, Ordering},
	},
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
/// How long a synchronous call waits for its pipes once it killed git: a
/// process that left git's process tree (a daemon git started) can hold a
/// write end for as long as it lives, and the call must not wait for it.
const PIPE_DRAIN: Duration = Duration::from_secs(5);
/// The longest sleep between two checks of a synchronous call's child.
const SYNC_POLL: Duration = Duration::from_millis(10);
const TRUNCATION_MARKER: &str = "\n[git subprocess output truncated at the capture limit]\n";

/// Cancels a synchronous git call, and ends what it runs at the moment it
/// fires.
///
/// [`Self::cancel`] marks the call cancelled and, on the calling thread and
/// before it returns, asks the process tree of the git child the call runs now
/// to end (SIGTERM and SIGCONT to git's process group, so a stopped process
/// runs its handler; on Windows the Job is ended). The call's own thread then
/// sees the mark on its next poll, kills what is left of the tree after
/// [`TERMINATE_GRACE`], and returns [`Error::Canceled`]. So the child ends
/// even when the process that cancels exits right after the cancel, before
/// the call's thread runs again.
///
/// A cancellable status runs the index-writing stat-cache refresh only on
/// unix, where the SIGTERM lets git remove `index.lock` (see
/// `GitRepo::status_porcelain_with_cancel`). That refresh is never killed: it
/// gets the SIGTERM and SIGCONT and nothing more, its call returns at once,
/// and git is waited for in the background, asked again at the call's own
/// deadline (see [`wait_sync`] and [`reap_writer`]). So no cancel and no
/// deadline strands that lock.
#[derive(Clone, Debug, Default)]
pub struct GitCancel(Arc<CancelState>);

#[derive(Debug, Default)]
struct CancelState {
	cancelled: AtomicBool,
	/// The tree of the git child the call runs now; `None` between children.
	/// The runner clears it before it reaps the child, so a cancel never
	/// signals a process group whose id another process may have taken.
	running:   Mutex<Option<Arc<ProcessTree>>>,
}

impl GitCancel {
	/// A cancel that has not fired.
	pub fn new() -> Self {
		Self::default()
	}

	/// Fire: see the type's documentation. Safe from any thread, and cheap
	/// enough for a JS abort handler (one atomic store, one uncontended lock,
	/// one `kill(2)` or `TerminateJobObject`).
	pub fn cancel(&self) {
		self.0.cancelled.store(true, Ordering::SeqCst);
		if let Some(tree) = self.running().as_ref() {
			tree.terminate();
		}
	}

	/// Whether [`Self::cancel`] has run.
	pub fn is_cancelled(&self) -> bool {
		self.0.cancelled.load(Ordering::SeqCst)
	}

	fn running(&self) -> std::sync::MutexGuard<'_, Option<Arc<ProcessTree>>> {
		self
			.0
			.running
			.lock()
			.unwrap_or_else(PoisonError::into_inner)
	}

	/// Record `tree` as the child's; a cancel that fired before the record
	/// reaches it here. Stored before the check, so a cancel that fires during
	/// the check finds the tree itself: each order signals the tree.
	fn enter(&self, tree: &Arc<ProcessTree>) {
		*self.running() = Some(Arc::clone(tree));
		if self.is_cancelled() {
			tree.terminate();
		}
	}

	/// Forget the child's tree, before the child is reaped.
	fn leave(&self) {
		*self.running() = None;
	}
}

/// The processes a git child and what it started make up: git's own process
/// group on unix (git leads it: [`detach_from_terminal`] starts it in a new
/// session), a Job Object on Windows. Signalling the tree reaches the hooks,
/// filters, fsmonitor helpers and submodule `git status` children git started,
/// which a signal to git alone leaves running (and holding git's pipes).
///
/// A unix group is signalled only while git is unreaped (see
/// [`child_has_exited`]): git's pid, which is the group's id, cannot be taken
/// by another process before that.
#[derive(Debug)]
struct ProcessTree {
	#[cfg(unix)]
	pgid: libc::pid_t,
	#[cfg(windows)]
	job:  std::os::windows::io::OwnedHandle,
}

impl ProcessTree {
	/// The tree of a child started by [`run_sync_impl`]: in its own session on
	/// unix, so its process group's id is its pid.
	#[cfg(unix)]
	fn of(child: &std::process::Child) -> Option<Self> {
		libc::pid_t::try_from(child.id())
			.ok()
			.map(|pgid| Self { pgid })
	}

	/// The tree of a child started suspended by [`run_sync_impl`]: a new Job
	/// Object it is put in before its first instruction runs, so every process
	/// it starts is in the Job too. The child is resumed in every case; `None`
	/// when the Job could not be made, and then a kill reaches git alone.
	#[cfg(windows)]
	fn of(child: &std::process::Child) -> Option<Self> {
		use std::os::windows::{
			io::{AsRawHandle, FromRawHandle, OwnedHandle},
			process::ChildExt,
		};

		use windows_sys::Win32::System::{
			JobObjects::{AssignProcessToJobObject, CreateJobObjectW},
			Threading::ResumeThread,
		};
		// SAFETY: null attributes and name make an anonymous Job; a null
		// return is a failure, handled below.
		let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
		let job = (!raw.is_null()).then(|| {
			// SAFETY: a Job handle this call owns and nothing else closes.
			unsafe { OwnedHandle::from_raw_handle(raw) }
		});
		// SAFETY: open Job and process handles; a zero return is a failure.
		let job = job.filter(|job| unsafe {
			AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) != 0
		});
		// SAFETY: the child's primary thread, created suspended; it must run
		// whether or not it is in the Job.
		unsafe {
			ResumeThread(child.main_thread_handle().as_raw_handle());
		}
		job.map(|job| Self { job })
	}

	/// Ask every process of the tree to end: SIGTERM to the group, then
	/// SIGCONT. A process that is stopped (SIGSTOP, SIGTSTP, a debugger) runs
	/// no handler until it is continued, so without the SIGCONT a stopped git
	/// keeps `index.lock` until someone resumes it. Windows has no such
	/// request, so there it is the kill.
	fn terminate(&self) {
		#[cfg(unix)]
		{
			self.signal(libc::SIGTERM);
			self.signal(libc::SIGCONT);
		}
		#[cfg(windows)]
		self.kill();
	}

	/// End every process of the tree at once (SIGKILL; `TerminateJobObject`).
	fn kill(&self) {
		#[cfg(unix)]
		self.signal(libc::SIGKILL);
		#[cfg(windows)]
		{
			use std::os::windows::io::AsRawHandle;

			use windows_sys::Win32::System::JobObjects::TerminateJobObject;
			// SAFETY: our Job handle; a Job whose processes all ended is a no-op.
			unsafe {
				TerminateJobObject(self.job.as_raw_handle(), 1);
			}
		}
	}

	#[cfg(unix)]
	fn signal(&self, signal: libc::c_int) {
		// SAFETY: kill(2) on a negative id signals that process group; the group
		// is git's own and pinned while git is unreaped (see the type).
		unsafe {
			libc::kill(-self.pgid, signal);
		}
	}
}

/// Whether `child` has exited. On unix the child is left unreaped
/// (`WNOWAIT`), so its pid, which is its process group's id, stays its own
/// until [`std::process::Child::wait`] reaps it.
#[cfg_attr(
	unix,
	allow(
		clippy::needless_pass_by_ref_mut,
		reason = "waitid needs only the pid on unix; `try_wait` elsewhere needs the `&mut`"
	)
)]
fn child_has_exited(child: &mut std::process::Child) -> std::io::Result<bool> {
	#[cfg(unix)]
	{
		let pid = libc::id_t::try_from(child.id()).map_err(std::io::Error::other)?;
		loop {
			// SAFETY: zeroed is a valid siginfo_t; waitid only writes it. `si_pid`
			// stays 0 when no exit is waiting (WNOHANG), as POSIX advises
			// checking.
			let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
			// SAFETY: plain waitid(2) on a child this process started.
			let rc = unsafe {
				libc::waitid(
					libc::P_PID,
					pid,
					&raw mut info,
					libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
				)
			};
			if rc == 0 {
				// SAFETY: waitid filled (or left zeroed) the record.
				return Ok(unsafe { info.si_pid() } != 0);
			}
			let err = std::io::Error::last_os_error();
			if err.kind() != std::io::ErrorKind::Interrupted {
				return Err(err);
			}
		}
	}
	#[cfg(not(unix))]
	Ok(child.try_wait()?.is_some())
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
/// Non-zero exits are returned in [`CliOutput`], not raised.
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

	let stdout = stdout_task
		.await
		.map_err(|err| Error::backend("git run", err))??;
	let stderr = stderr_task
		.await
		.map_err(|err| Error::backend("git run", err))??;
	Ok(CliOutput { exit_code: exit.code().unwrap_or(-1), stdout, stderr })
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
/// drained concurrently with capped retention, so output larger than the OS
/// pipe buffer can never stall the child into a spurious timeout.
pub(crate) fn run_sync(cwd: &Path, args: &[String], timeout: Duration) -> Result<CliOutput> {
	run_sync_capped(cwd, args, timeout, OUTPUT_LIMIT_BYTES, None)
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
	run_sync_impl(cwd, args, timeout, OUTPUT_LIMIT_BYTES, Some(input), false, None)
}

/// [`run_sync`] with an explicit retention cap. The cap is a parameter rather
/// than a constant read inside the reader threads so a test can exercise the
/// truncation contract on one call without lowering the limit for every other
/// invocation in the process.
///
/// `cancel` makes the call a cancellable read (see [`GitCancel`]): once it
/// fires, git's process tree gets the deadline's termination (SIGTERM, grace,
/// SIGKILL), and the call returns [`Error::Canceled`] after git is reaped and
/// its pipes closed, or [`PIPE_DRAIN`] after the kill.
pub(crate) fn run_sync_capped(
	cwd: &Path,
	args: &[String],
	timeout: Duration,
	limit: usize,
	cancel: Option<&GitCancel>,
) -> Result<CliOutput> {
	run_sync_impl(cwd, args, timeout, limit, None, false, cancel)
}

/// Write-capable runner with an explicit retention cap.
///
/// This keeps the repository's fsmonitor and untracked-cache configuration,
/// just as the user's own git command would. Pinning either off while an index
/// write is allowed would drop its extension from the rewritten index. Callers
/// use this only after a lock-free read has established that the index stat
/// cache needs a refresh.
///
/// The child may hold `index.lock`, which git removes only from its SIGTERM
/// handler: a kill on Windows (no SIGTERM) or a SIGKILL leaves the lock, and
/// every later write in the worktree fails. A fired `cancel` therefore sends
/// the child's tree SIGTERM and nothing more while git runs; the call returns
/// [`Error::Canceled`] at once and git is reaped in the background under
/// `timeout` (see [`wait_sync`]). Windows has no SIGTERM, so pass a cancel
/// only on unix.
pub(crate) fn run_sync_writable_capped(
	cwd: &Path,
	args: &[String],
	timeout: Duration,
	limit: usize,
	cancel: Option<&GitCancel>,
) -> Result<CliOutput> {
	run_sync_impl(cwd, args, timeout, limit, None, true, cancel)
}

/// Shared synchronous runner behind [`run_sync_capped`], [`run_sync_write`]
/// and [`run_sync_writable_capped`]: read-only when `write` is `None` and
/// `allow_index_write` is false. `allow_index_write` passes the caller's argv
/// unhardened and removes the `GIT_OPTIONAL_LOCKS=0` read policy, letting a
/// command that modifies the index report a lock conflict through its exit
/// status. `cancel` ends git's process tree as the deadline does (see
/// [`wait_sync`]); a call cancelled before git starts starts none.
fn run_sync_impl(
	cwd: &Path,
	args: &[String],
	timeout: Duration,
	limit: usize,
	write: Option<&SyncWrite<'_>>,
	allow_index_write: bool,
	cancel: Option<&GitCancel>,
) -> Result<CliOutput> {
	if cancel.is_some_and(GitCancel::is_cancelled) {
		return Err(Error::Canceled);
	}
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
	// Suspended until `ProcessTree::of` has put it in its Job: a process it
	// started before that would be outside the Job, out of a kill's reach.
	#[cfg(windows)]
	std::os::windows::process::CommandExt::creation_flags(
		&mut cmd,
		windows_sys::Win32::System::Threading::CREATE_SUSPENDED,
	);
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
	let tree = ProcessTree::of(&child).map(Arc::new);
	if let (Some(cancel), Some(tree)) = (cancel, &tree) {
		cancel.enter(tree);
	}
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
				kill_tree(&mut child, tree.as_deref());
				if let Some(cancel) = cancel {
					cancel.leave();
				}
				let _ = child.wait();
				return Err(Error::backend("git spawn stdin writer", err));
			}
		}
		wait_sync(argv, child, tree.as_ref(), [stdout, stderr], timeout, cancel, allow_index_write)
	})
}

/// Deadline loop and output collection for [`run_sync_impl`].
///
/// The loop checks the child, `cancel` and the deadline every [`SYNC_POLL`].
/// A fired cancel or the deadline ends git's process tree
/// ([`terminate_sync`]). A git that exited before the loop saw the fired
/// cancel (the cancel's own SIGTERM ends it at once) still makes the call
/// [`Error::Canceled`], and what it started is killed. The pipe readers are
/// then waited on for at most [`PIPE_DRAIN`]: a process outside the tree can
/// keep a pipe open, and a reader still blocked after that is left to end
/// with it. After a normal exit the readers are waited on until git's pipes
/// close, unless `cancel` fires meanwhile, which kills what is left of the
/// tree and starts the [`PIPE_DRAIN`] bound. git is reaped last, after
/// `cancel` stopped naming its tree.
///
/// An `index_writer` (the stat-cache refresh) that a cancel or the deadline
/// finds running on unix is never killed: a SIGKILL can land while it holds
/// `index.lock`, which git removes from its SIGTERM handler alone. It gets the
/// cancel's SIGTERM and SIGCONT; the call returns [`Error::Canceled`] (or
/// [`Error::CliTimeout`]) at once, and [`reap_writer`] waits for git off this
/// thread, asking it again at the deadline.
fn wait_sync(
	argv: &[String],
	mut child: std::process::Child,
	tree: Option<&Arc<ProcessTree>>,
	readers: [Option<std::thread::JoinHandle<String>>; 2],
	timeout: Duration,
	cancel: Option<&GitCancel>,
	index_writer: bool,
) -> Result<CliOutput> {
	enum End {
		Exited,
		Deadline,
		Canceled,
	}
	let cancelled = || cancel.is_some_and(GitCancel::is_cancelled);
	let group = tree.map(Arc::as_ref);
	let deadline = std::time::Instant::now() + timeout;
	let polled = loop {
		match child_has_exited(&mut child) {
			Ok(true) if cancelled() => {
				// The caller gave up, and what git started may run on and hold
				// its pipes.
				kill_tree(&mut child, group);
				break Ok(End::Canceled);
			},
			Ok(true) => break Ok(End::Exited),
			Ok(false)
				if index_writer
					&& cfg!(unix)
					&& (cancelled() || std::time::Instant::now() >= deadline) =>
			{
				let canceled = cancelled();
				// The cancel signalled the group itself; without a tree it
				// could not. Past the deadline the reaper asks at once.
				if canceled && group.is_none() {
					term_tree(&child, None);
				}
				if let Some(cancel) = cancel {
					cancel.leave();
				}
				// The readers are detached: they end when git's pipes close.
				drop(readers);
				reap_writer(child, tree.cloned(), deadline);
				return Err(if canceled {
					Error::Canceled
				} else {
					Error::CliTimeout { command: format!("git {}", argv.join(" ")) }
				});
			},
			Ok(false) if cancelled() => {
				terminate_sync(&mut child, group, TERMINATE_GRACE);
				break Ok(End::Canceled);
			},
			Ok(false) if std::time::Instant::now() >= deadline => {
				terminate_sync(&mut child, group, TERMINATE_GRACE);
				break Ok(End::Deadline);
			},
			Ok(false) => std::thread::sleep(SYNC_POLL),
			Err(err) => {
				kill_tree(&mut child, group);
				break Err(err);
			},
		}
	};
	let mut end = match polled {
		Ok(end) => end,
		Err(err) => {
			if let Some(cancel) = cancel {
				cancel.leave();
			}
			let _ = child.wait();
			return Err(Error::Io(err));
		},
	};
	let finished = || {
		readers.iter().all(|reader| {
			reader
				.as_ref()
				.is_none_or(std::thread::JoinHandle::is_finished)
		})
	};
	let mut drain_by = (!matches!(end, End::Exited)).then(|| std::time::Instant::now() + PIPE_DRAIN);
	while !finished() {
		match drain_by {
			Some(by) if std::time::Instant::now() >= by => break,
			None if cancelled() => {
				// git exited, but what it started still holds its pipes: the
				// caller gave up, so end them too.
				kill_tree(&mut child, group);
				end = End::Canceled;
				drain_by = Some(std::time::Instant::now() + PIPE_DRAIN);
			},
			_ => std::thread::sleep(SYNC_POLL),
		}
	}
	if let Some(cancel) = cancel {
		cancel.leave();
	}
	let status = child.wait()?;
	// A reader still blocked is detached: it ends when the last holder of its
	// pipe closes it.
	let [stdout, stderr] = readers.map(|reader| {
		reader
			.filter(std::thread::JoinHandle::is_finished)
			.map_or_default(|h| h.join().unwrap_or_default())
	});
	match end {
		End::Exited => Ok(CliOutput { exit_code: status.code().unwrap_or(-1), stdout, stderr }),
		End::Deadline => Err(Error::CliTimeout { command: format!("git {}", argv.join(" ")) }),
		End::Canceled => Err(Error::Canceled),
	}
}

/// Wait for a cancelled or timed-out index writer to exit after its SIGTERM,
/// then reap it, on a thread of its own: its call has returned. Once git
/// exits, what it started is killed, as [`wait_sync`] does for a cancelled
/// tree.
///
/// This git is never killed. It may hold `index.lock`, which it removes from
/// its SIGTERM handler alone: a SIGKILL strands the lock, and every later
/// write in that worktree fails until a person deletes it. At `deadline`, the
/// call's own, the tree is asked again (SIGTERM and SIGCONT, which a stopped
/// writer needs to run the handler at all) and the pid of a git still alive
/// after the grace is reported on stderr, so the one process that can still
/// hold the lock can be found. The reaper thread then goes on waiting: the
/// lock outlives this process, the wait does not.
///
/// When no thread can be started the wait runs here, and the call returns
/// late rather than SIGKILL git mid-write: after the deadline's report it
/// returns and leaves git unreaped.
fn reap_writer(
	child: std::process::Child,
	tree: Option<Arc<ProcessTree>>,
	deadline: std::time::Instant,
) {
	fn reap(
		mut child: std::process::Child,
		tree: Option<Arc<ProcessTree>>,
		deadline: std::time::Instant,
		detached: bool,
	) {
		let group = tree.as_deref();
		let mut asked_again = false;
		loop {
			match child_has_exited(&mut child) {
				Ok(true) | Err(_) => {
					kill_tree(&mut child, group);
					break;
				},
				Ok(false) if !asked_again && std::time::Instant::now() >= deadline => {
					asked_again = true;
					term_tree(&child, group);
					let grace = std::time::Instant::now() + TERMINATE_GRACE;
					while std::time::Instant::now() < grace
						&& matches!(child_has_exited(&mut child), Ok(false))
					{
						std::thread::sleep(SYNC_POLL);
					}
					if matches!(child_has_exited(&mut child), Ok(false)) {
						eprintln!(
							"git {} still holds the index after its deadline; it was sent SIGTERM and \
							 SIGCONT and is not killed, which would strand .git/index.lock",
							child.id()
						);
						if !detached {
							return;
						}
					}
				},
				Ok(false) => std::thread::sleep(SYNC_POLL),
			}
		}
		let _ = child.wait();
	}
	let (send, receive) = std::sync::mpsc::channel();
	let reaper = std::thread::Builder::new()
		.name("git-cli-reap".into())
		.spawn(move || {
			if let Ok((child, tree)) = receive.recv() {
				reap(child, tree, deadline, true);
			}
		});
	match reaper {
		Ok(_) => {
			if let Err(std::sync::mpsc::SendError((child, tree))) = send.send((child, tree)) {
				reap(child, tree, deadline, false);
			}
		},
		Err(_) => reap(child, tree, deadline, false),
	}
}

/// Ask git's process tree to end: SIGTERM and SIGCONT to the group, or to git
/// alone without a tree (see [`ProcessTree::terminate`]). Off unix there is no
/// SIGTERM, and nothing is sent.
#[cfg_attr(
	not(unix),
	allow(
		clippy::missing_const_for_fn,
		reason = "off unix it sends nothing; the signature matches the unix one"
	)
)]
fn term_tree(child: &std::process::Child, tree: Option<&ProcessTree>) {
	#[cfg(unix)]
	if let Some(tree) = tree {
		tree.terminate();
	} else {
		// SAFETY: plain kill(2) on a pid we own and have not reaped.
		unsafe {
			libc::kill(child.id() as i32, libc::SIGTERM);
			libc::kill(child.id() as i32, libc::SIGCONT);
		}
	}
	#[cfg(not(unix))]
	let _ = (child, tree);
}

/// SIGTERM, grace period, then SIGKILL — the synchronous twin of [`terminate`],
/// sent to git's whole process tree.
///
/// git unlinks its lock files (`index.lock`, ref locks) from its SIGTERM
/// handler and cannot on SIGKILL. A deadline that only SIGKILLs leaves a stale
/// lock behind, and every later write in that worktree fails until someone
/// deletes it by hand.
///
/// The tree gets the SIGTERM with git, and the SIGKILL once git has exited or
/// the grace ended: a hook, filter or submodule `git status` that git started
/// would otherwise run on, and hold git's pipes, after git is gone. The child
/// is left unreaped (see [`child_has_exited`]). Without a tree (Windows when
/// the Job could not be made) the signals reach git alone; off unix there is no
/// SIGTERM to give `grace` to, so the kill is the only signal.
fn terminate_sync(child: &mut std::process::Child, tree: Option<&ProcessTree>, grace: Duration) {
	term_tree(child, tree);
	#[cfg(unix)]
	{
		let deadline = std::time::Instant::now() + grace;
		while std::time::Instant::now() < deadline {
			if matches!(child_has_exited(child), Ok(true) | Err(_)) {
				break;
			}
			std::thread::sleep(SYNC_POLL);
		}
	}
	#[cfg(not(unix))]
	let _ = grace;
	kill_tree(child, tree);
}

/// End git's process tree at once (SIGKILL to the group; `TerminateJobObject`),
/// or git alone without a tree. The child is not reaped.
fn kill_tree(child: &mut std::process::Child, tree: Option<&ProcessTree>) {
	match tree {
		Some(tree) => tree.kill(),
		None => {
			let _ = child.kill();
		},
	}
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
		let started = std::time::Instant::now();
		terminate_sync(&mut child, None, Duration::from_millis(200));
		// `terminate_sync` leaves the reap to its caller: the wait returns at
		// once only when the kill already ended the child.
		child.wait()?;
		assert!(started.elapsed() < Duration::from_secs(5), "took {:?}", started.elapsed());
		Ok(())
	}

	/// A `!` alias that stands in for a git holding `index.lock`: it takes the
	/// lock, records its pid, and removes the lock from its SIGTERM handler,
	/// as git does, after `$3` seconds (a large index write that is still
	/// going). With `$4` it first starts that program, which stands for a
	/// hook or filter git started. git runs the alias with `clean_on_exit`
	/// and waits for it on SIGTERM, so git outlives the handler.
	#[cfg(unix)]
	const LOCK_WRITER: &str = r#"#!/bin/sh
trap 'sleep "$3"; rm -f "$1"; kill $sleeper 2>/dev/null; exit 143' TERM
: > "$1"
[ -z "$4" ] || "$4" "$5" &
echo $$ > "$2"
sleep 120 & sleeper=$!
wait $sleeper
"#;

	/// A process the lock writer starts that ignores SIGTERM: only a kill of
	/// the whole tree ends it.
	#[cfg(unix)]
	const DEAF_CHILD: &str = r#"#!/bin/sh
trap '' TERM
echo $$ > "$1"
exec sleep 120
"#;

	/// [`LOCK_WRITER`] run as git's `!` alias by the writable runner on a
	/// thread of its own, with a cancel.
	#[cfg(unix)]
	struct LockWriter {
		_dir:   tempfile::TempDir,
		lock:   std::path::PathBuf,
		pid:    libc::pid_t,
		deaf:   Option<libc::pid_t>,
		call:   std::thread::JoinHandle<Result<CliOutput>>,
		cancel: GitCancel,
	}

	#[cfg(unix)]
	impl LockWriter {
		/// Start the alias and wait until it holds the lock and recorded its
		/// pid (and its child's, with `deaf_child`).
		fn start(timeout: Duration, handler_secs: u32, deaf_child: bool) -> std::io::Result<Self> {
			let dir = tempfile::tempdir()?;
			let [lock, pid_file, deaf_file] =
				["index.lock", "writer.pid", "deaf.pid"].map(|name| dir.path().join(name));
			let writer = dir.path().join("hold-index-lock.sh");
			let deaf = dir.path().join("deaf-child.sh");
			crate::testprog::write(&writer, LOCK_WRITER);
			crate::testprog::write(&deaf, DEAF_CHILD);
			let args = [
				"-c".to_owned(),
				format!("alias.hold-index-lock=!{}", writer.display()),
				"hold-index-lock".to_owned(),
				lock.display().to_string(),
				pid_file.display().to_string(),
				handler_secs.to_string(),
				if deaf_child {
					deaf.display().to_string()
				} else {
					String::new()
				},
				deaf_file.display().to_string(),
			];
			let cancel = GitCancel::new();
			let call = {
				let (cwd, cancel) = (dir.path().to_path_buf(), cancel.clone());
				std::thread::spawn(move || {
					run_sync_writable_capped(&cwd, &args, timeout, OUTPUT_LIMIT_BYTES, Some(&cancel))
				})
			};
			let read_pid = |path: &std::path::Path| -> Option<libc::pid_t> {
				std::fs::read_to_string(path).ok()?.trim().parse().ok()
			};
			let by = std::time::Instant::now() + Duration::from_secs(60);
			loop {
				let deaf = read_pid(&deaf_file);
				if let Some(pid) = read_pid(&pid_file)
					&& lock.exists()
					&& (!deaf_child || deaf.is_some())
				{
					return Ok(Self { _dir: dir, lock, pid, deaf, call, cancel });
				}
				if std::time::Instant::now() >= by || call.is_finished() {
					return Err(std::io::Error::other(
						"UNKNOWN: the alias never took the lock; nothing was measured",
					));
				}
				std::thread::sleep(Duration::from_millis(5));
			}
		}

		/// The state letter `ps` reports for `pid` (`T` stopped, `Z` zombie),
		/// or `None` when no such process exists.
		fn state(pid: libc::pid_t) -> Option<char> {
			if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
				return stat[stat.rfind(')')? + 1..].trim_start().chars().next();
			}
			let ps = std::process::Command::new("ps")
				.args(["-o", "stat=", "-p", &pid.to_string()])
				.output()
				.ok()?;
			String::from_utf8_lossy(&ps.stdout).trim().chars().next()
		}

		fn alive(pid: libc::pid_t) -> bool {
			Self::state(pid).is_some_and(|state| state != 'Z')
		}

		/// Stop the writer, as a debugger or a job-control SIGTSTP would.
		fn stop(&self) {
			// SAFETY: plain kill(2) on a process this fixture started.
			unsafe {
				libc::kill(self.pid, libc::SIGSTOP);
			}
			assert!(
				Self::wait_until(|| Self::state(self.pid) == Some('T'), Duration::from_secs(10)),
				"UNKNOWN: the lock owner never stopped; nothing was measured"
			);
		}

		fn wait_until(mut done: impl FnMut() -> bool, by: Duration) -> bool {
			let until = std::time::Instant::now() + by;
			while std::time::Instant::now() < until {
				if done() {
					return true;
				}
				std::thread::sleep(Duration::from_millis(20));
			}
			done()
		}
	}

	#[cfg(unix)]
	impl Drop for LockWriter {
		fn drop(&mut self) {
			for pid in std::iter::once(self.pid).chain(self.deaf) {
				// SAFETY: plain kill(2) on a process this fixture started.
				unsafe {
					libc::kill(pid, libc::SIGKILL);
				}
			}
		}
	}

	/// A cancelled index writer removes its own `index.lock`, also when it
	/// was stopped as the cancel fired: a stopped process runs no handler
	/// until it is continued, so the cancel sends SIGCONT with its SIGTERM.
	/// A cancel that only sends SIGTERM leaves the lock as long as the
	/// process stays stopped, and every later write in that worktree fails.
	#[cfg(unix)]
	fn cancelled_index_writer_removes_its_lock(
		stopped: bool,
	) -> std::result::Result<(), Box<dyn std::error::Error>> {
		let writer = LockWriter::start(Duration::from_secs(120), 0, false)?;
		if stopped {
			writer.stop();
		}
		let cancelled_at = std::time::Instant::now();
		writer.cancel.cancel();
		let gone = LockWriter::wait_until(|| !writer.lock.exists(), Duration::from_secs(15));
		assert!(
			gone,
			"the cancelled writer kept index.lock for {:?} (stopped: {stopped})",
			cancelled_at.elapsed()
		);
		Ok(())
	}

	/// Control: the cancel of a running index writer removes the lock.
	#[cfg(unix)]
	#[test]
	fn a_cancelled_index_writer_removes_its_lock()
	-> std::result::Result<(), Box<dyn std::error::Error>> {
		cancelled_index_writer_removes_its_lock(false)
	}

	/// A stopped index writer runs its SIGTERM handler once the cancel's
	/// SIGCONT reaches it, and removes its own lock.
	#[cfg(unix)]
	#[test]
	fn a_cancelled_index_writer_that_was_stopped_removes_its_lock()
	-> std::result::Result<(), Box<dyn std::error::Error>> {
		cancelled_index_writer_removes_its_lock(true)
	}

	/// An index writer is never killed, not even at its deadline: a SIGKILL
	/// can land while it writes the index and strands `index.lock`. At the
	/// deadline it is asked again (SIGTERM and SIGCONT, as it may be stopped)
	/// and waited for, past the grace a call's other children get, and the
	/// call returns its deadline error. The writer here is stopped and takes
	/// 7 s on SIGTERM, more than [`TERMINATE_GRACE`].
	#[cfg(unix)]
	#[test]
	fn an_index_writer_at_its_deadline_is_asked_again_and_never_killed()
	-> std::result::Result<(), Box<dyn std::error::Error>> {
		let writer = LockWriter::start(Duration::from_secs(3), 7, false)?;
		writer.stop();
		assert!(
			!writer.call.is_finished(),
			"UNKNOWN: the deadline passed before the writer stopped; nothing was measured"
		);
		let started = std::time::Instant::now();
		let gone = LockWriter::wait_until(|| !writer.lock.exists(), Duration::from_secs(30));
		assert!(
			gone,
			"index.lock stayed for {:?}: the writer was killed or never continued",
			started.elapsed()
		);
		assert!(
			LockWriter::wait_until(|| writer.call.is_finished(), Duration::from_secs(10)),
			"the call never returned"
		);
		Ok(())
	}

	/// Once a cancelled index writer has exited, the reaper ends the rest of
	/// its tree: a hook or filter it started would outlive it, and hold its
	/// pipes. The fixture's child ignores SIGTERM, so only that kill ends it.
	///
	/// The writer takes 3 s to handle the SIGTERM, so the call is certain to
	/// find it running on the poll after the cancel and hand it to the reaper.
	/// A writer that exits first is killed by `wait_sync`'s own cancel arm,
	/// which leaves the reaper's kill untested (on a fast runner that arm won
	/// every time, and the row passed at a plant that removes the reaper's
	/// kill: platform-checks 52508424575, Ubuntu).
	#[cfg(unix)]
	#[test]
	fn the_reaper_kills_what_a_cancelled_index_writer_started()
	-> std::result::Result<(), Box<dyn std::error::Error>> {
		let writer = LockWriter::start(Duration::from_secs(120), 3, true)?;
		let deaf = writer
			.deaf
			.ok_or("UNKNOWN: the fixture recorded no child pid")?;
		assert!(LockWriter::alive(deaf), "UNKNOWN: the child was gone before the cancel");
		writer.cancel.cancel();
		assert!(
			LockWriter::wait_until(|| !writer.lock.exists(), Duration::from_secs(15)),
			"UNKNOWN: the writer never handled the cancel's SIGTERM"
		);
		assert!(
			LockWriter::wait_until(|| !LockWriter::alive(deaf), Duration::from_secs(20)),
			"the reaper left the SIGTERM-ignoring child of the writer running"
		);
		Ok(())
	}
}
