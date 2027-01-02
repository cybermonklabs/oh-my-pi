//! Process groups, sessions, signals, escalation, pumps and leak checks
//! against real processes (`/bin/sh`, `sleep`, `yes`, `cat`).

use std::{
	io,
	os::{fd::AsRawFd as _, unix::process::CommandExt},
	sync::Arc,
	task::{Context, Poll, Wake, Waker},
	thread,
	time::{Duration, Instant},
};

use bstr::{BString, ByteSlice};
use parking_lot::Mutex;

use super::{Scope, State, Sweep, process_umask};
use crate::{
	bash::{
		ChildRedir, ChildRedirs, CmdTag, EnvView, ExitStatus, ExtProc, File, FileKind, JobId, OnBusy,
		OpenFlags, OsHandle, PgroupSpec, Rlimit, RunId, SigSet, Signal, SpawnSpec, StdioSpec, Vpid,
	},
	sys::{
		proc::{self, ProcState},
		spawn::{NativeSpawner, Sessions, SpawnChanges, SpawnConfig},
	},
};

/// The parked tests' park timeout: past the runner's bound, so only a wake
/// (the exit) ends a park, and a test whose wake never comes is failed by
/// the test runner (`.config/nextest.toml`), never by a bound of its own.
#[cfg(target_os = "linux")]
const POLL: Duration = crate::testkit::child::LIFETIME;

/// A detached external is signalled through its session, whose group exists
/// only after the child's own `setsid`. A signal sent before that (`kill $!`
/// right after the spawn) must still reach the leader, here a process that
/// never leads a session at all.
#[test]
fn a_session_is_signalled_before_its_leader_ran_setsid() {
	let mut child = std::process::Command::new("sleep")
		.arg("30")
		.spawn()
		.unwrap();
	let pid = i32::try_from(child.id()).unwrap();
	Scope::Session(pid).signal(Signal::Term).unwrap();
	let status = child.wait().unwrap();
	assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(libc::SIGTERM));
}

struct Unpark(thread::Thread);

impl Wake for Unpark {
	fn wake(self: Arc<Self>) {
		self.0.unpark();
	}
}

pub(super) fn wait(p: &mut Box<dyn ExtProc>) -> ExitStatus {
	let waker = Waker::from(Arc::new(Unpark(thread::current())));
	let mut cx = Context::from_waker(&waker);
	loop {
		if let Poll::Ready(s) = p.poll_wait(&mut cx) {
			return s;
		}
		thread::park_timeout(Duration::from_millis(50));
	}
}

/// Poll `cond` until it holds.
fn until(_what: &str, mut cond: impl FnMut() -> bool) {
	while !cond() {
		thread::sleep(Duration::from_millis(5));
	}
}

fn argv(words: &[&str]) -> Vec<BString> {
	words.iter().map(|w| BString::from(*w)).collect()
}

fn sh(script: &str) -> Vec<BString> {
	argv(&["/bin/sh", "-c", script])
}

/// Spec with null stdio, cwd `/`, the process umask, nothing ignored.
pub(super) fn spec<'a>(argv: &'a [BString], env: &'a EnvView, pgroup: PgroupSpec) -> SpawnSpec<'a> {
	SpawnSpec {
		path: argv[0].as_bstr(),
		argv,
		env,
		cwd: b"/".as_bstr(),
		stdio: [StdioSpec::Null, StdioSpec::Null, StdioSpec::Null],
		extra_fds: Vec::new(),
		pgroup,
		tag: CmdTag { run: RunId(1), vpid: Vpid(Vpid::BASE), seq: 1 },
		vpid: Vpid(Vpid::BASE),
		umask: process_umask().unwrap_or(0o022),
		sigmask_ign: SigSet::EMPTY,
		rlimits: &[],
		lineage: crate::bash::Lineage::default(),
		redirs: None,
		ctty: None,
		on_busy: OnBusy::Retry,
		measured: false,
	}
}

pub(super) const NEW: PgroupSpec = PgroupSpec::New(JobId(1));

fn spawner(sessions: Sessions, grace: Duration) -> NativeSpawner {
	NativeSpawner::new(SpawnConfig { grace, sessions, ..SpawnConfig::default() })
}

fn pgid(pid: u32) -> i32 {
	// SAFETY: plain syscall without pointer arguments.
	unsafe { libc::getpgid(pid as i32) }
}

fn sid(pid: u32) -> i32 {
	// SAFETY: plain syscall without pointer arguments.
	unsafe { libc::getsid(pid as i32) }
}

fn our_sid() -> i32 {
	sid(0)
}

/// Live (non-zombie) members of a group.
fn live_group(pgid: i32) -> Vec<proc::ProcInfo> {
	let mut m = proc::group_members(pgid).unwrap();
	m.retain(|p| p.state != ProcState::Zombie);
	m
}

/// The identity (pid and start) of each of `procs`, whatever its state.
fn ids(procs: &[proc::ProcInfo]) -> Vec<(i32, u64)> {
	let mut ids: Vec<_> = procs.iter().map(|p| (p.pid, p.start)).collect();
	ids.sort_unstable();
	ids
}

/// The record of the one escalation `s` started, once both its KILL step
/// and the sweep after it ran. Waits as long as that takes: the escalation
/// scans the process table, which takes seconds on a host with many
/// processes, so a deadline here would measure the host, not the
/// escalation (one that never ends hangs the test until the runner's
/// timeout).
fn escalated(s: &NativeSpawner) -> super::Escalation {
	loop {
		let all = s.escalations();
		assert!(all.len() <= 1, "one external, one escalation: {all:?}");
		if let Some(done) = all
			.into_iter()
			.find(|e| e.fired.as_ref().is_some_and(|f| f.swept.is_some()))
		{
			return done;
		}
		thread::sleep(Duration::from_millis(5));
	}
}

/// What escalation `e` of an external that still ran when it was dropped
/// recorded at its KILL step: it was due exactly `grace` after the drop (the
/// schedule, whatever the host's speed) and ran no earlier, with the
/// processes alive then (`alive`, what TERM left) and KILL sent to the
/// scope. Returns how long after the drop it ran, for the log.
fn assert_killed_after(
	e: &super::Escalation,
	grace: Duration,
	alive: &[proc::ProcInfo],
) -> Duration {
	let fired = e.fired.as_ref().expect("the KILL step ran");
	assert!(e.running, "the external ran when dropped: {e:?}");
	let due = fired.due.duration_since(e.abandoned);
	assert_eq!(fired.due, e.abandoned + grace, "KILL was due {due:?} after the drop, not {grace:?}");
	assert!(fired.at >= fired.due, "the KILL step ran before it was due: {e:?}");
	let after = fired.at.duration_since(e.abandoned);
	let found = fired.alive.as_deref().expect("the scope was read");
	assert_eq!(ids(found), ids(alive), "alive when KILL was due: {found:?}");
	assert!(fired.killed, "KILL went to the scope: {e:?}");
	after
}

/// An engine-side file without an OS handle: a byte source, a capture, or a
/// sink whose reader is gone.
#[derive(Clone, Default)]
pub(super) struct MemFile {
	input:    Arc<Mutex<(Vec<u8>, usize)>>,
	output:   Arc<Mutex<Vec<u8>>>,
	broken:   bool,
	/// Refuse reads / writes like an fd opened the other way.
	no_read:  bool,
	no_write: bool,
	/// `seek(Current(n))` moves the input position (a VFS file).
	seekable: bool,
}

impl MemFile {
	/// A read end like the engine's `<( )` pipe end.
	pub(super) fn reader(data: &[u8]) -> Self {
		Self { no_write: true, ..Self::feed(data) }
	}

	/// A write end like the engine's `>( )` pipe end.
	pub(super) fn writer() -> Self {
		Self { no_read: true, ..Self::default() }
	}

	fn feed(data: &[u8]) -> Self {
		Self { input: Arc::new(Mutex::new((data.to_vec(), 0))), ..Self::default() }
	}

	fn broken() -> Self {
		Self { broken: true, ..Self::default() }
	}

	pub(super) fn captured(&self) -> Vec<u8> {
		self.output.lock().clone()
	}

	pub(super) fn boxed(&self) -> StdioSpec {
		StdioSpec::File(Box::new(self.clone()))
	}
}

impl File for MemFile {
	fn poll_read(&mut self, _cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		if self.no_read {
			return Poll::Ready(Err(io::ErrorKind::Unsupported.into()));
		}
		let mut g = self.input.lock();
		let (data, pos) = &mut *g;
		let n = buf.len().min(data.len() - *pos);
		buf[..n].copy_from_slice(&data[*pos..*pos + n]);
		*pos += n;
		Poll::Ready(Ok(n))
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		if self.no_write {
			return Poll::Ready(Err(io::ErrorKind::Unsupported.into()));
		}
		if self.broken {
			return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
		}
		self.output.lock().extend_from_slice(buf);
		Poll::Ready(Ok(buf.len()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, pos: io::SeekFrom) -> io::Result<u64> {
		let io::SeekFrom::Current(off) = pos else {
			return Err(io::ErrorKind::Unsupported.into());
		};
		if !self.seekable {
			return Err(io::ErrorKind::Unsupported.into());
		}
		let mut g = self.input.lock();
		let at =
			g.1.checked_add_signed(off as isize)
				.filter(|&at| at <= g.0.len())
				.ok_or(io::ErrorKind::InvalidInput)?;
		g.1 = at;
		Ok(at as u64)
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(self.clone()))
	}
}

/// `f(){ date; cat "$1"; }; f <(echo l8r)`: an external that never reads
/// its feed leaves the bytes the pump moved into the OS pipe; dropping its
/// `ExtProc` gives them back to the engine object at once, so the next
/// reader (here another external) gets them.
#[test]
fn bytes_left_in_a_feed_go_back_to_the_engine_object_when_its_external_is_done() {
	let env = EnvView::default();
	let spawner = NativeSpawner::default();
	let data = b"l8r\n";
	let src = MemFile { seekable: true, ..MemFile::reader(data) };
	let sub = crate::bash::FdRef::from_file(Box::new(src.clone()));
	let idle = sh("exit 0");
	let mut first = spec(&idle, &env, NEW);
	first.extra_fds = vec![(63, StdioSpec::Pipe(sub.clone()))];
	let mut p = spawner.spawn(first).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	until("the pump took the bytes", || src.input.lock().1 == data.len());
	drop(p);
	assert_eq!(src.input.lock().1, 0, "given back by the drop, before it returns");

	let out = MemFile::default();
	let cat = argv(&["/bin/cat"]);
	let mut second = spec(&cat, &env, NEW);
	second.stdio = [StdioSpec::Pipe(sub), out.boxed(), StdioSpec::Null];
	let mut p = spawner.spawn(second).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(out.captured(), data, "the next reader gets every byte");
}

#[test]
fn exit_codes_and_group_signals_are_reported() {
	let env = EnvView::default();
	for sessions in [Sessions::Detach, Sessions::Share] {
		let s = spawner(sessions, Duration::from_secs(2));
		let a = sh("exit 3");
		let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Exited(3));

		let a = argv(&["/bin/sleep", "30"]);
		let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
		p.signal(Signal::Term).unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Signaled(Signal::Term), "{sessions:?}");
	}
}

/// Fixture scripts held at their first `read` until the test releases them:
/// each reads its stdin, a pipe of its own, and the release writes one line
/// into every pipe. A line, not an end of file: a child that another test of
/// this binary forks holds a copy of every pipe end until its exec, and may
/// first wait in a FIFO open (`fork_redirs`), which delays an end of file
/// but not a line already written.
#[derive(Default)]
struct Hold(Vec<(io::PipeReader, io::PipeWriter)>);

impl Hold {
	/// The stdin of one more held script.
	fn stdin(&mut self) -> StdioSpec {
		let (reader, writer) = io::pipe().unwrap();
		let fd = std::os::fd::AsRawFd::as_raw_fd(&reader);
		self.0.push((reader, writer));
		StdioSpec::Inherit(OsHandle(u64::try_from(fd).unwrap()))
	}

	/// Let every held script go on past its `read`.
	fn release(&mut self) {
		for (_, writer) in &mut self.0 {
			io::Write::write_all(writer, b"\n").unwrap();
		}
	}
}

/// More externals at once than waiters are kept parked, then a sequential
/// round that reuses the parked ones: every exit reaches its own external.
#[test]
fn parked_waiters_report_each_external_its_own_exit() {
	let env = EnvView::default();
	let s = spawner(Sessions::Inherit, Duration::from_secs(2));
	// Every script runs until it is released: more externals at once than
	// waiters are kept, however slow their spawns.
	let mut hold = Hold::default();
	let scripts: Vec<Vec<BString>> = (0..super::IDLE_MAX + 4)
		.map(|i| sh(&format!("read x; exit {i}")))
		.collect();
	let mut running: Vec<_> = scripts
		.iter()
		.map(|a| {
			let mut sp = spec(a, &env, NEW);
			sp.stdio[0] = hold.stdin();
			s.spawn(sp).unwrap()
		})
		.collect();
	hold.release();
	for (i, p) in running.iter_mut().enumerate().rev() {
		assert_eq!(wait(p), ExitStatus::Exited(i32::try_from(i).unwrap()));
	}
	drop(running);
	for i in 0..2 * super::IDLE_MAX {
		let a = sh(&format!("exit {i}"));
		let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Exited(i32::try_from(i).unwrap()));
	}
	assert!(s.leftovers().unwrap().is_empty());
}

/// For test `name` (its path below this module): its OOM adjustment in a
/// process of its own ([`alone`]), where raising is on
/// ([`omp_builtins::oom::enable`]), lowered there below 1000
/// ([`lowered_score`]); `None` in the process that ran it there, which
/// returns, and where the value stays at 1000, where the test skips and
/// says so. A test that a tool process of this build runs (a bash tool
/// command) starts at 1000 already, so a child reading 1000 would not show
/// that its own spawn set it; the value of the test runner itself never
/// changes.
#[cfg(target_os = "linux")]
fn below_tool_score(name: &str) -> Option<String> {
	below_tool_score_at(name, std::path::Path::new("/proc/self/oom_score_adj"))
}

/// [`below_tool_score`], with the OOM adjustment read from `score`.
#[cfg(target_os = "linux")]
fn below_tool_score_at(name: &str, score: &std::path::Path) -> Option<String> {
	if !alone(name) {
		return None;
	}
	omp_builtins::oom::enable();
	match lowered_score(score) {
		Ok(baseline) => Some(baseline),
		Err(why) => {
			say_skip(&why);
			None
		},
	}
}

/// The OOM adjustment in `score`, lowered from 1000 to 999 where it was
/// 1000, as read back; `Err` with the reason to skip where it stays at
/// 1000 (the kernel refuses 999 below a minimum a privileged writer set)
/// or where the file cannot be read: a test reading 1000 in a child could
/// not tell then whether the child's spawn set it. The caller that skips
/// prints the reason, so the test of this rule
/// ([`a_score_that_stays_at_1000_is_no_baseline`]), which checks it and
/// passes, says no skip of its own.
#[cfg(target_os = "linux")]
fn lowered_score(score: &std::path::Path) -> Result<String, String> {
	let read = || {
		std::fs::read_to_string(score)
			.map_err(|e| format!("the OOM adjustment in {score:?} cannot be read: {e}"))
	};
	if read()?.trim() == "1000" {
		let _ = std::fs::write(score, "999");
	}
	let baseline = read()?;
	if baseline.trim() == "1000" {
		return Err(format!(
			"the baseline OOM adjustment in {score:?} stays at 1000, so a child reading 1000 would \
			 not show that its spawn set it"
		));
	}
	Ok(baseline)
}

/// A file that reads what it was given and refuses every writer, root
/// included: a memfd sealed against writes, opened again by its path below
/// `/proc/self/fd`. It stands for a `/proc/<pid>/oom_score_adj` the kernel
/// keeps at 1000 (a minimum a privileged writer set), which a file of mode
/// 0444 does not: root writes that one.
#[cfg(target_os = "linux")]
struct SealedScore(std::fs::File);

#[cfg(target_os = "linux")]
impl SealedScore {
	/// A sealed file holding `text`.
	fn new(text: &[u8]) -> Self {
		use std::{io::Write as _, os::fd::FromRawFd as _};

		// SAFETY: a static C name; the call returns an owned fd or -1.
		let fd = unsafe {
			libc::memfd_create(c"oom_score_adj".as_ptr(), libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING)
		};
		assert!(fd >= 0, "memfd_create: {}", io::Error::last_os_error());
		// SAFETY: the fd is fresh from memfd_create and nothing else owns it.
		let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
		file.write_all(text).unwrap();
		let seals = libc::F_SEAL_WRITE | libc::F_SEAL_SHRINK | libc::F_SEAL_GROW | libc::F_SEAL_SEAL;
		// SAFETY: F_ADD_SEALS takes an int argument and the fd is open.
		let sealed = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_ADD_SEALS, seals) };
		assert_eq!(sealed, 0, "F_ADD_SEALS: {}", io::Error::last_os_error());
		Self(file)
	}

	/// The path that opens the file again: its read gives the text, and
	/// every write through it is refused.
	fn path(&self) -> std::path::PathBuf {
		std::path::PathBuf::from(format!("/proc/self/fd/{}", self.0.as_raw_fd()))
	}
}

/// The fixture of [`a_stuck_score_is_said_by_its_test`]: a score test
/// whose OOM adjustment, run alone, stays at 1000.
#[cfg(target_os = "linux")]
#[test]
#[ignore = "run as a child process by a_stuck_score_is_said_by_its_test"]
fn a_body_whose_score_stays_at_1000() {
	let score = SealedScore::new(b"1000\n");
	let baseline = below_tool_score_at("a_body_whose_score_stays_at_1000", &score.path());
	assert_eq!(baseline, None, "a baseline of 1000 was taken");
}

/// Failure mode: a score test whose OOM adjustment stays at 1000 skips in
/// the process [`alone`] ran it in and passes in its own record saying
/// nothing, a check that could not fail read as a pass. The fixture
/// ([`a_body_whose_score_stays_at_1000`]) runs as its own test, which runs
/// its body alone, as the score tests do.
#[cfg(target_os = "linux")]
#[test]
fn a_stuck_score_is_said_by_its_test() {
	let output = std::process::Command::new(std::env::current_exe().unwrap())
		.args(["--ignored", "--exact", "sys::spawn::unix::tests::a_body_whose_score_stays_at_1000"])
		.arg("--show-output")
		.env_remove(ALONE)
		.env_remove(ALONE_SKIPS)
		.stdin(std::process::Stdio::null())
		.output()
		.unwrap();
	let said = format!(
		"{}{}",
		String::from_utf8_lossy(&output.stdout),
		String::from_utf8_lossy(&output.stderr)
	);
	assert!(
		output.status.success() && said.contains("1 passed"),
		"the fixture did not pass: {said}"
	);
	assert!(
		said
			.lines()
			.any(|line| line.starts_with("skipping: the baseline OOM adjustment in")
				&& line.contains("stays at 1000")),
		"the stuck score is not said in its test's record: {said}"
	);
}

/// Failure mode: an OOM adjustment that cannot be lowered from 1000 passes
/// as a baseline, and the score tests then pass where a child only inherits
/// the 1000 its host has. A sealed file stands for the refused write, so
/// the rule is checked as every user, root included.
#[cfg(target_os = "linux")]
#[test]
fn a_score_that_stays_at_1000_is_no_baseline() {
	let score = SealedScore::new(b"1000\n");
	let why = lowered_score(&score.path()).expect_err("a baseline of 1000 was taken");
	assert!(why.contains("stays at 1000"), "the reason names another fault: {why}");
	assert_eq!(
		std::fs::read_to_string(score.path()).unwrap(),
		"1000\n",
		"the seal let the write through, so the file stands for no refusal"
	);
}

/// Failure mode: [`lowered_score`] takes no baseline where the value can be
/// lowered, so every test that needs one skips on a host that could run it.
/// The control of [`a_score_that_stays_at_1000_is_no_baseline`]: a refusal
/// is read as one only while a lowering is read as a baseline.
#[cfg(target_os = "linux")]
#[test]
fn a_score_that_can_be_lowered_is_the_baseline() {
	let dir = tempfile::tempdir().unwrap();
	let score = dir.path().join("oom_score_adj");
	std::fs::write(&score, "1000\n").unwrap();
	assert_eq!(lowered_score(&score).unwrap().trim(), "999");
}

/// Test `name`'s check that a spawn (with `redirs`) gives the program and
/// its child the OOM adjustment of tool processes, and leaves the host's.
#[cfg(target_os = "linux")]
fn check_tool_oom_score(name: &str, redirs: Option<ChildRedirs>) {
	let Some(before) = below_tool_score(name) else {
		return;
	};
	let score = "/proc/self/oom_score_adj";
	let env = EnvView::default();
	let a = sh("read -r score < /proc/self/oom_score_adj; printf '%s\\n' \"$score\"; /bin/cat \
	            /proc/self/oom_score_adj; :");
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let out = MemFile::default();
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
	sp.redirs = redirs;
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(std::fs::read_to_string(score).unwrap(), before);
	assert_eq!(out.captured(), b"1000\n1000\n");
}

/// Failure mode: a program the shell starts, its child included, keeps Oh
/// My Pi's OOM adjustment, so the kernel, picking one process to kill for
/// lack of memory, may kill Oh My Pi in its place; or the spawn changes Oh
/// My Pi's own value.
#[cfg(target_os = "linux")]
#[test]
fn ordinary_spawn_sets_tool_oom_score() {
	check_tool_oom_score("ordinary_spawn_sets_tool_oom_score", None);
}

/// Failure mode: as for [`ordinary_spawn_sets_tool_oom_score`], for a
/// program whose redirections its child installs (the fork path).
#[cfg(target_os = "linux")]
#[test]
fn redirected_spawn_sets_tool_oom_score() {
	check_tool_oom_score(
		"redirected_spawn_sets_tool_oom_score",
		Some(ChildRedirs {
			list:      vec![ChildRedir::Close { fd: 9 }],
			exec_diag: BString::from("test: /bin/sh: "),
		}),
	);
}

/// The nice value of each thread of this process: field 19 of its `stat`,
/// counted after the name, which closes at the last `)`. A thread that
/// ended while it was read is left out.
#[cfg(target_os = "linux")]
fn thread_nices() -> Vec<i32> {
	let mut nices = Vec::new();
	for task in std::fs::read_dir("/proc/self/task").unwrap() {
		let Ok(stat) = std::fs::read_to_string(task.unwrap().path().join("stat")) else {
			continue;
		};
		let after_name = &stat[stat.rfind(')').unwrap() + 1..];
		// Field 3 is the first after the name.
		let nice = after_name.split_whitespace().nth(19 - 3).unwrap();
		nices.push(nice.parse().unwrap());
	}
	assert!(!nices.is_empty(), "no thread of this process was read");
	nices
}

/// Test `name`'s check that a spawn (`measured`, with `redirs`, reporting to
/// `changes`) gives the program and its child the nice value of tool
/// processes, not before the program's exec where the spawn waits for it, and
/// leaves each of the host's threads, the launcher's included, at its own.
#[cfg(target_os = "linux")]
fn check_tool_nice(
	name: &str,
	measured: bool,
	redirs: Option<ChildRedirs>,
	changes: Option<SpawnChanges>,
) {
	use std::{cell::Cell, rc::Rc};

	// SAFETY: no pointers.
	let before = unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) };
	let tool = omp_builtins::TOOL_NICE;
	if let Some(line) = tool_nice_absence(name, before, tool) {
		say_absent(name, &line);
		return;
	}
	let env = EnvView::default();
	// Held until the spawn returned: by then the program has the value.
	let a =
		sh("read x; /usr/bin/cut -d' ' -f19 /proc/$$/stat; /usr/bin/cut -d' ' -f19 \
		    /proc/self/stat; :");
	let mut hold = Hold::default();
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let out = MemFile::default();
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [hold.stdin(), out.boxed(), StdioSpec::Null];
	// A child that installs redirections is not waited for.
	let waited = redirs.is_none();
	sp.redirs = redirs;
	// The measured path reads a pipe that the end of the exec closes.
	let vforked = !measured;
	let at_exec = Rc::new(Cell::new(None));
	super::after_exec({
		let at_exec = Rc::clone(&at_exec);
		move |pid| {
			// A measured program is the child of its helper.
			let program = if measured { child_of(pid).pid } else { pid };
			// Before the wait below, so a value set before the exec shows.
			// SAFETY: no pointers.
			let nice = unsafe { libc::getpriority(libc::PRIO_PROCESS, program.cast_unsigned()) };
			let runs = || std::fs::read_link(format!("/proc/{program}/exe")).unwrap();
			if vforked {
				let own = std::fs::read_link("/proc/self/exe").unwrap();
				until("the process has the new program", || runs() != own);
			}
			at_exec.set(Some((runs(), nice)));
		}
	});
	let mut p = if measured {
		s.spawn_measured_tracked(sp, changes)
	} else {
		s.spawn_tracked(sp, changes)
	}
	.unwrap();
	assert_eq!(
		at_exec.take(),
		waited.then(|| (std::fs::canonicalize("/bin/sh").unwrap(), before)),
		"what the process runs when its nice value is to be set, and the value it has then"
	);
	hold.release();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(String::from_utf8_lossy(&out.captured()), format!("{tool}\n{tool}\n"));
	let nices = thread_nices();
	assert!(nices.iter().all(|&nice| nice == before), "host threads' nice {nices:?}, was {before}");
}

/// The line test `name`'s nice check says in a process that runs at nice
/// `before`, where a spawn gives tool processes nice `tool`; `None` below
/// `tool`, where the check runs. At `tool` or above, a child reading `tool`
/// would not show that its spawn set it, and a process cannot lower its own
/// nice value back without privilege.
#[cfg(target_os = "linux")]
fn tool_nice_absence(name: &str, before: libc::c_int, tool: libc::c_int) -> Option<String> {
	(before >= tool).then(|| {
		format!(
			"NOT-RUN {name}: ABSENT: a nice value below {tool}: this process runs at nice {before}, \
			 so a child reading {tool} would not show that its spawn set it"
		)
	})
}

/// Failure mode: a nice check that cannot run passes, and where libtest keeps
/// a passing test's output to itself nothing says that it checked nothing, so
/// a count of such runs reads each as a pass: in a process that runs at the
/// tool nice or above (one a tool process started), or, for a tracked check,
/// where spawns cannot track file changes. The nice check records that it
/// could not run where `SC_ABSENT_DIR` names a directory
/// ([`crate::testkit::absent::record`]), and elsewhere says so on the
/// binary's stderr, past libtest's capture; the tracked check says its skip
/// there always, and records nothing, as it is no absence a row's list could
/// name. Each line starts with what sami checks matches (`NOT-RUN <test>: `,
/// then `ABSENT: ` for an absence), written out here, not taken from the
/// code that writes the lines.
#[cfg(target_os = "linux")]
#[test]
fn a_nice_check_that_cannot_run_says_so() {
	use std::os::unix::process::CommandExt as _;

	const NICE: &str = "ordinary_spawn_sets_tool_nice";
	const TRACKED: &str = "tracked_spawn_sets_tool_nice";
	let tool = omp_builtins::TOOL_NICE;
	assert_eq!(tool_nice_absence(NICE, 0, tool), None);
	assert_eq!(tracking_skip(TRACKED, true), None);
	let nice = tool_nice_absence(NICE, 19, tool).expect("nice 19 is at or above the tool nice");
	let tracked = tracking_skip(TRACKED, false).expect("no tracking is a skip");
	let nice_marker = format!("NOT-RUN {NICE}: ABSENT: ");
	assert!(nice.starts_with(&nice_marker), "{NICE} says {nice:?}, not {nice_marker:?}...");
	let tracked_marker = format!("NOT-RUN {TRACKED}: ");
	assert!(
		tracked.starts_with(&tracked_marker) && !tracked.contains("ABSENT:"),
		"{TRACKED} says {tracked:?}, not {tracked_marker:?}... with no absence mark"
	);
	// The check at nice 19, whose absence is recorded where a directory is
	// named; the tracked check with tracking off, at this process's nice
	// value (it reads tracking first), whose skip is never recorded.
	for (check, line, absence) in [(NICE, nice, true), (TRACKED, tracked, false)] {
		let records = tempfile::tempdir().expect("a directory for the record");
		for recorded in [false, true] {
			let mut command = std::process::Command::new(std::env::current_exe().unwrap());
			command
				.args(["--exact", &format!("sys::spawn::unix::tests::{check}"), "--test-threads=1"])
				.env_remove("SC_ABSENT_DIR")
				.env_remove(NO_TRACKING)
				.stdin(std::process::Stdio::null());
			if recorded {
				command.env("SC_ABSENT_DIR", records.path());
			}
			if absence {
				// SAFETY: setpriority is async-signal-safe and takes no pointers.
				unsafe {
					command.pre_exec(|| {
						if libc::setpriority(libc::PRIO_PROCESS, 0, 19) == 0 {
							Ok(())
						} else {
							Err(io::Error::last_os_error())
						}
					});
				}
			} else {
				command.env(NO_TRACKING, "1");
			}
			let output = command.output().unwrap();
			let stderr = String::from_utf8_lossy(&output.stderr);
			let said = format!("{}{stderr}", String::from_utf8_lossy(&output.stdout));
			assert!(
				output.status.success() && said.contains("1 passed"),
				"{check} where it cannot run did not pass: {said}"
			);
			let on_stderr = stderr.lines().any(|l| l == line);
			let record = std::fs::read_to_string(records.path().join(check)).ok();
			if recorded && absence {
				assert_eq!(record.as_deref(), Some(line.as_str()), "the record: {said}");
				assert!(!on_stderr, "a recorded absence was said on stderr too: {said}");
			} else {
				assert!(on_stderr, "{check} did not say that it checked nothing: {said}");
				assert_eq!(record, None, "{check} recorded an absence: {said}");
			}
		}
	}
}

/// Failure mode: a program the shell starts, its child included, runs at
/// Oh My Pi's nice value, so its threads take CPU from Oh My Pi's own and
/// stall them; or the spawn lowers the priority of one of Oh My Pi's own
/// threads; or it lowers the child before its exec, which on a busy machine
/// then holds the launcher and other commands' pipes for over a second.
#[cfg(target_os = "linux")]
#[test]
fn ordinary_spawn_sets_tool_nice() {
	check_tool_nice("ordinary_spawn_sets_tool_nice", false, None, None);
}

/// Failure mode: as for [`ordinary_spawn_sets_tool_nice`], for a measured
/// program (`time`), which a helper starts: the helper cannot run and the
/// program's peak memory is Oh My Pi's; or it starts the program at a low
/// priority, while a thread of Oh My Pi's waits for that.
#[cfg(target_os = "linux")]
#[test]
fn measured_spawn_sets_tool_nice() {
	check_tool_nice("measured_spawn_sets_tool_nice", true, None, None);
}

/// Failure mode: as for [`measured_spawn_sets_tool_nice`], for a program whose
/// file changes are reported too.
#[cfg(target_os = "linux")]
#[test]
fn measured_tracked_spawn_sets_tool_nice() {
	const NAME: &str = "measured_tracked_spawn_sets_tool_nice";
	if let Some(line) = tracking_skip(NAME, tracking_supported()) {
		say_not_run(&line);
		return;
	}
	check_tool_nice(NAME, true, None, Some(unwanted_changes()));
}

/// Failure mode: as for [`ordinary_spawn_sets_tool_nice`], for a program
/// whose redirections its child installs (the fork path).
#[cfg(target_os = "linux")]
#[test]
fn redirected_spawn_sets_tool_nice() {
	check_tool_nice(
		"redirected_spawn_sets_tool_nice",
		false,
		Some(ChildRedirs {
			list:      vec![ChildRedir::Close { fd: 9 }],
			exec_diag: BString::from("test: /bin/sh: "),
		}),
		None,
	);
}

/// Failure mode: as for [`ordinary_spawn_sets_tool_nice`], for a program
/// whose file changes are reported.
#[cfg(target_os = "linux")]
#[test]
fn tracked_spawn_sets_tool_nice() {
	const NAME: &str = "tracked_spawn_sets_tool_nice";
	if let Some(line) = tracking_skip(NAME, tracking_supported()) {
		say_not_run(&line);
		return;
	}
	check_tool_nice(NAME, false, None, Some(unwanted_changes()));
}

/// Set in a process that a test starts to check what a tracked nice check
/// says where spawns cannot track file changes: such a check then reads
/// tracking as unavailable ([`tracking_supported`]).
#[cfg(target_os = "linux")]
const NO_TRACKING: &str = "PI_SHELL_TEST_NO_TRACKING";

/// Whether spawns can track file changes here ([`super::seccomp::supported`]),
/// unless [`NO_TRACKING`] is set.
#[cfg(target_os = "linux")]
fn tracking_supported() -> bool {
	std::env::var_os(NO_TRACKING).is_none() && super::seccomp::supported()
}

/// The line test `name`'s tracked nice check says where spawns cannot track
/// file changes (`supported` false): a skip, as sami checks reads a
/// `NOT-RUN <test>: <why>` line, not an absence (no `ABSENT:`), so a row
/// where tracking is unavailable reads it as before, when the check said it
/// in its own output; `None` where spawns can track, and the check runs.
#[cfg(target_os = "linux")]
fn tracking_skip(name: &str, supported: bool) -> Option<String> {
	(!supported).then(|| {
		format!(
			"NOT-RUN {name}: seccomp tracking is unavailable here: spawns cannot track file changes \
			 (a supported architecture, user notifications and /proc are needed)"
		)
	})
}

/// Says `line`, a `NOT-RUN <test>: <why>` skip, on the binary's stderr, past
/// libtest's capture, one whole line in one write.
#[cfg(target_os = "linux")]
fn say_not_run(line: &str) {
	use std::io::Write as _;
	let _ = std::io::stderr().write_all(format!("{line}\n").as_bytes());
}

/// File-change tracking whose sink wants no file.
#[cfg(target_os = "linux")]
fn unwanted_changes() -> SpawnChanges {
	struct Unwanted;
	impl omp_vfs::ChangeSink for Unwanted {
		fn wants(&self, _: &std::path::Path) -> bool {
			false
		}

		fn changed(&self, _: std::path::PathBuf, _: Option<Vec<u8>>, _: Option<Vec<u8>>) {}
	}
	let collector = omp_vfs::Fs::native()
		.with_change_sink(Arc::new(Unwanted))
		.change_collector()
		.unwrap();
	SpawnChanges::Shared(collector)
}

/// A directory whose files' changes a tracked spawn reports: each as `name:
/// before -> after`, `-` where there is no file.
#[cfg(target_os = "linux")]
struct TrackedDir {
	root:      std::path::PathBuf,
	changes:   Arc<DirChanges>,
	collector: omp_vfs::ChangeCollector,
	_dir:      tempfile::TempDir,
}

#[cfg(target_os = "linux")]
struct DirChanges {
	root: std::path::PathBuf,
	seen: Mutex<Vec<String>>,
}

#[cfg(target_os = "linux")]
impl omp_vfs::ChangeSink for DirChanges {
	fn wants(&self, path: &std::path::Path) -> bool {
		path.starts_with(&self.root)
	}

	fn changed(&self, path: std::path::PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
		let text = |side: Option<Vec<u8>>| {
			side.map_or_else(|| "-".to_owned(), |bytes| bytes.to_str_lossy().trim_end().to_owned())
		};
		let name = path.strip_prefix(&self.root).unwrap().display();
		let change = format!("{name}: {} -> {}", text(before), text(after));
		self.seen.lock().push(change);
	}
}

#[cfg(target_os = "linux")]
impl TrackedDir {
	/// A new directory holding `files` (name and text).
	fn new(files: &[(&str, &str)]) -> Self {
		let dir = tempfile::tempdir().unwrap();
		// As the supervisor resolves a caller's paths, through `/proc`.
		let root = dir.path().canonicalize().unwrap();
		for (name, text) in files {
			std::fs::write(root.join(name), text).unwrap();
		}
		let changes = Arc::new(DirChanges { root: root.clone(), seen: Mutex::default() });
		let collector = omp_vfs::Fs::native()
			.with_change_sink(changes.clone())
			.change_collector()
			.unwrap();
		Self { root, changes, collector, _dir: dir }
	}

	/// Where a spawn reports its tree's changes.
	fn sink(&self) -> SpawnChanges {
		SpawnChanges::Shared(self.collector.clone())
	}

	/// The changes reported so far, sorted.
	fn reported(&self) -> Vec<String> {
		self.collector.flush();
		let mut seen = std::mem::take(&mut *self.changes.seen.lock());
		seen.sort();
		seen
	}
}

/// How a tracked program starts: by the spawner's own child, under the helper
/// that measures it, or by the child that opens its redirections.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TrackedStart {
	Plain,
	Measured,
	Redirected,
}

#[cfg(target_os = "linux")]
impl TrackedStart {
	const ALL: [Self; 3] = [Self::Plain, Self::Measured, Self::Redirected];

