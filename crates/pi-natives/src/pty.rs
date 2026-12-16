//! PTY-backed interactive command execution exported via N-API.
//!
//! # Overview
//! Provides a stateful PTY session that supports streaming output and stdin
//! passthrough while a command is running.

#[cfg(target_os = "linux")]
use std::os::fd::FromRawFd;
#[cfg(unix)]
use std::os::fd::OwnedFd;
use std::{
	collections::HashMap,
	io::{Read, Write},
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	time::{Duration, Instant},
};

use napi::{
	JsString,
	bindgen_prelude::*,
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode, UnknownReturnValue},
};
use napi_derive::napi;
use parking_lot::Mutex;
use pi_shell::output_decode::OutputDecoder;
#[cfg(windows)]
use portable_pty::CommandBuilder;
use portable_pty::{ExitStatus, PtyPair, PtySize, native_pty_system};

use crate::{
	js::into_string,
	ps,
	shell::{BRIDGE_QUEUE_CHUNKS, BridgeItem, FORWARD_STALL_TIMEOUT, pump_chunks},
	task,
};

/// Effective terminal dimensions shared by PTY sessions and screen emulators.
#[napi(object)]
pub struct PtyDimensions {
	pub cols: u16,
	pub rows: u16,
}

impl PtyDimensions {
	fn new(cols: u16, rows: u16) -> Self {
		Self { cols: cols.clamp(20, 400), rows: rows.clamp(5, 200) }
	}
}

/// Truncate and clamp dimensions to the same limits used by PTY start and
/// resize.
#[napi]
pub fn normalize_pty_dimensions(cols: f64, rows: f64) -> PtyDimensions {
	PtyDimensions::new(cols as u16, rows as u16)
}

/// Options for running a command in a PTY session.
#[napi(object)]
pub struct PtyStartOptions<'env> {
	/// Command string to execute.
	pub command:    String,
	/// Working directory for command execution.
	pub cwd:        Option<String>,
	/// Environment variables for this command.
	pub env:        Option<HashMap<String, String>>,
	/// Timeout in milliseconds before cancelling.
	pub timeout_ms: Option<u32>,
	/// Abort signal for cancelling the operation.
	pub signal:     Option<Unknown<'env>>,
	/// PTY column count.
	pub cols:       Option<u16>,
	/// PTY row count.
	pub rows:       Option<u16>,
	/// Shell binary to use (e.g. "sh", "bash", or an absolute path).
	/// Defaults to "sh" if not provided.
	pub shell:      Option<String>,
}

/// Options for running an executable and argument vector in a PTY session.
#[napi(object)]
pub struct PtyArgvStartOptions<'env> {
	/// Executable name or path.
	pub application: String,
	/// Arguments passed directly to the executable.
	pub args:        Vec<String>,
	/// Working directory for command execution.
	pub cwd:         Option<String>,
	/// Environment variables for this command.
	pub env:         Option<HashMap<String, String>>,
	/// Timeout in milliseconds before cancelling.
	pub timeout_ms:  Option<u32>,
	/// Abort signal for cancelling the operation.
	pub signal:      Option<Unknown<'env>>,
	/// PTY column count.
	pub cols:        Option<u16>,
	/// PTY row count.
	pub rows:        Option<u16>,
	/// Linux: start the executable at the nice value of tool processes, 19,
	/// from its first instruction, so what it runs before any code of the
	/// caller's (a shell's rc files) inherits it too; this process's threads
	/// keep theirs. Ignored elsewhere.
	pub tool_nice:   Option<bool>,
}

/// Result of a PTY command run.
#[napi(object)]
pub struct PtyRunResult {
	/// Exit code when the command completes.
	pub exit_code: Option<i32>,
	/// Whether command was cancelled by signal/user kill.
	pub cancelled: bool,
	/// Whether command timed out.
	pub timed_out: bool,
}

#[derive(Clone)]
enum PtyCommand {
	Shell { command: String, shell: Option<String> },
	Argv { application: String, args: Vec<String> },
}

impl PtyCommand {
	/// The program this command runs and its arguments: a command string runs
	/// as `<shell> -lc <command>` (`/c` for cmd, `-Command` for PowerShell),
	/// in `sh` where no shell is named.
	fn into_argv(self) -> (String, Vec<String>) {
		match self {
			Self::Shell { command, shell } => {
				let shell = shell.unwrap_or_else(|| "sh".to_owned());
				let lower = shell.to_lowercase();
				let flag = if lower.ends_with("cmd.exe") || lower.ends_with("cmd") {
					"/c"
				} else if lower.contains("powershell") || lower.contains("pwsh") {
					"-Command"
				} else {
					"-lc"
				};
				(shell, vec![flag.to_owned(), command])
			},
			Self::Argv { application, args } => (application, args),
		}
	}
}

#[derive(Clone)]
struct PtyRunConfig {
	command:   PtyCommand,
	cwd:       Option<String>,
	env:       Option<HashMap<String, String>>,
	cols:      u16,
	rows:      u16,
	tool_nice: bool,
}

enum ReaderEvent {
	Chunk(String),
	Done,
}

impl BridgeItem for ReaderEvent {
	fn into_text(self) -> Option<String> {
		match self {
			Self::Chunk(text) => Some(text),
			Self::Done => None,
		}
	}
}

enum ControlMessage {
	Input(String),
	Resize {
		cols: u16,
		rows: u16,
	},
	Kill,
	/// The run's cancel token fired (abort signal or timeout).
	Cancelled {
		timed_out: bool,
	},
	/// `on_chunk` failed: nothing is left to deliver output to.
	JsGone,
	/// The waiter thread reaped the child.
	Exited(std::io::Result<ExitStatus>),
}

const POST_CANCEL_DRAIN_TIMEOUT: Duration = Duration::from_millis(300);
/// Idle window used only when the child has already exited, the reader has
/// *not* hit EOF, the bridge queue is empty, and no `on_chunk` is in flight.
/// That is a permanently open slave (daemon / extra holder), not slow JS.
/// A reader parked on a full bridge is backpressure and must not use this.
const STUCK_SLAVE_IDLE: Duration = Duration::from_secs(2);
/// Gap between the polite termination wave (TERM to the group/tree, HUP to the
/// child) and SIGKILL, so a child with a TERM/HUP handler can clean up. Same
/// grace portable-pty's `Child::kill` used to spend blocking the control loop.
/// Windows has no polite signal: `TerminateProcess` is immediate.
#[cfg(not(windows))]
const KILL_GRACE: Duration = Duration::from_millis(200);
#[cfg(windows)]
const KILL_GRACE: Duration = Duration::ZERO;
/// How long a terminated run keeps waiting for the child's exit status after
/// SIGKILL before resolving without one. SIGKILL does not guarantee a prompt
/// exit — a child wedged in uninterruptible I/O never dies, and a failed kill
/// leaves it running — so the promise must not wait on it indefinitely. The
/// waiter thread still reaps it whenever it does exit.
#[cfg(not(windows))]
const CANCEL_EXIT_WAIT: Duration = Duration::from_millis(800);
#[cfg(windows)]
const CANCEL_EXIT_WAIT: Duration = POST_CANCEL_DRAIN_TIMEOUT;

struct PtySessionCore {
	control_tx: flume::Sender<ControlMessage>,
}

/// Stateful PTY session for interactive stdin/stdout passthrough.
#[napi]
pub struct PtySession {
	core: Arc<Mutex<Option<PtySessionCore>>>,
}

