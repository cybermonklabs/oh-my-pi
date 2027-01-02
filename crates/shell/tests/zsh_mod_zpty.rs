//! zsh/zpty through the obash binary run as `zsh` (a real pty from the
//! process host). Expected output from `/bin/zsh -f -c SCRIPT` 5.9, each
//! script passed whole as the `-c` string.

#![cfg(unix)]

mod obash_support;

use std::{fs::File, os::unix::process::CommandExt, time::Duration};

use crate::obash_support::{finish, obash, output};

/// Run `script` as `zsh -f -c script`: stdout, stderr, status.
fn zsh(script: &str) -> (String, String, i32) {
	let out = output(obash().arg0("zsh").args(["-f", "-c", script]));
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status.code().unwrap_or(-1),
	)
}

fn check(script: &str, stdout: &str, stderr: &str) {
	let (out, err, status) = zsh(script);
	assert_eq!(out, stdout, "stdout of {script}");
	assert_eq!(err, stderr, "stderr of {script}");
	assert_eq!(status, 0, "status of {script}");
}

#[test]
fn zsh_mod_zpty_reads_a_line_of_cat() {
	check(
		"zmodload zsh/zpty
zpty x cat
zpty -w x hello
zpty -r x line
print -r -- ${(q+)line}
zpty -d x",
		"$'hello\\C-M\\n'\n",
		"",
	);
}

/// `-b`: a line read takes what is there and does not wait for more. Here
/// nothing is there: the test writes nothing, and the command prints only
/// after 5 s. A read that waited would get `hi` after 5 s; so would a shell
/// that took 5 s from starting the command to its read.
#[test]
fn zsh_mod_zpty_non_blocking_read_takes_what_is_there() {
	check(
		"zmodload zsh/zpty
zpty -b x 'sleep 5; print hi'
zpty -r x line
print -r -- st=$? ${(q+)line}
zpty -d x",
		"st=1 ''\n",
		"",
	);
}

#[test]
fn zsh_mod_zpty_lists_tests_and_echoes() {
	check(
		"zmodload zsh/zpty
zpty -e -b x cat
zpty -b y 'cat; true'
zpty -L
zpty -t x; print t=$?
zpty -d
zpty -L; print end
zpty -e x cat
zpty -w x hi
zpty -r x l1; zpty -r x l2
print -r -- ${(q+)l1} ${(q+)l2}
zpty -d x",
		"zpty -b y 'cat; true'\nzpty -e -b x cat\nt=0\nend\n$'hi\\C-M\\n' $'hi\\C-M\\n'\n",
		"",
	);
}

/// The command runs in a subshell of this shell: its functions are there;
/// a pattern read stops at the match.
#[test]
fn zsh_mod_zpty_runs_a_shell_function_and_reads_to_a_pattern() {
	check(
		r#"zmodload zsh/zpty
f() { print -r -- "in f: $1 ctx=${ZSH_EVAL_CONTEXT#*:} sub=$ZSH_SUBSHELL"; print -n '<PROMPT>'; read -r x; print -r -- "got $x" }
zpty z f arg
zpty -r z out '*<PROMPT>'
print -r -- ${(q+)out}
zpty -w z typed
zpty -r -m z out '*got typed*'
print -r -- st=$? ${(q+)out}
zpty -d z"#,
		"$'in f: arg ctx=zpty:shfunc sub=0\\C-M\\n<PROMPT>'\nst=0 'got typed'\n",
		"",
	);
}

