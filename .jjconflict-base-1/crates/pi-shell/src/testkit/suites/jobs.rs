//! Job control (`set -m`): job states, current/previous jobs, job specs,
//! `fg`/`bg`/`wait`/`kill` on jobs, `jobs -x`, command substitutions and
//! the `SIGCHLD` trap. Goldens from bash 5.3.20 (`bash -c`); where bash
//! learns of a stop asynchronously its run had a short `sleep` after the
//! `kill -STOP`, which the engine does not need.

use crate::{
	bash::{Budget, EngineConfig, Script, Signal},
	testkit::{
		FakeHost, Fault, Rig,
		fault::skeleton_init,
		run::{Stop, advance},
		run_script,
	},
};

fn run(src: &str) -> (String, String, i32) {
	let out = run_script(FakeHost::new(), src.as_bytes(), &[], Fault::None);
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status,
	)
}

const LOOP: &str = "while :; do\n    :;\ndone";

#[test]
fn queued_children_keep_positional_values_and_counts() {
	let (out, err, status) = run(
		"for h in one two; do set -- \"$h\"; ( echo \"pos:$1:$#\"; printf '<%s>\\n' \"$@\" ) & \
		 done; set -- final extra; wait",
	);
	let mut lines: Vec<_> = out.lines().collect();
	lines.sort_unstable();
	assert_eq!(lines, ["<one>", "<two>", "pos:one:1", "pos:two:1"]);
	assert_eq!(err, "");
	assert_eq!(status, 0);
}

#[test]
fn background_fork_bindings_survive_restoring_running_frames() {
	let src = b"\n\nf() {\n echo \"old:$LINENO\"\n}\nv=before; set -- one; \
	            ( f; echo \"$v:$1:${later-absent}\" ) & \
	            f() { echo new; }; v=after; set -- two; later=new; wait";
	let out = run_script(FakeHost::new(), src, &[], Fault::Snapshot { every: 1 });
	assert_eq!(out.stdout, b"old:4\nbefore:one:absent\n");
	assert!(out.stderr.is_empty());
	assert_eq!(out.status, 0);
	assert!(out.snapshots > 0);
}

#[test]
fn wait_returns_when_a_job_stops_and_fg_resumes_it() {
	let (out, err, _) = run(
		"set -m; { kill -STOP $BASHPID; exit 7; } & wait %1; kill -l $?; jobs; fg %1; echo $?; \
		 jobs; echo end",
	);
	assert_eq!(
		out,
		"STOP\n[1]+  Stopped                    { kill -STOP $BASHPID; exit 7; }\n{ kill -STOP \
		 $BASHPID; exit 7; }\n7\nend\n"
	);
	assert_eq!(err, "");
}

#[test]
fn stops_and_continues_move_the_current_and_previous_jobs() {
	let (out, ..) = run(
		"set -m; while :; do :; done & while :; do :; done & while :; do :; done & kill -STOP %2; \
		 jobs; echo r; jobs -r; echo s; jobs -s; kill -CONT %2; jobs; kill -STOP %3; bg %3; jobs %+ \
		 %-; jobs -n; echo n; exec 2>/dev/null; kill -9 %1 %2 %3; wait; echo $?; jobs; echo end",
	);
	let running = |n: u32, mark: char| format!("[{n}]{mark}  Running                    {LOOP} &\n");
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	let want = [
		running(1, ' '),
		format!("[2]+  Stopped                    {LOOP}\n"),
		running(3, '-'),
		"r\n".into(),
		running(1, ' '),
		running(3, '-'),
		"s\n".into(),
		format!("[2]+  Stopped                    {LOOP}\n"),
		// `kill -CONT` of a stopped job keeps it current (bash `kill_pid`).
		running(1, ' '),
		running(2, '+'),
		running(3, '-'),
		format!("[3]+ {LOOP} &\n"),
		running(3, '+'),
		running(2, '-'),
		// bash's `wait` finds the jobs just killed still running: it waits
		// for the first, reaps all three meanwhile, and keeps the one `$!`
		// names, which `jobs` lists (bash 5.3.20).
		"n\n0\n".into(),
		format!("[3]   {killed:<27}{LOOP}\n"),
		"end\n".into(),
	]
	.concat();
	assert_eq!(out, want);
}