impl Default for PtySession {
	fn default() -> Self {
		Self::new()
	}
}

#[napi]
impl PtySession {
	#[napi(constructor)]
	pub fn new() -> Self {
		Self { core: Arc::new(Mutex::new(None)) }
	}

	/// Start a shell command, stream output chunks, and report the spawned child
	/// PID.
	#[napi]
	pub fn start<'env>(
		&self,
		env: &'env Env,
		options: PtyStartOptions<'env>,
		#[napi(ts_arg_type = "((error: Error | null, chunk: string) => void) | undefined | null")]
		on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
		#[napi(ts_arg_type = "((error: Error | null, pid: number) => void) | undefined | null")]
		on_start: Option<ThreadsafeFunction<u32>>,
	) -> Result<PromiseRaw<'env, PtyRunResult>> {
		let dimensions = PtyDimensions::new(options.cols.unwrap_or(120), options.rows.unwrap_or(40));
		let run_config = PtyRunConfig {
			command:   PtyCommand::Shell { command: options.command, shell: options.shell },
			cwd:       options.cwd,
			env:       options.env,
			cols:      dimensions.cols,
			rows:      dimensions.rows,
			tool_nice: false,
		};
		self.start_config(env, run_config, options.timeout_ms, options.signal, on_chunk, on_start)
	}

	/// Start an executable with separate arguments, stream output chunks, and
	/// report the spawned child PID.
	#[napi]
	pub fn start_argv<'env>(
		&self,
		env: &'env Env,
		options: PtyArgvStartOptions<'env>,
		#[napi(ts_arg_type = "((error: Error | null, chunk: string) => void) | undefined | null")]
		on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
		#[napi(ts_arg_type = "((error: Error | null, pid: number) => void) | undefined | null")]
		on_start: Option<ThreadsafeFunction<u32>>,
	) -> Result<PromiseRaw<'env, PtyRunResult>> {
		let dimensions = PtyDimensions::new(options.cols.unwrap_or(120), options.rows.unwrap_or(40));
		let run_config = PtyRunConfig {
			command:   PtyCommand::Argv {
				application: options.application,
				args:        options.args,
			},
			cwd:       options.cwd,
			env:       options.env,
			cols:      dimensions.cols,
			rows:      dimensions.rows,
			tool_nice: options.tool_nice.unwrap_or(false),
		};
		self.start_config(env, run_config, options.timeout_ms, options.signal, on_chunk, on_start)
	}

	/// Write raw input bytes to PTY stdin.
	#[napi]
	pub fn write(&self, data: JsString) -> Result<()> {
		self.send_control(ControlMessage::Input(into_string(data)?))
	}

	/// Resize the active PTY.
	#[napi]
	pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
		let dimensions = PtyDimensions::new(cols, rows);
		self.send_control(ControlMessage::Resize { cols: dimensions.cols, rows: dimensions.rows })
	}

	/// Force-kill the active PTY command.
	#[napi]
	pub fn kill(&self) -> Result<()> {
		self.send_control(ControlMessage::Kill)
	}
}

impl PtySession {
	fn start_config<'env>(
		&self,
		env: &'env Env,
		run_config: PtyRunConfig,
		timeout_ms: Option<u32>,
		signal: Option<Unknown<'env>>,
		on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
		on_start: Option<ThreadsafeFunction<u32>>,
	) -> Result<PromiseRaw<'env, PtyRunResult>> {
		let ct = task::CancelToken::new(timeout_ms, signal);
		let core = Arc::clone(&self.core);

		// Register control channel synchronously so write()/kill() work
		// immediately.
		let (control_tx, control_rx) = flume::unbounded::<ControlMessage>();
		{
			let mut guard = core.lock();
			if guard.is_some() {
				return Err(Error::from_reason("PTY session already running"));
			}
			*guard = Some(PtySessionCore { control_tx: control_tx.clone() });
		}
		task::future(env, "pty.start", async move {
			let run_result = tokio::task::spawn_blocking(move || {
				run_pty_sync(run_config, on_chunk, on_start, control_tx, control_rx, ct)
			})
			.await;

			let mut guard = core.lock();
			*guard = None;
			drop(guard);

			run_result
				.map_err(|err| Error::from_reason(format!("PTY execution task failed: {err}")))
				.flatten()
		})
	}

	fn send_control(&self, message: ControlMessage) -> Result<()> {
		let guard = self.core.lock();
		let core = guard
			.as_ref()
			.ok_or_else(|| Error::from_reason("PTY session is not running"))?;
		core
			.control_tx
			.send(message)
			.map_err(|_| Error::from_reason("PTY session is no longer available"))
	}
}

