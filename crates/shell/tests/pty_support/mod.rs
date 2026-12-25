//! Drive a shell on a pseudo-terminal (Unix): obash under any name (`zsh`,
//! `bash`, `sh`) or the real zsh ([`crate::zsh_oracle`]) for differential
//! runs.
//!
//! [`Spawn`] describes the process: program, `argv[0]`, arguments, a
//! hermetic environment (`PATH` of the runner, `HOME` and `ZDOTDIR` a fresh
//! temporary directory by its canonical path ([`Spawn::home`]),
//! `TERM=xterm-256color`, `LANG` a UTF-8 locale the machine has
//! ([`utf8_locale`])), startup files written into that home
//! ([`Spawn::rc_file`]) and the window size.
//! [`Spawn::spawn`] starts it as the leader of a new session whose
//! controlling terminal is the pty (fds 0–2 on its terminal side).
//!
//! [`Pty`] is the terminal side a test drives: [`Pty::write`] keys,
//! [`Pty::read_until`] a pattern in the output, [`Pty::wait_screen`] a
//! condition on the rendered screen ([`vt::Screen`], a small VT model that
//! also answers cursor position requests), [`Pty::resize`] (the kernel
//! sends `SIGWINCH`), [`Pty::signal`], [`Pty::wait`] for the exit status.
//! Every wait is bounded; a timeout reports the output so far. Dropping a
//! [`Pty`] kills the session's process group.
//!
//! No wait guesses that a shell is done because its output paused: a
//! zsh-like shell says so. [`Spawn::zle_sync`] adds a `zle -F` handler
//! script ([`ZLE_SYNC_SCRIPT`], sourced by the test), and [`Pty::zle_sync`]
//! returns once the line editor has handled every key typed and waits for
//! the next one.
//!
//! ```ignore
//! mod pty_support;
//! use pty_support::{Spawn, TIMEOUT};
//!
//! let mut zsh = Spawn::zsh().args(["-f", "-c", "read x; print got:$x"]).spawn()?;
//! zsh.write("abc\r")?;
//! zsh.read_until("got:abc", TIMEOUT)?;
//! assert!(zsh.wait(TIMEOUT)?.success());
//! ```

#![allow(dead_code, reason = "each test crate uses a subset")]

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod ownership;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod still;
pub mod vt;

#[path = "../obash_support/executable.rs"]
mod executable;

use std::{
	ffi::{CString, OsStr, OsString},
	fs,
	io::{self, Read, Write},
	os::{
		fd::{AsRawFd, OwnedFd},
		unix::{ffi::OsStrExt, fs::OpenOptionsExt, process::CommandExt},
	},
	path::{Path, PathBuf},
	process::{Child, Command, ExitStatus, Stdio},
	sync::{Arc, Condvar, Mutex},
	thread,
	time::{Duration, Instant},
};

use omp_shell::{
	bash::{TermFlag, TtyInfo},
	sys::tty,
};

#[cfg(target_os = "linux")]
#[allow(unused_imports, reason = "each test crate uses a subset")]
pub use self::still::calls_absent;
pub use self::vt::Screen;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[allow(unused_imports, reason = "each test crate uses a subset")]
pub use self::{
	ownership::{
		Facts, Id, Kernel, Os, Pin, end_session, end_session_with, group_order, kill_pinned,
		list_processes, listallpids_answer, listed, live, process_id, signal_group_parents_first,
		signal_group_parents_first_with, stopped,
	},
	still::{now, switches_absent},
};

/// Set every signal but `KILL` and `STOP` to its default in the child
/// about to exec, whatever the test runner left ignored: a terminal,
/// `nohup`, a CI runner or a container starts children with some ignored,
/// a shell keeps a signal it was started with ignored, and the tests'
/// expected output (`trap` listings, `SigIgn`, deaths) assumes none is.
/// On Linux through the system call, which also reaches glibc's own
/// signals 32 and 33 that its `sigaction` refuses (a builds pod starts
/// every process with them ignored). Async-signal-safe; allocates nothing.
pub fn every_signal_at_its_default() {
	#[cfg(target_os = "linux")]
	{
		// The kernel's `struct sigaction`, zeroed: `SIG_DFL` (0), no flags,
		// an empty mask; larger than every architecture's layout.
		let dfl = [0u64; 4];
		for sig in 1..=64 {
			if sig != libc::SIGKILL && sig != libc::SIGSTOP {
				// SAFETY: a valid action pointer and no old action; the
				// kernel's sigset size is 8 bytes.
				unsafe {
					libc::syscall(libc::SYS_rt_sigaction, sig, dfl.as_ptr(), std::ptr::null::<u64>(), 8);
				}
			}
		}
	}
	#[cfg(not(target_os = "linux"))]
	for sig in 1..32 {
		if sig != libc::SIGKILL && sig != libc::SIGSTOP {
			// SAFETY: signal is async-signal-safe.
			unsafe {
				libc::signal(sig, libc::SIG_DFL);
			}
		}
	}
}

/// The default bound of every wait.
pub const TIMEOUT: Duration = Duration::from_secs(10);

/// The script [`Spawn::zle_sync`] writes into the home directory; a
/// zsh-like shell (obash as `zsh`, the real zsh) sources it
/// (`. ~/.zle-sync`) to answer [`Pty::zle_sync`]. It opens a FIFO and
/// installs a `zle -F` handler on it that answers each request (a line
/// `N`) with `ESC ] 9999;zle-sync N BEL`, an OSC string terminals (and
/// [`Screen`]) ignore.
pub const ZLE_SYNC_SCRIPT: &str = ".zle-sync";

/// The FIFO [`Pty::zle_sync`] writes its requests to, in the home directory.
const ZLE_SYNC_FIFO: &str = ".zle-sync.fifo";

/// The answer to a [`Pty::zle_sync`] request: `ESC`, this, the request's
/// number, `BEL`.
const ZLE_SYNC_TAG: &str = "]9999;zle-sync ";

/// The obash binary under test, as an absolute path. Cargo gives one; Bazel
/// gives one relative to the test's runfiles directory, which a shell started
/// in another directory ([`Spawn::cwd`]) would not find.
#[must_use]
pub fn obash() -> &'static str {
	executable::obash_path()
}

/// Whether the real zsh exists here; differential tests compare nothing
/// without it, and say so ([`crate::zsh_oracle::exists`]).
#[must_use]
pub fn have_real_zsh() -> bool {
	crate::zsh_oracle::exists()
}

/// A shell process to start on a pty.
pub struct Spawn {
	program:    PathBuf,
	argv0:      Option<OsString>,
	args:       Vec<OsString>,
	env:        Vec<(OsString, OsString)>,
	rows:       u16,
	cols:       u16,
	cwd:        Option<PathBuf>,
	home:       PathBuf,
	home_dir:   tempfile::TempDir,
	rc:         Vec<(String, Vec<u8>)>,
	sync:       bool,
	/// The child's last step before exec ([`Self::child_step`]).
	child_step: Option<Arc<dyn Fn() -> io::Result<()> + Send + Sync>>,
}

/// The UTF-8 locale the shells run in (`LANG`): `C.UTF-8`, which glibc
/// 2.35 and later, musl and macOS 15 have, else `en_US.UTF-8`, for a
/// machine whose C library has no `C.UTF-8` (no run of these tests has
/// taken that branch yet). Both give these tests the same answers: with
/// `C.UTF-8` the whole pi-shell set passes alike with and without
/// `en_US.UTF-8` installed.
///
/// # Panics
///
/// When the machine has neither: zsh 5.9 would then show multibyte text as
/// bytes, and the comparisons would fail without saying why.
#[must_use]
pub fn utf8_locale() -> &'static str {
	static LOCALE: std::sync::LazyLock<&'static str> = std::sync::LazyLock::new(|| {
		[c"C.UTF-8", c"en_US.UTF-8"]
			.into_iter()
			.find(|name| {
				// SAFETY: newlocale takes a valid C string and no base locale;
				// a locale it returns is freed at once.
				let locale =
					unsafe { libc::newlocale(libc::LC_ALL_MASK, name.as_ptr(), std::ptr::null_mut()) };
				let found = !locale.is_null();
				if found {
					// SAFETY: a locale newlocale returned, freed once.
					unsafe { libc::freelocale(locale) };
				}
				found
			})
			.map(|name| name.to_str().expect("an ASCII locale name"))
			.expect("this machine has no UTF-8 locale (C.UTF-8 or en_US.UTF-8) to run zsh 5.9 in")
	});
	*LOCALE
}

impl Spawn {
	/// `program` with the hermetic environment (see the module docs), 24 ×
	/// 80.
	///
	/// # Panics
	///
	/// When the temporary home cannot be created, or its canonical path
	/// read.
	#[must_use]
	pub fn new(program: impl Into<PathBuf>) -> Self {
		let home_dir = tempfile::tempdir().expect("temporary HOME");
		let home = fs::canonicalize(home_dir.path()).expect("the temporary HOME's canonical path");
		let mut env = vec![
			(OsString::from("HOME"), home.as_os_str().to_owned()),
			(OsString::from("ZDOTDIR"), home.as_os_str().to_owned()),
			(OsString::from("TERM"), OsString::from("xterm-256color")),
			(OsString::from("LANG"), OsString::from(utf8_locale())),
		];
		if let Some(path) = std::env::var_os("PATH") {
			env.push((OsString::from("PATH"), path));
		}
		Self {
			program: program.into(),
			argv0: None,
			args: Vec::new(),
			env,
			rows: 24,
			cols: 80,
			cwd: None,
			home,
			home_dir,
			rc: Vec::new(),
			sync: false,
			child_step: None,
		}
	}

	/// obash invoked as `name` (`zsh`, `bash`, `sh`), without pi's extras:
	/// its commands come from `PATH`, as the real shell's do.
	#[must_use]
	pub fn obash_as(name: &str) -> Self {
		Self::obash_at(obash(), name)
	}

	/// [`Self::obash_as`] with the obash at `program`, for a test that runs
	/// another build of it.
	#[must_use]
	pub fn obash_at(program: impl Into<PathBuf>, name: &str) -> Self {
		Self::new(program).argv0(name).arg("--no-extras")
	}

	/// obash invoked as `zsh`.
	#[must_use]
	pub fn zsh() -> Self {
		Self::obash_as("zsh")
	}

	/// The real zsh ([`crate::zsh_oracle::path`]), invoked as `zsh`.
	#[must_use]
	pub fn real_zsh() -> Self {
		Self::new(crate::zsh_oracle::path()).argv0("zsh")
	}

