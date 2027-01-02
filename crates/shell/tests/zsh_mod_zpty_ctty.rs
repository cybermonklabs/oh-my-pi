//! zsh/zpty: a command's externals run with its pty as their controlling
//! terminal, as under zsh 5.9, whose zpty child leads a session on the pty
//! (zpty.c: `setsid`, then `ioctl(TIOCSCTTY, 0)`) and whose `zpty -d` sends
//! `SIGHUP` to that child's process group. Through the obash binary run as
//! `zsh` (a real pty from the process host). Expected output from
//! `/bin/zsh -f -c SCRIPT` 5.9, where each `probe TAG` below is
//! `awk '{print "TAG:" ($7 != 0) ":" ($5 == $8)}' /proc/self/stat`.
//!
//! `probe TAG` prints `TAG:C:F` for itself: C is 1 where it has a
//! controlling terminal, F is 1 where its process group is that terminal's
//! foreground group. Outside zpty it shares obash's session (the process
//! host keeps externals in its own session and group) and obash leads a
//! group of its own without a terminal (the test harness gives up the
//! runner's), so there C and F are 0. Linux and macOS: elsewhere the
//! process host starts no session on the pty.

#![cfg(any(target_os = "linux", target_os = "macos"))]

mod obash_support;

use std::{
	fs,
	os::unix::{fs::PermissionsExt, process::CommandExt},
	path::Path,
};

use crate::obash_support::{obash, output};

/// The probe: `/proc/self/stat` on Linux, `ps` elsewhere.
#[cfg(target_os = "linux")]
const PROBE: &str = "#!/bin/sh
exec awk -v t=\"$1\" '{print t \":\" ($7 != 0) \":\" ($5 == $8)}' /proc/self/stat
";

