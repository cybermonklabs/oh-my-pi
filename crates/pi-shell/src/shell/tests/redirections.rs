//! Where an external command's standard streams go under redirections,
//! measured against Bash 5.2.21 and 5.3.0 running each script with `bash -c`
//! (the bash tool runs a command string). Each script runs through
//! [`Shell::run`] in a fresh directory.

#![cfg(unix)]

use std::fmt::Write as _;

use super::*;

/// One script and what Bash leaves behind.
struct Row {
	script: &'static str,
	/// FIFOs to create before the run.
	fifos:  &'static [&'static str],
	/// Everything the run writes, with each `NAME: line N: ` prefix removed.
	output: &'static str,
	status: i32,
	/// Files and their contents (prefixes removed); `None`: must not exist.
	files:  &'static [(&'static str, Option<&'static str>)],
}

/// Removes the `NAME: line N: ` prefix Bash and the shell put on their own
/// diagnostics, whose `NAME` differs between them.
fn strip_prefixes(text: &str) -> String {
	text
		.split_inclusive('\n')
		.map(|line| {
			let Some(at) = line.find(": line ") else {
				return line;
			};
			let rest = &line[at + ": line ".len()..];
			let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
			match rest[digits..].strip_prefix(": ") {
				Some(body) if digits > 0 && !line[..at].contains(' ') => body,
				_ => line,
			}
		})
		.collect()
}

async fn check(rows: &[Row]) {
	let mut failures = Vec::new();
	for row in rows {
		let dir = tempfile::tempdir().expect("temp dir");
		for fifo in row.fifos {
			let path =
				std::ffi::CString::new(dir.path().join(fifo).into_os_string().into_encoded_bytes())
					.expect("path");
			// SAFETY: `path` is a NUL-terminated string that outlives the call.
			assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0, "mkfifo {fifo}");
		}
		let (tx, rx) = flume::unbounded::<String>();
		let result = Shell::new(None)
			.run(
				ShellRunOptions {
					command: row.script.to_owned(),
					cwd: Some(dir.path().to_string_lossy().into_owned()),
					..Default::default()
				},
				Some(tx),
				CancelToken::new(Some(10_000)),
			)
			.await
			.expect("run");
		let output = strip_prefixes(&rx.drain().collect::<String>());
		let mut got =
			format!("status {:?} timed_out {}\n{output}", result.exit_code, result.timed_out);
		let mut want = format!("status {:?} timed_out false\n{}", Some(row.status), row.output);
		for (name, contents) in row.files {
			let read = std::fs::read_to_string(dir.path().join(name)).ok();
			let _ = writeln!(got, "-- {name}: {:?}", read.as_deref().map(strip_prefixes));
			let _ = writeln!(want, "-- {name}: {:?}", contents.map(str::to_owned));
		}
		if got != want {
			failures.push(format!("`{}`\n  want: {want:?}\n  got:  {got:?}", row.script));
		}
	}
	assert!(
		failures.is_empty(),
		"{} of {} rows differ from Bash:\n{}",
		failures.len(),
		rows.len(),
		failures.join("\n")
	);
}

