//! A child the shell forks to apply its own redirections (the lone external
//! of a background job whose open waits, here on a FIFO with no other end)
//! holds no other job's pipe while that open waits, as bash's child holds
//! none, and its redirections still read every descriptor they name.

#![cfg(unix)]

mod fifo_support;
mod pty_support;
mod real_bash;
mod zsh_oracle;

use std::{
	io::{BufRead, BufReader, Write},
	path::Path,
	process::{Child, Command, Stdio},
	sync::mpsc,
	time::Duration,
};

use fifo_support::{FifoFailure, FifoReader, Signals};

/// A wait that only names a hang: every event here comes within
/// milliseconds when it comes at all.
const HANG: Duration = Duration::from_secs(30);

fn shells() -> Vec<(&'static str, String)> {
	let mut shells = vec![("obash", pty_support::obash().to_owned())];
	if let Some(bash) = real_bash::real_bash() {
		shells.push(("bash", bash));
	}
	shells
}

/// The shell leads a process group of its own, which the test owns
/// ([`Owned`]).
fn start(shell: &str, script: &str, dir: &Path) -> Owned {
	use std::os::unix::process::CommandExt;

	let child = Command::new(shell)
		.args(["-c", script])
		.env("D", dir)
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.process_group(0)
		.spawn()
		.expect("start the shell");
	let group = libc::pid_t::try_from(child.id()).unwrap();
	Owned { child: Some(child), group }
}

/// A shell the test started ([`start`]) and its process group: everything
/// the shell starts that stays in it. However the test leaves it (the shell
/// ended, the test failed or timed out), the group is killed while the shell
/// is not reaped yet, so no process of it outlives the test, and the group's
/// number cannot name another group meanwhile.
struct Owned {
	child: Option<Child>,
	group: libc::pid_t,
}

impl Owned {
	/// Once the shell has ended (still unreaped), kill its group, reap it,
	/// and return what it wrote to whichever of its pipes the test did not
	/// take.
	fn end(mut self) -> std::process::Output {
		let mut child = self.child.take().expect("the shell is still the test's");
		let stdout = drain(child.stdout.take());
		let stderr = drain(child.stderr.take());
		let pid = libc::id_t::try_from(child.id()).unwrap();
		// SAFETY: siginfo_t is plain data; waitid with WNOWAIT waits for the
		// child's end and leaves it unreaped.
		unsafe {
			let mut info = std::mem::zeroed::<libc::siginfo_t>();
			libc::waitid(libc::P_PID, pid, &raw mut info, libc::WEXITED | libc::WNOWAIT);
		}
		kill_group(self.group);
		let status = child.wait().expect("reap the shell");
		std::process::Output {
			status,
			stdout: stdout.join().unwrap(),
			stderr: stderr.join().unwrap(),
		}
	}
}

impl Drop for Owned {
	fn drop(&mut self) {
		if let Some(mut child) = self.child.take() {
			kill_group(self.group);
			let _ = child.wait();
		}
	}
}

/// SIGKILL to every process of `group`, a shell's own group ([`Owned`]).
fn kill_group(group: libc::pid_t) {
	// SAFETY: a signal to a process group the test owns; its leader is not
	// reaped yet, so the number names no other group.
	unsafe { libc::killpg(group, libc::SIGKILL) };
}

/// Everything `pipe` yields up to end of file, read on a thread of its own
/// (nothing for a pipe the test took).
fn drain<R: std::io::Read + Send + 'static>(pipe: Option<R>) -> std::thread::JoinHandle<Vec<u8>> {
	std::thread::spawn(move || {
		let mut bytes = Vec::new();
		if let Some(mut pipe) = pipe {
			let _ = pipe.read_to_end(&mut bytes);
		}
		bytes
	})
}

fn mkfifo(path: &Path) {
	let c = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
	// SAFETY: a valid C path.
	assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo {}", path.display());
}

/// B reads a pipe to end of file in the background; then A starts, a lone
/// background external whose `< fifo` open waits: nothing opens the FIFO's
/// other end until the test does. B's writer ends when the test opens the
/// gate. B must then end while A's open still waits: B's end of file must
/// not wait for A's child, which forked while B's pipe was open in the
/// shell. bash's parent keeps no end of B's pipe, so its child holds none.
///
/// A starts only once B's reader has read B's first line, so B's pipe and
/// reader exist when A forks (else A could fork first and hold nothing).
const HOLD: &str = r#"
{ echo up; read -r _ < "$D/gate"; echo hi; } | /bin/sh -c 'IFS= read -r l; echo "$l" > "$D/up"; exec cat' > "$D/b.out" &
b=$!
until [ -s "$D/up" ]; do sleep 0.01; done
/bin/cat < "$D/fifo" > /dev/null &
echo started
wait $b
echo "b done $(cat "$D/b.out")"
wait
echo all done
"#;

