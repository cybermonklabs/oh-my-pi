//! A signal another process sends the shell while its root runs and a job
//! runs shell code beside it. zsh 5.9 and bash 5.3 are then two processes
//! or more: a signal sent to their process group (`kill -TERM -PGID`,
//! `timeout`, a runner's cancel) reaches the job too, one sent to the
//! shell's pid reaches the root alone. obash runs the job in its own
//! process, and tells the two apart with its sentinel: a process of its
//! own binary in the shell's process group, which only a signal to the
//! group reaches. The job then takes a group's signal by its own trap or
//! default, and no signal sent to the pid.
//!
//! Each case runs with obash, then with the real shell where it is there;
//! the expected outputs were measured with bash 5.3.0 and zsh 5.9. A job
//! that waits for `$F` is released once the shell has ended: a job that
//! ended with the shell never writes after it. With obash, the sentinel
//! ran when each signal was sent, and none is left once the shell ended.

#![cfg(unix)]

mod process_support;
mod pty_support;
mod zsh_oracle;

use std::{
	io::Read,
	os::unix::process::{CommandExt, ExitStatusExt},
	path::Path,
	process::{Child, Command, Stdio},
	sync::{Arc, Condvar, Mutex, PoisonError},
	time::{Duration, Instant},
};

use process_support::End;
use pty_support::{TIMEOUT, every_signal_at_its_default, live};

/// How long a shell may take to end once the last act is done.
const ENDS_WITHIN: Duration = Duration::from_secs(30);

/// The loop a job waits in until its release (`_W_`); builtins only.
const WAIT: &str = r#"while [ ! -e "$F" ]; do :; done"#;

/// The loop the root waits in until the job is ready (`_R_`).
const READY: &str = r#"while [ ! -e "$D/r" ]; do :; done"#;

/// The loop the root waits in until the acts are done (`_H_`).
const HOLD: &str = r#"while [ ! -e "$D/end" ]; do :; done"#;

