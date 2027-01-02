//! Host plumbing for utility builtins (`cat`, `grep`, `sed`, `ls`, …).
//!
//! These builtins are ports of standalone command-line utilities: synchronous
//! programs that read `argv`, talk to fd 0/1/2, resolve relative paths against
//! the current directory, and exit with a status. [`Host`] hands them exactly
//! that view of the shell they run inside — as a value, threaded explicitly —
//! so no process-global or thread-local I/O state is involved: output lands on
//! the command's (possibly redirected or piped) file descriptors and relative
//! paths resolve against the *shell's* working directory rather than the host
//! process's.
//!
//! A utility implements [`Utility`]: a `clap` argument model plus a synchronous
//! [`Utility::run`] body (or [`AsyncUtility`], with an `async` body awaited on
//! the calling task). [`run_utility`] and [`run_async_utility`] drive one from
//! an [`Invocation`]:
//!
//! 1. they parse `argv`, rendering `--help`/`--version` on stdout and usage
//!    errors on stderr with the utility's own exit status,
//! 2. run a synchronous body on a blocking thread, so a slow utility never
//!    stalls the async runtime and concurrent pipeline stages stay isolated,
//! 3. observe the invocation's cancellation token (abort/`timeout`), and
//! 4. contain panics at the builtin boundary instead of taking down the
//!    long-lived host process.
//!
//! Paths go through [`ShellPaths`], which also maps descriptor paths
//! (`/dev/stdin`, `/dev/fd/63` from `diff <(a) <(b)`, `/dev/tty`) onto the
//! *shell's* descriptors: the builtin shares the host process, whose own fd 0
//! is the host's terminal.

// The whole module is API consumed by the feature-gated utility modules; a build
// with no utility features enabled legitimately uses none of it.
#![allow(dead_code, reason = "consumed by the feature-gated utility modules")]

use std::{
	cell::Cell,
	collections::HashMap,
	ffi::{OsStr, OsString},
	future::poll_fn,
	io::{self, BufWriter, LineWriter, Read, Write},
	panic::{AssertUnwindSafe, catch_unwind},
	path::{Path, PathBuf},
	pin::pin,
	sync::{
		Arc, OnceLock,
		atomic::{AtomicBool, AtomicI32, Ordering},
	},
	time::{Duration, Instant},
};

use futures::{
	FutureExt,
	future::BoxFuture,
	stream::{FuturesUnordered, StreamExt},
};
use parking_lot::Mutex;
use omp_vfs::{BlockingFs, Metadata, absolute_path};
use tokio_util::sync::CancellationToken;

use crate::openfile::DescriptorPath;
use crate::{
	openfile::{self, Fd, OpenFile},
	speech::SpeechHost,
	stdio::{AsyncOut, Source},
};

/// A command-line utility implemented as a shell builtin.
///
/// Implementors supply the `clap` argument model (via `derive(Parser)`, or
/// [`matches_parser!`] for builder-style definitions) and a synchronous body.
/// Register with a `utility` row of the extras table (`src/extras.rs`).
pub(crate) trait Utility: clap::Parser + Send + Sync + 'static {
	/// Program name, used in diagnostics (`sed: -e expression #1: …`).
	const NAME: &'static str;

	/// Exit status for a usage error. Most GNU utilities use 1; the
	/// `ls`/`grep`/`cmp` families reserve 1 for "differences found" and use 2.
	const USAGE_ERROR: u8 = 1;

	/// Whether the utility runs command lines through [`Host::run_command`] or
	/// [`Host::spawn_command`] (`xargs`, `find -exec`, `ifne`). The adapter then
	/// forks subshells of the invoking shell to serve them; every other utility
	/// skips that cost.
	const RUNS_COMMANDS: bool = false;

	/// Whether the utility handles cancellation like a process that catches
	/// SIGINT/SIGTERM/SIGHUP: once the shell cancels it (abort, `timeout`), it
	/// still reports its own exit status and its final diagnostics (`rsync`'s
	/// `received SIGINT, SIGTERM, or SIGHUP (code 20)` trailer). The adapter
	/// then awaits the body's status instead of reporting 130, and output
	/// written after the cancellation is not dropped. The body must still end
	/// promptly once [`Host::is_cancelled`] turns true. Every other utility
	/// keeps the default: killed silently with status 130.
	const OWNS_CANCELLATION: bool = false;

	/// Whether the utility asks [`Host::path_is_stdout`] (`rg`, which must not
	/// read the file its own output lands in). Only then does the host keep a
	/// handle on stdout's identity; every other utility skips the dup.
	const CHECKS_STDOUT_PATH: bool = false;

	/// Whether an option this utility does not implement is handed to `PATH`'s
	/// program of the same name (`ps --forest`, `tar --hard-dereference`). Set
	/// `false` when the utility implements the complete option set of its
	/// command, so the host program can only be a different tool (BSD
	/// `basename` on macOS) and the utility reports the option itself.
	const DEFERS_TO_PATH: bool = true;

	/// Rewrites raw `argv` before clap parses it.
	///
	/// A few utilities accept syntax clap cannot model — GNU's obsolete
	/// `head -5` count form, for instance. `argv[0]` is the command name.
	/// Returning `Err(message)` reports `<name>: <message>` on stderr and exits
	/// with [`Utility::USAGE_ERROR`]. The default is the identity.
	fn rewrite_argv(argv: Vec<OsString>) -> Result<Vec<OsString>, String> {
		Ok(argv)
	}

	/// Runs the utility to completion, returning its exit status.
	///
	/// Called on a blocking thread, so blocking reads, `rayon`, and long
	/// filesystem walks are all fine. Long-running loops should poll
	/// [`Host::is_cancelled`] so shell abort/`timeout` is observed promptly.
	fn run(self, host: &mut Host) -> i32;
}

/// A command-line utility whose body is `async`, awaited directly on the
/// calling task by [`run_async_utility`] (no blocking thread).
///
/// The constants and [`AsyncUtility::rewrite_argv`] mean what they do for
/// [`Utility`]. The body is dropped when the shell cancels the utility, so it
/// needs no polling of [`Host::is_cancelled`]; it MUST NOT block. Its output
/// is memory-backed: writes to [`Host::stdout_writer`] and [`Host::stderr`]
/// are delivered by [`Host::flush_output`] (called at unit boundaries) and by
/// the adapter when the body ends, and stdin is read with
/// [`Host::read_stdin`] or [`Host::read_stdin_to_end`]. Register with an
/// `async_utility` row of the extras table (`src/extras.rs`).
pub(crate) trait AsyncUtility: clap::Parser + Send + Sync + 'static {
	/// Program name, used in diagnostics.
	const NAME: &'static str;

	/// Exit status for a usage error; see [`Utility::USAGE_ERROR`].
	const USAGE_ERROR: u8 = 1;

	/// Whether the body runs command lines through [`Host::run_command_async`]
	/// or [`Host::spawn_command_async`].
	const RUNS_COMMANDS: bool = false;

	/// Whether the body asks [`Host::path_is_stdout`].
	const CHECKS_STDOUT_PATH: bool = false;

	/// Rewrites raw `argv` before clap parses it; see [`Utility::rewrite_argv`].
	fn rewrite_argv(argv: Vec<OsString>) -> Result<Vec<OsString>, String> {
		Ok(argv)
	}

	/// Runs the utility to completion, returning its exit status.
	fn run(self, host: &mut Host) -> impl Future<Output = i32> + Send;
}

/// The shell as a utility builtin sees it: standard streams, working
/// directory, exported environment, cancellation, and accumulated exit status.
///
/// The three streams are public fields rather than accessors so a utility can
/// hold `&mut` borrows of two of them at once (reading stdin while writing
/// stdout is the common case).
pub(crate) struct Host {
	/// Standard input. Reads observe cancellation, so a blocked pipe read
	/// fails with the cancellation error on abort instead of hanging the shell.
	pub stdin:  Stdin,
	/// Standard output; the null device when fd 1 is closed. Raw: utilities
	/// with bulk output buffer it themselves via [`Host::stdout_writer`].
	pub stdout: OpenFile,
	/// Standard error, buffered with the destination-aware policy of
	/// [`StreamWriter`]; the null device when fd 2 is closed. When fd 2 shares
	/// fd 1's destination (`2>&1`, or the default capture pipe), this is the
	/// same serialized writer [`Host::stdout_writer`] returns, so interleaving
	/// follows write order exactly.
	pub stderr: StreamWriter,
	/// Whether stdout is a regular file, sampled before the SIGPIPE guard hid
	/// its descriptor; picks [`Host::stdout_writer`]'s buffering.
	stdout_is_file:        bool,
	/// Unwrapped stdout retained for provider-aware self-read detection; only
	/// kept for [`Utility::CHECKS_STDOUT_PATH`] utilities.
	stdout_handle:         Option<OpenFile>,
	/// Read on first use through the handle's async API (see
	/// [`Host::stdout_file`]).
	stdout_metadata:       OnceLock<Option<Metadata>>,
	/// The effective umask, read once per invocation (see [`Host::umask`]).
	umask:                 OnceLock<u32>,

	name:                  String,
	paths:                 ShellPaths,
	env:                   HashMap<String, String>,
	cancel:                Arc<AtomicBool>,
	exit_code:             i32,
	stdin_is_search_input: bool,
	/// The shared stdout/stderr writer when both fds point at one
	/// destination; `None` when they diverge.
	merged_out:            Option<Arc<Mutex<StreamWriter>>>,
	/// Emulated SIGPIPE state shared with every guarded stream handed out by
	/// this host; see [`Sigpipe`].
	sigpipe:               Arc<Sigpipe>,
	/// Requests to the adapter's [`CommandRunner`]; `None` unless the utility
	/// set [`Utility::RUNS_COMMANDS`].
	commands:              Option<CommandLink>,
	/// Raised when the utility reports an error yet goes on; `None` when the
	/// shell asked for no such report.
	reported_error:        Option<Arc<AtomicBool>>,
	/// The embedding application's speech synthesizer; `None` when it has
	/// none.
	speech:                Option<Arc<dyn SpeechHost>>,
	/// Immutable input supplied by an enclosing command, if any.
	pub(crate) source_snapshot: Option<Arc<SourceSnapshot>>,
	/// [`Invocation::too_long_to_caller`].
	too_long_to_caller:    Option<Arc<AtomicI32>>,
	/// [`Invocation::input_limit`].
	input_limit:           usize,
	/// The memory-backed stdout and stderr of an async utility; `None` for a
	/// sync one, whose writers deliver on every write.
	async_out:             Option<AsyncStreams>,
	/// Stdin as an async [`Source`], opened by the first [`Host::read_stdin`].
	stdin_source:          Option<Source>,
	/// One invocation-local action at a filesystem race boundary.
	#[cfg(all(test, unix, feature = "util.rm"))]
	test_hook: Option<(PathBuf, Box<dyn FnOnce() + Send + Sync>)>,
}

/// The two [`AsyncOut`]s of an async utility; one buffer when stdout and
/// stderr share a destination.
struct AsyncStreams {
	stdout: AsyncOut,
	stderr: AsyncOut,
}

fn output_handle(file: &OpenFile) -> Option<OpenFile> {
	match file {
		OpenFile::File(_) | OpenFile::Vfs(_) => file.try_clone().ok(),
		OpenFile::Stream(_) => None,
	}
}

/// The identity of the file behind a handle, when the handle names one.
///
/// The metadata is taken from the handle itself rather than from the path it
/// was opened by, so two descriptors onto one file compare equal however they
/// were reached. A provider file is asked through its async API: an async
/// utility runs on the session's runtime, where pi-vfs's blocking query
/// panics on a current-thread runtime and holds a worker on a multi-thread
/// one.
async fn handle_metadata(file: &OpenFile) -> Option<Metadata> {
	match file {
		// `Metadata::from_file` keeps the handle identity a Windows path stat
		// drops; without it `path_is_stdout` can never match on Windows.
		OpenFile::File(file) => Metadata::from_file(file).ok(),
		OpenFile::Vfs(file) => file.metadata_async().await.ok(),
		OpenFile::Stream(_) => None,
	}
}

/// Whether `file` is the null device: on Unix a character device that is
/// `/dev/null` itself (the same device and inode), on Windows a character
/// device that is no console (`NUL`).
#[cfg(unix)]
fn is_null_device(file: &OpenFile) -> bool {
	use std::os::unix::fs::{FileTypeExt as _, MetadataExt as _};

	let OpenFile::File(file) = file else {
		return false;
	};
	match (file.metadata(), std::fs::metadata("/dev/null")) {
		(Ok(meta), Ok(null)) => {
			meta.file_type().is_char_device() && meta.dev() == null.dev() && meta.ino() == null.ino()
		},
		_ => false,
	}
}

#[cfg(windows)]
fn is_null_device(file: &OpenFile) -> bool {
	use std::{io::IsTerminal as _, os::windows::io::AsRawHandle as _};

	use windows_sys::Win32::Storage::FileSystem::{FILE_TYPE_CHAR, GetFileType};

	let OpenFile::File(file) = file else {
		return false;
	};
	// SAFETY: the handle is owned by `file`, which outlives the call.
	let char_device = unsafe { GetFileType(file.as_raw_handle()) } == FILE_TYPE_CHAR;
	char_device && !file.is_terminal()
}

#[cfg(not(any(unix, windows)))]
const fn is_null_device(_file: &OpenFile) -> bool {
	false
}

/// Metadata of the regular file backing a utility's stdout (see
/// [`Host::stdout_file`]).
#[derive(Clone, Debug)]
pub(crate) struct StdoutFile(Metadata);

impl StdoutFile {
	/// Whether `path` on `fs` is this file.
	pub async fn is(&self, fs: &omp_vfs::Fs, path: &Path) -> bool {
		fs.metadata(path).await.is_ok_and(|candidate| self.0.same_file(&candidate))
	}

	/// Whether `candidate` — metadata read from an already-open handle — is
	/// this file.
	pub fn matches(&self, candidate: &Metadata) -> bool {
		self.0.same_file(candidate)
	}
}

/// Pending output at which [`Host::pace_output`] delivers.
const PACED_BYTES: usize = 32 * 1024;

/// Longest [`Host::pace_output`] holds output back.
const PACED_INTERVAL: Duration = Duration::from_millis(10);

/// Calls of [`Host::pace_output`] between its clock reads.
const PACED_CLOCK_STRIDE: u32 = 64;

/// When a loop paced by [`Host::pace_output`] last delivered its output, and
/// its calls since the last clock read. Made by [`Host::output_pace`].
pub(crate) struct OutputPace {
	since:  Instant,
	calls:  u32,
	/// Output to a terminal is delivered per unit, as it is produced.
	paced:  bool,
}

impl OutputPace {
	/// A pace whose interval starts now.
	fn restart(paced: bool) -> Self {
		Self { since: Instant::now(), calls: 0, paced }
	}

	/// Whether [`PACED_INTERVAL`] has passed since the last delivery, read
	/// once every [`PACED_CLOCK_STRIDE`] calls.
	fn interval_passed(&mut self) -> bool {
		self.calls += 1;
		if self.calls < PACED_CLOCK_STRIDE {
			return false;
		}
		self.calls = 0;
		self.since.elapsed() >= PACED_INTERVAL
	}
}

/// Exit status of a process killed by SIGPIPE (128 + 13).
pub(crate) const SIGPIPE_EXIT_CODE: i32 = 141;

/// Emulated SIGPIPE for an in-process utility.
///
/// A standalone utility whose reader goes away (`cut big.txt | head`) never
/// observes `EPIPE`: the kernel delivers SIGPIPE and the process dies silently
/// with status 141. A builtin runs inside the long-lived shell process, which
/// must ignore SIGPIPE, so the same write returns `ErrorKind::BrokenPipe` and
/// every ported error path would report it as a generic write failure.
///
/// [`SigpipeGuard`] wraps the host's stdout and stderr: the first broken-pipe
/// write flips [`Sigpipe::hit`], after which stderr writes are discarded (a
/// dead process prints nothing) while stdout writes keep failing so the
/// utility's loops still terminate. [`run_caught`] then reports
/// [`SIGPIPE_EXIT_CODE`] regardless of what the body returned.
///
/// [`Sigpipe::ignored`] is the builtin analogue of `signal(SIGPIPE, SIG_IGN)`
/// for utilities that must survive a closed reader (`tee -p`).
#[derive(Default)]
pub(crate) struct Sigpipe {
	hit:     AtomicBool,
	ignored: AtomicBool,
}

impl Sigpipe {
	fn record(&self, error: &io::Error) {
		if error.kind() == io::ErrorKind::BrokenPipe && !self.ignored.load(Ordering::Relaxed) {
			self.hit.store(true, Ordering::Relaxed);
		}
	}

	fn is_hit(&self) -> bool {
		self.hit.load(Ordering::Relaxed)
	}
}

/// Which standard stream a [`SigpipeGuard`] fronts; decides what a write does
/// once the emulated process is dead.
#[derive(Clone, Copy)]
enum GuardedStream {
	Stdout,
	Stderr,
}

/// What the death of the emulated process (SIGPIPE, cancellation) does to one
/// output stream; shared by [`SigpipeGuard`] and the async utilities'
/// memory-backed output.
#[derive(Clone)]
pub(crate) struct OutputGate {
	stream:  GuardedStream,
	sigpipe: Arc<Sigpipe>,
	cancel:  CommandCancel,
}

impl OutputGate {
	fn new(stream: GuardedStream, sigpipe: &Arc<Sigpipe>, cancel: &CommandCancel) -> Self {
		Self { stream, sigpipe: Arc::clone(sigpipe), cancel: cancel.clone() }
	}

	/// Whether the emulated process is dead to this stream's reader: writes
	/// are dropped.
	pub fn discards(&self) -> bool {
		(self.cancel.silences && self.cancel.fired())
			|| matches!(self.stream, GuardedStream::Stderr) && self.sigpipe.is_hit()
	}

	/// Whether writes to this stream fail: stdout once a reader has gone.
	pub fn fails(&self) -> bool {
		matches!(self.stream, GuardedStream::Stdout) && self.sigpipe.is_hit()
	}

	/// Notes a failed write, flipping the SIGPIPE state on a closed reader.
	pub fn record(&self, error: &io::Error) {
		self.sigpipe.record(error);
	}
}

/// An [`openfile::Stream`] wrapper that turns `EPIPE` into emulated SIGPIPE.
/// Clones share the [`Sigpipe`] state, so `stdout_clone()` handles given to
/// helper threads participate too.
///
/// It also emulates the other way a command dies: once the command is
/// cancelled (abort, `timeout`, `kill %N`), a standalone utility would be
/// killed and print nothing more, so every later write on either stream is
/// dropped. This is the one place that silences what a cancelled utility
/// says about its cancelled reads (`cat: /dev/zero: Operation canceled`,
/// `tail: internal error`); utilities need no case of their own. A utility
/// that owns its cancellation ([`Utility::OWNS_CANCELLATION`]) is not
/// silenced: it reports its own end, like a process that catches the signal.
struct SigpipeGuard {
	inner: OpenFile,
	gate:  OutputGate,
}

impl SigpipeGuard {
	fn wrap(
		inner: OpenFile,
		stream: GuardedStream,
		sigpipe: &Arc<Sigpipe>,
		cancel: &CommandCancel,
	) -> OpenFile {
		OpenFile::stream(Box::new(Self { inner, gate: OutputGate::new(stream, sigpipe, cancel) }))
	}

	/// Whether the emulated process is dead to this stream's reader.
	fn discards(&self) -> bool {
		self.gate.discards()
	}
}

impl Read for SigpipeGuard {
	fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		self.inner.read(buf)
	}
}

impl Write for SigpipeGuard {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		if self.discards() {
			return Ok(buf.len());
		}
		self.inner.write(buf).inspect_err(|error| self.gate.record(error))
	}

	fn flush(&mut self) -> io::Result<()> {
		if self.discards() {
			return Ok(());
		}
		self.inner.flush().inspect_err(|error| self.gate.record(error))
	}
}

impl openfile::Stream for SigpipeGuard {
	#[cfg(unix)]
	fn raw_fd(&self) -> Option<std::os::fd::RawFd> {
		self.inner.raw_fd()
	}

	/// Asks the wrapped file directly: the probe is no write, so it neither
	/// records SIGPIPE nor depends on whether output is already discarded.
	fn reader_gone(&self) -> bool {
		self.inner.reader_gone()
	}
}

/// Whether the command a utility runs for has been cancelled: its token fired
/// (checked directly, so a diagnostic written before the adapter reacts is
/// still dropped), or the adapter raised the host's flag.
#[derive(Clone)]
struct CommandCancel {
	flag:     Arc<AtomicBool>,
	token:    Option<CancellationToken>,
	/// Writes on guarded streams are dropped once cancelled (false for a
	/// [`Utility::OWNS_CANCELLATION`] utility, which reports its own end).
	silences: bool,
}

impl CommandCancel {
	fn fired(&self) -> bool {
		self.flag.load(Ordering::Relaxed) || self.token.as_ref().is_some_and(CancellationToken::is_cancelled)
	}
}

struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
	fn drop(&mut self) {
		self.0.store(true, Ordering::Relaxed);
	}
}

/// Raises a utility's cancel flag from the thread that fires its token. The
/// adapter raises the flag as well ([`drive`]), but in a `select!` on the
/// body's own task, which a body busy in a synchronous loop (`rg -o .`
/// walking the matches of one long piped line) gives back only when the loop
/// ends. Holds the token's wait, registered with [`FlagWaker`].
struct RaiseOnCancel(std::pin::Pin<Box<tokio_util::sync::WaitForCancellationFutureOwned>>);

impl RaiseOnCancel {
	fn new(token: &CancellationToken, flag: &Arc<AtomicBool>) -> Self {
		let mut wait = Box::pin(token.clone().cancelled_owned());
		let waker = std::task::Waker::from(Arc::new(FlagWaker(Arc::clone(flag))));
		if std::future::Future::poll(wait.as_mut(), &mut std::task::Context::from_waker(&waker)).is_ready() {
			flag.store(true, Ordering::Relaxed);
		}
		Self(wait)
	}
}

/// The waker of [`RaiseOnCancel`]'s wait: the token wakes it as it fires.
struct FlagWaker(Arc<AtomicBool>);

impl std::task::Wake for FlagWaker {
	fn wake(self: Arc<Self>) {
		self.0.store(true, Ordering::Relaxed);
	}

	fn wake_by_ref(self: &Arc<Self>) {
		self.0.store(true, Ordering::Relaxed);
	}
}

/// Where [`ShellPaths::resolve`] points a descriptor path the shell cannot
/// back: a closed descriptor, or `/dev/tty` with no terminal. No process has
/// descriptor -1, so every filesystem call on it fails with `ENOENT`, which is
/// what opening a closed descriptor's path reports. (A process without a
/// terminal gets `ENXIO` for `/dev/tty`; a path cannot carry that errno.)
#[cfg(unix)]
const UNAVAILABLE_DESCRIPTOR: &str = "/dev/fd/-1";
/// On Windows `/dev/fd/-1` is an ordinary file on the current drive, so the
/// sentinel is a device name that nothing defines: opening, creating or
/// statting it fails with `ERROR_FILE_NOT_FOUND`.
#[cfg(not(unix))]
const UNAVAILABLE_DESCRIPTOR: &str = r"\\.\omp-closed-descriptor";

/// How a builtin running inside the host process sees paths.
///
/// Relative paths resolve against the shell's working directory, not the
/// process's. Paths naming descriptors (`/dev/stdin`, `/dev/fd/63` from
/// `<(…)`, `/dev/tty`) resolve against the shell's descriptors: opened for
/// real they would reach the host process's own, and its fd 0 is the host's
/// terminal, so `cat /dev/stdin` would block on the host's keystrokes.
///
/// Clones share the duplicated descriptors, which stay open while any clone
/// is alive, so a resolved `/dev/fd/N` path never outlives its descriptor.
/// The default resolves against the process working directory with no
/// descriptors, for tests that build utility state without a shell.
#[derive(Clone, Default)]
pub(crate) struct ShellPaths {
	cwd:         PathBuf,
	filesystem:  BlockingFs,
	descriptors: Arc<[(i32, OpenFile)]>,
}

impl std::fmt::Debug for ShellPaths {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		let mut debug = f.debug_struct("ShellPaths");
		debug.field("cwd", &self.cwd);
		debug.field("fds", &self.descriptors.iter().map(|(fd, _)| *fd).collect::<Vec<_>>());
		debug.finish()
	}
}

impl ShellPaths {
	/// Captures the working directory `cwd`, the filesystem `fs`, and the
	/// descriptors visible to the command: usually just 0/1/2, plus any from
	/// `exec N>` or process substitution.
	pub fn new(
		cwd: PathBuf,
		fs: &omp_vfs::Fs,
		cancel: Option<CancellationToken>,
		descriptors: impl IntoIterator<Item = (i32, OpenFile)>,
	) -> Self {
		// Scoped to the command's own cancellation (the operand's token under
		// `timeout`), so a utility reading a host file stops when it fires
		// instead of draining the file first: `timeout 1 cat /dev/zero` never
		// returned. The host files the command changes are reported once it
		// (every clone of this resolver) is done.
		let filesystem = fs.begin_changes().blocking();
		let filesystem = match cancel {
			Some(token) => filesystem.with_cancellation(token),
			None => filesystem,
		};
		let descriptors: Arc<[(i32, OpenFile)]> = descriptors.into_iter().collect();
		// Engine-backed descriptors (a process substitution's pipe) open by path
		// on every platform; host descriptors only through Unix's `/dev/fd`.
		let filesystem = descriptors.iter().fold(filesystem, |filesystem, (fd, file)| {
			match file.as_vfs().and_then(|file| file.try_clone().ok()) {
				Some(file) => filesystem.mount_file(virtual_descriptor_path(*fd), file),
				None => filesystem,
			}
		});
		Self { cwd, filesystem, descriptors }
	}

	/// A resolver with no descriptors, for tests that exercise path handling
	/// without a shell.
	#[cfg(test)]
	pub fn with_cwd(cwd: impl Into<PathBuf>) -> Self {
		Self { cwd: cwd.into(), ..Self::default() }
	}

	/// The shell working directory that relative paths resolve against.
	pub fn cwd(&self) -> &Path {
		&self.cwd
	}

	/// Filesystem captured from the shell, shared by utility worker threads.
	pub fn fs(&self) -> &BlockingFs {
		&self.filesystem
	}

	/// Resolves `path` to what the shell would open.
	///
	/// Relative paths join [`ShellPaths::cwd`]. Windows aliases (`/c/...`,
	/// `/tmp`) become native paths via [`normalize_shell_path`].
	/// A descriptor path becomes `/dev/fd/<host fd>` for the shell's
	/// descriptor, or a path that cannot be opened when the shell has none.
	pub fn resolve(&self, path: impl AsRef<Path>) -> PathBuf {
		let resolved = self.absolute(path.as_ref());
		let spelled = Self::descriptor_spelling(path.as_ref(), &resolved);
		match DescriptorPath::parse(spelled) {
			Some(descriptor) => self.descriptor_or_native(descriptor, resolved),
			None => resolved,
		}
	}

	/// Like [`ShellPaths::resolve`], for calls that inspect `path` itself
	/// without following it (`lstat`, `readlink`).
	///
	/// `/dev/stdin`, `/dev/stdout`, and `/dev/stderr` are symlinks, and
	/// `/dev/tty` a device node, that read the same in every process; only
	/// following them reaches a process's own descriptors, so they stay as
	/// spelled. `/dev/fd/N` names the descriptor itself and still resolves.
	pub fn resolve_link(&self, path: impl AsRef<Path>) -> PathBuf {
		let resolved = self.absolute(path.as_ref());
		let spelled = Self::descriptor_spelling(path.as_ref(), &resolved);
		match DescriptorPath::parse(spelled) {
			Some(descriptor)
				if descriptor != DescriptorPath::Terminal
					// `/dev/stdin` and friends sit directly under `/dev`.
					&& spelled.components().count() != 3 =>
			{
				self.descriptor_or_native(descriptor, resolved)
			},
			_ => resolved,
		}
	}

	/// The path to match against the descriptor spellings. On Windows
	/// `/dev/fd/N` has no drive, so `resolved` is that path on the working
	/// directory's drive (`C:/dev/fd/N`); the path as written is matched.
	fn descriptor_spelling<'a>(path: &'a Path, resolved: &'a Path) -> &'a Path {
		if cfg!(windows) { path } else { resolved }
	}

	/// What a descriptor spelling opens. On Windows the spelling is also an
	/// ordinary path on the working directory's drive (`C:\dev\fd\9`): a
	/// descriptor the engine backs (`<(…)`) wins, then a file that really exists
	/// there, and only when neither does it become a path that cannot be opened,
	/// so a write never creates one.
	fn descriptor_or_native(&self, descriptor: DescriptorPath, resolved: PathBuf) -> PathBuf {
		let target = self.descriptor_target(descriptor);
		if cfg!(windows)
			&& !omp_vfs::is_virtual_path(&target)
			&& self.filesystem.symlink_metadata(&resolved).is_ok()
		{
			return resolved;
		}
		target
	}

	fn absolute(&self, path: &Path) -> PathBuf {
		if omp_vfs::is_virtual_path(path) {
			return path.to_path_buf();
		}
		let normalized_path = normalize_shell_path(path);
		absolute_path(&self.cwd, normalized_path.as_ref())
	}

	fn descriptor_target(&self, descriptor: DescriptorPath) -> PathBuf {
		let fd = match descriptor {
			DescriptorPath::Fd(fd) => fd,
			// A command whose stdin is not a terminal runs with no controlling
			// terminal, like the external commands the shell detaches into
			// their own session.
			DescriptorPath::Terminal => {
				return if self.file(openfile::STDIN_FD).is_some_and(OpenFile::is_terminal) {
					PathBuf::from("/dev/tty")
				} else {
					PathBuf::from(UNAVAILABLE_DESCRIPTOR)
				};
			},
		};
		if self.file(fd).and_then(OpenFile::as_vfs).is_some() {
			return virtual_descriptor_path(fd);
		}
		#[cfg(unix)]
		if let Some(host_fd) = self.file(fd).and_then(OpenFile::raw_fd) {
			return PathBuf::from(format!("/dev/fd/{host_fd}"));
		}
		PathBuf::from(UNAVAILABLE_DESCRIPTOR)
	}

	/// The shell's open descriptor `fd`; `None` when it is closed.
	pub fn file(&self, fd: i32) -> Option<&OpenFile> {
		self.descriptors
			.iter()
			.find(|(shell_fd, _)| *shell_fd == fd)
			.map(|(_, file)| file)
	}
}

/// Virtual descriptors cannot share native `/dev/fd` numbers in the overlay.
fn virtual_descriptor_path(fd: i32) -> PathBuf {
	PathBuf::from(format!("omp-descriptor://{fd}"))
}

/// The native path for a POSIX-style alias the shell accepts on Windows
/// ([`omp_vfs::msys::native`]: `/c/x`, `/tmp`, `/dev/null`, Git's `/usr/bin`).
/// Elsewhere every path is native.
#[allow(clippy::missing_const_for_fn, reason = "Windows implementation allocates")]
pub(crate) fn normalize_shell_path(path: &Path) -> std::borrow::Cow<'_, Path> {
	#[cfg(windows)]
	if let Some(native) = path
		.to_str()
		.and_then(|text| omp_vfs::msys::native(text.as_bytes()))
	{
		return std::borrow::Cow::Owned(native);
	}
	std::borrow::Cow::Borrowed(path)
}

/// The calling process's file-creation mask, probed without changing it and
/// cached for the life of the process.
///
/// Linux and Android read `/proc/self/status` when it has a mask. Otherwise a
/// `CLONE_VM | CLONE_FILES | CLONE_VFORK` child reads its own copy without
/// copying the host's address space or descriptor table. Other Unix systems,
/// and Linux where that clone is refused, use a forked probe instead. One
/// successful probe is cached (a failed one is retried). The cache relies on nothing in
/// the process changing its mask once threads run: the shell applies its
/// `umask` only to the files it creates and to its children (after fork), the
/// standalone shell host reads and restores its mask while still
/// single-threaded, and the JavaScript host never sets `process.umask`.
#[cfg(unix)]
pub fn read_process_umask() -> Option<u32> {
	static MASK: OnceLock<u32> = OnceLock::new();
	if let Some(&mask) = MASK.get() {
		return Some(mask);
	}
	let mask = read_umask_uncached()?;
	Some(*MASK.get_or_init(|| mask))
}

/// One uncached read of the process mask (see [`read_process_umask`]).
#[cfg(unix)]
fn read_umask_uncached() -> Option<u32> {
	#[cfg(any(target_os = "linux", target_os = "android"))]
	if let Some(mask) = std::fs::read_to_string("/proc/self/status")
		.ok()
		.and_then(|status| {
			status
				.lines()
				.find_map(|line| line.strip_prefix("Umask:"))
				.and_then(|mask| u32::from_str_radix(mask.trim(), 8).ok())
		})
	{
		return Some(mask);
	}
	#[cfg(any(target_os = "linux", target_os = "android"))]
	if let Some(mask) = umask_without_fork() {
		return Some(mask);
	}
	probe_process_umask()
}

/// The entry the clone child runs: it reads the inherited mask (`umask(0)`
/// returns the previous value and leaves the child's mask at 0, which dies
/// with the child) and stores it through the shared pointer, then exits
/// without returning up the shared stack. Async-signal-safe throughout.
#[cfg(any(target_os = "linux", target_os = "android"))]
extern "C" fn clone_read_umask(arg: *mut libc::c_void) -> libc::c_int {
	// SAFETY: arg is the `&mut u32` the parent passed; the child shares the
	// parent's address space (CLONE_VM), so the write reaches it. umask is
	// async-signal-safe and changes only this child's own mask.
	unsafe {
		*(arg as *mut u32) = u32::from(libc::umask(0)) & 0o7777;
		libc::syscall(libc::SYS_exit, 0);
	}
	0
}

/// Read the caller's mask with a child that shares this process's memory and
/// descriptor table (`CLONE_VM | CLONE_FILES`) but has a file-creation mask of
/// its own, and that this thread waits out (`CLONE_VFORK`). The child copies
/// neither the address space nor the descriptor table, so it holds no copy of
/// any descriptor and leaves no window a concurrent spawn could catch. `None`
/// when the stack cannot be mapped or the clone is refused (a seccomp filter).
///
/// Every signal, glibc's internal 32 and 33 included, is blocked for the
/// calling thread across the clone and the wait, and the thread's mask is put
/// back exactly afterwards. The child shares this process's handlers and,
/// under `CLONE_VM`, its memory: a signal that reached the child would run a
/// handler of this process on the child's small stack, against the calling
/// thread's thread-local state. glibc's `spawni.c` and musl's
/// `posix_spawn.c` block every signal across the same clone for the same
/// reason. The child inherits the blocked mask and never unblocks it, so
/// nothing is delivered to it; a signal sent meanwhile stays pending for this
/// thread and arrives once the mask is back.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn umask_without_fork() -> Option<u32> {
	const STACK: usize = 64 << 10;
	// SAFETY: a fresh anonymous mapping for the child's stack; its size and
	// flags are constants and the result is checked against MAP_FAILED.
	let stack = unsafe {
		libc::mmap(
			std::ptr::null_mut(),
			STACK,
			libc::PROT_READ | libc::PROT_WRITE,
			libc::MAP_PRIVATE | libc::MAP_ANONYMOUS | libc::MAP_STACK,
			-1,
			0,
		)
	};
	if stack == libc::MAP_FAILED {
		return None;
	}
	let mut mask = u32::MAX;
	let flags = libc::CLONE_VM | libc::CLONE_FILES | libc::CLONE_VFORK | libc::SIGCHLD;
	let blocked = block_every_signal();
	// SAFETY: the child runs clone_read_umask on the top of the mapping above,
	// reads the mask through &mut mask (shared by CLONE_VM) and exits without
	// returning; CLONE_VFORK suspends this thread until it has, so mask is set
	// and the stack is unused before either is touched again.
	let pid = unsafe {
		libc::clone(
			clone_read_umask,
			(stack as *mut u8).add(STACK).cast(),
			flags,
			(&raw mut mask).cast(),
		)
	};
	if pid > 0 {
		loop {
			// SAFETY: pid is this thread's child; a null status discards it.
			if unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) } >= 0 {
				break;
			}
			if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
				break;
			}
		}
	}
	restore_signal_mask(blocked);
	// SAFETY: the mapping is this function's, and the child no longer runs.
	unsafe { libc::munmap(stack, STACK) };
	(pid > 0 && mask != u32::MAX).then_some(mask)
}

/// Blocks every signal for the calling thread, glibc's internal 32 and 33
/// included, and returns the mask it had, for [`restore_signal_mask`]: with
/// the system call on the kernel's 64-signal set, as glibc's `sigprocmask`
/// and `pthread_sigmask` leave those two out of a set they set. `None` when
/// the mask could not be set, in which case nothing was changed.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn block_every_signal() -> Option<u64> {
	let full = u64::MAX;
	let mut before = 0u64;
	// SAFETY: both sets are the kernel's 64-signal sets, locals that live
	// until the call returns; the kernel only reads `full` and writes `before`.
	let rc = unsafe {
		libc::syscall(
			libc::SYS_rt_sigprocmask,
			libc::SIG_SETMASK,
			&raw const full,
			&raw mut before,
			size_of::<u64>(),
		)
	};
	(rc == 0).then_some(before)
}

/// Puts back exactly the mask [`block_every_signal`] returned, glibc's
/// internal signals included; does nothing when it changed none. Any signal
/// that arrived meanwhile is delivered here.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn restore_signal_mask(before: Option<u64>) {
	if let Some(before) = before {
		// SAFETY: `before` is the kernel's 64-signal set the block above read
		// from this thread; the kernel only reads it, and no old set is wanted.
		unsafe {
			libc::syscall(
				libc::SYS_rt_sigprocmask,
				libc::SIG_SETMASK,
				&raw const before,
				std::ptr::null_mut::<u64>(),
				size_of::<u64>(),
			)
		};
	}
}

/// Fork a short-lived child that can inspect its inherited mask without
/// exposing another thread to a changed process mask.
#[cfg(unix)]
#[allow(clippy::useless_conversion, reason = "mode_t is u16 on some Unix targets")]
fn probe_process_umask() -> Option<u32> {
	use std::os::{fd::AsRawFd, unix::net::UnixStream};

	let (mut reader, writer) = UnixStream::pair().ok()?;
	let read_fd = reader.as_raw_fd();
	let write_fd = writer.as_raw_fd();
	// SAFETY: after fork the child calls only async-signal-safe libc
	// functions on its inherited descriptors and stack data, then _exit.
	let pid = unsafe { libc::fork() };
	if pid < 0 {
		return None;
	}
	if pid == 0 {
		// SAFETY: the descriptors belong to this child. The mask is changed
		// only in this child, and write uses a valid stack buffer.
		unsafe {
			libc::close(read_fd);
			let bytes = u32::from(libc::umask(0)).to_ne_bytes();
			let written = libc::write(write_fd, bytes.as_ptr().cast(), bytes.len());
			libc::_exit(if written == bytes.len() as isize { 0 } else { 1 });
		}
	}
	drop(writer);
	let mut bytes = [0; 4];
	let result = reader.read_exact(&mut bytes);
	loop {
		// SAFETY: pid is our child; a null status pointer discards its status.
		if unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) } >= 0 {
			break;
		}
		if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
			break;
		}
	}
	result.ok()?;
	Some(u32::from_ne_bytes(bytes))
}

/// The cached process mask ([`read_process_umask`]), `0o022` if unreadable.
#[cfg(unix)]
pub(crate) fn process_umask() -> u32 {
	read_process_umask().unwrap_or(0o022)
}

#[cfg(all(test, any(target_os = "linux", target_os = "android")))]
mod umask_tests {
	use std::cell::Cell;

	use super::{GLIBC_SIGNALS, raw_mask};

	thread_local! {
		/// The processes this thread forked while [`forks_while`] watched it.
		static FORKS: Cell<Option<usize>> = const { Cell::new(None) };
	}

	/// `pthread_atfork` prepare handler, run by `fork(3)` in the forking
	/// thread: counts a fork of a watched thread.
	unsafe extern "C" fn count_fork() {
		FORKS.with(|forks| {
			if let Some(n) = forks.get() {
				forks.set(Some(n + 1));
			}
		});
	}

	/// Runs `f` and counts the processes the current thread forks meanwhile.
	/// Forks of other threads, other tests' among them, are not counted.
	fn forks_while<T>(f: impl FnOnce() -> T) -> (T, usize) {
		static REGISTERED: std::sync::Once = std::sync::Once::new();
		REGISTERED.call_once(|| {
			// SAFETY: the handler only reads and writes a thread-local.
			assert_eq!(unsafe { libc::pthread_atfork(Some(count_fork), None, None) }, 0);
		});
		FORKS.with(|forks| forks.set(Some(0)));
		let out = f();
		(out, FORKS.with(Cell::take).unwrap_or(0))
	}

	/// The mask read without a fork is the one the caller has right then, and
	/// the read makes no fork and leaves the mask as it was. The mask is set in
	/// an isolated re-exec of this test binary (as the spawner's own umask
	/// tests do), so no concurrent test sees the change: the child sets `umask
	/// 027` before `exec` and runs only this test, which then reads it back.
	#[test]
	fn the_mask_is_read_right_after_umask_027_without_a_fork() {
		use std::os::unix::process::CommandExt as _;

		const MARKER: &str = "PI_UMASK_CLONE_ISOLATED";
		if std::env::var_os(MARKER).is_none() {
			let exe = std::env::current_exe().expect("test binary path");
			let mut cmd = std::process::Command::new(exe);
			cmd.args([
				"--exact",
				"host::umask_tests::the_mask_is_read_right_after_umask_027_without_a_fork",
				"--nocapture",
				"--test-threads=1",
			])
			.env(MARKER, "1");
			// SAFETY: runs after fork, before exec, and changes only the
			// isolated child process's own mask.
			unsafe {
				cmd.pre_exec(|| {
					libc::umask(0o027);
					Ok(())
				});
			}
			let out = cmd.output().expect("run the isolated umask test");
			assert!(
				out.status.success() && String::from_utf8_lossy(&out.stdout).contains("1 passed"),
				"isolated umask test: {}{}",
				String::from_utf8_lossy(&out.stdout),
				String::from_utf8_lossy(&out.stderr),
			);
			return;
		}
		let (mask, forks) = forks_while(super::umask_without_fork);
		// SAFETY: umask cannot fail; this isolated process's mask is its own.
		let after = unsafe { libc::umask(0o027) };
		assert_eq!(mask, Some(0o027), "the mask read");
		assert_eq!(forks, 0, "the read forked a process");
		assert_eq!(after, 0o027, "the read changed the mask");
	}

	/// Reading the process's mask makes no fork: it comes from
	/// `/proc/self/status` where that has it, else (gVisor) from a child that
	/// copies nothing (`umask_without_fork`), never the address-space-copying
	/// fork. `forks_while` counts `fork(3)` through a `pthread_atfork` handler,
	/// which the clone route does not trigger and the fork fallback does.
	#[test]
	fn reading_the_process_mask_forks_no_process() {
		let (mask, forks) = forks_while(super::read_process_umask);
		assert_eq!(forks, 0, "the read forked a process");
		assert!(mask.is_some(), "no mask read");
		assert_eq!(mask, super::umask_without_fork(), "the read and the clone route disagree");
	}

	/// Failure mode: the clone read of the mask puts the thread's signal mask
	/// back through glibc's `pthread_sigmask`, which leaves glibc's own
	/// signals 32 and 33 out of a set it sets: a thread that blocked them with
	/// the system call has them unblocked after the read. The test calls the
	/// clone route itself, so it runs where `/proc/self/status` has a `Umask:`
	/// line and `read_process_umask` would never clone.
	#[test]
	fn the_clone_read_keeps_the_threads_block_on_signals_32_and_33() {
		let (held, read, after) = std::thread::spawn(|| {
			raw_mask(libc::SIG_BLOCK, GLIBC_SIGNALS);
			let held = raw_mask(libc::SIG_BLOCK, 0);
			let read = super::umask_without_fork();
			(held, read, raw_mask(libc::SIG_BLOCK, 0))
		})
		.join()
		.unwrap();
		assert_eq!(held & GLIBC_SIGNALS, GLIBC_SIGNALS, "the raw block took");
		assert!(read.is_some(), "the clone route read no mask, so it put no mask back");
		assert_eq!(after, held, "the thread's mask {held:#x} became {after:#x}");
	}

	use std::sync::atomic::{AtomicI32, AtomicUsize, Ordering};

	/// This process's pid, for [`count_if_in_child`] to tell the clone child
	/// (its own pid) from the parent.
	static MAIN_PID: AtomicI32 = AtomicI32::new(0);
	/// How many times a SIGUSR1 handler ran in the clone child.
	static HANDLER_IN_CHILD: AtomicUsize = AtomicUsize::new(0);

	/// SIGUSR1 handler: counts a run whose pid is not the main process's, i.e.
	/// a run in the clone child (which shares this process's handlers but has a
	/// pid of its own). Async-signal-safe: `getpid` and an atomic add.
	extern "C" fn count_if_in_child(_sig: libc::c_int) {
		// SAFETY: getpid has no preconditions and is async-signal-safe.
		if unsafe { libc::getpid() } != MAIN_PID.load(Ordering::Relaxed) {
			HANDLER_IN_CHILD.fetch_add(1, Ordering::Relaxed);
		}
	}

	/// A signal arriving while the clone child lives must not run this
	/// process's handler in the child: under `CLONE_VM` it would run on the
	/// child's small stack against the calling thread's thread-local state.
	/// SIGUSR1 is sent to the process group without pause (the clone child
	/// shares the group) while the mask is read many times; the handler never
	/// runs in the child, because the read blocks every signal across the
	/// clone. Without that block it runs there often.
	///
	/// Run in an isolated re-exec of the test binary, so the only processes in
	/// the group the signal reaches are this one and its clone children, not
	/// another test's.
	#[test]
	fn a_signal_does_not_run_a_handler_in_the_clone_child() {
		use std::sync::{
			Arc,
			atomic::AtomicBool,
		};

		const MARKER: &str = "PI_UMASK_SIGNAL_ISOLATED";
		if std::env::var_os(MARKER).is_none() {
			let exe = std::env::current_exe().expect("test binary path");
			let out = std::process::Command::new(exe)
				.args([
					"--exact",
					"host::umask_tests::a_signal_does_not_run_a_handler_in_the_clone_child",
					"--nocapture",
					"--test-threads=1",
				])
				.env(MARKER, "1")
				.output()
				.expect("run the isolated signal test");
			assert!(
				out.status.success() && String::from_utf8_lossy(&out.stdout).contains("1 passed"),
				"isolated signal test ({}): {}{}",
				out.status,
				String::from_utf8_lossy(&out.stdout),
				String::from_utf8_lossy(&out.stderr),
			);
			return;
		}

		// SAFETY: getpid has no preconditions.
		MAIN_PID.store(unsafe { libc::getpid() }, Ordering::Relaxed);
		HANDLER_IN_CHILD.store(0, Ordering::Relaxed);
		// A group of this process's own, so the group signal below reaches
		// only it and its clone children.
		// SAFETY: setpgid(0, 0) makes this process its group's leader, or
		// fails harmlessly when it already is one.
		unsafe { libc::setpgid(0, 0) };
		// SAFETY: sigaction installs a handler that only reads a pid and adds
		// to an atomic; sa_mask is empty and flags are 0, both set here.
		unsafe {
			let mut action = std::mem::MaybeUninit::<libc::sigaction>::zeroed().assume_init();
			let handler: extern "C" fn(libc::c_int) = count_if_in_child;
			action.sa_sigaction = handler as libc::sighandler_t;
			libc::sigemptyset(&raw mut action.sa_mask);
			assert_eq!(libc::sigaction(libc::SIGUSR1, &raw const action, std::ptr::null_mut()), 0);
		}
		let stop = Arc::new(AtomicBool::new(false));
		let sending = Arc::clone(&stop);
		let sender = std::thread::spawn(move || {
			while !sending.load(Ordering::Relaxed) {
				// SAFETY: sends SIGUSR1 to every process in this group, the
				// clone child among them; all have the handler. The clone child
				// lives only microseconds, so this sends without pause to land
				// one while a child is alive.
				unsafe { libc::kill(0, libc::SIGUSR1) };
			}
		});
		for _ in 0..20_000 {
			super::umask_without_fork();
		}
		stop.store(true, Ordering::Relaxed);
		sender.join().unwrap();
		// SIGUSR1 is ignored from here, rather than put back to SIG_DFL: the
		// sender's last SIGUSR1 can still be queued for the process, waiting
		// for a thread that can take it to run, and the default action would
		// then end this process at that moment, before libtest reports the
		// result. Setting SIG_IGN discards a pending SIGUSR1 as well, which
		// putting the default back does not (Linux `do_sigaction` flushes a
		// pending signal only for an ignoring action, and gVisor's
		// `SetSigAction` the same). Nothing later sees the disposition: this
		// isolated process runs only this test.
		// SAFETY: changes only this isolated process's own disposition.
		unsafe { libc::signal(libc::SIGUSR1, libc::SIG_IGN) };
		assert_eq!(
			HANDLER_IN_CHILD.load(Ordering::Relaxed),
			0,
			"a SIGUSR1 handler ran in the clone child: the read did not block signals across the clone",
		);
	}
}

impl Host {
	/// The name the utility was invoked as. Differs from [`Utility::NAME`] when
	/// one implementation backs several builtins (`grep` and `rg`).
	pub fn name(&self) -> &str {
		&self.name
	}

	/// The shell working directory that relative paths resolve against.
	pub fn cwd(&self) -> &Path {
		self.paths.cwd()
	}

	/// Native working directory for utility subprocesses; rejects virtual filesystem views.
	pub fn native_cwd(&self) -> io::Result<&Path> {
		native_working_dir(self.fs(), self.cwd())
	}

	/// Resolves `path` to what the shell would open; see [`ShellPaths::resolve`].
	///
	/// Every path argument must go through this (or [`Host::paths`]) before
	/// touching the filesystem: the host process's working directory and
	/// descriptors are unrelated to the shell's.
	pub fn resolve(&self, path: impl AsRef<Path>) -> PathBuf {
		self.paths.resolve(path)
	}

	/// The resolver behind [`Host::resolve`], for utility state that outlives
	/// a `&Host` borrow.
	pub fn paths(&self) -> &ShellPaths {
		&self.paths
	}

	/// Filesystem for every utility path access, usable on its blocking worker.
	pub fn fs(&self) -> &BlockingFs {
		self.paths.fs()
	}

	/// The file mode creation mask for new files: the shell's `umask` once one
	/// was set, else the host process's. `0` where there is no umask. Read
	/// once per invocation.
	pub fn umask(&self) -> u32 {
		*self.umask.get_or_init(|| {
			#[cfg(unix)]
			{
				self.fs().creation_mask().unwrap_or_else(process_umask)
			}
			#[cfg(not(unix))]
			{
				0
			}
		})
	}

	/// Whether `path` identifies the regular file currently backing stdout.
	/// Always `false` unless the utility set [`Utility::CHECKS_STDOUT_PATH`].
	pub async fn path_is_stdout(&self, path: &Path) -> bool {
		match self.stdout_file().await {
			Some(stdout) => stdout.is(&self.vfs(), path).await,
			None => false,
		}
	}

	/// The regular file backing stdout, as a `Sync` value worker threads can
	/// test paths against; `None` when stdout is no regular file or the
	/// utility did not set [`Utility::CHECKS_STDOUT_PATH`].
	pub async fn stdout_file(&self) -> Option<StdoutFile> {
		if self.stdout_metadata.get().is_none() {
			let metadata = match &self.stdout_handle {
				Some(handle) => handle_metadata(handle).await,
				None => None,
			};
			let _ = self.stdout_metadata.set(metadata);
		}
		self.stdout_metadata
			.get()
			.and_then(Option::as_ref)
			.filter(|stdout| stdout.is_file())
			.map(|stdout| StdoutFile(stdout.clone()))
	}

	/// Whether the file behind an already-opened handle is the regular file
	/// currently backing stdout.
	///
	/// The handle counterpart of [`Host::path_is_stdout`]: GNU grep's guard
	/// against reading the file it writes is `SAME_INODE (st, out_stat)` —
	/// the same inode, not merely the same path — and `st` is what the
	/// *opened* input descriptor reports, not what the path it was opened by
	/// reports. Comparing the handle that was opened therefore cannot be
	/// defeated by a path that is replaced, or a symlink that is retargeted,
	/// between the check and the open.
	/// Always `false` unless the utility set [`Utility::CHECKS_STDOUT_PATH`].
	pub async fn opened_is_stdout(&self, opened: &Metadata) -> bool {
		self.stdout_file().await.is_some_and(|stdout| stdout.matches(opened))
	}

	/// Whether standard input is the regular file currently backing stdout.
	///
	/// GNU grep's guard against reading the file it writes is `SAME_INODE
	/// (st, out_stat)` — the same inode, not merely the same path — so the
	/// comparison is made between the two handles rather than between their
	/// paths, and a shell redirection (`< file` with `>> file`) is caught
	/// without ever opening the file again.
	/// Always `false` unless the utility set [`Utility::CHECKS_STDOUT_PATH`].
	pub async fn stdin_is_stdout(&self) -> bool {
		let Some(stdout) = self.stdout_file().await else {
			return false;
		};
		handle_metadata(self.stdin.file()).await.is_some_and(|stdin| stdout.matches(&stdin))
	}

	/// Whether stdout is the null device (`>/dev/null`).
	/// Always `false` unless the utility set [`Utility::CHECKS_STDOUT_PATH`].
	pub fn stdout_is_null_device(&self) -> bool {
		self.stdout_handle.as_ref().is_some_and(is_null_device)
	}

	/// Looks up an exported shell variable.
	///
	/// The shell's exported variables are *not* present in the host process
	/// environment, so `std::env::var` would miss them.
	pub fn var(&self, key: &str) -> Option<&str> {
		self.env.get(key).map(String::as_str)
	}

	/// The exported shell environment, for building a child process
	/// environment (`env_clear().envs(host.env())`).
	pub fn env(&self) -> impl Iterator<Item = (&str, &str)> {
		self.env.iter().map(|(k, v)| (k.as_str(), v.as_str()))
	}

	/// Whether the host has asked this invocation to stop (shell abort or
	/// `timeout`). Long internal loops — recursive directory walks in
	/// particular — poll this so cancellation is observed without waiting for
	/// stdin or for the whole work item to finish.
	pub fn is_cancelled(&self) -> bool {
		self.cancel.load(Ordering::Relaxed)
	}

	/// A cancellation flag that can be moved into worker threads and walker
	/// callbacks.
	pub fn cancel_flag(&self) -> Arc<AtomicBool> {
		Arc::clone(&self.cancel)
	}

	/// The flag to raise when the utility reports an error yet goes on, so
	/// its exit status does not show the failure; `None` when the shell asked
	/// for no such report.
	pub fn reported_error_flag(&self) -> Option<Arc<AtomicBool>> {
		self.reported_error.clone()
	}

	/// The embedding application's speech synthesizer, for `say`; `None`
	/// when the application has none.
	pub fn speech(&self) -> Option<Arc<dyn SpeechHost>> {
		self.speech.clone()
	}

	/// Whether the utility's caller retries a command line the system
	/// refuses as too long ([`Invocation::too_long_to_caller`]): a utility
	/// that has done nothing a retry would repeat when it runs its command
	/// (`env` without `--env0-from`, `ifne`) then runs it with
	/// [`ShellCommand::too_long_as_error`] and hands such a refusal up
	/// ([`Host::hand_up_too_long`]).
	#[must_use]
	pub fn too_long_to_caller(&self) -> bool {
		self.too_long_to_caller.is_some()
	}

	/// The most bytes of input the utility may hold at one time
	/// ([`Invocation::input_limit`]): a whole input, a line, or all the lines
	/// it keeps together ([`crate::held`]).
	#[must_use]
	pub const fn input_limit(&self) -> usize {
		self.input_limit
	}

	/// Hands `error`, a refusal of the utility's command as too long, to the
	/// caller that retries it ([`Host::too_long_to_caller`]); `false` when
	/// none asked or `error` carries no error number, and the utility
	/// reports it itself.
	pub fn hand_up_too_long(&self, error: &io::Error) -> bool {
		match (&self.too_long_to_caller, error.raw_os_error()) {
			(Some(slot), Some(code)) if code != 0 => {
				slot.store(code, Ordering::Relaxed);
				true
			},
			_ => false,
		}
	}

	/// The async facade of the host filesystem, for utilities awaiting
	/// provider I/O.
	pub fn vfs(&self) -> omp_vfs::Fs {
		self.paths.fs().to_async()
	}

	/// Whether stdin is a shell pipe, virtual file, or custom stream, and so should be treated
	/// as implicit input rather than a terminal. `rg PATTERN` uses this to
	/// decide between searching stdin and searching `.`.
	pub const fn stdin_is_search_input(&self) -> bool {
		self.stdin_is_search_input
	}

	/// Records a non-zero exit status while processing continues (the
	/// `cat a missing b` case: report, keep going, exit 1).
	pub const fn fail(&mut self, code: i32) {
		if code != 0 {
			self.exit_code = code;
		}
	}

	/// The status accumulated via [`Host::fail`]; 0 when nothing failed.
	pub const fn exit_code(&self) -> i32 {
		self.exit_code
	}

	/// Whether a write to stdout or stderr has hit a closed reader. The
	/// utility is, in process terms, already dead: stop work, skip
	/// diagnostics, and return; [`run_caught`] reports the SIGPIPE status.
	pub fn sigpipe_hit(&self) -> bool {
		self.sigpipe.is_hit()
	}

	/// Stops treating a closed reader as fatal, like `signal(SIGPIPE,
	/// SIG_IGN)`: broken-pipe writes stay ordinary `io::Error`s for the utility
	/// to handle (`tee -p`, `tee --output-error`).
	pub fn ignore_sigpipe(&self) {
		self.sigpipe.ignored.store(true, Ordering::Relaxed);
	}

	/// Writes `<name>: <message>` to stderr and records exit status `code`.
	pub fn error(&mut self, message: impl std::fmt::Display, code: i32) {
		let _ = writeln!(self.stderr, "{}: {message}", self.name);
		self.fail(code);
	}

	/// Writes `<name>: <message>` to stderr and leaves the exit status alone:
	/// a disclosure, not a failure.
	///
	/// Written through a duplicate of the stream, so a caller holding the
	/// host immutably can report something it could not determine.
	pub fn warn(&self, message: impl std::fmt::Display) {
		let mut stderr = self.stderr_clone();
		let _ = writeln!(stderr, "{}: {message}", self.name);
	}

	/// Writes `<name>: <message>` followed by GNU's `Try '<name> --help' for
	/// more information.`, records exit status `code`, and returns it.
	///
	/// For usage errors found after parsing (operand combinations, invalid
	/// option values); clap's own errors are rendered by [`run_utility`].
	pub fn usage_error(&mut self, message: impl std::fmt::Display, code: i32) -> i32 {
		let _ = writeln!(self.stderr, "{0}: {message}\nTry '{0} --help' for more information.", self.name);
		self.fail(code);
		code
	}

	/// Writes only the `Try '<name> --help' for more information.` pointer,
	/// after diagnostics already printed; records exit status `code` and
	/// returns it.
	pub fn try_help(&mut self, code: i32) -> i32 {
		let _ = writeln!(self.stderr, "Try '{} --help' for more information.", self.name);
		self.fail(code);
		code
	}

	/// Duplicates stdout, for utilities that hand a writer to a helper thread.
	pub fn stdout_clone(&self) -> OpenFile {
		self.stdout.clone()
	}

	/// Duplicates stderr as a raw [`OpenFile`], for utilities that hand a
	/// writer to a helper thread. Data pending in the buffered stderr (at most
	/// one partial line) is not carried over.
	pub fn stderr_clone(&self) -> OpenFile {
		self.stderr.dup_file()
	}

	/// Whether stdout is a regular file, where output is only observed once
	/// the utility exits.
	pub const fn stdout_is_regular_file(&self) -> bool {
		self.stdout_is_file
	}

	/// A buffered stdout with a flush policy chosen by the destination of
	/// fd 1; see [`StreamWriter`].
	///
	/// Utilities that emit output progressively — stream filters (`grep`,
	/// `sed`, `cut`) and directory walkers (`ls`, `fd`) — must write through
	/// this rather than a raw `BufWriter`, so their output is visible as it is
	/// produced. Batch emitters whose output only exists once all input is
	/// consumed (`sort`, `tac`, `seq`) may keep plain block buffering.
	pub fn stdout_writer(&self) -> StreamWriter {
		if let Some(streams) = &self.async_out {
			return StreamWriter::Async(streams.stdout.clone());
		}
		match &self.merged_out {
			Some(shared) => StreamWriter::Shared(Arc::clone(shared)),
			None => StreamWriter::new(self.stdout.clone(), self.stdout_is_file),
		}
	}

	/// Delivers pending output of stdout and stderr: everything for non-file destinations, regular-file output once 64 KiB is pending; returns at once when nothing is due.
	///
	/// Output of an async utility sits in memory until this runs; the adapter
	/// delivers whatever remains when the body ends. Sync utilities write
	/// through, so this is a no-op for them.
	///
	/// # Errors
	///
	/// The first write failure; a closed reader is [`io::ErrorKind::BrokenPipe`]
	/// and ends the utility with the SIGPIPE status.
	pub async fn flush_output(&self) -> io::Result<()> {
		self.drain_output(false).await
	}

	/// Delivers all pending output of stdout and stderr, whatever the
	/// destination: for a utility whose output is read while it runs and waits
	/// (a watcher's messages and event lines, also in a file).
	///
	/// # Errors
	///
	/// As for [`Host::flush_output`].
	pub async fn sync_output(&self) -> io::Result<()> {
		self.drain_output(true).await
	}

	/// [`Host::flush_output`] for a loop whose next unit of output follows
	/// without waiting (a walk, a search of listed files): delivers once
	/// [`PACED_BYTES`] are pending or [`PACED_INTERVAL`] has passed since
	/// `pace` last delivered, so a pipe's reader wakes per batch rather than
	/// per unit. A loop about to wait on anything else calls
	/// [`Host::flush_output`] first.
	///
	/// # Errors
	///
	/// As for [`Host::flush_output`].
	pub async fn pace_output(&self, pace: &mut OutputPace) -> io::Result<()> {
		let Some(streams) = &self.async_out else {
			return Ok(());
		};
		if pace.paced
			&& streams.stdout.pending_len() < PACED_BYTES
			&& streams.stderr.pending_len() < PACED_BYTES
			&& !pace.interval_passed()
		{
			return Ok(());
		}
		let delivered = self.flush_output().await;
		*pace = OutputPace::restart(pace.paced);
		delivered
	}

	/// The pace of a [`Host::pace_output`] loop starting now. Output to a
	/// terminal is not held back.
	pub fn output_pace(&self) -> OutputPace {
		let terminal = self
			.async_out
			.as_ref()
			.is_some_and(|streams| streams.stdout.is_terminal() || streams.stderr.is_terminal());
		OutputPace::restart(!terminal)
	}

	/// Delivers pending output: all of it when `full`, else as
	/// [`Host::flush_output`].
	async fn drain_output(&self, full: bool) -> io::Result<()> {
		let Some(streams) = &self.async_out else {
			return Ok(());
		};
		let stdout = streams.stdout.drain(full).await;
		let stderr = if streams.stdout.same_as(&streams.stderr) {
			Ok(())
		} else {
			streams.stderr.drain(full).await
		};
		stdout.and(stderr)
	}

	/// Reads up to `buf.len()` bytes of stdin (0 at EOF): a provider file through its async API, a descriptor once the reactor reports it readable.
	///
	/// Dropping the future cancels the read; nothing keeps running.
	///
	/// # Errors
	///
	/// The read error; [`omp_vfs::cancelled`] once the command is cancelled.
	pub async fn read_stdin(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		if buf.is_empty() {
			return Ok(0);
		}
		if self.stdin.cancel.fired() {
			return Err(omp_vfs::cancelled());
		}
		let source = open_stdin(&mut self.stdin_source, &self.stdin.file)?;
		until_cancelled(&self.stdin.cancel, source.read(buf)).await
	}

	/// Reads the rest of stdin into `buf`, failing with `io::ErrorKind::OutOfMemory` past `limit` bytes.
	///
	/// Returns the bytes appended; on an error, or when the future is dropped
	/// mid-read, `buf` keeps what was read within the limit.
	///
	/// # Errors
	///
	/// [`io::ErrorKind::OutOfMemory`] past `limit`, else the read error.
	pub async fn read_stdin_to_end(&mut self, buf: &mut Vec<u8>, limit: usize) -> io::Result<usize> {
		if self.stdin.cancel.fired() {
			return Err(omp_vfs::cancelled());
		}
		let source = open_stdin(&mut self.stdin_source, &self.stdin.file)?;
		until_cancelled(&self.stdin.cancel, source.read_to_end(buf, limit)).await
	}

	/// A launcher for child processes started by this utility.
	///
	/// Owned and `Clone`, so it can move into worker threads and into helper
	/// types that never see the `Host` itself — `sort --compress-program` spawns
	/// its compressor from inside the temp-file abstraction, for instance.
	pub fn child_env(&self) -> ChildEnv {
		ChildEnv {
			cwd:    self.paths.cwd().to_path_buf(),
			filesystem: self.fs().clone(),
			env:    Arc::new(
				self
					.env
					.iter()
					.map(|(k, v)| (k.clone(), v.clone()))
					.collect(),
			),
			stderr: self.stderr.dup_file(),
		}
	}

	/// Runs `command` in a subshell of the invoking shell and waits for it.
	///
	/// Dispatch is the shell's own (builtins before `PATH`, shell functions
	/// skipped, as for `command`), so an in-process utility sees the virtual
	/// `scheme://` paths no external program can open. The command writes
	/// straight to this utility's stdout and stderr descriptors; pending
	/// diagnostics are flushed first so output stays in order. Commands run in
	/// subshells, so a `cd` inside one cannot leak into the caller; a subshell's
	/// working directory is reset before each run.
	///
	/// # Errors
	///
	/// - [`io::ErrorKind::NotFound`]: no builtin or program is named `argv[0]`.
	/// - [`io::ErrorKind::PermissionDenied`]: the command cannot be executed
	///   (not executable, or an external program in a virtual directory).
	/// - [`io::ErrorKind::Interrupted`]: the shell cancelled this utility.
	/// - [`io::ErrorKind::Unsupported`]: the utility did not set
	///   [`Utility::RUNS_COMMANDS`].
	/// - Any other shell failure (bad working directory, redirection error).
	pub fn run_command(&mut self, command: ShellCommand) -> io::Result<CommandStatus> {
		let (requests, request, response) = self.enqueue(command, false)?;
		send_request(&requests, request)?;
		response.recv().map_err(|_| cancelled_command())?
	}

	/// Starts `command` as [`Host::run_command`] does, without waiting for it.
	///
	/// Commands started before earlier ones finish run concurrently, each in
	/// its own subshell (`xargs -P`); their output interleaves on this
	/// utility's descriptors. A command whose [`RunningCommand`] is dropped
	/// may never run; one already running is still waited for before the
	/// builtin returns.
	///
	/// # Errors
	///
	/// - [`io::ErrorKind::Interrupted`]: the shell cancelled this utility.
	/// - [`io::ErrorKind::Unsupported`]: the utility did not set
	///   [`Utility::RUNS_COMMANDS`].
	///
	/// Failures to run the command itself surface from [`RunningCommand::wait`].
	pub fn spawn_command(&mut self, command: ShellCommand) -> io::Result<RunningCommand> {
		let (requests, request, response) = self.enqueue(command, true)?;
		let (Some(finished), Some(link)) = (&request.finished, &self.commands) else {
			return Err(cancelled_command());
		};
		let (id, done) = (finished.id, link.finished.1.clone());
		send_request(&requests, request)?;
		Ok(RunningCommand {
			response,
			id,
			done,
			#[cfg(test)]
			waiting: link.waiting.clone(),
		})
	}

	/// Async twin of [`Host::run_command`]; the adapter keeps serving command
	/// requests while this is awaited.
	///
	/// # Errors
	///
	/// As for [`Host::run_command`], with [`AsyncUtility::RUNS_COMMANDS`].
	pub async fn run_command_async(&mut self, command: ShellCommand) -> io::Result<CommandStatus> {
		self.spawn_command_async(command).await?.wait().await
	}

	/// Async twin of [`Host::spawn_command`].
	///
	/// # Errors
	///
	/// As for [`Host::spawn_command`], with [`AsyncUtility::RUNS_COMMANDS`].
	pub async fn spawn_command_async(&mut self, command: ShellCommand) -> io::Result<RunningCommandAsync> {
		let _ = self.drain_output(true).await;
		let (requests, request, response) = self.enqueue(command, false)?;
		send_request(&requests, request)?;
		Ok(RunningCommandAsync { response })
	}

	/// Builds the request for `command`, flushing pending diagnostics first so
	/// output stays in order; `tracked` gives it a [`Finished`] for
	/// [`RunningCommand::try_wait_any`] and [`RunningCommand::wait_any`].
	fn enqueue(
		&mut self,
		mut command: ShellCommand,
		tracked: bool,
	) -> io::Result<(
		flume::WeakSender<CommandRequest>,
		CommandRequest,
		flume::Receiver<io::Result<CommandStatus>>,
	)> {
		let Some(link) = self.commands.as_mut() else {
			return Err(io::Error::new(
				io::ErrorKind::Unsupported,
				format!("{} cannot run commands", self.name),
			));
		};
		let finished = tracked.then(|| link.finished());
		let requests = link.requests.clone();
		command.cwd = command.cwd.map(|dir| self.paths.resolve(dir));
		let (reply, response) = flume::bounded(1);
		let _ = self.stderr.flush();
		Ok((requests, CommandRequest { command, reply, finished }, response))
	}
}

/// Sends `request` into the adapter's queue ([`Requests`]); fails with
/// [`cancelled_command`] once the adapter has stopped serving. The strong
/// sender lives for the send alone: kept, it would keep the queue, and a
/// request in it, past the adapter's end.
fn send_request(
	requests: &flume::WeakSender<CommandRequest>,
	request: CommandRequest,
) -> io::Result<()> {
	let requests = requests.upgrade().ok_or_else(cancelled_command)?;
	requests.send(request).map_err(|_| cancelled_command())
}

/// A host's end of the adapter's command requests ([`Host::run_command`]).
struct CommandLink {
	/// The adapter's queue, held weakly: the adapter owns it ([`Requests`]),
	/// so the requests still in it go when the adapter stops serving.
	requests: flume::WeakSender<CommandRequest>,
	/// The ids of the commands started with [`Host::spawn_command`] whose
	/// reply is in (or will never come), in the order they finished: what
	/// [`RunningCommand::try_wait_any`] reads instead of asking every
	/// command it holds.
	finished: (flume::Sender<u64>, flume::Receiver<u64>),
	/// The id of the next command started.
	next:     u64,
	/// Test-only: what each command started calls before the utility waits
	/// for it ([`Host::on_command_wait`]).
	#[cfg(test)]
	waiting:  Option<WaitHook>,
	/// Test-only: the queue's one strong sender where no adapter owns the
	/// queue ([`Host::queue_commands`]): the host's sends upgrade while the
	/// host lives, and dropping the host ends [`CommandQueue::answer_all`].
	#[cfg(test)]
	_open:    Option<flume::Sender<CommandRequest>>,
}

impl CommandLink {
	fn new(requests: flume::WeakSender<CommandRequest>) -> Self {
		Self {
			requests,
			finished: flume::unbounded(),
			next: 0,
			#[cfg(test)]
			waiting: None,
			#[cfg(test)]
			_open: None,
		}
	}

	/// The [`Finished`] of the next command started.
	fn finished(&mut self) -> Finished {
		let id = self.next;
		self.next += 1;
		Finished { id, to: self.finished.0.clone() }
	}
}

/// Test-only: the commands a test host starts ([`Host::queue_commands`]),
/// for the test to answer in place of the adapter: an answer is the
/// command's reply, and only then does the command count as finished, as
/// in the adapter's `drive`.
#[cfg(test)]
pub(crate) struct CommandQueue(flume::Receiver<CommandRequest>);

#[cfg(test)]
impl CommandQueue {
	/// Answers the oldest command started and not answered yet, if one is
	/// waiting: `None` when none is. Returns its command line.
	pub(crate) fn answer_next(
		&self,
		answer: impl FnOnce(&[OsString]) -> io::Result<CommandStatus>,
	) -> Option<Vec<OsString>> {
		self
			.0
			.try_recv()
			.ok()
			.map(|request| answer_request(request, answer))
	}

	/// Answers every command still waiting or started later, on a thread of
	/// its own, and sends each one's command line to `served` once answered.
	/// The thread ends once the host is dropped.
	pub(crate) fn answer_all(
		self,
		mut answer: impl FnMut(&[OsString]) -> io::Result<CommandStatus> + Send + 'static,
		served: flume::Sender<Vec<OsString>>,
	) -> std::thread::JoinHandle<()> {
		std::thread::spawn(move || {
			for request in &self.0 {
				let _ = served.send(answer_request(request, &mut answer));
			}
		})
	}
}

/// Sends `request` its reply from `answer`, then marks it finished.
#[cfg(test)]
fn answer_request(
	request: CommandRequest,
	answer: impl FnOnce(&[OsString]) -> io::Result<CommandStatus>,
) -> Vec<OsString> {
	let CommandRequest { command, reply, finished } = request;
	let argv = command.args().to_vec();
	let _ = reply.send(answer(&argv));
	drop(finished);
	argv
}

/// Test-only: what [`RunningCommand::wait_any`] calls before it waits
/// ([`Host::on_command_wait`]).
#[cfg(test)]
type WaitHook = Arc<dyn Fn() + Send + Sync>;

#[cfg(test)]
impl Host {
	/// Sends the commands this host starts ([`Host::spawn_command`],
	/// [`Host::run_command`]) to the returned [`CommandQueue`] instead of an
	/// adapter.
	pub(crate) fn queue_commands(&mut self) -> CommandQueue {
		let (open, queue) = flume::unbounded();
		let mut link = CommandLink::new(open.downgrade());
		link._open = Some(open);
		self.commands = Some(link);
		CommandQueue(queue)
	}

	/// Calls `waiting` on the utility's thread each time it is about to wait
	/// for one of the commands it started ([`RunningCommand::wait_any`]),
	/// before it waits: a test sees that the utility waits, and can answer a
	/// command there so the wait ends. Set after [`Host::queue_commands`].
	pub(crate) fn on_command_wait(&mut self, waiting: impl Fn() + Send + Sync + 'static) {
		let link = self.commands.as_mut().expect("commands queued first");
		link.waiting = Some(Arc::new(waiting));
	}
}

/// Sends its command's id to its host's [`CommandLink::finished`] when
/// dropped: after the adapter sent the command's reply, or with the
/// adapter's queue ([`Requests`]) or the adapter, which then never sends it.
struct Finished {
	id: u64,
	to: flume::Sender<u64>,
}

impl Drop for Finished {
	fn drop(&mut self) {
		let _ = self.to.send(self.id);
	}
}

/// A command started by [`Host::spawn_command_async`].
#[must_use = "a started command should be waited for"]
pub(crate) struct RunningCommandAsync {
	response: flume::Receiver<io::Result<CommandStatus>>,
}

impl RunningCommandAsync {
	/// Waits for the command to finish.
	///
	/// # Errors
	///
	/// As for [`Host::run_command`].
	pub async fn wait(self) -> io::Result<CommandStatus> {
		self.response.recv_async().await.map_err(|_| cancelled_command())?
	}
}

/// A command started by [`Host::spawn_command`].
#[must_use = "a started command should be waited for"]
pub(crate) struct RunningCommand {
	response: flume::Receiver<io::Result<CommandStatus>>,
	/// Its id in its host's [`CommandLink::finished`], and that channel.
	id:       u64,
	done:     flume::Receiver<u64>,
	/// Test-only: the host's [`CommandLink::waiting`].
	#[cfg(test)]
	waiting:  Option<WaitHook>,
}

impl RunningCommand {
	/// Waits for the command to finish.
	///
	/// # Errors
	///
	/// As for [`Host::run_command`].
	pub fn wait(self) -> io::Result<CommandStatus> {
		self.response.recv().map_err(|_| cancelled_command())?
	}

	/// Removes a finished command without waiting, if one is ready, with
	/// its index in `running`: it goes as by [`Vec::swap_remove`], so a
	/// caller keeping per-command data in a parallel `Vec` removes the same
	/// index. Every command of `running` comes from one host: the host's
	/// [`CommandLink::finished`] names the commands that finished, avoiding
	/// a scan of every parallel command. A singleton also checks its reply,
	/// since separate singleton lists share the host's completion channel.
	pub fn try_wait_any(running: &mut Vec<Self>) -> Option<(usize, io::Result<CommandStatus>)> {
		loop {
			let Ok(id) = running.first()?.done.try_recv() else {
				break;
			};
			if let Some(finished) = Self::take(running, id) {
				return Some(finished);
			}
		}
		// Perl waits for individual children of one host in separate lists.
		// Another child's poll may have consumed this child's notification;
		// its own reply still determines whether it has finished.
		if running.len() != 1 {
			return None;
		}
		let status = match running[0].response.try_recv() {
			Ok(status) => status,
			Err(flume::TryRecvError::Disconnected) => Err(cancelled_command()),
			Err(flume::TryRecvError::Empty) => return None,
		};
		drop(running.pop());
		Some((0, status))
	}

	/// Waits for whichever of `running` finishes first and removes it from
	/// the list as [`RunningCommand::try_wait_any`] does, returning its
	/// index; `None` when `running` is empty.
	///
	/// # Errors
	///
	/// As for [`Host::run_command`], for the command that finished.
	pub fn wait_any(running: &mut Vec<Self>) -> Option<(usize, io::Result<CommandStatus>)> {
		#[cfg(test)]
		if let Some(waiting) = running.first().and_then(|command| command.waiting.clone()) {
			waiting();
		}
		loop {
			let id = running.first()?.done.recv().ok()?;
			if let Some(finished) = Self::take(running, id) {
				return Some(finished);
			}
		}
	}

	/// Removes the command `id` from `running`, with how it ended; `None`
	/// when it is not there (it was waited for already, or dropped). Its
	/// reply is in: the id comes after it, or once the adapter is gone.
	fn take(running: &mut Vec<Self>, id: u64) -> Option<(usize, io::Result<CommandStatus>)> {
		let index = running.iter().position(|command| command.id == id)?;
		let command = running.swap_remove(index);
		let status = command.response.try_recv().unwrap_or_else(|_| Err(cancelled_command()));
		Some((index, status))
	}
}

/// A file read once by a utility, for the child shell to use without
/// reopening its path. This is input to the source loader, not a VFS mount.
pub struct SourceSnapshot {
	/// Absolute path the file was read from.
	pub path:  String,
	/// Exact bytes read from that path.
	pub bytes: Vec<u8>,
}

impl std::fmt::Debug for SourceSnapshot {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("SourceSnapshot")
			.field("path", &self.path)
			.field("len", &self.bytes.len())
			.finish()
	}
}

/// A command a utility asks its [`CommandRunner`] to run, in one of two
/// kinds:
///
/// - an argv ([`ShellCommand::new`]; `xargs`, `find -exec`, `env`, `ifne`):
///   `argv[0]` names the builtin or program, which is looked up before it
///   runs, so a missing one fails the request itself;
/// - a command line ([`ShellCommand::line`]; `awk`'s `system()` and pipes):
///   shell source the invoking shell parses and runs, like `sh -c` but in the
///   shell itself. Nothing is looked up beforehand: a missing command is the
///   shell's own diagnostic and status 127 from the run.
///
/// Either way, environment changes, [`ShellCommand::current_dir`] and
/// [`ShellCommand::stdin`] apply the same way. Stdin defaults to the null
/// device, as GNU `xargs` and `find -exec` give their children. Stdout and
/// stderr are the utility's own unless overridden with
/// [`ShellCommand::stdout`] and [`ShellCommand::stderr`].
pub struct ShellCommand {
	argv:    Vec<OsString>,
	argv0:   Option<OsString>,
	/// The source of a command-line command; `argv` is then empty.
	line:    Option<OsString>,
	cwd:     Option<PathBuf>,
	stdin:   Option<Fd>,
	stdout:  Option<Fd>,
	stderr:  Option<Fd>,
	env:     Vec<EnvChange>,
	source_snapshot: Option<Arc<SourceSnapshot>>,
	/// Signal numbers to deliver to the command while it runs.
	signals: Option<flume::Receiver<i32>>,
	too_long_as_error: bool,
	refusal_as_error: bool,
}

/// One environment change a [`ShellCommand`] makes for its own command,
/// applied in order on top of the invoking shell's environment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EnvChange {
	/// Drop every exported variable (`env -i`).
	Clear,
	/// Remove the named variable, exported or not (`env -u`).
	Remove(OsString),
	/// Set and export the variable (`env NAME=VALUE`).
	Set(OsString, OsString),
}

impl ShellCommand {
	/// A command running `argv`; `argv[0]` names the builtin or program.
	#[must_use]
	pub fn new(argv: Vec<OsString>) -> Self {
		Self {
			argv,
			argv0: None,
			line: None,
			cwd: None,
			stdin: None,
			stdout: None,
			stderr: None,
			env: Vec::new(),
			source_snapshot: None,
			signals: None,
			too_long_as_error: false,
			refusal_as_error: false,
		}
	}

	/// A command line `source` for the invoking shell to parse and run in a
	/// subshell of its own, with no positional parameters (`sh -c source`).
	#[must_use]
	pub fn line(source: impl Into<OsString>) -> Self {
		Self {
			argv: Vec::new(),
			argv0: None,
			line: Some(source.into()),
			cwd: None,
			stdin: None,
			stdout: None,
			stderr: None,
			env: Vec::new(),
			source_snapshot: None,
			signals: None,
			too_long_as_error: false,
			refusal_as_error: false,
		}
	}

	/// The argv; `argv[0]` names the builtin or program to look up. Empty for
	/// a command line ([`ShellCommand::source`]).
	#[must_use]
	pub fn args(&self) -> &[OsString] {
		&self.argv
	}

	/// The source of a command made by [`ShellCommand::line`]; `None` for an
	/// argv command.
	#[must_use]
	pub fn source(&self) -> Option<&std::ffi::OsStr> {
		self.line.as_deref()
	}

	/// The `argv[0]` presented to the command instead of the looked-up name
	/// (`env -a`); `None` presents `argv[0]` itself.
	#[must_use]
	pub fn presented_argv0(&self) -> Option<&std::ffi::OsStr> {
		self.argv0.as_deref()
	}

	/// The absolute directory the command runs in; `None` runs it in the
	/// invocation's working directory.
	#[must_use]
	pub fn dir(&self) -> Option<&Path> {
		self.cwd.as_deref()
	}

	/// The environment changes for this command, in the order they apply.
	#[must_use]
	pub fn env_changes(&self) -> &[EnvChange] {
		&self.env
	}

	/// Takes the command's stdin; `None` means the null device.
	pub fn take_stdin(&mut self) -> Option<Fd> {
		self.stdin.take()
	}

	/// Takes the command's stdout; `None` means the utility's stdout.
	pub fn take_stdout(&mut self) -> Option<Fd> {
		self.stdout.take()
	}

	/// Takes the command's stderr; `None` means the utility's stderr.
	pub fn take_stderr(&mut self) -> Option<Fd> {
		self.stderr.take()
	}

	/// Supplies an immutable input to the child shell's snapshot loader.
	#[must_use]
	pub fn source_snapshot(mut self, file: SourceSnapshot) -> Self {
		self.source_snapshot = Some(Arc::new(file));
		self
	}

	/// Takes the snapshot before dispatching the child shell.
	pub fn take_source_snapshot(&mut self) -> Option<Arc<SourceSnapshot>> {
		self.source_snapshot.take()
	}

	/// Takes the channel of signals for the command
	/// ([`ShellCommand::signals`]); `None` when the utility sends none.
	pub fn take_signals(&mut self) -> Option<flume::Receiver<i32>> {
		self.signals.take()
	}

	/// Presents `argv0` to the command as its `argv[0]` (`env -a`); the
	/// command is still looked up by the `argv[0]` given to
	/// [`ShellCommand::new`]. A builtin receives it as its first argument.
	pub fn argv0(mut self, argv0: impl Into<OsString>) -> Self {
		self.argv0 = Some(argv0.into());
		self
	}

	/// Starts the command from an empty environment (`env -i`): every
	/// exported variable is gone. Unexported shell variables, which were never
	/// part of the environment, stay.
	///
	/// This and [`ShellCommand::env_remove`] and [`ShellCommand::env`] apply
	/// in call order, to this command only: the worker subshell gets its
	/// variables back once the command finishes, so neither later commands
	/// nor the invoking shell see the change. A command with environment
	/// changes is looked up on its own `PATH`, or with no `PATH` on the
	/// default search path `execvp` uses, never through the shell's hash
	/// table.
	pub fn env_clear(mut self) -> Self {
		self.env.push(EnvChange::Clear);
		self
	}

	/// Removes the variable `name` for the command (`env -u`), exported or
	/// not. See [`ShellCommand::env_clear`] for the scope of the change.
	pub fn env_remove(mut self, name: impl Into<OsString>) -> Self {
		self.env.push(EnvChange::Remove(name.into()));
		self
	}

	/// Sets `name` to `value` in the command's environment (`env NAME=VALUE`).
	/// See [`ShellCommand::env_clear`] for the scope of the change.
	pub fn env(mut self, name: impl Into<OsString>, value: impl Into<OsString>) -> Self {
		self.env.push(EnvChange::Set(name.into(), value.into()));
		self
	}

	/// Runs in `dir` (relative to the shell's working directory) instead of
	/// the shell's working directory; `find -execdir` uses this.
	pub fn current_dir(mut self, dir: impl Into<PathBuf>) -> Self {
		self.cwd = Some(dir.into());
		self
	}

	/// Feeds `stdin` to the command as fd 0.
	pub fn stdin(mut self, stdin: Fd) -> Self {
		self.stdin = Some(stdin);
		self
	}

	/// Sends the command's fd 1 to `stdout` instead of the utility's stdout.
	pub fn stdout(mut self, stdout: Fd) -> Self {
		self.stdout = Some(stdout);
		self
	}

	/// Sends the command's fd 2 to `stderr` instead of the utility's stderr.
	pub fn stderr(mut self, stderr: Fd) -> Self {
		self.stderr = Some(stderr);
		self
	}

	/// Delivers every signal number sent on `signals` (the platform's
	/// numbering; Linux's on Windows) to the command while it runs, as a
	/// signal to its process group would: the command and everything it
	/// started get it. `watchexec` and `entr -r` stop and restart their
	/// command this way.
	pub fn signals(mut self, signals: flume::Receiver<i32>) -> Self {
		self.signals = Some(signals);
		self
	}

	/// Reports a program the system refuses to run because the command line
	/// is too long (`E2BIG`, `ENAMETOOLONG`, `ENOMEM`: [`command_line_too_long`])
	/// as that error from [`RunningCommand::wait`], with nothing printed for
	/// it, so the utility can retry with fewer arguments (`xargs`). Only the
	/// program the command names counts: a builtin's own `exec` (`eval '…;
	/// exec prog'`) keeps the shell's diagnostic and status 126, since a retry
	/// would repeat what the builtin did first. Otherwise, and on Windows, the
	/// shell prints its diagnostic and the command ends with status 126.
	pub fn too_long_as_error(mut self) -> Self {
		self.too_long_as_error = true;
		self
	}

	/// Whether [`ShellCommand::too_long_as_error`] was asked for (or
	/// [`ShellCommand::refusal_as_error`]).
	#[must_use]
	pub fn too_long_is_error(&self) -> bool {
		self.too_long_as_error
	}

	/// Reports every refusal of the system to start the program the command
	/// names as that error from [`RunningCommand::wait`], with nothing
	/// printed for it: a line too long, as [`ShellCommand::too_long_as_error`]
	/// does, and any other (`EACCES`, `ENOENT` of a `#!` interpreter,
	/// `ENAMETOOLONG` of a path), so the utility reports a command it cannot
	/// run in its own words (`env`, in coreutils'). `ENOEXEC` is no refusal:
	/// the shell runs such a file as a script, as `execvp` does. A builtin's
	/// own `exec` keeps the shell's diagnostic, as for
	/// [`ShellCommand::too_long_as_error`]; so does every refusal on Windows.
	pub fn refusal_as_error(mut self) -> Self {
		self.too_long_as_error = true;
		self.refusal_as_error = true;
		self
	}

	/// Whether [`ShellCommand::refusal_as_error`] was asked for.
	#[must_use]
	pub fn refusal_is_error(&self) -> bool {
		self.refusal_as_error
	}
}

/// Whether `error`, the failure to start `program` in the working directory
/// `cwd` with a command line whose arguments take `line` bytes
/// ([`line_bytes`]), is the system refusing the line as too long, as a
/// command run with [`ShellCommand::too_long_as_error`] reports it: `E2BIG`,
/// or `ENAMETOOLONG` or `ENOMEM` as GKE Sandbox (gVisor) says it. A utility
/// that batches arguments retries such a line in halves, as GNU xargs does.
///
/// `ENOMEM` counts only for a line past [`GVISOR_EXEC_ARGS_MAX`]: gVisor
/// before google/gvisor@bd278996 refuses such a line with `ENOMEM` when its
/// strings end exactly on that limit with more to come. Linux's `ENOMEM` (the
/// kernel out of memory) of so long a line is retried too, which costs only
/// the halves' starts. A shorter line's `ENOMEM` is not its length: Linux's,
/// or gVisor's when the environment's strings fill the limit, which fewer
/// arguments cannot help.
///
/// `ENAMETOOLONG` counts only when nothing else can have caused it:
/// - The line is longer than POSIX's least `ARG_MAX` (`_POSIX_ARG_MAX`,
///   4,096 bytes), which no system refuses: a short line's `ENAMETOOLONG`
///   is a path's, such as a `#!` interpreter's past `NAME_MAX`.
/// - The program's path and the working directory are each shorter than
///   `PATH_MAX`, with no name in them longer than `NAME_MAX`: a working
///   directory past `PATH_MAX` refuses every command alike, however few its
///   arguments.
/// - A program named by its path is no `#!` script whose interpreter the
///   system cannot reach by its path ([`interpreter_path_too_long`]),
///   whatever the line's size, as GNU's xargs never splits it.
///
/// `program` is the name the utility gave: a relative path runs from `cwd`,
/// and a bare name is looked up on `PATH`, where only a path that fits is
/// found (the shell's twin reads that program: a refusal it finds to be the
/// interpreter's reaches the utility without its `errno`). `cwd` is taken
/// lexically normalized (`-execdir`'s `<dir>/./sub` is `<dir>/sub`), as the
/// shell enters it.
///
/// The shell's twin, `refused_as_too_long` in pi-shell's VM
/// (`bash/vm/command.rs`), decides which refusals reach the utility; the
/// two apply the same rule.
#[cfg(unix)]
pub(crate) fn command_line_too_long(error: &io::Error, program: &Path, line: usize, cwd: &Path) -> bool {
	use std::os::unix::ffi::OsStrExt as _;
	match error.raw_os_error() {
		Some(libc::E2BIG) => true,
		Some(libc::ENOMEM) => line > GVISOR_EXEC_ARGS_MAX,
		Some(libc::ENAMETOOLONG) if line > POSIX_ARG_MAX => {
			let cwd = omp_vfs::normalize_lexically(cwd);
			let named = program.as_os_str().as_bytes().contains(&b'/');
			let program = if named { cwd.join(program) } else { program.to_path_buf() };
			path_fits(&program) && path_fits(&cwd) && !(named && interpreter_path_too_long(&program, &cwd))
		},
		_ => false,
	}
}

/// Whether the program at `path` is a `#!` script whose interpreter the
/// system cannot reach by its path: the interpreter its first line names
/// (read as the kernel reads it, from the file's first 256 bytes; relative
/// to `cwd` when relative) is past `PATH_MAX` or holds a name past
/// `NAME_MAX`, or looking it up fails with `ENAMETOOLONG` (a symlink on its
/// way names one). Only read for an `ENAMETOOLONG` of a long line, the one
/// refusal it decides. The shell's twin is `interpreter_path_too_long` in
/// pi-shell's VM.
#[cfg(unix)]
fn interpreter_path_too_long(path: &Path, cwd: &Path) -> bool {
	use std::{io::Read as _, os::unix::ffi::OsStrExt as _};
	let Ok(mut file) = std::fs::File::open(path) else {
		return false;
	};
	let mut head = [0; 256];
	let mut used = 0;
	while used < head.len() {
		match file.read(&mut head[used..]) {
			Ok(0) => break,
			Ok(n) => used += n,
			Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
			Err(_) => return false,
		}
	}
	let Some(line) = head[..used].strip_prefix(b"#!") else {
		return false;
	};
	let line = &line[line.iter().take_while(|&&c| c == b' ' || c == b'\t').count()..];
	let end = line
		.iter()
		.position(|&c| matches!(c, b' ' | b'\t' | b'\n' | b'\0'))
		.unwrap_or(line.len());
	if end == 0 {
		return false;
	}
	let interpreter = cwd.join(std::ffi::OsStr::from_bytes(&line[..end]));
	!path_fits(&interpreter)
		|| std::fs::metadata(&interpreter).is_err_and(|error| error.raw_os_error() == Some(libc::ENAMETOOLONG))
}

/// POSIX's least `ARG_MAX` (`_POSIX_ARG_MAX`): no system refuses a command
/// line whose arguments take no more.
#[cfg(unix)]
const POSIX_ARG_MAX: usize = 4096;

/// The most bytes of argument strings, each with its NUL, that gVisor's
/// `execve` copies (`ExecMaxTotalSize` in its
/// `pkg/sentry/syscalls/linux/sys_thread.go`). Releases before
/// google/gvisor@bd278996 refuse a longer line with `ENAMETOOLONG` when a
/// string crosses the limit, and with `ENOMEM` when the strings end exactly
/// on it and more follow (`CopyInVector` finds nothing left for the next
/// one). The shell's twin is `GVISOR_EXEC_ARGS_MAX` in omp-shell's VM.
#[cfg(unix)]
const GVISOR_EXEC_ARGS_MAX: usize = 2 << 20;

/// The bytes the arguments `argv` take in a command line: each string and
/// its terminating NUL, as the system counts them.
pub(crate) fn line_bytes<S: AsRef<OsStr>>(argv: impl IntoIterator<Item = S>) -> usize {
	argv.into_iter().map(|arg| arg.as_ref().len() + 1).sum()
}

/// Whether the system takes `path` as a name: shorter than `PATH_MAX`, with
/// no name in it longer than `NAME_MAX` (255 on Linux and macOS; the `libc`
/// crate has no macOS constant).
#[cfg(unix)]
fn path_fits(path: &Path) -> bool {
	use std::os::unix::ffi::OsStrExt as _;
	const NAME_MAX: usize = 255;
	let bytes = path.as_os_str().as_bytes();
	bytes.len() < libc::PATH_MAX as usize && bytes.split(|&b| b == b'/').all(|name| name.len() <= NAME_MAX)
}

/// Windows commands are not split (the shell keeps its diagnostic for every
/// refused start): see the Unix twin.
#[cfg(not(unix))]
pub(crate) fn command_line_too_long(_error: &io::Error, _program: &Path, _line: usize, _cwd: &Path) -> bool {
	false
}

#[cfg(all(test, unix))]
mod too_long_tests {
	use std::{io, path::Path};

	use super::{GVISOR_EXEC_ARGS_MAX, POSIX_ARG_MAX, command_line_too_long};

	/// `E2BIG` is always a line too long; `ENAMETOOLONG` only for a line
	/// longer than `_POSIX_ARG_MAX` when neither the program's path nor the
	/// (normalized) working directory is past `PATH_MAX` or holds a name past
	/// `NAME_MAX`; `ENOMEM` only past gVisor's limit (the test below); any
	/// other error never is.
	#[test]
	fn enametoolong_is_a_line_too_long_only_when_no_path_is() {
		let e2big = io::Error::from_raw_os_error(libc::E2BIG);
		let enametoolong = io::Error::from_raw_os_error(libc::ENAMETOOLONG);
		let path_max = libc::PATH_MAX as usize;
		let longest = format!("/{}", "d/".repeat((path_max - 2) / 2));
		let longest = &longest[..path_max - 1];
		let too_long = format!("{longest}d");
		let name = "n".repeat(255);
		let long = POSIX_ARG_MAX + 1;
		let fits = |program: &str, cwd: &str| {
			command_line_too_long(&enametoolong, Path::new(program), long, Path::new(cwd))
		};
		assert!(command_line_too_long(&e2big, Path::new(&too_long), 2, Path::new(&too_long)));
		assert!(fits("/usr/bin/printf", "/tmp"));
		assert!(fits("printf", longest), "a bare name is looked up on PATH, not under the directory");
		assert!(fits(&format!("/{name}"), &format!("/{name}")));
		assert!(fits("/usr/bin/printf", longest));
		assert!(!fits("/usr/bin/printf", &too_long), "a working directory past PATH_MAX");
		assert!(!fits(&too_long, "/tmp"), "a program path past PATH_MAX");
		assert!(!fits("./sub/printf", longest), "a relative program path runs from the directory");
		assert!(!fits("/usr/bin/printf", &format!("/{name}n")), "a directory name past NAME_MAX");
		assert!(!fits(&format!("{name}n"), "/tmp"), "a program name past NAME_MAX");
		// `-execdir`'s `<dir>/./sub` is entered as `<dir>/sub`: `PATH_MAX`
		// bytes as given, two fewer normalized.
		let dir = &longest[..path_max - 4];
		assert!(fits("/usr/bin/printf", &format!("{dir}/./d")), "the directory is taken normalized");
		let short = |errno: i32, line: usize| {
			command_line_too_long(&io::Error::from_raw_os_error(errno), Path::new("./s"), line, Path::new("/tmp"))
		};
		assert!(!short(libc::ENAMETOOLONG, POSIX_ARG_MAX), "a line no system refuses: a path's error");
		assert!(short(libc::ENAMETOOLONG, POSIX_ARG_MAX + 1));
		assert!(short(libc::E2BIG, 2), "E2BIG is the line's, however short");
		let other = io::Error::from_raw_os_error(libc::EACCES);
		assert!(!command_line_too_long(&other, Path::new("/usr/bin/printf"), long, Path::new("/tmp")));
	}

	/// `ENOMEM` is a line too long only for a line past gVisor's 2 MiB of
	/// argument strings, which gVisor before google/gvisor@bd278996 refuses
	/// with it when the strings end exactly on the limit; whatever the
	/// program's path or the directory, since gVisor says it before it
	/// looks either up. A line that fits is not refused for its length.
	#[test]
	fn enomem_is_a_line_too_long_only_past_gvisors_limit() {
		let enomem = io::Error::from_raw_os_error(libc::ENOMEM);
		let too_long = |program: &str, line: usize, cwd: &str| {
			command_line_too_long(&enomem, Path::new(program), line, Path::new(cwd))
		};
		assert_eq!(GVISOR_EXEC_ARGS_MAX, 2 * 1024 * 1024);
		assert!(too_long("/usr/bin/printf", GVISOR_EXEC_ARGS_MAX + 1, "/tmp"));
		assert!(too_long("printf", 3 * GVISOR_EXEC_ARGS_MAX, "/tmp"));
		let name = "n".repeat(256);
		assert!(too_long(&format!("./{name}"), GVISOR_EXEC_ARGS_MAX + 1, "/tmp"), "a path is no matter");
		assert!(!too_long("/usr/bin/printf", GVISOR_EXEC_ARGS_MAX, "/tmp"), "a line gVisor takes whole");
		assert!(!too_long("/usr/bin/printf", POSIX_ARG_MAX + 1, "/tmp"));
		assert!(!too_long("/usr/bin/printf", 2, "/tmp"));
	}

	/// An `ENAMETOOLONG` of a long line whose program is a `#!` script with
	/// an interpreter the system cannot reach by its path (a symlink to a
	/// name past `NAME_MAX`) is the interpreter's, whatever the line's size;
	/// a script whose interpreter is reachable, and a program with no `#!`,
	/// keep the line's (gVisor's `ENAMETOOLONG` for `E2BIG`).
	#[test]
	fn enametoolong_of_a_shebang_interpreter_is_no_line_too_long() {
		use std::os::unix::fs::PermissionsExt as _;

		let dir = tempfile::tempdir().unwrap();
		let at = |name: &str| dir.path().join(name);
		std::os::unix::fs::symlink(at(&"0".repeat(256)), at("ll")).unwrap();
		for (name, text) in [
			("s", format!("#!{}\n", at("ll").display())),
			("tab", format!("#! \t{} -x\n", at("ll").display())),
			("relative", "#!ll\n".to_owned()),
			("sh", "#!/bin/sh\n".to_owned()),
			("plain", "echo hi\n".to_owned()),
		] {
			std::fs::write(at(name), text).unwrap();
			std::fs::set_permissions(at(name), std::fs::Permissions::from_mode(0o755)).unwrap();
		}
		let enametoolong = io::Error::from_raw_os_error(libc::ENAMETOOLONG);
		let too_long =
			|program: &str, line: usize| command_line_too_long(&enametoolong, Path::new(program), line, dir.path());
		let long = POSIX_ARG_MAX * 4;
		for program in ["./s", "./tab", "./relative"] {
			assert!(!too_long(program, long), "{program}: the interpreter's path is the error");
		}
		for program in ["./sh", "./plain", "./missing", "/usr/bin/printf"] {
			assert!(too_long(program, long), "{program}: the line's");
		}
		let e2big = io::Error::from_raw_os_error(libc::E2BIG);
		assert!(command_line_too_long(&e2big, Path::new("./s"), long, dir.path()), "E2BIG is the line's");
	}
}

/// How a command run through [`Host::run_command`] ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CommandStatus {
	/// A builtin returned, or a process exited, with this status.
	Exited(u8),
	/// A process was killed by this signal.
	Signaled(i32),
}

impl CommandStatus {
	/// Whether the command exited with status 0.
	#[must_use]
	pub const fn success(self) -> bool {
		matches!(self, Self::Exited(0))
	}

	/// The status a shell reports in `$?`: the exit status, or `128 + signal`.
	#[must_use]
	pub const fn code(self) -> i32 {
		match self {
			Self::Exited(code) => code as i32,
			Self::Signaled(signal) => 128 + signal,
		}
	}
}

impl From<std::process::ExitStatus> for CommandStatus {
	fn from(status: std::process::ExitStatus) -> Self {
		#[cfg(unix)]
		{
			use std::os::unix::process::ExitStatusExt;
			if let Some(signal) = status.signal() {
				return Self::Signaled(signal);
			}
		}
		Self::Exited(status.code().map_or(1, |code| (code & 0xff) as u8))
	}
}

/// A [`Host::spawn_command`] call in flight from the utility's blocking worker
/// to the adapter's [`CommandRunner`].
struct CommandRequest {
	command:  ShellCommand,
	reply:    flume::Sender<io::Result<CommandStatus>>,
	/// For a command started with [`Host::spawn_command`]: dropped once the
	/// reply went out.
	finished: Option<Finished>,
}

/// The error a utility sees once the adapter stops serving commands: the
/// shell cancelled it, so its request was dropped unanswered.
fn cancelled_command() -> io::Error {
	io::Error::new(io::ErrorKind::Interrupted, "command cancelled")
}

/// Runs the command lines of the utilities that set
/// [`Utility::RUNS_COMMANDS`] (`env`, `ifne`, `xargs`, `find -exec`): the
/// embedding shell's half of [`Host::spawn_command`].
///
/// [`run`](crate::extras::run) calls [`CommandRunner::start`] from the task
/// driving the utility, once per request, and polls every returned future
/// concurrently (`xargs -P`) until it resolves, even after the invocation is
/// cancelled: a command already started is always awaited, so none keeps
/// writing to the utility's descriptors. The runner itself is dropped when the
/// invocation is cancelled or ends.
///
/// A command runs with its own [`ShellCommand::take_stdin`] (else the null
/// device), its own [`ShellCommand::take_stdout`] (else the utility's stdout),
/// and its own [`ShellCommand::take_stderr`] (else the utility's stderr),
/// receiving the signals
/// of [`ShellCommand::take_signals`], in
/// [`ShellCommand::dir`] (else the invocation's working directory), with
/// [`ShellCommand::env_changes`] applied to that command only. A command line
/// ([`ShellCommand::source`]) is parsed and run by the shell itself, with no
/// lookup first. Side effects on shell state (`cd`, assignments) must not
/// reach the invoking shell.
pub trait CommandRunner: Send {
	/// Starts `command`, resolving with how it ended.
	///
	/// # Errors
	///
	/// The future fails with [`io::ErrorKind::NotFound`] when nothing is named
	/// `argv[0]`, [`io::ErrorKind::PermissionDenied`] when it cannot be
	/// executed, and any other kind for other failures to run it. A command
	/// line the system refuses as too long fails with that error (`E2BIG`,
	/// `ENAMETOOLONG`, `ENOMEM`) at least for a command that asks for it
	/// ([`ShellCommand::too_long_is_error`]), and so does any other refusal
	/// to start its program for a command that asks for that
	/// ([`ShellCommand::refusal_is_error`]).
	fn start(&mut self, command: ShellCommand) -> BoxFuture<'static, io::Result<CommandStatus>>;

	/// A test hook: what the adapter calls once `command`'s reply has gone
	/// out and the utility can take its end in (before its next start,
	/// `xargs -P 0`); asked for just before [`CommandRunner::start`]. A test
	/// waits for it to see that moment with no deadline. It runs inside the
	/// adapter's loop, so it must return at once and never block. The
	/// default asks for nothing, as every runner outside tests should.
	fn on_finished(&mut self, _command: &ShellCommand) -> Option<Box<dyn FnOnce() + Send>> {
		None
	}
}

/// Buffered writer for a utility's output streams, with a flush policy
/// matching the destination.
///
/// When the destination is a regular file (or the null device), nothing
/// observes the output until the utility exits, so writes are block-buffered
/// for throughput. Everywhere else — a pipe to the next pipeline stage, the
/// harness capture pipe behind the TUI's live tool output (a pipe fd wrapped
/// in `OpenFile::File`, hence the `fstat` in [`Destination::of`] rather than
/// a variant match), or an in-memory stream — writes are line-buffered so
/// each completed line is visible as soon as it is produced rather than when
/// the utility exits.
///
/// Construct via [`Host::stdout_writer`]; [`StreamWriter::line`] and
/// [`StreamWriter::block`] force a policy. An async utility writes to
/// [`StreamWriter::Async`] instead and asks the host when to deliver
/// ([`Host::flush_output`], [`Host::pace_output`], [`Host::sync_output`]).
pub(crate) enum StreamWriter {
	/// Block-buffered: flushed when full, on drop, and on explicit `flush`.
	Block(BufWriter<OpenFile>),
	/// Line-buffered: additionally flushed through the last newline of every
	/// write.
	Line(LineWriter<OpenFile>),
	/// A serialized handle onto a writer shared by stdout and stderr, used
	/// when fd 1 and fd 2 have the same destination (`2>&1`, or the default
	/// capture pipe): one buffer means diagnostics and output interleave in
	/// exactly the order they were written.
	Shared(Arc<Mutex<StreamWriter>>),
	/// Memory-backed output of an async utility: writes append to a buffer
	/// the host delivers asynchronously (see [`Host::flush_output`]).
	Async(AsyncOut),
}

impl StreamWriter {
	const BLOCK_CAPACITY: usize = 64 * 1024;
	const LINE_CAPACITY: usize = 16 * 1024;

	/// Picks the policy for a destination: block for a regular file, line
	/// otherwise. `regular_file` comes from the stream's [`Destination`],
	/// sampled before any wrapper hides the descriptor.
	pub fn new(file: OpenFile, regular_file: bool) -> Self {
		if regular_file { Self::block(file) } else { Self::line(file) }
	}

	/// Forces line buffering regardless of destination.
	pub fn line(file: OpenFile) -> Self {
		Self::Line(LineWriter::with_capacity(Self::LINE_CAPACITY, file))
	}

	/// Forces block buffering regardless of destination.
	pub fn block(file: OpenFile) -> Self {
		Self::Block(BufWriter::with_capacity(Self::BLOCK_CAPACITY, file))
	}

	/// Duplicates the underlying descriptor as a raw [`OpenFile`], for
	/// utilities that hand a writer to helper threads. Buffered data pending
	/// in this writer (at most one partial line under the line policy) is not
	/// carried over.
	pub fn dup_file(&self) -> OpenFile {
		match self {
			Self::Block(w) => w.get_ref().clone(),
			Self::Line(w) => w.get_ref().clone(),
			Self::Shared(shared) => shared.lock().dup_file(),
			Self::Async(out) => out.dup_file(),
		}
	}

	/// Whether the destination is a terminal, mirroring
	/// [`OpenFile::is_terminal`].
	pub fn is_terminal(&self) -> bool {
		match self {
			Self::Block(w) => w.get_ref().is_terminal(),
			Self::Line(w) => w.get_ref().is_terminal(),
			Self::Shared(shared) => shared.lock().is_terminal(),
			Self::Async(out) => out.is_terminal(),
		}
	}
}

impl Write for StreamWriter {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		match self {
			Self::Block(w) => w.write(buf),
			Self::Line(w) => w.write(buf),
			Self::Shared(shared) => shared.lock().write(buf),
			Self::Async(out) => out.write(buf),
		}
	}

	fn flush(&mut self) -> io::Result<()> {
		match self {
			Self::Block(w) => w.flush(),
			Self::Line(w) => w.flush(),
			Self::Shared(shared) => shared.lock().flush(),
			Self::Async(out) => out.flush(),
		}
	}

	fn write_vectored(&mut self, bufs: &[io::IoSlice<'_>]) -> io::Result<usize> {
		match self {
			Self::Block(w) => w.write_vectored(bufs),
			Self::Line(w) => w.write_vectored(bufs),
			Self::Shared(shared) => shared.lock().write_vectored(bufs),
			Self::Async(out) => out.write_vectored(bufs),
		}
	}

	// `write_all` and `write_fmt` must reach the inner writer's own versions:
	// the defaults loop over `write`, and `LineWriter::write` flushes a
	// buffered prefix before writing the newline-terminated rest, so a line
	// written in pieces (`cat -n`'s number, then the content) would cost two
	// syscalls instead of one. Under one lock, a `Shared` line also stays
	// whole against concurrent stderr writes.
	fn write_all(&mut self, buf: &[u8]) -> io::Result<()> {
		match self {
			Self::Block(w) => w.write_all(buf),
			Self::Line(w) => w.write_all(buf),
			Self::Shared(shared) => shared.lock().write_all(buf),
			Self::Async(out) => out.write_all(buf),
		}
	}

	fn write_fmt(&mut self, args: std::fmt::Arguments<'_>) -> io::Result<()> {
		match self {
			Self::Block(w) => w.write_fmt(args),
			Self::Line(w) => w.write_fmt(args),
			Self::Shared(shared) => shared.lock().write_fmt(args),
			Self::Async(out) => out.write_fmt(args),
		}
	}
}

/// What a standard stream's descriptor points at, sampled once per
/// invocation before the stream is wrapped.
#[derive(Clone, Copy)]
struct Destination {
	/// A regular file: nothing observes it until the utility exits, so writes
	/// block-buffer. A pipe wrapped in `std::fs::File` (how the shell hands
	/// the capture pipe to a command) reports a fifo, and a handle that cannot
	/// be queried counts as not a file: line buffering is the
	/// visibility-safe default.
	regular_file: bool,
	/// Device and inode of a non-seekable destination (pipe, fifo, terminal,
	/// socket), which has no offset, so equal ids mean one object (`2>&1`).
	/// Regular files never carry one: `cmd >f 2>f` opens two descriptions
	/// with independent offsets, and one writer would change where bytes land.
	#[cfg(unix)]
	id:           Option<(u64, u64)>,
}

impl Destination {
	fn of(file: &OpenFile) -> Self {
		#[cfg(unix)]
		{
			let Some(stat) = file
				.try_borrow_as_fd()
				.ok()
				.and_then(|fd| rustix::fs::fstat(fd).ok())
			else {
				return Self { regular_file: false, id: None };
			};
			let regular_file =
				rustix::fs::FileType::from_raw_mode(stat.st_mode) == rustix::fs::FileType::RegularFile;
			#[allow(clippy::unnecessary_cast, reason = "dev_t and ino_t widths vary by target")]
			let id = (!regular_file).then_some((stat.st_dev as u64, stat.st_ino as u64));
			Self { regular_file, id }
		}
		#[cfg(not(unix))]
		{
			// A Windows pipe's metadata reads as a regular file's (`is_file`):
			// the handle's type decides first, or output to a pipe is held
			// back in blocks.
			Self {
				regular_file: !is_pipe_file(file)
					&& matches!(file, OpenFile::File(f) if f.metadata().is_ok_and(|m| m.is_file())),
			}
		}
	}

	/// Whether `self` and `other` are the same non-seekable object (`2>&1`,
	/// and the harness default, where one capture pipe backs both fds).
	fn shares_with(&self, other: &Self) -> bool {
		#[cfg(unix)]
		{
			self.id.is_some() && self.id == other.id
		}
		#[cfg(not(unix))]
		{
			let _ = other;
			false
		}
	}
}

/// A shell-faithful launcher for child processes started by a utility builtin.
///
/// Carries the three things a child must inherit from the *shell* rather than
/// from the host process: the working directory, the exported environment
/// (which is also what `PATH` lookup resolves against, so a program installed
/// only on the shell's `PATH` is found), and a duplicate of the command's
/// standard error.
///
/// That last one matters more than it looks: the host process's fd 2 belongs to
/// the TUI, so a child left with inherited stderr writes straight into the
/// rendered frame. [`ChildEnv::command`] therefore always pipes stderr, and
/// [`ChildEnv::forward_stderr`] drains it to the command's own fd 2. For the
/// same reason the child leads a new session without a controlling terminal,
/// the embedded shell's policy for externals: `rsync`'s `ssh` would otherwise
/// prompt on (and read keystrokes from) the user's terminal under the TUI.
#[derive(Clone)]
pub(crate) struct ChildEnv {
	cwd:    PathBuf,
	filesystem: BlockingFs,
	env:    Arc<Vec<(String, String)>>,
	stderr: OpenFile,
}

fn native_working_dir<'a>(filesystem: &BlockingFs, cwd: &'a Path) -> io::Result<&'a Path> {
	if filesystem.is_native_local(cwd) {
		Ok(cwd)
	} else {
		Err(omp_vfs::unsupported("external process in a virtual working directory"))
	}
}

/// Where the environment of a tool program comes from ([`tool_process`]).
#[derive(Clone, Copy)]
pub(crate) enum ToolEnv {
	/// The command's own variables alone: `env_clear` was called.
	Cleared,
	/// This process's environment with the command's changes.
	Inherited,
}

/// Gives the program `command` spawns the OOM adjustment of tool processes
/// on Linux: 1000, the kernel's maximum, so the kernel kills it, and what it
/// starts, before the host when it picks one process to kill for lack of
/// memory; a cgroup killed as a whole (`memory.oom.group=1`) takes the host
/// too. Elsewhere `command` is left as it is. The caller passes the pid of
/// the spawned child to [`lower_tool_priority`].
///
/// Call it once the program, its arguments, its `argv[0]` (`arg0`, else the
/// program) and its environment (`env`) are final: the child execs exactly
/// these. After the fork the child writes its own value, then execs the
/// program itself (a `pre_exec` hook): the path it names, else each match in
/// the `PATH` of its environment (this process's where that sets none), as
/// `posix_spawnp` does. So the host's value does not change, the program
/// gets its environment byte for byte and keeps its pid and `argv[0]`, and
/// the spawn fails with the exec's own error, `ENOEXEC` included, which no
/// shell turns into a script run or an exit status. The hook makes std fork
/// instead of using `posix_spawn`, which copies the host's page tables. A
/// command whose strings hold a NUL byte is left as it is: its spawn fails
/// as it does without the hook.
pub(crate) fn tool_process<'a>(
	command: &'a mut std::process::Command,
	arg0: Option<&std::ffi::OsStr>,
	env: ToolEnv,
) -> &'a mut std::process::Command {
	#[cfg(target_os = "linux")]
	if let Some(exec) = ToolExec::new(command, arg0, env) {
		use std::os::unix::process::CommandExt as _;

		// SAFETY: the hook runs in the forked child, before its exec.
		let hook = move || Err(unsafe { exec.run() });
		// SAFETY: the hook makes only system calls on data prepared here,
		// which a forked child of a multithreaded process may make.
		unsafe { command.pre_exec(hook) };
	}
	#[cfg(not(target_os = "linux"))]
	let _ = (arg0, env);
	command
}

/// What the child of a tool process execs ([`tool_process`]), prepared
/// before the fork so that the child only makes system calls.
#[cfg(target_os = "linux")]
struct ToolExec {
	/// The files to exec, in order: the program's path, or its matches in
	/// `PATH`.
	files:    Vec<std::ffi::CString>,
	/// The strings `argv` and `envp` point into.
	_strings: Vec<std::ffi::CString>,
	argv:     Vec<*const libc::c_char>,
	envp:     Vec<*const libc::c_char>,
	host:     HostFiles,
}

// SAFETY: `argv` and `envp` point into the heap buffers of `_strings`, which
// live and stay unchanged as long as the struct; the hook only reads them.
#[cfg(target_os = "linux")]
unsafe impl Send for ToolExec {}
// SAFETY: as above.
#[cfg(target_os = "linux")]
unsafe impl Sync for ToolExec {}

#[cfg(target_os = "linux")]
impl ToolExec {
	/// `command`'s exec, `None` where one of its strings holds a NUL byte.
	fn new(command: &std::process::Command, arg0: Option<&std::ffi::OsStr>, env: ToolEnv) -> Option<Self> {
		use std::{
			ffi::{CString, OsString},
			os::unix::ffi::OsStrExt as _,
		};

		let c_string = |bytes: &[u8]| CString::new(bytes).ok();
		let program = command.get_program();
		let mut vars: Vec<(OsString, OsString)> = match env {
			ToolEnv::Cleared => Vec::new(),
			ToolEnv::Inherited => std::env::vars_os().collect(),
		};
		for (key, value) in command.get_envs() {
			vars.retain(|(name, _)| name != key);
			if let Some(value) = value {
				vars.push((key.to_owned(), value.to_owned()));
			}
		}
		let files = if program.as_bytes().contains(&b'/') {
			vec![c_string(program.as_bytes())?]
		} else if program.is_empty() {
			Vec::new()
		} else {
			let path = match vars.iter().find(|(name, _)| name == "PATH") {
				Some((_, path)) => Some(path.clone()),
				None => std::env::var_os("PATH"),
			};
			let path = path.unwrap_or_else(|| OsString::from("/bin:/usr/bin"));
			let mut files = Vec::new();
			// An empty entry is the working directory, as `execvp` reads it.
			for dir in path.as_bytes().split(|&byte| byte == b':') {
				let mut file = dir.to_vec();
				if !dir.is_empty() {
					file.push(b'/');
				}
				file.extend_from_slice(program.as_bytes());
				files.push(c_string(file.as_slice())?);
			}
			files
		};
		let mut strings = vec![c_string(arg0.unwrap_or(program).as_bytes())?];
		for arg in command.get_args() {
			strings.push(c_string(arg.as_bytes())?);
		}
		let argc = strings.len();
		for (name, value) in &vars {
			let mut var = name.as_bytes().to_vec();
			var.push(b'=');
			var.extend_from_slice(value.as_bytes());
			strings.push(c_string(var.as_slice())?);
		}
		let pointers = |strings: &[CString]| {
			let mut pointers: Vec<*const libc::c_char> = strings.iter().map(|s| s.as_ptr()).collect();
			pointers.push(std::ptr::null());
			pointers
		};
		let argv = pointers(&strings[..argc]);
		let envp = pointers(&strings[argc..]);
		Some(Self { files, _strings: strings, argv, envp, host: HostFiles::list(&[]) })
	}

	/// Sets the OOM adjustment ([`prefer_oom_kill`]), closes the host's
	/// descriptors, then execs
	/// each file in turn; returns the error of the exec as `execvp` reports
	/// it: the first that is not a miss, else `EACCES` if a file was refused,
	/// else the last miss.
	///
	/// # Safety
	///
	/// Only in a forked child before it execs ([`prefer_oom_kill`],
	/// [`HostFiles::close`]).
	unsafe fn run(&self) -> io::Error {
		// SAFETY: the caller's contract.
		unsafe {
			prefer_oom_kill();
			self.host.close();
		}
		let mut refused = false;
		let mut last = libc::ENOENT;
		for file in &self.files {
			// SAFETY: NUL-terminated strings and NULL-terminated arrays that
			// `self` owns; `execve` returns only on failure.
			unsafe { libc::execve(file.as_ptr(), self.argv.as_ptr(), self.envp.as_ptr()) };
			let errno = io::Error::last_os_error().raw_os_error().unwrap_or(libc::ENOENT);
			match errno {
				libc::EACCES => refused = true,
				libc::ENOENT | libc::ESTALE | libc::ENOTDIR | libc::ENODEV | libc::ETIMEDOUT => {},
				_ => return io::Error::from_raw_os_error(errno),
			}
			last = errno;
		}
		io::Error::from_raw_os_error(if refused { libc::EACCES } else { last })
	}
}

/// Once [`crate::oom::enable`] was called: set `/proc/self/oom_score_adj` to
/// 1000, the kernel's maximum, so the kernel prefers to kill this process
/// over the host when it picks one process to kill for lack of memory. Best
/// effort: a refused write leaves the value as it was. Makes only raw system
/// calls: no allocation, no lock, no cancellation point, so a vfork child
/// sharing the host's memory may call it too; and it leaves `errno` as it was
/// (`keeping_errno`).
///
/// # Safety
///
/// Only in a child before it execs that is a vfork child (the kernel then
/// changes its value alone) or has memory of its own (a fork child): a
/// process sharing the host's memory otherwise sets the host's value too.
#[cfg(target_os = "linux")]
pub unsafe fn prefer_oom_kill() {
	const VALUE: &[u8] = b"1000";
	if !crate::oom::enabled() {
		return;
	}
	// SAFETY: a static C path and buffer; the fd is checked and closed.
	unsafe {
		keeping_errno(|| {
			let fd = libc::syscall(
				libc::SYS_openat,
				libc::AT_FDCWD,
				c"/proc/self/oom_score_adj".as_ptr(),
				libc::O_WRONLY | libc::O_CLOEXEC,
			);
			if fd >= 0 {
				libc::syscall(libc::SYS_write, fd, VALUE.as_ptr(), VALUE.len());
				libc::syscall(libc::SYS_close, fd);
			}
		});
	}
}

/// The nice value of tool processes on Linux. Where a tool's threads and the
/// host's want the same CPU, the host's get about nine times as much of it;
/// the tool still gets every CPU the host leaves. Not 19, the lowest priority:
/// beside programs the host did not start, a tool then waited far longer for a
/// CPU, and the host's own threads hardly less. A process that has a higher
/// value keeps it. Like the OOM adjustment, a constant. `TOOL_NICE` of
/// `packages/utils/src/oom-score.ts` has the same value; the TypeScript tests of
/// the PTY shells compare the two.
#[cfg(target_os = "linux")]
pub const TOOL_NICE: libc::c_int = 10;

/// The most process numbers and further threads, taken together, that one
/// [`lower_tool_priority`] looks at: its caller waits for it.
#[cfg(target_os = "linux")]
const LOWERED_MAX: usize = 500;

/// Give process `pid`, a child of this process whose exec is done, and what
/// it started since, the nice value of tool processes, [`TOOL_NICE`]; what
/// they start from then on inherits it. Elsewhere than on Linux it does
/// nothing.
///
/// The program itself first, then the rest within fixed limits, so a program
/// that goes on starting processes or threads does not hold up its caller.
/// These keep the value they had: a process past the limits
/// ([`LOWERED_MAX`]), one whose parent ended or had set its own value as high
/// before, and one the kernel refuses (another user's), with what they start.
///
/// Only after the exec: until then a vfork child holds up the thread that
/// cloned it, which at a low priority, beside busy CPUs, can take more
/// than a second. The exec wakes that thread before it closes the
/// descriptors the child has from this process, so the child closes them
/// itself, before its exec ([`HostFiles`]).
pub fn lower_tool_priority(pid: u32) {
	#[cfg(target_os = "linux")]
	{
		let mut left = LOWERED_MAX;
		if !lower_threads(pid, &mut left) {
			return;
		}
		let mut lowered = vec![pid];
		let mut last = pid;
		// One pass finds the children of those it finds too, as a process has a
		// higher number than its parent. The next ones are for what a process
		// started before the pass came to it.
		for _ in 0..4 {
			let before = lowered.len();
			// Read only now: what those lowered start later has the value.
			for process in started_since(last, left) {
				if left == 0 {
					return;
				}
				last = process;
				left -= 1;
				if parent_process(process).is_some_and(|parent| lowered.contains(&parent))
					&& lower_threads(process, &mut left)
				{
					lowered.push(process);
				}
			}
			if lowered.len() == before {
				break;
			}
		}
	}
	#[cfg(not(target_os = "linux"))]
	let _ = pid;
}

/// Sets the nice value of `process` to [`TOOL_NICE`], its first thread's
/// first, which has its number. Linux keeps one for each thread, and a new
/// thread gets that of the one that starts it, so the list of threads is read
/// a second time, for those started meanwhile; `left` of them at most.
/// Returns false, with the others left alone, where the first has the value
/// already or a higher one, so what `process` starts from now on has it too,
/// or the kernel refuses it.
#[cfg(target_os = "linux")]
fn lower_threads(process: u32, left: &mut usize) -> bool {
	// SAFETY: integer arguments only; a refusal changes nothing.
	let lower = |thread| unsafe {
		libc::getpriority(libc::PRIO_PROCESS, thread) < TOOL_NICE
			&& libc::setpriority(libc::PRIO_PROCESS, thread, TOOL_NICE) == 0
	};
	if !lower(process) {
		return false;
	}
	let mut tried = vec![process];
	for _ in 0..2 {
		for thread in numbered_entries(&format!("/proc/{process}/task"), *left) {
			if !tried.contains(&thread) {
				tried.push(thread);
				*left -= 1;
				lower(thread);
			}
		}
	}
	true
}

/// The numbers, ascending and at most `most`, of the processes that may have
/// started since process `last` did; some may not run, or be threads. Linux
/// gives the numbers in turn and says which was the newest, so they are few.
/// Where it does not, or has begun again at the lowest since, these are all
/// processes. (Not every kernel lists a process's children,
/// `CONFIG_PROC_CHILDREN`.)
#[cfg(target_os = "linux")]
fn started_since(last: u32, most: usize) -> Vec<u32> {
	let newest = std::fs::read_to_string("/proc/loadavg")
		.ok()
		.and_then(|line| line.split_whitespace().nth(4)?.parse().ok());
	match newest {
		Some(newest) if newest >= last => (last + 1..=newest).take(most).collect(),
		_ => numbered_entries("/proc", most),
	}
}

/// The process that `process`, or the process of that thread, is a child of.
#[cfg(target_os = "linux")]
fn parent_process(process: u32) -> Option<u32> {
	// The name before the last `)` can hold anything.
	let stat = std::fs::read(format!("/proc/{process}/stat")).ok()?;
	let stat = String::from_utf8_lossy(&stat);
	stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.parse().ok()
}

/// The first `most` entries of `directory`, one of `/proc`, that are numbers.
/// Linux lists the processes in ascending order.
#[cfg(target_os = "linux")]
fn numbered_entries(directory: &str, most: usize) -> Vec<u32> {
	std::fs::read_dir(directory)
		.into_iter()
		.flatten()
		.filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
		.take(most)
		.collect()
}

/// The descriptors of this process that an exec closes, listed before a spawn
/// for the child to close itself ([`HostFiles::close`]). A child has a copy
/// of each until its exec is over, other commands' pipe ends among them, and
/// a reader of such a pipe waits for its end of file until the last copy is
/// gone: as long as the exec takes, and at the priority the child then has
/// ([`lower_tool_priority`]). One that another thread opens between the list
/// and the fork is left to the exec.
#[cfg(target_os = "linux")]
pub struct HostFiles(Vec<(libc::c_int, FileId)>);

/// A file by its device and inode.
#[cfg(target_os = "linux")]
type FileId = (u32, u32, u64);

#[cfg(target_os = "linux")]
impl HostFiles {
	/// Lists them, but those in `kept`, which the child still needs. Empty
	/// where `/proc` cannot be read.
	pub fn list(kept: &[libc::c_int]) -> Self {
		let mut files = Vec::new();
		for fd in numbered_entries("/proc/self/fd", usize::MAX) {
			let fd = fd.cast_signed();
			if fd > 2
				&& !kept.contains(&fd)
				&& let Some(file) = Self::closed_by_exec(fd)
			{
				files.push((fd, file));
			}
		}
		Self(files)
	}

	/// Closes each that is still the listed file and still to be closed by the
	/// exec: not a number that std's pipe for the exec's error got meanwhile,
	/// nor a descriptor placed for the program. Makes only system calls and
	/// leaves `errno` as it was (`keeping_errno`), so a vfork child may call
	/// it too.
	///
	/// # Safety
	///
	/// Only in a child with a descriptor table of its own, before it execs.
	pub unsafe fn close(&self) {
		let close = || {
			for &(fd, file) in &self.0 {
				if Self::closed_by_exec(fd) == Some(file) {
					// SAFETY: closes a descriptor of the child's own table.
					unsafe { libc::syscall(libc::SYS_close, fd) };
				}
			}
		};
		// SAFETY: system calls alone.
		unsafe { keeping_errno(close) };
	}

	/// The file open at `fd`, where an exec closes that descriptor.
	fn closed_by_exec(fd: libc::c_int) -> Option<FileId> {
		// SAFETY: reads the descriptor's flags; fails where it is not open.
		let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
		if flags == -1 || flags & libc::FD_CLOEXEC == 0 {
			return None;
		}
		let mut stat = std::mem::MaybeUninit::<libc::statx>::uninit();
		// Without a request to the server of a network or FUSE mount, which
		// may not answer.
		// SAFETY: a static C string; the kernel fills `stat` where it returns 0.
		let read = unsafe {
			libc::syscall(
				libc::SYS_statx,
				fd,
				c"".as_ptr(),
				libc::AT_EMPTY_PATH | libc::AT_STATX_DONT_SYNC,
				libc::STATX_INO,
				stat.as_mut_ptr(),
			)
		};
		(read == 0).then(|| {
			// SAFETY: as above.
			let stat = unsafe { stat.assume_init() };
			(stat.stx_dev_major, stat.stx_dev_minor, stat.stx_ino)
		})
	}
}

/// Run `calls`, then put the calling thread's `errno` back as it was. libc's
/// `syscall` writes `errno` when a call fails, and a vfork child has the
/// memory and the thread-local storage of the thread that cloned it: the
/// failure of a best-effort call there would land in that thread's `errno`,
/// which reads it as its own. Two plain memory accesses: no allocation, no
/// lock.
///
/// # Safety
///
/// As `calls`.
#[cfg(target_os = "linux")]
unsafe fn keeping_errno(calls: impl FnOnce()) {
	// SAFETY: libc's errno location of the calling thread, always valid.
	let errno = unsafe { libc::__errno_location() };
	// SAFETY: as above.
	let saved = unsafe { *errno };
	calls();
	// SAFETY: as above.
	unsafe { *errno = saved };
}

/// Set in the process [`alone`] starts.
#[cfg(all(test, target_os = "linux"))]
const ALONE: &str = "OMP_BUILTINS_TEST_ALONE";

/// Set in the process [`alone`] starts, to the file where its test says it
/// skipped ([`say_skip`]).
#[cfg(all(test, target_os = "linux"))]
const ALONE_SKIPS: &str = "OMP_BUILTINS_TEST_ALONE_SKIPS";

/// How long a test run alone ([`alone`]) may take before it is killed.
#[cfg(all(test, target_os = "linux"))]
const ALONE_FOR: Duration = Duration::from_secs(120);

/// Says that the running test checked nothing, and why: `skipping: <why>`
/// in its record, and, in a process [`alone`] started, in the file the test
/// that started it reads back, which says it in its own record. libtest
/// keeps a passing test's output to itself, so a skip said only there would
/// reach no reader, and the summary would read a check that could not fail
/// as a pass. Only this call says a skip there: the other output of the
/// body stays in its process, whatever its words.
#[cfg(all(test, target_os = "linux"))]
pub(crate) fn say_skip(why: &str) {
	use std::io::Write as _;

	eprintln!("skipping: {why}");
	if let Some(path) = std::env::var_os(ALONE_SKIPS) {
		let mut skips = std::fs::OpenOptions::new()
			.append(true)
			.open(&path)
			.unwrap_or_else(|e| panic!("open {path:?}, the file alone named: {e}"));
		writeln!(skips, "{}", why.replace('\n', " ")).unwrap();
	}
}

/// Run test `name` of module `module` (its `module_path!()`) again, alone,
/// in a process of its own whose environment adds `env`, and fail where it
/// fails there; true in that process, where the caller runs the test's
/// body. A change of the process's state there (its OOM adjustment, its
/// `PATH`) reaches no other test: under libtest (`cargo test`, Bazel) the
/// tests share their process. A skip the body says there ([`say_skip`]) is
/// said here too. The process is killed and reaped where it outlasts
/// [`ALONE_FOR`], and ends with this one.
#[cfg(all(test, target_os = "linux"))]
pub(crate) fn alone(module: &str, name: &str, env: &[(&str, &std::ffi::OsStr)]) -> bool {
	use std::{
		os::unix::process::CommandExt as _,
		process::{Command, Stdio},
		sync::mpsc,
	};

	if std::env::var_os(ALONE).is_some() {
		return true;
	}
	// The test's path below the crate.
	let module = module.split_once("::").map_or("", |(_, below)| below);
	let skips = tempfile::NamedTempFile::new().unwrap();
	let mut command = Command::new(std::env::current_exe().unwrap());
	command
		.arg("--exact")
		.arg(format!("{module}::{name}"))
		// The test may be one that runs only in a child process (#[ignore]).
		.arg("--include-ignored")
		.env(ALONE, "1")
		.env(ALONE_SKIPS, skips.path())
		.envs(env.iter().copied())
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	// SAFETY: prctl is async-signal-safe and takes no pointers.
	unsafe {
		command.pre_exec(|| {
			libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
			Ok(())
		});
	}
	let mut child = command.spawn().unwrap();
	// Drained as the process writes, so a full pipe cannot stall it.
	let (sent, output) = mpsc::channel();
	let pipes: [Option<Box<dyn io::Read + Send>>; 2] = [
		child.stdout.take().map(|pipe| Box::new(pipe) as Box<dyn io::Read + Send>),
		child.stderr.take().map(|pipe| Box::new(pipe) as Box<dyn io::Read + Send>),
	];
	for mut pipe in pipes.into_iter().flatten() {
		let sent = sent.clone();
		std::thread::spawn(move || {
			let mut bytes = Vec::new();
			let _ = pipe.read_to_end(&mut bytes);
			let _ = sent.send(String::from_utf8_lossy(&bytes).into_owned());
		});
	}
	let deadline = Instant::now() + ALONE_FOR;
	let status = loop {
		if let Some(status) = child.try_wait().unwrap() {
			break Some(status);
		}
		if Instant::now() >= deadline {
			// SIGKILL to the unreaped child, then its reap.
			let _ = child.kill();
			child.wait().unwrap();
			break None;
		}
		std::thread::sleep(Duration::from_millis(10));
	};
	// A program it started may hold its pipes still: wait for them a while.
	let mut said = String::new();
	for _ in 0..2 {
		match output.recv_timeout(Duration::from_secs(10)) {
			Ok(text) => said.push_str(&text),
			Err(_) => said.push_str("<a pipe of the test's process stayed open>"),
		}
	}
	let status = status.unwrap_or_else(|| panic!("the test alone ran past {ALONE_FOR:?}: {said}"));
	assert!(status.success(), "the test alone failed: {said}");
	assert!(said.contains("1 passed"), "the process ran no test: {said}");
	// The body's skip is this test's skip: say it here, in this test's
	// record.
	for why in std::fs::read_to_string(skips.path()).unwrap().lines() {
		eprintln!("skipping: {why}");
	}
	false
}

/// For test `name` of module `module` (its `module_path!()`): its OOM
/// adjustment in a process of its own ([`alone`]), where raising is on
/// ([`crate::oom::enable`]), lowered there below 1000
/// where it was 1000 ([`lowered_score`]); `None` in the process that ran it
/// there, and where that gives no baseline, where the test skips and says
/// why ([`say_skip`]). A test that a tool process of this build runs (a
/// bash tool command) starts at 1000; the value of the test runner itself
/// never changes.
#[cfg(all(test, target_os = "linux"))]
pub(crate) fn below_tool_score(module: &str, name: &str) -> Option<String> {
	below_tool_score_at(module, name, std::path::Path::new("/proc/self/oom_score_adj"))
}

/// [`below_tool_score`], with the OOM adjustment read from `score`.
#[cfg(all(test, target_os = "linux"))]
fn below_tool_score_at(module: &str, name: &str, score: &std::path::Path) -> Option<String> {
	if !alone(module, name, &[]) {
		return None;
	}
	crate::oom::enable();
	match lowered_score(score) {
		Ok(baseline) => Some(baseline),
		Err(why) => {
			say_skip(&why);
			None
		},
	}
}

/// The OOM adjustment in `score`, lowered from 1000 to 999 where it was
/// 1000, as read back; `Err` with the reason to skip where it stays at 1000
/// (the kernel keeps it there: a privileged writer set that as the
/// minimum), so a test that reads 1000 in a child cannot tell whether the
/// child's spawn set it, and where the file cannot be read.
#[cfg(all(test, target_os = "linux"))]
fn lowered_score(score: &std::path::Path) -> Result<String, String> {
	let read = || {
		std::fs::read_to_string(score).map_err(|e| format!("the OOM adjustment in {score:?} cannot be read: {e}"))
	};
	if read()?.trim() == "1000" {
		let _ = std::fs::write(score, "999");
	}
	let baseline = read()?;
	if baseline.trim() == "1000" {
		return Err("this process's OOM adjustment cannot go below 1000".to_owned());
	}
	Ok(baseline)
}

/// This thread's nice value; `None`, saying test `name` skips, where it is
/// [`TOOL_NICE`] or more already: a test that a tool process of this build runs (a
/// bash tool command) starts there, a child reading [`TOOL_NICE`] would not
/// show that its own spawn set it, and the value cannot go back down
/// without privilege.
#[cfg(all(test, target_os = "linux"))]
pub(crate) fn below_tool_nice(name: &str) -> Option<libc::c_int> {
	// SAFETY: no pointers.
	let nice = unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) };
	if nice >= TOOL_NICE {
		eprintln!(
			"skipping {name}: this process runs at nice {nice} already, so a child reading {TOOL_NICE} \
			 would not show that its spawn set it"
		);
		return None;
	}
	Some(nice)
}

/// The nice value of each thread of this process: field 19 of its `stat`,
/// counted after the name, which closes at the last `)`. A thread that
/// ended while it was read is left out.
#[cfg(all(test, target_os = "linux"))]
pub(crate) fn thread_nices() -> Vec<libc::c_int> {
	let mut nices = Vec::new();
	for task in std::fs::read_dir("/proc/self/task").unwrap() {
		let Ok(stat) = std::fs::read_to_string(task.unwrap().path().join("stat")) else {
			continue;
		};
		let after_name = &stat[stat.rfind(')').unwrap() + 1..];
		// Field 3 is the first after the name.
		let nice = after_name.split_whitespace().nth(19 - 3).unwrap();
		nices.push(nice.parse().unwrap());
	}
	assert!(!nices.is_empty(), "no thread of this process was read");
	nices
}

impl ChildEnv {
	/// Builds a `Command` for `program` with the shell's working directory and
	/// environment, stderr piped, (unix) in a new session with no controlling
	/// terminal, so a `/dev/tty` open fails instead of prompting, and (Linux)
	/// the out-of-memory killer's first pick when [`crate::oom`] says so.
	/// Spawn it through [`tool_process`] (`ToolEnv::Cleared`) once its
	/// arguments and environment are final, and give its pid to
	/// [`lower_tool_priority`], so the program gets the nice value of tool
	/// processes on Linux.
	///
	/// Stdin and stdout are left untouched for the caller to wire; they default
	/// to inherited, so a caller that leaves them alone MUST redirect them.
	pub fn command(&self, program: impl AsRef<std::ffi::OsStr>) -> io::Result<std::process::Command> {
		let cwd = native_working_dir(&self.filesystem, &self.cwd)?;
		// The child runs outside the process: the filesystem's sink hears of it.
		self.filesystem.note_access(omp_vfs::FileAccess::Execute, None);
		let mut command = std::process::Command::new(program);
		command
			.current_dir(cwd)
			.env_clear()
			.envs(self.env.iter().map(|(k, v)| (k, v)))
			.stderr(std::process::Stdio::piped());
		#[cfg(unix)]
		std::os::unix::process::CommandExt::setsid(&mut command, true);
		crate::oom::prepare(&mut command);
		Ok(command)
	}

	/// The shell's working directory, for something that resolves a relative
	/// path the way the shell's children do without starting one.
	///
	/// `Err` when the shell sits in a virtual directory, which no process can
	/// enter.
	#[cfg(unix)]
	pub fn native_cwd(&self) -> io::Result<&Path> {
		native_working_dir(&self.filesystem, &self.cwd)
	}

	/// Drains a child's piped stderr into the command's standard error on a
	/// helper thread.
	///
	/// The returned handle should be joined once the child has exited, so the
	/// diagnostic lands before the utility reports its own result. Dropping the
	/// handle detaches the thread, which is only correct if nothing downstream
	/// depends on the ordering.
	pub fn forward_stderr(
		&self,
		mut child_stderr: std::process::ChildStderr,
	) -> std::thread::JoinHandle<()> {
		let mut stderr = self.stderr.clone();
		std::thread::spawn(move || {
			let _ = io::copy(&mut child_stderr, &mut stderr);
		})
	}
}

/// Standard input for a utility builtin: the command's fd 0 plus the
/// cancellation flag.
///
/// When fd 0 is a descriptor whose reads can block (on unix, a pipe, FIFO,
/// terminal, socket or device; on Windows, a pipe or a console), reads wait
/// for readiness in short slices so an abort or `timeout` is observed even
/// when input never arrives. A cancelled read fails with
/// [`omp_vfs::cancelled`], not EOF, so a utility never reports a result for
/// input it did not finish reading
/// (`timeout 1 md5sum - < big` printed a checksum of a prefix); it unwinds
/// rather than leaving a detached thread writing to descriptors the host has
/// moved on from, and what it says about the error is dropped.
pub(crate) struct Stdin {
	file:    OpenFile,
	#[cfg_attr(not(unix), allow(dead_code, reason = "readiness polling is unix-only"))]
	fd:      Option<i32>,
	/// Whether fd 0 is a Windows pipe, decided once here rather than by a
	/// `GetFileType` before every read.
	#[cfg_attr(not(windows), allow(dead_code, reason = "Windows pipes have no pollable descriptor"))]
	pipe:    bool,
	/// Whether fd 0 is a Windows console's input, whose reads start only once
	/// a key is down ([`omp_vfs::wait_console_input`]).
	#[cfg_attr(not(windows), allow(dead_code, reason = "only a Windows console read waits for a key"))]
	console: bool,
	/// What the last read of that console left ([`omp_vfs::ConsoleReads`]).
	#[cfg(windows)]
	console_reads: omp_vfs::ConsoleReads,
	/// The command's cancellation. A provider-backed fd 0 (`< virtual://f`) has
	/// no descriptor to poll, and the facade that opened it is usually the
	/// outer command's, not this command's (a `timeout` operand), so its reads
	/// are raced against this command's token directly.
	cancel:  CommandCancel,
}

/// Whether fd 0 needs the Windows pipe readiness probe; `false` off Windows
/// and for a provider-backed or in-process fd 0.
#[cfg(windows)]
fn is_pipe_file(file: &OpenFile) -> bool {
	matches!(file, OpenFile::File(file) if crate::openfile::is_pipe(file))
}

#[cfg(not(windows))]
const fn is_pipe_file(_file: &OpenFile) -> bool {
	false
}

/// Whether fd 0 is a Windows console's input buffer; `false` off Windows.
#[cfg(windows)]
pub(crate) fn is_console_file(file: &OpenFile) -> bool {
	matches!(file, OpenFile::File(file)
		if !crate::openfile::is_pipe(file) && std::io::IsTerminal::is_terminal(&**file))
}

#[cfg(not(windows))]
const fn is_console_file(_file: &OpenFile) -> bool {
	false
}

impl Stdin {
	/// Mirror of `std::io::Stdin::lock`; the handle is already the lockable
	/// target, so this is the identity.
	pub const fn lock(&mut self) -> &mut Self {
		self
	}

	/// The underlying open file, for utilities that need to inspect fd 0
	/// (`is_terminal`) or hand it to a child process.
	pub const fn file(&self) -> &OpenFile {
		&self.file
	}

	/// Duplicates fd 0 for a helper thread (`ifne` pumping its input into the
	/// command); the duplicate observes the same cancellation.
	pub fn try_clone(&self) -> io::Result<Self> {
		let file = self.file.try_clone()?;
		let fd = pollable_fd(&file);
		let pipe = is_pipe_file(&file);
		let console = is_console_file(&file);
		Ok(Self {
			file,
			fd,
			pipe,
			console,
			// The rest of a line belongs to the console, which both read.
			#[cfg(windows)]
			console_reads: self.console_reads.clone(),
			cancel: self.cancel.clone(),
		})
	}

	/// Whether the command was cancelled, for utilities that read fd 0's
	/// descriptor directly (`wc -c` splices a pipe) and so bypass the reads
	/// that fail once it is.
	pub fn is_cancelled(&self) -> bool {
		self.cancel.fired()
	}
}

/// The raw descriptor [`Stdin`] polls for readiness, so a blocked read
/// observes cancellation; `None` off unix, for in-process streams, and for a
/// descriptor whose reads never block (see [`omp_vfs::reads_can_block`]).
fn pollable_fd(file: &OpenFile) -> Option<i32> {
	#[cfg(unix)]
	{
		use std::os::fd::AsRawFd;
		file.try_borrow_as_fd()
			.ok()
			.filter(|fd| omp_vfs::fd_reads_can_block(*fd))
			.map(|fd| fd.as_raw_fd())
	}
	#[cfg(not(unix))]
	{
		let _ = file;
		None
	}
}

impl Read for Stdin {
	fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		if self.cancel.fired() {
			return Err(omp_vfs::cancelled());
		}
		// A zero-byte read returns 0 at once, as read(2) does on a pipe,
		// terminal or file: no readiness wait (one lasts until input comes),
		// and no zero-byte `ReadFile`, which on an empty Windows pipe waits
		// for data too.
		if buf.is_empty() {
			return Ok(0);
		}
		#[cfg(unix)]
		if let Some(fd) = self.fd {
			// SAFETY: `fd` is owned by the live `OpenFile` held in this struct.
			let fd = unsafe { std::os::fd::BorrowedFd::borrow_raw(fd) };
			omp_vfs::wait_readable(fd, || self.cancel.fired())?;
		}
		#[cfg(windows)]
		if self.pipe
			&& let OpenFile::File(file) = &self.file
		{
			omp_vfs::wait_pipe_readable(file, || self.cancel.fired())?;
		}
		#[cfg(windows)]
		if self.console
			&& let OpenFile::File(file) = &self.file
		{
			let cancel = &self.cancel;
			return self.console_reads.read(file, buf, || cancel.fired());
		}
		match (&self.file, &self.cancel.token) {
			(OpenFile::Vfs(file), Some(token)) => file.read_until_cancelled(buf, token),
			_ => self.file.read(buf),
		}
	}
}

/// Stdin as a [`Source`], opened on first use and kept in `slot`.
fn open_stdin<'a>(slot: &'a mut Option<Source>, file: &OpenFile) -> io::Result<&'a mut Source> {
	let source = match slot.take() {
		Some(source) => source,
		None => Source::inherited(file)?,
	};
	Ok(slot.insert(source))
}

/// Awaits `read`, failing with [`omp_vfs::cancelled`] once the command is
/// cancelled: a provider-backed stdin's facade is usually the outer
/// command's, not this command's (a `timeout` operand), so the read is raced
/// against this command's own token. Without a token, dropping the future is
/// the only cancellation.
async fn until_cancelled<T>(
	cancel: &CommandCancel,
	read: impl Future<Output = io::Result<T>>,
) -> io::Result<T> {
	match &cancel.token {
		Some(token) => tokio::select! {
			biased;
			() = token.cancelled() => Err(omp_vfs::cancelled()),
			read = read => read,
		},
		None => read.await,
	}
}

thread_local! {
	/// Depth of active utility bodies on this thread. The native crash hook
	/// reads this from inside a panic (see [`panic_scope_active`]) to decide
	/// whether the panic is about to be caught; a `Cell` is used because the
	/// panicking code may hold other borrows, and a `RefCell` borrow there
	/// would panic again and abort the process.
	static PANIC_SCOPE_DEPTH: Cell<usize> = const { Cell::new(0) };
}

/// Whether a utility builtin body is running on the current thread.
///
/// A panic raised here is, by construction, about to be caught at the builtin
/// boundary, so the native crash hook treats it as recoverable and keeps it out
/// of the user-facing crash report.
#[must_use]
pub fn panic_scope_active() -> bool {
	PANIC_SCOPE_DEPTH.with(|depth| depth.get() > 0)
}

static RAYON_GLOBAL_POOL_AVAILABLE: AtomicBool = AtomicBool::new(!cfg!(target_os = "windows"));

/// Records whether utility builtins may use Rayon's process-global worker pool
/// without risking lazy initialization under Windows commit pressure.
pub fn set_rayon_global_pool_available(available: bool) {
	RAYON_GLOBAL_POOL_AVAILABLE.store(available, Ordering::SeqCst);
}

/// Whether utility builtins may enter Rayon's process-global worker pool.
#[must_use]
pub fn rayon_global_pool_available() -> bool {
	RAYON_GLOBAL_POOL_AVAILABLE.load(Ordering::SeqCst)
}

/// Indents all but the first line of a usage string by 7 spaces, aligning
/// continuation lines under clap's `Usage: ` prefix.
pub(crate) fn format_usage(usage: &str) -> String {
	debug_assert!(
		!usage.contains("{}"),
		"usage strings must name the command explicitly, not via a '{{}}' placeholder"
	);
	usage.replace('\n', "\n       ")
}

/// Renders an I/O error the way GNU utilities print `strerror(errno)`: without
/// Rust's ` (os error N)` suffix, and with POSIX wording for OS errors whose
/// kind maps to a single errno. Windows reports `ERROR_FILE_NOT_FOUND` as
/// "The system cannot find the file specified.", which a GNU-emulating
/// diagnostic must spell "No such file or directory" like everywhere else.
pub(crate) fn strip_errno(error: &io::Error) -> String {
	if error.raw_os_error().is_some()
		&& let Some(text) = posix_strerror(error.kind())
	{
		return text.to_owned();
	}
	let mut message = error.to_string();
	if let Some(position) = message.find(" (os error ") {
		message.truncate(position);
	}
	message
}

/// The `strerror` text of a failure to run a command, as GNU's xargs and
/// find print it: [`strip_errno`], with POSIX's words for the bare kinds a
/// [`CommandRunner`] reports for its own lookup (`NotFound`: nothing has
/// the name; `PermissionDenied`: nothing with it can be executed).
pub(crate) fn run_strerror(error: &io::Error) -> String {
	match (error.raw_os_error(), error.kind()) {
		(None, io::ErrorKind::NotFound) => "No such file or directory".to_owned(),
		(None, io::ErrorKind::PermissionDenied) => "Permission denied".to_owned(),
		_ => strip_errno(error),
	}
}

/// POSIX `strerror` text for an OS error kind. Kinds that cover several errnos
/// on unix (`PermissionDenied` is both `EPERM` and `EACCES`) keep the native
/// text there, which is already exact.
fn posix_strerror(kind: io::ErrorKind) -> Option<&'static str> {
	use io::ErrorKind;
	Some(match kind {
		ErrorKind::NotFound => "No such file or directory",
		ErrorKind::AlreadyExists => "File exists",
		ErrorKind::NotADirectory => "Not a directory",
		ErrorKind::IsADirectory => "Is a directory",
		ErrorKind::DirectoryNotEmpty => "Directory not empty",
		#[cfg(not(unix))]
		ErrorKind::PermissionDenied => "Permission denied",
		_ => return None,
	})
}

/// Forward-slash spelling of a Windows display path, or `None` when the path
/// already displays as-is (non-Windows, no backslashes, verbatim prefix, or
/// non-Unicode names that must stay native).
///
/// Utilities that print paths they built themselves (`find`, `rg`, `diff -r`)
/// render them the way the bash they emulate does, with `/` separators, so
/// output does not change spelling with the host platform.
pub(crate) fn forward_slash_display(path: &Path) -> Option<PathBuf> {
	if !cfg!(windows) {
		return None;
	}
	let text = path.to_str()?;
	let literal = matches!(
		path.components().next(),
		Some(std::path::Component::Prefix(prefix))
			if prefix.kind().is_verbatim() || matches!(prefix.kind(), std::path::Prefix::DeviceNS(_))
	);
	(text.contains('\\') && !literal).then(|| PathBuf::from(text.replace('\\', "/")))
}

/// Borrows an `OsStr` as raw bytes.
///
/// Unix strings are arbitrary byte sequences, so this is free there. On Windows
/// only well-formed UTF-16 has a UTF-8 byte view, so an ill-formed value yields
/// `None`; callers report that as an invalid argument.
pub(crate) fn os_bytes(value: &std::ffi::OsStr) -> Option<&[u8]> {
	#[cfg(unix)]
	{
		use std::os::unix::ffi::OsStrExt;
		Some(value.as_bytes())
	}
	#[cfg(not(unix))]
	{
		value.to_str().map(str::as_bytes)
	}
}

/// Borrows an `OsStr` as raw bytes, substituting replacement characters for
/// anything unrepresentable. For diagnostics, where losing a byte beats failing.
pub(crate) fn os_bytes_lossy(value: &std::ffi::OsStr) -> std::borrow::Cow<'_, [u8]> {
	match os_bytes(value) {
		Some(bytes) => std::borrow::Cow::Borrowed(bytes),
		None => std::borrow::Cow::Owned(value.to_string_lossy().into_owned().into_bytes()),
	}
}

/// What the shared adapter needs to know about a utility, whichever trait it
/// implements.
#[derive(Clone, Copy)]
struct Spec {
	name:               &'static str,
	usage_error:        u8,
	runs_commands:      bool,
	checks_stdout_path: bool,
	owns_cancellation:  bool,
	/// Whether the body is async, so its output is memory-backed (see
	/// [`AsyncOut`]).
	async_io:           bool,
	rewrite_argv:       fn(Vec<OsString>) -> Result<Vec<OsString>, String>,
}

impl Spec {
	fn of_sync<U: Utility>() -> Self {
		Self {
			name:               U::NAME,
			usage_error:        U::USAGE_ERROR,
			runs_commands:      U::RUNS_COMMANDS,
			checks_stdout_path: U::CHECKS_STDOUT_PATH,
			owns_cancellation:  U::OWNS_CANCELLATION,
			async_io:           false,
			rewrite_argv:       U::rewrite_argv,
		}
	}

	fn of_async<U: AsyncUtility>() -> Self {
		Self {
			name:               U::NAME,
			usage_error:        U::USAGE_ERROR,
			runs_commands:      U::RUNS_COMMANDS,
			checks_stdout_path: U::CHECKS_STDOUT_PATH,
			owns_cancellation:  false,
			async_io:           true,
			rewrite_argv:       U::rewrite_argv,
		}
	}
}

/// One run of a pi extra (a utility such as `cat`, or a process builtin such
/// as `sleep`), carrying everything it sees of the shell it runs in: any host
/// that can fill these fields runs the extras through
/// [`run`](crate::extras::run).
pub struct Invocation {
	/// The name the extra was invoked as: selects the extra and names it in
	/// diagnostics (`sg` runs `ast-grep` and still says `sg`).
	pub name:           String,
	/// The arguments, `argv[0]` included.
	pub argv:           Vec<OsString>,
	/// The exported environment.
	pub env:            HashMap<String, String>,
	/// The shell's working directory, which relative paths resolve against.
	pub cwd:            PathBuf,
	/// Descriptors 0, 1, and 2; [`Fd::Closed`] reads as end of input and
	/// discards writes.
	pub stdio:          [Fd; 3],
	/// Further open descriptors (`exec 3<…`, process substitution) by number,
	/// reachable through `/dev/fd/N` paths.
	pub fds:            Vec<(i32, Fd)>,
	/// The filesystem every path goes through.
	pub fs:             omp_vfs::Fs,
	/// Fires when the invocation is cancelled (abort, `timeout`): the extra
	/// stops and reports status 130. `None` is never cancelled.
	pub cancel:         Option<CancellationToken>,
	/// Runs the command lines of `env`, `ifne`, `xargs`, and `find -exec`
	/// (see [`ExtraKind::Utility`](crate::extras::ExtraKind::Utility)); without
	/// one those utilities report that they cannot run commands.
	pub commands:       Option<Box<dyn CommandRunner>>,
	/// Raised when the extra reports an error yet goes on (so a caller
	/// minimizing output knows to keep it); `None` when nobody asks.
	pub reported_error: Option<Arc<AtomicBool>>,
	/// The embedding application's speech synthesizer, which `say` speaks
	/// through; `None` leaves `say` to the system's.
	pub speech:         Option<Arc<dyn SpeechHost>>,
	/// Immutable input carried by the invoking shell, for the snapshot loader.
	pub source_snapshot: Option<Arc<SourceSnapshot>>,
	/// Set when the extra's caller retries a command line the system refuses
	/// as too long (the extra runs as the command of `xargs` or `find -exec
	/// … +`): an extra that has done nothing a retry would repeat when it
	/// runs its command (`env` without `--env0-from`, `ifne`) then stores
	/// here the error of such a refusal of its command
	/// ([`Host::hand_up_too_long`]), prints nothing for it, and exits 126.
	/// Zero until then; `None` when nobody asks.
	pub too_long_to_caller: Option<Arc<AtomicI32>>,
	/// The most bytes of input the extra may hold at one time: a whole input
	/// (`sort`, `tac`), a line (`tail -n 1`) or the lines it keeps together
	/// (`comm`, `paste`). Past it the extra fails with the shell's own text
	/// for a read past its limit ([`crate::held::TooLong`]). The shell sets
	/// its engine's bound on one read (`EngineConfig::input_limit`);
	/// [`Invocation::new`] starts at [`crate::held::DEFAULT_LIMIT`], the
	/// engine's default.
	pub input_limit:    usize,
}

impl Invocation {
	/// An invocation of `argv` (named by `argv[0]`) in `cwd` on `fs`, with no
	/// environment, closed stdio, no cancellation, and no command runner.
	#[must_use]
	pub fn new(argv: Vec<OsString>, cwd: PathBuf, fs: omp_vfs::Fs) -> Self {
		let name = argv.first().map(|arg| arg.to_string_lossy().into_owned()).unwrap_or_default();
		Self {
			name,
			argv,
			env: HashMap::new(),
			cwd,
			stdio: [Fd::Closed, Fd::Closed, Fd::Closed],
			fds: Vec::new(),
			fs,
			cancel: None,
			commands: None,
			reported_error: None,
			speech: None,
			source_snapshot: None,
			too_long_to_caller: None,
			input_limit: crate::held::DEFAULT_LIMIT,
		}
	}

	/// Opens the descriptors as shareable [`OpenFile`]s; `default_name` stands
	/// in for an empty [`Invocation::name`].
	pub(crate) fn open(self, default_name: &str) -> Opened {
		let Self {
			name,
			argv,
			env,
			cwd,
			stdio,
			fds,
			fs,
			cancel,
			commands,
			reported_error,
			speech,
			source_snapshot,
			too_long_to_caller,
			input_limit,
		} = self;
		Opened {
			name: if name.is_empty() { default_name.to_string() } else { name },
			argv,
			env,
			cwd,
			stdio: stdio.map(OpenFile::from_fd),
			fds: fds
				.into_iter()
				.filter_map(|(number, fd)| Some((number, OpenFile::from_fd(fd)?)))
				.collect(),
			fs,
			cancel,
			commands,
			reported_error,
			speech,
			source_snapshot,
			too_long_to_caller,
			input_limit,
		}
	}
}

/// An [`Invocation`] whose descriptors are open as [`OpenFile`]s; `None` is a
/// closed one.
pub(crate) struct Opened {
	pub name:           String,
	pub argv:           Vec<OsString>,
	pub env:            HashMap<String, String>,
	pub cwd:            PathBuf,
	pub stdio:          [Option<OpenFile>; 3],
	pub fds:            Vec<(i32, OpenFile)>,
	pub fs:             omp_vfs::Fs,
	pub cancel:         Option<CancellationToken>,
	pub commands:       Option<Box<dyn CommandRunner>>,
	pub reported_error: Option<Arc<AtomicBool>>,
	pub source_snapshot: Option<Arc<SourceSnapshot>>,
	pub speech:         Option<Arc<dyn SpeechHost>>,
	pub too_long_to_caller: Option<Arc<AtomicI32>>,
	pub input_limit:    usize,
}

impl Opened {
	/// The path resolver for this invocation: its working directory,
	/// filesystem (scoped to its cancellation), and every open descriptor.
	fn paths(&self) -> ShellPaths {
		let stdio = (0..).zip(&self.stdio).filter_map(|(fd, file)| Some((fd, file.as_ref()?.clone())));
		let fds = self.fds.iter().map(|(fd, file)| (*fd, file.clone()));
		ShellPaths::new(self.cwd.clone(), &self.fs, self.cancel.clone(), stdio.chain(fds))
	}
}

/// How an invocation ends before its body runs: its exit status, and the
/// text it reports (a usage error, `--help`, a stream it cannot open) with the
/// descriptor that text goes to.
///
/// [`Early::finish`] writes the text through the async output sinks. The
/// descriptor can be a provider file (an engine pipe, `$(…)`), whose blocking
/// write would hold the runtime thread the adapter runs on, and panics on a
/// current-thread runtime. The shell's cancellation of the run ends the wait
/// for room: a pipe nothing drains must not keep the run past its timeout.
struct Early {
	code:   i32,
	report: Option<(OpenFile, String)>,
}

impl Early {
	/// Ends with `code` and reports nothing.
	const fn status(code: i32) -> Self {
		Self { code, report: None }
	}

	/// Ends with `code` after writing `text` to `file`, when it is open.
	fn report(code: i32, file: Option<&OpenFile>, text: String) -> Self {
		Self { code, report: file.map(|file| (file.clone(), text)) }
	}

	/// Writes the report, ignoring failures, until the report is out or
	/// `cancel` fires, and returns the exit status.
	async fn finish(self, cancel: Option<CancellationToken>) -> i32 {
		if let Some((file, text)) = self.report {
			report_async(Some(file), text, cancel).await;
		}
		self.code
	}
}

/// Drives a utility from raw arguments to an exit status.
///
/// Must be awaited on a tokio runtime: the body runs on a blocking worker.
pub(crate) async fn run_utility<U: Utility>(invocation: Invocation) -> i32 {
	let spec = Spec::of_sync::<U>();
	let early_cancel = invocation.cancel.clone();
	let Prepared { parsed, mut host, commands, cancel, cancel_flag, _cancel_on_drop, _raise_on_cancel } =
		match prepare::<U>(invocation, spec) {
			Ok(prepared) => prepared,
			Err(early) => return early.finish(early_cancel).await,
		};

	let handle = tokio::task::spawn_blocking(move || {
		let code = run_caught::<U>(parsed, &mut host);
		let closes = host.fs().drain_closes();
		closes_status(&mut host, closes, code)
	});

	// Respect shell abort/`timeout`. On cancel `drive` sets the host's cancel
	// flag, which makes a blocked stdin read fail as cancelled, and drops the
	// runner and the queue of requests ([`Requests`]): a later `spawn_command`
	// fails, and a command still queued never starts and its wait ends. The
	// utility unwinds cleanly (flushing what it already produced) and the
	// blocking task completes.
	// The blocking thread cannot be dropped, so it is always awaited: no
	// detached thread keeps writing to the builtin's descriptors.
	drive(spec, cancel, cancel_flag, commands, async { handle.await.ok() }, false).await
}

/// Drives an [`AsyncUtility`] from raw arguments to an exit status, awaiting
/// its body on the calling task.
pub(crate) async fn run_async_utility<U: AsyncUtility>(invocation: Invocation) -> i32 {
	let spec = Spec::of_async::<U>();
	let early_cancel = invocation.cancel.clone();
	let Prepared { parsed, mut host, commands, cancel, cancel_flag, _cancel_on_drop, _raise_on_cancel } =
		match prepare::<U>(invocation, spec) {
			Ok(prepared) => prepared,
			Err(early) => return early.finish(early_cancel).await,
		};

	// On cancel the body is dropped, which cancels whatever it awaits.
	let body = async { Some(run_caught_async::<U>(parsed, &mut host).await) };
	drive(spec, cancel, cancel_flag, commands, body, true).await
}

/// The runner serving a utility's command requests, and the requests.
type Commands = (Box<dyn CommandRunner>, Requests);

/// The queue of a utility's command requests, which the adapter owns: the
/// host only holds a weak sender ([`CommandLink::requests`]), so dropping
/// this (the run was cancelled, or its task aborted) drops every request
/// still in it. Each takes its reply and its [`Finished`] along, which ends
/// the utility's wait for it as [`cancelled_command`]; its command never
/// starts. A queue the host kept open would hold them, and that wait, for
/// good.
struct Requests {
	queue: flume::Receiver<CommandRequest>,
	/// The queue's only strong sender: the host's sends upgrade from it.
	_open: flume::Sender<CommandRequest>,
}

#[cfg(test)]
impl Requests {
	/// Whether no request waits to be served.
	fn is_empty(&self) -> bool {
		self.queue.is_empty()
	}
}

/// A utility ready to run: parsed arguments, its host, and the adapter's
/// cancellation and command-serving state.
struct Prepared<P> {
	parsed:           P,
	host:             Host,
	commands:         Option<Commands>,
	cancel:           Option<CancellationToken>,
	cancel_flag:      Arc<AtomicBool>,
	_cancel_on_drop:  CancelOnDrop,
	_raise_on_cancel: Option<RaiseOnCancel>,
}

/// Rewrites and parses `argv` and builds the host. `Err` carries the exit
/// status when the invocation ends early (usage error, `--help`, host
/// failure).
fn prepare<P: clap::Parser>(invocation: Invocation, spec: Spec) -> Result<Prepared<P>, Early> {
	let mut invocation = invocation.open(spec.name);
	let argv = std::mem::take(&mut invocation.argv);
	let [_, stdout, stderr] = &invocation.stdio;
	let cancel = invocation.cancel.clone();

	let argv = match (spec.rewrite_argv)(argv) {
		Ok(argv) => argv,
		Err(message) => {
			let text = format!("{}: {message}\n", spec.name);
			return Err(Early::report(spec.usage_error.into(), stderr.as_ref(), text));
		},
	};
	let parsed = match P::try_parse_from(&argv) {
		Ok(parsed) => parsed,
		Err(err) => {
			// clap reports `--help` and `--version` as errors; those belong on
			// stdout with a success status, everything else on stderr.
			return Err(if err.use_stderr() {
				Early::report(spec.usage_error.into(), stderr.as_ref(), err.to_string())
			} else {
				Early::report(0, stdout.as_ref(), err.to_string())
			});
		},
	};

	let runner = invocation.commands.take().filter(|_| spec.runs_commands);
	let mut host = build_host(invocation, spec)?;
	let cancel_flag = host.cancel_flag();
	let cancel_on_drop = CancelOnDrop(Arc::clone(&cancel_flag));
	let raise_on_cancel = cancel.as_ref().map(|token| RaiseOnCancel::new(token, &cancel_flag));
	let commands = runner.map(|runner| {
		let (open, queue) = flume::unbounded();
		host.commands = Some(CommandLink::new(open.downgrade()));
		(runner, Requests { queue, _open: open })
	});
	Ok(Prepared {
		parsed,
		host,
		commands,
		cancel,
		cancel_flag,
		_cancel_on_drop: cancel_on_drop,
		_raise_on_cancel: raise_on_cancel,
	})
}

/// Awaits `body` (`None` when its task failed) while serving the utility's
/// command requests and watching for the shell's cancellation, returning the
/// exit status the adapter reports.
///
/// A cancelled body is awaited to its end unless `abandon` drops it instead
/// (an async body is cancelled by being dropped). Commands already running
/// are awaited either way, so none keeps writing to the builtin's (possibly
/// redirected) descriptors.
async fn drive(
	spec: Spec,
	cancel: Option<CancellationToken>,
	cancel_flag: Arc<AtomicBool>,
	mut commands: Option<Commands>,
	body: impl Future<Output = Option<i32>>,
	abandon: bool,
) -> i32 {
	let mut body = pin!(body);
	let cancelled = async {
		match &cancel {
			Some(token) => token.cancelled().await,
			None => std::future::pending().await,
		}
	};
	tokio::pin!(cancelled);
	let mut running = FuturesUnordered::new();
	loop {
		tokio::select! {
			biased;
			() = &mut cancelled => {
				cancel_flag.store(true, Ordering::Relaxed);
				// Nothing more starts, and each request still queued goes
				// unanswered, which ends the utility's wait for it.
				drop(commands.take());
				if abandon && !spec.owns_cancellation {
					drain(&mut running).await;
					break final_status(false, true, None);
				}
				let (result, ()) = tokio::join!(&mut body, drain(&mut running));
				break final_status(spec.owns_cancellation, true, result);
			},
			Some(()) = running.next(), if !running.is_empty() => {},
			result = &mut body => {
				// Commands the utility started but never waited for.
				drain(&mut running).await;
				// If the token already fired, a blocking body only finished
				// because our cancel flag unblocked it: report interrupted.
				let interrupted = cancel.as_ref().is_some_and(CancellationToken::is_cancelled);
				break final_status(spec.owns_cancellation, interrupted, result);
			},
			Some(request) = next_request(commands.as_ref().map(|(_, requests)| &requests.queue)) => {
				if let Some((runner, _)) = commands.as_mut() {
					// The answer goes nowhere once the utility stopped waiting
					// (it was cancelled); the command still runs to its end.
					let CommandRequest { command, reply, finished } = request;
					let on_finished = runner.on_finished(&command);
					let started = runner.start(command);
					running.push(async move {
						let _ = reply.send(started.await);
						// After the reply: whoever reads the id finds it in.
						drop(finished);
						if let Some(on_finished) = on_finished {
							on_finished();
						}
					});
				}
			},
		}
	}
}

/// Reports a failed drain of the files the utility left to close: the first
/// error is printed and turns a zero `code` into 1.
fn closes_status(host: &mut Host, closes: io::Result<()>, code: i32) -> i32 {
	match closes {
		Ok(()) => code,
		Err(error) => {
			host.error(error, 1);
			if code == 0 { 1 } else { code }
		},
	}
}

/// The exit status the adapter reports: 130 for a cancelled utility, unless
/// it owns its cancellation ([`Utility::OWNS_CANCELLATION`]); otherwise the
/// body's status (1 when the body task itself failed).
fn final_status(owns_cancellation: bool, cancelled: bool, body: Option<i32>) -> i32 {
	if cancelled && !owns_cancellation { 130 } else { body.unwrap_or(1) }
}

/// Runs every command in `running` to completion.
async fn drain<F: Future>(running: &mut FuturesUnordered<F>) {
	while running.next().await.is_some() {}
}

/// The next [`Host::spawn_command`] request; `None` only without a runner,
/// since the adapter keeps its queue open ([`Requests`]).
async fn next_request(requests: Option<&flume::Receiver<CommandRequest>>) -> Option<CommandRequest> {
	match requests {
		Some(requests) => requests.recv_async().await.ok(),
		None => None,
	}
}

/// Runs a utility body, containing any panic at the builtin boundary and
/// applying emulated SIGPIPE.
///
/// A port that panics (an `unwrap` on a `BrokenPipe`, say) must not take down
/// the long-lived host process. With `panic = "unwind"` the panic unwinds to
/// here, where it becomes a non-zero exit plus a concise note on the command's
/// own stderr.
///
/// When a guarded stream hit a closed reader ([`Sigpipe`]), the body's own
/// verdict — exit status, diagnostics, even a panic — is what a process killed
/// mid-write would never have produced, so the result is [`SIGPIPE_EXIT_CODE`]
/// and nothing else.
pub(crate) fn run_caught<U: Utility>(parsed: U, host: &mut Host) -> i32 {
	let _scope = PanicScope::enter();
	let outcome = catch_unwind(AssertUnwindSafe(|| parsed.run(host)));
	settle(U::NAME, outcome, host)
}

/// [`run_caught`] for an [`AsyncUtility`]: the panic scope covers each poll of
/// the body, which may resume on another thread, and the body's closes are
/// drained afterwards.
///
/// All output the body left pending is delivered before the status is
/// settled, so a closed reader still ends it with [`SIGPIPE_EXIT_CODE`]; a
/// cancelled command delivers nothing more.
pub(crate) async fn run_caught_async<U: AsyncUtility>(parsed: U, host: &mut Host) -> i32 {
	let outcome = {
		let body = AssertUnwindSafe(async { parsed.run(host).await }).catch_unwind();
		let mut body = pin!(body);
		poll_fn(|cx| {
			let _scope = PanicScope::enter();
			body.as_mut().poll(cx)
		})
		.await
	};
	let write_failed = match host.drain_output(true).await {
		Err(error) if !host.sigpipe_hit() => {
			host.error(format!("write error: {}", strip_errno(&error)), 1);
			true
		},
		_ => false,
	};
	let code = settle(U::NAME, outcome, host);
	let code = if write_failed && code == 0 { 1 } else { code };
	let closes = host.vfs().drain_closes().await;
	let code = closes_status(host, closes, code);
	let _ = host.drain_output(true).await;
	if host.sigpipe_hit() { SIGPIPE_EXIT_CODE } else { code }
}

/// Marks the current thread as inside a utility body for [`panic_scope_active`].
struct PanicScope;

impl PanicScope {
	fn enter() -> Self {
		PANIC_SCOPE_DEPTH.update(|depth| depth + 1);
		Self
	}
}

impl Drop for PanicScope {
	fn drop(&mut self) {
		PANIC_SCOPE_DEPTH.update(|depth| depth.saturating_sub(1));
	}
}

/// The status of a finished body: [`SIGPIPE_EXIT_CODE`] when a guarded stream
/// hit a closed reader, 1 with a note after a panic, else the body's own.
fn settle(name: &str, outcome: std::thread::Result<i32>, host: &mut Host) -> i32 {
	if host.sigpipe_hit() {
		return SIGPIPE_EXIT_CODE;
	}
	match outcome {
		Ok(code) => code,
		Err(_) => {
			let _ = writeln!(host.stderr, "{name}: internal error");
			1
		},
	}
}

/// Turns the invocation's streams, working directory, and exported
/// environment into an owned [`Host`] that can move to a blocking thread.
/// `Err` carries the exit status when a closed descriptor cannot be backed by
/// the null device.
fn build_host(invocation: Opened, spec: Spec) -> Result<Host, Early> {
	let Spec { checks_stdout_path, owns_cancellation, async_io, .. } = spec;
	let paths = invocation.paths();
	let Opened {
		name: invoked,
		env,
		stdio: [stdin, stdout, stderr_file],
		cancel: token,
		reported_error,
		speech,
		source_snapshot,
		too_long_to_caller,
		input_limit,
		..
	} = invocation;
	let (stdin, stdout, stderr_file) = match (or_null(stdin), or_null(stdout), or_null(stderr_file)) {
		(Ok(stdin), Ok(stdout), Ok(stderr_file)) => (stdin, stdout, stderr_file),
		(stdin, stdout, stderr_file) => {
			return Err(match (&stderr_file, stdin.err().or(stdout.err())) {
				(Ok(stderr_file), Some(error)) => {
					Early::report(1, Some(stderr_file), format!("{invoked}: {error}\n"))
				},
				_ => Early::status(1),
			});
		},
	};
	// The `OpenFile` is kept alive by the `Stdin` below, so the fd stays valid.
	let stdin_fd = pollable_fd(&stdin);
	let stdin_is_search_input = openfile::is_piped_input(&stdin);

	// One flag, shared: the adapter flips it on cancellation, and a blocked
	// `Stdin::read` must observe the very same flag or it never wakes.
	let cancel = Arc::new(AtomicBool::new(false));
	let command_cancel = CommandCancel {
		flag: Arc::clone(&cancel),
		token,
		silences: !owns_cancellation,
	};

	let stdout_handle = if checks_stdout_path { output_handle(&stdout) } else { None };
	// Classified before the SIGPIPE guard wraps them: the guard is an opaque
	// stream, so a file behind it can no longer be told from a pipe on
	// Windows, and one sample per stream serves every writer below.
	let stdout_destination = Destination::of(&stdout);
	let stderr_destination = Destination::of(&stderr_file);
	let sigpipe = Arc::new(Sigpipe::default());
	// `2>&1` (and the default capture pipe): one shared writer keeps
	// diagnostics and output in exact write order. It carries stdout output,
	// so it takes the stdout guard: once the reader is gone every write fails
	// and nothing is observable either way.
	//
	// An async utility's writers never touch a descriptor: they append to
	// memory-backed `AsyncOut`s that the host drains asynchronously.
	let mut async_out = None;
	let (merged_out, stderr) = if stdout_destination.shares_with(&stderr_destination) {
		if async_io {
			let out = async_out_for(
				stderr_file,
				GuardedStream::Stdout,
				stderr_destination.regular_file,
				&sigpipe,
				&command_cancel,
			);
			async_out = Some(AsyncStreams { stdout: out.clone(), stderr: out.clone() });
			(None, StreamWriter::Async(out))
		} else {
			let guarded = SigpipeGuard::wrap(stderr_file, GuardedStream::Stdout, &sigpipe, &command_cancel);
			let shared =
				Arc::new(Mutex::new(StreamWriter::new(guarded, stderr_destination.regular_file)));
			(Some(Arc::clone(&shared)), StreamWriter::Shared(shared))
		}
	} else if async_io {
		let out = async_out_for(
			stderr_file,
			GuardedStream::Stderr,
			stderr_destination.regular_file,
			&sigpipe,
			&command_cancel,
		);
		let stdout_out = async_out_for(
			stdout.clone(),
			GuardedStream::Stdout,
			stdout_destination.regular_file,
			&sigpipe,
			&command_cancel,
		);
		async_out = Some(AsyncStreams { stdout: stdout_out, stderr: out.clone() });
		(None, StreamWriter::Async(out))
	} else {
		let guarded = SigpipeGuard::wrap(stderr_file, GuardedStream::Stderr, &sigpipe, &command_cancel);
		(None, StreamWriter::new(guarded, stderr_destination.regular_file))
	};
	let stdout = SigpipeGuard::wrap(stdout, GuardedStream::Stdout, &sigpipe, &command_cancel);

	Ok(Host {
		stdin: Stdin {
			pipe:    is_pipe_file(&stdin),
			console: is_console_file(&stdin),
			#[cfg(windows)]
			console_reads: omp_vfs::ConsoleReads::default(),
			file:    stdin,
			fd:      stdin_fd,
			cancel:  command_cancel,
		},
		stdout,
		stderr,
		stdout_is_file: stdout_destination.regular_file,
		stdout_handle,
		stdout_metadata: OnceLock::new(),
		umask: OnceLock::new(),
		name: invoked,
		paths,
		env,
		cancel,
		exit_code: 0,
		stdin_is_search_input,
		merged_out,
		sigpipe,
		commands: None,
		reported_error,
		speech,
		source_snapshot,
		too_long_to_caller,
		input_limit,
		async_out,
		stdin_source: None,
		#[cfg(all(test, unix, feature = "util.rm"))]
		test_hook: None,
	})
}

/// The memory-backed output for `file`, a standard stream with `stream`'s
/// SIGPIPE and cancellation rules: provider files are written through their
/// async API, descriptors once the reactor reports them writable (see
/// [`AsyncOut`]).
fn async_out_for(
	file: OpenFile,
	stream: GuardedStream,
	regular_file: bool,
	sigpipe: &Arc<Sigpipe>,
	cancel: &CommandCancel,
) -> AsyncOut {
	let gate = OutputGate::new(stream, sigpipe, cancel);
	match file {
		OpenFile::Vfs(file) => AsyncOut::provider(file, gate),
		file => {
			let guarded = SigpipeGuard::wrap(file, stream, sigpipe, cancel);
			AsyncOut::native(guarded, regular_file, gate)
		},
	}
}

/// Substitutes the null device for a closed descriptor, so a utility reading
/// from or writing to it sees EOF / discards output instead of failing.
fn or_null(file: Option<OpenFile>) -> io::Result<OpenFile> {
	match file {
		Some(file) => Ok(file),
		None => openfile::null(),
	}
}

/// Exit status of a process builtin that was cancelled (128 + SIGINT).
pub(crate) const INTERRUPTED_EXIT_CODE: i32 = 130;

/// Exit status of a process builtin given arguments it cannot parse.
pub(crate) const INVALID_USAGE_EXIT_CODE: i32 = 2;

/// Parses an operand as text, replacing non-UTF-8 bytes with U+FFFD, for
/// process builtins whose selectors are text (`ps`, `pgrep`, `lsof`): clap's
/// `String` parser would refuse such an operand as a usage error instead.
#[derive(Clone, Copy)]
pub(crate) struct LossyString;

impl clap::builder::TypedValueParser for LossyString {
	type Value = String;

	fn parse_ref(
		&self,
		_cmd: &clap::Command,
		_arg: Option<&clap::Arg>,
		value: &std::ffi::OsStr,
	) -> Result<String, clap::Error> {
		Ok(value.to_string_lossy().into_owned())
	}
}

/// A process builtin (`ps`, `top`, `sleep`, `pgrep`, `pkill`, `pidwait`, `lsof`): an
/// async body that needs nothing of the shell beyond a [`ProcContext`].
pub(crate) trait Process: clap::Parser + Send + Sync + 'static {
	/// Whether the body resolves paths through [`ProcContext::paths`]; every
	/// other builtin skips duplicating the descriptors that needs.
	const USES_PATHS: bool = false;

	/// Rewrites raw `argv` (command name included) before clap parses it;
	/// the identity unless overridden (`top` normalizes its flags).
	fn rewrite_argv(argv: Vec<OsString>) -> Vec<OsString> {
		argv
	}

	/// Whether these arguments ask for an option this builtin lacks, for a
	/// builtin that parses its own options (`ps`); the others rely on clap's
	/// verdict ([`crate::extras::lacks_option`]).
	fn lacks_option(&self) -> bool {
		false
	}

	/// Runs the builtin to completion, returning its exit status. An error
	/// (a failed write) is reported on stderr by [`run_process`].
	fn run(&self, context: &ProcContext) -> impl Future<Output = io::Result<i32>> + Send;
}

/// What a [`Process`] builtin sees of its invocation.
///
/// Output is memory-only until [`ProcContext::flush_output`] delivers it
/// through the same async sinks as an [`AsyncUtility`]'s, so a body never
/// blocks the runtime on a pipe or provider file. Bodies flush before they
/// sleep or wait; [`run_process_in`] drains what is left.
pub(crate) struct ProcContext {
	/// The name the builtin was invoked as.
	pub command_name: String,
	stdio:            [Option<OpenFile>; 3],
	paths:            ShellPaths,
	cancel:           Option<CancellationToken>,
	vfs:              omp_vfs::Fs,
	stdout:           Option<AsyncOut>,
	stderr:           Option<AsyncOut>,
	sigpipe:          Arc<Sigpipe>,
}

impl ProcContext {
	/// Takes over an invocation; `with_paths` also captures the path resolver
	/// ([`Process::USES_PATHS`]).
	fn from_invocation(invocation: Opened, with_paths: bool) -> Self {
		let (paths, vfs) = if with_paths {
			let paths = invocation.paths();
			let vfs = paths.fs().to_async();
			(paths, vfs)
		} else {
			let blocking = invocation.fs.blocking();
			let blocking = match invocation.cancel.clone() {
				Some(token) => blocking.with_cancellation(token),
				None => blocking,
			};
			(ShellPaths::default(), blocking.to_async())
		};
		let sigpipe = Arc::new(Sigpipe::default());
		let gate = CommandCancel {
			flag:     Arc::new(AtomicBool::new(false)),
			token:    invocation.cancel.clone(),
			silences: false,
		};
		let out = |file: &OpenFile, stream| {
			async_out_for(file.clone(), stream, Destination::of(file).regular_file, &sigpipe, &gate)
		};
		let (stdout, stderr) = match &invocation.stdio {
			[_, Some(stdout), Some(stderr)]
				if Destination::of(stdout).shares_with(&Destination::of(stderr)) =>
			{
				let merged = out(stderr, GuardedStream::Stdout);
				(Some(merged.clone()), Some(merged))
			},
			[_, stdout, stderr] => (
				stdout.as_ref().map(|file| out(file, GuardedStream::Stdout)),
				stderr.as_ref().map(|file| out(file, GuardedStream::Stderr)),
			),
		};
		Self {
			command_name: invocation.name,
			stdio: invocation.stdio,
			paths,
			cancel: invocation.cancel,
			vfs,
			stdout,
			stderr,
			sigpipe,
		}
	}

	/// Standard output, buffered in memory until [`ProcContext::flush_output`];
	/// writes fail when fd 1 is closed.
	pub fn stdout(&self) -> ProcStream {
		ProcStream::of(&self.stdout, "standard output not available")
	}

	/// Standard error, buffered like [`ProcContext::stdout`]; writes fail when
	/// fd 2 is closed.
	pub fn stderr(&self) -> ProcStream {
		ProcStream::of(&self.stderr, "standard error not available")
	}

	/// Delivers everything written to stdout and stderr so far, in write order
	/// for outputs sharing a destination.
	///
	/// # Errors
	///
	/// The first write failure; a closed reader is [`io::ErrorKind::BrokenPipe`].
	pub async fn flush_output(&self) -> io::Result<()> {
		let stdout = match &self.stdout {
			Some(out) => out.drain(true).await,
			None => Ok(()),
		};
		let stderr = match (&self.stdout, &self.stderr) {
			(Some(out), Some(err)) if out.same_as(err) => Ok(()),
			(_, Some(err)) => err.drain(true).await,
			_ => Ok(()),
		};
		stdout.and(stderr)
	}

	/// Standard input as one owned async source; nothing is read yet.
	///
	/// # Errors
	///
	/// Fd 0 is closed, or duplicating it failed.
	pub fn stdin_source(&self) -> io::Result<Source> {
		match &self.stdio[0] {
			Some(file) => Source::inherited(file),
			None => Err(io::Error::other("standard input not available")),
		}
	}

	/// The invocation's filesystem, scoped to its cancellation, for async
	/// operand and pidfile reads.
	pub fn vfs(&self) -> omp_vfs::Fs {
		self.vfs.clone()
	}

	/// Standard descriptor `fd` (0, 1, or 2) when it is open.
	pub fn try_fd(&self, fd: i32) -> Option<OpenFile> {
		usize::try_from(fd).ok().and_then(|fd| self.stdio.get(fd)?.clone())
	}

	/// The token that fires when the builtin is cancelled.
	pub fn cancel_token(&self) -> Option<CancellationToken> {
		self.cancel.clone()
	}

	/// Whether the builtin has been cancelled.
	pub fn is_cancelled(&self) -> bool {
		self.cancel.as_ref().is_some_and(CancellationToken::is_cancelled)
	}

	/// The path resolver; resolves against the process working directory
	/// unless captured for a [`Process::USES_PATHS`] builtin.
	pub fn paths(&self) -> &ShellPaths {
		&self.paths
	}
}

/// A standard output stream of a [`ProcContext`]: appends to the shared
/// memory buffer (never touching a descriptor), or fails every write for a
/// closed one.
pub(crate) enum ProcStream {
	Open(AsyncOut),
	Closed(&'static str),
}

impl ProcStream {
	fn of(out: &Option<AsyncOut>, closed: &'static str) -> Self {
		out.as_ref().map_or(Self::Closed(closed), |out| Self::Open(out.clone()))
	}
}

impl Write for ProcStream {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		match self {
			Self::Open(out) => out.write(buf),
			Self::Closed(message) => Err(io::Error::other(*message)),
		}
	}

	fn write_all(&mut self, buf: &[u8]) -> io::Result<()> {
		match self {
			Self::Open(out) => out.write_all(buf),
			Self::Closed(message) => Err(io::Error::other(*message)),
		}
	}

	fn flush(&mut self) -> io::Result<()> {
		Ok(())
	}
}

/// Runs a [`Process`] builtin: parses `argv` (a usage error is reported on
/// stderr with status 2) and reports a failure of the body on stderr, with
/// status 141 for a closed reader and 1 otherwise.
pub(crate) async fn run_process<P: Process>(invocation: Invocation) -> i32 {
	let mut invocation = invocation.open("");
	let argv = P::rewrite_argv(std::mem::take(&mut invocation.argv));
	let context = ProcContext::from_invocation(invocation, P::USES_PATHS);
	run_process_in::<P>(argv, &context).await
}

/// [`run_process`] against an existing context.
pub(crate) async fn run_process_in<P: Process>(argv: Vec<OsString>, context: &ProcContext) -> i32 {
	let command = match P::try_parse_from(argv) {
		Ok(command) => command,
		Err(error) => {
			let _ = writeln!(context.stderr(), "{error}");
			return drained_status(context, INVALID_USAGE_EXIT_CODE).await;
		},
	};
	let code = match command.run(context).await {
		Ok(code) => code,
		Err(error) => {
			let _ = writeln!(context.stderr(), "{}: {error}", context.command_name);
			if error.kind() == io::ErrorKind::BrokenPipe { SIGPIPE_EXIT_CODE } else { 1 }
		},
	};
	drained_status(context, code).await
}

/// Delivers all output the body left pending, then settles the status: a
/// closed reader ends the builtin with [`SIGPIPE_EXIT_CODE`], any other
/// delivery failure is reported on stderr and turns success into 1.
async fn drained_status(context: &ProcContext, code: i32) -> i32 {
	let result = context.flush_output().await;
	if context.sigpipe.is_hit() {
		return SIGPIPE_EXIT_CODE;
	}
	match result {
		Ok(()) => code,
		Err(error) => {
			let _ = writeln!(context.stderr(), "{}: {error}", context.command_name);
			let _ = context.flush_output().await;
			if context.sigpipe.is_hit() {
				SIGPIPE_EXIT_CODE
			} else if code == 0 {
				1
			} else {
				code
			}
		},
	}
}

/// Reports `text` on `file` (when open) through the async output sinks, for
/// invocations that end before they have a host or context. The shell's
/// cancellation of the run ends the wait for room: a pipe nothing drains
/// must not keep the run past its timeout.
pub(crate) async fn report_async(file: Option<OpenFile>, text: String, cancel: Option<CancellationToken>) {
	let Some(file) = file else {
		return;
	};
	let sigpipe = Arc::new(Sigpipe::default());
	let gate =
		CommandCancel { flag: Arc::new(AtomicBool::new(false)), token: cancel.clone(), silences: false };
	let regular_file = Destination::of(&file).regular_file;
	let mut out = async_out_for(file, GuardedStream::Stderr, regular_file, &sigpipe, &gate);
	let _ = out.write_all(text.as_bytes());
	match cancel {
		Some(token) => {
			tokio::select! {
				_ = out.drain(true) => {},
				() = token.cancelled() => {},
			}
		},
		None => {
			let _ = out.drain(true).await;
		},
	}
}

/// Implements `clap::Parser` for a builder-style utility: `$ty` stores the
/// `ArgMatches` produced by `$app` in a field named `matches`.
///
/// Ports whose upstream argument model is built with `clap::Command::new(…)`
/// use this instead of rewriting dozens of arguments into `derive(Parser)`
/// form. `--help` and usage text still come from `$app`.
#[allow(unused_macros, reason = "used by utility modules, which are feature-gated")]
macro_rules! matches_parser {
	($ty:ident, $app:path) => {
		impl clap::FromArgMatches for $ty {
			fn from_arg_matches(matches: &clap::ArgMatches) -> Result<Self, clap::Error> {
				Ok(Self { matches: matches.clone() })
			}

			fn update_from_arg_matches(
				&mut self,
				matches: &clap::ArgMatches,
			) -> Result<(), clap::Error> {
				self.matches = matches.clone();
				Ok(())
			}
		}

		impl clap::CommandFactory for $ty {
			fn command() -> clap::Command {
				$app()
			}

			fn command_for_update() -> clap::Command {
				$app()
			}
		}

		impl clap::Parser for $ty {}
	};
}

#[allow(unused_imports, reason = "used by utility modules, which are feature-gated")]
pub(crate) use matches_parser;

#[cfg(test)]
mod testing {
	//! In-memory [`Host`] construction for unit tests.

	use parking_lot::Mutex;

	#[cfg(all(target_os = "linux", any(feature = "util.cat", feature = "util.rg", feature = "util.find")))]
	use super::{Fd, Invocation};
	use super::{
		Arc, AsyncStreams, AsyncUtility, AtomicBool, CancellationToken, CommandCancel, GuardedStream, HashMap, Host, OpenFile,
		OsString, PathBuf, Read, ShellPaths, Sigpipe, SigpipeGuard, Spec, Stdin, StreamWriter, Utility, Write,
		async_out_for, io, openfile, output_handle, run_caught, run_caught_async,
	};
	#[cfg(all(target_os = "linux", any(feature = "util.rg", feature = "util.find")))]
	use super::run_async_utility;
	#[cfg(all(target_os = "linux", feature = "util.cat"))]
	use super::run_utility;

	/// `command`, a [`super::ChildEnv::command`] whose arguments are final,
	/// spawned as its callers spawn it and run to the end.
	#[cfg(target_os = "linux")]
	fn tool_output(command: &mut std::process::Command) -> io::Result<std::process::Output> {
		use std::process::Stdio;

		let child = super::tool_process(command, None, super::ToolEnv::Cleared)
			.stdin(Stdio::null())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.spawn()?;
		super::lower_tool_priority(child.id());
		child.wait_with_output()
	}

	/// glibc's own signals 32 and 33: bit `n - 1` for signal `n`.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	pub(crate) const GLIBC_SIGNALS: u64 = (1 << (32 - 1)) | (1 << (33 - 1));

	/// Change the calling thread's mask by `how` with `set` through the system
	/// call, which takes glibc's signals 32 and 33 too (`pthread_sigmask`
	/// leaves them out); the mask it had, as the kernel holds it. `SIG_BLOCK`
	/// with an empty set only reads it.
	///
	/// `set` and the result use bit `n - 1` for signal `n`. The kernel uses
	/// native `unsigned long` words, not a native `u64`: on 32-bit
	/// big-endian machines such as powerpc, a `u64` puts the high word
	/// first. Pack and unpack the words in signal-number order so signals
	/// 32 and 33 cannot become 64 and 1.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	pub(crate) fn raw_mask(how: libc::c_int, set: u64) -> u64 {
		const WIDE: usize = libc::c_ulong::BITS as usize;
		const WORDS: usize = 64 / WIDE;
		let mut new: [libc::c_ulong; WORDS] = [0; WORDS];
		for (word, value) in new.iter_mut().enumerate() {
			*value = (set >> (word * WIDE)) as libc::c_ulong;
		}
		let mut old: [libc::c_ulong; WORDS] = [0; WORDS];
		// SAFETY: the kernel's 64-signal sets, valid for the call.
		let rc = unsafe {
			libc::syscall(libc::SYS_rt_sigprocmask, how, new.as_ptr(), old.as_mut_ptr(), size_of_val(&new))
		};
		assert_eq!(rc, 0, "{}", std::io::Error::last_os_error());
		let mut mask = 0;
		for (word, value) in old.into_iter().enumerate() {
			mask |= (value as u64) << (word * WIDE);
		}
		mask
	}

	/// The fixture of [`a_skip_in_the_process_run_alone_is_said_by_its_test`]:
	/// a test whose body, run alone, prints an ordinary line that starts
	/// like a skip, and then skips.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "run as a child process by a_skip_in_the_process_run_alone_is_said_by_its_test"]
	fn a_body_that_skips_alone() {
		if !super::alone(module_path!(), "a_body_that_skips_alone", &[]) {
			return;
		}
		println!("skipped: this line is the body's own output, not a skip");
		println!("skipping: this line is the body's own output, not a skip");
		super::say_skip("this fixture's body checks no property");
	}

	/// Failure mode: a test whose body skips in the process
	/// [`super::alone`] ran it in passes in silence, so its row reads a
	/// check that could not fail as a pass; or the body's ordinary output
	/// reaches the test's record, where a line that starts like a skip
	/// reads as one. The fixture ([`a_body_that_skips_alone`]) runs as its
	/// own test, which runs its body alone, as any test does.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_skip_in_the_process_run_alone_is_said_by_its_test() {
		let output = std::process::Command::new(std::env::current_exe().unwrap())
			.args(["--ignored", "--exact", "host::testing::a_body_that_skips_alone", "--show-output"])
			.env_remove(super::ALONE)
			.env_remove(super::ALONE_SKIPS)
			.stdin(std::process::Stdio::null())
			.output()
			.unwrap();
		let said = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
		assert!(output.status.success() && said.contains("1 passed"), "the fixture did not pass: {said}");
		assert!(
			said.lines().any(|line| line == "skipping: this fixture's body checks no property"),
			"the skip of the process run alone is not in its test's record: {said}"
		);
		assert!(!said.contains("the body's own output"), "the body's own output reached its test's record: {said}");
	}

	/// The fixture of [`a_score_that_cannot_be_read_is_said_by_its_test`]: a
	/// score test whose OOM adjustment, run alone, cannot be read.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "run as a child process by a_score_that_cannot_be_read_is_said_by_its_test"]
	fn a_body_whose_score_cannot_be_read() {
		let missing = std::path::Path::new("/proc/self/no_oom_score_adj");
		let baseline = super::below_tool_score_at(module_path!(), "a_body_whose_score_cannot_be_read", missing);
		assert_eq!(baseline, None, "a baseline was taken from a file that does not exist");
	}

	/// Failure mode: an OOM adjustment that cannot be read gives no
	/// baseline and the score tests return in silence, a check that could
	/// not fail read as a pass, where they must skip and say why in their
	/// own record. The fixture ([`a_body_whose_score_cannot_be_read`]) runs
	/// as its own test, which runs its body alone, as the score tests do.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_score_that_cannot_be_read_is_said_by_its_test() {
		let output = std::process::Command::new(std::env::current_exe().unwrap())
			.args(["--ignored", "--exact", "host::testing::a_body_whose_score_cannot_be_read", "--show-output"])
			.env_remove(super::ALONE)
			.env_remove(super::ALONE_SKIPS)
			.stdin(std::process::Stdio::null())
			.output()
			.unwrap();
		let said = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
		assert!(output.status.success() && said.contains("1 passed"), "the fixture did not pass: {said}");
		assert!(
			said.lines().any(|line| line.starts_with("skipping: the OOM adjustment in") && line.contains("cannot be read")),
			"the unreadable score is not said in its test's record: {said}"
		);
	}

	/// A file that reads what it was given and refuses every writer, root
	/// included: a memfd sealed against writes, opened again by its path
	/// below `/proc/self/fd`. It stands for a `/proc/<pid>/oom_score_adj`
	/// the kernel keeps at 1000 (a minimum a privileged writer set), which
	/// a file of mode 0444 does not: root writes that one.
	#[cfg(target_os = "linux")]
	struct SealedScore(std::fs::File);

	#[cfg(target_os = "linux")]
	impl SealedScore {
		/// A sealed file holding `text`.
		fn new(text: &[u8]) -> Self {
			use std::{io::Write as _, os::fd::FromRawFd as _};

			// SAFETY: a static C name; the call returns an owned fd or -1.
			let fd = unsafe { libc::memfd_create(c"oom_score_adj".as_ptr(), libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING) };
			assert!(fd >= 0, "memfd_create: {}", io::Error::last_os_error());
			// SAFETY: the fd is fresh from memfd_create and nothing else owns it.
			let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
			file.write_all(text).unwrap();
			let seals = libc::F_SEAL_WRITE | libc::F_SEAL_SHRINK | libc::F_SEAL_GROW | libc::F_SEAL_SEAL;
			// SAFETY: F_ADD_SEALS takes an int argument and the fd is open.
			let sealed = unsafe { libc::fcntl(std::os::fd::AsRawFd::as_raw_fd(&file), libc::F_ADD_SEALS, seals) };
			assert_eq!(sealed, 0, "F_ADD_SEALS: {}", io::Error::last_os_error());
			Self(file)
		}

		/// The path that opens the file again: its read gives the text, and
		/// every write through it is refused.
		fn path(&self) -> PathBuf {
			PathBuf::from(format!("/proc/self/fd/{}", std::os::fd::AsRawFd::as_raw_fd(&self.0)))
		}
	}

	/// Failure mode: an OOM adjustment that cannot be lowered from 1000
	/// passes as a baseline, and the score tests then pass where a child
	/// only inherits the 1000 its host has. A sealed file stands for the
	/// refused write, so the rule is checked as every user, root included.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_score_that_stays_at_1000_is_no_baseline() {
		let score = SealedScore::new(b"1000\n");
		let why = super::lowered_score(&score.path()).expect_err("a baseline of 1000 was taken");
		assert!(why.contains("cannot go below 1000"), "the reason names another fault: {why}");
		assert_eq!(
			std::fs::read_to_string(score.path()).unwrap(),
			"1000\n",
			"the seal let the write through, so the file stands for no refusal"
		);
	}

	/// Failure mode: [`super::lowered_score`] takes no baseline where the
	/// value can be lowered, so every test that needs one skips on a host
	/// that could run it. The control of
	/// [`a_score_that_stays_at_1000_is_no_baseline`] and
	/// [`a_score_that_cannot_be_read_is_said_by_its_test`].
	#[cfg(target_os = "linux")]
	#[test]
	fn a_score_that_can_be_lowered_is_the_baseline() {
		let dir = tempfile::tempdir().unwrap();
		let score = dir.path().join("oom_score_adj");
		std::fs::write(&score, "1000\n").unwrap();
		assert_eq!(super::lowered_score(&score).unwrap().trim(), "999");
	}

	/// Failure mode: a program a builtin starts, its child included, keeps
	/// Oh My Pi's OOM adjustment, so the kernel, picking one process to kill
	/// for lack of memory, may kill Oh My Pi in its place; or the spawn
	/// changes Oh My Pi's own value.
	#[cfg(target_os = "linux")]
	#[test]
	fn child_env_sets_oom_score_without_changing_the_host() {
		let score = "/proc/self/oom_score_adj";
		let Some(before) =
			super::below_tool_score(module_path!(), "child_env_sets_oom_score_without_changing_the_host")
		else {
			return;
		};
		let (host, _) = Host::for_test("oom-score", "", "/");
		let mut command = host.child_env().command("/bin/sh").unwrap();
		command.args([
			"-c",
			"read -r score < /proc/self/oom_score_adj; printf '%s\\n' \"$score\"; \
			 /bin/cat /proc/self/oom_score_adj; :",
		]);
		let output = tool_output(&mut command).unwrap();
		assert_eq!(std::fs::read_to_string(score).unwrap(), before);
		assert!(output.status.success(), "{output:?}");
		assert_eq!(output.stdout, b"1000\n1000\n");
	}

	/// Failure mode: a program a builtin starts, its child included, runs at
	/// Oh My Pi's nice value, so its threads take CPU from Oh My Pi's own and
	/// stall them; or the spawn lowers the priority of one of Oh My Pi's own
	/// threads.
	#[cfg(target_os = "linux")]
	#[test]
	fn child_env_sets_nice_without_changing_the_host() {
		let Some(before) = super::below_tool_nice("child_env_sets_nice_without_changing_the_host") else {
			return;
		};
		let (host, _) = Host::for_test("nice", "", "/");
		let mut command = host.child_env().command("/bin/sh").unwrap();
		// The value comes right after the exec: the shell waits for it.
		let nice = super::TOOL_NICE;
		let script = format!(
			"i=0; while [ \"$(/usr/bin/cut -d' ' -f19 /proc/$$/stat)\" != {nice} ] && [ $i -lt 500 ]; do \
			 i=$((i+1)); /bin/sleep 0.01; done; /usr/bin/cut -d' ' -f19 /proc/$$/stat; \
			 /usr/bin/cut -d' ' -f19 /proc/self/stat; :"
		);
		command.args(["-c", script.as_str()]);
		let output = tool_output(&mut command).unwrap();
		assert!(output.status.success(), "{output:?}");
		assert_eq!(String::from_utf8_lossy(&output.stdout), format!("{nice}\n{nice}\n"));
		let nices = super::thread_nices();
		assert!(nices.iter().all(|&nice| nice == before), "host threads' nice {nices:?}, was {before}");
	}

	/// Failure mode: a tool program's child has another command's pipe until
	/// its exec is over, which beside busy CPUs takes over a second at a
	/// low priority: that command's reader waits as long for its end of
	/// file. The exec fails here, so the child still runs after what it does
	/// before one.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_tool_child_closes_another_commands_pipe_before_its_exec() {
		use std::os::fd::AsRawFd as _;

		let (_reader, writer) = io::pipe().unwrap();
		let command = std::process::Command::new("/nonexistent/program");
		let exec = super::ToolExec::new(&command, None, super::ToolEnv::Cleared).unwrap();
		// SAFETY: the child makes only system calls and exits.
		let pid = unsafe { libc::fork() };
		if pid == 0 {
			// SAFETY: as above.
			unsafe {
				let failed = exec.run().raw_os_error() == Some(libc::ENOENT);
				let closed = libc::fcntl(writer.as_raw_fd(), libc::F_GETFD) == -1;
				libc::_exit(i32::from(failed) | i32::from(closed) << 1);
			}
		}
		assert_eq!(exit_status(pid), 0b11, "the exec failed; the pipe is closed");
	}

	/// The exit status of `pid`, a child of this test.
	#[cfg(target_os = "linux")]
	fn exit_status(pid: libc::pid_t) -> libc::c_int {
		let mut status = 0;
		// SAFETY: this test's child, a writable status.
		assert_eq!(unsafe { libc::waitpid(pid, &raw mut status, 0) }, pid);
		assert!(libc::WIFEXITED(status), "{status:#x}");
		libc::WEXITSTATUS(status)
	}

	/// Failure mode: a child closes a descriptor its program is to have, or
	/// one that took the number of a listed one before the fork.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_child_closes_the_listed_host_files_alone() {
		use std::os::fd::AsRawFd as _;

		let open = || std::fs::File::open("/dev/null").unwrap();
		let (listed, placed, kept, reused) = (open(), open(), open(), open());
		let files = super::HostFiles::list(&[kept.as_raw_fd()]);
		let later = open();
		let other = std::fs::File::open("/").unwrap();
		// SAFETY: descriptors this test owns: `placed` for the program,
		// `reused` now another file.
		unsafe {
			libc::fcntl(placed.as_raw_fd(), libc::F_SETFD, 0);
			libc::dup3(other.as_raw_fd(), reused.as_raw_fd(), libc::O_CLOEXEC);
		}
		// SAFETY: the child makes only system calls and exits.
		let pid = unsafe { libc::fork() };
		if pid == 0 {
			// SAFETY: as above.
			unsafe {
				files.close();
				let mut left = 0;
				for (bit, file) in [&listed, &placed, &kept, &reused, &later].iter().enumerate() {
					if libc::fcntl(file.as_raw_fd(), libc::F_GETFD) != -1 {
						left |= 1 << bit;
					}
				}
				libc::_exit(left);
			}
		}
		assert_eq!(exit_status(pid), 0b11110, "listed closed; placed, kept, reused and later left");
	}

	/// Failure mode: what a program started before its nice value was set (a
	/// shell that starts a build at once, on a busy machine) keeps Oh My Pi's
	/// value for as long as it runs.
	#[cfg(target_os = "linux")]
	#[test]
	fn lowering_a_program_reaches_what_it_has_started() {
		use std::io::BufRead as _;

		let Some(before) = super::below_tool_nice("lowering_a_program_reaches_what_it_has_started") else {
			return;
		};
		let mut child = std::process::Command::new("/bin/sh")
			.args(["-c", "/bin/sh -c '/bin/sleep 60 & echo $$ $!; wait' & wait"])
			.stdout(std::process::Stdio::piped())
			.spawn()
			.unwrap();
		let mut started = String::new();
		io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut started).unwrap();
		let mut pids: Vec<u32> = started.split_whitespace().map(|pid| pid.parse().unwrap()).collect();
		pids.push(child.id());
		let nices = |pids: &[u32]| -> Vec<libc::c_int> {
			// SAFETY: no pointers.
			pids.iter().map(|&pid| unsafe { libc::getpriority(libc::PRIO_PROCESS, pid) }).collect()
		};
		let at_start = nices(&pids);
		super::lower_tool_priority(child.id());
		let lowered = nices(&pids);
		for &pid in &pids {
			// SAFETY: processes this test started; the shells still wait.
			unsafe { libc::kill(pid.cast_signed(), libc::SIGKILL) };
		}
		child.wait().unwrap();
		assert_eq!((at_start, lowered), (vec![before; 3], vec![super::TOOL_NICE; 3]));
	}

	/// Failure mode: a program that runs at a higher nice value than tool
	/// processes (`nice -n 19 make`) is brought down to theirs, which a
	/// privileged process may do, and takes CPU from others again.
	#[cfg(target_os = "linux")]
	#[test]
	fn lowering_a_program_leaves_a_higher_nice_value() {
		let mut child = std::process::Command::new("/bin/sleep").arg("60").spawn().unwrap();
		let pid = child.id();
		// SAFETY: no pointers.
		let set = unsafe { libc::setpriority(libc::PRIO_PROCESS, pid, 19) };
		super::lower_tool_priority(pid);
		// SAFETY: no pointers.
		let nice = unsafe { libc::getpriority(libc::PRIO_PROCESS, pid) };
		child.kill().unwrap();
		child.wait().unwrap();
		assert_eq!((set, nice), (0, 19));
	}

	/// A program that starts short processes without a pause gets the value,
	/// or keeps its own where the kernel refuses it, and the call ends. This
	/// does not test [`super::LOWERED_MAX`]: without it the call ends too, once
	/// it finds nothing new by chance.
	#[cfg(target_os = "linux")]
	#[test]
	fn lowering_a_program_that_goes_on_starting_others_ends() {
		use std::{io::BufRead as _, os::unix::process::CommandExt as _};

		let Some(before) = super::below_tool_nice("lowering_a_program_that_goes_on_starting_others_ends")
		else {
			return;
		};
		for (refused, expected) in [(true, before), (false, super::TOOL_NICE)] {
			let mut child = std::process::Command::new("/bin/sh")
				.args([
					"-c",
					"for i in 1 2 3 4 5 6 7 8; do while :; do /bin/true; done & done; echo; wait",
				])
				.stdout(std::process::Stdio::piped())
				.process_group(0)
				.spawn()
				.unwrap();
			let pid = child.id();
			io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut String::new()).unwrap();
			let nice = std::thread::spawn(move || {
				if refused {
					refuse_on_this_thread(&[(libc::SYS_setpriority, libc::EPERM)]);
				}
				super::lower_tool_priority(pid);
				// SAFETY: no pointers.
				unsafe { libc::getpriority(libc::PRIO_PROCESS, pid) }
			})
			.join()
			.unwrap();
			// SAFETY: the group this test started.
			unsafe { libc::kill(-pid.cast_signed(), libc::SIGKILL) };
			child.wait().unwrap();
			assert_eq!(nice, expected, "refused: {refused}");
		}
	}

	/// Puts a seccomp filter on the calling thread, and on it alone (and on
	/// the children it clones), that answers each call of `refusals` with
	/// its errno and lets every other call through.
	#[cfg(target_os = "linux")]
	fn refuse_on_this_thread(refusals: &[(libc::c_long, libc::c_int)]) {
		let statement =
			|code: u32, k: u32| libc::sock_filter { code: u16::try_from(code).unwrap(), jt: 0, jf: 0, k };
		let number = u32::try_from(std::mem::offset_of!(libc::seccomp_data, nr)).unwrap();
		let mut program = vec![statement(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, number)];
		for &(call, errno) in refusals {
			// Equal: on to the answer; anything else: over it.
			let equal = statement(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, u32::try_from(call).unwrap());
			program.push(libc::sock_filter { jf: 1, ..equal });
			let answer = libc::SECCOMP_RET_ERRNO | u32::try_from(errno).unwrap();
			program.push(statement(libc::BPF_RET | libc::BPF_K, answer));
		}
		program.push(statement(libc::BPF_RET | libc::BPF_K, libc::SECCOMP_RET_ALLOW));
		let filter =
			libc::sock_fprog { len: u16::try_from(program.len()).unwrap(), filter: program.as_mut_ptr() };
		let (on, none): (libc::c_ulong, libc::c_ulong) = (1, 0);
		let mode = libc::c_ulong::from(libc::SECCOMP_MODE_FILTER);
		// SAFETY: `prctl` reads these as `unsigned long`, and the kernel copies
		// the program, which outlives the call.
		unsafe {
			let quiet = libc::prctl(libc::PR_SET_NO_NEW_PRIVS, on, none, none, none);
			assert_eq!(quiet, 0, "{}", io::Error::last_os_error());
			let filtered = libc::prctl(libc::PR_SET_SECCOMP, mode, &raw const filter, none, none);
			assert_eq!(filtered, 0, "{}", io::Error::last_os_error());
		}
	}

	/// Failure mode: a vfork child, which has the memory and the
	/// thread-local `errno` of the thread that cloned it (pi-shell's spawn
	/// child), sets its OOM adjustment where a syscall filter refuses the
	/// call, or looks at a listed descriptor that is closed by then, and the
	/// failed call's errno lands in that thread's `errno`, which reads it as
	/// its own.
	#[cfg(target_os = "linux")]
	#[test]
	fn failed_calls_of_a_vfork_child_leave_the_errno_of_its_thread() {
		/// The child: each in turn, with the errno after it.
		extern "C" fn child(seen: *mut libc::c_void) -> libc::c_int {
			// SAFETY: a vfork child of the thread below, which blocked every
			// signal; `seen` is that thread's, shared by `CLONE_VM`.
			unsafe {
				let seen = seen.cast::<(super::HostFiles, [libc::c_int; 2])>();
				super::prefer_oom_kill();
				(*seen).1[0] = *libc::__errno_location();
				*libc::__errno_location() = libc::EINTR;
				(*seen).0.close();
				(*seen).1[1] = *libc::__errno_location();
				libc::syscall(libc::SYS_exit, 0);
			}
			0
		}

		// No process has this descriptor open.
		let files = super::HostFiles(vec![(libc::c_int::MAX, (0, 0, 0))]);

		// The filter is the new thread's alone: the rest of the test binary
		// keeps its calls.
		std::thread::spawn(move || {
			refuse_on_this_thread(&[(libc::SYS_openat, libc::EACCES)]);
			// SAFETY: a static C path; the filter refuses the call.
			let refused = unsafe {
				libc::syscall(libc::SYS_openat, libc::AT_FDCWD, c"/".as_ptr(), libc::O_RDONLY)
			};
			let filtered = (refused, io::Error::last_os_error().raw_os_error());
			assert_eq!(filtered, (-1, Some(libc::EACCES)), "the filter refuses openat");
			let mut stack = vec![0u128; 4096];
			let mut seen = (files, [0; 2]);
			let flags = libc::CLONE_VM | libc::CLONE_VFORK | libc::SIGCHLD;
			let blocked = super::block_every_signal();
			// SAFETY: libc's errno location of this thread, always valid.
			let errno = unsafe { libc::__errno_location() };
			// SAFETY: as above.
			unsafe { *errno = libc::EINTR };
			// SAFETY: the child runs on the top of `stack`, writes only `seen`
			// and exits; `CLONE_VFORK` suspends this thread until it has.
			let pid = unsafe {
				libc::clone(child, stack.as_mut_ptr_range().end.cast(), flags, (&raw mut seen).cast())
			};
			// SAFETY: as above.
			let after = unsafe { *errno };
			assert!(pid > 0, "clone: {}", io::Error::from_raw_os_error(after));
			// SAFETY: this thread's child; a null status discards it.
			while unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) } < 0
				&& io::Error::last_os_error().kind() == io::ErrorKind::Interrupted
			{}
			super::restore_signal_mask(blocked);
			assert_eq!(seen.1, [libc::EINTR; 2], "after the refused score; after the close");
		})
		.join()
		.unwrap();
	}

	/// Failure mode: a tool program that cannot start (a script whose `#!`
	/// interpreter is missing, a file without `#!` that the kernel cannot
	/// load) is reported as a program that ran and exited 127, or the file
	/// runs as shell code, where its spawn failed with the OS error before:
	/// `rsync` reports a remote shell that exited instead of "Failed to
	/// exec", `sort` keeps a compressor that cannot run.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_tool_program_that_cannot_exec_fails_its_spawn_as_it_does_unwrapped() {
		let dir = tempfile::tempdir().unwrap();
		let (host, _) = Host::for_test("oom-score", "", dir.path());
		let errno = |spawned: io::Result<std::process::Output>| spawned.err().and_then(|err| err.raw_os_error());
		for (name, body, expected) in [
			("no-interpreter", "#!/nonexistent/interpreter\n", libc::ENOENT),
			("no-shebang", "echo ran as shell code\n", libc::ENOEXEC),
		] {
			let script = dir.path().join(name);
			crate::testprog::write(&script, body);
			let wrapped = errno(tool_output(&mut host.child_env().command(&script).unwrap()));
			let unwrapped = errno(std::process::Command::new(&script).output());
			assert_eq!((wrapped, unwrapped), (Some(expected), Some(expected)), "{name}");
		}
	}

	/// Failure mode: the program gets the environment a shell imports
	/// instead of the shell's own: `dash` drops names that are not shell
	/// identifiers (an exported Bash function) and resets `IFS` and
	/// `OPTIND`.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_tool_program_gets_its_environment_unchanged() {
		let vars =
			[("BASH_FUNC_f%%", "() { echo f; }"), ("a.b", "1"), ("IFS", ":"), ("OPTIND", "5")];
		let (mut host, _) = Host::for_test("oom-score", "", "/");
		for (name, value) in vars {
			host.set_test_var(name, value);
		}
		let output = tool_output(&mut host.child_env().command("/usr/bin/env").unwrap()).unwrap();
		let printed = String::from_utf8_lossy(&output.stdout);
		let mut lines: Vec<&str> = printed.lines().collect();
		lines.sort_unstable();
		let mut expected: Vec<String> = vars.iter().map(|(name, value)| format!("{name}={value}")).collect();
		expected.sort_unstable();
		assert_eq!(lines, expected, "{output:?}");
	}

	/// Makes the child of `command` refuse with `EACCES` each `openat` that
	/// opens for writing, from the hooks added after this one through the
	/// program it execs. That is what a process that is not dumpable gets for
	/// its own `/proc/self/oom_score_adj` as any user but root: its files are
	/// then root's, mode 0644. A seccomp filter needs no privilege once
	/// `no_new_privs` is set, holds for root too and stays across `exec`.
	/// Hooks run in the order they were added; this one makes only system
	/// calls, on a program built before the fork.
	#[cfg(target_os = "linux")]
	fn refuse_opens_for_writing(command: &mut std::process::Command) {
		use std::os::unix::process::CommandExt as _;

		use crate::seccomp::{answer, argument, equal, load, statement};

		let write = u32::try_from(libc::O_WRONLY | libc::O_RDWR).unwrap();
		let mut program = [
			load(std::mem::offset_of!(libc::seccomp_data, nr)),
			equal(u32::try_from(libc::SYS_openat).unwrap(), 0, 4),
			load(argument(2)),
			statement(libc::BPF_ALU | libc::BPF_AND | libc::BPF_K, write),
			equal(u32::try_from(libc::O_RDONLY).unwrap(), 1, 0),
			answer(libc::SECCOMP_RET_ERRNO | u32::try_from(libc::EACCES).unwrap()),
			answer(libc::SECCOMP_RET_ALLOW),
		];
		let hook = move || crate::seccomp::install(&mut program);
		// SAFETY: the hook makes only system calls, which the forked child of
		// a multithreaded process may make.
		unsafe { command.pre_exec(hook) };
	}

	/// Failure mode: a tool program whose OOM adjustment the kernel refuses
	/// to raise does not start. A process that is not dumpable owns none of
	/// its `/proc` files, so as any user but root its forked child cannot
	/// write its value; [`refuse_opens_for_writing`] makes that refusal for
	/// every user.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_tool_program_whose_score_write_is_refused_still_starts() {
		let Some(before) =
			super::below_tool_score(module_path!(), "a_tool_program_whose_score_write_is_refused_still_starts")
		else {
			return;
		};
		let mut command = std::process::Command::new("/bin/cat");
		command.arg("/proc/self/oom_score_adj");
		refuse_opens_for_writing(&mut command);
		let output = super::tool_process(&mut command, None, super::ToolEnv::Inherited)
			.output()
			.unwrap();
		assert!(output.status.success(), "{output:?}");
		assert_eq!(String::from_utf8_lossy(&output.stdout), before);
	}

	/// Failure mode: a missing or non-executable tool program spawns and
	/// fails later, or a program found by its bare name runs with another
	/// `argv[0]`, or without the OOM adjustment, with and without `PATH`.
	#[cfg(target_os = "linux")]
	#[test]
	fn tool_programs_keep_their_spawn_errors_and_argv0() {
		use std::{ffi::OsStr, os::unix::fs::PermissionsExt as _, process::Command};

		if super::below_tool_score(module_path!(), "tool_programs_keep_their_spawn_errors_and_argv0").is_none() {
			return;
		}
		let dir = tempfile::tempdir().unwrap();
		let plain = dir.path().join("plain");
		std::fs::write(&plain, "exit 0\n").unwrap();
		std::fs::set_permissions(&plain, std::fs::Permissions::from_mode(0o644)).unwrap();
		let spawn = |command: &mut Command| {
			super::tool_process(command, None, super::ToolEnv::Inherited).output()
		};
		for (program, kind) in [
			(OsStr::new("/nonexistent/program"), io::ErrorKind::NotFound),
			(OsStr::new("no-such-program"), io::ErrorKind::NotFound),
			(plain.as_os_str(), io::ErrorKind::PermissionDenied),
		] {
			let spawned = spawn(Command::new(program).env("PATH", "/usr/bin:/bin"));
			assert_eq!(spawned.map_err(|err| err.kind()).err(), Some(kind), "{program:?}");
		}
		let script = ["-c", "printf '%s ' \"$0\"; /bin/cat /proc/self/oom_score_adj"];
		let output = spawn(Command::new("sh").args(script).env("PATH", "/usr/bin:/bin")).unwrap();
		assert_eq!(String::from_utf8_lossy(&output.stdout), "sh 1000\n", "{output:?}");
		// Without `PATH` the child searches this process's.
		let output = spawn(Command::new("sh").args(script).env_remove("PATH")).unwrap();
		assert_eq!(String::from_utf8_lossy(&output.stdout), "sh 1000\n", "{output:?}");
	}

	/// Failure mode: a program named relative to the child's working
	/// directory, by a path or through an empty `PATH` entry, which
	/// `execvp` searches as the working directory, is looked up in this
	/// process's working directory, or runs without the OOM adjustment
	/// (sed's `s///e` runs `sh` that way).
	#[cfg(target_os = "linux")]
	#[test]
	fn a_program_relative_to_the_working_directory_runs_there() {
		use std::process::Command;

		if super::below_tool_score(module_path!(), "a_program_relative_to_the_working_directory_runs_there")
			.is_none()
		{
			return;
		}
		let dir = tempfile::tempdir().unwrap();
		crate::testprog::write(
			&dir.path().join("tool"),
			"#!/bin/sh\nprintf '%s ' \"$0\"; /bin/cat /proc/self/oom_score_adj\n",
		);
		for (program, path) in [("tool", ""), ("tool", "/nonexistent::/bin"), ("./tool", "/bin")] {
			let mut command = Command::new(program);
			command.current_dir(dir.path()).env("PATH", path);
			let output = super::tool_process(&mut command, None, super::ToolEnv::Inherited).output().unwrap();
			assert_eq!(String::from_utf8_lossy(&output.stdout), format!("{program} 1000\n"), "{path:?}");
		}
	}

	/// Captured in-memory output from [`Host::for_test`].
	pub(crate) struct Capture {
		stdout: Arc<Mutex<Vec<u8>>>,
		stderr: Arc<Mutex<Vec<u8>>>,
	}

	impl Capture {
		/// Raw bytes the utility wrote to stdout.
		pub fn stdout(&self) -> Vec<u8> {
			self.stdout.lock().clone()
		}

		/// Shared stdout buffer for tests that must observe output mid-run.
		pub(crate) fn stdout_buffer(&self) -> Arc<Mutex<Vec<u8>>> {
			Arc::clone(&self.stdout)
		}

		/// Raw bytes the utility wrote to stderr.
		pub fn stderr(&self) -> Vec<u8> {
			self.stderr.lock().clone()
		}

		/// Stdout as a lossy string, for readable assertions.
		pub fn out(&self) -> String {
			String::from_utf8_lossy_owned(self.stdout())
		}

		/// Stderr as a lossy string, for readable assertions.
		pub fn err(&self) -> String {
			String::from_utf8_lossy_owned(self.stderr())
		}
	}

	impl Host {
		/// Builds a host backed by in-memory streams.
		///
		/// Returns the host plus a [`Capture`] over the same buffers, so a test
		/// can run a utility and then assert on what it wrote.
		pub(crate) fn for_test(
			name: &str,
			stdin: impl Into<Vec<u8>>,
			cwd: impl Into<PathBuf>,
		) -> (Self, Capture) {
			Self::for_test_with_stdin(
				name,
				Box::new(MemStream::reader(stdin.into())),
				cwd,
			)
		}

		/// Builds a host backed by an arbitrary in-memory stdin stream.
		pub(crate) fn for_test_with_stdin(
			name: &str,
			stdin: Box<dyn openfile::Stream>,
			cwd: impl Into<PathBuf>,
		) -> (Self, Capture) {
			Self::for_test_streams(name, stdin, cwd, false, false)
		}

		/// [`Host::for_test`] for an async utility: output is memory-backed and
		/// reaches the [`Capture`] once drained (see [`Host::flush_output`]).
		pub(crate) fn for_test_async(
			name: &str,
			stdin: impl Into<Vec<u8>>,
			cwd: impl Into<PathBuf>,
		) -> (Self, Capture) {
			Self::for_test_streams(name, Box::new(MemStream::reader(stdin.into())), cwd, false, true)
		}

		/// [`Host::for_test`] for a utility that owns its cancellation
		/// ([`Utility::OWNS_CANCELLATION`]): writes after cancellation survive.
		pub(crate) fn for_test_owning(
			name: &str,
			stdin: impl Into<Vec<u8>>,
			cwd: impl Into<PathBuf>,
		) -> (Self, Capture) {
			Self::for_test_streams(name, Box::new(MemStream::reader(stdin.into())), cwd, true, false)
		}

		fn for_test_streams(
			name: &str,
			stdin: Box<dyn openfile::Stream>,
			cwd: impl Into<PathBuf>,
			owns_cancellation: bool,
			async_io: bool,
		) -> (Self, Capture) {
			let capture = Capture {
				stdout: Arc::new(Mutex::new(Vec::new())),
				stderr: Arc::new(Mutex::new(Vec::new())),
			};
			let cancel = Arc::new(AtomicBool::new(false));
			let sigpipe = Arc::new(Sigpipe::default());
			let command_cancel =
				CommandCancel { flag: Arc::clone(&cancel), token: None, silences: !owns_cancellation };
			let stdout = OpenFile::stream(Box::new(MemStream::writer(Arc::clone(&capture.stdout))));
			let stderr = OpenFile::stream(Box::new(MemStream::writer(Arc::clone(&capture.stderr))));
			let async_out = async_io.then(|| AsyncStreams {
				stdout: async_out_for(stdout.clone(), GuardedStream::Stdout, false, &sigpipe, &command_cancel),
				stderr: async_out_for(stderr.clone(), GuardedStream::Stderr, false, &sigpipe, &command_cancel),
			});
			let stderr_writer = match &async_out {
				Some(streams) => StreamWriter::Async(streams.stderr.clone()),
				None => StreamWriter::line(SigpipeGuard::wrap(
					stderr,
					GuardedStream::Stderr,
					&sigpipe,
					&command_cancel,
				)),
			};
			let host = Self {
				stdin:                 Stdin {
					pipe:    false,
					console: false,
					#[cfg(windows)]
					console_reads: omp_vfs::ConsoleReads::default(),
					file:    OpenFile::stream(stdin),
					fd:      None,
					cancel:  command_cancel.clone(),
				},
				stdout:                SigpipeGuard::wrap(
					stdout,
					GuardedStream::Stdout,
					&sigpipe,
					&command_cancel,
				),
				stderr:                stderr_writer,
				stdout_is_file:        false,
				stdout_handle:         None,
				stdout_metadata:       Default::default(),
				umask:                 Default::default(),
				name:                  name.to_string(),
				paths:                 ShellPaths::with_cwd(cwd),
				env:                   HashMap::new(),
				cancel,
				exit_code:             0,
				stdin_is_search_input: false,
				merged_out:            None,
				sigpipe,
				commands:              None,
				reported_error:        None,
				speech:                None,
				source_snapshot:       None,
				too_long_to_caller:    None,
				input_limit:           crate::held::DEFAULT_LIMIT,
				async_out,
				stdin_source:          None,
				#[cfg(all(unix, feature = "util.rm"))]
				test_hook: None,
			};
			(host, capture)
		}

		/// Replaces stdout on a test host, classifying and guarding it like
		/// the stream [`build_host`](super::build_host) installs. Tests that
		/// model a departed reader (`… | head`) hand in the write end of a
		/// pipe whose read end is already dropped.
		pub(crate) fn set_test_stdout(&mut self, file: OpenFile) {
			self.stdout_is_file = super::Destination::of(&file).regular_file;
			self.stdout_handle = output_handle(&file);
			self.stdout_metadata.take();
			let command_cancel = self.stdin.cancel.clone();
			if let Some(streams) = &mut self.async_out {
				streams.stdout = async_out_for(
					file.clone(),
					GuardedStream::Stdout,
					self.stdout_is_file,
					&self.sigpipe,
					&command_cancel,
				);
			}
			self.stdout = SigpipeGuard::wrap(file, GuardedStream::Stdout, &self.sigpipe, &command_cancel);
		}

		/// Replaces stdin on a test host with a native descriptor, classified
		/// like the one [`build_host`](super::build_host) installs.
		pub(crate) fn set_test_stdin(&mut self, file: OpenFile) {
			self.stdin.fd = super::pollable_fd(&file);
			self.stdin.file = file;
			self.stdin_source = None;
		}

		/// Replaces the filesystem for a provider-backed utility test.
		#[cfg(all(unix, feature = "util.rm"))]
		pub(crate) fn set_test_filesystem(&mut self, filesystem: omp_vfs::BlockingFs) {
			self.paths.filesystem = filesystem;
		}

		/// Runs `hook` once when this invocation reaches `path`.
		#[cfg(all(unix, feature = "util.rm"))]
		pub(crate) fn hook_at(&mut self, path: impl Into<PathBuf>, hook: impl FnOnce() + Send + Sync + 'static) {
			assert!(self.test_hook.is_none(), "a filesystem hook is already installed");
			self.test_hook = Some((path.into(), Box::new(hook)));
		}

		#[cfg(all(unix, feature = "util.rm"))]
		pub(crate) fn run_hook(&mut self, path: &std::path::Path) {
			if let Some((_, hook)) = self.test_hook.take_if(|(at, _)| at == path) {
				hook();
			}
		}

		/// Sets an exported variable on a test host.
		pub(crate) fn set_test_var(&mut self, key: &str, value: &str) {
			self.env.insert(key.to_string(), value.to_string());
		}

		/// Gives a test host the filesystem `fs` (a provider's, say), keeping
		/// its working directory.
		pub(crate) fn set_test_fs(&mut self, fs: &omp_vfs::Fs) {
			self.paths =
				ShellPaths::new(self.paths.cwd().to_path_buf(), fs, None, std::iter::empty::<(i32, OpenFile)>());
		}

		/// Requests cancellation on a test host.
		pub(crate) fn cancel_for_test(&self) {
			self.cancel.store(true, super::Ordering::Relaxed);
		}

		/// The cancellation flag of a test host, for a test that cancels
		/// from another thread while a utility runs.
		pub(crate) fn cancel_flag_for_test(&self) -> Arc<AtomicBool> {
			Arc::clone(&self.cancel)
		}
	}

	#[test]
	fn shell_commands_keep_refusal_reporting_opt_in() {
		for command in [
			super::ShellCommand::new(vec!["true".into()]),
			super::ShellCommand::line("true"),
		] {
			assert!(!command.too_long_is_error());
			assert!(!command.refusal_is_error());
		}
	}

	#[test]
	fn individual_command_waits_keep_replies_after_another_child_polls() {
		use super::{CommandStatus, RunningCommand};

		let (done, completed) = flume::unbounded();
		let (first_reply, first_response) = flume::bounded(1);
		let (second_reply, second_response) = flume::bounded(1);
		let mut first =
			vec![RunningCommand { response: first_response, id: 0, done: completed.clone(), waiting: None }];
		let mut second =
			vec![RunningCommand { response: second_response, id: 1, done: completed, waiting: None }];

		second_reply.send(Ok(CommandStatus::Signaled(15))).unwrap();
		done.send(1).unwrap();
		assert!(RunningCommand::try_wait_any(&mut first).is_none());
		assert!(matches!(
			RunningCommand::try_wait_any(&mut second),
			Some((0, Ok(CommandStatus::Signaled(15))))
		));
		assert!(second.is_empty());

		drop(first_reply);
		let (index, result) = RunningCommand::try_wait_any(&mut first).expect("the adapter dropped the reply");
		assert_eq!(index, 0);
		assert_eq!(result.unwrap_err().kind(), io::ErrorKind::Interrupted);
		assert!(first.is_empty());
	}

	/// `poll` never reports the null device readable on macOS and the BSDs, so
	/// a utility whose stdin is `/dev/null` (the bash tool wires it there)
	/// waited for cancellation before it saw EOF. Stdin from a pipe still polls.
	#[cfg(unix)]
	#[test]
	fn stdin_from_the_null_device_is_not_polled() {
		let null = openfile::null().unwrap();
		assert_eq!(super::pollable_fd(&null), None);
		let (reader, _writer) = std::io::pipe().unwrap();
		assert!(super::pollable_fd(&OpenFile::from(reader)).is_some());
	}

	/// The write end of a pipe that no process reads: every write fails with
	/// `EPIPE`. A child forked by another test may still hold the read end
	/// after this process drops it, so wait for all such copies to close.
	#[cfg(unix)]
	pub(crate) fn widowed_pipe() -> OpenFile {
		let (reader, writer) = std::io::pipe().expect("pipe");
		drop(reader);
		widow(OpenFile::from(writer), || std::thread::sleep(std::time::Duration::from_millis(1)))
	}

	/// Waits for every read end to close; a lingering reader fails the test
	/// after a minute rather than hanging it.
	#[cfg(unix)]
	fn widow(writer: OpenFile, mut while_read: impl FnMut()) -> OpenFile {
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
		while !writer.reader_gone() {
			assert!(std::time::Instant::now() < deadline, "a read end of the pipe is still open after 60 s");
			while_read();
		}
		writer
	}

	/// A forked child's read end keeps writes working until it exits.
	#[cfg(unix)]
	#[test]
	fn a_widowed_pipe_waits_for_a_child_that_holds_its_read_end() {
		/// The child holding the read end, killed and reaped however the test
		/// ends: a step that failed before the kill below left a `sleep 600`
		/// running for ten minutes.
		struct Holder(std::process::Child);
		impl Drop for Holder {
			fn drop(&mut self) {
				let _ = self.0.kill();
				let _ = self.0.wait();
			}
		}

		let (reader, writer) = std::io::pipe().unwrap();
		let mut holder = Holder(
			std::process::Command::new("sleep")
				.arg("600")
				.stdin(reader)
				.spawn()
				.unwrap(),
		);
		let mut writer = OpenFile::from(writer);
		writer.write_all(b"x").expect("the child's copy of the read end keeps the pipe read");
		let mut waits = 0;
		let mut writer = widow(writer, || {
			waits += 1;
			if waits == 1 {
				holder.0.kill().unwrap();
				holder.0.wait().unwrap();
			}
		});
		assert!(waits >= 1, "widow returned while the child held the read end");
		assert_eq!(writer.write(b"x").unwrap_err().kind(), io::ErrorKind::BrokenPipe);
	}

	#[cfg(windows)]
	#[test]
	fn resolves_msys_and_tmp_aliases_to_native_locations() {
		let (host, _) = Host::for_test("test", "", r"C:\workspace");

		assert_eq!(host.resolve("/c/Users/Adam/file.txt"), PathBuf::from(r"C:\Users\Adam\file.txt"));
		assert_eq!(host.resolve("/tmp/probe"), std::env::temp_dir().join("probe"));
	}

	/// Contract: the identity of the output file is decided on the handle that
	/// was opened, not on the path it was opened by.
	///
	/// GNU grep's guard against reading the file it writes is `SAME_INODE
	/// (st, out_stat)`, where `st` is what the opened input descriptor
	/// reports. A path replaced — or a symlink retargeted — between the check
	/// and the open must therefore not be able to hide that the handle that
	/// was opened is the output file, so the two checks have to disagree in
	/// exactly that case.
	#[tokio::test]
	async fn an_opened_handle_is_recognised_as_the_output_file_after_its_path_changes() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let stdout = std::fs::OpenOptions::new()
			.append(true)
			.open(&path)
			.expect("stdout file");
		let (mut host, _capture) = Host::for_test("grep", "", tree.path());
		host.set_test_stdout(OpenFile::File(Arc::new(stdout)));
		// A handle opened on the output file, while the path still names it.
		let opened = std::fs::File::open(&path).expect("open output file");
		let opened = omp_vfs::Metadata::from_file(&opened).expect("opened metadata");
		// A second file, written while the first still exists so the two have
		// distinct identities, then renamed over the first: the path now names
		// a different file, while the handle still names the output.
		let other = tree.path().join("other.txt");
		std::fs::write(&other, "other\n").unwrap();
		std::fs::rename(&other, &path).unwrap();
		assert!(!host.path_is_stdout(&path).await, "the path no longer names the output file");
		assert!(host.opened_is_stdout(&opened).await, "the handle still names the output file");
	}

	/// Parses `argv` and runs `U` against an in-memory host, mirroring what the
	/// registered builtin does: `argv[0]` is the command name, clap failures are
	/// reported the same way, and panics are contained.
	pub(crate) fn run_util<U: Utility>(
		argv: &[&str],
		stdin: &str,
		cwd: impl Into<PathBuf>,
	) -> (i32, Capture) {
		run_util_env::<U>(argv, stdin, cwd, &[])
	}

	/// [`run_util`] with `env` exported in the host environment, for a utility
	/// whose behaviour depends on a variable (the locale, `RSYNC_*`).
	pub(crate) fn run_util_env<U: Utility>(
		argv: &[&str],
		stdin: &str,
		cwd: impl Into<PathBuf>,
		env: &[(&str, &str)],
	) -> (i32, Capture) {
		let spec = Spec::of_sync::<U>();
		let (mut host, capture) = test_host(spec, stdin, cwd);
		for (key, value) in env {
			host.set_test_var(key, value);
		}
		let code = match parse_for_test::<U>(spec, argv, &mut host) {
			Ok(parsed) => run_checked::<U>(parsed, &mut host),
			Err(code) => code,
		};
		(code, capture)
	}

	/// [`run_util`] with the input limit `limit` in place of the default
	/// ([`Invocation::input_limit`]), so a test reaches it with a few bytes.
	pub(crate) fn run_util_limited<U: Utility>(
		argv: &[&str],
		stdin: &str,
		cwd: impl Into<PathBuf>,
		limit: usize,
	) -> (i32, Capture) {
		let spec = Spec::of_sync::<U>();
		let (mut host, capture) = test_host(spec, stdin, cwd);
		host.input_limit = limit;
		let code = match parse_for_test::<U>(spec, argv, &mut host) {
			Ok(parsed) => run_checked::<U>(parsed, &mut host),
			Err(code) => code,
		};
		(code, capture)
	}

	/// [`run_util`] on the filesystem `fs` (a provider, say) instead of the
	/// host's own. Only Unix tests use it.
	#[cfg(unix)]
	pub(crate) fn run_util_on<U: Utility>(
		fs: &omp_vfs::Fs,
		argv: &[&str],
		stdin: &str,
		cwd: impl Into<PathBuf>,
	) -> (i32, Capture) {
		let cwd = cwd.into();
		let spec = Spec::of_sync::<U>();
		let (mut host, capture) = test_host(spec, stdin, cwd.clone());
		host.paths = ShellPaths::new(cwd, fs, None, std::iter::empty());
		let code = match parse_for_test::<U>(spec, argv, &mut host) {
			Ok(parsed) => run_checked::<U>(parsed, &mut host),
			Err(code) => code,
		};
		(code, capture)
	}

	/// [`run_util`] for an [`AsyncUtility`]: the body is awaited in place and
	/// its output drained into the [`Capture`] before it returns.
	pub(crate) async fn run_async_util<U: AsyncUtility>(
		argv: &[&str],
		stdin: &str,
		cwd: impl Into<PathBuf>,
	) -> (i32, Capture) {
		let spec = Spec::of_async::<U>();
		let (mut host, capture) = test_host(spec, stdin, cwd);
		let code = match parse_for_test::<U>(spec, argv, &mut host) {
			Ok(parsed) => run_caught_async::<U>(parsed, &mut host).await,
			Err(code) => code,
		};
		assert_kept_within(U::NAME);
		let _ = host.drain_output(true).await;
		(code, capture)
	}

	/// [`run_caught`], and then [`assert_kept_within`].
	fn run_checked<U: Utility>(parsed: U, host: &mut Host) -> i32 {
		let code = run_caught::<U>(parsed, host);
		assert_kept_within(U::NAME);
		code
	}

	/// Fails the test whose run of `name` broke a bound the code keeps on
	/// what it holds ([`crate::held::keep_within`]), naming each bound and
	/// where it broke: the test, past the limit it set, reports the breach,
	/// not a panic in the code it ran.
	pub(crate) fn assert_kept_within(name: &str) {
		let breaches = crate::held::take_breaches();
		assert!(breaches.is_empty(), "{name} held past a bound it keeps: {breaches:#?}");
	}

	/// An in-memory host for a utility with `spec`.
	fn test_host(spec: Spec, stdin: &str, cwd: impl Into<PathBuf>) -> (Host, Capture) {
		if spec.async_io {
			Host::for_test_async(spec.name, stdin.as_bytes().to_vec(), cwd)
		} else if spec.owns_cancellation {
			Host::for_test_owning(spec.name, stdin.as_bytes().to_vec(), cwd)
		} else {
			Host::for_test(spec.name, stdin.as_bytes().to_vec(), cwd)
		}
	}

	/// Rewrites and parses `argv` as the adapter does; `Err` is the exit status
	/// of an invocation that ends before the body (usage error, `--help`).
	fn parse_for_test<P: clap::Parser>(spec: Spec, argv: &[&str], host: &mut Host) -> Result<P, i32> {
		let full: Vec<OsString> = std::iter::once(OsString::from(spec.name))
			.chain(argv.iter().map(OsString::from))
			.collect();
		let full = match (spec.rewrite_argv)(full) {
			Ok(full) => full,
			Err(message) => {
				let _ = writeln!(host.stderr, "{}: {message}", spec.name);
				return Err(i32::from(spec.usage_error));
			},
		};
		P::try_parse_from(&full).map_err(|err| {
			let rendered = err.to_string();
			if err.use_stderr() {
				let _ = write!(host.stderr, "{rendered}");
				i32::from(spec.usage_error)
			} else {
				let _ = write!(host.stdout, "{rendered}");
				0
			}
		})
	}

	/// Writes `small` holding `needle` and a sparse `big` twice the line limit
	/// of `grep` and `rg`, with no line terminator and no disk space used.
	#[cfg(all(unix, feature = "util.grep"))]
	pub(crate) fn tree_with_sparse_file() -> tempfile::TempDir {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("small"), "needle\n").unwrap();
		let big = std::fs::File::create(tree.path().join("big")).unwrap();
		big.set_len(2 * crate::grep::MAX_LINE_BYTES as u64).unwrap();
		tree
	}

	/// The pauses between the checks of a wait only polling can see: 1 ms
	/// at first, twice as long after each failed check, and at most 20 ms, so
	/// a long wait costs almost no CPU.
	#[cfg(any(
		all(feature = "util.rsync", any(unix, windows)),
		all(feature = "util.cat", target_os = "linux")
	))]
	pub(crate) struct Backoff(std::time::Duration);

	#[cfg(any(
		all(feature = "util.rsync", any(unix, windows)),
		all(feature = "util.cat", target_os = "linux")
	))]
	impl Backoff {
		pub(crate) const fn new() -> Self {
			Self(std::time::Duration::from_millis(1))
		}

		/// The pause before the next check; it doubles the one after, up to
		/// 20 ms.
		pub(crate) fn pause(&mut self) -> std::time::Duration {
			let pause = self.0;
			self.0 = (pause * 2).min(std::time::Duration::from_millis(20));
			pause
		}
	}

	/// Hooks keyed by path, each run once by a [`run_hook`] for its path, in
	/// the order registered ([`SwapTree::swap_at`] and [`hook_at`] register
	/// them).
	#[cfg(any(feature = "util.cp", feature = "util.find", feature = "util.grep", feature = "util.rg"))]
	type Hook = (PathBuf, Box<dyn FnOnce() + Send>);
	#[cfg(any(feature = "util.cp", feature = "util.find", feature = "util.grep", feature = "util.rg"))]
	static HOOKS: Mutex<Vec<Hook>> = Mutex::new(Vec::new());

	/// Runs `hook` at a later [`run_hook`] for `path`: the first one, or the
	/// one after those that run the hooks registered before it for `path`.
	#[cfg(all(unix, feature = "util.cp"))]
	pub(crate) fn hook_at(path: PathBuf, hook: impl FnOnce() + Send + 'static) {
		HOOKS.lock().push((path, Box::new(hook)));
	}

	/// Runs (once) the hook a test registered for `path`, if any: the seam
	/// where a test swaps an entry a walk listed before the utility reaches
	/// it, or a source cp is about to open.
	#[cfg(any(feature = "util.cp", feature = "util.find", feature = "util.grep", feature = "util.rg"))]
	pub(crate) fn run_hook(path: &std::path::Path) {
		let hook = {
			let mut hooks = HOOKS.lock();
			let found = hooks.iter().position(|(hooked, _)| hooked == path);
			found.map(|index| hooks.remove(index).1)
		};
		if let Some(hook) = hook {
			hook();
		}
	}

	/// Errors keyed by path, each returned once by a [`fault`] for its path
	/// ([`fault_at`] registers them).
	#[cfg(all(unix, feature = "util.cp"))]
	static FAULTS: Mutex<Vec<(PathBuf, i32)>> = Mutex::new(Vec::new());

	/// Makes the next [`fault`] for `path` fail with the OS error `errno`.
	#[cfg(all(unix, feature = "util.cp"))]
	pub(crate) fn fault_at(path: PathBuf, errno: i32) {
		FAULTS.lock().push((path, errno));
	}

	/// Fails (once) with the error a test registered for `path`, if any: the
	/// seam where a test makes a step of cp past the extended attributes fail.
	#[cfg(all(unix, feature = "util.cp"))]
	pub(crate) fn fault(path: &std::path::Path) -> std::io::Result<()> {
		let mut faults = FAULTS.lock();
		match faults.iter().position(|(faulted, _)| faulted == path) {
			Some(index) => Err(std::io::Error::from_raw_os_error(faults.remove(index).1)),
			None => Ok(()),
		}
	}

	/// A tree for the symlink-swap tests in a fresh canonical temporary
	/// directory `base`: `root/sub/decoy.txt` holding `inside`, and next to
	/// `root` the directory `outside/` with a `decoy.txt` holding `outside`.
	#[cfg(all(unix, any(feature = "util.find", feature = "util.grep", feature = "util.rg")))]
	pub(crate) struct SwapTree {
		_dir:        tempfile::TempDir,
		pub base:    PathBuf,
		/// The walk root.
		pub root:    PathBuf,
		/// The directory a swap replaces with a symlink to `outside`.
		pub sub:     PathBuf,
		pub outside: PathBuf,
		/// Where a swap moves `sub`.
		pub parked:  PathBuf,
		swapped:     Arc<AtomicBool>,
	}

	#[cfg(all(unix, any(feature = "util.find", feature = "util.grep", feature = "util.rg")))]
	impl SwapTree {
		pub(crate) fn new(inside: &str, outside: &str) -> Self {
			let dir = tempfile::tempdir().unwrap();
			let base = std::fs::canonicalize(dir.path()).unwrap();
			let (root, outside_dir) = (base.join("root"), base.join("outside"));
			let sub = root.join("sub");
			std::fs::create_dir_all(&sub).unwrap();
			std::fs::create_dir_all(&outside_dir).unwrap();
			std::fs::write(sub.join("decoy.txt"), inside).unwrap();
			std::fs::write(outside_dir.join("decoy.txt"), outside).unwrap();
			let parked = base.join("parked");
			Self { _dir: dir, base, root, sub, outside: outside_dir, parked, swapped: Arc::default() }
		}

		/// Moves `sub` to `parked` and puts a symlink to `outside` in its
		/// place at the first [`run_hook`] for `at`.
		pub(crate) fn swap_at(&self, at: PathBuf) {
			let (sub, outside, parked) = (self.sub.clone(), self.outside.clone(), self.parked.clone());
			let swapped = Arc::clone(&self.swapped);
			HOOKS.lock().push((
				at,
				Box::new(move || {
					std::fs::rename(&sub, parked).unwrap();
					std::os::unix::fs::symlink(outside, &sub).unwrap();
					swapped.store(true, std::sync::atomic::Ordering::SeqCst);
				}),
			));
		}

		/// Replaces `sub/decoy.txt` with a symlink to `outside/decoy.txt` at
		/// the first [`run_hook`] for `at`.
		#[cfg(feature = "util.grep")]
		pub(crate) fn swap_file_at(&self, at: PathBuf) {
			let (file, target) = (self.sub.join("decoy.txt"), self.outside.join("decoy.txt"));
			let swapped = Arc::clone(&self.swapped);
			HOOKS.lock().push((
				at,
				Box::new(move || {
					std::fs::remove_file(&file).unwrap();
					std::os::unix::fs::symlink(target, &file).unwrap();
					swapped.store(true, std::sync::atomic::Ordering::SeqCst);
				}),
			));
		}

		/// Whether the swap ran.
		pub(crate) fn swapped(&self) -> bool {
			self.swapped.load(std::sync::atomic::Ordering::SeqCst)
		}
	}

	/// Runs `script` in a real shell with every builtin registered, from `cwd`
	/// with `stdin` on fd 0, returning its status, stdout, and stderr.
	///
	/// Utilities that set [`Utility::RUNS_COMMANDS`] need this: an in-memory
	/// [`Host::for_test`] has no shell to run their commands in.
	pub(crate) async fn run_script(
		script: &str,
		stdin: &str,
		cwd: &std::path::Path,
	) -> (i32, String, String) {
		use std::io::Seek;

		use bstr::BString;
		use omp_shell::{
			session::{RunStdio, Session, SessionConfig},
			sys::StdFs,
		};

		let mut shell = Session::new(SessionConfig {
			env: std::env::vars_os()
				.filter(|(name, _)| !name.as_encoded_bytes().starts_with(b"PI_"))
				.map(|(name, value)| {
					(BString::from(name.as_encoded_bytes()), BString::from(value.as_encoded_bytes()))
				})
				.collect(),
			cwd: BString::from(cwd.as_os_str().as_encoded_bytes()),
			fs: Box::new(StdFs::default()),
			vfs: None,
			runtime: tokio::runtime::Handle::current(),
			extras: None,
			output_decoding: None,
			term_grace: omp_shell::host::TERM_GRACE,
		})
		.expect("test shell");

		let mut input = tempfile::tempfile().expect("stdin file");
		input.write_all(stdin.as_bytes()).expect("write stdin");
		input.rewind().expect("rewind stdin");
		let output = tempfile::tempfile().expect("stdout file");
		let error = tempfile::tempfile().expect("stderr file");
		let stdio = RunStdio {
			stdin: Some(input),
			stdout: Some(output.try_clone().expect("stdout")),
			stderr: Some(error.try_clone().expect("stderr")),
		};
		let result = shell
			.run(script, stdio, tokio_util::sync::CancellationToken::new())
			.await
			.expect("run test script");

		let read = |mut file: std::fs::File| {
			let mut text = String::new();
			file.rewind().expect("rewind capture");
			file.read_to_string(&mut text).expect("read capture");
			text
		};
		(result.status, read(output), read(error))
	}

	/// Runs the extra `argv` through [`run`](crate::extras::run) from `cwd`
	/// with `stdin` on fd 0 and the process environment plus `env`, returning
	/// its status, stdout, and stderr.
	///
	/// Utilities that set [`Utility::RUNS_COMMANDS`] need this: their
	/// commands are served by a [`TestRunner`].
	pub(crate) async fn run_extra(
		argv: &[&str],
		stdin: &str,
		cwd: &std::path::Path,
		env: &[(&str, &str)],
	) -> (i32, String, String) {
		let (code, stdout, stderr) = run_extra_bytes(argv, stdin.as_bytes(), cwd, env).await;
		(code, String::from_utf8_lossy_owned(stdout), String::from_utf8_lossy_owned(stderr))
	}

	/// [`run_extra`] with raw byte streams: `stdin` in, stdout and stderr out
	/// unconverted.
	pub(crate) async fn run_extra_bytes(
		argv: &[&str],
		stdin: &[u8],
		cwd: &std::path::Path,
		env: &[(&str, &str)],
	) -> (i32, Vec<u8>, Vec<u8>) {
		run_extra_cancellable(argv, stdin, cwd, env, None).await
	}

	/// [`run_extra_bytes`] that `cancel` cancels, as the shell cancels a
	/// command it kills.
	pub(crate) async fn run_extra_cancellable(
		argv: &[&str],
		stdin: &[u8],
		cwd: &std::path::Path,
		env: &[(&str, &str)],
		cancel: Option<CancellationToken>,
	) -> (i32, Vec<u8>, Vec<u8>) {
		run_extra_cancellable_with(argv, stdin, cwd, env, cancel, |vars, cwd, stdout, stderr| {
			Box::new(TestRunner::new(vars, cwd, stdout, stderr))
		})
		.await
	}

	/// [`run_extra`] with commands served by the supplied runner.
	pub(crate) async fn run_extra_with(
		argv: &[&str],
		stdin: &str,
		cwd: &std::path::Path,
		env: &[(&str, &str)],
		runner: impl FnOnce(HashMap<String, String>, PathBuf, std::fs::File, std::fs::File)
			-> Box<dyn super::CommandRunner>,
	) -> (i32, String, String) {
		let (code, stdout, stderr) =
			run_extra_cancellable_with(argv, stdin.as_bytes(), cwd, env, None, runner).await;
		(code, String::from_utf8_lossy_owned(stdout), String::from_utf8_lossy_owned(stderr))
	}

	async fn run_extra_cancellable_with(
		argv: &[&str],
		stdin: &[u8],
		cwd: &std::path::Path,
		env: &[(&str, &str)],
		cancel: Option<CancellationToken>,
		runner: impl FnOnce(HashMap<String, String>, PathBuf, std::fs::File, std::fs::File)
			-> Box<dyn super::CommandRunner>,
	) -> (i32, Vec<u8>, Vec<u8>) {
		use std::io::Seek;

		let mut input = tempfile::tempfile().expect("stdin file");
		input.write_all(stdin).expect("write stdin");
		input.rewind().expect("rewind stdin");
		let output = tempfile::tempfile().expect("stdout file");
		let error = tempfile::tempfile().expect("stderr file");
		let mut vars: HashMap<String, String> = std::env::vars().collect();
		vars.extend(env.iter().map(|(name, value)| ((*name).to_string(), (*value).to_string())));
		let runner = runner(
			vars.clone(),
			cwd.to_path_buf(),
			output.try_clone().expect("stdout"),
			error.try_clone().expect("stderr"),
		);
		let mut invocation = crate::extras::Invocation::new(
			argv.iter().map(OsString::from).collect(),
			cwd.to_path_buf(),
			omp_vfs::Fs::native(),
		);
		invocation.env = vars;
		invocation.stdio = [
			crate::extras::Fd::File(input),
			crate::extras::Fd::File(output.try_clone().expect("stdout")),
			crate::extras::Fd::File(error.try_clone().expect("stderr")),
		];
		invocation.commands = Some(runner);
		invocation.cancel = cancel;
		let code = crate::extras::run(invocation).await;
		assert_kept_within(argv.first().copied().unwrap_or_default());

		let read = |mut file: std::fs::File| {
			let mut bytes = Vec::new();
			file.rewind().expect("rewind capture");
			file.read_to_end(&mut bytes).expect("read capture");
			bytes
		};
		(code, read(output), read(error))
	}

	/// A `sh -c` script that prints an `@ N` line for its N arguments, then
	/// each of them on a line of its own.
	#[cfg(target_os = "linux")]
	pub(crate) const SHOW_ARGS: &str = "echo \"@ $#\"; printf '%s\\n' \"$@\"";

	/// The arguments of each line [`SHOW_ARGS`] ran, in order.
	#[cfg(target_os = "linux")]
	pub(crate) fn lines_run(stdout: &str) -> Vec<Vec<&str>> {
		let mut lines: Vec<(usize, Vec<&str>)> = Vec::new();
		for row in stdout.lines() {
			match row.strip_prefix("@ ") {
				Some(count) => lines.push((count.parse().unwrap(), Vec::new())),
				None => lines.last_mut().expect("an argument before any line").1.push(row),
			}
		}
		for (count, args) in &lines {
			assert_eq!(*count, args.len(), "a line printed its arguments whole");
		}
		lines.into_iter().map(|(_, args)| args).collect()
	}

	/// How the running kernel answers an `execve` of `argv` with exactly the
	/// environment `env` from `cwd`, as [`TestRunner`] starts a command:
	/// `Some(errno)` when it refuses the line as too long (`E2BIG`, or
	/// `ENAMETOOLONG` or `ENOMEM` as GKE's gVisor says it: `ENOMEM` only for
	/// argument strings past [`super::GVISOR_EXEC_ARGS_MAX`]), `None` when the
	/// program starts (it runs to its end, its output discarded). Panics on
	/// any other failure.
	///
	/// The kernels count different things (measured on Linux 6.12 and on GKE's
	/// gVisor at stack rlimits of 8 MiB, 128 MiB and none). Linux (fs/exec.c,
	/// `bprm_stack_limits` and `do_execveat_common`) refuses with `E2BIG` once
	/// the program's path, every argument and environment string with its
	/// NUL, and a pointer for each argument and environment entry pass a
	/// quarter of the stack rlimit (at least 128 KiB, at most 6 MiB), or once
	/// one string passes 128 KiB. gVisor (pkg/sentry/syscalls/linux/
	/// sys_thread.go, `ExecMaxTotalSize`) counts no pointers, does not count
	/// the path apart from `argv[0]`, and counts the environment on its own:
	/// it refuses once the argument strings with their NULs pass 2 MiB, or the
	/// environment's do, whatever the stack rlimit. GKE's gVisor allows one
	/// string up to 512 KiB and says `ENAMETOOLONG`, or `ENOMEM` when the
	/// strings end exactly on 2 MiB with more to come (google/gvisor@bd278996
	/// makes both `E2BIG`). xargs and find size their lines by glibc's
	/// `sysconf(_SC_ARG_MAX)`, a quarter of the stack rlimit (6 MiB at most),
	/// counting the strings, the pointers and the environment, less 2,048
	/// bytes.
	#[cfg(target_os = "linux")]
	pub(crate) fn exec_refusal(argv: &[&str], env: &HashMap<String, String>, cwd: &std::path::Path) -> Option<i32> {
		let spawned = std::process::Command::new(argv[0])
			.args(&argv[1..])
			.current_dir(cwd)
			.env_clear()
			.envs(env)
			.stdin(std::process::Stdio::null())
			.stdout(std::process::Stdio::null())
			.stderr(std::process::Stdio::null())
			.spawn();
		match spawned {
			Ok(mut child) => {
				child.wait().expect("wait for the probe");
				None
			},
			Err(error) => match error.raw_os_error() {
				Some(errno @ (libc::E2BIG | libc::ENAMETOOLONG)) => Some(errno),
				Some(libc::ENOMEM) if super::line_bytes(argv) > super::GVISOR_EXEC_ARGS_MAX => Some(libc::ENOMEM),
				_ => panic!("exec of a {}-word line failed otherwise: {error}", argv.len()),
			},
		}
	}

	/// The kernel and the limits this process execs under, for a test to say
	/// which rule it saw: the kernel's release, the stack rlimit, and
	/// `sysconf(_SC_ARG_MAX)`.
	#[cfg(target_os = "linux")]
	pub(crate) fn exec_limits() -> String {
		let release = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default();
		let mut stack = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
		// SAFETY: getrlimit writes into the struct it is given.
		unsafe { libc::getrlimit(libc::RLIMIT_STACK, &mut stack) };
		// SAFETY: sysconf has no preconditions.
		let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) };
		format!(
			"kernel {}, stack rlimit {} (hard {}), sysconf(_SC_ARG_MAX) {arg_max}",
			release.trim(),
			stack.rlim_cur,
			stack.rlim_max
		)
	}

	/// The first executable `name` on this process's `PATH`, as an absolute path.
	///
	/// A test's external program, wherever the machine keeps it (`/usr/bin` on
	/// Debian, `/run/current-system/sw/bin` on NixOS).
	#[cfg(unix)]
	pub(crate) fn on_path(name: &str) -> String {
		use std::os::unix::fs::PermissionsExt as _;

		let path = std::env::var_os("PATH").unwrap_or_default();
		std::env::split_paths(&path)
			.map(|dir| dir.join(name))
			.find(|file| {
				file.is_absolute()
					&& std::fs::metadata(file)
						.is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
			})
			.unwrap_or_else(|| panic!("no executable {name} on PATH"))
			.display()
			.to_string()
	}

	/// What a [`Refusing`] runner was asked to run: how many arguments past
	/// its `fixed` words each line had, and the arguments of the lines it
	/// "ran".
	#[cfg(unix)]
	#[derive(Default)]
	pub(crate) struct Refused {
		pub(crate) tried: Vec<usize>,
		pub(crate) ran:   Vec<String>,
		/// The argument counts of the lines asked for after the reply to the
		/// first refusal of a single argument went out: once the utility
		/// reads that reply, nothing more may start.
		pub(crate) after_lone_refusal: Vec<usize>,
		lone_refusal_answered: bool,
	}

	/// A reply of a [`Refusing`] runner.
	#[cfg(unix)]
	type Reply = io::Result<super::CommandStatus>;

	/// A [`CommandRunner`](super::CommandRunner) standing in for a system
	/// that refuses, with the error `errno`, every command line with more
	/// than `most` arguments after its first `fixed` words, and runs every
	/// other line as a command that succeeds without doing anything. A
	/// refusal reaches the utility as the shell's does: as the error when the
	/// command asked to hear of it ([`ShellCommand::too_long_as_error`] for a
	/// line too long by [`command_line_too_long`](super::command_line_too_long),
	/// [`ShellCommand::refusal_as_error`] for any), else as status 126 (the
	/// shell's diagnostic, not written here).
	#[cfg(unix)]
	pub(crate) struct Refusing {
		fixed:      usize,
		most:       usize,
		errno:      i32,
		seen:       Arc<Mutex<Refused>>,
		/// Replies are held back until this many lines were asked for.
		hold_until: usize,
		/// The held replies, in the order their lines were asked for, each
		/// with whether it refuses a single argument.
		held:       Vec<(flume::Sender<Reply>, Reply, bool)>,
		/// Disconnects once the last held reply so far has gone out: the
		/// next one waits for it.
		delivered:  Option<flume::Receiver<()>>,
	}

	#[cfg(unix)]
	impl Refusing {
		/// The runner, and what it records.
		pub(crate) fn new(fixed: usize, most: usize, errno: i32) -> (Self, Arc<Mutex<Refused>>) {
			let seen = Arc::new(Mutex::new(Refused::default()));
			let runner = Self {
				fixed,
				most,
				errno,
				seen: Arc::clone(&seen),
				hold_until: 0,
				held: Vec::new(),
				delivered: None,
			};
			(runner, seen)
		}

		/// Answers none of the first `count` lines until the last of them is
		/// asked for, then all at once, in the order they were asked for: the
		/// utility finds them all ended together, as when many commands in
		/// flight finish in one burst.
		pub(crate) fn holding_replies_until(mut self, count: usize) -> Self {
			self.hold_until = count;
			self
		}
	}

	#[cfg(unix)]
	impl super::CommandRunner for Refusing {
		fn start(&mut self, command: super::ShellCommand) -> futures::future::BoxFuture<'static, Reply> {
			let args = &command.args()[self.fixed..];
			let mut seen = self.seen.lock();
			if seen.lone_refusal_answered {
				seen.after_lone_refusal.push(args.len());
			}
			seen.tried.push(args.len());
			let refused = args.len() > self.most;
			let outcome = if refused {
				let error = io::Error::from_raw_os_error(self.errno);
				let cwd = command.dir().map_or_else(
					|| std::env::current_dir().unwrap_or_default(),
					std::path::Path::to_path_buf,
				);
				let program = std::path::Path::new(&command.args()[0]);
				let line = super::line_bytes(command.args());
				let too_long = super::command_line_too_long(&error, program, line, &cwd);
				if command.refusal_is_error() || (command.too_long_is_error() && too_long) {
					Err(error)
				} else {
					Ok(super::CommandStatus::Exited(126))
				}
			} else {
				seen.ran.extend(args.iter().map(|arg| arg.to_string_lossy().into_owned()));
				Ok(super::CommandStatus::Exited(0))
			};
			let lone = outcome.is_err() && args.len() == 1;
			let asked = seen.tried.len();
			if asked > self.hold_until {
				seen.lone_refusal_answered |= lone;
				return Box::pin(std::future::ready(outcome));
			}
			// A held line, or the last of them: each reply waits for the one
			// before to go out (the utility's adapter sends a reply in the
			// poll that completes it).
			let (reply, replied) = flume::bounded(1);
			let (done, delivered) = flume::bounded::<()>(0);
			let before = self.delivered.replace(delivered);
			self.held.push((reply, outcome, lone));
			if asked == self.hold_until {
				for (reply, outcome, lone) in self.held.drain(..) {
					seen.lone_refusal_answered |= lone;
					let _ = reply.send(outcome);
				}
			}
			drop(seen);
			Box::pin(async move {
				if let Some(before) = before {
					let _ = before.recv_async().await;
				}
				let outcome = replied.recv_async().await.unwrap_or_else(|_| Err(io::ErrorKind::Interrupted.into()));
				drop(done);
				outcome
			})
		}
	}

	/// Runs the process builtin `P` with `argv` (`argv[0]` naming it), the
	/// null device on stdin, and `cancel`, returning its status, stdout, and
	/// stderr.
	pub(crate) async fn run_proc<P: super::Process>(
		argv: &[&str],
		cancel: Option<tokio_util::sync::CancellationToken>,
	) -> (i32, String, String) {
		use std::io::Seek;

		let output = tempfile::tempfile().expect("stdout file");
		let error = tempfile::tempfile().expect("stderr file");
		let mut invocation = crate::extras::Invocation::new(
			argv.iter().map(OsString::from).collect(),
			std::env::current_dir().expect("current dir"),
			omp_vfs::Fs::native(),
		);
		let null = std::fs::File::open(if cfg!(windows) { "NUL" } else { "/dev/null" }).expect("null device");
		invocation.stdio = [
			crate::extras::Fd::File(null),
			crate::extras::Fd::File(output.try_clone().expect("stdout")),
			crate::extras::Fd::File(error.try_clone().expect("stderr")),
		];
		invocation.cancel = cancel;
		let code = super::run_process::<P>(invocation).await;
		let read = |mut file: std::fs::File| {
			let mut text = String::new();
			file.rewind().expect("rewind capture");
			file.read_to_string(&mut text).expect("read capture");
			text
		};
		(code, read(output), read(error))
	}

	/// Spawns `sleep <seconds>` and returns it once its exec has finished.
	/// `spawn` returns while the child's exec is still under way: for a
	/// moment `/proc/<pid>/comm` and `/proc/<pid>/cmdline` show this test
	/// process, then the cmdline is empty, until the kernel sets the child's,
	/// so a name or `-f` pattern selector misses it. The kernel sets the name
	/// before the command line, so waiting for `sleep <seconds>` there covers
	/// both. Fails the test, the child killed and reaped, when it shows no such
	/// command line within 10 s.
	#[cfg(unix)]
	pub(crate) fn sleeper(seconds: &str) -> std::process::Child {
		#[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
		let mut child = std::process::Command::new("sleep").arg(seconds).spawn().expect("spawn sleep");
		#[cfg(target_os = "linux")]
		{
			let pid = child.id();
			let path = format!("/proc/{pid}/cmdline");
			let expected = format!("sleep\0{seconds}\0");
			let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
			loop {
				let read = std::fs::read(&path);
				if read.as_ref().is_ok_and(|bytes| bytes.as_slice() == expected.as_bytes()) {
					break;
				}
				if std::time::Instant::now() >= deadline {
					let shown = read.map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
					let killed = child.kill();
					let reaped = child.wait();
					panic!(
						"sleep pid {pid} shows no command line {expected:?} within 10 s; last read: {shown:?}; killed: {killed:?}; reaped: {reaped:?}"
					);
				}
				std::thread::sleep(std::time::Duration::from_millis(1));
			}
		}
		child
	}

	/// This thread's file system user ID switched to `nobody`'s (65534) while
	/// the guard lives, or `None`, with the reason on stderr, where the thread
	/// cannot switch it: in a process that is not root, or where the switch
	/// does not take (a root without `CAP_SETUID`, or a user namespace that
	/// does not map 65534). `setfsuid` changes the calling thread only, and
	/// leaving 0 also clears `CAP_FOWNER`, `CAP_DAC_OVERRIDE` and the other
	/// file capabilities from the thread's effective set, so the thread meets
	/// the checks a user who owns nothing meets. Dropping the guard, during a
	/// failed assertion's unwinding too, gives the thread its previous ID and
	/// those capabilities back. It is not `Send`: only the thread that took it
	/// may put it back.
	///
	/// Linux only: `setfsuid` is Linux's.
	#[cfg(target_os = "linux")]
	pub(crate) struct AsNobody {
		previous: libc::uid_t,
		_thread:  std::marker::PhantomData<*const ()>,
	}

	#[cfg(target_os = "linux")]
	impl AsNobody {
		pub(crate) fn new() -> Option<Self> {
			// SAFETY: `geteuid` only reads this process's effective user ID.
			if unsafe { libc::geteuid() } != 0 {
				eprintln!("skipped: not root, so this thread cannot take another file system user ID");
				return None;
			}
			// SAFETY: `setfsuid` changes this thread's file system user ID only.
			let previous = unsafe { libc::setfsuid(65_534) } as libc::uid_t;
			// `setfsuid` reports no failure, but a second call returns the ID
			// in force, which shows whether the first one took.
			// SAFETY: as above.
			let current = unsafe { libc::setfsuid(65_534) };
			if current != 65_534 {
				// SAFETY: as above.
				unsafe { libc::setfsuid(previous) };
				eprintln!("skipped: setfsuid(65534) did not take, so this thread keeps file system user ID {current}");
				return None;
			}
			Some(Self { previous, _thread: std::marker::PhantomData })
		}
	}

	#[cfg(target_os = "linux")]
	impl Drop for AsNobody {
		fn drop(&mut self) {
			// SAFETY: as in `new`, on the thread that took the guard.
			unsafe { libc::setfsuid(self.previous) };
		}
	}

	/// The [`CommandRunner`](super::CommandRunner) of [`run_extra`]: runs a
	/// command as an extra when one has its name, else as one of the shell
	/// builtins `echo`, `true`, `false`, `pwd`, and `cd`, else as a program
	/// found on its `PATH`, writing to the invoking utility's stdout and
	/// stderr; a command line runs as `sh -c <source>`. Environment changes
	/// apply to that command only. A command given
	/// [`signals`](super::ShellCommand::signals) leads a process group that
	/// gets each one (an extra is cancelled by any), and `KILL` once
	/// [`TestRunner::ending_with`]'s token fires: the shell's cancel of a
	/// utility ends its commands too.
	pub(crate) struct TestRunner {
		env:    HashMap<String, String>,
		cwd:    PathBuf,
		stdout: std::fs::File,
		stderr: std::fs::File,
		/// Ends the commands that take signals.
		cancel: Option<tokio_util::sync::CancellationToken>,
	}

	impl TestRunner {
		/// A runner for commands with the base environment `env`, run in
		/// `cwd`, writing to `stdout` and `stderr`.
		pub(crate) fn new(
			env: HashMap<String, String>,
			cwd: PathBuf,
			stdout: std::fs::File,
			stderr: std::fs::File,
		) -> Self {
			Self { env, cwd, stdout, stderr, cancel: None }
		}

		/// Kills the commands that take signals once `cancel` fires: pass the
		/// invocation's own token.
		pub(crate) fn ending_with(mut self, cancel: tokio_util::sync::CancellationToken) -> Self {
			self.cancel = Some(cancel);
			self
		}

		fn dup(&self) -> io::Result<Self> {
			Ok(Self {
				env:    self.env.clone(),
				cwd:    self.cwd.clone(),
				stdout: self.stdout.try_clone()?,
				stderr: self.stderr.try_clone()?,
				cancel: self.cancel.clone(),
			})
		}
	}

	impl super::CommandRunner for TestRunner {
		fn start(
			&mut self,
			mut command: super::ShellCommand,
		) -> futures::future::BoxFuture<'static, io::Result<super::CommandStatus>> {
			use super::{CommandStatus, EnvChange, Fd};

			let prepared = (|| {
				let mut runner = self.dup()?;
				for change in command.env_changes() {
					match change {
						EnvChange::Clear => runner.env.clear(),
						EnvChange::Remove(name) => remove_var(&mut runner.env, &name.to_string_lossy()),
						EnvChange::Set(name, value) => {
							set_var(&mut runner.env, &name.to_string_lossy(), &value.to_string_lossy());
						},
					}
				}
				// Like the shell's `cd`, the working directory is logical:
				// `-execdir` hands over `<root>/./sub`, and `pwd` says `<root>/sub`.
				if let Some(dir) = command.dir() {
					runner.cwd = omp_vfs::normalize_lexically(&runner.cwd.join(dir));
				}
				let stdin = match command.take_stdin() {
					Some(stdin) => stdin,
					None => match openfile::null()? {
						OpenFile::File(file) => crate::extras::Fd::File(
							Arc::try_unwrap(file).map_err(|_| io::Error::other("shared null device"))?,
						),
						_ => crate::extras::Fd::Closed,
					},
				};
				match command.take_stdout() {
					Some(Fd::File(file)) => runner.stdout = file,
					Some(Fd::Closed) => match openfile::null()? {
						OpenFile::File(file) => {
							runner.stdout = Arc::try_unwrap(file).map_err(|_| io::Error::other("shared null device"))?;
						},
						_ => return Err(io::Error::other("null device without a native descriptor")),
					},
					Some(Fd::Vfs(_)) | None => {},
				}
				match command.take_stderr() {
					Some(Fd::File(file)) => runner.stderr = file,
					Some(Fd::Closed) => match openfile::null()? {
						OpenFile::File(file) => {
							runner.stderr = Arc::try_unwrap(file).map_err(|_| io::Error::other("shared null device"))?;
						},
						_ => return Err(io::Error::other("null device without a native descriptor")),
					},
					Some(Fd::Vfs(_)) | None => {},
				}
				Ok::<_, io::Error>((runner, stdin))
			})();
			// Outside the engine, a command line runs as `sh -c <source>`.
			let mut argv: Vec<OsString> = match command.source() {
				Some(source) => vec![
					OsString::from("sh"),
					OsString::from("-c"),
					source.to_os_string(),
				],
				None => command.args().to_vec(),
			};
			let name = argv.first().map(|arg| arg.to_string_lossy().into_owned()).unwrap_or_default();
			let argv0 = command.presented_argv0().map(|argv0| argv0.to_os_string());
			let signals = command.take_signals();
			Box::pin(async move {
				let (runner, stdin) = prepared?;
				let grouped = signals.is_some();
				let ending = runner.cancel.clone().filter(|_| grouped);
				let mut signals = Signals { sent: signals, ending };
				if crate::extras::kind(&name).is_some() {
					if let (Some(argv0), Some(first)) = (argv0, argv.first_mut()) {
						*first = argv0;
					}
					let mut invocation =
						crate::extras::Invocation::new(argv, runner.cwd.clone(), omp_vfs::Fs::native());
					invocation.name = name;
					invocation.env = runner.env.clone();
					invocation.stdio = [
						stdin,
						crate::extras::Fd::File(runner.stdout.try_clone()?),
						crate::extras::Fd::File(runner.stderr.try_clone()?),
					];
					invocation.commands = Some(Box::new(runner));
					let cancel = tokio_util::sync::CancellationToken::new();
					invocation.cancel = Some(cancel.clone());
					let run = crate::extras::run(invocation);
					tokio::pin!(run);
					let code = loop {
						tokio::select! {
							code = &mut run => break code,
							_ = signals.next() => cancel.cancel(),
						}
					};
					return Ok(CommandStatus::Exited((code & 0xff) as u8));
				}
				if let Some(status) = builtin(&runner, &argv)? {
					return Ok(CommandStatus::Exited(status));
				}
				let program = locate(&runner, &name)?;
				let mut child = std::process::Command::new(program);
				child
					.args(&argv[1..])
					.current_dir(&runner.cwd)
					.env_clear()
					.envs(&runner.env)
					.stdin(match stdin {
						crate::extras::Fd::File(file) => std::process::Stdio::from(file),
						_ => std::process::Stdio::null(),
					})
					.stdout(runner.stdout.try_clone()?)
					.stderr(runner.stderr.try_clone()?);
				#[cfg(unix)]
				if let Some(argv0) = argv0 {
					std::os::unix::process::CommandExt::arg0(&mut child, argv0);
				}
				#[cfg(unix)]
				if grouped {
					std::os::unix::process::CommandExt::process_group(&mut child, 0);
				}
				crate::oom::prepare(&mut child);
				let mut child = child.spawn()?;
				let pid = child.id();
				let wait = tokio::task::spawn_blocking(move || child.wait());
				tokio::pin!(wait);
				let status = loop {
					tokio::select! {
						status = &mut wait => break status.map_err(io::Error::other)??,
						signal = signals.next() => deliver(pid, signal),
					}
				};
				Ok(CommandStatus::from(status))
			})
		}
	}

	/// The signals of one command of a [`TestRunner`].
	struct Signals {
		/// What the utility sends.
		sent:   Option<flume::Receiver<i32>>,
		/// Fires when the utility is cancelled.
		ending: Option<tokio_util::sync::CancellationToken>,
	}

	impl Signals {
		/// The next signal for the command: what the utility sends, and `KILL`
		/// once when the utility is cancelled; never without either.
		async fn next(&mut self) -> i32 {
			const KILL: i32 = 9;
			loop {
				let sent = async {
					match &self.sent {
						Some(sent) => sent.recv_async().await.ok(),
						None => std::future::pending().await,
					}
				};
				let ending = async {
					match &self.ending {
						Some(ending) => ending.cancelled().await,
						None => std::future::pending().await,
					}
				};
				tokio::select! {
					signal = sent => match signal {
						Some(signal) => return signal,
						// The utility sends no more.
						None => self.sent = None,
					},
					() = ending => {
						self.ending = None;
						return KILL;
					},
				}
			}
		}
	}

	/// Sends `signal` to the process group `pid` leads.
	fn deliver(pid: u32, signal: i32) {
		#[cfg(unix)]
		if let Ok(pid) = i32::try_from(pid) {
			// SAFETY: plain syscall without pointer arguments.
			unsafe { libc::kill(-pid, signal) };
		}
		#[cfg(not(unix))]
		let _ = (pid, signal);
	}

	/// Runs the shell builtins a test command line may name; `None` for any
	/// other name.
	fn builtin(runner: &TestRunner, argv: &[OsString]) -> io::Result<Option<u8>> {
		let mut stdout = &runner.stdout;
		let mut stderr = &runner.stderr;
		let joined = || argv[1..].iter().map(|arg| arg.to_string_lossy()).collect::<Vec<_>>().join(" ");
		Ok(Some(match argv.first().map(|arg| arg.to_string_lossy()).as_deref() {
			Some("echo") => {
				writeln!(stdout, "{}", joined())?;
				0
			},
			Some("true") => 0,
			Some("false") => 1,
			Some("pwd") => {
				writeln!(stdout, "{}", runner.cwd.display())?;
				0
			},
			Some("cd") => {
				let dir = argv.get(1).map_or_else(|| PathBuf::from("/"), |dir| runner.cwd.join(dir));
				if dir.is_dir() {
					0
				} else {
					writeln!(stderr, "cd: {}: No such file or directory", joined())?;
					1
				}
			},
			_ => return Ok(None),
		}))
	}

	/// The file names a search tries for the program `name`: `name` itself,
	/// or on Windows, for a name without an extension, `name` with each
	/// `PATHEXT` extension in turn.
	fn file_names(runner: &TestRunner, name: &str) -> Vec<String> {
		if cfg!(windows) && std::path::Path::new(name).extension().is_none() {
			// An unset list, or one that names no extension, tries the default
			// ones, as the shell's own search does (`Pathext::parse`); an entry
			// without its leading dot (`EXE`) gets one.
			let extensions = var(&runner.env, "PATHEXT")
				.filter(|list| list.split(';').any(|ext| !ext.trim().is_empty()))
				.unwrap_or(".COM;.EXE;.BAT;.CMD");
			return extensions
				.split(';')
				.map(str::trim)
				.filter(|ext| !ext.is_empty())
				.map(|ext| {
					if ext.starts_with('.') {
						format!("{name}{ext}")
					} else {
						format!("{name}.{ext}")
					}
				})
				.collect();
		}
		vec![name.to_owned()]
	}

	/// Whether `a` and `b` name one variable. Windows matches variable names
	/// without case, as its environment block does (each character compared
	/// as its simple uppercase), and its `PATH` is often spelled `Path`; unix
	/// matches them exactly.
	fn same_name(a: &str, b: &str) -> bool {
		if !cfg!(windows) {
			return a == b;
		}
		let simple_upper = |c: char| {
			let mut mapped = c.to_uppercase();
			match (mapped.next(), mapped.next()) {
				(Some(u), None) => u,
				_ => c,
			}
		};
		a.chars().map(simple_upper).eq(b.chars().map(simple_upper))
	}

	/// The variable `name` of the environment `env`.
	fn var<'a>(env: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
		env.iter().find(|(key, _)| same_name(key, name)).map(|(_, value)| value.as_str())
	}

	/// Sets `name` to `value` in `env`. A variable that is the same name
	/// spelled otherwise is replaced and keeps its spelling, so the child
	/// gets one entry and the new value (two spellings of one Windows name
	/// leave which one the child sees to the map's order).
	fn set_var(env: &mut HashMap<String, String>, name: &str, value: &str) {
		let spelling = env.keys().find(|key| same_name(key, name)).cloned().unwrap_or_else(|| name.to_owned());
		env.retain(|key, _| !same_name(key, name));
		env.insert(spelling, value.to_owned());
	}

	/// Removes the variable `name` from `env`, in whatever spelling it has.
	fn remove_var(env: &mut HashMap<String, String>, name: &str) {
		env.retain(|key, _| !same_name(key, name));
	}

	/// An empty `PATHEXT`, or one of only `;`, tries the default extensions,
	/// as the shell's own search does: a list of none found no program
	/// without an extension. An entry without its dot (`EXE`) gets one, as
	/// there. Control: a list names its own extensions.
	#[cfg(windows)]
	#[test]
	fn an_empty_pathext_tries_the_default_extensions() {
		let runner = |pathext: &str| {
			TestRunner::new(
				HashMap::from([("pAtHeXt".to_owned(), pathext.to_owned())]),
				std::env::temp_dir(),
				tempfile::tempfile().expect("stdout"),
				tempfile::tempfile().expect("stderr"),
			)
		};
		let defaults: Vec<String> =
			[".COM", ".EXE", ".BAT", ".CMD"].iter().map(|ext| format!("p{ext}")).collect();
		assert_eq!(file_names(&runner(""), "p"), defaults);
		assert_eq!(file_names(&runner(";"), "p"), defaults);
		assert_eq!(file_names(&runner(".EXE"), "p"), vec!["p.EXE".to_owned()]);
		assert_eq!(file_names(&runner("EXE"), "p"), vec!["p.EXE".to_owned()]);
	}

	/// A command's changes to `PATH` reach the inherited variable however
	/// Windows spells it (`Path`): after removing or replacing it the fixture
	/// on the old directory is not found. Each round builds a new map, whose
	/// order is random, so a replacement that left both spellings would find
	/// the fixture in about half the rounds.
	#[cfg(windows)]
	#[tokio::test]
	async fn windows_runner_path_changes_match_the_name_without_case() {
		use super::{CommandRunner as _, CommandStatus, ShellCommand};
		let temp = tempfile::tempdir().expect("runner fixture");
		let (bin, empty) = (temp.path().join("bin"), temp.path().join("empty"));
		std::fs::create_dir(&bin).expect("fixture PATH directory");
		std::fs::create_dir(&empty).expect("empty PATH directory");
		let root = std::env::var("SystemRoot").expect("the runner's Windows system root");
		let cmd = PathBuf::from(&root).join("System32").join("cmd.exe");
		std::fs::copy(cmd, bin.join("path-fixture.exe")).expect("an executable on the fixture PATH");
		let command = || ShellCommand::new(["path-fixture", "/d", "/c", "exit", "0"].map(OsString::from).to_vec());
		for round in 0..32 {
			let mut runner = TestRunner::new(
				HashMap::from([
					("Path".to_owned(), bin.to_str().unwrap().to_owned()),
					("pAtHeXt".to_owned(), ".EXE".to_owned()),
					("SystemRoot".to_owned(), root.clone()),
				]),
				temp.path().to_owned(),
				tempfile::tempfile().unwrap(),
				tempfile::tempfile().unwrap(),
			);
			let control = runner.start(command()).await;
			assert!(matches!(control, Ok(CommandStatus::Exited(0))), "round {round}: control {control:?}");
			for (what, changed) in [
				("removing PATH", command().env_remove("PATH")),
				("removing path", command().env_remove("path")),
				("setting PATH", command().env("PATH", empty.to_str().unwrap())),
			] {
				let found = runner.start(changed).await;
				assert!(
					found.as_ref().is_err_and(|error| error.kind() == io::ErrorKind::NotFound),
					"round {round}: after {what} the inherited `Path` still led to the fixture: {found:?}"
				);
			}
		}
	}

	/// On Windows a set or a removal of a name spelled otherwise changes the
	/// one existing entry, which keeps its spelling; on unix the spellings are
	/// different names.
	#[test]
	fn env_changes_keep_one_entry_per_name() {
		let mut env = HashMap::from([("Path".to_owned(), "a".to_owned()), ("TEMP".to_owned(), "t".to_owned())]);
		set_var(&mut env, "PATH", "b");
		set_var(&mut env, "Temp", "u");
		if cfg!(windows) {
			assert_eq!(env, HashMap::from([("Path".to_owned(), "b".to_owned()), ("TEMP".to_owned(), "u".to_owned())]));
		} else {
			assert_eq!(env.len(), 4, "{env:?}");
			assert_eq!((env["Path"].as_str(), env["PATH"].as_str()), ("a", "b"));
		}
		remove_var(&mut env, "path");
		assert_eq!(env.contains_key("Path"), !cfg!(windows), "{env:?}");
		assert_eq!(var(&env, "temp"), cfg!(windows).then_some("u"));
	}

	/// The program `name` names: a path when it has a separator, else the
	/// first executable of that name on the command's `PATH`. Windows has no
	/// execute bit: as its own search does, a name without an extension names
	/// `name` with one of the `PATHEXT` extensions (`sh` runs `sh.exe`).
	fn locate(runner: &TestRunner, name: &str) -> io::Result<PathBuf> {
		let not_found = || io::Error::new(io::ErrorKind::NotFound, format!("{name}: command not found"));
		if name.is_empty() {
			return Err(not_found());
		}
		if name.contains('/') || (cfg!(windows) && name.contains('\\')) {
			let path = runner.cwd.join(name);
			return match std::fs::metadata(&path) {
				Ok(metadata) if metadata.is_dir() => Err(io::ErrorKind::PermissionDenied.into()),
				Ok(_) => Ok(path),
				Err(error) => Err(error),
			};
		}
		let default = if cfg!(windows) { "" } else { "/usr/bin:/bin" };
		let path = var(&runner.env, "PATH").unwrap_or(default);
		let files = file_names(runner, name);
		std::env::split_paths(path)
			.flat_map(|dir| files.iter().map(move |file| runner.cwd.join(&dir).join(file)))
			.find(|candidate| candidate.is_file())
			.ok_or_else(not_found)
	}

	/// The read end of `pipe` as a file.
	#[cfg(any(unix, windows))]
	fn pipe_file(pipe: std::io::PipeReader) -> std::fs::File {
		#[cfg(unix)]
		return std::os::fd::OwnedFd::from(pipe).into();
		#[cfg(windows)]
		return std::os::windows::io::OwnedHandle::from(pipe).into();
	}

	/// A zero-byte read of fd 0 returns 0 at once, as read(2) does: on a pipe
	/// with no data whose writer is open, a closed pipe, a file and the
	/// terminal (the console on Windows). Each read runs on a thread of its
	/// own, so one that waits fails the row instead of hanging it. (The join
	/// check builds fd 0 as the join's own `Stdin` construction does.)
	#[cfg(any(unix, windows))]
	#[test]
	fn a_zero_byte_read_of_stdin_returns_at_once() {
		fn zero_read(what: &str, file: std::fs::File) {
			let cancel = CommandCancel {
				flag:     Arc::new(AtomicBool::new(false)),
				token:    None,
				silences: true,
			};
			let file = OpenFile::from(file);
			let mut stdin = Stdin {
				fd: super::pollable_fd(&file),
				pipe: super::is_pipe_file(&file),
				console: super::is_console_file(&file),
				#[cfg(windows)]
				console_reads: omp_vfs::ConsoleReads::default(),
				file,
				cancel,
			};
			let (done, result) = std::sync::mpsc::sync_channel(1);
			std::thread::spawn(move || {
				let _ = done.send(stdin.read(&mut []).map_err(|error| error.to_string()));
			});
			let read = result.recv_timeout(std::time::Duration::from_secs(3));
			assert_eq!(read, Ok(Ok(0)), "a zero-byte read of {what}");
		}
		let (open, _writer) = std::io::pipe().expect("open pipe");
		zero_read("a pipe with no data whose writer is open", pipe_file(open));
		let (closed, writer) = std::io::pipe().expect("closed pipe");
		drop(writer);
		zero_read("a closed pipe", pipe_file(closed));
		let dir = tempfile::tempdir().expect("file fixture");
		std::fs::write(dir.path().join("input"), b"xyz").expect("write the file");
		zero_read("a file", std::fs::File::open(dir.path().join("input")).expect("open the file"));
		#[cfg(unix)]
		let (terminal, _master) = {
			let pty = nix::pty::openpty(None, None).expect("a terminal");
			(std::fs::File::from(pty.slave), pty.master)
		};
		#[cfg(windows)]
		let terminal = std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open("CONIN$")
			.expect("UNKNOWN: no console input to read on this runner");
		zero_read("the terminal", terminal);
	}

	/// An in-memory [`openfile::Stream`]: a cursor over fixed input, or an
	/// appending writer over a shared buffer that can also record each
	/// `write` call separately.
	#[derive(Clone)]
	struct MemStream {
		input:  Arc<Mutex<io::Cursor<Vec<u8>>>>,
		output: Arc<Mutex<Vec<u8>>>,
		writes: Option<Arc<Mutex<Vec<Vec<u8>>>>>,
	}

	impl MemStream {
		fn reader(data: Vec<u8>) -> Self {
			Self {
				input:  Arc::new(Mutex::new(io::Cursor::new(data))),
				output: Arc::new(Mutex::new(Vec::new())),
				writes: None,
			}
		}

		fn writer(output: Arc<Mutex<Vec<u8>>>) -> Self {
			Self { input: Arc::new(Mutex::new(io::Cursor::new(Vec::new()))), output, writes: None }
		}

		/// A writer that keeps every `write` call's bytes as one entry.
		fn recording(writes: Arc<Mutex<Vec<Vec<u8>>>>) -> Self {
			Self { writes: Some(writes), ..Self::writer(Arc::default()) }
		}
	}

	impl Read for MemStream {
		fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
			self.input.lock().read(buf)
		}
	}

	impl Write for MemStream {
		fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
			self.output.lock().extend_from_slice(buf);
			if let Some(writes) = &self.writes {
				writes.lock().push(buf.to_vec());
			}
			Ok(buf.len())
		}

		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}

	impl openfile::Stream for MemStream {}

	mod stdout_policy {
		use parking_lot::Mutex;

		use super::MemStream;
		use crate::host::{Arc, Destination, Host, OpenFile, StreamWriter, Write};

		/// Contract: on a non-file destination, a completed line is visible to
		/// the consumer before any explicit flush; a partial line is held back.
		#[test]
		fn line_policy_flushes_completed_lines_immediately() {
			let buf = Arc::new(Mutex::new(Vec::new()));
			let stream = OpenFile::stream(Box::new(MemStream::writer(Arc::clone(&buf))));
			let regular_file = Destination::of(&stream).regular_file;
			let mut out = StreamWriter::new(stream, regular_file);
			assert!(matches!(out, StreamWriter::Line(_)));

			out.write_all(b"hit\n").unwrap();
			assert_eq!(buf.lock().as_slice(), b"hit\n");

			out.write_all(b"partial").unwrap();
			assert_eq!(buf.lock().as_slice(), b"hit\n");

			out.flush().unwrap();
			assert_eq!(buf.lock().as_slice(), b"hit\npartial");
		}

		/// Contract: a line written in pieces (`write!` with several
		/// arguments) reaches a line-buffered destination as one write, so a
		/// reader never sees half a line.
		#[test]
		fn line_policy_writes_a_piecewise_line_once() {
			let writes = Arc::new(Mutex::new(Vec::new()));
			let stream = OpenFile::stream(Box::new(MemStream::recording(Arc::clone(&writes))));
			let mut out = StreamWriter::line(stream);
			write!(out, "{:>6}\t", 1).unwrap();
			writeln!(out, "{}", "content").unwrap();
			assert_eq!(*writes.lock(), vec![b"     1\tcontent\n".to_vec()]);
		}

		/// Contract: a regular-file stdout stays block-buffered behind the
		/// SIGPIPE guard — bytes reach the file only on flush, not per line.
		#[test]
		fn regular_file_stdout_gets_block_buffering() {
			let dir = tempfile::tempdir().unwrap();
			let path = dir.path().join("out.txt");
			let file = std::fs::File::create(&path).unwrap();
			let (mut host, _) = Host::for_test("cat", "", ".");
			host.set_test_stdout(OpenFile::from(file));
			let mut out = host.stdout_writer();
			assert!(matches!(out, StreamWriter::Block(_)));

			out.write_all(b"hit\n").unwrap();
			assert_eq!(std::fs::read(&path).unwrap(), b"");

			out.flush().unwrap();
			assert_eq!(std::fs::read(&path).unwrap(), b"hit\n");
		}

		/// Contract: the shell hands commands their stdout as a pipe fd wrapped
		/// in `std::fs::File`; that must classify as line-buffered, or live tool
		/// output stalls until the utility exits.
		#[cfg(unix)]
		#[test]
		fn pipe_wrapped_as_file_gets_line_buffering() {
			let (reader, writer) = std::io::pipe().unwrap();
			let file = OpenFile::from(std::fs::File::from(std::os::fd::OwnedFd::from(writer)));
			assert!(!Destination::of(&file).regular_file);
			drop(reader);
		}

		/// Contract for `2>&1`: two handles onto one shared writer interleave
		/// in exact write order — diagnostics land where they were emitted
		/// relative to output, not where a second buffer happened to flush.
		#[test]
		fn shared_handles_preserve_write_order() {
			let buf = Arc::new(Mutex::new(Vec::new()));
			let inner =
				StreamWriter::line(OpenFile::stream(Box::new(MemStream::writer(Arc::clone(&buf)))));
			let shared = Arc::new(Mutex::new(inner));
			let mut out = StreamWriter::Shared(Arc::clone(&shared));
			let mut err = StreamWriter::Shared(shared);

			writeln!(out, "out 1").unwrap();
			writeln!(err, "err 1").unwrap();
			writeln!(out, "out 2").unwrap();

			assert_eq!(buf.lock().as_slice(), b"out 1\nerr 1\nout 2\n");
		}

		/// Contract: `2>&1` over a pipe is detected (same object, no offset),
		/// while distinct pipes and regular files — which have independent
		/// offsets under `>f 2>f` — are not merged.
		#[cfg(unix)]
		#[test]
		fn same_destination_detects_dup_pipes_only() {
			let shared = |a: &OpenFile, b: &OpenFile| Destination::of(a).shares_with(&Destination::of(b));

			let (reader, writer) = std::io::pipe().unwrap();
			let dup = writer.try_clone().unwrap();
			let a = OpenFile::from(std::fs::File::from(std::os::fd::OwnedFd::from(writer)));
			let b = OpenFile::from(std::fs::File::from(std::os::fd::OwnedFd::from(dup)));
			assert!(shared(&a, &b));

			let (reader2, writer2) = std::io::pipe().unwrap();
			let c = OpenFile::from(std::fs::File::from(std::os::fd::OwnedFd::from(writer2)));
			assert!(!shared(&a, &c));

			let dir = tempfile::tempdir().unwrap();
			let path = dir.path().join("out.txt");
			let f1 = OpenFile::from(std::fs::File::create(&path).unwrap());
			let f2 = OpenFile::from(std::fs::File::create(&path).unwrap());
			assert!(!shared(&f1, &f2));

			drop((reader, reader2));
		}
	}

	#[cfg(unix)]
	mod native_descriptors {
		use std::io::{Read, Write};

		use crate::host::{Host, OpenFile};

		/// Contract: reading a pipe waits for its writer without holding the
		/// runtime thread; a blocking read would deadlock this current-thread
		/// runtime, whose only thread is the one that must write.
		#[tokio::test(flavor = "current_thread")]
		async fn stdin_pipe_read_waits_for_a_later_writer() {
			let (mut host, _capture) = Host::for_test_async("reader", "", "/");
			let (reader, mut writer) = std::io::pipe().unwrap();
			host.set_test_stdin(OpenFile::from(reader));

			let mut buf = [0; 16];
			let read = host.read_stdin(&mut buf);
			let write = async {
				tokio::task::yield_now().await;
				writer.write_all(b"later").unwrap();
			};
			let (count, ()) = tokio::join!(read, write);
			assert_eq!(&buf[..count.unwrap()], b"later");

			drop(writer);
			assert_eq!(host.read_stdin(&mut buf).await.unwrap(), 0);
		}

		/// Contract: `read_stdin_to_end` over a pipe collects what the writer
		/// sends later and ends at its close.
		#[tokio::test(flavor = "current_thread")]
		async fn stdin_pipe_read_to_end_collects_late_writes() {
			let (mut host, _capture) = Host::for_test_async("reader", "", "/");
			let (reader, mut writer) = std::io::pipe().unwrap();
			host.set_test_stdin(OpenFile::from(reader));

			let mut bytes = Vec::new();
			let read = host.read_stdin_to_end(&mut bytes, usize::MAX);
			let write = async {
				tokio::task::yield_now().await;
				writer.write_all(b"one ").unwrap();
				tokio::task::yield_now().await;
				writer.write_all(b"two").unwrap();
				drop(writer);
			};
			let (count, ()) = tokio::join!(read, write);
			assert_eq!(count.unwrap(), 7);
			assert_eq!(bytes, b"one two");
		}

		/// Contract: a drain larger than the pipe waits for its reader instead
		/// of blocking; every byte arrives in order.
		#[tokio::test(flavor = "current_thread")]
		async fn drain_to_a_pipe_waits_for_a_slow_reader() {
			let (mut host, _capture) = Host::for_test_async("writer", "", "/");
			let (mut reader, writer) = std::io::pipe().unwrap();
			host.set_test_stdout(OpenFile::from(writer));
			let collector = std::thread::spawn(move || {
				let mut bytes = Vec::new();
				reader.read_to_end(&mut bytes).unwrap();
				bytes
			});

			let payload: Vec<u8> = (0..2_000_000_u32).map(|n| u8::try_from(n % 251).unwrap()).collect();
			let mut out = host.stdout_writer();
			out.write_all(&payload).unwrap();
			host.flush_output().await.unwrap();
			drop(out);
			drop(host);

			assert_eq!(collector.join().unwrap(), payload);
		}
	}

	mod cancel_flag {
		use std::sync::atomic::AtomicU8;

		use crate::host::{
			Arc, AsyncUtility, AtomicBool, CancellationToken, Duration, Host, Instant, Invocation, Ordering, PathBuf,
			RaiseOnCancel, run_async_utility,
		};

		/// Whether [`Spin`] runs, and what ended it: 1 the host's cancel flag,
		/// 2 its deadline.
		static STARTED: AtomicBool = AtomicBool::new(false);
		static ENDED_BY: AtomicU8 = AtomicU8::new(0);

		/// Spins without yielding, as a walk over the matches of one long line
		/// does, until the host's cancel flag rises or 10 s pass.
		#[derive(clap::Parser)]
		struct Spin;

		impl AsyncUtility for Spin {
			const NAME: &'static str = "spin";

			async fn run(self, host: &mut Host) -> i32 {
				STARTED.store(true, Ordering::Relaxed);
				let deadline = Instant::now() + Duration::from_secs(10);
				while Instant::now() < deadline {
					if host.is_cancelled() {
						ENDED_BY.store(1, Ordering::Relaxed);
						return 0;
					}
					std::hint::spin_loop();
				}
				ENDED_BY.store(2, Ordering::Relaxed);
				1
			}
		}

		/// Failure mode: the adapter raised the host's cancel flag only in its
		/// own `select!`, on the body's task, so a body that never yields
		/// (`cat big | rg -o .` walking one line's matches) did not see it: the
		/// loop ran on after the run had reported. The flag now rises from the
		/// thread that fires the token.
		#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
		async fn a_body_that_never_yields_sees_the_cancel_flag() {
			let token = CancellationToken::new();
			let mut invocation = Invocation::new(vec!["spin".into()], PathBuf::from("/"), omp_vfs::Fs::native());
			invocation.cancel = Some(token.clone());
			let run = tokio::spawn(run_async_utility::<Spin>(invocation));
			while !STARTED.load(Ordering::Relaxed) {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
			token.cancel();
			let _ = run.await.unwrap();
			assert_eq!(
				ENDED_BY.load(Ordering::Relaxed),
				1,
				"the body ran to its deadline: the cancel flag did not rise while it ran"
			);
		}

		/// Contract: the wait on the token ends with the run. A token fired
		/// once the run is over (the shell cancels its next command with it)
		/// raises nothing, and the waker no longer holds the flag.
		#[test]
		fn a_token_fired_once_the_run_is_over_raises_nothing() {
			let token = CancellationToken::new();
			let flag = Arc::new(AtomicBool::new(false));
			let raise = RaiseOnCancel::new(&token, &flag);
			assert_eq!(Arc::strong_count(&flag), 2, "the token's waker holds the flag while the run lasts");
			drop(raise);
			assert_eq!(Arc::strong_count(&flag), 1, "the waker outlived the run");
			token.cancel();
			assert!(!flag.load(Ordering::Relaxed), "a token fired after the run raised its flag");
		}
	}

	mod async_stdio {
		use parking_lot::Mutex;

		use super::MemStream;
		use crate::host::{
			Arc, AsyncUtility, AtomicBool, CommandCancel, GuardedStream, Host, OpenFile, Sigpipe, StreamWriter,
			Write, async_out_for,
		};

		/// Writes a line to stdout and a note to stderr, knowing nothing of
		/// descriptors or pipes.
		#[derive(clap::Parser)]
		struct Chatty;

		impl AsyncUtility for Chatty {
			const NAME: &'static str = "chatty";

			async fn run(self, host: &mut Host) -> i32 {
				let mut out = host.stdout_writer();
				let _ = writeln!(out, "line");
				let _ = writeln!(host.stderr, "chatty: note");
				0
			}
		}

		/// Contract for `2>&1`: handles onto one `AsyncOut` deliver in exact
		/// write order, and nothing reaches the destination before a drain.
		#[tokio::test]
		async fn merged_streams_keep_write_order() {
			let buf = Arc::new(Mutex::new(Vec::new()));
			let sigpipe = Arc::new(Sigpipe::default());
			let cancel =
				CommandCancel { flag: Arc::new(AtomicBool::new(false)), token: None, silences: true };
			let out = async_out_for(
				OpenFile::stream(Box::new(MemStream::writer(Arc::clone(&buf)))),
				GuardedStream::Stdout,
				false,
				&sigpipe,
				&cancel,
			);
			let mut stdout = StreamWriter::Async(out.clone());
			let mut stderr = StreamWriter::Async(out.clone());

			writeln!(stdout, "out 1").unwrap();
			writeln!(stderr, "err 1").unwrap();
			writeln!(stdout, "out 2").unwrap();
			assert_eq!(buf.lock().as_slice(), b"");

			out.drain(false).await.unwrap();
			assert_eq!(buf.lock().as_slice(), b"out 1\nerr 1\nout 2\n");
		}

		/// Contract: a reader that is gone by the final drain ends the utility
		/// with the SIGPIPE status, and its stderr output is discarded.
		#[cfg(unix)]
		#[tokio::test]
		async fn closed_reader_in_the_final_drain_yields_141_and_silences_stderr() {
			let (mut host, capture) = Host::for_test_async("chatty", "", "/");
			host.set_test_stdout(crate::host::widowed_pipe());

			let code = crate::host::run_caught_async::<Chatty>(Chatty, &mut host).await;

			assert_eq!(code, crate::host::SIGPIPE_EXIT_CODE);
			assert_eq!(capture.err(), "");
		}

		/// Contract: output written once the command is cancelled is dropped,
		/// while what was delivered before stays delivered.
		#[tokio::test]
		async fn output_after_cancellation_is_dropped() {
			let (host, capture) = Host::for_test_async("chatty", "", "/");
			let mut out = host.stdout_writer();
			let mut err = StreamWriter::Async(match &host.async_out {
				Some(streams) => streams.stderr.clone(),
				None => unreachable!("an async test host has memory-backed output"),
			});

			writeln!(out, "before").unwrap();
			host.flush_output().await.unwrap();
			assert_eq!(capture.out(), "before\n");

			host.cancel_for_test();
			writeln!(out, "after").unwrap();
			writeln!(err, "diagnostic").unwrap();
			host.flush_output().await.unwrap();

			assert_eq!(capture.out(), "before\n");
			assert_eq!(capture.err(), "");
		}
	}

	#[cfg(feature = "util.sleep")]
	mod proc_provider_output {
		use std::{io, time::Duration};

		use parking_lot::Mutex;

		use crate::{
			extras::{Fd, Invocation},
			host::{Arc, run_process},
			sleep::SleepCommand,
		};

		/// A provider sink whose async write suspends before storing, so a
		/// synchronous facade write from the runtime thread would block or panic.
		#[derive(Debug)]
		struct YieldingSink(Arc<Mutex<Vec<u8>>>);

		#[async_trait::async_trait]
		impl omp_vfs::FileHandle for YieldingSink {
			async fn read(&self, _buf: &mut [u8]) -> io::Result<usize> {
				Ok(0)
			}

			async fn write(&self, buf: &[u8]) -> io::Result<usize> {
				tokio::task::yield_now().await;
				self.0.lock().extend_from_slice(buf);
				Ok(buf.len())
			}

			async fn seek(&self, _pos: io::SeekFrom) -> io::Result<u64> {
				Err(io::Error::other("unseekable"))
			}

			async fn metadata(&self) -> io::Result<omp_vfs::Metadata> {
				Err(io::Error::other("no metadata"))
			}
		}

		/// Contract: a process builtin's diagnostic reaches a provider-backed
		/// stderr through its async API on a current-thread runtime, keeping its
		/// bytes and status.
		#[tokio::test(flavor = "current_thread")]
		async fn diagnostics_reach_a_yielding_provider_without_blocking_the_runtime() {
			let stored = Arc::new(Mutex::new(Vec::new()));
			let mut invocation = Invocation::new(
				vec!["sleep".into(), "soon".into()],
				std::env::temp_dir(),
				omp_vfs::Fs::native(),
			);
			invocation.stdio[2] = Fd::Vfs(omp_vfs::File::from_handle(YieldingSink(Arc::clone(&stored))));

			let code = tokio::time::timeout(Duration::from_secs(10), run_process::<SleepCommand>(invocation))
				.await
				.expect("process builtin must not block the runtime");

			assert_eq!(code, 1);
			assert_eq!(
				String::from_utf8_lossy(stored.lock().as_slice()),
				"sleep: invalid time interval 'soon'\n"
			);
		}
	}

	mod cancellation {
		use crate::host::{Host, Utility, Write, final_status, run_caught};

		/// Reports its cancellation on stderr and exits 20, like a process that
		/// catches SIGTERM.
		#[derive(clap::Parser)]
		struct Catcher;

		impl Utility for Catcher {
			const NAME: &'static str = "catcher";
			const OWNS_CANCELLATION: bool = true;

			fn run(self, host: &mut Host) -> i32 {
				while !host.is_cancelled() {
					std::thread::yield_now();
				}
				let _ = writeln!(host.stderr, "catcher: received SIGTERM (code 20)");
				let _ = host.stderr.flush();
				20
			}
		}

		/// The same body without owning cancellation: killed silently.
		#[derive(clap::Parser)]
		struct Plain;

		impl Utility for Plain {
			const NAME: &'static str = "plain";

			fn run(self, host: &mut Host) -> i32 {
				while !host.is_cancelled() {
					std::thread::yield_now();
				}
				let _ = writeln!(host.stderr, "plain: interrupted");
				let _ = host.stderr.flush();
				20
			}
		}

		/// Contract: a default utility is cancelled like a killed process,
		/// with status 130 and nothing printed after the cancellation.
		#[test]
		fn default_utility_is_silenced_and_reports_130() {
			let (mut host, capture) = Host::for_test("plain", "", "/");
			host.cancel_for_test();
			let code = run_caught::<Plain>(Plain, &mut host);
			assert_eq!(capture.err(), "");
			assert_eq!(final_status(Plain::OWNS_CANCELLATION, true, Some(code)), 130);
		}

		/// Contract: a utility that owns its cancellation reports its own
		/// status, and its final diagnostics reach stderr.
		#[test]
		fn owning_utility_reports_its_own_status_and_text() {
			let (mut host, capture) = Host::for_test_owning("catcher", "", "/");
			host.cancel_for_test();
			let code = run_caught::<Catcher>(Catcher, &mut host);
			assert_eq!(capture.err(), "catcher: received SIGTERM (code 20)\n");
			assert_eq!(final_status(Catcher::OWNS_CANCELLATION, true, Some(code)), 20);
			// Uncancelled runs keep the body's status either way.
			assert_eq!(final_status(false, false, Some(3)), 3);
			assert_eq!(final_status(true, false, None), 1);
		}
	}

	/// A pipe's read end and its write end, which is full.
	#[cfg(all(target_os = "linux", any(feature = "util.cat", feature = "util.rg", feature = "util.find")))]
	fn full_pipe() -> (std::fs::File, std::fs::File, usize) {
		use std::os::fd::{AsRawFd, OwnedFd};

		let (reader, writer) = std::io::pipe().unwrap();
		let mut writer = std::fs::File::from(OwnedFd::from(writer));
		// SAFETY: F_GETPIPE_SZ takes no argument; `writer` owns this fd.
		let capacity = unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_GETPIPE_SZ) };
		let capacity = usize::try_from(capacity).expect("F_GETPIPE_SZ");
		writer.write_all(&vec![b'x'; capacity]).unwrap();
		(std::fs::File::from(OwnedFd::from(reader)), writer, capacity)
	}

	/// A current-thread runtime for a test that drains a full pipe, and the
	/// name that its blocking-pool threads carry and no other thread does
	/// ([`once_the_write_waits`] looks at them).
	#[cfg(all(target_os = "linux", any(feature = "util.cat", feature = "util.rg", feature = "util.find")))]
	pub(crate) fn drain_runtime() -> (tokio::runtime::Runtime, String) {
		use std::sync::atomic::{AtomicUsize, Ordering};

		static RUNTIMES: AtomicUsize = AtomicUsize::new(0);
		// Within the 15 bytes Linux keeps of a thread's name.
		let pool = format!("drain-pool-{}", RUNTIMES.fetch_add(1, Ordering::Relaxed));
		let runtime = tokio::runtime::Builder::new_current_thread()
			.thread_name(pool.as_str())
			.enable_all()
			.build()
			.unwrap();
		(runtime, pool)
	}

	/// The bytes in the pipe `reader` reads (`FIONREAD`).
	#[cfg(all(target_os = "linux", any(feature = "util.cat", feature = "util.rg", feature = "util.find")))]
	fn queued(reader: &std::fs::File) -> std::io::Result<usize> {
		use std::os::fd::AsRawFd;

		let mut queued: libc::c_int = 0;
		// SAFETY: `FIONREAD` writes one `c_int` through the pointer, which is
		// valid for the call; `reader` owns the fd.
		if unsafe { libc::ioctl(reader.as_raw_fd(), libc::FIONREAD, &raw mut queued) } != 0 {
			return Err(std::io::Error::last_os_error());
		}
		usize::try_from(queued).map_err(std::io::Error::other)
	}

	/// Whether every thread named `pool` is asleep (`S` in procfs), and the
	/// tids of those that are not; `None` when the scan of this process's
	/// threads did not see the calling one, and so saw nothing.
	#[cfg(all(target_os = "linux", any(feature = "util.cat", feature = "util.rg", feature = "util.find")))]
	fn pool_awake(pool: &str) -> Option<Vec<String>> {
		// SAFETY: `gettid` has no preconditions.
		let me = unsafe { libc::gettid() }.to_string();
		let (mut seen_me, mut awake) = (false, Vec::new());
		for task in std::fs::read_dir("/proc/self/task").ok()?.flatten() {
			let tid = task.file_name().to_string_lossy().into_owned();
			seen_me |= tid == me;
			if !std::fs::read_to_string(task.path().join("comm")).is_ok_and(|comm| comm.trim() == pool) {
				continue;
			}
			// `tid (comm) state ...`; a thread gone since the listing runs
			// nothing.
			let running = std::fs::read_to_string(task.path().join("stat"))
				.ok()
				.is_some_and(|stat| stat.rsplit_once(") ").is_some_and(|(_, rest)| !rest.starts_with('S')));
			if running {
				awake.push(tid);
			}
		}
		seen_me.then_some(awake)
	}

	/// Ready once the write into the full pipe `reader` reads is seen
	/// waiting for room: the pipe holds all its `capacity` bytes, every
	/// worker of this runtime is parked (an odd park/unpark count), and no
	/// thread of its blocking pool (named `pool`, [`drain_runtime`]) is
	/// running, all of it unchanged over two polls 10 ms apart. The runs
	/// these tests make have nothing else to wait on by then: the write is
	/// the only work left, and the pipe it writes to is full. A write that
	/// waits in the kernel on the runtime's thread leaves that worker in a
	/// poll, not parked, so it is never seen waiting and the panic below
	/// says so; a write on the blocking pool sleeps in `write(2)` there and
	/// leaves the worker parked, so it is. The route the write takes is not
	/// read: any writer that leaves the runtime's thread free passes.
	///
	/// A thread of its own looks, so that the runtime's thread can park
	/// (a poll on the runtime would unpark it) and so that a write holding
	/// that thread is seen. Panics once 4 s pass, naming what was seen last.
	#[cfg(all(target_os = "linux", any(feature = "util.cat", feature = "util.rg", feature = "util.find")))]
	async fn once_the_write_waits(reader: &std::fs::File, capacity: usize, pool: &str) {
		use std::time::{Duration, Instant};

		/// How long the waiting state must hold, over two polls at least.
		const STEADY: Duration = Duration::from_millis(10);

		let metrics = tokio::runtime::Handle::current().metrics();
		let pipe = reader.try_clone().expect("a second descriptor of the pipe's read end");
		let pool = pool.to_owned();
		let (seen, waits) = tokio::sync::oneshot::channel::<Result<(), String>>();
		std::thread::spawn(move || {
			let start = Instant::now();
			let mut pause = Duration::from_millis(1);
			let mut steady: Option<(Vec<u64>, Instant)> = None;
			while !seen.is_closed() {
				let parks: Vec<u64> =
					(0..metrics.num_workers()).map(|worker| metrics.worker_park_unpark_count(worker)).collect();
				let in_pipe = queued(&pipe);
				let awake = pool_awake(&pool);
				let waiting = parks.iter().all(|n| !n.is_multiple_of(2))
					&& in_pipe.as_ref().ok() == Some(&capacity)
					&& awake.as_deref().is_some_and(<[String]>::is_empty);
				steady = match (waiting, steady.take()) {
					(false, _) => None,
					(true, Some((before, since))) if before == parks => {
						if since.elapsed() >= STEADY {
							let _ = seen.send(Ok(()));
							return;
						}
						Some((before, since))
					},
					(true, _) => Some((parks.clone(), Instant::now())),
				};
				if start.elapsed() >= Duration::from_secs(4) {
					let _ = seen.send(Err(format!(
						"the write into the full pipe was never seen waiting for room within 4 s: worker \
						 park/unpark counts {parks:?} (odd: parked), {in_pipe:?} of {capacity} bytes in the \
						 pipe, blocking-pool threads running: {awake:?} (None: the scan of this process's \
						 threads saw nothing)"
					)));
					return;
				}
				std::thread::sleep(pause);
				pause = (pause * 2).min(Duration::from_millis(20));
			}
		});
		match waits.await {
			Ok(Ok(())) => {},
			Ok(Err(missed)) => panic!("{missed}"),
			Err(_) => panic!("the thread looking for the waiting write ended without a result"),
		}
	}

	/// Ready once this runtime has answered `pings` pings, sent 25 ms apart
	/// from a thread of its own. A write that waits in the kernel on the
	/// runtime's only thread answers none from then on, however long it
	/// first waited on a timer: this never becomes ready, and the caller's
	/// 5 s deadline ([`sent_within_5s`]) names the run.
	#[cfg(all(
		target_os = "linux",
		any(feature = "util.cat", feature = "util.rg", feature = "util.find")
	))]
	async fn while_the_runtime_answers(pings: usize) {
		let (ask, mut asked) = tokio::sync::mpsc::unbounded_channel::<std::sync::mpsc::Sender<()>>();
		let (all, answered_all) = tokio::sync::oneshot::channel::<()>();
		std::thread::spawn(move || {
			for _ in 0..pings {
				std::thread::sleep(std::time::Duration::from_millis(25));
				let (answer, answered) = std::sync::mpsc::channel();
				if ask.send(answer).is_err() || answered.recv().is_err() {
					return;
				}
			}
			let _ = all.send(());
		});
		// Answers until the thread hangs up, and then waits for ever: the
		// thread says it is done through `answered_all`, sent before it hangs up.
		let answering = async {
			while let Some(answer) = asked.recv().await {
				let _ = answer.send(());
			}
			std::future::pending::<()>().await;
		};
		tokio::select! {
			done = answered_all => done.expect("the pinging thread ended before its last ping was answered"),
			() = answering => unreachable!("answering never ends"),
		}
	}

	/// Reads the `capacity` bytes the fill left in the full pipe `reader`
	/// reads, once the write into that pipe is seen waiting for room
	/// ([`once_the_write_waits`]) and has gone on waiting for half a second
	/// with this runtime free: the runtime answers a thread that pings it
	/// every 25 ms ([`while_the_runtime_answers`]), and the pipe still holds
	/// all it held. Read before the write waits, the write would find room,
	/// and a write that waits in the kernel would pass too. Read as soon as
	/// it waits, a write that waits on a timer for a while and only then in
	/// the kernel would pass; half a second is past the 100 ms this drain
	/// once slept, which caught that.
	#[cfg(all(target_os = "linux", any(feature = "util.cat", feature = "util.rg", feature = "util.find")))]
	pub(crate) async fn drain_once_the_write_waits(
		mut reader: std::fs::File,
		capacity: usize,
		pool: &str,
	) -> std::fs::File {
		once_the_write_waits(&reader, capacity, pool).await;
		while_the_runtime_answers(20).await;
		assert_eq!(queued(&reader).unwrap(), capacity, "something read the full pipe");
		reader.read_exact(&mut vec![0; capacity]).unwrap();
		reader
	}

	/// What a test's runtime thread sent on `finished` within 5 s. Panics
	/// with `DEADLINE fired: {deadline}` when it sent nothing by then, and
	/// says so when the thread ended without sending: it panicked, and its
	/// message is above.
	#[cfg(any(
		all(
			target_os = "linux",
			any(feature = "util.cat", feature = "util.rg", feature = "util.find")
		),
		feature = "util.xargs"
	))]
	pub(crate) fn sent_within_5s<T>(finished: &std::sync::mpsc::Receiver<T>, deadline: &str) -> T {
		use std::sync::mpsc::RecvTimeoutError;

		match finished.recv_timeout(std::time::Duration::from_secs(5)) {
			Ok(sent) => sent,
			Err(RecvTimeoutError::Timeout) => panic!("DEADLINE fired: {deadline}"),
			Err(RecvTimeoutError::Disconnected) => {
				panic!("the runtime's thread panicked before it sent its result; its message is above")
			},
		}
	}

	/// Runs `run` on a current-thread runtime while a task on the same
	/// thread drains the full stdout pipe ([`drain_once_the_write_waits`]),
	/// and returns its status; ends the test naming `what` once 5 s pass. A
	/// write that waits in the kernel holds the only thread, so the drain
	/// never runs.
	#[cfg(all(target_os = "linux", any(feature = "util.cat", feature = "util.rg", feature = "util.find")))]
	fn status_while_a_reader_drains<F: Future<Output = i32>>(
		what: &'static str,
		reader: std::fs::File,
		capacity: usize,
		run: impl FnOnce() -> F + Send + 'static,
	) -> i32 {
		use std::sync::mpsc::channel;

		let (done, finished) = channel();
		std::thread::spawn(move || {
			let (runtime, pool) = drain_runtime();
			let status = runtime.block_on(async {
				let drain = drain_once_the_write_waits(reader, capacity, &pool);
				let (status, _reader) = tokio::join!(run(), drain);
				status
			});
			let _ = done.send(status);
		});
		sent_within_5s(&finished, &format!("{what} did not return"))
	}

	/// `argv` as an invocation in a scratch directory with a file `f`
	/// holding `hit`, its stdout the full pipe `stdout`.
	#[cfg(all(target_os = "linux", any(feature = "util.cat", feature = "util.rg", feature = "util.find")))]
	fn invocation_to(argv: &[&str], stdout: std::fs::File) -> (Invocation, tempfile::TempDir) {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f"), "hit\n").unwrap();
		let mut invocation = Invocation::new(
			argv.iter().map(OsString::from).collect(),
			tree.path().to_path_buf(),
			omp_vfs::Fs::native(),
		);
		invocation.stdio[1] = Fd::from(stdout);
		(invocation, tree)
	}

	/// `--help` is rendered before a Host exists. It must yield to a reader
	/// when stdout is the full capture pipe; a write on the runtime worker
	/// never reaches that reader.
	#[cfg(all(target_os = "linux", feature = "util.cat"))]
	#[test]
	fn help_to_a_full_output_pipe_yields_to_the_reader() {
		let (reader, writer, capacity) = full_pipe();
		let (invocation, _tree) = invocation_to(&["cat", "--help"], writer);
		let status = status_while_a_reader_drains("cat --help", reader, capacity, move || {
			run_utility::<crate::cat::Cat>(invocation)
		});
		assert_eq!(status, 0);
	}

	/// Usage text to a pipe nothing drains ends once the run is cancelled
	/// (its timeout): the report must not keep the run. The cancel comes
	/// once the report is seen waiting for room ([`once_the_write_waits`])
	/// and has gone on waiting for half a second, past the 200 ms the cancel
	/// once came at, the runtime answering pings all that while
	/// ([`while_the_runtime_answers`]). A report that waited on a timer and
	/// then in the kernel holds the thread from the moment it gave up the
	/// timer, and the cancel never runs.
	#[cfg(all(target_os = "linux", feature = "util.cat"))]
	#[test]
	fn help_to_a_pipe_nothing_drains_ends_when_the_run_is_cancelled() {
		use std::sync::mpsc::channel;

		let (reader, writer, capacity) = full_pipe();
		let observed = reader.try_clone().expect("a second descriptor of the pipe's read end");
		let (mut invocation, _tree) = invocation_to(&["cat", "--help"], writer);
		let token = tokio_util::sync::CancellationToken::new();
		invocation.cancel = Some(token.clone());
		let (done, finished) = channel();
		std::thread::spawn(move || {
			let (runtime, pool) = drain_runtime();
			let status = runtime.block_on(async {
				let cancel = async {
					once_the_write_waits(&observed, capacity, &pool).await;
					while_the_runtime_answers(20).await;
					token.cancel();
				};
				let (status, ()) = tokio::join!(run_utility::<crate::cat::Cat>(invocation), cancel);
				status
			});
			let _ = done.send(status);
		});
		sent_within_5s(&finished, "cat --help outlived the run's cancellation");
		drop(reader);
	}

	/// A runner that counts the commands it is asked to start and reports
	/// each one as having exited 0 at once.
	#[cfg(feature = "util.xargs")]
	struct Counting(Arc<std::sync::atomic::AtomicUsize>);

	#[cfg(feature = "util.xargs")]
	impl super::CommandRunner for Counting {
		fn start(
			&mut self,
			_command: super::ShellCommand,
		) -> futures::future::BoxFuture<'static, io::Result<super::CommandStatus>> {
			self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
			Box::pin(std::future::ready(Ok(super::CommandStatus::Exited(0))))
		}
	}

	/// The run is cancelled while a command xargs asked for still waits in
	/// the adapter's queue: the command never starts, xargs's wait for it
	/// ends, and the run ends with the cancellation's status.
	///
	/// This is the order of a real abort of `producer | xargs cmd`: the
	/// cancellation kills the producer, xargs reads the end of its input
	/// before the adapter raised the flag `Host::is_cancelled` reads, asks
	/// for the command of the arguments it holds, and the adapter, woken by
	/// both, takes the cancellation first. The test fixes that order before
	/// the adapter is first polled: xargs (input `/dev/null`) has asked for
	/// `echo`, then the token fires, then `drive` runs. A queued request
	/// that outlives the adapter's end of the queue keeps its reply and its
	/// finished id from ever coming, and xargs waits in
	/// `RunningCommand::wait_any` for good: the runtime thread never sends,
	/// and the test fails at its 5 s bound rather than hanging.
	#[cfg(feature = "util.xargs")]
	#[test]
	fn a_command_still_queued_when_the_run_is_cancelled_never_starts_and_ends_its_wait() {
		use std::sync::{
			atomic::{AtomicUsize, Ordering},
			mpsc::channel,
		};

		use crate::xargs::Xargs;

		let started = Arc::new(AtomicUsize::new(0));
		let mut invocation = crate::extras::Invocation::new(
			vec![OsString::from("xargs"), OsString::from("echo")],
			std::env::temp_dir(),
			omp_vfs::Fs::native(),
		);
		let null =
			std::fs::File::open(if cfg!(windows) { "NUL" } else { "/dev/null" }).expect("null device");
		invocation.stdio[0] = crate::extras::Fd::File(null);
		let token = tokio_util::sync::CancellationToken::new();
		invocation.cancel = Some(token.clone());
		invocation.commands = Some(Box::new(Counting(Arc::clone(&started))));
		let (done, finished) = channel();
		std::thread::spawn(move || {
			let runtime = tokio::runtime::Builder::new_current_thread()
				.enable_all()
				.build()
				.expect("runtime");
			let status = runtime.block_on(async {
				let spec = Spec::of_sync::<Xargs>();
				let Ok(super::Prepared {
					parsed,
					mut host,
					commands,
					cancel,
					cancel_flag,
					_cancel_on_drop,
					_raise_on_cancel,
				}) = super::prepare::<Xargs>(invocation, spec)
				else {
					panic!("`xargs echo` did not parse");
				};
				let body = tokio::task::spawn_blocking(move || run_caught::<Xargs>(parsed, &mut host));
				// xargs reads the end of its input at once and asks for `echo`;
				// nothing serves the queue before `drive` runs.
				while commands
					.as_ref()
					.is_some_and(|(_, requests)| requests.is_empty())
				{
					std::thread::yield_now();
				}
				token.cancel();
				super::drive(spec, cancel, cancel_flag, commands, async { body.await.ok() }, false)
					.await
			});
			let _ = done.send(status);
		});
		let status = sent_within_5s(
			&finished,
			"xargs still waited for a command the cancelled run never started",
		);
		assert_eq!(status, super::INTERRUPTED_EXIT_CODE, "a cancelled run reports 130");
		assert_eq!(
			started.load(Ordering::SeqCst),
			0,
			"a command asked for after the cancellation started"
		);
	}

	/// The real async adapter, `rg` with each explicit buffering flag, into a
	/// full stdout pipe.
	#[cfg(all(target_os = "linux", feature = "util.rg"))]
	#[test]
	fn rg_line_buffered_to_a_full_output_pipe_yields_to_the_reader() {
		let (reader, writer, capacity) = full_pipe();
		let (invocation, _tree) = invocation_to(&["rg", "--line-buffered", "hit", "f"], writer);
		let status = status_while_a_reader_drains("rg --line-buffered", reader, capacity, move || {
			run_async_utility::<crate::rg::Rg>(invocation)
		});
		assert_eq!(status, 0);
	}

	#[cfg(all(target_os = "linux", feature = "util.rg"))]
	#[test]
	fn rg_no_line_buffered_to_a_full_output_pipe_yields_to_the_reader() {
		let (reader, writer, capacity) = full_pipe();
		let (invocation, _tree) = invocation_to(&["rg", "--no-line-buffered", "hit", "f"], writer);
		let status = status_while_a_reader_drains("rg --no-line-buffered", reader, capacity, move || {
			run_async_utility::<crate::rg::Rg>(invocation)
		});
		assert_eq!(status, 0);
	}

	/// `find -help` and `find -version` print from the async body, so to a
	/// full stdout pipe they must yield to the reader too.
	#[cfg(all(target_os = "linux", feature = "util.find"))]
	#[test]
	fn find_help_to_a_full_output_pipe_yields_to_the_reader() {
		let (reader, writer, capacity) = full_pipe();
		let (invocation, _tree) = invocation_to(&["find", "-help"], writer);
		let status = status_while_a_reader_drains("find -help", reader, capacity, move || {
			run_async_utility::<crate::find::Find>(invocation)
		});
		assert_eq!(status, 0);
	}

	#[cfg(all(target_os = "linux", feature = "util.find"))]
	#[test]
	fn find_version_to_a_full_output_pipe_yields_to_the_reader() {
		let (reader, writer, capacity) = full_pipe();
		let (invocation, _tree) = invocation_to(&["find", "-version"], writer);
		let status = status_while_a_reader_drains("find -version", reader, capacity, move || {
			run_async_utility::<crate::find::Find>(invocation)
		});
		assert_eq!(status, 0);
	}

	#[cfg(unix)]
	mod sigpipe {
		use std::ffi::OsString;

		use crate::host::{Host, SIGPIPE_EXIT_CODE, Utility, Write, run_caught};

		/// A port written the naive way: any write failure is a diagnostic on
		/// stderr plus exit 1. Nothing in it knows about broken pipes.
		#[derive(clap::Parser)]
		struct NaiveWriter {
			#[arg(long)]
			ignore_sigpipe: bool,
		}

		impl Utility for NaiveWriter {
			const NAME: &'static str = "naive";

			fn run(self, host: &mut Host) -> i32 {
				if self.ignore_sigpipe {
					host.ignore_sigpipe();
				}
				for _ in 0..4 {
					if let Err(error) = writeln!(host.stdout, "line") {
						let _ = writeln!(host.stderr, "naive: write error: {error}");
						return 1;
					}
				}
				0
			}
		}

		fn closed_pipe_host(args: &[&str]) -> (i32, super::Capture) {
			let (mut host, capture) = Host::for_test("naive", "", "/");
			host.set_test_stdout(super::widowed_pipe());
			let argv: Vec<OsString> =
				std::iter::once("naive").chain(args.iter().copied()).map(OsString::from).collect();
			let parsed = <NaiveWriter as clap::Parser>::try_parse_from(argv).unwrap();
			(run_caught::<NaiveWriter>(parsed, &mut host), capture)
		}

		/// Contract: a utility that knows nothing about SIGPIPE still dies the
		/// way its standalone counterpart does — status 141, no diagnostic —
		/// when the downstream stage has already exited (`cut f | sed 'bad'`).
		#[test]
		fn closed_reader_silences_diagnostics_and_exits_141() {
			let (code, capture) = closed_pipe_host(&[]);
			assert_eq!(code, SIGPIPE_EXIT_CODE);
			assert_eq!(capture.err(), "");
		}

		/// Contract: `ignore_sigpipe` is `SIG_IGN` — the utility sees the
		/// `io::Error` and its own reporting stands.
		#[test]
		fn ignored_sigpipe_leaves_error_handling_to_the_utility() {
			let (code, capture) = closed_pipe_host(&["--ignore-sigpipe"]);
			assert_eq!(code, 1);
			assert!(capture.err().starts_with("naive: write error: Broken pipe"), "{:?}", capture.err());
		}
	}
}

#[cfg(test)]
#[allow(unused_imports, reason = "used by utility test modules, which are feature-gated")]
pub(crate) use testing::{
	Capture, TestRunner, assert_kept_within, run_async_util, run_extra, run_extra_bytes,
	run_extra_cancellable, run_proc, run_script, run_util, run_util_env, run_util_limited,
};
#[cfg(all(test, target_os = "linux"))]
#[allow(unused_imports, reason = "used by the rm and touch test modules, which are feature-gated")]
pub(crate) use testing::AsNobody;
#[cfg(all(test, unix))]
#[allow(unused_imports, reason = "used by utility test modules, which are feature-gated")]
pub(crate) use testing::run_util_on;
#[cfg(all(test, unix, feature = "util.grep"))]
pub(crate) use testing::tree_with_sparse_file;
#[cfg(all(test, unix))]
#[allow(unused_imports, reason = "used by process utility test modules, which are feature-gated")]
pub(crate) use testing::sleeper;
#[cfg(test)]
#[allow(unused_imports, reason = "used by utility test modules, which are feature-gated")]
pub(crate) use testing::run_extra_with;
#[cfg(all(test, unix))]
#[allow(unused_imports, reason = "used by utility test modules, which are feature-gated")]
pub(crate) use testing::{Refused, Refusing, on_path};
#[cfg(all(test, target_os = "linux"))]
#[allow(unused_imports, reason = "used by utility test modules, which are feature-gated")]
pub(crate) use testing::{SHOW_ARGS, exec_limits, exec_refusal, lines_run};
#[cfg(all(test, target_os = "linux", feature = "util.rg"))]
pub(crate) use testing::{drain_once_the_write_waits, drain_runtime};
#[cfg(all(test, target_os = "linux", any(feature = "util.rg", feature = "util.find")))]
pub(crate) use testing::sent_within_5s;
#[cfg(all(
	test,
	any(all(feature = "util.rsync", any(unix, windows)), all(feature = "util.cat", target_os = "linux"))
))]
pub(crate) use testing::Backoff;
#[cfg(all(test, any(feature = "util.cp", feature = "util.find", feature = "util.grep", feature = "util.rg", feature = "util.rm")))]
pub(crate) use testing::run_hook;
#[cfg(all(test, unix, any(feature = "util.cp", feature = "util.rm")))]
pub(crate) use testing::hook_at;
#[cfg(all(test, unix, feature = "util.cp"))]
pub(crate) use testing::{fault, fault_at};
#[cfg(all(test, unix, any(feature = "util.find", feature = "util.grep", feature = "util.rg")))]
pub(crate) use testing::SwapTree;

#[cfg(all(test, unix))]
#[allow(unused_imports, reason = "used by utility test modules, which are feature-gated")]
pub(crate) use testing::widowed_pipe;
#[cfg(all(test, any(target_os = "linux", target_os = "android")))]
pub(crate) use testing::{GLIBC_SIGNALS, raw_mask};