fn run_pty_sync(
	config: PtyRunConfig,
	on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
	on_start: Option<ThreadsafeFunction<u32>>,
	control_tx: flume::Sender<ControlMessage>,
	control_rx: flume::Receiver<ControlMessage>,
	ct: task::CancelToken,
) -> Result<PtyRunResult> {
	let pty_system = native_pty_system();
	ct.heartbeat()
		.map_err(|err| Error::from_reason(format!("PTY setup cancelled before openpty: {err}")))?;

	const PTY_STARTUP_TIMEOUT: Duration = Duration::from_secs(5);
	let pair = if cfg!(windows) {
		// Windows ConPTY openpty() can hang indefinitely when the console
		// subsystem isn't properly initialized. Use a short startup timeout
		// so the Promise rejects instead of hanging forever.
		let (tx, rx) = flume::unbounded();
		std::thread::spawn(move || {
			let result = pty_system.openpty(PtySize {
				rows:         config.rows,
				cols:         config.cols,
				pixel_width:  0,
				pixel_height: 0,
			});
			let _ = tx.send(result);
		});
		match rx.recv_timeout(PTY_STARTUP_TIMEOUT) {
			Ok(Ok(pair)) => pair,
			Ok(Err(e)) => return Err(Error::from_reason(format!("Failed to open PTY: {e}"))),
			Err(_) => {
				return Err(Error::from_reason(
					"PTY creation timed out (5s). ConPTY may be unavailable on this system.",
				));
			},
		}
	} else {
		pty_system
			.openpty(PtySize {
				rows:         config.rows,
				cols:         config.cols,
				pixel_width:  0,
				pixel_height: 0,
			})
			.map_err(|err| Error::from_reason(format!("Failed to open PTY: {err}")))?
	};

	ct.heartbeat()
		.map_err(|err| Error::from_reason(format!("PTY setup cancelled before spawn: {err}")))?;

	let mut child = spawn_on_pty(&pair, config.command, config.cwd, config.env, config.tool_nice)
		.map_err(|err| Error::from_reason(format!("Failed to spawn PTY command: {err}")))?;
	drop(pair.slave);
	let child_process_id = child.process_id();
	let child_pid = child_process_id.and_then(|value| i32::try_from(value).ok());
	if let Some(callback) = on_start.as_ref() {
		callback.call(Ok(child_process_id.unwrap_or(0)), ThreadsafeFunctionCallMode::NonBlocking);
	}
	// No heartbeat check here: `child` now owns a real, already-`exec`'d OS
	// process, and bailing out via `?` at this point would drop `pair`
	// (closing the pty master) without ever killing or reaping it — the
	// master hangup delivers SIGHUP to the child (it's the pty's session
	// leader), which kills it almost immediately, but nothing calls
	// wait() afterward, so it leaks as a permanent zombie. A cancellation
	// here is instead delivered by the cancel forwarder below (immediately,
	// for an already-aborted token) and handled by the control loop, which
	// kills, and whose waiter thread reaps, correctly.

	let master = pair.master;
	let mut writer = master
		.take_writer()
		.map_err(|err| Error::from_reason(format!("Failed to create PTY writer: {err}")))?;
	// ConPTY sends ESC[6n (cursor position query) and blocks until we reply.
	// Reply with cursor at 1,1 so it unblocks the child spawn.
	// Only needed on Windows; on Unix/macOS this would corrupt stdin.
	#[cfg(windows)]
	{
		let _ = writer.write_all(b"\x1b[1;1R");
		let _ = writer.flush();
	}
	let mut reader = master
		.try_clone_reader()
		.map_err(|err| Error::from_reason(format!("Failed to create PTY reader: {err}")))?;

	// The reader→JS queue is bounded like the bash bridge (#4078): a full queue
	// parks the reader's `send`, filling the OS PTY buffer and backpressuring
	// the child. A separate pump task `call_async`s so the control loop never
	// waits on JS (input/resize/kill/exit stay live).
	let (reader_tx, reader_rx) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
	let queued = reader_tx.clone();
	let reader_thread = std::thread::spawn(move || {
		const BUF: usize = 65536;
		let mut buf = vec![0u8; BUF];
		let mut decoder = OutputDecoder::new();
		// Once the pump is gone (JS failed, or a wedged `on_chunk` hit the
		// stall timeout) keep reading and discard: the child must not block on
		// a full PTY buffer that nothing drains (#12657).
		let mut forwarding = true;
		loop {
			match reader.read(&mut buf) {
				Ok(0) | Err(_) => break,
				Ok(n) if forwarding => {
					let text = decoder.push(&buf[..n]);
					forwarding = text.is_empty() || reader_tx.send(ReaderEvent::Chunk(text)).is_ok();
				},
				Ok(_) => {},
			}
		}
		if !forwarding {
			return;
		}
		let rest = decoder.finish();
		if !rest.is_empty() && reader_tx.send(ReaderEvent::Chunk(rest)).is_err() {
			return;
		}
		let _ = reader_tx.send(ReaderEvent::Done);
	});

	// Pin the kill targets before the waiter thread can reap the child: after
	// the reap its pid may be recycled, and a pid-only signal (a lookup at
	// cancellation time, or portable-pty's `clone_killer`) would hit whatever
	// process took it (#4605). The child is only ever signalled through
	// `pinned_child`.
	let mut targets = ps::TerminationTargets::new();
	#[cfg(unix)]
	if let Some(pgid) = master.process_group_leader().filter(|pgid| *pgid > 0) {
		targets.add_pgid(pgid);
	}
	let pinned_child = child_pid.and_then(pi_shell::proctree::Process::from_pid);
	if let Some(process) = &pinned_child {
		targets.add_process(process.clone());
	}
	// Exit, cancellation and JS failure all arrive as control messages, so the
	// loop below parks in `recv` instead of polling `try_wait`/`heartbeat` on a
	// timer: an idle session costs no wakeups, and exit is seen immediately.
	// `wait` also guarantees the reap even after the run stops waiting for a
	// SIGKILL'd child (`std::process::Child` never waits on `Drop`).
	let exit_tx = control_tx.clone();
	std::thread::spawn(move || {
		let _ = exit_tx.send(ControlMessage::Exited(child.wait()));
	});
	let cancel_tx = control_tx.clone();
	let cancel_task = napi::tokio::spawn(async move {
		let timed_out = matches!(ct.wait().await, task::AbortReason::Timeout);
		let _ = cancel_tx.send(ControlMessage::Cancelled { timed_out });
	});
	let in_js = Arc::new(AtomicBool::new(false));
	let (pump_done_tx, pump_done_rx) = flume::bounded::<()>(1);
	let pump_task = {
		let in_js = Arc::clone(&in_js);
		napi::tokio::spawn(async move {
			pump_chunks(
				reader_rx,
				FORWARD_STALL_TIMEOUT,
				Some(in_js.as_ref()),
				async move |payload| {
					let Some(callback) = on_chunk.as_ref() else {
						return true;
					};
					let ok = callback.call_async(Ok(payload)).await.is_ok();
					if !ok {
						let _ = control_tx.send(ControlMessage::JsGone);
					}
					ok
				},
			)
			.await;
			let _ = pump_done_tx.send(());
		})
	};
	let abort_pump = pump_task.abort_handle();

	let mut timed_out = false;
	let mut cancelled = false;
	// Set when termination starts: SIGKILL is due at `kill_at` (or as soon as
	// the child exits, for the rest of its group), and the run stops waiting
	// for an exit status at `give_up_at`.
	let mut kill_at: Option<Instant> = None;
	let mut give_up_at: Option<Instant> = None;
	let status = loop {
		let next = match kill_at.or(give_up_at) {
			Some(deadline) => control_rx.recv_deadline(deadline),
			None => control_rx
				.recv()
				.map_err(|_| flume::RecvTimeoutError::Disconnected),
		};
		let terminate = match next {
			Ok(ControlMessage::Input(data)) => {
				let _ = writer.write_all(data.as_bytes());
				let _ = writer.flush();
				false
			},
			Ok(ControlMessage::Resize { cols, rows }) => {
				let _ = master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
				false
			},
			Ok(ControlMessage::Kill) => {
				cancelled = true;
				true
			},
			// The first termination cause decides `cancelled`/`timed_out`.
			Ok(ControlMessage::JsGone) if give_up_at.is_none() => {
				cancelled = true;
				true
			},
			Ok(ControlMessage::Cancelled { timed_out: by_timeout }) if give_up_at.is_none() => {
				timed_out = by_timeout;
				cancelled = !by_timeout;
				true
			},
			Ok(ControlMessage::JsGone | ControlMessage::Cancelled { .. }) => false,
			Ok(ControlMessage::Exited(status)) => {
				if kill_at.is_some() {
					targets.signal(ps::KILL_SIGNAL);
				}
				break Some(status);
			},
			Err(flume::RecvTimeoutError::Timeout) if kill_at.take().is_some() => {
				targets.signal(ps::KILL_SIGNAL);
				false
			},
			// `give_up_at` passed; disconnect cannot happen while the waiter
			// thread still holds its sender.
			Err(_) => break None,
		};
		if terminate && give_up_at.is_none() {
			targets.signal(ps::TERM_SIGNAL);
			// The hangup a closing terminal delivers: interactive shells ignore
			// SIGTERM but exit on SIGHUP. On Windows TERM already terminated it.
			#[cfg(unix)]
			if let Some(process) = &pinned_child {
				let _ = process.signal(libc::SIGHUP);
			}
			let now = Instant::now();
			kill_at = Some(now + KILL_GRACE);
			give_up_at = Some(now + KILL_GRACE + CANCEL_EXIT_WAIT);
		}
	};
	cancel_task.abort();
	let exit_code = status
		.transpose()
		.map_err(|err| Error::from_reason(format!("Failed waiting PTY process: {err}")))?
		.map(|status| i32::try_from(status.exit_code()).unwrap_or(i32::MAX));
	// --- Teardown ---

	// Step 1: Close the ConPTY input pipe first.
	// Per Microsoft docs, close the input handle before calling
	// ClosePseudoConsole. This signals to ConPTY that no more input will
	// arrive, allowing its internal I/O threads to finish processing and
	// eventually close the output pipe.
	drop(writer);

	// Step 2: Drop master so the reader sees EOF if the slave is gone, then
	// drain JS. Successful finite runs wait until every accepted chunk has
	// reached `on_chunk` (#7421). A reader parked on backpressure is not
	// aborted. A descendant holding the slave open is the existing no-join
	// case and is the only path that may skip an unbounded wait.
	#[cfg(windows)]
	{
		let (drop_tx, drop_rx) = flume::unbounded::<()>();
		std::thread::spawn(move || {
			drop(master);
			let _ = drop_tx.send(());
		});
		let _ = drop_rx.recv_timeout(Duration::from_secs(2));
	}
	#[cfg(not(windows))]
	{
		drop(master);
	}
	await_pty_output_drain(
		pump_done_rx,
		reader_thread,
		queued,
		&in_js,
		cancelled || timed_out,
		|| abort_pump.abort(),
	);
	drop(pump_task);
	Ok(PtyRunResult { exit_code, cancelled, timed_out })
}