	/// `argv[0]` (default: the program path).
	#[must_use]
	pub fn argv0(mut self, name: impl Into<OsString>) -> Self {
		self.argv0 = Some(name.into());
		self
	}

	/// One more argument.
	#[must_use]
	pub fn arg(mut self, arg: impl Into<OsString>) -> Self {
		self.args.push(arg.into());
		self
	}

	/// More arguments.
	#[must_use]
	pub fn args<I: IntoIterator<Item = S>, S: Into<OsString>>(mut self, args: I) -> Self {
		self.args.extend(args.into_iter().map(Into::into));
		self
	}

	/// Set (or replace) an environment variable.
	#[must_use]
	pub fn env(mut self, key: impl AsRef<OsStr>, value: impl AsRef<OsStr>) -> Self {
		let key = key.as_ref().to_owned();
		self.env.retain(|(k, _)| *k != key);
		self.env.push((key, value.as_ref().to_owned()));
		self
	}

	/// Remove an environment variable.
	#[must_use]
	pub fn env_remove(mut self, key: impl AsRef<OsStr>) -> Self {
		self.env.retain(|(k, _)| k != key.as_ref());
		self
	}

	/// The window size.
	#[must_use]
	pub const fn size(mut self, rows: u16, cols: u16) -> Self {
		self.rows = rows;
		self.cols = cols;
		self
	}

	/// The working directory (default: the runner's).
	#[must_use]
	pub fn cwd(mut self, dir: impl Into<PathBuf>) -> Self {
		self.cwd = Some(dir.into());
		self
	}

	/// A file written into the home directory (also `ZDOTDIR`) before the
	/// shell starts: `.zshrc`, `.zshenv`, `.bashrc`, `.profile`, a script.
	#[must_use]
	pub fn rc_file(mut self, name: &str, text: impl AsRef<[u8]>) -> Self {
		self.rc.push((name.to_owned(), text.as_ref().to_vec()));
		self
	}

	/// Have [`Self::spawn`] create the FIFO and write the
	/// [`ZLE_SYNC_SCRIPT`] that [`Pty::zle_sync`] needs.
	#[must_use]
	pub const fn zle_sync(mut self) -> Self {
		self.sync = true;
		self
	}

	/// A last step for the child between fork and exec, after it has taken
	/// the terminal; an error from it fails the spawn. It runs in the forked
	/// child of a threaded process, so it must make async-signal-safe calls
	/// only: no allocation, no lock.
	#[must_use]
	pub fn child_step(mut self, step: Arc<dyn Fn() -> io::Result<()> + Send + Sync>) -> Self {
		self.child_step = Some(step);
		self
	}

	/// The home directory, by its canonical path: on macOS `$TMPDIR` is
	/// under `/var`, a link to `/private/var`. A shell started there (no
	/// `PWD` in its environment) takes the physical directory as its own,
	/// and `%~` shortens it to `~` only when `HOME` names it the same way.
	#[must_use]
	pub fn home(&self) -> &Path {
		&self.home
	}

	/// Start the process (see the module docs).
	///
	/// # Errors
	///
	/// When the pty cannot be opened, a startup file written, or the
	/// program started.
	pub fn spawn(self) -> io::Result<Pty> {
		for (name, text) in &self.rc {
			fs::write(self.home.join(name), text)?;
		}
		let sync = if self.sync {
			let fifo = self.home.join(ZLE_SYNC_FIFO);
			let c_fifo = CString::new(fifo.as_os_str().as_bytes())?;
			// SAFETY: mkfifo reads a NUL-terminated path.
			if unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) } == -1 {
				return Err(io::Error::last_os_error());
			}
			// Opened read-write, the FIFO never waits for a writer nor
			// reads as end of file. The handler reads one request, answers
			// it on the terminal and leaves the display alone.
			let quoted = fifo.to_string_lossy().replace('\'', r"'\''");
			let script = format!(
				"exec {{_zle_sync_fd}}<>'{quoted}'\n_zle_sync() {{ local n; read -r -u $1 n; print \
				 -rn -- $'\\e{ZLE_SYNC_TAG}'$n$'\\a'; }}\nzle -F $_zle_sync_fd _zle_sync\n"
			);
			fs::write(self.home.join(ZLE_SYNC_SCRIPT), script)?;
			Some(fifo)
		} else {
			None
		};
		let (master, slave, tty_name) =
			tty::open_pty(Some(TtyInfo { rows: self.rows, cols: self.cols }))?;
		let mut cmd = Command::new(&self.program);
		if let Some(argv0) = &self.argv0 {
			cmd.arg0(argv0);
		}
		cmd.args(&self.args)
			.env_clear()
			.envs(self.env.iter().map(|(k, v)| (k, v)));
		if let Some(dir) = &self.cwd {
			cmd.current_dir(dir);
		}
		cmd.stdin(Stdio::from(slave.try_clone()?))
			.stdout(Stdio::from(slave.try_clone()?))
			.stderr(Stdio::from(slave));
		let step = self.child_step;
		// SAFETY: the hook only makes async-signal-safe calls (the signal
		// reset, setsid, ioctl, and the step, which its contract keeps so)
		// between fork and exec.
		unsafe {
			cmd.pre_exec(move || {
				every_signal_at_its_default();
				if libc::setsid() == -1 {
					return Err(io::Error::last_os_error());
				}
				// The ioctl request's integer type differs between platforms.
				let tiocsctty = libc::TIOCSCTTY as _;
				if libc::ioctl(0, tiocsctty, 0) == -1 {
					return Err(io::Error::last_os_error());
				}
				step.as_ref().map_or(Ok(()), |step| step())
			});
		}
		// Until it is handed over, a failure must not leave the shell running
		// on a pty that nobody reads.
		let started = Started(Some(cmd.spawn()?));
		drop(cmd);
		let shared = Arc::new(Shared::default());
		let reader = fs::File::from(master.try_clone()?);
		let sink = Arc::clone(&shared);
		thread::Builder::new()
			.name("pty-reader".into())
			.spawn(move || read_loop(reader, &sink))?;
		Ok(Pty {
			master: fs::File::from(master),
			tty: PathBuf::from(OsStr::from_bytes(&tty_name)),
			shared,
			fed: 0,
			mark: 0,
			screen: Screen::new(self.rows, self.cols),
			status: None,
			sync,
			syncs: 0,
			_home: self.home_dir,
			// Last: a panic in any field before it still kills and reaps the
			// child.
			child: started.keep(),
		})
	}
}

/// A child that [`Spawn::spawn`] started and has not handed over yet:
/// dropped before [`Self::keep`], it kills the child's session group and
/// reaps the child.
struct Started(Option<Child>);

impl Started {
	fn keep(mut self) -> Child {
		self.0.take().expect("a started child is handed over once")
	}
}

impl Drop for Started {
	fn drop(&mut self) {
		if let Some(child) = &mut self.0 {
			if let Ok(pid) = i32::try_from(child.id()) {
				// SAFETY: kill takes integer ids; the group is the session the
				// child leads.
				unsafe { libc::kill(-pid, libc::SIGKILL) };
			}
			let _ = child.wait();
		}
	}
}

/// Output collected by the reader thread.
#[derive(Default)]
struct Shared {
	/// Every byte read so far, and whether the terminal hung up.
	state: Mutex<(Vec<u8>, bool)>,
	more:  Condvar,
}

fn read_loop(mut master: fs::File, shared: &Shared) {
	let mut buf = [0u8; 8192];
	loop {
		match master.read(&mut buf) {
			Ok(0) | Err(_) => break,
			Ok(n) => {
				shared.state.lock().unwrap().0.extend_from_slice(&buf[..n]);
				shared.more.notify_all();
			},
		}
	}
	// Linux reports the hang-up of the last terminal-side descriptor as
	// EIO, macOS as end of file.
	shared.state.lock().unwrap().1 = true;
	shared.more.notify_all();
}

/// A running shell on a pty (see the module docs).
pub struct Pty {
	master: fs::File,
	/// The terminal side's device.
	tty:    PathBuf,
	child:  Child,
	shared: Arc<Shared>,
	/// Output bytes fed to the screen.
	fed:    usize,
	/// Output bytes [`Self::read_until`] consumed.
	mark:   usize,
	screen: Screen,
	status: Option<ExitStatus>,
	/// The [`Spawn::zle_sync`] FIFO.
	sync:   Option<PathBuf>,
	/// [`Self::zle_sync`] requests so far.
	syncs:  u64,
	_home:  tempfile::TempDir,
}

impl Pty {
	/// The process id (also its process group and session).
	#[must_use]
	pub fn pid(&self) -> i32 {
		i32::try_from(self.child.id()).unwrap_or(i32::MAX)
	}

	/// Type `bytes` (keys: `"\r"` is Enter, `"\x03"` Ctrl-C).
	///
	/// # Errors
	///
	/// When the terminal cannot be written.
	pub fn write(&mut self, bytes: impl AsRef<[u8]>) -> io::Result<()> {
		self.master.write_all(bytes.as_ref())?;
		self.master.flush()
	}

	/// Type `keys` one byte at a time, `delay` apart (a typist, for readers
	/// that must see keys arrive separately).
	///
	/// # Errors
	///
	/// When the terminal cannot be written.
	pub fn type_keys(&mut self, keys: impl AsRef<[u8]>, delay: Duration) -> io::Result<()> {
		for &b in keys.as_ref() {
			self.write([b])?;
			thread::sleep(delay);
			self.pump()?;
		}
		Ok(())
	}

	/// Feed new output to the screen and answer its requests.
	fn pump(&mut self) -> io::Result<()> {
		let fresh = {
			let state = self.shared.state.lock().unwrap();
			state.0[self.fed..].to_vec()
		};
		self.fed += fresh.len();
		self.screen.feed(&fresh);
		let replies = self.screen.take_replies();
		if !replies.is_empty() {
			self.write(replies)?;
		}
		Ok(())
	}

	/// Wait until `done` holds for the output so far and the hang-up flag,
	/// or `timeout`; feeds the screen meanwhile.
	fn wait_output(
		&mut self,
		timeout: Duration,
		mut done: impl FnMut(&[u8], bool, &Screen) -> bool,
	) -> io::Result<()> {
		let deadline = Instant::now() + timeout;
		loop {
			self.pump()?;
			{
				let state = self.shared.state.lock().unwrap();
				if done(&state.0, state.1, &self.screen) {
					return Ok(());
				}
				let now = Instant::now();
				if now >= deadline {
					drop(state);
					return Err(self.timeout("output"));
				}
				// Wake on new output, or every 20 ms for the screen.
				let wait = (deadline - now).min(Duration::from_millis(20));
				let _ = self.shared.more.wait_timeout(state, wait).unwrap();
			}
		}
	}

