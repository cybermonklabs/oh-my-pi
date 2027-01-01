//! zsh waits at the end of a job for the process substitutions it added to
//! the job (jobs.c `waitjobs`): a `>(…)`, and the substitution of a
//! redirection of a command it does not fork. For a redirection of an
//! external it does not wait: the fork makes that redirection, and the
//! substitution is the fork's. The testkit's fake host runs no programs,
//! hence this file, on Unix only. Every answer is zsh 5.9's (`zsh -f -c`).

#![cfg(unix)]

mod obash_support;

use std::{
	os::unix::process::CommandExt,
	time::{Duration, Instant},
};

use crate::obash_support::{obash, output};

/// The output of a substitution zsh waits for comes before the next
/// command's, with a real program reading it (zsh 5.9 exits after 309
/// ms here).
#[test]
fn zsh_waits_for_the_substitution_of_a_redirection_of_its_own_command() {
	for script in [
		"{ print body } > >(sleep 0.3; cat); print next",
		"print body > >(sleep 0.3; cat); print next",
	] {
		let out = output(obash().arg0("zsh").args(["-f", "-c", script]));
		let got = (
			String::from_utf8_lossy(&out.stdout).into_owned(),
			String::from_utf8_lossy(&out.stderr).into_owned(),
			out.status.code(),
		);
		assert_eq!(got, ("body\nnext\n".to_owned(), String::new(), Some(0)), "`{script}`");
	}
}

/// A command inside a compound command whose redirection started a
/// substitution leaves the compound's wait alone, also an external or an
/// assignment (which zsh forks for, or makes no wait for, on their own
/// redirections): zsh waits for the substitution as the compound command
/// ends, so `done` comes before `next`.
#[test]
fn a_command_inside_a_compound_keeps_the_compound_s_wait() {
	let sub = "> >(while read -r l; do :; done; sleep .1; print done); print next; sleep .2";
	for script in [
		format!("{{ /bin/true; print body; }} {sub}"),
		format!("{{ x=1; print body; }} {sub}"),
		format!("{{ :; print body; }} {sub}"),
		format!("if /bin/true; then print body; fi {sub}"),
		format!("for i in 1; do /bin/true; print body; done {sub}"),
	] {
		let out = output(obash().arg0("zsh").args(["-f", "-c", &script]));
		let got = (
			String::from_utf8_lossy(&out.stdout).into_owned(),
			String::from_utf8_lossy(&out.stderr).into_owned(),
			out.status.code(),
		);
		assert_eq!(got, ("done\nnext\n".to_owned(), String::new(), Some(0)), "`{script}`");
	}
}

/// zsh does not wait for the substitution of an external's redirection:
/// it prints `next` and exits at once (in 6 ms here) while `sleep 10`
/// runs on.
#[test]
fn zsh_does_not_wait_for_the_substitution_of_an_external_s_redirection() {
	let script = "/bin/echo body > >(sleep 10); print next";
	let start = Instant::now();
	let out = output(obash().arg0("zsh").args(["-f", "-c", script]));
	let took = start.elapsed();
	let got = (
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status.code(),
	);
	assert_eq!(got, ("next\n".to_owned(), String::new(), Some(0)), "`{script}`");
	assert!(took < Duration::from_secs(5), "`{script}` took {took:?}: it waited for `sleep 10`");
}

/// zsh adds no wait for a substitution whose redirection is not the
/// shell's own: an external's (its fork makes it; the command
/// substitution beside it gives the external time to start), that of
/// `exec` with no command, and a `{fd}` one. Each substitution waits for a
/// file the shell makes after it, so a wait for it never ends; zsh prints
/// `next` and exits 0.
#[test]
fn zsh_does_not_wait_for_a_substitution_the_shell_does_not_hold() {
	let dir = tempfile::tempdir().expect("a row directory");
	let wait = "until [[ -e $1/done ]]; do sleep .02; done";
	for first in [
		format!("/bin/true > >({wait}) 3>\"$(print /dev/null)\""),
		format!("exec 3> >({wait}); exec 3>&-"),
		format!(": {{fd}}> >({wait}); exec {{fd}}>&-"),
	] {
		let _ = std::fs::remove_file(dir.path().join("done"));
		let script = format!("{first}; : > $1/done; print next");
		let out = output(
			obash()
				.arg0("zsh")
				.args(["-f", "-c", &script, "zsh"])
				.arg(dir.path()),
		);
		let got = (
			String::from_utf8_lossy(&out.stdout).into_owned(),
			String::from_utf8_lossy(&out.stderr).into_owned(),
			out.status.code(),
		);
		assert_eq!(got, ("next\n".to_owned(), String::new(), Some(0)), "`{script}`");
	}
}

