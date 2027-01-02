//! zsh/zpty: a command runs in a subshell that is zsh 5.9's zpty child, a
//! fork without `entersubsh` (zpty.c:342-436). It keeps the shell's traps
//! and runs them as its own, its `$$` and `$PPID` are its own pid and its
//! parent's (zpty.c:348-349), and it ends through `zexit` (zpty.c:436): the
//! `EXIT` trap, then the `zshexit` hooks. The shell reaps it on the
//! `SIGCHLD` it handles after a builtin, so a builtin run that saw its end
//! still reports it as running. A builtin that zsh forks as a simple
//! command (a pipeline's element, `&`, `coproc`) has no master: zsh closes
//! its internal descriptors there. Through the obash binary run as `zsh`.
//! Expected output from `/bin/zsh -f -c SCRIPT` 5.9; each row has a
//! control, a case of the same shape that held before these changes.

#![cfg(unix)]

mod obash_support;

use std::os::unix::process::CommandExt;

use crate::obash_support::{obash, output};

/// Run `script` as `zsh -f -c script`, with `D` a new directory: stdout,
/// stderr, status.
fn zsh(script: &str) -> (String, String, i32) {
	zsh_env(script, &[])
}

/// [`zsh`] with `env` set too.
fn zsh_env(script: &str, env: &[(&str, &str)]) -> (String, String, i32) {
	let dir = tempfile::tempdir().expect("temp dir");
	let mut cmd = obash();
	cmd.arg0("zsh")
		.args(["-f", "-c", script])
		.env("D", dir.path());
	for (name, value) in env {
		cmd.env(name, value);
	}
	let out = output(&mut cmd);
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status.code().unwrap_or(-1),
	)
}

/// Each of `cases` (script, zsh 5.9's stdout) prints what zsh does, with
/// no stderr and status 0.
fn check(cases: &[(&str, &str)]) {
	for (script, stdout) in cases {
		let (out, err, status) = zsh(script);
		assert_eq!(out, *stdout, "stdout of {script}; stderr {err:?}");
		assert_eq!(err, "", "stderr of {script}");
		assert_eq!(status, 0, "status of {script}");
	}
}

/// The command's end runs the `zshexit` hooks (the function, then
/// `zshexit_functions`) with its last status, after its own `EXIT` trap,
/// and once: not in a subshell of its own. Control: an `exit` in the
/// command, which ran the hooks before.
#[test]
fn zsh_mod_zpty_command_ends_through_zexit() {
	check(&[
		(
			r"zmodload zsh/zpty; zshexit(){ print HOOK; }; zpty p 'print BODY; exit 3'; zpty -r p a; zpty -r p b; zpty -r p c; print -r -- ${(q+)a} ${(q+)b} ${(q+)c}; zpty -d p",
			"$'BODY\\C-M\\n' $'HOOK\\C-M\\n' ''\nHOOK\n",
		),
		(
			r"zmodload zsh/zpty; zshexit(){ print HOOK; }; zpty p 'print BODY'; zpty -r p a; zpty -r p b; print -r -- ${(q+)a} ${(q+)b}; zpty -d p",
			"$'BODY\\C-M\\n' $'HOOK\\C-M\\n'\nHOOK\n",
		),
		(
			r"zmodload zsh/zpty; zshexit(){ print HOOK $?; }; zshexit_functions=(g); g(){ print G $?; }; zpty p 'print BODY; false'; zpty -r p a; zpty -r p b; zpty -r p c; print -r -- ${(q+)a} ${(q+)b} ${(q+)c}; zpty -d p",
			"$'BODY\\C-M\\n' $'HOOK 1\\C-M\\n' $'G 1\\C-M\\n'\nHOOK 0\nG 0\n",
		),
		(
			r#"zmodload zsh/zpty; trap 'print TRAP' EXIT; zshexit(){ print HOOK; }; zpty p 'trap "print CT" EXIT; print BODY'; zpty -r p a; zpty -r p b; zpty -r p c; print -r -- ${(q+)a} ${(q+)b} ${(q+)c}; zpty -d p"#,
			"$'BODY\\C-M\\n' $'CT\\C-M\\n' $'HOOK\\C-M\\n'\nTRAP\nHOOK\n",
		),
	]);
}

