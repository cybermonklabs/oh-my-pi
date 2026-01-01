//! Helpers of the `read_runaway_*` rows beside those of `read_runaway`:
//! fixture files, the peak resident set on each platform, a run whose
//! memory a watchdog bounds, and a check that a cost grows linearly.

#![allow(
	clippy::disallowed_methods,
	reason = "test fixtures and /proc reads, not command input the shell holds"
)]

use std::{
	io::Write as _,
	path::Path,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
};

use super::{
	read_runaway::{Ran, run_bounded, shown},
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
/// FSCTL_SET_SPARSE: "If the lpInBuffer parameter is NULL, the operation
/// will behave the same as if the SetSparse member ... were TRUE").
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

/// Whether [`reset_peak`] resets the peak resident set. Only Linux can
/// (`/proc/self/clear_refs`); on macOS and Windows a growth is measured
/// past the highest peak of the process so far.
pub(super) const PEAK_RESETS: bool = cfg!(target_os = "linux");

/// Reset the peak resident set to the current one (Linux; a no-op
/// elsewhere, see [`PEAK_RESETS`]).
pub(super) fn reset_peak() {
	#[cfg(target_os = "linux")]
	fs::write("/proc/self/clear_refs", "5").expect("UNKNOWN: cannot reset the peak resident set");
}

/// The peak resident set of this process, in bytes (`VmHWM`).
#[cfg(target_os = "linux")]
pub(super) fn peak_rss() -> usize {
	let status = fs::read_to_string("/proc/self/status").expect("read /proc/self/status");
	let line = status
		.lines()
		.find(|line| line.starts_with("VmHWM:"))
		.expect("UNKNOWN: /proc/self/status has no VmHWM line");
	line["VmHWM:".len()..]
		.trim()
		.trim_end_matches(" kB")
		.parse::<usize>()
		.expect("VmHWM in kB")
		* 1024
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

/// A run and how far it grew the peak resident set.
pub(super) struct Measured {
	pub(super) ran:     Ran,
	/// Growth of the peak resident set in bytes (past the peak so far where
	/// it cannot be reset, [`PEAK_RESETS`]).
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

/// Run `command` in `cwd` and measure how far it grows the peak resident
/// set. A watchdog cancels the run once the growth passes `cap`, so a
/// holder with no limit (or an endless input) cannot take the runner's
/// memory; [`Measured::watched`] says it did.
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
	reset_peak();
	let before = peak_rss();
	let done = Arc::new(AtomicBool::new(false));
	let watched = Arc::new(AtomicBool::new(false));
	let watchdog = {
		let (done, watched) = (Arc::clone(&done), Arc::clone(&watched));
		std::thread::spawn(move || {
			let started = std::time::Instant::now();
			while !done.load(Ordering::Acquire) {
				if peak_rss().saturating_sub(before) > cap {
					watched.store(true, Ordering::Release);
					abort.abort(AbortReason::User);
					return;
				}
				if stop_after.is_some_and(|after| started.elapsed() >= after) {
					abort.abort(AbortReason::User);
					return;
				}
				std::thread::sleep(Duration::from_millis(5));
			}
		})
	};
	let ran = run_bounded(command, cwd, token);
	done.store(true, Ordering::Release);
	watchdog.join().expect("watchdog");
	let measured = Measured {
		ran,
		grew: peak_rss().saturating_sub(before),
		watched: watched.load(Ordering::Acquire),
	};
	eprintln!(
		"{command}: peak resident set grew {} MiB in {:?}{}; status {}; output {}",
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

/// `command`, run in a directory where `make(dir, n)` wrote input of `n`
/// parts, takes time linear in `n`: the 4n case takes less than
/// [`LINEAR_RATIO`] times the n case, each less the empty case's time.
/// `n` is doubled from 1024 until the n case takes [`CALIBRATED`], so a
/// quadratic cost stops early and its 4n case still ends in seconds.
/// `check(ran, n)` checks each run's output.
pub(super) fn assert_linear(
	command: &str,
	make: impl Fn(&Path, usize),
	check: impl Fn(&Ran, usize),
) {
	let dir = tempfile::tempdir().expect("temp dir");
	let time = |n: usize, tries: usize| -> Duration {
		make(dir.path(), n);
		(0..tries)
			.map(|_| {
				let ran = run_bounded(command, Some(dir.path()), CancelToken::default());
				check(&ran, n);
				ran.elapsed
			})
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
	let one = time(n, 2);
	let four = time(4 * n, 2);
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
