//! Evidence for `zle_pty`'s `vared_in_a_zpty_command_edits_on_the_pty`, not
//! for a merge: its script and the repaired one under the same forcing, each
//! shell on its own, then the repaired one in obash alone on busy processors.
//!
//! Each run prints one line that starts with `EVIDENCE`. Run each test in a
//! process of its own, with `--nocapture`.

#![cfg(target_os = "linux")]

mod pty_support;
mod zsh_oracle;

use std::{
	fs, hint,
	io::{self, Write as _},
	os::unix::fs::OpenOptionsExt as _,
	path::{Path, PathBuf},
	thread,
	time::{Duration, Instant},
};

use pty_support::{Pty, Spawn, TIMEOUT, ZLE_SYNC_SCRIPT, have_real_zsh, keys_unread};

/// The text of the `zpty` command as the test has it.
const OLD: &str = r#"vared -c x; print -r -- "got:$x:end""#;
/// The repaired text.
const REPAIRED: &str = r#"zle -F $_zle_sync_fd; vared -c x; print -r -- "got:${x}:end""#;

/// The answer to the request that follows `cap`, the session's third.
const ANSWER: &str = "\x1b]9999;zle-sync 3\x07";

/// What is done to the script, the same for both texts.
struct Forcing {
	/// Added to the end of the `zpty` command.
	child:       &'static str,
	/// How the shell types into the pty.
	keys:        &'static str,
	/// Ask for the third answer only once `cap` has printed its line, so that
	/// no child can take the request and the newline alone is tested.
	asked_later: bool,
}

/// The test's own script.
const NONE: Forcing =
	Forcing { child: "", keys: r"zpty -w v $'typed\r'", asked_later: false };
/// `vared` waits for its keys while the request arrives.
const F1: Forcing =
	Forcing { child: "", keys: r"sleep 1; zpty -w v $'typed\r'", asked_later: false };
/// The newline of `zpty -w` comes once the command has printed its line; the
/// command lives until it has read that newline.
const F2: Forcing = Forcing {
	child:       "; : > ~/printed; read y",
	keys:        r"zpty -w -n v $'typed\r'; until [[ -e ~/printed ]]; do sleep 0.01; done; zpty -w -n v $'\n'",
	asked_later: true,
};
/// The typed text is lost.
const LOST: Forcing =
	Forcing { child: "", keys: r"zpty -w v $'\r'", asked_later: false };

fn rc(text: &str, forcing: &Forcing) -> String {
	let Forcing { child, keys, .. } = forcing;
	format!(
		"zmodload zsh/zpty\ncap() {{ zpty v '{text}{child}'; {keys}; sleep 0.5; zpty -r -m v out \
		 '*:end*'; print -r -- st=$? ${{${{out##*got:}}%%:end*}}; zpty -d v }}\n"
	)
}

/// A session as `zle_pty`'s `screens` starts it, up to the clean screen, and
/// its home directory. It has had two answers.
fn session(real: bool, text: &str, forcing: &Forcing) -> io::Result<(Pty, PathBuf)> {
	let shell = if real {
		Spawn::real_zsh()
	} else {
		Spawn::zsh()
	};
	let home = shell.home().to_owned();
	let mut pty = shell
		.args(["-f", "-i"])
		.env("PS1", "%~ %# ")
		.env("RPS1", "[%?]")
		.rc_file(
			".zshrc",
			format!("{}\n. ~/{ZLE_SYNC_SCRIPT}\nprint -r -- RCDONE\n", rc(text, forcing)),
		)
		.zle_sync()
		.cwd(&home)
		.size(24, 80)
		.spawn()?;
	pty.wait_raw(TIMEOUT)?;
	pty.write(". ~/.zshrc\r")?;
	pty.read_until("RCDONE", TIMEOUT)?;
	pty.zle_sync(TIMEOUT)?;
	pty.type_lines("\x0c", TIMEOUT)?;
	Ok((pty, home))
}

/// What a run of `cap` left behind.
struct Seen {
	/// The first line of the error that ended the run.
	error:  Option<String>,
	screen: String,
	output: String,
}

impl Seen {
	fn after(result: io::Result<()>, pty: &mut Pty) -> Self {
		Self {
			error:  result
				.err()
				.map(|e| e.to_string().lines().next().unwrap_or_default().to_owned()),
			screen: pty.screen().contents(),
			output: pty.output(),
		}
	}

	/// The screen between the two prompts.
	fn rows(&self) -> Vec<&str> {
		self
			.screen
			.lines()
			.filter(|row| !row.starts_with("~ %"))
			.collect()
	}

	fn describe(&self) -> String {
		match &self.error {
			Some(error) => format!("{error}, screen {:?}", self.rows()),
			None => format!("answered, screen {:?}", self.rows()),
		}
	}
}

/// Run `cap` as the test does, and see what it leaves.
fn cap(real: bool, text: &str, forcing: &Forcing) -> Seen {
	let (mut pty, _) = session(real, text, forcing).expect("the session before `cap`");
	let result = if forcing.asked_later {
		pty.write("cap\r")
			.and_then(|()| pty.read_until("st=", TIMEOUT))
			.and_then(|_| pty.zle_sync(TIMEOUT))
	} else {
		pty.type_lines("cap\r", TIMEOUT)
	};
	Seen::after(result, &mut pty)
}

const fn name(real: bool) -> &'static str {
	if real { "zsh" } else { "obash" }
}

