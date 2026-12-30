//! Self-test of the pty harness (`tests/pty_support`): its screen model,
//! the real zsh driven interactively, and obash invoked as `zsh` against
//! `/bin/zsh` on the same terminal sessions.

#![cfg(unix)]

mod pty_support;
mod zsh_oracle;

use std::{
	io,
	time::{Duration, Instant},
};

use pi_shell::sys::proc;
use pty_support::{Pty, Screen, Spawn, TIMEOUT, differential, have_real_zsh};

#[test]
fn the_screen_model_prints_wraps_and_erases() {
	let mut s = Screen::new(3, 5);
	s.feed(b"abcdefg\r\nxy\x1b[1;2H\x1b[K");
	assert_eq!(s.contents(), "a\nfg\nxy");
	s.feed(b"\x1b[2J\x1b[Hhi\x1b[6n");
	assert_eq!(s.contents(), "hi");
	assert_eq!(s.take_replies(), b"\x1b[1;3R");
}

#[test]
fn the_screen_model_scrolls_and_switches_screens() {
	let mut s = Screen::new(2, 4);
	s.feed(b"1\r\n2\r\n3");
	assert_eq!(s.contents(), "2\n3");
	s.feed(b"\x1b[?1049hX\x1b[?1049l");
	assert_eq!(s.contents(), "2\n3");
	s.feed("\x1b]0;title\x07é漢".as_bytes());
	assert_eq!(s.row(1), "3é漢");
	s.resize(3, 6);
	assert_eq!(s.contents(), "2\n3é漢");
}

/// The harness drives a real interactive zsh: prompt, a command, a resize
/// it notices (`SIGWINCH`), `exit`.
#[test]
fn drives_the_real_zsh_interactively() -> io::Result<()> {
	if !have_real_zsh() {
		return Ok(());
	}
	let mut zsh = Spawn::real_zsh()
		.args(["-f", "-i"])
		.env("PS1", "P> ")
		.spawn()?;
	// Screen rows are compared without trailing blanks.
	zsh.wait_screen_contains("P>", TIMEOUT)?;
	zsh.write("print -r -- $((6*7))\r")?;
	zsh.wait_screen_contains("42", TIMEOUT)?;
	zsh.resize(30, 100)?;
	zsh.write("print -r -- size=$LINES:$COLUMNS\r")?;
	zsh.wait_screen_contains("size=30:100", TIMEOUT)?;
	zsh.write("exit 3\r")?;
	assert_eq!(zsh.wait(TIMEOUT)?.code(), Some(3));
	Ok(())
}

/// Readiness requires both non-canonical input and disabled kernel echo;
/// otherwise a first key can be echoed before the editor draws its prompt.
#[test]
fn waits_until_line_editor_disables_echo() -> io::Result<()> {
	let mut pty = Spawn::new("/bin/sh")
		.args([
			"-c",
			"stty -icanon echo; printf half; read line; stty -icanon -echo; printf ready; read line; \
			 printf 'got:%s\\n' \"$line\"",
		])
		.spawn()?;
	pty.read_until("half", TIMEOUT)?;
	let err = pty.wait_raw(Duration::from_millis(100)).unwrap_err();
	assert_eq!(err.kind(), io::ErrorKind::TimedOut);
	pty.write("go\r")?;
	pty.read_until("ready", TIMEOUT)?;
	pty.wait_raw(TIMEOUT)?;
	pty.write("last\r")?;
	pty.read_until("got:last", TIMEOUT)?;
	assert_eq!(pty.output().matches("last").count(), 1, "the kernel echoed a key");
	assert!(pty.wait(TIMEOUT)?.success());
	Ok(())
}

/// The same `-c` session on obash-as-zsh and the real zsh: a terminal on
/// stdin, its size, a line read in canonical mode (echoed by the tty)
/// leave the same screen.
#[test]
fn obash_as_zsh_and_zsh_leave_the_same_screen() -> io::Result<()> {
	if !have_real_zsh() {
		return Ok(());
	}
	let script = "if [ -t 0 ]; then print tty; fi; stty size; read line; print -r -- \"got:$line\"";
	let run = |pty: &mut pty_support::Pty| -> io::Result<()> {
		// The keys go once the size line has ended, newline and all. The
		// terminal echoes a key as it takes it in, and Linux writes a line's
		// text and its newline (`\r\n` under `ONLCR`) in two steps, each
		// under the line discipline's output lock, which the echo can take
		// between them (`n_tty_write`: `process_output_block`, then
		// `process_output`). Keys typed on "24 80" alone were echoed inside
		// the size line: the real zsh's screen read "24 80abc" in the gate's
		// Rust row at Cut19.
		pty.read_until("24 80\r\n", TIMEOUT)?;
		pty.write("abc\r")?;
		pty.read_until("got:abc", TIMEOUT)?;
		assert_eq!(pty.wait(TIMEOUT)?.code(), Some(0));
		Ok(())
	};
	let (obash, zsh) = differential(
		Spawn::zsh().args(["-f", "-c", script]),
		Spawn::real_zsh().args(["-f", "-c", script]),
		run,
	)?;
	assert_eq!(obash, zsh);
	assert_eq!(zsh, "tty\n24 80\nabc\ngot:abc");
	Ok(())
}

