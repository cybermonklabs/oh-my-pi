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
//! the faulting thread itself ([`FAULTS`]), which a helper leaves as its
//! creator had them.
//!
//! What a host that owns its signals gets: a helper adds the blocks of
//! every signal but [`FAULTS`] to its creator's mask and takes nothing
//! away. A fault signal its creator blocked (a host that takes `SIGTRAP`
//! itself with `sigwait` or `sigtimedwait`) stays blocked on the helper,
//! and a process-directed one stays pending for the host. A fault signal
//! its creator left open stays open on the helper: a process-directed one
//! (`kill -TRAP`) can then be taken by the helper, as by any thread that
//! leaves it open (Linux prefers the main thread, but passes over it where
//! it blocks the signal or already has one pending, `complete_signal`).
//! A fault the helper itself raises reaches the host's handler where the
//! signal is open, and ends the process with the default action where it
//! is blocked.

use std::{io, thread};

/// The signals a fault raises in the thread that faults: a helper's start
/// never blocks them; it keeps its creator's blocks of them.
///
/// Linux delivers such a signal with its default action when the thread
/// blocks it, so the process would die without Rust's stack-overflow
/// report (these threads run on small stacks) or an embedding runtime's
/// crash handler.
#[cfg(unix)]
const FAULTS: [libc::c_int; 6] =
	[libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGFPE, libc::SIGTRAP, libc::SIGSYS];

/// Spawn `f` on a thread `builder` describes, with every signal but
/// [`FAULTS`] blocked there in addition to its creator's blocks.
///
/// The mask is set in the calling thread around the spawn, which the new
/// thread inherits, so no signal reaches it before it runs. The block only
/// adds to the caller's mask: a fault signal the caller blocked stays
/// blocked on the new thread (see the module docs). The caller's mask goes
/// back through `crate::sys::restore_mask`, which keeps a block of glibc's
/// signals 32 and 33, and ends the process where it cannot: the calling
/// thread would go on with the shell's signals blocked.
///
/// # Errors
///
/// When the block is refused (no thread starts, the mask unchanged), or
/// the thread cannot be created.
pub fn spawn_helper<F, T>(builder: thread::Builder, f: F) -> io::Result<thread::JoinHandle<T>>
where
	F: FnOnce() -> T + Send + 'static,
	T: Send + 'static,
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
		if rc != 0 {
			return Err(io::Error::from_raw_os_error(rc));
		}
		let spawned = builder.spawn(f);
		crate::sys::restore_mask(&old);
		spawned
	}
	#[cfg(not(unix))]
	{
		builder.spawn(f)
	}
}

#[cfg(all(test, unix))]
mod tests {
	use super::*;

	/// A helper thread blocks the shell's signals and none a fault raises.
	#[test]
	fn a_helper_thread_blocks_the_shells_signals_but_not_the_fault_signals() {
		let mask = spawn_helper(thread::Builder::new(), || {
			// SAFETY: plain data, filled by pthread_sigmask.
			let mut mask: libc::sigset_t = unsafe { std::mem::zeroed() };
			// SAFETY: a null new set only reads the thread's mask.
			unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, std::ptr::null(), &raw mut mask) };
			mask
		})
		.expect("spawn a helper thread")
		.join()
		.expect("the helper thread returns");
		// SAFETY: `mask` was filled by pthread_sigmask.
		let blocked = |sig| unsafe { libc::sigismember(&raw const mask, sig) } == 1;
		for sig in [libc::SIGINT, libc::SIGTERM, libc::SIGWINCH, libc::SIGCHLD] {
			assert!(blocked(sig), "signal {sig} is not blocked");
		}
		for sig in FAULTS {
			assert!(!blocked(sig), "fault signal {sig} is blocked");
		}
	}

	/// The calling thread's signal mask.
	fn mask() -> libc::sigset_t {
		// SAFETY: plain data, filled by pthread_sigmask.
		let mut mask: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: a null new set only reads the thread's mask.
		unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, std::ptr::null(), &raw mut mask) };
		mask
	}

	/// Failure mode: a helper opens a fault signal its creator blocked on
	/// purpose (`SIGTRAP`, which an embedding host may take itself with
	/// `sigtimedwait`; `SIGSEGV`): a process-directed one then goes to the
	/// helper, and its handler runs, instead of staying pending for the
	/// host. The helper keeps every block its creator had, and the creator
	/// keeps its own.
	#[test]
	fn a_helper_thread_keeps_the_fault_signals_its_creator_blocked() {
		let (helper, creator) = thread::spawn(|| {
			// SAFETY: plain data, initialized by sigemptyset; valid numbers.
			unsafe {
				let mut faults: libc::sigset_t = std::mem::zeroed();
				libc::sigemptyset(&raw mut faults);
				libc::sigaddset(&raw mut faults, libc::SIGTRAP);
				libc::sigaddset(&raw mut faults, libc::SIGSEGV);
				assert_eq!(
					libc::pthread_sigmask(libc::SIG_BLOCK, &raw const faults, std::ptr::null_mut()),
					0
				);
			}
			let helper = spawn_helper(thread::Builder::new(), mask)
				.expect("spawn a helper thread")
				.join()
				.expect("the helper thread returns");
			(helper, mask())
		})
		.join()
		.expect("the creating thread returns");
		// SAFETY: both sets were filled by pthread_sigmask.
		let blocked = |set: &libc::sigset_t, sig| unsafe { libc::sigismember(set, sig) } == 1;
		let row = |set: &libc::sigset_t| {
			[libc::SIGTRAP, libc::SIGSEGV, libc::SIGINT].map(|sig| blocked(set, sig))
		};
		assert_eq!(
			(row(&helper), row(&creator)),
			([true, true, true], [true, true, false]),
			"TRAP, SEGV and INT blocked: on the helper, on its creator"
		);
	}
}