	fn timeout(&self, what: &str) -> io::Error {
		io::Error::new(
			io::ErrorKind::TimedOut,
			format!(
				"timed out waiting for {what}\n--- output ---\n{}\n--- screen ---\n{}",
				self.output(),
				self.screen.contents()
			),
		)
	}

	/// Wait for `pattern` in the output after what earlier calls consumed;
	/// the output up to and including it (consumed).
	///
	/// # Errors
	///
	/// `TimedOut` (with the output so far) when it does not appear in time.
	pub fn read_until(
		&mut self,
		pattern: impl AsRef<[u8]>,
		timeout: Duration,
	) -> io::Result<String> {
		let pattern = pattern.as_ref();
		let mark = self.mark;
		let mut end = None;
		self
			.wait_output(timeout, |out, _, _| {
				end = out[mark.min(out.len())..]
					.windows(pattern.len().max(1))
					.position(|w| w == pattern)
					.map(|i| mark + i + pattern.len());
				end.is_some()
			})
			.map_err(|_| self.timeout(&format!("{:?}", String::from_utf8_lossy(pattern))))?;
		let end = end.unwrap_or(mark);
		self.mark = end;
		let state = self.shared.state.lock().unwrap();
		Ok(String::from_utf8_lossy(&state.0[mark..end]).into_owned())
	}

	/// [`Self::read_until`], failing once `repeated` came more than `bound`
	/// times since the mark before `pattern` did: a shell that prints it
	/// without end (a loop) fails by that count, long before the timeout.
	///
	/// # Errors
	///
	/// `Other` (with the output so far) past the bound; `TimedOut` as
	/// [`Self::read_until`].
	pub fn read_until_bounded(
		&mut self,
		pattern: impl AsRef<[u8]>,
		repeated: impl AsRef<[u8]>,
		bound: usize,
		timeout: Duration,
	) -> io::Result<String> {
		let (pattern, repeated) = (pattern.as_ref(), repeated.as_ref());
		let mark = self.mark;
		let mut over = None;
		self
			.wait_output(timeout, |out, _, _| {
				let fresh = &out[mark.min(out.len())..];
				let seen = fresh
					.windows(repeated.len().max(1))
					.filter(|w| *w == repeated)
					.count();
				if seen > bound {
					over = Some(seen);
					return true;
				}
				fresh.windows(pattern.len().max(1)).any(|w| w == pattern)
			})
			.map_err(|_| self.timeout(&format!("{:?}", String::from_utf8_lossy(pattern))))?;
		if let Some(seen) = over {
			let out = self.shared.state.lock().unwrap().0.clone();
			let tail = String::from_utf8_lossy(&out[out.len().saturating_sub(2000)..]);
			return Err(io::Error::other(format!(
				"{seen} times {:?} before {:?}, more than {bound}\n--- output (tail) ---\n{tail}",
				String::from_utf8_lossy(repeated),
				String::from_utf8_lossy(pattern),
			)));
		}
		self.read_until(pattern, timeout)
	}

	/// Wait for any output after what earlier calls consumed; that output
	/// (consumed).
	///
	/// # Errors
	///
	/// `TimedOut` (with the output so far) when none comes in time.
	pub fn read_some(&mut self, timeout: Duration) -> io::Result<String> {
		let mark = self.mark;
		let mut end = mark;
		self
			.wait_output(timeout, |out, _, _| {
				end = out.len();
				end > mark
			})
			.map_err(|_| self.timeout("output after the last read"))?;
		self.mark = end;
		let state = self.shared.state.lock().unwrap();
		Ok(String::from_utf8_lossy(&state.0[mark..end]).into_owned())
	}

	/// Wait until the rendered screen satisfies `cond`.
	///
	/// # Errors
	///
	/// `TimedOut` (with the output and screen) when it does not in time.
	pub fn wait_screen(
		&mut self,
		timeout: Duration,
		mut cond: impl FnMut(&Screen) -> bool,
	) -> io::Result<()> {
		self.wait_output(timeout, |_, _, screen| cond(screen))
	}

	/// Wait until the screen shows `text` somewhere.
	///
	/// # Errors
	///
	/// As [`Self::wait_screen`].
	pub fn wait_screen_contains(&mut self, text: &str, timeout: Duration) -> io::Result<()> {
		self.wait_screen(timeout, |s| s.contents().contains(text))
	}

	/// Wait until the program has disabled canonical mode and echo: a line
	/// editor, rather than the kernel's line discipline, handles the keys.
	///
	/// # Errors
	///
	/// When the terminal's modes cannot be read, or `TimedOut` (with the
	/// output so far).
	pub fn wait_raw(&mut self, timeout: Duration) -> io::Result<()> {
		let term = self.open_tty()?;
		let deadline = Instant::now() + timeout;
		loop {
			self.pump()?;
			// The terminal side's modes: a pty's other side has its own on
			// Linux.
			let attrs = tty::attrs(term.as_raw_fd())?;
			if !attrs.get(TermFlag::Icanon) && !attrs.get(TermFlag::Echo) {
				return Ok(());
			}
			if Instant::now() >= deadline {
				return Err(self.timeout("non-canonical mode with echo disabled"));
			}
			thread::sleep(Duration::from_millis(5));
		}
	}

	/// Wait until the program has read every key typed so far and blocks
	/// again ([`wait_blocked`]): the next key then reaches a reader that
	/// waits for it, as a typist's does.
	///
	/// # Errors
	///
	/// `TimedOut` when the keys stay unread.
	pub fn wait_keys_taken(&mut self, timeout: Duration) -> io::Result<()> {
		let term = self.open_tty()?;
		let deadline = Instant::now() + timeout;
		loop {
			self.pump()?;
			if keys_unread(&term)? == Some(0) {
				break;
			}
			if Instant::now() >= deadline {
				return Err(self.timeout("the program to read the keys"));
			}
			thread::sleep(Duration::from_millis(5));
		}
		wait_blocked(self.pid());
		Ok(())
	}

	/// Wait until the shell has handled every key typed so far and its line
	/// editor waits for the next one, the display up to date (needs
	/// [`Spawn::zle_sync`] and the shell to have sourced
	/// [`ZLE_SYNC_SCRIPT`]).
	///
	/// Once the shell has read the keys, a request goes to the FIFO. ZLE
	/// serves `zle -F` handlers only while it waits for a key and none is
	/// typed, so the answer comes after the work the keys started (a
	/// completion function, a command line) and its output. The terminal
	/// modes are the shell's own business then: zsh 5.9 waits for the key
	/// after a listing longer than the screen in cooked, echoing mode.
	///
	/// # Errors
	///
	/// When there is no FIFO or no shell has it open, or `TimedOut` (with
	/// the output so far) when the answer does not come in time.
	pub fn zle_sync(&mut self, timeout: Duration) -> io::Result<()> {
		let Some(fifo) = self.sync.clone() else {
			return Err(io::Error::other("zle_sync needs Spawn::zle_sync"));
		};
		let deadline = Instant::now() + timeout;
		// The shell reads each key before its next wait: were keys still
		// queued, it could see the request before them.
		let term = self.open_tty()?;
		loop {
			self.pump()?;
			if keys_unread(&term)? == Some(0) {
				break;
			}
			if Instant::now() >= deadline {
				return Err(self.timeout("the shell to read the keys"));
			}
			thread::sleep(Duration::from_millis(5));
		}
		drop(term);
		self.syncs += 1;
		let mut request = fs::OpenOptions::new()
			.write(true)
			.custom_flags(libc::O_NONBLOCK)
			.open(&fifo)
			.map_err(|e| {
				io::Error::new(
					e.kind(),
					format!("{}: {e} (is ~/{ZLE_SYNC_SCRIPT} sourced?)", fifo.display()),
				)
			})?;
		request.write_all(format!("{}\n", self.syncs).as_bytes())?;
		drop(request);
		let answer = format!("\x1b{ZLE_SYNC_TAG}{}\x07", self.syncs);
		self
			.read_until(answer, deadline.saturating_duration_since(Instant::now()))
			.map(drop)
	}

	/// Type `text` and wait until the line editor has handled it
	/// ([`Self::zle_sync`]): the keys up to and including each `\r` in one
	/// write, then the wait, so the line a `\r` accepts has run before the
	/// next keys come, as it had for a typist. Keys still unread while the
	/// shell runs a line can be echoed by the terminal: on macOS obash's
	/// screen showed the keys after an accepted line echoed in front of its
	/// output, zsh's did not, and on Linux neither did.
	///
	/// # Errors
	///
	/// As [`Self::write`] and [`Self::zle_sync`].
	pub fn type_lines(&mut self, text: &str, timeout: Duration) -> io::Result<()> {
		if text.is_empty() {
			return self.zle_sync(timeout);
		}
		for line in text.split_inclusive('\r') {
			self.write(line)?;
			self.zle_sync(timeout)?;
		}
		Ok(())
	}

	/// The terminal side, opened anew (not as a controlling terminal) to
	/// query it.
	fn open_tty(&self) -> io::Result<fs::File> {
		fs::OpenOptions::new()
			.read(true)
			.custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
			.open(&self.tty)
	}

	/// The screen, with all output so far.
	///
	/// # Panics
	///
	/// When an answer to the program cannot be written.
	pub fn screen(&mut self) -> &Screen {
		self.pump().expect("answering the terminal");
		&self.screen
	}

	/// The screen as the last wait or [`Self::screen`] left it, without the
	/// output that came since.
	#[must_use]
	pub const fn last_screen(&self) -> &Screen {
		&self.screen
	}

	/// Every output byte so far, lossily decoded.
	#[must_use]
	pub fn output(&self) -> String {
		String::from_utf8_lossy(&self.shared.state.lock().unwrap().0).into_owned()
	}

	/// Resize the screen model, then the terminal (the kernel sends
	/// `SIGWINCH` to its foreground process group): what the shell draws
	/// for the new size meets a model of that size. Call it when the shell
	/// waits with all its output read ([`Self::zle_sync`]): output written
	/// before the resize and read after it would be drawn at the new size.
	/// (Resizing the terminal first let a fast shell's redraw for the new
	/// size be fed to the model at the old one.)
	///
	/// # Errors
	///
	/// When the size cannot be set.
	pub fn resize(&mut self, rows: u16, cols: u16) -> io::Result<()> {
		self.pump()?;
		self.screen.resize(rows, cols);
		tty::set_window_size(self.master.as_raw_fd(), TtyInfo { rows, cols })
	}

