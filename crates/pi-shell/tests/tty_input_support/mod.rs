//! The run of the terminal rows (`process_input_tty`,
//! `process_input_tty_flush`): obash on a pty in raw mode, started by
//! `/bin/sh`, which then reads one line of the same terminal as the terminal's
//! next reader, as the shell that started obash does in use.
//!
//! The terminal is in raw mode: in canonical mode the kernel ends a line at
//! 4095 bytes, so no line there reaches the limit; a program that puts its
//! terminal in raw mode (a line editor, `stty raw`) gets every byte its
//! writer sends.
//!
//! Each row reads 256 MiB from a pty one byte at a time (a byte read past the
//! delimiter of a terminal cannot be given back). On a 4-CPU runner one row
//! took 694 s alone on an Intel Xeon Platinum 8573C and 1025 s and 1071 s on
//! an AMD EPYC 7763, keeping 1.3 to 1.6 CPUs busy, most of it obash's kernel
//! time; two at once took no longer (628-633 s and 959-996 s), and four at
//! once took 1.37 to 1.41 times as long (912-917 s and 1389-1444 s) (platform
//! checks run 52674708802). So at most two rows run at once: each binary holds
//! two, nextest runs at most two of the four (`.config/nextest.toml`, test
//! group `pi-shell-tty-input`), and under Bazel each binary's target asks for
//! three CPUs (`crates/pi-shell/BUILD.bazel`).

#![allow(dead_code, reason = "each test crate uses a subset")]

use std::{
	fs,
	io::Write as _,
	os::fd::AsRawFd as _,
	path::{Path, PathBuf},
	process::Stdio,
	time::{Duration, Instant},
};

use pi_shell::{bash::TtyInfo, sys::tty};

use crate::obash_support::{command, finish, obash_path};

/// One byte past the input limit (`probe::INPUT_MAX`, 256 MiB).
pub const PAST_LIMIT: usize = (256 << 20) + 1;

/// The time after which a run is killed: a run that never ends. 1.40 times
/// the longest row of run 52674708802 (1071 s, alone, AMD EPYC 7763); the
/// nextest bound of each row is past it (`.config/nextest.toml`), so a run
/// that never ends fails here, with the row's own message.
pub const KILL_AFTER: Duration = Duration::from_secs(1500);

/// What the shell says when it refuses an input.
pub const REFUSED: &str = "input longer than";

/// What the refusal adds when the terminal's pending input was discarded.
pub const DISCARDED: &str = "pending terminal input was discarded";

/// The line the test writes once obash has exited, so the next reader
/// always gets a line: what it reads before this one was left by obash.
pub const SENTINEL: &str = "SENTINEL_AFTER_EXIT";

/// How the terminal is written.
pub enum Feed {
	/// These bytes, all at once.
	Bulk(Vec<u8>),
	/// [`PAST_LIMIT`] bytes of `x`, then another process writes `x` every
	/// 200 ms for 8 s (past the drain's first bound), then a newline and
	/// `echo NEXT`: bytes that come after the flush.
	Slow,
}

/// What one run left.
pub struct Ran {
	/// The first line the shell that started obash read after it exited.
	pub next:   String,
	/// obash's stdout and stderr.
	pub stdout: String,
	pub stderr: String,
	/// obash's exit status.
	pub status: String,
}

/// [`PAST_LIMIT`] bytes of `x`, then `tail`.
pub fn bulk(tail: &[u8]) -> Vec<u8> {
	let mut bytes = vec![b'x'; PAST_LIMIT];
	bytes.extend_from_slice(tail);
	bytes
}

/// A pty whose terminal side is in raw mode: (master, terminal).
fn raw_pty() -> (fs::File, fs::File) {
	let (master, term, _) = tty::open_pty(Some(TtyInfo { rows: 24, cols: 80 })).expect("open a pty");
	let term = fs::File::from(term);
	// SAFETY: `termios` is plain data that tcgetattr fills for the open
	// descriptor; cfmakeraw and tcsetattr read and write only it.
	unsafe {
		let mut t: libc::termios = std::mem::zeroed();
		assert_eq!(libc::tcgetattr(term.as_raw_fd(), &raw mut t), 0, "tcgetattr");
		libc::cfmakeraw(&raw mut t);
		assert_eq!(libc::tcsetattr(term.as_raw_fd(), libc::TCSANOW, &raw const t), 0, "tcsetattr");
	}
	(fs::File::from(master), term)
}

/// Wait for `path` to exist.
fn wait_for(path: &Path, what: &str) {
	let deadline = Instant::now() + KILL_AFTER;
	while !path.exists() {
		assert!(Instant::now() < deadline, "{what} never came");
		std::thread::sleep(Duration::from_millis(50));
	}
}

/// Run obash with `args` and `env` on a raw pty, started by `/bin/sh`,
/// which then reads one line of the same terminal as the next reader.
pub fn on_tty(args: &[&str], env: &[(&str, &str)], feed: Feed) -> Ran {
	let dir = tempfile::tempdir().expect("temp dir");
	let at = |name: &str| -> PathBuf { dir.path().join(name) };
	let (master, term) = raw_pty();
	let script = r#"o=$1; shift; "$o" "$@" >out 2>err; echo $? >status; IFS= read -r line; printf '%s' "$line" >next"#;
	let mut sh = command("/bin/sh");
	sh.args(["-c", script, "sh", obash_path()])
		.args(args)
		.current_dir(dir.path());
	for (k, v) in env {
		sh.env(k, v);
	}
	sh.stdin(Stdio::from(term))
		.stdout(Stdio::null())
		.stderr(Stdio::null());
	let child = sh.spawn().expect("spawn sh");
	drop(sh);
	let mut writer = master.try_clone().expect("clone the master");
	let feeding = std::thread::spawn(move || match feed {
		Feed::Bulk(bytes) => {
			let _ = writer.write_all(&bytes);
		},
		Feed::Slow => {
			let _ = writer.write_all(&vec![b'x'; PAST_LIMIT]);
			let mut slow = command("/bin/sh");
			slow.args([
				"-c",
				"i=0; while [ $i -lt 40 ]; do printf x; sleep 0.2; i=$((i+1)); done; printf '\\necho \
				 NEXT\\n'",
			]);
			slow.stdout(Stdio::from(writer)).stderr(Stdio::null());
			let _ = slow.status();
		},
	});
	wait_for(&at("status"), "obash's exit");
	feeding.join().expect("the feed");
	let mut master = master;
	master
		.write_all(format!("{SENTINEL}\n").as_bytes())
		.expect("write the sentinel");
	let _ = finish(child, KILL_AFTER);
	let read = |name: &str| fs::read_to_string(at(name)).unwrap_or_default();
	let ran = Ran {
		next:   read("next"),
		stdout: read("out"),
		stderr: read("err"),
		status: read("status"),
	};
	eprintln!(
		"obash {args:?}: status {:?}; next line {:?}; stdout {:?}; stderr {:?}",
		ran.status.trim(),
		ran.next,
		ran.stdout,
		ran.stderr
	);
	ran
}