/// Starts `command` on the PTY's terminal through portable-pty's
/// `CommandBuilder`, which starts from this process's environment.
/// `tool_nice` is for Linux only.
#[cfg(windows)]
fn spawn_on_pty(
	pair: &PtyPair,
	command: PtyCommand,
	cwd: Option<String>,
	env: Option<HashMap<String, String>>,
	tool_nice: bool,
) -> anyhow::Result<Box<dyn portable_pty::Child + Send + Sync>> {
	let _ = tool_nice;
	let (program, args) = command.into_argv();
	let mut cmd = CommandBuilder::new(program);
	cmd.args(args);
	if let Some(cwd) = cwd {
		cmd.cwd(cwd);
	}
	// Drop repo-location overrides before the explicit env below is applied:
	// the terminal's `git` rediscovers the repository from `cwd`, while a
	// caller-supplied value still wins.
	for name in pi_shell::shell::GIT_REPO_LOCATION_ENV_VARS {
		cmd.env_remove(name);
	}
	for (key, value) in env.into_iter().flatten() {
		cmd.env(key, value);
	}
	pair.slave.spawn_command(cmd)
}

/// Starts `command` as the session leader of the PTY's terminal, its
/// controlling terminal and its stdio, in `cwd` (see [`spawn_dir`]), with this
/// process's environment, repo-location overrides dropped, under `env`, the
/// program found as portable-pty's `CommandBuilder` found it ([`search_path`]):
/// what portable-pty's `SlavePty::spawn_command` does, but for the descriptors
/// above stdio.
///
/// portable-pty closes all of those before the exec, std's exec-error pipe
/// among them. A program that could not exec (a `#!` interpreter that is
/// missing) was then no error of the spawn: std's child, finding that pipe
/// closed, aborted. That child is a forked copy of this process, so the abort
/// ran this process's crash handler (Bun's "Bun has crashed" report, into the
/// terminal) and, where core dumps are on, dumped a copy of this process's
/// memory; the run, an exit 1, lasted as long as that dump or until its
/// deadline. Here they are marked close-on-exec instead: the program still
/// inherits none of them, and the pipe stays open until the exec, so a failed
/// exec fails the spawn with the exec's error.
///
/// A tool command (`tool_nice`, Linux) sets its nice value to
/// [`pi_builtins::TOOL_NICE`] in the child before its exec: the program runs
/// at 19 from its first instruction, before a shell's rc files, and no thread
/// of this process changes its own.
#[cfg(unix)]
fn spawn_on_pty(
	pair: &PtyPair,
	command: PtyCommand,
	cwd: Option<String>,
	env: Option<HashMap<String, String>>,
	tool_nice: bool,
) -> std::io::Result<Box<dyn portable_pty::Child + Send + Sync>> {
	use std::os::unix::process::CommandExt;

	let (program, args) = command.into_argv();
	let dir = spawn_dir(cwd.as_deref(), env.as_ref());
	let path = env
		.as_ref()
		.and_then(|env| env.get("PATH"))
		.map(std::ffi::OsString::from)
		.or_else(|| std::env::var_os("PATH"));
	let resolved = search_path(&program, &dir, path.as_deref())?;
	let terminal = open_terminal(pair.master.as_ref())?;
	let mut cmd = std::process::Command::new(resolved);
	cmd.arg0(&program)
		.args(args)
		.current_dir(dir)
		.stdin(terminal.try_clone()?)
		.stdout(terminal.try_clone()?)
		.stderr(terminal);
	// Drop repo-location overrides before the explicit env below is applied:
	// the terminal's `git` rediscovers the repository from `cwd`, while a
	// caller-supplied value still wins.
	for name in pi_shell::shell::GIT_REPO_LOCATION_ENV_VARS {
		cmd.env_remove(name);
	}
	if std::env::var_os("SHELL").is_none()
		&& !env.as_ref().is_some_and(|env| env.contains_key("SHELL"))
	{
		cmd.env("SHELL", login_shell());
	}
	cmd.envs(env.into_iter().flatten());
	let mut seal = Seal::new();
	// SAFETY: the closure runs in the forked child before its exec, where only
	// async-signal-safe calls are sound: it makes no other (`lower_tool_priority`
	// is one raw system call), and allocates nothing (`Seal::new` reserved what
	// it needs before the fork).
	unsafe {
		cmd.pre_exec(move || {
			#[cfg(target_os = "linux")]
			if tool_nice {
				pi_builtins::lower_tool_priority();
			}
			lead_terminal_session(&mut seal)
		});
	}
	#[cfg(not(target_os = "linux"))]
	let _ = tool_nice;
	// `cmd` holds this process's copies of the terminal until it is dropped,
	// here: the reader sees the terminal close only once no copy is left.
	let child = cmd
		.spawn()
		.map_err(|err| std::io::Error::new(err.kind(), format!("{program}: {err}")))?;
	Ok(Box::new(child))
}