	/// Start `sp`, a `/bin/sh`, so, reporting to `dir`, with fd `target` closed
	/// by the child that opens redirections: how it ends.
	fn run(
		self,
		s: &NativeSpawner,
		mut sp: SpawnSpec<'_>,
		dir: &TrackedDir,
		target: i32,
	) -> io::Result<ExitStatus> {
		if self == Self::Redirected {
			sp.redirs = Some(ChildRedirs {
				list:      vec![ChildRedir::Close { fd: target }],
				exec_diag: BString::from("test: /bin/sh: "),
			});
		}
		let mut p = if self == Self::Measured {
			let own: Vec<_> = sp.extra_fds.iter().map(|(fd, _)| *fd).collect();
			let p = s.spawn_measured_tracked(sp, Some(dir.sink()))?;
			// The spawner's child is the helper, or the program itself where that
			// has a descriptor of the number of the helper's image. The spawn can
			// return a moment before the child's exec is over: until then the
			// child has this process's program, and its launcher thread's name.
			let pid = p.pid() as i32;
			let host = std::fs::read_link("/proc/self/exe").unwrap();
			let deadline = Instant::now() + Duration::from_secs(5);
			let direct = loop {
				match std::fs::read_link(format!("/proc/{pid}/exe")) {
					Ok(exe) if exe == host => {
						let name = proc::info(pid).unwrap().name;
						assert!(Instant::now() < deadline, "fds {own:?}: no exec yet, still {name}");
						thread::sleep(Duration::from_millis(5));
					},
					Ok(exe) => break !exe.to_string_lossy().starts_with("/memfd:time"),
					// It has ended, unreaped, with the name its exec gave it.
					Err(e) => {
						assert_eq!(e.kind(), io::ErrorKind::NotFound, "{e}");
						break proc::info(pid).unwrap().name == "sh";
					},
				}
			};
			let image = own.iter().any(|fd| {
				std::fs::read_link(format!("/proc/self/fd/{fd}"))
					.is_ok_and(|image| image.to_string_lossy().starts_with("/memfd:time"))
			});
			assert_eq!(
				direct, image,
				"fds {own:?}: started directly, and the image has such a number"
			);
			p
		} else {
			s.spawn_tracked(sp, Some(dir.sink()))?
		};
		Ok(wait(&mut p))
	}
}

/// Failure mode: a change a program or what it starts makes is not reported,
/// on one of the ways it starts: a file created, written, renamed, linked or
/// removed, also by a grandchild without the shell's environment.
#[cfg(target_os = "linux")]
#[test]
fn a_tracked_program_reports_the_changes_of_its_tree() {
	if !super::seccomp::supported() {
		say_skip("seccomp tracking is unavailable here");
		return;
	}
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let env = EnvView::default();
	// `; :` has each shell start its last command, not become it.
	let a = sh("echo new > made; echo edited > kept; mv old moved; ln kept linked; rm gone; \
	            /usr/bin/env -i /bin/sh -c '/bin/sh -c \"echo deep > below\"; :'; :");
	for start in TrackedStart::ALL {
		let dir = TrackedDir::new(&[("kept", "kept"), ("old", "old"), ("gone", "gone")]);
		let mut sp = spec(&a, &env, NEW);
		sp.cwd = dir.root.as_os_str().as_encoded_bytes().as_bstr();
		let status = start.run(&s, sp, &dir, 9);
		assert_eq!(status.map_err(|e| e.to_string()), Ok(ExitStatus::Exited(0)), "{start:?}");
		assert_eq!(
			dir.reported(),
			[
				"below: - -> deep",
				"gone: gone -> -",
				"kept: kept -> edited",
				"linked: - -> edited",
				"made: - -> new",
				"moved: - -> old",
				"old: old -> -",
			],
			"{start:?}"
		);
	}
}

/// Failure mode: a tracked program that is busy at its first try (its child
/// took the filter and passed it on before the exec failed) is not tracked, or
/// does not run, at its next try.
#[cfg(target_os = "linux")]
#[test]
fn a_busy_tracked_program_is_tracked_once_it_runs() {
	if !super::seccomp::supported() {
		say_skip("seccomp tracking is unavailable here");
		return;
	}
	let programs = tempfile::tempdir().expect("the test's directory");
	if busy_exec_absent(programs.path(), "a_busy_tracked_program_is_tracked_once_it_runs") {
		return;
	}
	let program = programs.path().join("busy");
	write_program(&program, "#!/bin/sh\necho new > made\n");
	let dir = TrackedDir::new(&[]);
	let env = EnvView::default();
	let a = vec![BString::from(program.as_os_str().as_encoded_bytes())];
	let mut sp = spec(&a, &env, NEW);
	sp.cwd = dir.root.as_os_str().as_encoded_bytes().as_bstr();
	let mut holder = Some(Holder::new(&program));
	let started = NativeSpawner::default().start_tracked(sp, false, Some(dir.sink()));
	let spawned = settle_now(started, |_| {
		drop(holder.take());
		Box::new(Fired)
	});
	assert!(holder.is_none(), "the first try found the program busy");
	let status = spawned.map(|mut p| wait(&mut p));
	assert_eq!(status.map_err(|e| e.to_string()), Ok(ExitStatus::Exited(0)));
	assert_eq!(dir.reported(), ["made: - -> new"]);
}

/// Failure mode: the socket a tracked program's child passes its filter's
/// listener on by has the number of a descriptor the program gets (`5>log`,
/// the 63 of a `<(…)`), of the measuring helper's, or of one its redirections
/// change: installing that descriptor closes the socket, and the program ends
/// with status 126 before it runs. The socket's number is the lowest free one,
/// so each number near that is tried; alone, as other tests open descriptors.
#[cfg(target_os = "linux")]
#[test]
fn a_tracked_programs_descriptors_leave_its_tracking_socket() {
	if !alone("a_tracked_programs_descriptors_leave_its_tracking_socket") {
		return;
	}
	if !super::seccomp::supported() {
		say_skip("seccomp tracking is unavailable here");
		return;
	}
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let env = EnvView::default();
	let a = sh("echo new > made");
	let mut failed = Vec::new();
	for start in TrackedStart::ALL {
		let next = std::fs::File::open("/dev/null").unwrap().as_raw_fd();
		for target in next.max(3)..next + 16 {
			let dir = TrackedDir::new(&[]);
			let mut sp = spec(&a, &env, NEW);
			sp.cwd = dir.root.as_os_str().as_encoded_bytes().as_bstr();
			if start != TrackedStart::Redirected {
				sp.extra_fds = vec![(target, StdioSpec::Null)];
			}
			let status = start.run(&s, sp, &dir, target).map_err(|e| e.to_string());
			let reported = dir.reported();
			if status != Ok(ExitStatus::Exited(0)) || reported != ["made: - -> new"] {
				failed.push(format!("{start:?} with fd {target}: {status:?}, {reported:?}"));
			}
		}
	}
	assert!(failed.is_empty(), "{failed:#?}");
}

/// Failure mode: Oh My Pi has no free descriptor when a tracked program's
/// listener arrives, and closes the listener: every call of the program's that
/// changes a file fails with `ENOSYS`. The program waits at its first such call
/// instead, until a descriptor is free. Alone, as the limit is the process's.
#[cfg(target_os = "linux")]
#[test]
fn a_tracked_program_waits_while_the_host_has_no_free_descriptor() {
	if !alone("a_tracked_program_waits_while_the_host_has_no_free_descriptor") {
		return;
	}
	if !super::seccomp::supported() {
		say_skip("seccomp tracking is unavailable here");
		return;
	}
	let dir = TrackedDir::new(&[]);
	let (setup, channel) = super::seccomp::ChildSetup::new(3).unwrap();
	let mut command = std::process::Command::new("/bin/sh");
	command
		.args(["-c", "echo new > made"])
		.current_dir(&dir.root);
	let install = move || {
		// SAFETY: runs in the forked child, last before its exec.
		unsafe { setup.install_in_child() };
		Ok(())
	};
	// SAFETY: the hook makes system calls alone.
	unsafe { command.pre_exec(install) };
	// The listener is on the socket once the program runs.
	let mut child = command.spawn().unwrap();
	drop(command);
	let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
	// SAFETY: `limit` is writable.
	assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) }, 0);
	// Every number below the lowest free one is taken.
	let null = || std::fs::File::open("/dev/null").map(|file| file.as_raw_fd());
	let lowest = null().unwrap() as libc::rlim_t;
	let full = libc::rlimit { rlim_cur: lowest, ..limit };
	// SAFETY: `full` is readable.
	assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const full) }, 0);
	let refused = null().map_err(|e| e.raw_os_error());
	channel.start_supervisor(dir.collector.clone()).unwrap();
	// The supervisor finds the listener meanwhile. One that a loaded machine
	// starts later than this misses the fault and does not make one up.
	thread::sleep(Duration::from_secs(1));
	let ended = child.try_wait().unwrap();
	// SAFETY: `limit` is readable.
	assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit) }, 0);
	assert_eq!(refused, Err(Some(libc::EMFILE)), "no descriptor is free");
	assert_eq!(ended, None, "the program waits");
	assert!(child.wait().unwrap().success());
	assert_eq!(dir.reported(), ["made: - -> new"]);
}

/// Failure mode: a child the shell starts has another command's output pipe
/// until its exec is over, which beside busy CPUs takes over a second at a
/// low priority: a cancelled command waits as long for the end of its own
/// output. The spawn returns while the exec still runs, so a child that left
/// the pipe to it is seen with it, though not each time.
#[cfg(target_os = "linux")]
#[test]
fn a_child_closes_another_commands_pipe_before_its_exec() {
	use std::{cell::Cell, rc::Rc};

	let env = EnvView::default();
	let a = sh(":");
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let (_reader, writer) = io::pipe().unwrap();
	let pipe = std::fs::read_link(format!("/proc/self/fd/{}", writer.as_raw_fd())).unwrap();
	let mut held = 0;
	for _ in 0..200 {
		let has = Rc::new(Cell::new(false));
		super::after_exec({
			let (has, pipe) = (Rc::clone(&has), pipe.clone());
			move |pid| {
				let files = std::fs::read_dir(format!("/proc/{pid}/fd"));
				has.set(files.is_ok_and(|mut files| {
					files.any(|file| {
						file.is_ok_and(|file| {
							std::fs::read_link(file.path()).is_ok_and(|link| link == pipe)
						})
					})
				}));
			}
		});
		let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Exited(0));
		held += i32::from(has.get());
	}
	assert_eq!(held, 0, "of 200 programs, those that had the pipe once they were spawned");
}

/// Failure mode: a measured program gets a descriptor of Oh My Pi's, or one
/// its helper works with, beside its own stdio.
#[cfg(target_os = "linux")]
#[test]
fn a_measured_program_has_its_own_descriptors_alone() {
	if alone("a_measured_program_has_its_own_descriptors_alone") {
		check_own_descriptors(None);
	}
}

/// Failure mode: as for [`a_measured_program_has_its_own_descriptors_alone`],
/// for a program whose file changes are reported too, or it gets the socket of
/// that tracking.
#[cfg(target_os = "linux")]
#[test]
fn a_measured_tracked_program_has_its_own_descriptors_alone() {
	if !super::seccomp::supported() {
		eprintln!(
			"skipping a_measured_tracked_program_has_its_own_descriptors_alone: seccomp tracking is \
			 unavailable here"
		);
		return;
	}
	if alone("a_measured_tracked_program_has_its_own_descriptors_alone") {
		check_own_descriptors(Some(unwanted_changes()));
	}
}

/// Checks that a measured program, reporting to `changes`, has its own stdio
/// open and nothing else. The program inherits every descriptor of this
/// process without close-on-exec, and other tests hold such descriptors
/// for a while (the strays of [`inherited_fds_reach_the_process`], fd 200
/// of [`a_number_reused_between_the_list_and_the_fork_is_not_kept`]), so
/// each caller runs it in a process of its own ([`alone`]), which inherits
/// none of them.
#[cfg(target_os = "linux")]
fn check_own_descriptors(changes: Option<SpawnChanges>) {
	let env = EnvView::default();
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let _pipe = io::pipe().unwrap();
	// The list has the descriptor it was read through too, closed by then.
	let a = sh("for fd in /proc/$$/fd/*; do [ -e \"$fd\" ] && echo \"${fd##*/}\"; done; :");
	let out = MemFile::default();
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
	let mut p = s.spawn_measured_tracked(sp, changes).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(String::from_utf8_lossy(&out.captured()), "0\n1\n2\n");
}

/// Failure mode: a program under a low open-files limit (`ulimit -n 3`)
/// starts without the OOM adjustment of tool processes: its child set the
/// limit before it opened `/proc/self/oom_score_adj`, and the open failed.
#[cfg(target_os = "linux")]
#[test]
fn a_low_open_files_limit_keeps_the_tool_oom_score() {
	if below_tool_score("a_low_open_files_limit_keeps_the_tool_oom_score").is_none() {
		return;
	}
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let (_, hard) = crate::sys::rlimit::get(Rlimit::Nofile).unwrap();
	// Fds 0, 1 and 2 are open: no other fd fits under the limit.
	let limits = [(Rlimit::Nofile, Some(3), hard)];
	let a = argv(&["/usr/bin/true"]);
	let mut sp = spec(&a, &env, NEW);
	sp.rlimits = &limits;
	let mut p = s.spawn(sp).unwrap();
	// The spawn returns once the program exec'd, and the process stays
	// unreaped while `p` lives: its value is final, whether or not its loader
	// then fails for want of an fd.
	let path = format!("/proc/{}/oom_score_adj", p.pid());
	let score = std::fs::read_to_string(path).unwrap();
	wait(&mut p);
	assert_eq!(score, "1000\n");
}

/// A measured spawn (`time`; on Linux the program runs under a helper)
/// ends as the program did, takes group signals as it would (and, where
/// the spawn signals its pid alone, `Sessions::Inherit`, the signals sent
/// to the pid), stops and continues with it, reports a usage, and fails
/// like a plain spawn when the program is missing.
#[test]
fn measured_spawns_end_as_their_program() {
	let env = EnvView::default();
	for sessions in [Sessions::Detach, Sessions::Share, Sessions::Inherit] {
		let s = spawner(sessions, Duration::from_secs(2));
		for (script, status) in
			[("exit 3", ExitStatus::Exited(3)), ("kill -USR1 $$", ExitStatus::Signaled(Signal::Usr1))]
		{
			let a = sh(script);
			let mut p = s.spawn_measured(spec(&a, &env, NEW)).unwrap();
			assert_eq!(wait(&mut p), status, "{sessions:?}: {script}");
			assert!(p.usage().is_some_and(|u| u.max_rss > 0), "{sessions:?}: {script}");
		}
		let a = argv(&["/bin/sleep", "30"]);
		let mut p = s.spawn_measured(spec(&a, &env, NEW)).unwrap();
		#[cfg(target_os = "linux")]
		{
			let helper = proc::info(p.pid() as i32).unwrap().name;
			let mut program = child_of(p.pid() as i32);
			// The spawn returns once the program's exec has closed the helper's
			// pipe. The kernel gives the process its new name only after that.
			// A child that keeps its helper's name fails after 20 s.
			let named = std::time::Instant::now();
			while program.name == helper {
				assert!(
					named.elapsed() < Duration::from_secs(20),
					"the helper {helper}'s child kept its name for 20 s"
				);
				let Some(now) = proc::info(program.pid) else {
					break;
				};
				program = now;
				thread::sleep(Duration::from_millis(5));
			}
			assert_eq!(program.name, "sleep", "the helper {helper}'s child is the program");
			assert_eq!(program.pgid, pgid(p.pid()), "in the helper's group");
			// Bounded: a stop or continue that missed the program fails here.
			let reaches = |what: &str, stopped: bool| {
				let deadline = std::time::Instant::now() + Duration::from_secs(20);
				while proc::info(program.pid).is_none_or(|i| (i.state == ProcState::Stopped) != stopped)
				{
					assert!(std::time::Instant::now() < deadline, "{sessions:?}: {what} for 20 s");
					thread::sleep(Duration::from_millis(5));
				}
			};
			p.stop().unwrap();
			reaches("the program did not stop", true);
			p.cont().unwrap();
			reaches("the program stayed stopped", false);
		}
		p.signal(Signal::Term).unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Signaled(Signal::Term), "{sessions:?}");
		drop(p);
		assert!(s.leftovers().unwrap().is_empty(), "{sessions:?}");
	}
	let a = argv(&["/nonexistent/prog"]);
	let err = NativeSpawner::default()
		.spawn_measured(spec(&a, &env, NEW))
		.err()
		.unwrap();
	assert_eq!(err.kind(), io::ErrorKind::NotFound);
}

/// A measured spawn whose program ignores `SIGCHLD` (bash's `trap '' CHLD`)
/// runs under the helper too, which waits with it at its default: the
/// program's parent is the helper and it starts with `SIGCHLD` ignored, as
/// it would unmeasured. Before, such a spawn skipped the helper. Control:
/// the same spawn without the ignore, whose program lacks it.
#[cfg(target_os = "linux")]
#[test]
fn a_measured_program_that_ignores_chld_runs_under_the_helper() {
	let env = EnvView::default();
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let awk = crate::testkit::child::on_path("awk");
	let a = argv(&[awk.as_str(), "/^(PPid|SigIgn):/ { print $2 }", "/proc/self/status"]);
	for ignored in [false, true] {
		let out = MemFile::default();
		let mut sp = spec(&a, &env, NEW);
		sp.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
		if ignored {
			sp.sigmask_ign = sp.sigmask_ign.with(Signal::Chld);
		}
		let mut p = s.spawn_measured(sp).unwrap();
		let helper = p.pid();
		assert_eq!(wait(&mut p), ExitStatus::Exited(0), "ignored: {ignored}");
		assert!(p.usage().is_some_and(|u| u.max_rss > 0), "ignored: {ignored}");
		let text = String::from_utf8_lossy(&out.captured()).into_owned();
		let fields: Vec<&str> = text.lines().collect();
		let [ppid, set] = fields.as_slice() else {
			panic!("ignored: {ignored}: {text:?}");
		};
		assert_eq!(*ppid, helper.to_string(), "the helper's child, ignored: {ignored}");
		let set = u64::from_str_radix(set, 16).unwrap();
		assert_eq!((set >> 16) & 1 == 1, ignored, "SIGCHLD ignored: {ignored}: {set:x}");
	}
}

/// A measured spawn that signals its pid alone (`Sessions::Inherit`):
/// dropping it while its program ignores TERM kills the program, not only
/// the helper, whose death would leave the program running.
#[cfg(target_os = "linux")]
#[test]
fn an_abandoned_inherit_measured_spawn_kills_its_program() {
	let grace = Duration::from_millis(300);
	let env = EnvView::default();
	let s = spawner(Sessions::Inherit, grace);
	// `exec` keeps the ignored TERM: one process that only KILL ends.
	let a = sh(&format!("trap '' TERM; exec {} 600", crate::testkit::child::on_path("sleep")));
	let p = s.spawn_measured(spec(&a, &env, NEW)).unwrap();
	let mut program = child_of(p.pid() as i32);
	until("exec'd", || {
		if let Some(now) = proc::info(program.pid) {
			program = now;
		}
		program.name == "sleep"
	});
	drop(p);
	let deadline = std::time::Instant::now() + Duration::from_secs(20);
	while proc::info(program.pid)
		.is_some_and(|i| i.start == program.start && i.state != ProcState::Zombie)
	{
		assert!(
			std::time::Instant::now() < deadline,
			"the program outlived its abandoned helper by 20 s"
		);
		thread::sleep(Duration::from_millis(5));
	}
}

/// Where no pidfd can signal (a filter refuses `pidfd_open`; here the
/// stand-in [`super::NO_PIDFD`]), a measured spawn that signals its pid
/// alone (`Sessions::Inherit`) runs its program without the helper, which
/// would take a `TERM` in its stead and die alone at the drop: the spawn's
/// pid is the program's, and the `TERM` runs the program's trap. Control:
/// with pidfds, the pid is the helper's and the `TERM` reaches the program
/// through its pidfd.
#[cfg(target_os = "linux")]
#[test]
fn a_pid_alone_measured_spawn_without_pidfds_runs_its_program_directly() {
	let env = EnvView::default();
	let s = spawner(Sessions::Inherit, Duration::from_secs(2));
	for no_pidfd in [false, true] {
		let dir = tempfile::tempdir().unwrap();
		let ready = dir.path().join("ready");
		let a =
			sh(&format!("trap 'exit 7' TERM; : >{}; while :; do sleep 0.05; done", ready.display()));
		super::NO_PIDFD.set(no_pidfd);
		let spawned = s.spawn_measured(spec(&a, &env, NEW));
		super::NO_PIDFD.set(false);
		let mut p = spawned.unwrap();
		let deadline = std::time::Instant::now() + Duration::from_secs(20);
		while !ready.exists() {
			assert!(std::time::Instant::now() < deadline, "no pidfd: {no_pidfd}: not ready in 20 s");
			thread::sleep(Duration::from_millis(5));
		}
		let name = proc::info(p.pid() as i32).unwrap().name;
		assert_eq!(name == "sh", no_pidfd, "no pidfd: {no_pidfd}: the spawn's pid is {name}");
		p.signal(Signal::Term).unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Exited(7), "no pidfd: {no_pidfd}");
	}
}

#[test]
fn missing_program_fails_with_not_found_on_both_paths() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = argv(&["/nonexistent/prog"]);
	let err = s.spawn(spec(&a, &env, NEW)).err().unwrap();
	assert_eq!(err.kind(), io::ErrorKind::NotFound, "posix_spawn path");
	let mut forked = spec(&a, &env, NEW);
	forked.umask = if forked.umask == 0o077 { 0o027 } else { 0o077 };
	let err = s.spawn(forked).err().unwrap();
	assert_eq!(err.kind(), io::ErrorKind::NotFound, "fork path");
}

/// A script without `#!` cannot be exec'd: the spawn must fail with the
/// kernel's ENOEXEC intact, so the host can run it in-engine as bash does.
#[test]
fn shebang_less_script_fails_with_enoexec_on_both_paths() {
	let path = std::env::temp_dir().join(format!("obash-noexec-{}", std::process::id()));
	crate::testkit::program::write(&path, "echo inscript $1\n", 0o755);
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = vec![BString::from(path.as_os_str().as_encoded_bytes()), BString::from("arg")];
	let posix = spec(&a, &env, NEW);
	let mut forked = spec(&a, &env, NEW);
	forked.umask = if forked.umask == 0o077 { 0o027 } else { 0o077 };
	for (what, sp) in [("posix_spawn", posix), ("fork", forked)] {
		let err = s
			.spawn(sp)
			.err()
			.unwrap_or_else(|| panic!("{what}: spawned a shebang-less script"));
		assert_eq!(err.raw_os_error(), Some(libc::ENOEXEC), "{what}: {err}");
	}
	std::fs::remove_file(&path).unwrap();
}

/// Set in the process [`alone`] starts.
const ALONE: &str = "PI_SHELL_TEST_ALONE";

/// Set in the process [`alone`] starts, to the file where its test says it
/// skipped ([`say_skip`]).
const ALONE_SKIPS: &str = "PI_SHELL_TEST_ALONE_SKIPS";

/// How long a test run alone ([`alone`]) may take before it is killed.
const ALONE_FOR: Duration = Duration::from_secs(120);

/// Says that the running test checked nothing, and why: `skipping: <why>`
/// in its record, and, in a process [`alone`] started, in the file the
/// test that started it reads back, which says it in its own record. libtest
/// keeps a passing test's output to itself, so a skip said only there would
/// reach no reader, and the summary would read a check that could not fail
/// as a pass. Only this call says a skip there: the other output of the
/// body stays in its process, whatever its words.
fn say_skip(why: &str) {
	use std::io::Write as _;

	eprintln!("skipping: {why}");
	if let Some(path) = std::env::var_os(ALONE_SKIPS) {
		let mut skips = std::fs::OpenOptions::new()
			.append(true)
			.open(&path)
			.unwrap_or_else(|e| panic!("open {path:?}, the file alone named: {e}"));
		writeln!(skips, "{}", why.replace('\n', " ")).unwrap();
	}
}

/// Run test `name` (its path below this module) again, alone, in a process
/// of its own, and fail where it fails there; true in that process, where
/// the caller runs the test's body. A check for a child left asks about
/// every child of the process, a change of the process's state reaches
/// every test in it, and under libtest (`cargo test`, Bazel) the other
/// tests share the test's process. A skip the body says there
/// ([`say_skip`]) is said here too. The process is killed and reaped where
/// it outlasts [`ALONE_FOR`], and ends with this one.
fn alone(name: &str) -> bool {
	let Some((status, said)) = alone_run(name) else {
		return true;
	};
	assert!(status.success(), "the test alone failed: {said}");
	assert!(said.contains("1 passed"), "the process ran no test: {said}");
	false
}

/// [`alone`] for a test whose process must end by `SIGABRT`: what that
/// process wrote, or `None` in that process, where the caller runs the body.
#[cfg(target_os = "linux")]
fn alone_aborts(name: &str) -> Option<String> {
	use std::os::unix::process::ExitStatusExt as _;

	let (status, said) = alone_run(name)?;
	assert_eq!(
		status.signal(),
		Some(libc::SIGABRT),
		"the test alone did not abort ({status}): {said}"
	);
	Some(said)
}

/// Test `name` run again in a process of its own ([`alone`]): how that
/// process ended and what it wrote; `None` in that process. A skip the body
/// said there ([`say_skip`]) is said in the caller's record.
fn alone_run(name: &str) -> Option<(std::process::ExitStatus, String)> {
	use std::{io::Read as _, process::Stdio, sync::mpsc};

	if std::env::var_os(ALONE).is_some() {
		return None;
	}
	let skips = tempfile::NamedTempFile::new().unwrap();
	let mut command = std::process::Command::new(std::env::current_exe().unwrap());
	command
		.arg("--exact")
		.arg(format!("sys::spawn::unix::tests::{name}"))
		// The test may be one that runs only in a child process (#[ignore]).
		.arg("--include-ignored")
		.env(ALONE, "1")
		.env(ALONE_SKIPS, skips.path())
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	#[cfg(target_os = "linux")]
	// SAFETY: prctl and close_range are async-signal-safe and take no
	// pointers.
	unsafe {
		command.pre_exec(|| {
			libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
			// The process holds no descriptor of this one but its stdio: other
			// tests here hold descriptors without close-on-exec for a while
			// (tests of their inheritance), which the exec would pass on, and a
			// test of what a child inherits would read them. Marked
			// close-on-exec here (Linux 5.11 and later; an older kernel refuses
			// the flag, and they stay).
			libc::syscall(
				libc::SYS_close_range,
				3 as libc::c_uint,
				libc::c_uint::MAX,
				libc::CLOSE_RANGE_CLOEXEC,
			);
			Ok(())
		});
	}
	let mut child = command.spawn().unwrap();
	// Drained as the process writes, so a full pipe cannot stall it.
	let (sent, output) = mpsc::channel();
	for pipe in [
		child
			.stdout
			.take()
			.map(|p| Box::new(p) as Box<dyn io::Read + Send>),
		child
			.stderr
			.take()
			.map(|p| Box::new(p) as Box<dyn io::Read + Send>),
	] {
		let (sent, mut pipe) = (sent.clone(), pipe.unwrap());
		thread::spawn(move || {
			let mut bytes = Vec::new();
			let _ = pipe.read_to_end(&mut bytes);
			let _ = sent.send(String::from_utf8_lossy(&bytes).into_owned());
		});
	}
	let deadline = Instant::now() + ALONE_FOR;
	let status = loop {
		if let Some(status) = child.try_wait().unwrap() {
			break Some(status);
		}
		if Instant::now() >= deadline {
			// SIGKILL to the unreaped child, then its reap.
			let _ = child.kill();
			child.wait().unwrap();
			break None;
		}
		thread::sleep(Duration::from_millis(10));
	};
	// A program it started may hold its pipes still: wait for them a while.
	let mut said = String::new();
	for _ in 0..2 {
		match output.recv_timeout(Duration::from_secs(10)) {
			Ok(text) => said.push_str(&text),
			Err(_) => said.push_str("<a pipe of the test's process stayed open>"),
		}
	}
	let status = status.unwrap_or_else(|| panic!("the test alone ran past {ALONE_FOR:?}: {said}"));
	// The body's skip is this test's skip: say it here, in this test's
	// record.
	for why in std::fs::read_to_string(skips.path()).unwrap().lines() {
		eprintln!("skipping: {why}");
	}
	Some((status, said))
}

/// The fixture of [`a_skip_in_the_process_run_alone_is_said_by_its_test`]:
/// a test whose body, run alone, prints an ordinary line that starts like
/// a skip, and then skips.
#[test]
#[ignore = "run as a child process by a_skip_in_the_process_run_alone_is_said_by_its_test"]
fn a_body_that_skips_alone() {
	if !alone("a_body_that_skips_alone") {
		return;
	}
	println!("skipped: this line is the body's own output, not a skip");
	println!("skipping: this line is the body's own output, not a skip");
	say_skip("this fixture's body checks no property");
}

/// Failure mode: a test whose body skips in the process [`alone`] ran it in
/// passes in silence, so its row reads a check that could not fail as a
/// pass; or the body's ordinary output reaches the test's record, where a
/// line that starts like a skip reads as one. The fixture
/// ([`a_body_that_skips_alone`]) runs as its own test, which runs its body
/// alone, as any test does.
#[test]
fn a_skip_in_the_process_run_alone_is_said_by_its_test() {
	let output = std::process::Command::new(std::env::current_exe().unwrap())
		.args(["--ignored", "--exact", "sys::spawn::unix::tests::a_body_that_skips_alone"])
		.arg("--show-output")
		.env_remove(ALONE)
		.env_remove(ALONE_SKIPS)
		.stdin(std::process::Stdio::null())
		.output()
		.unwrap();
	let said = format!(
		"{}{}",
		String::from_utf8_lossy(&output.stdout),
		String::from_utf8_lossy(&output.stderr)
	);
	assert!(
		output.status.success() && said.contains("1 passed"),
		"the fixture did not pass: {said}"
	);
	assert!(
		said
			.lines()
			.any(|line| line == "skipping: this fixture's body checks no property"),
		"the skip of the process run alone is not in its test's record: {said}"
	);
	assert!(
		!said.contains("the body's own output"),
		"the body's own output reached its test's record: {said}"
	);
}

