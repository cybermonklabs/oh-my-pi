//! PTY-backed interactive command execution exported via N-API.
//!
//! # Overview
//! Provides a stateful PTY session that supports streaming output and stdin
//! passthrough while a command is running.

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
use portable_pty::{ExitStatus, PtySize, native_pty_system};
use tokio_util::sync::CancellationToken;

use crate::{
	js::into_string,
	ps,
	shell::{BRIDGE_QUEUE_CHUNKS, BridgeItem, FORWARD_STALL_TIMEOUT, PumpEnd, pump_chunks},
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
	pub exit_code:          Option<i32>,
	/// Whether command was cancelled by signal/user kill.
	pub cancelled:          bool,
	/// Whether command timed out.
	pub timed_out:          bool,
	/// Set when the run stopped waiting for the child's exit (past the kill
	/// grace and the exit wait): the child was signalled, but its end is not
	/// confirmed.
	pub stop_unconfirmed:   Option<bool>,
	/// When the child may hold a descriptor of this process open (it could
	/// not be shown to have marked every one close-on-exec): the warning
	/// naming the limit. omp's log file gets it too.
	pub descriptor_warning: Option<String>,
	/// True when output the command wrote did not all reach `on_chunk`: the
	/// bridge to it gave up on a callback that did not return, or was stopped
	/// after a cancel or timeout with output still in it. Absent otherwise.
	pub output_dropped:     Option<bool>,
}

#[derive(Clone)]
enum PtyCommand {
	Shell { command: String, shell: Option<String> },
	Argv { application: String, args: Vec<String> },
}

