//! The root's process ends while in-engine work it left running goes on
//! ([`Shell::leave`]): its background jobs and process substitutions, and
//! after a signal it sent itself the command it ran. zsh and bash exit at
//! once, and the forked children that work stands for run on. obash does
//! the same: it hands the work to a new process of its own binary, which
//! restores the shell from an image and inherits every descriptor the work
//! holds, and exits.
//!
//! The old process brings the shell to a safepoint, images it with its
//! descriptors ([`Shell::hand_over`]) and starts the new process with the
//! image, the descriptors and two pipes ([`ENV`] says where they are). The
//! new process restores the shell and answers `READY` when nothing was
//! lost; it runs nothing until the old process answers `COMMIT`, then ends
//! as the root ended. Without `READY` (the start, the restore or the new
//! process failed) nothing ran twice: the old process says so on standard
//! error and steps the work itself until it ends. Signals stay blocked in
//! both meanwhile: one sent to the process group waits, pending, for the
//! process that runs the work.
//!
//! The same binary continues the shell: `/proc/self/exe` on Linux, so a
//! binary replaced on disk meanwhile does not take over. It gets the old
//! process's command line and command name, as a forked child keeps its
//! parent's, its process group and session, and its environment with
//! [`ENV`] added. It inherits no descriptor but the image, its pipes and
//! the passed host objects: no pipe stays open in it that no work holds.

use std::{
	ffi::{CString, OsStr, OsString},
	fs,
	io::{self, Read, Write},
	os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
	path::{Path, PathBuf},
	ptr,
	task::Context,
	time::{Duration, Instant},
};

use bstr::{BStr, BString};

use super::{
	Callouts, Exit, NativeHost, ProcessOptions, drive, environment,
	relaunch::{
		bits_of_set, block_signals, c_string, environment_with, image_file, pipe, read_image,
		reset_ignored, set_of_bits, set_signal_mask, spawn,
	},
	signals::RuntimeSignals,
	wait_runnable,
};
use crate::{
	bash::{
		Budget, Cx, Engine, EngineConfig, EventMask, File, MemStore, OsHandle, RestoreOpts, Shell,
		Step, Vpid,
	},
	sys::Parker,
};

/// The environment variable that makes a process continue the shell
/// another one handed over, instead of running its command line:
/// `fd=N,slots=N,ignored=N,sigmask=N,clock=N,ppid=N,comm=HEX[,helpers=N]`.
/// From fd `N` on it inherited the image, the write end of the `READY`
/// pipe, the read end of the `COMMIT` pipe, the passed host objects, one
/// per slot, then, with `helpers`, the image of the fork helpers' registry
/// and the `helpers` descriptors it names ([`super::helper`]).
pub const ENV: &str = "PI_SHELL_HANDOFF";

/// How long the old process waits for the new one to answer `READY`.
const READY_WAIT: Duration = Duration::from_secs(30);

/// What [`hand_off`] did.
pub(super) enum Outcome {
	/// Nothing was left running.
	Nothing,
	/// A new process runs the work; this one ends.
	Handed,
	/// The work stays in this process.
	Kept,
}

/// What the old process tells the new one ([`ENV`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Continuation {
	/// The first inherited fd (the image).
	fd:       RawFd,
	/// How many host objects were passed on.
	slots:    u32,
	/// The OS numbers (bit n - 1) of the signals ignored on entry.
	ignored:  u64,
	/// The signal mask to reinstate (bit n - 1) at `COMMIT`.
	sigmask:  u64,
	/// The host clock (`now_ns`) at the image.
	clock_ns: u64,
	/// The shell's `$PPID`: the old process's parent.
	ppid:     u32,
	/// The old process's command name (Linux `comm`, as `ps` and `pgrep`
	/// show it), little-endian and NUL-padded; 0 where there is none.
	comm:     u128,
	/// With fork helpers: how many descriptors follow their registry's
	/// image.
	helpers:  Option<u32>,
}

