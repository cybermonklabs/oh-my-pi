#![allow(dead_code, unused_imports, unused_macros)]
//! `read -t` of an input that never runs out and never waits (`/dev/zero`),
//! in the built process shell: it ends at its deadline and its memory stays
//! flat.
//!
//! The field case (2026-12-29): a released omp ran `read -t N < /dev/zero`.
//! One buffer of the read's input grew by doubling to more than 1 GiB, about
//! 167 MiB a minute, and the read never ended. The in-process rows
//! (`read_runaway`) show the deadline and the memory each by itself; this
//! row shows both on the binary. Linux only: it reads `/proc`.
#![cfg(target_os = "linux")]

mod obash_support;

use std::{
	fs,
	io::Read as _,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	time::{Duration, Instant},
};

use crate::obash_support::{finish, obash};

/// The `read -t` deadline of the row.
const DEADLINE: Duration = Duration::from_secs(3);

/// The latest time the run may report: the deadline and 5 s for the
/// process to start and exit.
const REPORTED_BY: Duration = Duration::from_secs(8);

/// The time after which the run is killed: a read that never ends.
const KILL_AFTER: Duration = Duration::from_secs(20);

/// The growth of the shell's anonymous resident memory the row allows: the
/// field's buffer was one anonymous mapping, and 32 MiB is a quarter of what
/// it grew to in a minute.
const GROWTH_MAX_KIB: u64 = 32 << 10;

/// The resident memory of process `pid` in KiB, and the `/proc/PID/status`
/// field it is: `RssAnon`, or `VmRSS` where the kernel has no `RssAnon`
/// (gVisor). `VmRSS` holds the anonymous pages and the file pages beside
/// them, so the growth of a buffer shows in either. `None` once the process
/// is gone or has exited (a zombie has neither line).
fn resident_kib(pid: u32) -> Option<(&'static str, u64)> {
	// One read of 8 KiB holds the whole of `/proc/PID/status` (about 1.5 KiB).
	let mut buf = [0_u8; 8192];
	let n = fs::File::open(format!("/proc/{pid}/status"))
		.and_then(|mut f| f.read(&mut buf))
		.ok()?;
	let text = std::str::from_utf8(&buf[..n]).ok()?;
	["RssAnon", "VmRSS"].into_iter().find_map(|field| {
		let line = text
			.lines()
			.find_map(|l| l.strip_prefix(field)?.strip_prefix(':'))?;
		Some((field, line.split_whitespace().next()?.parse().ok()?))
	})
}

/// `read -t 3 < /dev/zero` ends at its deadline with status 142 (128 +
/// SIGALRM: bash 5.3 builtins/read.def:552), and the shell's anonymous
/// resident memory (`RssAnon` in `/proc/PID/status`, or `VmRSS`, see
/// [`resident_kib`]; read every 50 ms) grows by less than [`GROWTH_MAX_KIB`]
/// from its first reading after 500 ms.
/// Before, the deadline was looked at only when the read had to wait, and
/// `/dev/zero` never waits: the read went on and its buffer grew.
#[test]
fn read_t_of_an_endless_input_ends_at_its_deadline_with_flat_memory() {
	let started = Instant::now();
	let child = obash()
		.args(["-c", "read -t 3 < /dev/zero; echo \"status=$?\""])
		.spawn()
		.expect("start obash");
	let pid = child.id();
	let done = Arc::new(AtomicBool::new(false));
	let sampler = {
		let done = Arc::clone(&done);
		std::thread::spawn(move || {
			let mut samples = Vec::new();
			while !done.load(Ordering::Acquire) {
				if let Some((field, kib)) = resident_kib(pid) {
					samples.push((started.elapsed(), field, kib));
				}
				std::thread::sleep(Duration::from_millis(50));
			}
			samples
		})
	};
	let out = finish(child, KILL_AFTER);
	let elapsed = started.elapsed();
	done.store(true, Ordering::Release);
	let samples = sampler.join().expect("the sampler");
	let stdout = String::from_utf8_lossy(&out.stdout);
	let stderr = String::from_utf8_lossy(&out.stderr);
	let base = samples
		.iter()
		.find(|(at, ..)| *at >= Duration::from_millis(500))
		.map(|&(_, _, kib)| kib);
	let peak = samples.iter().map(|&(_, _, kib)| kib).max();
	let fields: std::collections::BTreeSet<&str> =
		samples.iter().map(|&(_, field, _)| field).collect();
	eprintln!(
		"read -t 3 < /dev/zero: reported after {elapsed:?}, {:?}, stdout {stdout:?}, stderr \
		 {stderr:?}; {} {fields:?} readings, first after 500 ms {base:?} KiB, peak {peak:?} KiB",
		out.status,
		samples.len(),
	);
	// An instrument that read nothing has not passed.
	let (Some(base), Some(peak)) = (base, peak) else {
		panic!(
			"UNKNOWN: no resident memory reading after 500 ms ({} readings in all)",
			samples.len()
		);
	};
	assert!(samples.len() >= 20, "UNKNOWN: only {} resident memory readings", samples.len());
	// One field throughout: a growth across two fields is no growth.
	assert!(fields.len() == 1, "UNKNOWN: readings of two fields {fields:?}");
	assert_eq!(stdout, "status=142\n", "stderr {stderr:?}, after {elapsed:?}");
	assert!(elapsed >= DEADLINE, "ended before its deadline: {elapsed:?}");
	assert!(elapsed < REPORTED_BY, "reported after {elapsed:?}");
	let growth = peak.saturating_sub(base);
	assert!(growth < GROWTH_MAX_KIB, "{fields:?} grew by {growth} KiB (from {base} to {peak} KiB)");
}
