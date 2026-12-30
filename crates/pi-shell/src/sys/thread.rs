//! Helper threads that never take the shell's signals.
//!
//! A signal sent to the process is delivered to any thread that does not
//! block it. The shell's handlers only record a caught signal, and the run
//! loop forwards it to the engine; when a helper thread takes it, the
//! record can come after the main thread has already acted on something
//! that happened after the signal (a resize, then a key typed or a `zle
//! -F` file written). zsh is single-threaded: its handler has run before
//! it reads anything else. Every helper thread starts with the signals
//! blocked, so the main thread takes them, except those a fault raises in
//! the faulting thread itself ([`FAULTS`]).

use std::{io, thread};

/// The signals a fault raises in the thread that faults: never blocked on
/// a helper thread.
///
/// Linux delivers such a signal with its default action when the thread
/// blocks it, so the process would die without Rust's stack-overflow
/// report (these threads run on small stacks) or an embedding runtime's
/// crash handler.
#[cfg(unix)]
const FAULTS: [libc::c_int; 6] =
	[libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGFPE, libc::SIGTRAP, libc::SIGSYS];

/// Why [`spawn_helper`] ran nothing.
#[derive(Debug, thiserror::Error)]
pub enum HelperError {
	/// No thread was made (the OS's error: `EAGAIN` at the thread limit), or
	/// the signals could not be blocked around its start. The calling
	/// thread's mask is as it was.
	#[error(transparent)]
	NotStarted(io::Error),
	/// The OS refused to give the calling thread its mask back: that thread
	/// keeps every signal but [`FAULTS`] blocked, and the helper ended
	/// without running its work.
	#[error("signal mask not restored: {0}")]
	MaskNotRestored(io::Error),
}

/// The OS error, as it came: a spawn reports it as the OS's refusal to run
/// the program (its `raw_os_error`).
impl From<HelperError> for io::Error {
	fn from(err: HelperError) -> Self {
		match err {
			HelperError::NotStarted(err) | HelperError::MaskNotRestored(err) => err,
		}
	}
}

/// Spawn `f` on a thread `builder` describes, with every signal but
/// [`FAULTS`] blocked there.
///
/// The mask is set in the calling thread around the spawn, which the new
/// thread inherits, so no signal reaches it before it runs. It goes back
/// through `crate::sys::restore_mask`, which keeps a block of glibc's
/// signals 32 and 33. The thread runs `f` only once the calling thread has
/// its mask back: where that is refused, it ends without running `f`, so
/// no caller's fallback does the work a second time.
///
/// # Errors
///
/// [`HelperError::NotStarted`] when the thread cannot be created or the
/// signals cannot be blocked; [`HelperError::MaskNotRestored`] when the
/// calling thread cannot get its mask back.
pub fn spawn_helper<F>(builder: thread::Builder, f: F) -> Result<(), HelperError>
where
	F: FnOnce() + Send + 'static,
{
	#[cfg(unix)]
	{
		// SAFETY: plain data, initialized by sigfillset / pthread_sigmask.
		let mut blocked: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: as above.
		let mut old: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: both sets are valid for the calls, and each signal number
		// is a valid one.
		let rc = unsafe {
			libc::sigfillset(&raw mut blocked);
			for sig in FAULTS {
				libc::sigdelset(&raw mut blocked, sig);
			}
			libc::pthread_sigmask(libc::SIG_BLOCK, &raw const blocked, &raw mut old)
		};
		// Refused: no thread starts with the signals open.
		if rc != 0 {
			return Err(HelperError::NotStarted(io::Error::from_raw_os_error(rc)));
		}
		let (open, gate) = std::sync::mpsc::sync_channel::<()>(1);
		let spawned = builder.spawn(move || {
			if gate.recv().is_ok() {
				f();
			}
		});
		match crate::sys::restore_mask(&old) {
			// `open` goes unsent: the thread, if made, ends.
			Err(refused) => Err(HelperError::MaskNotRestored(refused)),
			Ok(()) => {
				// Fails only where no thread was made, to take it.
				let _ = open.send(());
				spawned.map(drop).map_err(HelperError::NotStarted)
			},
		}
	}
	#[cfg(not(unix))]
	{
		builder.spawn(f).map(drop).map_err(HelperError::NotStarted)
	}
}

#[cfg(all(test, unix))]
mod tests {
	use super::*;

	/// A helper thread blocks the shell's signals and none a fault raises.
	#[test]
	fn a_helper_thread_blocks_the_shells_signals_but_not_the_fault_signals() {
		let (sent, mask) = std::sync::mpsc::channel();
		spawn_helper(thread::Builder::new(), move || {
			// SAFETY: plain data, filled by pthread_sigmask.
			let mut mask: libc::sigset_t = unsafe { std::mem::zeroed() };
			// SAFETY: a null new set only reads the thread's mask.
			unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, std::ptr::null(), &raw mut mask) };
			let _ = sent.send(mask);
		})
		.expect("spawn a helper thread");
		let mask = mask.recv().expect("the helper thread sends its mask");
		// SAFETY: `mask` was filled by pthread_sigmask.
		let blocked = |sig| unsafe { libc::sigismember(&raw const mask, sig) } == 1;
		for sig in [libc::SIGINT, libc::SIGTERM, libc::SIGWINCH, libc::SIGCHLD] {
			assert!(blocked(sig), "signal {sig} is not blocked");
		}
		for sig in FAULTS {
			assert!(!blocked(sig), "fault signal {sig} is blocked");
		}
	}
}