/// Failure mode: a program that cannot start spawns anyway (the engine then
/// reports an exit status instead of the OS error bash prints), fails with
/// another error, or leaves its failed child unreaped (a zombie per
/// failure). The exec's `EACCES`, and a working directory the child cannot
/// enter. The body runs alone in a process of its own ([`alone`]).
#[test]
fn exec_and_setup_errors_fail_the_spawn_and_leave_no_child() {
	use std::os::unix::fs::PermissionsExt;

	if !alone("exec_and_setup_errors_fail_the_spawn_and_leave_no_child") {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let plain = dir.path().join("not-executable");
	std::fs::write(&plain, b"#!/bin/sh\nexit 0\n").unwrap();
	std::fs::set_permissions(&plain, std::fs::Permissions::from_mode(0o644)).unwrap();
	let not_executable = vec![BString::from(plain.as_os_str().as_encoded_bytes())];
	let runs = argv(&["/usr/bin/true"]);
	let env = EnvView::default();
	let s = NativeSpawner::default();
	for (what, a, cwd, errno) in [
		("not executable", &not_executable, "/", libc::EACCES),
		("missing cwd", &runs, "/nonexistent/dir", libc::ENOENT),
	] {
		let mut sp = spec(a, &env, NEW);
		sp.cwd = cwd.as_bytes().as_bstr();
		let err = s
			.spawn(sp)
			.err()
			.unwrap_or_else(|| panic!("{what}: spawned"));
		assert_eq!(err.raw_os_error(), Some(errno), "{what}: {err}");
	}
	// This process runs this test alone: it has no other child. The wait
	// blocks: on macOS the kernel ends a failed `posix_spawn` child and reaps
	// it itself after the spawn returns, and until then the child is still
	// ours and running, which `WNOHANG` read as a child left (0). It returns
	// `ECHILD` once no child is left, a zombie's pid where one is left, and
	// blocks on a child left running until `alone` kills this process.
	// SAFETY: plain syscall with no status pointer.
	let rc = unsafe { libc::waitpid(-1, std::ptr::null_mut(), 0) };
	assert_eq!(
		(rc, io::Error::last_os_error().raw_os_error()),
		(-1, Some(libc::ECHILD)),
		"a failed child is left unreaped"
	);
}

/// The signals the calling thread blocks.
#[cfg(target_os = "linux")]
fn blocked_here() -> Vec<i32> {
	// SAFETY: sigset_t is plain data, valid zeroed; a null new set only
	// queries the mask.
	unsafe {
		let mut now = std::mem::zeroed::<libc::sigset_t>();
		libc::pthread_sigmask(libc::SIG_BLOCK, std::ptr::null(), &raw mut now);
		(1..=64)
			.filter(|&n| libc::sigismember(&raw const now, n) == 1)
			.collect()
	}
}

/// The calling thread's mask as the kernel holds it, the libcs' own signals
/// included: bit `n - 1` for signal `n`; `None` where the read failed (its
/// errno is set). A null new set only reads, and with `SIG_BLOCK` as its
/// `how` no filter of `refused_calls` refuses the call. `/proc`'s `SigBlk`
/// line says the same, but a sandbox such as gVisor does not write it.
#[cfg(target_os = "linux")]
fn read_mask() -> Option<u64> {
	let mut mask = 0u64;
	// SAFETY: a null new set only reads the mask, into the kernel's
	// 64-signal set.
	let rc = unsafe {
		libc::syscall(
			libc::SYS_rt_sigprocmask,
			libc::SIG_BLOCK,
			std::ptr::null::<u64>(),
			&raw mut mask,
			size_of::<u64>(),
		)
	};
	(rc == 0).then_some(mask)
}

/// [`read_mask`], which does not fail here.
#[cfg(target_os = "linux")]
fn thread_mask() -> u64 {
	match read_mask() {
		Some(mask) => mask,
		None => panic!("the mask read failed: {}", io::Error::last_os_error()),
	}
}

/// The environment variable that has this test binary report the mask it
/// started with ([`report_start_mask`]), and the status it exits with once
/// it did.
#[cfg(target_os = "linux")]
const MASK_PROBE: &std::ffi::CStr = c"PI_SHELL_SPAWN_MASK_PROBE";
#[cfg(target_os = "linux")]
const MASK_PROBE_RAN: i32 = 70;

/// [`report_start_mask`], run by the loader before `main` in each process
/// of this test binary.
#[cfg(target_os = "linux")]
#[used]
#[unsafe(link_section = ".init_array")]
static REPORT_START_MASK: extern "C" fn() = report_start_mask;

/// The probe a test spawns through the route it tests ([`program_mask`]):
/// where [`MASK_PROBE`] is set, write the mask this process started with to
/// fd 1, as 16 hex digits, and exit with [`MASK_PROBE_RAN`]; elsewhere
/// return. It reads the kernel's mask ([`read_mask`]), so it answers where
/// `/proc` has no `SigBlk` line. It reads it before `main`, on the main
/// thread, because the mask `execve` left does not last until a test runs:
/// the process's first `pthread_create` (libtest starts the thread a test
/// runs on) unblocks 32 and 33 on the creating thread with the raw call,
/// once (`late_init` in glibc 2.36 and 2.39 `nptl/pthread_create.c`), and a
/// new thread starts with its creator's mask less 32; 33 stays blocked
/// where the creator had it. The read relies on no mask call coming before
/// it: glibc 2.34 and later make none between `execve` and `.init_array`.
/// Before 2.34, libpthread's initializer unblocked 32 and 33 there, so on
/// such a glibc the probe cannot see a block of them the program inherited.
/// Before `main` it calls only the C library: no allocation, no `std` I/O.
#[cfg(target_os = "linux")]
extern "C" fn report_start_mask() {
	// SAFETY: a NUL-terminated name; nothing changes the environment before
	// `main`.
	if unsafe { libc::getenv(MASK_PROBE.as_ptr()) }.is_null() {
		return;
	}
	let mask = read_mask();
	let bits = mask.unwrap_or_default();
	let mut line = *b"0000000000000000\n";
	for (n, digit) in line[..16].iter_mut().enumerate() {
		*digit = b"0123456789abcdef"[((bits >> (60 - 4 * n)) & 0xf) as usize];
	}
	let status = mask.map_or(MASK_PROBE_RAN + 1, |_| MASK_PROBE_RAN);
	// SAFETY: writes the initialized line to fd 1, then ends the process
	// without running `main`.
	unsafe {
		libc::write(1, line.as_ptr().cast(), line.len());
		libc::_exit(status);
	}
}

/// The mask a program `s` spawns starts with: this test binary as the probe
/// [`report_start_mask`], with the test process's environment.
#[cfg(target_os = "linux")]
fn program_mask(s: &NativeSpawner) -> u64 {
	let me = std::env::current_exe().unwrap();
	// A filter that names no test: where the probe did not run, libtest
	// runs nothing and exits 0, rather than every test again.
	let a = [
		BString::from(me.as_os_str().as_encoded_bytes()),
		BString::from("--exact"),
		BString::from("the mask probe did not run"),
	];
	let mut pairs: Vec<(BString, BString)> = std::env::vars_os()
		.map(|(k, v)| (BString::from(k.as_encoded_bytes()), BString::from(v.as_encoded_bytes())))
		.collect();
	pairs.push((BString::from(MASK_PROBE.to_bytes()), BString::from("1")));
	let env = EnvView::new(pairs);
	let out = MemFile::default();
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
	let status = wait(&mut s.spawn(sp).unwrap());
	let said = String::from_utf8(out.captured()).unwrap();
	assert_eq!(status, ExitStatus::Exited(MASK_PROBE_RAN), "the probe said {said:?}");
	let mask = u64::from_str_radix(said.trim_end(), 16);
	mask.unwrap_or_else(|_| panic!("the probe said {said:?}"))
}

/// Failure mode: the program starts with the signals its spawning thread
/// blocks still blocked (a TERM would not end it), or the spawn leaves the
/// spawning thread with another mask than it had.
#[cfg(target_os = "linux")]
#[test]
fn the_child_starts_with_no_signal_blocked_and_the_thread_keeps_its_mask() {
	let (status, blocked) = thread::spawn(|| {
		// SAFETY: sigset_t is plain data, valid zeroed; the calls only read
		// and write the sets passed.
		unsafe {
			let mut term = std::mem::zeroed::<libc::sigset_t>();
			libc::sigemptyset(&raw mut term);
			libc::sigaddset(&raw mut term, libc::SIGTERM);
			libc::pthread_sigmask(libc::SIG_SETMASK, &raw const term, std::ptr::null_mut());
		}
		let env = EnvView::default();
		let a = argv(&["/bin/sleep", "30"]);
		let mut p = NativeSpawner::default().spawn(spec(&a, &env, NEW)).unwrap();
		p.signal(Signal::Term).unwrap();
		(wait(&mut p), blocked_here())
	})
	.join()
	.unwrap();
	assert_eq!(status, ExitStatus::Signaled(Signal::Term), "TERM stayed blocked in the child");
	assert_eq!(blocked, [libc::SIGTERM], "the spawning thread's mask");
}

/// glibc's own signals 32 and 33: bit `n - 1` for signal `n`.
#[cfg(target_os = "linux")]
const GLIBC_SIGNALS: u64 = (1 << (32 - 1)) | (1 << (33 - 1));

/// Change the calling thread's mask by `how` with `set` through the system
/// call, which takes glibc's signals 32 and 33 too (`pthread_sigmask`
/// leaves them out).
#[cfg(target_os = "linux")]
fn change_mask(how: libc::c_int, set: u64) {
	// SAFETY: the kernel's 64-signal set, valid for the call; no old set
	// wanted.
	let rc = unsafe {
		libc::syscall(
			libc::SYS_rt_sigprocmask,
			how,
			&raw const set,
			std::ptr::null_mut::<u64>(),
			size_of::<u64>(),
		)
	};
	assert_eq!(rc, 0, "{}", io::Error::last_os_error());
}

/// Failure mode: the program starts with glibc's own signals 32 and 33
/// blocked, which its spawning thread blocks through the raw call
/// (`pthread_sigmask` leaves them out), or the spawn changes that thread's
/// mask. The program is this binary's probe ([`report_start_mask`]).
#[cfg(target_os = "linux")]
#[test]
fn the_child_starts_with_signals_32_and_33_unblocked() {
	let (program, thread) = thread::spawn(|| {
		change_mask(libc::SIG_BLOCK, GLIBC_SIGNALS);
		assert_eq!(thread_mask() & GLIBC_SIGNALS, GLIBC_SIGNALS, "the raw block took");
		(program_mask(&NativeSpawner::default()), thread_mask())
	})
	.join()
	.unwrap();
	assert_eq!(program, 0, "the program's mask: {program:#x}");
	assert_eq!(thread & GLIBC_SIGNALS, GLIBC_SIGNALS, "the spawning thread's mask");
}

/// Failure mode: a spawn puts its thread's mask back through glibc's
/// `pthread_sigmask`, which leaves glibc's own signals 32 and 33 out of a
/// set it sets: a spawning thread that blocks them through the raw call has
/// them unblocked after the spawn. Each route: the vfork child, the bare
/// `fork` of a spawn with redirections, and a foreground job on each,
/// whose terminal the spawning thread hands over with `SIGTTOU` blocked.
#[cfg(target_os = "linux")]
#[test]
fn a_spawn_keeps_the_spawning_threads_block_on_signals_32_and_33() {
	use std::os::fd::AsRawFd as _;

	let (held, changed) = thread::spawn(|| {
		change_mask(libc::SIG_BLOCK, GLIBC_SIGNALS);
		let held = thread_mask();
		assert_eq!(held & GLIBC_SIGNALS, GLIBC_SIGNALS, "the raw block took");
		// Any descriptor serves as the job's terminal: the handover
		// (`tcsetpgrp`) then fails, harmlessly, between the mask's block and
		// its restore.
		let null = std::fs::File::open("/dev/null").unwrap();
		let terminal = Some(OsHandle(null.as_raw_fd() as u64));
		let job = PgroupSpec::Job { join: None, terminal };
		let redirs = ChildRedirs {
			list:      vec![ChildRedir::Close { fd: 9 }],
			exec_diag: BString::from("test: /bin/sh: "),
		};
		let env = EnvView::default();
		let a = sh(":");
		let s = spawner(Sessions::Share, Duration::from_millis(100));
		let mut changed = Vec::new();
		for (route, pgroup, redirs) in [
			("vfork", NEW, None),
			("vfork, foreground job", job, None),
			("fork with redirections", NEW, Some(redirs.clone())),
			("fork with redirections, foreground job", job, Some(redirs)),
		] {
			let mut sp = spec(&a, &env, pgroup);
			sp.redirs = redirs;
			assert_eq!(wait(&mut s.spawn(sp).unwrap()), ExitStatus::Exited(0), "{route}");
			let mask = thread_mask();
			if mask != held {
				changed.push(format!("{route}: {mask:#x}"));
				change_mask(libc::SIG_SETMASK, held);
			}
		}
		(held, changed)
	})
	.join()
	.unwrap();
	assert!(changed.is_empty(), "the spawning thread's mask {held:#x} became {changed:?}");
}

/// Failure mode: a terminal handover outside a spawn
/// (`crate::sys::tty::set_foreground`, which blocks `SIGTTOU` around its
/// `tcsetpgrp`) puts the thread's mask back through glibc's
/// `pthread_sigmask`, which leaves glibc's own signals 32 and 33 out of a
/// set it sets: a thread that blocks them through the raw call has them
/// unblocked after the handover.
#[cfg(target_os = "linux")]
#[test]
fn a_terminal_handover_keeps_the_threads_block_on_signals_32_and_33() {
	use std::os::fd::AsRawFd as _;

	let (held, after) = thread::spawn(|| {
		change_mask(libc::SIG_BLOCK, GLIBC_SIGNALS);
		let held = thread_mask();
		assert_eq!(held & GLIBC_SIGNALS, GLIBC_SIGNALS, "the raw block took");
		// Any descriptor serves as the terminal: the handover (`tcsetpgrp`)
		// then fails, harmlessly, between the mask's block and its restore.
		let null = std::fs::File::open("/dev/null").unwrap();
		// SAFETY: getpgrp only reads this process's group.
		let pgid = unsafe { libc::getpgrp() };
		let handed = crate::sys::tty::set_foreground(null.as_raw_fd(), pgid);
		assert!(handed.is_err(), "/dev/null took a foreground group");
		(held, thread_mask())
	})
	.join()
	.unwrap();
	assert_eq!(after, held, "the thread's mask {held:#x} became {after:#x}");
}

/// A fresh path in the temp directory for test `what`.
fn temp_path(what: &str) -> std::path::PathBuf {
	std::env::temp_dir().join(format!("obash-{what}-{}", std::process::id()))
}

/// The open of `path` with `flags` onto `fds` by the process.
fn child_open(fds: &[i32], path: &std::path::Path, flags: OpenFlags) -> ChildRedir {
	let path = BString::from(path.as_os_str().as_encoded_bytes());
	let diag = BString::from(format!("test: {path}: "));
	ChildRedir::Open { fds: fds.to_vec(), path, flags, mode: 0o600, diag }
}

const WRITE: OpenFlags = OpenFlags::WRITE
	.with(OpenFlags::CREATE)
	.with(OpenFlags::TRUNC);

/// An exec that keeps failing with ETXTBSY is tried once more after each
/// wait of `BUSY_WAITS_MS`, and the last ETXTBSY is reported (the child of
/// `fork_redirs` tries this way): the waits are counted here, not timed.
#[test]
fn a_busy_exec_is_tried_after_each_wait_then_reported() {
	let mut tries = 0;
	let mut waited = Vec::new();
	let busy: io::Result<()> = super::retry_busy(
		|| {
			tries += 1;
			Err(io::Error::from_raw_os_error(libc::ETXTBSY))
		},
		|ms| waited.push(ms),
	);
	assert_eq!(busy.unwrap_err().raw_os_error(), Some(libc::ETXTBSY));
	assert_eq!(waited, super::super::BUSY_WAITS_MS);
	assert_eq!(tries, super::super::BUSY_WAITS_MS.len() + 1);
	assert_eq!(super::super::BUSY_WAITS_MS.iter().sum::<u64>(), 1023);
}

/// A busy exec that clears goes on at once, after only the waits so far;
/// every other error is reported on the first try, without a wait, and so
/// is the error of a spawn that a caller would try again after waits.
#[test]
fn only_a_busy_exec_is_tried_again() {
	let mut busy_left = 2;
	let mut waited = Vec::new();
	let ran = super::retry_busy(
		|| {
			if busy_left == 0 {
				return Ok(7);
			}
			busy_left -= 1;
			Err(io::Error::from_raw_os_error(libc::ETXTBSY))
		},
		|ms| waited.push(ms),
	);
	assert_eq!(ran.unwrap(), 7);
	assert_eq!(waited, [1, 2]);
	for errno in [libc::ENOEXEC, libc::ENOENT, libc::EACCES, libc::E2BIG] {
		let (mut tries, mut waits) = (0, 0);
		let failed: io::Result<()> = super::retry_busy(
			|| {
				tries += 1;
				Err(io::Error::from_raw_os_error(errno))
			},
			|_| waits += 1,
		);
		assert_eq!((failed.unwrap_err().raw_os_error(), tries, waits), (Some(errno), 1, 0));
	}
	let env = EnvView::default();
	let a = argv(&["/nonexistent/prog"]);
	let mut waits = 0;
	let failed = settle_now(NativeSpawner::default().start(spec(&a, &env, NEW)), |_| {
		waits += 1;
		Box::new(Fired)
	});
	assert_eq!((failed.err().map(|e| e.kind()), waits), (Some(io::ErrorKind::NotFound), 0));
}

/// A timer that has fired: a test's wait, over at once.
struct Fired;

impl crate::bash::Timer for Fired {
	fn poll(&mut self, _cx: &mut Context<'_>) -> Poll<()> {
		Poll::Ready(())
	}
}

/// `started` settled, its waits on `sleep`'s timers: the test's, which have
/// fired, so one poll settles it.
fn settle_now(
	started: super::Started,
	sleep: impl FnMut(Duration) -> Box<dyn crate::bash::Timer>,
) -> io::Result<Box<dyn ExtProc>> {
	let mut settling = std::pin::pin!(started.settle(sleep));
	match settling
		.as_mut()
		.poll(&mut Context::from_waker(Waker::noop()))
	{
		Poll::Ready(settled) => settled,
		Poll::Pending => panic!("a spawn whose waits have fired is settled at once"),
	}
}

/// Whether this kernel lacks a busy exec, probed with a program in `dir`,
/// the calling test's own directory, held open for writing: Linux refuses
/// to run it (`ETXTBSY`), and the test runs; gVisor runs it to exit 0,
/// having no such check (its `pkg/sentry/vfs/write_count.go` counts only
/// executions, never writers), and the test does not run. It records that
/// with what the probe saw, `NOT-RUN <test>: ABSENT: ETXTBSY: ...`
/// ([`crate::testkit::absent::record`]), or where nothing records it says
/// so on the binary's stderr, past libtest's capture, one whole line in one
/// write. The policy tests cover the retry there. Any other answer of the
/// probe ([`busy_exec_reading`]) fails the test.
#[cfg(target_os = "linux")]
fn busy_exec_absent(dir: &std::path::Path, test: &str) -> bool {
	let program = dir.join("busy-probe");
	write_program(&program, "#!/bin/sh\nexit 0\n");
	let held = std::fs::OpenOptions::new()
		.append(true)
		.open(&program)
		.expect("open the probe for writing");
	let ran = std::process::Command::new(&program).status();
	drop(held);
	match busy_exec_reading(ran, test) {
		Ok(None) => false,
		Ok(Some(line)) => {
			say_absent(test, &line);
			true
		},
		Err(why) => panic!("{why}"),
	}
}

/// Says that `test` left out what needs a capability this run lacks, in
/// `line`: recorded where sami checks gives a directory for it
/// ([`crate::testkit::absent::record`]), else on the binary's stderr, past
/// libtest's capture, one whole line in one write.
#[cfg(target_os = "linux")]
fn say_absent(test: &str, line: &str) {
	use std::io::Write as _;
	if !crate::testkit::absent::record(test, line) {
		let _ = std::io::stderr().write_all(format!("{line}\n").as_bytes());
	}
}

/// What the busy-exec probe's run of a program held open for writing says:
/// `Ok(None)` when it was refused with `ETXTBSY` (the test runs), the
/// absence line `test` prints when it ran and ended with exit 0, else why
/// the probe failed: a run that ended otherwise (another exit, a signal) is
/// no proof that this kernel runs a program held open for writing.
#[cfg(target_os = "linux")]
fn busy_exec_reading(
	ran: io::Result<std::process::ExitStatus>,
	test: &str,
) -> Result<Option<String>, String> {
	match ran {
		Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) => Ok(None),
		Ok(status) if status.success() => Ok(Some(format!(
			"NOT-RUN {test}: ABSENT: ETXTBSY: a program held open for writing ran ({status})"
		))),
		Ok(status) => Err(format!(
			"the busy-exec probe: a program held open for writing ran and ended with {status}, not \
			 exit 0"
		)),
		Err(e) => {
			Err(format!("the busy-exec probe: running a program held open for writing failed: {e}"))
		},
	}
}

/// The busy-exec probe reads an absence only from a run that ended with
/// exit 0: a program that ran and failed, or died of a signal, is no proof
/// that the kernel runs a program held open for writing, so the test fails.
#[cfg(target_os = "linux")]
#[test]
fn the_busy_exec_probe_reads_an_absence_only_from_exit_0() {
	use std::os::unix::process::ExitStatusExt as _;
	let read = |ran| busy_exec_reading(ran, "t");
	assert_eq!(
		read(Ok(std::process::ExitStatus::from_raw(0))),
		Ok(Some(
			"NOT-RUN t: ABSENT: ETXTBSY: a program held open for writing ran (exit status: 0)"
				.to_owned()
		))
	);
	assert_eq!(read(Err(io::Error::from_raw_os_error(libc::ETXTBSY))), Ok(None));
	for status in [3 << 8, libc::SIGKILL] {
		let status = std::process::ExitStatus::from_raw(status);
		assert!(read(Ok(status)).is_err(), "{status} read as {:?}", read(Ok(status)));
	}
	assert!(read(Err(io::Error::from_raw_os_error(libc::ENOENT))).is_err());
}

/// Writes `text` to `path`, mode 0755, through a child (see
/// [`crate::testkit::program`]) so that no fork of this process inherits a
/// descriptor that holds the program open for writing.
#[cfg(target_os = "linux")]
fn write_program(path: &std::path::Path, text: &str) {
	crate::testkit::program::write(path, text, 0o755);
}

/// A process that holds a program open for writing until it is killed (a
/// `sleep` with the file on fd 3, opened before it says `held`): another
/// session's child before its exec.
#[cfg(target_os = "linux")]
struct Holder(std::process::Child);

#[cfg(target_os = "linux")]
impl Holder {
	fn new(program: &std::path::Path) -> Self {
		use std::io::BufRead as _;
		let mut child = std::process::Command::new("/bin/sh")
			.args(["-c", "exec 3>>\"$0\" && echo held && exec sleep 600"])
			.arg(program)
			.stdout(std::process::Stdio::piped())
			.spawn()
			.expect("start the holder");
		let mut said = String::new();
		std::io::BufReader::new(child.stdout.as_mut().expect("holder stdout"))
			.read_line(&mut said)
			.expect("read the holder");
		assert_eq!(said, "held\n", "the holder opened the program for writing");
		Self(child)
	}

	fn pid(&self) -> libc::pid_t {
		libc::pid_t::try_from(self.0.id()).unwrap()
	}
}

#[cfg(target_os = "linux")]
impl Drop for Holder {
	fn drop(&mut self) {
		let _ = self.0.kill();
		let _ = self.0.wait();
	}
}

/// The spec of the spawn of `program` by path `kind` (`posix_spawn`, the
/// fork path, or the deferred fork whose child reports a failed exec on its
/// fd 2, here the file `err`, and by its status).
#[cfg(target_os = "linux")]
fn spec_by<'a>(
	kind: &str,
	program: &'a [BString],
	env: &'a EnvView,
	err: &std::path::Path,
) -> SpawnSpec<'a> {
	let mut sp = spec(program, env, NEW);
	match kind {
		"posix_spawn" => {},
		"fork" => sp.umask = if sp.umask == 0o077 { 0o027 } else { 0o077 },
		"deferred" => {
			sp.redirs = Some(ChildRedirs {
				list:      vec![child_open(&[2], err, WRITE)],
				exec_diag: BString::from("test: "),
			});
		},
		_ => unreachable!("{kind}"),
	}
	sp
}

/// The spawn of `program` by path `kind` ([`spec_by`]), one try.
#[cfg(target_os = "linux")]
fn spawn_by(
	s: &NativeSpawner,
	kind: &str,
	program: &[BString],
	env: &EnvView,
	err: &std::path::Path,
) -> io::Result<Box<dyn ExtProc>> {
	s.spawn(spec_by(kind, program, env, err))
}

#[cfg(target_os = "linux")]
const BUSY_PATHS: [&str; 3] = ["posix_spawn", "fork", "deferred"];

/// On every spawn path, a program another process holds open for writing
/// runs once that process lets go within the waits. On the `posix_spawn`
/// and fork paths the first try fails with no process left of it, and the
/// holder is killed at the first wait, a timer of the test's; the deferred
/// fork's child waits itself, and kills the holder at its first wait
/// (`KILL_AT_BUSY_WAIT`). Every file is in this test's own directory.
#[cfg(target_os = "linux")]
#[test]
fn a_busy_program_runs_once_its_holder_lets_go() {
	let dir = tempfile::tempdir().expect("the test's directory");
	if busy_exec_absent(dir.path(), "a_busy_program_runs_once_its_holder_lets_go") {
		return;
	}
	let env = EnvView::default();
	let s = NativeSpawner::default();
	for kind in BUSY_PATHS {
		let program = dir.path().join(kind);
		let err = dir.path().join(format!("{kind}.err"));
		write_program(&program, "#!/bin/sh\nexit 7\n");
		let holder = Holder::new(&program);
		let a = vec![BString::from(program.as_os_str().as_encoded_bytes())];
		let spawned = if kind == "deferred" {
			super::KILL_AT_BUSY_WAIT.set(holder.pid());
			let spawned = spawn_by(&s, kind, &a, &env, &err);
			super::KILL_AT_BUSY_WAIT.set(0);
			spawned
		} else {
			let mut holder = Some(holder);
			let mut waited = Vec::new();
			let spawned = settle_now(s.start(spec_by(kind, &a, &env, &err)), |wait| {
				waited.push(wait);
				drop(holder.take());
				Box::new(Fired)
			});
			assert_eq!(waited, [Duration::from_millis(1)], "{kind}: one wait");
			spawned
		};
		let status = spawned.map(|mut p| wait(&mut p));
		let said = std::fs::read_to_string(&err).unwrap_or_default();
		assert_eq!(status.map_err(|e| e.to_string()), Ok(ExitStatus::Exited(7)), "{kind}: {said}");
	}
}

/// On every spawn path, a program that stays open for writing still fails
/// with ETXTBSY once the waits run out, as bash fails at once. On the
/// `posix_spawn` and fork paths the waits are counted: one timer of the
/// caller's for each of `BUSY_WAITS_MS`, in order (here timers that have
/// fired). Every file is in this test's own directory.
#[cfg(target_os = "linux")]
#[test]
fn a_program_that_stays_busy_fails_after_the_waits() {
	let dir = tempfile::tempdir().expect("the test's directory");
	if busy_exec_absent(dir.path(), "a_program_that_stays_busy_fails_after_the_waits") {
		return;
	}
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let all_waits: Vec<Duration> = super::super::BUSY_WAITS_MS
		.iter()
		.map(|&ms| Duration::from_millis(ms))
		.collect();
	for kind in BUSY_PATHS {
		let program = dir.path().join(kind);
		let err = dir.path().join(format!("{kind}.err"));
		write_program(&program, "#!/bin/sh\nexit 7\n");
		let holder = Holder::new(&program);
		let a = vec![BString::from(program.as_os_str().as_encoded_bytes())];
		let failure = if kind == "deferred" {
			let mut p = spawn_by(&s, kind, &a, &env, &err).expect("the deferred spawn");
			let status = wait(&mut p);
			format!("{status:?}: {}", std::fs::read_to_string(&err).unwrap_or_default())
		} else {
			let mut waited = Vec::new();
			let settled = settle_now(s.start(spec_by(kind, &a, &env, &err)), |wait| {
				waited.push(wait);
				Box::new(Fired)
			});
			assert_eq!(waited, all_waits, "{kind}: every wait, in order");
			match settled {
				Err(e) => e.to_string(),
				Ok(mut p) => format!("ran: {:?}", wait(&mut p)),
			}
		};
		drop(holder);
		let expected = if kind == "deferred" {
			"Exited(126): test: Text file busy\n".to_owned()
		} else {
			io::Error::from_raw_os_error(libc::ETXTBSY).to_string()
		};
		assert_eq!(failure, expected, "{kind}");
	}
}

/// A `sleep` a test watches die: the spawn under test kills it when it
/// finds its program busy (`KILL_AT_BUSY_WAIT`), the sign that it waits.
#[cfg(target_os = "linux")]
struct Sentinel(std::process::Child);

#[cfg(target_os = "linux")]
impl Sentinel {
	fn new() -> Self {
		Self(
			std::process::Command::new("sleep")
				.arg("600")
				.spawn()
				.expect("start the sentinel"),
		)
	}

	fn pid(&self) -> libc::pid_t {
		libc::pid_t::try_from(self.0.id()).unwrap()
	}

	/// Whether it died (reaped, then).
	fn died(&mut self) -> bool {
		self.0.try_wait().expect("the sentinel's state").is_some()
	}
}

#[cfg(target_os = "linux")]
impl Drop for Sentinel {
	fn drop(&mut self) {
		let _ = self.0.kill();
		let _ = self.0.wait();
	}
}

/// A runtime with one thread, which drives the session and every other
/// task of a test.
#[cfg(target_os = "linux")]
fn one_thread() -> tokio::runtime::Runtime {
	tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("a runtime")
}

/// A shell session's spawn paths: `posix_spawn` for a command run with
/// the process's umask, the fork path for one run with another.
#[cfg(target_os = "linux")]
const SESSION_PATHS: [&str; 2] = ["posix_spawn", "fork"];

/// `then` after the program `./name` in the test's directory, run on the
/// session's spawn path `kind`.
#[cfg(target_os = "linux")]
fn run_by(kind: &str, name: &str, then: &str) -> String {
	match kind {
		"posix_spawn" => format!("./{name}; {then}"),
		"fork" => {
			let other = if process_umask() == Some(0o077) {
				"027"
			} else {
				"077"
			};
			format!("umask {other}; ./{name}; {then}")
		},
		_ => unreachable!("{kind}"),
	}
}

/// A run of `command` in `dir`.
#[cfg(target_os = "linux")]
fn run_in(dir: &std::path::Path, command: String) -> crate::shell::ShellRunOptions {
	crate::shell::ShellRunOptions {
		command,
		cwd: Some(dir.to_string_lossy().into_owned()),
		..Default::default()
	}
}

/// Makes reads of `pipe` return `WouldBlock` instead of waiting.
#[cfg(target_os = "linux")]
fn nonblocking(pipe: &std::io::PipeReader) {
	use std::os::fd::AsRawFd as _;
	// SAFETY: fcntl on a descriptor the caller holds.
	unsafe {
		let flags = libc::fcntl(pipe.as_raw_fd(), libc::F_GETFL);
		assert!(flags >= 0, "F_GETFL");
		assert!(
			libc::fcntl(pipe.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) == 0,
			"F_SETFL"
		);
	}
}

/// What `pipe` gives once something arrives. A read that would wait yields
/// the runtime's thread to its other tasks (the run) and tries again.
#[cfg(target_os = "linux")]
async fn first_arrival(pipe: &std::io::PipeReader) -> Vec<u8> {
	nonblocking(pipe);
	let mut buf = [0u8; 16];
	loop {
		match std::io::Read::read(&mut &*pipe, &mut buf) {
			Ok(read) => return buf[..read].to_vec(),
			Err(e) if e.kind() == io::ErrorKind::WouldBlock => tokio::task::yield_now().await,
			Err(e) => panic!("read the pipe: {e}"),
		}
	}
}

/// What `pipe` holds now, read without waiting for more.
#[cfg(target_os = "linux")]
fn drain(pipe: &mut std::io::PipeReader) -> Vec<u8> {
	nonblocking(pipe);
	let mut got = Vec::new();
	let mut buf = [0u8; 256];
	loop {
		match std::io::Read::read(pipe, &mut buf) {
			Ok(0) => return got,
			Ok(n) => got.extend_from_slice(&buf[..n]),
			Err(e) if e.kind() == io::ErrorKind::WouldBlock => return got,
			Err(e) => panic!("read the pipe: {e}"),
		}
	}
}

/// While a session's spawn waits for a busy program, the one thread that
/// drives the session runs other tasks: a timer of another task fires, a
/// byte the host writes into a pipe arrives, and that task then lets the
/// program go, which the spawn's next try runs. The spawn's first busy try
/// kills the sentinel (`KILL_AT_BUSY_WAIT`), so the other task starts only
/// once the spawn waits; one that waited on the session's thread would have
/// failed with ETXTBSY (126) before the other task ran. Every wait is the
/// host's own: each one reports its process's pid (`BUSY_WAIT_REPORT`),
/// and a child that waited for its exec (holding every descriptor of the
/// host meanwhile) would report its own. The pipe's event is a byte, not
/// the end of file a close would give: a child another test forks holds a
/// copy of the write end for as long as it lives, and an end of file held
/// back past the spawn's last try (`BUSY_WAITS_MS`) would let the program
/// go too late.
#[cfg(target_os = "linux")]
#[test]
fn a_busy_spawn_leaves_its_thread_to_other_tasks() {
	let dir = tempfile::tempdir().expect("the test's directory");
	if busy_exec_absent(dir.path(), "a_busy_spawn_leaves_its_thread_to_other_tasks") {
		return;
	}
	for kind in SESSION_PATHS {
		write_program(&dir.path().join(kind), "#!/bin/sh\nexit 7\n");
		let holder = Holder::new(&dir.path().join(kind));
		let mut sentinel = Sentinel::new();
		let (host_reads, mut host_writes) = std::io::pipe().expect("a pipe of the host's");
		let (mut reports, report_to) = std::io::pipe().expect("the wait reports' pipe");
		super::KILL_AT_BUSY_WAIT.set(sentinel.pid());
		super::BUSY_WAIT_REPORT.set(std::os::fd::AsRawFd::as_raw_fd(&report_to));
		let shell = crate::shell::Shell::new(None);
		let (ran, arrived) = one_thread().block_on(async {
			let run = shell.run(
				run_in(dir.path(), run_by(kind, kind, "exit $?")),
				None,
				crate::cancel::CancelToken::default(),
			);
			let other = async move {
				while !sentinel.died() {
					tokio::task::yield_now().await;
				}
				tokio::time::sleep(Duration::from_millis(1)).await;
				std::io::Write::write_all(&mut host_writes, b"x").expect("write the pipe");
				let arrived = first_arrival(&host_reads).await;
				drop(holder);
				arrived
			};
			tokio::join!(run, other)
		});
		super::KILL_AT_BUSY_WAIT.set(0);
		super::BUSY_WAIT_REPORT.set(-1);
		// Every wait happened before the run ended, so its report is in the
		// pipe: read what is there, without waiting for an end of file that
		// another test's child (holding a copy until its exec) could delay.
		let reported = drain(&mut reports);
		drop(report_to);
		let waiters: Vec<u32> = reported
			.as_chunks::<4>()
			.0
			.iter()
			.map(|pid| u32::from_ne_bytes(*pid))
			.collect();
		assert!(!waiters.is_empty(), "{kind}: the spawn waited");
		assert!(
			waiters.iter().all(|&pid| pid == std::process::id()),
			"{kind}: a process other than the host ({}) waited: {waiters:?}",
			std::process::id()
		);
		assert_eq!(arrived, b"x", "{kind}: the host's byte arrived");
		let ran = ran.expect("the run");
		assert_eq!(
			ran.exit_code,
			Some(7),
			"{kind}: the program ran once the other task let go: {ran:?}"
		);
	}
}

/// What a run printed, and whether the command after the program ran.
#[cfg(target_os = "linux")]
fn run_record(said: &flume::Receiver<String>, after: &std::path::Path) -> (String, bool) {
	(said.drain().collect(), after.exists())
}

/// `Shell::abort` while the session's spawn waits for a busy program ends
/// the run at once: the pending spawn is dropped, so the program is never
/// reported busy and the next command never runs. The spawn's first busy
/// try kills the sentinel, the sign for the other task to abort; a spawn
/// that waited on the session's thread would have reported the program
/// busy and run the next command before the abort could be sent.
#[cfg(target_os = "linux")]
#[test]
fn an_abort_ends_a_run_whose_program_is_busy() {
	let dir = tempfile::tempdir().expect("the test's directory");
	if busy_exec_absent(dir.path(), "an_abort_ends_a_run_whose_program_is_busy") {
		return;
	}
	for kind in SESSION_PATHS {
		write_program(&dir.path().join(kind), "#!/bin/sh\nexit 7\n");
		let holder = Holder::new(&dir.path().join(kind));
		let mut sentinel = Sentinel::new();
		let after = dir.path().join(format!("{kind}.after"));
		let (chunks, said) = flume::unbounded();
		super::KILL_AT_BUSY_WAIT.set(sentinel.pid());
		let shell = crate::shell::Shell::new(None);
		let (ran, ()) = one_thread().block_on(async {
			let then = format!("echo after > {kind}.after");
			let run = shell.run(
				run_in(dir.path(), run_by(kind, kind, &then)),
				Some(chunks),
				crate::cancel::CancelToken::default(),
			);
			let abort = async {
				while !sentinel.died() {
					tokio::task::yield_now().await;
				}
				shell.abort().await;
			};
			tokio::join!(run, abort)
		});
		super::KILL_AT_BUSY_WAIT.set(0);
		drop(holder);
		let ran = ran.expect("the run");
		let (said, after_ran) = run_record(&said, &after);
		assert!(ran.cancelled, "{kind}: the abort ended the run: {ran:?}");
		assert!(!said.contains("Text file busy"), "{kind}: reported busy: {said:?}");
		assert!(!after_ran, "{kind}: the next command ran");
	}
}

/// A run's timeout that comes while the session's spawn waits for a busy
/// program ends the run there: the pending spawn is dropped, so the
/// program is never reported busy and the next command never runs. No
/// clock is compared: the timeout's timer (400 ms from before the run) is
/// armed before the spawn's last wait (512 ms, armed only once the waits
/// before it fired), so it fires first on the same runtime. A spawn that
/// waited on the session's thread would have reported the program busy
/// and run the next command before the timeout could act.
#[cfg(target_os = "linux")]
#[test]
fn a_timeout_ends_a_run_whose_program_is_busy() {
	let dir = tempfile::tempdir().expect("the test's directory");
	if busy_exec_absent(dir.path(), "a_timeout_ends_a_run_whose_program_is_busy") {
		return;
	}
	for kind in SESSION_PATHS {
		write_program(&dir.path().join(kind), "#!/bin/sh\nexit 7\n");
		let holder = Holder::new(&dir.path().join(kind));
		let after = dir.path().join(format!("{kind}.after"));
		let (chunks, said) = flume::unbounded();
		let then = format!("echo after > {kind}.after");
		// The token carries the run's timeout.
		let ran = one_thread().block_on(crate::shell::execute_shell(
			crate::shell::ShellExecuteOptions {
				command: run_by(kind, kind, &then),
				cwd: Some(dir.path().to_string_lossy().into_owned()),
				..Default::default()
			},
			Some(chunks),
			crate::cancel::CancelToken::new(Some(400)),
		));
		drop(holder);
		let ran = ran.expect("the run");
		let (said, after_ran) = run_record(&said, &after);
		assert!(ran.timed_out, "{kind}: the timeout ended the run: {ran:?}");
		assert!(!said.contains("Text file busy"), "{kind}: reported busy: {said:?}");
		assert!(!after_ran, "{kind}: the next command ran");
	}
}

/// The child of a deferred spawn that waits for a busy program holds none
/// of the host's other descriptors meanwhile: it closed what its exec would
/// close. Its first exec try reports the program busy (`FAKE_BUSY_EXECS`,
/// so the test runs on every kernel, gVisor's too), and at its first wait
/// the child stops itself (`STOP_AT_BUSY_WAIT`), so the test always reads
/// it while it waits: its descriptor table (each entry printed as an
/// `FDTABLE` line) must not hold a pipe of the host's, and the pipe reaches
/// end of file once the host closes its own end. Continued, the child's
/// next try runs the program.
#[cfg(target_os = "linux")]
#[test]
fn a_deferred_child_waiting_for_a_busy_program_holds_no_host_descriptor() {
	use std::io::Write as _;
	const TEST: &str = "a_deferred_child_waiting_for_a_busy_program_holds_no_host_descriptor";
	let dir = tempfile::tempdir().expect("the test's directory");
	let program = dir.path().join("deferred");
	let err = dir.path().join("deferred.err");
	write_program(&program, "#!/bin/sh\nexit 7\n");
	let (mut host_reads, host_writes) = std::io::pipe().expect("a pipe of the host's");
	let pipe = {
		use std::os::fd::AsRawFd as _;
		std::fs::read_link(format!("/proc/self/fd/{}", host_writes.as_raw_fd())).expect("the pipe")
	};
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = vec![BString::from(program.as_os_str().as_encoded_bytes())];
	super::FAKE_BUSY_EXECS.set(1);
	super::STOP_AT_BUSY_WAIT.set(true);
	let mut p = spawn_by(&s, "deferred", &a, &env, &err).expect("the deferred spawn");
	super::STOP_AT_BUSY_WAIT.set(false);
	super::FAKE_BUSY_EXECS.set(0);
	let pid = i32::try_from(p.pid()).unwrap();
	// The child's state letter (`/proc/PID/stat`, after its name in
	// parentheses): wait until it shows the stop it makes at its first wait.
	let state = loop {
		let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
		match stat
			.rsplit_once(") ")
			.and_then(|(_, rest)| rest.chars().next())
		{
			Some('R' | 'S' | 'D') => thread::yield_now(),
			other => break other,
		}
	};
	let entries = std::fs::read_dir(format!("/proc/{pid}/fd"))
		.into_iter()
		.flatten();
	let table: Vec<(String, std::path::PathBuf)> = entries
		.filter_map(|entry| {
			let entry = entry.ok()?;
			Some((
				entry.file_name().to_string_lossy().into_owned(),
				std::fs::read_link(entry.path()).ok()?,
			))
		})
		.collect();
	for (fd, target) in &table {
		let _ = writeln!(std::io::stderr(), "FDTABLE {TEST} {fd} -> {}", target.display());
	}
	let _ = p.signal(Signal::Cont);
	drop(host_writes);
	assert_eq!(state, Some('T'), "the child stopped at its first wait");
	assert!(!table.is_empty(), "the stopped child's descriptor table was read");
	assert!(
		table.iter().all(|(_, target)| *target != pipe),
		"the waiting child holds the host's pipe {pipe:?}: {table:?}"
	);
	let read = std::io::Read::read(&mut host_reads, &mut [0u8; 1]).expect("read the pipe");
	assert_eq!(read, 0, "nothing wrote to the pipe");
	let status = wait(&mut p);
	assert_eq!(status, ExitStatus::Exited(7), "the program ran at the next try");
}

/// `./name &`, then `rest`, on the session's spawn path `kind` (the
/// background job's external spawns as the foreground one would).
#[cfg(target_os = "linux")]
fn background_by(kind: &str, name: &str, rest: &str) -> String {
	match kind {
		"posix_spawn" => format!("./{name} & {rest}"),
		"fork" => {
			let other = if process_umask() == Some(0o077) {
				"027"
			} else {
				"077"
			};
			format!("umask {other}; ./{name} & {rest}")
		},
		_ => unreachable!("{kind}"),
	}
}

/// What a run prints until `want` appears in it, or until it ends.
#[cfg(target_os = "linux")]
async fn said_until(said: &flume::Receiver<String>, want: &str) -> String {
	let mut text = String::new();
	while !text.contains(want) {
		match said.recv_async().await {
			Ok(chunk) => text.push_str(&chunk),
			Err(_) => break,
		}
	}
	text
}

/// `prog & pid=$!` with a busy program: `$!` is known, and the script goes
/// on, before the program's tries end, as bash's forked child is `$!`
/// before its exec; only `wait $pid` waits for the tries. The test lets the
/// program go only once the command after `pid=$!` printed: a `$!` that
/// waited for the tries would have been known only once they ran out, the
/// program failing (126) while still held. `$!` names the program's own
/// process (the one that waited for it), as the program prints `$$`.
#[cfg(target_os = "linux")]
#[test]
fn a_background_jobs_pid_is_known_while_its_program_is_busy() {
	let dir = tempfile::tempdir().expect("the test's directory");
	if busy_exec_absent(dir.path(), "a_background_jobs_pid_is_known_while_its_program_is_busy") {
		return;
	}
	for kind in SESSION_PATHS {
		let program = dir.path().join(kind);
		let own = dir.path().join(format!("{kind}.pid"));
		write_program(&program, &format!("#!/bin/sh\necho $$ > {}\nexit 7\n", own.display()));
		let holder = Holder::new(&program);
		let (chunks, said) = flume::unbounded();
		let shell = crate::shell::Shell::new(None);
		let rest = "pid=$!; echo next $pid; wait $pid; echo status $?";
		let (ran, before) = one_thread().block_on(async {
			let run = shell.run(
				run_in(dir.path(), background_by(kind, kind, rest)),
				Some(chunks),
				crate::cancel::CancelToken::default(),
			);
			let other = async {
				let before = said_until(&said, "next ").await;
				drop(holder);
				before
			};
			tokio::join!(run, other)
		});
		let ran = ran.expect("the run");
		let text = before + &said.drain().collect::<String>();
		let bang = text
			.lines()
			.find_map(|line| line.strip_prefix("next "))
			.unwrap_or_default()
			.to_owned();
		assert!(
			text.contains("status 7"),
			"{kind}: the program ran once let go, after the next command: {text:?} {ran:?}"
		);
		let ran_as = std::fs::read_to_string(&own).unwrap_or_default();
		assert_eq!(ran_as.trim(), bang, "{kind}: $! is the program's own pid");
	}
}