impl Continuation {
	fn encode(&self) -> String {
		let mut text = format!(
			"fd={},slots={},ignored={},sigmask={},clock={},ppid={},comm={:x}",
			self.fd, self.slots, self.ignored, self.sigmask, self.clock_ns, self.ppid, self.comm
		);
		if let Some(n) = self.helpers {
			text.push_str(&format!(",helpers={n}"));
		}
		text
	}

	fn decode(text: &str) -> Option<Self> {
		let mut c = Self {
			fd:       -1,
			slots:    0,
			ignored:  0,
			sigmask:  0,
			clock_ns: 0,
			ppid:     0,
			comm:     0,
			helpers:  None,
		};
		for field in text.split(',') {
			let (key, value) = field.split_once('=')?;
			if key == "comm" {
				c.comm = u128::from_str_radix(value, 16).ok()?;
				continue;
			}
			let value: u64 = value.parse().ok()?;
			match key {
				"fd" => c.fd = RawFd::try_from(value).ok()?,
				"slots" => c.slots = u32::try_from(value).ok()?,
				"ignored" => c.ignored = value,
				"sigmask" => c.sigmask = value,
				"clock" => c.clock_ns = value,
				"ppid" => c.ppid = u32::try_from(value).ok()?,
				"helpers" => c.helpers = Some(u32::try_from(value).ok()?),
				_ => return None,
			}
		}
		(c.fd > 2).then_some(c)
	}

	/// The fd of the `READY` pipe's write end.
	const fn ready(&self) -> RawFd {
		self.fd + 1
	}

	/// The fd of the `COMMIT` pipe's read end.
	const fn commit(&self) -> RawFd {
		self.fd + 2
	}

	/// The fd of passed host object `slot`.
	const fn slot(&self, slot: u32) -> RawFd {
		self.fd + 3 + slot as RawFd
	}

	/// The fd of the helpers' image, after the host objects.
	const fn helpers_image(&self) -> RawFd {
		self.slot(self.slots)
	}

	/// The fd of the helpers' descriptor `n`.
	const fn helper_fd(&self, n: u32) -> RawFd {
		self.helpers_image() + 1 + n as RawFd
	}
}

/// Where the work goes, and where a failure to hand it over is told.
pub(super) struct To<'a> {
	/// The binary the new process runs.
	pub exe:  PathBuf,
	/// The shell's name, for the diagnostic.
	pub name: &'a BStr,
	/// Where the diagnostic goes.
	pub diag: &'a mut dyn Write,
}

impl<'a> To<'a> {
	/// This binary, diagnostics to standard error.
	pub(super) fn this_binary(name: &'a BStr, diag: &'a mut dyn Write) -> io::Result<Self> {
		let exe = if cfg!(target_os = "linux") {
			PathBuf::from("/proc/self/exe")
		} else {
			std::env::current_exe()?
		};
		Ok(Self { exe, name, diag })
	}
}

/// Hand what the root left running ([`Shell::outlived`]) to a new process
/// of `to`'s binary.
pub(super) fn hand_off(
	host: &mut NativeHost,
	store: &mut MemStore,
	shell: &mut Shell,
	root: Vpid,
	parker: &mut Parker,
	callouts: &mut Callouts,
	to: To<'_>,
) -> Outcome {
	if !shell.outlived(&mut Cx { host: &mut *host, store: &mut *store }) {
		return Outcome::Nothing;
	}
	let Ok(sigmask) = block_signals() else {
		return Outcome::Kept;
	};
	if true {
		let _ = set_signal_mask(sigmask);
		return Outcome::Kept;
	}
	// The signals caught before the block are the shell's to take first.
	NativeHost::dispatch_signals(&shell.control(), root);
	let outcome = 'tries: {
		for _ in 0..HAND_TRIES {
			if !safepoint(host, store, shell, root, parker, callouts, true) {
				break 'tries Outcome::Nothing;
			}
			match still_helpers(host, store, shell, root, parker, callouts) {
				Some(true) => break 'tries hand_over(host, store, shell, parker, sigmask, to),
				Some(false) => break 'tries Outcome::Nothing,
				// A start went out, or signals kept coming: the helpers run
				// again, and so does the work, to a new safepoint.
				None => {},
			}
		}
		Outcome::Kept
	};
	// Handed: this process runs no more shell code, and takes no signal
	// but the one it may die of ([`super::Exit::end`]).
	if !matches!(outcome, Outcome::Handed) {
		let _ = set_signal_mask(sigmask);
	}
	outcome
}

