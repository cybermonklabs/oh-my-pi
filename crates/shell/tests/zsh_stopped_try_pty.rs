//! A command of an interactive zsh's construct that stops (here a process
//! that stops itself): zsh forks the rest of the construct as the job
//! (the `list_pipe` fork, exec.c 1802-1900), and the shell goes on in its
//! own copy of the construct as after an error (`errflag |= ERRFLAG_ERROR;
//! breaks = loops`, exec.c 1850-1851). The always-lists it is in run with
//! `TRY_BLOCK_ERROR` 1 and `$?` 128 + the signal; an always-list that sets
//! `TRY_BLOCK_ERROR=0`, or an `eval`, lets the code after it run; the
//! loops end. The job is reported once the top-level pipeline that held
//! the construct has ended. The job goes on after the command that
//! stopped with `$?` 128 + the signal (the processes that stopped are the
//! shell's, not the job's: exec.c 1886-1899), continues a process of its
//! own that stops (`zwaitjob` in a subshell, jobs.c 1656-1657), and has no
//! text when the command stopped inside a function (exec.c 3396-3398).
//!
//! obash as `zsh -f -i` on a pty against the lines zsh 5.9 printed for the
//! same keys, and against the real zsh where there is one. The lines
//! compared are the ones the commands print (each starts with `@`, taken
//! off here) and the job lines (`zsh: …`, `[n] …`); the prompts and the
//! typed text are the line editor's.

#![cfg(unix)]

mod pty_support;
mod zsh_oracle;

use std::io;

use pty_support::{Pty, Spawn, TIMEOUT, ZLE_SYNC_SCRIPT, have_real_zsh};

/// An interactive `zsh -f` on a fresh pty, its line editor owning the
/// terminal and answering [`Pty::zle_sync`]: obash as `zsh`, or the real
/// one.
fn shell(real: bool) -> io::Result<Pty> {
	let spawn = if real {
		Spawn::real_zsh()
	} else {
		Spawn::zsh()
	};
	let mut pty = spawn.args(["-f", "-i"]).env("PS1", "").zle_sync().spawn()?;
	pty.wait_raw(TIMEOUT)?;
	// The marker (quoted apart in the echoed line) says the handler is set.
	pty.write(format!(". ~/{ZLE_SYNC_SCRIPT}; print -r -- SYNC''READY\r"))?;
	pty.read_until("SYNCREADY", TIMEOUT)?;
	pty.zle_sync(TIMEOUT)?;
	Ok(pty)
}

/// Type `text` and a return once the line editor waits for a key
/// ([`Pty::zle_sync`]): the command before has ended, its job reports
/// are out.
fn line(pty: &mut Pty, text: &str) -> io::Result<()> {
	pty.zle_sync(TIMEOUT)?;
	pty.write(format!("{text}\r"))
}

/// Type a command printing a marker and wait for it: every line of the
/// commands before has been printed.
fn end(pty: &mut Pty) -> io::Result<()> {
	line(pty, "echo END''MARK")?;
	pty.read_until("ENDMARK", TIMEOUT).map(drop)
}

/// What line `l` of the output shows: the text after its last carriage
/// return, without the terminal's escape sequences.
fn shown(l: &str) -> String {
	let l = l.trim_end_matches('\r');
	let l = l.rsplit('\r').next().unwrap_or(l);
	let mut out = String::new();
	let mut chars = l.chars().peekable();
	while let Some(c) = chars.next() {
		if c != '\x1b' {
			out.push(c);
			continue;
		}
		match chars.next() {
			// CSI: parameters and intermediates, then a final byte.
			Some('[') => {
				for c in chars.by_ref() {
					if ('@'..='~').contains(&c) {
						break;
					}
				}
			},
			// OSC: up to BEL or ST.
			Some(']') => {
				while let Some(c) = chars.next() {
					if c == '\x07' || (c == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
						break;
					}
				}
			},
			_ => {},
		}
	}
	out.trim_end().to_owned()
}

