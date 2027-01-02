//! zsh's job numbers while the shell runs pipelines of its own (zsh 5.9
//! `initjob`, `spawnjob`, `setcurjob`, `getjob`, `execshfunc`,
//! `execcursh`, `entersubsh`): every pipeline the shell runs holds a slot
//! of the job table, so a job takes the lowest slot free of the jobs and of
//! those pipelines. A pipeline whose last stage the shell runs itself is a
//! job in its slot while that stage runs (`printjob`, `deletejob`), which
//! `wait` waits for and deletes (`zwaitjob`); the shell holds each pipe of
//! it until that stage ran (`addfilelist`), and a trap runs while the stage
//! goes on. A fork's own slot 1 is a job of no processes (`clearjobtab`),
//! and `wait` on it returns the status of the last job that ended
//! (`lastval2`). A background pipeline's job has a process per stage
//! (`addproc`), and of a background list (`a && b &`) only the last
//! pipeline is a job (`execlist`). A job that ended is deleted as zsh
//! reaps it, and a job's text keeps what fits in zsh's buffer
//! (`getjobtext`). `time` reports each process of the job it times
//! (`dumptime`). A simple sublist (assignments alone, `execsimple`) leaves
//! `$pipestatus`; a complex one sets it when its job ends (`waitjobs`).
//! Expected output comes from `zsh -f -c` 5.9. The background jobs loop
//! until `kill -9` ends them; a pipeline stage a row lists either ends
//! before a busy wait is over or writes until its pipeline ends.

use std::{
	io,
	sync::{
		Arc,
		atomic::{AtomicU32, Ordering},
	},
	task::{Context, Poll, Waker},
};

use super::zsh;
use crate::{
	bash::{ExitStatus, ExtProc, Signal, SpawnSpec},
	testkit::{FakeHost, MemFs},
};

/// A job that runs until it is killed, and zsh's text of it.
const LOOP: &str = "while :; do :; done";
const LOOP_TEXT: &str = "while :; do; :; done";

/// A last pipeline stage that copies its input to standard output.
const COPY: &str = "while read -r l; do print -r -- $l; done";

/// `jobs`' line for job `n` with mark `mark`.
fn line(n: u32, mark: char) -> String {
	format!("[{n}]  {mark} running    {LOOP_TEXT}\n")
}

/// zsh runs `src` where file `/tmp/jsrc` holds `text`.
fn sourcing(text: &str, src: &str) -> (String, String, i32) {
	let fs = MemFs::new();
	fs.add_file("/tmp/jsrc", text.as_bytes(), 0o644);
	super::zsh_on(FakeHost::new().with_fs(fs), src)
}

/// Control: a job of the shell's own list is `[1]`, as it is without the
/// slots.
#[test]
fn a_job_the_shell_starts_at_the_top_takes_slot_one() {
	let (out, err, _) = zsh(&format!("{LOOP} & jobs; kill -9 %1"));
	assert_eq!(out, line(1, '+'));
	assert_eq!(err, "");
}

#[test]
fn a_function_call_holds_a_slot_for_the_jobs_it_starts() {
	let (out, err, _) = zsh(&format!("f() {{ {LOOP} & jobs; kill -9 %+; }}; f"));
	assert_eq!(out, line(2, '+'));
	assert_eq!(err, "");
}

#[test]
fn a_function_called_by_a_function_frees_its_slot() {
	let (out, err, _) = zsh(&format!("g() {{ {LOOP} & jobs; kill -9 %+; }}; f() {{ g; }}; f"));
	assert_eq!(out, line(2, '+'));
	assert_eq!(err, "");
}

#[test]
fn an_if_in_a_function_keeps_its_slot() {
	let (out, err, _) = zsh(&format!("f() {{ if :; then {LOOP} & jobs; kill -9 %+; fi; }}; f"));
	assert_eq!(out, line(3, '+'));
	assert_eq!(err, "");
}

#[test]
fn an_anonymous_function_holds_a_slot_only_with_arguments() {
	let (out, err, _) = zsh(&format!("() {{ {LOOP} & jobs; kill -9 %+; }} x"));
	assert_eq!(out, line(2, '+'));
	assert_eq!(err, "");
	// Control: without arguments it is a definition, run at once.
	let (out, err, _) = zsh(&format!("() {{ {LOOP} & jobs; kill -9 %+; }}"));
	assert_eq!(out, line(1, '+'));
	assert_eq!(err, "");
}

#[test]
fn each_pipeline_of_a_sourced_file_keeps_its_slot() {
	let file = format!("{LOOP} & jobs; kill -9 %+\n");
	let (out, err, _) = sourcing(&file, ". /tmp/jsrc");
	assert_eq!(out, line(2, '+'));
	assert_eq!(err, "");
	let (out, err, _) = sourcing(&file, "f() { . /tmp/jsrc; }; f");
	assert_eq!(out, line(3, '+'));
	assert_eq!(err, "");
	// A function the file calls keeps its slot too.
	let (out, err, _) =
		sourcing(&format!("g() {{ {LOOP} & jobs; kill -9 %+; }}; g\n"), ". /tmp/jsrc");
	assert_eq!(out, line(3, '+'));
	assert_eq!(err, "");
}

#[test]
fn a_loop_holds_a_slot_that_a_later_job_takes() {
	let (out, err, _) =
		zsh(&format!("for i in 1 2; do {LOOP} & done; {LOOP} & jobs; kill -9 %1 %2 %3"));
	assert_eq!(out, [line(1, '+'), line(2, ' '), line(3, '-')].concat());
	assert_eq!(err, "");
}

#[test]
fn jobs_a_function_started_keep_their_numbers_after_it() {
	let (out, err, _) =
		zsh(&format!("f() {{ {LOOP} & {LOOP} & }}; f; jobs; kill -9 %+ %-; echo a:$?"));
	assert_eq!(out, [line(2, '-'), line(3, '+'), "a:0\n".into()].concat());
	assert_eq!(err, "");
}

#[test]
fn the_slot_of_the_running_builtin_is_no_job() {
	let (out, err, _) =
		zsh(&format!("{LOOP} & f() {{ {LOOP} & }}; f; jobs; kill -9 %1 %2; echo k:$?; kill -9 %3"));
	assert_eq!(out, [line(1, ' '), line(3, '+'), "k:1\n".into()].concat());
	assert_eq!(err, "zsh:kill:1: %2: no such job\n");
	let (out, err, _) = zsh(&format!("f() {{ {LOOP} & jobs %1; echo j:$?; kill -9 %+; }}; f"));
	assert_eq!(out, "j:127\n");
	assert_eq!(err, "f:jobs: %1: no such job\n");
}

#[test]
fn a_previous_job_that_was_a_freed_slot_is_no_job_but_kill_succeeds() {
	let (out, err, _) = zsh(&format!("f() {{ {LOOP} & }}; f; jobs %-; echo a:$?; kill -9 %+"));
	assert_eq!(out, "a:127\n");
	assert_eq!(err, "zsh:jobs:1: %-: no such job\n");
	let (out, err, _) = zsh(&format!("f() {{ {LOOP} & }}; f; kill %-; echo a:$?; kill -9 %+"));
	assert_eq!(out, "a:0\n");
	assert_eq!(err, "");
}

#[test]
fn a_subshell_keeps_the_shells_current_and_previous_numbers() {
	let three = format!("{LOOP} & {LOOP} & {LOOP} &");
	let (out, err, _) = zsh(&format!("{three} ( {LOOP} & jobs; kill -9 %+ ); kill -9 %1 %2 %3"));
	assert_eq!(out, line(2, '+'));
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!("{three} ( {LOOP} & echo ${{jobstates[2]%:*}}; kill -9 %+ ); kill -9 %1 %2 %3"));
	assert_eq!(out, "running:-\n");
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!("{three} ( {LOOP} & jobs; kill %3; echo k:$?; kill -9 %2 ); kill -9 %1 %2 %3"));
	assert_eq!(out, [line(2, '+'), "k:1\n".into()].concat());
	assert_eq!(err, "zsh:kill:1: %3: no such job\n");
}

#[test]
fn a_subshells_own_slot_can_be_its_current_job() {
	let (out, err, _) =
		zsh(&format!("{LOOP} & ( {LOOP} & jobs; kill %+; echo k:$?; kill -9 %2 ); kill -9 %1"));
	assert_eq!(out, [line(2, ' '), "k:0\n".into()].concat());
	assert_eq!(err, "");
}

#[test]
fn a_background_function_or_brace_frees_the_forks_slot() {
	let (out, err, _) =
		zsh(&format!("{{ {LOOP} & jobs; kill -9 %+; echo k:$?; kill -9 %2; }} & wait"));
	assert_eq!(out, [line(2, ' '), "k:1\n".into()].concat());
	assert_eq!(err, "zsh:kill:1: no current job\n");
	let (out, err, _) =
		zsh(&format!("f() {{ {LOOP} & jobs; kill -9 %+; echo k:$?; kill -9 %2; }}; f & wait"));
	assert_eq!(out, [line(2, ' '), "k:1\n".into()].concat());
	assert_eq!(err, "f:kill: no current job\n");
}

#[test]
fn a_command_substitution_counts_the_slot_of_its_command() {
	let f = |n: u32| format!("f() {{ {LOOP} & jobs; kill -9 %+; echo k:$?; kill -9 %{n}; }}");
	let (out, err, _) = zsh(&format!("{}; a=$(f); print -r -- \"$a\"", f(3)));
	assert_eq!(out, [line(3, ' '), "k:1\n".into()].concat());
	assert_eq!(err, "f:kill: no current job\n");
	let (out, err, _) = zsh(&format!("{}; echo \"$(f)\"", f(2)));
	assert_eq!(out, [line(2, ' '), "k:1\n".into()].concat());
	assert_eq!(err, "f:kill: no current job\n");
}

