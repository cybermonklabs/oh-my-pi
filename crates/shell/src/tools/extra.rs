//! pi's extras that run command lines (`env`, `ifne`, `xargs`, `find
//! -exec`): the utility runs on the session's runtime like any extra
//! ([`crate::extras`]), and its [`CommandRunner`] hands each command to the
//! driver, which runs it in a subshell of the caller.
//!
//! As in pi, a command is looked up before it runs, so the utility reports
//! a missing or unexecutable command in its own words (`xargs: nope: No such
//! file or directory`, status 127): a builtin (an engine intrinsic, a tool or
//! an extra) runs through `command`, so shell functions never run, as in
//! pi's earlier shell; any other name is searched on the
//! command's own `PATH` (with environment changes applied; the C library's
//! default path without one; on Windows a name spelled with the extensions
//! of the command's own `PATHEXT`, as the shell's search spells it) and runs
//! by absolute path through `exec -a`, so
//! the program sees the name it was asked for. A command line
//! ([`ShellCommand::line`]: `awk`'s `system()` and pipes) is not looked up:
//! its source runs verbatim in the subshell, with no positional parameters,
//! so pi's builtins and `scheme://` paths work in it and a missing command is
//! the shell's own diagnostic and status 127. Environment changes (`env -i`,
//! `-u`, `NAME=VALUE`) apply in the subshell: before the command, in order,
//! except behind a single external program, which `exec`s the subshell that
//! already carries them at its fork — so `env FOO=1 server &` is known by
//! the server's OS pid, like `nohup server &` (`env -i` needs its masking
//! commands, and a backgrounded call of that shape keeps its virtual pid).
//!
//! The subshell's stdin is what the utility asks for (the null device by
//! default; `env`'s own stdin is the caller's fd 0). Stdout is the caller's
//! unless the utility overrides it, and stderr is always inherited.
//! Each subshell carries the call's lineage label, so a signal to
//! the utility's job reaches its commands too. Externals replace their
//! subshell through `exec`, so their actual signal deaths reach the utility
//! as [`CommandStatus::Signaled`], distinct from an ordinary exit of `128+n`.
//! In-engine commands report [`CommandStatus::Exited`], except that a builtin
//! ended by the emulated `SIGPIPE` (status `128+SIGPIPE`, which builtins use
//! for nothing else) reports [`CommandStatus::Signaled`] as an external would.
//!
//! A command the utility may signal ([`ShellCommand::signals`]: `watchexec`,
//! `entr -r`) runs under a label of its own below the call's, so each signal
//! reaches that command's tree alone, as one to its process group would;
//! `KILL` also goes to the externals the tree left running, as for `timeout`.
//!
//! A generated exec may report a refused argument list to `xargs` or
//! `find -exec … +`, which retry its file arguments in halves. Only that
//! exec, or a wrapper that hands its own refusal up, can request this:
//! repeating an arbitrary builtin could repeat work it already did.

use std::{
	ffi::OsStr,
	future::Future,
	io,
	path::{Path, PathBuf},
	pin::Pin,
	sync::{
		Arc,
		atomic::{AtomicI32, Ordering},
	},
	task::{Context, Poll, Waker},
};

use bstr::{BString, ByteSlice};
use omp_builtins::extras::{CommandRunner, CommandStatus, EnvChange, Fd, ShellCommand};
use tokio_util::sync::CancellationToken;

use super::{Child, ToolConfig, Turn, signal_os};
use crate::{
	bash::{
		CallOutcome, ExecRefusal, IntrinsicId, Lineage, ModeId, Platform, RunId, RunStdio, Script,
		ShellApi, SigTarget, Signal, ToolCall, VprocSel, names_a_path,
	},
	extras::Done,
	sys::StdFile,
};

/// `execvp`'s search path when a command's environment has no `PATH`.
const DEFAULT_PATH: &str = if cfg!(any(target_os = "linux", target_os = "android")) {
	"/bin:/usr/bin"
} else {
	"/usr/bin:/bin"
};

/// How a command a utility asked for ended, back to the utility.
type Reply = flume::Sender<io::Result<CommandStatus>>;

/// What the utility asks of the driver.
enum Request {
	/// Run a command.
	Run {
		command:   Box<ShellCommand>,
		program:   Program,
		reply:     Reply,
		/// The id later [`Request::Signal`]s name the command by; `None` when
		/// the utility sends it no signals.
		signalled: Option<u64>,
	},
	/// Deliver the signal numbered `signal` to the tree of the command `id`.
	Signal { id: u64, signal: i32 },
}

/// A command's subshell, still running.
struct Run {
	id:      RunId,
	reply:   Reply,
	/// The id and label of a command the utility may signal: its tree has a
	/// label of its own.
	own:     Option<(u64, u32)>,
	/// Whether it runs a builtin in-engine ([`Program::Builtin`]).
	builtin: bool,
}

/// What a requested command is, decided by the lookup before it is sent.
pub(super) enum Program {
	/// A builtin: runs through `command`.
	Builtin,
	/// A program in place of the first `skip` words of the command line.
	Path { path: PathBuf, skip: usize },
	/// A command line: its source runs as it is.
	Line,
}

const WRAPPERS: [&[u8]; 4] = [b"env", b"ifne", b"nohup", b"timeout"];

impl Program {
	pub(super) fn hands_up_too_long(&self, name: &[u8]) -> bool {
		match self {
			Self::Path { .. } => true,
			Self::Builtin => WRAPPERS.contains(&name),
			Self::Line => false,
		}
	}
}

/// The utility, once started.
struct Running {
	done:      Arc<Done>,
	cancel:    CancellationToken,
	requests:  flume::Receiver<Request>,
	env_names: Vec<BString>,
	too_long:  Option<Arc<AtomicI32>>,
}

/// A call of an extra that runs command lines.
pub(super) struct Extra {
	/// Only the label: the lineage of every command's subshell.
	pub(super) child: Child,
	/// The call, until the utility starts.
	call:             Option<ToolCall>,
	running:          Option<Running>,
	/// The commands' subshells still running, with their replies.
	runs:             Vec<Run>,
	/// Labels of signalled commands that ended since the last turn.
	ended:            Vec<u32>,
	/// Labels of ended signalled commands, for the next one: a utility
	/// restarting its command for days holds one label, not one per run.
	spare:            Vec<u32>,
	/// The call [holds](ShellApi::hold_callout) its background job's pid
	/// until its one command starts: `env`, which stands for that command.
	holds:            bool,
}

