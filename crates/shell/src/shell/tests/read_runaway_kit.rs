#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "helpers shared by the read_runaway rows; each branch builds only some rows"
)]
//! Helpers of the `read_runaway_*` rows beside those of `read_runaway_rest`:
//! fixture files, the peak resident set on each platform, a run whose
//! memory a watchdog bounds, a check that a cost grows linearly, and the
//! process of its own each row runs in ([`alone`]).

#![allow(
	clippy::disallowed_methods,
	reason = "test fixtures and /proc reads, not command input the shell holds"
)]

use std::{
	io::Write as _,
	path::Path,
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicUsize, Ordering},
	},
};

use super::{
	read_runaway_rest::{INPUT_MAX, Ran, TOO_LONG, number_after, run_bounded, shown},
	*,
};
use crate::cancel::AbortReason;

/// A fixture file written in pieces.
pub(super) struct Fixture(std::io::BufWriter<fs::File>);

impl Fixture {
	/// Create (or empty) `dir/name`.
	pub(super) fn create(dir: &Path, name: &str) -> Self {
		let file = fs::File::create(dir.join(name)).expect("create fixture");
		Self(std::io::BufWriter::with_capacity(1 << 20, file))
	}

	/// `pattern`, `count` times.
	pub(super) fn repeat(mut self, pattern: &[u8], count: usize) -> Self {
		let per = ((1 << 20) / pattern.len()).max(1);
		let chunk = pattern.repeat(per);
		let mut left = count;
		while left > 0 {
			let n = left.min(per);
			self
				.0
				.write_all(&chunk[..n * pattern.len()])
				.expect("write fixture");
			left -= n;
		}
		self
	}

	/// `bytes` once.
	pub(super) fn bytes(mut self, bytes: &[u8]) -> Self {
		self.0.write_all(bytes).expect("write fixture");
		self
	}

	/// Flush and close the file.
	pub(super) fn done(self) {
		drop(self.0.into_inner().expect("flush fixture"));
	}
}

/// `dir/name`: `size` NUL bytes and nothing else, made by setting the
/// length (sparse where the filesystem can be).
pub(super) fn zeros(dir: &Path, name: &str, size: usize) {
	let file = fs::File::create(dir.join(name)).expect("create zeros");
	file.set_len(size as u64).expect("size zeros");
}

/// The length of [`sparse`]'s file: 1 TiB, far more than an in-process
/// reader gets through in the minutes a row may run, and no disk space.
pub(super) const SPARSE_LEN: u64 = 1 << 40;

/// `dir/name`: [`SPARSE_LEN`] NUL bytes in a sparse file, a regular file
/// that is always ready on every platform, with no byte written. Setting
/// the length leaves a hole on unix filesystems; on Windows the file is
/// marked sparse first ([`set_sparse`]), so NTFS reserves no clusters for
/// the length and reads it as zeros.
pub(super) fn sparse(dir: &Path, name: &str) {
	let file = fs::File::create(dir.join(name)).expect("create sparse");
	#[cfg(windows)]
	set_sparse(&file);
	file.set_len(SPARSE_LEN).expect("size sparse");
}

/// Mark `file` sparse: `DeviceIoControl` with `FSCTL_SET_SPARSE` and no
/// input buffer, which "sets the file to a sparse file" (Microsoft Learn,
/// `FSCTL_SET_SPARSE`: "If the `lpInBuffer` parameter is NULL, the operation
/// will behave the same as if the `SetSparse` member ... were TRUE").
#[cfg(windows)]
fn set_sparse(file: &fs::File) {
	use std::{ffi::c_void, os::windows::io::AsRawHandle as _};

	/// `FSCTL_SET_SPARSE` (winioctl.h; 590020 in windows-sys
	/// `Win32::System::Ioctl`, a feature this workspace does not enable).
	const FSCTL_SET_SPARSE: u32 = 0x0009_00c4;

	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn DeviceIoControl(
			device: *mut c_void,
			code: u32,
			input: *const c_void,
			input_size: u32,
			output: *mut c_void,
			output_size: u32,
			returned: *mut u32,
			overlapped: *mut c_void,
		) -> i32;
	}

	let mut returned = 0_u32;
	// SAFETY: the open handle of `file`; no input or output buffer, a
	// writable count, and no OVERLAPPED (the handle is synchronous).
	let ok = unsafe {
		DeviceIoControl(
			file.as_raw_handle(),
			FSCTL_SET_SPARSE,
			std::ptr::null(),
			0,
			std::ptr::null_mut(),
			0,
			&raw mut returned,
			std::ptr::null_mut(),
		)
	};
	assert_ne!(ok, 0, "UNKNOWN: FSCTL_SET_SPARSE failed: {}", std::io::Error::last_os_error());
}

