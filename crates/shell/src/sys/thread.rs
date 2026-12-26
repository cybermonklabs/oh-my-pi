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
//! the faulting thread itself ([`FAULTS`]): `SIGTRAP` as its creator had
//! it, the others open.
//!
//! What a host that owns its signals gets: a helper blocks every signal
//! but [`FAULTS`], keeps its creator's block of `SIGTRAP`, and opens
//! `SIGSEGV`, `SIGBUS`, `SIGILL`, `SIGFPE` and `SIGSYS` whatever its creator
//! blocks. A host that takes `SIGTRAP` itself (`sigwait` or `sigtimedwait`)
//! blocks it, and a process-directed one stays pending for the host instead
//! of going to a helper. The others stay open because Linux delivers a
//! fault signal with its default action where the faulting thread blocks
//! it: a helper's stack overflow would end the process without Rust's
//! report. A `SIGTRAP` the helper itself raises ends the process with the
//! default action where its creator blocked it.

use std::{io, thread};

/// The signals a fault raises in the thread that faults: a helper's start
/// never blocks them, and opens each its creator blocked but `SIGTRAP`.
///
/// Linux delivers such a signal with its default action when the thread
/// blocks it, so the process would die without Rust's stack-overflow
/// report (these threads run on small stacks) or an embedding runtime's
/// crash handler.
#[cfg(unix)]
const FAULTS: [libc::c_int; 6] =
	[libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGFPE, libc::SIGTRAP, libc::SIGSYS];

/// Spawn `f` on a thread `builder` describes, with every signal but
/// [`FAULTS`] blocked there, and `SIGTRAP` blocked where the calling thread
/// blocks it (see the module docs).
///
/// The calling thread takes that mask around the spawn, which the new
/// thread inherits, so no signal reaches it before it runs; the calling
/// thread's own mask is back once the spawn returns, whether it failed or
/// not. It goes back through `crate::sys::restore_mask`, which keeps a
/// block of glibc's signals 32 and 33, and ends the process where it
/// cannot: the calling thread would go on with the shell's signals blocked.
///
/// # Errors
///
/// When the block, or the opening of the fault signals but `SIGTRAP`, is
/// refused (no thread starts; the caller's mask is back), or the thread
/// cannot be created.
pub fn spawn_helper<F, T>(builder: thread::Builder, f: F) -> io::Result<thread::JoinHandle<T>>
where
	F: FnOnce() -> T + Send + 'static,
	T: Send + 'static,
{
	#[cfg(unix)]
	{
		// SAFETY: plain data, initialized by sigfillset / sigemptyset /
		// pthread_sigmask.
		let mut blocked: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: as above.
		let mut opened: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: as above.
		let mut old: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: the sets are valid for the calls, and each signal number is
		// a valid one.
		let rc = unsafe {
			libc::sigfillset(&raw mut blocked);
			libc::sigemptyset(&raw mut opened);
			for sig in FAULTS {
				libc::sigdelset(&raw mut blocked, sig);
				if sig != libc::SIGTRAP {
					libc::sigaddset(&raw mut opened, sig);
				}
			}
			libc::pthread_sigmask(libc::SIG_BLOCK, &raw const blocked, &raw mut old)
		};
		if rc != 0 {
			return Err(io::Error::from_raw_os_error(rc));
		}
		// A fault signal the calling thread blocks is clear in the new thread
		// too, but `SIGTRAP`, which keeps the caller's block.
		// SAFETY: a valid set for the call.
		let rc = unsafe {
			libc::pthread_sigmask(libc::SIG_UNBLOCK, &raw const opened, std::ptr::null_mut())
		};
		let spawned = if rc == 0 {
			builder.spawn(f)
		} else {
			Err(io::Error::from_raw_os_error(rc))
		};
		// Through `restore_mask`: `pthread_sigmask` would drop a block of
		// glibc's signals 32 and 33 the calling thread had.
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

	/// The calling thread's signal mask.
	fn thread_mask() -> libc::sigset_t {
		// SAFETY: plain data, filled by pthread_sigmask.
		let mut mask: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: a null new set only reads the thread's mask.
		unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, std::ptr::null(), &raw mut mask) };
		mask
	}

	/// Whether `mask` holds `sig`.
	fn holds(mask: libc::sigset_t, sig: libc::c_int) -> bool {
		// SAFETY: `mask` is an initialized set.
		unsafe { libc::sigismember(&raw const mask, sig) == 1 }
	}

	/// A helper thread blocks the shell's signals and none a fault raises
	/// but `SIGTRAP`, also when the calling thread blocks the fault signals;
	/// the calling thread's mask is the same after the spawn.
	#[test]
	fn a_helper_thread_blocks_the_shells_signals_but_not_the_fault_signals() {
		// SAFETY: plain data, filled by sigemptyset.
		let mut faults: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: as above, filled by pthread_sigmask.
		let mut entry: libc::sigset_t = unsafe { std::mem::zeroed() };
		// SAFETY: both sets are valid for the calls, and each signal number
		// is a valid one.
		unsafe {
			libc::sigemptyset(&raw mut faults);
			for sig in FAULTS {
				libc::sigaddset(&raw mut faults, sig);
			}
			libc::pthread_sigmask(libc::SIG_BLOCK, &raw const faults, &raw mut entry);
		}
		let before = thread_mask();
		let spawned = spawn_helper(thread::Builder::new(), thread_mask);
		let after = thread_mask();
		// SAFETY: restores the mask saved above.
		unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, &raw const entry, std::ptr::null_mut()) };
		let mask = spawned
			.expect("spawn a helper thread")
			.join()
			.expect("the helper thread returns");
		for sig in FAULTS {
			assert!(holds(before, sig), "the calling thread does not block fault signal {sig}");
		}
		for sig in [libc::SIGINT, libc::SIGTERM, libc::SIGWINCH, libc::SIGCHLD] {
			assert!(holds(mask, sig), "signal {sig} is not blocked");
		}
		for sig in FAULTS.into_iter().filter(|&sig| sig != libc::SIGTRAP) {
			assert!(!holds(mask, sig), "fault signal {sig} is blocked");
		}
		// 1 to 64: every signal Linux numbers; past the platform's last one
		// both masks answer alike (not held).
		let changed: Vec<libc::c_int> = (1..=64)
			.filter(|&sig| holds(before, sig) != holds(after, sig))
			.collect();
		assert!(changed.is_empty(), "the spawn changed the calling thread's mask for {changed:?}");
	}

	/// Failure mode: a helper opens `SIGTRAP` its creator blocked on purpose
	/// (an embedding host may take it itself with `sigtimedwait`): a
	/// process-directed one then goes to the helper, and its handler runs,
	/// instead of staying pending for the host. The helper keeps that block,
	/// and the creator keeps its own.
	#[test]
	fn a_helper_thread_keeps_the_sigtrap_block_of_its_creator() {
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
			let helper = spawn_helper(thread::Builder::new(), thread_mask)
				.expect("spawn a helper thread")
				.join()
				.expect("the helper thread returns");
			(helper, thread_mask())
		})
		.join()
		.expect("the creating thread returns");
		let row = |set: libc::sigset_t, sigs: &[libc::c_int]| {
			sigs.iter().map(|&sig| holds(set, sig)).collect::<Vec<_>>()
		};
		assert_eq!(
			(
				row(helper, &[libc::SIGTRAP, libc::SIGINT]),
				row(creator, &[libc::SIGTRAP, libc::SIGSEGV, libc::SIGINT])
			),
			(vec![true, true], vec![true, true, false]),
			"TRAP and INT blocked on the helper; TRAP, SEGV and INT on its creator"
		);
	}
}
