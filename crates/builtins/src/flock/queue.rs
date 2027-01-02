//! A wait for a contended `flock(2)` lock in the kernel's queue, through
//! util-linux `flock(1)`.
//!
//! A `/usr/bin/flock` child gets a duplicate of the lock's descriptor as its
//! standard input and blocks in the queue on that same open file description
//! (`flock -x 0`). A lock it gets belongs to the description, so it stays when
//! the child ends, and one try without blocking then decides. A cancelled or
//! timed-out wait kills the child, which takes its request out of the queue.

use std::{
	fs::File,
	io,
	os::{fd::AsFd as _, unix::process::CommandExt as _},
	process::Stdio,
};

use super::{Api, Operation, Patience, sys};

/// util-linux `flock(1)`, which waits in the kernel's queue.
const FLOCK: &str = "/usr/bin/flock";

/// Takes `operation` on `file` in the kernel's queue, waiting as long as
/// `patience` allows. `Ok(None)` when no `flock(1)` waited, or it ended
/// without the lock and time is left: the caller polls then.
pub(super) async fn take_turn(
	file: &File,
	operation: Operation,
	patience: Patience,
) -> io::Result<Option<bool>> {
	let mode = match operation {
		Operation::Exclusive => "-x",
		Operation::Shared => "-s",
		Operation::Unlock => return Ok(None),
	};
	let deadline = match patience {
		Patience::Never => return Ok(None),
		Patience::Forever => None,
		Patience::Until(deadline) => Some(deadline),
	};
	let Ok(descriptor) = file.as_fd().try_clone_to_owned() else {
		return Ok(None);
	};
	let mut command = std::process::Command::new(FLOCK);
	// No `pre_exec`, so that the standard library spawns with `posix_spawn`,
	// whatever the size of this process.
	command
		.args([mode, "0"])
		.env_clear()
		.stdin(Stdio::from(descriptor))
		.stdout(Stdio::null())
		.stderr(Stdio::null())
		.process_group(0);
	let Ok(mut child) = tokio::process::Command::from(command).kill_on_drop(true).spawn() else {
		return Ok(None);
	};
	// Whether it ended by itself: with the lock, or killed from outside.
	let ended = match deadline {
		None => {
			let _ = child.wait().await;
			true
		},
		Some(deadline) => match tokio::time::timeout_at(deadline.into(), child.wait()).await {
			Ok(_) => true,
			Err(_) => {
				// Its end takes its request out of the queue.
				let _ = child.start_kill();
				let _ = child.wait().await;
				false
			},
		},
	};
	if sys::try_lock(file, operation, Api::Flock)? {
		return Ok(Some(true));
	}
	// An end without the lock falls back to polling, with the deadline kept.
	Ok((!ended).then_some(false))
}
