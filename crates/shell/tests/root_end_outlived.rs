//! The root of a `-c` script ends, or dies of a signal, while work it
//! started runs on: a background job, a process substitution, the subshell
//! that signalled it. zsh 5.9 and bash 5.3 exit, or die, at once, and that
//! work runs on in the processes they forked. obash hands it to a new
//! process of its own and ends as they do.
//!
//! The work of each case waits for the file `$F`, made only after the shell
//! has ended and been reaped, and after a row's signal went to the shell's
//! process group and was taken: work that ran on in the shell's own process
//! would keep the shell from ending, and work ended with the shell would
//! never write. The shell's output is read to its end, with the work's. The
//! expected outputs were measured with zsh 5.9 and bash 5.3.0 (bash 5.2.37
//! gives the same); each row runs the real shell too where it is there.
//!
//! On a terminal whose session the shell leads, its end hangs up the
//! terminal's foreground process group, which the work is in too (Linux
//! `disassociate_ctty`): work that neither traps nor ignores `HUP` dies of
//! it, the rest goes on.

#![cfg(target_os = "linux")]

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
use pty_support::{Spawn, TIMEOUT, every_signal_at_its_default, list_processes, live};

/// How long a shell may take to end while its work waits: obash starts the
/// process that continues the work first.
const ENDS_WITHIN: Duration = Duration::from_secs(30);

/// How long a case whose work may stay in the shell's process waits
/// before it lets the work go ([`Case::stays`]).
const STAYS_FOR: Duration = Duration::from_secs(8);

/// The loop the work of each case waits in (`_W_` in its script);
/// builtins only.
const WAIT: &str = r#"while [ ! -e "$F" ]; do :; done"#;