#[test]
fn a_child_waiting_in_a_fifo_open_holds_no_other_jobs_pipe() {
	for (name, shell) in shells() {
		let dir = tempfile::tempdir().unwrap();
		mkfifo(&dir.path().join("fifo"));
		mkfifo(&dir.path().join("gate"));
		let mut shell = start(&shell, HOLD, dir.path());
		let (tx, lines) = mpsc::channel();
		let out = shell.child.as_mut().unwrap().stdout.take().unwrap();
		std::thread::spawn(move || {
			for line in BufReader::new(out).lines() {
				if tx.send(line.unwrap()).is_err() {
					break;
				}
			}
		});
		let next = |what: &str| {
			lines
				.recv_timeout(HANG)
				.unwrap_or_else(|_| panic!("{name}: no `{what}` within {HANG:?}"))
		};
		assert_eq!(next("started"), "started", "{name}");
		// B's writer ends: the read of the gate returns once the test's
		// write end is open and closed again.
		drop(
			std::fs::OpenOptions::new()
				.write(true)
				.open(dir.path().join("gate"))
				.unwrap(),
		);
		let b = lines.recv_timeout(HANG);
		// Let A go in any case, so the shell ends.
		{
			let mut fifo = std::fs::OpenOptions::new()
				.write(true)
				.open(dir.path().join("fifo"))
				.unwrap();
			let _ = fifo.write_all(b"");
		}
		assert_eq!(
			b.as_deref(),
			Ok("b done hi"),
			"{name}: B ended only once A's FIFO open was given its other end (A's child held B's \
			 pipe)"
		);
		assert_eq!(next("all done"), "all done", "{name}");
		let status = shell.end().status;
		assert!(status.success(), "{name}: {status}");
	}
}

