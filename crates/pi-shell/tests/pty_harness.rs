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
	/// Whether `pid` is blocked, stopped or gone: no thread of it running or
	/// in an uninterruptible wait (state `R` or `D` in
	/// `/proc/PID/task/TID/stat`).
	fn blocked(pid: i32) -> bool {
		let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task")) else {
			return true;
		};
		!tasks.flatten().any(|task| {
			std::fs::read_to_string(task.path().join("stat")).is_ok_and(|stat| {
				let state = stat
					.rfind(')')
					.and_then(|close| stat[close + 1..].split_whitespace().next());
				matches!(state, Some("R" | "D"))
			})
		})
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

/// The variable that makes this test binary, run again, the process of
/// [`wait_blocked_waits_for_each_thread_of_the_process`]: the file its
/// running thread makes as it starts.
const RUNNING_THREAD: &str = "PI_SHELL_TEST_RUNNING_THREAD";

/// A process is blocked only once each of its threads is, not only its
/// first: obash's thread waits on a futex while its launcher thread
/// finishes the spawn of a command that has already started, and a signal
/// sent then came before obash's wait for the command began (the
/// intermittent failures of `process_signals`'
/// `bash_acts_on_int_only_once_its_foreground_command_died_of_it`). The
/// process, this test binary run again, starts a thread that makes the
/// file, runs for a second without a system call, makes the file with the
/// extension `done`, then blocks reading its standard input; the rest of
/// its threads are blocked all the while.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn wait_blocked_waits_for_each_thread_of_the_process() {
	const NAME: &str = "wait_blocked_waits_for_each_thread_of_the_process";
	if let Some(file) = std::env::var_os(RUNNING_THREAD) {
		let file = std::path::PathBuf::from(file);
		let thread = std::thread::spawn(move || {
			std::fs::write(&file, "").expect("make the file");
			let until = Instant::now() + Duration::from_secs(1);
			while Instant::now() < until {
				std::hint::spin_loop();
			}
			std::fs::write(file.with_extension("done"), "").expect("make the done file");
			let _ = io::Read::read_to_end(&mut io::stdin(), &mut Vec::new());
		});
		let _ = thread.join();
		return;
	}
	let dir = tempfile::tempdir().expect("a directory for the files");
	let file = dir.path().join("running");
	let mut child = std::process::Command::new(std::env::current_exe().expect("this test binary"))
		.args(["--exact", NAME, "--nocapture"])
		.env(RUNNING_THREAD, &file)
		.stdin(std::process::Stdio::piped())
		.stdout(std::process::Stdio::null())
		.spawn()
		.expect("run this test binary again");
	let deadline = Instant::now() + TIMEOUT;
	while !file.exists() {
		assert!(Instant::now() < deadline, "the thread never ran");
		std::thread::sleep(Duration::from_millis(5));
	}
	let pid = i32::try_from(child.id()).expect("a pid");
	pty_support::wait_blocked(pid);
	let done = file.with_extension("done").exists();
	child.kill().expect("kill the process");
	child.wait().expect("reap the process");
	assert!(done, "wait_blocked returned while a thread of process {pid} ran");
}

/// The variable that makes this test binary, run again, the process of
/// [`wait_blocked_waits_for_one_moment_when_every_thread_is_blocked`]: the
/// file it makes once its threads hand off.
const HANDOFF: &str = "PI_SHELL_TEST_HANDOFF";

