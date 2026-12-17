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

pub mod vt;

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

use pi_shell::{
	bash::{TermFlag, TtyInfo},
	sys::tty,
};

pub use self::vt::Screen;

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
	static PATH: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
		std::path::absolute(env!("CARGO_BIN_EXE_obash"))
			.expect("the obash path")
			.into_os_string()
			.into_string()
			.expect("the obash path is UTF-8")
	});
	&PATH
}

/// Whether the real zsh exists here; differential tests compare nothing
/// without it, and say so ([`crate::zsh_oracle::exists`]).
#[must_use]
pub fn have_real_zsh() -> bool {
	crate::zsh_oracle::exists()
}

/// A shell process to start on a pty.
pub struct Spawn {
	program:  PathBuf,
	argv0:    Option<OsString>,
	args:     Vec<OsString>,
	env:      Vec<(OsString, OsString)>,
	rows:     u16,
	cols:     u16,
	cwd:      Option<PathBuf>,
	home:     PathBuf,
	home_dir: tempfile::TempDir,
	rc:       Vec<(String, Vec<u8>)>,
	sync:     bool,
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
		}
	}

	/// obash invoked as `name` (`zsh`, `bash`, `sh`).
	#[must_use]
	pub fn obash_as(name: &str) -> Self {
		Self::new(obash()).argv0(name)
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
	pub fn size(mut self, rows: u16, cols: u16) -> Self {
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
	pub fn zle_sync(mut self) -> Self {
		self.sync = true;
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
		// SAFETY: the hook only makes async-signal-safe calls (the signal
		// reset, setsid, ioctl) between fork and exec.
		unsafe {
			cmd.pre_exec(|| {
				every_signal_at_its_default();
				if libc::setsid() == -1 {
					return Err(io::Error::last_os_error());
				}
				// The ioctl request's integer type differs between platforms.
				let tiocsctty = libc::TIOCSCTTY as _;
				if libc::ioctl(0, tiocsctty, 0) == -1 {
					return Err(io::Error::last_os_error());
				}
				Ok(())
			});
		}
		let child = cmd.spawn()?;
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
			child,
			shared,
			fed: 0,
			mark: 0,
			screen: Screen::new(self.rows, self.cols),
			status: None,
			sync,
			syncs: 0,
			_home: self.home_dir,
		})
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
			if unread(&term)? == 0 {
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
			if unread(&term)? == 0 {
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

	/// Send `signal` to the terminal's foreground process group (what the
	/// line discipline does for `^C`, `^\`, `^Z` with `ISIG`).
	///
	/// # Errors
	///
	/// When the group cannot be read or signalled.
	pub fn signal_foreground(&self, signal: i32) -> io::Result<()> {
		let pgid = tty::foreground(self.master.as_raw_fd())?;
		// SAFETY: kill takes integer ids.
		if unsafe { libc::kill(-pgid, signal) } == -1 {
			return Err(io::Error::last_os_error());
		}
		Ok(())
	}

	/// Wait until `programs` all run, not stopped, in one process group that
	/// is not the shell's (a job's), then send `signal` to that group: what
	/// the line discipline does for `^Z` or `^C` once the job has the
	/// terminal, without reading the terminal's foreground group, which
	/// gVisor does not answer ([`foreground_group`]), and without waiting
	/// for the shell to hand the job the terminal after `fg`.
	///
	/// # Errors
	///
	/// When the group cannot be signalled, or `TimedOut` (with the output so
	/// far).
	pub fn signal_job(
		&mut self,
		programs: &[&str],
		signal: i32,
		timeout: Duration,
	) -> io::Result<()> {
		let what = format!("{programs:?} running in a job's process group");
		let shell = self.pid();
		let mut group = None;
		self.wait_processes(timeout, &what, |_, procs| {
			let runs_all = |g: i32| {
				programs.iter().all(|p| {
					procs
						.iter()
						.any(|q| q.pgid == g && !q.stopped && q.comm == *p)
				})
			};
			group = procs
				.iter()
				.map(|q| q.pgid)
				.find(|&g| g != shell && runs_all(g));
			group.is_some()
		})?;
		let pgid = group.ok_or_else(|| self.timeout(&what))?;
		// SAFETY: kill takes integer ids.
		if unsafe { libc::kill(-pgid, signal) } == -1 {
			return Err(io::Error::last_os_error());
		}
		Ok(())
	}

	/// Wait until `programs` all run in the terminal's foreground process
	/// group, a job's and not the shell's: the command just typed has
	/// started every process the keys `^Z` and `^C` are meant to signal.
	/// `true` when the foreground group was read.
	///
	/// Where it cannot be read ([`foreground_group`]; `false`), the wait is
	/// for `programs` all running, not stopped, in one group that is not the
	/// shell's. That is the same fact for a job that has just started: a
	/// job-control shell gives a job a group of its own, and each of the
	/// job's processes makes that group the terminal's foreground before it
	/// execs (zsh's `entersubsh`, obash's spawner), so a process that runs
	/// its program already has the terminal. It is not the same fact for a
	/// job `bg` already continued: after `fg` the job runs before the shell
	/// gives it the terminal (zsh's `bin_fg` prints the `running` line
	/// before `attachtty`), so a caller that needs the terminal handed over
	/// treats `false` there as nothing compared.
	///
	/// # Errors
	///
	/// When the group cannot be read, or `TimedOut` (with the output so
	/// far).
	pub fn wait_job_running(&mut self, programs: &[&str], timeout: Duration) -> io::Result<bool> {
		let what = format!("{programs:?} running in the terminal's foreground");
		let shell = self.pid();
		let mut read = false;
		self.wait_processes(timeout, &what, |fg, procs| {
			let running_in = |group: i32| {
				group != shell
					&& programs.iter().all(|p| {
						procs
							.iter()
							.any(|q| q.pgid == group && !q.stopped && q.comm == *p)
					})
			};
			read = fg.is_some();
			match fg {
				Some(fg) => running_in(fg),
				None => procs.iter().any(|q| running_in(q.pgid)),
			}
		})?;
		Ok(read)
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
			let fg = foreground_group(&self.master)?;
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
	pub fn termios(&self) -> io::Result<pi_shell::bash::Termios> {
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
/// (`tcgetpgrp`), or `None` where the master does not answer: gVisor (GKE
/// Sandbox) gives `ENOTTY` for `TIOCGPGRP` on any descriptor of a terminal
/// that is not the caller's controlling terminal, the master included
/// (`ThreadGroup::ForegroundProcessGroup`,
/// `pkg/sentry/kernel/thread_group.go`), where Linux answers on the master to
/// anyone holding it.
fn foreground_group(master: &fs::File) -> io::Result<Option<i32>> {
	match tty::foreground(master.as_raw_fd()) {
		Ok(group) => Ok(Some(group)),
		Err(e) if e.raw_os_error() == Some(libc::ENOTTY) => Ok(None),
		Err(e) => Err(e),
	}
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
/// Blocked is read per platform ([`look_below`]), for each thread of a
/// process: on Linux the state in `/proc/PID/task/TID/stat`, on macOS the
/// threads `proc_pidinfo` counts as running. A wait that returns at once
/// is no wait: where a caller gets the promise on one platform and nothing
/// on another, a signal lands at an arbitrary point of the command there,
/// and a command that polls (a loop around `/bin/sleep 0.01`) takes an
/// `INT` as its own child's business — the macOS failures of
/// `process_signals`'
/// `bash_acts_on_int_only_once_its_foreground_command_died_of_it`,
/// 10 of 40 runs at Cut18 where the Linux legs of the same trees showed
/// none.
///
/// One look reads the threads one after another, so it is no moment when
/// all were blocked: a thread read asleep can be woken by one read later,
/// which is asleep again by then. obash does that at each spawn: its
/// thread waits on a futex in `Launcher::run` until the launcher thread
/// (`serve`, `launch`) hands the spawn back, and the woken thread has yet
/// to begin its wait for the command. So the wait ends only after two
/// looks, [`LOOK_GAP`] apart, that find every thread blocked and each
/// thread's count of context switches (Linux: `voluntary_ctxt_switches`
/// and `nonvoluntary_ctxt_switches` of `/proc/PID/task/TID/status`; macOS:
/// `pti_csw`) unchanged: no thread ran between its two reads, so every
/// thread was blocked at once between the last read of the first look and
/// the first read of the second. gVisor counts no context switches (each
/// count reads 0), so under it the two looks prove only that every thread
/// was blocked at each read ([`look_itself`]).
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn wait_blocked(pid: i32) {
	let deadline = Instant::now() + TIMEOUT;
	let mut first: Option<Vec<(i32, u64)>> = None;
	loop {
		let (mut running, mut still) = (Vec::new(), Vec::new());
		look_below(pid, &mut running, &mut still);
		still.sort_unstable();
		let pause = if running.is_empty() {
			if first.as_ref() == Some(&still) {
				return;
			}
			first = Some(still);
			LOOK_GAP
		} else {
			first = None;
			Duration::from_millis(5)
		};
		assert!(
			Instant::now() < deadline,
			"after {TIMEOUT:?}, still running below {pid} (pid, state, name), or none running in two \
			 looks with no thread switched between them: {running:?}"
		);
		std::thread::sleep(pause);
	}
}

/// The pause between the two looks of [`wait_blocked`] and
/// [`wait_until_it_waits`]. Short, so that a command that polls (a loop
/// around `/bin/sleep 0.01`, whose shell wakes every 10 ms) is found
/// still between two of its wakes.
const LOOK_GAP: Duration = Duration::from_millis(3);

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
	// Two looks, as [`wait_blocked`] takes them.
	let mut first: Option<Vec<(i32, u64)>> = None;
	loop {
		let copies: Vec<i32> = children(pid)
			.into_iter()
			.filter(|&kid| program_path(kid).is_some_and(|p| p == program))
			.collect();
		if copies.is_empty() {
			return;
		}
		let (mut running, mut still) = (Vec::new(), Vec::new());
		look_itself(pid, &mut running, &mut still);
		still.sort_unstable();
		let pause = if running.is_empty() {
			if first.as_ref() == Some(&still) {
				return;
			}
			first = Some(still);
			LOOK_GAP
		} else {
			first = None;
			Duration::from_millis(5)
		};
		assert!(
			Instant::now() < deadline,
			"after {TIMEOUT:?}, {pid} still runs, not waiting for its copies {copies:?} (pid, state, \
			 name): {running:?}"
		);
		std::thread::sleep(pause);
	}
}

/// `wait_until_it_waits` where no process state can be read: it returns at
/// once.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub const fn wait_until_it_waits(_pid: i32) {}

/// What [`kill_holding`] found in one look.
#[derive(Debug, Default)]
pub struct Holding {
	/// Each process it killed, by its pid and command line.
	pub killed: Vec<(i32, String)>,
	/// Each process that may be the run's but whose environment reads
	/// empty, by its pid and command line ([`Known::owned`]). A process in
	/// its `execve` has no environment until the new program's is set up
	/// (Linux reads an empty `/proc/PID/environ` then); so is a process
	/// started with no environment at all (`env -i`), which stays so.
	pub unread: Vec<(i32, String)>,
}

/// The processes of one run [`kill_holding`] has seen so far, each by its
/// pid and start time, which name one process for good ([`Facts`]).
#[derive(Debug, Default)]
pub struct Known {
	/// Seen holding the run's entry: the run's, also once its environment
	/// reads empty (a command in its `execve`, which keeps its pid and start
	/// time, as `exec /bin/sleep 3 >/dev/null` is just as the run sees the
	/// end of its output).
	pub run:   Vec<(i32, u64)>,
	/// Seen with an empty environment as a child of the run's shell or of
	/// one of `run`: maybe the run's, also once its parent has ended and it
	/// has another.
	pub owned: Vec<(i32, u64)>,
}

/// One look at the processes of a run, which named `entry` (a whole
/// `NAME=value`) in its environment and whose shell is `shell`, adding to
/// `known` what it finds. With `kill`, kill with `SIGKILL` each one proven
/// to be the run's: of this process's session, but not this process, and
/// holding `entry` now or before ([`Known::run`]), read once the process
/// is pinned ([`pin`]), so that the signal reaches the process that was
/// read and never another that took its pid. Kill nothing else, and list
/// the processes that may be the run's but cannot be told
/// ([`Holding::unread`]).
///
/// Each process a test starts is of its session (no shell of these tests
/// starts a session of its own), and the session is asked of each process
/// first (`getsid`, no file to read): a machine runs tens of thousands of
/// processes, whose environments take seconds to read. A process whose
/// environment cannot be read at all is none of them: another user's, or
/// one gone. Read per platform ([`environment`], [`facts`]).
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn kill_holding(entry: &[u8], shell: Option<i32>, known: &mut Known, kill: bool) -> Holding {
	let this = i32::try_from(std::process::id()).unwrap_or(0);
	// SAFETY: getsid takes an integer id.
	let session = unsafe { libc::getsid(0) };
	let mut buf = Vec::new();
	let mut run: Vec<(i32, String, Pin)> = Vec::new();
	let mut empty: Vec<(i32, u64, i32, String)> = Vec::new();
	for pid in all_pids() {
		// SAFETY: as above; a gone process reads -1.
		if pid == this || unsafe { libc::getsid(pid) } != session {
			continue;
		}
		let Some(pin) = pin(pid) else {
			continue;
		};
		let Some(facts) = facts(pid) else {
			continue;
		};
		if facts.zombie {
			continue;
		}
		let Some((env, command)) = environment(pid, &mut buf) else {
			continue;
		};
		// Asked again with the process pinned: what was read is its.
		// SAFETY: as above.
		if unsafe { libc::getsid(pid) } != session || !pinned_still(&pin, pid) {
			continue;
		}
		let id = (pid, facts.start);
		if env.split(|&b| b == 0).any(|e| e == entry) || known.run.contains(&id) {
			if !known.run.contains(&id) {
				known.run.push(id);
			}
			run.push((pid, command, pin));
		} else if env.is_empty() {
			empty.push((pid, facts.start, facts.parent, command));
		}
	}
	let mut holding = Holding::default();
	for (pid, start, parent, command) in empty {
		let id = (pid, start);
		if known.owned.contains(&id)
			|| shell == Some(parent)
			|| run.iter().any(|(r, ..)| *r == parent)
		{
			if !known.owned.contains(&id) {
				known.owned.push(id);
			}
			holding.unread.push((pid, command));
		}
	}
	if kill {
		for (pid, command, pin) in run {
			if kill_pinned(&pin, pid) {
				holding.killed.push((pid, command));
			}
		}
	}
	holding
}

/// `kill_holding` where no process's environment can be read: it kills
/// none.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn kill_holding(
	_entry: &[u8],
	_shell: Option<i32>,
	_known: &mut Known,
	_kill: bool,
) -> Holding {
	Holding::default()
}

/// Whether process `pid` lives: it is there, and no zombie its parent has
/// yet to reap ([`facts`]).
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn live(pid: i32) -> bool {
	facts(pid).is_some_and(|f| !f.zombie)
}

/// What cleanup reads of a process besides its environment.
#[derive(Clone, Copy)]
struct Facts {
	parent: i32,
	/// A zombie (or, on Linux, a dead process: state `Z` or `X`).
	zombie: bool,
	/// When it started, in the platform's own unit.
	start:  u64,
}

/// Process `pid`'s [`Facts`] from `/proc/PID/stat`: its state, its parent
/// and its start time (the 3rd, 4th and 22nd fields); `None` once it has
/// gone.
#[cfg(target_os = "linux")]
fn facts(pid: i32) -> Option<Facts> {
	let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
	let rest: Vec<&str> = stat[stat.rfind(')')? + 1..].split_whitespace().collect();
	Some(Facts {
		parent: rest.get(1)?.parse().ok()?,
		zombie: matches!(*rest.first()?, "Z" | "X"),
		start:  rest.get(19)?.parse().ok()?,
	})
}

/// Process `pid`'s [`Facts`] from its `proc_bsdinfo` ([`bsd_info`]); `None`
/// once it has gone.
#[cfg(target_os = "macos")]
fn facts(pid: i32) -> Option<Facts> {
	let info = bsd_info(pid)?;
	Some(Facts {
		parent: i32::try_from(info.pbi_ppid).ok()?,
		zombie: info.pbi_status == libc::SZOMB,
		start:  info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
	})
}

/// A process held for a signal while its environment is read. On Linux
/// its pidfd (`pidfd_open`): a signal through it (`pidfd_send_signal`)
/// reaches that process alone, and none once it has ended, whatever took
/// its pid. Where there is no pidfd (macOS; a Linux without
/// `pidfd_open`), its start time, read again before the signal
/// ([`pinned_still`]): another process that took the pid started later.
enum Pin {
	#[cfg(target_os = "linux")]
	Fd(OwnedFd),
	Started(u64),
}

/// Pin process `pid` ([`Pin`]); `None` once it has gone.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn pin(pid: i32) -> Option<Pin> {
	#[cfg(target_os = "linux")]
	{
		use std::os::fd::FromRawFd as _;
		// SAFETY: pidfd_open takes a pid and flags; a new descriptor or -1.
		let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
		if let Ok(fd) = i32::try_from(fd)
			&& fd >= 0
		{
			// SAFETY: a descriptor this call just opened, owned here alone.
			return Some(Pin::Fd(unsafe { OwnedFd::from_raw_fd(fd) }));
		}
		if io::Error::last_os_error().raw_os_error() != Some(libc::ENOSYS) {
			return None;
		}
	}
	facts(pid).map(|f| Pin::Started(f.start))
}

/// Whether `pid` still names the process `pin` holds: a pidfd always
/// holds it (a signal to one that ended reaches nothing); a start time
/// must be the one `pid` has now.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn pinned_still(pin: &Pin, pid: i32) -> bool {
	match pin {
		#[cfg(target_os = "linux")]
		Pin::Fd(_) => true,
		Pin::Started(start) => facts(pid).is_some_and(|f| f.start == *start),
	}
}

/// Send `SIGKILL` to the process `pin` holds, which `pid` named; whether
/// it was sent.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn kill_pinned(pin: &Pin, pid: i32) -> bool {
	match pin {
		#[cfg(target_os = "linux")]
		Pin::Fd(fd) => {
			// SAFETY: a pidfd this process holds; no siginfo, no flags.
			unsafe {
				libc::syscall(
					libc::SYS_pidfd_send_signal,
					fd.as_raw_fd(),
					libc::SIGKILL,
					std::ptr::null::<libc::siginfo_t>(),
					0,
				) == 0
			}
		},
		Pin::Started(_) => {
			// SAFETY: kill takes integer ids; `pid` is the process just read.
			pinned_still(pin, pid) && unsafe { libc::kill(pid, libc::SIGKILL) } == 0
		},
	}
}

/// Every process's pid (the numbered entries of `/proc`).
#[cfg(target_os = "linux")]
fn all_pids() -> Vec<i32> {
	fs::read_dir("/proc")
		.into_iter()
		.flatten()
		.flatten()
		.filter_map(|entry| entry.file_name().to_str()?.parse().ok())
		.collect()
}

/// The environment of process `pid`, its `NAME=value` entries each ended
/// by a NUL (`/proc/PID/environ`), and its command line, its arguments
/// joined by spaces (`/proc/PID/cmdline`); `None` where it cannot be read.
/// `_buf` is macOS's.
#[cfg(target_os = "linux")]
fn environment(pid: i32, _buf: &mut Vec<u8>) -> Option<(Vec<u8>, String)> {
	let env = fs::read(format!("/proc/{pid}/environ")).ok()?;
	let command = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
	Some((env, args_line(command.split(|&b| b == 0).filter(|a| !a.is_empty()))))
}

/// Every process's pid (`proc_listallpids`).
#[cfg(target_os = "macos")]
fn all_pids() -> Vec<i32> {
	// SAFETY: a null buffer asks only for the count.
	let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
	// Room for the processes started since the count.
	let mut pids = vec![0 as libc::pid_t; usize::try_from(count).unwrap_or(0) + 256];
	let size = libc::c_int::try_from(pids.len() * std::mem::size_of::<libc::pid_t>()).unwrap_or(0);
	// SAFETY: `pids` has room for `size` bytes.
	let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
	pids.truncate(usize::try_from(n).unwrap_or(0).min(pids.len()));
	pids
}

/// The environment of process `pid`, its `NAME=value` entries each ended
/// by a NUL, and its command line, its arguments joined by spaces, from
/// `KERN_PROCARGS2` (into `buf`): the argument count, the program's path
/// and the NULs after it, each argument and each environment entry ended
/// by a NUL, then a NUL. `None` where it cannot be read.
#[cfg(target_os = "macos")]
fn environment(pid: i32, buf: &mut Vec<u8>) -> Option<(Vec<u8>, String)> {
	// `ARG_MAX`: the most the arguments and environment take.
	buf.resize(1 << 20, 0);
	let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
	let mut len = buf.len();
	// SAFETY: `mib` names 3 levels; `buf` has room for `len` bytes.
	let read = unsafe {
		libc::sysctl(
			mib.as_mut_ptr(),
			3,
			buf.as_mut_ptr().cast(),
			&raw mut len,
			std::ptr::null_mut(),
			0,
		)
	};
	if read != 0 || len < 4 {
		return None;
	}
	let argc = usize::try_from(i32::from_ne_bytes(buf[..4].try_into().ok()?)).ok()?;
	let mut fields = buf[4..len].split(|&b| b == 0);
	// The program's path, then the NULs after it.
	fields.next()?;
	let mut fields = fields.skip_while(|f| f.is_empty());
	let command = args_line(fields.by_ref().take(argc));
	let mut env = Vec::new();
	for entry in fields.take_while(|f| !f.is_empty()) {
		env.extend_from_slice(entry);
		env.push(0);
	}
	Some((env, command))
}

/// `args` joined by spaces.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn args_line<'a>(args: impl Iterator<Item = &'a [u8]>) -> String {
	args
		.map(String::from_utf8_lossy)
		.collect::<Vec<_>>()
		.join(" ")
}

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
	let deadline = Instant::now() + TIMEOUT;
	let mut first: Option<Vec<(i32, u64)>> = None;
	loop {
		let (mut running, mut still) = (Vec::new(), Vec::new());
		look_itself(pid, &mut running, &mut still);
		let pause = if running.is_empty() {
			if first.as_ref() == Some(&still) {
				return;
			}
			first = Some(still);
			LOOK_GAP
		} else {
			first = None;
			Duration::from_millis(5)
		};
		assert!(
			Instant::now() < deadline,
			"after {TIMEOUT:?}, shell {pid} still runs (pid, running threads, name): {running:?}"
		);
		thread::sleep(pause);
	}
}