/// How many safepoints [`hand_off`] tries to still the helpers at
/// ([`still_helpers`]) before the work stays here.
const HAND_TRIES: u32 = 4;

/// How many new safepoints [`still_helpers`] steps to for the signals the
/// helpers relayed before they stood still.
const STILL_TRIES: u32 = 4;

/// Still the fork helpers ([`NativeHost::freeze_helpers`]) at a safepoint
/// whose image holds each signal they relayed: those not yet taken go to
/// the shell, which takes them at a new safepoint, the helpers still
/// still. `Some(false)`: nothing is left running by then; `None`: they run
/// on (a start in flight, or signals that kept coming), and so does the
/// work here.
fn still_helpers(
	host: &mut NativeHost,
	store: &mut MemStore,
	shell: &mut Shell,
	root: Vpid,
	parker: &mut Parker,
	callouts: &mut Callouts,
) -> Option<bool> {
	host.freeze_helpers().ok()?;
	for _ in 0..STILL_TRIES {
		NativeHost::dispatch_signals(&shell.control(), root);
		if !shell.control().has_signals() {
			return Some(true);
		}
		if !safepoint(host, store, shell, root, parker, callouts, false) {
			host.thaw_helpers();
			return Some(false);
		}
		// A trap started a program: its answer waits in the helper's socket.
		if shell.starts_in_flight() {
			break;
		}
	}
	host.thaw_helpers();
	None
}

/// Image `shell`, at a safepoint with the helpers still
/// ([`still_helpers`]), and start the new process with it; `sigmask` is
/// the mask it reinstates at `COMMIT`. On [`Outcome::Kept`] the helpers run
/// on.
fn hand_over(
	host: &mut NativeHost,
	store: &mut MemStore,
	shell: &mut Shell,
	parker: &mut Parker,
	sigmask: u64,
	to: To<'_>,
) -> Outcome {
	let outcome = image_and_start(host, store, shell, parker, sigmask, to);
	match outcome {
		Outcome::Handed => host.helpers_handed(),
		_ => host.thaw_helpers(),
	}
	outcome
}

/// [`hand_over`]'s image and start.
fn image_and_start(
	host: &mut NativeHost,
	store: &mut MemStore,
	shell: &mut Shell,
	parker: &mut Parker,
	sigmask: u64,
	to: To<'_>,
) -> Outcome {
	let Ok(Some((report, handles))) =
		shell.hand_over(&mut Cx { host: &mut *host, store: &mut *store })
	else {
		return Outcome::Kept;
	};
	// An external, a task or host I/O in flight stays with this process.
	if !report.lost.is_empty() {
		return Outcome::Kept;
	}
	settle(parker, shell);
	let _ = host.flush();
	let _ = io::stdout().flush();
	let _ = io::stderr().flush();
	let Ok(helpers) = host.helpers_image() else {
		return Outcome::Kept;
	};
	let cont = |fd| Continuation {
		fd,
		slots: handles.len() as u32,
		ignored: bits_of_set(host.entry_ignored()),
		sigmask,
		clock_ns: crate::bash::Host::now_ns(&*host),
		ppid: crate::bash::Host::ppid(&*host),
		comm: own_comm(),
		helpers: helpers.as_ref().map(|(_, fds)| fds.len() as u32),
	};
	let streams = shell.std_held();
	let started = start(&to.exe, &store.to_bytes(), &handles, helpers.as_ref(), streams, cont);
	match started.and_then(Successor::commit) {
		Ok(()) => Outcome::Handed,
		Err(err) => {
			let mut line = BString::from(to.name.to_vec());
			line.extend_from_slice(
				format!(": cannot start a process for the jobs still running: {err}\n").as_bytes(),
			);
			let _ = to.diag.write_all(&line);
			Outcome::Kept
		},
	}
}