/// An external command gets a standard descriptor the script closed, or any
/// other descriptor it closed, closed, as in Bash, not the null device: a
/// write to it fails.
///
/// Each row turns the command's status into a word of its own, because the
/// message and the status of a failed write belong to whichever shell
/// `/bin/sh` is (dash gives 2 for a closed stderr, Bash gives 1); what the
/// rows pin is the contract both report: the write fails, the command says
/// so, and the text never reaches the host's own stream or a file.
#[tokio::test(flavor = "multi_thread")]
async fn a_closed_descriptor_stays_closed_in_an_external_command() {
	check(&[
		Row {
			script: "/bin/sh -c 'echo LEAKED >&2' 2>&-; if [ $? -ne 0 ]; then echo closed; fi",
			fifos:  &[],
			output: "closed\n",
			status: 0,
			files:  &[],
		},
		Row {
			script: "/bin/sh -c 'echo LEAKED' >&- 2>e; if [ $? -ne 0 ]; then echo closed; fi; if [ \
			         -s e ]; then echo diagnosed; fi; if grep -q LEAKED e; then echo leaked; fi",
			fifos:  &[],
			output: "closed\ndiagnosed\n",
			status: 0,
			files:  &[],
		},
		Row {
			script: "{ /bin/sh -c 'echo X >&5' 5>&- 2>e; if [ $? -ne 0 ]; then echo closed; fi; } 5>f",
			fifos:  &[],
			output: "closed\n",
			status: 0,
			files:  &[("f", Some(""))],
		},
		// A background command whose FIFO open its own process makes.
		Row {
			script: "/bin/sh -c 'echo LEAKED >&2; if [ $? -ne 0 ]; then echo closed; fi' 2>&- >f & \
			         /bin/cat f; wait $!; echo s=$?",
			fifos:  &["f"],
			output: "closed\ns=0\n",
			status: 0,
			files:  &[],
		},
	])
	.await;
}

/// A text file the kernel refuses with `ENOEXEC` runs as a script, and its
/// commands still find the descriptor the caller closed closed.
///
/// This is where the shell leaves Bash on purpose. Bash 5.2.21 and 5.3.0
/// both recover by starting a shell on the file, and the `open` of the file
/// lands on the lowest free descriptor — descriptor 2 when the caller wrote
/// `2>&-`. Bash leaves it there, so the script's own commands are handed a
/// readable descriptor onto the script's text (`readlink /proc/self/fd/2`
/// in the child names the script). The shell reads the file through the
/// host instead and has no such descriptor, so the slot stays closed, which
/// is what the caller asked for and what every other closed-descriptor row
/// gets. The visible difference is small and in the caller's favour: a
/// failing write to descriptor 2 inside such a script ends the command with
/// the status its shell gives a failed `dup` (2 in dash) instead of the
/// status it gives a failed `write` (1).
#[tokio::test(flavor = "multi_thread")]
async fn a_closed_descriptor_stays_closed_in_a_script_the_kernel_refused() {
	check(&[Row {
		script: "printf '%s\\n' \"/bin/sh -c 'exec 9>&2'\" 'if [ $? -ne 0 ]; then echo fd2-closed; \
		         else echo fd2-open; fi' > sc; chmod +x sc; ./sc 2>&- > out",
		fifos:  &[],
		output: "",
		status: 0,
		files:  &[("out", Some("fd2-closed\n"))],
	}])
	.await;
}

