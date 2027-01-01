//! Counts of the engine's own work, for a test in another process.
//!
//! The counts: wakes the drive loop's park lost to its time-out, retries and
//! passes of the drive loop that went round without blocking or progress, and
//! jobs handed to helper threads or waited for on them. Each counts an event,
//! not a time, so load moves none of them. Only tests and `test-support`
//! builds have this module, so a product build pays nothing for the counts.
//!
//! The counts live in this process until `publish` moves them into a file
//! that a test in another process maps and reads ([`ENV`]), so a reading
//! makes no call in the shell.

use std::{
	ptr,
	sync::atomic::{AtomicPtr, AtomicU64, Ordering},
};

/// The environment variable that names the file `obash` publishes its
/// counts in. `obash` takes it out of its shell's environment.
pub const ENV: &str = "PI_SHELL_WORK";

/// The first word of a file once [`publish`] has put the counts in it.
#[cfg(unix)]
const MAGIC: u64 = u64::from_le_bytes(*b"shwork01");

/// The counts, in the layout of a published file.
#[repr(C)]
struct Counts {
	#[cfg(unix)]
	magic:  AtomicU64,
	/// Parks of the drive loop that ended by their time-out after a wake
	/// was delivered to every waker registered for it
	/// ([`crate::bash::ControlHandle::wake_delivered`]).
	lost:   AtomicU64,
	/// Retries that left a vproc parked on the key it waited on, right
	/// after a retry that did the same with no park of the drive loop
	/// between; `Blocked` steps right after a `Blocked` step with no park
	/// and no turn between; looks of the drive loop's wait that found the
	/// shell not runnable with no park since the last such look; and parks
	/// given no time to wait.
	spins:  AtomicU64,
	/// Chunks handed to a writer thread.
	writes: AtomicU64,
	/// Externals started.
	spawns: AtomicU64,
	/// Host timers, and the readiness thread's timed wakes, armed or fired.
	timers: AtomicU64,
	/// Waits for the readiness thread to leave a wait that held a watch
	/// being dropped.
	#[cfg(unix)]
	waits:  AtomicU64,
	/// Calls of [`crate::sys::Parker::park`].
	parks:  AtomicU64,
	/// Turns of a vproc.
	turns:  AtomicU64,
}

impl Counts {
	const fn new() -> Self {
		Self {
			#[cfg(unix)]
			magic:              AtomicU64::new(0),
			lost:               AtomicU64::new(0),
			spins:              AtomicU64::new(0),
			writes:             AtomicU64::new(0),
			spawns:             AtomicU64::new(0),
			timers:             AtomicU64::new(0),
			#[cfg(unix)]
			waits:              AtomicU64::new(0),
			parks:              AtomicU64::new(0),
			turns:              AtomicU64::new(0),
		}
	}

	#[cfg(unix)]
	const fn fields(&self) -> [&AtomicU64; 8] {
		[
			&self.lost,
			&self.spins,
			&self.writes,
			&self.spawns,
			&self.timers,
			&self.waits,
			&self.parks,
			&self.turns,
		]
	}
}

static LOCAL: Counts = Counts::new();

/// [`LOCAL`], or the mapping of the published file.
static AT: AtomicPtr<Counts> = AtomicPtr::new(ptr::from_ref(&LOCAL).cast_mut());

fn counts() -> &'static Counts {
	// SAFETY: `AT` holds `LOCAL` or a mapping that `publish` never unmaps.
	unsafe { &*AT.load(Ordering::Acquire) }
}