/// Each redirection of a deferred spawn reads the descriptor bash gives it,
/// whatever the child closes before them: dups (`3<&4`, `2>&1`, `>&5`, from
/// an fd an earlier redirection opened), `<&-` and `>&-`, a here-document,
/// a here-string, a process substitution, and a function's redirections.
/// Every background command waits in a FIFO open (so the child applies its
/// redirections itself) until the other end opens: the test's reader
/// ([`FifoReader`], for a row that calls `eof`), which opens only once `eof`
/// says the launch has returned ([`EOF_WAIT`]) and whose bytes are wanted
/// exactly (the third field), or the shell's own `exec 6>`. The
/// function rows name their programs through `PATH`: an absolute path in a
/// background function whose open waits is reported not found, a separate
/// defect with its own fix. The `>&-` row asks whether fd 1 is closed with
/// a dup of it (`exec 3>&1`), which fails on a closed fd under every
/// `/bin/sh`: a write there would not do, since a failed `echo` keeps its
/// bytes in the stdio buffer of macOS's `/bin/sh` (bash 3.2), and its next
/// write to fd 1 sends them out.
const ROWS: &[(&str, &str, Option<&str>, &str)] = &[
	(
		"dup 3<&4",
		r#"exec 4< "$D/in"; /bin/sh -c 'cat <&3' 3<&4 > "$D/fifo" & eof; wait"#,
		Some("in-text\n"),
		"",
	),
	(
		"dup 2>&1",
		r#"/bin/sh -c 'echo out; echo err >&2' > "$D/fifo" 2>&1 & eof; wait"#,
		Some("out\nerr\n"),
		"",
	),
	(
		"dup >&5",
		r#"exec 5> "$D/five"; /bin/sh -c 'echo five' >&5 < "$D/fifo" & exec 6> "$D/fifo"; wait; exec 6>&-; cat "$D/five""#,
		None,
		"five\n",
	),
	(
		"dup from an earlier redirection",
		r#"/bin/sh -c 'cat <&4' 3< "$D/in" 4<&3 > "$D/fifo" & eof; wait"#,
		Some("in-text\n"),
		"",
	),
	(
		"<&-",
		r#"/bin/sh -c 'if read -r v 2>/dev/null; then echo read; else echo closed; fi' <&- > "$D/fifo" & eof; wait"#,
		Some("closed\n"),
		"",
	),
	(
		"fd 3 opened after the FIFO open",
		r#"/bin/sh -c 'cat <&3' > "$D/fifo" 3< "$D/in" & eof; wait"#,
		Some("in-text\n"),
		"",
	),
	(
		">&-",
		r#"/bin/sh -c 'if (exec 3>&1) 2>&-; then echo open >&2; else echo closed >&2; fi' >&- 2> "$D/err" < "$D/fifo" & exec 6> "$D/fifo"; wait; exec 6>&-; cat "$D/err""#,
		None,
		"closed\n",
	),
	(
		"here-document",
		"/bin/cat <<'EOF' > \"$D/fifo\" &\nheredoc\nEOF\neof; wait",
		Some("heredoc\n"),
		"",
	),
	("here-string", r#"/bin/cat <<< herestring > "$D/fifo" & eof; wait"#, Some("herestring\n"), ""),
	(
		"process substitution",
		r#"/bin/sh -c 'cat <&3' 3< <(echo procsub) > "$D/fifo" & eof; wait"#,
		Some("procsub\n"),
		"",
	),
	(
		"a function's redirections",
		r#"g() { sh -c 'cat <&3'; } 3< "$D/in"; g > "$D/fifo" & eof; wait"#,
		Some("in-text\n"),
		"",
	),
	(
		"a function call's redirections",
		r#"f() { cat; }; f < "$D/in" > "$D/fifo" & eof; wait"#,
		Some("in-text\n"),
		"",
	),
];

/// One run of `script` under `shell`, in a directory `$D` holding a FIFO
/// `fifo` and a file `in`. `Err` only for a run that does not end within
/// [`HANG`]: it is killed with its process group ([`Owned`]), and the `Err`
/// lists those processes and their fds first ([`processes`]), so the hang
/// can be traced.
fn run(shell: &str, script: &str) -> Result<std::process::Output, String> {
	let dir = tempfile::tempdir().unwrap();
	mkfifo(&dir.path().join("fifo"));
	std::fs::write(dir.path().join("in"), "in-text\n").unwrap();
	let owned = start(shell, script, dir.path());
	let group = owned.group;
	let (tx, done) = mpsc::channel();
	std::thread::spawn(move || tx.send(owned.end()));
	match done.recv_timeout(HANG) {
		Ok(out) => Ok(out),
		Err(mpsc::RecvTimeoutError::Timeout) => {
			let held = processes(group);
			eprintln!("{shell}: no end within {HANG:?}; its processes:\n{held}");
			// The shell is not reaped yet: `end` waits for it.
			kill_group(group);
			let _ = done.recv_timeout(HANG);
			Err(format!("no end within {HANG:?}; its processes:\n{held}"))
		},
		// `end` panicked (the reap failed, or a pipe's reader thread did not
		// start or panicked): no hang.
		Err(mpsc::RecvTimeoutError::Disconnected) => {
			panic!("{shell}: the thread that waits for the shell ended with no result")
		},
	}
}

/// The processes of process group `group`, each with its state, kernel
/// wait channel, command line and fds (from `/proc`). `UNKNOWN` where they
/// cannot be read, never an empty list.
#[cfg(target_os = "linux")]
fn processes(group: libc::pid_t) -> String {
	use std::fmt::Write as _;

	let Ok(dir) = std::fs::read_dir("/proc") else {
		return "UNKNOWN: /proc cannot be read".to_owned();
	};
	let mut out = String::new();
	for entry in dir.flatten() {
		let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
			continue;
		};
		let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
			continue;
		};
		// After the command name's `)`: state, parent, group.
		let Some(rest) = stat.rfind(')').map(|i| &stat[i + 2..]) else {
			continue;
		};
		let fields: Vec<&str> = rest.split(' ').collect();
		if fields.get(2).and_then(|g| g.parse::<libc::pid_t>().ok()) != Some(group) {
			continue;
		}
		let read = |what: &str| {
			std::fs::read(format!("/proc/{pid}/{what}")).map_or_else(
				|e| format!("UNKNOWN ({e})"),
				|b| {
					String::from_utf8_lossy(&b)
						.replace('\0', " ")
						.trim()
						.to_owned()
				},
			)
		};
		let _ = writeln!(
			out,
			"  pid {pid} state {} ppid {} wchan {} cmd {}",
			fields[0],
			fields.get(1).unwrap_or(&"?"),
			read("wchan"),
			read("cmdline")
		);
		match std::fs::read_dir(format!("/proc/{pid}/fd")) {
			Ok(fds) => {
				let mut fds: Vec<(u32, String)> = fds
					.flatten()
					.filter_map(|fd| {
						let n = fd.file_name().to_string_lossy().parse().ok()?;
						let to = std::fs::read_link(fd.path())
							.map_or_else(|e| format!("UNKNOWN ({e})"), |p| p.display().to_string());
						Some((n, to))
					})
					.collect();
				fds.sort();
				for (n, to) in fds {
					let _ = writeln!(out, "    fd {n} -> {to}");
				}
			},
			Err(e) => {
				let _ = writeln!(out, "    fds UNKNOWN ({e})");
			},
		}
	}
	if out.is_empty() {
		format!("UNKNOWN: no process of group {group} in /proc")
	} else {
		out
	}
}