#[test]
fn a_function_a_pipeline_stage_runs_keeps_the_forks_slot() {
	let (out, err, _) =
		zsh(&format!("f() {{ {LOOP} & jobs; kill -9 %1 %2 2>/dev/null; }}; f | {COPY}"));
	assert_eq!(out, line(2, ' '));
	assert_eq!(err, "");
	// Control: when the pipeline's slot is not 1, the function frees the
	// fork's slot 1 for its job.
	let (out, err, _) =
		zsh(&format!("{LOOP} & f() {{ {LOOP} & jobs; kill -9 %1; }}; f | {COPY}; kill -9 %1"));
	assert_eq!(out, line(1, '+'));
	assert_eq!(err, "");
}

#[test]
fn a_job_a_trap_starts_while_the_shell_waits_takes_the_slot_after_waits() {
	// `wait` holds slot 2 while the trap runs, and stays the previous job.
	let (out, err, _) = zsh(&format!(
		"b() {{ n=0; while (( n++ < 100000 )); do :; done; kill -USR1 $$; {LOOP}; }}; trap '{LOOP} \
		 & jobs; kill -9 %+ %1' USR1; b & wait; wait"
	));
	assert_eq!(out, format!("[1]    running    b\n{}", line(3, '+')));
	assert_eq!(err, "");
	// Control: with no trap, two jobs are 1 and 2.
	let (out, err, _) = zsh(&format!("{LOOP} & {LOOP} & jobs; kill -9 %1 %2"));
	assert_eq!(out, format!("{}{}", line(1, '-'), line(2, '+')));
	assert_eq!(err, "");
}

/// A first pipeline stage that writes until the pipe's reader is gone (it
/// dies of `SIGPIPE` when the pipeline's last stage ends), and zsh's text
/// of it.
const WRITER: &str = "while :; do print x; done";
const WRITER_TEXT: &str = "while :; do; print x; done";

/// Long enough for the stages before it to end and be reaped.
const BUSY: &str = "n=0; while (( n++ < 20000 )); do :; done";

/// `jobs`' line for job `n` with mark `mark`, state `state` and text `text`.
fn jline(n: u32, mark: char, state: &str, text: &str) -> String {
	format!("[{n}]  {mark} {state:<11}{text}\n")
}

/// zsh makes the forked stages of a pipeline whose last stage it runs
/// itself a job in the pipeline's slot while that stage runs.
#[test]
fn the_forked_stages_of_a_pipeline_are_a_job_in_its_slot() {
	let running = jline(1, ' ', "running", WRITER_TEXT);
	for src in [
		format!("f() {{ jobs; kill -9 %1; }}; {WRITER} | f"),
		format!("f() {{ g; }}; g() {{ jobs; kill -9 %1; }}; {WRITER} | f"),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out.as_str(), err.as_str()), (running.as_str(), ""), "{src}");
	}
	let (out, err, _) = zsh(&format!("{WRITER} | {{ jobs -r; jobs -s; echo s; }}"));
	assert_eq!(out, format!("{running}s\n"));
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!("{WRITER} |& {{ jobs; }}"));
	assert_eq!(out, jline(1, ' ', "running", &format!("{WRITER_TEXT} 2>&1")));
	assert_eq!(err, "");
	// Control: the job goes with the pipeline.
	let (out, err, _) = zsh(&format!("{WRITER} | {{ jobs; }}; jobs %1; echo c:$?"));
	assert_eq!(out, format!("{running}c:127\n"));
	assert_eq!(err, "zsh:jobs:1: %1: no such job\n");
}

/// zsh holds the read end of each pipe of a pipeline whose last stage it
/// runs itself until that stage ran (`addfilelist`; `zwaitjob` closes them),
/// so a stage that writes to one whose reader ended runs on until then,
/// and dies of `SIGPIPE` after. A `wait` for the pipeline's job, or a
/// `disown` of it, closes them at once.
#[test]
fn the_shell_holds_each_pipe_until_the_last_stage_ran() {
	let job = format!("[1]    running    {WRITER_TEXT} | \n       done       :\n");
	for src in [
		format!("{WRITER} | : | {{ {BUSY}; jobs; }}; print $pipestatus"),
		format!("{WRITER} | : | {{ exec 0<&-; {BUSY}; jobs; }}; print $pipestatus"),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out, err.as_str()), (format!("{job}141 0 0\n"), ""), "{src}");
	}
	let (out, err, _) = zsh(&format!(
		"{WRITER} | : | {{ {BUSY}; jobs; disown %1; {BUSY}; print j; }}; print $pipestatus"
	));
	assert_eq!((out, err.as_str()), (format!("{job}j\n0\n"), ""));
	for src in [
		format!("{WRITER} | : | {{ wait; print j; }}; print $pipestatus"),
		format!("{WRITER} | : | {{ disown %1; {BUSY}; jobs; print j; }}; print $pipestatus"),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out.as_str(), err.as_str()), ("j\n0\n", ""), "{src}");
	}
	// Control: the writer ends as the pipeline does.
	let (out, err, _) = zsh(&format!("{WRITER} | : | {{ {BUSY}; }}; print $pipestatus"));
	assert_eq!((out.as_str(), err.as_str()), ("141 0 0\n", ""));
}

/// zsh runs a trap as its signal comes while the last stage of a pipeline
/// it runs itself goes on, not once the pipeline ended.
#[test]
fn a_trap_runs_while_the_pipelines_last_stage_goes_on() {
	let (out, err, _) = zsh("trap 'echo U' USR1; : | { kill -USR1 $$; echo a; }; echo e");
	assert_eq!((out.as_str(), err.as_str()), ("U\na\ne\n", ""));
	let (out, err, _) = zsh(&format!("{WRITER} | {{ trap 'jobs' USR1; kill -USR1 $$; }}"));
	assert_eq!((out, err.as_str()), (jline(1, ' ', "running", WRITER_TEXT), ""));
	// Control: a trap between the shell's own commands.
	let (out, err, _) = zsh("trap 'echo U' USR1; kill -USR1 $$; echo a");
	assert_eq!((out.as_str(), err.as_str()), ("U\na\n", ""));
}

/// The pipeline's job is neither the current nor the previous job, and a
/// job its last stage starts takes the next slot.
#[test]
fn a_job_the_last_stage_starts_takes_the_slot_after_the_pipelines() {
	let (out, err, _) = zsh(&format!("{WRITER} | {{ {WRITER} > /dev/null & jobs; kill -9 %+; }}"));
	let bg = format!("{WRITER_TEXT} > /dev/null");
	assert_eq!(out, [jline(1, '-', "running", WRITER_TEXT), jline(2, '+', "running", &bg)].concat());
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!(": | {{ read -r x; {BUSY}; {LOOP} & jobs; kill -9 %+; }}"));
	assert_eq!(out, [jline(1, '-', "done", ":"), jline(2, '+', "running", LOOP_TEXT)].concat());
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!("f() {{ {WRITER} | {{ jobs; }}; }}; f"));
	assert_eq!(out, jline(2, ' ', "running", WRITER_TEXT));
	assert_eq!(err, "");
	// Control: with no job of its own the pipeline's marks stay unset.
	let (out, err, _) = zsh(&format!("{WRITER} | {{ jobs %-; echo a:$?; jobs %+; echo b:$?; }}"));
	assert_eq!(out, "a:127\nb:127\n");
	assert_eq!(err, "zsh:jobs:1: no previous job\nzsh:jobs:1: no current job\n");
}

/// `kill` and the job specs reach the pipeline's stages, and `jobs` shows
/// how they ended.
#[test]
fn kill_and_job_specs_reach_the_pipelines_stages() {
	let (out, err, _) = zsh(&format!("{WRITER} | {{ kill -9 %1; {BUSY}; jobs; echo x; }}"));
	assert_eq!(out, format!("{}x\n", jline(1, ' ', "killed", WRITER_TEXT)));
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!("{WRITER} | {{ kill %1; echo k:$?; {BUSY}; jobs; }}"));
	assert_eq!(out, format!("k:0\n[1]    terminated  {WRITER_TEXT}\n"));
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!("{WRITER} | {{ jobs %while; echo j:$?; kill -9 %?print; echo k:$?; }}"));
	assert_eq!(out, format!("{}j:0\nk:0\n", jline(1, ' ', "running", WRITER_TEXT)));
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!(
		"{WRITER} | {{ {WRITER} > /dev/null & kill -9 %1; {BUSY}; jobs; kill -9 %+; }}"
	));
	let bg = format!("{WRITER_TEXT} > /dev/null");
	assert_eq!(out, [jline(1, '-', "killed", WRITER_TEXT), jline(2, '+', "running", &bg)].concat());
	assert_eq!(err, "");
	// Control: the pipeline's status counts the killed stage, and no job
	// is left after it.
	let (out, err, _) =
		zsh(&format!("{WRITER} | {{ kill -9 %1; {BUSY}; }}; echo p:$pipestatus; jobs; echo x"));
	assert_eq!(out, "p:137 0\nx\n");
	assert_eq!(err, "");
}

/// `kill` reaches a stage that `kill -STOP` stopped (zsh `killjb` signals
/// each process of the job that runs or is stopped): `-9` ends it, and
/// `-TERM` ends it once `-CONT` continues it.
#[test]
fn kill_reaches_a_stopped_stage_of_the_pipelines_job() {
	for (sig, status) in [("-9", 137), ("-TERM", 143)] {
		let src = format!(
			"{{ {BUSY} }} | {{ kill -STOP %1; kill {sig} %1; kill -CONT %1; print k:$?; }}; print \
			 end $? $pipestatus"
		);
		let (out, err, _) = zsh(&src);
		let want = format!("k:0\nend 0 {status} 0\n");
		assert_eq!((out.as_str(), err.as_str()), (want.as_str(), ""), "{src}");
	}
	// Control: the stage ends by itself.
	let (out, err, _) = zsh(&format!("{{ {BUSY} }} | {{ print k:$?; }}; print end $? $pipestatus"));
	assert_eq!((out.as_str(), err.as_str()), ("k:0\nend 0 0 0\n", ""));
}