/// With `MULTIOS` off a later redirection of the same fd drops the
/// substitution's writer (zsh `addfd` saves an fd once per command, and
/// `getpipe` leaves the shell no other end, also for a function or a
/// builtin): the substitution sees the end of its input while the command
/// still runs, and makes the file the command waits for. zsh 5.9 prints
/// `body:eof` for each, also when the function closes the fd itself.
/// Controls: with `MULTIOS` on the two redirections make a tee that holds
/// the writer until the command ends, and a function whose fd stays the
/// substitution's holds it; zsh prints `body:held`.
#[test]
fn a_later_redirection_of_the_same_fd_drops_the_substitution_s_writer() {
	// Five checks 0.2 s apart: each `sleep` is an external, which a debug
	// build under load takes up to a second to start.
	let body = "{ for i in {1..5}; do [[ -e $d/done ]] && break; sleep .2; done; [[ -e $d/done ]] \
	            && print -u2 body:eof || print -u2 body:held; }";
	let sub = "> >(while read -r l; do :; done; : > $d/done)";
	for (script, want) in [
		(format!("unsetopt multios; d=$1; {body} {sub} >/dev/null"), "body:eof\n"),
		(format!("unsetopt multios; d=$1; f() {body}; f {sub} >/dev/null"), "body:eof\n"),
		(format!("unsetopt multios; d=$1; eval '{body}' {sub} >/dev/null"), "body:eof\n"),
		(format!("unsetopt multios; d=$1; f() {{ exec >&-; {body}; }}; f {sub}"), "body:eof\n"),
		(format!("unsetopt multios; d=$1; f() {body}; f {sub}"), "body:held\n"),
		(format!("unsetopt multios; d=$1; exec 3>/dev/null; {body} {sub} >&3"), "body:eof\n"),
		(format!("unsetopt multios; d=$1; {body} {sub} 1>&2"), "body:eof\n"),
		(format!("d=$1; {body} {sub} >/dev/null"), "body:held\n"),
	] {
		let dir = tempfile::tempdir().expect("a row directory");
		let out = output(
			obash()
				.arg0("zsh")
				.args(["-f", "-c", &script, "zsh"])
				.arg(dir.path()),
		);
		let got = (
			String::from_utf8_lossy(&out.stdout).into_owned(),
			String::from_utf8_lossy(&out.stderr).into_owned(),
			out.status.code(),
		);
		assert_eq!(got, (String::new(), want.to_owned(), Some(0)), "`{script}`");
	}
}

/// zsh `exit` in a command substitution leaves the substitution's reader
/// its end of the capture: the capture ends when the reader's output does,
/// so what the reader writes after the exit is in it (zsh 5.9, also with an
/// `EXIT` trap whose output the reader reads first).
#[test]
fn an_exit_in_a_command_substitution_keeps_its_substitution_s_output() {
	for (script, want) in [
		(
			"v=$(exit 3 > >(sleep .05; print child)); print -r -- \"status:$? capture:<$v>\"",
			"status:3 capture:<child>\n",
		),
		(
			"v=$(trap 'print trap' EXIT; exit 3 > >(while read -r l; do sleep .05; print got:$l; \
			 done)); print -r -- \"status:$? capture:<$v>\"",
			"status:3 capture:<got:trap>\n",
		),
		(
			"v=$(: > >(sleep .05; print child)); print -r -- \"status:$? capture:<$v>\"",
			"status:0 capture:<child>\n",
		),
	] {
		let out = output(obash().arg0("zsh").args(["-f", "-c", script]));
		let got = (
			String::from_utf8_lossy(&out.stdout).into_owned(),
			String::from_utf8_lossy(&out.stderr).into_owned(),
			out.status.code(),
		);
		assert_eq!(got, (want.to_owned(), String::new(), Some(0)), "`{script}`");
	}
}