/// Whether [`reset_peak`] resets the peak resident set: on Linux, where
/// `/proc/self/clear_refs` takes the reset. gVisor has no such file; there,
/// on macOS and on Windows the peak is the highest of the process so far,
/// and [`Growth`] reads past it. Each row runs in a process of its own
/// ([`alone`]), so that peak is the process's start and the row's own
/// fixtures, never another row's run. Any other failure of the reset stops
/// the row.
pub(super) fn peak_resets() -> bool {
	#[cfg(target_os = "linux")]
	{
		static RESETS: std::sync::LazyLock<bool> =
			std::sync::LazyLock::new(|| match fs::write("/proc/self/clear_refs", "5") {
				Ok(()) => true,
				Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
					eprintln!(
						"the peak resident set has no reset here (no /proc/self/clear_refs): each \
						 growth is measured past this process's peak so far"
					);
					false
				},
				Err(error) => panic!("UNKNOWN: cannot reset the peak resident set: {error}"),
			});
		*RESETS
	}
	#[cfg(not(target_os = "linux"))]
	{
		false
	}
}

/// Reset the peak resident set to the current one where the kernel can
/// ([`peak_resets`]); a no-op elsewhere.
pub(super) fn reset_peak() {
	#[cfg(target_os = "linux")]
	if peak_resets() {
		fs::write("/proc/self/clear_refs", "5").expect("UNKNOWN: cannot reset the peak resident set");
	}
}

/// The peak resident set of this process, in bytes: `VmHWM`, or where the
/// status has no such line (gVisor) the peak `getrusage` counts.
#[cfg(target_os = "linux")]
pub(super) fn peak_rss() -> usize {
	let status = fs::read_to_string("/proc/self/status").expect("read /proc/self/status");
	if let Some(kib) = status.lines().find_map(|line| line.strip_prefix("VmHWM:")) {
		kib.trim()
			.trim_end_matches(" kB")
			.parse::<usize>()
			.expect("VmHWM in kB")
			* 1024
	} else {
		// SAFETY: an all-zero `rusage` is a valid value of the plain C struct.
		let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
		// SAFETY: `usage` is a valid, writable `rusage` for the call.
		let rc = unsafe { libc::getrusage(libc::RUSAGE_SELF, &raw mut usage) };
		assert_eq!(rc, 0, "UNKNOWN: no VmHWM line and getrusage failed");
		// Linux counts `ru_maxrss` in KiB.
		usize::try_from(usage.ru_maxrss).expect("ru_maxrss") * 1024
	}
}

/// The peak resident set of this process, in bytes (`ru_maxrss`).
#[cfg(all(unix, not(target_os = "linux")))]
pub(super) fn peak_rss() -> usize {
	// SAFETY: an all-zero `rusage` is a valid value of the plain C struct.
	let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
	// SAFETY: `usage` is a valid, writable `rusage` for the call.
	let rc = unsafe { libc::getrusage(libc::RUSAGE_SELF, &raw mut usage) };
	assert_eq!(rc, 0, "UNKNOWN: getrusage failed");
	let max = usize::try_from(usage.ru_maxrss).expect("ru_maxrss");
	// macOS counts bytes, the BSDs kilobytes.
	if cfg!(target_os = "macos") {
		max
	} else {
		max * 1024
	}
}

/// The peak working set of this process, in bytes.
#[cfg(windows)]
pub(super) fn peak_rss() -> usize {
	use windows_sys::Win32::{Foundation::HANDLE, System::Threading::GetCurrentProcess};

	/// `PROCESS_MEMORY_COUNTERS` (psapi.h): windows-sys has it only under
	/// a feature this workspace does not enable.
	#[repr(C)]
	#[allow(dead_code, reason = "the system writes every field; only the peak is read")]
	struct Counters {
		cb:                    u32,
		page_fault_count:      u32,
		peak_working_set_size: usize,
		rest:                  [usize; 7],
	}

	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn K32GetProcessMemoryInfo(process: HANDLE, counters: *mut Counters, cb: u32) -> i32;
	}

	let cb = u32::try_from(std::mem::size_of::<Counters>()).expect("counters size");
	let mut counters = Counters { cb, page_fault_count: 0, peak_working_set_size: 0, rest: [0; 7] };
	// SAFETY: the pseudo handle of this process, and a writable
	// `PROCESS_MEMORY_COUNTERS` of `cb` bytes.
	let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &raw mut counters, cb) };
	assert_ne!(ok, 0, "UNKNOWN: GetProcessMemoryInfo failed: {}", std::io::Error::last_os_error());
	counters.peak_working_set_size
}

