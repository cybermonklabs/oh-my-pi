//! The shell's own reads of a process substitution or coprocess pipe that
//! an external also holds take the next bytes, as bash's shell and its
//! children read one kernel pipe: the host's feed moves the pipe's bytes into
//! an OS pipe for the externals, and the shell reads through it first.

#![cfg(unix)]

mod process_support;
mod pty_support;
mod zsh_oracle;

use std::{
	io::BufRead,
	path::{Path, PathBuf},
	process::{Command, Stdio},
	sync::mpsc,
	time::Duration,
};

/// A wait that only names a hang.
const HANG: Duration = Duration::from_secs(30);

/// The oldest bash the control runs: `coproc` came with bash 4.0 (macOS's
/// `/bin/bash` is 3.2, which has no `coproc`).
const BASH_COPROC: (u32, u32) = (4, 0);

/// obash, and the real bash ([`process_support::real_bash_at_least`]) as the
/// control where it is bash 4 or later; an older bash, or none, is reported
/// on an `UNCOMPARED:` line.
fn shells() -> Vec<(&'static str, PathBuf)> {
	let mut shells = vec![("obash", PathBuf::from(pty_support::obash()))];
	if let Some(bash) = process_support::real_bash_at_least(BASH_COPROC) {
		shells.push(("bash", bash));
	}
	shells
}

fn mkfifo(path: &Path) {
	let c = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
	// SAFETY: a valid C path.
	assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo {}", path.display());
}

