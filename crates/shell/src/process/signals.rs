//! Bridge trapped OS signals into the shell's virtual signal bus, and give
//! an embedded shell the default dispositions an embedding runtime replaced
//! ([`RuntimeSignals`]).
//! Linux reads inherited ignored dispositions from procfs in one query;
//! hosts without accessible procfs retain the per-signal query path.

#[cfg(not(unix))]
use std::io;
use std::{
	ptr,
	sync::atomic::{AtomicPtr, AtomicU32, Ordering},
};

use crate::bash::ControlHandle;

/// The control word of the shell the OS signals go to ([`WakeOnSignal`]).
static WAKE: AtomicPtr<AtomicU32> = AtomicPtr::new(ptr::null_mut());

/// The handlers between their load of [`WAKE`] and their mark of it.
static MARKING: AtomicU32 = AtomicU32::new(0);

/// A handler caught a signal for the shell: the running vproc stops at its
/// next op, and the host forwards the signal then, so that it is taken
/// before the next command, as bash takes one, and not only once the
/// engine's step returns (a script that ended meanwhile never ran its
/// trap). Atomics only: async-signal-safe.
fn mark_wake() {
	MARKING.fetch_add(1, Ordering::SeqCst);
	let word = WAKE.load(Ordering::SeqCst);
	if !word.is_null() {
		// SAFETY: a word stays registered only while its `WakeOnSignal`
		// lives, whose drop takes it out, then waits for every handler that
		// may have loaded it to leave.
		unsafe { (*word).fetch_or(ControlHandle::OS_SIGNAL, Ordering::SeqCst) };
	}
	MARKING.fetch_sub(1, Ordering::SeqCst);
}

/// The shell the caught OS signals wake ([`mark_wake`]), while this lives:
/// one at a time, as the signals are the process's.
pub struct WakeOnSignal(ControlHandle);

impl WakeOnSignal {
	/// Wake the shell `ctl` controls on each OS signal caught from now on.
	pub fn new(ctl: &ControlHandle) -> Self {
		let ctl = ctl.clone();
		WAKE.store(ptr::from_ref(ctl.signal_word()).cast_mut(), Ordering::SeqCst);
		Self(ctl)
	}
}

impl Drop for WakeOnSignal {
	fn drop(&mut self) {
		let word = ptr::from_ref(self.0.signal_word()).cast_mut();
		let _ = WAKE.compare_exchange(word, ptr::null_mut(), Ordering::SeqCst, Ordering::SeqCst);
		// A handler that loaded the word before it went out is done with it
		// in a few instructions.
		while MARKING.load(Ordering::SeqCst) != 0 {
			std::hint::spin_loop();
		}
	}
}

#[cfg(unix)]
mod unix {
	use std::{
		collections::{HashMap, hash_map::Entry},
		io, ptr,
		sync::atomic::{AtomicU64, Ordering},
	};

	use bstr::BStr;

	use crate::bash::{ControlHandle, Platform, SigSet, SigTarget, Signal, Vpid};

	// POSIX signals coalesce while pending. This handler does not allocate,
	// lock, or call the shell: the CLI drains the bits at scheduler boundaries.
	static PENDING: AtomicU64 = AtomicU64::new(0);

	/// The signals of `PENDING` the kernel itself sent: a terminal's `INT`,
	/// `QUIT` or hangup `HUP` to its foreground process group, which every
	/// process of that group gets (Linux `si_code` `SI_KERNEL`). A `kill`
	/// of the group by another process is `SI_USER`, as a `kill` of this
	/// process alone is, so it is not told apart.
	static FROM_KERNEL: AtomicU64 = AtomicU64::new(0);

	/// Per signal number (index n - 1), how many times the handler took it:
	/// the arrivals the sentinel's classification counts
	/// ([`crate::process::sentinel::Witness::classify`]). Counted before the
	/// `PENDING` bit is set, so a bit a dispatch sees has its arrival
	/// counted.
	static ARRIVALS: [AtomicU64; 64] = [const { AtomicU64::new(0) }; 64];

	/// How many times the handler took signal `number` (1–64).
	pub fn arrivals(number: u8) -> u64 {
		ARRIVALS
			.get(usize::from(number).wrapping_sub(1))
			.map_or(0, |count| count.load(Ordering::SeqCst))
	}

	/// `PENDING`'s bit of signal `number`.
	const fn bit(number: libc::c_int) -> u64 {
		1 << (number - 1)
	}

	/// The fault signals: the same one again before the shell has handled
	/// the first ends the process ([`on_signal`]).
	const FAULTS: u64 = bit(libc::SIGILL)
		| bit(libc::SIGTRAP)
		| bit(libc::SIGABRT)
		| bit(libc::SIGBUS)
		| bit(libc::SIGFPE)
		| bit(libc::SIGSEGV)
		| bit(libc::SIGSYS);

	/// The fault signals an instruction raises before it completes (an
	/// address it cannot reach, an illegal or a dividing instruction): run
	/// again on the handler's return, it faults again. Not `TRAP` or `SYS`,
	/// which an instruction raises once it has run (a breakpoint; a system
	/// call a seccomp filter traps, `SYS_SECCOMP`), nor `ABRT`, which
	/// `abort` raises.
	const REPEATING: u64 =
		bit(libc::SIGILL) | bit(libc::SIGBUS) | bit(libc::SIGFPE) | bit(libc::SIGSEGV);