	/// Send `signal` to the shell's process.
	///
	/// # Errors
	///
	/// When `kill` fails.
	pub fn signal(&self, signal: i32) -> io::Result<()> {
		// SAFETY: kill takes integer ids.
		if unsafe { libc::kill(self.pid(), signal) } == -1 {
			return Err(io::Error::last_os_error());
		}
		Ok(())
	}

	/// The terminal's foreground process group read from the shell, the
	/// session leader, alone ([`controlling_foreground_group`]: the `tpgid`
	/// of its `/proc/PID/stat`); `None` where it gives none (off Linux, or
	/// the shell is gone).
	#[must_use]
	pub fn foreground_group_of_the_session_leader(&self) -> Option<i32> {
		controlling_foreground_group(self.pid())
	}

	/// The terminal's foreground process group read on the master alone
	/// (`tcgetpgrp`): `None` where the master does not answer (gVisor).
	///
	/// # Errors
	///
	/// When the master answers neither a group nor `ENOTTY`.
	pub fn foreground_group_on_the_master(&self) -> io::Result<Option<i32>> {
		match tty::foreground(self.master.as_raw_fd()) {
			Ok(group) => Ok(Some(group)),
			Err(e) if e.raw_os_error() == Some(libc::ENOTTY) => Ok(None),
			Err(e) => Err(e),
		}
	}

	/// Wait until `programs` all run in the terminal's foreground process
	/// group, a job's and not the shell's: the command just typed has
	/// started every process the keys `^Z` and `^C` are meant to signal, and
	/// a job `fg` resumed has the terminal (zsh's `bin_fg` prints the
	/// `running` line before `attachtty`, so the job runs before it has
	/// it). The group is read on the master, else from the session leader
	/// ([`foreground_group`]), which answers on every kernel the checks run
	/// on (Linux and macOS on the master, gVisor from `/proc`); a poll that
	/// reads none does not satisfy the wait.
	///
	/// # Errors
	///
	/// When the master answers an error other than `ENOTTY`, or `TimedOut`
	/// (with the output so far).
	pub fn wait_job_running(&mut self, programs: &[&str], timeout: Duration) -> io::Result<()> {
		let what = format!("{programs:?} running in the terminal's foreground");
		let shell = self.pid();
		self.wait_processes(timeout, &what, |fg, procs| {
			fg.is_some_and(|group| {
				group != shell
					&& programs.iter().all(|p| {
						procs
							.iter()
							.any(|q| q.pgid == group && !q.stopped && q.comm == *p)
					})
			})
		})
	}

	/// Wait until no process the shell started is left (dead processes the
	/// shell has not reaped yet are still listed, as zombies).
	///
	/// # Errors
	///
	/// `TimedOut` (with the output so far).
	pub fn wait_processes_gone(&mut self, timeout: Duration) -> io::Result<()> {
		self.wait_processes(timeout, "every process the shell started to be reaped", |_, procs| {
			procs.is_empty()
		})
	}

	/// Wait until `done` holds for the terminal's foreground process group
	/// (`None` where it cannot be read: [`foreground_group`]) and the
	/// processes the shell started (its descendants).
	fn wait_processes(
		&mut self,
		timeout: Duration,
		what: &str,
		mut done: impl FnMut(Option<i32>, &[Proc]) -> bool,
	) -> io::Result<()> {
		let deadline = Instant::now() + timeout;
		loop {
			self.pump()?;
			let fg = foreground_group(&self.master, self.pid())?;
			if done(fg, &descendants(self.pid())?) {
				return Ok(());
			}
			if Instant::now() >= deadline {
				return Err(self.timeout(what));
			}
			thread::sleep(Duration::from_millis(5));
		}
	}

	/// The terminal's modes now (as the shell left them).
	///
	/// # Errors
	///
	/// When they cannot be read.
	pub fn termios(&self) -> io::Result<omp_shell::bash::Termios> {
		tty::attrs(self.master.as_raw_fd())
	}

	/// Wait for the shell to exit (its output is fed to the screen).
	///
	/// # Errors
	///
	/// `TimedOut` (with the output so far) when it is still running.
	pub fn wait(&mut self, timeout: Duration) -> io::Result<ExitStatus> {
		let deadline = Instant::now() + timeout;
		loop {
			self.pump()?;
			if let Some(status) = self.status {
				return Ok(status);
			}
			if let Some(status) = self.child.try_wait()? {
				self.status = Some(status);
				// Let the reader drain what the shell wrote last.
				let _ = self.wait_output(Duration::from_millis(500), |_, hung_up, _| hung_up);
				self.pump()?;
				return Ok(status);
			}
			if Instant::now() >= deadline {
				return Err(self.timeout("the exit"));
			}
			thread::sleep(Duration::from_millis(10));
		}
	}
}

impl Drop for Pty {
	fn drop(&mut self) {
		if self.status.is_none() {
			// SAFETY: kill takes integer ids; the group is the session the
			// child leads.
			unsafe { libc::kill(-self.pid(), libc::SIGKILL) };
			let _ = self.child.wait();
		}
	}
}

/// The foreground process group of the terminal whose master is `master`
/// (`tcgetpgrp`), else the group the session leader `shell` has its
/// terminal's foreground as ([`controlling_foreground_group`]); `None`
/// where neither answers.
///
/// gVisor (GKE Sandbox) gives `ENOTTY` for `TIOCGPGRP` on any descriptor of
/// a terminal that is not the caller's controlling terminal, the master
/// included (`ThreadGroup::ForegroundProcessGroup`,
/// `pkg/sentry/kernel/thread_group.go`), where Linux answers on the master
/// to anyone holding it. It is the same fact either way: Linux's `tpgid`
/// is `tcgetpgrp` of the process's controlling terminal
/// (`fs/proc/array.c`), and gVisor's is the foreground group of that
/// terminal's session (`ThreadGroup::ControllingTTYStat`). Measured for one
/// pty whose session runs a foreground `sleep`: on the runner's kernel both
/// readings are the job's group; under runsc release-20261116.0 (systrap),
/// as root and as uid 1000, the master gives `ENOTTY` (errno 25) and
/// `tpgid` is the job's group.
fn foreground_group(master: &fs::File, shell: i32) -> io::Result<Option<i32>> {
	match tty::foreground(master.as_raw_fd()) {
		Ok(group) => Ok(Some(group)),
		Err(e) if e.raw_os_error() == Some(libc::ENOTTY) => Ok(controlling_foreground_group(shell)),
		Err(e) => Err(e),
	}
}

/// The foreground process group of `pid`'s controlling terminal, the
/// `tpgid` field of `/proc/PID/stat`: `None` where the process is gone, has
/// no controlling terminal, or its terminal has no foreground group.
#[cfg(target_os = "linux")]
fn controlling_foreground_group(pid: i32) -> Option<i32> {
	// `PID (COMM) STATE PPID PGRP SESSION TTY_NR TPGID …`; COMM may hold
	// spaces, so the fields are read after its closing parenthesis.
	let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
	let rest: Vec<&str> = stat[stat.rfind(')')? + 1..].split_whitespace().collect();
	let terminal: i32 = rest.get(4)?.parse().ok()?;
	let group: i32 = rest.get(5)?.parse().ok()?;
	(terminal != 0 && group > 0).then_some(group)
}

/// Off Linux there is no `/proc/PID/stat` to read it from; the master
/// answers there.
#[cfg(not(target_os = "linux"))]
const fn controlling_foreground_group(_pid: i32) -> Option<i32> {
	None
}

/// A process a shell started ([`descendants`]).
#[derive(Debug)]
struct Proc {
	/// Its process group.
	pgid:    i32,
	/// Stopped (by a signal).
	stopped: bool,
	/// Its command name (the program file's name, at most 15 bytes).
	comm:    String,
}

/// The processes below `pid`: its children, theirs, and so on. Linux lists
/// each thread's children in `/proc/PID/task/TID/children`; where the
/// kernel has no such file for `pid`, every process's parent is read from
/// its `/proc/PID/stat` instead.
///
/// # Errors
///
/// When `pid`'s children cannot be read: an empty list would read as
/// "nothing left".
#[cfg(target_os = "linux")]
fn descendants(pid: i32) -> io::Result<Vec<Proc>> {
	match fs::metadata(format!("/proc/{pid}/task/{pid}/children")) {
		Ok(_) => {},
		Err(e) if e.kind() == io::ErrorKind::NotFound => return descendants_by_parent(pid),
		Err(e) => return Err(e),
	}
	let mut out = Vec::new();
	let mut todo = vec![pid];
	while let Some(p) = todo.pop() {
		// A process below the shell may have exited meanwhile, and so may a
		// thread of any of them; of the shell's own, one must be read.
		let Ok(tasks) = fs::read_dir(format!("/proc/{p}/task")) else {
			continue;
		};
		let mut read_one = false;
		for task in tasks.flatten() {
			let Ok(kids) = fs::read_to_string(task.path().join("children")) else {
				continue;
			};
			read_one = true;
			for kid in kids
				.split_whitespace()
				.filter_map(|k| k.parse::<i32>().ok())
			{
				if let Some((proc, _)) = proc_stat(kid) {
					out.push(proc);
					todo.push(kid);
				}
			}
		}
		if p == pid && !read_one && fs::metadata(format!("/proc/{pid}")).is_ok() {
			return Err(io::Error::other(format!("no /proc/{pid}/task/*/children could be read")));
		}
	}
	Ok(out)
}

/// [`descendants`] from every process's parent (`/proc/PID/stat`).
#[cfg(target_os = "linux")]
fn descendants_by_parent(pid: i32) -> io::Result<Vec<Proc>> {
	let mut by_parent: std::collections::HashMap<i32, Vec<(i32, Proc)>> =
		std::collections::HashMap::new();
	for entry in fs::read_dir("/proc")?.flatten() {
		let Some(p) = entry
			.file_name()
			.to_str()
			.and_then(|n| n.parse::<i32>().ok())
		else {
			continue;
		};
		if let Some((proc, parent)) = proc_stat(p) {
			by_parent.entry(parent).or_default().push((p, proc));
		}
	}
	let mut out = Vec::new();
	let mut todo = vec![pid];
	while let Some(p) = todo.pop() {
		for (kid, proc) in by_parent.remove(&p).unwrap_or_default() {
			out.push(proc);
			todo.push(kid);
		}
	}
	Ok(out)
}

