//! Test-only helpers shared across `omp-natives` unit tests.
//!
//! Any state exposed here MUST be gated on `#[cfg(test)]` — it does not ship
//! in release builds.

use std::sync::{Mutex, MutexGuard};

/// Global mutex serializing tests that mutate the process-wide
/// [`std::panic`] hook.
///
/// [`std::panic::set_hook`] / [`take_hook`](std::panic::take_hook) act on a
/// single hook shared by every thread in the process. The default Rust test
/// harness runs tests in parallel, so two tests calling
/// `take_hook` + `set_hook(noop)` on their own threads can interleave: the
/// second `take_hook` captures the first test's noop, and when the drops run
/// in the opposite order the noop is restored as the global hook — silently
/// muting crash diagnostics for every later test in the crate. Serializing
/// the whole take → set → run → restore window across every hook-mutating
/// test in this crate eliminates that race.
///
/// [`take_hook`]: std::panic::take_hook
static PANIC_HOOK_MUTEX: Mutex<()> = Mutex::new(());

/// Acquire the process-global panic-hook lock. Hold the returned guard for the
/// entire take → set → run → restore window.
///
/// Recovers from mutex poisoning (a prior test panicked while holding the
/// lock) so a single failing test does not cascade into every later test
/// panicking on `Mutex::lock`.
pub fn lock_panic_hook() -> MutexGuard<'static, ()> {
	PANIC_HOOK_MUTEX
		.lock()
		.unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Boxed panic hook signature, factored out so the [`SilenceHook`] wrapper
/// stays readable — matches [`std::panic::take_hook`]'s return type.
type PanicHook = Box<dyn Fn(&std::panic::PanicHookInfo<'_>) + Sync + Send + 'static>;

/// Suppress the global panic hook for the guard's lifetime, so injected panic
/// tests don't dump backtraces (or persist crash reports) onto the test run.
///
/// [`std::panic::set_hook`] is process-global, so `SilenceHook` holds
/// [`lock_panic_hook`] for the entire take → set → run → restore window.
/// Without that lock, two parallel tests could interleave their hook swaps and
/// permanently install the noop hook, muting crash diagnostics for every later
/// test in the crate.
pub struct SilenceHook {
	prev:   Option<PanicHook>,
	_guard: MutexGuard<'static, ()>,
}

impl SilenceHook {
	#[allow(clippy::new_without_default, reason = "Default acquiring a global lock would surprise")]
	pub fn new() -> Self {
		let guard = lock_panic_hook();
		let prev = std::panic::take_hook();
		std::panic::set_hook(Box::new(|_| {}));
		Self { prev: Some(prev), _guard: guard }
	}
}

impl Drop for SilenceHook {
	fn drop(&mut self) {
		if let Some(prev) = self.prev.take() {
			std::panic::set_hook(prev);
		}
	}
}

/// The variable [`run_in_child`] sets to the full name of the one test the
/// child runs.
const CHILD_TEST_ENV: &str = "OMP_NATIVES_CHILD_TEST";

/// The libtest name of `test` in `module` (a `module_path!()`): the module
/// path without the crate name.
fn test_name(module: &str, test: &str) -> String {
	let module = module.split_once("::").map_or("", |(_, rest)| rest);
	format!("{module}::{test}")
}

/// Whether this process is the child [`run_in_child`] started for `test` in
/// `module`. A child-only test returns at once when this is false.
pub fn is_child(module: &str, test: &str) -> bool {
	std::env::var(CHILD_TEST_ENV).is_ok_and(|name| name == test_name(module, test))
}

/// Run `test` of `module` (a `module_path!()`) alone in a fresh copy of this
/// test binary, and return its stderr once it passed.
///
/// For a test that changes process-wide state, such as a resource limit, or
/// that needs a process-global no other test has touched yet. The child must
/// print `CHILD: start` first, then `CHILD: done` or `SKIPPED: <reason>`, so
/// that a name that matched no test cannot pass.
#[cfg(unix)]
pub fn run_in_child(module: &str, test: &str) -> String {
	use std::os::unix::process::ExitStatusExt;

	let name = test_name(module, test);
	let output = std::process::Command::new(std::env::current_exe().expect("test binary path"))
		.args(["--exact", &name, "--nocapture", "--test-threads=1"])
		.env(CHILD_TEST_ENV, &name)
		.output()
		.expect("start the child test process");
	let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
	eprintln!("child {name}: {} (signal {:?})\n{stderr}", output.status, output.status.signal());
	assert!(output.status.success(), "child {name} failed: {}", output.status);
	assert!(stderr.contains("CHILD: start"), "child {name} ran no test");
	if let Some(reason) = stderr.lines().find(|line| line.starts_with("SKIPPED: ")) {
		eprintln!("child {name} {reason}");
	} else {
		assert!(stderr.contains("CHILD: done"), "child {name} did not finish");
	}
	stderr
}

/// Set this process's soft `RLIMIT_NPROC` and return the previous soft value.
///
/// The kernel counts every task of the real user against it, so `1` makes
/// the next thread start fail with EAGAIN, as a full task limit does, unless
/// the process is privileged.
#[cfg(unix)]
pub fn set_nproc_soft(value: libc::rlim_t) -> libc::rlim_t {
	let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
	// SAFETY: `limit` is a valid, writable `rlimit`.
	assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NPROC, &raw mut limit) }, 0, "getrlimit");
	let previous = limit.rlim_cur;
	limit.rlim_cur = value;
	// SAFETY: `limit` is a valid `rlimit`; lowering a soft limit needs no
	// privilege, and raising it back up to the hard limit neither.
	assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NPROC, &raw const limit) }, 0, "setrlimit");
	previous
}

/// Lower the soft `RLIMIT_NPROC` to 1 and check that a thread start now
/// fails with EAGAIN. Returns the previous soft value to restore, or `None`
/// with the limit already restored when the start was not refused (a
/// privileged process): the caller then skips.
#[cfg(unix)]
pub fn refuse_thread_starts() -> Option<libc::rlim_t> {
	let previous = set_nproc_soft(1);
	match std::thread::Builder::new().spawn(|| ()) {
		Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
			eprintln!("CONTROL: RLIMIT_NPROC=1 refused a thread start: {err}");
			Some(previous)
		},
		started => {
			set_nproc_soft(previous);
			if let Ok(thread) = started {
				let _ = thread.join();
			}
			eprintln!("SKIPPED: RLIMIT_NPROC=1 did not make a thread start fail with EAGAIN here");
			None
		},
	}
}