/// zsh/parameter's `jobstates` and `jobtexts` show the pipeline's job, a
/// done one too, with the pid and state of each process (`pmjobstate`).
#[test]
fn jobstates_and_jobtexts_show_the_pipelines_job() {
	let (out, err, _) = zsh(&format!("{WRITER} | {{ echo ${{(k)jobstates}} / ${{jobtexts}}; }}"));
	assert_eq!(out, format!("1 / {WRITER_TEXT}\n"));
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!(": | {{ {BUSY}; echo ${{(k)jobstates}} ${{jobstates%%:*}}; jobs; }}"));
	assert_eq!(out, format!("1 done\n{}", jline(1, ' ', "done", ":")));
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!("{WRITER} | {WRITER} | {{ print ${{jobstates[1]//<->/N}}; }}"));
	assert_eq!(out, "running::N=running:N=running\n");
	assert_eq!(err, "");
	// Control: a job of one process has one.
	let (out, err, _) = zsh(&format!(": | {{ {BUSY}; print ${{jobstates[1]//<->/N}}; }}"));
	assert_eq!(out, "done::N=done\n");
	assert_eq!(err, "");
}

/// A fork starts from its own slot 1, so its pipeline's job is `[2]`.
#[test]
fn the_pipelines_job_in_a_fork_or_function_takes_the_next_slot() {
	let done = jline(2, ' ', "done", ":");
	let list = format!(": | {{ {BUSY}; jobs; }}");
	for src in [
		format!("f() {{ {list}; }}; f"),
		format!("( {list} )"),
		format!("x=$({list}); print -r -- \"$x\""),
		format!("{{ {list} }} & wait"),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out.as_str(), err.as_str()), (done.as_str(), ""), "{src}");
	}
	// Control: at the top the pipeline's job is `[1]`.
	let (out, err, _) = zsh(&list);
	assert_eq!(out, jline(1, ' ', "done", ":"));
	assert_eq!(err, "");
}

/// `jobs` prints a line per process of the pipeline's job, those in the
/// same state on one line while they fit in `$COLUMNS` (0 here).
#[test]
fn each_process_of_the_pipelines_job_has_its_line() {
	let (out, err, _) = zsh(&format!("{WRITER} | {WRITER} | {{ jobs; }}"));
	assert_eq!(
		out,
		format!("[1]    running    {WRITER_TEXT} | \n       running    {WRITER_TEXT}\n")
	);
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!("COLUMNS=200; {WRITER} | {WRITER} | {{ jobs; }}"));
	assert_eq!(out, format!("[1]    running    {WRITER_TEXT} | {WRITER_TEXT}\n"));
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!("COLUMNS=200; {WRITER} | : | {{ {BUSY}; jobs; }}"));
	assert_eq!(out, format!("[1]    running    {WRITER_TEXT} | \n       done       :\n"));
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!("COLUMNS=200; {WRITER} | (exit 3) | {{ {BUSY}; kill -9 %1; {BUSY}; jobs; }}"));
	assert_eq!(out, format!("[1]    killed     {WRITER_TEXT} | \n       exit 3     ( exit 3; )\n"));
	assert_eq!(err, "");
	// Control: a job of one process has one line.
	let (out, err, _) = zsh(&format!("(exit 3) | {{ {BUSY}; jobs; }}"));
	assert_eq!(out, "[1]    exit 3     ( exit 3; )\n");
	assert_eq!(err, "");
}

/// `jobs` deletes the pipeline's job once it lists it done, which frees
/// its slot.
#[test]
fn jobs_deletes_the_pipelines_job_once_it_lists_it_done() {
	let done = jline(1, ' ', "done", ":");
	let (out, err, _) = zsh(&format!(
		": | {{ read -r x; {BUSY}; jobs; jobs; {WRITER} > /dev/null & jobs; kill -9 %+; }}"
	));
	let bg = format!("{WRITER_TEXT} > /dev/null");
	assert_eq!(out, [done.clone(), jline(1, '+', "running", &bg)].concat());
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!(": | {{ read -r x; {BUSY}; jobs; kill %1; echo k:$?; }}; echo st:$?"));
	assert_eq!(out, format!("{done}k:1\nst:0\n"));
	assert_eq!(err, "zsh:kill:1: %1: no such job\n");
	let (out, err, _) = zsh(&format!(": | {{ {BUSY}; jobs %1; echo a:$?; jobs %1; echo b:$?; }}"));
	assert_eq!(out, format!("{done}a:0\nb:127\n"));
	assert_eq!(err, "zsh:jobs:1: %1: no such job\n");
	// Control: before it is listed, `kill` of the done job succeeds and the
	// job stays.
	let (out, err, _) = zsh(&format!(": | {{ read -r x; {BUSY}; kill %1; echo k:$?; jobs; }}"));
	assert_eq!(out, format!("k:0\n{done}"));
	assert_eq!(err, "");
}

/// `disown` of the pipeline's job takes its stages out of the pipeline:
/// zsh no longer waits for them, and `$pipestatus` has the last stage's
/// status alone.
#[test]
fn disown_takes_the_stages_out_of_the_pipeline() {
	let (out, err, _) =
		zsh(&format!("{WRITER} | {{ disown %1; echo d:$?; jobs; }}; echo p:$pipestatus"));
	assert_eq!(out, "d:0\np:0\n");
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!(": | {{ {BUSY}; disown %1; echo d:$?; jobs; }}; echo p:$pipestatus"));
	assert_eq!(out, "d:0\np:0\n");
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!(
		"{{ n=0; while (( n++ < 50000 )); do :; done; }} | {{ disown %1; echo d:$?; jobs; {WRITER} \
		 > /dev/null & jobs; kill -9 %+; }}; echo p:$pipestatus"
	));
	let bg = format!("{WRITER_TEXT} > /dev/null");
	assert_eq!(out, format!("d:0\n{}p:0\n", jline(1, '+', "running", &bg)));
	assert_eq!(err, "");
	// Control: without `disown` the status of each stage counts.
	let (out, err, _) = zsh(&format!("{WRITER} | {{ jobs; }}; echo p:$pipestatus"));
	assert_eq!(out, format!("{}p:141 0\n", jline(1, ' ', "running", WRITER_TEXT)));
	assert_eq!(err, "");
}

/// `wait %N` waits for the pipeline's job, done or not, returns its status
/// and deletes it (zsh `zwaitjob`): a second `wait %N` finds no job, and
/// `$pipestatus` has the last stage's status alone, under `pipefail` too.
#[test]
fn wait_waits_for_the_pipelines_job_and_deletes_it() {
	for (src, want) in [
		(String::from("(exit 3) | { wait %1; echo w:$?; jobs; }"), "w:3\np:0 0\n"),
		(String::from("(exit 3) | (exit 4) | { wait %1; echo w:$?; jobs; }"), "w:4\np:0 0\n"),
		(format!(": | {{ {BUSY}; wait %1; echo w:$?; jobs; }}"), "w:0\np:0 0\n"),
		(String::from("setopt pipefail; (exit 3) | { wait %1; (exit 0) }"), "p:0 0\n"),
	] {
		let (out, err, _) = zsh(&format!("{src}; echo p:$? $pipestatus"));
		assert_eq!((out.as_str(), err.as_str()), (want, ""), "{src}");
	}
	let (out, err, _) = zsh("(exit 3) | { wait %1; echo w:$?; wait %1; echo w:$?; }");
	assert_eq!(out, "w:3\nw:127\n");
	assert_eq!(err, "zsh:wait:1: %1: no such job\n");
	// Control: without `wait` the status of each stage counts.
	let (out, err, _) = zsh("(exit 3) | { (exit 5) }; echo p:$? $pipestatus");
	assert_eq!((out.as_str(), err.as_str()), ("p:5 3 5\n", ""));
}

/// `wait` without operands waits for the pipeline's job as well, and
/// deletes it.
#[test]
fn a_bare_wait_waits_for_the_pipelines_job_too() {
	for (src, want) in [
		(String::from("(exit 3) | { wait; echo w:$? $#jobstates; jobs; }"), "w:0 0\np:0 0\n"),
		(format!(": | {{ {BUSY}; wait; echo w:$? $#jobstates; jobs; }}"), "w:0 0\np:0 0\n"),
		(String::from(": y & (exit 3) | { wait; echo w:$? $#jobstates; jobs; }"), "w:0 0\np:0 0\n"),
		(String::from("setopt pipefail; (exit 3) | { wait; (exit 0) }"), "p:0 0\n"),
	] {
		let (out, err, _) = zsh(&format!("{src}; echo p:$? $pipestatus"));
		assert_eq!((out.as_str(), err.as_str()), (want, ""), "{src}");
	}
	// Control: a background job alone.
	let (out, err, _) = zsh(": y & wait; echo w:$? $#jobstates");
	assert_eq!((out.as_str(), err.as_str()), ("w:0 0\n", ""));
}

/// Once `disown` or `wait` took the pipeline's job, its last stage runs on
/// to its end once; the pipeline does not start again.
#[test]
fn the_last_stage_runs_once_after_disown_or_wait_takes_the_job() {
	for (src, want) in [
		(format!("(exit 3) | {{ echo run; {BUSY}; disown %1; echo d:$?; }}"), "run\nd:0\np:0 0\n"),
		(format!("{WRITER} | {{ echo run; disown %1; echo d:$?; jobs; }}"), "run\nd:0\np:0 0\n"),
		(String::from("(exit 3) | { echo run; wait %1; echo w:$?; }"), "run\nw:3\np:0 0\n"),
	] {
		let (out, err, _) = zsh(&format!("{src}; echo p:$? $pipestatus"));
		assert_eq!((out.as_str(), err.as_str()), (want, ""), "{src}");
	}
	let (out, err, _) = zsh(&format!(
		"(exit 3) | {{ echo run; {BUSY}; disown %1; echo d:$?; disown %1; echo d:$?; }}"
	));
	assert_eq!(out, "run\nd:0\nd:127\n");
	assert_eq!(err, "zsh:disown:1: %1: no such job\n");
	// Control: the last stage alone.
	let (out, err, _) = zsh("(exit 3) | { echo run; }; echo p:$? $pipestatus");
	assert_eq!((out.as_str(), err.as_str()), ("run\np:0 3 0\n", ""));
}