impl PtyCommand {
	/// The program and its arguments: a shell command runs as
	/// `<shell> -lc <command>`, with `/c` for cmd and `-Command` for
	/// PowerShell.
	fn argv(&self) -> Vec<String> {
		match self {
			Self::Shell { command, shell } => {
				let shell = shell.as_deref().unwrap_or("sh");
				let lower = shell.to_lowercase();
				let flag = if lower.ends_with("cmd.exe") || lower.ends_with("cmd") {
					"/c"
				} else if lower.contains("powershell") || lower.contains("pwsh") {
					"-Command"
				} else {
					"-lc"
				};
				vec![shell.to_owned(), flag.to_owned(), command.clone()]
			},
			Self::Argv { application, args } => std::iter::once(application.clone())
				.chain(args.iter().cloned())
				.collect(),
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

/// The Unix spawn of a PTY child.
///
/// portable-pty's `SlavePty::spawn_command` closes every descriptor above 2
/// in its `pre_exec`, the close-on-exec pipe std reports a failed `exec` on
/// among them. std's child then cannot write the error and aborts on its own
/// assertion (`fatal runtime error: assertion failed:
/// output.write(&bytes).is_ok(), aborting`), so a failed `exec` (a script
/// whose `#!` interpreter is not installed) came back as a child that died of
/// `SIGABRT`: the host's own crash handler, which the fork inherits, wrote
/// its crash report into the terminal ("Bun has crashed"), and the kernel
/// dumped the fork's core, the host's whole address space. Where
/// `kernel.core_pattern` names a pipe (systemd-coredump on Ubuntu 24.04 and
/// most Linux distributions) the kernel ignores `RLIMIT_CORE`, and writing
/// that core took longer than the run's whole deadline: in the sami-checks
/// `ts-ca` row the child sat in `anon_pipe_write` until the 10 s timeout.
///
/// `unix_spawn::spawn` starts the child portable-pty starts (the program
/// resolved as `CommandBuilder::as_command` resolves it, the same environment,
/// working directory, signal dispositions and mask, a new session with the PTY
/// as its controlling terminal), but it marks the inherited descriptors
/// close-on-exec instead of closing them. std's pipe then stays open until
/// the `exec`: a failed `exec` is a spawn error that carries the OS error,
/// and its child exits at once, with no core.
/// Where the child can list no descriptor (no `close_range`, no descriptor
/// directory), it marks each number below the hard `RLIMIT_NOFILE`: a
/// descriptor at or above a hard limit lowered after it was opened stays open
/// in the program. The child reports which way it marked; unless this
/// process reads that the child reached every descriptor, it warns, naming the
/// limit: in the PTY result (`descriptor_warning`) and in omp's log file for
/// each such spawn, and on its stderr once per process, and again for a later
/// spawn under a lower hard limit than every warning written names. A PTY call
/// only queues the stderr warning; one thread writes it (see
/// `unix_spawn::warning`), so the warning may wait there for a reader while
/// no PTY call does. A tool command (`tool_nice`, Linux) sets its nice value
/// to [`pi_builtins::TOOL_NICE`] in the same hook, before the `exec`, as
/// `pi-shell`'s children do: the program runs at 19 from its first
/// instruction, before a shell's rc files, and no thread of this process
/// changes its own value.
#[cfg(unix)]
mod unix_spawn {
	use std::{
		collections::{BTreeMap, HashMap},
		ffi::{CStr, CString, OsStr, OsString},
		fs::{File, OpenOptions},
		io::{self, Read},
		os::{
			fd::{AsRawFd, FromRawFd},
			unix::{
				ffi::{OsStrExt, OsStringExt},
				fs::OpenOptionsExt,
				process::CommandExt,
			},
		},
		path::{Component, Path, PathBuf},
		process::{Child, Command, Stdio},
	};

	use anyhow::{Context, bail};
	use portable_pty::MasterPty;

	/// Run `argv` on the terminal `master` belongs to, in `cwd` (the home
	/// directory when it is not a directory), with this process's
	/// environment less the repository-location variables, then `env`; at
	/// the nice value of tool processes when `tool_nice` (Linux).
	pub(super) fn spawn(
		master: &dyn MasterPty,
		argv: &[String],
		cwd: Option<&str>,
		env: Option<&HashMap<String, String>>,
		tool_nice: bool,
	) -> anyhow::Result<(Child, Option<String>)> {
		let (program, args) = argv.split_first().context("no program to run")?;
		let env = child_env(env);
		let home = home_dir(&env);
		let dir = cwd
			.map(Path::new)
			.filter(|dir| dir.is_dir())
			.unwrap_or(home.as_path());
		let resolved = search_path(OsStr::new(program), dir, env.get(OsStr::new("PATH")))?;
		let slave = open_slave(master)?;
		let ceiling = descriptor_ceiling();
		let mut cmd = Command::new(resolved);
		cmd.arg0(program)
			.args(args)
			.current_dir(dir)
			.env_clear()
			.envs(&env)
			.stdin(Stdio::from(slave.try_clone()?))
			.stdout(Stdio::from(slave.try_clone()?))
			.stderr(Stdio::from(slave));
		// The child writes one byte here naming the way it marked. Both ends
		// are close-on-exec, so the program never holds either.
		let (report_read, report_write) = io::pipe()?;
		set_nonblocking(&report_read)?;
		let report = report_write.as_raw_fd();
		// SAFETY: the hook runs in the forked child before `exec`, on values
		// computed before the fork, and calls only async-signal-safe functions
		// that allocate nothing, but for `opendir` on macOS (see
		// `mark_listed`).
		unsafe {
			cmd.pre_exec(move || prepare_child(ceiling, report, tool_nice));
		}
		// `cmd` holds the parent's copies of the slave until it is dropped at
		// return, so the reader sees the terminal close once the child exits.
		let spawned = cmd.spawn();
		// The child wrote before its `exec`, and `spawn` returns only after the
		// `exec` (or the child's report of its error), so the byte is already
		// in the pipe when there is one: the read never waits.
		drop(report_write);
		let child = spawned?;
		let warning = warning::after_spawn(unreached(&report_read).map(|cause| (ceiling, cause)));
		Ok((child, warning))
	}

	/// The child's report bytes: it marked every descriptor by `close_range`
	/// or by listing them, or it counted to the hard limit.
	const REPORT_RANGE: u8 = b'r';
	const REPORT_LISTED: u8 = b'l';
	const REPORT_COUNTED: u8 = b'c';

	/// Why this process cannot tell that a child marked every descriptor it
	/// holds.
	enum Unreached {
		/// The child counted to the hard limit.
		Counted,
		/// The child sent no report (its write failed).
		NoReport,
		/// This process could not read the report.
		Unread(io::Error),
	}

	/// `None` when the child reported that it marked every descriptor it
	/// holds; else why that is not known.
	fn unreached(report: &io::PipeReader) -> Option<Unreached> {
		let mut byte = [0; 1];
		loop {
			match (&*report).read(&mut byte) {
				Ok(1) if matches!(byte[0], REPORT_RANGE | REPORT_LISTED) => return None,
				Ok(1) if byte[0] == REPORT_COUNTED => return Some(Unreached::Counted),
				Ok(_) => return Some(Unreached::NoReport),
				Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
				Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
					return Some(Unreached::NoReport);
				},
				Err(err) => return Some(Unreached::Unread(err)),
			}
		}
	}

	/// `pipe` reads without waiting: `WouldBlock` when it holds nothing.
	fn set_nonblocking(pipe: &io::PipeReader) -> io::Result<()> {
		let fd = pipe.as_raw_fd();
		// SAFETY: fcntl on a descriptor `pipe` owns, with scalar arguments.
		let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
		// SAFETY: as above.
		if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
			return Err(io::Error::last_os_error());
		}
		Ok(())
	}

	/// The descriptor warning. Each spawn that may have left a descriptor
	/// open gets it in its PTY result and in omp's log file; this process's
	/// stderr gets it once per process, and again under a lower hard limit.
	/// A spawn only queues the stderr warning, under a short lock; one thread
	/// writes it and alone waits for stderr to take it, with the lock
	/// released.
	mod warning {
		use std::{
			fs::OpenOptions,
			io::Write as _,
			sync::{Condvar, Mutex, MutexGuard, PoisonError},
			thread,
			time::{SystemTime, UNIX_EPOCH},
		};

		use super::Unreached;

		struct State {
			/// The lowest hard limit a whole written warning named;
			/// `c_int::MAX` until one is.
			warned:    libc::c_int,
			/// The lowest hard limit due to be named, with the warning's
			/// opening, until the writer takes it.
			pending:   Option<(libc::c_int, String)>,
			/// The limit of the warning the writer is writing.
			writing:   Option<libc::c_int>,
			/// A warning whose write failed: its limit, its bytes, and how
			/// many of them are written.
			failed:    Option<(libc::c_int, Vec<u8>, usize)>,
			/// Whether a spawn asked the writer to write what is due.
			requested: bool,
			/// Whether the writer thread runs.
			writer:    bool,
		}

		static STATE: Mutex<State> = Mutex::new(State {
			warned:    libc::c_int::MAX,
			pending:   None,
			writing:   None,
			failed:    None,
			requested: false,
			writer:    false,
		});
		static WAKE: Condvar = Condvar::new();

		fn lock() -> MutexGuard<'static, State> {
			STATE.lock().unwrap_or_else(PoisonError::into_inner)
		}

		/// After each spawn that started its program. When `fallback` names a
		/// limit the child may have left a descriptor at or above, log the
		/// warning and return it for the PTY result. Then queue what stderr is
		/// due (a failed write is tried again) and wake the writer. Never
		/// waits for stderr.
		pub(super) fn after_spawn(fallback: Option<(libc::c_int, Unreached)>) -> Option<String> {
			let noted = fallback.map(|(ceiling, cause)| {
				let opening = opening(&cause);
				let warning = format!("pi-natives: warning: {}", sentence(&opening, ceiling));
				log(&warning);
				(ceiling, opening, warning)
			});
			let mut state = lock();
			if let Some((ceiling, opening, _)) = &noted {
				state.note(*ceiling, opening);
			}
			if state.pending.is_some() || state.failed.is_some() {
				state.requested = true;
				if !state.writer {
					state.writer = thread::Builder::new()
						.name("pi-natives-warning".into())
						.spawn(write_queued)
						.is_ok();
				}
				WAKE.notify_one();
			}
			drop(state);
			noted.map(|(_, _, warning)| warning)
		}

		/// The writer thread: write each queued warning to descriptor 2,
		/// for as long as stderr takes, with the lock released. After a
		/// failed write it waits for the next spawn to ask again.
		fn write_queued() {
			let mut state = lock();
			loop {
				if !state.requested || (state.pending.is_none() && state.failed.is_none()) {
					state = WAKE.wait(state).unwrap_or_else(PoisonError::into_inner);
					continue;
				}
				let (ceiling, text, mut written) = if let Some(failed) = state.failed.take() {
					failed
				} else if let Some((ceiling, opening)) = state.pending.take() {
					if ceiling >= state.warned {
						continue;
					}
					(ceiling, stderr_line(&opening, ceiling).into_bytes(), 0)
				} else {
					continue;
				};
				state.writing = Some(ceiling);
				drop(state);
				let whole = write_all(&text, &mut written);
				state = lock();
				state.writing = None;
				if whole {
					state.warned = state.warned.min(ceiling);
				} else {
					state.failed = Some((ceiling, text, written));
					state.requested = false;
				}
			}
		}

		impl State {
			/// A child may have left a descriptor at or above `ceiling` open:
			/// a stderr warning is due unless one written, being written,
			/// failed or due names `ceiling` or a lower limit.
			fn note(&mut self, ceiling: libc::c_int, opening: &str) {
				let named = [
					self.writing,
					self.failed.as_ref().map(|f| f.0),
					self.pending.as_ref().map(|p| p.0),
				]
				.into_iter()
				.flatten()
				.fold(self.warned, libc::c_int::min);
				if ceiling < named {
					self.pending = Some((ceiling, opening.to_owned()));
				}
			}
		}

		/// How the warning opens, naming why the descriptors may be open.
		fn opening(cause: &Unreached) -> String {
			match cause {
				Unreached::Counted => "a PTY child could not list its open descriptors (no \
				                       close_range, no descriptor directory), so before the program \
				                       started it closed only those"
					.into(),
				Unreached::NoReport => "a PTY child sent no report of how it closed its inherited \
				                        descriptors, so before the program started it may have closed \
				                        only those"
					.into(),
				Unreached::Unread(err) => format!(
					"this process could not read a PTY child's report of how it closed its inherited \
					 descriptors ({err}), so before the program started the child may have closed only \
					 those"
				),
			}
		}

		/// The warning's body: `opening` and the limit.
		fn sentence(opening: &str, ceiling: libc::c_int) -> String {
			format!(
				"{opening} below the hard RLIMIT_NOFILE, {ceiling}; any descriptor this process holds \
				 at or above {ceiling} without close-on-exec may stay open in the program."
			)
		}

		/// The stderr line.
		fn stderr_line(opening: &str, ceiling: libc::c_int) -> String {
			format!(
				"pi-natives: warning: {} This warning is shown once per process, and again for a \
				 later spawn under a lower hard limit.\n",
				sentence(opening, ceiling)
			)
		}

		/// Write `text[*written..]` to descriptor 2, for as long as it takes:
		/// whether the whole of it is written.
		fn write_all(text: &[u8], written: &mut usize) -> bool {
			while *written < text.len() {
				let rest = &text[*written..];
				// SAFETY: write reads `rest.len()` bytes of a live slice.
				let wrote =
					unsafe { libc::write(libc::STDERR_FILENO, rest.as_ptr().cast(), rest.len()) };
				match usize::try_from(wrote) {
					Ok(0) => return false,
					Ok(took) => *written += took,
					Err(_)
						if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted => {},
					Err(_) => return false,
				}
			}
			true
		}

		/// Append `warning` to this process's omp log file as the JS logger
		/// writes its records: one JSON line in `omp.<local day>.<pid>.log`
		/// in the logs directory. A file that cannot be written is skipped.
		fn log(warning: &str) {
			let Some(dir) = crate::crash_handler::logs_dir() else {
				return;
			};
			let now = SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.unwrap_or_default();
			let secs = libc::time_t::try_from(now.as_secs()).unwrap_or(0);
			// SAFETY: an all-zero tm is a valid value for localtime_r and
			// gmtime_r to fill.
			let (mut local, mut utc): (libc::tm, libc::tm) =
				unsafe { (std::mem::zeroed(), std::mem::zeroed()) };
			// SAFETY: each reads one live time_t and fills one live tm.
			unsafe {
				libc::localtime_r(&raw const secs, &raw mut local);
				libc::gmtime_r(&raw const secs, &raw mut utc);
			}
			let day =
				format!("{:04}-{:02}-{:02}", local.tm_year + 1900, local.tm_mon + 1, local.tm_mday);
			let timestamp = format!(
				"{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
				utc.tm_year + 1900,
				utc.tm_mon + 1,
				utc.tm_mday,
				utc.tm_hour,
				utc.tm_min,
				utc.tm_sec,
				now.subsec_millis()
			);
			let pid = std::process::id();
			let record = format!(
				"{{\"timestamp\":\"{timestamp}\",\"level\":\"warn\",\"pid\":{pid},\"message\":{}}}\n",
				json_string(warning)
			);
			let _ = std::fs::create_dir_all(&dir);
			if let Ok(mut file) = OpenOptions::new()
				.create(true)
				.append(true)
				.open(dir.join(format!("omp.{day}.{pid}.log")))
			{
				let _ = file.write_all(record.as_bytes());
			}
		}

		/// `text` as a JSON string.
		fn json_string(text: &str) -> String {
			use std::fmt::Write as _;

			let mut out = String::with_capacity(text.len() + 2);
			out.push('"');
			for c in text.chars() {
				match c {
					'"' => out.push_str("\\\""),
					'\\' => out.push_str("\\\\"),
					c if u32::from(c) < 0x20 => {
						let _ = write!(out, "\\u{:04x}", u32::from(c));
					},
					c => out.push(c),
				}
			}
			out.push('"');
			out
		}
	}

