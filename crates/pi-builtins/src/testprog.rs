//! Programs a test writes and then runs: rsync's fake remote shells, the
//! locale utilities the locale tests put in place of the system's, and any
//! other program a test makes in order to run it.
//!
//! The test binary runs its tests as threads of one process. While this
//! process holds a file open for writing, every child another thread forks
//! gets a copy of that descriptor and keeps it until the child execs or
//! exits, and the kernel refuses to run a file someone holds open for writing
//! (`ETXTBSY`, "Text file busy"). So this process never opens a program for
//! writing: a child writes it, and no fork of this process can inherit a
//! descriptor that was never here.

use std::{cell::Cell, path::Path, process::Command};

thread_local! {
	/// Make [`write`] fork a child in the middle of its write, as a fork by
	/// another thread would, that keeps a copy of every descriptor this
	/// process then holds until [`end_lingering`].
	pub(crate) static LINGER: Cell<bool> = const { Cell::new(false) };

	/// The child [`LINGER`] made, if any.
	pub(crate) static LINGERING: Cell<Option<libc::pid_t>> = const { Cell::new(None) };
}

/// Writes `text` to `path`, mode 0755, through a child `sh`.
pub(crate) fn write(path: &Path, text: &str) {
	let mut writer = Command::new("/bin/sh")
		.args(["-c", "printf '%s' \"$2\" > \"$1\" && chmod 755 \"$1\"", "sh"])
		.arg(path)
		.arg(text)
		.spawn()
		.unwrap_or_else(|error| panic!("writing {}: {error}", path.display()));
	linger();
	let status = writer.wait().unwrap();
	assert!(status.success(), "writing {}: {status}", path.display());
}

/// With [`LINGER`] set on this thread, forks the child it asks for.
fn linger() {
	if !LINGER.get() {
		return;
	}
	// SAFETY: the child calls only `pause`, which is async-signal-safe, until
	// `end_lingering` kills it.
	let pid = unsafe { libc::fork() };
	assert!(pid >= 0, "fork: {}", std::io::Error::last_os_error());
	if pid == 0 {
		loop {
			// SAFETY: as above.
			unsafe { libc::pause() };
		}
	}
	LINGERING.set(Some(pid));
}

/// Kills and reaps the child [`LINGER`] made.
pub(crate) fn end_lingering() {
	if let Some(pid) = LINGERING.take() {
		// SAFETY: `pid` is this thread's own child, not yet reaped.
		unsafe {
			libc::kill(pid, libc::SIGKILL);
			libc::waitpid(pid, std::ptr::null_mut(), 0);
		}
	}
}

/// What the waits of busy tool spawns ([`crate::host::busy_sleep`],
/// [`crate::host::spawn_tool_async`]) did on the thread that watches them
/// ([`watch_busy_waits`]): the hook is the thread's, so another test's
/// busy spawn on another thread counts nothing here.
#[derive(Default)]
struct BusyWaits {
	/// Each wait, in milliseconds, in order.
	waited:     Vec<u64>,
	/// Each wait of an async spawn whose timer ran out, in order
	/// ([`at_busy_woke`]).
	woke:       Vec<u64>,
	/// The holder the first wait lets go of.
	holder:     Option<Holder>,
	/// What the first wait does before that ([`at_first_busy_wait`]).
	at_wait:    Option<Box<dyn FnOnce()>>,
	/// What the first wait of a given length does ([`at_busy_wait_of`]).
	at_wait_of: Option<(u64, Box<dyn FnOnce()>)>,
	/// How many tries of a synchronous busy spawn this thread started.
	tries:      usize,
	/// What the given try (counted from 0) does before it starts
	/// ([`before_busy_try`]).
	at_try:     Option<(usize, Box<dyn FnOnce()>)>,
}

thread_local! {
	static BUSY_HOOK: std::cell::RefCell<Option<BusyWaits>> = const { std::cell::RefCell::new(None) };
}

/// Count the waits of busy tool spawns made from this thread, from now.
pub(crate) fn watch_busy_waits() {
	BUSY_HOOK.with(|hook| *hook.borrow_mut() = Some(BusyWaits::default()));
}

/// The test hook of a busy tool spawn's wait of `ms` ms: count it, run
/// what [`at_first_busy_wait`] and [`at_busy_wait_of`] left for it, then
/// kill and reap the holder [`let_go_at_busy_wait`] left, so the program is
/// free before the next try.
pub(crate) fn at_busy_wait(ms: u64) {
	let (at_wait, at_wait_of, holder) = BUSY_HOOK.with(|hook| {
		let mut hook = hook.borrow_mut();
		let Some(waits) = hook.as_mut() else {
			return (None, None, None);
		};
		waits.waited.push(ms);
		let at_wait_of = match waits.at_wait_of.take() {
			Some((of, action)) if of == ms => Some(action),
			other => {
				waits.at_wait_of = other;
				None
			},
		};
		(waits.at_wait.take(), at_wait_of, waits.holder.take())
	});
	if let Some(at_wait) = at_wait {
		at_wait();
	}
	if let Some(at_wait_of) = at_wait_of {
		at_wait_of();
	}
	drop(holder);
}