/// The resident set of this process now, in bytes: `VmRSS` of
/// `/proc/self/status`, which Linux and gVisor give; `None` where the
/// status has no such line.
#[cfg(target_os = "linux")]
pub(super) fn resident_now() -> Option<usize> {
	let status = fs::read_to_string("/proc/self/status").expect("read /proc/self/status");
	let kib = status
		.lines()
		.find_map(|line| line.strip_prefix("VmRSS:"))?;
	Some(
		kib.trim()
			.trim_end_matches(" kB")
			.parse::<usize>()
			.expect("VmRSS in kB")
			* 1024,
	)
}

/// The resident set of this process now: not read off Linux, where
/// [`Growth`] reads the peak alone.
#[cfg(not(target_os = "linux"))]
pub(super) const fn resident_now() -> Option<usize> {
	None
}

/// How far this process's resident set grows from [`Growth::start`]: the
/// growth of its peak ([`peak_rss`]), or, where it is larger, the growth of
/// the resident set now ([`resident_now`]) at its highest sample. Where the
/// peak does not reset ([`peak_resets`]) it can start above the resident
/// set, and a growth that stays under it moves no peak: under gVisor a row's
/// process started at a peak of 164.7 and 171.0 MiB with 107.1 and 106.5 MiB
/// resident, and 128 MiB it touched grew the peak 70.4 and 63.4 MiB, and the
/// resident set 128.0 MiB (sami-checks run 52706161550; the control grew the
/// peak 79 and 84 MiB in run 52694124084). A sample sees what is resident
/// when it is taken, the peak what rose past it at any time.
pub(super) struct Growth {
	peak:     usize,
	resident: usize,
	highest:  AtomicUsize,
}

impl Growth {
	/// Measure from here, with the peak reset where it can be
	/// ([`reset_peak`]).
	pub(super) fn start() -> Self {
		reset_peak();
		let resident = resident_now().unwrap_or(0);
		Self { peak: peak_rss(), resident, highest: AtomicUsize::new(resident) }
	}

	/// The growth so far, of the peak and of the resident set (sampled now),
	/// in bytes.
	pub(super) fn parts(&self) -> (usize, usize) {
		if let Some(now) = resident_now() {
			self.highest.fetch_max(now, Ordering::Relaxed);
		}
		(
			peak_rss().saturating_sub(self.peak),
			self
				.highest
				.load(Ordering::Relaxed)
				.saturating_sub(self.resident),
		)
	}

	/// The growth so far: the larger of [`Growth::parts`].
	pub(super) fn grew(&self) -> usize {
		let (peak, resident) = self.parts();
		peak.max(resident)
	}
}

/// A run and how far it grew the resident set.
pub(super) struct Measured {
	pub(super) ran:     Ran,
	/// Growth of the resident set in bytes ([`Growth`]).
	pub(super) grew:    usize,
	/// The watchdog cancelled the run: it grew past its cap.
	pub(super) watched: bool,
}

impl Measured {
	/// The growth in MiB.
	pub(super) const fn grew_mib(&self) -> usize {
		self.grew >> 20
	}
}

/// Run `command` in `cwd` and measure how far it grows the resident set
/// ([`Growth`], sampled every 5 ms). A watchdog cancels the run once the
/// growth passes `cap`, so a holder with no limit (or an endless input)
/// cannot take the runner's memory; [`Measured::watched`] says it did.
pub(super) fn run_measured(command: &str, cwd: Option<&Path>, cap: usize) -> Measured {
	run_measured_until(command, cwd, cap, None)
}

/// [`run_measured`], and with `stop_after` the run is cancelled then too
/// (a streaming command over an endless input), which is not the
/// watchdog's cancel.
pub(super) fn run_measured_until(
	command: &str,
	cwd: Option<&Path>,
	cap: usize,
	stop_after: Option<Duration>,
) -> Measured {
	let mut token = CancelToken::default();
	let abort = token.emplace_abort_token();
	let growth = Arc::new(Growth::start());
	let done = Arc::new(AtomicBool::new(false));
	let watched = Arc::new(AtomicBool::new(false));
	let watchdog = {
		let (done, watched, growth) = (Arc::clone(&done), Arc::clone(&watched), Arc::clone(&growth));
		std::thread::spawn(move || {
			let started = std::time::Instant::now();
			let mut stopped = false;
			// Sampled until the run reports, after its cancel too.
			while !done.load(Ordering::Acquire) {
				let over = growth.grew() > cap;
				if !stopped && (over || stop_after.is_some_and(|after| started.elapsed() >= after)) {
					watched.store(over, Ordering::Release);
					abort.abort(AbortReason::User);
					stopped = true;
				}
				std::thread::sleep(Duration::from_millis(5));
			}
		})
	};
	let ran = run_bounded(command, cwd, token);
	done.store(true, Ordering::Release);
	watchdog.join().expect("watchdog");
	let measured = Measured { ran, grew: growth.grew(), watched: watched.load(Ordering::Acquire) };
	eprintln!(
		"{command}: resident set grew {} MiB in {:?}{}; status {}; output {}",
		measured.grew_mib(),
		measured.ran.elapsed,
		if measured.watched {
			", CANCELLED BY THE WATCHDOG"
		} else {
			""
		},
		measured
			.ran
			.result
			.exit_code
			.map_or_else(|| "none".to_owned(), |c| c.to_string()),
		shown(&measured.ran.output),
	);
	measured
}