	/// This process's environment, `SHELL` from the password database when
	/// it has none, less the repository-location variables (the terminal's
	/// `git` finds the repository from the working directory), then `extra`,
	/// which wins.
	fn child_env(extra: Option<&HashMap<String, String>>) -> BTreeMap<OsString, OsString> {
		let mut env: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
		if !env.contains_key(OsStr::new("SHELL")) {
			env.insert("SHELL".into(), passwd_shell());
		}
		for name in pi_shell::shell::GIT_REPO_LOCATION_ENV_VARS {
			env.remove(OsStr::new(name));
		}
		for (key, value) in extra.into_iter().flatten() {
			env.insert(key.into(), value.into());
		}
		env
	}

	/// `HOME` of the child's environment, else the password database's home
	/// directory, else `/`.
	fn home_dir(env: &BTreeMap<OsString, OsString>) -> PathBuf {
		if let Some(home) = env.get(OsStr::new("HOME")) {
			return PathBuf::from(home);
		}
		passwd_field(|entry| entry.pw_dir).map_or_else(|| PathBuf::from("/"), PathBuf::from)
	}

	/// The password database's shell when it is executable, else `/bin/sh`.
	fn passwd_shell() -> OsString {
		passwd_field(|entry| entry.pw_shell)
			.filter(|shell| access(Path::new(shell), libc::X_OK).is_ok())
			.unwrap_or_else(|| "/bin/sh".into())
	}