/// The PTY child's setup between its fork and its exec, portable-pty's but for
/// the descriptors: default dispositions for the signals a host commonly
/// handles, no blocked signal, a session of its own whose controlling terminal
/// is stdin (the PTY's terminal), and every descriptor above stdio marked
/// close-on-exec ([`Seal`]).
///
/// Async-signal-safe and allocation-free: it runs in a forked copy of a
/// multithreaded process.
#[cfg(unix)]
fn lead_terminal_session(seal: &mut Seal) -> std::io::Result<()> {
	for signal in
		[libc::SIGCHLD, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT, libc::SIGTERM, libc::SIGALRM]
	{
		// SAFETY: restores a signal's default disposition.
		unsafe { libc::signal(signal, libc::SIG_DFL) };
	}
	// SAFETY: sigemptyset initializes the set sigprocmask reads; the old mask
	// is not asked for.
	unsafe {
		let mut none = std::mem::MaybeUninit::<libc::sigset_t>::uninit();
		libc::sigemptyset(none.as_mut_ptr());
		libc::sigprocmask(libc::SIG_SETMASK, none.as_ptr(), std::ptr::null_mut());
	}
	// SAFETY: setsid has no preconditions.
	if unsafe { libc::setsid() } == -1 {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: stdin is the PTY's terminal: std sets up stdio before this runs.
	if unsafe { libc::ioctl(0, libc::TIOCSCTTY as _, 0) } == -1 {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: this runs in the forked child before its exec.
	unsafe { seal.apply() };
	Ok(())
}

/// Marks every descriptor above the standard three close-on-exec in the
/// forked child, so `exec` leaves the program none of this process's (closing
/// them instead would also close the pipe std reports a failed `exec` on). It
/// works on the child's own descriptors, so one another thread opens while
/// the spawn runs is marked too. Everything it needs is reserved before the
/// fork. The same design as upstream's in-tree PTY spawn
/// (`crates/natives/src/pty/unix.rs`, can1357/oh-my-pi b9a42ecc).
#[cfg(unix)]
struct Seal {
	/// Room for the child's list of its descriptors.
	#[cfg(target_os = "macos")]
	listed:  Vec<libc::proc_fdinfo>,
	/// Past the highest descriptor the child may hold, for marking them one by
	/// one where they cannot be listed.
	#[cfg(not(target_os = "linux"))]
	ceiling: libc::c_int,
}

#[cfg(unix)]
impl Seal {
	#[cfg_attr(
		target_os = "linux",
		allow(clippy::missing_const_for_fn, reason = "Linux reserves nothing")
	)]
	fn new() -> Self {
		#[cfg(target_os = "macos")]
		let listed = {
			// SAFETY: with no buffer, `proc_pidinfo` returns the size the list
			// of this process's descriptors needs.
			let needed = unsafe {
				libc::proc_pidinfo(libc::getpid(), libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0)
			};
			let entries = usize::try_from(needed).unwrap_or(0) / size_of::<libc::proc_fdinfo>();
			// Room for twice as many as are open now.
			Vec::with_capacity(entries * 2 + 64)
		};
		#[cfg(not(target_os = "linux"))]
		let ceiling = {
			let mut current = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
			// SAFETY: getrlimit fills the struct the pointer names.
			if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut current) } == 0 {
				libc::c_int::try_from(current.rlim_cur.min(1 << 20)).unwrap_or(1 << 20)
			} else {
				1 << 16
			}
		};
		Self {
			#[cfg(target_os = "macos")]
			listed,
			#[cfg(not(target_os = "linux"))]
			ceiling,
		}
	}

	/// Marks the descriptors.
	///
	/// # Safety
	/// Only in the forked child before `exec`.
	#[cfg(target_os = "linux")]
	#[allow(clippy::unused_self, reason = "Linux lists the descriptors itself; nothing is reserved")]
	unsafe fn apply(&mut self) {
		let first: libc::c_uint = 3;
		// SAFETY: system calls on the child's own descriptors.
		unsafe {
			// Linux 5.11.
			if libc::syscall(
				libc::SYS_close_range,
				first,
				libc::c_uint::MAX,
				libc::CLOSE_RANGE_CLOEXEC,
			) == 0
			{
				return;
			}
			mark_listed();
		}
	}

	/// Marks the descriptors: on macOS those the child lists in the room `new`
	/// reserved, else (no list, or one that filled the room and may have left
	/// some out) each number below the ceiling.
	///
	/// # Safety
	/// Only in the forked child before `exec`.
	#[cfg(not(target_os = "linux"))]
	unsafe fn apply(&mut self) {
		// SAFETY: `proc_pidinfo` fills the room `new` reserved at most to its
		// size; `fcntl` on descriptor numbers (a closed one fails harmlessly).
		unsafe {
			#[cfg(target_os = "macos")]
			{
				let entry = size_of::<libc::proc_fdinfo>();
				let room = self.listed.capacity() * entry;
				if let Ok(size) = libc::c_int::try_from(room) {
					let filled = libc::proc_pidinfo(
						libc::getpid(),
						libc::PROC_PIDLISTFDS,
						0,
						self.listed.as_mut_ptr().cast(),
						size,
					);
					// A full buffer may have left some out.
					if let Ok(filled) = usize::try_from(filled)
						&& filled > 0
						&& filled < room
					{
						let listed = std::slice::from_raw_parts(self.listed.as_ptr(), filled / entry);
						for info in listed {
							if info.proc_fd > 2 {
								libc::fcntl(info.proc_fd, libc::F_SETFD, libc::FD_CLOEXEC);
							}
						}
						return;
					}
				}
			}
			for fd in 3..self.ceiling {
				libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
			}
		}
	}
}

/// Marks every descriptor above the standard three that `/proc/self/fd`
/// lists; nothing when it cannot be read. For a kernel before 5.11, which
/// has no `close_range` flag for it.
///
/// # Safety
/// Only in the forked child before `exec`.
#[cfg(target_os = "linux")]
unsafe fn mark_listed() {
	// SAFETY: `open`, `getdents64` into a local buffer it fills at most to its
	// length, `fcntl` and `close`.
	unsafe {
		let dir = libc::open(c"/proc/self/fd".as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY);
		if dir == -1 {
			return;
		}
		// 8-byte aligned, as `linux_dirent64` records are.
		let mut buf = [0u64; 512];
		loop {
			let read = libc::syscall(
				libc::SYS_getdents64,
				dir,
				buf.as_mut_ptr().cast::<std::ffi::c_void>(),
				size_of_val(&buf),
			);
			let Ok(read) = usize::try_from(read) else {
				if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
					continue;
				}
				break;
			};
			if read == 0 {
				break;
			}
			let bytes = std::slice::from_raw_parts(buf.as_ptr().cast::<u8>(), read);
			let mut at = 0;
			// A record: inode (8), offset (8), length (2), type (1), name.
			while at + 19 < read {
				let length = usize::from(u16::from_ne_bytes([bytes[at + 16], bytes[at + 17]]));
				if length == 0 {
					break;
				}
				let mut fd: libc::c_int = 0;
				let mut digits = 0;
				for &byte in &bytes[at + 19..(at + length).min(read)] {
					if !byte.is_ascii_digit() {
						break;
					}
					fd = fd
						.saturating_mul(10)
						.saturating_add(libc::c_int::from(byte - b'0'));
					digits += 1;
				}
				if digits > 0 && fd > 2 && fd != dir {
					libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
				}
				at += length;
			}
		}
		libc::close(dir);
	}
}

/// A new close-on-exec descriptor of the PTY's terminal (its slave side,
/// whose own descriptor portable-pty keeps private): on Linux from the master
/// (`TIOCGPTPEER`, no path lookup), elsewhere by the terminal's name.
#[cfg(unix)]
fn open_terminal(master: &dyn portable_pty::MasterPty) -> std::io::Result<OwnedFd> {
	use std::os::unix::fs::OpenOptionsExt;

	#[cfg(target_os = "linux")]
	if let Some(fd) = master.as_raw_fd() {
		// SAFETY: TIOCGPTPEER opens the master's peer as a new descriptor.
		let peer = unsafe {
			libc::ioctl(fd, libc::TIOCGPTPEER, libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC)
		};
		if peer >= 0 {
			// SAFETY: a new descriptor nothing else owns.
			return Ok(unsafe { OwnedFd::from_raw_fd(peer) });
		}
	}
	let name = master
		.tty_name()
		.ok_or_else(|| std::io::Error::other("the PTY's terminal has no name"))?;
	let terminal = std::fs::OpenOptions::new()
		.read(true)
		.write(true)
		.custom_flags(libc::O_NOCTTY)
		.open(name)?;
	Ok(terminal.into())
}