/// Step `shell` to a safepoint ([`Step::SuspendReady`]); `false` when
/// nothing is left running by then. With `answer`, the helpers run, and
/// each start in flight is answered first ([`answer_starts`]).
fn safepoint(
	host: &mut NativeHost,
	store: &mut MemStore,
	shell: &mut Shell,
	root: Vpid,
	parker: &mut Parker,
	callouts: &mut Callouts,
	answer: bool,
) -> bool {
	// Each vproc the root started last has its first turn before the image
	// ([`Shell::has_fresh`]): a job's own redirections (`{ …; } >/dev/null &`)
	// are made, so a stream it gave up goes with no process
	// ([`Shell::std_held`]).
	for _ in 0..FIRST_TURNS {
		if !shell.has_fresh() {
			break;
		}
		callouts.poll(shell, host, store);
		match shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default()) {
			Step::Done { run, status } => callouts.on_done(shell, run, status),
			Step::Call { id, call } => callouts.on_call(shell, host, store, id, call),
			Step::Yield => parker.poll_exits(),
			Step::Idle => return false,
			Step::Blocked | Step::Paused | Step::SuspendReady => break,
		}
	}
	if answer && !answer_starts(host, store, shell, root, parker, callouts) {
		return false;
	}
	shell.control().request_suspend();
	loop {
		callouts.poll(shell, host, store);
		match shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default()) {
			Step::SuspendReady => {
				return shell.outlived(&mut Cx { host: &mut *host, store: &mut *store });
			},
			Step::Done { run, status } => callouts.on_done(shell, run, status),
			Step::Call { id, call } => callouts.on_call(shell, host, store, id, call),
			Step::Blocked | Step::Paused => wait_runnable(parker, shell, root, callouts),
			Step::Yield => parker.poll_exits(),
			Step::Idle => return false,
		}
	}
}

/// The steps [`safepoint`] gives the vprocs that had no turn yet: each
/// step runs a slice of every runnable vproc, so one is enough but for the
/// vprocs those turns start.
const FIRST_TURNS: usize = 8;

/// Step `shell` until no start a fork's process was asked for waits for
/// its answer ([`Shell::starts_in_flight`], [`NativeHost::helpers_starting`]):
/// its program may run already, so the start is neither asked for again
/// nor left to this process. At most [`STARTS_WAIT`]; a start still in
/// flight then keeps the work here ([`image_and_start`]). `false` when
/// nothing is left running.
fn answer_starts(
	host: &mut NativeHost,
	store: &mut MemStore,
	shell: &mut Shell,
	root: Vpid,
	parker: &mut Parker,
	callouts: &mut Callouts,
) -> bool {
	let deadline = Instant::now() + STARTS_WAIT;
	while (shell.starts_in_flight() || host.helpers_starting()) && Instant::now() < deadline {
		callouts.poll(shell, host, store);
		match shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default()) {
			Step::Done { run, status } => callouts.on_done(shell, run, status),
			Step::Call { id, call } => callouts.on_call(shell, host, store, id, call),
			Step::Yield => parker.poll_exits(),
			Step::Idle => return false,
			Step::Blocked | Step::Paused | Step::SuspendReady => {
				let ctl = shell.control();
				NativeHost::dispatch_signals(&ctl, root);
				let waker = parker.waker().clone();
				let mut cx = Context::from_waker(&waker);
				if ctl.poll_runnable(&mut cx).is_pending() && !callouts.rung() {
					parker.park(Duration::from_millis(50));
				}
			},
		}
	}
	true
}

/// How long [`answer_starts`] waits.
const STARTS_WAIT: Duration = Duration::from_secs(10);

/// Park until every write the shell handed to a writer thread is out
/// ([`Shell::poll_settled`]): the new process writes after it.
fn settle(parker: &mut Parker, shell: &Shell) {
	let waker = parker.waker().clone();
	let mut cx = Context::from_waker(&waker);
	while shell.poll_settled(&mut cx).is_pending() {
		parker.park(Duration::from_millis(50));
	}
}