/// A differential test with no real zsh to compare with has not passed:
/// the oracle's check reports it (`UNCOMPARED:`) and fails it, so a
/// machine without the real zsh shows such a test failed. With
/// `PI_TEST_ALLOW_UNCOMPARED=1` the test goes on after the report; with the
/// real zsh nothing is reported and the test compares. Each case is a child
/// run of this binary's [`asks_the_oracle`] under its own
/// `PI_TEST_REAL_ZSH`.
#[test]
fn a_test_with_no_real_zsh_fails_and_one_with_it_compares() {
	if !have_real_zsh() {
		return;
	}
	let dir = tempfile::tempdir().expect("a directory with no zsh in it");
	let missing = dir.path().join("zsh");
	let child = |zsh: &std::path::Path, allow: bool| {
		let mut cmd = std::process::Command::new(std::env::current_exe().expect("this test binary"));
		cmd.args(["--exact", "asks_the_oracle", "--nocapture"])
			.env("PI_TEST_REAL_ZSH", zsh)
			.env_remove("PI_TEST_ALLOW_UNCOMPARED");
		if allow {
			cmd.env("PI_TEST_ALLOW_UNCOMPARED", "1");
		}
		let out = cmd.output().expect("run this test binary");
		(out.status.success(), String::from_utf8_lossy(&out.stderr).into_owned())
	};
	let report = format!("UNCOMPARED: asks_the_oracle: {} does not exist", missing.display());
	let (passed, err) = child(&missing, false);
	assert!(!passed && err.contains(&report), "no zsh: the report, then a failure:\n{err}");
	let (passed, err) = child(&missing, true);
	assert!(
		passed && err.contains(&report),
		"PI_TEST_ALLOW_UNCOMPARED=1: the report, then a pass:\n{err}"
	);
	let (passed, err) = child(&zsh_oracle::path(), false);
	assert!(
		passed && !err.contains("UNCOMPARED"),
		"the real zsh: no report, and a comparison:\n{err}"
	);
}

/// A differential test that asks the oracle, then compares obash with the
/// real zsh on one `-c` command; the child of
/// [`a_test_with_no_real_zsh_fails_and_one_with_it_compares`].
#[test]
fn asks_the_oracle() -> io::Result<()> {
	if !have_real_zsh() {
		return Ok(());
	}
	let script = "print -r -- $((6*7))";
	let run = |pty: &mut Pty| -> io::Result<()> {
		pty.read_until("42", TIMEOUT)?;
		assert_eq!(pty.wait(TIMEOUT)?.code(), Some(0));
		Ok(())
	};
	let (obash, zsh) = differential(
		Spawn::zsh().args(["-f", "-c", script]),
		Spawn::real_zsh().args(["-f", "-c", script]),
		run,
	)?;
	assert_eq!(obash, zsh);
	assert_eq!(zsh, "42");
	Ok(())
}

/// A resize reaches the terminal both shells' children read.
#[test]
fn a_resize_is_seen_by_both() -> io::Result<()> {
	if !have_real_zsh() {
		return Ok(());
	}
	// The first size shows the shell has started and run a child: the
	// resize comes while it runs, not before it has seen the terminal.
	let script = "stty size; read x; stty size";
	let (obash, zsh) = differential(
		Spawn::zsh().args(["-f", "-c", script]),
		Spawn::real_zsh().args(["-f", "-c", script]),
		|pty| {
			// `stty size` reads the size once `read` returns: the resize
			// may come before the shell even started.
			pty.read_until("24 80", TIMEOUT)?;
			pty.resize(30, 100)?;
			pty.write("\r")?;
			pty.read_until("30 100", TIMEOUT)?;
			pty.wait(TIMEOUT).map(drop)
		},
	)?;
	assert_eq!(obash, zsh);
	Ok(())
}