	/// A string field of this user's password database entry.
	fn passwd_field(field: impl Fn(&libc::passwd) -> *mut libc::c_char) -> Option<OsString> {
		let mut buf = vec![0 as libc::c_char; 16 * 1024];
		// SAFETY: an all-zero passwd is a valid value for getpwuid_r to fill.
		let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
		let mut found: *mut libc::passwd = std::ptr::null_mut();
		// SAFETY: getpwuid_r fills `entry` with pointers into `buf`, which
		// outlives every read below, and sets `found` to `entry` or null.
		let status = unsafe {
			libc::getpwuid_r(
				libc::getuid(),
				&raw mut entry,
				buf.as_mut_ptr(),
				buf.len(),
				&raw mut found,
			)
		};
		if status != 0 || found.is_null() {
			return None;
		}
		let value = field(&entry);
		if value.is_null() {
			return None;
		}
		// SAFETY: a non-null field of a filled entry is a NUL-terminated
		// string in `buf`.
		let bytes = unsafe { CStr::from_ptr(value) }.to_bytes().to_vec();
		Some(OsString::from_vec(bytes))
	}

	/// `access(2)` of `path` for `mode`.
	fn access(path: &Path, mode: libc::c_int) -> io::Result<()> {
		let path = CString::new(path.as_os_str().as_bytes())?;
		// SAFETY: `path` is a NUL-terminated string.
		if unsafe { libc::access(path.as_ptr(), mode) } == 0 {
			Ok(())
		} else {
			Err(io::Error::last_os_error())
		}
	}

	/// The file `exe` names, as portable-pty's `CommandBuilder` finds it: a
	/// name with no directory is looked up in the child's `PATH`, each entry
	/// taken from `cwd`; a name that starts with `.` or `..` is taken from
	/// `cwd` alone; and the file must be executable and not a directory.
	fn search_path(exe: &OsStr, cwd: &Path, path: Option<&OsString>) -> anyhow::Result<PathBuf> {
		let exe_path = Path::new(exe);
		if exe_path.is_relative() {
			if matches!(exe_path.components().next(), Some(Component::CurDir | Component::ParentDir)) {
				let abs_path = cwd.join(exe_path);
				if abs_path.is_dir() {
					bail!("Unable to spawn {} because it is a directory", abs_path.display());
				} else if access(&abs_path, libc::X_OK).is_ok() {
					return Ok(abs_path);
				} else if access(&abs_path, libc::F_OK).is_ok() {
					bail!("Unable to spawn {} because it is not executable", abs_path.display());
				}
				bail!("Unable to spawn {} because it does not exist", abs_path.display());
			}
			let mut errors = vec![];
			if let Some(path) = path {
				for entry in std::env::split_paths(path) {
					let candidate = cwd.join(&entry).join(exe_path);
					if candidate.is_dir() {
						errors.push(format!("{} exists but is a directory", candidate.display()));
					} else if access(&candidate, libc::X_OK).is_ok() {
						return Ok(candidate);
					} else if access(&candidate, libc::F_OK).is_ok() {
						errors.push(format!("{} exists but is not executable", candidate.display()));
					}
				}
				errors.push(format!("No viable candidates found in PATH {}", path.display()));
			} else {
				errors.push("Unable to resolve the PATH".to_owned());
			}
			bail!("Unable to spawn {} because:\n{}", exe_path.display(), errors.join(".\n"));
		}
		if exe_path.is_dir() {
			bail!("Unable to spawn {} because it is a directory", exe_path.display());
		}
		if let Err(err) = access(exe_path, libc::X_OK) {
			if access(exe_path, libc::F_OK).is_ok() {
				bail!("Unable to spawn {} because it is not executable ({err})", exe_path.display());
			}
			bail!(
				"Unable to spawn {} because it doesn't exist on the filesystem ({err})",
				exe_path.display()
			);
		}
		Ok(exe_path.to_path_buf())
	}