/// How much slower the 4n case may be than the n case: 4 at linear cost,
/// 16 at quadratic.
const LINEAR_RATIO: f64 = 8.0;

/// The n case takes at least this long past the empty case before the
/// sizes are compared, so the times stand above the noise of a busy
/// runner.
const CALIBRATED: Duration = Duration::from_millis(200);

/// How many times each of the n and 4n cases runs, the two taking turns:
/// each keeps its fastest try, and a busy spell of the runner slows a try
/// of each case alike. Run one after the other, two tries each read a
/// ratio of 8.55 for a linear row in a Bazel run beside the heavy rows
/// (`zsh_read_of_continuation_lines_takes_linear_time`, 145.4 ms for n and
/// 1.194 s for 4n, where its calibration had read 272.4 ms for n;
/// sami-checks run 52762063473).
const COMPARED_TRIES: usize = 3;

/// `command`, run in a directory where `make(dir, n)` wrote input of `n`
/// parts, takes time linear in `n`: the 4n case takes less than
/// [`LINEAR_RATIO`] times the n case, each less the empty case's time and
/// each the fastest of [`COMPARED_TRIES`] tries, taken in turns.
/// `n` is doubled from 1024 until the n case takes [`CALIBRATED`], so a
/// quadratic cost stops early and its 4n case still ends in seconds.
/// `check(ran, n)` checks each run's output.
///
/// Under gVisor ([`on_gvisor`]) this checks nothing: there the linear rows
/// read ratios from 1.61 to 9.52 (48 readings in sami-checks runs
/// 52692432385, 52694124084 and 52706161550). A quadratic cost (16 at an
/// even reading) read as unevenly could come as low as 6.4, under the
/// linear rows' 9.52, so one reading tells neither. On the host rows of the
/// same runs they read 2.21 to 5.85 (24 readings). Under gVisor it prints
/// an `UNKNOWN:` line and returns: the gate reads a passing test's
/// `UNKNOWN:` line as a self-skip, which
/// `.github/sami-checks/known-failures.txt` names as known (`skips: `) for
/// each linear row on the gVisor rows.
pub(super) fn assert_linear(
	command: &str,
	make: impl Fn(&Path, usize),
	check: impl Fn(&Ran, usize),
) {
	if on_gvisor() {
		eprintln!(
			"UNKNOWN: under gVisor a linear row reads ratios from 1.61 to 9.52, past the 4 times \
			 between linear and quadratic, so nothing is checked; the host rows check {command}"
		);
		return;
	}
	let dir = tempfile::tempdir().expect("temp dir");
	let run_in = |at: &Path, n: usize| -> Duration {
		let ran = run_bounded(command, Some(at), CancelToken::default());
		check(&ran, n);
		ran.elapsed
	};
	let time = |n: usize, tries: usize| -> Duration {
		make(dir.path(), n);
		(0..tries)
			.map(|_| run_in(dir.path(), n))
			.min()
			.expect("one try")
	};
	let empty = time(0, 3);
	let mut n = 1 << 10;
	let mut steps = Vec::new();
	loop {
		let took = time(n, 1);
		steps.push((n, took));
		if took >= empty + CALIBRATED || n >= 1 << 22 {
			break;
		}
		n *= 2;
	}
	let four_dir = tempfile::tempdir().expect("temp dir");
	make(dir.path(), n);
	make(four_dir.path(), 4 * n);
	let (mut one, mut four) = (Duration::MAX, Duration::MAX);
	for _ in 0..COMPARED_TRIES {
		one = one.min(run_in(dir.path(), n));
		four = four.min(run_in(four_dir.path(), 4 * n));
	}
	let net = |t: Duration| {
		t.saturating_sub(empty)
			.max(Duration::from_millis(1))
			.as_secs_f64()
	};
	let ratio = net(four) / net(one);
	eprintln!(
		"{command}: empty {empty:?}; calibration {steps:?}; n={n}: {one:?}; 4n={}: {four:?}; ratio \
		 {ratio:.2}",
		4 * n
	);
	assert!(
		ratio < LINEAR_RATIO,
		"{command}: 4x the input took {ratio:.1}x the time ({one:?} for {n} parts, {four:?} for {}, \
		 {empty:?} for none): the cost is not linear",
		4 * n
	);
}