/// Where a PTY program starts: `cwd` where that is a directory, else the home
/// directory (`HOME` of its environment, else this user's password database
/// entry's, else `/`), as portable-pty's `CommandBuilder` chose it.
#[cfg(unix)]
fn spawn_dir(cwd: Option<&str>, env: Option<&HashMap<String, String>>) -> std::path::PathBuf {
	use std::os::unix::ffi::OsStrExt;

	if let Some(dir) = cwd.filter(|dir| std::path::Path::new(dir).is_dir()) {
		return dir.into();
	}
	if let Some(home) = env
		.and_then(|env| env.get("HOME").cloned())
		.or_else(|| std::env::var("HOME").ok())
	{
		return home.into();
	}
	// SAFETY: getuid has no preconditions.
	match pi_shell::sys::user::passwd_entry(unsafe { libc::getuid() }) {
		Some(entry) if !entry.dir.is_empty() => std::ffi::OsStr::from_bytes(&entry.dir).into(),
		_ => "/".into(),
	}
}

/// This user's login shell where it can be executed, else `/bin/sh`: the
/// `SHELL` portable-pty's `CommandBuilder` gave a program whose environment
/// names none.
#[cfg(unix)]
fn login_shell() -> std::ffi::OsString {
	use std::os::unix::ffi::OsStrExt;

	// SAFETY: getuid has no preconditions.
	pi_shell::sys::user::passwd_entry(unsafe { libc::getuid() })
		.map(|entry| std::ffi::OsStr::from_bytes(&entry.shell).to_owned())
		.filter(|shell| {
			std::ffi::CString::new(shell.as_bytes())
				// SAFETY: `path` is NUL-terminated.
				.is_ok_and(|path| unsafe { libc::access(path.as_ptr(), libc::X_OK) } == 0)
		})
		.unwrap_or_else(|| "/bin/sh".into())
}

/// The file `program` names, found and refused as portable-pty's
/// `CommandBuilder` (`search_path`, portable-pty 0.9.0) did, before the fork
/// and with its messages: `./x` and `../x` in `dir`; any other relative name
/// (`sh`, `bin/check`) in each entry of `path` (the program's `PATH`) joined to
/// `dir`, the first that is an executable file; an absolute path as it is,
/// once it is an executable file.
#[cfg(unix)]
fn search_path(
	program: &str,
	dir: &std::path::Path,
	path: Option<&std::ffi::OsStr>,
) -> std::io::Result<std::path::PathBuf> {
	use std::{
		io::{Error, ErrorKind},
		path::{Component, Path},
	};

	let exe = Path::new(program);
	if exe.is_relative() {
		if matches!(exe.components().next(), Some(Component::CurDir | Component::ParentDir)) {
			let candidate = dir.join(exe);
			let shown = candidate.display();
			if candidate.is_dir() {
				return Err(Error::other(format!("Unable to spawn {shown} because it is a directory")));
			}
			if access(&candidate, libc::X_OK).is_ok() {
				return Ok(candidate);
			}
			if access(&candidate, libc::F_OK).is_ok() {
				return Err(Error::new(
					ErrorKind::PermissionDenied,
					format!("Unable to spawn {shown} because it is not executable"),
				));
			}
			return Err(Error::new(
				ErrorKind::NotFound,
				format!("Unable to spawn {shown} because it does not exist"),
			));
		}
		let mut errors = Vec::new();
		if let Some(path) = path {
			for entry in std::env::split_paths(path) {
				let candidate = dir.join(entry).join(exe);
				if candidate.is_dir() {
					errors.push(format!("{} exists but is a directory", candidate.display()));
				} else if access(&candidate, libc::X_OK).is_ok() {
					return Ok(candidate);
				} else if access(&candidate, libc::F_OK).is_ok() {
					errors.push(format!("{} exists but is not executable", candidate.display()));
				}
			}
			#[allow(
				clippy::unnecessary_debug_formatting,
				reason = "portable-pty's message quotes PATH as `Debug` does"
			)]
			errors.push(format!("No viable candidates found in PATH {path:?}"));
		} else {
			errors.push("Unable to resolve the PATH".to_owned());
		}
		return Err(Error::new(
			ErrorKind::NotFound,
			format!("Unable to spawn {} because:\n{}", exe.display(), errors.join(".\n")),
		));
	}
	if exe.is_dir() {
		return Err(Error::other(format!(
			"Unable to spawn {} because it is a directory",
			exe.display()
		)));
	}
	if let Err(errno) = access(exe, libc::X_OK) {
		let (kind, why) = if access(exe, libc::F_OK).is_ok() {
			(ErrorKind::PermissionDenied, "it is not executable")
		} else {
			(ErrorKind::NotFound, "it doesn't exist on the filesystem")
		};
		// nix's `Errno` as portable-pty printed it: `ENOENT: No such file or
		// directory`.
		let described = Error::from_raw_os_error(errno).to_string();
		let described = described
			.rsplit_once(" (os error ")
			.map_or(described.as_str(), |(text, _)| text);
		let name = crate::ipc::os_error_code(errno).unwrap_or("UnknownErrno");
		return Err(Error::new(
			kind,
			format!("Unable to spawn {} because {why} ({name}: {described})", exe.display()),
		));
	}
	Ok(exe.to_path_buf())
}

/// `access(2)` of `path` for `mode`: the errno where it is refused (`EINVAL`
/// for a path with a NUL, as nix's `access` gave).
#[cfg(unix)]
fn access(path: &std::path::Path, mode: libc::c_int) -> std::result::Result<(), i32> {
	use std::os::unix::ffi::OsStrExt;

	let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
		return Err(libc::EINVAL);
	};
	// SAFETY: `path` is NUL-terminated.
	if unsafe { libc::access(path.as_ptr(), mode) } == 0 {
		Ok(())
	} else {
		Err(
			std::io::Error::last_os_error()
				.raw_os_error()
				.unwrap_or(libc::EINVAL),
		)
	}
}

/// Wait for the JS pump after the child has exited and the master is dropped.
///
/// `queued` is a clone of the reader sender, used only to see whether the
/// bridge still holds bytes (backpressure vs open slave). It is dropped as
/// soon as the reader has exited so the pump is not left parked on `recv`.
///
/// Cancel/timeout must not pin the promise on a slow callback. A successful
/// finite run must not resolve until accepted output reached `on_chunk`
/// (#7421). After reader EOF, wait for the pump with no idle timeout. A
/// reader parked on a full bridge is backpressure, not a hang. Only a
/// permanently open slave (EOF never arrives, queue empty, no in-flight
/// callback) may skip the unbounded wait. `stop_pump` is invoked on every
/// abandonment path, then this waits up to `POST_CANCEL_DRAIN_TIMEOUT` for
/// the pump task to observe abort so `start()` does not resolve while
/// `call_async` is still in Rust. An already-queued napi callback can still
/// run once; TSFN work lives on the JS thread.
fn await_pty_output_drain(
	pump_done_rx: flume::Receiver<()>,
	reader_thread: std::thread::JoinHandle<()>,
	queued: flume::Sender<ReaderEvent>,
	in_js: &AtomicBool,
	abandon_slow_js: bool,
	stop_pump: impl FnOnce(),
) {
	let mut stop_pump = Some(stop_pump);

	if abandon_slow_js {
		if let Some(stop_pump) = stop_pump.take() {
			stop_pump();
		}
		drop(queued);
		let _ = pump_done_rx.recv_timeout(POST_CANCEL_DRAIN_TIMEOUT);
		if reader_thread.is_finished() {
			let _ = reader_thread.join();
		}
		return;
	}

	loop {
		if reader_thread.is_finished() {
			drop(queued);
			// Unbounded by design (#7421, same as shell.rs `drain_handle.await`).
			let _ = pump_done_rx.recv();
			let _ = reader_thread.join();
			return;
		}

		match pump_done_rx.recv_timeout(STUCK_SLAVE_IDLE) {
			Ok(()) | Err(flume::RecvTimeoutError::Disconnected) => {
				if reader_thread.is_finished() {
					let _ = reader_thread.join();
				}
				return;
			},
			Err(flume::RecvTimeoutError::Timeout) => {
				if reader_thread.is_finished() {
					continue;
				}
				if queued.is_empty() && !in_js.load(Ordering::Acquire) {
					if let Some(stop_pump) = stop_pump.take() {
						stop_pump();
					}
					drop(queued);
					let _ = pump_done_rx.recv_timeout(POST_CANCEL_DRAIN_TIMEOUT);
					return;
				}
			},
		}
	}
}