/// Wait until process `pid` and every process below it is blocked,
/// stopped or gone. A shell then waits (in `waitpid`, or reading its
/// terminal), and so does each subshell, stage or command of it, so a
/// signal sent now comes after each set its wait up. bash 5.2.21 acts on a
/// terminating signal that comes before it blocks only once the wait ends,
/// or at once; on a loaded machine a signal sent at the caller's other
/// fact (a file the command made, a prompt on the screen) came that early,
/// to bash, to a subshell inside the `fork` of its command (`make_child`
/// blocks `INT` there, and the new command never gets it), or to a stage
/// it had forked that had not yet reset its traps (which then runs the
/// EXIT trap itself). A caller whose shell runs shell code that never
/// blocks does not wait so ([`wait_until_it_waits`]). Bounded as every
/// wait ([`TIMEOUT`]): then it fails, naming the processes still running.
///
/// A wait that returns at once is no wait: where a caller gets the promise
/// on one platform and nothing on another, a signal lands at an arbitrary
/// point of the command there, and a command that polls (a loop around
/// `/bin/sleep 0.01`) takes an `INT` as its own child's business — the
/// macOS failures of `process_signals`'
/// `bash_acts_on_int_only_once_its_foreground_command_died_of_it`,
/// 10 of 40 runs at Cut18 where the Linux legs of the same trees showed
/// none.
///
/// What it proves, read per platform (`still::look_itself`):
/// - Every thread of each process was blocked at one instant. Each look reads
///   every thread's state and its count of context switches (Linux:
///   `/proc/PID/task/TID/stat` and `status`; macOS: `pti_numrunning` and
///   `pti_csw` of the task), and the second, [`still::LOOK_GAP`] or more after
///   the first, finds every thread blocked with the count the first read: each
///   was blocked all through the span between them. One look is no moment when
///   all were blocked: a thread read asleep can be woken by one read later,
///   asleep again by then. On Linux the looks set each obash's engine apart
///   (`still::Looks::take`): its park times out every 50 ms while the shell
///   idles, so on a busy CPU its count moves between any two looks. The second
///   look reads it first, before every other thread, and must find it in its
///   park, then again in its place with the same count; every other thread is
///   read after that first read, with the count of the look before. So when the
///   first reads end every thread of the tree is blocked and each engine is in
///   its park, and a thread an engine woke before its second read fails the
///   look. An engine may have run within the span: [`wait_blocked_window`]
///   proves the span itself.
/// - On Linux, an obash is parked, not in the launcher window: its engine
///   thread is blocked in the `poll` it parks in
///   (`/proc/PID/task/PID/syscall`). At each spawn that thread waits on a futex
///   in `Launcher::run` while the launcher thread (`serve`, `launch`) finishes
///   the spawn of a program that has already run, before obash's wait for it
///   begins (`wait_starts`, `bash/vm/command.rs`); every thread can be asleep
///   then, which still looks cannot tell from the wait. That window is all the
///   `poll` excludes: the engine parks in the same `poll` for any blocked step
///   (`process::wait_runnable`), also a spawn whose program the kernel refused
///   as busy (`ETXTBSY`, `Started::Busy`, `sys/spawn/mod.rs`), which waits on a
///   timer before its next try with no process started yet. No program a test
///   of these runs runs is open for writing, so no such spawn comes before its
///   wait there. An obash is the product build or the runner's test-support
///   build (`still::is_obash`); another build is looked at as any process is,
///   its engine neither held to its park nor set apart.
///
/// Under gVisor neither holds past the round-1 promise, every thread
/// blocked at each read: it counts no context switches (each count reads
/// 0) and has no `syscall` file (`still::switches_absent`,
/// `still::calls_absent`). Every caller (`process_signals`' INT test among
/// them) has only that there; a signal that comes early there is a flaky
/// failure, not a false pass. So there one look that finds every thread
/// blocked ends the wait (`still::Looks::take`): a second look would see
/// only the threads and their `sched_yield` calls, and require them the
/// same, which a command that polls (a new `/bin/sleep` each 10 ms) does
/// not keep for two looks of gVisor's `/proc`. On macOS the first holds
/// with `pti_csw`, which XNU sums one thread at a time, and the second has
/// no reading (no wait channel in `proc_threadinfo`); obash spawns on its
/// engine thread there, with no handoff before its wait. macOS reads no
/// thread's count alone, so no engine is set apart there: an idle obash on
/// a CPU so busy that two looks come more than 50 ms apart does not settle.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn wait_blocked(pid: i32) {
	wait_looks(pid, still::Looks::instant(), true);
}

/// Wait until two looks at `pid` and below prove every thread blocked all
/// through the span between them, each obash's engine too, and return that
/// span, from the end of the first look to the start of the second, in
/// `CLOCK_MONOTONIC` nanoseconds ([`now`]); where no context switch is
/// counted (gVisor), the span of its one last look, which proves each
/// thread blocked only at its own read. The looks are [`wait_blocked`]'s,
/// but they compare every thread's count, an engine's too: an idle obash,
/// whose engine's park times out every 50 ms, ends this wait only where two
/// looks come within one of those 50 ms. Bounded as [`wait_blocked`].
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn wait_blocked_window(pid: i32) -> (u64, u64) {
	wait_looks(pid, still::Looks::default(), true)
}

/// Two looks at `pid` and below, `gap` apart, as [`wait_blocked_window`]
/// takes them, every thread's count compared: the still moment they prove,
/// if any. Where context switches are counted, none for a process whose
/// counts move between the two looks; where they are not (gVisor), the
/// second look's own span once it finds every thread blocked.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[must_use]
pub fn two_looks(pid: i32, gap: Duration) -> Option<(u64, u64)> {
	let mut looks = still::Looks::default();
	let _ = looks.take(pid, true);
	std::thread::sleep(gap);
	looks.take(pid, true).0
}

/// [`wait_blocked`] for `pid` and below, `pid` held to obash's park
/// whatever program it runs: its first thread blocked in `poll` (Linux),
/// and set apart as an obash's engine is. The span its two last looks
/// prove: each thread but the engines (`pid`'s first thread and each
/// obash's) blocked all through it, and each engine in its park at its end
/// (`still::Looks::take`); where no context switch is counted (gVisor), the
/// span of its one last look, each thread blocked at its own read.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn wait_parked(pid: i32) -> (u64, u64) {
	wait_looks(pid, still::Looks::parked(pid), true)
}

/// Look at `pid` (and below with `below`) until two looks in a row make a
/// still moment ([`still::Looks::take`]), bounded by [`TIMEOUT`].
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn wait_looks(pid: i32, mut looks: still::Looks, below: bool) -> (u64, u64) {
	let deadline = Instant::now() + TIMEOUT;
	loop {
		let (window, running) = looks.take(pid, below);
		if let Some(window) = window {
			return window;
		}
		assert!(
			Instant::now() < deadline,
			"after {TIMEOUT:?}, still running below {pid} (pid, state, name), or none running in two \
			 looks with no thread switched between them but an engine the looks set apart: \
			 {running:?}"
		);
		std::thread::sleep(if running.is_empty() {
			still::LOOK_GAP
		} else {
			still::RUN_PAUSE
		});
	}
}

/// `wait_blocked` where no process state can be read: it returns at once,
/// and the caller's signal has only the command's own time bound.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub const fn wait_blocked(_pid: i32) {}

/// Wait until process `pid`, a shell, waits for the copies of itself it
/// forked (a subshell, a pipeline stage, a command substitution): it is
/// blocked (in `waitpid`, or reading a substitution's output), stopped or
/// gone, whatever those copies run; or it has no such copy. A copy is a
/// child that runs the shell's own program, read again at each look: a
/// shell that runs a subshell in its own process (obash) has none but a
/// child between its `fork` and `exec` (a spawn in flight), which is no
/// copy once it has `exec`ed. bash takes a signal that comes between the
/// `fork` of a command and its `wait_for` as one that came while it ran
/// shell code (it dies of an `INT` at once, where in `wait_for` it acts on
/// one only once the command has died of it); on a loaded machine a signal
/// sent once the command has made a file came that early. [`wait_blocked`]
/// waits in vain for a command of shell code that never blocks. Bounded as
/// every wait ([`TIMEOUT`]). The program a process runs is read per
/// platform ([`program_path`]).
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn wait_until_it_waits(pid: i32) {
	let deadline = Instant::now() + TIMEOUT;
	let Some(program) = program_path(pid) else {
		return;
	};
	// Looks as [`wait_blocked`] takes them: two with the same switch counts,
	// an obash's engine set apart, where a sleep's switches are counted;
	// under gVisor, which counts only a thread's `sched_yield` calls, not the
	// switch of a sleep or a blocking wait ([`switches_absent`]), one look
	// that finds every thread blocked, which proves each thread blocked only
	// at its own read.
	let mut looks = still::Looks::instant();
	loop {
		let copies: Vec<i32> = children(pid)
			.into_iter()
			.filter(|&kid| program_path(kid).is_some_and(|p| p == program))
			.collect();
		if copies.is_empty() {
			return;
		}
		let (window, running) = looks.take(pid, false);
		if window.is_some() {
			return;
		}
		assert!(
			Instant::now() < deadline,
			"after {TIMEOUT:?}, {pid} still runs, not waiting for its copies {copies:?} (pid, state, \
			 name): {running:?}"
		);
		std::thread::sleep(if running.is_empty() {
			still::LOOK_GAP
		} else {
			still::RUN_PAUSE
		});
	}
}

/// `wait_until_it_waits` where no process state can be read: it returns at
/// once.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub const fn wait_until_it_waits(_pid: i32) {}

/// The program process `pid` runs (`/proc/PID/exe`); `None` where it
/// cannot be read, which is a process that has gone and anything else
/// that refuses the read.
#[cfg(target_os = "linux")]
fn program_path(pid: i32) -> Option<std::path::PathBuf> {
	fs::read_link(format!("/proc/{pid}/exe")).ok()
}