#[test]
fn job_specs_by_name_and_their_errors() {
	let (out, err, _) = run(
		"set -m; while :; do :; done & until false; do :; done & jobs %wh; jobs %?until; jobs %?o; \
		 echo $?; jobs %% %-; disown -h @12; echo $?; fg -s; echo $?; bg %1; echo $?; jobs -q; echo \
		 $?; fg %3; echo $?; exec 2>/dev/null; kill -9 %1 %2; wait; echo end",
	);
	let until = "until false; do\n    :;\ndone";
	assert_eq!(
		out,
		format!(
			"[1]-  Running                    {LOOP} &\n[2]+  Running                    {until} \
			 &\n1\n[2]+  Running                    {until} &\n[1]-  Running                    \
			 {LOOP} &\n1\n2\n0\n2\n1\nend\n"
		)
	);
	assert_eq!(
		err,
		"bash: line 1: jobs: o: ambiguous job spec\nbash: line 1: jobs: %?o: no such job\nbash: \
		 line 1: disown: warning: @12: job specification requires leading `%'\nbash: line 1: \
		 disown: @12: no such job\nbash: line 1: fg: -s: invalid option\nfg: usage: fg \
		 [job_spec]\nbash: line 1: bg: job 1 already in background\nbash: line 1: jobs: -q: invalid \
		 option\njobs: usage: jobs [-lnprs] [jobspec ...] or jobs -x command [args]\nbash: line 1: \
		 fg: %3: no such job\n"
	);
}

#[test]
fn wait_operand_errors_and_the_p_variable() {
	let (out, err, _) = run(
		"wait %1; echo $?; wait 1-1; echo $?; wait -- -4; echo $?; wait 12345; echo $?; wait -p \
		 invalid-varname; echo $?; readonly WV; wait -p WV; echo $?; x=1; wait -p x; echo $?; \
		 declare -p x",
	);
	assert_eq!(out, "127\n1\n1\n127\n1\n1\n0\n");
	assert_eq!(
		err,
		"bash: line 1: wait: %1: no such job\nbash: line 1: wait: `1-1': not a pid or valid job \
		 spec\nbash: line 1: wait: `-4': not a pid or valid job spec\nbash: line 1: wait: pid 12345 \
		 is not a child of this shell\nbash: line 1: wait: `invalid-varname': not a valid \
		 identifier\nbash: line 1: wait: WV: cannot unset: readonly variable\nbash: line 1: \
		 declare: x: not found\n"
	);
}

#[test]
fn a_trapped_signal_ends_wait_with_128_plus_n() {
	let (out, ..) = run(
		"trap 'echo got USR1' USR1; while :; do :; done & p=$!; { kill -USR1 $$; } & wait $p; kill \
		 -l $?; kill -9 $p; wait $p; echo $?",
	);
	assert_eq!(out, "got USR1\nUSR1\n137\n");
}

#[test]
fn the_chld_trap_runs_once_per_finished_child() {
	let (out, ..) = run(
		"set -m; trap 'echo CHLD' CHLD; { :; } & wait; (exit 0) & (:) & wait; echo x; (:); echo y; \
		 trap - CHLD; (:) & wait; echo end",
	);
	assert_eq!(out, "CHLD\nCHLD\nCHLD\nx\nCHLD\ny\nend\n");
}