impl Extra {
	pub(super) fn new(call: ToolCall) -> Self {
		Self {
			child:   Child::default(),
			call:    Some(call),
			running: None,
			runs:    Vec::new(),
			ended:   Vec::new(),
			spare:   Vec::new(),
			holds:   false,
		}
	}

	pub(super) fn advance(
		&mut self,
		api: &mut ShellApi<'_, '_>,
		turn: &mut Turn<'_>,
	) -> Option<CallOutcome> {
		if let Some(call) = self.call.take() {
			let Some(runtime) = turn.config.runtime.clone() else {
				return Some(CallOutcome::Error("pi's extras need a runtime".into()));
			};
			self.child.label = turn.labels.fresh(api.lineage().label);
			// `env` runs one command in its place, as `nohup` does, so a
			// backgrounded `env … server &` may be known by the server's OS pid.
			// Utilities that run many commands (`xargs`, `find -exec`) keep the
			// virtual pid: no one child stands for the job.
			if call.argv.first().is_some_and(|name| name == "env") {
				api.hold_callout();
				self.holds = true;
			}
			let (requests, received) = flume::unbounded();
			let cancel = CancellationToken::new();
			let mut invocation = crate::extras::invocation(
				&call.argv,
				&call.env,
				call.cwd.as_bstr(),
				&call.stdio,
				&call.extra_fds,
				call.umask,
				turn.config,
			);
			invocation.cancel = Some(cancel.clone());
			invocation.source_snapshot = call.source_snapshot;
			let too_long = call.too_long_to_caller.then(|| Arc::new(AtomicI32::new(0)));
			invocation.too_long_to_caller.clone_from(&too_long);
			let lookup = Lookup {
				path:    invocation.env.get("PATH").cloned(),
				pathext: invocation.env.get("PATHEXT").cloned(),
				cwd:     invocation.cwd.clone(),
				config:  turn.config.clone(),
			};
			invocation.commands =
				Some(Box::new(Runner { requests, waker: turn.waker.clone(), lookup, signalled: 0 }));
			let done = crate::extras::spawn(&runtime, invocation);
			let env_names = call
				.env
				.iter()
				.map(|(name, _)| BString::from(name))
				.collect();
			self.running = Some(Running { done, cancel, requests: received, env_names, too_long });
		}
		// The externals of an ended command pass to the utility's tree.
		for label in self.ended.drain(..) {
			turn.log.adopt(&[label], self.child.label);
			self.spare.push(label);
		}
		let running = self.running.as_ref()?;
		while let Ok(request) = running.requests.try_recv() {
			match request {
				Request::Run { command, program, reply, signalled } => {
					let own = signalled.map(|id| {
						let label = self
							.spare
							.pop()
							.unwrap_or_else(|| turn.labels.fresh(self.child.label));
						(id, label)
					});
					let label = own.map_or(self.child.label, |(_, label)| label);
					let lineage = Lineage { label, detached: false, unit: None };
					let builtin = matches!(program, Program::Builtin);
					let (script, lone_program) = script(*command, &program, &running.env_names);
					// A held job passes to the subshell of a command that is one
					// external program, so `$!` is its OS pid (`env FOO=1 server
					// &`); any other command settles the job on its virtual pid now.
					let id = if std::mem::take(&mut self.holds) {
						if lone_program {
							api.exec_subshell_in(script, lineage)
						} else {
							api.release_callout();
							api.run_subshell_in(script, lineage)
						}
					} else {
						api.run_subshell_in(script, lineage)
					};
					if let Some(id) = id {
						self.runs.push(Run { id, reply, own, builtin });
					} else {
						// No vpid left: the utility sees its fork fail (EAGAIN).
						api.release_callout();
						self.spare.extend(own.map(|(_, label)| label));
						let _ = reply.send(Err(io::Error::new(
							io::ErrorKind::WouldBlock,
							"Resource temporarily unavailable",
						)));
					}
				},
				Request::Signal { id, signal } => {
					// A command that ended already has no tree to signal.
					let label = self
						.runs
						.iter()
						.find_map(|run| run.own.filter(|&(own, _)| own == id))
						.map(|(_, label)| label);
					let signal = u8::try_from(signal)
						.ok()
						.and_then(|number| Signal::from_number(number, Platform::current()));
					if let (Some(label), Some(signal)) = (label, signal) {
						signal_tree(turn, label, signal);
					}
				},
			}
		}
		match running.done.poll(&Context::from_waker(turn.waker)) {
			// The utility waits for every command it started; one whose
			// reply nobody awaits any more still ends before the call does.
			Poll::Ready(code) if self.runs.is_empty() => {
				let refused = running
					.too_long
					.as_ref()
					.map_or(0, |slot| slot.load(Ordering::Relaxed));
				Some(if refused == 0 {
					CallOutcome::Exit(code)
				} else {
					CallOutcome::TooLong(refused)
				})
			},
			_ => None,
		}
	}

	/// `run` ended with `status`; `false` when it is not one of this call's
	/// commands.
	pub(super) fn on_done(
		&mut self,
		run: RunId,
		status: i32,
		signal: Option<i32>,
		refusal: Option<ExecRefusal>,
	) -> bool {
		let Some(at) = self.runs.iter().position(|r| r.id == run) else {
			return false;
		};
		let Run { reply, own, builtin, .. } = self.runs.swap_remove(at);
		self.ended.extend(own.map(|(_, label)| label));
		let code = u8::try_from(status.rem_euclid(256)).unwrap_or(u8::MAX);
		let platform = Platform::current();
		let outcome = match refusal {
			Some(refusal) if refusal.too_long => Err(io::Error::from_raw_os_error(refusal.errno)),
			Some(refusal) => {
				let error = io::Error::from_raw_os_error(refusal.errno);
				Err(io::Error::new(error.kind(), crate::bash::diag::strerror(&error).into_owned()))
			},
			None => Ok(match signal {
				Some(signal) => CommandStatus::Signaled(signal),
				None if builtin && status == Signal::Pipe.exit_status(platform) => {
					CommandStatus::Signaled(i32::from(Signal::Pipe.number(platform)))
				},
				None => CommandStatus::Exited(code),
			}),
		};
		let _ = reply.send(outcome);
		true
	}

	/// The commands' subshells still running.
	pub(super) fn pending(&self) -> Vec<RunId> {
		self.runs.iter().map(|run| run.id).collect()
	}
}

impl Drop for Extra {
	/// An abandoned call (its caller was cancelled or killed) cancels the
	/// utility, which unwinds on the runtime; the replies of its commands
	/// are dropped, so it stops waiting for them.
	fn drop(&mut self) {
		if let Some(running) = &self.running {
			running.cancel.cancel();
		}
	}
}

