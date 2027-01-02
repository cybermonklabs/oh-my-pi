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

use omp_shell::sys::proc;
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
		// Type only once the size line has ended, newline and all. Linux's
		// n_tty_write writes text and its ONLCR newline in separate steps
		// (process_output_block, then process_output). Echo can take the
		// output lock between them, putting keys inside the size line.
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
/// real zsh nothing is reported and the test compares. A zsh that is not 5.9
/// fails a test that needs 5.9's own output the same way. Each case is a
/// child run of this binary's [`asks_the_oracle`] or [`asks_for_zsh_5_9`]
/// under its own `PI_TEST_REAL_ZSH`.
#[test]
fn a_test_with_no_real_zsh_fails_and_one_with_it_compares() {
	if !have_real_zsh() {
		return;
	}
	let dir = tempfile::tempdir().expect("a directory with no zsh in it");
	let missing = dir.path().join("zsh");
	let child = |test: &str, zsh: &std::path::Path, allow: bool| {
		let mut cmd = std::process::Command::new(std::env::current_exe().expect("this test binary"));
		cmd.args(["--exact", test, "--nocapture"])
			.env("PI_TEST_REAL_ZSH", zsh)
			.env_remove("PI_TEST_ALLOW_UNCOMPARED");
		if allow {
			cmd.env("PI_TEST_ALLOW_UNCOMPARED", "1");
		}
		let out = cmd.output().expect("run this test binary");
		(out.status.success(), String::from_utf8_lossy(&out.stderr).into_owned())
	};
	let report = format!("UNCOMPARED: asks_the_oracle: {} does not exist", missing.display());
	let (passed, err) = child("asks_the_oracle", &missing, false);
	assert!(!passed && err.contains(&report), "no zsh: the report, then a failure:\n{err}");
	let (passed, err) = child("asks_the_oracle", &missing, true);
	assert!(
		passed && err.contains(&report),
		"PI_TEST_ALLOW_UNCOMPARED=1: the report, then a pass:\n{err}"
	);
	let (passed, err) = child("asks_the_oracle", &zsh_oracle::path(), false);
	assert!(
		passed && !err.contains("UNCOMPARED"),
		"the real zsh: no report, and a comparison:\n{err}"
	);
	// A zsh that is not 5.9 (the control: the real zsh 5.9 passes).
	let old = dir.path().join("zsh-5.8");
	std::fs::write(&old, "#!/bin/sh\necho 'zsh 5.8 (x86_64-pc-linux-gnu)'\n")
		.expect("a zsh 5.8 stand-in");
	{
		use std::os::unix::fs::PermissionsExt as _;
		std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o755))
			.expect("an executable stand-in");
	}
	let report = format!("UNCOMPARED: asks_for_zsh_5_9: {} is not zsh 5.9", old.display());
	let (passed, err) = child("asks_for_zsh_5_9", &old, false);
	assert!(!passed && err.contains(&report), "zsh 5.8: the report, then a failure:\n{err}");
	let (passed, err) = child("asks_for_zsh_5_9", &old, true);
	assert!(
		passed && err.contains(&report),
		"zsh 5.8, PI_TEST_ALLOW_UNCOMPARED=1: the report, then a pass:\n{err}"
	);
	// The control needs the real zsh to be 5.9. The oracle's own check
	// reports one that is not and fails this test, unless
	// PI_TEST_ALLOW_UNCOMPARED=1 lets it go on without the control.
	if zsh_oracle::is_zsh_5_9() {
		let (passed, err) = child("asks_for_zsh_5_9", &zsh_oracle::path(), false);
		assert!(passed && !err.contains("UNCOMPARED"), "zsh 5.9: no report:\n{err}");
	}
}