#[test]
fn command_substitutions_list_the_parents_jobs_but_cannot_move_them() {
	let (out, err, _) = run(
		"set -m; while :; do :; done & p=$!; [ \"$(jobs -x echo %1)\" = \"$p\" ] && echo same; jobs \
		 -l -x echo; echo $?; echo $(jobs); echo $(fg %% ; echo $?; jobs); jobs | while IFS= read \
		 -r l; do echo \"<$l>\"; done; ( jobs; fg; echo $? ); kill -9 %1; wait; echo end",
	);
	assert_eq!(
		out,
		"same\n1\n[1]+ Running while :; do :; done &\n1 [1]+ Running while :; do :; done &\n<[1]+  \
		 Running                    while :; do>\n<    :;>\n<done &>\n1\nend\n"
	);
	// bash's `wait` reaps the job `kill` just ended and reports it, naming
	// the job's pid.
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	let tail = format!(" {killed:<27}{LOOP}\n");
	let pid = err
		.strip_prefix(
			"bash: line 1: jobs: no other options allowed with `-x'\nbash: line 1: fg: no current \
			 jobs\nbash: line 1: fg: no job control\nbash: line 1: ",
		)
		.and_then(|e| e.strip_suffix(tail.as_str()));
	assert!(pid.is_some_and(|p| p.trim().parse::<u32>().is_ok()), "{err:?}");
}

#[test]
fn suspend_needs_job_control_outside_subshells() {
	let (out, err, _) = run("suspend -z; echo $?; suspend; echo $?; set -m; ( suspend; echo $? )");
	assert_eq!(out, "2\n1\n1\n");
	assert_eq!(
		err,
		"bash: line 1: suspend: -z: invalid option\nsuspend: usage: suspend [-f]\nbash: line 1: \
		 suspend: cannot suspend: no job control\nbash: line 1: suspend: cannot suspend: no job \
		 control\n"
	);
}

#[test]
fn reported_and_waited_jobs_leave_the_table() {
	// `jobs -n` reports a finished job once and forgets it; `wait` keeps
	// the `$!` job that finished before it.
	let (out, ..) = run(
		"set -m; { exit 5; } & (:); jobs -n; jobs -n; echo x; jobs; { :; } & (:); wait; jobs; echo b",
	);
	assert_eq!(
		out,
		"[1]+  Exit 5                     { exit 5; }\nx\n[1]+  Done                       { :; \
		 }\nb\n"
	);
}

/// `jobs -n` shows how a job ended, not its status: one that exited with
/// 137 as `Exit 137`, one `KILL` ended as `Killed` (bash 5.3.20, `bash -c`;
/// bash 5.2.21 prints the second as a notice on standard error).
#[test]
fn jobs_shows_an_exit_with_137_apart_from_a_kill() {
	let (out, err, _) =
		run("set -m; { exit 137; } & (:); jobs -n; { kill -9 $BASHPID; } & (:); jobs -n");
	let exited = "Exit 137";
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	assert_eq!(
		out,
		format!("[1]+  {exited:<27}{{ exit 137; }}\n[1]+  {killed:<27}{{ kill -9 $BASHPID; }}\n")
	);
	assert_eq!(err, "");
}

#[test]
fn a_process_substitution_sets_the_last_background_pid() {
	let (out, ..) = run("read x < <(exit 123); wait $!; echo $?");
	assert_eq!(out, "123\n");
}

