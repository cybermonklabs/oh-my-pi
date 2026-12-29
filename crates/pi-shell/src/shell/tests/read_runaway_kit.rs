//! Helpers of the `read_runaway_*` rows beside those of `read_runaway`: the
//! peak resident set on each platform, and a run whose memory a watchdog
//! bounds.
//!
//! The file comes from the branch this release ports its fix from, where it
//! also holds fixture writers and a linear-cost check. Those serve rows that
//! branch adds later and this release does not carry, so they are left out
//! rather than shipped as unused code.

#![allow(
	clippy::disallowed_methods,
	reason = "test fixtures and /proc reads, not command input the shell holds"
)]

use std::{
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

/// Reset the peak resident set to the current one. Linux only: elsewhere
/// the peak cannot be reset, so a measurement there is growth past the
/// highest peak so far.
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
	/// Growth of the peak resident set in bytes (past the highest peak so
	/// far on a platform where the peak cannot be reset).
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
/// holder with no limit, or an endless input, cannot take the runner's
/// memory; [`Measured::watched`] says it did. With `stop_after` the run is
/// cancelled then too (a streaming command over an endless input), which
/// is not the watchdog's cancel.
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