/// Set in the process [`runs_alone`] starts: the name of the test it runs.
const ALONE: &str = "PI_SHELL_TEST_ALONE";

/// How long a test run alone ([`runs_alone`]) may take before it is killed.
/// At [`SMALL_LIMIT`] each row ends in seconds, also under Bazel's load; one
/// that hangs fails here, far under the 240 s nextest gives each test
/// (`.config/nextest.toml`) and the shell target's 400 s run budget
/// (`LIBTEST_BOUND_RUN_BUDGET`), so the parent reports the child's output
/// before either bound.
const ALONE_FOR: Duration = Duration::from_secs(60);

/// The most one read keeps in the process of its own each row runs in:
/// [`runs_alone`] sets it there through the test hook
/// [`TEST_INPUT_LIMIT`](crate::session::TEST_INPUT_LIMIT), in place of the
/// engine's default of 256 MiB (`EngineConfig::input_limit`). At the default
/// a row moved 512 MiB of input, and the rows of one branch ran the shell
/// target past its 400 s run budget under Bazel (sami-checks run
/// 53035004328); at 4 MiB a row crosses the limit in a fraction of a second.
/// [`INPUT_MAX`](super::read_runaway_rest::INPUT_MAX) is this limit, and
/// [`TOO_LONG`](super::read_runaway_rest::TOO_LONG) its message. A row that
/// needs another limit stores it after [`alone`].
pub(super) const SMALL_LIMIT: usize = 4 << 20;

/// Run the calling `#[test]` alone in a process of its own and return from
/// it there once that process passed ([`runs_alone`]); in that process the
/// test's body runs on.
///
/// Each `read_runaway_*` row measures this process: its CPU time
/// (`assert_idle`), its peak resident set ([`peak_rss`]) and how fast a
/// run reports beside its load threads. Under libtest (`cargo test`, Bazel,
/// the gate's lib row) the other tests share the process, and their CPU and
/// memory count as the row's. In that process the engine keeps at most
/// [`SMALL_LIMIT`] in one read.
macro_rules! alone {
	() => {
		fn here() {}
		if !super::read_runaway_kit::runs_alone(std::any::type_name_of_val(&here)) {
			return;
		}
	};
}
pub(super) use alone;

