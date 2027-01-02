//! zsh's `zselect` on descriptors of the operating system answers as zsh
//! 5.9's `select(2)` does, as the operating system finds them, one row per
//! platform where they differ. A FIFO's read end is never writable on
//! Linux, and on macOS writable while the FIFO has room (macOS' `select`
//! finds every end of a FIFO writable then). On Linux a FIFO end whose
//! FIFO is full is not writable, also one open both ways, though an empty
//! write to it succeeds (GNU `dd` fills the FIFO, `oflag=nonblock`); and a
//! write end asked for reading waits, then wakes once the FIFO's last
//! reader leaves (an error, which `select` counts as readable; macOS'
//! `select` reports none). A background job's wait on an open file it
//! shares with the shell is its own: the shell's `zselect` on that file
//! meanwhile, one that answers at once or one that times out, leaves it,
//! so the byte the shell writes next wakes the job. Control: `/dev/null`
//! is writable, an end open both ways is writable while the FIFO has room,
//! and the write end is not readable while a reader is there. Each row
//! runs `zsh -f -c` in a fresh directory holding the FIFO `ff`, and wants
//! zsh 5.9's output; where the host has zsh 5.9 at `/bin/zsh` (macOS does)
//! the row is also checked against it.
#![cfg(unix)]

mod obash_support;

use std::{os::unix::process::CommandExt as _, path::Path, process::Command};

use obash_support::{command, obash, output};

/// `script` run by `cmd` as `zsh -f -c` in a fresh directory that holds
/// the FIFO `ff`: status, stdout, stderr.
fn run_zsh(mut cmd: Command, script: &str) -> (Option<i32>, String, String) {
	let dir = tempfile::tempdir().unwrap();
	let fifo =
		std::ffi::CString::new(dir.path().join("ff").into_os_string().into_encoded_bytes()).unwrap();
	// SAFETY: `fifo` is a NUL-terminated path that outlives the call.
	assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0, "mkfifo");
	cmd.arg0("zsh")
		.arg("-f")
		.arg("-c")
		.arg(script)
		.current_dir(dir.path())
		.env_clear()
		.env("PATH", "/usr/bin:/bin")
		.env("HOME", dir.path())
		.env("LC_ALL", "C");
	let got = output(&mut cmd);
	(
		got.status.code(),
		String::from_utf8_lossy(&got.stdout).into_owned(),
		String::from_utf8_lossy(&got.stderr).into_owned(),
	)
}

/// `script` run by obash as `zsh -f -c` ([`run_zsh`]).
fn zsh(script: &str) -> (Option<i32>, String, String) {
	run_zsh(obash(), script)
}

/// `script` run by the host's zsh 5.9 at `/bin/zsh` ([`run_zsh`]), or
/// `None` (and a note) where there is none.
fn host_zsh(script: &str) -> Option<(Option<i32>, String, String)> {
	let zsh = Path::new("/bin/zsh");
	let version = command(zsh)
		.args(["-f", "-c", "print -r -- $ZSH_VERSION"])
		.output()
		.ok();
	if version.is_none_or(|v| v.stdout != b"5.9\n") {
		eprintln!("no zsh 5.9 at /bin/zsh: the row is not checked against zsh on this host");
		return None;
	}
	Some(run_zsh(command(zsh), script))
}

/// `script` gives `want` in obash, and in the host's zsh 5.9 if any.
fn check(script: &str, want: &(Option<i32>, String, String)) {
	assert_eq!(&zsh(script), want, "obash");
	if let Some(real) = host_zsh(script) {
		assert_eq!(&real, want, "/bin/zsh");
	}
}

/// A FIFO's read end asked for writing, with the FIFO empty: not writable
/// on Linux, writable on macOS. Control: the end open both ways is.
#[test]
fn a_fifos_read_end_is_writable_as_the_platform_says() {
	let script = r#"zmodload zsh/zselect; exec 3<>ff 5<ff
zselect -t 0 -w 5; print -r -- "ro-w: $? [$reply]"
zselect -t 0 -w 3; print -r -- "rw-w: $? [$reply]""#;
	let ro = if cfg!(target_os = "macos") {
		"ro-w: 0 [-w 5]"
	} else {
		"ro-w: 1 []"
	};
	check(script, &(Some(0), format!("{ro}\nrw-w: 0 [-w 3]\n"), String::new()));
}