	/// Whether a delivery's `si_code` says the kernel sent it ([`FROM_KERNEL`]).
	#[cfg(target_os = "linux")]
	const fn sent_by_kernel(code: libc::c_int) -> bool {
		code == libc::SI_KERNEL
	}

	/// Other systems give a terminal's signals no code of their own.
	#[cfg(not(target_os = "linux"))]
	const fn sent_by_kernel(_code: libc::c_int) -> bool {
		false
	}

	/// Whether signal `number`, whose `si_code` is `code`, ends the process
	/// at once ([`on_signal`]): a fault an instruction of this process raised
	/// ([`raised_by_a_fault`]) and would raise again ([`REPEATING`]).
	const fn ends_the_process(number: libc::c_int, code: libc::c_int) -> bool {
		bit(number) & REPEATING != 0 && raised_by_a_fault(code)
	}

	/// Whether a fault signal's `si_code` says an instruction of this process
	/// raised it: a fault's code (`SEGV_MAPERR`, `BUS_ADRALN`, `ILL_ILLOPC`,
	/// …: the small positive codes, on Linux and the BSDs alike), not a
	/// `kill`, `sigqueue` or `raise` (`SI_USER`, `SI_QUEUE`, `SI_TKILL`). On
	/// Linux `SI_KERNEL` too: x86-64 raises a general-protection fault (an
	/// address that is not canonical, a misaligned `movaps`) as a `SEGV` with
	/// no fault's code, and the instruction raises it again as any other
	/// fault. (A terminal's `INT`, `QUIT` or `HUP` is `SI_KERNEL` as well,
	/// [`sent_by_kernel`]: none of them is a fault signal.)
	#[cfg(target_os = "linux")]
	const fn raised_by_a_fault(code: libc::c_int) -> bool {
		(code > 0 && code < 0x80) || code == libc::SI_KERNEL
	}

	/// Elsewhere a fault's small positive code alone: the BSDs give
	/// `SI_USER` and the other senders' codes values above 0x10000.
	#[cfg(not(target_os = "linux"))]
	const fn raised_by_a_fault(code: libc::c_int) -> bool {
		code > 0 && code < 0x80
	}

	/// bash `termsig_sighandler`: a signal is handed to the shell (pending,
	/// and the engine woken, [`super::mark_wake`]); the same fault signal
	/// again before the shell handled it ends the process. A fault an
	/// instruction of this process raised and would raise again
	/// ([`ends_the_process`]) is not handed over: it ends the process now, by
	/// the same signal, whichever thread runs first (its default action
	/// back, and the signal raised again, which comes as the handler
	/// returns). Handed over, the shell could run its EXIT trap first or not,
	/// on its own thread, while the faulting one ran the instruction again.
	/// A `SYS` or `TRAP` an instruction raised is handed over, as bash takes
	/// it: the EXIT trap runs, then the shell dies of it.
	extern "C" fn on_signal(number: libc::c_int, info: *mut libc::siginfo_t, _: *mut libc::c_void) {
		if (1..=64).contains(&number) {
			let mask = bit(number);
			let code = if info.is_null() {
				0
			} else {
				// SAFETY: with `SA_SIGINFO` the kernel passes a valid siginfo.
				unsafe { (*info).si_code }
			};
			if ends_the_process(number, code) {
				// SAFETY: signal and raise are async-signal-safe and take a
				// valid signal number and disposition; the raised signal waits,
				// blocked while its handler runs, for the handler's return.
				unsafe {
					libc::signal(number, libc::SIG_DFL);
					libc::raise(number);
				}
				return;
			}
			ARRIVALS[(number - 1) as usize].fetch_add(1, Ordering::SeqCst);
			if sent_by_kernel(code) {
				FROM_KERNEL.fetch_or(mask, Ordering::Relaxed);
			}
			if PENDING.fetch_or(mask, Ordering::SeqCst) & mask & FAULTS != 0 {
				// SAFETY: signal is async-signal-safe and takes a valid signal
				// number and disposition.
				unsafe { libc::signal(number, libc::SIG_DFL) };
			}
			super::mark_wake();
		}
	}

	/// Dispositions on entry, retained so reset and drop restore the host.
	#[derive(Default)]
	pub struct Signals {
		original:  HashMap<i32, libc::sigaction>,
		/// Signals ignored on entry that may be trapped anyway (zsh,
		/// [`Self::forget_ignored`]); their default is `SIG_DFL`.
		forgotten: Vec<i32>,
		/// The signals the shell set a disposition of its own for (a trap,
		/// or a rule of its own), as bits n - 1 ([`bit`]).
		shells:    u64,
		/// The signals caught while in-engine work beside the root runs
		/// ([`Self::set_work`]).
		work:      u64,
		/// The signals [`on_signal`] catches now.
		caught:    u64,
	}

	/// Read Linux's disposition bitmap in one query, falling back to
	/// sigaction when procfs is unavailable or its status format changes.
	#[cfg(target_os = "linux")]
	fn ignored_from_proc() -> Option<SigSet> {
		let file = std::fs::File::open("/proc/self/status").ok()?;
		ignored_from_status(io::BufReader::new(file))
	}