/// The lines of `out` the commands printed (`@…`, the `@` taken off) and
/// the job lines (`zsh: …`, `[n] …`), in order.
fn lines(out: &str) -> Vec<String> {
	out.split('\n')
		.map(shown)
		.filter_map(|l| {
			if let Some(rest) = l.strip_prefix('@') {
				Some(rest.to_owned())
			} else if l.starts_with("zsh: ") || l.starts_with('[') {
				Some(l)
			} else {
				None
			}
		})
		.collect()
}

/// Type `keys` in turn (each once the line editor waits for a key), then
/// end the session at a marker: the lines of obash and, where present,
/// of the real zsh. A failed session names its shell.
fn run(keys: &[&str]) -> io::Result<(Vec<String>, Option<Vec<String>>)> {
	let session = |real: bool| -> io::Result<Vec<String>> {
		let named = |e: io::Error| {
			let shell = if real { "zsh" } else { "obash" };
			io::Error::new(e.kind(), format!("{shell}: {e}"))
		};
		let mut pty = shell(real).map_err(named)?;
		for k in keys {
			line(&mut pty, k).map_err(named)?;
		}
		end(&mut pty).map_err(named)?;
		Ok(lines(&pty.output()))
	};
	let ours = session(false)?;
	let real = if have_real_zsh() {
		Some(session(true)?)
	} else {
		None
	};
	Ok((ours, real))
}

/// [`run`], with the lines zsh 5.9 printed for the same keys.
fn check(keys: &[&str], zsh: &[&str]) -> io::Result<()> {
	let (ours, real) = run(keys)?;
	assert_eq!(ours, zsh);
	if let Some(real) = real {
		assert_eq!(real, zsh, "the real zsh");
	}
	Ok(())
}

/// The lines after the job's `[n]  + continued` line: what the job
/// printed once `fg` continued it.
fn after_continued(lines: &[String]) -> Vec<String> {
	lines
		.iter()
		.skip_while(|l| !(l.starts_with('[') && l.contains("continued")))
		.skip(1)
		.cloned()
		.collect()
}

/// [`run`], comparing only what the job printed once continued.
fn check_job(keys: &[&str], zsh: &[&str]) -> io::Result<()> {
	let (ours, real) = run(keys)?;
	assert_eq!(after_continued(&ours), zsh, "{ours:?}");
	if let Some(real) = real {
		assert_eq!(after_continued(&real), zsh, "the real zsh: {real:?}");
	}
	Ok(())
}

const STOP: &str = "/bin/sh -c 'kill -STOP $$'";

/// A stop in a try-list: the shell runs the always-list with the error
/// set and `$?` 147 and drops the rest of the line; the job goes on with
/// `$?` 147, outside any always-list of its own.
#[test]
fn a_stop_in_a_try_list_runs_the_shells_always_list() -> io::Result<()> {
	check(
		&[
			"{ { /bin/sh -c 'kill -STOP $$'; echo @inside:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; \
			 } always { echo @al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo @rest:$?; }; echo \
			 @next:$?",
			"fg",
			"echo @end:$?",
		],
		&[
			"al:147:1:0",
			&format!("zsh: suspended (signal)  {STOP}"),
			&format!("[1]  + continued  {STOP}"),
			"inside:147:-1:-1",
			"al:0:0:0",
			"rest:0",
			"end:0",
		],
	)
}

/// A stop in an always-list: the try-list had no error, so the shell goes
/// on after the construct, and the stop is reported when the top-level
/// pipeline ends, before the next one runs.
#[test]
fn a_stop_in_an_always_list_is_reported_after_its_pipeline() -> io::Result<()> {
	check(
		&[
			"{ { :; } always { /bin/sh -c 'kill -STOP $$'; echo \
			 @inside:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo \
			 @after:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo @next:$?",
			"fg",
			"echo @end:$?",
		],
		&[
			"after:0:-1:-1",
			&format!("zsh: suspended (signal)  {STOP}"),
			"next:0",
			&format!("[1]  + continued  {STOP}"),
			"inside:147:0:0",
			"after:0:-1:-1",
			"end:0",
		],
	)
}