/// The command keeps the traps the shell runs and runs them as its own: a
/// signal trap (the signal sent to its own pid, read from zsh/system rather
/// than `$$`), the shell's `EXIT` trap and a function's `EXIT` trap (the
/// function that ran `zpty`). Control: a `ZERR` trap, which every subshell
/// keeps.
#[test]
fn zsh_mod_zpty_command_keeps_the_shells_traps() {
	check(&[
		(
			r"zmodload zsh/zpty; trap 'print ERR' ZERR; zpty p 'false; print BODY'; zpty -r p a; zpty -r p b; zpty -r p c; print -r -- ${(q+)a} ${(q+)b} ${(q+)c}; zpty -d p",
			"ERR\n$'ERR\\C-M\\n' $'BODY\\C-M\\n' ''\n",
		),
		(
			r"zmodload zsh/zpty zsh/system; trap 'print USR1' USR1; zpty p 'kill -USR1 $sysparams[pid]; print BODY'; zpty -r p a; zpty -r p b; zpty -r p c; print -r -- ${(q+)a} ${(q+)b} ${(q+)c}; zpty -d p",
			"$'USR1\\C-M\\n' $'BODY\\C-M\\n' ''\n",
		),
		(
			r"zmodload zsh/zpty; trap 'print TRAP' EXIT; zpty p 'print BODY'; zpty -r p a; zpty -r p b; zpty -r p c; print -r -- ${(q+)a} ${(q+)b} ${(q+)c}; zpty -d p",
			"$'BODY\\C-M\\n' $'TRAP\\C-M\\n' ''\nTRAP\n",
		),
		(
			r"zmodload zsh/zpty; f(){ trap 'print FEXIT' EXIT; zpty p 'print BODY'; zpty -r p a; zpty -r p b; print -r -- ${(q+)a} ${(q+)b}; zpty -d p; }; f",
			"$'BODY\\C-M\\n' $'FEXIT\\C-M\\n'\nFEXIT\n",
		),
	]);
}

/// In the command `$$` is its own pid and `$PPID` the shell's `$$`; a `( … )`
/// of the command and a command substitution there keep both. The row
/// prints, as 0 or 1: command `$$` == shell `$$`, command `$PPID` == shell
/// `$$`, subshell `$$` == command `$$`, subshell `$PPID` == shell `$$`,
/// substitution `$PPID` == shell `$$`. Control: outside zpty, a subshell and
/// a substitution keep the shell's `$PPID`.
#[test]
fn zsh_mod_zpty_command_has_its_own_pid_and_the_shells_as_ppid() {
	check(&[
		(
			"p=$PPID; print -r -- $(( p == $(print -r -- $PPID) )) $( (print -r -- $(( p == PPID ))) \
			 )",
			"1 1\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print -r -- $$ $PPID; (print -r -- $$ $PPID); print -r -- $(print -r -- $PPID); sleep 1'; zpty -r p a; zpty -r p b; zpty -r p c; a=${a%$'\r\n'}; b=${b%$'\r\n'}; c=${c%$'\r\n'}; set -- ${=a} ${=b} $c; print $(( $1 == $$ )) $(( $2 == $$ )) $(( $3 == $1 )) $(( $4 == $$ )) $(( $5 == $$ )); zpty -d p",
			"0 1 1 1 1\n",
		),
	]);
}

/// zsh reaps the command on the `SIGCHLD` it handles after a builtin: a
/// run of `zpty -r`, `zpty -t` or the list that waited for the command's
/// end still finds it (`kill(pid, 0)`), so `-r` returns 1, `-t` 0 and the
/// list its pid; the next run finds it finished (2, 1, `(finished)`); a
/// list that waited for two commands' ends reports both. The list goes to
/// a file and its pid to `N`. Controls: a command that ended
/// during an earlier `sleep`, which every run finds finished.
#[test]
fn zsh_mod_zpty_command_ended_in_a_builtin_is_reaped_after_it() {
	check(&[
		(
			r"zmodload zsh/zpty; zpty p 'sleep 0.5'; sleep 1.5; zpty -r p a; print r=$?; zpty -t p; print t=$?; zpty; zpty -d p",
			"r=2\nt=1\n(finished) p: 'sleep 0.5'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'true'; sleep 1; zpty; zpty -t p; print t=$?; zpty -d p",
			"(finished) p: true\nt=1\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'sleep 1'; zpty -r p a; print r=$? ${(q+)a}; zpty -r p a; print r=$? ${(q+)a}; zpty -t p; print t=$?; zpty; zpty -d p",
			"r=1 ''\nr=2 ''\nt=1\n(finished) p: 'sleep 1'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'sleep 1'; zpty -t p; print t=$?; zpty -t p; print t=$?; zpty; zpty -d p",
			"t=0\nt=1\n(finished) p: 'sleep 1'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'sleep 1'; zpty -r p a '*x*'; print r=$? ${(q+)a}; zpty -r p a '*x*'; print r=$?; zpty -d p",
			"r=1 ''\nr=2\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; zpty -r p a; zpty >$D/o; sed 's/^([0-9][0-9]*)/(N)/' $D/o; zpty -d p",
			"(N) p: 'print hi; sleep 1'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'sleep 1'; zpty >$D/o; zpty >>$D/o; zpty -t p; print t=$? >>$D/o; sed 's/^([0-9][0-9]*)/(N)/' $D/o; zpty -d p",
			"(N) p: 'sleep 1'\n(finished) p: 'sleep 1'\nt=1\n",
		),
		(
			r"zmodload zsh/zpty; zpty a 'sleep 1'; zpty b 'sleep 0.2'; zpty >$D/o; zpty >>$D/o; sed 's/^([0-9][0-9]*)/(N)/' $D/o; zpty -d",
			"(N) b: 'sleep 0.2'\n(N) a: 'sleep 1'\n(finished) b: 'sleep 0.2'\n(finished) a: 'sleep \
			 1'\n",
		),
	]);
}