/// The new process, started and not yet committed to.
struct Successor {
	pid:    libc::pid_t,
	ready:  fs::File,
	commit: fs::File,
}

impl Successor {
	/// Wait for `READY`, then answer `COMMIT`: from now on the new process
	/// runs the work. On failure it is killed and reaped, having run
	/// nothing.
	fn commit(mut self) -> io::Result<()> {
		let answer = self.wait_ready().and_then(|()| self.commit.write_all(b"C"));
		if answer.is_err() {
			// SAFETY: plain kill and waitpid of this process's own child.
			unsafe {
				libc::kill(self.pid, libc::SIGKILL);
				libc::waitpid(self.pid, ptr::null_mut(), 0);
			}
		}
		answer
	}

	/// `READY` within [`READY_WAIT`].
	fn wait_ready(&mut self) -> io::Result<()> {
		let deadline = Instant::now() + READY_WAIT;
		loop {
			let left = deadline.saturating_duration_since(Instant::now());
			if left.is_zero() {
				return Err(io::Error::new(io::ErrorKind::TimedOut, "it did not answer"));
			}
			let mut poll =
				libc::pollfd { fd: self.ready.as_raw_fd(), events: libc::POLLIN, revents: 0 };
			let ms = libc::c_int::try_from(left.as_millis()).unwrap_or(libc::c_int::MAX);
			// SAFETY: one valid pollfd.
			match unsafe { libc::poll(&raw mut poll, 1, ms) } {
				0 => continue,
				n if n < 0 => {
					let err = io::Error::last_os_error();
					if err.kind() == io::ErrorKind::Interrupted {
						continue;
					}
					return Err(err);
				},
				_ => {},
			}
			let mut byte = [0u8];
			return match self.ready.read(&mut byte) {
				Ok(1) if byte[0] == b'R' => Ok(()),
				Ok(_) => Err(io::Error::new(io::ErrorKind::UnexpectedEof, "it ended first")),
				Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
				Err(err) => Err(err),
			};
		}
	}
}

/// Start the new process, of binary `exe`, with `image`, the passed
/// `handles` and the fork helpers' image and descriptors (`helpers`),
/// keeping the standard streams `streams` marks ([`Shell::std_held`]);
/// `cont` gives the continuation for the first fd it inherits.
fn start(
	exe: &Path,
	image: &[u8],
	handles: &[OsHandle],
	helpers: Option<&(Vec<u8>, Vec<OwnedFd>)>,
	streams: [bool; 3],
	cont: impl FnOnce(RawFd) -> Continuation,
) -> io::Result<Successor> {
	let image = image_file(image)?;
	let helpers_image = helpers.map(|(bytes, _)| image_file(bytes)).transpose()?;
	let (ready_r, ready_w) = pipe()?;
	let (commit_r, commit_w) = pipe()?;
	let sources: Vec<RawFd> = [image.as_raw_fd(), ready_w.as_raw_fd(), commit_r.as_raw_fd()]
		.into_iter()
		.chain(handles.iter().map(|h| h.0 as RawFd))
		.chain(helpers_image.iter().map(AsRawFd::as_raw_fd))
		.chain(
			helpers
				.into_iter()
				.flat_map(|(_, fds)| fds.iter().map(AsRawFd::as_raw_fd)),
		)
		.collect();
	// Above every source, so that no dup2 replaces one still to be read.
	let first = sources.iter().copied().max().unwrap_or(2).max(9) + 1;
	let cont = cont(first);
	let exe = c_string(exe.as_os_str().to_owned())?;
	let argv: Vec<CString> = std::env::args_os()
		.map(c_string)
		.collect::<io::Result<_>>()?;
	let envp = environment_with(ENV, OsString::from(format!("{ENV}={}", cont.encode())))?;
	let pid = spawn(&exe, &argv, &envp, &sources, first, false, streams)?;
	drop((image, helpers_image, ready_w, commit_r));
	Ok(Successor { pid, ready: ready_r.into(), commit: commit_w.into() })
}