/// A background job's program that stays busy fails as the same command
/// in the foreground does: the same message (bash's `bad interpreter` for a
/// `#!` script) and status 126, though the process that waited for it
/// prints them ([`crate::bash::OnBusy::Child`]).
#[cfg(target_os = "linux")]
#[test]
fn a_background_program_that_stays_busy_fails_as_in_the_foreground() {
	let dir = tempfile::tempdir().expect("the test's directory");
	if busy_exec_absent(
		dir.path(),
		"a_background_program_that_stays_busy_fails_as_in_the_foreground",
	) {
		return;
	}
	let program = dir.path().join("held");
	write_program(&program, "#!/bin/sh\nexit 7\n");
	let holder = Holder::new(&program);
	let (chunks, said) = flume::unbounded();
	let shell = crate::shell::Shell::new(None);
	let command = "./held 2> bg.err & wait $!; echo bg $?; ./held 2> fg.err; echo fg $?".to_owned();
	let ran = one_thread().block_on(shell.run(
		run_in(dir.path(), command),
		Some(chunks),
		crate::cancel::CancelToken::default(),
	));
	drop(holder);
	let ran = ran.expect("the run");
	let text: String = said.drain().collect();
	let bg = std::fs::read_to_string(dir.path().join("bg.err")).unwrap_or_default();
	let fg = std::fs::read_to_string(dir.path().join("fg.err")).unwrap_or_default();
	assert!(text.contains("bg 126") && text.contains("fg 126"), "{text:?} {ran:?}");
	assert!(fg.contains("bad interpreter: Text file busy"), "foreground: {fg:?}");
	assert_eq!(bg, fg, "the background job's report");
}

/// A background job's busy program without `#!` (a possible shell text
/// file) is waited for before `$!` is known: once free, its exec fails
/// with `ENOEXEC`, and the engine runs it as a script, which a process
/// already returned as `$!` could not. The first wait lets the program go
/// (`KILL_AT_BUSY_WAIT`).
#[cfg(target_os = "linux")]
#[test]
fn a_busy_background_script_without_a_shebang_still_runs_as_a_script() {
	let dir = tempfile::tempdir().expect("the test's directory");
	if busy_exec_absent(
		dir.path(),
		"a_busy_background_script_without_a_shebang_still_runs_as_a_script",
	) {
		return;
	}
	let program = dir.path().join("plain");
	write_program(&program, "exit 7\n");
	let holder = Holder::new(&program);
	let (chunks, said) = flume::unbounded();
	super::KILL_AT_BUSY_WAIT.set(holder.pid());
	let shell = crate::shell::Shell::new(None);
	let ran = one_thread().block_on(shell.run(
		run_in(dir.path(), "./plain & wait $!; echo status $?".to_owned()),
		Some(chunks),
		crate::cancel::CancelToken::default(),
	));
	super::KILL_AT_BUSY_WAIT.set(0);
	drop(holder);
	let ran = ran.expect("the run");
	let text: String = said.drain().collect();
	assert!(text.contains("status 7"), "{text:?} {ran:?}");
}

/// bash's forked child opens a background command's FIFO redirection: the
/// spawn returns (with the pid `$!` shows) while the open still waits for
/// the FIFO's other end, which the shell's next command opens.
#[test]
fn redirections_left_to_the_process_do_not_hold_the_spawn() {
	let fifo = temp_path("child-fifo");
	let c = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
	// SAFETY: mkfifo with a valid C path.
	assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo");
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = sh("echo $$");
	let mut sp = spec(&a, &env, NEW);
	sp.redirs = Some(ChildRedirs {
		list:      vec![child_open(&[1], &fifo, WRITE)],
		exec_diag: BString::from("test: /bin/sh: "),
	});
	// Returns although nothing reads the FIFO yet.
	let mut p = s.spawn(sp).expect("spawn");
	let said = std::fs::read_to_string(&fifo).expect("read the FIFO");
	assert_eq!(said.trim(), p.pid().to_string(), "the program's own pid");
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	std::fs::remove_file(&fifo).unwrap();
}

/// Once raising is enabled, every spawn path makes the program the
/// out-of-memory killer's first pick; the host keeps its own score.
#[cfg(target_os = "linux")]
#[test]
fn spawned_programs_are_the_oom_killers_first_pick() {
	let own = std::fs::read_to_string("/proc/self/oom_score_adj").unwrap();
	omp_builtins::oom::enable();
	let out = temp_path("oom-score");
	let env = EnvView::default();
	let s = NativeSpawner::default();
	// Raised before the exec: the program reads its own.
	let script = format!("read score < /proc/self/oom_score_adj; echo $score > {}", out.display());
	let a = sh(&script);
	let mut forked = spec(&a, &env, NEW);
	forked.umask = if forked.umask == 0o077 { 0o027 } else { 0o077 };
	let mut redirected = spec(&a, &env, NEW);
	redirected.redirs = Some(ChildRedirs {
		list:      vec![child_open(&[2], std::path::Path::new("/dev/null"), WRITE)],
		exec_diag: BString::from("test: /bin/sh: "),
	});
	for (what, sp, measured) in [
		("plain", spec(&a, &env, NEW), false),
		("another umask", forked, false),
		("fork with redirections", redirected, false),
		("measured", spec(&a, &env, NEW), true),
	] {
		let mut p = if measured {
			s.spawn_measured(sp)
		} else {
			s.spawn(sp)
		}
		.unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Exited(0), "{what}");
		assert_eq!(std::fs::read_to_string(&out).unwrap().trim(), "1000", "{what}");
	}
	std::fs::remove_file(&out).unwrap();
	assert_eq!(
		std::fs::read_to_string("/proc/self/oom_score_adj").unwrap(),
		own,
		"the host's own score"
	);
}

/// A redirection or exec the process fails reports as bash's child does:
/// the message on its (redirected) stderr, status 1 or 127.
#[test]
fn failures_left_to_the_process_are_its_own_message_and_status() {
	let err = temp_path("child-err");
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = sh("echo never");
	let mut sp = spec(&a, &env, NEW);
	let missing = std::path::Path::new("/nonexistent/dir/f");
	sp.redirs = Some(ChildRedirs {
		list:      vec![child_open(&[2], &err, WRITE), child_open(&[1], missing, WRITE)],
		exec_diag: BString::from("test: /bin/sh: "),
	});
	let mut p = s.spawn(sp).expect("spawn");
	assert_eq!(wait(&mut p), ExitStatus::Exited(1));
	assert_eq!(
		std::fs::read_to_string(&err).unwrap(),
		"test: /nonexistent/dir/f: No such file or directory\n"
	);

	let a = argv(&["/nonexistent/prog"]);
	let mut sp = spec(&a, &env, NEW);
	sp.redirs = Some(ChildRedirs {
		list:      vec![child_open(&[2], &err, WRITE)],
		exec_diag: BString::from("test: /nonexistent/prog: "),
	});
	let mut p = s.spawn(sp).expect("the spawn does not wait for the exec");
	assert_eq!(wait(&mut p), ExitStatus::Exited(127));
	assert_eq!(
		std::fs::read_to_string(&err).unwrap(),
		"test: /nonexistent/prog: No such file or directory\n"
	);
	std::fs::remove_file(&err).unwrap();
}

/// A process whose redirection open waits (a FIFO with no other end) holds
/// none of the host's close-on-exec descriptors meanwhile: a pipe's reader
/// in the host gets end of file once the host closes the write end (here
/// close-on-exec at fd 100 or above, as a pump's end is), while the open
/// still waits. bash's child holds none either. `sweep` is where the child's
/// sweep starts ([`Sweep`]): the counting loop must reach past fd 16, and
/// the walk must find an fd wherever it is.
fn waiting_open_holds_no_host_descriptor(sweep: Sweep) {
	waiting_open_holds_no_host_descriptor_at(sweep, false, 100, None);
}

/// [`waiting_open_holds_no_host_descriptor`], with the write end at fd
/// `from` or above, the host's descriptor directory unreadable before the
/// fork where `unlisted` ([`super::force_unlisted`]), and, where `lowered`,
/// the soft descriptor limit lowered to it once the write end is open,
/// until the process has ended.
fn waiting_open_holds_no_host_descriptor_at(
	sweep: Sweep,
	unlisted: bool,
	from: i32,
	lowered: Option<libc::rlim_t>,
) {
	use std::{
		io::Read,
		os::fd::{AsRawFd, FromRawFd, OwnedFd},
	};

	/// A wait that only names a hang: the end of file comes at once, or
	/// never while the open waits.
	const HANG: Duration = Duration::from_secs(60);
	let fifo = temp_path(&format!("held-fifo-{sweep:?}-{unlisted}-{from}"));
	let c = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
	// SAFETY: mkfifo with a valid C path.
	assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo");
	let (mut reader, writer) = std::io::pipe().unwrap();
	// SAFETY: F_DUPFD_CLOEXEC on a descriptor this test owns makes a new one.
	let high = unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_DUPFD_CLOEXEC, from) };
	assert!(high >= from, "F_DUPFD_CLOEXEC: {}", io::Error::last_os_error());
	// SAFETY: `high` is a new descriptor nothing else owns.
	let high = unsafe { OwnedFd::from_raw_fd(high) };
	drop(writer);
	let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
	// SAFETY: getrlimit writes one rlimit into `limit`.
	assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) }, 0, "getrlimit");
	if let Some(cur) = lowered {
		let low = libc::rlimit { rlim_cur: cur, ..limit };
		// SAFETY: setrlimit reads one rlimit.
		assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const low) }, 0, "setrlimit");
	}
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = argv(&["/usr/bin/true"]);
	let mut sp = spec(&a, &env, NEW);
	sp.redirs = Some(ChildRedirs {
		list:      vec![child_open(&[0], &fifo, OpenFlags::READ)],
		exec_diag: BString::from("test: /usr/bin/true: "),
	});
	super::force_sweep(sweep);
	super::force_unlisted(unlisted);
	let spawned = s.spawn(sp);
	super::force_unlisted(false);
	super::force_sweep(Sweep::CloseRange);
	let mut p = spawned.expect("spawn");
	drop(high);
	let (tx, eof) = std::sync::mpsc::channel();
	thread::spawn(move || {
		let mut rest = Vec::new();
		let _ = tx.send(reader.read_to_end(&mut rest).map(|_| rest));
	});
	// Another test's child holds a copy of the write end only until its exec.
	let got = eof.recv_timeout(HANG);
	// Let the open go in any case.
	drop(std::fs::OpenOptions::new().write(true).open(&fifo).unwrap());
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	// SAFETY: setrlimit reads one rlimit, the limit read above.
	assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit) }, 0, "setrlimit");
	std::fs::remove_file(&fifo).unwrap();
	assert!(
		matches!(&got, Ok(Ok(rest)) if rest.is_empty()),
		"the reader got no end of file while the open waited: the child held its write end \
		 ({sweep:?}, unlisted {unlisted}, fd {from} or above, limit lowered to {lowered:?})"
	);
}

#[test]
fn a_waiting_redirection_open_holds_no_host_descriptor() {
	waiting_open_holds_no_host_descriptor(Sweep::CloseRange);
}

/// Where `close_range` is refused (a kernel before 5.9, a seccomp profile),
/// the child walks `/proc/self/fd`.
#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn a_waiting_redirection_open_holds_no_host_descriptor_without_close_range() {
	waiting_open_holds_no_host_descriptor(Sweep::Walk);
}

/// Where no descriptor list can be read either (no `/proc`), the child
/// closes every number below the descriptor limit.
#[test]
fn a_waiting_redirection_open_holds_no_host_descriptor_without_a_list() {
	waiting_open_holds_no_host_descriptor(Sweep::Count);
}

/// Where the host's descriptor directory cannot be read before the fork,
/// the child still closes each close-on-exec descriptor before its open
/// waits ([`super::close_unkept`]), wherever its sweep starts.
#[test]
fn a_waiting_redirection_open_holds_no_host_descriptor_the_host_cannot_list() {
	for sweep in [Sweep::CloseRange, Sweep::Walk, Sweep::Count] {
		waiting_open_holds_no_host_descriptor_at(sweep, true, 100, None);
	}
}

/// A descriptor opened before the descriptor limit was lowered stays open
/// above it, and the child's count must still reach it
/// ([`super::count_bound`]): here a close-on-exec pipe end at fd 128 or
/// above, the soft limit then lowered to 64. In a process of its own
/// ([`alone`]).
#[test]
fn a_waiting_redirection_open_holds_no_host_descriptor_above_a_lowered_limit() {
	if alone("a_waiting_redirection_open_holds_no_host_descriptor_above_a_lowered_limit") {
		waiting_open_holds_no_host_descriptor_at(Sweep::Count, false, 128, Some(64));
	}
}

/// As [`a_waiting_redirection_open_holds_no_host_descriptor_above_a_lowered_limit`],
/// where the host's descriptor directory cannot be read before the fork.
#[test]
fn a_waiting_redirection_open_holds_no_host_descriptor_above_a_lowered_limit_the_host_cannot_list()
{
	if alone(
		"a_waiting_redirection_open_holds_no_host_descriptor_above_a_lowered_limit_the_host_cannot_list",
	) {
		waiting_open_holds_no_host_descriptor_at(Sweep::Count, true, 128, Some(64));
	}
}

/// The host's descriptor without close-on-exec is listed before the fork
/// as one the child keeps. If another thread closes it and a new
/// close-on-exec descriptor takes its number before the fork (here a
/// pipe's write end, as another job's), the child must not keep that
/// number: the pipe's reader gets end of file once the host closes the
/// write end, while the child's open still waits.
#[test]
fn a_number_reused_between_the_list_and_the_fork_is_not_kept() {
	use std::{
		io::Read,
		os::fd::{AsRawFd, FromRawFd, OwnedFd},
	};

	/// A wait that only names a hang: the end of file comes at once, or
	/// never while the open waits.
	const HANG: Duration = Duration::from_secs(60);
	let fifo = temp_path("reused-fifo");
	let c = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
	// SAFETY: mkfifo with a valid C path.
	assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo");
	let null = std::fs::File::open("/dev/null").unwrap();
	// SAFETY: F_DUPFD on a descriptor this test owns makes a new one, without
	// close-on-exec.
	let n = unsafe { libc::fcntl(null.as_raw_fd(), libc::F_DUPFD, 200) };
	assert!(n >= 200, "F_DUPFD: {}", io::Error::last_os_error());
	drop(null);
	let (mut reader, writer) = std::io::pipe().unwrap();
	let w = writer.as_raw_fd();
	// After the list, before the fork: number `n` becomes a copy of the
	// pipe's write end, with close-on-exec.
	super::before_fork(move || {
		// SAFETY: dup2 replaces this test's own descriptor `n`; F_SETFD only
		// sets its flags.
		unsafe {
			assert_eq!(libc::dup2(w, n), n, "dup2: {}", io::Error::last_os_error());
			assert_eq!(libc::fcntl(n, libc::F_SETFD, libc::FD_CLOEXEC), 0, "F_SETFD");
		}
	});
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = argv(&["/usr/bin/true"]);
	let mut sp = spec(&a, &env, NEW);
	sp.redirs = Some(ChildRedirs {
		list:      vec![child_open(&[0], &fifo, OpenFlags::READ)],
		exec_diag: BString::from("test: /usr/bin/true: "),
	});
	let mut p = s.spawn(sp).expect("spawn");
	// SAFETY: `n` is this test's copy of the write end now, owned here.
	drop(unsafe { OwnedFd::from_raw_fd(n) });
	drop(writer);
	let (tx, eof) = std::sync::mpsc::channel();
	thread::spawn(move || {
		let mut rest = Vec::new();
		let _ = tx.send(reader.read_to_end(&mut rest).map(|_| rest));
	});
	// Another test's child holds a copy of the write end only until its exec.
	let got = eof.recv_timeout(HANG);
	// Let the open go in any case.
	drop(std::fs::OpenOptions::new().write(true).open(&fifo).unwrap());
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	std::fs::remove_file(&fifo).unwrap();
	assert!(
		matches!(&got, Ok(Ok(rest)) if rest.is_empty()),
		"the reader got no end of file while the open waited: the child kept fd {n}, which a \
		 close-on-exec descriptor took before the fork"
	);
}

/// A step the engine found bad ([`ChildRedir::Fail`]) ends the process in
/// its place: the steps before it are applied (its message goes to the file
/// one of them opened as fd 2), none after it is, and the status is 1.
#[test]
fn a_failed_step_ends_the_process_after_the_steps_before_it() {
	let err = temp_path("fail-err");
	let after = temp_path("fail-after");
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = sh("echo never");
	let mut sp = spec(&a, &env, NEW);
	let text = "test: line 1: 9: Bad file descriptor\n";
	sp.redirs = Some(ChildRedirs {
		list:      vec![
			child_open(&[2], &err, WRITE),
			ChildRedir::Fail { text: BString::from(text) },
			child_open(&[1], &after, WRITE),
		],
		exec_diag: BString::from("test: /bin/sh: "),
	});
	let mut p = s.spawn(sp).expect("spawn");
	assert_eq!(wait(&mut p), ExitStatus::Exited(1));
	assert_eq!(std::fs::read_to_string(&err).unwrap(), text);
	assert!(!after.exists(), "a step after the failed one was applied");
	std::fs::remove_file(&err).unwrap();
}

/// A process that applies its own redirections keeps the host's descriptors
/// without close-on-exec, as bash's children and this spawner's other paths
/// (`posix_spawn`, fork+exec) do: an embedded host leaves the descriptors it
/// inherited open so (`process::host::inherited_fds`), a make jobserver's
/// pipe among them.
///
/// Two strays, so a sweep of part of the range shows: `high`, the lowest
/// free fd from 10 up, where a shell keeps the copies of the fds a
/// redirection of a compound command replaces (dash copies stdout to fd 10
/// for `if …; fi > out`); and `low`, the lowest free fd from 3 up, below 10
/// in a run alone, where dash keeps nothing (its copies go to 10 and up).
/// The probe redirects with `exec`, which keeps no copy and closes the fd it
/// opened for the file before the checks, so only a stray can answer to
/// either number.
#[test]
fn a_process_that_applies_its_redirections_keeps_the_hosts_inherited_fds() {
	inherited_fds_reach_the_process(false);
}

/// Where the host's descriptor directory cannot be read before the fork
/// ([`super::force_unlisted`]), the numbers do not tell the host's inherited
/// descriptors from the rest: the child keeps every one without
/// close-on-exec, testing each ([`super::close_unkept`]), wherever its sweep
/// starts.
#[test]
fn a_process_that_applies_its_redirections_keeps_inherited_fds_the_host_cannot_list() {
	inherited_fds_reach_the_process(true);
}

/// Linux shows `/proc/self/fd` empty, with no error, once the process's
/// main thread has exited while another thread runs (proc(5)). That
/// listing is no list of the host's descriptors
/// ([`super::list_host_fds`]): taken as one, the child would close every
/// inherited descriptor, which a host whose main thread called
/// `pthread_exit` still passes on. Runs in a process of its own
/// ([`leader_gone`]).
#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn a_host_whose_main_thread_has_exited_passes_its_inherited_fds_on() {
	leader_gone("a_host_whose_main_thread_has_exited_passes_its_inherited_fds_on", || {
		inherited_fds_reach_the_process(false);
	});
}

/// Printed by [`leader_gone`]'s child once its body passed: libtest's own
/// report never comes there.
#[cfg(any(target_os = "linux", target_os = "android"))]
const LEADER_GONE_PASSED: &str = "leader gone: body passed";

/// Printed by [`leader_gone`]'s child where `/proc/self/fd` does not read
/// empty with the main thread gone, so the body checked no empty listing;
/// the caller says it as its skip ([`say_skip`]).
#[cfg(any(target_os = "linux", target_os = "android"))]
const LEADER_GONE_UNLISTED: &str = "leader gone: listing not empty: ";

/// Runs `body` in a process whose main thread has exited. In the test run,
/// run this test binary again with test `test` (of this module) alone, and
/// fail unless its body passed there. In that child (marked by the
/// environment), end the main thread from a signal handler while this
/// thread runs on, run `body`, and exit with its result: libtest's main
/// thread, which would report it, is gone.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn leader_gone(test: &str, body: impl FnOnce() + std::panic::UnwindSafe) {
	const GONE: &str = "OMP_SHELL_TEST_LEADER_GONE";
	let module = module_path!().split_once("::").map_or("", |(_, path)| path);
	let name = format!("{module}::{test}");
	if std::env::var_os(GONE).is_none_or(|v| v != name.as_str()) {
		let out = std::process::Command::new(std::env::current_exe().unwrap())
			.args([name.as_str(), "--exact", "--test-threads=2", "--nocapture"])
			.env(GONE, &name)
			.output()
			.unwrap();
		let stdout = String::from_utf8_lossy(&out.stdout);
		assert!(
			out.status.success() && stdout.contains(LEADER_GONE_PASSED),
			"{name} with its main thread gone: {}\n{stdout}\n{}",
			out.status,
			String::from_utf8_lossy(&out.stderr)
		);
		for line in stdout.lines() {
			if let Some(why) = line.strip_prefix(LEADER_GONE_UNLISTED) {
				say_skip(why);
			}
		}
		return;
	}
	extern "C" fn end_this_thread(_: libc::c_int) {
		// SAFETY: ends the calling thread alone; the process runs on.
		unsafe { libc::syscall(libc::SYS_exit, 0) };
	}
	let me = std::process::id() as i32;
	// SAFETY: gettid takes no arguments.
	let this = unsafe { libc::syscall(libc::SYS_gettid) } as i32;
	assert_ne!(this, me, "libtest ran the test on the main thread");
	// SAFETY: a handler for a signal only this process sends itself, to its
	// main thread, whose thread id is the process id.
	unsafe {
		libc::signal(libc::SIGUSR1, end_this_thread as *const () as libc::sighandler_t);
		libc::syscall(libc::SYS_tgkill, me, me, libc::SIGUSR1);
	}
	let deadline = Instant::now() + Duration::from_secs(30);
	while !std::fs::read_to_string("/proc/self/stat").is_ok_and(|stat| {
		stat
			.rsplit_once(')')
			.is_some_and(|(_, rest)| rest.trim_start().starts_with('Z'))
	}) {
		assert!(Instant::now() < deadline, "the main thread did not exit in 30 s");
		thread::sleep(Duration::from_millis(1));
	}
	let listed = std::fs::read_dir("/proc/self/fd").map(Iterator::count);
	if !matches!(listed, Ok(0)) {
		println!(
			"{LEADER_GONE_UNLISTED}/proc/self/fd reads {listed:?} entries with the main thread gone, \
			 so this test checked no empty listing"
		);
	}
	let passed = std::panic::catch_unwind(body).is_ok();
	if passed {
		println!("{LEADER_GONE_PASSED}");
	}
	std::process::exit(if passed { 0 } else { 101 });
}

/// The count's bound takes at most [`super::MAX_COUNT`] from a descriptor
/// limit: a soft and hard limit near 2^30 (a container's `LimitNOFILE` of
/// infinity) would make the child count a billion numbers. Only a listed
/// descriptor takes the bound higher.
#[test]
fn the_counts_bound_takes_at_most_max_count_from_a_limit() {
	use super::{MAX_COUNT, bound_above};
	assert_eq!(bound_above(1_073_741_816, MAX_COUNT), MAX_COUNT, "limits near 2^30, no list");
	assert_eq!(bound_above(1_073_741_816, 129), MAX_COUNT, "soft limit near 2^30, listed up to 128");
	assert_eq!(
		bound_above(1_073_741_816, MAX_COUNT + 6),
		MAX_COUNT + 6,
		"a listed descriptor above the cap"
	);
	assert_eq!(bound_above(65_536, 129), 65_536, "the soft limit, above the list");
	assert_eq!(bound_above(64, 200), 200, "a listed descriptor above a lowered soft limit");
	assert_eq!(bound_above(-1, 129), 1 << 16, "no soft limit from sysconf");
}

/// The checks of
/// [`a_process_that_applies_its_redirections_keeps_the_hosts_inherited_fds`],
/// with the host's descriptor directory unreadable before the fork where
/// `unlisted`.
fn inherited_fds_reach_the_process(unlisted: bool) {
	use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

	let out = temp_path(&format!("stray-out-{unlisted}"));
	let err = temp_path(&format!("stray-err-{unlisted}"));
	let (pipe_read, _writer) = std::io::pipe().unwrap();
	// A new descriptor of `pipe_read`'s pipe, the lowest free from `from` up,
	// not close-on-exec.
	let stray = |from: i32| {
		// SAFETY: F_DUPFD on a descriptor this test owns makes a new one.
		let n = unsafe { libc::fcntl(pipe_read.as_raw_fd(), libc::F_DUPFD, from) };
		assert!(n >= from, "F_DUPFD: {}", io::Error::last_os_error());
		// SAFETY: `n` is a new descriptor nothing else owns.
		unsafe { OwnedFd::from_raw_fd(n) }
	};
	let high_fd = stray(10);
	let low_fd = stray(3);
	drop(pipe_read);
	let (high, low) = (high_fd.as_raw_fd(), low_fd.as_raw_fd());
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = sh(&format!(
		"exec > '{}'; for n in {high} {low}; do if [ -e /dev/fd/$n ]; then echo has; else echo \
		 none; fi; done",
		out.display()
	));
	for sweep in [Sweep::CloseRange, Sweep::Walk, Sweep::Count] {
		let mut deferred = spec(&a, &env, NEW);
		deferred.redirs = Some(ChildRedirs {
			list:      vec![child_open(&[2], &err, WRITE)],
			exec_diag: BString::from("test: /bin/sh: "),
		});
		super::force_sweep(sweep);
		super::force_unlisted(unlisted);
		let spawned = s.spawn(deferred);
		super::force_unlisted(false);
		super::force_sweep(Sweep::CloseRange);
		let mut p = spawned.expect("spawn");
		assert_eq!(wait(&mut p), ExitStatus::Exited(0));
		assert_eq!(
			std::fs::read_to_string(&out).unwrap(),
			"has\nhas\n",
			"an inherited fd did not reach the process (fds {high} then {low}, {sweep:?}, unlisted \
			 {unlisted})"
		);
	}
	let mut p = s.spawn(spec(&a, &env, NEW)).expect("spawn");
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	let other = std::fs::read_to_string(&out).unwrap();
	// macOS's posix_spawn path closes every descriptor it does not place
	// (POSIX_SPAWN_CLOEXEC_DEFAULT).
	#[cfg(target_os = "linux")]
	assert_eq!(other, "has\nhas\n", "the other paths pass the strays on (fds {high} then {low})");
	#[cfg(not(target_os = "linux"))]
	let _ = other;
	drop((high_fd, low_fd));
	std::fs::remove_file(&out).unwrap();
	std::fs::remove_file(&err).unwrap();
}

#[test]
fn detached_externals_lead_their_own_sessions_without_a_terminal() {
	let env = EnvView::default();
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let a = argv(&["/bin/sleep", "30"]);
	let mut lead = s.spawn(spec(&a, &env, NEW)).unwrap();
	let lead_pid = lead.pid();
	assert_eq!((pgid(lead_pid), sid(lead_pid)), (lead_pid as i32, lead_pid as i32));
	// omp-shell lesson (shell.rs ~6105): a later stage must not setpgid-join a
	// leader that moved sessions; detached stages lead their own.
	let mut stage = s.spawn(spec(&a, &env, PgroupSpec::Join(lead_pid))).unwrap();
	let pid = stage.pid();
	assert_eq!((pgid(pid), sid(pid)), (pid as i32, pid as i32));
	for p in [&mut lead, &mut stage] {
		p.signal(Signal::Kill).unwrap();
		assert_eq!(wait(p), ExitStatus::Signaled(Signal::Kill));
	}
}

/// omp-shell lesson (shell.rs ~6105/~7827): joining a group whose leader is
/// in another session fails with EPERM; the spawner must not try, and the
/// stage leads its own group in our session instead.
#[test]
fn share_join_of_a_leader_in_another_session_leads_its_own_group() {
	let mut foreign = std::process::Command::new("/bin/sleep");
	foreign.arg("30");
	// SAFETY: setsid is async-signal-safe.
	unsafe {
		foreign.pre_exec(|| {
			libc::setsid();
			Ok(())
		});
	}
	let mut foreign = foreign.spawn().unwrap();
	let env = EnvView::default();
	let s = spawner(Sessions::Share, Duration::from_secs(2));
	let a = argv(&["/bin/sleep", "30"]);
	let mut p = s
		.spawn(spec(&a, &env, PgroupSpec::Join(foreign.id())))
		.unwrap();
	let pid = p.pid();
	assert_eq!(pgid(pid), pid as i32, "leads its own group");
	assert_eq!(sid(pid), our_sid(), "stays in our session");
	p.signal(Signal::Kill).unwrap();
	wait(&mut p);
	foreign.kill().unwrap();
	foreign.wait().unwrap();
}

#[test]
fn share_join_of_an_exited_but_held_leader_joins_its_group() {
	let env = EnvView::default();
	let s = spawner(Sessions::Share, Duration::from_secs(2));
	let a = argv(&["/usr/bin/true"]);
	let mut lead = s.spawn(spec(&a, &env, NEW)).unwrap();
	assert_eq!(wait(&mut lead), ExitStatus::Exited(0));
	// `true | sleep`: the leader exited first, but its ExtProc is alive, so
	// it is an unreaped zombie and the group still exists.
	let b = argv(&["/bin/sleep", "30"]);
	let mut stage = s
		.spawn(spec(&b, &env, PgroupSpec::Join(lead.pid())))
		.unwrap();
	assert_eq!(pgid(stage.pid()), lead.pid() as i32, "joined the leader's group");
	stage.signal(Signal::Kill).unwrap();
	wait(&mut stage);
	drop(lead);
}

#[test]
fn share_join_after_the_leader_was_reaped_leads_its_own_group() {
	let env = EnvView::default();
	let s = spawner(Sessions::Share, Duration::from_secs(2));
	let a = argv(&["/usr/bin/true"]);
	let mut lead = s.spawn(spec(&a, &env, NEW)).unwrap();
	wait(&mut lead);
	let gone = lead.pid();
	drop(lead);
	let b = argv(&["/bin/sleep", "30"]);
	let mut stage = s.spawn(spec(&b, &env, PgroupSpec::Join(gone))).unwrap();
	assert_eq!(pgid(stage.pid()), stage.pid() as i32);
	stage.signal(Signal::Kill).unwrap();
	wait(&mut stage);
}

/// Running or sleeping (not stopped, not a zombie, not gone).
fn live(pid: i32) -> bool {
	proc::info(pid).is_some_and(|i| !matches!(i.state, ProcState::Zombie | ProcState::Stopped))
}

/// Exited (a zombie counts) or gone.
fn gone(pid: i32) -> bool {
	proc::info(pid).is_none_or(|i| i.state == ProcState::Zombie)
}

/// The first child of `parent` (the scan sees it once it has forked).
fn child_of(parent: i32) -> proc::ProcInfo {
	let mut found = None;
	until("grandchild forked", || {
		found = proc::list().unwrap().into_iter().find(|p| p.ppid == parent);
		found.is_some()
	});
	found.unwrap()
}

/// Non-interactive bash layout: the child shares the host's group and
/// session (so it keeps the controlling terminal), `PgroupSpec` is ignored,
/// and signals, stop and cont reach the child alone, never the shared group.
///
/// The host is a process of its own, in a process group of its own: this
/// test stops a child in the host's group, and a group with a stopped member
/// is one the kernel may hang up. gVisor before 553528ee ("Only signal a
/// process group's stopped members when it becomes orphaned") sends SIGHUP
/// and SIGCONT to every member of an orphaned group with a stopped member
/// each time any member leaves it; the test binary's own group is orphaned
/// when it runs under `setsid`, and other tests' children leave it all the
/// time, so the binary died of SIGHUP. In a group of its own, whose parent is
/// in another group of the same session, the group is not orphaned and holds
/// no other test's children.
#[test]
fn inherit_keeps_the_hosts_group_and_signals_only_the_child() {
	const NAME: &str =
		"sys::spawn::unix::tests::inherit_keeps_the_hosts_group_and_signals_only_the_child";
	const ALONE: &str = "PI_SHELL_TEST_ALONE";
	if std::env::var_os(ALONE).is_none_or(|name| name != NAME) {
		let (status, out, err) = run_alone(NAME, ALONE, Duration::from_secs(60));
		let (out, err) = (String::from_utf8_lossy(&out), String::from_utf8_lossy(&err));
		let Some(status) = status else {
			panic!("the run of its own did not end within 60 s; its group was killed:\n{out}\n{err}");
		};
		assert!(status.success(), "the run of its own failed ({status}):\n{out}\n{err}");
		assert!(out.contains("1 passed"), "the run of its own ran no test:\n{out}\n{err}");
		return;
	}
	assert_eq!(pgid(0), std::process::id() as i32, "the host leads a group of its own");
	let env = EnvView::default();
	let s = spawner(Sessions::Inherit, Duration::from_secs(2));
	let sleep = crate::testkit::child::on_path("sleep");
	let a = sh(&format!("{sleep} 30 & wait"));
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let pid = p.pid();
	assert_eq!((pgid(pid), sid(pid)), (pgid(0), our_sid()), "host's group and session");
	let grandchild = child_of(pid as i32);
	let b = argv(&[sleep.as_str(), "30"]);
	let mut joined = s.spawn(spec(&b, &env, PgroupSpec::Join(pid))).unwrap();
	assert_eq!(pgid(joined.pid()), pgid(0), "Join is ignored too");
	joined.signal(Signal::Kill).unwrap();
	assert_eq!(wait(&mut joined), ExitStatus::Signaled(Signal::Kill));
	assert!(live(pid as i32), "a signal to one external spares its siblings");

	p.stop().unwrap();
	until("child stopped", || proc::info(pid as i32).is_some_and(|i| i.state == ProcState::Stopped));
	assert!(live(grandchild.pid), "stop reaches the child only");
	p.cont().unwrap();
	until("child continued", || live(pid as i32));
	p.signal(Signal::Kill).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Signaled(Signal::Kill));
	assert!(live(grandchild.pid), "the grandchild is outside the child's scope");
	assert!(proc::signal_pinned(&grandchild, Signal::Kill).unwrap());
	until("grandchild gone", || gone(grandchild.pid));
}

/// Run this binary's test `name` alone (`--exact`, the marker `alone` set to
/// it), in a process group of its own, for up to `bound`: its exit status
/// (`None` past `bound`, when its whole group is killed) and what it wrote to
/// stdout and stderr so far. The pipes are read on threads of their own, so
/// a full pipe cannot stop the run, and output a process outside its group
/// keeps open cannot keep this waiting.
fn run_alone(
	name: &str,
	alone: &str,
	bound: Duration,
) -> (Option<std::process::ExitStatus>, Vec<u8>, Vec<u8>) {
	use std::{io::Read, process::Stdio, time::Instant};
	fn reader(
		mut pipe: impl Read + Send + 'static,
	) -> (Arc<Mutex<Vec<u8>>>, thread::JoinHandle<()>) {
		let got = Arc::new(Mutex::new(Vec::new()));
		let into = Arc::clone(&got);
		let thread = thread::spawn(move || {
			let mut buf = [0u8; 4096];
			while let Ok(n @ 1..) = pipe.read(&mut buf) {
				into.lock().extend_from_slice(&buf[..n]);
			}
		});
		(got, thread)
	}
	let mut child = std::process::Command::new(std::env::current_exe().unwrap())
		.args(["--exact", name, "--nocapture", "--test-threads=1"])
		.env(alone, name)
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.process_group(0)
		.spawn()
		.unwrap();
	let group = i32::try_from(child.id()).unwrap();
	let (out, out_thread) = reader(child.stdout.take().unwrap());
	let (err, err_thread) = reader(child.stderr.take().unwrap());
	let deadline = Instant::now() + bound;
	let status = loop {
		if let Some(status) = child.try_wait().unwrap() {
			break Some(status);
		}
		if Instant::now() >= deadline {
			// SAFETY: kill takes integer ids; the group is the run's own.
			unsafe { libc::kill(-group, libc::SIGKILL) };
			child.wait().unwrap();
			break None;
		}
		thread::sleep(Duration::from_millis(10));
	};
	// The pipes close once every process of the run's group is gone; give
	// the readers a moment for the last bytes, never a wait without end.
	let drained = Instant::now() + Duration::from_secs(5);
	while !(out_thread.is_finished() && err_thread.is_finished()) && Instant::now() < drained {
		thread::sleep(Duration::from_millis(10));
	}
	let (out, err) = (out.lock().clone(), err.lock().clone());
	(status, out, err)
}

/// A child of the test, killed when dropped (also when the test fails).
struct Bystander(std::process::Child);

impl Drop for Bystander {
	fn drop(&mut self) {
		let _ = self.0.kill();
		let _ = self.0.wait();
	}
}

/// The abandon escalation (TERM, KILL after the grace) targets the child's
/// pid: a process sharing the host's group survives it. The `sleep`s never
/// end by themselves while the test runs, however slow the host.
#[test]
fn inherit_abandon_escalation_spares_the_hosts_group() {
	let grace = Duration::from_millis(300);
	let env = EnvView::default();
	let s = spawner(Sessions::Inherit, grace);
	let mut bystander = Bystander(
		crate::testkit::child::dies_with_this_process(std::process::Command::new("sleep").arg("600"))
			.spawn()
			.unwrap(),
	);
	assert_eq!(pgid(bystander.0.id()), pgid(0));
	// `exec` keeps the ignored TERM: one process that only KILL ends.
	let a = sh(&format!("trap '' TERM; exec {} 600", crate::testkit::child::on_path("sleep")));
	let p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let pid = p.pid() as i32;
	until("exec'd", || proc::info(pid).is_some_and(|i| i.name == "sleep"));
	let child = proc::info(pid).expect("the child runs");
	drop(p);
	// TERM is ignored: the child still ran when KILL was due, and KILL went
	// to its pid.
	assert_killed_after(&escalated(&s), grace, std::slice::from_ref(&child));
	until("child killed", || gone(pid));
	assert!(
		bystander.0.try_wait().unwrap().is_none(),
		"nothing was sent to the host's process group"
	);
}