/// A fork's own slot 1 (`clearjobtab`'s `initjob`) is a job of no
/// processes, not a running pipeline's slot: `%1` names it, `jobs` prints
/// nothing for it, and `wait` and `disown` succeed.
#[test]
fn a_forks_own_slot_is_a_job_without_processes() {
	let (out, err, _) = zsh(
		"( wait %1; echo w:$? ); x=$(wait %1; echo v:$?); echo $x; ( f() { wait %1; echo u:$?; }; f \
		 )",
	);
	assert_eq!((out.as_str(), err.as_str()), ("w:0\nv:0\nu:0\n", ""));
	let (out, err, _) = zsh("( jobs %1; echo j:$?; disown %1; echo d:$? )");
	assert_eq!((out.as_str(), err.as_str()), ("j:0\nd:0\n", ""));
	let (out, err, _) = zsh("( setopt posixbuiltins; wait %1; echo w:$? )");
	assert_eq!((out.as_str(), err.as_str()), ("w:0\n", ""));
	// Control: the slot a function call holds in the shell itself is no
	// job (`STAT_NOPRINT`).
	let (out, err, _) =
		zsh("f() { jobs %1; echo j:$?; disown %1; echo d:$?; wait %1; echo w:$?; }; f");
	assert_eq!(out, "j:127\nd:127\nw:127\n");
	assert_eq!(err, "f:jobs: %1: no such job\nf:disown: %1: no such job\nf:wait: %1: no such job\n");
}

/// `wait`, with `%1` or without operands, and `disown` delete a fork's own
/// slot (`zwaitjob`, `deletejob`): `%1` names no job any more, and the
/// next job takes slot 1.
#[test]
fn wait_or_disown_frees_the_forks_own_slot() {
	let (out, err, _) = zsh("( wait %1; echo w:$?; wait %1; echo w:$? )");
	assert_eq!(out, "w:0\nw:127\n");
	assert_eq!(err, "zsh:wait:1: %1: no such job\n");
	let (out, err, _) = zsh("( (exit 5); disown %1; echo d:$?; jobs %1; echo j:$? )");
	assert_eq!(out, "d:0\nj:127\n");
	assert_eq!(err, "zsh:jobs:1: %1: no such job\n");
	for wait in ["wait %1", "wait"] {
		let (out, err, _) = zsh(&format!("( {wait}; echo w:$?; {LOOP} & jobs; kill -9 %+ )"));
		assert_eq!((out, err.as_str()), (format!("w:0\n{}", line(1, '+')), ""), "{wait}");
	}
	// Control: a bare `wait` in a fork.
	let (out, err, _) = zsh("( wait; echo w:$? $#jobstates )");
	assert_eq!((out.as_str(), err.as_str()), ("w:0 0\n", ""));
}

/// `wait %N` shuffles the current and previous jobs as `fg` does
/// (`bin_fg`): in a fork, where no job was current, the pipeline's job
/// becomes the current one.
#[test]
fn wait_in_a_fork_makes_the_pipelines_job_current() {
	let (out, err, _) =
		zsh(&format!("( {WRITER} | {{ wait %1; echo w:$?; jobs; kill -9 %2; }} ); echo p:$?"));
	assert_eq!(out, format!("w:0\n{}p:0\n", jline(2, '+', "running", WRITER_TEXT)));
	assert_eq!(err, "");
	// Control: a bare `wait` in a fork.
	let (out, err, _) = zsh("( wait; echo w:$? $#jobstates )");
	assert_eq!((out.as_str(), err.as_str()), ("w:0 0\n", ""));
}

/// `wait` on a fork's own slot returns `lastval2` (`bin_fg`), the status
/// of the last job that ended (`update_job`), which the fork inherits: a
/// program's (127 for a name not found, 1 for a redirection that failed in
/// its fork: that of a `( … )`, or of a command of no words, which runs
/// `$NULLCMD`), a `( … )`'s, a background job's. A builtin, a command
/// substitution and a redirection that fails in the shell leave it.
#[test]
fn wait_on_the_forks_own_slot_returns_the_last_jobs_status() {
	for (script, want) in [
		("nonexistent_q 2>/dev/null; ( wait %1; echo w:$? )", "w:127\n"),
		("( nonexistent_q 2>/dev/null; wait %1; echo w:$? )", "w:127\n"),
		("( (exit 5); wait %1; echo w:$? )", "w:5\n"),
		("(exit 8); ( ( wait %1; echo w:$? ) )", "w:8\n"),
		("f() { (exit 4) }; f; ( wait %1; echo w:$? )", "w:4\n"),
		("( (exit 6) & wait %2; wait %1; echo w:$? )", "w:6\n"),
		("(exit 7); x=$(exit 9); ( wait %1; echo w:$? )", "w:7\n"),
		("false; ( wait %1; echo w:$? ); :; ( wait %1; echo v:$? )", "w:0\nv:0\n"),
	] {
		let (out, err, _) = zsh(script);
		assert_eq!((out.as_str(), err.as_str()), (want, ""), "{script}");
	}
	for (cmd, want) in [(":", "w:7\n"), ("nonexistent_q", "w:1\n"), ("(:)", "w:1\n"), ("", "w:1\n")]
	{
		let (out, err, _) =
			zsh(&format!("(exit 7); {cmd} > /nonexistent/d/x; ( wait %1; echo w:$? )"));
		let bad = "zsh:1: no such file or directory: /nonexistent/d/x\n";
		assert_eq!((out.as_str(), err.as_str()), (want, bad), "{cmd}");
	}
	// Control: `wait` for a job of the table, and a bare `wait` in a fork.
	let (out, err, _) = zsh("(exit 6) & wait %1; echo w:$?; ( (exit 5); wait; echo v:$? )");
	assert_eq!((out.as_str(), err.as_str()), ("w:6\nv:0\n", ""));
}

/// The job of a pipeline's forked stages ends with its last process's
/// status (`update_job`): a program or `( … )` that is the last stage is
/// that process (`execcmd`'s `addproc`); a job the last stage runs in a
/// `{ }` is a job of its own. `wait` on a fork's own slot returns that
/// status.
#[test]
fn a_pipelines_job_ends_with_its_last_forked_process() {
	for (script, want) in [
		("(exit 3) | (exit 4); ( wait %1; echo w:$? )", "w:4\n"),
		("(exit 3) | { : }; ( wait %1; echo w:$? )", "w:3\n"),
		("(exit 3) | { (exit 5) }; ( wait %1; echo w:$? )", "w:5\n"),
		("(exit 2) | (exit 3) | nonexistent_q 2>/dev/null; ( wait %1; echo w:$? )", "w:127\n"),
		("(exit 3) | { wait %1 }; ( wait %1; echo w:$? )", "w:3\n"),
	] {
		let (out, err, _) = zsh(script);
		assert_eq!((out.as_str(), err.as_str()), (want, ""), "{script}");
	}
	// Control: the pipelines' own statuses.
	let (out, err, _) =
		zsh("(exit 3) | (exit 4); echo p:$?; (exit 3) | { : }; echo p:$? $pipestatus");
	assert_eq!((out.as_str(), err.as_str()), ("p:4\np:0 3 0\n", ""));
}

/// zsh sets `lastval2` as it reaps a job's last process. A first stage that
/// ends last ends the pipeline's job after the jobs its last stage ran (in
/// a `{ }`, a function), but a program or `( … )` that is the last stage
/// is that job's last process: the job takes its status whenever it ends.
/// A background job ends the same way: a fork started before it ended
/// keeps the status it had.
#[test]
fn the_last_jobs_status_follows_the_order_the_processes_are_reaped() {
	let slow = format!("{{ {BUSY}; exit 3 }}");
	for (script, want) in [
		(format!("{slow} | {{ (exit 5) }}"), "w:3\n"),
		(format!("f() {{ (exit 5) }}; {slow} | f"), "w:3\n"),
		(format!("{slow} | {{ nonexistent_q 2>/dev/null }}"), "w:3\n"),
		(format!("{slow} | {{ (exit 5); {BUSY}; {BUSY} }}"), "w:3\n"),
		(format!("{slow} | nonexistent_q 2>/dev/null"), "w:127\n"),
		(format!("{slow} | (exit 4)"), "w:4\n"),
		(format!("(exit 3) | {{ {BUSY}; (exit 5) }}"), "w:5\n"),
		(format!("{slow} & (exit 5); wait %1"), "w:3\n"),
	] {
		let script = format!("{script}; ( wait %1; echo w:$? )");
		let (out, err, _) = zsh(&script);
		assert_eq!((out.as_str(), err.as_str()), (want, ""), "{script}");
	}
	let (out, err, _) = zsh(&format!("{slow} & (exit 5); ( wait %1; echo w:$? ); wait"));
	assert_eq!((out.as_str(), err.as_str()), ("w:5\n", ""));
	// Control: the pipelines' own statuses.
	let (out, err, _) = zsh(&format!(
		"{slow} | {{ (exit 5) }}; echo p:$? $pipestatus; {slow} | (exit 4); echo p:$? $pipestatus"
	));
	assert_eq!((out.as_str(), err.as_str()), ("p:5 3 5\np:4 3 4\n", ""));
}