/// Continue the shell the process named in [`ENV`] (`text`) handed over,
/// and end as the last of its work ends. Before `READY` any failure ends
/// the process silently, having run nothing: the old process says so and
/// keeps the work.
pub(super) fn resume(text: &OsStr, opts: ProcessOptions) -> Exit {
	let Some(cont) = text.to_str().and_then(Continuation::decode) else {
		eprintln!("{ENV}: not a continuation: {}", text.to_string_lossy());
		return Exit::with_status(2);
	};
	set_comm(cont.comm);
	// The runtime gets its dispositions back last, as in `run`.
	let _runtime = if opts.embedded {
		match RuntimeSignals::reset() {
			Ok(saved) => Some(saved),
			Err(_) => return Exit::with_status(2),
		}
	} else {
		None
	};
	// Until `COMMIT` the work is the old process's: a program this one
	// restores, and drops as it gives up, tells the helpers nothing and
	// runs on ([`super::helper::staged`]).
	super::helper::staged(true);
	let Some((mut host, mut store, mut shell, ready, commit)) = restore(cont, opts) else {
		return Exit::with_status(2);
	};
	let root = Vpid(EngineConfig::default().vpid_base);
	// The helpers' readers and watcher start before `READY`, held until
	// `COMMIT` (what the helpers report is the old process's until then):
	// one that cannot start leaves the work to the old process.
	if host.resume_helpers().is_err() {
		return Exit::with_status(2);
	}
	if answer(ready, commit).is_err() {
		return Exit::with_status(2);
	}
	super::helper::staged(false);
	// Only now this process reads the helpers and takes the changes the
	// image held: before `COMMIT` the old one may keep the work, and what
	// it has not read.
	if let Err(err) = host.resume_helpers() {
		eprintln!("obash: cannot watch the processes of the subshells: {err}");
	}
	// It runs only what the root left: each signal that would end that
	// work with this process is caught for it ([`NativeHost::root_left`]),
	// before one that waited, blocked, is taken.
	host.root_left();
	let _ = set_signal_mask(cont.sigmask);
	NativeHost::dispatch_signals(&shell.control(), root);
	let mut parker = Parker::new();
	let mut callouts = Callouts::new(&parker);
	drive(&mut host, &mut store, &mut shell, None, root, &mut parker, &mut callouts);
	drop(shell);
	let _ = io::stdout().flush();
	Exit::with_status(0)
}

/// The shell restored from the image, with the `READY` and `COMMIT` pipe
/// ends; `None` when anything is missing or was lost.
fn restore(
	cont: Continuation,
	opts: ProcessOptions,
) -> Option<(NativeHost, MemStore, Shell, fs::File, fs::File)> {
	let bytes = read_image(cont.fd).ok()?;
	let ready = adopt(cont.ready())?;
	let commit = adopt(cont.commit())?;
	let passed: Vec<Option<Box<dyn File>>> = (0..cont.slots)
		.map(|slot| {
			adopt(cont.slot(slot)).map(|f| Box::new(crate::sys::StdFile::new(f)) as Box<dyn File>)
		})
		.collect();
	reset_ignored(cont.ignored).ok()?;
	let ignored = set_of_bits(cont.ignored);
	let mut host = NativeHost::new(None, false, Vec::new(), ignored, cont.clock_ns, opts.embedded);
	host.continue_from(passed, cont.ppid);
	if let Some(n) = cont.helpers {
		let image = read_image(cont.helpers_image()).ok()?;
		let fds: Vec<OwnedFd> = (0..n)
			.map(|i| adopt(cont.helper_fd(i)).map(OwnedFd::from))
			.collect::<Option<_>>()?;
		host.continue_helpers(&image, fds).ok()?;
	}
	if let Some(order) = opts.extras {
		let env: Vec<_> = environment()
			.into_iter()
			.filter(|(k, _)| k != ENV)
			.collect();
		host.offer_extras(&env, order);
	}
	let cfg = EngineConfig::default();
	let mut store = MemStore::from_bytes(&bytes).ok()?;
	let (mut shell, report) = Shell::restore(
		&Engine::new(cfg),
		&mut Cx { host: &mut host, store: &mut store },
		RestoreOpts::default(),
	)
	.ok()?;
	if !report.lost.is_empty() {
		return None;
	}
	host.bind_signals(shell.control(), Vpid(cfg.vpid_base));
	shell.set_event_mask(EventMask::NONE);
	Some((host, store, shell, ready, commit))
}