/// Reaping retires a process-only leak scope before its pid can be reused.
#[test]
fn reaping_retires_inherited_process_scope() {
	let env = EnvView::default();
	let s = spawner(Sessions::Inherit, Duration::from_secs(2));
	let a = sh("exit 0");
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let scope = Scope::Process { pid: p.pid() as i32 };
	assert!(s.shared.state.groups.lock().list.contains(&scope));
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	// A live ExtProc still pins the zombie's identity for signals.
	assert!(s.shared.state.groups.lock().list.contains(&scope));
	drop(p);
	assert!(!s.shared.state.groups.lock().list.contains(&scope));
}

#[test]
fn inherit_leftovers_track_the_child_itself() {
	let env = EnvView::default();
	let s = spawner(Sessions::Inherit, Duration::from_secs(2));
	let a = argv(&["/bin/sleep", "30"]);
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let pid = p.pid();
	let left = s.leftovers().unwrap();
	assert_eq!(left.len(), 1, "{left:?}");
	assert_eq!((left[0].pid, left[0].group), (pid, pid), "the pid is its own scope");
	p.signal(Signal::Kill).unwrap();
	wait(&mut p);
	drop(p);
	assert!(s.leftovers().unwrap().is_empty(), "the test process itself is never listed");
}

#[test]
fn stop_and_cont_reach_every_member_of_the_group() {
	let env = EnvView::default();
	let s = spawner(Sessions::Share, Duration::from_secs(2));
	let a = sh("/bin/sleep 30 & /bin/sleep 30 & wait");
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let group = p.pid() as i32;
	// Both sleeps run `sleep` before the stop: gVisor's `execve` discards a
	// stop signal still pending when it replaces the image (Linux keeps it),
	// so a member stopped during its exec would run on.
	until("three members, both sleeps exec'd", || {
		let members = live_group(group);
		members.len() == 3 && members.iter().filter(|m| m.name == "sleep").count() == 2
	});
	p.stop().unwrap();
	until("all stopped", || {
		live_group(group)
			.iter()
			.all(|m| m.state == ProcState::Stopped)
	});
	p.cont().unwrap();
	until("all continued", || {
		live_group(group)
			.iter()
			.all(|m| m.state != ProcState::Stopped)
	});
	p.signal(Signal::Kill).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Signaled(Signal::Kill));
	until("group gone", || live_group(group).is_empty());
}

/// Cancel of a running external: TERM to the group at once, KILL after the
/// grace, as the escalation recorded it (not how long the group took to go,
/// which a busy host stretches).
fn abandon_escalates(grace: Duration) {
	let env = EnvView::default();
	let s = spawner(Sessions::Share, grace);
	// The trap makes sh and the sleep it starts ignore TERM.
	let a = sh(&format!("trap '' TERM; {} 600; exit 0", crate::testkit::child::on_path("sleep")));
	let p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let group = p.pid() as i32;
	let mut members = Vec::new();
	until("sleep started", || {
		members = live_group(group);
		members.len() == 2
	});
	drop(p);
	// Both still ran when KILL was due; KILL went to the group.
	let after = assert_killed_after(&escalated(&s), grace, &members);
	until("group killed", || live_group(group).is_empty());
	eprintln!("TERM→KILL escalation: grace {grace:?}, KILL step {after:?} after the drop");
}

/// A detached external (`nohup`) dropped while it runs is released, not
/// abandoned: no TERM, no KILL after the grace, no leftover; it is reaped
/// once it exits.
#[test]
fn dropped_detached_external_runs_on_and_is_no_leftover() {
	let env = EnvView::default();
	let s = spawner(Sessions::Detach, Duration::from_millis(100));
	let sleep = crate::testkit::child::on_path("sleep");
	let a = argv(&[sleep.as_str(), "30"]);
	let mut detached = spec(&a, &env, NEW);
	detached.lineage = crate::bash::Lineage { label: 7, detached: true, unit: None };
	let p = s.spawn(detached).unwrap();
	let pid = p.pid() as i32;
	assert!(s.leftovers().unwrap().is_empty(), "a detached external is no leak");
	drop(p);
	assert!(s.escalations().is_empty(), "released, not abandoned: no escalation started");
	assert!(live(pid), "released, not killed");
	// SAFETY: plain syscall; the pid is unreaped while the sleep runs.
	assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0);
	until("reaped after its exit", || proc::info(pid).is_none());
}

/// A released external ([`ExtProc::release`]: the shell's end after bash's
/// EXIT trap or zsh's `HUP` handler) dropped while it runs goes on, as a
/// detached one does, but stays a leftover: the tool's sweep of what the
/// shell left still ends it. The control: one not released is ended at its
/// drop.
#[test]
fn a_released_external_runs_on_and_the_leftover_sweep_still_ends_it() {
	let env = EnvView::default();
	let s = spawner(Sessions::Detach, Duration::from_millis(100));
	let a = argv(&["/bin/sleep", "30"]);
	let mut released = s.spawn(spec(&a, &env, NEW)).unwrap();
	let pid = released.pid() as i32;
	released.release();
	drop(released);
	thread::sleep(Duration::from_millis(400));
	assert!(live(pid), "released, not killed after the grace");
	let left = s.leftovers().unwrap();
	assert_eq!(left.iter().map(|l| l.pid as i32).collect::<Vec<_>>(), [pid], "{left:?}");
	assert_eq!(s.kill_leftovers().unwrap(), left);
	until("swept", || proc::info(pid).is_none());
	let kept = s.spawn(spec(&a, &env, NEW)).unwrap();
	let pid = kept.pid() as i32;
	drop(kept);
	until("ended at its drop", || proc::info(pid).is_none());
}

/// The shell tears down while a detached external runs: its `ExtProc` is
/// dropped, but what it writes after that still reaches the engine object,
/// as a pipe would carry it, and its end of file completes the work. With no
/// runtime, the retained output work advances whenever anyone polls it:
/// here a drive loop before it parks (as a `Parker` does).
#[test]
fn output_written_after_the_extproc_is_dropped_still_arrives() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let out = MemFile::default();
	// The script writes once released, after its `ExtProc` is gone.
	let mut hold = Hold::default();
	let a = sh("read x; echo late");
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [hold.stdin(), out.boxed(), StdioSpec::Null];
	sp.lineage = crate::bash::Lineage { label: 0, detached: true, unit: None };
	drop(s.spawn(sp).unwrap());
	hold.release();
	let waker = Waker::from(Arc::new(Unpark(thread::current())));
	let cx = Context::from_waker(&waker);
	let mut key = crate::sys::WaitKey::default();
	while out.captured() != b"late\n" {
		NativeSpawner::poll_orphans(&cx, &mut key);
		thread::park_timeout(Duration::from_millis(50));
	}
}

#[test]
fn abandoned_external_is_killed_after_a_short_grace() {
	abandon_escalates(Duration::from_millis(300));
}

#[test]
fn abandoned_external_is_killed_after_the_default_grace() {
	abandon_escalates(SpawnConfig::DEFAULT_GRACE);
}

#[test]
fn abandon_sends_term_to_the_whole_group_at_once() {
	let env = EnvView::default();
	let s = spawner(Sessions::Share, Duration::from_secs(60));
	let sleep = crate::testkit::child::on_path("sleep");
	let a = sh(&format!("{sleep} 600 & {sleep} 600 & wait"));
	let p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let group = p.pid() as i32;
	until("members up", || live_group(group).len() == 3);
	drop(p);
	until("group terminated", || live_group(group).is_empty());
	// TERM ended the whole group: the escalation's KILL step, due a minute
	// after the drop, had not run when it was gone.
	let all = s.escalations();
	assert!(all.len() == 1 && all[0].running && all[0].fired.is_none(), "{all:?}");
}

#[test]
fn abandoning_a_paused_job_still_terminates_it() {
	let env = EnvView::default();
	let s = spawner(Sessions::Detach, Duration::from_secs(60));
	let sleep = crate::testkit::child::on_path("sleep");
	let a = argv(&[sleep.as_str(), "30"]);
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let pid = p.pid() as i32;
	p.stop().unwrap();
	until("stopped", || proc::info(pid).is_some_and(|i| i.state == ProcState::Stopped));
	drop(p);
	until("terminated", || gone(pid));
}

/// KILLs (and continues) a stray process, then observes its exit before the
/// case ends.
struct KillOnDrop(proc::ProcInfo);

impl Drop for KillOnDrop {
	fn drop(&mut self) {
		let _ = proc::signal_pinned(&self.0, Signal::Kill);
		let _ = proc::signal_pinned(&self.0, Signal::Cont);
		until("stray process exited", || {
			proc::info(self.0.pid)
				.is_none_or(|p| p.start != self.0.start || p.state == ProcState::Zombie)
		});
	}
}

/// A debugger's inferior (lldb's, which outlived a timed-out job stopped
/// and orphaned): a grandchild that moved to a session of its own and
/// stopped itself is outside the external's session, and the cancel's TERM
/// kills its parent and leaves it to init before the KILL. The cancel
/// (TERM, then the drop) must still kill it.
///
/// Needs `/usr/bin/perl` (macOS and Debian-family Linux ship it) for `setsid`.
#[test]
fn cancel_kills_a_stopped_grandchild_in_a_session_of_its_own() {
	let env = EnvView::default();
	let grace = Duration::from_millis(300);
	let s = spawner(Sessions::Detach, grace);
	// It ignores TERM and HUP and sleeps on once continued: only the KILL
	// after the grace ends it, when its parent is long dead.
	let a = sh("/usr/bin/perl -e '$SIG{HUP} = $SIG{TERM} = q(IGNORE); use POSIX (); \
	            POSIX::setsid() > 0 or die; kill(q(STOP), $$); sleep 30' & wait");
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let pid = p.pid() as i32;
	let inferior = KillOnDrop(child_of(pid));
	let ipid = inferior.0.pid;
	until("grandchild stopped in its own session", || {
		proc::info(ipid).is_some_and(|i| i.state == ProcState::Stopped && i.sid == ipid)
	});
	let start = Instant::now();
	p.signal(Signal::Term).unwrap();
	drop(p);
	until("grandchild killed", || {
		proc::info(ipid).is_none_or(|i| i.start != inferior.0.start || i.state == ProcState::Zombie)
	});
	assert!(start.elapsed() >= grace, "it ignores TERM: only the KILL ends it");
}

#[test]
fn a_scripts_term_does_not_escalate() {
	let env = EnvView::default();
	let s = spawner(Sessions::Detach, Duration::from_millis(100));
	// `cat` reads the test's gate to end of file: the script ends with a killed
	// test, where a loop of sleeps that ignores TERM would live on. The `:`
	// keeps `sh` from running `cat` in its own place.
	let gate = crate::testkit::child::Gate::new();
	let a = sh("trap '' TERM; /bin/cat; :");
	let mut sp = spec(&a, &env, NEW);
	let gate_reader = gate.reader();
	sp.stdio[0] = StdioSpec::Inherit(OsHandle(u64::try_from(gate_reader.as_raw_fd()).unwrap()));
	let mut p = s.spawn(sp).unwrap();
	let pid = p.pid() as i32;
	// `cat` is forked after the trap is set: TERM is ignored now.
	until("trap set", || {
		proc::session_members(pid)
			.unwrap()
			.iter()
			.filter(|m| m.state != ProcState::Zombie)
			.count()
			>= 2
	});
	p.signal(Signal::Term).unwrap();
	thread::sleep(Duration::from_millis(500));
	assert!(
		proc::info(pid).is_some_and(|i| i.state != ProcState::Zombie),
		"`kill -TERM` alone never kills"
	);
	p.signal(Signal::Kill).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Signaled(Signal::Kill));
}

#[test]
fn output_is_delivered_before_completion() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let (out, err) = (MemFile::default(), MemFile::default());
	let a = sh("printf hello; printf oops >&2; exit 4");
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, out.boxed(), err.boxed()];
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(4));
	assert_eq!(out.captured(), b"hello", "complete as soon as the command is");
	assert_eq!(err.captured(), b"oops");
}

/// An engine pipe that is full until opened: writes stay `Pending`.
#[derive(Clone, Default)]
struct Gate {
	open:   Arc<Mutex<(bool, Option<Waker>)>>,
	output: Arc<Mutex<Vec<u8>>>,
}

impl File for Gate {
	fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Ok(0))
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		let mut g = self.open.lock();
		if !g.0 {
			g.1 = Some(cx.waker().clone());
			return Poll::Pending;
		}
		self.output.lock().extend_from_slice(buf);
		Poll::Ready(Ok(buf.len()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: io::SeekFrom) -> io::Result<u64> {
		Err(io::ErrorKind::Unsupported.into())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(self.clone()))
	}
}

#[test]
fn exit_is_not_reported_before_the_output_reaches_the_engine() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let gate = Gate::default();
	let a = sh("printf hello");
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, StdioSpec::File(Box::new(gate.clone())), StdioSpec::Null];
	let mut p = s.spawn(sp).unwrap();
	let pid = p.pid() as i32;
	until("child exited", || proc::info(pid).is_some_and(|i| i.state == ProcState::Zombie));
	let waker = Waker::from(Arc::new(Unpark(thread::current())));
	let mut cx = Context::from_waker(&waker);
	// The waiter thread drops its spawner reference once it has recorded the
	// exit (`waiter`); the spawner and `p` hold the other two. From then on
	// only the pump holds the completion back.
	until("the waiter recorded the exit", || Arc::strong_count(&s.shared) == 2);
	assert!(p.poll_wait(&mut cx).is_pending(), "the pump still holds the output");
	let pump = {
		let mut g = gate.open.lock();
		g.0 = true;
		g.1.take().expect("the pump waits on the full pipe")
	};
	pump.wake();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(*gate.output.lock(), b"hello");
}

#[test]
fn input_pump_feeds_stdin_until_end_of_file() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let data: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
	let out = MemFile::default();
	let a = argv(&["/bin/cat"]);
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [MemFile::feed(&data).boxed(), out.boxed(), StdioSpec::Null];
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(out.captured(), data, "every byte crosses both pumps, then EOF");
}

/// An engine sink that is full (`Pending`, waking its writer at once) every
/// other write and takes at most 1000 bytes otherwise.
#[derive(Clone, Default)]
struct Trickle {
	full:   Arc<std::sync::atomic::AtomicBool>,
	output: Arc<Mutex<Vec<u8>>>,
}

impl File for Trickle {
	fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Ok(0))
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		if self
			.full
			.fetch_xor(true, std::sync::atomic::Ordering::SeqCst)
		{
			cx.waker().wake_by_ref();
			return Poll::Pending;
		}
		let n = buf.len().min(1000);
		self.output.lock().extend_from_slice(&buf[..n]);
		Poll::Ready(Ok(n))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: io::SeekFrom) -> io::Result<u64> {
		Err(io::ErrorKind::Unsupported.into())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(self.clone()))
	}
}

/// Megabytes of output through partial writes and a sink that keeps
/// filling up: the output pump holds the child back (its pipe fills) and
/// delivers every byte in order before the exit is reported.
#[test]
fn large_output_crosses_a_slow_engine_sink_intact() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let sink = Trickle::default();
	let a = argv(&["/usr/bin/seq", "1", "200000"]);
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, StdioSpec::File(Box::new(sink.clone())), StdioSpec::Null];
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	let expected = (1..=200_000).fold(String::new(), |mut all, i| {
		use std::fmt::Write as _;
		let _ = writeln!(all, "{i}");
		all
	});
	assert!(*sink.output.lock() == expected.as_bytes(), "output lost, doubled or reordered");
}

/// An engine source that never has bytes (and never wakes anyone); counts
/// its live copies.
#[derive(Clone, Default)]
struct Silent(Arc<()>);

impl File for Silent {
	fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
		Poll::Pending
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: io::SeekFrom) -> io::Result<u64> {
		Err(io::ErrorKind::Unsupported.into())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(self.clone()))
	}
}

/// Input waiting for engine bytes that never come stops with the child:
/// at its exit (the cancel wakes the poller, which drops the input pump
/// and the engine object before reporting the exit), and when the `ExtProc`
/// of a running child is dropped.
#[test]
fn input_waiting_for_engine_bytes_is_dropped_with_the_child() {
	let env = EnvView::default();
	let s = NativeSpawner::new(SpawnConfig {
		grace: Duration::from_millis(300),
		..SpawnConfig::default()
	});
	let silent = Silent::default();
	let a = sh("exit 3");
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::File(Box::new(silent.clone())), StdioSpec::Null, StdioSpec::Null];
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(3));
	assert_eq!(Arc::strong_count(&silent.0), 1, "the exit released the engine object");
	drop(p);

	let a = argv(&["/bin/sleep", "30"]);
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::File(Box::new(silent.clone())), StdioSpec::Null, StdioSpec::Null];
	let mut p = s.spawn(sp).unwrap();
	let waker = Waker::from(Arc::new(Unpark(thread::current())));
	assert!(p.poll_wait(&mut Context::from_waker(&waker)).is_pending());
	assert_eq!(Arc::strong_count(&silent.0), 2, "the input pump waits on the engine object");
	drop(p);
	assert_eq!(Arc::strong_count(&silent.0), 1, "the drop released it at once");
	until("the abandoned child is gone", || s.leftovers().unwrap().is_empty());
}

/// A waker that counts its wakes and unparks the test's thread.
struct Wakes {
	count:  std::sync::atomic::AtomicUsize,
	thread: thread::Thread,
}

impl Wake for Wakes {
	fn wake(self: Arc<Self>) {
		self.wake_by_ref();
	}

	fn wake_by_ref(self: &Arc<Self>) {
		self.count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
		self.thread.unpark();
	}
}

/// A host file without an OS handle that hands the child one line; at its
/// next read it waits until the poller's waker was woken twice, then has
/// nothing. The two wakes are the waiter thread's report of the child's
/// exit: `Tracker::exited` cancels the input pumps, then records the exit,
/// waking the poller each time. So the exit is recorded while the poll of
/// the pumps that read the cancel still runs, in every run: the child
/// cannot exit before it has the line, which comes after that read.
/// Counts its live copies.
#[derive(Clone)]
struct OneLine {
	alive: Arc<()>,
	wakes: Arc<Wakes>,
	sent:  Arc<std::sync::atomic::AtomicBool>,
}

impl OneLine {
	fn new(wakes: &Arc<Wakes>) -> Self {
		Self { alive: Arc::new(()), wakes: Arc::clone(wakes), sent: Arc::default() }
	}
}

impl File for OneLine {
	fn poll_read(&mut self, _cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		use std::sync::atomic::Ordering::SeqCst;
		if !self.sent.swap(true, SeqCst) {
			buf[..3].copy_from_slice(b"go\n");
			return Poll::Ready(Ok(3));
		}
		// Each wake unparks this thread, which polls the pumps: the test's
		// own thread. Only the runner bounds a waiter that never reports.
		while self.wakes.count.load(SeqCst) < 2 {
			thread::park();
		}
		Poll::Pending
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: io::SeekFrom) -> io::Result<u64> {
		Err(io::ErrorKind::Unsupported.into())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(self.clone()))
	}
}

/// `sh -c 'read x; exit 3'` with [`OneLine`] as its stdin, under a waiter
/// thread (`Exits::Thread`), and the waker the input polls count.
fn reads_one_line(s: &NativeSpawner) -> (Box<dyn ExtProc>, OneLine, Arc<Wakes>) {
	let env = EnvView::default();
	let wakes = Arc::new(Wakes { count: 0.into(), thread: thread::current() });
	let input = OneLine::new(&wakes);
	let a = sh("read x; exit 3");
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::File(Box::new(input.clone())), StdioSpec::Null, StdioSpec::Null];
	(s.spawn(sp).unwrap(), input, wakes)
}

/// The waiter can record the exit after `poll_wait` read the input pumps'
/// cancel and before it polls the exit ([`OneLine`] makes it so). The
/// exit is reported only once the input pump is gone, with the engine
/// object it reads.
#[test]
fn an_exit_recorded_during_the_pump_poll_is_reported_without_the_input_pump() {
	let s = NativeSpawner::default();
	let (mut p, input, wakes) = reads_one_line(&s);
	let waker = Waker::from(Arc::clone(&wakes));
	let polled = p.poll_wait(&mut Context::from_waker(&waker));
	assert_eq!(polled, Poll::Ready(ExitStatus::Exited(3)), "one poll sees the exit");
	assert_eq!(
		Arc::strong_count(&input.alive),
		1,
		"the exit was reported while the input pump held the engine object"
	);
}

/// [`an_exit_recorded_during_the_pump_poll_is_reported_without_the_input_pump`]
/// through `poll_event`, job control's poll.
#[test]
fn an_exit_event_recorded_during_the_pump_poll_comes_without_the_input_pump() {
	use crate::bash::ProcEvent;
	let s = NativeSpawner::default();
	let (mut p, input, wakes) = reads_one_line(&s);
	let waker = Waker::from(Arc::clone(&wakes));
	let polled = p.poll_event(&mut Context::from_waker(&waker));
	assert_eq!(
		polled,
		Poll::Ready(ProcEvent::Exited(ExitStatus::Exited(3))),
		"one poll sees the exit"
	);
	assert_eq!(
		Arc::strong_count(&input.alive),
		1,
		"the exit event came while the input pump held the engine object"
	);
}

#[test]
fn external_dies_of_sigpipe_when_the_engine_reader_is_gone() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = argv(&["/usr/bin/yes"]);
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, MemFile::broken().boxed(), StdioSpec::Null];
	let mut p = s.spawn(sp).unwrap();
	// The test harness ignores SIGPIPE; the child gets the default back, so
	// PIPESTATUS shows 141 like bash.
	assert_eq!(wait(&mut p), ExitStatus::Signaled(Signal::Pipe));
}

#[test]
fn ignored_sigpipe_turns_into_a_write_error() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = argv(&["/usr/bin/yes"]);
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, MemFile::broken().boxed(), StdioSpec::Null];
	sp.sigmask_ign = SigSet::EMPTY.with(Signal::Pipe);
	let mut p = s.spawn(sp).unwrap();
	match wait(&mut p) {
		ExitStatus::Exited(code) => assert_ne!(code, 0, "yes reports the EPIPE"),
		other => panic!("SIGPIPE was not ignored: {other:?}"),
	}
}

#[cfg(target_os = "linux")]
#[test]
fn ignored_realtime_max_reaches_the_child() {
	let env = EnvView::default();
	let s = spawner(Sessions::Share, Duration::from_millis(100));
	let a = sh("kill -s 64 $$; exit 7");
	let mut sp = spec(&a, &env, NEW);
	sp.sigmask_ign = SigSet::EMPTY.with(Signal::Rtmax);
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(7));
}

#[test]
fn ignored_signals_reach_the_child_through_the_fork_path() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = sh("kill -USR1 $$; exit 7");
	// Query without the macOS-only `posix_spawn` disposition cache.
	// SAFETY: `sigaction` is plain C data, valid as all zero bytes.
	let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
	// SAFETY: a null new action only queries; `action` is writable.
	assert_eq!(unsafe { libc::sigaction(libc::SIGUSR1, std::ptr::null(), &raw mut action) }, 0);
	assert_ne!(action.sa_sigaction, libc::SIG_IGN);
	let mut sp = spec(&a, &env, NEW);
	sp.sigmask_ign = SigSet::EMPTY.with(Signal::Usr1);
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(7), "USR1 ignored on entry");
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Signaled(Signal::Usr1), "default disposition");
}

#[test]
fn signal_the_host_ignores_after_a_spawn_is_reset_in_later_children() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let a = sh("kill -USR2 $$; exit 7");
	assert_eq!(wait(&mut s.spawn(spec(&a, &env, NEW)).unwrap()), ExitStatus::Signaled(Signal::Usr2));
	// SAFETY: nextest runs each test in its own process; nothing else here
	// uses USR2, and the default comes back below.
	unsafe { libc::signal(libc::SIGUSR2, libc::SIG_IGN) };
	crate::sys::dispositions_changed();
	let status = wait(&mut s.spawn(spec(&a, &env, NEW)).unwrap());
	// SAFETY: as above.
	unsafe { libc::signal(libc::SIGUSR2, libc::SIG_DFL) };
	crate::sys::dispositions_changed();
	assert_eq!(
		status,
		ExitStatus::Signaled(Signal::Usr2),
		"the host's new SIG_IGN leaked into the child"
	);
}

/// glibc's own signals, 32 and 33 (`super::internal`): an external gets
/// them as bash's fork and exec leaves them, on each of its paths.
/// Each test changes them for its whole process, so it runs again in
/// processes of its own ([`glibc_signals::isolated`]).
#[cfg(all(
	target_os = "linux",
	target_env = "gnu",
	any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod glibc_signals {
	use std::{
		ffi::CStr,
		io,
		os::unix::process::CommandExt as _,
		path::PathBuf,
		ptr,
		sync::{
			Arc,
			atomic::{AtomicBool, Ordering},
		},
	};

	use omp_vfs::{ChangeSink, Fs};

	use super::{
		super::{
			internal::{self, IGNORED_AT_LOAD, READ, SIGNALS},
			seccomp,
		},
		GLIBC_SIGNALS, NEW, change_mask, sh, spec, thread_mask, wait,
	};
	use crate::{
		bash::{ChildRedirs, EnvView, ExitStatus},
		sys::spawn::{NativeSpawner, SpawnChanges},
	};

	/// Set in the processes [`isolated`] starts.
	const CHILD: &str = "PI_SHELL_GLIBC_SIGNALS_CHILD";

	/// Run test `name` of this module again, alone, in a process of its own
	/// that starts with both signals' handler `entry`: once as the host
	/// starts processes, and once under a seccomp filter that answers
	/// `clone3` with `ENOSYS` ([`refuse_clone3`]), where glibc's
	/// `posix_spawn` child would set both to `SIG_IGN`: no path may start an
	/// external that way. True in those processes: the caller runs its body
	/// there.
	fn isolated(name: &str, entry: libc::sighandler_t) -> bool {
		if let Some(how) = std::env::var_os(CHILD) {
			assert!(how != "refused" || clone3_refused(), "clone3 is not refused");
			if !seccomp::supported() {
				eprintln!(
					"seccomp tracking unavailable: the additional tracked row is skipped; the \
					 changed-umask vfork row still runs"
				);
			}
			return true;
		}
		let entry = internal::with_handler(entry);
		for refused in [false, true] {
			let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
			cmd.arg("--exact")
				.arg(format!("sys::spawn::unix::tests::glibc_signals::{name}"))
				.env(CHILD, if refused { "refused" } else { "host" });
			// SAFETY: this runs after fork, before exec, and makes only
			// system calls on data prepared before the fork.
			unsafe {
				cmd.pre_exec(move || {
					for sig in SIGNALS {
						internal::action(sig, Some(&entry))?;
					}
					if refused {
						refuse_clone3()?;
					}
					Ok(())
				});
			}
			let output = cmd.output().unwrap();
			let out = String::from_utf8_lossy(&output.stdout);
			let err = String::from_utf8_lossy(&output.stderr);
			assert!(output.status.success(), "clone3 refused: {refused}\n{out}{err}");
			assert!(out.contains("1 passed"), "the process ran no test: {out}");
		}
		false
	}

	/// Install a seccomp filter that answers `clone3` with `ENOSYS` and
	/// lets every other call through. Async-signal-safe.
	fn refuse_clone3() -> io::Result<()> {
		#[cfg(target_arch = "x86_64")]
		const ARCH: u32 = 0xc000_003e; // AUDIT_ARCH_X86_64
		#[cfg(target_arch = "aarch64")]
		const ARCH: u32 = 0xc000_00b7; // AUDIT_ARCH_AARCH64
		const CLONE3: u32 = 435;
		// Classic BPF (linux/filter.h): load a word of `seccomp_data`, jump
		// when equal, return; and the seccomp actions.
		const LOAD: u16 = 0x20;
		const JEQ: u16 = 0x15;
		const RET: u16 = 0x06;
		const ALLOW: u32 = 0x7fff_0000;
		const ERRNO: u32 = 0x0005_0000;
		let op = |code, jt, jf, k| libc::sock_filter { code, jt, jf, k };
		let mut filter = [
			op(LOAD, 0, 0, 4), // the architecture
			op(JEQ, 1, 0, ARCH),
			op(RET, 0, 0, ALLOW),
			op(LOAD, 0, 0, 0), // the call's number
			op(JEQ, 0, 1, CLONE3),
			op(RET, 0, 0, ERRNO | libc::ENOSYS as u32),
			op(RET, 0, 0, ALLOW),
		];
		let prog = libc::sock_fprog { len: filter.len() as u16, filter: filter.as_mut_ptr() };
		// SAFETY: plain prctl calls; `prog` points at `filter`, which the
		// kernel copies during the call.
		let rc = unsafe {
			if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0 {
				libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &raw const prog)
			} else {
				-1
			}
		};
		if rc == 0 {
			Ok(())
		} else {
			Err(io::Error::last_os_error())
		}
	}

	/// Whether this process's `clone3` is refused with `ENOSYS` (a seccomp
	/// filter, or a kernel without the call).
	fn clone3_refused() -> bool {
		// SAFETY: with no arguments and size 0 the kernel refuses the call
		// (EINVAL) before it creates anything; a seccomp filter or a kernel
		// without the call answers ENOSYS.
		unsafe {
			libc::syscall(libc::SYS_clone3, ptr::null::<libc::c_void>(), 0usize) == -1
				&& io::Error::last_os_error().raw_os_error() == Some(libc::ENOSYS)
		}
	}

	/// Whether the running glibc is at least `major.minor` (`false` when its
	/// version string does not parse).
	fn glibc_at_least(major: u32, minor: u32) -> bool {
		// SAFETY: glibc returns a static NUL-terminated string.
		let version = unsafe { CStr::from_ptr(libc::gnu_get_libc_version()) };
		let mut parts = version.to_bytes().split(|&b| b == b'.').map(|p| {
			std::str::from_utf8(p)
				.ok()
				.and_then(|p| p.parse::<u32>().ok())
		});
		match (parts.next().flatten(), parts.next().flatten()) {
			(Some(have_major), Some(have_minor)) => (have_major, have_minor) >= (major, minor),
			_ => false,
		}
	}

	/// Set both signals' handler to `handler` in this process (with the
	/// system call: glibc refuses).
	fn set_actions(handler: libc::sighandler_t) {
		for sig in SIGNALS {
			internal::action(sig, Some(&internal::with_handler(handler))).unwrap();
		}
		crate::sys::dispositions_changed();
	}

	/// The ways an external starts, each forced but the first.
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	enum Path {
		/// The spec as given: the vfork child.
		Given,
		/// A umask the process does not have, which the vfork child sets too.
		Umask,
		/// As [`Self::Umask`], tracked: the vfork child installs the filter
		/// too. A reported marker write proves that the spawn was tracked.
		Tracked,
		/// The bare fork: redirections left to the process.
		BareFork,
	}

	const PATHS: [Path; 4] = [Path::Given, Path::Umask, Path::Tracked, Path::BareFork];

	/// The tracked program's marker creation, reported only if its filter ran.
	struct MarkerWrite {
		path:     PathBuf,
		reported: AtomicBool,
	}

	impl ChangeSink for MarkerWrite {
		fn wants(&self, path: &std::path::Path) -> bool {
			path == self.path
		}

		fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
			assert_eq!(path, self.path);
			assert_eq!(before, None);
			assert_eq!(after.as_deref(), Some(b"tracked\n".as_slice()));
			self.reported.store(true, Ordering::Relaxed);
		}
	}

	/// `sh -c "kill -s SIG $$; exit 7"` started by `path`: its status.
	fn kill_self(s: &NativeSpawner, path: Path, sig: i32) -> ExitStatus {
		kill_self_after(s, path, sig, || {})
	}

	/// [`kill_self`], running `before` between the making of the spec and
	/// the spawn.
	fn kill_self_after(
		s: &NativeSpawner,
		path: Path,
		sig: i32,
		before: impl FnOnce(),
	) -> ExitStatus {
		let env = EnvView::default();
		let tracked = (path == Path::Tracked).then(|| {
			let dir = tempfile::tempdir().unwrap();
			let log = Arc::new(MarkerWrite {
				path:     dir.path().canonicalize().unwrap().join("marker"),
				reported: AtomicBool::new(false),
			});
			let collector = Fs::native()
				.with_change_sink(log.clone())
				.change_collector()
				.unwrap();
			(dir, log, collector)
		});
		let mut a = sh(&format!(
			"{}kill -s {sig} $$; exit 7",
			if tracked.is_some() {
				"echo tracked > \"$0\"; "
			} else {
				""
			}
		));
		if let Some((_, log, _)) = &tracked {
			a.push(log.path.as_os_str().as_encoded_bytes().into());
		}
		let mut sp = spec(&a, &env, NEW);
		match path {
			Path::Given => {},
			Path::Umask | Path::Tracked => sp.umask = if sp.umask == 0o077 { 0o022 } else { 0o077 },
			Path::BareFork => {
				sp.redirs = Some(ChildRedirs { list: Vec::new(), exec_diag: "test: sh: ".into() });
			},
		}
		before();
		let mut child = match &tracked {
			Some((_, _, collector)) => {
				s.spawn_tracked(sp, Some(SpawnChanges::Shared(collector.clone())))
			},
			None => s.spawn(sp),
		}
		.unwrap();
		let status = wait(&mut child);
		if let Some((_, log, collector)) = &tracked {
			collector.flush();
			assert!(
				log.reported.load(Ordering::Relaxed),
				"the tracked program's marker was not reported: it ran untracked"
			);
		}
		status
	}

	/// Each path and signal with `status(path, signal)`. Only the additional
	/// tracked spawn needs seccomp support; every original row always runs.
	fn rows(mut status: impl FnMut(Path, i32) -> ExitStatus) -> Vec<(Path, i32, ExitStatus)> {
		PATHS
			.into_iter()
			.filter(|&path| path != Path::Tracked || seccomp::supported())
			.flat_map(|path| SIGNALS.map(|sig| (path, sig)))
			.map(|(path, sig)| (path, sig, status(path, sig)))
			.collect()
	}

	/// A glibc `posix_spawn` child that does not use `clone3` (glibc before
	/// 2.38, or `clone3` refused) set both signals to `SIG_IGN` before the
	/// exec, so `sh` outlived `kill -s 33 $$`. Each path leaves them at
	/// their default when this process does not ignore them.
	#[test]
	fn a_child_gets_glibc_signals_at_their_default() {
		if !isolated("a_child_gets_glibc_signals_at_their_default", libc::SIG_DFL) {
			return;
		}
		let s = NativeSpawner::default();
		let got = rows(|path, sig| kill_self(&s, path, sig));
		assert_eq!(got, rows(|_, sig| ExitStatus::SignaledRaw(sig)));
	}

	/// Ones this process ignores stay ignored, as bash passes on a signal
	/// ignored on entry.
	#[test]
	fn glibc_signals_the_process_ignores_stay_ignored() {
		if !isolated("glibc_signals_the_process_ignores_stay_ignored", libc::SIG_DFL) {
			return;
		}
		set_actions(libc::SIG_IGN);
		let s = NativeSpawner::default();
		let got = rows(|path, sig| kill_self(&s, path, sig));
		assert_eq!(got, rows(|_, _| ExitStatus::Exited(7)));
	}

	/// Entered with both signals ignored, as glibc's `posix_spawn` hands
	/// them on where it does not use `clone3`. On glibc 2.34 or later the
	/// reading at load sees them ignored, and every child still gets them
	/// ignored after glibc gave `SIGSETXID` a handler of its own at this
	/// process's first thread. On glibc 2.33 and older, libpthread's preinit
	/// installs both handlers before the reading, so it sees nothing and the
	/// children get both at the default (the stated limit).
	#[test]
	fn glibc_signals_ignored_when_the_process_started_stay_ignored() {
		if !isolated("glibc_signals_ignored_when_the_process_started_stay_ignored", libc::SIG_IGN) {
			return;
		}
		let seen = glibc_at_least(2, 34);
		let at_load = if seen { READ | 0b11 } else { READ };
		assert_eq!(IGNORED_AT_LOAD.load(Ordering::Relaxed), at_load, "the reading at load");
		std::thread::spawn(|| {}).join().unwrap();
		let s = NativeSpawner::default();
		let got = rows(|path, sig| kill_self(&s, path, sig));
		let want = if seen {
			rows(|_, _| ExitStatus::Exited(7))
		} else {
			rows(|_, sig| ExitStatus::SignaledRaw(sig))
		};
		assert_eq!(got, want);
	}

	/// One with a handler stays ignored in a child when the process ignored
	/// it at load (each path sets it, where glibc's `posix_spawn` would reset
	/// it), and goes to its default when the process did not.
	#[test]
	fn a_glibc_signal_under_a_handler_stays_ignored_only_if_ignored_at_load() {
		/// Stands in for glibc's handler.
		extern "C" fn stand_in(_: libc::c_int) {}
		if !isolated(
			"a_glibc_signal_under_a_handler_stays_ignored_only_if_ignored_at_load",
			libc::SIG_DFL,
		) {
			return;
		}
		let stand_in: extern "C" fn(libc::c_int) = stand_in;
		set_actions(stand_in as libc::sighandler_t);
		let s = NativeSpawner::default();
		let run = |ignored_at_load: bool| {
			IGNORED_AT_LOAD.store(if ignored_at_load { READ | 0b11 } else { READ }, Ordering::Relaxed);
			crate::sys::dispositions_changed();
			rows(|path, sig| kill_self(&s, path, sig))
		};
		assert_eq!(run(true), rows(|_, _| ExitStatus::Exited(7)), "ignored at load");
		assert_eq!(run(false), rows(|_, sig| ExitStatus::SignaledRaw(sig)), "not ignored at load");
	}

	/// The bits set are the ones glibc's own `sigismember` reads as 32 and
	/// 33, and no other: glibc's `sigset_t` starts with the kernel's set,
	/// which the vfork child reads.
	#[test]
	fn glibc_signal_bits_are_the_ones_glibc_reads() {
		// glibc's `sigset_t` is `unsigned long[1024 / 64]`: signal n is bit
		// (n - 1) % 64 of word (n - 1) / 64.
		const _: () = assert!(
			size_of::<libc::sigset_t>() == 16 * size_of::<u64>()
				&& align_of::<libc::sigset_t>() == align_of::<u64>()
		);
		if !isolated("glibc_signal_bits_are_the_ones_glibc_reads", libc::SIG_DFL) {
			return;
		}
		set_actions(libc::SIG_IGN);
		// SAFETY: sigset_t is plain data, initialized by sigemptyset.
		let mut set: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: `set` is a valid, writable sigset_t.
		unsafe { libc::sigemptyset(&raw mut set) };
		// SAFETY: the set's first word (layout asserted above).
		unsafe { *ptr::from_mut(&mut set).cast::<u64>() = internal::ignored_bits() };
		let members: Vec<i32> = (1..65)
			// SAFETY: `set` is initialized.
			.filter(|&n| unsafe { libc::sigismember(&raw const set, n) } == 1)
			.collect();
		assert_eq!(members, SIGNALS);
	}

	/// Blocked by the spawning thread (with the system call: glibc's
	/// `sigprocmask` cannot block them), both signals start unblocked in an
	/// external on each path, as bash's fork and exec leaves them: `sh` dies
	/// of the one it sends itself, where a blocked one would stay pending
	/// and `sh` would exit 7.
	#[test]
	fn a_child_of_a_thread_that_blocks_glibc_signals_starts_with_them_unblocked() {
		if !isolated(
			"a_child_of_a_thread_that_blocks_glibc_signals_starts_with_them_unblocked",
			libc::SIG_DFL,
		) {
			return;
		}
		let got = std::thread::spawn(|| {
			change_mask(libc::SIG_BLOCK, GLIBC_SIGNALS);
			let s = NativeSpawner::default();
			rows(|path, sig| {
				kill_self_after(&s, path, sig, || {
					// Right before each spawn, after `spec`: the block is
					// the thread's still, as the umask reading and each
					// spawn before put its mask back exactly
					// (`crate::sys::restore_mask`).
					assert_eq!(thread_mask() & GLIBC_SIGNALS, GLIBC_SIGNALS, "the thread blocks both");
				})
			})
		})
		.join()
		.unwrap();
		assert_eq!(
			got,
			rows(|_, sig| ExitStatus::SignaledRaw(sig)),
			"the thread blocked {GLIBC_SIGNALS:#x}"
		);
	}
}