	#[cfg(target_os = "linux")]
	fn ignored_from_status(mut input: impl io::BufRead) -> Option<SigSet> {
		let mut line = Vec::new();
		while input.read_until(b'\n', &mut line).ok()? != 0 {
			if let Some(mask) = line.strip_prefix(b"SigIgn:\t") {
				let mask = std::str::from_utf8(mask).ok()?.trim();
				let mut bits = u64::from_str_radix(mask, 16).ok()?;
				let mut ignored = SigSet::EMPTY;
				while bits != 0 {
					let number = bits.trailing_zeros() as u8 + 1;
					bits &= bits - 1;
					if let Some(signal) = Signal::from_number(number, Platform::current()) {
						ignored = ignored.with(signal);
					}
				}
				return Some(ignored);
			}
			line.clear();
		}
		None
	}

	#[cfg(all(test, target_os = "linux"))]
	mod tests {
		use super::*;

		#[test]
		fn proc_ignored_mask_maps_low_and_high_signals() {
			let status = b"Name:\tobash\nSigIgn:\t8000000180001002\n";
			let ignored = ignored_from_status(&status[..]).unwrap();
			assert_eq!(
				ignored,
				SigSet::EMPTY
					.with(Signal::Int)
					.with(Signal::Pipe)
					.with(Signal::Rtmax)
			);
		}

		#[test]
		fn proc_ignored_mask_after_long_groups_line() {
			let mut status = b"Groups:\t".to_vec();
			status.extend(std::iter::repeat_n(b'1', 16384));
			status.extend_from_slice(b"\nSigIgn:\t0000000000000000\n");
			let input = io::BufReader::with_capacity(128, &status[..]);
			assert_eq!(ignored_from_status(input), Some(SigSet::EMPTY));
		}

		#[test]
		fn proc_ignored_missing_or_invalid_mask_falls_back() {
			for status in [
				&b"Name:\tobash\n"[..],
				&b"SigIgn:\tnot-hex\n"[..],
				&b"SigIgn:\t10000000000000000\n"[..],
			] {
				assert_eq!(ignored_from_status(status), None);
			}
		}

		/// The handler marks a delivery the kernel sent (`SI_KERNEL`: a
		/// terminal's `^C`) and no other (`SI_USER`: a `kill`).
		#[test]
		fn the_handler_marks_a_signal_the_kernel_sent() {
			let deliver = |code| {
				// SAFETY: a zeroed siginfo is valid; only its code is read.
				let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
				info.si_code = code;
				PENDING.fetch_and(!bit(libc::SIGUSR2), Ordering::AcqRel);
				FROM_KERNEL.fetch_and(!bit(libc::SIGUSR2), Ordering::AcqRel);
				on_signal(libc::SIGUSR2, &raw mut info, ptr::null_mut());
				let marked = FROM_KERNEL.fetch_and(!bit(libc::SIGUSR2), Ordering::AcqRel);
				let pending = PENDING.fetch_and(!bit(libc::SIGUSR2), Ordering::AcqRel);
				(pending & bit(libc::SIGUSR2) != 0, marked & bit(libc::SIGUSR2) != 0)
			};
			assert_eq!(deliver(libc::SI_KERNEL), (true, true));
			assert_eq!(deliver(libc::SI_USER), (true, false));
		}

		/// Which deliveries end the process at once ([`ends_the_process`]):
		/// a fault an instruction raised before it completed (a fault's small
		/// positive code on `SEGV`, `BUS`, `ILL`, `FPE`, or `SI_KERNEL`: x86-64's
		/// general-protection fault); not the same signal a `kill` or `raise`
		/// sent (`SI_USER`, `SI_TKILL`), nor a `SYS` or `TRAP` an instruction
		/// raised once it had run (`SYS_SECCOMP`, `TRAP_BRKPT`; x86-64's `int3`
		/// is `SI_KERNEL`), which the shell takes, nor a terminal's `INT`,
		/// `QUIT` or `HUP` (`SI_KERNEL` too). How the process then ends is
		/// [`a_real_fault_ends_the_process_though_its_signal_is_caught`]'s,
		/// and `process_faults`'.
		#[test]
		fn only_a_fault_that_repeats_ends_the_process_at_once() {
			let raised = 1;
			for sig in [libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGFPE] {
				assert!(ends_the_process(sig, raised), "{sig} raised by a fault");
				assert!(ends_the_process(sig, libc::SI_KERNEL), "{sig} raised by a protection fault");
				assert!(!ends_the_process(sig, libc::SI_USER), "{sig} sent by a kill");
				assert!(!ends_the_process(sig, libc::SI_TKILL), "{sig} raised by raise");
			}
			for sig in [
				libc::SIGSYS,
				libc::SIGTRAP,
				libc::SIGABRT,
				libc::SIGTERM,
				libc::SIGINT,
				libc::SIGQUIT,
				libc::SIGHUP,
			] {
				assert!(!ends_the_process(sig, raised), "{sig}, code 1");
				assert!(!ends_the_process(sig, libc::SI_KERNEL), "{sig}, SI_KERNEL");
			}
		}

		/// A kernel-sent signal reaches the whole process group, but for a
		/// session leader's `HUP`: a terminal's hangup sends it to the leader
		/// alone.
		#[test]
		fn a_kernel_hup_reaches_the_group_unless_the_shell_leads_its_session() {
			let pending = bit(libc::SIGHUP) | bit(libc::SIGINT) | bit(libc::SIGTERM);
			let kernel = bit(libc::SIGHUP) | bit(libc::SIGINT);
			let (hup, int, term) = (libc::SIGHUP as u8, libc::SIGINT as u8, libc::SIGTERM as u8);
			assert_eq!(batch(pending, kernel, false).collect::<Vec<_>>(), [
				(hup, true),
				(int, true),
				(term, false)
			]);
			assert_eq!(batch(pending, kernel, true).collect::<Vec<_>>(), [
				(hup, false),
				(int, true),
				(term, false)
			]);
		}