/// Elsewhere (macOS): no `/proc`, so the group's processes come from `ps`,
/// and each one's innermost kernel call (the `libsystem_kernel` frames of a
/// one-second `sample`: `open`, `read`, `__wait4`...), so a hang names the
/// call each process waits in. `UNKNOWN` where they cannot be read, never an
/// empty list.
#[cfg(not(target_os = "linux"))]
fn processes(group: libc::pid_t) -> String {
	use std::fmt::Write as _;

	let Ok(ps) = Command::new("ps")
		.args(["-axo", "pid=,ppid=,pgid=,stat=,command="])
		.stdin(Stdio::null())
		.output()
	else {
		return format!("UNKNOWN: ps did not run to list group {group}");
	};
	let mut out = String::new();
	for line in String::from_utf8_lossy(&ps.stdout).lines() {
		let fields: Vec<&str> = line.split_whitespace().collect();
		if fields.get(2).and_then(|g| g.parse::<libc::pid_t>().ok()) != Some(group) {
			continue;
		}
		let _ = writeln!(out, "  {}", line.trim());
		let calls = Command::new("sample")
			.args([fields[0], "1", "-mayDie"])
			.stdin(Stdio::null())
			.output()
			.map_or_else(
				|e| format!("UNKNOWN (sample: {e})"),
				|o| {
					let mut calls: Vec<String> = Vec::new();
					for l in String::from_utf8_lossy(&o.stdout).lines() {
						if let Some(i) = l.find("(in libsystem_kernel.dylib)") {
							let name = l[..i].trim().rsplit(' ').next().unwrap_or("").to_owned();
							if !name.is_empty() && !calls.contains(&name) {
								calls.push(name);
							}
						}
					}
					if calls.is_empty() {
						"UNKNOWN (no kernel frame sampled)".to_owned()
					} else {
						calls.join(", ")
					}
				},
			);
		let _ = writeln!(out, "    kernel calls: {calls}");
	}
	if out.is_empty() {
		format!("UNKNOWN: no process of group {group} in ps")
	} else {
		out
	}
}

/// The line that defines `eof`, which a row runs where it would run `cat
/// "$D/fifo"`, right after its job's `&`. It makes `$D/go`, the gate of the
/// test's reader of the FIFO ([`FifoReader`]), so the reader opens only once
/// the launch has returned, as a foreground `cat` could, and a launch that
/// waits for the FIFO's open still never ends. Then it waits until the
/// reader has read the FIFO's end of file and made `$D/eof`: the end of file
/// must come while the shell still runs, as `cat`'s had to, so a shell that
/// held the FIFO's write end would wait here, and the run would not end.
const EOF_WAIT: &str = r#"eof() { : > "$D/go"; until [ -e "$D/eof" ]; do sleep 0.01; done; }"#;

/// How a run that reads the FIFO through the test ([`run_reading_fifo`])
/// ended.
struct ReadRun {
	/// The shell's output.
	out:  std::process::Output,
	/// What the test's reader read up to end of file, or why it has none.
	fifo: Result<Vec<u8>, FifoFailure>,
}

/// [`run`] of a row that reads the FIFO through the test (it calls `eof`,
/// [`EOF_WAIT`]). The shell and the reader share one deadline, [`HANG`] from
/// the start, and a reader with no result by then fails the row however the
/// cleanup lets it go ([`FifoReader::finish_by`]). `Err` only for a run that
/// does not end by then, with what the test's reader had at that moment,
/// read before the shell's group is killed.
fn run_reading_fifo(shell: &str, script: &str) -> Result<ReadRun, String> {
	let dir = tempfile::tempdir().unwrap();
	let fifo = dir.path().join("fifo");
	mkfifo(&fifo);
	std::fs::write(dir.path().join("in"), "in-text\n").unwrap();
	let deadline = std::time::Instant::now() + HANG;
	let reader = FifoReader::start(&fifo, Signals {
		gate: Some(dir.path().join("go")),
		eof_mark: Some(dir.path().join("eof")),
		..Signals::default()
	});
	let owned = start(shell, &format!("{EOF_WAIT}\n{script}"), dir.path());
	let group = owned.group;
	let (tx, done) = mpsc::channel();
	std::thread::spawn(move || tx.send(owned.end()));
	match done.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
		Ok(out) => Ok(ReadRun { out, fifo: reader.finish_by(deadline) }),
		Err(mpsc::RecvTimeoutError::Timeout) => {
			let held = processes(group);
			let seen = match reader.finish_by(deadline) {
				Ok(bytes) => format!("read {:?} up to end of file", String::from_utf8_lossy(&bytes)),
				Err(e) => e.to_string(),
			};
			eprintln!(
				"{shell}: no end within {HANG:?}; the test's reader: {seen}; its processes:\n{held}"
			);
			kill_group(group);
			let _ = done.recv_timeout(HANG);
			Err(format!(
				"no end within {HANG:?}; the test's reader, before the shell's group was killed: \
				 {seen}; its processes:\n{held}"
			))
		},
		Err(mpsc::RecvTimeoutError::Disconnected) => {
			panic!("{shell}: the thread that waits for the shell ended with no result")
		},
	}
}