/// Send `signal` to the tree of the command labeled `label` and, for `KILL`,
/// to the externals it started (each leads its own process group).
fn signal_tree(turn: &Turn<'_>, label: u32, signal: Signal) {
	let group = turn.labels.group(label);
	for &label in &group {
		turn.ctl.signal(SigTarget::Label(label), signal);
	}
	// The tree's live externals get the signal from the engine; those it
	// already abandoned are reached here, but only by the uncatchable `KILL`
	// (a trapped signal must not run its handler twice).
	if signal == Signal::Kill {
		for pid in turn.log.live(&group) {
			signal_os(pid, signal, true);
		}
	}
}

/// The script of one command: its environment changes, then the command,
/// with the argv as the positional parameters (a command line runs verbatim,
/// with none).
///
/// Returns whether the script is just the one `exec`'d external
/// ([`Program::Path`]) whose environment changes were applied to the
/// subshell at its fork ([`Script::env`], [`Script::unexport_env`]): a
/// background job's lone callout may then hand the job to this subshell
/// ([`ShellApi::exec_subshell_in`]), so `$!` is the program's OS pid.
fn script(mut command: ShellCommand, program: &Program, env_names: &[BString]) -> (Script, bool) {
	let stdin = child_stdin(command.take_stdin());
	let stdout = child_output(command.take_stdout());
	let stderr = child_output(command.take_stderr());
	let mut source = Vec::new();
	let mut foreign_env = Vec::new();
	let mut unexport_env = Vec::new();
	let mut sets = Vec::new();
	// A single external program leaves the script bare (`exec …`): no
	// leading `export`/`unset` command runs before it, which would settle
	// the job of `env FOO=1 server &` on its virtual pid. Its changes go
	// into the subshell's forked state instead. `Clear` needs commands to
	// mask every exported name, so it keeps the plain script out of reach.
	let mut plain = matches!(program, Program::Path { .. });
	for change in command.env_changes() {
		match change {
			// Every variable goes (a readonly one stops being exported), and
			// every function, so no `BASH_FUNC_` export is left either.
			EnvChange::Clear => {
				plain = false;
				foreign_env.push((None, None));
				// Unsetting a command-prefix or local binding would uncover
				// an exported outer one, so every name in the call's
				// environment is masked too ([`Script::unexport_env`]).
				for name in env_names {
					if is_name(name) {
						unexport_env.push(name.clone());
						source.extend_from_slice(b"unset -v ");
						source.extend_from_slice(name);
						source.extend_from_slice(b" 2>/dev/null || export -n ");
						source.extend_from_slice(name);
						source.extend_from_slice(b" 2>/dev/null; ");
					}
				}
				// The tool profile has no `compgen`: every variable name comes
				// from `${!X@}` over each possible first character, and every
				// function from `declare -F` (`declare -f[x…] name` lines).
				source.extend_from_slice(b"for __pi_var in");
				for first in (b'A'..=b'Z').chain(b'a'..=b'z').chain(*b"_") {
					source.extend_from_slice(b" ${!");
					source.push(first);
					source.extend_from_slice(b"@}");
				}
				source.extend_from_slice(
					b"; do unset -v \"$__pi_var\" 2>/dev/null \
					  || export -n \"$__pi_var\" 2>/dev/null; done; unset -v __pi_var; \
					  while read -r _ _ __pi_fn; do [ -n \"$__pi_fn\" ] && unset -f \"$__pi_fn\"; \
					  done <<< \"$(declare -F)\"; unset -v __pi_fn; ",
				);
			},
			EnvChange::Remove(name) if is_name(name.as_encoded_bytes()) => {
				plain = false;
				unexport_env.push(os_bytes(name));
				source.extend_from_slice(b"unset -v ");
				source.extend_from_slice(name.as_encoded_bytes());
				source.extend_from_slice(b" 2>/dev/null || export -n ");
				source.extend_from_slice(name.as_encoded_bytes());
				source.extend_from_slice(b" 2>/dev/null; ");
			},
			EnvChange::Set(name, value) if plain && is_name(name.as_encoded_bytes()) => {
				sets.push((os_bytes(name), os_bytes(value)));
			},
			EnvChange::Set(name, value) if is_name(name.as_encoded_bytes()) => {
				source.extend_from_slice(b"export ");
				source.extend_from_slice(name.as_encoded_bytes());
				source.push(b'=');
				quote(&mut source, value.as_encoded_bytes());
				source.extend_from_slice(b"; ");
			},
			EnvChange::Remove(name) => foreign_env.push((Some(os_bytes(name)), None)),
			EnvChange::Set(name, value) => {
				foreign_env.push((Some(os_bytes(name)), Some(os_bytes(value))));
			},
		}
	}
	let mut args: Vec<BString> = command.args().iter().map(|arg| os_bytes(arg)).collect();
	let hands_up = command.too_long_is_error()
		&& args
			.first()
			.is_some_and(|name| program.hands_up_too_long(name));
	match program {
		Program::Line => {
			if let Some(line) = command.source() {
				source.extend_from_slice(line.as_encoded_bytes());
			}
		},
		Program::Builtin => source.extend_from_slice(b"\\command -- \"$@\""),
		Program::Path { path, skip } => {
			exec_source(&mut source, &mut args, path, *skip, command.presented_argv0().map(os_bytes));
		},
	}
	let mut script = Script::command(source);
	script.env = sets;
	script.foreign_env = foreign_env;
	script.unexport_env = unexport_env;
	script.source_snapshot = command.take_source_snapshot();
	script.args = Some(args);
	script.as_program = !matches!(program, Program::Line);
	script.too_long_to_host = hands_up;
	script.refusals_to_host =
		hands_up && matches!(program, Program::Path { .. }) && command.refusal_is_error();
	// The working directory is logical, as after `cd`: `-execdir` hands over
	// `<root>/./sub`, and the command's `$PWD` is `<root>/sub`.
	script.cwd = command
		.dir()
		.map(|dir| os_bytes(omp_vfs::normalize_lexically(dir).as_os_str()));
	script.vproc = VprocSel::NewSubshellWithStdio([stdin, stdout, stderr]);
	(script, plain)
}

fn exec_source(
	source: &mut Vec<u8>,
	args: &mut Vec<BString>,
	path: &Path,
	skip: usize,
	argv0: Option<BString>,
) {
	args.drain(..skip);
	let argv0 = argv0.unwrap_or_else(|| args[0].clone());
	source.extend_from_slice(b"\\builtin exec -a ");
	quote(source, &argv0);
	source.extend_from_slice(b" -- \"$@\"");
	args[0] = os_bytes(path.as_os_str());
}