/// Failure mode: a forked child's terminal handover (`attach_tty`, in the
/// `pre_exec` of the fork path) whose restore of its mask fails ends the
/// child with `abort`: the program's redirected standard error gets the
/// message, and `Command::spawn` reports a started child (killed by
/// `SIGABRT`) instead of the error. The restore must fail the spawn.
#[cfg(target_os = "linux")]
#[test]
fn a_failed_restore_in_a_forked_childs_terminal_handover_fails_its_spawn() {
	use std::os::unix::process::CommandExt as _;

	let null = std::fs::File::open("/dev/null").unwrap();
	let tty = null.as_raw_fd();
	crate::sys::fail_restores(libc::ENOTRECOVERABLE, true);
	let mut cmd = std::process::Command::new("/bin/true");
	// SAFETY: attach_tty is async-signal-safe, as `pre_exec` requires.
	unsafe {
		cmd.pre_exec(move || super::attach_tty(tty, libc::getpgrp()));
	}
	let spawned = cmd.spawn();
	crate::sys::fail_restores(0, false);
	match spawned {
		Err(err) => assert_eq!(err.raw_os_error(), Some(libc::ENOTRECOVERABLE), "{err}"),
		Ok(mut child) => panic!("the spawn reported a child, which ended {:?}", child.wait()),
	}
}

/// The descriptor [`on_abort`] writes to.
#[cfg(target_os = "linux")]
static ABORT_MARK: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

/// A host's `SIGABRT` handler (a crash reporter's): it writes `H` to
/// [`ABORT_MARK`].
#[cfg(target_os = "linux")]
extern "C" fn on_abort(_: libc::c_int) {
	let fd = ABORT_MARK.load(std::sync::atomic::Ordering::SeqCst);
	// SAFETY: write is async-signal-safe and reads one static byte.
	unsafe { libc::write(fd, b"H".as_ptr().cast(), 1) };
}

/// Failure mode: the child of the fork with redirections hands a foreground
/// job's terminal over with the restore of a mask it does not need (every
/// signal is blocked across the fork already), and where a restore fails it
/// calls `abort` before its dispositions are the program's: the host's
/// `SIGABRT` handler then runs in a fork of the host, and the job ends by
/// `SIGABRT`. The child hands the terminal over with no restore, and the
/// one restore it needs, the unblock before the exec, fails the start as
/// its other steps do (status 126), with no `abort`.
#[cfg(target_os = "linux")]
#[test]
fn a_forked_child_hands_its_terminal_over_without_a_restore() {
	if !alone("a_forked_child_hands_its_terminal_over_without_a_restore") {
		return;
	}
	let mut fds = [0; 2];
	// SAFETY: `fds` is valid for two descriptors.
	assert_eq!(unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_NONBLOCK | libc::O_CLOEXEC) }, 0);
	ABORT_MARK.store(fds[1], std::sync::atomic::Ordering::SeqCst);
	// SAFETY: `action` is plain data, filled before use; the handler is
	// async-signal-safe.
	unsafe {
		let mut action: libc::sigaction = std::mem::zeroed();
		action.sa_sigaction = on_abort as extern "C" fn(libc::c_int) as libc::sighandler_t;
		libc::sigemptyset(&raw mut action.sa_mask);
		assert_eq!(libc::sigaction(libc::SIGABRT, &raw const action, std::ptr::null_mut()), 0);
	}
	let null = std::fs::File::open("/dev/null").unwrap();
	let terminal = Some(OsHandle(null.as_raw_fd() as u64));
	let a = sh(":");
	let env = EnvView::default();
	let mut sp = spec(&a, &env, PgroupSpec::Job { join: None, terminal });
	sp.redirs = Some(ChildRedirs {
		list:      vec![ChildRedir::Close { fd: 9 }],
		exec_diag: BString::from("test: /bin/sh: "),
	});
	crate::sys::fail_restores(libc::ENOTRECOVERABLE, true);
	let s = spawner(Sessions::Share, Duration::from_millis(100));
	let status = s.spawn(sp).map(|mut p| wait(&mut p));
	crate::sys::fail_restores(0, false);
	let mut mark = [0u8; 8];
	// SAFETY: `mark` is valid for its length; the read end does not block.
	let marked = unsafe { libc::read(fds[0], mark.as_mut_ptr().cast(), mark.len()) };
	assert_eq!(
		(status.map_err(|e| e.to_string()), marked),
		(Ok(ExitStatus::Exited(126)), -1),
		"the job's end, and the bytes the host's SIGABRT handler wrote"
	);
}

/// Failure mode: a terminal handover outside a spawn
/// (`crate::sys::tty::set_foreground`, which blocks `SIGTTOU` alone) whose
/// restore of the thread's mask fails ends the whole process, the host of
/// an embedded shell too. It must return the error instead.
#[cfg(target_os = "linux")]
#[test]
fn a_failed_restore_after_a_terminal_handover_is_its_error() {
	if !alone("a_failed_restore_after_a_terminal_handover_is_its_error") {
		return;
	}
	let null = std::fs::File::open("/dev/null").unwrap();
	crate::sys::fail_restores(libc::ENOTRECOVERABLE, false);
	// SAFETY: getpgrp only reads this process's group.
	let handed = crate::sys::tty::set_foreground(null.as_raw_fd(), unsafe { libc::getpgrp() });
	crate::sys::fail_restores(0, false);
	assert_eq!(handed.map_err(|e| e.raw_os_error()), Err(Some(libc::ENOTRECOVERABLE)));
}

/// A new session for this process, run [`alone`], with a new
/// pseudo-terminal as its controlling terminal, whose foreground group is
/// this process's: the master and the slave, and this process's group.
/// The process ignores the hangup the close of the terminal sends its
/// session's leader at the end.
#[cfg(unix)]
fn controlling_pty() -> (std::os::fd::OwnedFd, std::os::fd::OwnedFd, libc::pid_t) {
	use std::os::fd::{FromRawFd as _, OwnedFd};

	let (mut master, mut slave) = (-1, -1);
	// SAFETY: openpty fills two new descriptors; the null pointers ask for
	// no name and the default modes and size.
	let opened = unsafe {
		libc::openpty(
			&raw mut master,
			&raw mut slave,
			std::ptr::null_mut(),
			std::ptr::null_mut(),
			std::ptr::null_mut(),
		)
	};
	assert_eq!(opened, 0, "openpty: {}", io::Error::last_os_error());
	// SAFETY: openpty returned both descriptors; nothing else owns them.
	let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
	let tty = slave.as_raw_fd();
	// SAFETY: this process runs alone and leads no group (its parent's
	// spawn placed it in the parent's group), so it may start a session,
	// which has no controlling terminal until the ioctl gives it `tty`.
	unsafe {
		libc::signal(libc::SIGHUP, libc::SIG_IGN);
		assert!(libc::setsid() > 0, "setsid: {}", io::Error::last_os_error());
		assert_eq!(
			libc::ioctl(tty, libc::TIOCSCTTY as _, 0),
			0,
			"TIOCSCTTY: {}",
			io::Error::last_os_error()
		);
	}
	// SAFETY: getpgrp and tcgetpgrp only read.
	let (ours, foreground) = unsafe { (libc::getpgrp(), libc::tcgetpgrp(tty)) };
	assert_eq!(foreground, ours, "the session's terminal is ours to begin with");
	(master, slave, ours)
}

/// The foreground group of terminal `tty`.
#[cfg(unix)]
fn foreground(tty: std::os::fd::RawFd) -> libc::pid_t {
	// SAFETY: tcgetpgrp only reads.
	unsafe { libc::tcgetpgrp(tty) }
}

/// That this process has no child left.
#[cfg(unix)]
fn no_child_left() {
	// SAFETY: plain syscall; `WNOHANG` does not wait.
	let left = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
	assert_eq!(left, -1, "the failed spawn left a child (pid {left})");
}

/// Failure mode: a foreground job's child takes its terminal, then a later
/// step of its start fails (here its `chdir`). The spawn reports the error,
/// the shell never registers the job, and the terminal stays with the dead
/// child's group: the shell's next read of it gets `EIO`. The spawn must
/// give the terminal back to the group that had it. Read with a
/// controlling pseudo-terminal: `/dev/null` has no foreground group to
/// lose.
#[cfg(target_os = "linux")]
#[test]
fn a_spawn_that_fails_after_its_terminal_handover_gives_the_terminal_back() {
	if !alone("a_spawn_that_fails_after_its_terminal_handover_gives_the_terminal_back") {
		return;
	}
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let a = sh(":");
	let env = EnvView::default();
	let terminal = Some(OsHandle(tty as u64));
	let mut sp = spec(&a, &env, PgroupSpec::Job { join: None, terminal });
	sp.cwd = b"/a-directory-this-test-never-made".as_bstr();
	let s = spawner(Sessions::Share, Duration::from_millis(100));
	let spawned = s.spawn(sp).map(drop).map_err(|e| e.raw_os_error());
	assert_eq!(
		(spawned, foreground(tty)),
		(Err(Some(libc::ENOENT)), ours),
		"the spawn's error, and the terminal's foreground group (ours: {ours})"
	);
	no_child_left();
}

/// Failure mode: a foreground job's child takes its terminal, then its
/// exec fails with `ETXTBSY` (a process holds the program open for
/// writing): the spawn is kept for another try, and the terminal stays with
/// the dead child's group meanwhile; a try after that one would read that
/// group as the one to give it back to. The busy try must give it back.
/// Each exec try reports the program busy (`FAKE_BUSY_EXEC`). The test
/// injects ETXTBSY after child setup, so it does not depend on the kernel
/// rejecting an executable held open for writing.
#[cfg(target_os = "linux")]
#[test]
fn a_busy_spawn_gives_the_terminal_back_while_it_waits() {
	use std::sync::atomic::Ordering;

	if !alone("a_busy_spawn_gives_the_terminal_back_while_it_waits") {
		return;
	}
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let a = sh(":");
	let env = EnvView::default();
	let terminal = Some(OsHandle(tty as u64));
	let sp = spec(&a, &env, PgroupSpec::Job { join: None, terminal });
	let s = spawner(Sessions::Share, Duration::from_millis(100));
	super::vfork::FAKE_BUSY_EXEC.store(true, Ordering::Relaxed);
	let spawned = s.spawn(sp).map(drop).map_err(|e| e.raw_os_error());
	super::vfork::FAKE_BUSY_EXEC.store(false, Ordering::Relaxed);
	assert_eq!(
		(spawned, foreground(tty)),
		(Err(Some(libc::ETXTBSY)), ours),
		"the spawn's error, and the terminal's foreground group (ours: {ours})"
	);
	no_child_left();
}

/// Failure mode: a job that took the terminal after a spawn read its
/// foreground group loses it to that spawn's failure, when the spawn's own
/// child never had the terminal, or no longer has it: the give-back takes
/// it from whatever group has it now. Only a terminal the failed attempt's
/// group still has goes back: here the group of a failed attempt whose
/// processes are gone does not give the job's terminal away. (No caller
/// passes a live job's group: a child records only a group it leads.)
#[cfg(target_os = "linux")]
#[test]
fn a_failed_spawn_leaves_the_terminal_to_a_job_that_took_it_since() {
	if !alone("a_failed_spawn_leaves_the_terminal_to_a_job_that_took_it_since") {
		return;
	}
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let handover = super::Handover::of(Some(tty)).expect("the terminal's group");
	// A live job takes the terminal: its spawn hands it over.
	let a = sh("sleep 30");
	let env = EnvView::default();
	let terminal = Some(OsHandle(tty as u64));
	let s = spawner(Sessions::Share, Duration::from_millis(100));
	let mut job = s
		.spawn(spec(&a, &env, PgroupSpec::Job { join: None, terminal }))
		.expect("the job");
	let live = foreground(tty);
	assert_ne!(live, ours, "the job took the terminal");
	// The group of a failed attempt whose processes are gone.
	let mut gone = std::process::Command::new("/bin/true");
	std::os::unix::process::CommandExt::process_group(&mut gone, 0);
	let mut gone = gone.spawn().expect("a short-lived group");
	let gone_group = gone.id() as libc::pid_t;
	let _ = gone.wait();
	handover.give_back(gone_group);
	let after = foreground(tty);
	// SAFETY: plain syscalls on the test's own job and terminal.
	unsafe {
		libc::kill(-live, libc::SIGKILL);
	}
	let _ = wait(&mut job);
	assert_eq!(
		after, live,
		"the terminal's foreground group after the give-back: the job's {live}, ours {ours}"
	);
}

/// Failure mode: on the fork path (off Linux) the child takes the terminal
/// in its `pre_exec`, then a later step fails (the restore of its mask
/// right after the handover, a `dup2`, `setsid`, a limit, the exec):
/// `Command::spawn` reports the error and the terminal stays with the dead
/// child's group. The child must give it back before it reports. Run with
/// std's `Command`, as the fork path is, on a controlling pseudo-terminal.
#[cfg(target_os = "linux")]
#[test]
fn a_pre_exec_that_fails_after_its_terminal_handover_gives_the_terminal_back() {
	use std::os::unix::process::CommandExt as _;

	if !alone("a_pre_exec_that_fails_after_its_terminal_handover_gives_the_terminal_back") {
		return;
	}
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let mut seen = Vec::new();
	for (case, failing_restore) in [("a later step", false), ("the handover's restore", true)] {
		let mut cmd = std::process::Command::new("/bin/true");
		cmd.process_group(0);
		if failing_restore {
			crate::sys::fail_restores(libc::ENOTRECOVERABLE, true);
		}
		// SAFETY: hand_over_in_child is async-signal-safe with a `rest` that
		// is, as `pre_exec` requires.
		unsafe {
			cmd.pre_exec(move || {
				super::hand_over_in_child(tty, tty + 1, Some(ours), || {
					Err(io::Error::from_raw_os_error(libc::EIO))
				})
			});
		}
		let spawned = cmd.spawn().map(drop).map_err(|e| e.raw_os_error());
		crate::sys::fail_restores(0, false);
		seen.push((case, spawned, foreground(tty)));
		if foreground(tty) != ours {
			let _ = crate::sys::tty::set_foreground(tty, ours);
		}
	}
	assert_eq!(
		seen,
		vec![
			("a later step", Err(Some(libc::EIO)), ours),
			("the handover's restore", Err(Some(libc::ENOTRECOVERABLE)), ours)
		],
		"each case's error, and the terminal's foreground group after it (ours: {ours})"
	);
}

/// Failure mode: on the fork path (off Linux) the child cannot make its
/// close-on-exec copy of the terminal (`F_DUPFD_CLOEXEC` fails: here the
/// floor is above the descriptor limit, `EINVAL`), and its give-back uses
/// the failed copy (`-1`): the terminal stays with the dead child's group.
/// The child falls back to the terminal's own descriptor.
#[cfg(target_os = "linux")]
#[test]
fn a_pre_exec_that_cannot_copy_the_terminal_still_gives_it_back() {
	use std::os::unix::process::CommandExt as _;

	if !alone("a_pre_exec_that_cannot_copy_the_terminal_still_gives_it_back") {
		return;
	}
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let mut cmd = std::process::Command::new("/bin/true");
	cmd.process_group(0);
	// SAFETY: hand_over_in_child is async-signal-safe with a `rest` that
	// is, as `pre_exec` requires.
	unsafe {
		cmd.pre_exec(move || {
			super::hand_over_in_child(tty, libc::c_int::MAX, Some(ours), || {
				Err(io::Error::from_raw_os_error(libc::EIO))
			})
		});
	}
	let spawned = cmd.spawn().map(drop).map_err(|e| e.raw_os_error());
	let after = foreground(tty);
	if after != ours {
		let _ = crate::sys::tty::set_foreground(tty, ours);
	}
	assert_eq!(
		(spawned, after),
		(Err(Some(libc::EIO)), ours),
		"the spawn's error, and the terminal's foreground group (ours: {ours})"
	);
}

/// Failure mode: on the fork path (off Linux) a redirection of the job
/// (`/nonexistent 10>/dev/null`) replaces, in the child, the descriptor of
/// the terminal it took, before a later step fails: the child's give-back
/// asks the redirected file, not the terminal, and the terminal stays with
/// the dead child's group. The child must give it back through a copy no
/// redirection replaces.
#[cfg(target_os = "linux")]
#[test]
fn a_pre_exec_whose_redirection_replaced_the_terminal_still_gives_it_back() {
	use std::os::unix::process::CommandExt as _;

	if !alone("a_pre_exec_whose_redirection_replaced_the_terminal_still_gives_it_back") {
		return;
	}
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let null = std::fs::File::open("/dev/null").unwrap();
	let null = null.as_raw_fd();
	let mut cmd = std::process::Command::new("/bin/true");
	cmd.process_group(0);
	// SAFETY: hand_over_in_child and dup2 are async-signal-safe, as
	// `pre_exec` requires.
	unsafe {
		cmd.pre_exec(move || {
			super::hand_over_in_child(tty, tty + 1, Some(ours), || {
				libc::dup2(null, tty);
				Err(io::Error::from_raw_os_error(libc::ENOENT))
			})
		});
	}
	let spawned = cmd.spawn().map(drop).map_err(|e| e.raw_os_error());
	let after = foreground(tty);
	if after != ours {
		let _ = crate::sys::tty::set_foreground(tty, ours);
	}
	assert_eq!(
		(spawned, after),
		(Err(Some(libc::ENOENT)), ours),
		"the spawn's error, and the terminal's foreground group (ours: {ours})"
	);
}

/// Failure mode: a later member of a pipeline joins the live job's group
/// (`PgroupSpec::Job { join: Some(..) }`) after the shell read the
/// terminal's group as its own (it had the terminal back for a moment), and
/// its start fails after its handover (here its `chdir`): the give-back
/// takes the terminal from the live job and gives it to the shell. Only a
/// group the failed child made itself is given back. The Linux counterpart
/// of [`a_pre_exec_that_joined_a_live_job_leaves_it_the_terminal`].
#[cfg(target_os = "linux")]
#[test]
fn a_spawn_that_joined_a_live_job_leaves_it_the_terminal() {
	if !alone("a_spawn_that_joined_a_live_job_leaves_it_the_terminal") {
		return;
	}
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let a = sh("sleep 30");
	let env = EnvView::default();
	let terminal = Some(OsHandle(tty as u64));
	let s = spawner(Sessions::Share, Duration::from_millis(100));
	let mut job = s
		.spawn(spec(&a, &env, PgroupSpec::Job { join: None, terminal }))
		.expect("the job");
	let live = foreground(tty);
	assert_ne!(live, ours, "the job took the terminal");
	// The shell has the terminal back when the next member starts.
	crate::sys::tty::set_foreground(tty, ours).expect("the terminal back");
	let b = sh(":");
	let join = Some(u32::try_from(live).expect("a group id"));
	let mut sp = spec(&b, &env, PgroupSpec::Job { join, terminal });
	sp.cwd = b"/a-directory-this-test-never-made".as_bstr();
	let spawned = s.spawn(sp).map(drop).map_err(|e| e.raw_os_error());
	let after = foreground(tty);
	// SAFETY: plain syscall on the test's own job.
	unsafe { libc::kill(-live, libc::SIGKILL) };
	let _ = wait(&mut job);
	assert_eq!(
		(spawned, after),
		(Err(Some(libc::ENOENT)), live),
		"the spawn's error, and the terminal's foreground group: the job's {live}, ours {ours}"
	);
}

/// Failure mode: on the fork path (off Linux) a child that joins a live
/// job's group (a later member of a pipeline) fails after it read the
/// terminal's group as the shell's (the job took the terminal since): its
/// give-back takes the terminal from the live job. A child gives back only
/// a group it made itself.
#[cfg(target_os = "linux")]
#[test]
fn a_pre_exec_that_joined_a_live_job_leaves_it_the_terminal() {
	use std::os::unix::process::CommandExt as _;

	if !alone("a_pre_exec_that_joined_a_live_job_leaves_it_the_terminal") {
		return;
	}
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let a = sh("sleep 30");
	let env = EnvView::default();
	let terminal = Some(OsHandle(tty as u64));
	let s = spawner(Sessions::Share, Duration::from_millis(100));
	let mut job = s
		.spawn(spec(&a, &env, PgroupSpec::Job { join: None, terminal }))
		.expect("the job");
	let live = foreground(tty);
	assert_ne!(live, ours, "the job took the terminal");
	let mut cmd = std::process::Command::new("/bin/true");
	cmd.process_group(live);
	// SAFETY: hand_over_in_child is async-signal-safe with a `rest` that
	// is, as `pre_exec` requires.
	unsafe {
		cmd.pre_exec(move || {
			super::hand_over_in_child(tty, tty + 1, Some(ours), || {
				Err(io::Error::from_raw_os_error(libc::ENOENT))
			})
		});
	}
	let spawned = cmd.spawn().map(drop).map_err(|e| e.raw_os_error());
	let after = foreground(tty);
	// SAFETY: plain syscall on the test's own job.
	unsafe { libc::kill(-live, libc::SIGKILL) };
	let _ = wait(&mut job);
	assert_eq!(
		(spawned, after),
		(Err(Some(libc::ENOENT)), live),
		"the spawn's error, and the terminal's foreground group: the job's {live}, ours {ours}"
	);
}

/// The body of the tests of a foreground job whose program is missing and
/// whose redirection (`/nonexistent 10>/dev/null`) replaces the descriptor
/// number of its terminal in the child: the spawn fails, and the terminal
/// goes back to this process's group. Run alone, on a controlling
/// pseudo-terminal.
#[cfg(unix)]
fn a_missing_program_with_its_terminal_redirected_gives_the_terminal_back() {
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let a = argv(&["/a-program-this-test-never-made"]);
	let env = EnvView::default();
	let terminal = Some(OsHandle(tty as u64));
	let mut sp = spec(&a, &env, PgroupSpec::Job { join: None, terminal });
	sp.extra_fds = vec![(tty, StdioSpec::Null)];
	let s = spawner(Sessions::Share, Duration::from_millis(100));
	let spawned = s.spawn(sp).map(drop).map_err(|e| e.raw_os_error());
	assert_eq!(
		(spawned, foreground(tty)),
		(Err(Some(libc::ENOENT)), ours),
		"the spawn's error, and the terminal's foreground group (ours: {ours})"
	);
	no_child_left();
}

/// [`a_missing_program_with_its_terminal_redirected_gives_the_terminal_back`]
/// on the vfork path.
#[cfg(target_os = "linux")]
#[test]
fn a_missing_program_with_its_terminal_redirected_gives_the_terminal_back_by_vfork() {
	if alone("a_missing_program_with_its_terminal_redirected_gives_the_terminal_back_by_vfork") {
		a_missing_program_with_its_terminal_redirected_gives_the_terminal_back();
	}
}

/// [`a_missing_program_with_its_terminal_redirected_gives_the_terminal_back`]
/// on the fork path, whose child gives the terminal back itself; macOS
/// only, so the macOS row runs it.
#[cfg(target_os = "macos")]
#[test]
fn a_missing_program_with_its_terminal_redirected_gives_the_terminal_back_by_fork() {
	if alone("a_missing_program_with_its_terminal_redirected_gives_the_terminal_back_by_fork") {
		a_missing_program_with_its_terminal_redirected_gives_the_terminal_back();
	}
}

/// Failure mode: a foreground job the shell undoes because no waiter thread
/// could start for it (`watch` failed) is killed, group and all, but its
/// terminal stays with its group: the group's other process (here the
/// `sleep` its shell forked) is dying or a zombie when the give-back asks
/// whether the group is empty, so the give-back passes, and once that
/// process is gone the terminal is left with a dead group. This process
/// reaps its orphans (`PR_SET_CHILD_SUBREAPER`), so the killed `sleep`
/// stays its zombie until the test has looked.
#[cfg(target_os = "linux")]
#[test]
fn a_job_undone_for_want_of_a_waiter_gives_the_terminal_back() {
	if !alone("a_job_undone_for_want_of_a_waiter_gives_the_terminal_back") {
		return;
	}
	// SAFETY: plain prctl on this process, run alone.
	let subreaper = unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1) };
	assert_eq!(subreaper, 0, "{}", io::Error::last_os_error());
	let (_master, slave, ours) = controlling_pty();
	let tty = slave.as_raw_fd();
	let a = sh("sleep 30; :");
	let env = EnvView::default();
	let terminal = Some(OsHandle(tty as u64));
	let s = spawner(Sessions::Share, Duration::from_millis(100));
	super::FAIL_WATCH.set(true);
	let spawned = s.spawn(spec(&a, &env, PgroupSpec::Job { join: None, terminal }));
	super::FAIL_WATCH.set(false);
	let spawned = spawned.map(drop).map_err(|e| e.raw_os_error());
	let after = foreground(tty);
	// The killed `sleep`, this process's zombie now.
	// SAFETY: plain syscall; reaps this process's own children.
	while unsafe { libc::waitpid(-1, std::ptr::null_mut(), 0) } > 0 {}
	assert_eq!(
		(spawned, after),
		(Err(Some(libc::EAGAIN)), ours),
		"the spawn's error, and the terminal's foreground group (ours: {ours})"
	);
}

/// Failure mode: the spawn's threads (`omp-reap`; `omp-spawn` before its
/// `serve` blocks every signal) open a fault signal their creator blocked
/// on purpose (an embedding host that takes `SIGTRAP` itself with
/// `sigtimedwait`): a process-directed one then goes to the reaper, and its
/// handler runs, instead of staying pending for the host. They keep every
/// block their creator had.
#[cfg(target_os = "linux")]
#[test]
fn the_spawns_threads_keep_the_fault_signals_their_creator_blocked() {
	let (sent, got) = std::sync::mpsc::channel();
	thread::spawn(move || {
		change_mask(libc::SIG_BLOCK, (1 << (libc::SIGTRAP - 1)) | (1 << (libc::SIGSEGV - 1)));
		super::vfork::spawn_blocked("test-blocked", move || {
			let _ = sent.send(thread_mask());
		})
		.expect("start the thread");
	})
	.join()
	.expect("the creating thread returns");
	let mask = got.recv().expect("the thread's mask");
	let blocked = |sig: libc::c_int| mask & (1 << (sig - 1)) != 0;
	assert_eq!(
		[libc::SIGTRAP, libc::SIGSEGV, libc::SIGINT].map(blocked),
		[true, true, true],
		"TRAP, SEGV and INT blocked on the thread (mask {mask:#x})"
	);
}

