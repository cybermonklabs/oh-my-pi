//! Job control of `obash` invoked as an interactive `zsh -f -i`, against the
//! real `/bin/zsh` on the same pty sessions: `^Z` on a foreground external,
//! `jobs`, `bg`, `fg` and `^C`, the terminal modes after a suspension, a
//! background job's start line, and `exit` with a stopped job or running
//! ones (also of a `-c` string). Only the job lines are compared (`zsh: …`,
//! `[n] …`) with pids masked: the prompts are the line editor's.
//!
//! A key that signals a job is typed once the job's processes run in the
//! terminal's foreground process group ([`Pty::wait_job_running`]), not a
//! fixed time after the command line; a command line is typed once the
//! line editor waits for a key ([`line`]); a session ends at a marker the
//! shell prints after every job line before it ([`end`]).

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
/// ([`Pty::zle_sync`]): the command before has ended and its job reports
/// are out. Keys typed while a command runs are echoed by the terminal
/// itself, in zsh as in obash, wherever that command's output has got to
/// (`[1]  + suspended  sleep 100kill -9 %1`).
fn line(pty: &mut Pty, text: &str) -> io::Result<()> {
	pty.zle_sync(TIMEOUT)?;
	pty.write(format!("{text}\r"))
}

/// Type a command printing a marker and wait for it: the shell reports the
/// jobs that changed before it reads the next command, so every job line of
/// the commands before has been printed.
fn end(pty: &mut Pty) -> io::Result<()> {
	line(pty, "echo END''MARK")?;
	pty.read_until("ENDMARK", TIMEOUT).map(drop)
}

/// The job lines of `out` (`zsh: suspended  …`, `[1]  + running    …`,
/// `zsh: you have …`), the pid of `[1]  + 12345 …` and the pids of
/// `[1] 12345 12346` replaced by `PID`.
fn job_lines(out: &str) -> Vec<String> {
	out.split('\n')
		.map(|l| {
			// What a line shows: the text after its last carriage return.
			let l = l.trim_end_matches('\r');
			let l = l.rsplit('\r').next().unwrap_or(l).trim_end();
			// The terminal's echo of `^Z` when no newline followed it.
			l.strip_prefix("^Z").unwrap_or(l).to_owned()
		})
		.filter(|l| l.starts_with("zsh: ") || l.starts_with('['))
		.map(|l| {
			let job = l.starts_with('[');
			let is_pid = |w: &str| !w.is_empty() && w.bytes().all(|b| b.is_ascii_digit());
			// `[n] pid…`: a background job's start, one pid per process.
			let start = job && l.split(' ').skip(1).all(is_pid);
			let words: Vec<&str> = l
				.split(' ')
				.enumerate()
				.map(|(i, w)| {
					if is_pid(w) && job && (start || i == 3) {
						"PID"
					} else {
						w
					}
				})
				.collect();
			words.join(" ")
		})
		.collect()
}

/// Run `drive` against obash and, when present, the real zsh; the job
/// lines of each. A failed session names its shell.
fn both(
	drive: impl Fn(&mut Pty) -> io::Result<()>,
) -> io::Result<(Vec<String>, Option<Vec<String>>)> {
	each(|pty, _| drive(pty))
}

/// [`both`], telling `drive` whether it drives the real zsh.
fn each(
	drive: impl Fn(&mut Pty, bool) -> io::Result<()>,
) -> io::Result<(Vec<String>, Option<Vec<String>>)> {
	let named = |shell: &str, e: io::Error| io::Error::new(e.kind(), format!("{shell}: {e}"));
	let mut ours = shell(false)?;
	drive(&mut ours, false).map_err(|e| named("obash", e))?;
	let ours = job_lines(&ours.output());
	if !have_real_zsh() {
		return Ok((ours, None));
	}
	let mut real = shell(true)?;
	drive(&mut real, true).map_err(|e| named("zsh", e))?;
	Ok((ours, Some(job_lines(&real.output()))))
}

