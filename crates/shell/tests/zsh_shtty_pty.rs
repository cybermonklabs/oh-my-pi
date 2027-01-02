//! A zsh that is not interactive opens its terminal too (zsh 5.9
//! `init_io`: stdin's, stdout's, else `/dev/tty`, whatever the shell is),
//! as `SHTTY` at 10: under a terminal a `-c` string's `SHIN` is 11 and its
//! first `{var}` 12, and `read -s` and `read -d` change that terminal's
//! modes for the read. What only an interactive shell does with it stays
//! off: job notices, the `zle` option, job control. Through obash run as
//! `zsh -f -c SCRIPT`, the leader of a session on a new pty. Expected
//! output from zsh 5.9 on a pty in the same way; without a terminal the
//! first `{var}` is 11 (tests/zsh_own_fds.rs).

#![cfg(unix)]

mod pty_support;
mod zsh_oracle;

use std::{io, time::Instant};

use omp_shell::bash::TermFlag;
use pty_support::{Pty, Spawn, TIMEOUT};

/// `zsh -f -c script` on a new pty.
fn shell(script: &str) -> io::Result<Pty> {
	Spawn::zsh().args(["-f", "-c", script]).spawn()
}

/// What `script` writes to the terminal, once it has exited with status 0.
fn output(script: &str) -> String {
	let mut pty = shell(script).expect("spawn");
	let status = pty.wait(TIMEOUT).expect("exit");
	assert!(status.success(), "status of {script}: {status:?}; {:?}", pty.output());
	pty.output()
}

/// Wait until the terminal's `flag` is `on` (the shell's read changed the
/// mode), then type `keys`; what `script` wrote in the end.
fn typed_when(script: &str, flag: TermFlag, on: bool, keys: &str) -> String {
	let mut pty = shell(script).expect("spawn");
	pty.read_until("READY", TIMEOUT).expect("READY");
	let start = Instant::now();
	while pty.termios().expect("modes").get(flag) != on {
		assert!(start.elapsed() < TIMEOUT, "{flag:?} never {on}: {:?}", pty.output());
		std::thread::sleep(std::time::Duration::from_millis(10));
	}
	pty.write(keys).expect("type");
	let status = pty.wait(TIMEOUT).expect("exit");
	assert!(status.success(), "status of {script}: {status:?}; {:?}", pty.output());
	pty.output()
}

/// The terminal holds 10 and the `-c` string's input 11: the first
/// `{var}` is 12.
#[test]
fn zsh_shtty_a_shell_that_is_not_interactive_opens_its_terminal() {
	assert_eq!(output("exec {f}>/dev/null; print f=$f"), "f=12\r\n");
}

/// `read -s` reads with echo off and `read -d x` returns at the `x`, with
/// no newline typed; a plain `read` echoes (control).
#[test]
fn zsh_shtty_read_s_and_d_set_the_terminals_modes() {
	assert_eq!(
		typed_when(r#"print READY; read -s v; print "[got=$v]""#, TermFlag::Echo, false, "secret\r"),
		"READY\r\n[got=secret]\r\n"
	);
	assert_eq!(
		typed_when(r#"print READY; read -d x v; print "[got=$v]""#, TermFlag::Icanon, false, "abx"),
		"READY\r\nabx[got=ab]\r\n"
	);
	assert_eq!(
		typed_when(r#"print READY; read v; print "[got=$v]""#, TermFlag::Echo, true, "secret\r"),
		"READY\r\nsecret\r\n[got=secret]\r\n"
	);
}

/// With its terminal open, the shell is still not interactive: no job
/// notice for a background job, the `zle` option does not come on, no job
/// control.
#[test]
fn zsh_shtty_a_shell_with_a_terminal_stays_not_interactive() {
	assert_eq!(output("sleep 0.1 & wait; print done"), "done\r\n");
	assert_eq!(
		output("setopt zle; print r=$?; [[ -o zle ]] && print on || print off"),
		"zsh:setopt:1: can't change option: zle\r\nr=1\r\noff\r\n"
	);
	assert_eq!(
		output("[[ -o interactive ]] && print i || print n; [[ -o monitor ]] && print m || print nm"),
		"n\r\nnm\r\n"
	);
}