/// System calls a seccomp filter refuses, as a container's or a sandbox's
/// syscall filter may. The vfork child shares the host's memory: the spawn
/// must not clone while its launcher's signals stay deliverable, nor start
/// a program whose signal state or limits the child could not set, nor
/// leave a launcher that keeps every signal blocked to start more children,
/// nor change the spawning thread's mask, nor enter a libc's thread
/// machinery in the child. Each spawn runs on a thread of its own, under a
/// filter only that thread, its launcher and its child have, and each test
/// runs alone in a process of its own ([`alone`]).
#[cfg(all(
	target_os = "linux",
	target_endian = "little",
	any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod refused_calls {
	use std::{
		ffi::c_int,
		io,
		ops::Range,
		ptr,
		sync::atomic::{AtomicBool, AtomicI32, AtomicU64, AtomicUsize, Ordering},
		thread,
		time::{Duration, Instant},
	};

	use super::super::vfork;

	/// The errno of a refused call.
	const REFUSED: c_int = libc::EPERM;

	// Classic BPF (`linux/filter.h`) over `seccomp_data` (`linux/seccomp.h`):
	// load the word at an offset; jump where it is equal, greater, greater
	// or equal; return. The filter's two answers; the architecture it reads.
	const LOAD: u16 = 0x20;
	const JEQ: u16 = 0x15;
	const JGT: u16 = 0x25;
	const JGE: u16 = 0x35;
	const JSET: u16 = 0x45;
	const RET: u16 = 0x06;
	const ALLOW: u32 = 0x7fff_0000;
	const ERRNO: u32 = 0x0005_0000;
	#[cfg(target_arch = "x86_64")]
	const ARCH: u32 = 0xc000_003e; // AUDIT_ARCH_X86_64
	#[cfg(target_arch = "aarch64")]
	const ARCH: u32 = 0xc000_00b7; // AUDIT_ARCH_AARCH64

	/// Where an instruction jumps: to the next one, over `n` more, past the
	/// condition it checks (which holds), or past its rule (the call does
	/// not match it).
	#[derive(Clone, Copy)]
	enum To {
		Next,
		Skip(u8),
		Holds,
		Miss,
	}

	/// An instruction: its code, its operand and its two jumps.
	type Op = (u16, u32, To, To);

	/// The offset of argument `n`'s low word in `seccomp_data`; its high
	/// word follows.
	const fn arg(n: usize) -> u32 {
		16 + 8 * n as u32
	}

	/// A condition on a call: its number, or one of its arguments, which the
	/// kernel passes as 64 bits.
	enum Cond {
		Nr(libc::c_long),
		/// The argument's low 32 bits are this value.
		Is(usize, u32),
		/// The argument's low 32 bits have none of these.
		Lacks(usize, u32),
		/// The argument's low 32 bits have one of these.
		Has(usize, u32),
		/// The argument lies in the range.
		In(usize, Range<u64>),
		/// The argument lies outside the range.
		Out(usize, Range<u64>),
	}

	impl Cond {
		/// The instructions that check the condition: on past them where it
		/// holds, past the rule (`To::Miss`) where it does not.
		fn compile(&self) -> Vec<Op> {
			use To::{Holds, Miss, Next, Skip};
			let mut ops = match self {
				Self::Nr(nr) => vec![(LOAD, 0, Next, Next), (JEQ, *nr as u32, Holds, Miss)],
				Self::Is(n, value) => vec![(LOAD, arg(*n), Next, Next), (JEQ, *value, Holds, Miss)],
				Self::Lacks(n, bits) => {
					vec![(LOAD, arg(*n), Next, Next), (JSET, *bits, Miss, Holds)]
				},
				Self::Has(n, bits) => vec![(LOAD, arg(*n), Next, Next), (JSET, *bits, Holds, Miss)],
				Self::In(n, range) => within(*n, range, Miss, Holds),
				Self::Out(n, range) => within(*n, range, Holds, Miss),
			};
			let len = ops.len();
			for (i, op) in ops.iter_mut().enumerate() {
				for to in [&mut op.2, &mut op.3] {
					if matches!(to, Holds) {
						*to = Skip((len - i - 1) as u8);
					}
				}
			}
			ops
		}
	}

	/// The instructions that check whether argument `n` lies in `range`: on
	/// to `inside` or to `outside`.
	fn within(n: usize, range: &Range<u64>, outside: To, inside: To) -> Vec<Op> {
		use To::{Next, Skip};
		let (start, end) = (range.start, range.end);
		vec![
			// At or above the start: the high words decide, or else the low.
			(LOAD, arg(n) + 4, Next, Next),
			(JGT, (start >> 32) as u32, Skip(3), Next),
			(JEQ, (start >> 32) as u32, Next, outside),
			(LOAD, arg(n), Next, Next),
			(JGE, start as u32, Next, outside),
			// Below the end, likewise.
			(LOAD, arg(n) + 4, Next, Next),
			(JGT, (end >> 32) as u32, outside, Next),
			(JEQ, (end >> 32) as u32, Next, inside),
			(LOAD, arg(n), Next, Next),
			(JGE, end as u32, outside, inside),
		]
	}

	/// A seccomp filter: a call that matches one of its rules fails with
	/// the rule's errno; every other call runs.
	#[derive(Default)]
	struct Filter(Vec<libc::sock_filter>);

	impl Filter {
		/// Refuse call `nr` with `errno` where every condition holds.
		fn refuse(mut self, nr: libc::c_long, conds: &[Cond], errno: c_int) -> Self {
			let mut rule = Cond::Nr(nr).compile();
			for cond in conds {
				rule.extend(cond.compile());
			}
			rule.push((RET, ERRNO | errno as u32, To::Next, To::Next));
			let len = rule.len();
			for (i, (code, k, jt, jf)) in rule.into_iter().enumerate() {
				let offset = |to: To| match to {
					To::Next => 0,
					To::Skip(n) => n,
					// The instruction after the rule's return.
					To::Miss => (len - i - 1) as u8,
					To::Holds => unreachable!("`Cond::compile` resolves it"),
				};
				let op = libc::sock_filter { code, jt: offset(jt), jf: offset(jf), k };
				self.0.push(op);
			}
			self
		}

		/// Install the filter on the calling thread; the children it starts
		/// inherit it.
		fn install(self) -> io::Result<()> {
			let rules = u8::try_from(self.0.len()).unwrap();
			// Another architecture's calls run: their numbers differ.
			let load = libc::sock_filter { code: LOAD, jt: 0, jf: 0, k: 4 };
			let arch = libc::sock_filter { code: JEQ, jt: 0, jf: rules, k: ARCH };
			let allow = libc::sock_filter { code: RET, jt: 0, jf: 0, k: ALLOW };
			let mut program = vec![load, arch];
			program.extend(self.0);
			program.push(allow);
			let prog = libc::sock_fprog {
				len:    u16::try_from(program.len()).unwrap(),
				filter: program.as_mut_ptr(),
			};
			// SAFETY: plain prctl calls; `prog` points at `program`, which the
			// kernel copies during the call.
			let rc = unsafe {
				if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0 {
					libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &raw const prog)
				} else {
					-1
				}
			};
			if rc == 0 {
				Ok(())
			} else {
				Err(io::Error::last_os_error())
			}
		}
	}

	/// The calling thread's stack.
	fn this_thread_stack() -> Range<u64> {
		// SAFETY: `attr` is plain data, filled by `pthread_getattr_np` before
		// it is read and destroyed; the other pointers are writable.
		unsafe {
			let mut attr = std::mem::zeroed::<libc::pthread_attr_t>();
			assert_eq!(libc::pthread_getattr_np(libc::pthread_self(), &raw mut attr), 0);
			let (mut low, mut size) = (ptr::null_mut(), 0);
			assert_eq!(libc::pthread_attr_getstack(&raw const attr, &raw mut low, &raw mut size), 0);
			libc::pthread_attr_destroy(&raw mut attr);
			let low = low as u64;
			low..low + size as u64
		}
	}

	/// The signals the spawning thread of [`under`] blocks: `SIGUSR1` and
	/// `SIGTERM`, bit `n - 1` for signal `n`.
	const THREAD_MASK: u64 = (1 << (libc::SIGUSR1 - 1)) | (1 << (libc::SIGTERM - 1));

	/// How long a test waits for a launcher to end, a child to be reaped or a
	/// program's output.
	const SETTLE: Duration = Duration::from_secs(10);

	/// What ran on the thread of [`under`]: its result, that thread's mask
	/// after it, and whether every launcher it started ended.
	struct Under<R> {
		result:         R,
		mask:           u64,
		launcher_ended: bool,
	}

	/// A spawn of `/bin/sh -c :` under a filter ([`spawn_under`]).
	type Spawned = Under<Result<c_int, vfork::Failure>>;

	impl Spawned {
		/// The errno the spawn failed with; `None` where it spawned.
		fn errno(&self) -> Option<c_int> {
			self.result.as_ref().err().map(vfork::Failure::errno)
		}

		/// Where the spawn failed; `None` where it spawned.
		fn stage(&self) -> Option<vfork::Stage> {
			self.result.as_ref().err().map(vfork::Failure::stage)
		}
	}

	/// The launchers of this process: its threads named `omp-spawn`.
	fn launchers() -> usize {
		std::fs::read_dir("/proc/self/task")
			.unwrap()
			.filter_map(Result::ok)
			.filter(|task| {
				std::fs::read_to_string(task.path().join("comm"))
					.is_ok_and(|comm| comm.trim_end() == "omp-spawn")
			})
			.count()
	}

	/// Whether the launchers of this process number `n` at most, within
	/// [`SETTLE`].
	fn launchers_down_to(n: usize) -> bool {
		let deadline = Instant::now() + SETTLE;
		loop {
			if launchers() <= n {
				return true;
			}
			if Instant::now() >= deadline {
				return false;
			}
			thread::sleep(Duration::from_millis(5));
		}
	}

	/// Run `run` on a thread of its own, which blocks [`THREAD_MASK`], under
	/// the filter `refuse` builds from that thread's stack. Where `retires`,
	/// the thread then waits ([`SETTLE`] at most), before it ends and its
	/// launcher with it, for the launchers `run` started to end.
	fn under<R: Send>(
		retires: bool,
		refuse: impl FnOnce(Range<u64>) -> Filter + Send,
		run: impl FnOnce() -> R + Send,
	) -> Under<R> {
		thread::scope(|scope| {
			let spawning = scope.spawn(move || {
				let mask = THREAD_MASK;
				// SAFETY: the kernel's 64-signal set, valid for the call; no old
				// set wanted.
				let rc = unsafe {
					libc::syscall(
						libc::SYS_rt_sigprocmask,
						libc::SIG_SETMASK,
						&raw const mask,
						ptr::null_mut::<u64>(),
						size_of::<u64>(),
					)
				};
				assert_eq!(rc, 0, "{}", io::Error::last_os_error());
				let filter = refuse(this_thread_stack());
				filter.install().expect("the filter installs");
				// The launchers start with the spawns: they have this thread's
				// filter.
				let before = launchers();
				let result = run();
				let mask = super::thread_mask();
				let launcher_ended = retires && launchers_down_to(before);
				Under { result, mask, launcher_ended }
			});
			spawning.join().unwrap()
		})
	}

	/// The spawn of `/bin/sh -c :` with `rlimits` on the calling thread's
	/// launcher.
	fn spawn_sh(rlimits: &[(vfork::Resource, libc::rlimit)]) -> Result<c_int, vfork::Failure> {
		let argv = [c"/bin/sh".as_ptr(), c"-c".as_ptr(), c":".as_ptr(), ptr::null()];
		let envp = [ptr::null()];
		let child = vfork::Child {
			path:    argv[0],
			argv:    argv.as_ptr(),
			envp:    envp.as_ptr(),
			cwd:     c"/".as_ptr(),
			session: false,
			group:   None,
			tty:     None,
			umask:   0o022,
			fds:     &[],
			closed:  &[],
			ignored: 0,
			limits:  rlimits,
			host:    None,
			last:    None,
		};
		// SAFETY: `child`'s strings and arrays outlive the spawn.
		unsafe { vfork::spawn(&child) }
	}

	/// The spawn of `/bin/sh -c :` with `rlimits` ([`under`]).
	fn spawn_under(
		rlimits: &[(vfork::Resource, libc::rlimit)],
		retires: bool,
		refuse: impl FnOnce(Range<u64>) -> Filter + Send,
	) -> Spawned {
		under(retires, refuse, || spawn_sh(rlimits))
	}

	/// [`super::alone`] for test `name` of this module.
	fn alone(name: &str) -> bool {
		super::alone(&format!("refused_calls::{name}"))
	}

	/// [`super::alone_aborts`] for test `name` of this module.
	fn alone_aborts(name: &str) -> Option<String> {
		super::alone_aborts(&format!("refused_calls::{name}"))
	}

	/// The filter of the restore tests: every `SIG_SETMASK` whose set lies on
	/// the thread's stack `stack` is refused, as a thread's restore of the mask
	/// it saved there before it started another thread is (glibc's own restore
	/// after `pthread_create` too).
	fn refuse_restores(stack: Range<u64>) -> Filter {
		let restore = [Cond::Is(0, libc::SIG_SETMASK as u32), Cond::In(1, stack)];
		Filter::default().refuse(libc::SYS_rt_sigprocmask, &restore, REFUSED)
	}

	/// Failure mode: the thread that starts the process's reaper and its own
	/// launcher, which blocks the host's signals around each start, goes on
	/// once its restore of its mask was refused: it would keep the shell's
	/// signals blocked, and in `obash` no signal sent to the shell would reach
	/// it. The process must end there, naming the error, and spawn nothing.
	#[test]
	fn a_refused_restore_after_the_spawns_threads_start_ends_the_process() {
		let Some(said) =
			alone_aborts("a_refused_restore_after_the_spawns_threads_start_ends_the_process")
		else {
			let spawned = spawn_under(&[], false, refuse_restores);
			panic!(
				"the thread went on with mask {:#x} after its restore was refused: {:?}",
				spawned.mask, spawned.result
			);
		};
		assert!(said.contains("the signal mask could not be restored"), "{said}");
	}

	/// Failure mode: a thread that starts a helper thread
	/// ([`crate::sys::thread::spawn_helper`]), with every signal blocked
	/// around the start, goes on once its restore of its mask was refused.
	#[test]
	fn a_refused_restore_after_a_helper_threads_start_ends_the_process() {
		let Some(said) =
			alone_aborts("a_refused_restore_after_a_helper_threads_start_ends_the_process")
		else {
			let started = under(false, refuse_restores, || {
				crate::sys::thread::spawn_helper(thread::Builder::new(), || {}).map(|t| t.join())
			});
			panic!(
				"the thread went on with mask {:#x} after its restore was refused: {:?}",
				started.mask,
				started.result.is_ok()
			);
		};
		assert!(said.contains("the signal mask could not be restored"), "{said}");
	}

	/// The filter of the block tests: every `SIG_BLOCK` whose set lies on
	/// the thread's stack `stack` is refused, as a thread's block of the
	/// signals it masks around a thread start, a fork or a terminal handover
	/// is (glibc's own block in `pthread_create` reads a set of the library).
	fn refuse_blocks(stack: Range<u64>) -> Filter {
		let block = [Cond::Is(0, libc::SIG_BLOCK as u32), Cond::In(1, stack)];
		Filter::default().refuse(libc::SYS_rt_sigprocmask, &block, REFUSED)
	}

	/// The errno of a refused block, and the thread's mask after it.
	fn refused<T>(under: &Under<io::Result<T>>) -> (Option<c_int>, u64) {
		(
			under
				.result
				.as_ref()
				.err()
				.and_then(io::Error::raw_os_error),
			under.mask,
		)
	}

	/// Failure mode: a helper thread starts although the block of the signals
	/// it must not take was refused, so it takes them; and the caller's
	/// restore of the zeroed set it read nothing into clears its mask.
	#[test]
	fn a_refused_block_before_a_helper_threads_start_fails_the_start() {
		if !alone("a_refused_block_before_a_helper_threads_start_fails_the_start") {
			return;
		}
		let started = under(false, refuse_blocks, || {
			crate::sys::thread::spawn_helper(thread::Builder::new(), || {}).map(drop)
		});
		assert_eq!(
			refused(&started),
			(Some(REFUSED), THREAD_MASK),
			"the start's errno and the thread's mask"
		);
	}

	/// Failure mode: a terminal handover goes on although its block of
	/// `SIGTTOU` was refused, and its restore of the zeroed set clears the
	/// thread's mask.
	#[test]
	fn a_refused_block_before_a_terminal_handover_fails_the_handover() {
		if !alone("a_refused_block_before_a_terminal_handover_fails_the_handover") {
			return;
		}
		use std::os::fd::AsRawFd as _;

		let null = std::fs::File::open("/dev/null").unwrap();
		let handed = under(false, refuse_blocks, || {
			// SAFETY: getpgrp only reads this process's group.
			crate::sys::tty::set_foreground(null.as_raw_fd(), unsafe { libc::getpgrp() })
		});
		assert_eq!(
			refused(&handed),
			(Some(REFUSED), THREAD_MASK),
			"the handover's errno and the thread's mask"
		);
	}

	/// Failure mode: the fork with redirections forks although its block of
	/// every signal was refused, so a signal can run a host handler in the
	/// child, and the parent's restore of the zeroed set clears its mask.
	#[test]
	fn a_refused_block_before_the_fork_with_redirections_fails_the_spawn() {
		if !alone("a_refused_block_before_the_fork_with_redirections_fails_the_spawn") {
			return;
		}
		let a = super::sh(":");
		let env = super::EnvView::default();
		let s = super::spawner(super::Sessions::Share, Duration::from_millis(100));
		let spawned = under(false, refuse_blocks, || {
			let mut sp = super::spec(&a, &env, super::NEW);
			sp.redirs = Some(super::ChildRedirs {
				list:      vec![super::ChildRedir::Close { fd: 9 }],
				exec_diag: super::BString::from("test: /bin/sh: "),
			});
			s.spawn(sp).map(|mut p| super::wait(&mut p))
		});
		assert_eq!(
			refused(&spawned),
			(Some(REFUSED), THREAD_MASK),
			"the spawn's errno and the thread's mask"
		);
		assert_no_child();
	}

	/// That this process has no child: the test runs alone in it.
	fn assert_no_child() {
		// SAFETY: plain syscall; `WNOHANG` does not wait.
		let rc = unsafe { libc::waitpid(-1, ptr::null_mut(), libc::WNOHANG) };
		assert_eq!(
			(rc, io::Error::last_os_error().raw_os_error()),
			(-1, Some(libc::ECHILD)),
			"the failed spawn left a child"
		);
	}

	/// Whether this process has no child within [`SETTLE`], without reaping
	/// one (another thread is to).
	fn childless_within_settle() -> bool {
		let deadline = Instant::now() + SETTLE;
		loop {
			// SAFETY: siginfo_t is plain data, valid zeroed; `WNOWAIT` leaves
			// the child unreaped and `WNOHANG` does not wait.
			let rc = unsafe {
				let mut info = std::mem::zeroed::<libc::siginfo_t>();
				let options = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
				libc::waitid(libc::P_ALL, 0, &raw mut info, options)
			};
			if rc < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD) {
				return true;
			}
			if Instant::now() >= deadline {
				return false;
			}
			thread::sleep(Duration::from_millis(5));
		}
	}

	/// Whether `pid` is a child of ours that exits and stays unreaped: waits
	/// for its exit, and leaves it a zombie.
	fn exits_unreaped(pid: c_int) -> bool {
		// SAFETY: siginfo_t is plain data, valid zeroed; `info` is writable,
		// and waitid filled it where it returned 0.
		unsafe {
			let mut info = std::mem::zeroed::<libc::siginfo_t>();
			let options = libc::WEXITED | libc::WNOWAIT;
			let rc = libc::waitid(libc::P_PID, pid as libc::id_t, &raw mut info, options);
			rc == 0 && info.si_pid() == pid
		}
	}

	/// Refuse the launcher's unblock of its signals after the clone, and with
	/// `kill` its kill of the program it started.
	fn refuse_unblock(kill: bool) -> Filter {
		let unblock = [Cond::Is(0, libc::SIG_UNBLOCK as u32)];
		let filter = Filter::default().refuse(libc::SYS_rt_sigprocmask, &unblock, REFUSED);
		if kill {
			let sigkill = [Cond::Is(1, libc::SIGKILL as u32)];
			filter.refuse(libc::SYS_kill, &sigkill, REFUSED)
		} else {
			filter
		}
	}

	/// The lines a program wrote to `runs`, once one did ([`SETTLE`] at
	/// most) and a second, which a second start would write, had a second to.
	fn runs_of(runs: &std::path::Path) -> String {
		let deadline = Instant::now() + SETTLE;
		while std::fs::read_to_string(runs).unwrap_or_default().is_empty()
			&& Instant::now() < deadline
		{
			thread::sleep(Duration::from_millis(5));
		}
		thread::sleep(Duration::from_secs(1));
		std::fs::read_to_string(runs).unwrap_or_default()
	}

	/// Failure mode: the spawn clones although its launcher's signals stay
	/// deliverable, so one can run a host handler in the child, on the
	/// host's memory. The filter refuses the launcher's block alone (glibc
	/// blocks every signal to start a thread, with a set of its own), and
	/// the vfork clone too, with `ENOTSUP`: a spawn that clones fails with
	/// that errno instead.
	#[test]
	fn a_refused_block_of_the_launchers_signals_fails_the_spawn_before_the_clone() {
		if !alone("a_refused_block_of_the_launchers_signals_fails_the_spawn_before_the_clone") {
			return;
		}
		let spawned = spawn_under(&[], false, |_| {
			let all = (&raw const vfork::ALL_SIGNALS) as u64;
			let block = [Cond::Is(0, libc::SIG_BLOCK as u32), Cond::In(1, all..all + 8)];
			let clone = [Cond::Is(0, (libc::CLONE_VM | libc::CLONE_VFORK | libc::SIGCHLD) as u32)];
			Filter::default()
				.refuse(libc::SYS_rt_sigprocmask, &block, REFUSED)
				.refuse(libc::SYS_clone, &clone, libc::ENOTSUP)
		});
		assert_eq!(spawned.errno(), Some(REFUSED), "{:?}", spawned.result);
		assert_eq!(spawned.stage(), Some(vfork::Stage::Launcher));
		assert_eq!(spawned.mask, THREAD_MASK, "the spawning thread's mask");
		assert_no_child();
	}

	/// Failure mode: the program starts with a disposition its child could
	/// not reset: here `SIGPIPE`, which the test harness ignores, so a
	/// program whose reader is gone fails its writes instead of dying.
	#[test]
	fn a_refused_disposition_reset_in_the_child_fails_the_spawn() {
		if !alone("a_refused_disposition_reset_in_the_child_fails_the_spawn") {
			return;
		}
		let spawned = spawn_under(&[], false, |_| {
			let pipe = [Cond::Is(0, libc::SIGPIPE as u32)];
			Filter::default().refuse(libc::SYS_rt_sigaction, &pipe, REFUSED)
		});
		assert_eq!(spawned.errno(), Some(REFUSED), "{:?}", spawned.result);
		assert_eq!(spawned.stage(), Some(vfork::Stage::Child(vfork::Step::Dispositions)));
		assert_eq!(spawned.mask, THREAD_MASK, "the spawning thread's mask");
		assert_no_child();
	}

	/// Failure mode: the program starts with every signal blocked (a `TERM`
	/// would not end it), its child's change of the mask the clone left it
	/// refused. The child's set lies on its own stack, off the spawning
	/// thread's, whose own changes of its mask run, and off the launcher's
	/// idle set ([`vfork::IDLE_SIGNALS`]), whose block runs.
	#[test]
	fn a_refused_mask_change_in_the_child_fails_the_spawn() {
		if !alone("a_refused_mask_change_in_the_child_fails_the_spawn") {
			return;
		}
		let idle = ptr::from_ref::<u64>(&vfork::IDLE_SIGNALS) as u64;
		let spawned = spawn_under(&[], false, |stack| {
			let childs = [
				Cond::Is(0, libc::SIG_SETMASK as u32),
				Cond::Out(1, stack),
				Cond::Out(1, idle..idle + 8),
			];
			Filter::default().refuse(libc::SYS_rt_sigprocmask, &childs, REFUSED)
		});
		assert_eq!(spawned.errno(), Some(REFUSED), "{:?}", spawned.result);
		assert_eq!(spawned.stage(), Some(vfork::Stage::Child(vfork::Step::Mask)));
		assert_eq!(spawned.mask, THREAD_MASK, "the spawning thread's mask");
		assert_no_child();
	}

	/// Failure mode: the spawn returns the program while its launcher, its
	/// unblock refused, keeps every signal blocked and goes on to clone more
	/// children, or the spawning thread is left with every signal blocked;
	/// or it fails and leaves the program running with nothing to wait for
	/// it. Only the launcher's unblock is refused: the launcher alone
	/// unblocks.
	#[test]
	fn a_refused_unblock_of_the_launchers_signals_fails_the_spawn_and_ends_both() {
		if !alone("a_refused_unblock_of_the_launchers_signals_fails_the_spawn_and_ends_both") {
			return;
		}
		let spawned = spawn_under(&[], true, |_| refuse_unblock(false));
		assert_eq!(spawned.errno(), Some(REFUSED), "{:?}", spawned.result);
		assert_eq!(spawned.stage(), Some(vfork::Stage::Ran { unended: None }));
		assert_eq!(spawned.mask, THREAD_MASK, "the spawning thread's mask");
		assert!(spawned.launcher_ended, "the launcher whose signals stayed blocked goes on");
		assert_no_child();
	}

	/// Failure mode: a spawn whose program cannot be killed (its launcher's
	/// unblock and kill refused) returns it as spawned, or fails and leaves
	/// it with nothing to wait for it: here the program ends by itself, and
	/// its launcher reaps it, then ends.
	#[test]
	fn a_refused_kill_of_the_program_fails_the_spawn_and_the_launcher_reaps_it() {
		if !alone("a_refused_kill_of_the_program_fails_the_spawn_and_the_launcher_reaps_it") {
			return;
		}
		let spawned = spawn_under(&[], true, |_| refuse_unblock(true));
		assert!(
			matches!(spawned.stage(), Some(vfork::Stage::Ran { unended: Some(_) })),
			"{:?}",
			spawned.result
		);
		let Under { result, mask, launcher_ended } = spawned;
		let err = io::Error::from(result.expect_err("spawned"));
		assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "{err}");
		assert!(err.to_string().contains("was not confirmed ended"), "{err}");
		assert!(vfork::program_ran(&err), "{err}");
		assert_eq!(mask, THREAD_MASK, "the spawning thread's mask");
		assert!(launcher_ended, "the launcher did not reap the program and end");
		assert_no_child();
	}

	/// The spawn, on [`under`]'s thread with `refuse` (waiting for its
	/// launchers to end where `retires`), of the foreground job `script`, in
	/// `cwd` where given, on the controlling terminal `tty`: whether it
	/// failed, and the terminal's foreground group right after it.
	fn job_under(
		tty: c_int,
		script: &str,
		cwd: Option<&'static [u8]>,
		retires: bool,
		refuse: impl FnOnce(Range<u64>) -> Filter + Send,
	) -> Under<(bool, libc::pid_t)> {
		let a = super::sh(script);
		let env = super::EnvView::default();
		let s = super::spawner(super::Sessions::Share, Duration::from_millis(100));
		under(retires, refuse, || {
			let terminal = Some(super::OsHandle(tty as u64));
			let mut sp = super::spec(&a, &env, super::PgroupSpec::Job { join: None, terminal });
			if let Some(cwd) = cwd {
				sp.cwd = bstr::ByteSlice::as_bstr(cwd);
			}
			let failed = s.spawn(sp).is_err();
			(failed, super::foreground(tty))
		})
	}

	/// Failure mode: a foreground job whose program exec'd and was then
	/// ended by its launcher (the launcher's unblock refused) fails, and the
	/// terminal stays with the ended program's group. The spawn gives it
	/// back, as for a failure before the exec.
	#[test]
	fn a_job_whose_program_ran_and_was_ended_gives_the_terminal_back() {
		if !alone("a_job_whose_program_ran_and_was_ended_gives_the_terminal_back") {
			return;
		}
		let (_master, slave, ours) = super::controlling_pty();
		let tty = std::os::fd::AsRawFd::as_raw_fd(&slave);
		let spawned = job_under(tty, "exec sleep 30", None, true, |_| refuse_unblock(false));
		assert_eq!(
			spawned.result,
			(true, ours),
			"whether the spawn failed, and the terminal's foreground group (ours: {ours})"
		);
		assert!(spawned.launcher_ended, "the launcher did not end");
		assert_no_child();
	}

	/// Failure mode: a foreground job whose program exec'd and could not be
	/// ended (the launcher's unblock and kill refused) fails while the
	/// program runs, and the give-back takes the terminal from the running
	/// program: its next read of the terminal stops it. The terminal stays
	/// with a group that still has a process.
	#[test]
	fn a_job_whose_program_still_runs_keeps_the_terminal() {
		if !alone("a_job_whose_program_still_runs_keeps_the_terminal") {
			return;
		}
		let (_master, slave, ours) = super::controlling_pty();
		let tty = std::os::fd::AsRawFd::as_raw_fd(&slave);
		let spawned = job_under(tty, "exec sleep 30", None, false, |_| refuse_unblock(true));
		let (failed, after) = spawned.result;
		if after != ours {
			// SAFETY: plain syscall on the group of the test's own program.
			unsafe { libc::kill(-after, libc::SIGKILL) };
		}
		assert!(failed, "the spawn did not fail");
		assert_ne!(after, ours, "the terminal went back from the running program");
		assert!(launchers_down_to(0), "the launcher did not reap the program and end");
		assert_no_child();
	}

	/// Failure mode: a foreground job whose program exec'd, forked (`sleep
	/// 30; :` keeps its shell), and was ended by its launcher (the launcher's
	/// unblock refused; it waits until the shell forked)
	/// fails, but only the program's own process is ended: its child goes on
	/// in the job's group, which keeps the terminal with no job of the
	/// shell's to wait for it. The launcher ends the whole group the child
	/// made, and the spawn gives the terminal back. This process reaps its
	/// orphans (`PR_SET_CHILD_SUBREAPER`), so the killed `sleep` stays its
	/// zombie until the test has looked.
	#[test]
	fn a_job_whose_forking_program_was_ended_gives_the_terminal_back() {
		if !alone("a_job_whose_forking_program_was_ended_gives_the_terminal_back") {
			return;
		}
		// SAFETY: plain prctl on this process, run alone.
		assert_eq!(unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1) }, 0);
		let (_master, slave, ours) = super::controlling_pty();
		let tty = std::os::fd::AsRawFd::as_raw_fd(&slave);
		vfork::RAN_WAITS_FOR_A_CHILD.store(true, Ordering::Relaxed);
		let spawned = job_under(tty, "sleep 30; :", None, true, |_| refuse_unblock(false));
		vfork::RAN_WAITS_FOR_A_CHILD.store(false, Ordering::Relaxed);
		let (failed, after) = spawned.result;
		if after != ours {
			// SAFETY: plain syscall on the group of the test's own program.
			unsafe { libc::kill(-after, libc::SIGKILL) };
		}
		// SAFETY: plain syscall; reaps this process's own children.
		while unsafe { libc::waitpid(-1, ptr::null_mut(), 0) } > 0 {}
		assert_eq!(
			(failed, after),
			(true, ours),
			"whether the spawn failed, and the terminal's foreground group (ours: {ours})"
		);
	}

	/// Failure mode: a foreground job the shell undoes because no waiter
	/// thread could start for it, whose kill of the job's group is refused,
	/// gives the terminal back all the same once the job's first process
	/// exits on its own: what that process forked still runs in the group
	/// (here `sleep 30 &`), and its next read of the terminal stops it. The
	/// terminal goes back only after a kill that took.
	#[test]
	fn a_job_undone_with_its_kill_refused_keeps_the_terminal() {
		if !alone("a_job_undone_with_its_kill_refused_keeps_the_terminal") {
			return;
		}
		// SAFETY: plain prctl on this process, run alone.
		let subreaper = unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1) };
		assert_eq!(subreaper, 0, "{}", io::Error::last_os_error());
		let (_master, slave, ours) = super::controlling_pty();
		let tty = std::os::fd::AsRawFd::as_raw_fd(&slave);
		let a = super::sh("sleep 30 & sleep 1");
		let env = super::EnvView::default();
		let s = super::spawner(super::Sessions::Share, Duration::from_millis(100));
		let spawned = under(
			false,
			|_| {
				Filter::default().refuse(libc::SYS_kill, &[Cond::Is(1, libc::SIGKILL as u32)], REFUSED)
			},
			|| {
				let terminal = Some(super::OsHandle(tty as u64));
				let sp = super::spec(&a, &env, super::PgroupSpec::Job { join: None, terminal });
				super::super::FAIL_WATCH.set(true);
				let failed = s.spawn(sp).is_err();
				super::super::FAIL_WATCH.set(false);
				(failed, super::foreground(tty))
			},
		);
		let (failed, after) = spawned.result;
		if after != ours {
			// SAFETY: plain syscall on the group of the test's own job.
			unsafe { libc::kill(-after, libc::SIGKILL) };
		}
		// SAFETY: plain syscall; reaps this process's own children.
		while unsafe { libc::waitpid(-1, ptr::null_mut(), 0) } > 0 {}
		assert!(failed, "the spawn did not fail");
		assert_ne!(after, ours, "the terminal went back from the job's running process");
	}

	/// Failure mode: a foreground job whose program exec'd and was ended by
	/// its launcher (the launcher's unblock refused), whose wait for it is
	/// refused too, counts as not ended: the launcher reports no group, and
	/// the terminal stays with the group it killed whole. The give-back is
	/// decided on the kill, which reached every process of the group.
	#[test]
	fn a_job_whose_ended_program_could_not_be_waited_for_gives_the_terminal_back() {
		if !alone("a_job_whose_ended_program_could_not_be_waited_for_gives_the_terminal_back") {
			return;
		}
		let (_master, slave, ours) = super::controlling_pty();
		let tty = std::os::fd::AsRawFd::as_raw_fd(&slave);
		vfork::prepare().unwrap();
		let spawned = job_under(tty, "exec sleep 30", None, true, |_| {
			refuse_unblock(false)
				.refuse(libc::SYS_wait4, &[], REFUSED)
				.refuse(libc::SYS_waitid, &[], REFUSED)
		});
		assert!(childless_within_settle(), "the reaper did not collect the program");
		assert_eq!(
			spawned.result,
			(true, ours),
			"whether the spawn failed, and the terminal's foreground group (ours: {ours})"
		);
	}

	/// Failure mode: a foreground job whose child failed before its exec
	/// (its `chdir`) after it took the terminal, and whose launcher may not
	/// wait for it (a filter refuses its waits), hands the child to the
	/// process's reaper as a zombie: the give-back finds the group not
	/// empty and passes, and once the reaper reaped the child, the terminal
	/// is left with a dead group.
	#[test]
	fn a_job_whose_child_failed_unreaped_gives_the_terminal_back() {
		if !alone("a_job_whose_child_failed_unreaped_gives_the_terminal_back") {
			return;
		}
		let (_master, slave, ours) = super::controlling_pty();
		let tty = std::os::fd::AsRawFd::as_raw_fd(&slave);
		vfork::prepare().unwrap();
		let spawned = job_under(tty, ":", Some(b"/a-directory-this-test-never-made"), true, |_| {
			Filter::default()
				.refuse(libc::SYS_wait4, &[], REFUSED)
				.refuse(libc::SYS_waitid, &[], REFUSED)
		});
		assert!(childless_within_settle(), "the reaper did not collect the child");
		assert_eq!(
			(spawned.result, super::foreground(tty)),
			((true, ours), ours),
			"whether the spawn failed and the terminal's group right after it, and that group once \
			 the child was reaped (ours: {ours})"
		);
	}

	/// Refuse each `fork`: a clone that does not share this process's memory.
	/// (A `clone3`'s flags are in memory a filter cannot read; no libc's
	/// `fork` makes one.)
	fn refuse_forks() -> Filter {
		let copy = [Cond::Lacks(0, libc::CLONE_VM as u32)];
		let filter = Filter::default().refuse(libc::SYS_clone, &copy, REFUSED);
		#[cfg(target_arch = "x86_64")]
		let filter = filter.refuse(libc::SYS_fork, &[], REFUSED);
		filter
	}

	/// Failure mode: a program whose file changes are reported, as nearly every
	/// command's of the agent's bash tool are, starts by a `fork`, which copies
	/// the page tables of the whole host: with 4 GiB held each start takes 160
	/// ms, and the host's other threads wait for its memory meanwhile. A `fork`
	/// of the spawning thread's own is refused, so a spawn that made one would
	/// fail; the program's change is reported, so none started it untracked
	/// instead.
	#[test]
	fn a_tracked_program_starts_without_a_copy_of_the_host() {
		if !alone("a_tracked_program_starts_without_a_copy_of_the_host") {
			return;
		}
		if !super::super::seccomp::supported() {
			super::say_skip("seccomp tracking is unavailable here");
			return;
		}
		let a = super::sh("echo new > made");
		let env = super::EnvView::default();
		let s = super::spawner(super::Sessions::Detach, Duration::from_millis(100));
		for start in [super::TrackedStart::Plain, super::TrackedStart::Measured] {
			let dir = super::TrackedDir::new(&[]);
			let spawned = under(
				false,
				|_| refuse_forks(),
				|| {
					// SAFETY: refused; a child it made would end at once.
					let forked = unsafe { libc::fork() };
					if forked == 0 {
						// SAFETY: ends the child without running the host's code.
						unsafe { libc::_exit(0) };
					}
					let mut sp = super::spec(&a, &env, super::NEW);
					sp.cwd = bstr::ByteSlice::as_bstr(dir.root.as_os_str().as_encoded_bytes());
					(forked, start.run(&s, sp, &dir, 9).map_err(|e| e.raw_os_error()))
				},
			);
			assert_eq!(
				spawned.result,
				(-1, Ok(super::ExitStatus::Exited(0))),
				"{start:?}: a fork of the thread's own, then how the program ended"
			);
			assert_eq!(dir.reported(), ["made: - -> new"], "{start:?}");
		}
	}

	/// Failure mode: the thread that serves a tracked program's listener cannot
	/// start (no more threads, or no memory for one), and the program ends with
	/// status 126 before it runs. It runs untracked instead. The spawning
	/// thread is refused new threads once it has the launcher of its spawns.
	#[test]
	fn a_tracked_program_runs_untracked_where_its_supervisor_cannot_start() {
		if !alone("a_tracked_program_runs_untracked_where_its_supervisor_cannot_start") {
			return;
		}
		if !super::super::seccomp::supported() {
			super::say_skip("seccomp tracking is unavailable here");
			return;
		}
		let a = super::sh("echo new > made");
		let env = super::EnvView::default();
		let s = super::spawner(super::Sessions::Detach, Duration::from_millis(100));
		let start = || {
			let dir = super::TrackedDir::new(&[]);
			let mut sp = super::spec(&a, &env, super::NEW);
			sp.cwd = bstr::ByteSlice::as_bstr(dir.root.as_os_str().as_encoded_bytes());
			let run = super::TrackedStart::Plain.run(&s, sp, &dir, 9);
			(run.map_err(|e| e.raw_os_error()), dir.reported())
		};
		let done = under(
			false,
			|_| Filter::default(),
			|| {
				let tracked = start();
				let threads = [Cond::Has(0, libc::CLONE_THREAD as u32)];
				Filter::default()
					.refuse(libc::SYS_clone3, &[], libc::ENOSYS)
					.refuse(libc::SYS_clone, &threads, libc::EAGAIN)
					.install()
					.unwrap();
				let refused = thread::Builder::new().spawn(|| ()).is_err();
				(tracked, refused, start())
			},
		);
		let ran = Ok(super::ExitStatus::Exited(0));
		let made = vec!["made: - -> new".to_owned()];
		assert_eq!(done.result, ((ran, made), true, (ran, Vec::new())));
	}

	/// Failure mode: a spawn that joins a group fails after its program
	/// exec'd (its launcher's unblock and kill refused, with the `EPERM` of a
	/// refused `setpgid`), and is retried as the leader of a group of its
	/// own: the program runs twice. Through the production path
	/// (`vfork_exec`), a program that records each start.
	#[test]
	fn a_join_that_failed_after_the_exec_is_not_retried() {
		use std::{os::unix::process::CommandExt, process::Stdio};

		use bstr::BString;

		/// The group's leader, killed and reaped when dropped, a failed
		/// assertion's unwind included.
		struct Leader(std::process::Child);

		impl Drop for Leader {
			fn drop(&mut self) {
				let _ = self.0.kill();
				let _ = self.0.wait();
			}
		}

		if !alone("a_join_that_failed_after_the_exec_is_not_retried") {
			return;
		}
		let dir = tempfile::tempdir().unwrap();
		let runs = dir.path().join("runs");
		// A group in this session to join. Its stdio is not the test
		// process's pipes, which `alone` reads to their end: a leader left
		// running would hold them, and hide how the test failed.
		let mut leader = std::process::Command::new("/bin/sleep");
		leader.arg("30").process_group(0);
		leader
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null());
		let leader = Leader(leader.spawn().unwrap());
		let pgid = leader.0.id() as c_int;
		let script = format!("echo ran >> '{}'", runs.display());
		let argv = [BString::from("/bin/sh"), BString::from("-c"), BString::from(script)];
		let env = super::EnvView::default();
		let launched = under(
			true,
			|_| refuse_unblock(true),
			|| {
				let prog = super::super::Program {
					path:    b"/bin/sh",
					argv:    &argv,
					env:     &env,
					cwd:     b"/",
					umask:   0o022,
					ign:     super::SigSet::EMPTY,
					rlimits: &[],
					tty:     None,
					closed:  &[],
					image:   None,
					lead:    None,
				};
				super::super::vfork_exec(&prog, &[], super::super::Place::Group(pgid), None)
					.map(|(pid, _)| pid)
			},
		);
		let started = runs_of(&runs);
		drop(leader);
		let err = launched.result.expect_err("spawned");
		assert!(vfork::program_ran(&err), "{err}");
		assert!(launched.launcher_ended, "the launcher did not reap the program and end");
		assert_eq!(started, "ran\n", "the program started again");
		assert_no_child();
	}

	/// Failure mode: a launcher that cannot wait for the child it was to end
	/// (a filter refuses its waits) keeps waiting, never ends, and leaves the
	/// child a zombie. The process's reaper, started with the process's
	/// first launcher here, before the filter, can wait.
	#[test]
	fn a_launcher_whose_waits_are_refused_hands_its_child_to_the_reaper() {
		if !alone("a_launcher_whose_waits_are_refused_hands_its_child_to_the_reaper") {
			return;
		}
		vfork::prepare().unwrap();
		let spawned = spawn_under(&[], true, |_| {
			refuse_unblock(false)
				.refuse(libc::SYS_wait4, &[], REFUSED)
				.refuse(libc::SYS_waitid, &[], REFUSED)
		});
		assert!(
			matches!(spawned.stage(), Some(vfork::Stage::Ran { unended: Some(_) })),
			"{:?}",
			spawned.result
		);
		assert!(spawned.launcher_ended, "the launcher whose waits are refused never ends");
		assert!(childless_within_settle(), "the reaper did not collect the child");
	}

	/// The launcher [`record_reach`] watches for.
	static WATCHED: AtomicI32 = AtomicI32::new(0);

	/// The signals [`WATCHED`] took: bit `n - 1` for signal `n`.
	static REACHED: AtomicU64 = AtomicU64::new(0);

	/// A handler that records a signal [`WATCHED`] took.
	extern "C" fn record_reach(sig: c_int) {
		// SAFETY: plain syscall without arguments.
		let tid = unsafe { libc::syscall(libc::SYS_gettid) } as i32;
		if tid == WATCHED.load(Ordering::Relaxed) {
			REACHED.fetch_or(1 << (sig - 1), Ordering::Relaxed);
		}
	}

	/// The kernel's `struct sigaction` on x86-64 and 64-bit Arm: the
	/// handler, the flags, `sa_restorer` and the mask.
	#[derive(Clone, Copy, Default)]
	#[repr(C)]
	struct Action {
		handler:  usize,
		flags:    u64,
		restorer: usize,
		mask:     u64,
	}

	/// Set the action of `sig` to `new` through the system call, which takes
	/// glibc's own signals too (its `sigaction` refuses them), or only read
	/// it; the action it had.
	fn action(sig: c_int, new: Option<&Action>) -> Action {
		let mut old = Action::default();
		// SAFETY: actions of the kernel's layout, valid for the call, and the
		// kernel's set size.
		let rc = unsafe {
			libc::syscall(
				libc::SYS_rt_sigaction,
				sig,
				new.map_or(ptr::null(), ptr::from_ref),
				&raw mut old,
				size_of::<u64>(),
			)
		};
		assert_eq!(rc, 0, "signal {sig}: {}", io::Error::last_os_error());
		old
	}

	/// Failure mode: an idle launcher leaves an application signal
	/// unblocked (glibc keeps only 32 and 33, so 34 is `SIGRTMIN`): a host
	/// that blocks it on every thread to take it with `sigwait` gets it on
	/// the launcher instead, whose default action ends the process. Or it
	/// blocks its libc's own signals, which glibc's `setuid` waits for each
	/// thread to take. The kernel answers, where `/proc` has no `SigBlk`
	/// line too: every signal is sent to the launcher alone, under a handler
	/// that records the ones it takes.
	#[test]
	fn an_idle_launcher_blocks_every_signal_but_its_libcs() {
		if !alone("an_idle_launcher_blocks_every_signal_but_its_libcs") {
			return;
		}
		// A spawn first: between spawns the launcher has the mask that its
		// unblock after the clone left.
		assert_eq!(vfork::reap(spawn_sh(&[]).unwrap()), Ok(()));
		let launcher = std::fs::read_dir("/proc/self/task")
			.unwrap()
			.filter_map(Result::ok)
			.find(|task| {
				std::fs::read_to_string(task.path().join("comm"))
					.is_ok_and(|comm| comm.trim_end() == "omp-spawn")
			})
			.and_then(|task| task.file_name().to_str()?.parse::<c_int>().ok())
			.expect("a launcher");
		WATCHED.store(launcher, Ordering::Relaxed);
		// The flags and `sa_restorer` with which glibc's `sigaction` has a
		// handler return (x86-64), and every signal blocked while the handler
		// runs, so the launcher's small stack takes one frame at a time.
		let usr1 = action(libc::SIGUSR1, None);
		// SAFETY: a handler that only records; the old action comes back
		// below.
		unsafe {
			libc::signal(libc::SIGUSR1, record_reach as extern "C" fn(c_int) as libc::sighandler_t)
		};
		let handler = Action { mask: !0, ..action(libc::SIGUSR1, None) };
		let mut kept = Vec::new();
		for n in 1..=64 {
			if n != libc::SIGKILL && n != libc::SIGSTOP {
				kept.push((n, action(n, Some(&handler))));
			}
		}
		let pid = std::process::id() as c_int;
		for &(n, _) in &kept {
			// SAFETY: a signal to this process's launcher alone, which takes
			// it with the handler or keeps it pending.
			let rc = unsafe { libc::syscall(libc::SYS_tgkill, pid, launcher, n) };
			assert_eq!(rc, 0, "signal {n}: {}", io::Error::last_os_error());
		}
		// Another spawn: the launcher wakes for it, and takes each signal it
		// does not block before it serves the spawn.
		assert_eq!(vfork::reap(spawn_sh(&[]).unwrap()), Ok(()));
		let reached = REACHED.load(Ordering::Relaxed);
		for (n, old) in &kept {
			action(*n, Some(old));
		}
		action(libc::SIGUSR1, Some(&usr1));
		let libcs = (32..libc::SIGRTMIN()).fold(0u64, |set, n| set | (1 << (n - 1)));
		assert_eq!(reached & (1 << (libc::SIGRTMIN() - 1)), 0, "SIGRTMIN reaches the launcher");
		assert_eq!(reached, libcs, "the signals the idle launcher took: {reached:#x}");
	}

	/// Failure mode: a launcher whose block of the host's signals is refused
	/// starts anyway, and the host's signals reach it between spawns.
	#[test]
	fn a_launcher_that_cannot_block_the_hosts_signals_does_not_start() {
		if !alone("a_launcher_that_cannot_block_the_hosts_signals_does_not_start") {
			return;
		}
		let idle = ptr::from_ref::<u64>(&vfork::IDLE_SIGNALS) as u64;
		let started = under(
			true,
			|_| {
				let setmask = [Cond::Is(0, libc::SIG_SETMASK as u32), Cond::In(1, idle..idle + 8)];
				Filter::default().refuse(libc::SYS_rt_sigprocmask, &setmask, REFUSED)
			},
			vfork::prepare,
		);
		assert_eq!(
			started
				.result
				.as_ref()
				.err()
				.and_then(io::Error::raw_os_error),
			Some(REFUSED),
			"{:?}",
			started.result
		);
		assert!(started.launcher_ended, "the launcher that could not start runs on");
	}

	/// Failure mode: the program starts without a limit its child could not
	/// set, or the child sets it through musl's `setrlimit`, which answers
	/// `prlimit64`'s `ENOSYS` with `__synccall`: the threads' lock, taken in
	/// a child that shares the host's memory.
	#[test]
	fn a_refused_limit_fails_the_spawn() {
		if !alone("a_refused_limit_fails_the_spawn") {
			return;
		}
		let no_core = [(libc::RLIMIT_CORE, libc::rlimit { rlim_cur: 0, rlim_max: 0 })];
		let filter = Filter::default().refuse(libc::SYS_prlimit64, &[], libc::ENOSYS);
		let spawned = spawn_under(&no_core, false, |_| filter);
		assert_eq!(spawned.errno(), Some(libc::ENOSYS), "{:?}", spawned.result);
		assert_eq!(spawned.stage(), Some(vfork::Stage::Child(vfork::Step::Limits)));
		assert_eq!(spawned.mask, THREAD_MASK, "the spawning thread's mask");
		assert_no_child();
	}

	/// Signals [`interrupted`] took.
	static INTERRUPTIONS: AtomicUsize = AtomicUsize::new(0);

	/// A handler that counts its signals.
	extern "C" fn interrupted(_: c_int) {
		INTERRUPTIONS.fetch_add(1, Ordering::Relaxed);
	}

	/// Failure mode: a reap that a signal interrupts gives the child up
	/// unreaped (a zombie per failed spawn), a reap whose wait fails
	/// otherwise counts the child as reaped and drops it, or the reap of a
	/// child another waiter took fails.
	#[test]
	fn a_reap_waits_through_signals_and_keeps_a_child_its_refused_wait_left() {
		if !alone("a_reap_waits_through_signals_and_keeps_a_child_its_refused_wait_left") {
			return;
		}
		// Without `SA_RESTART`: the signal interrupts the wait.
		// SAFETY: sigaction is plain data, valid zeroed; the handler only
		// counts.
		unsafe {
			let mut action = std::mem::zeroed::<libc::sigaction>();
			action.sa_sigaction = interrupted as extern "C" fn(c_int) as libc::sighandler_t;
			libc::sigemptyset(&raw mut action.sa_mask);
			assert_eq!(libc::sigaction(libc::SIGUSR1, &raw const action, ptr::null_mut()), 0);
		}
		let mut sleeper = std::process::Command::new("/bin/sleep");
		let sleeper = sleeper.arg("0.5").spawn().unwrap();
		let pid = sleeper.id() as c_int;
		// SAFETY: no arguments.
		let waiting = unsafe { libc::pthread_self() };
		let done = AtomicBool::new(false);
		let reaped = thread::scope(|scope| {
			scope.spawn(|| {
				while !done.load(Ordering::Acquire) {
					// SAFETY: a signal to a thread that outlives this scope.
					unsafe { libc::pthread_kill(waiting, libc::SIGUSR1) };
					thread::sleep(Duration::from_millis(20));
				}
			});
			let reaped = vfork::reap(pid);
			done.store(true, Ordering::Release);
			reaped
		});
		assert_eq!(reaped, Ok(()));
		assert!(INTERRUPTIONS.load(Ordering::Relaxed) > 0, "no signal interrupted the wait");
		assert_no_child();
		assert_eq!(vfork::reap(pid), Ok(()), "the reap of a child another waiter took");
		drop(sleeper);
		let ran = std::process::Command::new("/bin/true").spawn().unwrap();
		let pid = ran.id() as c_int;
		let refused = thread::scope(|scope| {
			scope
				.spawn(|| {
					let filter = Filter::default().refuse(libc::SYS_wait4, &[], REFUSED);
					filter.install().expect("the filter installs");
					vfork::reap(pid)
				})
				.join()
				.unwrap()
		});
		assert_eq!(refused, Err(REFUSED));
		assert!(exits_unreaped(pid), "the refused reap gave the child up");
		assert_eq!(vfork::reap(pid), Ok(()));
		assert_no_child();
		drop(ran);
	}
}