/// True where the test at `path` (the path of a function inside it, as
/// [`alone`] gives it) already runs in a process of its own: under nextest,
/// which starts one per test, or in the process this starts. There it sets
/// the engine's limit to [`SMALL_LIMIT`]. Otherwise this runs the test again
/// in a child process of this binary (`--exact`, one thread) and fails where
/// it fails there, with the child's output in the panic. The child is killed
/// and reaped past [`ALONE_FOR`], and ends with this test on Linux. A child
/// that stopped on a `UNKNOWN:` panic stops this test with the same first
/// line. A child that passed prints nothing here (the gate's `rust_test` job
/// fails a passing test that prints), save its `UNKNOWN:` and `skipped:`
/// lines, which read as this test's self-skip.
pub(super) fn runs_alone(path: &str) -> bool {
	use std::{io::Read as _, process::Stdio, sync::mpsc};

	let name = path.split_once("::").map_or(path, |(_, rest)| rest);
	let name = name.strip_suffix("::here").unwrap_or(name);
	if std::env::var_os("NEXTEST_EXECUTION_MODE").is_some_and(|mode| mode == "process-per-test")
		|| std::env::var_os(ALONE).is_some_and(|alone| alone == name)
	{
		// This process runs this test alone: no other test's session sees it.
		crate::session::TEST_INPUT_LIMIT.store(SMALL_LIMIT, Ordering::Relaxed);
		return true;
	}
	let mut command = std::process::Command::new(std::env::current_exe().expect("the test binary"));
	command
		.args(["--exact", name, "--nocapture", "--test-threads=1"])
		.env(ALONE, name)
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	#[cfg(target_os = "linux")]
	{
		use std::os::unix::process::CommandExt as _;
		// SAFETY: prctl is async-signal-safe and takes no pointers.
		unsafe {
			command.pre_exec(|| {
				libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
				Ok(())
			});
		}
	}
	let mut child = command.spawn().expect("start the test alone");
	// Drained as the process writes, so a full pipe cannot stall it.
	let (sent, said) = mpsc::channel();
	let pipes: [(bool, Box<dyn std::io::Read + Send>); 2] = [
		(true, Box::new(child.stdout.take().expect("stdout"))),
		(false, Box::new(child.stderr.take().expect("stderr"))),
	];
	for (stdout, mut pipe) in pipes {
		let sent = sent.clone();
		std::thread::spawn(move || {
			let mut bytes = Vec::new();
			let _ = pipe.read_to_end(&mut bytes);
			let _ = sent.send((stdout, String::from_utf8_lossy(&bytes).into_owned()));
		});
	}
	let deadline = std::time::Instant::now() + ALONE_FOR;
	let status = loop {
		if let Some(status) = child.try_wait().expect("wait for the test alone") {
			break Some(status);
		}
		if std::time::Instant::now() >= deadline {
			// SIGKILL to the unreaped child, then its reap.
			let _ = child.kill();
			child.wait().expect("reap the test alone");
			break None;
		}
		std::thread::sleep(Duration::from_millis(10));
	};
	// A program the test started may hold its pipes still: wait a while.
	let (mut out, mut err) = (String::new(), String::new());
	for _ in 0..2 {
		match said.recv_timeout(Duration::from_secs(10)) {
			Ok((true, text)) => out = text,
			Ok((false, text)) => err = text,
			Err(_) => err.push_str("\n<a pipe of the test's process stayed open>"),
		}
	}
	let Some(status) = status else {
		panic!("{name} alone ran past {ALONE_FOR:?}:\nstdout:\n{out}\nstderr:\n{err}");
	};
	if !status.success() {
		// libtest prints `thread '<name>' panicked at <place>:` and the
		// payload from the next line on.
		let lines: Vec<&str> = err.lines().collect();
		let payload = lines
			.windows(2)
			.find(|pair| pair[0].starts_with("thread '") && pair[0].contains("panicked at"))
			.map(|pair| pair[1]);
		let lead = payload
			.filter(|line| line.starts_with("UNKNOWN:"))
			.unwrap_or("failed");
		panic!("{lead}\n{name} alone: {status}\nstdout:\n{out}\nstderr:\n{err}");
	}
	assert!(out.contains("1 passed"), "{name} alone ran no test:\nstdout:\n{out}\nstderr:\n{err}");
	// A passing row prints nothing but a self-skip: what else the child
	// wrote (its measure lines, its reports) is in the panic above when it
	// fails.
	for line in err.lines() {
		if line.starts_with("UNKNOWN:") || line.starts_with("skipped:") {
			eprintln!("{line}");
		}
	}
	false
}

/// Whether this runs under gVisor: the gate's gVisor rows name the kernel in
/// `PI_VFS_TEST_KERNEL` (`gvisor`, `linux` on its host rows).
pub(super) fn on_gvisor() -> bool {
	std::env::var_os("PI_VFS_TEST_KERNEL").is_some_and(|kernel| kernel == "gvisor")
}

/// Set (to `1`) by the Bazel target of these tests in its fastbuild
/// configuration (`crates/pi-shell/BUILD.bazel`), which builds the crates
/// this workspace depends on at opt-level 0, where cargo's dev profile builds
/// them at 2 (Cargo.toml `[profile.dev.package."*"]`).
const DEPENDENCIES_UNOPTIMIZED: &str = "PI_SHELL_TEST_DEPENDENCIES_UNOPTIMIZED";

/// Whether the calling row skips itself because the crates this workspace
/// depends on are built unoptimized ([`DEPENDENCIES_UNOPTIMIZED`]): a row
/// whose run spends its time in such a crate (`what`) then outlasts the
/// run's bound, though nothing is wrong. It prints the skip, which the
/// gate's `rust_test` job reads and `.github/sami/rust-test-known-skips.txt`
/// names. Called before [`alone`], so no process is started for it. The
/// cargo rows (the gate's set rows and the platform checks) check it.
pub(super) fn skips_for_unoptimized_dependencies(what: &str) -> bool {
	let unoptimized = std::env::var_os(DEPENDENCIES_UNOPTIMIZED).is_some_and(|set| set == "1");
	if unoptimized {
		eprintln!(
			"skipped: this build makes the crates the workspace depends on at opt-level 0 (cargo's \
			 dev profile: 2), and this row's run spends its time in {what}: under Bazel's fastbuild \
			 it took 99.5 to 101.8 s on the fast runner type (sami-checks run 52692432385) and past \
			 the run's 120 s bound on the slow one (52762063473); the cargo rows check it"
		);
	}
	unoptimized
}