/// A fork of a shell without job control starts from an empty job table
/// (`clearjobtab`): a `jobs` stage or command substitution lists none of
/// the shell's jobs (the job of `a && b &` too), and a `jobs` stage in the
/// last stage of a pipeline not that pipeline's job.
#[test]
fn a_fork_without_job_control_lists_no_jobs() {
	for src in [
		format!("{LOOP} & jobs | {COPY}; jobs; kill -9 %1"),
		format!("x=1 && {LOOP} & jobs -l | {COPY}; jobs; kill -9 %1"),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out, err.as_str()), (line(1, '+'), ""), "{src}");
	}
	let (out, err, _) = zsh(&format!("{LOOP} & x=$(jobs); print -r -- \"$x\"; jobs; kill -9 %1"));
	assert_eq!(out, format!("\n{}", line(1, '+')));
	assert_eq!(err, "");
	// The job waits for the file the shell makes after the substitution.
	let (out, err, status) = sourcing(
		"",
		"F=/tmp/jsf; { while [ ! -e \"$F\" ]; do :; done; echo bg; } & print -r -- \"[$(jobs \
		 -p)]\"; : > \"$F\"; wait",
	);
	assert_eq!((out.as_str(), err.as_str(), status), ("[]\nbg\n", "", 0));
	// Control: the last stage itself lists the pipeline's job.
	let (out, err, _) =
		zsh(&format!("{WRITER} | {{ jobs -l | {COPY}; jobs -p | {COPY}; jobs -r; }}"));
	assert_eq!(out, jline(1, ' ', "running", WRITER_TEXT));
	assert_eq!(err, "");
}

/// `jobs`' lines for a background job `[1]` whose processes all run
/// `texts`, one line each.
fn running_procs(texts: &[&str]) -> String {
	let mut out = String::new();
	for (i, text) in texts.iter().enumerate() {
		out.push_str(if i == 0 { "[1]  + " } else { "       " });
		out.push_str("running    ");
		out.push_str(text);
		out.push_str(if i + 1 < texts.len() { " | \n" } else { "\n" });
	}
	out
}

/// A background pipeline's job has a process per stage (zsh `addproc`):
/// `jobs` prints a line per process, those in the same state on one line
/// while they fit in `$COLUMNS` (0 here), and `jobstates` the pid and
/// state of each.
#[test]
fn a_background_pipelines_job_has_a_process_per_stage() {
	let two = running_procs(&[LOOP_TEXT, LOOP_TEXT]);
	let (out, err, _) = zsh(&format!("{LOOP} | {LOOP} & jobs; kill -9 %1; wait"));
	assert_eq!(out, two);
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!("{LOOP} | {LOOP} & jobs %1; jobs -r; jobs -s; print s; kill -9 %1; wait"));
	assert_eq!(out, format!("{two}{two}s\n"));
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!("{LOOP} | {LOOP} | {LOOP} & jobs; kill -9 %1; wait"));
	assert_eq!(out, running_procs(&[LOOP_TEXT, LOOP_TEXT, LOOP_TEXT]));
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!("{LOOP} |& {LOOP} & jobs; kill -9 %1; wait"));
	assert_eq!(out, running_procs(&[&format!("{LOOP_TEXT} 2>&1"), LOOP_TEXT]));
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!("{LOOP} | {LOOP} & print ${{jobstates[1]//<->/N}}; kill -9 %1; wait"));
	assert_eq!(out, "running:+:N=running:N=running\n");
	assert_eq!(err, "");
	// Control: with room in `$COLUMNS` the running stages share a line.
	let (out, err, _) = zsh(&format!("COLUMNS=200; {LOOP} | {LOOP} & jobs; kill -9 %1; wait"));
	assert_eq!(out, format!("[1]  + running    {LOOP_TEXT} | {LOOP_TEXT}\n"));
	assert_eq!(err, "");
}

/// `jobs -l` shows the pid of each process of a background pipeline, and
/// `jobs -p` the first one's (`gleader`); `$!` is the last one's.
#[test]
fn jobs_l_and_p_show_the_pids_of_a_background_pipelines_processes() {
	let (out, err, _) =
		zsh(&format!("{LOOP} | {LOOP} & print $!; jobs -l; jobs -p; kill -9 %1; wait"));
	assert_eq!(err, "");
	let lines: Vec<&str> = out.lines().collect();
	assert_eq!(lines.len(), 5, "{out}");
	let word = |line: &str, skip: &str| {
		line
			.strip_prefix(skip)
			.and_then(|rest| rest.split(' ').next())
			.map(String::from)
	};
	let (Some(first), Some(last)) = (word(lines[1], "[1]  + "), word(lines[2], "       ")) else {
		panic!("no pids in {out}");
	};
	assert_ne!(first, last);
	let pad = " ".repeat(first.len() + 1);
	assert_eq!(
		out,
		format!(
			"{last}\n[1]  + {first} running    {LOOP_TEXT} | \n       {last} running    \
			 {LOOP_TEXT}\n[1]  + {first} running    {LOOP_TEXT} | \n       {pad}running    \
			 {LOOP_TEXT}\n"
		)
	);
}

/// Each process of a background pipeline shows how it ended while the
/// others run; once all ended the job is gone (reaped without job
/// control).
#[test]
fn a_stage_of_a_background_pipeline_that_ends_first_shows_its_end() {
	let (out, err, _) = zsh(&format!(": x | {LOOP} & {BUSY}; jobs; kill -9 %1; wait"));
	assert_eq!(out, format!("[1]  + done       : x | \n       running    {LOOP_TEXT}\n"));
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!("(exit 3) | {LOOP} & {BUSY}; jobs; kill -9 %1; wait"));
	assert_eq!(out, format!("[1]  + exit 3     ( exit 3; ) | \n       running    {LOOP_TEXT}\n"));
	assert_eq!(err, "");
	let (out, err, _) =
		zsh(&format!(": x | {LOOP} & {BUSY}; print ${{jobstates[1]//<->/N}}; kill -9 %1; wait"));
	assert_eq!(out, "running:+:N=done:N=running\n");
	assert_eq!(err, "");
	// Control: once every process ended the job is gone.
	let (out, err, _) = zsh(&format!(": x | : y & {BUSY}; jobs; print $#jobstates"));
	assert_eq!(out, "0\n");
	assert_eq!(err, "");
}

/// The last process of a background pipeline shows its end while the
/// stages before it run.
#[test]
fn the_last_stage_of_a_background_pipeline_shows_its_end_first() {
	let (out, err, _) = zsh(&format!("{LOOP} | : x & {BUSY}; jobs; kill -9 %1; wait"));
	assert_eq!(out, format!("[1]  + running    {LOOP_TEXT} | \n       done       : x\n"));
	assert_eq!(err, "");
	let (out, err, _) = zsh(&format!(
		"{LOOP} | (exit 3) & {BUSY}; print ${{jobstates[1]//<->=/N=}}; kill -9 %1; wait"
	));
	assert_eq!(out, "running:+:N=running:N=exit 768\n");
	assert_eq!(err, "");
	// Control: once every process ended the job is gone.
	let (out, err, _) =
		zsh(&format!("{LOOP} | : x & {BUSY}; kill -9 %1; {BUSY}; jobs; print $#jobstates"));
	assert_eq!(out, "0\n");
	assert_eq!(err, "");
}

/// A signal `kill` sends to a background pipeline's job reaches each of
/// its processes: a stop shows on each line.
#[test]
fn kill_reaches_every_process_of_a_background_pipeline() {
	let (out, err, _) =
		zsh(&format!("{LOOP} | {LOOP} & kill -STOP %1; {BUSY}; jobs; kill -9 %1; wait"));
	assert_eq!(
		out,
		format!(
			"[1]  + suspended (signal)  {LOOP_TEXT} | \n       suspended (signal)  {LOOP_TEXT}\n"
		)
	);
	assert_eq!(err, "");
	// Control: `kill -9 %1` ends the whole job, which `wait` reaps.
	let (out, err, _) = zsh(&format!("{LOOP} | {LOOP} & kill -9 %1; wait; print done $?; jobs"));
	assert_eq!(out, "done 0\n");
	assert_eq!(err, "");
}

/// zsh runs every pipeline of a background list (`a && b &`) in the shell
/// and only the last in the background (`execlist` runs the others with
/// `Z_SYNC`): that pipeline alone is the job.
#[test]
fn only_the_last_pipeline_of_a_background_list_is_a_job() {
	for (src, want) in [
		("v=1; : $((v=2)) && : $((v=3)) && : $((v=4)) & print $v; wait", "3\n"),
		("v=1; : $((v=2)) || : $((v=3)) & print $v $#jobstates; wait", "2 0\n"),
		("false && : x & print $? $#jobstates", "1 0\n"),
		("v=1; ! : $((v=2)) && : & print $v $? $#jobstates; wait", "2 1 0\n"),
		("v=1; : $((v=2)) && : &| print $v $#jobstates", "2 0\n"),
		("f() { : $((v=2)) && : & }; v=1; f; print $v; wait", "2\n"),
		("x=$(v=1; : $((v=2)) && : & print $v); print $x", "2\n"),
	] {
		let (out, err, _) = zsh(src);
		assert_eq!((out.as_str(), err.as_str()), (want, ""), "{src}");
	}
	for (src, want) in [
		(format!(": && {LOOP} & jobs; kill -9 %1; wait"), line(1, '+')),
		(
			format!("false || {LOOP} & print -r -- $jobtexts; kill -9 %1; wait"),
			format!("{LOOP_TEXT}\n"),
		),
		(
			format!(": && {LOOP} & {LOOP} & jobs; kill -9 %1 %2; wait"),
			format!("{}{}", line(1, '-'), line(2, '+')),
		),
		(
			format!("{LOOP} & p=$!; false && : & [[ $! == $p ]] && print same; kill -9 %1; wait"),
			String::from("same\n"),
		),
		(
			format!("{WRITER} | {{ false || {LOOP} & jobs; kill -9 %+; }}; wait"),
			format!("{}{}", jline(1, '-', "running", WRITER_TEXT), line(2, '+')),
		),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out.as_str(), err.as_str()), (want.as_str(), ""), "{src}");
	}
	// Control: a background brace group, or a lone pipeline, runs all of
	// it in the fork.
	for src in
		["v=1; { : $((v=2)) && : $((v=3)); } & wait; print $v", "v=1; : $((v=2)) & wait; print $v"]
	{
		let (out, err, _) = zsh(src);
		assert_eq!((out.as_str(), err.as_str()), ("1\n", ""), "{src}");
	}
}