/// A builtin that zsh forks as a simple command (a pipeline's element not
/// run in the shell, an async command, a coprocess; `builtin` too) closes
/// the shell's internal descriptors first (`closem(FDT_INTERNAL)`,
/// exec.c:4025), the masters among them: its `zpty -r` returns 1, the
/// output stays for the shell, and its list finds the command running (no
/// read waits for the end), so the shell's next list still has its pid.
/// Controls: a `( … )`, a command substitution, a `{ … }` element, a
/// function element and the last element (run in the shell) read the
/// output.
#[test]
fn zsh_mod_zpty_forked_builtin_has_no_master() {
	check(&[
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; ( zpty -r p a; print r=$? ${(q+)a} ); zpty -d p",
			"r=0 $'hi\r\n'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; print -r -- ${(q+)$(zpty -r p)}; zpty -d p",
			"$'hi\\C-M'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; { zpty -r p; } | cat; print r=$pipestatus; zpty -d p",
			"hi\r\nr=0 0\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; f(){ zpty -r p; }; f | cat; print r=$pipestatus; zpty -d p",
			"hi\r\nr=0 0\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; print x | zpty -r p a; print r=$pipestatus ${(q+)a}; zpty -d p",
			"r=0 0 $'hi\r\n'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; zpty -r p | cat; print r=$pipestatus; zpty -d p",
			"r=1 0\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; builtin zpty -r p | cat; print r=$pipestatus; zpty -d p",
			"r=1 0\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; zpty -r p a | cat; print r=$pipestatus; zpty -r p a; print r=$? ${(q+)a}; zpty -d p",
			"r=1 0\nr=0 $'hi\r\n'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; zpty -r p a & wait $!; print r=$?; zpty -r p a; print r=$? ${(q+)a}; zpty -d p",
			"r=1\nr=0 $'hi\r\n'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'print hi; sleep 1'; coproc zpty -r p; read -p x; print -r -- r=${(q+)x}; wait; zpty -r p a; print r=$? ${(q+)a}; zpty -d p",
			"r=''\nr=0 $'hi\r\n'\n",
		),
		(
			r"zmodload zsh/zpty; zpty p 'sleep 1'; zpty | sed 's/^([0-9][0-9]*)/(N)/'; zpty >$D/o; sed 's/^([0-9][0-9]*)/(N)/' $D/o; zpty -d p",
			"(N) p: 'sleep 1'\n(N) p: 'sleep 1'\n",
		),
	]);
}