/// Control of the memory rows: their growth ([`Growth`]) sees 128 MiB this
/// process touches, where the peak resets ([`peak_resets`]) and where it
/// does not. An instrument blind to a growth would pass every row that
/// bounds one: the peak alone saw 63 to 84 MiB of it under gVisor
/// (sami-checks runs 52694124084 and 52706161550).
#[test]
fn the_peak_resident_set_sees_a_growth() {
	alone!();
	let growth = Growth::start();
	let mut touched = vec![0_u8; 128 << 20];
	for page in touched.chunks_mut(4096) {
		page[0] = 1;
	}
	std::hint::black_box(&touched);
	let (peak, resident) = growth.parts();
	let grew = growth.grew();
	drop(touched);
	eprintln!(
		"128 MiB touched: the resident set grew {} MiB (peak {} MiB, resident {} MiB; peak reset: \
		 {})",
		grew >> 20,
		peak >> 20,
		resident >> 20,
		peak_resets()
	);
	assert!(grew >= 112 << 20, "the resident set grew {} MiB for 128 MiB touched", grew >> 20);
}

// ── Held-input helpers shared by the held-input rows of each port branch ──

/// The input past the limit: 128 MiB, 32 times [`INPUT_MAX`]. A holder with
/// no limit grows the peak resident set by at least this much, which stands
/// clear of [`HELD_MAX`] by more than the noise of a run: a run that failed
/// at once grew it by 43 MiB (`sort --files0-from=- < /dev/zero`, 14 ms;
/// sami-checks run 53034481228).
pub(super) const PAST: usize = 128 << 20;

/// The most the peak resident set may grow for input past the limit: the
/// limit and 64 MiB, the noise of a run and the buffers a utility keeps
/// beside what it counts.
pub(super) const HELD_MAX: usize = INPUT_MAX + (64 << 20);

/// The watchdog cancels a run whose peak resident set grew past this: three
/// times [`PAST`], past the growth of a holder of all of it (a buffer that
/// doubles, beside the noise), so with no limit a row's run ends and fails
/// at its message, not at this cap.
pub(super) const WATCH_CAP: usize = 3 * PAST;

/// The most a streaming utility may grow the peak resident set: it keeps
/// a few short lines.
pub(super) const STREAMED_MAX: usize = 64 << 20;

/// A directory holding `xs`: [`PAST`] bytes `x`, one line with no newline
/// and no NUL.
pub(super) fn xs() -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "xs").repeat(b"x", PAST).done();
	dir
}

/// The length of each line of [`lines`]: `x`s and a newline.
pub(super) const LINE: usize = 128;

/// A directory holding `lines`: [`PAST`] bytes in lines of [`LINE`] bytes
/// (1 Mi lines).
pub(super) fn lines() -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	let mut line = vec![b'x'; LINE - 1];
	line.push(b'\n');
	Fixture::create(dir.path(), "lines")
		.repeat(&line, PAST / LINE)
		.done();
	dir
}

/// GNU coreutils' status for a failed read in `tac`, `tail`, `head`, `uniq`,
/// `comm` and `paste`, 1 (`EXIT_FAILURE`). GNU coreutils 9.5: src/tac.c:342
/// and :393 report a read error and fail, :585 `main_exit (ok ? EXIT_SUCCESS
/// : EXIT_FAILURE)`; src/tail.c:833-834 and :2526 the same; src/head.c:811-812
/// and :1096 `return ok ? EXIT_SUCCESS : EXIT_FAILURE`; src/uniq.c:403-404 and
/// :450-451 `error (EXIT_FAILURE, errno, _("error reading %s"), ...)`;
/// src/comm.c:296-297 and :378-379 `error (EXIT_FAILURE, errno, ...)`;
/// src/paste.c:264-267 and :516 `return ok ? EXIT_SUCCESS : EXIT_FAILURE`. A
/// buffer they cannot grow is `xalloc_die`: lib/xalloc-die.c:34 `error
/// (exit_failure, ...)`, lib/exitfail.c:24 `exit_failure = EXIT_FAILURE`.
pub(super) const EXIT_FAILURE: i64 = 1;

/// GNU `sort`'s status for any failure, 2. GNU coreutils 9.5 src/sort.c:126
/// `SORT_FAILURE = 2`; :1802-1803 a failed read is `sort_die (_("read
/// failed"), file)`, which is `error (SORT_FAILURE, ...)` (:403-405); :4351
/// `initialize_exit_failure (SORT_FAILURE)` for a buffer it cannot grow;
/// `--files0-from`: :4731-4732 `error (SORT_FAILURE, 0, _("cannot read file
/// names from %s"), ...)`.
pub(super) const SORT_FAILURE: i64 = 2;