/// fd 0 of a command: the null device unless the utility gave one. A host
/// descriptor goes in as it is; a provider file (an engine object the
/// utility got as one, which only `env` passes on: its own stdin) is the
/// caller's fd 0.
fn child_stdin(stdin: Option<Fd>) -> RunStdio {
	let file = match stdin {
		None => std::fs::File::open(if cfg!(windows) { "NUL" } else { "/dev/null" }),
		Some(Fd::File(file)) => Ok(file),
		Some(Fd::Vfs(_)) => return RunStdio::Inherit,
		Some(Fd::Closed) => return RunStdio::Closed,
	};
	file.map_or(RunStdio::Closed, |file| RunStdio::File(Box::new(StdFile::new(file))))
}

/// fd 1 or 2 of a command: the caller's descriptor unless the utility
/// overrides it with a host descriptor or closes it. A provider file inherits
/// the caller's descriptor.
fn child_output(fd: Option<Fd>) -> RunStdio {
	match fd {
		Some(Fd::File(file)) => RunStdio::File(Box::new(StdFile::new(file))),
		Some(Fd::Closed) => RunStdio::Closed,
		Some(Fd::Vfs(_)) | None => RunStdio::Inherit,
	}
}

fn os_bytes(s: &OsStr) -> BString {
	BString::from(s.as_encoded_bytes())
}

/// A shell variable name.
fn is_name(name: &[u8]) -> bool {
	let mut bytes = name.iter().copied();
	bytes
		.next()
		.is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
		&& bytes.all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

/// Append `word` single-quoted.
fn quote(out: &mut Vec<u8>, word: &[u8]) {
	out.push(b'\'');
	for &c in word {
		if c == b'\'' {
			out.extend_from_slice(b"'\\''");
		} else {
			out.push(c);
		}
	}
	out.push(b'\'');
}

/// The utility's [`CommandRunner`]: looks each command up, then sends it to
/// the driver and waits for its reply.
struct Runner {
	requests:  flume::Sender<Request>,
	/// Wakes the driver.
	waker:     Waker,
	lookup:    Lookup,
	/// The id of the last command the utility may signal.
	signalled: u64,
}

impl CommandRunner for Runner {
	fn start(
		&mut self,
		mut command: ShellCommand,
	) -> Pin<Box<dyn Future<Output = io::Result<CommandStatus>> + Send + 'static>> {
		let signals = command.take_signals().map(|signals| {
			self.signalled += 1;
			(signals, self.signalled, self.requests.clone(), self.waker.clone())
		});
		let signalled = signals.as_ref().map(|&(_, id, ..)| id);
		let response = self.lookup.program(&command).map(|program| {
			let (reply, response) = flume::bounded(1);
			let sent = self
				.requests
				.send(Request::Run { command: Box::new(command), program, reply, signalled })
				.is_ok();
			self.waker.wake_by_ref();
			sent.then_some(response)
		});
		Box::pin(async move {
			let response = response?.ok_or_else(cancelled)?;
			let Some((signals, id, requests, waker)) = signals else {
				return response.recv_async().await.map_err(|_| cancelled())?;
			};
			// Hand the driver each signal until the command ends.
			let mut signals = Some(signals);
			loop {
				let next = async {
					match &signals {
						Some(signals) => signals.recv_async().await.ok(),
						None => std::future::pending().await,
					}
				};
				tokio::select! {
					biased;
					outcome = response.recv_async() => return outcome.map_err(|_| cancelled())?,
					signal = next => match signal {
						Some(signal) => {
							let _ = requests.send(Request::Signal { id, signal });
							waker.wake_by_ref();
						},
						// The utility sends no more.
						None => signals = None,
					},
				}
			}
		})
	}

	#[cfg(all(test, unix))]
	fn on_finished(&mut self, command: &ShellCommand) -> Option<Box<dyn FnOnce() + Send>> {
		finished_watch::on_finished(command)
	}
}

/// Test-only: tells a test when the adapter has published that a command
/// ended ([`CommandRunner::on_finished`]), so it can wait for that moment
/// instead of a deadline.
#[cfg(all(test, unix))]
pub(crate) mod finished_watch {
	use std::sync::{
		Mutex,
		atomic::{AtomicU64, Ordering},
	};

	use omp_builtins::extras::ShellCommand;

	/// The words watched, each with where to say its command ended.
	static WATCHED: Mutex<Vec<(String, flume::Sender<()>)>> = Mutex::new(Vec::new());
	/// The number in the next watch's word.
	static NEXT: AtomicU64 = AtomicU64::new(0);

	/// A watch made by [`watch`]; dropping it ends the watch.
	pub(crate) struct Watch {
		word: String,
		ends: flume::Receiver<()>,
	}

	impl Watch {
		/// The watch's own word (`first-` and a number no other watch of this
		/// process has), to give the watched command as an argument.
		pub(crate) fn word(&self) -> &str {
			&self.word
		}

		/// Gets one message, once the adapter has published the end of the
		/// first command started with [`Watch::word`] as an argument.
		pub(crate) fn ends(&self) -> flume::Receiver<()> {
			self.ends.clone()
		}
	}

	impl Drop for Watch {
		fn drop(&mut self) {
			WATCHED
				.lock()
				.expect("watched words")
				.retain(|(word, _)| *word != self.word);
		}
	}