/// When `$F` is made, once a row's signal went to the shell's group.
#[derive(Clone, Copy)]
enum Release {
	/// Only once the output ended: the work ends without it.
	AtEnd,
	/// Once the output so far is this: the work took the signal.
	Shown(&'static str),
	/// After a pause: nothing shows that the work took the signal.
	Paused,
}

/// One case: `script` as `name` (`zsh` or `bash`), `sig` sent to the
/// shell's process group once it ended.
struct Case {
	name:     &'static str,
	script:   String,
	sig:      Option<(libc::c_int, Release)>,
	/// How the shell ends.
	end:      End,
	/// Its output and its work's; `{pid}` stands for the shell's pid and
	/// `{ppid}` for this process's.
	stdout:   &'static str,
	stderr:   &'static str,
	/// Whether work still runs once the shell ended.
	outlived: bool,
	/// The work may stay in the shell's process (the fallback of a handoff
	/// that cannot be made): it is let go after [`STAYS_FOR`], and only the
	/// end and the output count.
	stays:    bool,
}

/// What a run gave.
#[derive(Debug, PartialEq, Eq)]
struct Ran {
	end:      End,
	stdout:   String,
	stderr:   String,
	/// Processes of its session still running once the shell ended.
	outlived: bool,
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
	fn wait(&self, limit: Duration, done: impl Fn(&[u8], bool) -> bool) -> bool {
		let deadline = Instant::now() + limit;
		let (text, cv) = &*self.seen;
		let mut text = text.lock().unwrap_or_else(PoisonError::into_inner);
		loop {
			if done(&text.0, text.1) {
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

/// Whether a live process other than `leader` is in the session `leader`
/// leads.
fn session_runs(leader: i32) -> bool {
	list_processes()
		.expect("list the processes")
		.into_iter()
		// SAFETY: getsid takes an integer id.
		.any(|pid| pid != leader && unsafe { libc::getsid(pid) } == leader && live(pid))
}

/// How `status` ended.
fn end_of(status: std::process::ExitStatus) -> End {
	status
		.code()
		.map_or_else(|| End::Signal(status.signal().expect("a signal ended the shell")), End::Exit)
}

/// Kill what is left of the run: its process group, which its leader's
/// pid names while a member lives.
fn kill_group(pid: i32) {
	// SAFETY: kill takes integer ids; a gone group is ESRCH.
	unsafe { libc::kill(-pid, libc::SIGKILL) };
}

/// Run `case` with `program`, the obash under test or a real shell; what
/// it gave, and the shell's pid.
fn run(program: &Path, case: &Case) -> (Ran, u32) {
	let dir = tempfile::tempdir().expect("a directory for the run");
	let release = dir.path().join("release");
	let mut cmd = Command::new(program);
	cmd.arg0(case.name);
	if program == Path::new(pty_support::obash()) {
		cmd.arg("--no-extras");
	}
	if case.name == "zsh" {
		cmd.arg("-f");
	}
	cmd.arg("-c")
		.arg(&case.script)
		.env("F", &release)
		.env("D", dir.path())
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
	let mut child: Child = cmd.spawn().expect("start the shell");
	let pid = i32::try_from(child.id()).expect("a pid");
	let out = Drained::new(child.stdout.take().expect("the shell's output"));
	let err = Drained::new(child.stderr.take().expect("the shell's errors"));
	let deadline = Instant::now() + ENDS_WITHIN;
	let stay_until = Instant::now() + STAYS_FOR;
	let mut stayed = false;
	while !ended_unreaped(pid) {
		if case.stays && Instant::now() >= stay_until {
			// The work stayed in the shell's process: let it end there.
			std::fs::write(&release, b"").expect("release the work");
			stayed = true;
			break;
		}
		if Instant::now() >= deadline {
			// Let the work end, and the shell with it; then fail.
			std::fs::write(&release, b"").expect("release the work");
			let ended = out.wait(TIMEOUT, |_, ended| ended);
			kill_group(pid);
			let status = child.wait().expect("reap the shell");
			panic!(
				"the shell ran on with its work for {ENDS_WITHIN:?} (then {status}, its output {}): \
				 {:?} {:?}",
				if ended { "ended" } else { "still open, killed" },
				out.text(),
				err.text()
			);
		}
		std::thread::sleep(Duration::from_millis(5));
	}
	let outlived = !stayed && session_runs(pid);
	let end = end_of(child.wait().expect("reap the shell"));
	if let Some((sig, release_at)) = case.sig {
		// SAFETY: kill takes integer ids; the group lives while a member
		// does.
		unsafe { libc::kill(-pid, sig) };
		match release_at {
			Release::AtEnd => {
				out.wait(TIMEOUT, |_, ended| ended);
			},
			Release::Shown(text) => {
				out.wait(TIMEOUT, |seen, ended| ended || seen == text.as_bytes());
			},
			Release::Paused => std::thread::sleep(Duration::from_millis(500)),
		}
	}
	std::fs::write(&release, b"").expect("release the work");
	let ended = out.wait(TIMEOUT, |_, ended| ended) && err.wait(TIMEOUT, |_, ended| ended);
	if !ended {
		kill_group(pid);
		panic!(
			"the work still held the output {TIMEOUT:?} after its release, killed: {:?} {:?}",
			out.text(),
			err.text()
		);
	}
	(Ran { end, stdout: out.text(), stderr: err.text(), outlived }, child.id())
}

/// `case` with the obash under test, then with the real shell where it is
/// there: each gives what the case expects.
fn check(case: &Case) {
	let fill = |text: &str, pid: u32| {
		text
			.replace("{pid}", &pid.to_string())
			.replace("{ppid}", &std::process::id().to_string())
	};
	let mut shells = vec![std::path::PathBuf::from(pty_support::obash())];
	shells.extend(process_support::real(case.name));
	for shell in shells {
		let (ran, pid) = run(&shell, case);
		let want = Ran {
			end:      case.end,
			stdout:   fill(case.stdout, pid),
			stderr:   fill(case.stderr, pid),
			outlived: if case.stays {
				ran.outlived
			} else {
				case.outlived
			},
		};
		assert_eq!(ran, want, "{} as {} ran {:?}", shell.display(), case.name, case.script);
	}
}

fn case(name: &'static str, script: &str, end: End, stdout: &'static str) -> Case {
	Case {
		name,
		script: script.replace("_W_", WAIT),
		sig: None,
		end,
		stdout,
		stderr: "",
		outlived: true,
		stays: false,
	}
}

fn signalled(
	name: &'static str,
	script: &str,
	sig: libc::c_int,
	release: Release,
	stdout: &'static str,
) -> Case {
	Case { sig: Some((sig, release)), ..case(name, script, End::Exit(0), stdout) }
}

/// The shell exits with its status first, then its job writes.
fn status_order(name: &'static str) {
	check(&case(name, "{ _W_; echo bg; } & echo main; exit 3", End::Exit(3), "main\nbg\n"));
}

#[test]
fn status_order_bash() {
	status_order("bash");
}

#[test]
fn status_order_zsh() {
	status_order("zsh");
}

/// The shell dies of the signal it sent itself; its job writes after.
fn signal_death(name: &'static str) {
	check(&case(name, "{ _W_; echo bg; } & kill -USR1 $$", End::Signal(libc::SIGUSR1), "bg\n"));
}

#[test]
fn signal_death_bash() {
	signal_death("bash");
}

#[test]
fn signal_death_zsh() {
	signal_death("zsh");
}

/// The job's own `EXIT` trap runs when the job ends.
fn job_exit_trap(name: &'static str) {
	check(&case(
		name,
		"{ trap 'echo T' EXIT; _W_; echo bg; } & echo main",
		End::Exit(0),
		"main\nbg\nT\n",
	));
}

#[test]
fn job_exit_trap_bash() {
	job_exit_trap("bash");
}

#[test]
fn job_exit_trap_zsh() {
	job_exit_trap("zsh");
}

/// A subshell job.
fn subshell_job(name: &'static str) {
	check(&case(name, "( _W_; echo bg ) & echo main", End::Exit(0), "main\nbg\n"));
}

#[test]
fn subshell_job_bash() {
	subshell_job("bash");
}

#[test]
fn subshell_job_zsh() {
	subshell_job("zsh");
}

/// An output process substitution reads what the root wrote to it (zsh
/// waits for one; bash does not).
#[test]
fn output_substitution_bash() {
	check(&case(
		"bash",
		"echo hi > >(_W_; read x; echo ps:$x); echo main",
		End::Exit(0),
		"main\nps:hi\n",
	));
}

/// An input process substitution nobody reads runs on.
fn input_substitution(name: &'static str) {
	check(&case(
		name,
		"exec 3>&1; : <(_W_; echo ps:hi >&3); echo main",
		End::Exit(0),
		"main\nps:hi\n",
	));
}

#[test]
fn input_substitution_bash() {
	input_substitution("bash");
}

#[test]
fn input_substitution_zsh() {
	input_substitution("zsh");
}

/// A file the root opened goes on at the offset the root left.
fn file_offset(name: &'static str) {
	check(&case(
		name,
		r#"exec 3>"$D/out"; echo one >&3; { _W_; echo two >&3; cat "$D/out"; } & echo main"#,
		End::Exit(0),
		"main\none\ntwo\n",
	));
}

#[test]
fn file_offset_bash() {
	file_offset("bash");
}

#[test]
fn file_offset_zsh() {
	file_offset("zsh");
}

/// A file the root read a line of goes on at the next line.
fn read_offset(name: &'static str) {
	check(&case(
		name,
		r#"printf 'a\nb\nc\n' > "$D/in"; exec 4<"$D/in"; read x <&4; { _W_; read y <&4; echo got:$x:$y; } & echo main"#,
		End::Exit(0),
		"main\ngot:a:b\n",
	));
}

#[test]
fn read_offset_bash() {
	read_offset("bash");
}

#[test]
fn read_offset_zsh() {
	read_offset("zsh");
}

/// `TERM` to the group: the job's trap runs, and its `exit` ends it.
fn term_trapped(name: &'static str) {
	check(&signalled(
		name,
		"{ trap 'echo T:term; exit 5' TERM; _W_; echo bg; } & echo main",
		libc::SIGTERM,
		Release::AtEnd,
		"main\nT:term\n",
	));
}

#[test]
fn term_trapped_bash() {
	term_trapped("bash");
}

#[test]
fn term_trapped_zsh() {
	term_trapped("zsh");
}

/// `TERM` to the group ends a job without a trap.
fn term_untrapped(name: &'static str) {
	check(&signalled(
		name,
		"{ _W_; echo bg; } & echo main",
		libc::SIGTERM,
		Release::AtEnd,
		"main\n",
	));
}

#[test]
fn term_untrapped_bash() {
	term_untrapped("bash");
}

#[test]
fn term_untrapped_zsh() {
	term_untrapped("zsh");
}

/// `HUP` to the group ends a job without a trap.
fn hup_untrapped(name: &'static str) {
	check(&signalled(name, "{ _W_; echo bg; } & echo main", libc::SIGHUP, Release::AtEnd, "main\n"));
}

#[test]
fn hup_untrapped_bash() {
	hup_untrapped("bash");
}

#[test]
fn hup_untrapped_zsh() {
	hup_untrapped("zsh");
}

/// The job sets its trap, then says so in `$D/armed`: the shell ends only
/// after that, so the signal comes after the trap.
const ARMED: &str = r#": > "$D/armed"; "#;

/// What the shell waits for before it ends ([`ARMED`]).
const UNTIL_ARMED: &str = r#"until [ -e "$D/armed" ]; do :; done; "#;

/// `{ TRAP; …; } & …; echo main`, the job's trap set before the shell ends
/// ([`ARMED`]).
fn trapped_job(trap: &str) -> String {
	format!("{{ {trap}; {ARMED}_W_; echo bg; }} & {UNTIL_ARMED}echo main")
}

/// `HUP` to the group: the job's trap runs, and the job goes on.
fn hup_trapped(name: &'static str) {
	check(&signalled(
		name,
		&trapped_job("trap 'echo T:hup' HUP"),
		libc::SIGHUP,
		Release::Shown("main\nT:hup\n"),
		"main\nT:hup\nbg\n",
	));
}

#[test]
fn hup_trapped_bash() {
	hup_trapped("bash");
}

#[test]
fn hup_trapped_zsh() {
	hup_trapped("zsh");
}

/// `INT` to the group: a job without job control ignores it.
fn int_untrapped(name: &'static str) {
	check(&signalled(
		name,
		"{ _W_; echo bg; } & echo main",
		libc::SIGINT,
		Release::Paused,
		"main\nbg\n",
	));
}

#[test]
fn int_untrapped_bash() {
	int_untrapped("bash");
}

#[test]
fn int_untrapped_zsh() {
	int_untrapped("zsh");
}

/// `INT` to the group, the job trapping it: the trap replaced the ignore
/// ([`int_untrapped`]) in both shells, so it runs.
fn int_trapped(name: &'static str) {
	check(&signalled(
		name,
		&trapped_job("trap 'echo T:int' INT"),
		libc::SIGINT,
		Release::Shown("main\nT:int\n"),
		"main\nT:int\nbg\n",
	));
}

#[test]
fn int_trapped_bash() {
	int_trapped("bash");
}

#[test]
fn int_trapped_zsh() {
	int_trapped("zsh");
}

/// `kill $$` in the job once the shell ended: no such process.
#[test]
fn kill_own_pid_bash() {
	check(&Case {
		stderr: "bash: line 1: kill: ({pid}) - No such process\n",
		..case("bash", "{ _W_; kill $$; echo k=$?; } & echo main", End::Exit(0), "main\nk=1\n")
	});
}

#[test]
fn kill_own_pid_zsh() {
	check(&Case {
		stderr: "zsh:kill:1: kill {pid} failed: no such process\n",
		..case("zsh", "{ _W_; kill $$; echo k=$?; } & echo main", End::Exit(0), "main\nk=1\n")
	});
}

/// `$PPID` in the job once the shell ended is still the shell's parent's.
fn parent_pid(name: &'static str) {
	check(&case(
		name,
		"echo main:$PPID; { _W_; echo job:$PPID; } &",
		End::Exit(0),
		"main:{ppid}\njob:{ppid}\n",
	));
}

#[test]
fn parent_pid_bash() {
	parent_pid("bash");
}

#[test]
fn parent_pid_zsh() {
	parent_pid("zsh");
}

/// A subshell kills the shell, which dies of it; the subshell goes on.
fn subshell_kills_the_shell(name: &'static str) {
	check(&case(
		name,
		"( kill $$; _W_; echo sub ); echo notreached",
		End::Signal(libc::SIGTERM),
		"sub\n",
	));
}

#[test]
fn subshell_kills_the_shell_bash() {
	subshell_kills_the_shell("bash");
}

#[test]
fn subshell_kills_the_shell_zsh() {
	subshell_kills_the_shell("zsh");
}

/// A subshell sends the shell a signal it does not trap, and prints after:
/// the shell dies of the signal, and the subshell's output still comes
/// (zsh 5.9 and bash 5.3.0: `sub`, nothing on stderr, the shell killed by
/// `USR1`). Nothing in the script waits, so the subshell may end before or
/// after the shell is seen to end: only its end and output are compared.
fn subshell_signals_the_shell(name: &'static str, script: &str) {
	let case = case(name, script, End::Signal(libc::SIGUSR1), "sub\n");
	let mut shells = vec![std::path::PathBuf::from(pty_support::obash())];
	shells.extend(process_support::real(case.name));
	for shell in shells {
		let (ran, _) = run(&shell, &case);
		assert_eq!(
			(ran.end, ran.stdout.as_str(), ran.stderr.as_str()),
			(case.end, case.stdout, case.stderr),
			"{} as {} ran {:?}",
			shell.display(),
			case.name,
			case.script
		);
	}
}

#[test]
fn subshell_signals_the_shell_bash() {
	subshell_signals_the_shell("bash", "(kill -USR1 $$; echo sub); echo st=$?");
}

#[test]
fn subshell_signals_the_shell_zsh() {
	subshell_signals_the_shell("zsh", "(kill -USR1 $$; print sub); print st=$?");
}

/// The loop a program of a case waits in (`_WS_` in its script): the
/// external's own, so that the program runs while the shell hands over.
const WAIT_SH: &str = r#"while [ ! -e "$F" ]; do sleep 0.01; done"#;

/// A job that is just a program runs on once the shell exited, and writes
/// after it, as the shells' child does: the shell ends none of its
/// programs.
fn background_program_outlives(name: &'static str, echo: &str) {
	check(&case(
		name,
		&format!("/bin/sh -c '_WS_; echo child' & {echo} parent").replace("_WS_", WAIT_SH),
		End::Exit(0),
		"parent\nchild\n",
	));
}

#[test]
fn background_program_outlives_bash() {
	background_program_outlives("bash", "echo");
}

#[test]
fn background_program_outlives_zsh() {
	background_program_outlives("zsh", "print");
}

/// A program a job's fork started runs on as the work goes to the new
/// process: its status reaches the job there.
fn program_status_handed_on(name: &'static str) {
	check(&case(
		name,
		&"( sh -c '_WS_; exit 7'; echo st=$? ) & echo main".replace("_WS_", WAIT_SH),
		End::Exit(0),
		"main\nst=7\n",
	));
}

#[test]
fn program_status_handed_on_bash() {
	program_status_handed_on("bash");
}

#[test]
fn program_status_handed_on_zsh() {
	program_status_handed_on("zsh");
}

/// The same a fork further down: each fork's process is handed on.
fn nested_program_status_handed_on(name: &'static str) {
	check(&case(
		name,
		&"{ ( sh -c '_WS_; exit 5'; echo in=$? ); echo out=$?; } & echo main"
			.replace("_WS_", WAIT_SH),
		End::Exit(0),
		"main\nin=5\nout=0\n",
	));
}

#[test]
fn nested_program_status_handed_on_bash() {
	nested_program_status_handed_on("bash");
}

#[test]
fn nested_program_status_handed_on_zsh() {
	nested_program_status_handed_on("zsh");
}

/// A job's fork that became its program (`exec`): the new process ends
/// with it, and so does the output.
fn exec_program_handed_on(name: &'static str) {
	check(&case(
		name,
		&"( exec sh -c '_WS_; echo prog; exit 7' ) & echo main".replace("_WS_", WAIT_SH),
		End::Exit(0),
		"main\nprog\n",
	));
}

#[test]
fn exec_program_handed_on_bash() {
	exec_program_handed_on("bash");
}

#[test]
fn exec_program_handed_on_zsh() {
	exec_program_handed_on("zsh");
}

/// A program the job's fork was asked to start as the shell ended starts
/// once: the start is answered before the work moves, not asked for again
/// in the new process. The job ignores `TERM`, so a copy started first and
/// then let go of would live on to count itself.
fn program_started_once(name: &'static str) {
	check(&case(
		name,
		&r#"{ trap '' TERM; sh -c 'echo run >> "$D/count"; _WS_'; n=0; while read -r l; do n=$((n+1)); done < "$D/count"; echo runs=$n; } & echo main"#
			.replace("_WS_", WAIT_SH),
		End::Exit(0),
		"main\nruns=1\n",
	));
}

#[test]
fn program_started_once_bash() {
	program_started_once("bash");
}

#[test]
fn program_started_once_zsh() {
	program_started_once("zsh");
}

/// A program of a job without job control reads the null device, as the
/// shells' `/dev/null` is: no pipe stands between them, and the program
/// goes on with the work in the new process.
fn program_reads_the_null_device(name: &'static str) {
	check(&case(
		name,
		&"{ sh -c 'if [ -c /dev/stdin ]; then r=null; else r=other; fi; _WS_; echo $r'; echo bg; } \
		  & echo main"
			.replace("_WS_", WAIT_SH),
		End::Exit(0),
		"main\nnull\nbg\n",
	));
}

#[test]
fn program_reads_the_null_device_bash() {
	program_reads_the_null_device("bash");
}

#[test]
fn program_reads_the_null_device_zsh() {
	program_reads_the_null_device("zsh");
}

/// A job's program reads, in the new process, what a stage of shell code
/// wrote into its pipe before the shell ended and it read nothing: the
/// bytes wait in the program's own pipe, as in the shells' kernel pipe;
/// none goes back to the engine of the process that ends.
fn program_reads_its_stage_after_the_shell(name: &'static str) {
	check(&Case {
		// zsh runs the last stage in the job's own process, which goes on
		// after the program: the work stays, and loses nothing.
		stays: name == "zsh",
		..case(
			name,
			&"{ echo a; echo b; } | sh -c '_WS_; while read l; do echo got:$l; done; echo done' & \
			  echo main"
				.replace("_WS_", WAIT_SH),
			End::Exit(0),
			"main\ngot:a\ngot:b\ndone\n",
		)
	});
}

#[test]
fn program_reads_its_stage_after_the_shell_bash() {
	program_reads_its_stage_after_the_shell("bash");
}

#[test]
fn program_reads_its_stage_after_the_shell_zsh() {
	program_reads_its_stage_after_the_shell("zsh");
}

/// The same for a here-string the program reads after the shell ended.
fn program_reads_its_here_string_after_the_shell(name: &'static str) {
	check(&case(
		name,
		&"sh -c '_WS_; read l; echo got:$l; echo done' <<< hi & echo main".replace("_WS_", WAIT_SH),
		End::Exit(0),
		"main\ngot:hi\ndone\n",
	));
}

#[test]
fn program_reads_its_here_string_after_the_shell_bash() {
	program_reads_its_here_string_after_the_shell("bash");
}

#[test]
fn program_reads_its_here_string_after_the_shell_zsh() {
	program_reads_its_here_string_after_the_shell("zsh");
}

/// A job whose stdout a redirection of its own saved while it runs goes
/// on writing there once the redirection ends, in the new process.
fn saved_stdout_handed_on(name: &'static str) {
	check(&case(
		name,
		&"{ { _WS_; echo inside; } > \"$D/out\"; echo after; } & echo root; exit 3"
			.replace("_WS_", WAIT_SH),
		End::Exit(3),
		"root\nafter\n",
	));
}

#[test]
fn saved_stdout_handed_on_bash() {
	saved_stdout_handed_on("bash");
}

#[test]
fn saved_stdout_handed_on_zsh() {
	saved_stdout_handed_on("zsh");
}

/// A job's program inherits a process substitution it never reads, and
/// the job's own code reads it after the program: the job gets every
/// byte. The work stays in the shell's process (the handoff would leave
/// the bytes in the program's pipe), so the row checks only the output.
fn job_reads_what_its_program_left(name: &'static str) {
	check(&Case {
		stays: true,
		..case(
			name,
			&"exec 3< <(echo payload); { sh -c ': > \"$D/armed\"; _WS_'; if read -r x <&3; then echo \
			  got:$x; else echo missing; fi; } & while [ ! -e \"$D/armed\" ]; do :; done; echo root; \
			  exit 3"
				.replace("_WS_", WAIT_SH),
			End::Exit(3),
			"root\ngot:payload\n",
		)
	});
}

#[test]
fn job_reads_what_its_program_left_bash() {
	job_reads_what_its_program_left("bash");
}

#[test]
fn job_reads_what_its_program_left_zsh() {
	job_reads_what_its_program_left("zsh");
}

/// A job stopped by its pid as the shell ends goes on once a program
/// continues it, as the real shells' stopped child does. The stop holds
/// the job's own process too, so the work stays in the shell's process
/// until then, and loses nothing.
fn stopped_job_resumes_after_the_shell(name: &'static str) {
	check(&Case {
		stays: true,
		..case(
			name,
			&r#"{ : > "$D/armed"; _WS_; echo resumed; } & p=$!; while [ ! -e "$D/armed" ]; do :; done; kill -STOP $p; sh -c "_WS_; kill -CONT $p" & echo root; exit 3"#
				.replace("_WS_", WAIT_SH),
			End::Exit(3),
			"root\nresumed\n",
		)
	});
}

#[test]
fn stopped_job_resumes_after_the_shell_bash() {
	stopped_job_resumes_after_the_shell("bash");
}

#[test]
fn stopped_job_resumes_after_the_shell_zsh() {
	stopped_job_resumes_after_the_shell("zsh");
}

/// A job of a subshell that ended before the shell did goes on in the
/// new process: its reports come by the ended fork's process.
fn job_of_an_ended_subshell_handed_on(name: &'static str) {
	check(&case(
		name,
		&r#"( { sh -c ': > "$D/armed"; _WS_'; echo nested; } & while [ ! -e "$D/armed" ]; do :; done ); echo root; exit 3"#
			.replace("_WS_", WAIT_SH),
		End::Exit(3),
		"root\nnested\n",
	));
}

#[test]
fn job_of_an_ended_subshell_handed_on_bash() {
	job_of_an_ended_subshell_handed_on("bash");
}

#[test]
fn job_of_an_ended_subshell_handed_on_zsh() {
	job_of_an_ended_subshell_handed_on("zsh");
}

/// A program of a fork starts with every descriptor the shell has open,
/// past the count one message can pass to the fork's process.
fn many_descriptors_passed(name: &'static str) {
	let open = if name == "zsh" {
		"for n in {1..260}; do exec {v}<&0; done"
	} else {
		"for n in $(seq 10 269); do eval \"exec $n<&0\"; done"
	};
	check(&Case {
		outlived: false,
		..case(
			name,
			&format!("{open}; {{ /bin/echo program; printf 'status:%s\\n' \"$?\"; }} & wait"),
			End::Exit(0),
			"program\nstatus:0\n",
		)
	});
}

#[test]
fn many_descriptors_passed_bash() {
	many_descriptors_passed("bash");
}

#[test]
fn many_descriptors_passed_zsh() {
	many_descriptors_passed("zsh");
}

/// The redirections of the command a job was forked for are made with
/// nothing to put back: the job's EXIT trap still writes where they
/// point, as the real shells' forked child does.
fn job_exit_trap_keeps_its_redirection(name: &'static str) {
	check(&Case {
		outlived: false,
		..case(
			name,
			r#"{ trap "echo t" EXIT; echo a; } >/dev/null & wait; echo done"#,
			End::Exit(0),
			"done\n",
		)
	});
}

#[test]
fn job_exit_trap_keeps_its_redirection_bash() {
	job_exit_trap_keeps_its_redirection("bash");
}

#[test]
fn job_exit_trap_keeps_its_redirection_zsh() {
	job_exit_trap_keeps_its_redirection("zsh");
}

/// A builtin's redirection saved the job's standard output, to put back
/// when the builtin ends: the job's output after the builtin is not lost.
/// The work stays in the shell's process while the builtin runs, so the
/// row checks only the output.
fn saved_stdout_of_a_builtin_is_put_back(name: &'static str) {
	check(&Case {
		stays: true,
		..case(
			name,
			&r#"{ IFS= read -r x > "$D/out" < <(sh -c "_WS_; echo data"); echo after:$x; } & while [ ! -e "$D/out" ]; do sleep 0.03; done; echo root; exit 3"#
				.replace("_WS_", WAIT_SH),
			End::Exit(3),
			"root\nafter:data\n",
		)
	});
}

#[test]
fn saved_stdout_of_a_builtin_is_put_back_bash() {
	saved_stdout_of_a_builtin_is_put_back("bash");
}

#[test]
fn saved_stdout_of_a_builtin_is_put_back_zsh() {
	saved_stdout_of_a_builtin_is_put_back("zsh");
}

/// A job of a subshell that ended before the shell did execs a program:
/// the program's end is reported in the new process, by the ended
/// fork's process, which stays until the job ends.
fn exec_job_of_an_ended_subshell_handed_on(name: &'static str) {
	check(&case(
		name,
		&r#"( { sh -c ': > "$D/armed"; _WS_'; exec /bin/echo nested; } & while [ ! -e "$D/armed" ]; do :; done ); echo root; exit 3"#
			.replace("_WS_", WAIT_SH),
		End::Exit(3),
		"root\nnested\n",
	));
}

#[test]
fn exec_job_of_an_ended_subshell_handed_on_bash() {
	exec_job_of_an_ended_subshell_handed_on("bash");
}

#[test]
fn exec_job_of_an_ended_subshell_handed_on_zsh() {
	exec_job_of_an_ended_subshell_handed_on("zsh");
}

/// Control: a script that leaves nothing running ends as it always did,
/// with no process left in its session.
fn nothing_left(name: &'static str) {
	check(&Case { outlived: false, ..case(name, "echo main", End::Exit(0), "main\n") });
}

#[test]
fn nothing_left_bash() {
	nothing_left("bash");
}

#[test]
fn nothing_left_zsh() {
	nothing_left("zsh");
}

/// `script` as `name` on a terminal whose session it leads, with `program`
/// (`None`: the obash under test): how the shell ended, and all the
/// terminal's output once the work, released after that, let it go.
fn run_on_a_terminal(program: Option<&Path>, name: &'static str, script: &str) -> (End, String) {
	let dir = tempfile::tempdir().expect("a directory for the run");
	let release = dir.path().join("release");
	let spawn = program.map_or_else(|| Spawn::obash_as(name), |p| Spawn::new(p).argv0(name));
	let flags: &[&str] = if name == "zsh" {
		&["-f", "-c"]
	} else {
		&["-c"]
	};
	let mut pty = spawn
		.args(flags.iter().copied())
		.arg(script)
		.env("F", &release)
		.env("D", dir.path())
		.spawn()
		.expect("start the shell on a terminal");
	let pid = pty.pid();
	let status = pty.wait(ENDS_WITHIN);
	// The work may end now, whether or not the shell did.
	std::fs::write(&release, b"").expect("release the work");
	let status = status.unwrap_or_else(|e| panic!("the shell ran on with its work: {e}"));
	let out = pty.wait_hung_up(TIMEOUT).unwrap_or_else(|e| {
		kill_group(pid);
		panic!("the work still held the terminal {TIMEOUT:?} after its release, killed: {e}")
	});
	(end_of(status), out)
}

/// [`run_on_a_terminal`] with the obash under test, then the real shell
/// where it is there: each ends with status 0 and writes `want`.
fn check_on_a_terminal(name: &'static str, script: &str, want: &str) {
	let script = script.replace("_W_", WAIT);
	let mut shells = vec![None];
	shells.extend(process_support::real(name).map(Some));
	for shell in shells {
		let ran = run_on_a_terminal(shell.as_deref(), name, &script);
		assert_eq!(ran, (End::Exit(0), want.to_owned()), "{shell:?} as {name} ran {script:?}");
	}
}

/// The hang-up ends a job without a trap.
fn terminal_hangup_untrapped(name: &'static str) {
	check_on_a_terminal(name, "{ _W_; echo bg; } & echo main", "main\r\n");
}

#[test]
fn terminal_hangup_untrapped_bash() {
	terminal_hangup_untrapped("bash");
}

#[test]
fn terminal_hangup_untrapped_zsh() {
	terminal_hangup_untrapped("zsh");
}

/// The job's trap takes the hang-up, and the job goes on.
fn terminal_hangup_trapped(name: &'static str) {
	check_on_a_terminal(
		name,
		"{ trap 'echo T:hup' HUP; _W_; echo bg; } & echo main",
		"main\r\nT:hup\r\nbg\r\n",
	);
}

#[test]
fn terminal_hangup_trapped_bash() {
	terminal_hangup_trapped("bash");
}

#[test]
fn terminal_hangup_trapped_zsh() {
	terminal_hangup_trapped("zsh");
}

/// A job that ignores the hang-up goes on.
fn terminal_hangup_ignored(name: &'static str) {
	check_on_a_terminal(name, "{ trap '' HUP; _W_; echo bg; } & echo main", "main\r\nbg\r\n");
}

#[test]
fn terminal_hangup_ignored_bash() {
	terminal_hangup_ignored("bash");
}

#[test]
fn terminal_hangup_ignored_zsh() {
	terminal_hangup_ignored("zsh");
}
