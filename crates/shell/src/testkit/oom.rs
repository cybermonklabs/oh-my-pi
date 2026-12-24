//! A process's OOM adjustment as the baseline of the tool OOM score tests.
//!
//! The adjustment is Linux's `/proc/<pid>/oom_score_adj`. A test that a tool
//! process of this build runs (a bash tool command) starts at 1000, the value
//! a tool program's spawn sets, so a child reading 1000 shows that its own
//! spawn set it only where the test's value was below 1000.

use std::io;

/// The OOM adjustment that `read` gives, lowered to 999 where it was 1000.
///
/// `write` lowers it, and `read` then gives it back; `None` where it stays at
/// 1000 (the kernel refuses 999 below a minimum a privileged writer set).
/// Only the read after the write says whether the write took.
///
/// # Errors
///
/// The error of a failed `read`.
pub fn lowered_score(
	read: impl Fn() -> io::Result<String>,
	write: impl FnOnce(&str),
) -> io::Result<Option<String>> {
	if read()?.trim() == "1000" {
		write("999");
	}
	let baseline = read()?;
	Ok((baseline.trim() != "1000").then_some(baseline))
}

/// This process's OOM adjustment, lowered from 1000 ([`lowered_score`]), for
/// a test that runs alone in a process of its own (the write changes the
/// whole process's value). That process's passing output is dropped, so a
/// value that cannot serve as a baseline fails the test instead of letting it
/// return early.
///
/// # Panics
///
/// Where `/proc/self/oom_score_adj` cannot be read, or stays at 1000.
pub fn below_tool_score() -> String {
	let score = std::path::Path::new("/proc/self/oom_score_adj");
	let read = || std::fs::read_to_string(score);
	// Only the read after the write says whether the write took.
	let write = |value: &str| {
		let _ = std::fs::write(score, value);
	};
	match lowered_score(read, write) {
		Ok(Some(baseline)) => baseline,
		Ok(None) => panic!(
			"the OOM adjustment in {score:?} stays at 1000: a writer that held CAP_SYS_RESOURCE set \
			 1000 as its minimum, and this process does not hold CAP_SYS_RESOURCE, so a child \
			 reading 1000 would not show that its spawn set it; run the test where the process \
			 starts below 1000 or holds CAP_SYS_RESOURCE"
		),
		Err(err) => panic!("reading {score:?}: {err}"),
	}
}
