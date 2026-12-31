//! Traps must receive signals sent to the real obash process, not just vpids.

#![cfg(unix)]

mod obash_support;

use std::{io, os::unix::process::CommandExt, time::Duration};

use crate::obash_support::{command, finish, obash, output};

#[test]
fn external_signal_runs_trap_in_a_busy_function() {
	let script = "trap 'echo trapped; return 23' USR1; f() { while :; do :; done; }; /bin/sh -c \
	              'kill -USR1 \"$1\"' _ \"$$\" & f; echo status=$?";
	let child = obash().args(["-c", script]).spawn().unwrap();
	// A trap that does not interrupt the busy function fails it here.
	let out = finish(child, Duration::from_secs(5));
	assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
	assert_eq!(out.stdout, b"trapped\nstatus=23\n");
}

/// A signal that comes while a foreground command runs is trapped after the
/// command ends. The foreground command sends the signal to the shell
/// itself (`$$` is the shell's pid, expanded before the command starts)
/// and goes on: the signal is pending while the command still runs, with
/// nothing to wait for, so a loaded machine cannot send it before the
/// command starts or after the shell has exited.
#[test]
fn trapped_signal_waits_for_foreground_command() {
	let out = output(obash().args([
		"-c",
		"trap 'echo trapped' USR1; /bin/sh -c \"/bin/kill -USR1 $$; echo child\"; echo done",
	]));
	assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
	assert_eq!(out.stdout, b"child\ntrapped\ndone\n");
}

#[test]
fn signals_ignored_on_entry_remain_ignored() {
	let out = output(command("/bin/sh").args([
		"-c",
		"trap '' USR1; exec \"$1\" -c \"$2\"",
		"_",
		obash_support::obash_path(),
		"trap 'echo wrong' USR1; kill -USR1 $$; echo survived; trap -p USR1",
	]));
	assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
	assert_eq!(out.stdout, b"survived\ntrap -- '' SIGUSR1\n");
}

#[test]
fn inherited_sigpipe_ignore_cannot_be_overridden() {
	let out = output(command("/bin/sh").args([
		"-c",
		"trap '' PIPE; exec \"$1\" -c \"$2\"",
		"_",
		obash_support::obash_path(),
		"trap 'echo wrong' PIPE; kill -PIPE $$; trap -p PIPE; echo survived",
	]));
	assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
	assert_eq!(out.stdout, b"trap -- '' SIGPIPE\nsurvived\n");
}

#[test]
fn sigpipe_with_default_disposition_can_be_trapped() {
	let mut cmd = obash();
	cmd.args(["-c", "trap 'echo caught' PIPE; kill -PIPE $$; echo survived"]);
	// SAFETY: the child restores the signal disposition before exec.
	unsafe {
		cmd.pre_exec(|| {
			if libc::signal(libc::SIGPIPE, libc::SIG_DFL) == libc::SIG_ERR {
				Err(io::Error::last_os_error())
			} else {
				Ok(())
			}
		});
	}
	let out = output(&mut cmd);
	assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
	assert_eq!(out.stdout, b"caught\nsurvived\n");
}

#[test]
fn ignored_traps_are_inherited_by_external_programs() {
	let out =
		output(obash().args(["-c", "trap '' USR1; /bin/sh -c 'kill -USR1 $$; echo inherited'"]));
	assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
	assert_eq!(out.stdout, b"inherited\n");
}

/// A signal trapped while the shell waits for a foreground command is held
/// until that command ends, also when a background job sends it and the
/// shell reaps that job while it waits. The job sends the signal only once
/// the foreground command has made its mark (so the shell already waits for
/// it), and the foreground command ends only once the job is gone (`kill -0`
/// fails once the shell has reaped it), so both the signal and the reap come
/// inside the wait on any machine.
#[test]
fn trapped_signal_waits_for_foreground_command_across_a_background_reap() {
	let out = output(obash().args([
		"-c",
		"trap 'echo trapped' USR1; m=${TMPDIR:-/tmp}/obash-trap-mark.$$; /bin/sh -c 'until [ -e \
		 \"$1\" ]; do sleep 0.01; done; kill -USR1 \"$2\"' _ \"$m\" $$ & p=$!; /bin/sh -c ': > \
		 \"$1\"; while kill -0 \"$2\" 2>/dev/null; do sleep 0.01; done; echo child' _ \"$m\" \
		 \"$p\"; rm -f \"$m\"; echo done",
	]));
	assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
	assert_eq!(out.stdout, b"child\ntrapped\ndone\n");
}