/// A look that finds each thread blocked is not one moment when all are:
/// the threads are read one after another, and a thread read asleep can
/// be woken by one read later, which has gone back to sleep by then. obash
/// does that at each spawn: its thread waits on a futex in `Launcher::run`
/// until the launcher thread (`serve`, `launch`) hands the spawn back and
/// sleeps again, and the woken thread has yet to begin its wait for the
/// command. The process, this test binary run again, has two threads that
/// pass a token back and forth for a second, each asleep for a millisecond
/// while it holds it and asleep waiting for it otherwise, so nearly every
/// look finds both asleep while one of them wakes every millisecond. Then
/// it makes the file with the extension `done` and both sleep for good.
///
/// Held where the system counts a thread's context switches, as the
/// `SigIgn` rows of `process_signals`'
/// `an_asynchronous_command_ignores_int_and_quit` are held where
/// `/proc/PID/status` shows `SigIgn`: gVisor reports every count as 0 (also
/// this thread's, after it slept), and its CPU clocks move in 10 ms ticks, so
/// nothing it shows marks a thread's brief run, and
/// [`pty_support::wait_blocked`] can prove no more than two looks with
/// every thread blocked (build Job `builds/infra-psigint-probe-gvisor-v8szj`).
/// There the run is made and its end not asserted.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn wait_blocked_waits_for_one_moment_when_every_thread_is_blocked() {
	const NAME: &str = "wait_blocked_waits_for_one_moment_when_every_thread_is_blocked";
	if let Some(file) = std::env::var_os(HANDOFF) {
		let file = std::path::PathBuf::from(file);
		// The token's holder: 0 or 1, and 2 once the handoffs are over.
		let token = std::sync::Arc::new((std::sync::Mutex::new(0u8), std::sync::Condvar::new()));
		let until = Instant::now() + Duration::from_secs(1);
		let pass = move |me: u8, token: &(std::sync::Mutex<u8>, std::sync::Condvar)| {
			let (held, moved) = token;
			let mut holder = held.lock().expect("the token");
			loop {
				while *holder != me && *holder != 2 {
					holder = moved.wait(holder).expect("the token");
				}
				if *holder == 2 {
					break;
				}
				drop(holder);
				std::thread::sleep(Duration::from_millis(1));
				holder = held.lock().expect("the token");
				*holder = if Instant::now() < until { 1 - me } else { 2 };
				moved.notify_all();
			}
			drop(holder);
		};
		let other = std::sync::Arc::clone(&token);
		let thread = std::thread::spawn(move || pass(1, &other));
		std::fs::write(&file, "").expect("make the file");
		pass(0, &token);
		let _ = thread.join();
		std::fs::write(file.with_extension("done"), "").expect("make the done file");
		let _ = io::Read::read_to_end(&mut io::stdin(), &mut Vec::new());
		return;
	}
	let dir = tempfile::tempdir().expect("a directory for the files");
	let file = dir.path().join("handing");
	let mut child = std::process::Command::new(std::env::current_exe().expect("this test binary"))
		.args(["--exact", NAME, "--nocapture"])
		.env(HANDOFF, &file)
		.stdin(std::process::Stdio::piped())
		.stdout(std::process::Stdio::null())
		.spawn()
		.expect("run this test binary again");
	let deadline = Instant::now() + TIMEOUT;
	while !file.exists() {
		assert!(Instant::now() < deadline, "the threads never started");
		std::thread::sleep(Duration::from_millis(5));
	}
	let pid = i32::try_from(child.id()).expect("a pid");
	pty_support::wait_blocked(pid);
	let done = file.with_extension("done").exists();
	child.kill().expect("kill the process");
	child.wait().expect("reap the process");
	assert!(
		done || !switches_counted(),
		"wait_blocked returned while the threads of process {pid} handed off"
	);
}

/// Whether the system counts this thread's context switches: after a
/// sleep, its `voluntary_ctxt_switches` (`/proc/thread-self/status`) is
/// more than 0. macOS's count (`pti_csw`) always moves.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn switches_counted() -> bool {
	if cfg!(target_os = "macos") {
		return true;
	}
	std::thread::sleep(Duration::from_millis(1));
	std::fs::read_to_string("/proc/thread-self/status").is_ok_and(|status| {
		status.lines().any(|line| {
			line
				.strip_prefix("voluntary_ctxt_switches:")
				.and_then(|n| n.trim().parse::<u64>().ok())
				.is_some_and(|n| n > 0)
		})
	})
}