/// The control: nothing stops, and the construct runs as usual.
#[test]
fn a_try_list_where_nothing_stops() -> io::Result<()> {
	check(
		&[
			"{ { /bin/sh -c 'exit 3'; echo @inside:$?; } always { echo @al:$?:$TRY_BLOCK_ERROR; }; \
			 echo @rest:$?; }; echo @next:$?",
			"echo @end:$?",
		],
		&["inside:3", "al:0:0", "rest:0", "next:0", "end:0"],
	)
}

/// In a loop: the always-list clears the error, the loop still ends
/// (`breaks = loops`) with `$?` 147. The job runs the loop to its end,
/// continuing the process that stops in its second pass.
#[test]
fn a_stop_in_a_loop_ends_the_shells_loop() -> io::Result<()> {
	check(
		&[
			"for i in 1 2; do { /bin/sh -c 'kill -STOP $$'; echo @in:$i:$?; } always { echo \
			 @al:$i:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo @body:$i; done; echo \
			 @after-loop:$?",
			"fg",
			"echo @end:$?",
		],
		&[
			"al:1:147:1",
			&format!("zsh: suspended (signal)  {STOP}"),
			"after-loop:147",
			&format!("[1]  + continued  {STOP}"),
			"in:1:147",
			"al:1:0:0",
			"body:1",
			"in:2:0",
			"al:2:0:0",
			"body:2",
			"end:0",
		],
	)
}

/// In a function: the function goes on after the always-list that cleared
/// the error and returns; the job has no text (the stop was inside a
/// function), in its notice, `jobs` and `fg` alike.
#[test]
fn a_stop_in_a_function_leaves_the_job_without_text() -> io::Result<()> {
	check(
		&[
			"f() { { /bin/sh -c 'kill -STOP $$'; echo @in:$?; } always { echo \
			 @f-al:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo @f-rest:$?; }; f; echo @next:$?",
			"jobs",
			"fg",
			"echo @end:$?",
		],
		&[
			"f-al:147:1",
			"f-rest:147",
			"zsh: suspended (signal)",
			"next:0",
			"[1]  + suspended (signal)",
			"[1]  + continued",
			"in:147",
			"f-al:0:0",
			"f-rest:0",
			"end:0",
		],
	)
}

/// In a function the try-list calls: the error returns from it and the
/// always-list runs in the shell; the rest of the line is dropped.
#[test]
fn a_stop_in_a_called_function() -> io::Result<()> {
	check(
		&[
			"f() { /bin/sh -c 'kill -STOP $$'; echo @f-in:$?; }; { f; echo @t-in; } always { echo \
			 @al:$?:$TRY_BLOCK_ERROR; }; echo @next:$?",
			"fg",
			"echo @end:$?",
		],
		&[
			"al:147:1",
			"zsh: suspended (signal)",
			"[1]  + continued",
			"f-in:147",
			"t-in",
			"al:0:0",
			"end:0",
		],
	)
}

/// In an `eval`: the `eval` clears the error, with its `$?` 147, and the
/// shell goes on after it.
#[test]
fn a_stop_in_an_eval_ends_at_the_eval() -> io::Result<()> {
	check(
		&[
			"{ eval \"/bin/sh -c 'kill -STOP \\$\\$'; echo @ev-in:\\$?\"; echo @t-in:$?; } always { \
			 echo @al:$?:$TRY_BLOCK_ERROR; }; echo @next:$?",
			"fg",
			"echo @end:$?",
		],
		&[
			"t-in:147",
			"al:0:0",
			&format!("zsh: suspended (signal)  {STOP}"),
			"next:0",
			&format!("[1]  + continued  {STOP}"),
			"ev-in:147",
			"t-in:0",
			"al:0:0",
			"end:0",
		],
	)
}

/// Under a redirection: the shell's always-list writes through it before
/// the job does.
#[test]
fn a_stop_under_a_redirection() -> io::Result<()> {
	check(
		&[
			"{ { /bin/sh -c 'kill -STOP $$'; echo @inside; } always { echo @al:$TRY_BLOCK_ERROR; }; \
			 } > ~/o1; echo @next:$?",
			"fg",
			"echo @st:$?; cat ~/o1",
		],
		&[
			&format!("zsh: suspended (signal)  {STOP}"),
			&format!("[1]  + continued  {STOP}"),
			"st:0",
			"al:1",
			"inside",
			"al:0",
		],
	)
}