/// `wait` writes a job's notice as soon as it has reaped the job, before
/// it waits for its next one (bash `wait_for`'s `notify_and_cleanup`;
/// `process_signals`'
/// `bash_writes_a_waited_jobs_notice_before_it_waits_for_the_next`
/// measures that against bash): job `b` loops until `/tmp/go` exists, which
/// the test makes only once the whole notice is on standard error. Under a
/// write storm (writes `Pending` at random, at most 7 bytes each) a write
/// that blocked partway goes on where it stopped: the notice comes out
/// whole, once, before `b`'s line.
#[test]
fn wait_writes_a_killed_jobs_notice_before_it_waits_for_the_next() {
	// One line: the notice names line 1, and the job's text as bash prints
	// it ([`LOOP`]).
	let src = "exec 1>&2; { while :; do :; done; } & a=$!; { until [ -e /tmp/go ]; do :; done; \
	           echo second; } & b=$!; kill -KILL $a; wait $a $b; echo after";
	let desc = Signal::Kill.description(EngineConfig::default().platform);
	let tail = format!("{desc:<27}{{ {LOOP}; }}\n");
	for storm in [None, Some(0.5)] {
		let host = match storm {
			Some(p) => FakeHost::new().with_write_storm(11, p),
			None => FakeHost::new(),
		};
		let mut rig = Rig::new(host, skeleton_init(&[]));
		let run = rig.shell().submit(Script::command(src.as_bytes().to_vec()));
		let (shell, host, store) = rig.parts();
		let one_op = Budget { max_ops: 1, max_ns: u64::MAX };
		let mut steps = 0u32;
		let status = loop {
			match advance(shell, host, store, run, one_op) {
				Stop::Done(status) => break status,
				Stop::Yield => {},
				other => panic!("storm {storm:?}: {other:?}"),
			}
			if host.fs.read("/tmp/go").is_none() && host.stderr.bytes().ends_with(tail.as_bytes()) {
				host.fs.add_file("/tmp/go", b"", 0o644);
			}
			steps += 1;
			assert!(
				steps < 200_000,
				"storm {storm:?}: no whole notice before `b` ended, after {steps} ops: {:?}",
				String::from_utf8_lossy(&host.stderr.bytes())
			);
		};
		// The notice, once: `bash: line 1: `, the pid as `%5ld`, the tail.
		let err = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
		let rest = format!("{tail}second\nafter\n");
		let pid = err
			.strip_prefix("bash: line 1: ")
			.and_then(|e| e.strip_suffix(rest.as_str()));
		assert!(
			status == 0
				&& pid.is_some_and(|p| {
					p.len() >= 6 && p.ends_with(' ') && p.trim().parse::<u32>().is_ok()
				}),
			"storm {storm:?}: status {status}, {err:?}"
		);
	}
}

/// The notice `wait` prints for a background job a signal killed names its
/// pid as bash's `%5ld`, right-aligned in five columns, checked with a
/// program whose pid has two digits (an engine's own vpids have ten, where
/// `%d` and `%5ld` agree, and a real program's pid has five or more on most
/// hosts), and is printed once.
#[test]
fn a_killed_jobs_notice_pads_a_short_pid_to_five_columns() {
	use std::task::{Context, Poll};

	use crate::bash::{ExitStatus, ExtProc, SpawnSpec};

	/// A program with pid 77 that a `KILL` has ended.
	struct Killed;
	impl ExtProc for Killed {
		fn pid(&self) -> u32 {
			77
		}

		fn poll_wait(&mut self, _: &mut Context<'_>) -> Poll<ExitStatus> {
			Poll::Ready(ExitStatus::Signaled(Signal::Kill))
		}

		fn signal(&mut self, _: Signal) -> std::io::Result<()> {
			Ok(())
		}

		fn stop(&mut self) -> std::io::Result<()> {
			Ok(())
		}

		fn cont(&mut self) -> std::io::Result<()> {
			Ok(())
		}
	}
	let host = FakeHost::new()
		.with_spawner(Box::new(|_: SpawnSpec<'_>| Ok(Box::new(Killed) as Box<dyn ExtProc>)));
	let mut rig = Rig::new(host, skeleton_init(&[]));
	rig.run(Script::command(&b"/x/k & wait $!; echo st=$?"[..]), Fault::None);
	let desc = Signal::Kill.description(EngineConfig::default().platform);
	assert_eq!(
		String::from_utf8_lossy(&rig.host.stderr.bytes()),
		format!("bash: line 1:    77 {desc:<27}/x/k\n")
	);
	assert_eq!(rig.host.stdout.bytes(), b"st=137\n");
}