/// Control: bash forks the whole list of `a && b &` (bash 5.3.0).
#[test]
fn bash_runs_a_whole_background_list_in_the_fork() {
	let (out, err, _) = super::run("v=1; : $((v=2)) && : $((v=3)) & wait; echo $v");
	assert_eq!((out.as_str(), err.as_str()), ("1\n", ""));
	let (out, err, _) = super::run("false && : x & echo $?; wait");
	assert_eq!((out.as_str(), err.as_str()), ("0\n", ""));
}

/// `TIMEFMT` that reports only the text of each process.
const TIMED: &str = "TIMEFMT='[%J]'";

/// Control for the `time` rows: a command not found is a process zsh
/// forks, which `time` reports.
fn time_control() {
	let (out, err, _) = zsh(&format!("{TIMED}; time nonexistent_q; print x$?"));
	let want = "zsh:1: command not found: nonexistent_q\n[nonexistent_q]\n";
	assert_eq!((out.as_str(), err.as_str()), ("x127\n", want));
}

/// zsh's `time` reports each process of the job it times (`dumptime`): a
/// line for each stage the shell forks, and one for the last stage the
/// shell runs itself only where zsh forks for it (a `( … )`, a command
/// that is no builtin or function), with zsh's text of each process.
#[test]
fn time_reports_each_process_of_a_timed_pipeline() {
	let missing = "[nonexistent_q 2> /dev/null]\n";
	for (src, want) in [
		(": | : | :", String::from("[:]\n[:]\n")),
		("(:) | (:) 2>/dev/null", String::from("[( :; )]\n[( :; ) 2> /dev/null]\n")),
		(": |& :", String::from("[: 2>&1]\n")),
		("f | :", String::from("[f]\n")),
		(": | nonexistent_q 2>/dev/null", format!("[:]\n{missing}")),
		(": | { nonexistent_q 2>/dev/null }", String::from("[:]\n")),
		("nonexistent_q 2>/dev/null | nonexistent_q 2>/dev/null & wait", missing.repeat(2)),
		(": | : & wait", String::from("[:]\n")),
	] {
		let src = format!("{TIMED}; f() {{ : }}; time {src}; print x");
		let (out, err, _) = zsh(&src);
		assert_eq!((out.as_str(), err.as_str()), ("x\n", want.as_str()), "{src}");
	}
	time_control();
}

/// A job that has no process reports no times: zsh runs a builtin, `{ …
/// }`, a function or another compound command in the shell, and the
/// forks inside one (`(:)` in `f`, `$(:)`) are jobs of their own; `time :
/// &` times `:` in the fork.
#[test]
fn time_reports_nothing_for_a_job_without_a_process() {
	let (out, err, _) = zsh(&format!(
		"{TIMED}; time false; print x$?; time true; print y$?; time :; print z$?; time {{ : }}; f() \
		 {{ (:) }}; time f; time print hi; time {{ print a }}; time if :; then :; fi; time builtin \
		 echo hi; time echo $(:); time : & wait; print x"
	));
	assert_eq!((out.as_str(), err.as_str()), ("x1\ny0\nz0\nhi\na\nhi\n\nx\n", ""));
	// zsh's own report format: a `!` before an assignment or a condition,
	// and `nocorrect` before an assignment, run in the shell too.
	for (src, want) in [
		("time ! x=1; echo $? ${x-unset}", "1 1\n"),
		("time ! [[ -z x ]]; echo end $?", "end 0\n"),
		("time nocorrect x=1 2>/dev/null; echo end $? ${x-unset}", "end 0 1\n"),
	] {
		let (out, err, st) = zsh(src);
		assert_eq!((out.as_str(), err.as_str(), st), (want, "", 0), "{src}");
	}
	time_control();
}

/// A timed `( … )` is a process, named by zsh's text of it (`!` is no part
/// of it), in the background too; a command whose redirection fails is one
/// as well: zsh forks for it first (for `$NULLCMD` too, with no words).
#[test]
fn time_reports_a_subshell_and_a_command_whose_redirection_fails() {
	let (out, err, _) = zsh(&format!(
		"{TIMED}; time ! (:); print x$?; time (exit 3); print y$?; time (:) & wait; print z"
	));
	let want = "[( :; )]\n[( exit 3; )]\n[( :; )]\n";
	assert_eq!((out.as_str(), err.as_str()), ("x1\ny3\nz\n", want));
	let bad = "zsh:1: no such file or directory: /nonexistent/d/x\n";
	let (out, err, _) = zsh(&format!("{TIMED}; time nonexistent_q >/nonexistent/d/x; print x$?"));
	let want = format!("{bad}[nonexistent_q > /nonexistent/d/x]\n");
	assert_eq!((out.as_str(), err.as_str()), ("x1\n", want.as_str()));
	let (out, err, _) = zsh(&format!(
		"{TIMED}; time > /nonexistent/d/x; print x$?; time < /nonexistent/d/x; print y$?"
	));
	let want = format!("{bad}[ > /nonexistent/d/x]\n{bad}[ < /nonexistent/d/x]\n");
	assert_eq!((out.as_str(), err.as_str()), ("x1\ny1\n", want.as_str()));
	time_control();
}

/// Inside a function (a trap's too, and a fork of one) the process the
/// shell forks last itself has no text (`execcmd_exec` takes it only
/// without `sfcontext`); a stage forked ahead keeps its text, and a trap's
/// string or `eval` is no function.
#[test]
fn a_timed_process_the_shell_forks_itself_has_no_text_in_a_function() {
	for (src, want) in [
		(
			"f() { time : | nonexistent_q 2>/dev/null; time (:); time (:) | (:); ( time (:) ) }; f",
			"[:]\n[]\n[]\n[( :; )]\n[]\n[]\n",
		),
		("TRAPUSR1() { time (:) }; kill -USR1 $$; () { time (:) }", "[]\n[]\n"),
		("f() { time nonexistent_q 2>/dev/null & wait }; f", "[]\n"),
		("trap 'time (:)' USR1; kill -USR1 $$; eval 'time (:)'", "[( :; )]\n[( :; )]\n"),
	] {
		let src = format!("{TIMED}; {src}; print x");
		let (out, err, _) = zsh(&src);
		assert_eq!((out.as_str(), err.as_str()), ("x\n", want), "{src}");
	}
	time_control();
}

/// A bare `disown` in a fork takes its current job, the fork's own slot 1
/// (`getjob` of `curjob`): `%1` names no job after it.
#[test]
fn a_bare_disown_in_a_fork_takes_its_own_slot() {
	let (out, err, _) =
		zsh(&format!("{LOOP} & ( disown; echo d:$?; wait %1; echo w:$? ); kill -9 %1"));
	assert_eq!((out.as_str(), err.as_str()), ("d:0\nw:127\n", "zsh:wait:1: %1: no such job\n"));
	// Control: `bg` in a fork, which has no job control.
	let (out, err, _) = zsh("( bg; echo b:$? )");
	assert_eq!((out.as_str(), err.as_str()), ("b:1\n", "zsh:bg:1: no job control in this shell.\n"));
}

/// `wait` with job operands (`bin_fg`): it waits for each in turn, each
/// then gone, and stops at the first that names no job, with status 127.
/// It returns `lastval2`, the status of the last job that ended: for the
/// job of a running pipeline, the status of that job's last process (with
/// `pipefail` too), or of a job that ended after it.
#[test]
fn wait_for_a_job_returns_the_last_jobs_status_and_127_for_a_bad_one() {
	let (out, err, _) = zsh("(exit 7) | { wait %1 %9; echo a:$?; }");
	assert_eq!((out.as_str(), err.as_str()), ("a:127\n", "zsh:wait:1: %9: no such job\n"));
	for (src, want) in [
		(format!("(exit 7) | {{ {BUSY}; (exit 9); wait %1; echo w:$?; }}"), "w:9\n"),
		(
			format!("setopt pipefail; (exit 7) | (exit 0) | {{ {BUSY}; wait %1; echo w:$?; }}"),
			"w:0\n",
		),
		(String::from("setopt pipefail; (exit 9) | (exit 0) & wait %1; echo w:$?"), "w:0\n"),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out.as_str(), err.as_str()), (want, ""), "{src}");
	}
	// Control: a job named twice is gone the second time, and the
	// pipeline's own status.
	let (out, err, _) = zsh("(exit 7) | { wait %1 %1; echo a:$?; }");
	assert_eq!((out.as_str(), err.as_str()), ("a:127\n", "zsh:wait:1: %1: no such job\n"));
	let (out, err, _) =
		zsh(&format!("setopt pipefail; (exit 7) | (exit 0) | {{ {BUSY}; }}; echo p:$?:$pipestatus"));
	assert_eq!((out.as_str(), err.as_str()), ("p:7:7 0 0\n", ""));
}

/// `wait` makes a job current first (`setcurjob`): after `disown %+` the
/// running pipeline's job is `%+`, which it waits for and deletes, and the
/// pipeline counts its processes' statuses no more.
#[test]
fn wait_for_the_current_job_takes_the_pipelines_job_after_disown() {
	let (out, err, _) =
		zsh(&format!("(exit 7) | {{ {BUSY} & disown %+; wait %+; echo w:$?; }}; echo p:$pipestatus"));
	assert_eq!((out.as_str(), err.as_str()), ("w:7\np:0\n", ""));
	// Control: without the `wait`.
	let (out, err, _) = zsh(&format!("(exit 7) | {{ {BUSY} & disown %+; }}; echo p:$pipestatus"));
	assert_eq!((out.as_str(), err.as_str()), ("p:7 0\n", ""));
}

