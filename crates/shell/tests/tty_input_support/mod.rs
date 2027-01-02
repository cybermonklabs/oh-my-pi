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
//! A row reads its line from the pty one byte at a time (a byte read past
//! the delimiter of a terminal cannot be given back), so obash runs at a
//! 256 KiB limit: the one built with omp-shell's `test-support` feature, with
//! the limit in its environment (`obash_support::with_small_limit`). At the
//! default limit, 256 MiB, one row took 694 s to 1071 s on a 4-CPU runner,
//! most of it obash's kernel time (platform checks run 52674708802), and
//! under gVisor 4086 s to 5308 s (sami-checks run 52701968361).

#![allow(dead_code, reason = "each test crate uses a subset")]

use std::{
	fs,
	io::Write as _,
	os::fd::AsRawFd as _,
	path::{Path, PathBuf},
	process::Stdio,
	time::{Duration, Instant},
};

use omp_shell::{bash::TtyInfo, sys::tty};

use crate::obash_support::{
	SMALL_LIMIT, SMALL_REFUSED, command, finish, kill_all, obash_test_support_path, with_small_limit,
};

/// One byte past the rows' input limit ([`SMALL_LIMIT`]).
pub const PAST_LIMIT: usize = SMALL_LIMIT + 1;

/// The time after which a run is killed: a run that never ends. At the
/// default limit a row took up to 5308 s for 256 MiB under gVisor, about
/// 21 s per MiB, so about 5 s for the [`SMALL_LIMIT`], beside the 8 s of
/// [`Feed::Slow`]'s slow writer. The nextest bound of a row
/// (`.config/nextest.toml`, 240 s) is past this one.
pub const KILL_AFTER: Duration = Duration::from_secs(120);

/// How long [`on_tty`] waits for obash to exit: past the drain's bounds
/// (`probe::TERMINAL_DRAIN_NS` 5 s, then `probe::TERMINAL_AFTER_FLUSH_NS`
/// 10 s), [`Feed::Slow`]'s 8 s and about 5 s to read the [`SMALL_LIMIT`]
/// under gVisor. An obash still running then is in a drain that does not
/// end: the run is stopped and the row reads what obash wrote, so it fails
/// at its own assertion on that output, not at [`KILL_AFTER`].
pub const EXIT_WITHIN: Duration = Duration::from_secs(60);

const _: () = assert!(EXIT_WITHIN.as_secs() < KILL_AFTER.as_secs());

/// What the shell says when it refuses an input.
pub const REFUSED: &str = SMALL_REFUSED;

/// What the refusal adds when the terminal's pending input was discarded.
pub const DISCARDED: &str = "pending terminal input was discarded";

/// The line the test writes once obash has exited, so the next reader
/// always gets a line: what it reads before this one was left by obash.
pub const SENTINEL: &str = "SENTINEL_AFTER_EXIT";

/// How many bytes of `x` [`Feed::Trapped`] writes before it lets the trap
/// start: once that write is over, obash has read past its input limit and
/// is in the drain, as the pty holds far less than the 256 KiB past the
/// limit (on Linux 64 KiB of buffers and the line discipline's 4 KiB).
pub const IN_DRAIN: usize = SMALL_LIMIT + (256 << 10);

/// The script [`Feed::Trapped`] writes for: once the file `go` exists it
/// sends obash a `TERM`, whose trap writes the file `trapped`, sleeps 3 s
/// and exits with status 3, while the read drains its refused line.
pub const TRAPPED_SCRIPT: &str = "trap 'echo t >trapped; sleep 3; exit 3' TERM; { while [ ! -e go \
                                  ]; do sleep 0.1; done; kill -TERM $$; } & read -r v; echo \
                                  \"READ=$?\"";