/// `pid`'s task counts (`proc_pidinfo`'s `PROC_PIDTASKINFO`): the threads
/// running now (`pti_numrunning`) and the context switches so far
/// (`pti_csw`); `None` where that cannot be read: a process that has gone,
/// a zombie whose task is gone, and anything else that refuses the read.
/// macOS's reading of blocked, which each thread's
/// `/proc/PID/task/TID/stat` and `status` give on Linux.
#[cfg(target_os = "macos")]
fn task_counts(pid: i32) -> Option<(i32, u64)> {
	let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::zeroed();
	let want = libc::c_int::try_from(std::mem::size_of::<libc::proc_taskinfo>()).unwrap_or(0);
	// SAFETY: `info` has room for one `proc_taskinfo`.
	let got =
		unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, info.as_mut_ptr().cast(), want) };
	// SAFETY: proc_pidinfo filled it when it returned its size.
	let info = (got == want).then(|| unsafe { info.assume_init() })?;
	Some((info.pti_numrunning, u64::try_from(info.pti_csw).unwrap_or(0)))
}

/// [`wait_shell_blocked`] elsewhere: no process state to read.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub const fn wait_shell_blocked(_pid: i32) {}

/// One look at `pid` and the processes below it ([`look_itself`]);
/// one gone is none.
#[cfg(target_os = "linux")]
fn look_below(pid: i32, running: &mut Vec<(i32, String, String)>, still: &mut Vec<(i32, u64)>) {
	if look_itself(pid, running, still) {
		for kid in children(pid) {
			look_below(kid, running, still);
		}
	}
}

