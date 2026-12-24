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