/// A job that ends sets `lastval2` as zsh reaps it: a coprocess, and a
/// `pipefail` background pipeline, whose job ends with its last process's
/// status.
#[test]
fn a_coprocess_or_background_pipeline_sets_the_last_jobs_status() {
	for (src, want) in [
		(
			format!("(exit 8); coproc {{ {BUSY}; exit 5 }}; {BUSY}; {BUSY}; ( wait %1; echo v:$? )"),
			"v:5\n",
		),
		(
			String::from("setopt pipefail; (exit 9) | (exit 0) & wait; ( wait %1; echo v:$? )"),
			"v:0\n",
		),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out.as_str(), err.as_str()), (want, ""), "{src}");
	}
	// Control: `wait` for a job of the table.
	let (out, err, _) = zsh("(exit 6) & wait %1; echo w:$?");
	assert_eq!((out.as_str(), err.as_str()), ("w:6\n", ""));
}

/// zsh waits for its children with `WUNTRACED`, in a fork too: a job whose
/// processes all stopped or ended is suspended, and it sets `lastval2` to
/// 128 + the signal that stopped its last process.
#[test]
fn a_job_whose_processes_stopped_is_suspended_and_sets_the_last_jobs_status() {
	let stop = crate::bash::signal::Signal::Stop.exit_status(crate::bash::Platform::current());
	let stopped = format!("v:{stop}\n");
	for src in [
		format!(
			"(exit 8); {LOOP} & kill -STOP %1; {BUSY}; {BUSY}; ( wait %1; echo v:$? ); kill -9 %1"
		),
		format!(
			"(exit 8); {{ {BUSY}; exit 3 }} | {LOOP} & kill -STOP $!; {BUSY}; {BUSY}; {BUSY}; ( wait \
			 %1; echo v:$? ); kill -9 %1"
		),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out.as_str(), err.as_str()), (stopped.as_str(), ""), "{src}");
	}
	let (out, err, _) =
		zsh(&format!("( {LOOP} & kill -STOP $!; {BUSY}; {BUSY}; jobs -s; kill -9 $! )"));
	assert_eq!((out, err.as_str()), (format!("[2]  + suspended (signal)  {LOOP_TEXT}\n"), ""));
	let (out, err, _) = zsh(&format!(
		"{{ {BUSY} }} | {LOOP} & kill -STOP $!; {BUSY}; {BUSY}; {BUSY}; print \
		 ${{${{(v)jobstates}}%%:*}}; kill -9 %1"
	));
	assert_eq!((out.as_str(), err.as_str()), ("suspended\n", ""));
	// Control: a job of the shell itself that stops.
	let (out, err, _) = zsh(&format!("{LOOP} & kill -STOP %1; {BUSY}; jobs -s; kill -9 %1"));
	assert_eq!((out, err.as_str()), (format!("[1]  + suspended (signal)  {LOOP_TEXT}\n"), ""));
}

/// `jobs` deletes the running pipeline's job once it lists it done, and
/// the pipeline then counts only its last stage's status (`deletejob`
/// empties the job's processes).
#[test]
fn the_pipeline_counts_no_status_of_the_job_jobs_deleted() {
	let (out, err, _) =
		zsh(&format!("setopt pipefail; (exit 5) | {{ {BUSY}; jobs; }}; echo p:$?:$pipestatus"));
	assert_eq!(
		(out, err.as_str()),
		(format!("{}p:0:0\n", jline(1, ' ', "exit 5", "( exit 5; )")), "")
	);
	// Control: without the `jobs`.
	let (out, err, _) =
		zsh(&format!("setopt pipefail; (exit 5) | {{ {BUSY}; }}; echo p:$?:$pipestatus"));
	assert_eq!((out.as_str(), err.as_str()), ("p:5:5 0\n", ""));
}

/// zsh runs the `CHLD` trap as the running pipeline's job ends while the
/// shell runs a command of its last stage (a job other than `thisjob`),
/// not when that stage is one builtin or program.
#[test]
fn the_chld_trap_runs_as_the_pipelines_job_ends() {
	let (out, err, _) = zsh(&format!(
		"trap 'echo H:$#jobstates' CHLD; (exit 5) | {{ {BUSY}; {BUSY}; jobs; }}; ( wait %1; echo \
		 v:$? )"
	));
	let want = format!("H:1\n{}v:5\n", jline(1, ' ', "exit 5", "( exit 5; )"));
	assert_eq!((out, err.as_str()), (want, ""));
	// It runs before the stage's next command.
	let (out, err, _) =
		zsh(&format!("trap 'echo H' CHLD; (exit 5) | {{ {BUSY}; echo b; }}; echo e"));
	assert_eq!((out.as_str(), err.as_str()), ("H\nb\ne\n", ""));
	// Control: the last stage a builtin, or a program.
	for src in [
		"trap 'echo H' CHLD; (exit 5) | read x; echo e",
		"trap 'echo H' CHLD; (exit 5) | nonexistent_q 2>/dev/null; echo e",
	] {
		let (out, err, _) = zsh(src);
		assert_eq!((out.as_str(), err.as_str()), ("e\n", ""), "{src}");
	}
}

/// A coprocess's job is the pipeline after `coproc`, a flag of its sublist;
/// `time coproc` holds its slot while it starts that job, which it times:
/// the report comes as the job ends.
#[test]
fn a_coprocess_job_is_its_pipeline_and_time_reports_it() {
	for (src, text) in [
		(format!("coproc {LOOP}; jobs; kill -9 %1"), String::from(LOOP_TEXT)),
		(format!("coproc {{ {LOOP} }}; jobs; kill -9 %1"), format!("{{ {LOOP_TEXT}; }}")),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out, err.as_str()), (jline(1, '+', "running", &text), ""), "{src}");
	}
	let (out, err, _) =
		zsh(&format!("{TIMED}; time coproc {LOOP}; jobs; kill -9 %+; wait; print end"));
	let want = format!("{}end\n", jline(2, '+', "running", LOOP_TEXT));
	assert_eq!((out, err), (want, format!("[{LOOP_TEXT}]\n")));
	time_control();
}

/// zsh's text of a job is its pipeline's: the `!` of its sublist is no
/// part of it, but `time !` keeps the `!` the timed sublist holds, and `!
/// time` is the `!` of that timed pipeline (in a function's text too).
#[test]
fn a_jobs_text_is_its_pipelines_without_the_bang() {
	for (src, text) in [
		(format!("! {LOOP} & jobs; kill -9 %1"), String::from(LOOP_TEXT)),
		(format!(": && ! {LOOP} & jobs; kill -9 %1"), String::from(LOOP_TEXT)),
		(format!("time ! {LOOP} & jobs; kill -9 %1"), format!("time ! {LOOP_TEXT}")),
		(format!("! time {LOOP} & jobs; kill -9 %1"), format!("time {LOOP_TEXT}")),
	] {
		let (out, err, _) = zsh(&src);
		assert_eq!((out, err.as_str()), (jline(1, '+', "running", &text), ""), "{src}");
	}
	let (out, err, _) = zsh("f() { time ! /bin/true; ! time /bin/true; a | time b; }; functions f");
	let want = "f () {\n\ttime ! /bin/true\n\t! time /bin/true\n\ta | time b\n}\n";
	assert_eq!((out.as_str(), err.as_str()), (want, ""));
	// Control: a job without a `!`.
	let (out, err, _) = zsh(&format!("{LOOP} & jobs; kill -9 %1"));
	assert_eq!((out, err.as_str()), (line(1, '+'), ""));
}

/// zsh `getjobtext` fills a buffer of 80 bytes: a string that does not fit
/// is dropped whole (`taddstr`: a word, an arithmetic expression, a name
/// with its subscript, `-f `), a character overwrites the last byte
/// (`taddchr`), and a list of words takes back its last space
/// (`taddlist`).
#[test]
fn a_long_jobs_text_keeps_what_zsh_fits_in_its_buffer() {
	let pad = |n: usize| format!("{{ {LOOP}; : {}; ", "x".repeat(n));
	let text = |n: usize| format!("{{ {LOOP_TEXT}; : {}; ", "x".repeat(n));
	let mut rows: Vec<(String, String)> = [
		(29, "for i j in 1 2; do :; done; }", "for i j in 1 2; do; }"),
		(44, "for i j in 1 2; do :; done; }", "for i}"),
		(44, "for i j; do (( 1 )); done; }", "for i}"),
		(27, "for (( i = 0; i < 3; i++ )) do :; done; }", "for ((i = 0; i < 3; ; }"),
		(40, "(( n++ < 20000 )); }", "(()); }"),
		(37, ": aa bb cc dd; }", ": aa bb cc d}"),
		(41, ": a\"b\"c$x; }", ": a\"b\"c$}"),
		(46, "a[12]=v; }", "=v }"),
		(41, "a=(x y z); }", "a=(x y z}"),
		(48, ": 3>/dev/null; }", ":}"),
		(45, "[[ -f a$b ]]; }", "[[ ; "),
		(29, "cat <<E\nhello it's\nE\n}", "cat <<<'hello it'\\''}"),
	]
	.into_iter()
	.map(|(n, src, want)| (format!("{}{src}", pad(n)), format!("{}{want}", text(n))))
	.collect();
	rows.push((
		format!("{}[[ aa = bb ]]; }}", pad(52)),
		format!("{{ {LOOP_TEXT}; : {} ", "x".repeat(51)),
	));
	rows.push((
		format!("{{ {LOOP}; {BUSY}; {BUSY}; exit 4; }}"),
		format!("{{ {LOOP_TEXT}; n=0 ; while (( n++ < 20000 )); do; :; done; n=0 ; (()}}"),
	));
	// Control: a text that fits.
	rows.push((
		format!("{}for i j in 1 2; do :; done; }}", pad(13)),
		format!("{}for i j in 1 2; do; :; done; }}", text(13)),
	));
	let mut wrong = Vec::new();
	for (src, want) in rows {
		let (out, err, _) = zsh(&format!("{src} & print -r -- $jobtexts[1]; kill -9 %1"));
		if (out.as_str(), err.as_str()) != (format!("{want}\n").as_str(), "") {
			wrong.push(format!("{src:?}: got {out:?} {err:?}, want {want:?}"));
		}
	}
	assert!(wrong.is_empty(), "{} of the rows differ:\n{}", wrong.len(), wrong.join("\n"));
}