/// One look at `pid`: into `running` the id, state and name of each
/// thread of it that is running or in an uninterruptible wait (state `R`
/// or `D` in `/proc/PID/task/TID/stat`), and into `still` each other
/// thread's id with its count of context switches
/// (`voluntary_ctxt_switches` and `nonvoluntary_ctxt_switches` of its
/// `status`, read before and after its state; a thread whose count moved
/// meanwhile is running). gVisor reports every count as 0 and moves its
/// CPU clocks in 10 ms ticks, so there a look shows no brief run and two
/// looks prove no more than every thread blocked at each. Whether `pid` is
/// there at all. Each thread, not only the first one, whose state
/// `/proc/PID/stat` gives ([`wait_blocked`]).
#[cfg(target_os = "linux")]
fn look_itself(
	pid: i32,
	running: &mut Vec<(i32, String, String)>,
	still: &mut Vec<(i32, u64)>,
) -> bool {
	let Ok(tasks) = fs::read_dir(format!("/proc/{pid}/task")) else {
		return false;
	};
	for task in tasks.flatten() {
		let tid = task
			.file_name()
			.to_str()
			.and_then(|t| t.parse().ok())
			.unwrap_or(pid);
		// A thread may have ended meanwhile.
		let Some(before) = switches(&task.path()) else {
			continue;
		};
		let Ok(stat) = fs::read_to_string(task.path().join("stat")) else {
			continue;
		};
		let Some(after) = switches(&task.path()) else {
			continue;
		};
		let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else {
			continue;
		};
		let state = stat[close + 1..].split_whitespace().next().unwrap_or("");
		let name = &stat[open + 1..close];
		if matches!(state, "R" | "D") {
			running.push((tid, state.to_owned(), name.to_owned()));
		} else if before != after {
			running.push((tid, format!("{state}, switched"), name.to_owned()));
		} else {
			still.push((tid, before));
		}
	}
	true
}