/// A test that needs zsh 5.9's own output asks for it; the child of
/// [`a_test_with_no_real_zsh_fails_and_one_with_it_compares`].
#[test]
fn asks_for_zsh_5_9() {
	let _ = zsh_oracle::is_zsh_5_9();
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

/// `wait_blocked` ends for an idle obash however late its looks come. The
/// obash waits for its foreground `cat`, which waits for a line on the
/// terminal. Nothing runs, but obash's engine parks with a 50 ms time-out
/// while it waits (`process::wait_runnable`), so that thread wakes and
/// blocks again every 50 ms and its count of context switches moves. On a
/// CPU shared with heavier work (the test and its shells pinned to one CPU
/// under nice 10, beside 32 busy loops there) the harness's looks come
/// further apart than that, and a wait that needs the engine's count
/// unchanged between two looks reaches its bound ([`TIMEOUT`]) with nothing
/// running. The verdict is whether the wait returned, with the obash still
/// waiting for `cat`: no clock is read for it. Unforced, the looks come
/// 3 ms apart, and a wait of either kind returns.
#[cfg(target_os = "linux")]
#[test]
fn wait_blocked_ends_for_an_idle_obash_however_late_its_looks_come() -> io::Result<()> {
	let mut pty = Spawn::zsh()
		.args(["-f", "-c", "print -r -- ready; cat"])
		.spawn()?;
	pty.read_until("ready", TIMEOUT)?;
	pty_support::wait_blocked(pty.pid());
	assert!(
		pty.wait(Duration::ZERO)
			.is_err_and(|e| e.kind() == io::ErrorKind::TimedOut),
		"the obash ended before its wait was over"
	);
	pty.write("\x04")?;
	assert!(pty.wait(TIMEOUT)?.success());
	Ok(())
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
/// Requires context-switch counts that include blocking waits: gVisor
/// counts only `sched_yield`, not a sleep's switch
/// ([`pty_support::switches_absent`]).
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
		if !omp_shell::testkit::absent::record(NAME, &absent) {
			println!("{absent}");
		}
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

/// The variable that makes this test binary, run again, the process of
/// [`where_no_switch_is_counted_one_look_ends_the_wait`]: the file it makes
/// once its threads yield.
#[cfg(target_os = "linux")]
const YIELDING: &str = "PI_SHELL_TEST_YIELDING";

/// The threads of [`where_no_switch_is_counted_one_look_ends_the_wait`]'s
/// process that each yield (`sched_yield`) and sleep a millisecond, again
/// and again.
#[cfg(target_os = "linux")]
const YIELDERS: usize = 8;

/// Where no context switch is counted (gVisor), `wait_blocked` ends at one
/// look that finds every thread blocked, also for a process whose counts
/// move between any two looks. gVisor counts a thread's `sched_yield`
/// calls alone, as its voluntary switches (`still::switches_absent`); the
/// process, this test binary run again, has [`YIELDERS`] threads that each
/// yield and sleep a millisecond in a loop, so some count moves between
/// two looks 3 ms apart (the wait's gap), while each thread is asleep at
/// nearly every read; its first thread blocks reading its standard input.
/// A wait that needs the same threads with the same counts in two looks
/// never ends here and fails at its bound, as `process_signals`' INT test
/// did as root under gVisor once in 300 runs: there the shell's command
/// forks `/bin/sleep 0.01` in a loop, so each look found another `sleep`
/// (Job builds/infra-psigint-r13-gvisor-root-p9q4n).
///
/// Where context switches are counted (natively) the same process is no
/// still moment: each of 20 pairs of looks 100 ms apart, through which
/// every one of its yielders has woken many times, finds counts that
/// moved, so none proves a still moment ([`pty_support::two_looks`]) and
/// `wait_blocked` takes two looks with the same counts there. One pair is
/// not enough: a pair compared by thread states alone, counts ignored,
/// finds every yielder asleep about two times in three. The test prints
/// nothing on either platform.
#[cfg(target_os = "linux")]
#[test]
fn where_no_switch_is_counted_one_look_ends_the_wait() {
	const NAME: &str = "where_no_switch_is_counted_one_look_ends_the_wait";
	if let Some(file) = std::env::var_os(YIELDING) {
		for _ in 0..YIELDERS {
			std::thread::spawn(|| {
				loop {
					std::thread::yield_now();
					std::thread::sleep(Duration::from_millis(1));
				}
			});
		}
		std::fs::write(file, "").expect("make the file");
		let _ = io::Read::read_to_end(&mut io::stdin(), &mut Vec::new());
		return;
	}
	let counted = pty_support::switches_absent().is_none();
	let dir = tempfile::tempdir().expect("a directory for the file");
	let file = dir.path().join("yielding");
	let mut child = rerun(NAME, YIELDING, &file);
	wait_for_file(&file, "the threads never started");
	let pid = i32::try_from(child.id()).expect("a pid");
	if counted {
		let windows: Vec<(u64, u64)> = (0..20)
			.filter_map(|_| pty_support::two_looks(pid, Duration::from_millis(100)))
			.collect();
		child.kill().expect("kill the process");
		child.wait().expect("reap the process");
		assert!(
			windows.is_empty(),
			"pairs of looks 100 ms apart at process {pid}, whose threads switch all through, proved \
			 still moments {windows:?}"
		);
		return;
	}
	let began = Instant::now();
	let (from, to) = pty_support::wait_blocked_window(pid);
	let took = began.elapsed();
	child.kill().expect("kill the process");
	child.wait().expect("reap the process");
	assert!(
		from <= to && took < TIMEOUT,
		"wait_blocked for process {pid} took {took:?} and gave the look from {from} to {to} (ns)"
	);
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
/// the test records its `ABSENT:` line (`omp_shell::testkit::absent`), or
/// prints it where nothing records it, and makes no run.
#[cfg(target_os = "linux")]
#[test]
fn wait_parked_waits_for_the_poll_not_a_futex_before_it() {
	const NAME: &str = "wait_parked_waits_for_the_poll_not_a_futex_before_it";
	if let Some(file) = std::env::var_os(GATE) {
		let file = std::path::PathBuf::from(file);
		// SAFETY: fork; the child makes threads and files and ends with
		// `_exit`, never returning into `libtest`, a panic included.
		match unsafe { libc::fork() } {
			0 => {
				let fine = std::panic::catch_unwind(|| gated(&file)).is_ok();
				// SAFETY: ends the forked process at once.
				unsafe { libc::_exit(i32::from(!fine)) }
			},
			-1 => panic!("fork: {}", io::Error::last_os_error()),
			forked => {
				println!("stand-in {forked}");
				io::Write::flush(&mut io::stdout()).expect("flush the pid");
				let mut status = 0;
				// SAFETY: waits for the child forked above.
				let waited = unsafe { libc::waitpid(forked, &raw mut status, 0) };
				assert_eq!(waited, forked, "wait for the stand-in: {}", io::Error::last_os_error());
				assert!(
					libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0,
					"the stand-in {forked} ended with wait status {status:#x}"
				);
			},
		}
		return;
	}
	if let Some(absent) = pty_support::calls_absent() {
		if !omp_shell::testkit::absent::record(NAME, &absent) {
			println!("{absent}");
		}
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
	// Read all it prints, to its end, so it never writes to a closed pipe.
	let (pids, lines) = std::sync::mpsc::channel();
	let reader = std::thread::spawn(move || {
		let mut all = String::new();
		for line in io::BufRead::lines(io::BufReader::new(stdout)).map_while(Result::ok) {
			if let Some(pid) = line
				.strip_prefix("stand-in ")
				.and_then(|p| p.parse::<i32>().ok())
			{
				let _ = pids.send(pid);
			}
			all.push_str(&line);
			all.push('\n');
		}
		all
	});
	let pid = lines
		.recv_timeout(TIMEOUT)
		.expect("the forked process's pid");
	wait_for_file(&file, "the forked process never started");
	pty_support::wait_parked(pid);
	let opened = file.with_extension("opened").exists();
	// Its standard input ends: the forked process's `poll` returns and it
	// ends, and so does the process that forked it.
	drop(child.stdin.take());
	let status = child.wait().expect("reap the process");
	let printed = reader.join().expect("the reader");
	assert!(status.success(), "the helper ended by {status:?}, printing: {printed}");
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

/// The variable that makes this test binary, run again, fork the process
/// of [`wait_parked_returns_no_instant_while_its_engine_wakes_a_helper`]:
/// the file it makes as it starts.
#[cfg(target_os = "linux")]
const ENGINE: &str = "PI_SHELL_TEST_ENGINE";

/// A wait that sets an engine apart, as [`pty_support::wait_blocked`] sets
/// obash's apart, returns only once every other thread has been blocked
/// all through the span it returns and the engine is in its park at the
/// span's end ([`pty_support::wait_parked`]), not while the engine wakes a
/// helper between its park and the helper's second read. The process,
/// forked by this test binary run again so that its first thread is the
/// engine, makes the file; for a second that thread polls its standard
/// input with a 1 ms time-out, waking a helper thread after each time-out,
/// and then goes on polling the same way, waking nothing, until its
/// standard input ends. Each thread logs its runs, from just after it
/// wakes to just before it blocks, on `CLOCK_MONOTONIC`
/// ([`pty_support::now`]), into the file with its name as extension. A
/// logged run lies inside the thread's real one, so a helper run that
/// overlaps the span, or an engine run around its end, is a false return.
/// A wait that compared no count of the helper's would return in the first
/// second, with helper runs inside its span; one that compared the
/// engine's count never returns, since the engine wakes each millisecond.
///
/// Where no context switch is counted (gVisor) the wait ends at one look
/// that finds every thread blocked, and promises each thread blocked at
/// its own read in that look: there no logged run may hold the whole look.
#[cfg(target_os = "linux")]
#[test]
fn wait_parked_returns_no_instant_while_its_engine_wakes_a_helper() {
	const NAME: &str = "wait_parked_returns_no_instant_while_its_engine_wakes_a_helper";
	if let Some(file) = std::env::var_os(ENGINE) {
		let file = std::path::PathBuf::from(file);
		// SAFETY: fork; the child makes threads and files and ends with
		// `_exit`, never returning into `libtest`, a panic included.
		match unsafe { libc::fork() } {
			0 => {
				let fine = std::panic::catch_unwind(|| engine_and_helper(&file)).is_ok();
				// SAFETY: ends the forked process at once.
				unsafe { libc::_exit(i32::from(!fine)) }
			},
			-1 => panic!("fork: {}", io::Error::last_os_error()),
			forked => {
				let part = file.with_extension("pid.part");
				std::fs::write(&part, forked.to_string()).expect("write the stand-in's pid");
				std::fs::rename(&part, file.with_extension("pid")).expect("make the pid whole");
				let mut status = 0;
				// SAFETY: waits for the child forked above.
				let waited = unsafe { libc::waitpid(forked, &raw mut status, 0) };
				assert_eq!(waited, forked, "wait for the stand-in: {}", io::Error::last_os_error());
				assert!(
					libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0,
					"the stand-in {forked} ended with wait status {status:#x}"
				);
			},
		}
		return;
	}
	let dir = tempfile::tempdir().expect("a directory for the files");
	let file = dir.path().join("stand-in");
	let mut child = rerun(NAME, ENGINE, &file);
	wait_for_file(&file.with_extension("pid"), "the stand-in was never forked");
	wait_for_file(&file, "the stand-in never started");
	let pid: i32 = std::fs::read_to_string(file.with_extension("pid"))
		.expect("read the stand-in's pid")
		.parse()
		.expect("a pid");
	let counted = pty_support::switches_absent().is_none();
	let (from, to) = pty_support::wait_parked(pid);
	// Its standard input ends: the stand-in's `poll` returns, it writes its
	// logs and ends, and so does the process that forked it.
	drop(child.stdin.take());
	let status = child.wait().expect("reap the process");
	assert!(status.success(), "the stand-in's parent ended by {status:?}");
	let mut false_runs = Vec::new();
	for who in ["helper", "engine"] {
		let log = std::fs::read_to_string(file.with_extension(who)).expect("read a thread's log");
		for line in log.lines() {
			let (woke, blocked) = line.split_once(' ').expect("a run: two times");
			let (woke, blocked): (u64, u64) =
				(woke.parse().expect("a time"), blocked.parse().expect("a time"));
			let broken = match (counted, who) {
				(false, _) => woke <= from && blocked >= to,
				(true, "helper") => woke < to && blocked > from,
				(true, _) => woke < to && blocked > to,
			};
			if broken {
				false_runs.push((who, woke, blocked));
			}
		}
	}
	assert!(
		false_runs.is_empty(),
		"wait_parked returned the span from {from} to {to} (ns) for process {pid}, whose engine \
		 woke a helper, but these runs (thread, woke, blocked) break its promise: {false_runs:?}"
	);
}

/// The forked process of
/// [`wait_parked_returns_no_instant_while_its_engine_wakes_a_helper`]: its
/// first thread, the engine, and a helper that the engine wakes after each
/// park in its first second, each logging its runs into `file` with its
/// name as extension once the engine's standard input has ended.
#[cfg(target_os = "linux")]
fn engine_and_helper(file: &std::path::Path) {
	use std::sync::{Arc, Condvar, Mutex};
	// The wakes the helper has not taken yet, and whether the engine ended.
	let bell = Arc::new((Mutex::new((0u32, false)), Condvar::new()));
	let helper = {
		let bell = Arc::clone(&bell);
		let log = file.with_extension("helper");
		std::thread::spawn(move || {
			let mut runs: Vec<(u64, u64)> = Vec::with_capacity(4096);
			let (rung, ring) = &*bell;
			let mut woke = pty_support::now();
			let mut wakes = rung.lock().expect("the bell");
			while !wakes.1 {
				if wakes.0 == 0 {
					runs.push((woke, pty_support::now()));
					wakes = ring.wait(wakes).expect("the bell");
					woke = pty_support::now();
				} else {
					wakes.0 = 0;
				}
			}
			drop(wakes);
			runs.push((woke, pty_support::now()));
			write_runs(&log, &runs);
		})
	};
	std::fs::write(file, "").expect("make the file");
	let until = Instant::now() + Duration::from_secs(1);
	let mut runs: Vec<(u64, u64)> = Vec::with_capacity(1 << 16);
	let mut woke = pty_support::now();
	loop {
		runs.push((woke, pty_support::now()));
		let mut stdin = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
		// SAFETY: one valid pollfd; a 1 ms time-out.
		let ready = unsafe { libc::poll(&raw mut stdin, 1, 1) };
		woke = pty_support::now();
		if ready != 0 {
			break;
		}
		if Instant::now() < until {
			bell.0.lock().expect("the bell").0 += 1;
			bell.1.notify_one();
		}
	}
	bell.0.lock().expect("the bell").1 = true;
	bell.1.notify_one();
	runs.push((woke, pty_support::now()));
	helper.join().expect("the helper");
	write_runs(&file.with_extension("engine"), &runs);
}

/// Write `runs`, one `woke blocked` line each, to `log`, made whole by a
/// rename, so a reader sees all or nothing.
#[cfg(target_os = "linux")]
fn write_runs(log: &std::path::Path, runs: &[(u64, u64)]) {
	let text = runs.iter().fold(String::new(), |mut text, (w, b)| {
		use std::fmt::Write as _;
		let _ = writeln!(text, "{w} {b}");
		text
	});
	let mut part = log.as_os_str().to_owned();
	part.push(".part");
	std::fs::write(&part, text).expect("write the log");
	std::fs::rename(&part, log).expect("make the log whole");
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
			let deadline = Instant::now() + TIMEOUT;
			while !proc::session_members(pty.pid())?
				.iter()
				.any(|p| p.name == "cat" && p.state != proc::ProcState::Zombie)
			{
				if Instant::now() >= deadline {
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

/// The harness reads the terminal's foreground process group while a job
/// holds it, on each Linux kernel the checks run on: a key that signals a
/// job ([`Pty::wait_job_running`]) is typed on that fact. Linux answers
/// `TIOCGPGRP` on the master to whoever holds it; gVisor answers it only on
/// the caller's own controlling terminal and gives the master `ENOTTY`
/// (`ThreadGroup::ForegroundProcessGroup`,
/// `pkg/sentry/kernel/thread_group.go`), so the harness reads the same fact
/// from the `tpgid` field of the session leader's `/proc/PID/stat`. Each
/// reading is checked on its own against the group of the job's `sleep`
/// (its `/proc` entry's process group): the `/proc` one on every Linux
/// kernel (the test is Linux only; macOS's reading is the master's, which
/// the job-control tests use there), the master's where it answers, so a
/// wrong field fails on a host whose master answers too. Measured for one
/// pty with a foreground `sleep`: on the runner's kernel both readings are
/// the job's group; under runsc release-20261116.0 (systrap), as root and
/// as uid 1000, the master gives `ENOTTY` (errno 25) and `tpgid` is the
/// job's group.
#[cfg(target_os = "linux")]
#[test]
fn the_terminals_foreground_group_is_read_while_a_job_holds_it() -> io::Result<()> {
	let mut pty = Spawn::zsh().args(["-f", "-i"]).env("PS1", "").spawn()?;
	pty.wait_raw(TIMEOUT)?;
	pty.write("sleep 100\r")?;
	pty.wait_job_running(&["sleep"], TIMEOUT)?;
	let job = proc::session_members(pty.pid())?
		.into_iter()
		.find(|p| p.name == "sleep" && p.state != proc::ProcState::Zombie)
		.expect("the job's `sleep` in the terminal's session")
		.pgid;
	assert_ne!(job, pty.pid(), "the job runs in the shell's own group");
	assert_eq!(
		pty.foreground_group_of_the_session_leader(),
		Some(job),
		"the session leader's tpgid is not the job's group"
	);
	if let Some(on_the_master) = pty.foreground_group_on_the_master()? {
		assert_eq!(on_the_master, job, "the master's foreground group is not the job's group");
	}
	pty.write("\x03")?;
	Ok(())
}