/// What the test does while the shell runs, in order.
#[derive(Clone, Copy, Debug)]
enum Act {
	/// Wait until the output so far is this.
	Text(&'static str),
	/// Wait until the output holds each of these lines.
	Lines(&'static [&'static str]),
	/// Wait until the output holds this line this many times.
	Count(&'static str, usize),
	/// Wait until file `$D/<name>` exists.
	File(&'static str),
	/// Let this many milliseconds pass.
	Pause(u64),
	/// Make file `$D/<name>`.
	Touch(&'static str),
	/// Send the signal to the shell's process group.
	Group(libc::c_int),
	/// Send the signal to the shell's pid alone.
	Pid(libc::c_int),
	/// Send the signal to obash's sentinel.
	Sentinel(libc::c_int),
}

/// What a run gave.
#[derive(Debug)]
struct Ran {
	end:    End,
	stdout: String,
	stderr: String,
	/// The sentinels found when a signal was sent to the shell, one look
	/// per signal.
	seen:   Vec<Option<i32>>,
	/// Sentinels still alive once the shell ended.
	left:   Vec<i32>,
}

/// A pipe read to its end on a thread of its own, its text so far
/// readable meanwhile.
struct Drained {
	seen: Arc<(Mutex<(Vec<u8>, bool)>, Condvar)>,
}

impl Drained {
	fn new(mut pipe: impl Read + Send + 'static) -> Self {
		let seen = Arc::new((Mutex::new((Vec::new(), false)), Condvar::new()));
		let filled = Arc::clone(&seen);
		std::thread::spawn(move || {
			let mut chunk = [0u8; 4096];
			loop {
				let n = pipe.read(&mut chunk).unwrap_or(0);
				let (text, cv) = &*filled;
				let mut text = text.lock().unwrap_or_else(PoisonError::into_inner);
				if n == 0 {
					text.1 = true;
					cv.notify_all();
					return;
				}
				text.0.extend_from_slice(&chunk[..n]);
				cv.notify_all();
			}
		});
		Self { seen }
	}

	/// Wait until `done` holds of the text so far and whether it ended, for
	/// at most `limit`; whether it did.
	fn wait(&self, limit: Duration, done: impl Fn(&str, bool) -> bool) -> bool {
		let deadline = Instant::now() + limit;
		let (text, cv) = &*self.seen;
		let mut text = text.lock().unwrap_or_else(PoisonError::into_inner);
		loop {
			if done(&String::from_utf8_lossy(&text.0), text.1) {
				return true;
			}
			let left = deadline.saturating_duration_since(Instant::now());
			if left.is_zero() {
				return false;
			}
			text = cv
				.wait_timeout(text, left)
				.unwrap_or_else(PoisonError::into_inner)
				.0;
		}
	}

	/// The text so far.
	fn text(&self) -> String {
		let text = self.seen.0.lock().unwrap_or_else(PoisonError::into_inner);
		String::from_utf8_lossy(&text.0).into_owned()
	}
}

/// Whether child `pid` has ended, not reaping it.
fn ended_unreaped(pid: i32) -> bool {
	// SAFETY: an all-zero siginfo_t is valid for waitid to fill.
	let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
	let flags = libc::WEXITED | libc::WNOWAIT | libc::WNOHANG;
	let id = libc::id_t::try_from(pid).expect("a pid");
	// SAFETY: `info` is valid; `pid` is this process's unreaped child.
	let rc = unsafe { libc::waitid(libc::P_PID, id, &raw mut info, flags) };
	// SAFETY: waitid filled the fields of a child's state change.
	rc == 0 && unsafe { info.si_pid() } != 0
}

/// The live sentinels whose parent is `pid`: `ps` names them
/// `obash-sentinel`.
fn sentinels_of(pid: i32) -> Vec<i32> {
	let out = Command::new("ps")
		.args(["-A", "-o", "pid=,ppid=,args="])
		.output()
		.expect("run ps");
	String::from_utf8_lossy(&out.stdout)
		.lines()
		.filter_map(|line| {
			let mut fields = line.split_whitespace();
			let child: i32 = fields.next()?.parse().ok()?;
			let parent: i32 = fields.next()?.parse().ok()?;
			(parent == pid && fields.next() == Some("obash-sentinel")).then_some(child)
		})
		.filter(|&child| live(child))
		.collect()
}

/// How `status` ended.
fn end_of(status: std::process::ExitStatus) -> End {
	status
		.code()
		.map_or_else(|| End::Signal(status.signal().expect("a signal ended the shell")), End::Exit)
}

/// Kill what is left of the run: its process group.
fn kill_group(pid: i32) {
	// SAFETY: kill takes integer ids; a gone group is ESRCH.
	unsafe { libc::kill(-pid, libc::SIGKILL) };
}

/// The script `name` runs, its `_W_`, `_R_` and `_H_` filled in.
fn filled(script: &str) -> String {
	script
		.replace("_W_", WAIT)
		.replace("_R_", READY)
		.replace("_H_", HOLD)
}

/// Start `script` as `name` with `program` in a session of its own, with
/// `$F` and `$D` set for `dir`.
fn start(program: &Path, name: &'static str, script: &str, dir: &Path) -> Child {
	let mut cmd = Command::new(program);
	cmd.arg0(name);
	if program == Path::new(pty_support::obash()) {
		cmd.arg("--no-extras");
	}
	if name == "zsh" {
		cmd.arg("-f");
	}
	cmd.arg("-c")
		.arg(filled(script))
		.env("F", dir.join("release"))
		.env("D", dir)
		.env_remove("ZDOTDIR")
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	// SAFETY: signal resets and setsid are async-signal-safe and change only
	// the child; nothing here allocates.
	unsafe {
		cmd.pre_exec(|| {
			every_signal_at_its_default();
			if libc::setsid() < 0 {
				return Err(std::io::Error::last_os_error());
			}
			Ok(())
		});
	}
	cmd.spawn().expect("start the shell")
}

/// Run `script` as `name` with `program`, doing `acts` while it runs.
fn run(program: &Path, name: &'static str, script: &str, acts: &[Act]) -> Ran {
	let dir = tempfile::tempdir().expect("a directory for the run");
	let mut child = start(program, name, script, dir.path());
	let pid = i32::try_from(child.id()).expect("a pid");
	let out = Drained::new(child.stdout.take().expect("the shell's output"));
	let err = Drained::new(child.stderr.take().expect("the shell's errors"));
	let fail = |what: String| -> ! {
		kill_group(pid);
		panic!("{what}: {:?} {:?}", out.text(), err.text());
	};
	let mut seen = Vec::new();
	for act in acts {
		let done = match *act {
			Act::Text(text) => out.wait(TIMEOUT, |seen, _| seen == text),
			Act::Lines(lines) => {
				out.wait(TIMEOUT, |seen, _| lines.iter().all(|line| seen.lines().any(|l| l == *line)))
			},
			Act::Count(line, n) => {
				out.wait(TIMEOUT, |seen, _| seen.lines().filter(|l| *l == line).count() >= n)
			},
			Act::File(file) => {
				let deadline = Instant::now() + TIMEOUT;
				while !dir.path().join(file).exists() && Instant::now() < deadline {
					std::thread::sleep(Duration::from_millis(5));
				}
				dir.path().join(file).exists()
			},
			Act::Pause(ms) => {
				std::thread::sleep(Duration::from_millis(ms));
				true
			},
			Act::Touch(file) => {
				std::fs::write(dir.path().join(file), b"").expect("make the file");
				true
			},
			Act::Group(sig) | Act::Pid(sig) => {
				seen.push(sentinels_of(pid).first().copied());
				let target = if matches!(act, Act::Group(_)) {
					-pid
				} else {
					pid
				};
				// SAFETY: kill takes integer ids.
				unsafe { libc::kill(target, sig) == 0 }
			},
			Act::Sentinel(sig) => match sentinels_of(pid).first() {
				// SAFETY: kill takes integer ids.
				Some(&sentinel) => unsafe { libc::kill(sentinel, sig) == 0 },
				None => false,
			},
		};
		if !done {
			fail(format!("{} as {name}: {act:?} did not happen", program.display()));
		}
	}
	let last = Instant::now();
	while !ended_unreaped(pid) {
		if last.elapsed() >= ENDS_WITHIN {
			fail(format!("{} as {name} did not end in {ENDS_WITHIN:?}", program.display()));
		}
		std::thread::sleep(Duration::from_millis(5));
	}
	// A sentinel ends with the process it watched.
	let deadline = Instant::now() + TIMEOUT;
	let mut left: Vec<i32> = seen.iter().flatten().copied().collect();
	while !left.is_empty() && Instant::now() < deadline {
		left.retain(|&sentinel| live(sentinel));
		std::thread::sleep(Duration::from_millis(5));
	}
	let end = end_of(child.wait().expect("reap the shell"));
	std::fs::write(dir.path().join("release"), b"").expect("release the job");
	if !(out.wait(TIMEOUT, |_, ended| ended) && err.wait(TIMEOUT, |_, ended| ended)) {
		fail(format!("the job still held the output {TIMEOUT:?} after its release"));
	}
	kill_group(pid);
	Ran { end, stdout: out.text(), stderr: err.text(), seen, left }
}

/// The lines of `text`, sorted: the output of two processes that write
/// at once, in either order.
fn sorted_lines(text: &str) -> Vec<&str> {
	let mut lines: Vec<&str> = text.lines().collect();
	lines.sort_unstable();
	lines
}

/// What a case expects of each shell.
#[derive(Clone, Copy)]
struct Want {
	end:    End,
	stdout: &'static str,
	/// Whether the lines may come in any order.
	sorted: bool,
}

/// `script` as `name`, doing `acts`, with obash and then with the real
/// shell where it is there: each gives `want`.
fn check(name: &'static str, script: &str, acts: &[Act], want: Want) {
	let obash = std::path::PathBuf::from(pty_support::obash());
	let mut shells = vec![obash.clone()];
	shells.extend(process_support::real(name));
	for shell in shells {
		let ran = run(&shell, name, script, acts);
		let what = format!("{} as {name} ran {:?}: {ran:?}", shell.display(), filled(script));
		assert_eq!(ran.end, want.end, "{what}");
		if want.sorted {
			assert_eq!(sorted_lines(&ran.stdout), sorted_lines(want.stdout), "{what}");
		} else {
			assert_eq!(ran.stdout, want.stdout, "{what}");
		}
		assert_eq!(ran.stderr, "", "{what}");
		if shell == obash {
			assert!(ran.seen.iter().all(Option::is_some), "a signal came with no sentinel: {what}");
			assert!(ran.left.is_empty(), "a sentinel outlived the shell: {what}");
		}
	}
}

fn want(end: End, stdout: &'static str) -> Want {
	Want { end, stdout, sorted: false }
}

fn any_order(end: End, stdout: &'static str) -> Want {
	Want { end, stdout, sorted: true }
}

/// A job without a trap, the root waiting for it.
const UNTRAPPED: &str = r#"{ : > "$D/r"; _W_; echo bg; } & _R_; echo ready; wait; echo after"#;

/// A job that traps `TERM`, the root waiting for it.
const JOB_TRAPS: &str = r#"{ trap "echo job:term" TERM; : > "$D/r"; _W_; echo bg; } & _R_; echo ready; wait; echo after"#;

/// `TERM` to the group ends the root and the job: the parent sees the
/// shell die of it (`WIFSIGNALED`).
fn group_term(name: &'static str) {
	let acts = [Act::Text("ready\n"), Act::Group(libc::SIGTERM)];
	check(name, UNTRAPPED, &acts, want(End::Signal(libc::SIGTERM), "ready\n"));
}

#[test]
fn group_term_bash() {
	group_term("bash");
}

#[test]
fn group_term_zsh() {
	group_term("zsh");
}

/// `TERM` to the pid ends the root alone: the job runs on, no sentinel
/// with it.
fn pid_term(name: &'static str) {
	let acts = [Act::Text("ready\n"), Act::Pid(libc::SIGTERM)];
	check(name, UNTRAPPED, &acts, want(End::Signal(libc::SIGTERM), "ready\nbg\n"));
}

#[test]
fn pid_term_bash() {
	pid_term("bash");
}

#[test]
fn pid_term_zsh() {
	pid_term("zsh");
}

/// `TERM` to the group: the job runs its trap and goes on.
fn group_term_trapped_job(name: &'static str) {
	let acts = [Act::Text("ready\n"), Act::Group(libc::SIGTERM), Act::Text("ready\njob:term\n")];
	check(name, JOB_TRAPS, &acts, want(End::Signal(libc::SIGTERM), "ready\njob:term\nbg\n"));
}

#[test]
fn group_term_trapped_job_bash() {
	group_term_trapped_job("bash");
}

#[test]
fn group_term_trapped_job_zsh() {
	group_term_trapped_job("zsh");
}

/// `TERM` to the pid: the job's trap does not run.
fn pid_term_trapped_job(name: &'static str) {
	let acts = [Act::Text("ready\n"), Act::Pid(libc::SIGTERM), Act::Pause(500)];
	check(name, JOB_TRAPS, &acts, want(End::Signal(libc::SIGTERM), "ready\nbg\n"));
}

#[test]
fn pid_term_trapped_job_bash() {
	pid_term_trapped_job("bash");
}

#[test]
fn pid_term_trapped_job_zsh() {
	pid_term_trapped_job("zsh");
}

/// `TERM` to the group, root and job trapping it: both traps run (the
/// root's waits for the job's), the root's `wait` ends, and the shell
/// exits.
fn group_term_both_trapped(name: &'static str) {
	let script = r#"trap 'while [ ! -e "$D/t" ]; do :; done; echo root:term' TERM; { trap 'echo job:term; : > "$D/t"' TERM; : > "$D/r"; _W_; echo bg; } & _R_; echo ready; wait; echo waited"#;
	let acts = [Act::Text("ready\n"), Act::Group(libc::SIGTERM)];
	check(name, script, &acts, want(End::Exit(0), "ready\njob:term\nroot:term\nwaited\nbg\n"));
}

#[test]
fn group_term_both_trapped_bash() {
	group_term_both_trapped("bash");
}

#[test]
fn group_term_both_trapped_zsh() {
	group_term_both_trapped("zsh");
}

/// `TERM` to the pid, root and job trapping it: the root's trap alone.
fn pid_term_both_trapped(name: &'static str) {
	let script = r#"trap "echo root:term" TERM; { trap "echo job:term" TERM; : > "$D/r"; _W_; echo bg; } & _R_; echo ready; wait; echo waited"#;
	let acts = [Act::Text("ready\n"), Act::Pid(libc::SIGTERM)];
	check(name, script, &acts, want(End::Exit(0), "ready\nroot:term\nwaited\nbg\n"));
}

#[test]
fn pid_term_both_trapped_bash() {
	pid_term_both_trapped("bash");
}

#[test]
fn pid_term_both_trapped_zsh() {
	pid_term_both_trapped("zsh");
}

/// `HUP` to the group ends the job; bash dies of it, zsh exits 1.
#[test]
fn group_hup_bash() {
	let acts = [Act::Text("ready\n"), Act::Group(libc::SIGHUP)];
	check("bash", UNTRAPPED, &acts, want(End::Signal(libc::SIGHUP), "ready\n"));
}

#[test]
fn group_hup_zsh() {
	let acts = [Act::Text("ready\n"), Act::Group(libc::SIGHUP)];
	check("zsh", UNTRAPPED, &acts, want(End::Exit(1), "ready\n"));
}

/// `INT` to the group ends the root; the job, asynchronous, ignores it.
fn group_int(name: &'static str) {
	let acts = [Act::Text("ready\n"), Act::Group(libc::SIGINT)];
	check(name, UNTRAPPED, &acts, want(End::Signal(libc::SIGINT), "ready\nbg\n"));
}

#[test]
fn group_int_bash() {
	group_int("bash");
}

#[test]
fn group_int_zsh() {
	group_int("zsh");
}

/// `QUIT` to the group: the root and the job ignore it, and the root's
/// `wait` ends with the job.
fn group_quit(name: &'static str) {
	let acts =
		[Act::Text("ready\n"), Act::Group(libc::SIGQUIT), Act::Pause(500), Act::Touch("release")];
	check(name, UNTRAPPED, &acts, want(End::Exit(0), "ready\nbg\nafter\n"));
}

#[test]
fn group_quit_bash() {
	group_quit("bash");
}

#[test]
fn group_quit_zsh() {
	group_quit("zsh");
}

/// Root and job trapping `USR1`, the root busy.
const BOTH_TRAP_USR1: &str = r#"trap "echo root:usr1" USR1; trap "echo root:cont" CONT; { trap "echo job:usr1" USR1; trap "echo job:cont" CONT; : > "$D/r"; _W_; echo bg; } & _R_; echo ready; _H_; echo end"#;

/// A signal to the group, then the same signal to the pid: the second
/// is the root's alone.
fn group_then_pid(name: &'static str) {
	let acts = [
		Act::Text("ready\n"),
		Act::Group(libc::SIGUSR1),
		Act::Lines(&["root:usr1", "job:usr1"]),
		Act::Pid(libc::SIGUSR1),
		Act::Count("root:usr1", 2),
		Act::Pause(500),
		Act::Touch("end"),
	];
	let out = "ready\nroot:usr1\njob:usr1\nroot:usr1\nend\nbg\n";
	check(name, BOTH_TRAP_USR1, &acts, any_order(End::Exit(0), out));
}

#[test]
fn group_then_pid_bash() {
	group_then_pid("bash");
}

#[test]
fn group_then_pid_zsh() {
	group_then_pid("zsh");
}

/// `STOP` and `CONT` to the group stop and continue the whole shell; its
/// sentinel too: a `USR1` to the pid after them is still the root's
/// alone.
fn group_stop_cont(name: &'static str) {
	let acts = [
		Act::Text("ready\n"),
		Act::Group(libc::SIGSTOP),
		Act::Pause(300),
		Act::Group(libc::SIGCONT),
		Act::Lines(&["root:cont", "job:cont"]),
		Act::Pid(libc::SIGUSR1),
		Act::Lines(&["root:usr1"]),
		Act::Pause(500),
		Act::Touch("end"),
	];
	let out = "ready\njob:cont\nroot:cont\nroot:usr1\nend\nbg\n";
	check(name, BOTH_TRAP_USR1, &acts, any_order(End::Exit(0), out));
}

#[test]
fn group_stop_cont_bash() {
	group_stop_cont("bash");
}

#[test]
fn group_stop_cont_zsh() {
	group_stop_cont("zsh");
}

/// `STOP` and `CONT` to the pid stop and continue the root alone: a
/// `USR1` to the group after them reaches the job too.
fn pid_stop_cont(name: &'static str) {
	let acts = [
		Act::Text("ready\n"),
		Act::Pid(libc::SIGSTOP),
		Act::Pause(300),
		Act::Pid(libc::SIGCONT),
		Act::Lines(&["root:cont"]),
		Act::Group(libc::SIGUSR1),
		Act::Lines(&["root:usr1", "job:usr1"]),
		Act::Pause(500),
		Act::Touch("end"),
	];
	let out = "ready\nroot:cont\nroot:usr1\njob:usr1\nend\nbg\n";
	check(name, BOTH_TRAP_USR1, &acts, any_order(End::Exit(0), out));
}

#[test]
fn pid_stop_cont_bash() {
	pid_stop_cont("bash");
}

#[test]
fn pid_stop_cont_zsh() {
	pid_stop_cont("zsh");
}

/// A foreground subshell trapping `TERM`, the root waiting for it.
const FOREGROUND: &str =
	r#"echo ready; ( trap "echo sub:term" TERM; : > "$D/r"; _W_; echo sub ); echo "st:$?""#;

/// `TERM` to the group: the root dies of it, the foreground subshell runs
/// its trap and goes on.
fn foreground_subshell_group(name: &'static str) {
	let acts = [Act::Text("ready\n"), Act::File("r"), Act::Group(libc::SIGTERM)];
	check(name, FOREGROUND, &acts, want(End::Signal(libc::SIGTERM), "ready\nsub:term\nsub\n"));
}

#[test]
fn foreground_subshell_group_bash() {
	foreground_subshell_group("bash");
}

#[test]
fn foreground_subshell_group_zsh() {
	foreground_subshell_group("zsh");
}

/// `TERM` to the pid: the root dies of it; the subshell's trap does not
/// run.
fn foreground_subshell_pid(name: &'static str) {
	let acts = [Act::Text("ready\n"), Act::File("r"), Act::Pid(libc::SIGTERM)];
	check(name, FOREGROUND, &acts, want(End::Signal(libc::SIGTERM), "ready\nsub\n"));
}

#[test]
fn foreground_subshell_pid_bash() {
	foreground_subshell_pid("bash");
}

#[test]
fn foreground_subshell_pid_zsh() {
	foreground_subshell_pid("zsh");
}

/// The sentinel is no job: `jobs`, `$!` and `wait` see the one job alone
/// while it runs (zsh's `$(jobs -p)` lists none).
const INVISIBLE: &str = r#"{ _W_; echo bg; } & p=$!; n=0; for j in $(jobs -p); do n=$((n+1)); done; echo "jobs:$n"; [ "$(jobs -p)" = "$p" ] && echo same; : > "$F"; wait; echo "wait:$?"; [ "$p" = "$!" ] && echo bang; n=0; for j in $(jobs -p); do n=$((n+1)); done; echo "jobs:$n""#;

#[test]
fn the_sentinel_is_no_job_bash() {
	check("bash", INVISIBLE, &[], want(End::Exit(0), "jobs:1\nsame\nbg\nwait:0\nbang\njobs:0\n"));
}

/// The same in zsh, whose `jobs -p` line gives the job's number, mark, pid
/// and state, read from a file: what `jobs` lists in a command
/// substitution is not in question here.
const INVISIBLE_ZSH: &str = r#"{ _W_; echo bg; } & p=$!; jobs -p > "$D/j"; n=0; while read -r l; do n=$((n+1)); done < "$D/j"; echo "jobs:$n"; read -r a b c rest < "$D/j"; [ "$c" = "$p" ] && echo same; : > "$F"; wait; echo "wait:$?"; [ "$p" = "$!" ] && echo bang; jobs -p > "$D/j"; n=0; while read -r l; do n=$((n+1)); done < "$D/j"; echo "jobs:$n""#;

#[test]
fn the_sentinel_is_no_job_zsh() {
	check("zsh", INVISIBLE_ZSH, &[], want(End::Exit(0), "jobs:1\nsame\nbg\nwait:0\nbang\njobs:0\n"));
}

/// A sentinel killed is a failure obash names on standard error: the
/// next signal, which it cannot tell, is the root's; another sentinel
/// starts, and tells the one after.
#[test]
fn a_killed_sentinel_is_named_and_replaced() {
	let obash = Path::new(pty_support::obash());
	let acts = [
		Act::Text("ready\n"),
		Act::Sentinel(libc::SIGKILL),
		Act::Pause(200),
		Act::Pid(libc::SIGUSR1),
		Act::Count("root:usr1", 1),
		Act::Pause(300),
		Act::Group(libc::SIGUSR1),
		Act::Lines(&["job:usr1"]),
		Act::Count("root:usr1", 2),
		Act::Pause(300),
		Act::Touch("end"),
	];
	let ran = run(obash, "bash", BOTH_TRAP_USR1, &acts);
	let what = format!("{ran:?}");
	assert_eq!(ran.end, End::Exit(0), "{what}");
	assert_eq!(
		sorted_lines(&ran.stdout),
		sorted_lines("ready\nroot:usr1\nroot:usr1\njob:usr1\nend\nbg\n"),
		"{what}"
	);
	assert!(ran.stderr.starts_with("obash: signal sentinel: "), "{what}");
	assert!(ran.stderr.contains("ended by signal 9; starting another\n"), "{what}");
	assert_eq!(ran.stderr.lines().count(), 1, "{what}");
	// None while the killed one was unreaped; another by the group's.
	assert!(matches!(ran.seen.as_slice(), [None, Some(_)]), "{what}");
	assert!(ran.left.is_empty(), "{what}");
}

/// A stopped sentinel does not answer: a failure obash names on standard
/// error once its wait ran out, without hanging; the root still takes the
/// signal.
#[test]
fn a_stopped_sentinel_is_named_and_replaced() {
	let obash = Path::new(pty_support::obash());
	let acts = [
		Act::Text("ready\n"),
		Act::Sentinel(libc::SIGSTOP),
		Act::Pause(200),
		Act::Group(libc::SIGUSR1),
		Act::Count("root:usr1", 1),
		Act::Pause(300),
		Act::Touch("end"),
	];
	let ran = run(obash, "bash", BOTH_TRAP_USR1, &acts);
	let what = format!("{ran:?}");
	assert_eq!(ran.end, End::Exit(0), "{what}");
	assert!(ran.stderr.starts_with("obash: signal sentinel: "), "{what}");
	assert!(
		ran.stderr
			.contains("did not answer in 5 s; starting another\n"),
		"{what}"
	);
	assert!(ran.left.is_empty(), "{what}");
}

/// How long the shell's output took to end, the shell run as `name` with
/// `program`; its work is killed after.
fn output_ends_after(program: &Path, name: &'static str, script: &str) -> Duration {
	let dir = tempfile::tempdir().expect("a directory for the run");
	let started = Instant::now();
	let mut child = start(program, name, script, dir.path());
	let pid = i32::try_from(child.id()).expect("a pid");
	let out = Drained::new(child.stdout.take().expect("the shell's output"));
	let ended = out.wait(ENDS_WITHIN, |_, ended| ended);
	let took = started.elapsed();
	kill_group(pid);
	let _ = child.wait();
	assert!(ended, "{} as {name}: the output stayed open: {:?}", program.display(), out.text());
	assert_eq!(out.text(), "x\n");
	took
}

/// The shell exits at once, its job on with its output elsewhere: the
/// output ends then, for whoever reads it (`obash -c '… & echo x' |
/// cat` returns). The process that goes on with the job holds open no
/// descriptor the job does not.
fn output_ends_with_the_shell(name: &'static str) {
	let obash = std::path::PathBuf::from(pty_support::obash());
	let mut shells = vec![obash];
	shells.extend(process_support::real(name));
	for shell in shells {
		for script in ["sleep 30 >/dev/null & echo x", "{ sleep 30; :; } >/dev/null & echo x"] {
			let took = output_ends_after(&shell, name, script);
			assert!(took < Duration::from_secs(20), "{} {script:?}: {took:?}", shell.display());
		}
		// Control: a job that holds the output keeps it open until it ends.
		let took = output_ends_after(&shell, name, "{ sleep 3; :; } & echo x");
		assert!(took >= Duration::from_millis(2500), "{}: {took:?}", shell.display());
	}
}

#[test]
fn output_ends_with_the_shell_bash() {
	output_ends_with_the_shell("bash");
}

#[test]
fn output_ends_with_the_shell_zsh() {
	output_ends_with_the_shell("zsh");
}