#[test]
fn umask_probe_preserves_concurrent_file_creation_mask() {
	use std::{
		os::unix::fs::{OpenOptionsExt, PermissionsExt},
		sync::atomic::{AtomicBool, Ordering},
	};

	const MARKER: &str = "PI_SHELL_UMASK_PROBE_CHILD";
	if std::env::var_os(MARKER).is_none() {
		let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
		cmd.args([
			"--exact",
			"sys::spawn::unix::tests::umask_probe_preserves_concurrent_file_creation_mask",
		])
		.env(MARKER, "1");
		// SAFETY: this runs after fork, before exec, and changes only the
		// isolated test subprocess's mask.
		unsafe {
			cmd.pre_exec(|| {
				libc::umask(0o077);
				Ok(())
			});
		}
		let output = cmd.output().unwrap();
		assert!(
			output.status.success(),
			"isolated probe test failed: {}{}",
			String::from_utf8_lossy(&output.stdout),
			String::from_utf8_lossy(&output.stderr)
		);
		assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"), "child ran no test");
		return;
	}

	// The first read probes (forks, off Linux) while the main thread creates
	// files; every later read is the cached mask.
	let dir = tempfile::tempdir().unwrap();
	let done = Arc::new(AtomicBool::new(false));
	let probing = Arc::clone(&done);
	let start = Arc::new(std::sync::Barrier::new(2));
	let probe_start = Arc::clone(&start);
	let probe = thread::spawn(move || {
		probe_start.wait();
		assert_eq!(process_umask(), Some(0o077));
		while !probing.load(Ordering::Relaxed) {
			assert_eq!(process_umask(), Some(0o077));
		}
	});
	start.wait();
	let mut wrong_modes = Vec::new();
	for n in 0..2000 {
		let path = dir.path().join(n.to_string());
		let file = std::fs::OpenOptions::new()
			.write(true)
			.create_new(true)
			.mode(0o666)
			.open(path)
			.unwrap();
		let mode = file.metadata().unwrap().permissions().mode() & 0o777;
		if mode != 0o600 {
			wrong_modes.push(mode);
		}
	}
	done.store(true, Ordering::Relaxed);
	probe.join().unwrap();
	assert_eq!(process_umask(), Some(0o077), "the process mask changed");
	let after = std::fs::OpenOptions::new()
		.write(true)
		.create_new(true)
		.mode(0o666)
		.open(dir.path().join("after"))
		.unwrap();
	assert_eq!(after.metadata().unwrap().permissions().mode() & 0o777, 0o600);
	assert!(wrong_modes.is_empty(), "concurrent files had wrong modes: {wrong_modes:?}");

	// This subprocess runs only this test. Change its own mask after the
	// reader thread joined, then restore it before checking the result: a
	// read after the first one must not probe again.
	// SAFETY: umask cannot fail; neither call affects the parent process.
	let previous = unsafe { libc::umask(0o027) };
	let read = process_umask();
	// SAFETY: restore the mask returned above in this isolated subprocess.
	unsafe { libc::umask(previous) };
	assert_eq!(read, Some(0o077), "the mask was probed again instead of cached");
}

#[test]
fn umask_reaches_the_child_on_both_paths() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let state = State::new(None);
	let host = process_umask().unwrap();
	let a = sh("umask");
	for mask in [host, 0o027] {
		assert_eq!(state.umask() == Some(mask), mask == host);
		let out = MemFile::default();
		let mut sp = spec(&a, &env, NEW);
		sp.umask = mask;
		sp.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
		let mut p = s.spawn(sp).unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Exited(0));
		assert_eq!(out.captured().trim(), format!("{mask:04o}").as_bytes());
	}
}

/// What `posix_spawn` cannot express must not `fork` the host either: that
/// copies its page tables, which stalls a host that holds a lot of memory.
/// On Linux the per-thread launcher starts such a program without a fork.
#[cfg(target_os = "linux")]
#[test]
fn starts_do_not_fork_the_host() {
	thread_local!(static FORKS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) });
	// Runs in the thread that forks, so other tests do not count.
	extern "C" fn count() {
		FORKS.with(|n| n.set(n.get() + 1));
	}
	// SAFETY: the handler only touches a const-initialized thread local.
	assert_eq!(unsafe { libc::pthread_atfork(Some(count), None, None) }, 0);
	let env = EnvView::default();
	let a = sh("exit 7");
	let mut sp = spec(&a, &env, NEW);
	sp.umask = if sp.umask == 0o077 { 0o027 } else { 0o077 };
	let s = NativeSpawner::default();
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(7));
	assert_eq!(FORKS.get(), 0);
}

#[test]
fn rlimits_reach_the_child_and_unknown_resources_are_skipped() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let (_, hard) = crate::sys::rlimit::get(Rlimit::Nofile).unwrap();
	// FreeBSD-only `Swap` exists nowhere here: skipped, not an error.
	let limits = [(Rlimit::Swap, Some(1), Some(1)), (Rlimit::Nofile, Some(64), hard)];
	let a = sh("ulimit -n");
	let out = MemFile::default();
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
	sp.rlimits = &limits;
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(out.captured().trim(), b"64");
	assert_eq!(
		crate::sys::rlimit::get(Rlimit::Nofile).unwrap().1,
		hard,
		"the host's limits are untouched"
	);
}

#[test]
fn an_impossible_rlimit_fails_the_spawn_with_the_os_error() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let (soft, _) = crate::sys::rlimit::get(Rlimit::Nofile).unwrap();
	let soft = soft.unwrap();
	// Soft above hard: EINVAL from setrlimit in the child.
	let limits = [(Rlimit::Nofile, Some(soft), Some(soft - 1))];
	let a = argv(&["/usr/bin/true"]);
	let mut sp = spec(&a, &env, NEW);
	sp.rlimits = &limits;
	let err = s.spawn(sp).err().expect("setrlimit refuses soft > hard");
	assert_eq!(err.raw_os_error(), Some(libc::EINVAL), "{err}");
}

/// A reused descriptor map must not reuse another command's working directory.
#[test]
fn consecutive_spawns_apply_their_current_cwd() {
	let s = NativeSpawner::default();
	let env = EnvView::default();
	for cwd in ["/", "/usr", "/"] {
		let a = sh(&format!("test . -ef {cwd}"));
		let mut sp = spec(&a, &env, NEW);
		sp.cwd = cwd.as_bytes().as_bstr();
		let mut p = s.spawn(sp).unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Exited(0), "{cwd}");
	}
}

/// Cached C environments must track changes, deletion, and recovery after
/// rejecting an invalid command environment.
#[test]
fn consecutive_spawns_receive_their_current_environment() {
	let s = NativeSpawner::default();
	for (value, script) in [
		(Some("first"), r#"test "$SPAWN_CACHE" = first"#),
		(Some("second"), r#"test "$SPAWN_CACHE" = second"#),
		(None, r#"test "${SPAWN_CACHE+x}" != x"#),
	] {
		let pairs = value
			.into_iter()
			.map(|v| ("SPAWN_CACHE".into(), v.into()))
			.collect();
		let env = EnvView::new(pairs);
		let a = sh(script);
		for _ in 0..2 {
			let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
			assert_eq!(wait(&mut p), ExitStatus::Exited(0));
		}
	}
	let a = sh(r#"test "$SPAWN_CACHE" = recovered"#);
	let invalid = EnvView::new(vec![("SPAWN_CACHE".into(), BString::from(b"bad\0value"))]);
	assert_eq!(s.spawn(spec(&a, &invalid, NEW)).err().unwrap().kind(), io::ErrorKind::InvalidInput);
	let env = EnvView::new(vec![("SPAWN_CACHE".into(), "recovered".into())]);
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
}

#[test]
fn cwd_env_and_argv0_reach_the_child() {
	let s = NativeSpawner::default();
	let env = EnvView::new(vec![(BString::from("FOO"), BString::from("b a r"))]);
	let a = argv(&["/bin/sh", "-c", "cd -P . && pwd; printf '%s|%s\\n' \"$FOO\" \"$0\"", "name0"]);
	let out = MemFile::default();
	let mut sp = spec(&a, &env, NEW);
	sp.cwd = b"/usr".as_bstr();
	sp.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(out.captured(), b"/usr\nb a r|name0\n");
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn missing_spawn_chdir_uses_the_linux_path_with_the_requested_cwd() {
	// Linux no longer needs glibc's optional addchdir extension: the vfork child
	// changes cwd itself.
	let s = NativeSpawner::default();
	let env = EnvView::default();
	let a = argv(&["/bin/pwd"]);
	let out = MemFile::default();
	let mut sp = spec(&a, &env, NEW);
	sp.cwd = b"/usr".as_bstr();
	sp.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(out.captured(), b"/usr\n");
}

#[test]
fn extra_fds_are_passed_to_the_child() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let pumped = MemFile::default();
	let path = std::env::temp_dir().join(format!("obash-extra-{}", std::process::id()));
	let direct = std::fs::File::create(&path).unwrap();
	let a = sh("echo pumped >&5; echo direct >&7; read x <&5; echo \"got $x\" >&7");
	let mut sp = spec(&a, &env, NEW);
	let duplex = MemFile { input: MemFile::feed(b"back\n").input, ..pumped.clone() };
	sp.extra_fds = vec![
		(5, StdioSpec::File(Box::new(duplex))),
		(7, StdioSpec::File(Box::new(crate::sys::StdFile::new(direct)))),
	];
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(pumped.captured(), b"pumped\n", "fd 5 pumped both ways over a socket pair");
	assert_eq!(std::fs::read(&path).unwrap(), b"direct\ngot back\n", "fd 7 passed through");
	std::fs::remove_file(&path).unwrap();
}

/// Failure mode: a stream the spec closes (`>&-`) is still open in the
/// program, which then writes into the null device instead of failing.
#[test]
fn a_closed_stream_is_closed_in_the_child() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let err = MemFile::default();
	let a = sh("if [ -e /dev/fd/1 ]; then echo open >&2; else echo closed >&2; fi");
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, StdioSpec::Closed, err.boxed()];
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(err.captured(), b"closed\n");
}

/// bash hands one kernel pipe to every process that inherits a procsub fd.
/// `cat < <(…)` holds it as fd 0 and fd 63; in `diff <(a) <(b)`, `b` holds
/// `a`'s fd 63 without reading it. A pump per handoff would race for the
/// bytes and lose what it took into a pipe nobody reads (varenv8, shopt1).
#[test]
fn one_engine_reader_feeds_every_external_it_is_handed_to() {
	let env = EnvView::default();
	let spawner = NativeSpawner::default();
	let data = b"line1\nline2\n";

	// Same object on fd 0 and fd 63 of one external.
	let sub = crate::bash::FdRef::from_file(Box::new(MemFile::reader(data)));
	let out = MemFile::default();
	let cat = argv(&["/bin/cat"]);
	let mut both = spec(&cat, &env, NEW);
	both.stdio = [StdioSpec::Pipe(sub.clone()), out.boxed(), StdioSpec::Null];
	both.extra_fds = vec![(63, StdioSpec::Pipe(sub))];
	let mut child = spawner.spawn(both).unwrap();
	assert_eq!(wait(&mut child), ExitStatus::Exited(0));
	assert_eq!(out.captured(), data, "fd 63 took nothing from stdin");

	// A bystander inherits the object first and never reads it; the reader
	// spawned after it still gets everything.
	let sub = crate::bash::FdRef::from_file(Box::new(MemFile::reader(data)));
	let sleep = argv(&["/bin/sleep", "30"]);
	let mut idle = spec(&sleep, &env, NEW);
	idle.extra_fds = vec![(63, StdioSpec::Pipe(sub.clone()))];
	let mut bystander = spawner.spawn(idle).unwrap();
	thread::sleep(Duration::from_millis(50));
	let out = MemFile::default();
	let by_path = sh("cat /dev/fd/63");
	let mut reader = spec(&by_path, &env, NEW);
	reader.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
	reader.extra_fds = vec![(63, StdioSpec::Pipe(sub))];
	let mut child = spawner.spawn(reader).unwrap();
	assert_eq!(wait(&mut child), ExitStatus::Exited(0));
	assert_eq!(out.captured(), data, "the bystander's copy stole nothing");
	bystander.signal(Signal::Kill).unwrap();
	assert_eq!(wait(&mut bystander), ExitStatus::Signaled(Signal::Kill));
}

/// `cat <(echo hi)` / `tee >(cat)`: the external opens the substitution by
/// path. Linux reopens `/dev/fd/N` through `/proc`, which works for a pipe
/// but fails with ENXIO for a socket, so one-way extra fds must be pipes.
#[test]
fn one_way_extra_fds_can_be_opened_by_path() {
	let env = EnvView::default();
	let s = NativeSpawner::default();
	let (sub_out, out) = (MemFile::writer(), MemFile::default());
	let a = sh("cat /dev/fd/63; echo to-sub > /dev/fd/62");
	let mut sp = spec(&a, &env, NEW);
	sp.stdio = [StdioSpec::Null, out.boxed(), StdioSpec::Null];
	sp.extra_fds = vec![
		(63, StdioSpec::File(Box::new(MemFile::reader(b"hi\n")))),
		(62, StdioSpec::File(Box::new(sub_out.clone()))),
	];
	let mut p = s.spawn(sp).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(0));
	assert_eq!(out.captured(), b"hi\n", "read end reopened by path");
	assert_eq!(sub_out.captured(), b"to-sub\n", "write end reopened by path");
}

#[test]
fn leftovers_lists_and_kills_processes_that_outlive_their_command() {
	let env = EnvView::default();
	for sessions in [Sessions::Detach, Sessions::Share] {
		let s = spawner(sessions, Duration::from_secs(2));
		// The background sleep outlives sh in sh's group and session.
		let a = sh("/bin/sleep 30 & exit 0");
		let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
		assert_eq!(wait(&mut p), ExitStatus::Exited(0));
		drop(p);
		// The background child shows the shell's name until it has exec'd.
		let mut left = Vec::new();
		until("background sleep exec'd", || {
			left = s.leftovers().unwrap();
			left.len() == 1 && left[0].name == "sleep"
		});
		let killed = s.kill_leftovers().unwrap();
		assert_eq!(killed, left);
		until("leftover gone", || s.leftovers().unwrap().is_empty());
	}
}

/// A session can outlive its leader's group. Periodic registry sweeps must
/// retain its survivor.
#[cfg(target_os = "linux")]
#[test]
fn leftovers_retain_a_session_that_outlives_its_leaders_group() {
	let env = EnvView::default();
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let a = sh("exec /usr/bin/perl -e '$SIG{HUP} = $SIG{TERM} = q(IGNORE); use POSIX (); my \
	            $child = fork(); defined($child) or die; if ($child == 0) { POSIX::setpgid(0, 0) \
	            == 0 or die; kill(q(STOP), $$); sleep 600; exit 0; } kill(q(STOP), $$); exit 0'");
	let mut leader = s.spawn(spec(&a, &env, NEW)).unwrap();
	let session = leader.pid() as i32;
	let _leader_cleanup = KillOnDrop(proc::info(session).unwrap());
	// exec keeps the survivor a direct child of the session leader.
	let hidden = KillOnDrop(child_of(session));
	until("survivor stopped in another group and leader stopped", || {
		proc::info(hidden.0.pid)
			.is_some_and(|p| p.state == ProcState::Stopped && p.sid == session && p.pgid == p.pid)
			&& proc::info(session).is_some_and(|p| p.state == ProcState::Stopped)
	});
	leader.signal(Signal::Cont).unwrap();
	assert_eq!(wait(&mut leader), ExitStatus::Exited(0));
	drop(leader);
	assert!(!super::group_alive(session), "the session leader's group is gone");

	let churn = argv(&["/bin/true"]);
	let sweep = || {
		// Real spawns cross record()'s threshold, not just leftovers()'s scan.
		for _ in 0..super::SWEEP {
			let mut p = s.spawn(spec(&churn, &env, NEW)).unwrap();
			assert_eq!(wait(&mut p), ExitStatus::Exited(0));
		}
	};
	sweep();
	let left = s.leftovers().unwrap();
	assert_eq!(left.len(), 1, "{left:?}");
	assert_eq!((left[0].pid, left[0].group), (hidden.0.pid as u32, session as u32));
	assert_eq!(s.kill_leftovers().unwrap(), left);
	until("session survivor killed", || gone(hidden.0.pid));
	assert!(s.leftovers().unwrap().is_empty());
}

/// A spawner whose externals a [`Parker`](crate::sys::Parker) waits for.
#[cfg(target_os = "linux")]
fn parked_spawner(grace: Duration) -> NativeSpawner {
	NativeSpawner::new(SpawnConfig {
		grace,
		sessions: Sessions::Inherit,
		exits: crate::sys::Exits::Park,
		umask: None,
		warm_python: false,
	})
}

/// Drive `p` as `obash` does: poll with the parker's waker, park in
/// between. The park's timeout is only how long it sleeps before polling
/// again; the exit is what ends the wait.
#[cfg(target_os = "linux")]
fn wait_parked(parker: &mut crate::sys::Parker, p: &mut Box<dyn ExtProc>) -> ExitStatus {
	let waker = parker.waker().clone();
	let mut cx = Context::from_waker(&waker);
	loop {
		if let Poll::Ready(s) = p.poll_wait(&mut cx) {
			return s;
		}
		parker.park(POLL);
	}
}

/// The exit itself ends the park (a pidfd in the poll set): the park's own
/// [`POLL`] timeout is past the runner's bound, so a park the exit did not
/// wake fails the test. No waiter thread is involved; the status is exact
/// and the process is reaped once its `ExtProc` is dropped.
#[cfg(target_os = "linux")]
#[test]
fn a_parked_external_wakes_the_parker_at_its_exit() {
	let env = EnvView::default();
	let s = parked_spawner(Duration::from_secs(2));
	let mut parker = crate::sys::Parker::new();
	for (script, status) in [
		("sleep 0.2; exit 5", ExitStatus::Exited(5)),
		("kill -KILL $$", ExitStatus::Signaled(Signal::Kill)),
	] {
		let a = sh(script);
		let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
		let pid = p.pid() as i32;
		assert_eq!(wait_parked(&mut parker, &mut p), status, "{script}");
		assert!(proc::info(pid).is_some(), "unreaped while the ExtProc lives");
		drop(p);
		assert!(proc::info(pid).is_none(), "reaped on drop");
	}
}

/// Parked externals deliver their output before they complete, and many at
/// once each get their own exit.
#[cfg(target_os = "linux")]
#[test]
fn parked_externals_deliver_output_and_their_own_exits() {
	let env = EnvView::default();
	let s = parked_spawner(Duration::from_secs(2));
	let mut parker = crate::sys::Parker::new();
	let outs: Vec<MemFile> = (0..6).map(|_| MemFile::default()).collect();
	// All six run until released, then end at once.
	let mut hold = Hold::default();
	let scripts: Vec<Vec<BString>> = (0..6)
		.map(|i| sh(&format!("read x; printf out{i}; exit {i}")))
		.collect();
	let mut running: Vec<_> = scripts
		.iter()
		.zip(&outs)
		.map(|(a, out)| {
			let mut sp = spec(a, &env, NEW);
			sp.stdio = [hold.stdin(), out.boxed(), StdioSpec::Null];
			s.spawn(sp).unwrap()
		})
		.collect();
	hold.release();
	for (i, p) in running.iter_mut().enumerate().rev() {
		assert_eq!(wait_parked(&mut parker, p), ExitStatus::Exited(i32::try_from(i).unwrap()));
		assert_eq!(outs[i].captured(), format!("out{i}").as_bytes());
	}
	drop(running);
	assert!(s.leftovers().unwrap().is_empty());
}

/// Abandoned while running, a parked external is escalated and then reaped
/// by a waiter; without any parker its exit is still observed.
#[cfg(target_os = "linux")]
#[test]
fn parked_externals_are_reaped_after_abandon_and_work_without_a_parker() {
	let env = EnvView::default();
	let s = parked_spawner(Duration::from_millis(300));
	let parker = crate::sys::Parker::new();
	let a = sh(&format!("trap '' TERM; exec {} 30", crate::testkit::child::on_path("sleep")));
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	let pid = p.pid() as i32;
	let waker = parker.waker().clone();
	assert!(p.poll_wait(&mut Context::from_waker(&waker)).is_pending());
	until("exec'd", || proc::info(pid).is_some_and(|i| i.name == "sleep"));
	drop(p);
	until("killed and reaped", || proc::info(pid).is_none());
	drop(parker);

	let a = sh("exit 7");
	let mut p = s.spawn(spec(&a, &env, NEW)).unwrap();
	assert_eq!(wait(&mut p), ExitStatus::Exited(7));
}

/// A new pseudo-terminal, no process's controlling terminal: the master
/// and the slave.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn pty() -> (std::os::fd::OwnedFd, std::os::fd::OwnedFd) {
	use std::os::fd::{FromRawFd as _, OwnedFd};

	let (mut master, mut slave) = (-1, -1);
	// SAFETY: openpty fills two new descriptors; the null pointers ask for
	// no name and the default modes and size.
	let opened = unsafe {
		libc::openpty(
			&raw mut master,
			&raw mut slave,
			std::ptr::null_mut(),
			std::ptr::null_mut(),
			std::ptr::null_mut(),
		)
	};
	assert_eq!(opened, 0, "openpty: {}", io::Error::last_os_error());
	// SAFETY: openpty returned both descriptors; nothing else owns them.
	unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) }
}

/// Where process `pid` runs: its parent, session and group, the major and
/// minor numbers of its controlling terminal (`None`: none) and that
/// terminal's foreground group (`/proc/PID/stat`).
#[cfg(target_os = "linux")]
fn placed(pid: i32) -> (i32, i32, i32, Option<(u32, u32)>, i32) {
	let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
	// After the name: state, ppid, pgrp, session, tty_nr, tpgid.
	let after = &stat[stat.rfind(')').unwrap() + 2..];
	let fields: Vec<&str> = after.split(' ').collect();
	let number = |n: usize| -> i32 { fields[n].parse().unwrap() };
	let tty = number(4).cast_unsigned();
	let terminal =
		(tty != 0).then_some(((tty >> 8) & 0xfff, (tty & 0xff) | ((tty >> 12) & 0xf_ff00)));
	(number(1), number(3), number(2), terminal, number(5))
}

/// The major and minor numbers of terminal `fd`.
#[cfg(target_os = "linux")]
fn device_of(fd: std::os::fd::RawFd) -> (u32, u32) {
	// SAFETY: stat is plain data, valid zeroed.
	let mut st: libc::stat = unsafe { std::mem::zeroed() };
	// SAFETY: a valid buffer for the call.
	assert_eq!(unsafe { libc::fstat(fd, &raw mut st) }, 0, "fstat");
	(libc::major(st.st_rdev), libc::minor(st.st_rdev))
}

/// The major and minor numbers of a macOS device number.
#[cfg(target_os = "macos")]
fn numbers(dev: u32) -> (u32, u32) {
	((dev >> 24) & 0xff, dev & 0xff_ffff)
}

/// As the Linux one, from `proc_pidinfo(PROC_PIDTBSDINFO)` and `getsid`.
#[cfg(target_os = "macos")]
fn placed(pid: i32) -> (i32, i32, i32, Option<(u32, u32)>, i32) {
	// SAFETY: proc_bsdinfo is plain data, valid zeroed.
	let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
	let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
	// SAFETY: a valid buffer of `size` bytes.
	let got =
		unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
	assert_eq!(got, size, "proc_pidinfo {pid}: {}", io::Error::last_os_error());
	// SAFETY: plain syscall.
	let sid = unsafe { libc::getsid(pid) };
	// `NODEV`: no controlling terminal.
	let terminal = (info.e_tdev != u32::MAX).then(|| numbers(info.e_tdev));
	let foreground = if terminal.is_some() {
		info.e_tpgid as i32
	} else {
		-1
	};
	(info.pbi_ppid as i32, sid, info.pbi_pgid as i32, terminal, foreground)
}

/// As the Linux one.
#[cfg(target_os = "macos")]
fn device_of(fd: std::os::fd::RawFd) -> (u32, u32) {
	// SAFETY: stat is plain data, valid zeroed.
	let mut st: libc::stat = unsafe { std::mem::zeroed() };
	// SAFETY: a valid buffer for the call.
	assert_eq!(unsafe { libc::fstat(fd, &raw mut st) }, 0, "fstat");
	numbers(st.st_rdev as u32)
}

/// The next stop, continue or exit of `p`.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn event(p: &mut Box<dyn ExtProc>) -> crate::bash::ProcEvent {
	let waker = Waker::from(Arc::new(Unpark(thread::current())));
	let mut cx = Context::from_waker(&waker);
	loop {
		if let Poll::Ready(e) = p.poll_event(&mut cx) {
			return e;
		}
		thread::park_timeout(Duration::from_millis(50));
	}
}

/// A `zpty` command's session (`session::lead`): an external spawned with
/// its pty as [`SpawnSpec::ctty`] starts in the leader's session and
/// process group, with the pty as its controlling terminal and that group
/// its foreground (zsh's zpty child: `setsid`, then `TIOCSCTTY`), on the
/// vfork path and on the fork path (redirections). Its stop, its continue
/// and its exact exit status come back as for any spawn: it stays this
/// process's child on Linux; on macOS it is the child of the session's
/// helper, which reports them. Controls in the same run: a plain spawn
/// beside it, and the same spawn once the leader ended, each lead a session
/// of their own without a terminal.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_pty_sessions_externals_run_on_its_terminal() {
	use std::os::fd::AsRawFd as _;

	use crate::bash::ProcEvent;

	let (_master, slave) = pty();
	let tty = slave.as_raw_fd();
	// The child goes on after its continue only once the test has seen
	// the continue (the file `GO`): a continue the child's exit follows
	// at once can be overtaken by the exit's report.
	let dir = tempfile::tempdir().unwrap();
	let go = dir.path().join("go");
	let env = EnvView::new(vec![(
		BString::from("GO"),
		BString::from(go.to_str().expect("a UTF-8 temp path")),
	)]);
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let session = crate::sys::spawn::lead_pty(tty).expect("a leader for the pty");
	// SAFETY: getpid takes nothing.
	let ours = unsafe { libc::getpid() };
	let a = sh(r#"kill -STOP $$; until [ -e "$GO" ]; do sleep 0.01; done; rm -f "$GO"; exit 7"#);
	let redirs = ChildRedirs {
		list:      vec![ChildRedir::Close { fd: 9 }],
		exec_diag: BString::from("test: /bin/sh: "),
	};
	// Its stop, its continue and its exit.
	let ends = |p: &mut Box<dyn ExtProc>, route: &str| {
		assert_eq!(event(p), ProcEvent::Stopped(Signal::Stop), "{route}");
		// SAFETY: a signal to our stopped child.
		unsafe { libc::kill(p.pid() as i32, libc::SIGCONT) };
		assert_eq!(event(p), ProcEvent::Continued, "{route}");
		std::fs::write(&go, b"").unwrap();
		assert_eq!(event(p), ProcEvent::Exited(ExitStatus::Exited(7)), "{route}");
	};
	let mut leader = None;
	for (route, redirs) in [("vfork", None), ("fork with redirections", Some(redirs))] {
		let mut sp = spec(&a, &env, NEW);
		sp.ctty = Some(OsHandle(tty as u64));
		sp.redirs = redirs;
		let mut p = s.spawn(sp).unwrap();
		let (ppid, sid, pgid, terminal, foreground) = placed(p.pid() as i32);
		let sid = *leader.get_or_insert(sid);
		// On macOS the helper, the session's leader, is the parent.
		let parent = if cfg!(target_os = "macos") { sid } else { ours };
		assert_eq!(
			(ppid, pgid, terminal, foreground),
			(parent, sid, Some(device_of(tty)), sid),
			"{route}: the parent, the group, the terminal and its foreground group"
		);
		assert!(
			sid != our_sid() && sid != p.pid() as i32,
			"{route}: not the leader's session: {sid}"
		);
		ends(&mut p, route);
	}
	let mut plain = s.spawn(spec(&a, &env, NEW)).unwrap();
	let pid = plain.pid() as i32;
	assert_eq!(placed(pid), (ours, pid, pid, None, -1), "a plain spawn beside the session");
	ends(&mut plain, "plain");
	drop(session);
	let mut sp = spec(&a, &env, NEW);
	sp.ctty = Some(OsHandle(tty as u64));
	let mut late = s.spawn(sp).unwrap();
	let pid = late.pid() as i32;
	assert_eq!(placed(pid), (ours, pid, pid, None, -1), "the same spawn once the leader ended");
	ends(&mut late, "after the leader");
}

/// A spawn of `argv` with pty `tty` as its controlling terminal.
#[cfg(target_os = "macos")]
fn on_pty<'a>(argv: &'a [BString], env: &'a EnvView, tty: i32) -> SpawnSpec<'a> {
	let mut sp = spec(argv, env, NEW);
	sp.ctty = Some(OsHandle(tty as u64));
	sp
}

/// macOS: the helper of a `zpty` command's session, killed while its
/// program runs, takes the program's status with it (the program is its
/// child): the wait reports 127 at once, where it would otherwise wait for
/// a report that never comes, and [`ExtProc::lost`] names the loss; the
/// next spawn on the pty leads a session of its own. Controls in the same
/// run: the same spawn before the kill reports its own status and no loss.
#[cfg(target_os = "macos")]
#[test]
fn a_killed_pty_helper_names_its_programs_lost_statuses() {
	use std::os::fd::AsRawFd as _;

	let (_master, slave) = pty();
	let tty = slave.as_raw_fd();
	let env = EnvView::default();
	let s = spawner(Sessions::Detach, Duration::from_secs(2));
	let session = crate::sys::spawn::lead_pty(tty).expect("a helper for the pty");
	// SAFETY: getpid takes nothing.
	let ours = unsafe { libc::getpid() };
	let seven = sh("exit 7");
	let mut before = s.spawn(on_pty(&seven, &env, tty)).unwrap();
	let (helper, ..) = placed(before.pid() as i32);
	assert_eq!((wait(&mut before), before.lost()), (ExitStatus::Exited(7), None), "before the kill");
	// It outlives the helper: the kernel's `SIGHUP` at the leader's end is
	// ignored.
	let lasting = sh("trap '' HUP; sleep 20");
	let mut p = s.spawn(on_pty(&lasting, &env, tty)).unwrap();
	let pid = p.pid() as i32;
	// SAFETY: a signal to the helper, a child of ours.
	unsafe { libc::kill(helper, libc::SIGKILL) };
	let start = Instant::now();
	let status = wait(&mut p);
	let waited = start.elapsed();
	// SAFETY: a signal to the orphan, still running (it sleeps 20 s).
	unsafe { libc::kill(pid, libc::SIGKILL) };
	assert_eq!(
		(status, p.lost().as_deref()),
		(
			ExitStatus::Exited(127),
			Some("the helper that led its terminal's session ended: its exit status is lost")
		),
		"after the kill"
	);
	assert!(waited < Duration::from_secs(10), "the wait took {waited:?}");
	let mut late = s.spawn(on_pty(&seven, &env, tty)).unwrap();
	let pid = late.pid() as i32;
	assert_eq!(placed(pid), (ours, pid, pid, None, -1), "the next spawn on the pty");
	assert_eq!(wait(&mut late), ExitStatus::Exited(7));
	drop(session);
}