/// Open the FIFO `path` for writing and close it again, if a reader has it
/// open or waits in its open; else nothing.
fn poke(path: &Path) {
	use std::os::unix::fs::OpenOptionsExt;
	let _ = std::fs::OpenOptions::new()
		.write(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(path);
}

/// A row's shell, the leader of a process group of its own: everything it
/// starts is in that group. Ending the row kills the whole group, then reaps
/// the shell, on every path (a panic too), so no row leaves a process behind.
struct Row(Option<std::process::Child>);

impl Row {
	/// Whether the shell has ended, without reaping it: until it is reaped
	/// its pid, the group's id, cannot be reused.
	fn ended(&self) -> bool {
		let child = self.0.as_ref().expect("a live row");
		let pid = libc::id_t::from(child.id());
		// SAFETY: a zeroed siginfo_t is a valid value for waitid to fill.
		let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
		// SAFETY: waitid only reads our child's state; WNOWAIT leaves it
		// unreaped.
		let r = unsafe {
			libc::waitid(
				libc::P_PID,
				pid,
				&raw mut info,
				libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
			)
		};
		// SAFETY: waitid filled `info`; si_pid is 0 while no child changed state.
		r == 0 && unsafe { info.si_pid() } != 0
	}

	/// Kill the row's whole group, then reap the shell: its exit status.
	fn end(&mut self) -> std::process::ExitStatus {
		let mut child = self.0.take().expect("a live row");
		let pgid = libc::pid_t::try_from(child.id()).unwrap();
		// SAFETY: a signal to the group the row's shell leads, which is not
		// reaped yet.
		unsafe { libc::killpg(pgid, libc::SIGKILL) };
		child.wait().unwrap()
	}
}

impl Drop for Row {
	fn drop(&mut self) {
		if self.0.is_some() {
			self.end();
		}
	}
}

/// The first line `script` prints, under `shell`, while its producer (which
/// reads `$D/gate` before it ends) still runs; then the test opens `gate`
/// and `fifo` so everything ends.
fn first_line(shell: &Path, script: &str) -> Result<String, String> {
	first_line_with(shell, &[], script)
}

/// [`first_line`] with `args` given to `shell` before its `-c`.
fn first_line_with(shell: &Path, args: &[&str], script: &str) -> Result<String, String> {
	use std::os::unix::process::CommandExt;
	// Declared first, so removed after the row's group is gone.
	let dir = tempfile::tempdir().unwrap();
	mkfifo(&dir.path().join("gate"));
	mkfifo(&dir.path().join("fifo"));
	mkfifo(&dir.path().join("took"));
	let mut row = Row(Some(
		Command::new(shell)
			.args(args)
			.args(["-c", script])
			.env("D", dir.path())
			.stdin(Stdio::null())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.process_group(0)
			.spawn()
			.unwrap(),
	));
	let out = row.0.as_mut().unwrap().stdout.take().unwrap();
	let (tx, line) = mpsc::channel();
	std::thread::spawn(move || {
		let first = std::io::BufReader::new(out).lines().next();
		let _ = tx.send(first);
	});
	let got = line.recv_timeout(HANG);
	poke(&dir.path().join("gate"));
	poke(&dir.path().join("fifo"));
	// A shell that does not end once its producer and FIFO are let go fails
	// its row instead of hanging the run: within `HANG` after its line, or
	// within 3 s when no line came (it hangs already).
	let grace = if got.is_ok() {
		HANG
	} else {
		Duration::from_secs(3)
	};
	let deadline = std::time::Instant::now() + grace;
	while !row.ended() {
		if std::time::Instant::now() >= deadline {
			let status = row.end();
			return Err(format!("{got:?}; still running {grace:?} later, killed ({status})"));
		}
		std::thread::sleep(Duration::from_millis(20));
	}
	let status = row.end();
	match got {
		Ok(Some(Ok(line))) if status.success() => Ok(line),
		other => Err(format!("{other:?} {status}")),
	}
}

/// Each row: its name, the script, and the first line bash prints. Each
/// row pauses a second before the shell's first read of the pipe, so the
/// external's feed has taken the bytes by then (a race without it). In
/// every row an external holds the pipe while the shell reads and leaves the
/// bytes the shell wants unread, so the line must come from bytes the
/// external's feed holds; where the producer stays until the test lets it go,
/// the line cannot come from the producer's end either.
const ROWS: &[(&str, &str, &str)] = &[
	(
		"a holder that never reads",
		r#"exec 4< <(printf 'abc\n'; read -r _ < "$D/gate")
/bin/sleep 30 <&4 &
h=$!
sleep 1
read -r v <&4
echo "v=$v"
kill $h 2>/dev/null
:"#,
		"v=abc",
	),
	(
		"a deferred spawn holding the pipe while its FIFO open waits",
		r#"exec 4< <(echo x; read -r _ < "$D/gate")
/bin/sleep 1 <&4 &
b=$!
/bin/cat < "$D/fifo" > /dev/null &
wait $b
read -r v <&4
echo "v=$v""#,
		"v=x",
	),
	(
		"reads that interleave with a live holder's",
		r#"exec 4< <(printf 'a\nb\n'; read -r _ < "$D/gate")
/bin/sh -c 'dd bs=1 count=2 2>/dev/null > "$D/took"; sleep 30' <&4 &
h=$!
read -r t < "$D/took"
sleep 1
read -r v <&4
echo "t=$t v=$v"
kill $h 2>/dev/null
:"#,
		"t=a v=b",
	),
	(
		"end of file with a live holder",
		r#"exec 4< <(printf x)
/bin/sleep 30 <&4 &
h=$!
sleep 1
read -r v <&4
echo "v=$v s=$?"
kill $h 2>/dev/null
:"#,
		"v=x s=1",
	),
	(
		"a coprocess",
		r#"coproc { printf 'c\n'; read -r _ < "$D/gate"; }
/bin/sleep 30 <&"${COPROC[0]}" &
h=$!
sleep 1
read -r v <&"${COPROC[0]}"
echo "v=$v"
kill $h 2>/dev/null
:"#,
		"v=c",
	),
	(
		"stdin a deferral's own redirection replaces",
		r#"{
	/bin/cat < "$D/fifo" > /dev/null &
	sleep 1
	read -r v
	echo "v=$v"
} < <(printf 'z\n'; read -r _ < "$D/gate")"#,
		"v=z",
	),
	(
		"readiness after a read through the feed",
		r#"exec 4< <(printf 'p\nq\n'; read -r _ < "$D/gate")
/bin/sleep 30 <&4 &
h=$!
sleep 1
read -r v <&4
if read -t 0 <&4; then r=ready; else r=empty; fi
echo "v=$v r=$r"
kill $h 2>/dev/null
:"#,
		"v=p r=ready",
	),
	(
		"every line once and in order past a full pipe",
		r#"exec 4< <(seq 1 100000; read -r _ < "$D/gate")
/bin/sleep 60 <&4 &
h=$!
sleep 1
i=0
while [ $i -lt 100000 ] && read -r l <&4; do
	i=$((i + 1))
	[ "$l" = "$i" ] || break
done
echo "n=$i"
kill $h 2>/dev/null
:"#,
		"n=100000",
	),
];