		/// A real fault ends the process though the shell catches its signal
		/// (bash's EXIT trap catches `SEGV`): the handler gives the signal its
		/// default action back at once and raises it again. The
		/// fault runs in a child, this test binary again with `CHILD` set; the
		/// bound starts at the fault, which comes as the child starts.
		#[test]
		fn a_real_fault_ends_the_process_though_its_signal_is_caught() {
			const CHILD: &str = "PI_SHELL_SIGNALS_FAULT_CHILD";
			const NAME: &str =
				"process::signals::unix::tests::a_real_fault_ends_the_process_though_its_signal_is_caught";
			if std::env::var_os(CHILD).is_some() {
				let mut signals = Signals::default();
				assert!(
					signals
						.set(Signal::Segv, Some(BStr::new(b"caught")))
						.unwrap()
				);
				// SAFETY: none: a deliberate fault, a write to an unmapped address.
				unsafe { ptr::write_volatile(std::hint::black_box(8usize) as *mut u8, 1) };
				unreachable!("the write faults");
			}
			let mut child = std::process::Command::new(std::env::current_exe().unwrap())
				.args(["--exact", NAME, "--nocapture"])
				.env(CHILD, "1")
				.stdout(std::process::Stdio::null())
				.spawn()
				.unwrap();
			let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
			let status = loop {
				if let Some(status) = child.try_wait().unwrap() {
					break status;
				}
				if std::time::Instant::now() > deadline {
					let _ = child.kill();
					let _ = child.wait();
					panic!("the fault repeats: the child still ran 30 s after it started");
				}
				std::thread::sleep(std::time::Duration::from_millis(10));
			};
			use std::os::unix::process::ExitStatusExt as _;
			assert_eq!(status.signal(), Some(libc::SIGSEGV), "{status}");
		}
	}

	impl Signals {
		/// Signals ignored when the process started (inherited dispositions).
		pub fn ignored() -> SigSet {
			#[cfg(target_os = "linux")]
			if let Some(ignored) = ignored_from_proc() {
				return ignored;
			}
			let mut ignored = SigSet::EMPTY;
			for number in 1..=64 {
				let Some(sig) = Signal::from_number(number, Platform::current()) else {
					continue;
				};
				// SAFETY: the kernel initializes the action on success.
				let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
				// SAFETY: a null new action queries the current disposition.
				if unsafe { libc::sigaction(i32::from(number), ptr::null(), &raw mut action) } == 0
					&& action.sa_sigaction == libc::SIG_IGN
				{
					ignored = ignored.with(sig);
				}
			}
			ignored
		}

		pub fn set(&mut self, sig: Signal, action: Option<&BStr>) -> io::Result<bool> {
			if matches!(sig, Signal::Kill | Signal::Stop) {
				return Ok(true);
			}
			let number = i32::from(sig.number(Platform::current()));
			let Some(original) = self.original_of(number)? else {
				return Ok(false);
			};
			match action {
				None => {
					self.shells &= !bit(number);
					// In-engine work beside the root still catches it.
					if self.work & bit(number) != 0 {
						self.install(number, false)?;
					} else {
						self.restore(number, original)?;
					}
				},
				Some(action) => {
					self.shells |= bit(number);
					self.install(number, action.is_empty())?;
				},
			}
			Ok(true)
		}

		/// The disposition `number` had on entry; `None` when it was ignored
		/// and may not be trapped ([`Self::forget_ignored`]).
		fn original_of(&mut self, number: i32) -> io::Result<Option<libc::sigaction>> {
			let original = match self.original.entry(number) {
				Entry::Occupied(saved) => *saved.get(),
				Entry::Vacant(slot) => {
					// SAFETY: the kernel initializes the writable sigaction on
					// success.
					let mut original: libc::sigaction = unsafe { std::mem::zeroed() };
					// SAFETY: a null new action queries the current disposition.
					if unsafe { libc::sigaction(number, ptr::null(), &raw mut original) } != 0 {
						return Err(io::Error::last_os_error());
					}
					*slot.insert(original)
				},
			};
			let forgotten = self.forgotten.contains(&number);
			Ok((original.sa_sigaction != libc::SIG_IGN || forgotten).then_some(original))
		}

		/// Put back `number`'s disposition on entry, `original` (the default
		/// for one ignored on entry and forgotten).
		fn restore(&mut self, number: i32, original: libc::sigaction) -> io::Result<()> {
			let mut default = original;
			if self.forgotten.contains(&number) {
				default.sa_sigaction = libc::SIG_DFL;
			}
			// SAFETY: the saved action came from a successful sigaction query.
			if unsafe { libc::sigaction(number, &raw const default, ptr::null_mut()) } != 0 {
				return Err(io::Error::last_os_error());
			}
			self.caught &= !bit(number);
			crate::sys::dispositions_changed();
			Ok(())
		}