/// zsh's zpty child closes the shell's own descriptors and the module's
/// (`closem(FDT_UNUSED, 0)`, zpty.c:410: `SHIN`, the masters, a `ztcp`
/// listener) and moves the pty up as its `SHTTY` (`init_io`, zpty.c:415),
/// so its first `{var}` gets 11. The user's descriptors stay: a `ztcp`
/// connection and a `zsocket` socket it writes to (control), and the
/// command's pty is its terminal (control).
#[test]
fn zsh_mod_zpty_command_keeps_only_the_users_descriptors() {
	check(&[(
		r"zmodload zsh/zpty; zpty z '[[ -t 0 ]] && print T0; [[ -n $TTY && $TTY == $(tty) ]] && print TTYOK; exec {f}>/dev/null; print f=$f; print END'; zpty -r z a '*END*'; print -r -- ${a//$'\r'/}; zpty -d z",
		"T0\nTTYOK\nf=11\nEND\n",
	)]);
	let script = r#"zmodload zsh/zpty zsh/net/tcp zsh/net/socket
ztcp -l $PORT; L=$REPLY; ztcp 127.0.0.1 $PORT; C=$REPLY; ztcp -a $L; A=$REPLY
zsocket -l $D/s; SL=$REPLY; zsocket $D/s; SC=$REPLY; zsocket -a $SL; SA=$REPLY
exec {g}>/dev/null
zpty z "print -u $C x; print rt=\$?; print -u $SC y; print rs=\$?; exec {f}>/dev/null; print f=\$f; print END"
zpty -r z out '*END*'
print -r -- "${out//$'\r'/}"
read -t 1 -u $A v; print v=$v
read -t 1 -u $SA w; print w=$w
zpty -d z; ztcp -c"#;
	let mut lost = Vec::new();
	for _ in 0..5 {
		let port = std::net::TcpListener::bind(("0.0.0.0", 0))
			.and_then(|l| l.local_addr())
			.expect("probe a port")
			.port()
			.to_string();
		let (out, err, status) = zsh_env(script, &[("PORT", &port)]);
		if err.contains("could not bind") {
			lost.push(err);
			continue;
		}
		assert_eq!(out, "rt=0\nrs=0\nf=11\nEND\nv=x\nw=y\n", "stderr {err:?}");
		assert_eq!(err, "");
		assert_eq!(status, 0);
		return;
	}
	panic!("the script lost its port 5 times: {lost:?}");
}

/// `read -d` and `read -s` in the command turn line editing and echo off
/// on its pty (`SHTTY`) for the read: `read -d x` returns at the `x`
/// without a newline, and `read -s` does not echo. In a builtin zsh forks
/// (a pipeline's element) there is no `SHTTY`: both stay in line mode and
/// echo (controls), as `read -k` and `read -q` still change the terminal
/// there (control: zsh opens `/dev/tty` for them).
#[test]
fn zsh_mod_zpty_read_sets_the_modes_of_its_pty() {
	check(&[
		(
			r#"zmodload zsh/zpty; zpty -e z 'print READY; read -d x v; print "[got=$v]"'; zpty -r z a '*READY*'; zpty -w -n z abx; sleep 1; zpty -r -t z b; r=$?; print -r -- "r=$r ${(q)b}"; zpty -w z q; zpty -r z c '*\]*'; print -r -- "${(q)c}"; zpty -d z"#,
			"r=0 $'\\r'$'\\n'\nabx\\[got=ab\\]\n",
		),
		(
			r#"zmodload zsh/zpty; zpty -e z 'print READY; read -d x v | cat; print "[end]"'; zpty -r z a '*READY*'; zpty -w -n z abx; sleep 1; zpty -r -t z b '*\]*'; r=$?; print -r -- "r=$r ${(q)b}"; zpty -w z q; zpty -r z c '*\]*'; print -r -- "${(q)c}"; zpty -d z"#,
			"r=0 $'\\r'$'\\n'abx\nq$'\\r'$'\\n'\\[end\\]\n",
		),
		(
			r#"zmodload zsh/zpty; zpty -e z 'print READY; read -s v; print "[got=$v]"; read -s w | cat; print "[end]"'; zpty -r z a '*READY*'; zpty -w z secret; zpty -r z b '*\]*'; zpty -w z hidden; zpty -r z c '*\]*'; print -r -- "${(q)b} ${(q)c}"; zpty -d z"#,
			"$'\\r'$'\\n'\\[got=secret\\] $'\\r'$'\\n'hidden$'\\r'$'\\n'\\[end\\]\n",
		),
		(
			r#"zmodload zsh/zpty; zpty -e z 'print READY; read -k c; print "[got=$c]"; read -k d | cat; print "[end]"; read -q e; print "[q=$e $?]"'; zpty -r z a '*READY*'; zpty -w -n z k; zpty -r z b '*\]*'; zpty -w -n z m; zpty -r z c '*\]*'; zpty -w -n z y; zpty -r z d '*\]*'; print -r -- "${(q)b} ${(q)c} ${(q)d}"; zpty -d z"#,
			"$'\\r'$'\\n'k\\[got=k\\] $'\\r'$'\\n'm\\[end\\] $'\\r'$'\\n'y\\[q=y\\ 0\\]\n",
		),
	]);
}
