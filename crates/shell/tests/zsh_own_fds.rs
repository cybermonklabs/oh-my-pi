//! zsh's own descriptors: zsh 5.9 moves its input (`SHIN`: a `-c`
//! string's `/dev/null`, a script file), the file of each `source` under
//! way and a `ztcp` listener to the lowest free fd at 10 or above
//! (`movefd`) and marks them internal. A `{var}` redirection or a module
//! gets the next one, `{var}>&-` does not close them, no program inherits
//! them, and a builtin zsh forks (a pipeline's element, `&`) or a process
//! substitution closes them (`closem`), where a subshell keeps them.
//! Through the obash binary run as `zsh` in a new directory, with a `zsh`
//! first on `PATH` that is obash too. Expected output from zsh 5.9 (`zsh
//! -f -c SCRIPT`, the same setup); each row has a control that held before
//! these changes, or that shows the fault it names can be seen.

#![cfg(unix)]

mod obash_support;

use std::{
	fs,
	os::unix::process::CommandExt,
	path::Path,
	process::{Command, Stdio},
};

use crate::obash_support::{obash, obash_path, output};

/// How obash reads its commands.
enum Input<'a> {
	/// `zsh ARGS -c SCRIPT`.
	String(&'a str),
	/// `zsh ARGS FILE`, FILE holding the script.
	File(&'a str),
	/// `zsh ARGS <FILE`, FILE holding the script.
	Stdin(&'a str),
}

/// Run obash as `zsh` with `args` and `input` in `dir`, with `D` the
/// directory, `$dir/bin` (where `zsh` is obash) first on `PATH` and `env`
/// set: stdout, stderr, status.
fn zsh_in(
	dir: &Path,
	args: &[&str],
	input: Input<'_>,
	env: &[(&str, &str)],
) -> (String, String, i32) {
	let bin = dir.join("bin");
	if !bin.exists() {
		fs::create_dir(&bin).expect("bin directory");
		std::os::unix::fs::symlink(obash_path(), bin.join("zsh")).expect("zsh link");
	}
	let mut cmd: Command = obash();
	cmd.arg0("zsh")
		.current_dir(dir)
		.args(args)
		.env("D", dir)
		.env("PATH", format!("{}:/usr/bin:/bin", bin.display()));
	for (name, value) in env {
		cmd.env(name, value);
	}
	match input {
		Input::String(script) => {
			cmd.args(["-c", script]);
		},
		Input::File(script) => {
			let file = dir.join("script");
			fs::write(&file, script).expect("write the script");
			cmd.arg(&file);
		},
		Input::Stdin(script) => {
			let file = dir.join("script");
			fs::write(&file, script).expect("write the script");
			cmd.stdin(Stdio::from(fs::File::open(&file).expect("open the script")));
		},
	}
	let out = output(&mut cmd);
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status.code().unwrap_or(-1),
	)
}

/// `zsh -f -c script` in a new directory.
fn zsh(script: &str) -> (String, String, i32) {
	let dir = tempfile::tempdir().expect("temp dir");
	zsh_in(dir.path(), &["-f"], Input::String(script), &[])
}

/// `script` prints `stdout` with no stderr and status 0.
fn check(script: &str, stdout: &str) {
	let (out, err, status) = zsh(script);
	assert_eq!(out, stdout, "stdout of {script}; stderr {err:?}");
	assert_eq!(err, "", "stderr of {script}");
	assert_eq!(status, 0, "status of {script}");
}

/// A TCP port nothing listens on right now (another process may take it
/// before the script listens: [`on_free_ports`] retries).
fn free_port() -> u16 {
	let l = std::net::TcpListener::bind(("0.0.0.0", 0)).expect("bind a probe");
	l.local_addr().expect("probe address").port()
}

/// Run `script` with `$PORT` and `$PORT2` free ports, again on new ports
/// when a listen of the script lost its port (`could not bind`), at most 5
/// times.
fn on_free_ports(script: &str) -> (String, String, i32) {
	let mut lost = Vec::new();
	for _ in 0..5 {
		let (port, port2) = (free_port().to_string(), free_port().to_string());
		let dir = tempfile::tempdir().expect("temp dir");
		let run =
			zsh_in(dir.path(), &["-f"], Input::String(script), &[("PORT", &port), ("PORT2", &port2)]);
		if run.1.contains("could not bind") {
			lost.push(run.1);
			continue;
		}
		return run;
	}
	panic!("the script lost its ports 5 times: {lost:?}");
}

/// A `-c` string and a script file hold 10 as `SHIN`, so the first
/// `{var}` gets 11 and a closed one is handed out again; commands read
/// from standard input leave 10 free (control). A nested `zsh` does not
/// inherit the shell's (close-on-exec).
#[test]
fn zsh_own_fds_shell_input_holds_10() {
	check(
		"exec {f}>/dev/null {g}>/dev/null; print $f $g; exec {f}>&-; exec {h}>/dev/null; print h=$h",
		"11 12\nh=11\n",
	);
	let script = "exec {f}>/dev/null; print f=$f\n";
	for (input, stdout) in [
		(Input::File(script), "f=11\n"),
		(Input::Stdin(script), "f=10\n"),
		(Input::String("zsh -f -c 'exec {f}>/dev/null; print f=$f'"), "f=11\n"),
	] {
		let dir = tempfile::tempdir().expect("temp dir");
		let (out, err, status) = zsh_in(dir.path(), &["-f"], input, &[]);
		assert_eq!((out.as_str(), err.as_str(), status), (stdout, "", 0));
	}
}

/// The file of each `source` under way holds the next fd while it runs.
#[test]
fn zsh_own_fds_sourced_file_holds_one_while_it_runs() {
	check(
		"print -r -- 'exec {f}>/dev/null; print f=$f' >s
print -r -- 'source s; exec {f}>/dev/null; print f=$f' >t
. ./t; exec {f}>/dev/null; print f=$f",
		"f=13\nf=12\nf=11\n",
	);
}

/// A builtin zsh forks (a pipeline's element, `&`) has none of them, so
/// its first free fd is 10; a subshell and a brace group in a pipeline
/// (control) keep them.
#[test]
fn zsh_own_fds_a_builtin_zsh_forks_closes_them() {
	check(
		"zmodload zsh/net/socket
zsocket -l a; print a=$REPLY
zsocket -v -l b | sed 's/.* fd /b=/'
( zsocket -l c; print c=$REPLY )
{ zsocket -l d; print d=$REPLY } | cat
{ zsocket -v -l e & wait } | sed 's/.* fd /e=/'",
		"a=11\nb=10\nc=12\nd=12\ne=10\n",
	);
}

/// A process substitution's body has none of them (`closem`), a command
/// substitution's keeps them (control).
#[test]
fn zsh_own_fds_process_substitution_closes_them() {
	check(
		"cat <(exec {f}>/dev/null; print f=$f); cat =(exec {f}>/dev/null; print f=$f)
print $(exec {f}>/dev/null; print f=$f)",
		"f=10\nf=10\nf=11\n",
	);
}

/// `{var}>&-` does not close one of them (`SHIN`, a zpty master), and says
/// so; a user's fd closes (control, [`zsh_own_fds_shell_input_holds_10`]).
#[test]
fn zsh_own_fds_are_not_closed_by_a_variable_close() {
	check(
		"f=10; { exec {f}>&- } 2>&1; print r=$?
zmodload zsh/zpty; zpty z cat; m=$REPLY; print m=$m
{ exec {m}>&- } 2>&1; print r=$?; zpty -d z",
		"zsh:1: file descriptor 10 used by shell, not closed\nr=1\nm=11\nzsh:3: file descriptor 11 \
		 used by shell, not closed\nr=1\n",
	);
}

/// `zsocket -d N` refuses an fd the shell uses (its `SHIN`, a socket it
/// holds) and takes a free one: 20 and 30 are free (the control; they were
/// refused while the check saw the socket its own connect had put there).
#[test]
fn zsh_own_fds_zsocket_d_refuses_only_used_fds() {
	let (out, err, status) = zsh(
		"zmodload zsh/net/socket
zsocket -l s; L=$REPLY; zsocket s; C=$REPLY; zsocket -a $L; A=$REPLY; print L=$L C=$C A=$A
zsocket -d 20 s; print r=$?; zsocket -d 30 s; print r=$?
zsocket -d $L s; print r=$?; zsocket -d 10 s; print r=$?",
	);
	assert_eq!(out, "L=11 C=3 A=4\nr=0\nr=0\nr=1\nr=1\n", "stderr {err:?}");
	assert_eq!(
		err,
		"zsh:zsocket:4: file descriptor 11 is in use by the shell\nzsh:zsocket:4: file descriptor \
		 10 is in use by the shell\n"
	);
	assert_eq!(status, 0);
}

/// A `ztcp` listener opened without `-d` is the shell's: a builtin zsh
/// forks starts at 10 without it, a program does not inherit it, and a
/// forked `ztcp -a` on it finds no fd. With `-d` it is the module's, which
/// a program inherits (control).
#[test]
fn zsh_own_fds_ztcp_listener_is_the_shells() {
	let (out, err, status) = on_free_ports(
		"zmodload zsh/net/tcp
ztcp -v -l $PORT | sed 's/.* fd /l=/'
ztcp -l $PORT; L=$REPLY; ztcp -d 21 -l $PORT2; print L=$L
/bin/sh -c \"test -e /dev/fd/$L && echo open || echo closed; test -e /dev/fd/21 && echo open21 || \
		 echo closed21\"
ztcp 127.0.0.1 $PORT; ztcp -a $L | cat; print p=$pipestatus; ztcp -c",
	);
	assert_eq!(out, "l=10\nL=11\nclosed\nopen21\np=1 0\n", "stderr {err:?}");
	assert_eq!(err, "zsh:ztcp:5: could not accept connection: bad file descriptor\n");
	assert_eq!(status, 0);
}

/// The sockets of `zsocket` and the connections of `ztcp` are the user's:
/// a builtin zsh forks writes to them (guard).
#[test]
fn zsh_own_fds_module_connections_stay_in_a_forked_builtin() {
	let (out, err, status) = on_free_ports(
		"zmodload zsh/net/socket zsh/net/tcp
zsocket -l s; L=$REPLY; zsocket s; C=$REPLY; zsocket -a $L; A=$REPLY
print -u $C x | cat; print p=$pipestatus; read -t 1 -u $A v; print v=$v
print -u $A z | cat; read -t 1 -u $C w; print w=$w
ztcp -l $PORT; TL=$REPLY; ztcp 127.0.0.1 $PORT; TC=$REPLY; ztcp -a $TL; TA=$REPLY
print -u $TC y | cat; read -t 1 -u $TA u; print u=$u; ztcp -c",
	);
	assert_eq!(out, "p=0 0\nv=x\nw=z\nu=y\n", "stderr {err:?}");
	assert_eq!(err, "");
	assert_eq!(status, 0);
}

/// `SHIN` is open for reading only: `print -u 10` is a bad mode, named by
/// the duplicate zsh makes (3), and in a builtin zsh forks there is no fd
/// 10. So is any fd open for reading (a here-string, `<` a file), the
/// control; a script file's `SHIN` reads no more.
#[test]
fn zsh_own_fds_shell_input_is_read_only() {
	let (out, err, status) = zsh(
		"print -u 10 x; print r=$?; print -u 10 x | cat; print p=$pipestatus
print -u 3 x 3<<<foo; print r=$?; exec 4</dev/null; print -u 4 y; print r=$?",
	);
	assert_eq!(out, "r=1\np=1 0\nr=1\nr=1\n", "stderr {err:?}");
	assert_eq!(
		err,
		"zsh:print:1: bad mode on fd 3\nzsh:print:1: bad file number: 10\nzsh:print:2: bad mode on \
		 fd 4\nzsh:print:2: bad mode on fd 3\n"
	);
	assert_eq!(status, 0);
	let dir = tempfile::tempdir().expect("temp dir");
	let (out, err, status) = zsh_in(
		dir.path(),
		&["-f"],
		Input::File("print -u 10 x; print r=$?; read -u 10 v; print v=$? $v\n"),
		&[],
	);
	assert_eq!(out, "r=1\nv=1\n", "stderr {err:?}");
	assert_eq!(err, format!("{}:print:1: bad mode on fd 3\n", dir.path().join("script").display()));
	assert_eq!(status, 0);
}

/// The startup files run before `SHIN` moves up: inside `.zshenv` the
/// file being sourced holds 10, so its `{var}` gets 11, and the `-c`
/// string or script file after it gets 12 (that fd still open, `SHIN` at
/// 10); commands from standard input, 10 (control).
#[test]
fn zsh_own_fds_startup_files_run_before_the_shell_input_moves() {
	let script = "exec {g}>/dev/null; print g=$g\n";
	for (input, stdout) in [
		(Input::String(script), "env=11\ng=12\n"),
		(Input::File(script), "env=11\ng=12\n"),
		(Input::Stdin(script), "env=11\ng=10\n"),
	] {
		let dir = tempfile::tempdir().expect("temp dir");
		fs::write(dir.path().join(".zshenv"), "exec {f}>/dev/null; print env=$f\n")
			.expect("write .zshenv");
		let zdotdir = dir.path().display().to_string();
		let (out, err, status) = zsh_in(dir.path(), &["-d"], input, &[("ZDOTDIR", &zdotdir)]);
		assert_eq!((out.as_str(), err.as_str(), status), (stdout, "", 0));
	}
}