#[cfg(test)]
mod reader_queue_tests {
	use std::{
		sync::{
			Arc,
			atomic::{AtomicBool, Ordering},
		},
		time::{Duration, Instant},
	};

	use super::{
		BRIDGE_QUEUE_CHUNKS, POST_CANCEL_DRAIN_TIMEOUT, ReaderEvent, STUCK_SLAVE_IDLE,
		await_pty_output_drain,
	};

	#[test]
	fn drain_waits_for_slow_js_after_reader_eof() {
		let (pump_tx, pump_rx) = flume::bounded(1);
		let reader = std::thread::spawn(|| {});
		let (queued, _) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		let in_js = AtomicBool::new(false);
		std::thread::spawn(move || {
			std::thread::sleep(Duration::from_millis(2500));
			let _ = pump_tx.send(());
		});
		let start = Instant::now();
		await_pty_output_drain(pump_rx, reader, queued, &in_js, false, || {});
		assert!(
			start.elapsed() >= Duration::from_millis(2400),
			"must not time out a slow callback after reader EOF",
		);
	}

	#[test]
	fn drain_drops_sender_clone_after_reader_eof_so_pump_unblocks() {
		let (reader_tx, reader_rx) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		let queued = reader_tx.clone();
		drop(reader_tx);
		let (pump_tx, pump_rx) = flume::bounded(1);
		std::thread::spawn(move || {
			let _ = reader_rx.recv();
			let _ = pump_tx.send(());
		});
		let reader = std::thread::spawn(|| {});
		let deadline = Instant::now() + Duration::from_secs(1);
		while !reader.is_finished() && Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(1));
		}
		assert!(reader.is_finished(), "reader fixture must have exited");
		let in_js = AtomicBool::new(false);
		let start = Instant::now();
		await_pty_output_drain(pump_rx, reader, queued, &in_js, false, || {});
		assert!(
			start.elapsed() < STUCK_SLAVE_IDLE,
			"holding the sender clone after EOF parks the pump until idle timeout",
		);
	}

	#[test]
	fn drain_gives_up_only_on_open_slave_idle() {
		let (_pump_tx, pump_rx) = flume::bounded::<()>(1);
		let reader = std::thread::spawn(|| {
			std::thread::park();
		});
		let (queued, _) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		let in_js = AtomicBool::new(false);
		let stopped = AtomicBool::new(false);
		let start = Instant::now();
		await_pty_output_drain(pump_rx, reader, queued, &in_js, false, || {
			stopped.store(true, Ordering::Release);
		});
		let elapsed = start.elapsed();
		assert!(elapsed >= STUCK_SLAVE_IDLE);
		assert!(elapsed < STUCK_SLAVE_IDLE + Duration::from_secs(2));
		assert!(stopped.load(Ordering::Acquire), "open slave must stop the pump");
	}

	#[test]
	fn drain_does_not_treat_queued_backpressure_as_stuck_slave() {
		let (pump_tx, pump_rx) = flume::bounded(1);
		let reader = std::thread::spawn(std::thread::park);
		let (queued, _rx) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		queued
			.send(ReaderEvent::Chunk("x".into()))
			.expect("queue accepts a chunk");
		let in_js = AtomicBool::new(false);
		std::thread::spawn(move || {
			std::thread::sleep(Duration::from_millis(2500));
			let _ = pump_tx.send(());
		});
		let start = Instant::now();
		await_pty_output_drain(pump_rx, reader, queued, &in_js, false, || {});
		assert!(
			start.elapsed() >= Duration::from_millis(2400),
			"queued output is backpressure, not a stuck slave",
		);
	}

	#[test]
	fn drain_does_not_treat_in_flight_callback_as_stuck_slave() {
		let (pump_tx, pump_rx) = flume::bounded(1);
		let reader = std::thread::spawn(std::thread::park);
		let (queued, _) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		let in_js = Arc::new(AtomicBool::new(true));
		let in_js_flag = Arc::clone(&in_js);
		std::thread::spawn(move || {
			std::thread::sleep(Duration::from_millis(2500));
			in_js_flag.store(false, Ordering::Release);
			let _ = pump_tx.send(());
		});
		let start = Instant::now();
		await_pty_output_drain(pump_rx, reader, queued, &in_js, false, || {});
		assert!(
			start.elapsed() >= Duration::from_millis(2400),
			"an in-flight on_chunk is slow JS, not a stuck slave",
		);
	}

	#[test]
	fn drain_cancel_does_not_wait_for_slow_js() {
		let (_pump_tx, pump_rx) = flume::bounded::<()>(1);
		let reader = std::thread::spawn(std::thread::park);
		let (queued, _) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		let in_js = AtomicBool::new(true);
		let stopped = AtomicBool::new(false);
		let start = Instant::now();
		await_pty_output_drain(pump_rx, reader, queued, &in_js, true, || {
			stopped.store(true, Ordering::Release);
		});
		assert!(
			start.elapsed() < Duration::from_secs(2),
			"cancel must not pin the promise on a stalled callback",
		);
		assert!(start.elapsed() >= POST_CANCEL_DRAIN_TIMEOUT);
		assert!(stopped.load(Ordering::Acquire), "cancel must stop the pump");
	}

	#[test]
	fn drain_cancel_returns_once_pump_observes_stop() {
		let (pump_tx, pump_rx) = flume::bounded::<()>(1);
		let reader = std::thread::spawn(std::thread::park);
		let (queued, _) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		let in_js = AtomicBool::new(true);
		let start = Instant::now();
		await_pty_output_drain(pump_rx, reader, queued, &in_js, true, move || {
			drop(pump_tx);
		});
		assert!(
			start.elapsed() < POST_CANCEL_DRAIN_TIMEOUT,
			"after stop disconnects the pump, cancel must not sit out the full drain timeout",
		);
	}
}

#[cfg(all(test, target_os = "linux"))]
mod seal_tests {
	use std::{
		io::Read,
		os::fd::{AsRawFd, FromRawFd, OwnedFd},
	};

	use super::mark_listed;

	/// The descriptor flags of `fd`.
	fn flags(fd: libc::c_int) -> libc::c_int {
		// SAFETY: F_GETFD only reads a descriptor's flags.
		unsafe { libc::fcntl(fd, libc::F_GETFD) }
	}

