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

/// The variable that makes this test binary, run again, the process of
/// [`wait_blocked_waits_for_each_thread_of_the_process`]: the file its
/// running thread makes as it starts.
const RUNNING_THREAD: &str = "PI_SHELL_TEST_RUNNING_THREAD";

/// A process is blocked only once each of its threads is, not only its
/// first: obash's engine thread waits on a futex while its launcher thread
/// finishes the spawn of a command that has already started, and a signal
/// sent then came before obash's wait for the command began (the
/// intermittent failures of `process_signals`'
/// `bash_acts_on_int_only_once_its_foreground_command_died_of_it`). The
/// process, this test binary run again, starts a thread that makes the
/// file, runs for a second without a system call, makes the file with the
/// extension `done` and ends, while the test's thread blocks reading its
/// standard input.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn wait_blocked_waits_for_each_thread_of_the_process() {
	const NAME: &str = "wait_blocked_waits_for_each_thread_of_the_process";
	if let Some(file) = std::env::var_os(RUNNING_THREAD) {
		let file = std::path::PathBuf::from(file);
		std::thread::spawn(move || {
			std::fs::write(&file, "").expect("make the file");
			let until = Instant::now() + Duration::from_secs(1);
			while Instant::now() < until {
				std::hint::spin_loop();
			}
			std::fs::write(file.with_extension("done"), "").expect("make the done file");
		});
		let _ = io::Read::read_to_end(&mut io::stdin(), &mut Vec::new());
		return;
	}
	let dir = tempfile::tempdir().expect("a directory for the files");
	let file = dir.path().join("running");
	let mut child = rerun(NAME, RUNNING_THREAD, &file);
	wait_for_file(&file, "the thread never ran");
	let pid = i32::try_from(child.id()).expect("a pid");
	pty_support::wait_blocked(pid);
	let done = file.with_extension("done").exists();
	child.kill().expect("kill the process");
	child.wait().expect("reap the process");
	assert!(done, "wait_blocked returned while a thread of process {pid} ran");
}

/// The variable that makes this test binary, run again, the process of
/// [`wait_blocked_returns_only_at_a_moment_when_every_thread_is_blocked`]:
/// the file it makes once its threads start handing off.
const HANDOFF: &str = "PI_SHELL_TEST_HANDOFF";

/// `wait_blocked` returns only at a moment when every thread was blocked:
/// the span its two last looks prove still
/// ([`pty_support::wait_blocked_window`]) holds no run of any thread. The
/// process, this test binary run again, has two threads that pass a token
/// back and forth for a second, each asleep for a millisecond while it
/// holds it and asleep waiting for it otherwise, so nearly every look finds
/// both asleep while one of them wakes every millisecond; each logs its
/// runs, from just after it wakes to just before it blocks, on
/// `CLOCK_MONOTONIC` ([`pty_support::now`]), into the file with its number
/// as extension. A logged run lies inside the thread's real one, so a run
/// that overlaps the still span is a false return; a loaded machine that
/// leaves both threads asleep longer (a 1 ms sleep that ends 15 ms late)
/// gives a real still moment, which passes. One look, or two that read
/// the states alone, return during the handoff and fail.
///
/// Held where the system counts a thread's context switches: gVisor counts
/// none ([`pty_support::switches_absent`]), so there the test prints its
/// `ABSENT:` line and makes no run.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn wait_blocked_returns_only_at_a_moment_when_every_thread_is_blocked() {
	const NAME: &str = "wait_blocked_returns_only_at_a_moment_when_every_thread_is_blocked";
	if let Some(file) = std::env::var_os(HANDOFF) {
		hand_off(&std::path::PathBuf::from(file));
		let _ = io::Read::read_to_end(&mut io::stdin(), &mut Vec::new());
		return;
	}
	if let Some(absent) = pty_support::switches_absent() {
		println!("{absent}");
		return;
	}
	let dir = tempfile::tempdir().expect("a directory for the files");
	let file = dir.path().join("handing");
	let mut child = rerun(NAME, HANDOFF, &file);
	wait_for_file(&file, "the threads never started");
	let pid = i32::try_from(child.id()).expect("a pid");
	let (from, to) = pty_support::wait_blocked_window(pid);
	let logs = [file.with_extension("0"), file.with_extension("1")];
	for log in &logs {
		wait_for_file(log, "a thread never wrote its log");
	}
	child.kill().expect("kill the process");
	child.wait().expect("reap the process");
	let mut overlaps = Vec::new();
	for (thread, log) in logs.iter().enumerate() {
		let text = std::fs::read_to_string(log).expect("read a thread's log");
		for line in text.lines() {
			let (woke, blocked) = line.split_once(' ').expect("a run: two times");
			let (woke, blocked): (u64, u64) =
				(woke.parse().expect("a time"), blocked.parse().expect("a time"));
			if woke < to && blocked > from {
				overlaps.push((thread, woke, blocked));
			}
		}
	}
	assert!(
		overlaps.is_empty(),
		"wait_blocked returned with every thread of process {pid} blocked from {from} to {to} (ns), \
		 but these runs (thread, woke, blocked) overlap that span: {overlaps:?}"
	);
}