#[test]
fn zsh_mod_zpty_usage_errors() {
	check(
		"zmodload zsh/zpty
zpty
zpty -r; print $?
zpty -r nope; print $?
zpty -rw x; print $?
zpty -dL; print $?
zpty x; print $?
zpty x cat
zpty x cat; print $?
zpty -r x a b c; print $?
zpty -r x a '(' ; print $?
zpty -t; print $?
zpty -d x nope; print $?
zpty y 'echo a; )'; print $?
zpty -L; print end",
		"1\n1\n1\n1\n1\n1\n1\n1\n1\n1\n1\nend\n",
		"zsh:zpty:3: missing pty command name
zsh:zpty:4: no such pty command: nope
zsh:zpty:5: illegal option combination
zsh:zpty:6: illegal option combination
zsh:zpty:7: missing command
zsh:zpty:9: pty command name already used: x
zsh:zpty:10: too many arguments
zsh:zpty:11: bad pattern: (
zsh:zpty:12: missing pty command name
zsh:zpty:13: no such pty command: nope
(zpty):14: parse error near `)'
",
	);
}

/// `zpty -w` without strings copies standard input; an empty string ends
/// the write with status 1 (zsh's `ptywritestr` wrote nothing).
#[test]
fn zsh_mod_zpty_writes_stdin_and_stops_at_an_empty_string() {
	check(
		"zmodload zsh/zpty
zpty c cat
print a line of text | zpty -w c
var=
zpty -r c var && print -r -- ${var%%$'\\r\\n'}
zpty -n -w c 'no newline'
zpty -w c ' and more'
zpty -r c var
print -r -- ${(q+)var}
zpty -w c a '' b; print w=$?
zpty -d c",
		"a line of text\n$'no newline and more\\C-M\\n'\nw=1\n",
		"",
	);
}

/// Reads after the command finished: what it wrote is still there, and a
/// read without a parameter copies everything to standard output.
#[test]
fn zsh_mod_zpty_reads_the_output_of_a_finished_command() {
	check(
		"zmodload zsh/zpty
zpty d 'print one; print two'
zpty -r d l; print -r -- r=$? ${(q+)l}
zpty -r d l '*two*'; print -r -- r=$? ${(q+)l}
zpty -d d
zpty o 'print -n abc'
zpty -r o; print \" r=$?\"
zpty -d o",
		"r=0 $'one\\C-M\\n'\nr=0 two\nabc r=0\n",
		"",
	);
}

/// A `DEBUG` trap in the command leaves its `EXIT` trap to run: zsh runs
/// the command with `execode`'s `exiting` 0 and leaves through `zexit`
/// (zpty.c:433-436). The `$( )` body after it is a list zsh runs with
/// `exiting` set, which the `DEBUG` trap clears: it leaves without the trap.
#[test]
fn zsh_mod_zpty_debug_trap_keeps_the_exit_trap() {
	check(
		"zmodload zsh/zpty
zpty d \"trap 'print SE' EXIT; trap true DEBUG; print in\"
zpty -r d l; zpty -r d m; print -r -- ${(q+)l} ${(q+)m}
zpty -d d
x=$( trap 'print SE' EXIT; trap true DEBUG; print in ); print -r -- $x",
		"$'in\\C-M\\n' $'SE\\C-M\\n'\nin\n",
		"",
	);
}

/// Errors of the command's text report under `(zpty)` with the script's
/// line numbers running on into the text.
#[test]
fn zsh_mod_zpty_command_errors_name_zpty() {
	check(
		"zmodload zsh/zpty
:
zpty x \"print \\$LINENO; nosuchcmd
print \\$LINENO\"
zpty -r x l; zpty -r x m; zpty -r x n; print -r -- ${(q+)l} ${(q+)m} ${(q+)n}
zpty -d x",
		"$'3\\C-M\\n' $'(zpty):3: command not found: nosuchcmd\\C-M\\n' $'4\\C-M\\n'\n",
		"",
	);
}

/// A mode change on the pty (`read -k`'s cbreak) with output the shell has
/// not read yet goes on at once: the shell is asleep, not reading it.
#[test]
fn zsh_mod_zpty_mode_change_does_not_wait_for_the_shell_to_read() {
	check(
		"zmodload zsh/zpty
zpty x 'print hi; read -k c; print got:$c'
zpty -w -n x q
sleep 0.5
zpty -r -m x out '*got:?*'
print -r -- st=$? ${(q+)out}
zpty -d x",
		"st=0 $'hi\\C-M\\ngot:q'\n",
		"",
	);
}

/// The command's `/dev/tty` is the pty, an external started under it has
/// it as its standard input, and output after the external still arrives.
#[test]
fn zsh_mod_zpty_dev_tty_is_the_pty() {
	check(
		"zmodload zsh/zpty
zpty t 'tty >/dev/tty; [[ -t 0 ]] && print stdin-tty; tty; print end'
zpty -r t a; zpty -r t b; zpty -r t c; zpty -r t d
[[ $a == /dev/* && $c == $a ]] && print -r ok ${(q+)b} ${(q+)d}
zpty -d t",
		"ok $'stdin-tty\\C-M\\n' $'end\\C-M\\n'\n",
		"",
	);
}

/// A write to a `-b` pty reaches the command; once the master fd is readable
/// (`zselect`), a pattern read takes the echoed line.
/// [`zsh_mod_zpty_non_blocking_read_takes_what_is_there`] writes nothing, and
/// the other cases write only to a pty made without `-b`.
#[test]
fn zsh_mod_zpty_non_blocking_write_reaches_the_command() {
	check(
		"zmodload zsh/zpty zsh/zselect
zpty -b x cat
fd=$REPLY
zpty -w x hello; w=$?; print w=$w
(( w == 0 )) && zselect -t 500 -r $fd && zpty -r x line $'*\\n'
print -r -- st=$? ${(q+)line}
zpty -d x",
		"w=0\nst=0 $'hello\\C-M\\n'\n",
		"",
	);
}

/// `zpty -w` without strings writes standard input, which obash reads whole
/// before it writes (zsh streams it and has no limit). One byte past the
/// input limit (`EngineConfig::input_limit`, 256 MiB) it writes nothing, so
/// it fails with status 1 and the limit's message: status 0 told the caller
/// a write went that never did, and it waited for the reply. A write inside
/// the limit reaches the command in the same run (its line comes back), so
/// the row cannot pass by failing every write.
#[test]
fn zsh_mod_zpty_write_past_the_input_limit_fails() {
	let dir = tempfile::tempdir().expect("temp dir");
	let big = dir.path().join("big");
	// Sparse: 256 MiB + 1 NUL bytes, read like any others.
	File::create(&big)
		.and_then(|f| f.set_len((256 << 20) + 1))
		.expect("write the input");
	let script = "zmodload zsh/zpty
zpty x cat
zpty -w x hello; print small=$?
zpty -r x line; print -r -- reply=${line%%$'\\r'*}
zpty -w x < $1; print big=$?
zpty -d x";
	let child = obash()
		.arg0("zsh")
		.args(["-f", "-c", script, "zsh"])
		.arg(&big)
		.spawn()
		.expect("spawn");
	// Reading 256 MiB can pass `output`'s 30 s on a loaded host; this bound
	// is past nextest's (4 x 60 s), the one that acts.
	let out = finish(child, Duration::from_secs(300));
	drop(dir);
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
	assert!(
		stdout.starts_with("small=0\nreply=hello\n"),
		"the write inside the limit did not reach the command, so this row proves nothing: stdout \
		 {stdout:?} stderr {stderr:?}"
	);
	assert_eq!(
		stdout, "small=0\nreply=hello\nbig=1\n",
		"a write past the limit reported success: stderr {stderr:?}"
	);
	assert_eq!(stderr, "zsh:zpty:5: input exceeds 256 MiB, the most a read keeps\n");
	assert_eq!(out.status.code(), Some(0), "stdout {stdout:?} stderr {stderr:?}");
}

/// A write to the pty that fails makes `zpty -w` fail with status 1 and no
/// message, as zsh 5.9 does once the command has ended: `ptywritestr`
/// returns `fin + 1` when nothing was written, and `ptywrite` returns 1
/// (zpty.c:730-739, 765-766). The failed write left status 0, so the caller
/// waited for the reply to a line the command never got.
///
/// The test fails the write on the pty's own fd: closed, then reopened on
/// /dev/full (`ENOSPC`). zsh refuses to close that fd ("used by shell, not
/// closed"); obash lets a script close it, and every failed write to the pty
/// takes the same path. A write to a live `cat` in the same run still comes
/// back, so the test cannot pass by failing every write.
#[test]
fn zsh_mod_zpty_failed_write_fails() {
	check(
		"zmodload zsh/zpty
zpty a cat
zpty -w a hello; print small=$?
zpty -r a line; print -r -- reply=${line%%$'\\r'*}
zpty -d a
zpty b true
fd=$REPLY
sleep 0.2
exec {fd}>&-
zpty -w b lost; print closed=$?
exec {full}>/dev/full
(( full == fd )) || print -r -- not reused: $full $fd
zpty -w b lost; print full=$?",
		"small=0\nreply=hello\nclosed=1\nfull=1\n",
		"",
	);
}