/// The test hook of an async busy spawn whose wait of `ms` ms ran out.
pub(crate) fn at_busy_woke(ms: u64) {
	BUSY_HOOK.with(|hook| {
		if let Some(waits) = hook.borrow_mut().as_mut() {
			waits.woke.push(ms);
		}
	});
}

/// The test hook before each try of a synchronous busy spawn
/// ([`crate::host::spawn_tool`]): run what [`before_busy_try`] left for it.
pub(crate) fn at_busy_try() {
	let action = BUSY_HOOK.with(|hook| {
		let mut hook = hook.borrow_mut();
		let waits = hook.as_mut()?;
		let index = waits.tries;
		waits.tries += 1;
		match waits.at_try.take() {
			Some((at, action)) if at == index => Some(action),
			other => {
				waits.at_try = other;
				None
			},
		}
	});
	if let Some(action) = action {
		action();
	}
}

/// Run `action` before try `index` (counted from 0) of the next
/// synchronous busy spawn this thread watches, before its clock is read.
pub(crate) fn before_busy_try(index: usize, action: impl FnOnce() + 'static) {
	with_busy_waits(|waits| waits.at_try = Some((index, Box::new(action))));
}

/// The busy waits this thread watches ([`watch_busy_waits`]).
fn with_busy_waits<R>(f: impl FnOnce(&mut BusyWaits) -> R) -> R {
	BUSY_HOOK.with(|hook| f(hook.borrow_mut().as_mut().expect("watch_busy_waits first")))
}

/// Let `holder` go at the next wait of a busy tool spawn this thread
/// watches.
pub(crate) fn let_go_at_busy_wait(holder: Holder) {
	with_busy_waits(|waits| waits.holder = Some(holder));
}

/// Run `action` at the next wait of a busy tool spawn this thread
/// watches, before its holder goes: a cancel that comes while the spawn
/// waits.
pub(crate) fn at_first_busy_wait(action: impl FnOnce() + 'static) {
	with_busy_waits(|waits| waits.at_wait = Some(Box::new(action)));
}

/// Run `action` at the next wait of `ms` ms of a busy tool spawn this
/// thread watches.
pub(crate) fn at_busy_wait_of(ms: u64, action: impl FnOnce() + 'static) {
	with_busy_waits(|waits| waits.at_wait_of = Some((ms, Box::new(action))));
}

/// The waits of async busy spawns this thread watches whose timer ran out,
/// in order.
pub(crate) fn take_busy_wakes() -> Vec<u64> {
	with_busy_waits(|waits| std::mem::take(&mut waits.woke))
}

/// The waits the busy tool spawns this thread watches made, in order;
/// a holder no wait let go of is killed and reaped here.
pub(crate) fn take_busy_waits() -> Vec<u64> {
	let (waited, holder) =
		with_busy_waits(|waits| (std::mem::take(&mut waits.waited), waits.holder.take()));
	drop(holder);
	waited
}

/// A process that holds `program` open for writing until it is dropped
/// (a `sleep` with the file on fd 3, opened before it says `held`):
/// another session's child before its exec.
pub(crate) struct Holder(std::process::Child);

impl Holder {
	pub(crate) fn new(program: &std::path::Path) -> Self {
		use std::io::BufRead as _;

		let mut child = std::process::Command::new("/bin/sh")
			.args(["-c", "exec 3>>\"$0\" && echo held && exec sleep 600"])
			.env("PATH", "/usr/bin:/bin")
			.arg(program)
			.stdin(std::process::Stdio::null())
			.stdout(std::process::Stdio::piped())
			.spawn()
			.expect("start the holder");
		let mut said = String::new();
		std::io::BufReader::new(child.stdout.as_mut().expect("holder stdout"))
			.read_line(&mut said)
			.expect("read the holder");
		assert_eq!(said, "held\n", "the holder opened the program for writing");
		Self(child)
	}
}

impl Drop for Holder {
	fn drop(&mut self) {
		let _ = self.0.kill();
		let _ = self.0.wait();
	}
}

/// Whether this kernel refuses to run a program held open for writing
/// (Linux does; gVisor runs it). The probe is a program in `dir`, the
/// calling test's own directory.
pub(crate) fn busy_exec_refused(dir: &std::path::Path) -> bool {
	let probe = dir.join("busy-probe");
	write(&probe, "#!/bin/sh\nexit 0\n");
	let holder = Holder::new(&probe);
	let ran = std::process::Command::new(&probe).status();
	drop(holder);
	ran.err().is_some_and(|error| crate::host::is_busy(&error))
}