	/// A new watch with a word of its own; only the first command started
	/// with that word is watched.
	pub(crate) fn watch() -> Watch {
		let word = format!("first-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
		let (ended, ends) = flume::bounded(1);
		WATCHED
			.lock()
			.expect("watched words")
			.push((word.clone(), ended));
		Watch { word, ends }
	}

	/// The notice for `command` when one of its arguments is a watched word,
	/// whose watch then ends: no later command can take it.
	pub(super) fn on_finished(command: &ShellCommand) -> Option<Box<dyn FnOnce() + Send>> {
		let mut watched = WATCHED.lock().expect("watched words");
		let at = watched.iter().position(|(word, _)| {
			command
				.args()
				.iter()
				.any(|arg| arg.as_encoded_bytes() == word.as_bytes())
		})?;
		let (_, ended) = watched.swap_remove(at);
		Some(Box::new(move || {
			let _ = ended.send(());
		}))
	}
}

/// The error a utility sees once the driver dropped its command unanswered:
/// the call was abandoned.
fn cancelled() -> io::Error {
	io::Error::new(io::ErrorKind::Interrupted, "command cancelled")
}

/// What a command name runs, as of the utility's start.
struct Lookup {
	/// The utility's `PATH`.
	path:    Option<String>,
	/// The utility's `PATHEXT`: the session's, the value the shell's own
	/// search reads, not the host process's.
	pathext: Option<String>,
	/// The utility's working directory.
	cwd:     PathBuf,
	config:  ToolConfig,
}

impl Lookup {
	/// How `command` runs; `NotFound` when nothing has its name,
	/// `PermissionDenied` when only files that cannot be executed have it.
	fn program(&self, command: &ShellCommand) -> io::Result<Program> {
		if command.source().is_some() {
			return Ok(Program::Line);
		}
		let name = command
			.args()
			.first()
			.filter(|name| !name.is_empty())
			.ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
		let cwd = command.dir().unwrap_or(&self.cwd);
		let builtin = if has_separator(name) {
			None
		} else {
			builtin(&self.config, name.as_encoded_bytes())
		};
		match builtin {
			Some(Builtin::Shell)
				if only_unexecutable(self.path_for(command.env_changes()), cwd, name) =>
			{
				Err(io::ErrorKind::PermissionDenied.into())
			},
			Some(_) => Ok(self.wrapped(command, cwd).unwrap_or(Program::Builtin)),
			None => self
				.find(command.env_changes(), name, cwd)
				.map(|path| Program::Path { path, skip: 0 }),
		}
	}

	fn path_for<'a>(&'a self, changes: &'a [EnvChange]) -> &'a OsStr {
		changed(changes, self.path.as_ref().map(OsStr::new), "PATH")
			.unwrap_or_else(|| OsStr::new(DEFAULT_PATH))
	}

	/// The command's `PATHEXT`: the utility's with `changes` applied.
	fn pathext_for<'a>(&'a self, changes: &'a [EnvChange]) -> Option<&'a OsStr> {
		changed(changes, self.pathext.as_ref().map(OsStr::new), "PATHEXT")
	}

	fn find(&self, changes: &[EnvChange], name: &OsStr, cwd: &Path) -> io::Result<PathBuf> {
		if has_separator(name) {
			// A path runs as written, as the shell runs it: no `PATHEXT`
			// spelling.
			return match executable(at_cwd(cwd, name), cwd, &[]) {
				Some(Candidate::Runs(path)) => Ok(path),
				Some(Candidate::Denied) => Err(io::ErrorKind::PermissionDenied.into()),
				None => Err(io::ErrorKind::NotFound.into()),
			};
		}
		// On Windows the shell's search spells a name with its `PATHEXT`.
		let extensions = if cfg!(unix) {
			Vec::new()
		} else {
			crate::sys::pathext::Pathext::parse(self.pathext_for(changes)).into_extensions()
		};
		let mut denied = false;
		for dir in std::env::split_paths(self.path_for(changes)) {
			// A drive-relative entry (`C:bin`) is at the shell's directory,
			// as the shell's own search reads it.
			match executable(at_cwd(cwd, dir.as_os_str()).join(name), cwd, &extensions) {
				Some(Candidate::Runs(path)) => return Ok(path),
				Some(Candidate::Denied) => denied = true,
				None => {},
			}
		}
		Err(
			if denied {
				io::ErrorKind::PermissionDenied
			} else {
				io::ErrorKind::NotFound
			}
			.into(),
		)
	}

	/// Recognize only wrappers that do nothing before executing their program.
	fn wrapped(&self, command: &ShellCommand, cwd: &Path) -> Option<Program> {
		if command.presented_argv0().is_some() {
			return None;
		}
		let args = command.args();
		let word = |at: usize| args.get(at).and_then(|arg| arg.to_str());
		let mut skip = usize::from(word(0) == Some("builtin"));
		match word(skip)? {
			"command" | "exec" => {
				skip += 1;
				if word(skip) == Some("--") {
					skip += 1;
				}
			},
			_ => return None,
		}
		let name = args.get(skip)?;
		if name.is_empty()
			|| name.as_encoded_bytes().first() == Some(&b'-')
			|| builtin(&self.config, name.as_encoded_bytes()).is_some()
		{
			return None;
		}
		let path = self.find(command.env_changes(), name, cwd).ok()?;
		Some(Program::Path { path, skip })
	}
}

/// The value of `var` once `changes` (`env -i`, `-u`, `NAME=VALUE`) apply
/// to `value`.
fn changed<'a>(changes: &'a [EnvChange], value: Option<&'a OsStr>, var: &str) -> Option<&'a OsStr> {
	changes.iter().fold(value, |value, change| match change {
		EnvChange::Clear => None,
		EnvChange::Remove(name) if name == var => None,
		EnvChange::Set(name, new) if name == var => Some(new.as_os_str()),
		_ => value,
	})
}

/// What runs `name` in-process: an engine intrinsic or a shell the engine
/// runs itself (`env bash -c …`, `xargs sh -c …`), or what pi adds to
/// them, a tool, an extra this shell offers, or a session command of the
/// run in flight ([`PiHost::resolve`](crate::host::PiHost)).
pub(super) fn builtin(config: &ToolConfig, name: &[u8]) -> Option<Builtin> {
	if IntrinsicId::lookup(name, ModeId::Bash).is_some() || crate::sys::shebang::is_self_shell(name)
	{
		return Some(Builtin::Shell);
	}
	(config.lookup(name.as_bstr()).is_some()
		|| config.native_extra(name.as_bstr()).is_some()
		|| config.commands.lookup(name.as_bstr()).is_some())
	.then_some(Builtin::Added)
}

/// What a name that runs in-process is.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Builtin {
	/// A builtin of the shell or a shell the engine runs itself. It stands in
	/// for the program of its name that `execvp` finds, so `PATH` can refuse
	/// it ([`only_unexecutable`]).
	Shell,
	/// A tool, an extra or a session command. No program has its name, and it
	/// runs in-process by design, so `PATH` never refuses it.
	Added,
}

/// Whether `name` names a path, so no `PATH` search finds it: as for any
/// command name ([`names_a_path`]).
fn has_separator(name: &OsStr) -> bool {
	names_a_path(name.as_encoded_bytes(), Platform::current())
}

