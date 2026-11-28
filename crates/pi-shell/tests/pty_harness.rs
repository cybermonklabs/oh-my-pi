//! Self-test of the pty harness (`tests/pty_support`): its screen model,
//! the real zsh driven interactively, and obash invoked as `zsh` against
//! `/bin/zsh` on the same terminal sessions.

#![cfg(unix)]

mod pty_support;
mod zsh_oracle;

use std::{io, time::Duration};

use pty_support::{Screen, Spawn, TIMEOUT, differential, have_real_zsh};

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
		pty.read_until("24 80", TIMEOUT)?;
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

/// A resize reaches the terminal both shells' children read.
#[test]
fn a_resize_is_seen_by_both() -> io::Result<()> {
	if !have_real_zsh() {
		return Ok(());
	}
	let script = "read x; stty size";
	let (obash, zsh) = differential(
		Spawn::zsh().args(["-f", "-c", script]),
		Spawn::real_zsh().args(["-f", "-c", script]),
		|pty| {
			// `stty size` reads the size once `read` returns: the resize
			// may come before the shell even started.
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
		std::thread::sleep(Duration::from_millis(300));
		pty.write("\x03")?;
		statuses.push(std::os::unix::process::ExitStatusExt::signal(&pty.wait(TIMEOUT)?));
	}
	assert_eq!(statuses, [Some(libc::SIGINT), Some(libc::SIGINT)]);
	Ok(())
}

/// The resize comes while the shell waits in `read` (the first `stty`
/// reaped, then the shell left idle), and both screens agree.
/// [`a_resize_is_seen_by_both`] resizes as soon as the first size is on the
/// screen, which may be before the shell reads.
#[test]
fn a_resize_while_the_shell_waits_in_read_is_seen_by_both() -> io::Result<()> {
	if !have_real_zsh() {
		return Ok(());
	}
	let script = "stty size; read x; stty size";
	let (obash, zsh) = differential(
		Spawn::zsh().args(["-f", "-c", script]),
		Spawn::real_zsh().args(["-f", "-c", script]),
		|pty| {
			pty.read_until("24 80", TIMEOUT)?;
			// `stty` reaped: the shell has gone on to `read`.
			pty.wait_processes_gone(TIMEOUT)?;
			std::thread::sleep(Duration::from_millis(200));
			pty.resize(30, 100)?;
			pty.write("\r")?;
			pty.read_until("30 100", TIMEOUT)?;
			pty.wait(TIMEOUT).map(drop)
		},
	)?;
	assert_eq!(obash, zsh);
	Ok(())
}

/// The resize comes while the shell waits for a child that reads the
/// terminal (`cat`, seen running in the terminal's session), and both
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
			std::thread::sleep(Duration::from_millis(200));
			pty.resize(30, 100)?;
			pty.write("\r\x04")?;
			pty.read_until("30 100", TIMEOUT)?;
			pty.wait(TIMEOUT).map(drop)
		},
	)?;
	assert_eq!(obash, zsh);
	Ok(())
}