		/// Catch `number` ([`on_signal`]), or ignore it. A signal caught anew
		/// has the sentinel drop a copy it holds from before
		/// ([`crate::process::sentinel::Witness::flush`]).
		fn install(&mut self, number: i32, ignore: bool) -> io::Result<()> {
			// SAFETY: sigemptyset initializes the signal mask before use.
			let mut next: libc::sigaction = unsafe { std::mem::zeroed() };
			next.sa_sigaction = if ignore {
				libc::SIG_IGN
			} else {
				let handler: extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void) =
					on_signal;
				handler as libc::sighandler_t
			};
			next.sa_flags = libc::SA_RESTART | libc::SA_SIGINFO;
			// SAFETY: next is initialized and the mask is a valid writable
			// sigset_t.
			unsafe { libc::sigemptyset(&raw mut next.sa_mask) };
			// SAFETY: next is a valid signal disposition.
			if unsafe { libc::sigaction(number, &raw const next, ptr::null_mut()) } != 0 {
				return Err(io::Error::last_os_error());
			}
			crate::sys::dispositions_changed();
			let anew = !ignore && self.caught & bit(number) == 0;
			if ignore {
				self.caught &= !bit(number);
			} else {
				self.caught |= bit(number);
			}
			if anew {
				crate::process::sentinel::witness().flush(bit(number));
			}
			Ok(())
		}

		/// In-engine work beside the root runs (`on`) or ends: while it runs
		/// each signal whose default action ends the process, and that the
		/// shell has no disposition of its own for, is caught, so the engine
		/// gives it to the root and to that work by their own rules (the root
		/// then dies of it: [`die_of`](super::die_of)), where its default
		/// would end the work with obash. Not `KILL`, the fault signals, a
		/// pipe's or a resource limit's (this process's own), one ignored on
		/// entry, nor one `may_catch` refuses.
		pub fn set_work(&mut self, on: bool, may_catch: impl Fn(Signal) -> bool) {
			let mut want = 0u64;
			if on {
				for number in 1..=64u8 {
					if let Some(sig) = Signal::from_number(number, Platform::current())
						&& work_signal(sig)
						&& may_catch(sig)
					{
						want |= 1 << (number - 1);
					}
				}
			}
			let mut newly = 0u64;
			for number in 1..=64i32 {
				let b = bit(number);
				if (want ^ self.work) & b == 0 {
					continue;
				}
				let Ok(Some(original)) = self.original_of(number) else {
					want &= !b;
					continue;
				};
				if self.shells & b != 0 {
					continue;
				}
				if want & b != 0 {
					// Marked caught first: the one flush below covers it.
					let anew = self.caught & b == 0;
					self.caught |= b;
					if self.install(number, false).is_err() {
						if anew {
							self.caught &= !b;
						}
						want &= !b;
					} else if anew {
						newly |= b;
					}
				} else {
					let _ = self.restore(number, original);
				}
			}
			self.work = want;
			if newly != 0 {
				crate::process::sentinel::witness().flush(newly);
			}
		}

		/// Let `sig`, even if ignored on entry, be trapped: zsh has no POSIX
		/// rule against it. Dropping the table still restores the entry
		/// disposition.
		pub fn forget_ignored(&mut self, sig: Signal) {
			let number = i32::from(sig.number(Platform::current()));
			if !self.forgotten.contains(&number) {
				self.forgotten.push(number);
			}
		}