/// The control: a plain command that stops is reported at once and the
/// line goes on with `$?` 147.
#[test]
fn a_plain_command_that_stops() -> io::Result<()> {
	check(&["/bin/sh -c 'kill -STOP $$'; echo @next:$?", "fg", "echo @end:$?"], &[
		&format!("zsh: suspended (signal)  {STOP}"),
		"next:147",
		&format!("[1]  + continued  {STOP}"),
		"end:0",
	])
}

/// A construct with no always-list: the error drops the rest of the line;
/// the job goes on with `$?` 147.
#[test]
fn a_stop_in_braces() -> io::Result<()> {
	check(&["{ /bin/sh -c 'kill -STOP $$'; echo @in:$?; }; echo @next:$?", "fg", "echo @end:$?"], &[
		&format!("zsh: suspended (signal)  {STOP}"),
		&format!("[1]  + continued  {STOP}"),
		"in:147",
		"end:0",
	])
}

/// A construct under a process substitution: the job holds the pipe to
/// it, and the shell does not wait for the substitution as it goes on in
/// its own copy, so the prompt comes back. Once continued, the job writes
/// into the substitution, which then ends.
#[test]
fn a_stop_under_a_process_substitution() -> io::Result<()> {
	check(
		&[
			"{ /bin/sh -c 'kill -STOP $$'; print resumed; } > >(while read -r line; do print \
			 \"seen:$line\" >> ~/o2; done); echo @next:$?",
			"fg",
			"until [[ -s ~/o2 ]]; do sleep .05; done; echo @got:$(<~/o2); echo @end:$?",
		],
		&[
			&format!("zsh: suspended (signal)  {STOP}"),
			&format!("[1]  + continued  {STOP}"),
			"got:seen:resumed",
			"end:0",
		],
	)
}

/// The substitution is the job's (zsh `addproc`): `fg` waits for it with
/// the job, so its last line comes before the one after `fg`, however
/// long it takes once the job closed its end.
#[test]
fn fg_waits_for_the_jobs_process_substitution() -> io::Result<()> {
	check(
		&[
			"{ /bin/sh -c 'kill -STOP $$'; print resumed; } > >(while read -r line; do :; done; \
			 sleep .25; echo @child-done); echo @next:$?",
			"fg; echo @fg:$?",
		],
		&[
			&format!("zsh: suspended (signal)  {STOP}"),
			&format!("[1]  + continued  {STOP}"),
			"child-done",
			"fg:0",
		],
	)
}

// Guard rows: the job's copy of the try state (`TRY_BLOCK_ERROR`,
// `TRY_BLOCK_INTERRUPT`) and of `intrap`. An earlier form of this change
// broke what the job prints here; the rows pass before the change as after
// it, and compare only what the job prints once continued.

/// The job of a stop in an always-list runs the rest of that always-list
/// with the try state the shell had there.
#[test]
fn guard_the_jobs_always_list_keeps_the_try_state() -> io::Result<()> {
	check_job(
		&[
			"{ { :; } always { /bin/sh -c 'kill -STOP $$'; echo \
			 @inside:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo \
			 @after:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }",
			"fg",
		],
		&["inside:0:0", "after:-1:-1"],
	)
}

/// The job is no trap action: an error in a trap action it runs ends that
/// action alone.
#[test]
fn guard_the_jobs_trap_error_ends_the_action() -> io::Result<()> {
	check_job(
		&[
			"zmodload zsh/system",
			"{ { /bin/sh -c 'kill -STOP $$'; } always { echo @left-try; }; trap 'print $((1/0))' \
			 USR1; target=$sysparams[pid]; (kill -USR1 $target); echo @survived:$?; }",
			"fg",
		],
		&["left-try", "zsh: division by zero", "survived:1"],
	)
}
