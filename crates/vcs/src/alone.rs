//! Rows that run alone in a process of their own, which is the child
//! subreaper of every process they start (Linux).
//!
//! A row that ends processes its fixture or the code under test started (a
//! git, the processes a git started) cannot signal them by pid or by group:
//! once a parent reaps one of them, its pid and its group's id can name
//! another process, and a process that starts after the row listed the
//! fixture's children is in no such list. A child subreaper
//! (`PR_SET_CHILD_SUBREAPER`) adopts each process below it whose parent
//! ends. So the row kills and reaps its own children until the kernel
//! reports none: each is signalled through a pidfd of a process that is
//! still this one's child, and no process below the row escapes.
//!
//! The attribute is the whole process's, and libtest runs the rows of a test
//! binary as threads of one process, as `cargo test` and Bazel's `rust_test`
//! run this crate's; only nextest gives each row a process. In a shared
//! process the subreaper would adopt the processes of other rows, and its
//! kills would reach their children. So [`alone`] runs the row again in a
//! process that runs only it.
//!
//! The children are read from the parent field of each `/proc/<pid>/stat`:
//! this kernel may have no `/proc/<pid>/task/<tid>/children`.
//!
//! macOS has no child subreaper: its rows still signal by pid, and a pid the
//! row read can name another process once its process was reaped.

use std::{
	env,
	ffi::OsString,
	fs,
	io::{Read, Seek},
	os::fd::{AsRawFd, FromRawFd, OwnedFd},
	process::{Command, Stdio},
	time::{Duration, Instant},
};

/// Set on the process [`alone`] starts: the name of the row it runs alone.
const ENV_ALONE: &str = "OMP_VCS_TEST_ALONE";

/// How long [`Alone::reap`] kills a row's processes when [`Alone`] drops.
pub const REAP_LIMIT: Duration = Duration::from_secs(30);

/// This process runs one row alone, as the child subreaper of every process
/// the row starts ([`alone`]). When it drops, it kills and reaps every
/// process the row left, and fails the row if one outlives [`REAP_LIMIT`].
/// It drops after the row's own waits: it reaps every child.
pub struct Alone {
	/// This process's pid, which `/proc` gives too: the parent field of
	/// each child's `stat`.
	me: libc::pid_t,
}

/// The arguments that make libtest run the row `name` and no other. The
/// first two are [`KEEP_ENV`](crate::test_common::KEEP_ENV): this process
/// already has the isolated environment, and its copy keeps it with the
/// variable that selects the row. Without them the copy would start again
/// before `main` with those two put first, and then its arguments would not
/// be these.
const fn alone_args(name: &str) -> [&str; 6] {
	let [skip, keeps] = crate::test_common::KEEP_ENV;
	[skip, keeps, "--exact", name, "--nocapture", "--test-threads=1"]
}

/// Run the row at `row` alone in a process of its own, which is the child
/// subreaper of every process the row starts. `row` is the row's path as
/// `module_path!()` gives it: the crate's name, the row's module, then the
/// row's name.
///
/// In that process this returns [`Alone`], and the row runs on. In any
/// other, it runs that process, fails unless the row passed there, and
/// returns `None`: the row ends.
pub fn alone(row: &str) -> Option<Alone> {
	let (_, name) = row.split_once("::").expect("crate-qualified row path");
	// The variable alone does not make this process the row's: a run that
	// inherited it may run other rows too. The arguments select this row and
	// no other.
	if env::var_os(ENV_ALONE).is_some_and(|alone| alone == name)
		&& env::args_os()
			.skip(1)
			.eq(alone_args(name).map(OsString::from))
	{
		return Some(Alone::start());
	}
	// A file, not a pipe: a process the row leaves cannot hold this wait.
	let mut out = tempfile::tempfile().expect("output file");
	let status = Command::new(env::current_exe().expect("test binary"))
		.args(alone_args(name))
		.env(ENV_ALONE, name)
		.stdin(Stdio::null())
		.stdout(out.try_clone().expect("output file"))
		.stderr(out.try_clone().expect("output file"))
		.status()
		.expect("run the row alone");
	let mut bytes = Vec::new();
	out.rewind().expect("rewind the output");
	out.read_to_end(&mut bytes).expect("read the output");
	let text = String::from_utf8_lossy(&bytes);
	// libtest's summary of one row that passed: a name that no row has runs
	// none, and must not pass.
	let passed = text
		.lines()
		.any(|line| line.starts_with("test result: ok. 1 passed;"));
	assert!(status.success() && passed, "{name}, run alone: {status}\n{text}");
	// What the row printed, a skip's reason too; libtest shows it as the
	// row's own output.
	eprint!("{text}");
	None
}