/// A command whose redirection open waits (a FIFO: the process applies its
/// redirections itself) gets the host process's descriptors that have no
/// close-on-exec, as bash's children and this shell's other spawns do: a
/// make jobserver's pipe the host inherited reaches `make > out 9> fifo &`
/// as it reaches `make`. And `/dev/fd/N` naming such a host descriptor, which
/// is no descriptor of the script, fails as `3<&N` does, in its place after
/// the FIFO open: the process never takes the host's object through it, and
/// the FIFO's reader (`cat fifo`) gets end of file.
///
/// A failed check prints what the run did: the first command's own
/// descriptors with their targets (`ls -l /proc/$$/fd`), and the record of
/// the FIFO ([`fifo_watch`]), with the marks `after-cat` and `after-wait`
/// that the script leaves where part one's `cat` and `wait` returned.
#[tokio::test(flavor = "multi_thread")]
async fn a_deferred_command_keeps_the_hosts_inherited_fds_but_takes_none_by_dev_fd() {
	use std::{
		io::Write as _,
		os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd},
	};

	let dir = tempfile::tempdir().expect("temp dir");
	let fifo = std::ffi::CString::new(
		dir.path()
			.join("fifo")
			.into_os_string()
			.into_encoded_bytes(),
	)
	.expect("path");
	// SAFETY: `fifo` is a NUL-terminated string that outlives the call.
	assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0, "mkfifo");
	// The host's descriptor: a pipe's read end without close-on-exec, at 50
	// or above, holding a line; its write end is closed, so a read ends.
	let (read, mut write) = std::io::pipe().expect("pipe");
	write.write_all(b"HOST-ONLY\n").expect("write");
	drop(write);
	// SAFETY: F_DUPFD makes a new descriptor of `read`'s pipe without
	// close-on-exec.
	let n = unsafe { libc::fcntl(read.as_raw_fd(), libc::F_DUPFD, 50) };
	assert!(n >= 50, "F_DUPFD: {}", std::io::Error::last_os_error());
	// SAFETY: `n` is a new descriptor nothing else owns.
	let host = unsafe { OwnedFd::from_raw_fd(n) };
	drop(read);
	let script = format!(
		"/bin/sh -c 'ls -l /proc/$$/fd > fds 2>&1; if [ -e /dev/fd/{n} ]; then echo has; else echo \
		 none; fi > kept' > fifo &
cat fifo
: > after-cat
wait
: > after-wait
/bin/sh -c 'cat <&3 > took' > fifo 3< /dev/fd/{n} &
cat fifo
wait $!
echo \"status $?\"
cat kept; if [ -e took ]; then echo took; cat took; else echo refused; fi"
	);
	let (tx, rx) = flume::unbounded::<String>();
	let watch = fifo_watch::Watch::start(dir.path(), &["fifo"], rx);
	let result = Shell::new(None)
		.run(
			ShellRunOptions {
				command: script,
				cwd: Some(dir.path().to_string_lossy().into_owned()),
				..Default::default()
			},
			Some(tx),
			CancelToken::new(Some(10_000)),
		)
		.await
		.expect("run");
	drop(host);
	let (raw, record) = watch.finish();
	let output = strip_prefixes(&raw);
	let fds = std::fs::read_to_string(dir.path().join("fds"))
		.unwrap_or_else(|error| format!("UNKNOWN: the command wrote no list ({error})\n"));
	let report = format!("-- the first command's descriptors (ls -l /proc/$$/fd) --\n{fds}{record}");
	assert!(!result.timed_out, "{output}\n{report}");
	let lines: Vec<&str> = output
		.lines()
		.filter(|l| !l.ends_with("Bad file descriptor"))
		.collect();
	assert_eq!(
		lines,
		["status 1", "has", "refused"],
		"an inherited fd did not reach the process, or /dev/fd/{n} took the host's object: \
		 {output:?}\n{report}"
	);
	assert!(
		output
			.lines()
			.any(|l| l.ends_with(&format!("/dev/fd/{n}: Bad file descriptor"))),
		"/dev/fd/{n} was not refused as a closed fd: {output:?}\n{report}"
	);
}

/// What a run did to its FIFOs, for the report of a failed check: every
/// open, last close and creation in the run's directory, in the kernel's
/// order (inotify), each with the time the record read it; the FIFOs'
/// holders, read once, if the run has not ended after 5 s; and the run's
/// output, with the time each chunk came.
///
/// A last close is that of an open file description, which every copy of it
/// keeps open: a copy in a process another thread of this process forked,
/// or a reference another thread holds for a moment (a fork, or a listing of
/// `/proc/self/fd`, under way), whose close of the description may wait
/// until that thread runs again. So the order shows when an end outlived its
/// holder's close, even where no descriptor table names a holder by then.
/// While the run goes, the record reads no descriptor: a read of
/// `/proc/<pid>/fd` takes such a reference to every description it lists.
/// Linux only; elsewhere the report has the output alone.
#[cfg(target_os = "linux")]
mod fifo_watch {
	use std::{
		fmt::Write as _,
		io,
		os::{
			fd::{AsRawFd as _, FromRawFd as _, OwnedFd},
			unix::ffi::OsStrExt as _,
		},
		path::{Path, PathBuf},
		sync::{
			Arc,
			atomic::{AtomicBool, Ordering},
		},
		thread::JoinHandle,
		time::{Duration, Instant},
	};

