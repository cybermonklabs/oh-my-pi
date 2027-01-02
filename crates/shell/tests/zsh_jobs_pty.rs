//! Job control of `obash` invoked as an interactive `zsh -f -i`, against the
//! real `/bin/zsh` on the same pty sessions: `^Z` on a foreground external,
//! `jobs`, `bg`, `fg` and `^C`, the terminal modes after a suspension and
//! under `ttyctl -f`, and `exit` with a stopped job. Only the job lines are
//! compared (`zsh: …`, `[n] …`) with pids masked: the prompts are the line
//! editor's.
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

/// `ttyctl -f` freezes the terminal modes the shell keeps. Unfrozen, the
/// shell takes the modes a foreground command left (zsh `jobs.c`
/// `gettyinfo` after the job) and the modes a widget set before `zle -I`
/// (zsh `zle_main.c`, `fetchttyinfo`); frozen, it keeps its own. A widget
/// without `zle -I` changes nothing either way (the control). Each case
/// sets `tostop` and the next command reads it.
#[test]
fn ttyctl_f_keeps_the_shells_terminal_modes() -> io::Result<()> {
	const PROBE: &str = "stty -a | tr ' ' '\\n' | grep -x -e tostop -e -tostop | sed 's/^/mode=/'";
	const WIDGET: &str = "w() { zle -I; stty tostop </dev/tty; }; zle -N w; bindkey '^Xw' w";
	const NO_INVALIDATE: &str = "w() { stty tostop </dev/tty; }; zle -N w; bindkey '^Xw' w";
	let cases: [(&str, &[&str], bool, &str); 6] = [
		("a command", &["stty tostop"], false, "tostop"),
		("a command, frozen", &["ttyctl -f", "stty tostop"], false, "-tostop"),
		("a command, unfrozen", &["ttyctl -f", "ttyctl -u", "stty tostop"], false, "tostop"),
		("a widget", &[WIDGET], true, "tostop"),
		("a widget, frozen", &["ttyctl -f", WIDGET], true, "-tostop"),
		("a widget without zle -I", &[NO_INVALIDATE], true, "-tostop"),
	];
	for real in [false, true] {
		if real && !have_real_zsh() {
			continue;
		}
		let who = if real { "zsh" } else { "obash" };
		for (name, lines, widget, want) in cases {
			let mut pty = shell(real)?;
			for text in lines {
				line(&mut pty, text)?;
			}
			if widget {
				pty.zle_sync(TIMEOUT)?;
				pty.write("\x18w")?;
				line(&mut pty, "")?;
			}
			line(&mut pty, PROBE)?;
			let seen = pty.read_until("\nmode=", TIMEOUT)?;
			let rest = pty.read_until("\n", TIMEOUT)?;
			assert_eq!(rest.trim_end(), want, "{who}, {name}: {seen}");
		}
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