/// Wait until the shell `pid` blocks, before a key the terminal turns
/// into a signal (`^C`): a shell still running then (returning from a
/// `zle -F` handler) can leave the signal unanswered. On Linux this is
/// [`wait_blocked`]. On macOS, until none of its threads runs
/// (`pti_numrunning` of `proc_pidinfo`'s `PROC_PIDTASKINFO`) in two looks
/// with its context switches (`pti_csw`) unchanged, as [`wait_blocked`]
/// takes them. Bounded as every wait ([`TIMEOUT`]): then it fails.
/// Elsewhere it returns at once.
#[cfg(target_os = "linux")]
pub fn wait_shell_blocked(pid: i32) {
	wait_blocked(pid);
}

/// [`wait_shell_blocked`] on macOS.
#[cfg(target_os = "macos")]
pub fn wait_shell_blocked(pid: i32) {
	wait_looks(pid, still::Looks::instant(), false);
}

/// The threads of `pid` running now (`pti_numrunning` of `proc_pidinfo`'s
/// `PROC_PIDTASKINFO`); `None` where that cannot be read: a process that
/// has gone, a zombie whose task is gone, and anything else that refuses
/// the read. macOS's reading of blocked, which each thread's
/// `/proc/PID/task/TID/stat` gives on Linux.
#[cfg(target_os = "macos")]
fn running_threads(pid: i32) -> Option<i32> {
	let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::zeroed();
	let want = libc::c_int::try_from(std::mem::size_of::<libc::proc_taskinfo>()).unwrap_or(0);
	// SAFETY: `info` has room for one `proc_taskinfo`.
	let got =
		unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, info.as_mut_ptr().cast(), want) };
	// SAFETY: proc_pidinfo filled it when it returned its size.
	(got == want).then(|| unsafe { info.assume_init() }.pti_numrunning)
}

/// [`wait_shell_blocked`] elsewhere: no process state to read.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub const fn wait_shell_blocked(_pid: i32) {}

/// Each of `pid` and the processes below it that is running or in an
/// uninterruptible wait (state `R` or `D`), into `out` with its state and
/// name ([`wait_blocked`]); one gone is none.
#[cfg(target_os = "linux")]
fn running_below(pid: i32, out: &mut Vec<(i32, String, String)>) {
	if running_itself(pid, out) {
		for kid in children(pid) {
			running_below(kid, out);
		}
	}
}

/// `pid`, into `out` with the id, state and name of each thread of it that
/// is running or in an uninterruptible wait (state `R` or `D`); whether it
/// is there at all ([`wait_until_it_waits`], [`running_below`]). Each
/// thread, not only the first one, whose state `/proc/PID/stat` gives:
/// obash's thread waits on a futex (`S`) while its launcher thread
/// finishes the spawn of a command that has already started, before obash
/// begins its wait for that command.
#[cfg(target_os = "linux")]
fn running_itself(pid: i32, out: &mut Vec<(i32, String, String)>) -> bool {
	let Ok(tasks) = fs::read_dir(format!("/proc/{pid}/task")) else {
		return false;
	};
	for task in tasks.flatten() {
		// A thread may have ended meanwhile.
		let Ok(stat) = fs::read_to_string(task.path().join("stat")) else {
			continue;
		};
		let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else {
			continue;
		};
		let state = stat[close + 1..].split_whitespace().next().unwrap_or("");
		if matches!(state, "R" | "D") {
			let tid = task
				.file_name()
				.to_str()
				.and_then(|t| t.parse().ok())
				.unwrap_or(pid);
			out.push((tid, state.to_owned(), stat[open + 1..close].to_owned()));
		}
	}
	true
}

/// The children of `pid`: each of its threads' `children` file, or, where
/// `/proc` has none, a scan of every process's parent.
#[cfg(target_os = "linux")]
pub fn children(pid: i32) -> Vec<i32> {
	let Ok(tasks) = fs::read_dir(format!("/proc/{pid}/task")) else {
		return Vec::new();
	};
	let mut out = Vec::new();
	for task in tasks.flatten() {
		match fs::read_to_string(task.path().join("children")) {
			Ok(list) => out.extend(
				list
					.split_whitespace()
					.filter_map(|c| c.parse::<i32>().ok()),
			),
			Err(e) if e.kind() == io::ErrorKind::NotFound => {
				let Ok(all) = fs::read_dir("/proc") else {
					return out;
				};
				return all
					.flatten()
					.filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
					.filter(|&child| proc_stat(child).is_some_and(|(_, parent)| parent == pid))
					.collect();
			},
			Err(_) => {},
		}
	}
	out
}

/// Process `pid` as `/proc/PID/stat` gives it, and its parent; `None` when
/// it is gone.
#[cfg(target_os = "linux")]
fn proc_stat(pid: i32) -> Option<(Proc, i32)> {
	// `PID (COMM) STATE PPID PGRP …`; COMM may hold spaces.
	let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
	let (open, close) = (stat.find('(')?, stat.rfind(')')?);
	let rest: Vec<&str> = stat[close + 1..].split_whitespace().collect();
	let state = rest.first()?;
	let parent = rest.get(1)?.parse().ok()?;
	let pgid = rest.get(2)?.parse().ok()?;
	Some((Proc { pgid, stopped: *state == "T", comm: stat[open + 1..close].to_owned() }, parent))
}

/// A watch for the exit of a process that runs now, made while it runs:
/// once [`Self::exited`] says so, the process is a zombie that its parent's
/// `wait4` finds, or gone. That is all it shows. It does not show that the
/// kernel has sent the parent the exit's `SIGCHLD`, nor that the parent
/// has taken it:
///
/// - Linux: `exit_notify` makes the process a zombie and sends the parent its
///   `SIGCHLD` under one hold of `tasklist_lock`, which the parent's `wait4`
///   takes too, so the parent finds no zombie before its signal is sent; but
///   the read here (`/proc/PID/stat`) takes no such lock, and can show `Z` a
///   few instructions before the signal goes.
/// - macOS: the zombie is marked (2773 below) one statement before the signal
///   is sent (2779), with no lock held across the two, so the read here can
///   come between them.
/// - Neither system tells another process that a process took a signal, and
///   macOS shows no process's pending signals (`sysctl` `KERN_PROC` fills
///   `p_sigignore` and `p_sigcatch`, `bsd/kern/kern_sysctl.c` 1185-1186, and no
///   pending set; `proc_pidinfo` has none). A shell that holds `SIGCHLD`
///   blocked (zsh while a builtin writes) reads as blocked whether the signal
///   is pending or not yet sent.
///
/// A caller that needs the signal taken waits after this until all is
/// blocked in two looks 5 ms apart (`process_signals`' `quiet_below`), and
/// relies on those looks for it: no control here shows a run that drained
/// before its shell took the signal. On the macOS runner the child was
/// already a zombie right after `NOTE_EXIT` in 1000 of 1000 runs (platform
/// checks run 50075179555), so the zombie step below has not been seen to
/// matter either; it stands on the kernel source.
///
/// Linux: the process is a zombie (`Z`, or `X` as it goes) or gone. A gone
/// pid that names a new process reads as running: a caller waits and fails
/// at its bound, never passes early.
///
/// macOS: a kqueue `EVFILT_PROC` `NOTE_EXIT` registered here, and then the
/// zombie itself. XNU's `proc_exit` (`bsd/kern/kern_exit.c`,
/// xnu-12377.121.6) sends `NOTE_EXIT` (2704) before it marks the zombie
/// (`p_stat = SZOMB`, 2773), the state `wait4` reaps (3100), and signals the
/// parent in the next statement (`psignal(pp, SIGCHLD)`, 2779): after
/// `NOTE_EXIT` alone the parent could find no zombie to reap yet. The
/// state is read with `proc_pidinfo`'s `PROC_PIDTBSDINFO` and a nonzero
/// argument, which looks among the zombies too (`proc_info.c` 2199-2208,
/// `pbi_status` is `p_stat`, 688). The look holds the zombie for its
/// duration (`proc_find_zombref` sets `P_LIST_WAITING`, `kern_proc.c`
/// 1136): a parent's `wait4` then sleeps and walks its children again from
/// the first (`kern_exit.c` 3086-3095), so the look changes no reap order.
/// The watch is registered while the process runs because XNU hides an
/// exiting process from `proc_find` (`P_REF_DEAD`, 2269) well before its
/// exit is done.
pub struct ExitWatch {
	pid: i32,
	#[cfg(target_os = "macos")]
	kq:  OwnedFd,
	#[cfg(target_os = "macos")]
	end: std::cell::Cell<bool>,
}

impl ExitWatch {
	/// Watch process `pid`, which must run now.
	///
	/// # Errors
	///
	/// macOS: when the kqueue cannot be made or the process is gone.
	#[allow(clippy::unnecessary_wraps, reason = "the macOS version can fail")]
	#[cfg_attr(
		not(target_os = "macos"),
		allow(clippy::missing_const_for_fn, reason = "the macOS version makes a kqueue")
	)]
	pub fn new(pid: i32) -> io::Result<Self> {
		#[cfg(target_os = "macos")]
		{
			// SAFETY: kqueue takes no arguments; a new descriptor we own.
			let raw = unsafe { libc::kqueue() };
			if raw == -1 {
				return Err(io::Error::last_os_error());
			}
			// SAFETY: `raw` is a fresh descriptor nothing else owns.
			let kq = unsafe { <OwnedFd as std::os::fd::FromRawFd>::from_raw_fd(raw) };
			let change = libc::kevent {
				ident:  usize::try_from(pid).unwrap_or(0),
				filter: libc::EVFILT_PROC,
				flags:  libc::EV_ADD,
				fflags: libc::NOTE_EXIT,
				data:   0,
				udata:  std::ptr::null_mut(),
			};
			// SAFETY: one valid change, no events out, no wait.
			let rc = unsafe {
				libc::kevent(
					kq.as_raw_fd(),
					&raw const change,
					1,
					std::ptr::null_mut(),
					0,
					std::ptr::null(),
				)
			};
			if rc == -1 {
				return Err(io::Error::last_os_error());
			}
			Ok(Self { pid, kq, end: std::cell::Cell::new(false) })
		}
		#[cfg(not(target_os = "macos"))]
		Ok(Self { pid })
	}

	/// Whether the process has exited (see [`ExitWatch`]).
	#[cfg(target_os = "linux")]
	#[must_use]
	pub fn exited(&self) -> bool {
		let Ok(stat) = fs::read_to_string(format!("/proc/{}/stat", self.pid)) else {
			return true;
		};
		let state = stat
			.rfind(')')
			.and_then(|close| stat[close + 1..].split_whitespace().next());
		matches!(state, Some("Z" | "X"))
	}

	/// Whether the process has exited (see [`ExitWatch`]).
	#[cfg(target_os = "macos")]
	#[must_use]
	pub fn exited(&self) -> bool {
		if !self.end.get() {
			let mut event = std::mem::MaybeUninit::<libc::kevent>::zeroed();
			let now = libc::timespec { tv_sec: 0, tv_nsec: 0 };
			// SAFETY: room for one event, no changes, no wait.
			let n = unsafe {
				libc::kevent(
					self.kq.as_raw_fd(),
					std::ptr::null(),
					0,
					event.as_mut_ptr(),
					1,
					&raw const now,
				)
			};
			// SAFETY: kevent filled the event when it returned one.
			if n == 1 && unsafe { event.assume_init() }.fflags & libc::NOTE_EXIT != 0 {
				self.end.set(true);
			}
		}
		self.end.get() && zombie_or_gone(self.pid)
	}

	/// Whether the process has exited: where no state of it can be read,
	/// gone (a zombie reads as running, so a caller fails at its bound).
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	#[must_use]
	pub fn exited(&self) -> bool {
		// SAFETY: kill with signal 0 only checks that the process is there.
		unsafe { libc::kill(self.pid, 0) != 0 }
	}
}