	/// How long a run goes before the record reads the FIFOs' holders.
	const HUNG: Duration = Duration::from_secs(5);

	/// The threads that record one run until [`Watch::finish`].
	pub(super) struct Watch {
		stop:   Arc<AtomicBool>,
		events: JoinHandle<String>,
		chunks: JoinHandle<(String, String)>,
	}

	impl Watch {
		/// Starts recording the FIFOs `fifos` in `dir`, and the output
		/// chunks `rx` brings.
		pub(super) fn start(dir: &Path, fifos: &[&str], rx: flume::Receiver<String>) -> Self {
			let start = Instant::now();
			let stop = Arc::new(AtomicBool::new(false));
			let paths: Vec<PathBuf> = fifos
				.iter()
				.map(|name| std::fs::canonicalize(dir.join(name)).unwrap_or_else(|_| dir.join(name)))
				.collect();
			let inotify = watch_dir(dir);
			let events = {
				let stop = Arc::clone(&stop);
				std::thread::Builder::new()
					.name("fifo-events".to_owned())
					.spawn(move || events(inotify, &paths, &stop, start))
					.expect("the FIFO event thread")
			};
			let chunks = {
				let stop = Arc::clone(&stop);
				std::thread::Builder::new()
					.name("fifo-chunks".to_owned())
					.spawn(move || chunks(&rx, &stop, start))
					.expect("the output thread")
			};
			Self { stop, events, chunks }
		}

		/// Stops the threads: the run's whole output, and the record.
		pub(super) fn finish(self) -> (String, String) {
			self.stop.store(true, Ordering::SeqCst);
			let events = self
				.events
				.join()
				.unwrap_or_else(|_| "UNKNOWN: the event thread panicked\n".to_owned());
			let (raw, chunks) = self.chunks.join().unwrap_or_else(|_| {
				(String::new(), "UNKNOWN: the output thread panicked\n".to_owned())
			});
			let record = format!(
				"-- the opens, last closes and creations in the run's directory (inotify, in the \
				 kernel's order) --\n{events}-- output chunks over time --\n{chunks}"
			);
			(raw, record)
		}
	}

	/// Milliseconds in `d`.
	const fn ms(d: Duration) -> f64 {
		d.as_secs_f64() * 1e3
	}