/// `dd` fills the FIFO through its own open, without waiting (to the
/// FIFO's capacity, whatever it is): then neither the write end nor the
/// end open both ways is writable.
#[cfg(target_os = "linux")]
#[test]
fn a_full_fifo_is_not_writable() {
	let script = r#"zmodload zsh/zselect; exec 3<>ff 4>ff 5>/dev/null
dd if=/dev/zero of=/dev/fd/4 bs=4096 count=1024 oflag=nonblock 2>/dev/null
zselect -t 0 -w 4; print -r -- "full-w: $? [$reply]"
zselect -t 0 -w 3; print -r -- "full-rw-w: $? [$reply]"
zselect -t 0 -w 5; print -r -- "null-w: $? [$reply]""#;
	check(
		script,
		&(Some(0), "full-w: 1 []\nfull-rw-w: 1 []\nnull-w: 0 [-w 5]\n".into(), String::new()),
	);
}

/// The only reader is a background subshell that leaves once the shell
/// writes a line to a second FIFO, after its first check; `zselect -r 3`
/// with no timeout waits for that, as zsh 5.9 does.
#[cfg(target_os = "linux")]
#[test]
fn a_write_end_asked_for_reading_wakes_when_the_last_reader_leaves() {
	let script = r#"zmodload zsh/zselect; mkfifo gate; ( exec 4<ff; read -r x <gate ) & exec 3>ff
zselect -t 0 -r 3; print -r -- "before: $? [$reply]"
print -r -- go >gate
zselect -r 3; print -r -- "after: $? [$reply]"; wait"#;
	check(script, &(Some(0), "before: 1 []\nafter: 0 [-r 3]\n".into(), String::new()));
}

/// The job's `zselect -r 3` waits; the shell's own `zselect` of the same
/// open file, first one that answers at once, then one that times out,
/// leaves that wait, and the byte the shell writes after it wakes the
/// job, as in zsh 5.9. An engine whose check cancels the job's wait passes
/// here too (the job asks again on a later wake of the engine), so
/// `sys::fs::tests::fifos::the_os_says_which_way_an_open_file_is_ready`
/// checks the waits directly.
#[test]
fn the_shells_select_of_a_shared_descriptor_leaves_the_jobs_wait() {
	for (probe, label) in [("-t 0", "check"), ("-t 20", "timed")] {
		let script = format!(
			r#"zmodload zsh/zselect; exec 3<>ff
( zselect -r 3; print -r -- "job: $? [$reply]" ) &
sleep 0.5
zselect {probe} -r 3; st="$? [$reply]"
print -rn -- x >&3; wait; print -r -- "{label}: $st""#
		);
		check(&script, &(Some(0), format!("job: 0 [-r 3]\n{label}: 1 []\n"), String::new()));
	}
}

/// A signal trap runs while `zselect` waits; the select asks again after
/// it, as zsh 5.9's does after `EINTR`: one whose descriptor the trap
/// closed fails (`bad file descriptor`, status 1), one whose trap wrote a
/// byte to the FIFO it watches finds it readable. No select has a
/// timeout, so only the trap can end it, however late the signal comes.
/// This row checks the order and the statuses; that a select's watch goes
/// before the trap closes its descriptor is checked by
/// `fdprobe::select_tests::a_trap_that_closes_a_watched_descriptor_comes_after_the_select_leaves_it`.
#[test]
fn a_trap_while_zselect_waits_comes_before_it_asks_again() {
	let script = r#"zmodload zsh/zselect; exec 3<>ff
trap 'exec 3<&-; print -r -- trap-closed' USR1
( sleep 0.3; kill -USR1 $$ ) & zselect -r 3 2>/dev/null; print -r -- "closed: $? [$reply]"; wait
trap 'print -r -- trapped; print -rn -- x >&3' USR1; exec 3<>ff
( sleep 0.3; kill -USR1 $$ ) & zselect -r 3; print -r -- "kept: $? [$reply]"; wait"#;
	check(
		script,
		&(Some(0), "trap-closed\nclosed: 1 []\ntrapped\nkept: 0 [-r 3]\n".into(), String::new()),
	);
}