/// Each of `pid` and the processes below it that has a thread running now
/// ([`running_threads`]), into `out` with that count and its name
/// ([`wait_blocked`]); one gone is none. The Linux reading is the state
/// `R` or `D` of each thread's `/proc/PID/task/TID/stat`.
#[cfg(target_os = "macos")]
pub fn running_below(pid: i32, out: &mut Vec<(i32, String, String)>) {
	if running_itself(pid, out) {
		for kid in children(pid) {
			running_below(kid, out);
		}
	}
}

/// `pid`, into `out` with its running thread count and its name, if a
/// thread of it runs; whether it is there at all ([`running_below`]).
#[cfg(target_os = "macos")]
fn running_itself(pid: i32, out: &mut Vec<(i32, String, String)>) -> bool {
	let Some(running) = running_threads(pid) else {
		return false;
	};
	if running > 0 {
		let name = bsd_info(pid).map_or_else(String::new, |info| comm(&info));
		out.push((pid, format!("{running} running"), name));
	}
	true
}

/// The children of `pid` (`proc_listchildpids`), at most 256: more than
/// any shell of these tests starts.
#[cfg(target_os = "macos")]
pub fn children(pid: i32) -> Vec<i32> {
	let mut kids = vec![0 as libc::pid_t; 256];
	let size = libc::c_int::try_from(kids.len() * std::mem::size_of::<libc::pid_t>()).unwrap_or(0);
	// SAFETY: `kids` has room for `size` bytes.
	let n = unsafe { libc::proc_listchildpids(pid, kids.as_mut_ptr().cast(), size) };
	let n = usize::try_from(n).unwrap_or(0).min(kids.len());
	kids.truncate(n);
	kids
}

/// The program process `pid` runs (`proc_pidpath`); `None` where it
/// cannot be read, as for the Linux reading above, which is the link
/// `/proc/PID/exe`.
#[cfg(target_os = "macos")]
fn program_path(pid: i32) -> Option<std::path::PathBuf> {
	use std::os::unix::ffi::OsStringExt as _;
	let mut path = vec![0u8; usize::try_from(libc::PROC_PIDPATHINFO_MAXSIZE).unwrap_or(4096)];
	let size = u32::try_from(path.len()).unwrap_or(0);
	// SAFETY: `path` has room for `size` bytes.
	let n = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), size) };
	let n = usize::try_from(n).ok().filter(|&n| n > 0)?;
	path.truncate(n);
	Some(std::ffi::OsString::from_vec(path).into())
}

/// Process `pid` as `proc_pidinfo`'s `PROC_PIDTBSDINFO` gives it; `None`
/// when it cannot be read (it has gone, or the read was refused).
#[cfg(target_os = "macos")]
fn bsd_info(pid: i32) -> Option<libc::proc_bsdinfo> {
	let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
	let want = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).unwrap_or(0);
	// SAFETY: `info` has room for one `proc_bsdinfo`.
	let got =
		unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), want) };
	// SAFETY: proc_pidinfo filled it when it returned its size.
	(got == want).then(|| unsafe { info.assume_init() })
}

/// Whether process `pid` is a zombie (`SZOMB`) or gone: `proc_pidinfo`'s
/// `PROC_PIDTBSDINFO` with a nonzero argument, which finds a zombie too
/// ([`ExitWatch`]), or no process by that pid (`ESRCH`).
#[cfg(target_os = "macos")]
fn zombie_or_gone(pid: i32) -> bool {
	/// `SZOMB` of `<sys/proc.h>`.
	const SZOMB: u32 = 5;
	let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
	let want = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).unwrap_or(0);
	// SAFETY: `info` has room for one `proc_bsdinfo`.
	let got =
		unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 1, info.as_mut_ptr().cast(), want) };
	if got == want {
		// SAFETY: proc_pidinfo filled it when it returned its size.
		return unsafe { info.assume_init() }.pbi_status == SZOMB;
	}
	io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

/// The command name `info` carries (the program file's name).
#[cfg(target_os = "macos")]
fn comm(info: &libc::proc_bsdinfo) -> String {
	let comm: Vec<u8> = info
		.pbi_comm
		.iter()
		.take_while(|&&c| c != 0)
		.map(|&c| c as u8)
		.collect();
	String::from_utf8_lossy(&comm).into_owned()
}

/// The processes below `pid`: its children, theirs, and so on
/// ([`children`], [`bsd_info`]).
///
/// # Errors
///
/// None here; the Linux version's signature.
#[cfg(target_os = "macos")]
#[allow(clippy::unnecessary_wraps, reason = "the Linux version can fail")]
fn descendants(pid: i32) -> io::Result<Vec<Proc>> {
	/// `SSTOP` of `<sys/proc.h>`: stopped.
	const SSTOP: u32 = 4;
	let mut out = Vec::new();
	let mut todo = vec![pid];
	while let Some(p) = todo.pop() {
		for kid in children(p) {
			let Some(info) = bsd_info(kid) else {
				continue;
			};
			out.push(Proc {
				pgid:    i32::try_from(info.pbi_pgid).unwrap_or(-1),
				stopped: info.pbi_status == SSTOP,
				comm:    comm(&info),
			});
			todo.push(kid);
		}
	}
	Ok(out)
}

/// Run the same session against obash and the real zsh: `drive` gets each
/// [`Pty`] in turn; the final screens, obash's first.
///
/// # Errors
///
/// The first failure of either run.
pub fn differential(
	obash: Spawn,
	zsh: Spawn,
	mut drive: impl FnMut(&mut Pty) -> io::Result<()>,
) -> io::Result<(String, String)> {
	let mut screens = Vec::with_capacity(2);
	for (name, spawn) in [("obash", obash), ("zsh", zsh)] {
		let mut pty = spawn.spawn()?;
		if let Err(e) = drive(&mut pty) {
			let pid = pty.pid();
			eprintln!("DIAG {name} session failed: {e}");
			eprintln!("DIAG {name} screen:\n{}\nDIAG end of screen", pty.screen().contents());
			eprintln!("DIAG {name} processes from {pid}:\n{}\nDIAG end of processes", process_tree(pid));
			let later = pty.read_until("st=", Duration::from_secs(20)).is_ok();
			eprintln!("DIAG {name} st= within 20 s more: {later}");
			eprintln!("DIAG {name} screen after:\n{}\nDIAG end of screen", pty.screen().contents());
			eprintln!("DIAG {name} processes after:\n{}\nDIAG end of processes", process_tree(pid));
			return Err(e);
		}
		screens.push(pty.screen().contents());
	}
	let zsh = screens.pop().unwrap_or_default();
	let obash = screens.pop().unwrap_or_default();
	Ok((obash, zsh))
}

/// `ps` rows of `root` and every process below it, by parent id.
fn process_tree(root: i32) -> String {
	let out = match std::process::Command::new("ps")
		.args(["-A", "-o", "pid=,ppid=,pgid=,stat=,wchan=,etime=,command="])
		.output()
	{
		Ok(o) => String::from_utf8_lossy(&o.stdout).into_owned(),
		Err(e) => return format!("ps failed: {e}"),
	};
	let rows: Vec<(i32, i32, &str)> = out
		.lines()
		.filter_map(|l| {
			let mut it = l.split_whitespace();
			let pid = it.next()?.parse().ok()?;
			let ppid = it.next()?.parse().ok()?;
			Some((pid, ppid, l))
		})
		.collect();
	let mut keep = vec![root];
	let mut i = 0;
	while i < keep.len() {
		let p = keep[i];
		for &(pid, ppid, _) in &rows {
			if ppid == p && !keep.contains(&pid) {
				keep.push(pid);
			}
		}
		i += 1;
	}
	rows
		.iter()
		.filter(|(pid, ..)| keep.contains(pid))
		.map(|(.., l)| *l)
		.collect::<Vec<_>>()
		.join("\n")
}

/// Bytes typed on terminal `tty` that no reader has taken yet; `None`
/// while the kernel would retype them for the count (the caller waits and
/// asks again). It reads the terminal only: it stops no process (a hold
/// of the shell's group at each count disturbed the pty suites' job
/// control, sami checks run 50051105887).
///
/// A BSD kernel (macOS) sets `PENDIN` when `ICANON` comes back on, which
/// a shell does between the lines of an unfinished command, and the next
/// count of the input runs `ttypend` first (`FIONREAD` and a poll both go
/// through `ttnread`): it feeds the keys still unread through the line
/// discipline again, which echoes them while `ECHO` is on. The count
/// would print the keys it measures, so it is not asked there; the flag
/// goes once the shell reads or leaves canonical mode. Linux never sets
/// `PENDIN` and retypes nothing.
///
/// The shell may change the modes between the reading of them and the
/// count. The modes are read again right before the count, and a change
/// there (`PENDIN` set, as the shell's `ICANON` makes a BSD kernel do) is
/// `None` with no count asked, so the count does not retype the keys; the
/// modes are read once more after the count, and a count they changed
/// under is `None` too. No reading order closes the window between the
/// second reading and the count: XNU sets `PENDIN` in the shell's
/// `tcsetattr` as `ICANON` comes on (`ttioctl`'s `TIOCSETA`,
/// `bsd/kern/tty.c:1361` in xnu-12377.121.6), and `FIONREAD` (1150),
/// `select` (1666) and the kqueue read filter (3422) all count through
/// `ttnread`, which runs `ttypend` first when `PENDIN` is set (1730-1731),
/// in one call, so between two calls of ours the shell can always come. A
/// count there retypes the keys and takes `PENDIN` back: canonical mode
/// came on across the count and `PENDIN` is gone after it, which is an
/// error here, not a `None`, so the test that asked fails and says why
/// instead of reading a screen the count changed. A shell that turns
/// canonical mode on and off again across the count leaves the readings
/// equal and is not seen; a test that needs the count exact holds the
/// shell still ([`keys_unread_around`], [`HeldStill`]). Linux keeps
/// `PENDIN` as set and retypes nothing.
///
/// On Linux a write to the pty's other side reaches the terminal's input
/// queue through a kernel worker, later: `FIONREAD` counts only what
/// reached the queue, so right after a write it can read 0 while keys are
/// still on their way. A `poll` that finds the queue empty first waits for
/// the worker's pending run (`n_tty_poll` calls `tty_buffer_flush_work`),
/// so for the short writes of these tests (far below the queue's 4096
/// bytes) the count after it includes what was written before. It is not a
/// fence in general: a worker stopped for a full queue goes on later.
///
/// # Errors
///
/// When the terminal's modes or its count cannot be read.
pub fn keys_unread(tty: &fs::File) -> io::Result<Option<usize>> {
	keys_unread_around(tty, None, || {}, fionread)
}