/// Both failures forced: the old script fails as the CI runs did, the repaired
/// one passes under the same forcing.
#[test]
fn forced() {
	let no_answer = format!("timed out waiting for {ANSWER:?}");
	let repaired: &[&str] = &["st=0 typed"];
	let extra_line: &[&str] = &["st=1 nd", "", ""];
	let mut wrong = 0;
	for (forced, forcing, script, text, want) in [
		("F1", &F1, "old", OLD, Err(no_answer.as_str())),
		("F1", &F1, "repaired", REPAIRED, Ok(repaired)),
		("F2", &F2, "old", OLD, Ok(extra_line)),
		("F2", &F2, "repaired", REPAIRED, Ok(repaired)),
	] {
		for real in [false, true] {
			let shell = name(real);
			if real && !have_real_zsh() {
				println!("EVIDENCE {forced} {script} {shell}: NOT RUN, no zsh here");
				continue;
			}
			let seen = cap(real, text, forcing);
			let holds = match (want, &seen.error) {
				(Ok(rows), None) => seen.rows() == rows,
				(Err(want), Some(error)) => error == want,
				_ => false,
			};
			let verdict = if holds {
				"AS EXPECTED"
			} else {
				"NOT AS EXPECTED"
			};
			println!("EVIDENCE {forced} {script} {shell}: {} | {verdict}", seen.describe());
			if !holds {
				wrong += 1;
				println!("wanted {want:?}, output {:?}", seen.output);
			}
		}
	}
	assert_eq!(wrong, 0, "runs that did not end as expected");
}

/// [`Pty::zle_sync`] up to its request, which it gives no time for: wait until
/// the shell has read the keys, then ask.
fn ask(pty: &Pty, home: &Path) -> io::Result<()> {
	let term = fs::OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
		.open(fs::read_link(format!("/proc/{}/fd/0", pty.pid()))?)?;
	let deadline = Instant::now() + TIMEOUT;
	while keys_unread(&term)? != Some(0) {
		if Instant::now() >= deadline {
			return Err(io::Error::new(io::ErrorKind::TimedOut, "the shell did not read the keys"));
		}
		thread::sleep(Duration::from_millis(5));
	}
	fs::OpenOptions::new()
		.write(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(home.join(".zle-sync.fifo"))?
		.write_all(b"3\n")
}

/// The repaired script 50 times in obash alone, one busy loop for each
/// processor. `cap` sleeps for 0.5 s, so a request made less than 0.5 s after
/// the keys were typed is there before the outer editor waits; a later one
/// does not test that, and its run does not count. No child takes the request
/// here, so an answer that does not come is obash's fault. The first such run
/// ends the test.
#[test]
fn obash_alone_on_busy_processors() {
	const RUNS: u32 = 50;
	const CAP_SLEEPS: Duration = Duration::from_millis(500);
	let processors = thread::available_parallelism().map_or(1, usize::from);
	// They end with the process.
	for _ in 0..processors {
		thread::spawn(|| {
			loop {
				hint::spin_loop();
			}
		});
	}
	let (mut counted, mut late) = (0, 0);
	while counted < RUNS {
		let (mut pty, home) = session(false, REPAIRED, &NONE).expect("obash's session before `cap`");
		let typed = Instant::now();
		pty.write("cap\r").expect("the keys are typed");
		ask(&pty, &home).expect("the request is made");
		let asked = typed.elapsed();
		let result = pty.read_until(ANSWER, TIMEOUT).map(drop);
		let answered = typed.elapsed();
		let seen = Seen::after(result, &mut pty);
		let in_time = asked < CAP_SLEEPS;
		if in_time {
			counted += 1;
		} else {
			late += 1;
		}
		let holds = seen.error.is_none() && seen.rows() == ["st=0 typed"];
		println!(
			"EVIDENCE load {counted}/{RUNS} repaired obash: asked after {} ms, ended after {} ms, {} \
			 | {}",
			asked.as_millis(),
			answered.as_millis(),
			seen.describe(),
			match (holds, in_time) {
				(false, _) => "FAILS",
				(true, true) => "PASSES",
				(true, false) => "DOES NOT COUNT, asked too late",
			}
		);
		assert!(holds, "obash alone failed, output {:?}", seen.output);
		assert!(late < RUNS, "{late} requests came too late to test anything");
	}
	println!("EVIDENCE load: {counted} of {RUNS} pass, {late} not counted, {processors} busy loops");
}

/// How the test would end: the old one compares the two screens, the repaired
/// one also asks for the typed text.
fn verdict(ours: &Seen, real: Option<&Seen>, asks_for_text: bool) -> &'static str {
	if ours.error.is_some() || real.is_some_and(|real| real.error.is_some()) {
		"fails, no answer"
	} else if asks_for_text && !ours.screen.contains("st=0 typed") {
		"fails, no typed text"
	} else if real.is_some_and(|real| real.screen != ours.screen) {
		"fails, screens differ"
	} else {
		"passes"
	}
}

/// With the typed text lost, the old test passes and the repaired one fails;
/// with nothing lost, the repaired one passes.
#[test]
fn typed_text_lost() {
	let mut wrong = 0;
	for (what, script, text, forcing, asks_for_text, want) in [
		("text lost", "old", OLD, &LOST, false, "passes"),
		("text lost", "repaired", REPAIRED, &LOST, true, "fails, no typed text"),
		("nothing lost", "repaired", REPAIRED, &NONE, true, "passes"),
	] {
		let ours = cap(false, text, forcing);
		let real = have_real_zsh().then(|| cap(true, text, forcing));
		let got = verdict(&ours, real.as_ref(), asks_for_text);
		println!(
			"EVIDENCE {what}, {script} test {got}: obash {}; zsh {} | {}",
			ours.describe(),
			real
				.as_ref()
				.map_or_else(|| "NOT RUN, no zsh here".to_owned(), Seen::describe),
			if got == want {
				"AS EXPECTED"
			} else {
				"NOT AS EXPECTED"
			},
		);
		if got != want {
			wrong += 1;
		}
	}
	assert_eq!(wrong, 0, "tests that did not end as expected");
}