	/// An inotify descriptor that reports the opens, last closes and
	/// creations in `dir`.
	fn watch_dir(dir: &Path) -> io::Result<OwnedFd> {
		// SAFETY: inotify_init1 takes flags and returns a new descriptor or -1.
		let raw = unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) };
		if raw < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: `raw` is a new descriptor nothing else owns.
		let fd = unsafe { OwnedFd::from_raw_fd(raw) };
		let path = std::ffi::CString::new(dir.as_os_str().as_bytes())?;
		let mask = libc::IN_OPEN | libc::IN_CLOSE_WRITE | libc::IN_CLOSE_NOWRITE | libc::IN_CREATE;
		// SAFETY: `fd` is an inotify descriptor and `path` a NUL-terminated
		// string, both alive for the call.
		if unsafe { libc::inotify_add_watch(fd.as_raw_fd(), path.as_ptr(), mask) } < 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(fd)
	}

	/// The events `fd` has within `wait_ms` milliseconds: `f` gets each
	/// one's name and mask. Returns how many there were.
	fn read_events(fd: &OwnedFd, wait_ms: i32, mut f: impl FnMut(&str, u32)) -> usize {
		let mut pfd = libc::pollfd { fd: fd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
		// SAFETY: one `pollfd`, valid for the call.
		unsafe { libc::poll(&raw mut pfd, 1, wait_ms) };
		let mut buf = [0_u8; 16 << 10];
		// SAFETY: `buf` is valid for writes of its whole length.
		let n = unsafe { libc::read(fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
		let n = usize::try_from(n).unwrap_or(0);
		let (mut at, mut count) = (0, 0);
		// Each event: wd, mask, cookie and len (four 32-bit fields), then a
		// name of len bytes, NUL-padded.
		while at + 16 <= n {
			let field = |i: usize| {
				u32::from_ne_bytes([buf[at + i], buf[at + i + 1], buf[at + i + 2], buf[at + i + 3]])
			};
			let (mask, len) = (field(4), field(12) as usize);
			let named = &buf[at + 16..(at + 16 + len).min(n)];
			let named = named.split(|&b| b == 0).next().unwrap_or_default();
			f(&String::from_utf8_lossy(named), mask);
			at += 16 + len;
			count += 1;
		}
		count
	}

	/// The names of the inotify event kinds in `mask`.
	fn kinds(mask: u32) -> String {
		[
			(libc::IN_OPEN, "open"),
			(libc::IN_CLOSE_WRITE, "last-close(written)"),
			(libc::IN_CLOSE_NOWRITE, "last-close(not-written)"),
			(libc::IN_CREATE, "create"),
			// IN_Q_OVERFLOW: the queue lost events.
			(0x0000_4000, "QUEUE-OVERFLOW"),
		]
		.into_iter()
		.filter(|&(bit, _)| mask & bit != 0)
		.map(|(_, kind)| kind)
		.collect::<Vec<_>>()
		.join("+")
	}

	/// Every event `inotify` reports until `stop`, one line each with the
	/// time it was read; and, once, the holders of `fifos` if the run has
	/// not ended after [`HUNG`].
	fn events(
		inotify: io::Result<OwnedFd>,
		fifos: &[PathBuf],
		stop: &AtomicBool,
		start: Instant,
	) -> String {
		let fd = match inotify {
			Ok(fd) => fd,
			Err(error) => return format!("UNKNOWN: no inotify watch ({error})\n"),
		};
		let mut out = String::new();
		let (mut seen, mut looked) = (0_usize, false);
		loop {
			let done = stop.load(Ordering::SeqCst);
			seen += read_events(&fd, 5, |named, mask| {
				let _ = writeln!(out, "{:>10.3} ms {named} {}", ms(start.elapsed()), kinds(mask));
			});
			if !done && !looked && start.elapsed() >= HUNG {
				looked = true;
				let _ = writeln!(
					out,
					"{:>10.3} ms the run has not ended; the FIFOs' holders: {:?}",
					ms(start.elapsed()),
					holders(fifos)
				);
			}
			if done {
				break;
			}
		}
		if seen == 0 {
			out.push_str("UNKNOWN: the watch reported no event, not even the FIFOs'\n");
		}
		out
	}

	/// The access an fdinfo `flags` value gives: `path`, `r`, `w` or `rw`.
	const fn access(flags: Option<u32>) -> &'static str {
		match flags {
			Some(f) if f & 0o10_000_000 != 0 => "path",
			Some(f) if f & 3 == 0 => "r",
			Some(f) if f & 3 == 1 => "w",
			Some(f) if f & 3 == 2 => "rw",
			_ => "?",
		}
	}

	/// `pid <pid> (<name>) <state> parent <ppid>`, from `/proc/<pid>/stat`.
	fn describe(pid: &str) -> String {
		let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
		let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else {
			return format!("pid {pid}");
		};
		if close < open {
			return format!("pid {pid}");
		}
		let mut rest = stat[close + 1..].split_whitespace();
		let (state, parent) = (rest.next().unwrap_or("?"), rest.next().unwrap_or("?"));
		format!("pid {pid} ({}) {state} parent {parent}", &stat[open + 1..close])
	}

	/// Every descriptor of one of `fifos` in the processes `/proc` lists,
	/// and in this process's threads whose descriptor table is their own
	/// (`fifo-release`), with the FIFO's name and its access, sorted.
	fn holders(fifos: &[PathBuf]) -> Vec<String> {
		let me = std::process::id().to_string();
		let mut out = Vec::new();
		let Ok(procs) = std::fs::read_dir("/proc") else {
			return vec!["UNKNOWN: /proc unreadable".to_owned()];
		};
		for entry in procs.flatten() {
			let pid = entry.file_name().to_string_lossy().into_owned();
			if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
				continue;
			}
			let who = if pid == me {
				format!("self {pid}")
			} else {
				describe(&pid)
			};
			let mut tables = vec![(format!("/proc/{pid}"), who)];
			if pid == me
				&& let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task"))
			{
				for task in tasks.flatten() {
					let tid = task.file_name().to_string_lossy().into_owned();
					let comm = std::fs::read_to_string(format!("/proc/{pid}/task/{tid}/comm"))
						.unwrap_or_default();
					if comm.trim() == "fifo-release" {
						tables.push((
							format!("/proc/{pid}/task/{tid}"),
							format!("self thread {tid} fifo-release"),
						));
					}
				}
			}
			for (base, label) in tables {
				let Ok(fds) = std::fs::read_dir(format!("{base}/fd")) else {
					continue;
				};
				for fd in fds.flatten() {
					let Ok(target) = std::fs::read_link(fd.path()) else {
						continue;
					};
					let Some(fifo) = fifos.iter().find(|p| **p == target) else {
						continue;
					};
					let name = fifo.file_name().unwrap_or_default().to_string_lossy();
					let n = fd.file_name().to_string_lossy().into_owned();
					let flags = std::fs::read_to_string(format!("{base}/fdinfo/{n}"))
						.ok()
						.and_then(|info| {
							info
								.lines()
								.find_map(|l| l.strip_prefix("flags:").map(|v| v.trim().to_owned()))
						})
						.and_then(|v| u32::from_str_radix(&v, 8).ok());
					out.push(format!("{name}: {label} fd {n} {}", access(flags)));
				}
			}
		}
		out.sort();
		out
	}

	/// The output `rx` brings until `stop`, and each chunk with the time it
	/// came.
	fn chunks(rx: &flume::Receiver<String>, stop: &AtomicBool, start: Instant) -> (String, String) {
		let mut raw = String::new();
		let mut timeline = String::new();
		loop {
			match rx.recv_timeout(Duration::from_millis(1)) {
				Ok(chunk) => {
					let _ = writeln!(timeline, "{:>10.3} ms {chunk:?}", ms(start.elapsed()));
					raw.push_str(&chunk);
				},
				Err(flume::RecvTimeoutError::Disconnected) => break,
				Err(flume::RecvTimeoutError::Timeout) if stop.load(Ordering::SeqCst) => break,
				Err(flume::RecvTimeoutError::Timeout) => {},
			}
		}
		for chunk in rx.drain() {
			raw.push_str(&chunk);
		}
		(raw, timeline)
	}
}

/// Off Linux there is no inotify or `/proc` to read: the output alone.
#[cfg(not(target_os = "linux"))]
mod fifo_watch {
	/// The run's output, collected until [`Watch::finish`].
	pub(super) struct Watch(flume::Receiver<String>);

	impl Watch {
		/// Collects the output chunks `rx` brings.
		pub(super) const fn start(
			_dir: &std::path::Path,
			_fifos: &[&str],
			rx: flume::Receiver<String>,
		) -> Self {
			Self(rx)
		}

		/// The run's whole output, and a record that says nothing was read.
		pub(super) fn finish(self) -> (String, String) {
			(self.0.drain().collect(), "-- no FIFO record off Linux --\n".to_owned())
		}
	}
}