		/// Deliver the OS signals caught since the last call to the root
		/// vproc: one the kernel sent the whole process group as
		/// [`SigTarget::Group`] ([`batch`]); any other as the sentinel tells it
		/// ([`crate::process::sentinel`]): the group's as `Group`, the pid's
		/// alone as [`SigTarget::Alone`], and without a sentinel as
		/// [`SigTarget::Outside`].
		pub fn dispatch(ctl: &ControlHandle, root: Vpid) {
			use crate::process::sentinel::Kind;
			// What the processes of subshells caught, first: a signal to the
			// process group that one of them caught has reached this process
			// too once they are taken ([`helper::take_arrivals`]).
			let arrivals = crate::process::helper::take_arrivals();
			let pending = PENDING.swap(0, Ordering::SeqCst);
			if pending == 0 {
				if !arrivals.is_empty() {
					crate::process::helper::deliver_arrivals(ctl, arrivals);
				}
				return;
			}
			// Those of this batch; a later delivery's mark stays for the next.
			let kernel = FROM_KERNEL.fetch_and(!pending, Ordering::AcqRel) & pending;
			// SAFETY: getsid and getpid take no pointer and cannot fail here.
			let leads_session = unsafe { libc::getsid(0) == libc::getpid() };
			let mut witness = crate::process::sentinel::witness();
			for (number, group) in batch(pending, kernel, leads_session) {
				let Some(signal) = Signal::from_number(number, Platform::current()) else {
					continue;
				};
				let sent_by_kernel = kernel & bit(i32::from(number)) != 0;
				let target = match (group, witness.classify(number, sent_by_kernel)) {
					(true, _) | (false, Kind::Group) => SigTarget::Group(root),
					(false, Kind::Alone) => SigTarget::Alone(root),
					(false, Kind::Coalesced) => continue,
					(false, Kind::Unknown) => SigTarget::Outside(root),
				};
				if matches!(target, SigTarget::Group(_)) {
					crate::process::helper::group_delivered(i32::from(number));
				}
				ctl.signal(target, signal);
			}
			drop(witness);
			if !arrivals.is_empty() {
				crate::process::helper::deliver_arrivals(ctl, arrivals);
			}
		}
	}

	/// Whether [`Signals::set_work`] catches `sig`: its default action ends
	/// the process, and it is not `KILL`, a fault signal (an instruction's),
	/// `PIPE` (a write of this process's own) or a resource limit's
	/// (`XCPU`, `XFSZ`: this process's own).
	fn work_signal(sig: Signal) -> bool {
		sig.default_action() == crate::bash::signal::DefaultAction::Terminate
			&& !matches!(
				sig,
				Signal::Kill
					| Signal::Pipe
					| Signal::Ill
					| Signal::Trap
					| Signal::Abrt
					| Signal::Bus
					| Signal::Fpe
					| Signal::Segv
					| Signal::Sys
					| Signal::Emt
					| Signal::Xcpu
					| Signal::Xfsz
			)
	}

	/// The signal numbers of `pending`, lowest first, each with whether the
	/// kernel sent it to the whole process group: marked in `kernel`
	/// ([`FROM_KERNEL`]), except a `HUP` to a shell that leads its session. A
	/// terminal's hangup sends its `HUP` to the session leader alone (Linux
	/// `tty_signal_session_leader`); to a shell that does not lead it, a
	/// kernel's `HUP` is the one the foreground group gets when the leader
	/// exits (`disassociate_ctty`).
	fn batch(
		mut pending: u64,
		mut kernel: u64,
		leads_session: bool,
	) -> impl Iterator<Item = (u8, bool)> {
		if leads_session {
			kernel &= !bit(libc::SIGHUP);
		}
		std::iter::from_fn(move || {
			if pending == 0 {
				return None;
			}
			let low = pending.isolate_lowest_one();
			pending &= pending - 1;
			Some((low.trailing_zeros() as u8 + 1, kernel & low != 0))
		})
	}

	impl Drop for Signals {
		fn drop(&mut self) {
			for (number, action) in &self.original {
				// SAFETY: each saved disposition came from sigaction; the CLI owns
				// these registrations until it exits.
				unsafe { libc::sigaction(*number, action, ptr::null_mut()) };
			}
			crate::sys::dispositions_changed();
			PENDING.store(0, Ordering::Relaxed);
			FROM_KERNEL.store(0, Ordering::Relaxed);
		}
	}

	/// The job-control and termination signals a shell relies on the
	/// default actions of.
	const SHELL_SET: [libc::c_int; 12] = [
		libc::SIGHUP,
		libc::SIGINT,
		libc::SIGQUIT,
		libc::SIGTERM,
		libc::SIGPIPE,
		libc::SIGALRM,
		libc::SIGTSTP,
		libc::SIGTTIN,
		libc::SIGTTOU,
		libc::SIGCHLD,
		libc::SIGWINCH,
		libc::SIGCONT,
	];

	/// Whether an embedding runtime hands `sig` over to the shell
	/// ([`SHELL_SET`]): the shell may catch it by its own rules.
	pub fn handed_over(sig: Signal) -> bool {
		SHELL_SET.contains(&i32::from(sig.number(Platform::current())))
	}

	/// The dispositions an embedding runtime (Bun) installed for the
	/// shell's signals, put back to `SIG_DFL` for the shell's run and
	/// restored when dropped. Only [`SHELL_SET`] is touched: the runtime's
	/// engine may use any other signal. A handler function is the
	/// runtime's own; an ignored signal was inherited and stays ignored,
	/// except `SIGPIPE`, which the runtime ignores itself (a pipeline stage
	/// writing into a closed pipe must die of it).
	pub struct RuntimeSignals {
		saved: Vec<(libc::c_int, libc::sigaction)>,
	}

	impl RuntimeSignals {
		/// Reset the runtime's dispositions.
		///
		/// # Errors
		///
		/// When a disposition cannot be read or set (the ones already reset
		/// are restored).
		pub fn reset() -> io::Result<Self> {
			let mut this = Self { saved: Vec::new() };
			for number in SHELL_SET {
				// SAFETY: the kernel initializes the action on success.
				let mut old: libc::sigaction = unsafe { std::mem::zeroed() };
				// SAFETY: a null new action queries the current disposition.
				if unsafe { libc::sigaction(number, ptr::null(), &raw mut old) } != 0 {
					return Err(io::Error::last_os_error());
				}
				let foreign = match old.sa_sigaction {
					libc::SIG_DFL => false,
					libc::SIG_IGN => number == libc::SIGPIPE,
					_ => true,
				};
				if !foreign {
					continue;
				}
				// SAFETY: an all-zero sigaction with SIG_DFL and an emptied
				// mask is a valid disposition.
				let mut dfl: libc::sigaction = unsafe { std::mem::zeroed() };
				dfl.sa_sigaction = libc::SIG_DFL;
				// SAFETY: the mask is a valid writable sigset_t.
				unsafe { libc::sigemptyset(&raw mut dfl.sa_mask) };
				// SAFETY: `dfl` is a valid disposition.
				if unsafe { libc::sigaction(number, &raw const dfl, ptr::null_mut()) } != 0 {
					return Err(io::Error::last_os_error());
				}
				crate::sys::dispositions_changed();
				this.saved.push((number, old));
			}
			Ok(this)
		}
	}

	impl Drop for RuntimeSignals {
		fn drop(&mut self) {
			for (number, action) in self.saved.drain(..).rev() {
				// SAFETY: each saved disposition came from sigaction.
				unsafe { libc::sigaction(number, &raw const action, ptr::null_mut()) };
			}
			crate::sys::dispositions_changed();
		}
	}
}

#[cfg(unix)]
pub use unix::{RuntimeSignals, Signals, arrivals, handed_over};