pub(crate) fn lost() {
	counts().lost.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn spin() {
	counts().spins.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn wrote() {
	counts().writes.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn spawned() {
	counts().spawns.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn timer() {
	counts().timers.fetch_add(1, Ordering::Relaxed);
}

#[cfg(unix)]
pub(crate) fn waited() {
	counts().waits.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn parked() {
	// Release: a reader that sees this park also sees every turn before it
	// (`Reader::read` loads `parks` before `turns`).
	counts().parks.fetch_add(1, Ordering::Release);
}

pub(crate) fn turned() {
	counts().turns.fetch_add(1, Ordering::Relaxed);
}

/// The calls of [`crate::sys::Parker::park`] so far.
pub(crate) fn parks() -> u64 {
	counts().parks.load(Ordering::Relaxed)
}

/// The turns of vprocs so far.
pub(crate) fn turns() -> u64 {
	counts().turns.load(Ordering::Relaxed)
}

/// The spins so far (`Counts::spins`), for a test in this process.
#[cfg(test)]
pub(crate) fn spins() -> u64 {
	counts().spins.load(Ordering::Relaxed)
}

/// Count into the file at `path` from now on, for a `Reader` in another
/// process.
///
/// The counts so far go with them. Called before the process starts a
/// thread: a count made meanwhile on another thread could miss the file.
///
/// # Errors
///
/// When the file cannot be created, sized or mapped.
#[cfg(unix)]
pub fn publish(path: &std::path::Path) -> std::io::Result<()> {
	use std::os::fd::AsRawFd;
	let file = std::fs::OpenOptions::new()
		.read(true)
		.write(true)
		.create(true)
		.truncate(true)
		.open(path)?;
	let len = size_of::<Counts>();
	file.set_len(len as u64)?;
	// SAFETY: maps `len` bytes of an open file that is readable and
	// writable, shared; the mapping outlives the descriptor and is never
	// unmapped.
	let map = unsafe {
		libc::mmap(
			ptr::null_mut(),
			len,
			libc::PROT_READ | libc::PROT_WRITE,
			libc::MAP_SHARED,
			file.as_raw_fd(),
			0,
		)
	};
	if map == libc::MAP_FAILED {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: the mapping is page-aligned, `len` bytes long and zeroed by
	// `set_len`: atomics of zero, for the rest of the process.
	let published: &'static Counts = unsafe { &*map.cast::<Counts>() };
	for (to, from) in published.fields().into_iter().zip(counts().fields()) {
		to.store(from.load(Ordering::Relaxed), Ordering::Relaxed);
	}
	published.magic.store(MAGIC, Ordering::Release);
	AT.store(ptr::from_ref(published).cast_mut(), Ordering::Release);
	Ok(())
}

/// The counts of a published file at one look.
#[cfg(unix)]
#[doc(hidden)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Work {
	pub lost:   u64,
	pub spins:  u64,
	pub writes: u64,
	pub spawns: u64,
	pub timers: u64,
	pub waits:  u64,
	/// `parks` and `turns` are no work: a park with no turn since a moment
	/// shows that the engine had no wake left to act on at that moment.
	pub parks:  u64,
	pub turns:  u64,
}

#[cfg(unix)]
impl Work {
	/// The counts made since `earlier`.
	#[must_use]
	pub const fn since(self, earlier: Self) -> Self {
		Self {
			lost:   self.lost.wrapping_sub(earlier.lost),
			spins:  self.spins.wrapping_sub(earlier.spins),
			writes: self.writes.wrapping_sub(earlier.writes),
			spawns: self.spawns.wrapping_sub(earlier.spawns),
			timers: self.timers.wrapping_sub(earlier.timers),
			waits:  self.waits.wrapping_sub(earlier.waits),
			parks:  self.parks.wrapping_sub(earlier.parks),
			turns:  self.turns.wrapping_sub(earlier.turns),
		}
	}
}

/// The published file of another process, mapped.
#[cfg(unix)]
#[doc(hidden)]
pub struct Reader {
	map: ptr::NonNull<Counts>,
}

#[cfg(unix)]
impl Reader {
	/// Map the file at `path`, in which a process published its counts.
	///
	/// # Errors
	///
	/// When it cannot be opened or mapped, or holds no published counts.
	pub fn open(path: &std::path::Path) -> std::io::Result<Self> {
		use std::os::fd::AsRawFd;
		let unpublished =
			|| std::io::Error::other(format!("{}: no counts published", path.display()));
		let file = std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open(path)?;
		let len = size_of::<Counts>();
		if file.metadata()?.len() < len as u64 {
			return Err(unpublished());
		}
		// SAFETY: maps `len` bytes of an open file that is readable and
		// writable, shared, until `drop`.
		let map = unsafe {
			libc::mmap(
				ptr::null_mut(),
				len,
				libc::PROT_READ | libc::PROT_WRITE,
				libc::MAP_SHARED,
				file.as_raw_fd(),
				0,
			)
		};
		if map == libc::MAP_FAILED {
			return Err(std::io::Error::last_os_error());
		}
		let map = ptr::NonNull::new(map.cast::<Counts>())
			.ok_or_else(|| std::io::Error::other("mmap returned a null mapping"))?;
		let reader = Self { map };
		if reader.counts().magic.load(Ordering::Acquire) != MAGIC {
			return Err(unpublished());
		}
		Ok(reader)
	}

	const fn counts(&self) -> &Counts {
		// SAFETY: a mapping of `size_of::<Counts>()` bytes, page-aligned,
		// live until `drop`.
		unsafe { self.map.as_ref() }
	}

	/// The counts now.
	#[must_use]
	pub fn read(&self) -> Work {
		let c = self.counts();
		Work {
			lost:   c.lost.load(Ordering::Acquire),
			spins:  c.spins.load(Ordering::Acquire),
			writes: c.writes.load(Ordering::Acquire),
			spawns: c.spawns.load(Ordering::Acquire),
			timers: c.timers.load(Ordering::Acquire),
			waits:  c.waits.load(Ordering::Acquire),
			// `parks` before `turns`: with `parked`'s Release, a park this
			// read sees comes with every turn before it.
			parks:  c.parks.load(Ordering::Acquire),
			turns:  c.turns.load(Ordering::Acquire),
		}
	}
}

#[cfg(unix)]
impl Drop for Reader {
	fn drop(&mut self) {
		// SAFETY: unmaps the mapping `open` made, which nothing uses after.
		let _ = unsafe { libc::munmap(self.map.as_ptr().cast(), size_of::<Counts>()) };
	}
}