/// `name` at `cwd`, the shell's working directory, as the shell reads it
/// ([`absolute_on`](crate::bash::absolute_on)): on Windows a drive-relative
/// name (`C:file`) is that drive's current directory, `cwd` on the drive
/// `cwd` is on (a verbatim `\\?\C:\…` one too), else the drive's root, where
/// [`Path::join`] would leave it to the process's own. The join is the
/// host's, so a verbatim `cwd` keeps its `\` separators.
pub(super) fn at_cwd(cwd: &Path, name: &OsStr) -> PathBuf {
	#[cfg(windows)]
	if let Some((drive, rest)) = crate::bash::drive_relative(name.as_encoded_bytes()) {
		// SAFETY: `rest` follows the ASCII `X:` that starts `name`, an
		// `OsStr`, so it is a valid encoded tail of it.
		let rest = Path::new(unsafe { OsStr::from_encoded_bytes_unchecked(rest) });
		let on_cwd = crate::bash::windows_drive(cwd.as_os_str().as_encoded_bytes())
			.is_some_and(|d| d.eq_ignore_ascii_case(&drive));
		return if on_cwd {
			cwd.join(rest)
		} else {
			PathBuf::from(format!("{}:\\", char::from(drive))).join(rest)
		};
	}
	cwd.join(name)
}

/// A file found for a command name.
enum Candidate {
	/// The file that runs.
	Runs(PathBuf),
	/// A file that cannot be executed (Unix only).
	#[cfg_attr(not(unix), expect(dead_code, reason = "only Unix has execute bits"))]
	Denied,
}

/// What `path` names as a command, as `execve` would take it: `None` for
/// nothing; [`Candidate::Denied`] for a directory, a file without an execute
/// bit, or a path through a directory the user cannot search (`EACCES`). Only
/// on Linux is a script also refused for its `#!` interpreter
/// ([`interpreted`]); elsewhere the run reports it. `PATHEXT` spellings play
/// no part off Windows.
#[cfg(unix)]
fn executable(path: PathBuf, cwd: &std::path::Path, _extensions: &[String]) -> Option<Candidate> {
	let meta = match std::fs::metadata(&path) {
		Ok(meta) => meta,
		// A path through a directory the user cannot search: `execve` fails
		// with `EACCES`.
		Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
			return Some(Candidate::Denied);
		},
		Err(_) => return None,
	};
	if !runs(&meta) {
		return Some(Candidate::Denied);
	}
	if cfg!(target_os = "linux") {
		interpreted(path, cwd)
	} else {
		Some(Candidate::Runs(path))
	}
}

/// Whether `meta` is a file with an execute bit.
#[cfg(unix)]
fn runs(meta: &std::fs::Metadata) -> bool {
	use std::os::unix::fs::PermissionsExt as _;
	meta.is_file() && meta.permissions().mode() & 0o111 != 0
}

/// Whether `PATH` entries `path` have `name` only as files that cannot be
/// executed (a directory, a file without an execute bit, or a path through an
/// entry the user cannot search): `execvp` then refuses it (`EACCES`). `false`
/// where one entry has an executable file, or none has the name, and on
/// systems without execute bits.
#[cfg(unix)]
fn only_unexecutable(path: &OsStr, cwd: &std::path::Path, name: &OsStr) -> bool {
	let mut denied = false;
	for dir in std::env::split_paths(path) {
		match std::fs::metadata(cwd.join(dir).join(name)) {
			Ok(meta) if runs(&meta) => return false,
			Ok(_) => denied = true,
			Err(error) if error.kind() == io::ErrorKind::PermissionDenied => denied = true,
			Err(_) => {},
		}
	}
	denied
}

#[cfg(not(unix))]
const fn only_unexecutable(_path: &OsStr, _cwd: &std::path::Path, _name: &OsStr) -> bool {
	false
}

/// The executable file `path` as Linux's `execve` takes its `#!`
/// interpreter: `None` where the interpreter is missing (`ENOENT`),
/// [`Candidate::Denied`] where it cannot be executed or is empty (`EACCES`).
/// The interpreter is read as the kernel reads it
/// ([`crate::sys::shebang::exec_interpreter`]), and a relative one is looked
/// up from `cwd`, the directory the command runs in, as the kernel looks it
/// up. A file the kernel refuses with `ENOEXEC` (`execvp` runs it with
/// `/bin/sh`), and any other failure, are left to the run.
#[cfg(unix)]
fn interpreted(path: PathBuf, cwd: &std::path::Path) -> Option<Candidate> {
	use std::os::unix::ffi::OsStrExt as _;

	use crate::sys::shebang;
	let mut head = [0; shebang::HEAD_LEN];
	let Ok(len) = shebang::read_head(&path, &mut head) else {
		return Some(Candidate::Runs(path));
	};
	let head = &head[..len];
	let Some(interpreter) = shebang::exec_interpreter(head) else {
		return Some(Candidate::Runs(path));
	};
	if interpreter.is_empty() {
		return Some(Candidate::Denied);
	}
	let interpreter = cwd.join(OsStr::from_bytes(interpreter));
	match std::fs::metadata(interpreter) {
		Ok(meta) if runs(&meta) => Some(Candidate::Runs(path)),
		Ok(_) => Some(Candidate::Denied),
		Err(error) if error.kind() == io::ErrorKind::NotFound => None,
		Err(_) => Some(Candidate::Runs(path)),
	}
}