/// Answer `READY`, then wait for `COMMIT`.
fn answer(mut ready: fs::File, mut commit: fs::File) -> io::Result<()> {
	ready.write_all(b"R")?;
	drop(ready);
	let mut byte = [0u8];
	loop {
		return match commit.read(&mut byte) {
			Ok(1) if byte[0] == b'C' => Ok(()),
			Ok(_) => Err(io::ErrorKind::UnexpectedEof.into()),
			Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
			Err(err) => Err(err),
		};
	}
}

/// Take over inherited `fd` (close-on-exec from now on); `None` when it is
/// not open.
fn adopt(fd: RawFd) -> Option<fs::File> {
	// SAFETY: F_GETFD only reads the descriptor flags.
	if unsafe { libc::fcntl(fd, libc::F_GETFD) } == -1 {
		return None;
	}
	// SAFETY: F_SETFD sets the descriptor flags.
	unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
	// SAFETY: the old process opened `fd` for this one alone; nothing in
	// this process owns it.
	Some(unsafe { fs::File::from_raw_fd(fd) })
}

/// This process's command name ([`Continuation::comm`]); 0 where the
/// system keeps none apart from the executable's name.
pub(super) fn own_comm() -> u128 {
	#[cfg(target_os = "linux")]
	if let Ok(mut name) = fs::read("/proc/self/comm") {
		if name.last() == Some(&b'\n') {
			name.pop();
		}
		let mut bytes = [0u8; 16];
		let n = name.len().min(15);
		bytes[..n].copy_from_slice(&name[..n]);
		return u128::from_le_bytes(bytes);
	}
	0
}

/// Take command name `comm` ([`own_comm`]), if there is one: executing
/// `/proc/self/exe` named this process `exe`. The process's own name, set
/// on its main thread, whichever thread this is.
pub(super) fn set_comm(comm: u128) {
	#[cfg(target_os = "linux")]
	if comm != 0 {
		let bytes = comm.to_le_bytes();
		let name = bytes.split(|&b| b == 0).next().unwrap_or_default();
		let _ = fs::write("/proc/self/comm", name);
	}
	#[cfg(not(target_os = "linux"))]
	let _ = comm;
}

#[cfg(test)]
mod tests {
	use std::path::Path;

	use bstr::BStr;

	use super::{Continuation, Outcome, To, hand_off};
	use crate::{
		bash::{Cx, Engine, EngineConfig, EventMask, MemStore, Script, Shell, SigSet, Vpid},
		process::{Callouts, NativeHost, drive},
		sys::Parker,
		testkit::fault::skeleton_init,
	};

	/// Run `script` as a process shell does, its root to its end, then hand
	/// what it left running to a new process of `exe`; once `hand_off`
	/// returned, make `release`, which that work may wait for, and step on
	/// what stayed here. What `hand_off` did, and its diagnostic.
	fn handed_to(exe: &Path, script: &str, release: &Path) -> (Outcome, String) {
		// Embedded: this test process has threads of its own.
		let mut host = NativeHost::new(None, false, Vec::new(), SigSet::EMPTY, 0, true);
		let cfg = EngineConfig::default();
		let engine = Engine::new(cfg);
		let mut store = MemStore::new();
		let mut shell =
			Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
				.expect("create the shell");
		shell.set_event_mask(EventMask::NONE);
		let root = Vpid(cfg.vpid_base);
		let run = shell.submit(Script::command(script.as_bytes().to_vec()));
		let mut parker = Parker::new();
		let mut callouts = Callouts::new(&parker);
		let status =
			drive(&mut host, &mut store, &mut shell, Some(run), root, &mut parker, &mut callouts);
		assert_eq!(status, 0, "the root of {script:?} ends with 0");
		shell.leave();
		let mut diag = Vec::new();
		let to = To { exe: exe.to_owned(), name: BStr::new("bash"), diag: &mut diag };
		let outcome =
			hand_off(&mut host, &mut store, &mut shell, root, &mut parker, &mut callouts, to);
		std::fs::write(release, b"").expect("release the job");
		if matches!(outcome, Outcome::Kept) {
			drive(&mut host, &mut store, &mut shell, None, root, &mut parker, &mut callouts);
		}
		(outcome, String::from_utf8_lossy(&diag).into_owned())
	}