/// How the terminal is written.
pub enum Feed {
	/// These bytes, all at once.
	Bulk(Vec<u8>),
	/// [`PAST_LIMIT`] bytes of `x`; once obash has read them all (its read
	/// crossed the limit and its drain reads: [`drained`]), `x` every 200 ms
	/// for 8 s (past the drain's first bound), then a newline and `echo
	/// NEXT`: bytes that come after the flush. The feed writes them itself: a
	/// process per byte took seconds to start on a loaded machine, and the
	/// schedule outran the drain's second bound.
	Slow,
	/// As [`Feed::Slow`], but first these pairs `\x`: a line `read` refuses
	/// for the 4 bytes it keeps beside each escaped character while the
	/// bytes read are still under the limit.
	SlowEscaped(usize),
	/// These bytes, on the terminal before obash starts: a line short enough
	/// for the terminal to hold whole (the line discipline's 4 KiB), for a
	/// row that gives obash a limit below it.
	Prefilled(Vec<u8>),
	/// For [`TRAPPED_SCRIPT`]: [`IN_DRAIN`] bytes of `x`, then the file `go`;
	/// once the trap wrote `trapped`, 3000 bytes of `x`, a newline and `echo
	/// LEFT`, which reach the terminal while the trap sleeps and the read
	/// waits under it.
	Trapped,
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

/// The bytes the terminal `term` holds that no reader took yet.
fn unread(term: &fs::File) -> usize {
	let mut n: libc::c_int = 0;
	// SAFETY: FIONREAD writes one int for the open descriptor.
	let rc = unsafe { libc::ioctl(term.as_raw_fd(), libc::FIONREAD, &raw mut n) };
	assert_eq!(rc, 0, "FIONREAD on the terminal");
	usize::try_from(n).unwrap_or(0)
}

/// Whether the terminal `term` holds nothing unread for 100 ms on end
/// within `limit`: its reader took every byte written, including those the
/// pty's buffers held before the line discipline had room for them.
fn drained(term: &fs::File, limit: Duration) -> bool {
	let deadline = Instant::now() + limit;
	let mut empty = 0;
	while empty < 20 {
		if Instant::now() >= deadline {
			return false;
		}
		empty = if unread(term) == 0 { empty + 1 } else { 0 };
		std::thread::sleep(Duration::from_millis(5));
	}
	true
}

/// Whether `path` exists within `limit`.
fn comes_within(path: &Path, limit: Duration) -> bool {
	let deadline = Instant::now() + limit;
	while !path.exists() {
		if Instant::now() >= deadline {
			return false;
		}
		std::thread::sleep(Duration::from_millis(50));
	}
	true
}

/// Run obash with `args` and `env` on a raw pty, started by `/bin/sh`,
/// which then reads one line of the same terminal as the next reader. An
/// obash that has not exited within [`EXIT_WITHIN`] is stopped with its
/// `/bin/sh`: its [`Ran`] then has no status and no next line, and what
/// obash wrote until then.
pub fn on_tty(args: &[&str], env: &[(&str, &str)], feed: Feed) -> Ran {
	let dir = tempfile::tempdir().expect("temp dir");
	let at = |name: &str| -> PathBuf { dir.path().join(name) };
	let (master, term) = raw_pty();
	let probe = term.try_clone().expect("a duplicate of the terminal");
	if let Feed::Prefilled(bytes) = &feed {
		(&master).write_all(bytes).expect("fill the terminal");
		let deadline = Instant::now() + EXIT_WITHIN;
		while unread(&probe) < bytes.len() {
			assert!(
				Instant::now() < deadline,
				"precondition: the terminal did not take the line whole"
			);
			std::thread::sleep(Duration::from_millis(1));
		}
	}
	let script = r#"o=$1; shift; "$o" "$@" >out 2>err; echo $? >status; IFS= read -r line; printf '%s' "$line" >next"#;
	let mut sh = command("/bin/sh");
	sh.args(["-c", script, "sh", obash_test_support_path()])
		.args(args)
		.current_dir(dir.path());
	with_small_limit(&mut sh);
	for (k, v) in env {
		sh.env(k, v);
	}
	sh.stdin(Stdio::from(term))
		.stdout(Stdio::null())
		.stderr(Stdio::null());
	let mut child = sh.spawn().expect("spawn sh");
	drop(sh);
	let mut writer = master.try_clone().expect("clone the master");
	let files = dir.path().to_owned();
	let feeding = std::thread::spawn(move || match feed {
		Feed::Bulk(bytes) => {
			let _ = writer.write_all(&bytes);
		},
		Feed::Slow => slow(&mut writer, &probe, &vec![b'x'; PAST_LIMIT]),
		Feed::SlowEscaped(pairs) => slow(&mut writer, &probe, &b"\\x".repeat(pairs)),
		Feed::Prefilled(_) => {},
		Feed::Trapped => {
			let _ = writer.write_all(&vec![b'x'; IN_DRAIN]);
			let _ = fs::write(files.join("go"), b"");
			let (trapped, exited) = (files.join("trapped"), files.join("status"));
			let deadline = Instant::now() + EXIT_WITHIN;
			while !trapped.exists() && !exited.exists() && Instant::now() < deadline {
				std::thread::sleep(Duration::from_millis(50));
			}
			if trapped.exists() {
				let mut rest = vec![b'x'; 3000];
				rest.extend_from_slice(b"\necho LEFT\n");
				let _ = writer.write_all(&rest);
			}
		},
	});
	if comes_within(&at("status"), EXIT_WITHIN) {
		feeding.join().expect("the feed");
		let mut master = master;
		master
			.write_all(format!("{SENTINEL}\n").as_bytes())
			.expect("write the sentinel");
		let _ = finish(child, KILL_AFTER);
	} else {
		kill_all(&mut child);
		let _ = child.wait();
		drop(master);
		feeding.join().expect("the feed");
	}
	let read = |name: &str| fs::read_to_string(at(name)).unwrap_or_default();
	Ran { next: read("next"), stdout: read("out"), stderr: read("err"), status: read("status") }
}

/// [`Feed::Slow`] after `first`: once obash's drain reads (its read crossed
/// the limit), `x` every 200 ms for 8 s, then a newline and `echo NEXT`.
fn slow(writer: &mut fs::File, probe: &fs::File, first: &[u8]) {
	let _ = writer.write_all(first);
	// The schedule starts once obash's drain reads: its first bound passes
	// within the 8 s, and its newline within the second.
	let _ = drained(probe, EXIT_WITHIN);
	for _ in 0..40 {
		let _ = writer.write_all(b"x");
		std::thread::sleep(Duration::from_millis(200));
	}
	let _ = writer.write_all(b"\necho NEXT\n");
}