/// What `path` names as a command, as the shell's own search finds it
/// ([`crate::sys::pathext::search`]): the file itself, or, missing, the file
/// with `.exe` (Git for Windows' bash finds `java` as `java.exe` whatever
/// `PATHEXT` says, and so do the shell's lookups,
/// [`omp_vfs::msys::with_exe`]); then, unless the name already ends in one
/// of `extensions`, the name spelled with each of them in turn, each also
/// tried as `.exe` (the command's `PATHEXT` for a `PATH` search, so
/// `python3.11` finds `python3.11.exe`, not `python3.exe`; none for a path,
/// which the shell runs as written); `None` for nothing (a directory is
/// passed over).
#[cfg(not(unix))]
fn executable(path: PathBuf, _cwd: &std::path::Path, extensions: &[String]) -> Option<Candidate> {
	crate::sys::pathext::search(&path, extensions, |_| true).map(Candidate::Runs)
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The default tools and extras, and the session command `notify`.
	#[cfg(unix)]
	fn config_with_a_session_command() -> ToolConfig {
		use crate::commands::{
			SessionCommandFuture, SessionCommandHandler, SessionCommandRequest, SessionCommandResult,
			SessionCommands,
		};

		struct Quiet;
		impl SessionCommandHandler for Quiet {
			fn call(&self, _request: SessionCommandRequest) -> SessionCommandFuture {
				Box::pin(async {
					Ok(SessionCommandResult {
						stdout:    String::new(),
						stderr:    String::new(),
						exit_code: 0,
					})
				})
			}
		}
		let config = ToolConfig::default();
		config
			.commands
			.set(Some(SessionCommands::new(["notify".to_owned()], Arc::new(Quiet))));
		config
	}

	#[test]
	fn quoting_survives_single_quotes() {
		let mut out = Vec::new();
		quote(&mut out, b"it's");
		assert_eq!(out, b"'it'\\''s'");
	}

	#[test]
	fn only_shell_names_are_variables() {
		assert!(is_name(b"PATH"));
		assert!(is_name(b"_x1"));
		assert!(!is_name(b"1x"));
		assert!(!is_name(b"a-b"));
		assert!(!is_name(b""));
	}

	/// The lookup refuses a command as `execve` refuses it, before it runs: a
	/// directory or a file without an execute bit cannot be executed, and, on
	/// Linux, a script cannot run when its `#!` interpreter is missing or cannot
	/// be executed itself.
	#[cfg(unix)]
	#[test]
	fn a_command_lookup_fails_as_execve_fails() {
		use std::{io::ErrorKind, os::unix::fs::PermissionsExt as _};

		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		std::fs::create_dir(root.join("d")).unwrap();
		std::fs::write(root.join("noexec"), "#!/bin/sh\necho hi\n").unwrap();
		for (name, text) in [
			("runs", "#!/bin/sh\necho hi\n".to_owned()),
			("badint", "#!/nonexistent/sh\n".to_owned()),
			("badint2", format!("#!{}\n", root.join("noexec").display())),
			("dirint", format!("#!{}\n", root.join("d").display())),
			// An interpreter path longer than the head the kernel reads: the
			// kernel takes the path as cut short and refuses the file with
			// `ENOEXEC`, and `execvp` runs it with `/bin/sh`.
			("long", format!("#!/{}\necho ran \"$@\"\n", "0".repeat(300))),
			// The kernel splits the `#!` line on blanks only, so a carriage
			// return that ends it is part of the interpreter's name: `crlf`
			// names `/bin/sh\r`, which is missing, and `crlfi` names `i\r`,
			// which runs. After a blank, the carriage return is the argument.
			("crlf", "#!/bin/sh\r\necho hi\n".to_owned()),
			("i\r", "#!/bin/sh\necho hi\n".to_owned()),
			("crlfi", format!("#!{}\r\necho hi\n", root.join("i").display())),
			("crlfsp", "#!/bin/sh \r\necho hi\n".to_owned()),
		] {
			let path = root.join(name);
			std::fs::write(&path, text).unwrap();
			std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
		}
		let lookup = Lookup {
			path:    Some(root.display().to_string()),
			pathext: None,
			cwd:     root.to_path_buf(),
			config:  ToolConfig::default(),
		};
		let mut rows = vec![
			("./runs", Ok(())),
			("./d", Err(ErrorKind::PermissionDenied)),
			("./noexec", Err(ErrorKind::PermissionDenied)),
			// Searched on `PATH` as `execvp` searches it.
			("d", Err(ErrorKind::PermissionDenied)),
		];
		// Only on Linux does the lookup read a script's `#!` interpreter.
		if cfg!(target_os = "linux") {
			rows.extend([
				("./badint", Err(ErrorKind::NotFound)),
				("./badint2", Err(ErrorKind::PermissionDenied)),
				("./dirint", Err(ErrorKind::PermissionDenied)),
				("./long", Ok(())),
				("./crlf", Err(ErrorKind::NotFound)),
				("./crlfi", Ok(())),
				("./crlfsp", Ok(())),
				("badint", Err(ErrorKind::NotFound)),
			]);
		}
		for (name, expected) in rows {
			let outcome = lookup
				.program(&ShellCommand::new(vec![name.into()]))
				.map(drop)
				.map_err(|error| error.kind());
			assert_eq!(outcome, expected, "{name}");
		}
	}

	/// The lookup's answer for `name`: `Ok(())` where a command runs.
	fn lookup_outcome(lookup: &Lookup, name: &str) -> Result<(), io::ErrorKind> {
		lookup
			.program(&ShellCommand::new(vec![name.into()]))
			.map(drop)
			.map_err(|error| error.kind())
	}

	/// An empty name is `ENOENT` for `execve`, not each `PATH` directory.
	#[test]
	fn an_empty_command_name_is_not_found() {
		let dir = tempfile::tempdir().unwrap();
		let lookup = Lookup {
			path:    Some(dir.path().display().to_string()),
			pathext: None,
			cwd:     dir.path().to_path_buf(),
			config:  ToolConfig::default(),
		};
		assert_eq!(lookup_outcome(&lookup, ""), Err(io::ErrorKind::NotFound));
	}

	/// Linux resolves a relative `#!` interpreter from the working directory,
	/// refuses an empty one with `EACCES`, and runs a file whose `#!` line
	/// names nothing before its newline with `/bin/sh` (`ENOEXEC`).
	#[cfg(target_os = "linux")]
	#[test]
	fn a_shebang_interpreter_is_looked_up_as_the_kernel_does() {
		use std::{io::ErrorKind, os::unix::fs::PermissionsExt as _};

		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		std::fs::write(root.join("plain"), "data").unwrap();
		for (name, text) in [
			("quiet", "#!/bin/sh\nexit 0\n"),
			("rel-missing", "#!nosuch\n"),
			("rel-denied", "#!./plain\n"),
			("rel-runs", "#!quiet\n"),
			("empty", "#!"),
			("no-name", "#!  \necho hi\n"),
		] {
			let path = root.join(name);
			std::fs::write(&path, text).unwrap();
			std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
		}
		let lookup = Lookup {
			path:    Some(root.display().to_string()),
			pathext: None,
			cwd:     root.to_path_buf(),
			config:  ToolConfig::default(),
		};
		for (name, expected) in [
			("./rel-missing", Err(ErrorKind::NotFound)),
			("./rel-denied", Err(ErrorKind::PermissionDenied)),
			("./rel-runs", Ok(())),
			("./empty", Err(ErrorKind::PermissionDenied)),
			("./no-name", Ok(())),
		] {
			assert_eq!(lookup_outcome(&lookup, name), expected, "{name}");
		}
	}

	/// A builtin of the shell stands in for a program of its name, so `execvp`
	/// refuses it where `PATH` holds that name only as files that cannot run
	/// (`.` is a directory in every entry). What pi adds (tools, extras,
	/// session commands) has no program to stand in for and always runs.
	#[cfg(unix)]
	#[test]
	fn path_refuses_a_shell_builtin_but_never_what_pi_adds() {
		use std::{io::ErrorKind, os::unix::fs::PermissionsExt as _};

		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		for name in ["test", "time", "sort", "notify"] {
			std::fs::create_dir(root.join(name)).unwrap();
		}
		std::fs::write(root.join("printf"), "data").unwrap();
		std::fs::write(root.join("echo"), "#!/bin/sh\n").unwrap();
		std::fs::set_permissions(root.join("echo"), std::fs::Permissions::from_mode(0o755)).unwrap();
		let lookup = Lookup {
			path:    Some(root.display().to_string()),
			pathext: None,
			cwd:     root.to_path_buf(),
			config:  config_with_a_session_command(),
		};
		for (name, expected) in [
			(".", Err(ErrorKind::PermissionDenied)),
			("test", Err(ErrorKind::PermissionDenied)),
			("printf", Err(ErrorKind::PermissionDenied)),
			("echo", Ok(())),
			(":", Ok(())),
			("time", Ok(())),
			("sort", Ok(())),
			("notify", Ok(())),
		] {
			assert_eq!(lookup_outcome(&lookup, name), expected, "{name}");
		}
	}

	/// A `PATH` entry the user cannot search is `EACCES`, which `execvp`
	/// answers when no entry has an executable file of the name.
	#[cfg(unix)]
	#[test]
	fn a_path_entry_the_user_cannot_search_counts_as_denied() {
		use std::{io::ErrorKind, os::unix::fs::PermissionsExt as _};

		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		let blocked = root.join("blocked");
		std::fs::create_dir(&blocked).unwrap();
		std::fs::create_dir(root.join("bin")).unwrap();
		std::fs::write(root.join("bin/found"), "#!/bin/sh\n").unwrap();
		std::fs::set_permissions(root.join("bin/found"), std::fs::Permissions::from_mode(0o755))
			.unwrap();
		std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(0o000)).unwrap();
		// A user that can search anyway (root) has nothing to refuse.
		let refused = std::fs::metadata(blocked.join("x"))
			.is_err_and(|error| error.kind() == ErrorKind::PermissionDenied);
		let both = std::env::join_paths([blocked.as_path(), root.join("bin").as_path()]).unwrap();
		let mut outcomes = Vec::new();
		for (path, name, expected) in [
			(blocked.as_os_str(), "printf", Err(ErrorKind::PermissionDenied)),
			(blocked.as_os_str(), "time", Ok(())),
			(both.as_os_str(), "nosuchcmd", Err(ErrorKind::PermissionDenied)),
			(both.as_os_str(), "found", Ok(())),
			(blocked.as_os_str(), "./blocked/x", Err(ErrorKind::PermissionDenied)),
		] {
			let lookup = Lookup {
				path:    Some(path.to_str().unwrap().to_owned()),
				pathext: None,
				cwd:     root.to_path_buf(),
				config:  ToolConfig::default(),
			};
			outcomes.push((name, lookup_outcome(&lookup, name), expected));
		}
		std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(0o755)).unwrap();
		if !refused {
			eprintln!("skipping: this user can search a directory without permissions");
			return;
		}
		for (name, outcome, expected) in outcomes {
			assert_eq!(outcome, expected, "{name}");
		}
	}

	#[cfg(not(unix))]
	#[test]
	fn a_dotted_name_runs_its_own_exe() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("python3.11.exe"), b"").unwrap();
		std::fs::write(dir.path().join("python3.exe"), b"").unwrap();
		let extensions = crate::sys::pathext::Pathext::parse(None).into_extensions();
		let Some(Candidate::Runs(file)) =
			executable(dir.path().join("python3.11"), dir.path(), &extensions)
		else {
			panic!("python3.11 did not resolve");
		};
		assert_eq!(file, dir.path().join("python3.11.exe"));
		assert!(executable(dir.path().join("missing"), dir.path(), &extensions).is_none());
	}

	/// The lookup reports the file that runs, not the name it was asked
	/// for: off Unix `tool` is `tool.exe`, and the shell runs a path with a
	/// separator as written, so `<dir>/tool` would run nothing. Nothing is
	/// missing; a directory is missing off Unix and refused on Unix, as
	/// `execve` refuses it (`a_command_lookup_fails_as_execve_fails`); on
	/// Unix a file without an execute bit is refused (off Unix there is no
	/// execute bit to read).
	#[test]
	fn a_lookup_reports_the_file_that_runs() {
		let root = tempfile::tempdir().expect("tempdir");
		let dir = root.path();
		let tool = dir.join(if cfg!(windows) { "tool.exe" } else { "tool" });
		std::fs::write(&tool, b"#!/bin/sh\n").expect("tool");
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt as _;
			std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755))
				.expect("executable");
		}
		let found = executable(dir.join("tool"), dir, &[]);
		assert!(matches!(&found, Some(Candidate::Runs(path)) if *path == tool), "{}", tool.display());
		assert!(executable(dir.join("missing"), dir, &[]).is_none());
		#[cfg(unix)]
		assert!(
			matches!(executable(dir.to_path_buf(), dir, &[]), Some(Candidate::Denied)),
			"a directory runs nothing"
		);
		#[cfg(not(unix))]
		assert!(executable(dir.to_path_buf(), dir, &[]).is_none(), "a directory runs nothing");
		#[cfg(unix)]
		{
			std::fs::write(dir.join("notes.txt"), b"plain\n").expect("notes.txt");
			assert!(matches!(executable(dir.join("notes.txt"), dir, &[]), Some(Candidate::Denied)));
		}
	}

	/// A drive-relative name (`C:bin`) is at the working directory on its
	/// drive, a verbatim `\\?\C:\…` one too, else at the drive's root; any
	/// other name joins as before (the controls).
	#[cfg(windows)]
	#[test]
	fn a_drive_relative_name_is_at_the_working_directory_on_its_drive() {
		let at = |cwd: &str, name: &str| at_cwd(Path::new(cwd), OsStr::new(name));
		assert_eq!(at(r"C:\session", "C:bin"), PathBuf::from(r"C:\session\bin"));
		assert_eq!(at(r"c:\session", "C:bin"), PathBuf::from(r"c:\session\bin"));
		assert_eq!(at(r"\\?\C:\session", "C:bin"), PathBuf::from(r"\\?\C:\session\bin"));
		assert_eq!(at(r"C:\session", "D:bin"), PathBuf::from(r"D:\bin"));
		assert_eq!(at(r"\\server\share", "C:bin"), PathBuf::from(r"C:\bin"));
		assert_eq!(at(r"C:\session", "bin"), PathBuf::from(r"C:\session\bin"));
		assert_eq!(at(r"C:\session", r"D:\bin"), PathBuf::from(r"D:\bin"));
	}
}