	/// A job that waits for `release`, then writes `bg` to `out`.
	fn waiting_job(release: &Path, out: &Path) -> String {
		format!(
			"{{ while [ ! -e '{}' ]; do :; done; echo bg > '{}'; }} & :",
			release.display(),
			out.display()
		)
	}

	#[test]
	fn a_process_that_ends_before_ready_leaves_the_work_here_and_says_so() {
		let dir = tempfile::tempdir().expect("a temporary directory");
		let (release, out) = (dir.path().join("release"), dir.path().join("out"));
		let (outcome, diag) =
			handed_to(Path::new("/usr/bin/false"), &waiting_job(&release, &out), &release);
		assert!(matches!(outcome, Outcome::Kept), "the work stays");
		assert_eq!(diag, "bash: cannot start a process for the jobs still running: it ended first\n");
		assert_eq!(std::fs::read_to_string(&out).expect("the job's output"), "bg\n");
	}

	#[test]
	fn a_binary_that_cannot_start_leaves_the_work_here_and_says_so() {
		let dir = tempfile::tempdir().expect("a temporary directory");
		let (release, out) = (dir.path().join("release"), dir.path().join("out"));
		let missing = dir.path().join("missing");
		let (outcome, diag) = handed_to(&missing, &waiting_job(&release, &out), &release);
		assert!(matches!(outcome, Outcome::Kept), "the work stays");
		assert!(
			diag.starts_with(
				"bash: cannot start a process for the jobs still running: No such file or directory"
			),
			"{diag:?}"
		);
		assert_eq!(std::fs::read_to_string(&out).expect("the job's output"), "bg\n");
	}

	#[test]
	fn a_root_that_leaves_nothing_running_starts_no_process() {
		let dir = tempfile::tempdir().expect("a temporary directory");
		let release = dir.path().join("release");
		// A start would fail and say so: nothing is said.
		let (outcome, diag) =
			handed_to(Path::new("/usr/bin/false"), "echo main >/dev/null", &release);
		assert!(matches!(outcome, Outcome::Nothing), "nothing was left running");
		assert_eq!(diag, "");
	}

	#[test]
	fn a_continuation_survives_its_environment_variable() {
		let cont = Continuation {
			fd:       12,
			slots:    3,
			ignored:  1 << 2,
			sigmask:  1 << 9,
			clock_ns: 77,
			ppid:     4242,
			comm:     u128::from_le_bytes(*b"obash\0\0\0\0\0\0\0\0\0\0\0"),
			helpers:  None,
		};
		assert_eq!(Continuation::decode(&cont.encode()), Some(cont));
		assert_eq!((cont.ready(), cont.commit(), cont.slot(0), cont.slot(2)), (13, 14, 15, 17));
		// The helpers' image follows the host objects, their descriptors it.
		let cont = Continuation { helpers: Some(2), ..cont };
		assert!(cont.encode().ends_with(",helpers=2"), "{}", cont.encode());
		assert_eq!(Continuation::decode(&cont.encode()), Some(cont));
		assert_eq!((cont.helpers_image(), cont.helper_fd(0), cont.helper_fd(1)), (18, 19, 20));
		// A standard stream is never the image; an unknown key is no
		// continuation.
		assert_eq!(Continuation::decode("fd=2,slots=0,ignored=0,sigmask=0,clock=0"), None);
		assert_eq!(Continuation::decode("fd=12,bogus=1"), None);
	}
}