impl Alone {
	/// Make this process the child subreaper of every process the row
	/// starts.
	fn start() -> Self {
		// SAFETY: getpid has no preconditions.
		let me = unsafe { libc::getpid() };
		// `/proc` gives the pids of the namespace it was mounted for: a
		// parent field there is this process's pid only in its own namespace.
		// `NStgid` lists this process's pid in that namespace and in each
		// one nested below it: one value is this process's own namespace.
		let status = fs::read_to_string("/proc/self/status").expect("read /proc/self/status");
		let ids = status
			.lines()
			.find_map(|line| line.strip_prefix("NStgid:"))
			.map(|ids| ids.split_whitespace().collect::<Vec<_>>());
		assert_eq!(
			ids,
			Some(vec![me.to_string().as_str()]),
			"/proc is not this process's pid namespace's"
		);
		let (on, unused): (libc::c_ulong, libc::c_ulong) = (1, 0);
		// SAFETY: PR_SET_CHILD_SUBREAPER reads its second argument as a flag;
		// the other three are unused.
		let set = unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, on, unused, unused, unused) };
		assert_eq!(set, 0, "become a child subreaper: {}", std::io::Error::last_os_error());
		Self { me }
	}

	/// Kill and reap each child of this process until the kernel reports
	/// none; an error names what is left after `limit`, and the first error
	/// a child gave. Each process below this one whose parent ends becomes
	/// a child, so this ends every process the row started. A child that
	/// gives an error does not stop the reap of the others.
	///
	/// A child is signalled and reaped through a pidfd, once the kernel
	/// shows the pidfd's process is a child of this one ([`own_child`]). No
	/// other waiter may take this process's children meanwhile: it would
	/// lose their exit status. Call it after the row's own waits.
	pub fn reap(&self, limit: Duration) -> Result<(), String> {
		let deadline = Instant::now() + limit;
		let mut failed: Option<String> = None;
		loop {
			if !has_children()? {
				return failed.map_or(Ok(()), Err);
			}
			let children = self.children()?;
			if Instant::now() >= deadline {
				let left = if children.is_empty() {
					format!("the kernel reports children /proc does not list, after {limit:?}")
				} else {
					format!("children outlived {limit:?} of kills: {children:?}")
				};
				return Err(match failed {
					Some(first) => format!("{first}; {left}"),
					None => left,
				});
			}
			for child in children {
				if let Err(err) = kill_and_reap(child) {
					failed.get_or_insert(err);
				}
			}
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	/// The processes below this one that run. One whose threads all ended is
	/// a zombie that has yet to be reaped, and is left out; one whose main
	/// thread ended while another runs still runs.
	pub fn running(&self) -> Vec<libc::pid_t> {
		let all = processes().expect("list the processes");
		let mut below = vec![self.me];
		let mut running = Vec::new();
		let mut next = 0;
		while let Some(&parent) = below.get(next) {
			next += 1;
			for &(pid, state, of) in &all {
				if of == parent {
					below.push(pid);
					if !crate::git::ended_state(state) || crate::git::threads_run(&pid.to_string()) {
						running.push(pid);
					}
				}
			}
		}
		running
	}

	/// The children of this process, zombies too.
	fn children(&self) -> Result<Vec<libc::pid_t>, String> {
		Ok(processes()?
			.into_iter()
			.filter(|&(_, _, parent)| parent == self.me)
			.map(|(pid, ..)| pid)
			.collect())
	}
}

/// SIGKILL `pid` and reap it without a wait, if it is a child of this
/// process: see [`Alone::reap`]. A child that already ended is reaped
/// without a signal, and a failed signal still leaves a reap to try.
fn kill_and_reap(pid: libc::pid_t) -> Result<(), String> {
	let Some(child) = own_child(pid)? else {
		return Ok(());
	};
	if reap_ended(pid, &child)? {
		return Ok(());
	}
	let sent = signal(&child, libc::SIGKILL);
	reap_ended(pid, &child)?;
	sent.map(|_| ())
}

/// Reap the child `pidfd` holds if it has ended; whether it is gone, reaped
/// here or by another waiter. One that has not ended yet is reaped on a
/// later pass.
fn reap_ended(pid: libc::pid_t, pidfd: &OwnedFd) -> Result<bool, String> {
	let id = libc::id_t::try_from(pidfd.as_raw_fd()).map_err(|err| format!("pidfd: {err}"))?;
	loop {
		// SAFETY: an all-zero siginfo_t is a valid value.
		let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
		// SAFETY: waitid(2) writes only `info`.
		let waited = unsafe {
			libc::waitid(
				libc::P_PIDFD,
				id,
				&raw mut info,
				libc::WEXITED | libc::WNOHANG | libc::__WALL,
			)
		};
		let err = std::io::Error::last_os_error();
		match (waited, err.raw_os_error()) {
			// With WNOHANG, a child that has not ended leaves the pid 0.
			// SAFETY: waitid wrote a SIGCHLD record or left the zeroes.
			(0, _) => return Ok(unsafe { info.si_pid() } != 0),
			// Reaped by another waiter.
			(_, Some(libc::ECHILD)) => return Ok(true),
			(_, Some(libc::EINTR)) => {},
			_ => return Err(format!("waitid on the pidfd of {pid}: {err}")),
		}
	}
}

/// A pidfd of `pid` if that pid names a child of this process that is not
/// yet reaped; `None` if it names no process or another process's child.
/// The kernel decides: a wait on the pidfd fails with ECHILD unless its
/// process is a child of this one. A child keeps its pid until it is
/// reaped, so the pidfd holds that child from its open on.
fn own_child(pid: libc::pid_t) -> Result<Option<OwnedFd>, String> {
	let zero: libc::c_long = 0;
	// SAFETY: pidfd_open(2) takes a pid and flags, and returns a new
	// descriptor or -1; six argument words, as musl's syscall(3) reads them.
	let fd = unsafe {
		libc::syscall(libc::SYS_pidfd_open, libc::c_long::from(pid), zero, zero, zero, zero, zero)
	};
	if fd < 0 {
		let err = std::io::Error::last_os_error();
		// Reaped since the list was read.
		return if err.raw_os_error() == Some(libc::ESRCH) {
			Ok(None)
		} else {
			Err(format!("pidfd_open {pid}: {err}"))
		};
	}
	let fd = i32::try_from(fd).map_err(|err| format!("pidfd of {pid}: {err}"))?;
	// SAFETY: the descriptor is new, and this is its one owner.
	let fd = unsafe { OwnedFd::from_raw_fd(fd) };
	let id = libc::id_t::try_from(fd.as_raw_fd()).map_err(|err| format!("pidfd: {err}"))?;
	loop {
		// SAFETY: an all-zero siginfo_t is a valid value.
		let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
		// SAFETY: waitid(2) writes only `info`; WNOWAIT leaves the child
		// waitable.
		let waited = unsafe {
			libc::waitid(
				libc::P_PIDFD,
				id,
				&raw mut info,
				libc::WEXITED | libc::WNOHANG | libc::WNOWAIT | libc::__WALL,
			)
		};
		let err = std::io::Error::last_os_error();
		match (waited, err.raw_os_error()) {
			(0, _) => return Ok(Some(fd)),
			(_, Some(libc::ECHILD)) => return Ok(None),
			(_, Some(libc::EINTR)) => {},
			_ => return Err(format!("waitid on the pidfd of {pid}: {err}")),
		}
	}
}

/// Send `signal` to the process `pidfd` holds; whether it was sent. A
/// process reaped since gets none, and that is not an error.
fn signal(pidfd: &OwnedFd, signal: libc::c_int) -> Result<bool, String> {
	let zero: libc::c_long = 0;
	// SAFETY: pidfd_send_signal(2) signals the pidfd's process alone; no
	// siginfo, no flags; six argument words, as musl's syscall(3) reads
	// them.
	let sent = unsafe {
		libc::syscall(
			libc::SYS_pidfd_send_signal,
			libc::c_long::from(pidfd.as_raw_fd()),
			libc::c_long::from(signal),
			zero,
			zero,
			zero,
			zero,
		)
	};
	let err = std::io::Error::last_os_error();
	if sent == 0 {
		Ok(true)
	} else if err.raw_os_error() == Some(libc::ESRCH) {
		Ok(false)
	} else {
		Err(format!("pidfd_send_signal {signal}: {err}"))
	}
}

/// SIGKILL `pid` through a pidfd if it is a child of this process that is
/// not yet reaped ([`own_child`]); the pidfd, if the signal was sent to
/// such a child. A row's process adopts what the row's processes leave,
/// so this reaches a process the row started once its parent ended. The
/// pidfd holds the child the pid names when it opens, which need not be
/// the process the caller read the pid for: a caller knows the pid still
/// names its process.
pub fn kill_own_child(pid: libc::pid_t) -> Result<Option<OwnedFd>, String> {
	let Some(child) = own_child(pid)? else {
		return Ok(None);
	};
	Ok(signal(&child, libc::SIGKILL)?.then_some(child))
}

impl Drop for Alone {
	fn drop(&mut self) {
		let left = self.reap(REAP_LIMIT).err();
		// A row that already fails keeps its own message.
		assert!(
			left.is_none() || std::thread::panicking(),
			"the row's processes: {}",
			left.as_deref().unwrap_or_default()
		);
	}
}

/// Whether this process has a child, a zombie too, as the kernel counts
/// them: a `/proc` list that misses one cannot end a reap.
fn has_children() -> Result<bool, String> {
	loop {
		// SAFETY: an all-zero siginfo_t is a valid value.
		let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
		// SAFETY: waitid(2) writes only `info`; WNOWAIT leaves a child
		// waitable.
		let waited = unsafe {
			libc::waitid(
				libc::P_ALL,
				0,
				&raw mut info,
				libc::WEXITED | libc::WNOHANG | libc::WNOWAIT | libc::__WALL,
			)
		};
		if waited == 0 {
			return Ok(true);
		}
		let err = std::io::Error::last_os_error();
		match err.raw_os_error() {
			Some(libc::ECHILD) => return Ok(false),
			Some(libc::EINTR) => {},
			_ => return Err(format!("waitid: {err}")),
		}
	}
}

/// The pid, state and parent of each process, from `/proc`. A process that
/// ended since the list was read is left out; any other failure to read
/// one is an error.
fn processes() -> Result<Vec<(libc::pid_t, u8, libc::pid_t)>, String> {
	let mut all = Vec::new();
	for entry in fs::read_dir("/proc").map_err(|err| format!("list /proc: {err}"))? {
		let entry = entry.map_err(|err| format!("list /proc: {err}"))?;
		let Some(pid) = entry
			.file_name()
			.to_str()
			.and_then(|name| name.parse::<libc::pid_t>().ok())
		else {
			continue;
		};
		if let Some((state, parent)) = stat(pid)? {
			all.push((pid, state, parent));
		}
	}
	Ok(all)
}

/// The state and parent of `pid`, from `/proc/<pid>/stat`; `None` once it
/// is gone.
fn stat(pid: libc::pid_t) -> Result<Option<(u8, libc::pid_t)>, String> {
	let stat = match fs::read(format!("/proc/{pid}/stat")) {
		Ok(stat) => stat,
		Err(err)
			if err.kind() == std::io::ErrorKind::NotFound
				|| err.raw_os_error() == Some(libc::ESRCH) =>
		{
			return Ok(None);
		},
		Err(err) => return Err(format!("read /proc/{pid}/stat: {err}")),
	};
	// The name (field 2) is in parentheses and may hold any byte but NUL:
	// only the fields after the last `)` are read. State and parent are
	// fields 3 and 4.
	let parsed = stat
		.iter()
		.rposition(|&byte| byte == b')')
		.and_then(|name_end| {
			let mut fields = stat[name_end + 1..]
				.split(u8::is_ascii_whitespace)
				.filter(|field| !field.is_empty());
			let state = *fields.next()?.first()?;
			let parent = std::str::from_utf8(fields.next()?).ok()?.parse().ok()?;
			Some((state, parent))
		});
	parsed
		.map(Some)
		.ok_or_else(|| format!("/proc/{pid}/stat: {}", String::from_utf8_lossy(&stat)))
}

/// [`kill_own_child`] signals no process that is not this process's child,
/// though the pid names a live process: a shell's worker still answers
/// after the call. Once the shell is gone, this process adopted the worker,
/// and the same call kills it.
#[test]
fn kill_own_child_signals_only_a_child_of_this_process() {
	let Some(alone) =
		alone(concat!(module_path!(), "::kill_own_child_signals_only_a_child_of_this_process"))
	else {
		return;
	};
	let dir = tempfile::tempdir().expect("tempdir");
	let made = Command::new("mkfifo")
		.arg(dir.path().join("fifo"))
		.status()
		.expect("mkfifo");
	assert!(made.success(), "mkfifo: {made}");
	// A shell, a child of this process, and its worker, the shell's child,
	// which copies each line written to the FIFO to `ack`.
	let mut shell = Command::new("sh")
		.args([
			"-c",
			r#"sh -c 'while :; do read line < fifo && echo "$line" >> ack; done' & echo $! > worker.pid; wait"#,
		])
		.current_dir(dir.path())
		.spawn()
		.expect("start sh");
	let shell_pid = libc::pid_t::try_from(shell.id()).expect("shell pid");
	let file = dir.path().join("worker.pid");
	// A loaded host can take seconds to start them; the bound only limits a
	// failure.
	let deadline = Instant::now() + Duration::from_secs(60);
	let pid = loop {
		if let Ok(text) = fs::read_to_string(&file)
			&& text.ends_with('\n')
		{
			break text.trim().parse::<libc::pid_t>().expect("worker pid");
		}
		assert!(Instant::now() < deadline, "the shell wrote no pid");
		std::thread::sleep(Duration::from_millis(10));
	};
	answers(dir.path(), "before the call");
	let refused = kill_own_child(pid).expect("kill_own_child of the shell's worker");
	assert!(refused.is_none(), "kill_own_child signalled the shell's child");
	// A process sent SIGKILL runs no more: an answer to a line written after
	// the call shows no signal reached the worker.
	answers(dir.path(), "after the call");
	assert_eq!(
		stat(pid)
			.expect("stat of the worker")
			.map(|(_, parent)| parent),
		Some(shell_pid),
		"the worker's parent"
	);
	// The control: the shell ends, this process adopts the worker, and the
	// call kills it.
	shell.kill().expect("kill sh");
	shell.wait().expect("reap sh");
	let deadline = Instant::now() + Duration::from_secs(60);
	while stat(pid)
		.expect("stat of the worker")
		.is_none_or(|(_, parent)| parent != alone.me)
	{
		assert!(Instant::now() < deadline, "this process did not adopt the worker");
		std::thread::sleep(Duration::from_millis(10));
	}
	answers(dir.path(), "adopted");
	let worker = kill_own_child(pid)
		.expect("kill_own_child of the adopted worker")
		.expect("kill_own_child did not signal this process's child");
	assert_eq!(exit_of(&worker), (libc::CLD_KILLED, libc::SIGKILL), "how the adopted worker ended");
}

/// Write `line` to the worker's FIFO, and wait until the worker copied it to
/// `ack`: only a process that runs can.
fn answers(dir: &std::path::Path, line: &str) {
	use std::{io::Write, os::unix::fs::OpenOptionsExt};

	let deadline = Instant::now() + Duration::from_secs(60);
	loop {
		// ENXIO until the worker has the FIFO open to read.
		match fs::OpenOptions::new()
			.write(true)
			.custom_flags(libc::O_NONBLOCK)
			.open(dir.join("fifo"))
		{
			Ok(mut fifo) => {
				writeln!(fifo, "{line}").expect("write the FIFO");
				break;
			},
			Err(err) if err.raw_os_error() == Some(libc::ENXIO) => {},
			Err(err) => panic!("open the FIFO: {err}"),
		}
		assert!(Instant::now() < deadline, "the worker never read the FIFO: {line}");
		std::thread::sleep(Duration::from_millis(10));
	}
	while !fs::read_to_string(dir.join("ack")).is_ok_and(|ack| ack.lines().any(|got| got == line)) {
		assert!(Instant::now() < deadline, "the worker did not answer: {line}");
		std::thread::sleep(Duration::from_millis(10));
	}
}

/// How the child `pidfd` holds ended: the code and status of its SIGCHLD
/// record. The child stays for [`Alone`] to reap.
fn exit_of(pidfd: &OwnedFd) -> (libc::c_int, libc::c_int) {
	let id = libc::id_t::try_from(pidfd.as_raw_fd()).expect("pidfd");
	let deadline = Instant::now() + Duration::from_secs(60);
	loop {
		// SAFETY: an all-zero siginfo_t is a valid value.
		let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
		// SAFETY: waitid(2) writes only `info`; WNOWAIT leaves the child
		// waitable.
		let waited = unsafe {
			libc::waitid(
				libc::P_PIDFD,
				id,
				&raw mut info,
				libc::WEXITED | libc::WNOHANG | libc::WNOWAIT | libc::__WALL,
			)
		};
		let err = std::io::Error::last_os_error();
		// SAFETY: waitid wrote a SIGCHLD record or left the zeroes.
		if waited == 0 && unsafe { info.si_pid() } != 0 {
			// SAFETY: as above.
			return (info.si_code, unsafe { info.si_status() });
		}
		assert!(
			waited == 0 || err.raw_os_error() == Some(libc::EINTR),
			"waitid on the worker: {err}"
		);
		assert!(Instant::now() < deadline, "the worker runs on after the kill");
		std::thread::sleep(Duration::from_millis(10));
	}
}