/// The process of
/// [`wait_blocked_returns_only_at_a_moment_when_every_thread_is_blocked`]:
/// two threads pass a token for a second, each logging its runs; then each
/// writes its log, `file` with its number as extension (made whole by a
/// rename, so a reader sees all or nothing).
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn hand_off(file: &std::path::Path) {
	use std::sync::{Arc, Condvar, Mutex};
	// The token's holder: 0 or 1, and 2 once the handoffs are over.
	let token = Arc::new((Mutex::new(0u8), Condvar::new()));
	let until = Instant::now() + Duration::from_secs(1);
	for me in 0..2u8 {
		let token = Arc::clone(&token);
		let log = file.with_extension(me.to_string());
		std::thread::spawn(move || {
			let mut runs: Vec<(u64, u64)> = Vec::with_capacity(4096);
			let (held, moved) = &*token;
			let mut woke = pty_support::now();
			let mut holder = held.lock().expect("the token");
			loop {
				while *holder != me && *holder != 2 {
					runs.push((woke, pty_support::now()));
					holder = moved.wait(holder).expect("the token");
					woke = pty_support::now();
				}
				if *holder == 2 {
					break;
				}
				drop(holder);
				runs.push((woke, pty_support::now()));
				std::thread::sleep(Duration::from_millis(1));
				woke = pty_support::now();
				holder = held.lock().expect("the token");
				*holder = if Instant::now() < until { 1 - me } else { 2 };
				moved.notify_all();
			}
			drop(holder);
			runs.push((woke, pty_support::now()));
			let text = runs.iter().fold(String::new(), |mut text, (w, b)| {
				use std::fmt::Write as _;
				let _ = writeln!(text, "{w} {b}");
				text
			});
			let part = log.with_extension(format!("{me}.part"));
			std::fs::write(&part, text).expect("write the log");
			std::fs::rename(&part, &log).expect("make the log whole");
		});
	}
	std::fs::write(file, "").expect("make the file");
}

/// The variable that makes this test binary, run again, fork the process
/// of [`wait_parked_waits_for_the_poll_not_a_futex_before_it`]: the file it
/// makes as it starts.
#[cfg(target_os = "linux")]
const GATE: &str = "PI_SHELL_TEST_GATE";

/// A process held to obash's park is at its wait only once its first
/// thread is blocked in `poll`, not while every thread sleeps before it:
/// obash's engine thread waits on a futex in `Launcher::run` while its
/// launcher thread finishes a spawn, both asleep at times, before its wait
/// for the program begins, and two still looks cannot tell that from the
/// wait. The process, forked by this test binary run again so that the
/// thread the test runs on is its first (`libtest` runs a test on a
/// thread of its own), makes the file, waits on a futex (a condition
/// variable) that a second thread, asleep for a second, then wakes, makes
/// the file with the extension `opened`, and blocks in `poll` on its
/// standard input until that ends. A wait that returns before `opened`
/// returned at the gate. `process_signals`' INT test meets the same
/// futex in obash ([`pty_support::wait_blocked`] holds each obash to its
/// park).
///
/// Held where a thread's system call can be read: gVisor has no
/// `/proc/PID/task/TID/syscall` ([`pty_support::calls_absent`]), so there
/// the test prints its `ABSENT:` line and makes no run.
#[cfg(target_os = "linux")]
#[test]
fn wait_parked_waits_for_the_poll_not_a_futex_before_it() {
	const NAME: &str = "wait_parked_waits_for_the_poll_not_a_futex_before_it";
	if let Some(file) = std::env::var_os(GATE) {
		let file = std::path::PathBuf::from(file);
		// SAFETY: fork; the child makes threads and files and ends with
		// `_exit`, never returning into `libtest`.
		match unsafe { libc::fork() } {
			0 => {
				gated(&file);
				// SAFETY: ends the forked process at once.
				unsafe { libc::_exit(0) }
			},
			-1 => panic!("fork: {}", io::Error::last_os_error()),
			forked => {
				println!("stand-in {forked}");
				io::Write::flush(&mut io::stdout()).expect("flush the pid");
				let mut status = 0;
				// SAFETY: waits for the child forked above.
				unsafe { libc::waitpid(forked, &raw mut status, 0) };
			},
		}
		return;
	}
	if let Some(absent) = pty_support::calls_absent() {
		println!("{absent}");
		return;
	}
	let dir = tempfile::tempdir().expect("a directory for the files");
	let file = dir.path().join("gate");
	let mut child = std::process::Command::new(std::env::current_exe().expect("this test binary"))
		.args(["--exact", NAME, "--nocapture"])
		.env(GATE, &file)
		.stdin(std::process::Stdio::piped())
		.stdout(std::process::Stdio::piped())
		.spawn()
		.expect("run this test binary again");
	let stdout = child.stdout.take().expect("the child's output");
	let pid: i32 = io::BufRead::lines(io::BufReader::new(stdout))
		.map_while(Result::ok)
		.find_map(|line| line.strip_prefix("stand-in ").and_then(|p| p.parse().ok()))
		.expect("the forked process's pid");
	wait_for_file(&file, "the forked process never started");
	pty_support::wait_parked(pid);
	let opened = file.with_extension("opened").exists();
	// Its standard input ends: the forked process's `poll` returns and it
	// ends, and so does the process that forked it.
	drop(child.stdin.take());
	child.wait().expect("reap the process");
	assert!(opened, "wait_parked returned while process {pid}'s first thread waited on a futex");
}