	/// The terminal `master` belongs to, opened again without becoming this
	/// process's controlling terminal and close-on-exec; the child gets it as
	/// 0, 1 and 2. On Linux it is opened from the master itself
	/// (`TIOCGPTPEER`, Linux 4.13 and later), which needs no `/dev/pts` name
	/// this process can reach, as portable-pty's own spawn needed none;
	/// elsewhere, or where that request is refused, it is opened by its name.
	fn open_slave(master: &dyn MasterPty) -> anyhow::Result<File> {
		#[cfg(target_os = "linux")]
		if let Some(fd) = master.as_raw_fd() {
			let flags = libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC;
			// SAFETY: TIOCGPTPEER takes the open flags as its argument and
			// returns a new descriptor, or -1 when the request is refused.
			let peer = unsafe { libc::ioctl(fd, libc::TIOCGPTPEER, flags) };
			if peer >= 0 {
				// SAFETY: `peer` is a new descriptor that nothing else owns.
				return Ok(unsafe { File::from_raw_fd(peer) });
			}
		}
		let name = master
			.tty_name()
			.context("the PTY has no terminal name to open")?;
		OpenOptions::new()
			.read(true)
			.write(true)
			.custom_flags(libc::O_NOCTTY)
			.open(&name)
			.with_context(|| format!("Unable to open the PTY {}", name.display()))
	}