/// The process group of a shell, or one process, stopped (`SIGSTOP`) until
/// this is dropped, which continues it (`SIGCONT`): while it holds, no
/// process of the group runs, so none changes the terminal (the
/// typed-ahead test's count, [`keys_unread_around`]), or the process does
/// nothing (`process_signals`' substitution row, [`Self::stop_one`]).
pub struct HeldStill {
	/// `kill`'s target: a group as its negated id.
	target: i32,
}

impl HeldStill {
	/// Stop the process group of `shell` and wait until each process of it
	/// that `shell` is or has below it is stopped, out of any system call
	/// (Linux: every thread in state `T`; macOS: `SSTOP` and no thread
	/// running), for at most [`TIMEOUT`].
	///
	/// # Errors
	///
	/// When `shell` is gone, when a process of the group is stopped
	/// already ([`already_stopped`]: the `SIGCONT` would continue it, which
	/// the test did not ask for; a zombie or a gone one is no such process),
	/// or when the group is not stopped within [`TIMEOUT`]; the group is
	/// continued then.
	pub fn stop(shell: i32) -> io::Result<Self> {
		// SAFETY: getpgid takes an integer id.
		let group = unsafe { libc::getpgid(shell) };
		if group <= 0 {
			return Err(io::Error::last_os_error());
		}
		let members = || {
			let mut out = vec![shell];
			let mut todo = vec![shell];
			while let Some(p) = todo.pop() {
				for kid in children(p) {
					todo.push(kid);
					// SAFETY: as above; a gone process is -1.
					if unsafe { libc::getpgid(kid) } == group {
						out.push(kid);
					}
				}
			}
			out
		};
		if let Some(p) = members().into_iter().find(|&p| already_stopped(p)) {
			return Err(io::Error::other(format!(
				"process {p} of the shell's group {group} is stopped already"
			)));
		}
		// SAFETY: kill takes integer ids.
		if unsafe { libc::kill(-group, libc::SIGSTOP) } == -1 {
			return Err(io::Error::last_os_error());
		}
		let held = Self { target: -group };
		let deadline = Instant::now() + TIMEOUT;
		loop {
			let running: Vec<i32> = members()
				.into_iter()
				.filter(|&p| !stopped_or_gone(p))
				.collect();
			if running.is_empty() {
				return Ok(held);
			}
			if Instant::now() >= deadline {
				return Err(io::Error::other(format!(
					"the shell's group {group} not stopped after {TIMEOUT:?}: {running:?} still run"
				)));
			}
			thread::sleep(Duration::from_millis(1));
		}
	}

	/// Stop process `pid` alone and wait until it is stopped, out of any
	/// system call, for at most [`TIMEOUT`].
	///
	/// # Errors
	///
	/// When `pid` is gone, or not stopped within [`TIMEOUT`]; it is
	/// continued then.
	pub fn stop_one(pid: i32) -> io::Result<Self> {
		// SAFETY: kill takes integer ids.
		if unsafe { libc::kill(pid, libc::SIGSTOP) } == -1 {
			return Err(io::Error::last_os_error());
		}
		let held = Self { target: pid };
		let deadline = Instant::now() + TIMEOUT;
		while !stopped_or_gone(pid) {
			if Instant::now() >= deadline {
				return Err(io::Error::other(format!("{pid} not stopped after {TIMEOUT:?}")));
			}
			thread::sleep(Duration::from_millis(1));
		}
		Ok(held)
	}
}

impl Drop for HeldStill {
	fn drop(&mut self) {
		// SAFETY: kill takes integer ids; a gone target is ESRCH.
		unsafe { libc::kill(self.target, libc::SIGCONT) };
	}
}

/// Whether process `pid` is stopped, out of any system call, or gone:
/// every thread in state `T` or `t` (a zombie or dead one counts).
#[cfg(target_os = "linux")]
fn stopped_or_gone(pid: i32) -> bool {
	let Ok(tasks) = fs::read_dir(format!("/proc/{pid}/task")) else {
		return true;
	};
	tasks.flatten().all(|task| {
		fs::read_to_string(task.path().join("stat")).map_or(true, |stat| {
			let state = stat
				.rfind(')')
				.and_then(|close| stat[close + 1..].split_whitespace().next());
			matches!(state, None | Some("T" | "t" | "Z" | "X"))
		})
	})
}

/// Whether process `pid` is stopped (`SSTOP`) with no thread running (one
/// still in a system call runs until it returns), or gone.
#[cfg(target_os = "macos")]
fn stopped_or_gone(pid: i32) -> bool {
	/// `SSTOP` of `<sys/proc.h>`.
	const SSTOP: u32 = 4;
	bsd_info(pid).is_none_or(|info| info.pbi_status == SSTOP && running_threads(pid) == Some(0))
}

/// Elsewhere no process state can be read: stopped once signalled.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
const fn stopped_or_gone(_pid: i32) -> bool {
	true
}

/// Whether process `pid` is there and stopped already, before any hold of
/// ours ([`HeldStill::stop`]): state `T` or `t`. A zombie or a gone one is
/// not: it takes no `SIGCONT`.
#[cfg(target_os = "linux")]
fn already_stopped(pid: i32) -> bool {
	fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
		let state = stat
			.rfind(')')
			.and_then(|close| stat[close + 1..].split_whitespace().next());
		matches!(state, Some("T" | "t"))
	})
}

/// Whether process `pid` is there and stopped already (`SSTOP`), before
/// any hold of ours ([`HeldStill::stop`]); a zombie or a gone one is not.
#[cfg(target_os = "macos")]
fn already_stopped(pid: i32) -> bool {
	/// `SSTOP` of `<sys/proc.h>`.
	const SSTOP: u32 = 4;
	bsd_info(pid).is_some_and(|info| info.pbi_status == SSTOP)
}

/// Elsewhere no process state can be read: none is known to be stopped.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
const fn already_stopped(_pid: i32) -> bool {
	false
}

/// The bytes typed on terminal `tty` that no reader has taken yet
/// (`FIONREAD`), which on a BSD kernel retypes them while `PENDIN` is set.
///
/// # Errors
///
/// When the count cannot be read.
pub fn fionread(tty: &fs::File) -> io::Result<usize> {
	let mut n: libc::c_int = 0;
	// The ioctl request's integer type differs between platforms.
	let request = libc::FIONREAD as _;
	// SAFETY: FIONREAD stores an int through the pointer.
	if unsafe { libc::ioctl(tty.as_raw_fd(), request, &raw mut n) } == -1 {
		return Err(io::Error::last_os_error());
	}
	Ok(usize::try_from(n).unwrap_or(0))
}

/// [`keys_unread`], running `between` after the first reading of the modes
/// and taking the count with `count` ([`fionread`]), both while `shell`'s
/// group, when one is given, is held still ([`HeldStill::stop`]): a test's
/// stand-ins for a process that changes the modes there, and the hold that
/// a test which needs the count exact puts on the shell, which no wait of
/// [`Pty`] does.
///
/// # Errors
///
/// As [`keys_unread`].
pub fn keys_unread_around(
	tty: &fs::File,
	shell: Option<i32>,
	between: impl FnOnce(),
	count: impl FnOnce(&fs::File) -> io::Result<usize>,
) -> io::Result<Option<usize>> {
	let _still = shell.map(HeldStill::stop).transpose()?;
	let lflag = || -> io::Result<libc::tcflag_t> {
		let mut modes = std::mem::MaybeUninit::<libc::termios>::zeroed();
		// SAFETY: tcgetattr writes one termios through the valid pointer.
		if unsafe { libc::tcgetattr(tty.as_raw_fd(), modes.as_mut_ptr()) } == -1 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: tcgetattr succeeded.
		Ok(unsafe { modes.assume_init() }.c_lflag)
	};
	let before = lflag()?;
	if before & libc::PENDIN != 0 {
		return Ok(None);
	}
	between();
	#[cfg(target_os = "linux")]
	{
		let mut fd = libc::pollfd { fd: tty.as_raw_fd(), events: libc::POLLIN, revents: 0 };
		// SAFETY: one valid pollfd, no wait.
		if unsafe { libc::poll(&raw mut fd, 1, 0) } == -1 {
			return Err(io::Error::last_os_error());
		}
	}
	if lflag()? != before {
		return Ok(None);
	}
	let n = count(tty)?;
	let after = lflag()?;
	if after != before {
		if cfg!(not(target_os = "linux"))
			&& before & libc::ICANON == 0
			&& after & libc::ICANON != 0
			&& after & libc::PENDIN == 0
		{
			return Err(io::Error::other(
				"the terminal went canonical just before the count, and the count retyped the unread \
				 keys (BSD ttnread runs ttypend): a process not held still changed the modes",
			));
		}
		return Ok(None);
	}
	Ok(Some(n))
}

/// The terminal side of a fresh pty, for tests that need a bare one.
///
/// # Errors
///
/// When no pty can be opened.
pub fn open_pty(rows: u16, cols: u16) -> io::Result<(OwnedFd, OwnedFd)> {
	let (master, slave, _) = tty::open_pty(Some(TtyInfo { rows, cols }))?;
	Ok((master, slave))
}