/// A background job that ended is deleted as zsh reaps it (`notify` is on),
/// so the next job takes its slot again.
#[test]
fn the_next_job_takes_the_slot_of_a_job_reaped_before() {
	let reaped = "(exit 2) & q=$!; while kill -0 $q 2>/dev/null; do :; done; ";
	let (out, err, _) = zsh(&format!("{reaped}{{ {LOOP}; }} & jobs; kill -9 %1"));
	let want = jline(1, '+', "running", &format!("{{ {LOOP_TEXT}; }}"));
	assert_eq!((out, err.as_str()), (want, ""));
	let (out, err, _) = zsh(&format!("{reaped}{{ {BUSY}; exit 7; }} & wait %1; echo w:$?"));
	assert_eq!((out.as_str(), err.as_str()), ("w:7\n", ""));
	// Control: the reaped job is gone from the table.
	let (out, err, _) = zsh(&format!("{reaped}jobs; echo x:$jobstates"));
	assert_eq!((out.as_str(), err.as_str()), ("x:\n", ""));
}

/// zsh runs assignments alone as a simple sublist (`execsimple`), which
/// leaves `$pipestatus` as it was; a sublist its parser marks complex (a
/// word, a redirection, an array or process substitution, `nocorrect`,
/// `!`, `time`, an anonymous function's argument, or a complex list in a
/// compound) is a job, and one without a process sets it to `$?`
/// (`waitjobs`).
#[test]
fn assignments_alone_leave_pipestatus_and_a_complex_sublist_sets_it() {
	for (cmd, want) in [
		("x=1", "0:1,0"),
		("x=1 y=2", "0:1,0"),
		("x=$(exit 3)", "3:1,0"),
		("x+=1", "0:1,0"),
		("a[2]=x", "0:1,0"),
		("x=\"<(:)\"", "0:1,0"),
		("pipestatus=7", "0:7"),
		("{ x=1 }", "0:1,0"),
		("if [[ -n x ]]; then x=1; fi", "0:1,0"),
		("for i in 1 2; do x=$i; done", "0:1,0"),
		("case a in b) x=1;; esac", "0:1,0"),
		("x=1 && y=2", "0:1,0"),
		("[[ -z x ]] || y=2", "0:1,0"),
		("() { x=1 }", "0:1,0"),
		("{ x=1 } always { y=1 }", "0:1,0"),
		("for ((i = 0; i < 1; i++)) x=1", "0:1,0"),
		("x=(a b)", "0:0"),
		("x=a<(:)", "0:0"),
		("nocorrect x=1", "0:0"),
		("x=1 >/dev/null", "0:0"),
		("! x=1", "1:0"),
		("{ false | true }", "0:0"),
		("if false | false; then x=1; fi", "0:0"),
		("for i in; do :; done", "0:0"),
		("while [[ -z x ]]; do :; done", "0:0"),
		("case a in b) :;; esac", "0:0"),
		("repeat 0 :", "0:0"),
		("[[ -n x ]] 2>/dev/null", "0:0"),
		("! [[ -n x ]]", "1:0"),
		("f() { x=1 } >/dev/null", "0:0"),
		("() { x=1 } a", "0:0"),
		("{ x=1 } always { : }", "0:0"),
	] {
		let (out, err, _) = zsh(&format!("false | true; {cmd}; echo $?:${{(j:,:)pipestatus}}"));
		assert_eq!((out, err.as_str()), (format!("{want}\n"), ""), "{cmd}");
	}
	for cmd in ["{ x=1 }", "[[ -n x ]]", "(:)"] {
		let (out, err, _) =
			zsh(&format!("false | true; {cmd} >/nonexistent/d/x; echo $?:${{(j:,:)pipestatus}}"));
		let want = ("1:1\n", "zsh:1: no such file or directory: /nonexistent/d/x\n");
		assert_eq!((out.as_str(), err.as_str()), want, "{cmd}");
	}
	let (out, err, _) = zsh("f() { false | true; x=1; echo $?:${(j:,:)pipestatus}; }; f");
	assert_eq!((out.as_str(), err.as_str()), ("0:1,0\n", ""));
	let (out, err, _) = zsh("trap 'echo T:${(j:,:)pipestatus}' EXIT; false | true; x=1");
	assert_eq!((out.as_str(), err.as_str()), ("T:1,0\n", ""));
	// Controls: a command sets it; `[[ ]]`, `(( ))` and a definition do
	// not.
	for (cmd, want) in [
		(":", "0:0"),
		("typeset x=1", "0:0"),
		("[[ -n x ]]", "0:1,0"),
		("(( 1 ))", "0:1,0"),
		("g() { :; }", "0:1,0"),
	] {
		let (out, err, _) = zsh(&format!("false | true; {cmd}; echo $?:${{(j:,:)pipestatus}}"));
		assert_eq!((out, err.as_str()), (format!("{want}\n"), ""), "{cmd}");
	}
}

/// A pipeline's last stage of assignments alone runs in the shell but is
/// none of the job's processes (zsh sets no `STAT_CURSH` for it): the
/// pipeline's status and `$pipestatus` are its forked stages'.
#[test]
fn a_pipelines_last_stage_of_assignments_alone_is_none_of_its_statuses() {
	for (src, want) in [
		("false | x=1", "1:1"),
		("true | x=1", "0:0"),
		("(exit 3) | x=1", "3:3"),
		("false | true | x=1", "0:1,0"),
		("setopt pipefail; false | true | x=1", "1:1,0"),
		("false | x=(a)", "1:1"),
		("! false | x=1", "0:1"),
	] {
		let (out, err, _) = zsh(&format!("{src}; echo $?:${{(j:,:)pipestatus}}"));
		assert_eq!((out, err.as_str()), (format!("{want}\n"), ""), "{src}");
	}
	// Controls: with a redirection the stage is the shell's process; a
	// middle stage is forked; the assignment holds.
	for (src, want) in [
		("false | x=1 >/dev/null; echo $?:${(j:,:)pipestatus}", "0:1,0"),
		("false | x=1 | true; echo $?:${(j:,:)pipestatus}", "0:1,0,0"),
		("x=0; true | x=1; echo x=$x", "x=1"),
	] {
		let (out, err, _) = zsh(src);
		assert_eq!((out, err.as_str()), (format!("{want}\n"), ""), "{src}");
	}
}

/// A program that runs until a signal ends it.
struct Program {
	pid:   u32,
	ended: Option<ExitStatus>,
	waker: Option<Waker>,
}

impl ExtProc for Program {
	fn pid(&self) -> u32 {
		self.pid
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		if let Some(status) = self.ended {
			return Poll::Ready(status);
		}
		self.waker = Some(cx.waker().clone());
		Poll::Pending
	}

	fn signal(&mut self, sig: Signal) -> io::Result<()> {
		if matches!(sig, Signal::Term | Signal::Kill) {
			self.ended = Some(ExitStatus::Signaled(sig));
			if let Some(waker) = self.waker.take() {
				waker.wake();
			}
		}
		Ok(())
	}

	fn stop(&mut self) -> io::Result<()> {
		Ok(())
	}

	fn cont(&mut self) -> io::Result<()> {
		Ok(())
	}
}

/// A host whose programs run until they are killed, with OS pids from
/// 5001 in the order they start.
fn programs() -> FakeHost {
	let next = Arc::new(AtomicU32::new(5001));
	FakeHost::new().with_spawner(Box::new(move |_: SpawnSpec<'_>| {
		let pid = next.fetch_add(1, Ordering::SeqCst);
		Ok(Box::new(Program { pid, ended: None, waker: None }) as Box<dyn ExtProc>)
	}))
}

/// zsh's `jobs -l` names each process of a job by the OS pid its fork gave
/// it at once, so a later listing names the same pids: a job's program
/// has its pid before the first listing shows it.
#[test]
fn jobs_l_names_a_jobs_programs_by_their_pids_from_the_start() {
	let one = "[1]  + 5001 running    /x/prog\n";
	let (out, err, _) =
		super::zsh_on(programs(), &format!("/x/prog & jobs -l; {BUSY}; jobs -l; kill -9 %1"));
	assert_eq!((out, err.as_str()), (format!("{one}{one}"), ""));
	// Which stage starts first is the host's business: each listing names
	// the stages' two programs, the same pids both times.
	let (out, err, _) =
		super::zsh_on(programs(), &format!("/x/a | /x/b & jobs -l; {BUSY}; jobs -l; kill -9 %1"));
	assert_eq!(err, "");
	let (first, second) = out.split_at(out.len() / 2);
	assert_eq!(first, second, "{out}");
	let pids =
		|a: &str, b: &str| format!("[1]  + {a} running    /x/a | \n       {b} running    /x/b\n");
	assert!(first == pids("5001", "5002") || first == pids("5002", "5001"), "{out}");
	// Control: once `$!` was read the program has its pid.
	let (out, err, _) = super::zsh_on(programs(), "/x/prog & : $!; jobs -l; kill -9 %1");
	assert_eq!((out.as_str(), err.as_str()), (one, ""));
}