	/// The number the last fallback of `mark_inherited_close_on_exec` counts
	/// up to: this process's hard `RLIMIT_NOFILE`, at most 2^20 (an
	/// unlimited limit). A lowered limit leaves open the descriptors above
	/// it, so the fallbacks before this one list the open descriptors; one
	/// at or above a hard limit lowered after it was opened is not reached by
	/// this one, which the child reports (`warning`).
	fn descriptor_ceiling() -> libc::c_int {
		let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
		// SAFETY: getrlimit writes the struct it is given.
		let hard = if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) } == 0 {
			limit.rlim_max.max(limit.rlim_cur)
		} else {
			1 << 20
		};
		libc::c_int::try_from(hard.min(1 << 20)).unwrap_or(1 << 20)
	}

	/// In the forked child: the nice value of tool processes when
	/// `tool_nice` (Linux), the signal dispositions portable-pty resets back
	/// to their defaults, an empty signal mask, a new session with the PTY
	/// (descriptor 0) as its controlling terminal, and every descriptor
	/// above 2 close-on-exec.
	fn prepare_child(ceiling: libc::c_int, report: libc::c_int, tool_nice: bool) -> io::Result<()> {
		#[cfg(target_os = "linux")]
		if tool_nice {
			// SAFETY: in the forked child before its `exec`, where the function
			// may run; one raw system call that leaves `errno` as it was.
			unsafe { pi_builtins::lower_tool_priority() };
		}
		#[cfg(not(target_os = "linux"))]
		let _ = tool_nice;
		// SAFETY: signal, sigemptyset, sigprocmask, setsid and ioctl are
		// async-signal-safe; the set is initialized by sigemptyset.
		unsafe {
			for signal in
				[libc::SIGCHLD, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT, libc::SIGTERM, libc::SIGALRM]
			{
				libc::signal(signal, libc::SIG_DFL);
			}
			let mut empty: libc::sigset_t = std::mem::zeroed();
			libc::sigemptyset(&raw mut empty);
			libc::sigprocmask(libc::SIG_SETMASK, &raw const empty, std::ptr::null_mut());
			if libc::setsid() == -1 {
				return Err(io::Error::last_os_error());
			}
			// The ioctl request's integer type differs between platforms.
			let tiocsctty = libc::TIOCSCTTY as _;
			if libc::ioctl(0, tiocsctty, 0) == -1 {
				return Err(io::Error::last_os_error());
			}
		}
		mark_inherited_close_on_exec(ceiling, report)
	}

	/// Every descriptor from 3 up close-on-exec, whatever its number, so none
	/// this process holds without the flag reaches the program, while std's
	/// pipe still reports a failed `exec`. The first way that works: one
	/// `close_range` (Linux 5.11 and later); each descriptor the process's
	/// descriptor directory lists (`/proc/self/fd` on Linux, `/dev/fd` on
	/// macOS); each number below `ceiling`. One byte to `report` names the
	/// way that marked them; the parent warns that a descriptor at or above
	/// `ceiling` may stay open unless it reads the first two. A descriptor
	/// that is open but cannot be marked fails the spawn with that error.
	fn mark_inherited_close_on_exec(ceiling: libc::c_int, report: libc::c_int) -> io::Result<()> {
		let way = if close_range_cloexec() {
			REPORT_RANGE
		} else if let Some(marked) = mark_listed() {
			marked?;
			REPORT_LISTED
		} else {
			(3..ceiling).try_for_each(mark_close_on_exec)?;
			REPORT_COUNTED
		};
		// SAFETY: write is async-signal-safe and reads one byte of a local. A
		// write that fails leaves the parent without a report, which it warns
		// of.
		unsafe { libc::write(report, (&raw const way).cast(), 1) };
		Ok(())
	}

	/// `fd` close-on-exec; nothing when it is not open.
	fn mark_close_on_exec(fd: libc::c_int) -> io::Result<()> {
		// SAFETY: fcntl takes scalars; on a number that is not open it fails
		// with EBADF.
		let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
		if flags == -1 {
			let err = io::Error::last_os_error();
			return if err.raw_os_error() == Some(libc::EBADF) {
				Ok(())
			} else {
				Err(err)
			};
		}
		if flags & libc::FD_CLOEXEC != 0 {
			return Ok(());
		}
		// SAFETY: as above, on a descriptor that is open.
		if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } == -1 {
			return Err(io::Error::last_os_error());
		}
		Ok(())
	}

	/// The descriptor a directory entry's name spells, `None` for any other
	/// name (`.`, `..`).
	fn descriptor_named(name: &[u8]) -> Option<libc::c_int> {
		if name.is_empty() {
			return None;
		}
		name.iter().try_fold(0 as libc::c_int, |fd, &digit| {
			if digit.is_ascii_digit() {
				fd.checked_mul(10)?
					.checked_add(libc::c_int::from(digit - b'0'))
			} else {
				None
			}
		})
	}

	/// Each descriptor from 3 up that `/proc/self/fd` lists close-on-exec,
	/// read with `getdents64` into a buffer on the stack (no allocation in
	/// the forked child); `None` when the directory cannot be read, and the
	/// next way runs.
	#[cfg(target_os = "linux")]
	fn mark_listed() -> Option<io::Result<()>> {
		let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC;
		// SAFETY: open takes a NUL-terminated path and scalars.
		let dir = unsafe { libc::open(c"/proc/self/fd".as_ptr(), flags) };
		if dir == -1 {
			return None;
		}
		let marked = mark_entries(dir);
		// SAFETY: `dir` is this function's own descriptor.
		unsafe { libc::close(dir) };
		marked
	}

	/// The entries of the open descriptor directory `dir`, as `mark_listed`.
	#[cfg(target_os = "linux")]
	fn mark_entries(dir: libc::c_int) -> Option<io::Result<()>> {
		// An entry: d_ino (8 bytes), d_off (8), d_reclen (2), d_type (1), then
		// the NUL-terminated name.
		const NAME_AT: usize = 19;
		let mut buf = [0_u8; 4096];
		loop {
			// SAFETY: getdents64 writes at most `buf.len()` bytes into `buf`.
			let read =
				unsafe { libc::syscall(libc::SYS_getdents64, dir, buf.as_mut_ptr(), buf.len()) };
			let Ok(read) = usize::try_from(read) else {
				return None;
			};
			if read == 0 {
				return Some(Ok(()));
			}
			let mut at = 0;
			while at + NAME_AT <= read {
				let len = usize::from(u16::from_ne_bytes([buf[at + 16], buf[at + 17]]));
				if len < NAME_AT || at + len > read {
					return None;
				}
				let name = &buf[at + NAME_AT..at + len];
				let name = name.split(|&byte| byte == 0).next().unwrap_or(name);
				if let Some(fd) = descriptor_named(name).filter(|&fd| fd > 2 && fd != dir)
					&& let Err(err) = mark_close_on_exec(fd)
				{
					return Some(Err(err));
				}
				at += len;
			}
		}
	}

	/// Each descriptor from 3 up that `/dev/fd` lists close-on-exec; `None`
	/// when the directory cannot be read, and the next way runs. `opendir`
	/// allocates: libSystem's malloc is set up again in the child of a
	/// `fork` (its own fork handlers), which CPython's `subprocess` relies on
	/// for the same walk on macOS.
	#[cfg(target_os = "macos")]
	fn mark_listed() -> Option<io::Result<()>> {
		// SAFETY: opendir takes a NUL-terminated path.
		let dir = unsafe { libc::opendir(c"/dev/fd".as_ptr()) };
		if dir.is_null() {
			return None;
		}
		// SAFETY: `dir` is an open directory stream.
		let own = unsafe { libc::dirfd(dir) };
		let marked = loop {
			// SAFETY: errno is this thread's; readdir sets it only on an error.
			unsafe { *libc::__error() = 0 };
			// SAFETY: `dir` is an open directory stream.
			let entry = unsafe { libc::readdir(dir) };
			if entry.is_null() {
				// SAFETY: as above.
				break (unsafe { *libc::__error() } == 0).then_some(Ok(()));
			}
			// SAFETY: a non-null entry holds a NUL-terminated name.
			let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
			if let Some(fd) = descriptor_named(name.to_bytes()).filter(|&fd| fd > 2 && fd != own)
				&& let Err(err) = mark_close_on_exec(fd)
			{
				break Some(Err(err));
			}
		};
		// SAFETY: `dir` is this function's own stream.
		unsafe { libc::closedir(dir) };
		marked
	}

	/// No descriptor directory this code reads elsewhere.
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	const fn mark_listed() -> Option<io::Result<()>> {
		None
	}

	/// `close_range` with `CLOSE_RANGE_CLOEXEC` over every descriptor from 3
	/// up; false where the kernel refuses it.
	#[cfg(target_os = "linux")]
	fn close_range_cloexec() -> bool {
		// SAFETY: close_range takes scalars; with CLOSE_RANGE_CLOEXEC it only
		// sets the flag.
		let marked = unsafe {
			libc::syscall(
				libc::SYS_close_range,
				3 as libc::c_uint,
				libc::c_uint::MAX,
				libc::CLOSE_RANGE_CLOEXEC,
			)
		};
		marked == 0
	}

	/// No `close_range` off Linux.
	#[cfg(not(target_os = "linux"))]
	const fn close_range_cloexec() -> bool {
		false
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

	let argv = config.command.argv();
	ct.heartbeat()
		.map_err(|err| Error::from_reason(format!("PTY setup cancelled before spawn: {err}")))?;

	#[cfg(unix)]
	let spawned = unix_spawn::spawn(
		&*pair.master,
		&argv,
		config.cwd.as_deref(),
		config.env.as_ref(),
		config.tool_nice,
	)
	.map(|(child, warning)| {
		(Box::new(child) as Box<dyn portable_pty::Child + Send + Sync>, warning)
	});
	#[cfg(not(unix))]
	let spawned = {
		let mut cmd =
			portable_pty::CommandBuilder::from_argv(argv.into_iter().map(Into::into).collect());
		if let Some(cwd) = config.cwd.as_ref() {
			cmd.cwd(cwd);
		}
		// `CommandBuilder` starts from this process's environment, so drop
		// repo-location overrides before the explicit env below is applied:
		// the terminal's `git` rediscovers the repository from `cwd`, while a
		// caller-supplied value still wins.
		for name in pi_shell::shell::GIT_REPO_LOCATION_ENV_VARS {
			cmd.env_remove(name);
		}
		if let Some(env) = config.env.as_ref() {
			for (key, value) in env {
				cmd.env(key, value);
			}
		}
		pair.slave.spawn_command(cmd).map(|child| (child, None))
	};
	let (mut child, descriptor_warning) =
		spawned.map_err(|err| Error::from_reason(format!("Failed to spawn PTY command: {err}")))?;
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
	let (pump_done_tx, pump_done_rx) = flume::bounded::<PumpEnd>(1);
	let stop_pump = CancellationToken::new();
	let pump_task = {
		let in_js = Arc::clone(&in_js);
		let stop_pump = stop_pump.clone();
		napi::tokio::spawn(async move {
			let end = pump_chunks(
				reader_rx,
				FORWARD_STALL_TIMEOUT,
				Some(in_js.as_ref()),
				&stop_pump,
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
			let _ = pump_done_tx.send(end);
		})
	};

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
	let status_missing = status.is_none();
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
	let output_dropped = await_pty_output_drain(
		pump_done_rx,
		reader_thread,
		queued,
		&in_js,
		cancelled || timed_out,
		|| stop_pump.cancel(),
	);
	// A pump that did not observe its stop within the drain's bound.
	pump_task.abort();
	// `None` only after termination started: the run gave up waiting for the
	// exit.
	Ok(PtyRunResult {
		exit_code,
		cancelled,
		timed_out,
		stop_unconfirmed: status_missing.then_some(true),
		descriptor_warning,
		output_dropped: output_dropped.then_some(true),
	})
}

/// Wait for the JS pump after the child has exited and the master is dropped,
/// and say whether output was dropped: the pump says so ([`PumpEnd`]), or,
/// after a cancel or timeout, it did not say how it ended in time.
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
/// the pump task to observe the stop so `start()` does not resolve while
/// `call_async` is still in Rust. An already-queued napi callback can still
/// run once; TSFN work lives on the JS thread.
fn await_pty_output_drain(
	pump_done_rx: flume::Receiver<PumpEnd>,
	reader_thread: std::thread::JoinHandle<()>,
	queued: flume::Sender<ReaderEvent>,
	in_js: &AtomicBool,
	abandon_slow_js: bool,
	stop_pump: impl FnOnce(),
) -> bool {
	let mut stop_pump = Some(stop_pump);

	if abandon_slow_js {
		if let Some(stop_pump) = stop_pump.take() {
			stop_pump();
		}
		drop(queued);
		let end = pump_done_rx.recv_timeout(POST_CANCEL_DRAIN_TIMEOUT);
		if reader_thread.is_finished() {
			let _ = reader_thread.join();
		}
		return !matches!(end, Ok(PumpEnd::Delivered));
	}

	loop {
		if reader_thread.is_finished() {
			drop(queued);
			// Unbounded by design (#7421, same as shell.rs `await_drain`).
			let end = pump_done_rx.recv();
			let _ = reader_thread.join();
			return !matches!(end, Ok(PumpEnd::Delivered));
		}

		match pump_done_rx.recv_timeout(STUCK_SLAVE_IDLE) {
			Ok(end) => {
				if reader_thread.is_finished() {
					let _ = reader_thread.join();
				}
				return end == PumpEnd::Dropped;
			},
			// The pump ended without saying how: it may have dropped output.
			Err(flume::RecvTimeoutError::Disconnected) => {
				if reader_thread.is_finished() {
					let _ = reader_thread.join();
				}
				return true;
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
					// Nothing was in the bridge when it was stopped: only a pump
					// that took output since says it dropped some.
					let end = pump_done_rx.recv_timeout(POST_CANCEL_DRAIN_TIMEOUT);
					return matches!(end, Ok(PumpEnd::Dropped));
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

	use tokio_util::sync::CancellationToken;

	use super::{
		BRIDGE_QUEUE_CHUNKS, FORWARD_STALL_TIMEOUT, POST_CANCEL_DRAIN_TIMEOUT, PumpEnd, ReaderEvent,
		STUCK_SLAVE_IDLE, await_pty_output_drain, pump_chunks,
	};

	#[test]
	fn drain_waits_for_slow_js_after_reader_eof() {
		let (pump_tx, pump_rx) = flume::bounded(1);
		let reader = std::thread::spawn(|| {});
		let (queued, _) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		let in_js = AtomicBool::new(false);
		std::thread::spawn(move || {
			std::thread::sleep(Duration::from_millis(2500));
			let _ = pump_tx.send(PumpEnd::Delivered);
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
			let _ = pump_tx.send(PumpEnd::Delivered);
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
		let (_pump_tx, pump_rx) = flume::bounded::<PumpEnd>(1);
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
			let _ = pump_tx.send(PumpEnd::Delivered);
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
			let _ = pump_tx.send(PumpEnd::Delivered);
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
		let (_pump_tx, pump_rx) = flume::bounded::<PumpEnd>(1);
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
		let (pump_tx, pump_rx) = flume::bounded::<PumpEnd>(1);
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

	/// A reader thread that has already exited (its PTY reached EOF).
	fn finished_reader() -> std::thread::JoinHandle<()> {
		let reader = std::thread::spawn(|| {});
		let deadline = Instant::now() + Duration::from_secs(1);
		while !reader.is_finished() && Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(1));
		}
		assert!(reader.is_finished(), "reader fixture must have exited");
		reader
	}

	/// Runs a real pump over `rx` on a thread of its own, forwarding with
	/// `forward`, and reports how it ended on the returned channel.
	fn run_pump(
		rx: flume::Receiver<ReaderEvent>,
		stall: Duration,
		stop: &CancellationToken,
		forward: impl AsyncFnMut(String) -> bool + Send + 'static,
	) -> flume::Receiver<PumpEnd> {
		let (pump_tx, pump_rx) = flume::bounded::<PumpEnd>(1);
		let stop = stop.clone();
		std::thread::spawn(move || {
			let runtime = tokio::runtime::Builder::new_current_thread()
				.enable_time()
				.build()
				.expect("a runtime");
			let end = runtime.block_on(pump_chunks(rx, stall, None, &stop, forward));
			let _ = pump_tx.send(end);
		});
		pump_rx
	}

	/// A callback that never returns after the reader's EOF: the pump gives up
	/// on it after its stall bound (here `STALL`, `FORWARD_STALL_TIMEOUT` in a
	/// run), and the drain says the output was dropped.
	#[test]
	fn a_wedged_callback_marks_the_pty_output_dropped() {
		const STALL: Duration = Duration::from_millis(100);
		let (reader_tx, reader_rx) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		reader_tx
			.send(ReaderEvent::Chunk("x".into()))
			.expect("queue accepts a chunk");
		let queued = reader_tx.clone();
		drop(reader_tx);
		let stop = CancellationToken::new();
		let pump_rx = run_pump(reader_rx, STALL, &stop, async |_payload: String| {
			std::future::pending::<bool>().await
		});
		let in_js = AtomicBool::new(false);
		let reader = finished_reader();
		let dropped =
			await_pty_output_drain(pump_rx, reader, queued, &in_js, false, || stop.cancel());
		assert!(dropped, "the wedged callback dropped output");
	}

	/// The control: a callback that returns takes the chunk, and the drain says
	/// nothing was dropped.
	#[test]
	fn a_callback_that_returns_leaves_the_pty_output_whole() {
		let (reader_tx, reader_rx) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		reader_tx
			.send(ReaderEvent::Chunk("x".into()))
			.expect("queue accepts a chunk");
		let queued = reader_tx.clone();
		drop(reader_tx);
		let stop = CancellationToken::new();
		let pump_rx =
			run_pump(reader_rx, FORWARD_STALL_TIMEOUT, &stop, async |_payload: String| true);
		let in_js = AtomicBool::new(false);
		let reader = finished_reader();
		let dropped =
			await_pty_output_drain(pump_rx, reader, queued, &in_js, false, || stop.cancel());
		assert!(!dropped, "every chunk reached the callback");
	}

	/// A cancel while a callback runs: the drain stops the pump, the batch in
	/// that callback is dropped, and the drain says so.
	#[test]
	fn a_cancel_during_a_callback_marks_the_pty_output_dropped() {
		let (queued, reader_rx) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		queued
			.send(ReaderEvent::Chunk("x".into()))
			.expect("queue accepts a chunk");
		let entered = Arc::new(AtomicBool::new(false));
		let in_callback = Arc::clone(&entered);
		let stop = CancellationToken::new();
		let pump_rx =
			run_pump(reader_rx, FORWARD_STALL_TIMEOUT, &stop, async move |_payload: String| {
				in_callback.store(true, Ordering::Release);
				tokio::time::sleep(Duration::from_secs(30)).await;
				true
			});
		let deadline = Instant::now() + Duration::from_secs(5);
		while !entered.load(Ordering::Acquire) && Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(1));
		}
		assert!(entered.load(Ordering::Acquire), "the pump never entered the callback");
		let in_js = AtomicBool::new(true);
		let reader = std::thread::spawn(std::thread::park);
		let dropped = await_pty_output_drain(pump_rx, reader, queued, &in_js, true, || stop.cancel());
		assert!(dropped, "the stopped callback's batch was dropped");
	}

	/// The control: a cancel while the pump waits for output with nothing
	/// queued drops nothing, and the drain says so.
	#[test]
	fn a_cancel_with_nothing_in_the_bridge_leaves_the_pty_output_whole() {
		let (queued, reader_rx) = flume::bounded::<ReaderEvent>(BRIDGE_QUEUE_CHUNKS);
		let stop = CancellationToken::new();
		let pump_rx =
			run_pump(reader_rx, FORWARD_STALL_TIMEOUT, &stop, async |_payload: String| true);
		let in_js = AtomicBool::new(false);
		let reader = std::thread::spawn(std::thread::park);
		let dropped = await_pty_output_drain(pump_rx, reader, queued, &in_js, true, || stop.cancel());
		assert!(!dropped, "nothing was in the bridge");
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
				command:   PtyCommand::Argv {
					application: STORM_CHILD_COMM.to_string(),
					args:        vec!["5".to_string()],
				},
				cwd:       None,
				env:       None,
				cols:      80,
				rows:      24,
				tool_nice: false,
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