/// The signal the shell died of ([`super::Exit`]). Unix only: elsewhere a
/// process dies of no signal.
#[cfg(unix)]
#[derive(Clone, Copy, Debug)]
pub struct Death {
	/// The signal's number.
	pub signal:    i32,
	/// An `exec`ed program died of it
	/// ([`Shell::exec_signal`](crate::bash::Shell::exec_signal)): the shell
	/// passes that death on, and dumps no core of its own beside the
	/// program's (zsh and bash `exec` the program, so one core exists).
	pub passed_on: bool,
}

/// End the process by `death`'s signal's default action: the disposition
/// back to the default, the signal unblocked, then raised. A death passed
/// on from an `exec`ed program first makes the process dump no core
/// (`PR_SET_DUMPABLE` 0 on Linux, whatever `core_pattern` says; a core
/// size limit of 0 elsewhere). Returns only when the signal does not end
/// the process.
#[cfg(unix)]
pub fn die_of(death: Death) {
	let Death { signal, passed_on } = death;
	// SAFETY: plain prctl, rlimit, disposition, mask and raise calls on a
	// valid signal number, an initialized limit and a set initialized by
	// sigemptyset.
	unsafe {
		if passed_on {
			#[cfg(target_os = "linux")]
			libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
			#[cfg(not(target_os = "linux"))]
			libc::setrlimit(libc::RLIMIT_CORE, &libc::rlimit { rlim_cur: 0, rlim_max: 0 });
		}
		libc::signal(signal, libc::SIG_DFL);
		let mut set: libc::sigset_t = std::mem::zeroed();
		libc::sigemptyset(&raw mut set);
		libc::sigaddset(&raw mut set, signal);
		libc::pthread_sigmask(libc::SIG_UNBLOCK, &raw const set, std::ptr::null_mut());
		libc::raise(signal);
	}
}

/// Nothing to reset off Unix.
#[cfg(not(unix))]
pub struct RuntimeSignals;

#[cfg(not(unix))]
impl RuntimeSignals {
	/// No dispositions to reset off Unix.
	#[expect(clippy::unnecessary_wraps, reason = "mirrors the Unix signature")]
	pub const fn reset() -> io::Result<Self> {
		Ok(Self)
	}
}

/// Off Unix an embedding runtime keeps no handlers of its own the shell
/// could replace: every signal is handed over.
#[cfg(not(unix))]
pub const fn handed_over(_sig: crate::bash::Signal) -> bool {
	true
}

/// Windows has no signals, only console control events: Ctrl-C
/// (`SIGINT`), Ctrl-Break (`SIGQUIT`, as a terminal's `^\`) and the
/// console closing (`SIGHUP`). A handler registered while the shell traps
/// or ignores one of them turns the event into a pending signal (or drops
/// it) instead of letting Windows end the process; an event the shell
/// leaves at its default goes on to the next handler (the embedding
/// runtime's, else Windows ends the process, as the default action does).
#[cfg(windows)]
mod windows {
	use std::{
		io,
		sync::atomic::{AtomicBool, AtomicU64, Ordering},
	};

	use bstr::BStr;
	use windows_sys::{
		Win32::System::Console::{
			CTRL_BREAK_EVENT, CTRL_C_EVENT, CTRL_CLOSE_EVENT, CTRL_LOGOFF_EVENT, CTRL_SHUTDOWN_EVENT,
			SetConsoleCtrlHandler,
		},
		core::BOOL,
	};

	use crate::bash::{ControlHandle, Platform, SigSet, SigTarget, Signal, Vpid};

	/// Caught signals not yet delivered, one bit per number.
	static PENDING: AtomicU64 = AtomicU64::new(0);
	/// Signals the shell traps (caught into [`PENDING`]).
	static TRAPPED: AtomicU64 = AtomicU64::new(0);
	/// Signals the shell ignores.
	static IGNORED: AtomicU64 = AtomicU64::new(0);
	/// [`on_event`] is registered.
	static REGISTERED: AtomicBool = AtomicBool::new(false);

	fn bit(sig: Signal) -> u64 {
		1u64 << (u32::from(sig.number(Platform::Windows)) - 1)
	}

	/// The signal a console control event stands for.
	const fn signal_of(event: u32) -> Option<Signal> {
		match event {
			CTRL_C_EVENT => Some(Signal::Int),
			CTRL_BREAK_EVENT => Some(Signal::Quit),
			CTRL_CLOSE_EVENT | CTRL_LOGOFF_EVENT | CTRL_SHUTDOWN_EVENT => Some(Signal::Hup),
			_ => None,
		}
	}

	/// The console control handler. Windows runs it on a thread of its own,
	/// not interrupting the shell's (no async-signal constraints): no shell
	/// calls; the one lock it takes is the spawner's short group registry.
	pub(super) unsafe extern "system" fn on_event(event: u32) -> BOOL {
		let Some(sig) = signal_of(event) else {
			return 0;
		};
		let b = bit(sig);
		if event == CTRL_C_EVENT {
			// The job `fg` brought to the foreground leads console groups of
			// its own (one per stage), out of the console's Ctrl-C: they get
			// it as `CTRL_BREAK`, as a Unix terminal sends `SIGINT` to its
			// foreground group, and the shell, not in them, does not. A job
			// whose stages all ended leaves the event to the shell.
			let fg = crate::sys::console::ctrl_c_forward();
			if fg != 0 && crate::sys::break_console_groups(fg) {
				return 1;
			}
		}
		if TRAPPED.load(Ordering::Relaxed) & b != 0 {
			PENDING.fetch_or(b, Ordering::Relaxed);
			super::mark_wake();
			if sig == Signal::Int {
				crate::sys::console::ctrl_c_claimed();
			}
			return 1;
		}
		let ignored = IGNORED.load(Ordering::Relaxed) & b != 0;
		if ignored && sig == Signal::Int {
			crate::sys::console::ctrl_c_claimed();
		}
		BOOL::from(ignored)
	}