/// The probe: `/proc/self/stat` on Linux, `ps` elsewhere (`??`: no
/// terminal).
#[cfg(not(target_os = "linux"))]
const PROBE: &str = "#!/bin/sh
set -- \"$1\" $(ps -o tty= -o pgid= -o tpgid= -p $$)
c=0; [ \"$2\" != '??' ] && c=1
f=0; [ \"$3\" = \"$4\" ] && f=1
echo \"$1:$c:$f\"
";

/// A directory for `PATH` with `probe` in it.
fn probe_dir() -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	let probe = dir.path().join("probe");
	fs::write(&probe, PROBE).expect("write the probe");
	fs::set_permissions(&probe, fs::Permissions::from_mode(0o755))
		.expect("make the probe executable");
	dir
}

/// Run `script` as `zsh -f -c script` with `dir` first on `PATH` and `env`
/// set: stdout, stderr, status.
fn zsh_in(dir: &Path, env: &[(&str, &str)], script: &str) -> (String, String, i32) {
	let mut cmd = obash();
	cmd.arg0("zsh")
		.args(["-f", "-c", script])
		.env("PATH", format!("{}:/usr/bin:/bin", dir.display()));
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

fn check(env: &[(&str, &str)], script: &str, stdout: &str) {
	let dir = probe_dir();
	let (out, err, status) = zsh_in(dir.path(), env, script);
	assert_eq!(out, stdout, "stdout of {script}; stderr {err:?}");
	assert_eq!(err, "", "stderr of {script}");
	assert_eq!(status, 0, "status of {script}");
}

/// An external of the command, and each of a pipeline, has the pty as its
/// controlling terminal, in the terminal's foreground group. Control: the
/// same probe outside zpty, in the same run.
#[test]
fn zsh_mod_zpty_externals_have_the_pty_as_their_terminal() {
	check(
		&[],
		"zmodload zsh/zpty
probe O
zpty z 'probe S; probe P | cat; print END'
zpty -r z out '*END*'
print -r -- ${out//$'\\r'/}
zpty -d z",
		"O:0:0\nS:1:1\nP:1:1\nEND\n",
	);
}

/// An external of the command opens the pty as `/dev/tty` (ssh's, sudo's
/// and gpg's prompts do). Control: the same open outside zpty, where obash
/// has no terminal, and a failing open in the same run.
#[test]
fn zsh_mod_zpty_externals_open_the_pty_as_dev_tty() {
	check(
		&[],
		"zmodload zsh/zpty
sh -c ': </dev/tty' 2>/dev/null && print O-TTY || print O-NOTTY
zpty z 'sh -c \": </dev/tty && echo TTY-OK\" 2>/dev/null || echo TTY-FAIL
sh -c \": </nonexistent/tty && echo TTY-OK\" 2>/dev/null || echo TTY-FAIL; print END'
zpty -r z out '*END*'
print -r -- ${out//$'\\r'/}
zpty -d z",
		"O-NOTTY\nTTY-OK\nTTY-FAIL\nEND\n",
	);
}

/// A log file `F` and a file `R` the rows' jobs write `ready` to once their
/// traps are set, in a new temporary directory: the directory, `F`, `R`.
fn logs() -> (tempfile::TempDir, String, String) {
	let dir = tempfile::tempdir().expect("temp dir");
	let path = |name: &str| {
		dir.path()
			.join(name)
			.to_str()
			.expect("a UTF-8 path")
			.to_owned()
	};
	let (log, ready) = (path("log"), path("ready"));
	(dir, log, ready)
}

/// The command ends: the kernel sends `SIGHUP` to the pty's foreground
/// group, its background job there included, as when zsh's zpty child
/// exits. The job waits (no shell message for a foreground child's death);
/// without the hangup it would log `NOHUP` after 5 s. The command ends once
/// the job set its trap (`R`). The job logs to a file, not the pty: on macOS
/// the end of the session's leader takes the pty from every process that
/// has it open. Control: `END`, printed before, reaches the reader.
#[test]
fn zsh_mod_zpty_command_end_hangs_up_its_background_job() {
	let (_dir, log, ready) = logs();
	check(
		&[
			("F", &log),
			("R", &ready),
			(
				"BGS",
				"trap \"echo HUP >>$F; exit\" HUP; echo ready >$R; sleep 5 & wait; echo NOHUP >>$F",
			),
		],
		"zmodload zsh/zpty
: >$F; : >$R
zpty z 'sh -c \"$BGS\" & for i in {1..100}; do [[ -s $R ]] && break; sleep 0.1; done; print END'
zpty -r z out '*END*'
print -r -- ${out//$'\\r'/}
for i in {1..100}; do [[ -s $F ]] && break; sleep 0.1; done
print -r -- \"$(<$F)\"
zpty -d z",
		"END\nHUP\n",
	);
}

/// A background job that ignores `SIGHUP` outlives the command: while the
/// command runs it has the pty as its terminal (B), and once the command
/// ended its session has none (A), as after zsh's zpty child exits. The
/// command ends once `B` is logged. The `B` probe is the control: the same
/// job, the same probe, reading 1.
#[test]
fn zsh_mod_zpty_command_end_takes_the_terminal_from_its_session() {
	let (_dir, log, _) = logs();
	check(
		&[("F", &log), ("BGS", "trap '' HUP; { probe B; sleep 3; probe A; echo LATE; } >$F")],
		"zmodload zsh/zpty
: >$F
zpty z 'sh -c \"$BGS\" & for i in {1..100}; do [[ -s $F ]] && break; sleep 0.1; done; print END'
zpty -r z out '*END*'
print -r -- ${out//$'\\r'/}
zpty -d z
for i in {1..100}; do [[ $(<$F) == *LATE* ]] && break; sleep 0.1; done
print -r -- \"$(<$F)\"",
		"END\nB:1:1\nA:0:0\nLATE\n",
	);
}

/// `zpty -d` sends `SIGHUP` to the command's whole process group (zsh's
/// `kill(-pid, SIGHUP)`): it reaches a grandchild there whose parent, the
/// command's external, already ended (no process the shell knows of leads
/// to it), while the command itself traps it and lives on. Without it the
/// grandchild would log `NOHUP` after 3 s. The delete comes once the
/// grandchild set its trap (`R`). Control: `outer-done`, the external's own
/// line.
#[test]
fn zsh_mod_zpty_delete_hangs_up_the_commands_group() {
	let (_dir, log, ready) = logs();
	check(
		&[
			("F", &log),
			("R", &ready),
			("OUTER", "sh -c \"$INNER\" & echo outer-done >>$F"),
			("INNER", "trap \"echo HUP >>$F; exit\" HUP; echo ready >$R; sleep 3; echo NOHUP >>$F"),
		],
		"zmodload zsh/zpty
: >$F; : >$R
zpty z 'trap : HUP; sh -c \"$OUTER\"; sleep 6'
for i in {1..100}; do [[ -s $R ]] && break; sleep 0.1; done
zpty -d z
for i in {1..100}; do [[ $(<$F) == *HUP* ]] && break; sleep 0.1; done
print -r -- \"$(<$F)\"",
		"outer-done\nHUP\n",
	);
}

/// `zpty -d`'s `SIGHUP` goes to the command's process group alone (zsh's
/// `kill(-pid, SIGHUP)`): an external that left it for a session of its
/// own (`setsid`) does not get it and logs `SURVIVED` to `F`, while the
/// same external of a second command, left in its group, logs `HUP` to
/// `G` (the control). The deletes come once both set their traps (`R`,
/// `Q`), well within their sleeps (a slow machine takes seconds to start a
/// program): the control ends at the hangup, not at its 30 s. Linux: macOS
/// has no `setsid` command.
#[cfg(target_os = "linux")]
#[test]
fn zsh_mod_zpty_delete_spares_an_external_that_left_the_group() {
	let (dir, log, ready) = logs();
	let path = |name: &str| {
		dir.path()
			.join(name)
			.to_str()
			.expect("a UTF-8 path")
			.to_owned()
	};
	let (log2, ready2) = (path("log2"), path("ready2"));
	check(
		&[
			("F", &log),
			("R", &ready),
			("G", &log2),
			("Q", &ready2),
			("BGS", "trap \"echo HUP >>$F; exit\" HUP; echo ready >$R; sleep 4; echo SURVIVED >>$F"),
			("BGC", "trap \"echo HUP >>$G; exit\" HUP; echo ready >$Q; sleep 30; echo SURVIVED >>$G"),
		],
		"zmodload zsh/zpty
: >$F; : >$R; : >$G; : >$Q
zpty s 'trap : HUP; setsid sh -c \"$BGS\"; print AFTER'
zpty c 'trap : HUP; sh -c \"$BGC\"; print AFTER'
for i in {1..100}; do [[ -s $R && -s $Q ]] && break; sleep 0.1; done
zpty -d s c
for i in {1..100}; do [[ $(<$F) == *SURVIVED* && -s $G ]] && break; sleep 0.1; done
print -r -- \"$(<$F)\" \"$(<$G)\"",
		"SURVIVED HUP\n",
	);
}

/// The command's externals report their exact statuses, an exit and a
/// signal, through the session. Control: the probe, reading the pty.
#[test]
fn zsh_mod_zpty_externals_report_exact_statuses() {
	check(
		&[],
		"zmodload zsh/zpty
zpty z 'probe S; sh -c \"exit 7\"; print st=$?; sh -c \"kill -TERM \\$\\$\"; print sig=$?; print \
		 END'
zpty -r z out '*END*'
print -r -- ${out//$'\\r'/}
zpty -d z",
		"S:1:1\nst=7\nsig=143\nEND\n",
	);
}

/// The session's leader, a host process of obash's (zsh's is the zpty
/// child itself), killed while the command runs: as when a session's leader
/// exits, the kernel sends `SIGHUP` to the pty's foreground group, so the
/// external that killed it gets it and its status comes back (3, from its
/// trap), and the next external of the command starts in a session of its
/// own, without a terminal, instead of waiting for a leader that is gone.
/// Control: the same probe before the kill reads the pty. Linux: the
/// leader's pid is the session id in `/proc/PID/stat`.
#[cfg(target_os = "linux")]
#[test]
fn zsh_mod_zpty_killed_leader_fails_over_to_a_session_of_its_own() {
	let dir = tempfile::tempdir().expect("temp dir");
	let log = dir.path().join("log");
	let log = log.to_str().expect("a UTF-8 path");
	check(
		&[
			("F", log),
			(
				"KILLER",
				"trap \"echo HUP >>$F; exit 3\" HUP; kill -KILL $(awk \"{print \\$6}\" \
				 /proc/$$/stat); sleep 5 & wait; echo NOHUP >>$F",
			),
		],
		"zmodload zsh/zpty
: >$F
zpty z 'probe B; sh -c \"$KILLER\"; print st=$?; probe A; print END'
zpty -r z out '*END*'
print -r -- ${out//$'\\r'/}
zpty -d z
print -r -- \"$(<$F)\"",
		"B:1:1\nst=3\nA:0:0\nEND\nHUP\n",
	);
}

/// macOS: the session's helper, a host process of obash's that forks the
/// command's externals (zsh's zpty child is the command itself), killed
/// while the command runs. As when a session's leader exits, the kernel
/// sends `SIGHUP` to the pty's foreground group, so the external that
/// killed it gets it (`HUP`, logged apart); its status went with the
/// helper, whose child it is, so the shell names the loss and the status is
/// 127; the next external starts in a session of its own, without a
/// terminal. The command logs to a file: the kernel takes the pty from every
/// process at the leader's end. Control: the same probe before the kill
/// reads the pty. The killer's parent is the helper.
#[cfg(target_os = "macos")]
#[test]
fn zsh_mod_zpty_killed_helper_names_the_lost_status() {
	let dir = tempfile::tempdir().expect("temp dir");
	let path = |name: &str| {
		dir.path()
			.join(name)
			.to_str()
			.expect("a UTF-8 path")
			.to_owned()
	};
	let (log, hup) = (path("log"), path("hup"));
	let probes = probe_dir();
	let script = "zmodload zsh/zpty
: >$F; : >$H
zpty z '{ probe B; sh -c \"$KILLER\"; print st=$?; probe A; print END; } >>$F 2>&1'
for i in {1..100}; do [[ $(<$F) == *END* ]] && break; sleep 0.1; done
for i in {1..100}; do [[ -s $H ]] && break; sleep 0.1; done
zpty -d z
print -r -- \"$(<$F)\"
print -r -- \"$(<$H)\"";
	let (out, err, status) = zsh_in(
		probes.path(),
		&[
			("F", &log),
			("H", &hup),
			(
				"KILLER",
				"trap \"echo HUP >>$H; exit 3\" HUP; kill -KILL $(ps -o ppid= -p $$); sleep 5 & wait; \
				 echo NOHUP >>$H",
			),
		],
		script,
	);
	// The loss, named for the command, with the shell's own prefix.
	let named = "sh: the helper that led its terminal's session ended: its exit status is lost";
	let out: String = out
		.lines()
		.map(|line| {
			if line.ends_with(named) {
				"LOST\n".to_owned()
			} else {
				format!("{line}\n")
			}
		})
		.collect();
	assert_eq!(out, "B:1:1\nLOST\nst=127\nA:0:0\nEND\nHUP\n", "stdout of {script}; stderr {err:?}");
	assert_eq!((err.as_str(), status), ("", 0), "stderr and status of {script}");
}

/// `sh -c "$FGP" sh PID` prints 1 where process PID's group is its
/// terminal's foreground group.
#[cfg(target_os = "linux")]
const FGP: &str = "awk \"{print (\\$5 == \\$8)}\" /proc/$1/stat";

/// As the Linux one, through `ps`.
#[cfg(not(target_os = "linux"))]
const FGP: &str = "ps -o pgid= -o tpgid= -p $1 | awk \"{print (\\$1 == \\$2)}\"";

/// Job control on the pty inside the command, in an interactive `zsh`
/// there (this obash): it runs in the terminal's foreground (M1), starts
/// its job in the foreground (M2), a `^Z` suspends the job (M3), `bg`
/// continues it (M4), a job suspended and brought back with `fg` is the
/// foreground again (FG), and after a `^C` ends it the shell is (M5).
/// zsh 5.9 with its own `zsh` inside. Each job forks nothing once it
/// printed its `M2` line: a `^Z` that lands between a `vfork` of `sh` and
/// the child's exec stops the child alone, and `sh` never stops (zsh 5.9
/// hangs there too).
#[test]
fn zsh_mod_zpty_interactive_shell_has_job_control_on_the_pty() {
	let dir = probe_dir();
	std::os::unix::fs::symlink(obash_support::obash_path(), dir.path().join("zsh"))
		.expect("link zsh");
	let (out, err, status) = zsh_in(
		dir.path(),
		&[
			("FGP", FGP),
			("JOBA", "echo M2:$(sh -c \"$FGP\" sh $$); exec sleep 8"),
			(
				"JOBB",
				"trap \"c=1\" CONT; c=0; sleep 10 & echo M2:$(sh -c \"$FGP\" sh $$); wait $!; [ $c = \
				 1 ] && echo FG:$(sh -c \"$FGP\" sh $$); wait $!",
			),
		],
		r#"zmodload zsh/zpty
zpty z 'zsh -fi +Z'
zpty -w z 'PS1=; PS2=; print M1:$options[monitor]:$(sh -c "$FGP" sh $$)'
zpty -r z a '*M1:*'$'\n'
zpty -w z 'sh -c "$JOBA"'
zpty -r z b '*M2:*'$'\n'
zpty -w -n z $'\x1a'
zpty -w z 'print M3:${#jobstates}:${jobstates[1]%%:*}'
zpty -r z c '*M3:*'$'\n'
zpty -w z 'bg; print M4:${jobstates[1]%%:*}; kill %1'
zpty -r z d '*M4:*'$'\n'
zpty -w z 'sh -c "$JOBB"'
zpty -r z e '*M2:*'$'\n'
zpty -w -n z $'\x1a'
zpty -w z fg
zpty -r z f '*FG:*'$'\n'
zpty -w -n z $'\x03'
zpty -w z 'print M5:$?:$(sh -c "$FGP" sh $$)'
zpty -r z g '*M5:*'$'\n'
zpty -w z exit
setopt extendedglob
for l in ${(f)${:-$a$b$c$d$e$f$g}}; do
  [[ $l == (#b)*((M<1-5>|FG):[^$'\r']#)* ]] && print -r -- $match[1]
done
zpty -d z"#,
	);
	assert_eq!(
		(out.as_str(), err.as_str(), status),
		("M1:on:1\nM2:1\nM3:1:suspended\nM4:running\nM2:1\nFG:1\nM5:130:1\n", "", 0),
		"the inner shell's job control on the pty"
	);
}