#[test]
fn the_shell_reads_the_bytes_an_externals_feed_holds() {
	let mut wrong = Vec::new();
	for (name, shell) in shells() {
		for (row, script, want) in ROWS {
			match first_line(&shell, script) {
				Ok(line) if line == *want => {},
				got => wrong.push(format!("{name} {row}: {got:?}, want {want:?}")),
			}
		}
	}
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

// Failure mode (macOS): many externals asleep in their reads of one shared
// stdin, and the shell's close of the feed's write end gives the end of file
// to only some of them; the rest sleep for ever and their `wait` never
// returns. On the FIFO feed, with its kicks, 16 readers left some asleep in
// 13 of 15 rounds and 24 readers in 15 of 15 (platform checks run
// 50241835866). Every `cat` here inherits the group's stdin, a process
// substitution whose producer writes nothing and ends once it finds the
// marker file. The group makes the marker only once every reader is asleep
// in its read: `ps` reads each one as `cat` (it has exec'd) in state `S` in
// two looks 50 ms apart, and a `cat` given no input waits nowhere but in its
// read. Then it waits for each `cat` by its pid and prints `all` followed by
// any that exited with a status other than 0. Three rounds of each count,
// each bounded by `first_line`.
#[test]
fn every_reader_of_a_shared_stdin_gets_its_end_of_file() {
	let mut wrong = Vec::new();
	for (name, shell) in shells() {
		// obash runs a bare `cat` in-process unless `--no-extras`, and this test
		// needs each reader to be an OS process that `ps` sees.
		let args: &[&str] = if name == "obash" {
			&["--no-extras"]
		} else {
			&[]
		};
		for readers in [16, 24] {
			let script = format!(
				r#"F="$D/go"
{{ pids=""; i=0
  while [ $i -lt {readers} ]; do cat >/dev/null & pids="$pids $!"; i=$((i + 1)); done
  list=$(echo $pids | tr ' ' ',')
  looks=0; tries=0
  while [ $looks -lt 2 ]; do
    states=$(ps -o comm=,stat= -p "$list")
    asleep=$(printf '%s\n' "$states" | awk '$1 ~ /cat$/ && $2 ~ /^S/' | wc -l)
    if [ $asleep -eq {readers} ]; then looks=$((looks + 1)); else looks=0; fi
    tries=$((tries + 1))
    if [ $tries -gt 200 ]; then echo "never all asleep: $states"; exit 1; fi
    sleep 0.05
  done
  : >"$F"
  bad=""
  for p in $pids; do wait "$p" || bad="$bad $p:$?"; done
  echo "all$bad"
}} < <(while [ ! -e "$F" ]; do sleep 0.05; done)"#
			);
			for round in 1..=3 {
				match first_line_with(&shell, args, &script) {
					Ok(line) if line == "all" => {},
					got => wrong.push(format!("{name} {readers} readers, round {round}: {got:?}")),
				}
			}
		}
	}
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