/// A resize that comes while each shell waits in `read` reaches the child
/// that runs after it. The resize waits for that state, not for a time:
/// the first `stty` has printed and been reaped (the shell has no child
/// left) and the shell is blocked, which past that point only the `read`
/// can be. Both waits read `/proc` here, in the test, so that this file
/// needs nothing beyond its own harness; `blocked` reads the state that
/// `pty_support::wait_blocked` reads where a tree has that helper.
#[cfg(target_os = "linux")]
#[test]
fn a_resize_while_the_shell_waits_in_read_is_seen_by_both() -> io::Result<()> {
	if !have_real_zsh() {
		return Ok(());
	}
	/// Whether a thread of `pid` has a child.
	fn has_children(pid: i32) -> bool {
		std::fs::read_dir(format!("/proc/{pid}/task"))
			.into_iter()
			.flatten()
			.flatten()
			.any(|task| {
				std::fs::read_to_string(task.path().join("children"))
					.is_ok_and(|c| !c.trim().is_empty())
			})
	}
	/// Whether `pid` is blocked, stopped or gone: not running and not in an
	/// uninterruptible wait (state `R` or `D` in `/proc/PID/stat`).
	fn blocked(pid: i32) -> bool {
		let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
			return true;
		};
		let state = stat
			.rfind(')')
			.and_then(|close| stat[close + 1..].split_whitespace().next());
		!matches!(state, Some("R" | "D"))
	}
	let script = "stty size; read x; stty size";
	let (obash, zsh) = differential(
		Spawn::zsh().args(["-f", "-c", script]),
		Spawn::real_zsh().args(["-f", "-c", script]),
		|pty| {
			pty.read_until("24 80\r\n", TIMEOUT)?;
			let deadline = std::time::Instant::now() + TIMEOUT;
			while has_children(pty.pid()) {
				assert!(std::time::Instant::now() < deadline, "the first stty was never reaped");
				std::thread::sleep(Duration::from_millis(5));
			}
			while !blocked(pty.pid()) {
				assert!(std::time::Instant::now() < deadline, "the shell never blocked in its read");
				std::thread::sleep(Duration::from_millis(5));
			}
			pty.resize(30, 100)?;
			pty.write("\r")?;
			pty.read_until("30 100", TIMEOUT)?;
			pty.wait(TIMEOUT).map(drop)
		},
	)?;
	assert_eq!(obash, zsh);
	Ok(())
}

/// `^C` on the terminal ends `zsh -c 'sleep 100'` by `SIGINT`, the shell
/// and the command alike (they share the foreground process group).
#[test]
fn ctrl_c_ends_a_foreground_command_like_zsh() -> io::Result<()> {
	if !have_real_zsh() {
		return Ok(());
	}
	let mut statuses = Vec::new();
	for spawn in [Spawn::zsh(), Spawn::real_zsh()] {
		let mut pty = spawn.args(["-f", "-c", "sleep 100"]).spawn()?;
		wait_for_sleep(&pty)?;
		pty.write("\x03")?;
		statuses.push(std::os::unix::process::ExitStatusExt::signal(&pty.wait(TIMEOUT)?));
	}
	assert_eq!(statuses, [Some(libc::SIGINT), Some(libc::SIGINT)]);
	Ok(())
}

/// Wait until `sleep` has exec'd in the terminal's session (forked by the
/// shell or exec'd in its place): `^C` then comes while the command runs,
/// not while a shell starts. It looks 1 ms apart at first, at most 20 ms
/// apart later.
fn wait_for_sleep(pty: &Pty) -> io::Result<()> {
	let deadline = Instant::now() + TIMEOUT;
	let mut pause = Duration::from_millis(1);
	while !proc::session_members(pty.pid())?
		.iter()
		.any(|p| p.name == "sleep" && p.state != proc::ProcState::Zombie)
	{
		if Instant::now() >= deadline {
			return Err(io::Error::new(io::ErrorKind::TimedOut, "sleep never ran on the terminal"));
		}
		std::thread::sleep(pause);
		pause = (pause * 2).min(Duration::from_millis(20));
	}
	Ok(())
}

/// The resize comes while the shell waits for a child that reads the
/// terminal: `cat` runs in the terminal's session, and it and the shell are
/// blocked (`cat` in its read, the shell in its wait for it), and both
/// screens agree.
#[test]
fn a_resize_while_the_shell_waits_for_a_child_is_seen_by_both() -> io::Result<()> {
	if !have_real_zsh() {
		return Ok(());
	}
	let script = "cat; stty size";
	let (obash, zsh) = differential(
		Spawn::zsh().args(["-f", "-c", script]),
		Spawn::real_zsh().args(["-f", "-c", script]),
		|pty| {
			let deadline = std::time::Instant::now() + TIMEOUT;
			while !pi_shell::sys::proc::session_members(pty.pid())?
				.iter()
				.any(|p| p.name == "cat" && p.state != pi_shell::sys::proc::ProcState::Zombie)
			{
				if std::time::Instant::now() >= deadline {
					return Err(io::Error::new(io::ErrorKind::TimedOut, "`cat` never ran"));
				}
				std::thread::sleep(Duration::from_millis(5));
			}
			pty_support::wait_blocked(pty.pid());
			pty.resize(30, 100)?;
			pty.write("\r\x04")?;
			pty.read_until("30 100", TIMEOUT)?;
			pty.wait(TIMEOUT).map(drop)
		},
	)?;
	assert_eq!(obash, zsh);
	Ok(())
}