	/// The process host's console events; dropping it unregisters the
	/// handler.
	#[derive(Default)]
	pub struct Signals;

	impl Signals {
		/// Signals ignored when the process started: Windows exposes no
		/// inherited console-event disposition, so none.
		pub const fn ignored() -> SigSet {
			SigSet::EMPTY
		}

		/// Trap (`Some`), ignore (`Some("")`) or default (`None`) `sig`.
		#[expect(
			clippy::needless_pass_by_ref_mut,
			clippy::unused_self,
			reason = "the signature of the Unix `Signals::set`"
		)]
		pub fn set(&mut self, sig: Signal, action: Option<&BStr>) -> io::Result<bool> {
			if !matches!(sig, Signal::Int | Signal::Quit | Signal::Hup) {
				return Ok(true);
			}
			let b = bit(sig);
			let (trap, ignore) = match action {
				None => (false, false),
				Some(a) if a.is_empty() => (false, true),
				Some(_) => (true, false),
			};
			if (trap || ignore)
				&& !REGISTERED.swap(true, Ordering::AcqRel)
				// SAFETY: `on_event` is a valid handler for the process's
				// lifetime.
				&& unsafe { SetConsoleCtrlHandler(Some(on_event), 1) } == 0
			{
				REGISTERED.store(false, Ordering::Release);
				return Err(io::Error::last_os_error());
			}
			if trap {
				if sig == Signal::Int {
					// A process started in a new group, or under a host that
					// turned Ctrl-C off, gets no `CTRL_C_EVENT` at all, handler
					// or not: a shell catching `SIGINT` takes it back on, as
					// an interactive Unix shell catches a `SIGINT` ignored on
					// entry.
					// SAFETY: a null handler with FALSE only clears the flag.
					unsafe { SetConsoleCtrlHandler(None, 0) };
				}
				TRAPPED.fetch_or(b, Ordering::AcqRel);
			} else {
				TRAPPED.fetch_and(!b, Ordering::AcqRel);
			}
			if ignore {
				IGNORED.fetch_or(b, Ordering::AcqRel);
			} else {
				IGNORED.fetch_and(!b, Ordering::AcqRel);
			}
			if sig == Signal::Int {
				crate::sys::console::claim_ctrl_c(trap || ignore);
			}
			Ok(true)
		}

		/// Nothing to remember: no disposition is inherited but Ctrl-C's.
		#[expect(
			clippy::unused_self,
			clippy::needless_pass_by_ref_mut,
			clippy::missing_const_for_fn,
			reason = "mirrors the Unix `Signals::forget_ignored` signature"
		)]
		pub fn forget_ignored(&mut self, _sig: Signal) {}

		/// Deliver the console events caught since the last call to the
		/// root vproc.
		pub fn dispatch(ctl: &ControlHandle, root: Vpid) {
			let mut pending = PENDING.swap(0, Ordering::AcqRel);
			while pending != 0 {
				let number = pending.trailing_zeros() as u8 + 1;
				pending &= pending - 1;
				if let Some(signal) = Signal::from_number(number, Platform::Windows) {
					ctl.signal(SigTarget::Vpid(root), signal);
				}
			}
		}
	}

	impl Drop for Signals {
		fn drop(&mut self) {
			TRAPPED.store(0, Ordering::Release);
			crate::sys::console::claim_ctrl_c(false);
			IGNORED.store(0, Ordering::Release);
			PENDING.store(0, Ordering::Release);
			if REGISTERED.swap(false, Ordering::AcqRel) {
				// SAFETY: removes the handler registered above.
				unsafe { SetConsoleCtrlHandler(Some(on_event), 0) };
			}
		}
	}

	#[cfg(test)]
	mod tests {
		use super::*;

		/// Ctrl-C killed the shell at its prompt: a trapped event must be
		/// claimed (TRUE) and become a pending `SIGINT`; an untrapped one
		/// goes on to Windows' default (FALSE).
		#[test]
		fn trapped_ctrl_c_becomes_a_pending_sigint() {
			let mut signals = Signals;
			// SAFETY: the handler only touches atomics.
			assert_eq!(unsafe { on_event(CTRL_C_EVENT) }, 0);
			signals.set(Signal::Int, Some(BStr::new("x"))).unwrap();
			// SAFETY: as above.
			assert_eq!(unsafe { on_event(CTRL_C_EVENT) }, 1);
			assert_eq!(PENDING.swap(0, Ordering::AcqRel), bit(Signal::Int));
			signals.set(Signal::Int, Some(BStr::new(""))).unwrap();
			// SAFETY: as above.
			assert_eq!(unsafe { on_event(CTRL_C_EVENT) }, 1);
			assert_eq!(PENDING.load(Ordering::Acquire), 0);
			drop(signals);
		}
	}
}

#[cfg(windows)]
pub use windows::Signals;