/// A thread's context switches so far, voluntary and not
/// (`/proc/PID/task/TID/status`); `None` once it has gone.
#[cfg(target_os = "linux")]
fn switches(task: &std::path::Path) -> Option<u64> {
	let status = fs::read_to_string(task.join("status")).ok()?;
	let mut sum = 0u64;
	for line in status.lines() {
		if let Some(n) = line
			.strip_prefix("voluntary_ctxt_switches:")
			.or_else(|| line.strip_prefix("nonvoluntary_ctxt_switches:"))
		{
			sum += n.trim().parse::<u64>().ok()?;
		}
	}
	Some(sum)
}

/// The children of `pid`: each of its threads' `children` file, or, where
/// `/proc` has none, a scan of every process's parent.
#[cfg(target_os = "linux")]
fn children(pid: i32) -> Vec<i32> {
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

/// One look at `pid` and the processes below it ([`look_itself`]); one
/// gone is none.
#[cfg(target_os = "macos")]
fn look_below(pid: i32, running: &mut Vec<(i32, String, String)>, still: &mut Vec<(i32, u64)>) {
	if look_itself(pid, running, still) {
		for kid in children(pid) {
			look_below(kid, running, still);
		}
	}
}

/// One look at `pid` ([`task_counts`], read twice): into `running` its
/// running thread count and its name if a thread of it runs or its
/// context switches moved between the two reads, else into `still` its
/// pid with its context switches. Whether it is there at all. The Linux
/// reading is per thread.
#[cfg(target_os = "macos")]
fn look_itself(
	pid: i32,
	running: &mut Vec<(i32, String, String)>,
	still: &mut Vec<(i32, u64)>,
) -> bool {
	let (Some((n1, before)), Some((n2, after))) = (task_counts(pid), task_counts(pid)) else {
		return false;
	};
	if n1 > 0 || n2 > 0 || before != after {
		let name = bsd_info(pid).map_or_else(String::new, |info| comm(&info));
		running.push((pid, format!("{} running", n1.max(n2)), name));
	} else {
		still.push((pid, before));
	}
	true
}

/// The children of `pid` (`proc_listchildpids`), at most 256: more than
/// any shell of these tests starts.
#[cfg(target_os = "macos")]
fn children(pid: i32) -> Vec<i32> {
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
	for spawn in [obash, zsh] {
		let mut pty = spawn.spawn()?;
		drive(&mut pty)?;
		screens.push(pty.screen().contents());
	}
	let zsh = screens.pop().unwrap_or_default();
	let obash = screens.pop().unwrap_or_default();
	Ok((obash, zsh))
}

/// Bytes typed on terminal `tty` that no reader has taken yet.
///
/// On Linux a write to the pty's other side reaches the terminal's input
/// queue through a kernel worker, later: `FIONREAD` counts only what
/// reached the queue, so right after a write it can read 0 while keys are
/// still on their way. A `poll` that finds the queue empty first waits for
/// the worker's pending run (`n_tty_poll` calls `tty_buffer_flush_work`),
/// so for the short writes of these tests (far below the queue's 4096
/// bytes) the count after it includes what was written before. It is not a
/// fence in general: a worker stopped for a full queue goes on later.
/// Elsewhere the poll changes nothing.
fn unread(tty: &fs::File) -> io::Result<usize> {
	let mut fd = libc::pollfd { fd: tty.as_raw_fd(), events: libc::POLLIN, revents: 0 };
	// SAFETY: one valid pollfd, no wait.
	if unsafe { libc::poll(&raw mut fd, 1, 0) } == -1 {
		return Err(io::Error::last_os_error());
	}
	let mut n: libc::c_int = 0;
	// The ioctl request's integer type differs between platforms.
	let fionread = libc::FIONREAD as _;
	// SAFETY: FIONREAD stores an int through the pointer.
	if unsafe { libc::ioctl(tty.as_raw_fd(), fionread, &raw mut n) } == -1 {
		return Err(io::Error::last_os_error());
	}
	Ok(usize::try_from(n).unwrap_or(0))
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