/// The forked process of
/// [`wait_parked_waits_for_the_poll_not_a_futex_before_it`].
#[cfg(target_os = "linux")]
fn gated(file: &std::path::Path) {
	use std::sync::{Arc, Condvar, Mutex};
	let gate = Arc::new((Mutex::new(false), Condvar::new()));
	let opener = {
		let gate = Arc::clone(&gate);
		std::thread::spawn(move || {
			std::thread::sleep(Duration::from_secs(1));
			*gate.0.lock().expect("the gate") = true;
			gate.1.notify_all();
		})
	};
	std::fs::write(file, "").expect("make the file");
	let mut open = gate.0.lock().expect("the gate");
	while !*open {
		open = gate.1.wait(open).expect("the gate");
	}
	drop(open);
	let _ = opener.join();
	std::fs::write(file.with_extension("opened"), "").expect("make the opened file");
	let mut stdin = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
	// SAFETY: one valid pollfd; no timeout.
	unsafe { libc::poll(&raw mut stdin, 1, -1) };
}

/// This test binary run again for test `name`, with `var` naming `file`,
/// its standard input piped (it ends when the test drops it) and its
/// output dropped.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn rerun(name: &str, var: &str, file: &std::path::Path) -> std::process::Child {
	std::process::Command::new(std::env::current_exe().expect("this test binary"))
		.args(["--exact", name, "--nocapture"])
		.env(var, file)
		.stdin(std::process::Stdio::piped())
		.stdout(std::process::Stdio::null())
		.spawn()
		.expect("run this test binary again")
}

/// Wait until `file` exists, or fail saying `what` ([`TIMEOUT`]).
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn wait_for_file(file: &std::path::Path, what: &str) {
	let deadline = Instant::now() + TIMEOUT;
	while !file.exists() {
		assert!(Instant::now() < deadline, "{what}");
		std::thread::sleep(Duration::from_millis(5));
	}
}

/// Cleanup keeps a process it knows may be the run's when its environment
/// can no longer be read, and says so, rather than dropping it: a shell (a
/// child `/bin/sh`) runs `env -i /bin/cat`, a process with an empty
/// environment below the shell ([`pty_support::Known::owned`]); a second
/// look whose read of that process fails (`EACCES`) lists it as unread,
/// with the error, and kills nothing. A look whose deadline has passed says
/// it did not finish. `cat` ends once its standard input does.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn cleanup_keeps_a_known_process_whose_environment_cannot_be_read() {
	let dir = tempfile::tempdir().expect("a directory");
	let entry = format!("PI_SHELL_TEST_NOBODY={}", dir.path().display()).into_bytes();
	let mut shell = std::process::Command::new("/bin/sh")
		.args(["-c", "/usr/bin/env -i /bin/cat; :"])
		.stdin(std::process::Stdio::piped())
		.stdout(std::process::Stdio::null())
		.spawn()
		.expect("start the shell");
	let shell_id = pty_support::process_id(i32::try_from(shell.id()).expect("a pid"));
	let mut known = pty_support::Known::default();
	let deadline = Instant::now() + TIMEOUT;
	let cat = loop {
		let first = pty_support::kill_holding(&entry, shell_id, &mut known, false, deadline);
		if let Some((pid, _)) = first
			.unread
			.iter()
			.find(|(_, command)| command == "/bin/cat")
		{
			break *pid;
		}
		assert!(Instant::now() < deadline, "`cat` never showed below the shell: {first:?}");
		std::thread::sleep(Duration::from_millis(5));
	};
	let mut refused = |pid: i32, buf: &mut Vec<u8>| {
		if pid == cat {
			Err(io::Error::from_raw_os_error(libc::EACCES))
		} else {
			pty_support::read_environment(pid, buf)
		}
	};
	let second =
		pty_support::kill_holding_reading(&entry, shell_id, &mut known, true, deadline, &mut refused);
	let late = pty_support::kill_holding(&entry, shell_id, &mut known, true, Instant::now());
	drop(shell.stdin.take());
	shell.wait().expect("reap the shell");
	let refusal = io::Error::from_raw_os_error(libc::EACCES).to_string();
	assert!(
		second.killed.is_empty()
			&& second
				.unread
				.iter()
				.any(|(pid, seen)| *pid == cat && seen.contains(&refusal)),
		"the look whose read of `cat` ({cat}) failed: {second:?}"
	);
	assert!(late.incomplete, "a look past its deadline: {late:?}");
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