/// How a run of a row failed.
enum Failure {
	/// The run did not end within [`HANG`] ([`run`]).
	Hang(String),
	/// The run ended with another output or status than the row's.
	Wrong(String),
}

/// One run of `script` under `shell`: [`run`], or [`run_reading_fifo`] for
/// a row that reads the FIFO through the test (`fifo` is what it must carry,
/// byte for byte). `Err` names the hang, or what differs from `out`, the
/// shell's stdout, and from `fifo`. A shell that ended while the test's
/// reader saw no end of file is a wrong result, not a hang: something holds
/// the FIFO's write end.
fn run_row(shell: &str, script: &str, fifo: Option<&str>, out: &str) -> Result<(), Failure> {
	let (got, read) = match fifo {
		Some(_) => {
			let run = run_reading_fifo(shell, script).map_err(Failure::Hang)?;
			(run.out, Some(run.fifo))
		},
		None => (run(shell, script).map_err(Failure::Hang)?, None),
	};
	let stdout = String::from_utf8_lossy(&got.stdout);
	let stderr = String::from_utf8_lossy(&got.stderr);
	let read = match read {
		Some(Err(e)) => {
			return Err(Failure::Wrong(format!(
				"the shell ended ({}, stdout {stdout:?}, stderr {stderr:?}), and the test's reader: \
				 {e}",
				got.status
			)));
		},
		Some(Ok(bytes)) => Some(String::from_utf8_lossy(&bytes).into_owned()),
		None => None,
	};
	if stdout != out || read.as_deref() != fifo || !got.status.success() {
		return Err(Failure::Wrong(format!(
			"stdout {stdout:?} fifo {read:?} {}, want stdout {out:?} fifo {fifo:?}; stderr {stderr:?}",
			got.status
		)));
	}
	Ok(())
}

/// [`run_row`] once under obash, so an obash run that does not end fails
/// the test. Under bash, the reference, a run that does not end runs again,
/// up to three runs in all: bash now and then never ends on a row whose
/// shell or child waits in a FIFO open (each test's note gives the counts).
/// A bash run that ends with another output or status fails the row at
/// once, and so does one whose shell ended while the test's reader saw no
/// end of file. Each retry is printed to stderr with the row's name, which
/// the test's output shows when it fails, or when the run keeps passing
/// tests' output.
fn run_row_as(
	name: &str,
	shell: &str,
	(row, script, fifo, out): &(&str, &str, Option<&str>, &str),
) -> Result<(), String> {
	let tries = if name == "bash" { 3 } else { 1 };
	let mut n = 1;
	loop {
		match run_row(shell, script, *fifo, out) {
			Ok(()) => return Ok(()),
			Err(Failure::Hang(e)) if n < tries => {
				eprintln!("bash retry: row {row:?}: try {n} of {tries} failed: {e}");
				n += 1;
			},
			Err(Failure::Hang(e) | Failure::Wrong(e)) => return Err(e),
		}
	}
}