	/// The fallback for a kernel before 5.11 (no `close_range` flag for it):
	/// a descriptor above stdio without close-on-exec gets it from the
	/// `/proc/self/fd` walk, and the standard three keep their flags.
	///
	/// The walk runs in a forked child, as it does in production: it marks
	/// every descriptor of the process it runs in, and in this test process
	/// that would include descriptors other tests hand to the programs they
	/// start (`tty_writer`'s inheritance control). The child reports the flags
	/// it then holds over a pipe.
	#[test]
	fn mark_listed_marks_descriptors_above_stdio_only() {
		// SAFETY: opens a new descriptor without O_CLOEXEC, owned below.
		let raw = unsafe { libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY) };
		assert!(raw > 2, "open /dev/null: {}", std::io::Error::last_os_error());
		// SAFETY: `raw` is a new descriptor nothing else owns.
		let held = unsafe { OwnedFd::from_raw_fd(raw) };
		assert_eq!(flags(raw) & libc::FD_CLOEXEC, 0, "opened without close-on-exec");
		let stdio = [0, 1, 2].map(flags);
		let mut ends = [0; 2];
		// SAFETY: pipe2 fills `ends` with two new close-on-exec descriptors.
		assert_eq!(unsafe { libc::pipe2(ends.as_mut_ptr(), libc::O_CLOEXEC) }, 0, "pipe2");
		// SAFETY: two new descriptors nothing else owns.
		let (report, sender) =
			unsafe { (OwnedFd::from_raw_fd(ends[0]), OwnedFd::from_raw_fd(ends[1])) };
		// SAFETY: the child makes only async-signal-safe calls (the walk's,
		// `fcntl`, `write`) and leaves through `_exit`, running no destructor.
		let pid = unsafe { libc::fork() };
		assert!(pid >= 0, "fork: {}", std::io::Error::last_os_error());
		if pid == 0 {
			// SAFETY: as above, in the forked child.
			unsafe {
				mark_listed();
				let states = [flags(raw), flags(0), flags(1), flags(2)];
				let size = size_of_val(&states);
				let sent = libc::write(sender.as_raw_fd(), states.as_ptr().cast(), size);
				libc::_exit(libc::c_int::from(usize::try_from(sent) != Ok(size)));
			}
		}
		drop(sender);
		let mut bytes = Vec::new();
		std::fs::File::from(report)
			.read_to_end(&mut bytes)
			.expect("the child's report");
		let mut status = 0;
		// SAFETY: waits for the child this test forked.
		assert_eq!(unsafe { libc::waitpid(pid, &raw mut status, 0) }, pid, "waitpid");
		assert!(
			libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0,
			"child status {status:#x}"
		);
		let (chunks, rest) = bytes.as_chunks::<{ size_of::<libc::c_int>() }>();
		let states: Vec<libc::c_int> = chunks
			.iter()
			.map(|chunk| libc::c_int::from_ne_bytes(*chunk))
			.collect();
		assert!(states.len() == 4 && rest.is_empty(), "the child reported {} bytes", bytes.len());
		assert_eq!(states[0] & libc::FD_CLOEXEC, libc::FD_CLOEXEC, "the walk left it inheritable");
		assert_eq!(states[1..], stdio, "stdio's flags changed");
		// This process's own copy is untouched: the walk ran in the child only.
		assert_eq!(flags(held.as_raw_fd()) & libc::FD_CLOEXEC, 0, "this process's copy was marked");
	}
}

#[cfg(all(test, target_os = "linux"))]
mod zombie_repro_tests {
	//! Reproduces the leaked-zombie race fixed above: a PTY session cancelled
	//! (timed out) shortly after spawn used to abandon its child unreaped, and
	//! `std::process::Child` never waits on `Drop`, so the process stuck around
	//! as a permanent zombie.
	//!
	//! `#[ignore]`d: it saturates every core to provoke the scheduler races, so
	//! it must run alone. `cargo nextest run --run-ignored ignored-only
	//! --test-threads=1 -E 'test(zombie_repro_tests)'`

	use std::{
		collections::HashSet,
		sync::{
			Arc,
			atomic::{AtomicBool, Ordering},
		},
		thread,
	};

	use super::*;

	const STORM_CHILD_COMM: &str = "sleep";

	/// Zombie PIDs parented to this test process and spawned as
	/// `STORM_CHILD_COMM`. The comm filter keeps a sibling test's
	/// exited-before-wait child from counting as a leak here.
	fn zombie_child_pids() -> HashSet<u32> {
		let my_pid = std::process::id();
		let mut pids = HashSet::new();
		let Ok(entries) = std::fs::read_dir("/proc") else {
			return pids;
		};
		for entry in entries.flatten() {
			let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
				continue;
			};
			let Ok(pid) = name.parse::<u32>() else {
				continue;
			};
			let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
				continue;
			};
			// `/proc/[pid]/stat` is `pid (comm) state ppid ...`; comm can itself
			// contain spaces and parens, so bound it by the first `(` and last
			// `)`.
			let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else {
				continue;
			};
			if stat.get(open + 1..close) != Some(STORM_CHILD_COMM) {
				continue;
			}
			let fields: Vec<&str> = stat[close + 1..].split_whitespace().collect();
			let (Some(state), Some(ppid)) = (fields.first(), fields.get(1)) else {
				continue;
			};
			if *state == "Z" && ppid.parse::<u32>() == Ok(my_pid) {
				pids.insert(pid);
			}
		}
		pids
	}

	struct StormOutcome {
		leaked:  usize,
		spawned: usize,
	}

	/// Run `iterations` PTY sessions cancelled ~1ms after spawn while every core
	/// is kept contended.
	fn run_cancel_storm(iterations: usize) -> StormOutcome {
		let before = zombie_child_pids();
		// `run_pty_sync` spawns its pump and cancel forwarder on the ambient
		// Tokio runtime (in production, the napi one it runs under).
		let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
		let _runtime = runtime.enter();

		let stop = Arc::new(AtomicBool::new(false));
		let busy: Vec<_> = (0..thread::available_parallelism().map_or(8, |n| n.get()))
			.map(|_| {
				let stop = Arc::clone(&stop);
				thread::spawn(move || {
					while !stop.load(Ordering::Relaxed) {
						std::hint::spin_loop();
					}
				})
			})
			.collect();

		let mut spawned = 0;
		for _ in 0..iterations {
			let (tx, rx) = flume::unbounded();
			let ct = task::CancelToken::new(Some(1), None);
			let config = PtyRunConfig {
				command: PtyCommand::Argv {
					application: STORM_CHILD_COMM.to_string(),
					args:        vec!["5".to_string()],
				},
				cwd:     None,
				env:     None,
				cols:    80,
				rows:    24,
			};
			// Pre-spawn heartbeats bail with `Err`, so `Ok` means this iteration
			// reached the post-spawn cancellation path.
			if run_pty_sync(config, None, None, tx, rx, ct).is_ok() {
				spawned += 1;
			}
		}

		stop.store(true, Ordering::Relaxed);
		for handle in busy {
			let _ = handle.join();
		}
		// Let a slow reap land so only truly abandoned processes are counted.
		thread::sleep(Duration::from_millis(200));
		let leaked = zombie_child_pids().difference(&before).count();
		StormOutcome { leaked, spawned }
	}

	#[test]
	#[ignore = "saturates every core to provoke scheduler races; run it alone"]
	fn cancelled_pty_sessions_do_not_leak_zombies() {
		const ITERATIONS: usize = 60;
		let StormOutcome { leaked, spawned } = run_cancel_storm(ITERATIONS);
		assert_eq!(leaked, 0, "cancelled PTY sessions leaked {leaked} zombie process(es)");
		// Checked second so a real leak reports as one: a clean run only proves
		// something if children were actually spawned to begin with.
		assert!(
			spawned >= ITERATIONS / 3,
			"only {spawned}/{ITERATIONS} iterations reached the post-spawn cancellation path; the \
			 storm is not exercising the reap"
		);
	}
}