/// GNU `sed`'s status for a failed read, a line it cannot hold among them,
/// 4. GNU sed 4.9 sed/utils.h:25 `EXIT_PANIC = 4`; sed/utils.c:258-259
/// `ck_getdelim` calls `panic (_("read error on %s: %s"), ...)`, which ends
/// in :86 `exit (EXIT_PANIC)`; doc/sed.texi:512-513 "4 An I/O error, or a
/// serious processing error during runtime".
pub(super) const SED_EXIT_PANIC: i64 = 4;

/// GNU `sed`'s status when a command cannot grow the pattern space, 1. GNU
/// sed 4.9 sed/execute.c:153 `resize_line` grows it with `REALLOC`
/// (basicdefs.h:36, `xnrealloc`, lib/xalloc.h:143-145 `xreallocarray`), and
/// lib/xmalloc.c:84-86 calls `xalloc_die` when that fails; lib/xalloc-die.c:34
/// `error (exit_failure, ...)`, lib/exitfail.c:24 `exit_failure =
/// EXIT_FAILURE`.
pub(super) const SED_EXIT_SPACE: i64 = 1;

/// GNU `diff`'s status for trouble, 2. GNU diffutils 3.10 src/system.h:58
/// `#define EXIT_TROUBLE 2`; src/io.c:85-86 a failed read calls
/// `pfatal_with_name`, which is `die (EXIT_TROUBLE, ...)` (src/util.c:87-91);
/// src/diff.c:299 `exit_failure = EXIT_TROUBLE` for a buffer it cannot grow.
pub(super) const DIFF_EXIT_TROUBLE: i64 = 2;

/// `jq`'s status for a system error, 2. jq 1.7.1 src/main.c:173
/// `JQ_ERROR_SYSTEM = 2`; src/util.c:306-307 an input error counts a failure,
/// and src/main.c:761-762 then sets `ret = JQ_ERROR_SYSTEM`;
/// docs/content/manual/manual.yml:287-288 "jq exits with 2 if there was any
/// usage problem or system error".
pub(super) const JQ_ERROR_SYSTEM: i64 = 2;

/// `measured` failed past the limit: its output holds `error` (the named
/// error with its prefix), the status after `status=` is `status` (any
/// non-zero one when `None`), and the peak resident set grew by less than
/// [`HELD_MAX`]. The message is checked first, so a run with no limit fails
/// there, also one the watchdog cancelled.
pub(super) fn assert_failed_bounded(measured: &Measured, error: &str, status: Option<i64>) {
	let out = shown(&measured.ran.output);
	assert!(
		measured.ran.output.contains(error),
		"no {error:?}{}: {out}",
		if measured.watched {
			format!(" (grew past {} MiB and was cancelled)", WATCH_CAP >> 20)
		} else {
			String::new()
		}
	);
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	let got = number_after(&measured.ran.output, "status=");
	match status {
		Some(want) => assert_eq!(got, Some(want), "status: {out}"),
		None => assert!(got.is_some_and(|got| got != 0), "status 0: {out}"),
	}
	assert!(
		measured.grew < HELD_MAX,
		"the peak resident set grew by {} MiB for {} MiB of input",
		measured.grew_mib(),
		PAST >> 20
	);
}

/// `command`, in a directory holding [`xs`], fails past the limit with
/// `error` and `status` ([`assert_failed_bounded`]).
pub(super) fn assert_xs_fails(command: &str, error: &str, status: Option<i64>) {
	let dir = xs();
	let measured = run_measured(command, Some(dir.path()), WATCH_CAP);
	assert_failed_bounded(&measured, error, status);
}

/// One input of a pair: five eighths of [`INPUT_MAX`], under the limit
/// alone; the two together pass it.
pub(super) const HALF: usize = INPUT_MAX / 8 * 5;

/// `command` over [`lines`] ([`PAST`] bytes of short lines) succeeds and
/// grows the peak resident set by less than [`STREAMED_MAX`]: it keeps only
/// the lines its semantics need. `out` gets the utility's output; its length
/// is `want`.
pub(super) fn assert_streams(command: &str, want: u64) {
	let dir = lines();
	let measured = run_measured(command, Some(dir.path()), WATCH_CAP);
	let out = shown(&measured.ran.output);
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	// 0: GNU coreutils manual, "Exit status": "an exit status of zero indicates
	// success" (head, tail and uniq are not among its exceptions); GNU sed
	// manual, "Exit status": "0 Successful completion".
	assert_eq!(measured.ran.output, "status=0\n");
	let got = fs::metadata(dir.path().join("out")).expect("out").len();
	assert_eq!(got, want, "{command}: output length");
	assert!(
		measured.grew < STREAMED_MAX,
		"{command}: the peak resident set grew by {} MiB over short lines",
		measured.grew_mib()
	);
}