/// Each row runs once under obash, and under bash up to three times while a
/// run does not end ([`run_row_as`]): under gVisor bash now and then never
/// ends on the process substitution row (bash 5.2.21 run alone, not through
/// this test: 6 of 600 runs; the same row with no FIFO open: none of 600; on
/// runc: none of 300). obash has hung on that row too, more rarely (on gVisor
/// as uid 1000, once in 1,200 runs), which this test reports as a failure. A
/// run that does not end prints its processes and their fds before they are
/// killed ([`run`]).
#[test]
fn deferred_redirections_read_the_descriptors_bash_gives_them() {
	let mut wrong = Vec::new();
	for (name, shell) in shells() {
		for entry in ROWS {
			if let Err(e) = run_row_as(name, &shell, entry) {
				let row = entry.0;
				wrong.push(format!("{name} {row}: {e}"));
			}
		}
	}
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// A redirection the child fails after its FIFO open (`> fifo` comes
/// first): a dup of a closed fd (`3<&900`, `/dev/fd/900`, `3<&- 4<&3`), a
/// dup of no number (`3<&$y`) or a target that is no single word. bash's
/// child opens the FIFO and then fails, so the FIFO's reader (the test's,
/// [`FifoReader`], or the shell's own `exec 5<`) gets end of file while the
/// shell still runs (`eof`), and the job's status is 1; it stops there, so
/// no word of a redirection after it is expanded. The engine knows these
/// are bad before the child exists; refused in the shell, the FIFO's open
/// never happens, and its reader waits for ever; and
/// refused in the shell with the child spawned anyway, the program runs
/// without the failed redirection (status 0). A builtin's same redirections
/// are the shell's own (controls). The message after `line N: ` is bash's
/// (bash 3.2, macOS's `/bin/bash`, names no line, so `$0: ` goes too),
/// but for `/dev/fd/900`: bash opens the path (`No such file or
/// directory`), and the engine reads it as a dup of fd 900 (`Bad file
/// descriptor`), as in the foreground.
const FAILS: &[(&str, &str, Option<&str>, &str)] = &[
	(
		"3<&900",
		r#"/bin/sh -c 'echo ran' > "$D/fifo" 2> "$D/err" 3<&900 & eof; wait $!; echo "status $?"; sed -e 's/^.*line [0-9]*: //' -e "s#^$0: ##" "$D/err""#,
		Some(""),
		"status 1\n900: Bad file descriptor\n",
	),
	(
		"3<&- 4<&3",
		r#"/bin/sh -c 'echo ran' > "$D/fifo" 2> "$D/err" 3<&- 4<&3 & eof; wait $!; echo "status $?"; sed -e 's/^.*line [0-9]*: //' -e "s#^$0: ##" "$D/err""#,
		Some(""),
		"status 1\n3: Bad file descriptor\n",
	),
	(
		"/dev/fd/900",
		r#"/bin/sh -c 'echo ran' > "$D/fifo" 2> "$D/err" 3< /dev/fd/900 & eof; wait $!; echo "status $?"; [ -s "$D/err" ] && echo said"#,
		Some(""),
		"status 1\nsaid\n",
	),
	(
		"/dev/fd/900, the shell reads the FIFO",
		r#"/bin/sh -c 'echo ran' > "$D/fifo" 2> "$D/err" 3< /dev/fd/900 & exec 5< "$D/fifo"; cat <&5; exec 5<&-; wait $!; echo "status $?""#,
		None,
		"status 1\n",
	),
	(
		"a target of two words",
		r#"two='a b'; /bin/sh -c 'echo ran' > "$D/fifo" 2> "$D/err" 3> $two & eof; wait $!; echo "status $?"; sed -e 's/^.*line [0-9]*: //' -e "s#^$0: ##" "$D/err""#,
		Some(""),
		"status 1\n$two: ambiguous redirect\n",
	),
	(
		"3<&$y, a dup of no number",
		r#"y=nofd; /bin/sh -c 'echo ran' > "$D/fifo" 2> "$D/err" 3<&$y & eof; wait $!; echo "status $?"; sed -e 's/^.*line [0-9]*: //' -e "s#^$0: ##" "$D/err""#,
		Some(""),
		"status 1\nnofd: ambiguous redirect\n",
	),
	(
		"a builtin's 3<&900 (a control)",
		r#"echo ran > "$D/fifo" 2> "$D/err" 3<&900 & eof; wait $!; echo "status $?"; sed -e 's/^.*line [0-9]*: //' -e "s#^$0: ##" "$D/err""#,
		Some(""),
		"status 1\n900: Bad file descriptor\n",
	),
	(
		"a builtin's 3<&$y (a control)",
		r#"y=nofd; echo ran > "$D/fifo" 2> "$D/err" 3<&$y & eof; wait $!; echo "status $?"; sed -e 's/^.*line [0-9]*: //' -e "s#^$0: ##" "$D/err""#,
		Some(""),
		"status 1\nnofd: ambiguous redirect\n",
	),
	(
		"a builtin's /dev/fd/900 (a control)",
		r#"echo ran > "$D/fifo" 2> "$D/err" 3< /dev/fd/900 & eof; wait $!; echo "status $?"; [ -s "$D/err" ] && echo said"#,
		Some(""),
		"status 1\nsaid\n",
	),
	(
		"a word after it, not expanded",
		r#"unset x; /bin/sh -c 'echo ran' > "$D/fifo" 2> "$D/err" 3<&900 4> "$D/${x:?a later word was expanded}" & eof; wait $!; echo "status $?""#,
		Some(""),
		"status 1\n",
	),
	(
		"a missing file (control)",
		r#"/bin/sh -c 'echo ran' > "$D/fifo" 2> "$D/err" 3< "$D/missing" & eof; wait $!; echo "status $?"; sed -e 's/^.*line [0-9]*: //' -e "s#^$0: ##" -e "s#$D/##" "$D/err""#,
		Some(""),
		"status 1\nmissing: No such file or directory\n",
	),
];

/// Each row runs once under obash, and under bash up to three times while a
/// run does not end ([`run_row_as`]): on macOS, bash 5.3.20 now and then
/// never ends on the row where the shell reads the FIFO itself (run alone, 8
/// at once: 265 of 4,000 runs; obash and bash 3.2: none of 4,000; the same
/// row with the child ending 1 s later: none of 400). bash 4.2 and later
/// restarts an `open` that `SIGCHLD` interrupts, and macOS's FIFO open,
/// though its writer woke it, returns to be restarted when a signal is
/// pending: when the child has already ended, the open waits again for a
/// writer that is gone.
#[test]
fn a_redirection_the_child_fails_after_its_fifo_open_lets_the_reader_end() {
	let mut wrong = Vec::new();
	for (name, shell) in shells() {
		for entry in FAILS {
			if let Err(e) = run_row_as(name, &shell, entry) {
				let row = entry.0;
				wrong.push(format!("{name} {row}: {e}"));
			}
		}
	}
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// A test's reader of the FIFO given up before it reaches its open (a row
/// that failed early) leaves no thread behind: the wake-up open `give_up`
/// makes can come before the reader's own open, find no reader (`ENXIO`)
/// and leave the reader to wait in its open for ever, so `give_up` opens
/// again until the reader's thread has ended, and joins it. The reader
/// waits past its last stop check until the test lets it open, and the test
/// lets it only from `give_up`'s report of its first wake-up open, which
/// must have failed with `ENXIO`: that open came before the reader's, and
/// only a later one lets the reader go, whatever the scheduling.
#[test]
fn a_reader_given_up_before_its_open_leaves_no_thread() {
	let dir = tempfile::tempdir().unwrap();
	let fifo = dir.path().join("fifo");
	mkfifo(&fifo);
	let (told, at_open) = mpsc::channel();
	let (let_go, go_on) = mpsc::channel();
	let mut reader =
		FifoReader::start(&fifo, Signals { at_open: Some((told, go_on)), ..Signals::default() });
	at_open
		.recv_timeout(HANG)
		.expect("the reader never reached its open");
	let mut first = None;
	let ended = reader.give_up_watching(|opened| {
		first = Some(
			opened
				.as_ref()
				.map(|_| ())
				.map_err(std::io::Error::raw_os_error),
		);
		let _ = let_go.send(());
	});
	assert_eq!(
		first,
		Some(Err(Some(libc::ENXIO))),
		"give_up's first wake-up open did not find the FIFO without a reader"
	);
	assert!(ended, "the reader's thread did not end within 10 s of being given up");
	assert!(reader.ended(), "the reader's thread still runs after give_up");
}

/// A result the reader reached only after the deadline is late, though it
/// is already waiting when `finish_by` looks: the reader's gate opens 300 ms
/// after a 100 ms deadline, a writer writes `x` and closes, and `finish_by`
/// is called only once the reader's thread has sent its result and ended.
#[test]
fn a_result_reached_after_the_deadline_is_late_though_it_waits() {
	let dir = tempfile::tempdir().unwrap();
	let fifo = dir.path().join("fifo");
	mkfifo(&fifo);
	let gate = dir.path().join("go");
	let deadline = std::time::Instant::now() + Duration::from_millis(100);
	let reader =
		FifoReader::start(&fifo, Signals { gate: Some(gate.clone()), ..Signals::default() });
	std::thread::sleep(Duration::from_millis(400));
	std::fs::write(&gate, b"").unwrap();
	std::fs::OpenOptions::new()
		.write(true)
		.open(&fifo)
		.unwrap()
		.write_all(b"x")
		.unwrap();
	let waited = std::time::Instant::now();
	while !reader.ended() {
		assert!(waited.elapsed() < HANG, "the reader did not end after the writer closed");
		std::thread::sleep(Duration::from_millis(5));
	}
	let got = reader.finish_by(deadline);
	assert!(matches!(got, Err(FifoFailure::Late(_))), "{got:?}");
}

/// A reader with no end of file by the deadline it shares with its run
/// fails, though the writer would close later and the reader would then
/// have it all: the writer writes `x` and holds its write end 1 s, past a
/// 200 ms deadline, and `finish_by` returns at the deadline with
/// [`FifoFailure::Late`], not `x` a second later.
#[test]
fn a_reader_past_its_deadline_fails_though_the_writer_ends_later() {
	let dir = tempfile::tempdir().unwrap();
	let fifo = dir.path().join("fifo");
	mkfifo(&fifo);
	let start = std::time::Instant::now();
	let deadline = start + Duration::from_millis(200);
	let reader = FifoReader::start(&fifo, Signals::default());
	let writer = std::thread::spawn(move || {
		let mut w = std::fs::OpenOptions::new().write(true).open(fifo).unwrap();
		w.write_all(b"x").unwrap();
		std::thread::sleep(Duration::from_secs(1));
	});
	let got = reader.finish_by(deadline);
	let took = start.elapsed();
	writer.join().unwrap();
	assert!(matches!(got, Err(FifoFailure::Late(_))), "{got:?} after {took:?}");
	assert!(took < Duration::from_millis(900), "finish_by waited past its deadline: {took:?}");
}

/// obash's own message for a redirection its deferred child fails is bash
/// 5's, `$0: line N: ` and the reason, checked whole and for obash alone:
/// [`FAILS`] drops a leading `$0: ` for bash 3.2 (macOS's `/bin/bash` names
/// no line), so there a message without its line passes, and its `sed` takes
/// away whatever comes before `line N: `, a wrong line number too. Only the
/// message counts here, so the script holds the FIFO open (`exec 7<>`)
/// rather than reading it: no open of it waits, and no `cat` waits for an
/// end of file that macOS can lose (XNU's `soreceive`; the same shape hung
/// obash once in 8,432 runs in platform checks run 50256924172).
#[test]
fn obash_names_the_shell_and_the_line_of_a_failed_deferred_redirection() {
	let obash = pty_support::obash().to_owned();
	let tail = r#" & wait $!; sed -e "s#$D/##" "$D/err""#;
	let mut wrong = Vec::new();
	for (row, redirection, message) in [
		("3<&900", "3<&900", "900: Bad file descriptor"),
		("3<&- 4<&3", "3<&- 4<&3", "3: Bad file descriptor"),
		("a target of two words", "3> $two", "$two: ambiguous redirect"),
		("a missing file", r#"3< "$D/missing""#, "missing: No such file or directory"),
	] {
		let script = format!(
			r#"exec 7<> "$D/fifo"; two='a b'; /bin/sh -c 'echo ran' > "$D/fifo" 2> "$D/err" {redirection}{tail}"#
		);
		let want = format!("{obash}: line 1: {message}\n");
		match run(&obash, &script) {
			Ok(out) if String::from_utf8_lossy(&out.stdout) == want => {},
			Ok(out) => {
				wrong.push(format!("{row}: {:?}, want {want:?}", String::from_utf8_lossy(&out.stdout)));
			},
			Err(e) => wrong.push(format!("{row}: {e}")),
		}
	}
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// `/dev/fd/N` names the shell's fd N, which the engine reads as a dup of
/// N. When N is one of the host's own descriptors and no fd of the shell,
/// a deferred spawn's redirection fails with `EBADF`, as for a closed fd:
/// the process fails it after its FIFO open, so it never takes the host's
/// object, and the FIFO's reader still gets end of file. obash only: bash
/// has no host descriptors besides its own fds. Linux only: the script finds
/// a host descriptor in `/proc/$$/fd`, which macOS lacks, and its
/// `/dev/fd/N` names the shell's own fd N, not the host's.
#[cfg(target_os = "linux")]
const DEV_FD: &str = r#"
n=
for f in /proc/$$/fd/*; do
	f=${f##*/}
	[ "$f" -gt 2 ] || continue
	{ : <&"$f"; } 2>/dev/null && continue
	{ : >&"$f"; } 2>/dev/null && continue
	[ -e "/proc/$$/fd/$f" ] || continue
	n=$f
	break
done
[ -n "$n" ] || { echo "no host fd"; exit 1; }
/bin/sh -c 'cat <&3 > "$D/host.out"' > "$D/fifo" 2> "$D/host.err" 3< "/dev/fd/$n" &
cat "$D/fifo"
wait $!
echo "host $?"
/bin/sh -c 'cat <&3 > "$D/closed.out"' > "$D/fifo" 2> "$D/closed.err" 3< /dev/fd/900 &
cat "$D/fifo"
wait $!
echo "closed $?"
for f in host.out closed.out; do [ -e "$D/$f" ] && echo "$f ran" || echo "$f none"; done
sed -e "s#/dev/fd/$n#/dev/fd/N#" -e "s/line [0-9]*:/line L:/" "$D/host.err"
sed -e "s#/dev/fd/900#/dev/fd/N#" -e "s/line [0-9]*:/line L:/" "$D/closed.err"
"#;

#[cfg(target_os = "linux")]
#[test]
fn a_dev_fd_redirection_naming_a_host_descriptor_fails_as_a_closed_fd() {
	let out = run(pty_support::obash(), DEV_FD)
		.unwrap_or_else(|e| panic!("the redirection of a host descriptor: {e}"));
	let got = String::from_utf8_lossy(&out.stdout);
	let lines: Vec<&str> = got.lines().collect();
	assert!(out.status.success(), "{got:?} {:?}", String::from_utf8_lossy(&out.stderr));
	assert_eq!(
		lines.get(..4),
		Some(&["host 1", "closed 1", "host.out none", "closed.out none"][..]),
		"a process ran, or its status is not the failed redirection's: {got:?}"
	);
	assert_eq!(lines.len(), 6, "{got:?}");
	assert_eq!(lines[4], lines[5], "the same failure as a closed fd: {got:?}");
	assert!(lines[4].ends_with("Bad file descriptor"), "{got:?}");
}