/// `^Z` on `sleep 100` prints `zsh: suspended  sleep 100`, `jobs` lists the
/// stopped job, and `kill -9 %1` reports it killed before the next command.
#[test]
fn ctrl_z_suspends_a_foreground_job_and_jobs_lists_it() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100")?;
		pty.wait_job_running(&["sleep"], TIMEOUT)?;
		pty.write("\x1a")?;
		pty.read_until("suspended  sleep 100", TIMEOUT)?;
		line(pty, "jobs")?;
		pty.read_until("[1]  + suspended  sleep 100", TIMEOUT)?;
		line(pty, "jobs -l")?;
		pty.read_until("suspended  sleep 100", TIMEOUT)?;
		line(pty, "kill -9 %1")?;
		line(pty, "echo next")?;
		// On the screen: `line`'s wait may already have read past it.
		pty.wait_screen_contains("killed     sleep 100", TIMEOUT)?;
		end(pty)
	})?;
	assert_eq!(ours, [
		"zsh: suspended  sleep 100",
		"[1]  + suspended  sleep 100",
		"[1]  + PID suspended  sleep 100",
		"[1]  + killed     sleep 100",
	]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// `bg` continues the stopped job (`[1]  + continued  sleep 100`), `fg`
/// brings it back to the terminal, and `^C` interrupts it: `$?` is 130.
#[test]
fn bg_then_fg_then_ctrl_c() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100")?;
		pty.wait_job_running(&["sleep"], TIMEOUT)?;
		pty.write("\x1a")?;
		pty.read_until("suspended  sleep 100", TIMEOUT)?;
		line(pty, "bg")?;
		pty.read_until("continued  sleep 100", TIMEOUT)?;
		line(pty, "jobs")?;
		pty.read_until("running    sleep 100", TIMEOUT)?;
		line(pty, "fg")?;
		pty.read_until("running    sleep 100", TIMEOUT)?;
		// The job already runs: only the terminal's foreground group tells
		// that the shell has handed it over (`attachtty`), so `^C` reaches
		// the job and not the shell.
		pty.wait_job_running(&["sleep"], TIMEOUT)?;
		pty.write("\x03")?;
		line(pty, "echo st=$?")?;
		pty.read_until("st=130", TIMEOUT)?;
		Ok(())
	})?;
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// A background pipeline's start line names each of its processes, as
/// zsh's does (`[1] 1846 1847`), not only the one `$!` names.
#[test]
fn a_background_pipeline_names_each_process() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100 | sleep 100 &")?;
		pty.read_until("[1] ", TIMEOUT)?;
		line(pty, "kill %1")?;
		line(pty, "echo next")?;
		pty.wait_screen_contains("terminated", TIMEOUT)?;
		end(pty)
	})?;
	assert_eq!(ours.first().map(String::as_str), Some("[1] PID PID"), "{ours:?}");
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// A pipeline suspends as one job (`sleep 100 | cat`, its last stage run
/// by the shell itself); `fg` continues both, `^C` ends both.
#[test]
fn a_suspended_pipeline_is_one_job() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100 | cat")?;
		pty.wait_job_running(&["sleep", "cat"], TIMEOUT)?;
		pty.write("\x1a")?;
		pty.read_until("suspended  sleep 100 | cat", TIMEOUT)?;
		line(pty, "jobs")?;
		pty.read_until("[1]  + suspended  sleep 100 | cat", TIMEOUT)?;
		line(pty, "fg")?;
		pty.read_until("continued  sleep 100 | cat", TIMEOUT)?;
		pty.wait_job_running(&["sleep", "cat"], TIMEOUT)?;
		pty.write("\x03")?;
		line(pty, "echo st=$?")?;
		pty.read_until("st=130", TIMEOUT)?;
		Ok(())
	})?;
	assert_eq!(ours, [
		"zsh: suspended  sleep 100 | cat",
		"[1]  + suspended  sleep 100 | cat",
		"[1]  + continued  sleep 100 | cat",
	]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// `^Z` inside a loop suspends the rest of the loop with it (zsh forks the
/// construct): the next iteration does not run until `fg`, the rest of the
/// command line is dropped, and the finished job is named by the loop.
///
/// zsh 5.9 names the killed job by the order it reaps its two processes,
/// `sleep` and the shell it forked for the rest of the loop: reaped in the
/// order they started, the job is `killed` and named by the loop; with the
/// forked shell first, zsh reports it `suspended` once more though both
/// are gone (a race in zsh: 10 of 40 runs here, every process dead each
/// time). obash keeps the rest of the loop in the engine, so its report
/// is fixed; zsh's last line is checked to be one of its two.
#[test]
fn a_suspended_loop_takes_the_rest_of_the_loop_with_it() -> io::Result<()> {
	let (ours, real) = each(|pty, real| {
		line(pty, "for i in 1 2; do sleep 100; echo it$i; done; echo after")?;
		pty.wait_job_running(&["sleep"], TIMEOUT)?;
		pty.write("\x1a")?;
		pty.read_until("suspended  sleep 100", TIMEOUT)?;
		line(pty, "jobs")?;
		pty.read_until("[1]  + suspended  sleep 100", TIMEOUT)?;
		line(pty, "kill -9 %1")?;
		line(pty, "echo done")?;
		if real {
			// The report comes once zsh has reaped both processes, and
			// says `killed` only in one reaping order.
			pty.wait_processes_gone(TIMEOUT)?;
			pty.zle_sync(TIMEOUT)?;
		} else {
			// On the screen: `line`'s wait may already have read past it.
			pty.wait_screen_contains("killed", TIMEOUT)?;
		}
		end(pty)
	})?;
	let killed = "[1]  + killed     for i in 1 2; do; sleep 100; echo it$i; done";
	assert_eq!(ours, ["zsh: suspended  sleep 100", "[1]  + suspended  sleep 100", killed]);
	if let Some(real) = real {
		assert_eq!(real[..real.len().min(2)], ours[..2], "{real:?}");
		assert!(
			real.len() == 3 && [killed, "[1]  + suspended  sleep 100"].contains(&real[2].as_str()),
			"{real:?}"
		);
	}
	Ok(())
}

/// A job that turned echo off and was suspended leaves the terminal as the
/// shell had it: the next command sees `echo` on.
#[test]
fn a_suspended_job_does_not_leave_its_terminal_modes() -> io::Result<()> {
	for real in [false, true] {
		if real && !have_real_zsh() {
			continue;
		}
		let mut pty = shell(real)?;
		line(&mut pty, "sh -c 'stty -echo; sleep 100'")?;
		pty.wait_job_running(&["sleep"], TIMEOUT)?;
		pty.write("\x1a")?;
		pty.read_until("suspended  sh -c", TIMEOUT)?;
		line(&mut pty, "stty -a | tr ' ' '\\n' | grep -x -e echo -e -echo | sed 's/^/mode=/'")?;
		let seen = pty.read_until("\nmode=", TIMEOUT)?;
		let rest = pty.read_until("\n", TIMEOUT)?;
		assert_eq!(rest.trim_end(), "echo", "real zsh: {real}; {seen}");
	}
	Ok(())
}

/// `exit` with a stopped job warns once (`zsh: you have suspended jobs.`);
/// an `exit` right after leaves.
#[test]
fn exit_with_a_stopped_job_warns_once() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100")?;
		pty.wait_job_running(&["sleep"], TIMEOUT)?;
		pty.write("\x1a")?;
		pty.read_until("suspended  sleep 100", TIMEOUT)?;
		line(pty, "exit")?;
		pty.read_until("you have suspended jobs.", TIMEOUT)?;
		line(pty, "exit")?;
		pty.wait(TIMEOUT)?;
		Ok(())
	})?;
	assert_eq!(ours, ["zsh: suspended  sleep 100", "zsh: you have suspended jobs."]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// A background job's start line (`[1] 1846 1847`) is out before the
/// shell runs what follows it on the line: zsh prints it right after the
/// fork (`spawnjob`), so `jobs` lists the job after it. Here the job's
/// stages are loops the shell runs itself.
#[test]
fn a_background_jobs_start_line_comes_before_the_next_command() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "while :; do :; done | while :; do :; done & jobs")?;
		pty.read_until("running    while", TIMEOUT)?;
		line(pty, "kill %1")?;
		line(pty, "echo next")?;
		pty.wait_screen_contains("terminated", TIMEOUT)?;
		end(pty)
	})?;
	assert_eq!(ours, [
		"[1] PID PID",
		"[1]  + running    while :; do; :; done | while :; do; :; done",
		"[1]  + terminated  while :; do; :; done | while :; do; :; done",
	]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// `exit` with running jobs warns (`zsh: you have running jobs.`); the
/// `exit` right after leaves, hangs the jobs up and says how many (zsh
/// `killrunjobs`): also jobs the shell runs itself (loops), which end with
/// it.
#[test]
fn exit_with_running_jobs_counts_the_jobs_it_hangs_up() -> io::Result<()> {
	for (jobs, starts, count) in [
		("while :; do :; done &", vec!["[1] PID"], 1),
		("while :; do :; done | while :; do :; done &", vec!["[1] PID PID"], 1),
		("while :; do :; done & while :; do :; done &", vec!["[1] PID", "[2] PID"], 2),
	] {
		let (ours, real) = both(|pty| {
			line(pty, jobs)?;
			line(pty, "exit")?;
			pty.read_until("you have running jobs.", TIMEOUT)?;
			line(pty, "exit")?;
			pty.wait(TIMEOUT)?;
			Ok(())
		})?;
		let mut expected: Vec<String> = starts.iter().map(|&s| s.to_owned()).collect();
		expected.push("zsh: you have running jobs.".to_owned());
		expected.push(format!("zsh: warning: {count} jobs SIGHUPed"));
		assert_eq!(ours, expected, "{jobs}");
		if let Some(real) = real {
			assert_eq!(ours, real, "{jobs}");
		}
	}
	Ok(())
}

/// The same for a program the job runs: its process group gets the
/// `SIGHUP`.
#[test]
fn exit_with_a_running_program_hangs_up_its_group() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100 &")?;
		line(pty, "exit")?;
		pty.read_until("you have running jobs.", TIMEOUT)?;
		line(pty, "exit")?;
		pty.wait(TIMEOUT)?;
		Ok(())
	})?;
	assert_eq!(ours, ["[1] PID", "zsh: you have running jobs.", "zsh: warning: 1 jobs SIGHUPed",]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// An interactive `zsh -c` string that leaves jobs running: its start
/// lines and the lines of the `SIGHUP` warning, which names line 1 of the
/// string (zsh `execlist` puts back the line it started at), of obash and,
/// when present, the real zsh.
fn command_string(script: &str) -> io::Result<(Vec<String>, Option<Vec<String>>)> {
	let run = |spawn: Spawn| -> io::Result<Vec<String>> {
		let mut pty = spawn
			.args(["-f", "-i", "-c", script])
			.env("PS1", "")
			.spawn()?;
		pty.wait(TIMEOUT)?;
		let out = pty.output();
		let mut lines = job_lines(&out);
		lines.extend(
			out.split('\n')
				.map(|l| {
					l.trim_end_matches('\r')
						.rsplit('\r')
						.next()
						.unwrap_or(l)
						.trim_end()
				})
				.filter(|l| l.starts_with("zsh:1: "))
				.map(str::to_owned),
		);
		Ok(lines)
	};
	let ours = run(Spawn::zsh())?;
	if !have_real_zsh() {
		return Ok((ours, None));
	}
	Ok((ours, Some(run(Spawn::real_zsh())?)))
}

/// A `-c` string is not read from standard input: the warning names the
/// shell and line 1 (`zsh:1: warning: …`), and a pipeline of loops the
/// shell runs itself has its start line.
#[test]
fn a_command_string_names_its_line_in_the_hang_up_warning() -> io::Result<()> {
	for (script, want) in [
		("while :; do :; done & print x", ["[1] PID", "zsh:1: warning: 1 jobs SIGHUPed"]),
		("while :; do :; done | while :; do :; done & print x", [
			"[1] PID PID",
			"zsh:1: warning: 1 jobs SIGHUPed",
		]),
	] {
		let (ours, real) = command_string(script)?;
		assert_eq!(ours, want, "{script}");
		if let Some(real) = real {
			assert_eq!(ours, real, "{script}");
		}
	}
	Ok(())
}

/// A disowned job is no longer the shell's: nothing to hang up.
#[test]
fn a_command_string_does_not_hang_up_a_disowned_job() -> io::Result<()> {
	let (ours, real) = command_string("while :; do :; done & disown; print x")?;
	assert_eq!(ours, ["[1] PID"]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// zsh runs the last command of a `-c` string in place of itself when no
/// trap is set (`execcmd_exec`'s `last1`): the shell is that program from
/// then on, so it hangs up no job as it leaves and reports no job that
/// ends while the program runs (the program here kills the job, then
/// lingers).
#[test]
fn a_command_string_run_in_place_reports_no_job_after_it() -> io::Result<()> {
	for script in [
		"while :; do :; done & /bin/sleep .2",
		"while :; do :; done & print a; /bin/sleep .2",
		"/bin/sleep 100 & /bin/sh -c 'kill -9 $1; sleep 2' sh $!",
		// A file of its own redirection is made after the fork is decided.
		"/bin/sleep 100 & /bin/sh -c 'kill -9 $1; sleep 2' sh $! <=(print x)",
		"/bin/sleep 100 & /bin/sh -c 'kill -9 $1; sleep 2' sh $! < ${:-=(print x)}",
	] {
		let (ours, real) = command_string(script)?;
		assert_eq!(ours, ["[1] PID"], "{script}");
		if let Some(real) = real {
			assert_eq!(ours, real, "{script}");
		}
	}
	// Controls: with a trap set, or a command after it, the program is a
	// child of the shell.
	let warned = ["[1] PID", "zsh:1: warning: 1 jobs SIGHUPed"];
	for script in [
		"trap 'print T' EXIT; while :; do :; done & /bin/sleep .2",
		"while :; do :; done & /bin/sleep .2; print x",
	] {
		let (ours, real) = command_string(script)?;
		assert_eq!(ours, warned, "{script}");
		if let Some(real) = real {
			assert_eq!(ours, real, "{script}");
		}
	}
	// zsh forks it after all while files of `=(…)` wait to be deleted or the
	// shell holds a `zsystem flock` lock (`havefiles`, `fdtable_flocks`).
	for script in [
		"/bin/sleep 100 & /bin/sh -c 'kill -9 $1; sleep 2' sh $!; :",
		"/bin/sleep 100 & /bin/sh -c 'kill -9 $1; sleep 2' sh $! =(print x)",
		"/bin/sleep 100 & /bin/sh -c 'kill -9 $1; sleep 2' sh $! =(print x)[a](N)",
		"/bin/sleep 100 & { /bin/sh -c 'kill -9 $1; sleep 2' sh $! } <=(print x)",
		"zmodload zsh/system; f=${TMPDIR:-/tmp}/zsh-lock.$$; : >$f; zsystem flock -f fd $f; \
		 /bin/sleep 100 & /bin/sh -c 'kill -9 $1; rm -f $2; sleep 2' sh $! $f",
	] {
		let (ours, real) = command_string(script)?;
		assert_eq!(ours, ["[1] PID", "[1]  + killed     /bin/sleep 100"], "{script}");
		if let Some(real) = real {
			assert_eq!(ours, real, "{script}");
		}
	}
	Ok(())
}

/// Every line an interactive `zsh -c` string prints, a job's start line
/// with its pids masked ([`job_lines`]), of obash and, when present, the
/// real zsh.
fn command_string_lines(script: &str) -> io::Result<(Vec<String>, Option<Vec<String>>)> {
	let run = |spawn: Spawn| -> io::Result<Vec<String>> {
		let mut pty = spawn
			.args(["-f", "-i", "-c", script])
			.env("PS1", "")
			.spawn()?;
		pty.wait(TIMEOUT)?;
		let out = pty.output();
		let mut lines = Vec::new();
		for l in out.split('\n') {
			let l = l.trim_end_matches('\r');
			let l = l.rsplit('\r').next().unwrap_or(l).trim_end();
			if l.starts_with('[') {
				lines.extend(job_lines(l));
			} else if !l.is_empty() {
				lines.push(l.to_owned());
			}
		}
		Ok(lines)
	};
	let ours = run(Spawn::zsh())?;
	if !have_real_zsh() {
		return Ok((ours, None));
	}
	Ok((ours, Some(run(Spawn::real_zsh())?)))
}

/// `exit` with jobs left is refused with an error (zsh `checkjobs` calls
/// `zerr`): the message names the line, the function or the `eval`, as
/// zsh's errors do; the rest of the `-c` string does not run, and the
/// error is still set when the string ends, so no EXIT trap runs. An
/// `eval`, or an `always` list that clears `TRY_BLOCK_ERROR`, ends the
/// error: the rest goes on, and the EXIT trap runs at the end.
#[test]
fn a_refused_exit_is_an_error_that_ends_the_command_string() -> io::Result<()> {
	let hup = "zsh:1: warning: 1 jobs SIGHUPed";
	for (script, want) in [
		("trap 'print T' EXIT; while :; do :; done & exit; print after", vec![
			"[1] PID",
			"zsh:1: you have running jobs.",
			hup,
		]),
		("while :; do :; done & print a\nexit\nprint after", vec![
			"[1] PID",
			"a",
			"zsh:2: you have running jobs.",
			hup,
		]),
		("trap 'print T' EXIT; f() { exit 4; }; while :; do :; done & f; print after", vec![
			"[1] PID",
			"f: you have running jobs.",
			hup,
		]),
		(
			"trap 'print T' EXIT; while :; do :; done & eval 'exit; print in' || print caught:$?; \
			 print after",
			vec!["[1] PID", "(eval):1: you have running jobs.", "caught:1", "after", "T", hup],
		),
		(
			"trap 'print T' EXIT; while :; do :; done & { exit; print in } always { \
			 TRY_BLOCK_ERROR=0; print al }; print after",
			vec!["[1] PID", "zsh:1: you have running jobs.", "al", "after", "T", hup],
		),
		// `logout` outside a login shell is an error (`zerrnam`) too.
		("while :; do :; done & logout; print after", vec![
			"[1] PID",
			"zsh:logout:1: not login shell",
			hup,
		]),
		// Too many operands is a usage error checked first: the line goes on.
		("trap 'print T' EXIT; logout 1 2; print after:$?", vec![
			"zsh:logout:1: too many arguments",
			"after:1",
			"T",
		]),
	] {
		let (ours, real) = command_string_lines(script)?;
		assert_eq!(ours, want, "{script}");
		if let Some(real) = real {
			assert_eq!(ours, real, "{script}");
		}
	}
	// `exit` itself returns 0 (`bin_break`): the string ends with it.
	let (ours, real) = command_string_code("while :; do :; done & exit 3; print after")?;
	assert_eq!(ours, Some(0));
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	// Control: with no job left, `exit` leaves and the EXIT trap runs.
	let (ours, real) = command_string_lines("trap 'print T' EXIT; exit; print after")?;
	assert_eq!(ours, ["T"]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// The exit status of an interactive `zsh -c` string, of obash and, when
/// present, the real zsh.
fn command_string_code(script: &str) -> io::Result<(Option<i32>, Option<Option<i32>>)> {
	let run = |spawn: Spawn| -> io::Result<Option<i32>> {
		let mut pty = spawn
			.args(["-f", "-i", "-c", script])
			.env("PS1", "")
			.spawn()?;
		Ok(pty.wait(TIMEOUT)?.code())
	};
	let ours = run(Spawn::zsh())?;
	if !have_real_zsh() {
		return Ok((ours, None));
	}
	Ok((ours, Some(run(Spawn::real_zsh())?)))
}

/// Keys typed while the terminal changes hands are read once the shell has
/// it back, not discarded: right after `^Z` (before the job's notice), right
/// after `bg`'s line, and right after the `^C` that ends the job `fg`
/// resumed. The other cases type each command once the line editor waits
/// ([`line`]), so they cannot tell. Only that each typed line ran is
/// checked: where the terminal echoes the keys is the terminal's business.
#[test]
fn keys_typed_while_the_terminal_changes_hands_are_read() -> io::Result<()> {
	for real in [false, true] {
		if real && !have_real_zsh() {
			continue;
		}
		let who = if real { "zsh" } else { "obash" };
		let named = |e: io::Error| io::Error::new(e.kind(), format!("{who}: {e}"));
		let mut pty = shell(real)?;
		line(&mut pty, "sleep 100")?;
		pty.wait_job_running(&["sleep"], TIMEOUT)?;
		pty.write("\x1a")?;
		pty.write("echo AFTER''STOP\r")?;
		pty.read_until("AFTERSTOP", TIMEOUT).map_err(named)?;
		line(&mut pty, "bg")?;
		pty.read_until("continued  sleep 100", TIMEOUT)
			.map_err(named)?;
		pty.write("echo AFTER''BG\r")?;
		pty.read_until("AFTERBG", TIMEOUT).map_err(named)?;
		line(&mut pty, "fg")?;
		pty.read_until("running    sleep 100", TIMEOUT)
			.map_err(named)?;
		pty.wait_job_running(&["sleep"], TIMEOUT)?;
		pty.write("\x03echo st=$?\r")?;
		pty.read_until("st=130", TIMEOUT).map_err(named)?;
		end(&mut pty).map_err(named)?;
	}
	Ok(())
}

/// `fg` hands the terminal to the job as it resumes it (zsh `bin_fg`:
/// `attachtty` right after the `running` line), so a `^C` typed within
/// 600 ms of that line reaches the job. [`bg_then_fg_then_ctrl_c`] waits up
/// to [`TIMEOUT`] for the handover, so a late one passes there.
#[test]
fn fg_hands_the_terminal_to_the_job_at_once() -> io::Result<()> {
	for real in [false, true] {
		if real && !have_real_zsh() {
			continue;
		}
		let who = if real { "zsh" } else { "obash" };
		let mut pty = shell(real)?;
		line(&mut pty, "sleep 100 &")?;
		pty.read_until("[1] ", TIMEOUT)?;
		line(&mut pty, "fg")?;
		pty.read_until("running    sleep 100", TIMEOUT)?;
		pty.wait_job_running(&["sleep"], std::time::Duration::from_millis(600))
			.map_err(|e| io::Error::new(e.kind(), format!("{who}: {e}")))?;
		pty.write("\x03")?;
		end(&mut pty)?;
	}
	Ok(())
}
