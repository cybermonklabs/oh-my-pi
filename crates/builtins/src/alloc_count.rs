//! The allocator of the unit tests: the system's, and each thread counts the
//! bytes it asks for, so a test can tell what a run it makes on its own
//! thread built ([`allocated`]). A run on another thread, or memory one thread
//! asks for and another frees, counts where it is asked for.

use std::{
	alloc::{GlobalAlloc, Layout, System},
	cell::Cell,
};

thread_local! {
	// No destructor and a constant start: the allocator can read it at any
	// point of a thread's life, and reading it allocates nothing.
	static ALLOCATED: Cell<u64> = const { Cell::new(0) };
}

/// [`System`], counting what each thread asks for.
struct Counting;

#[global_allocator]
static COUNTING: Counting = Counting;

fn count(bytes: usize) {
	// A thread whose locals are gone counts nothing more.
	let bytes = u64::try_from(bytes).unwrap_or(u64::MAX);
	let _ = ALLOCATED.try_with(|allocated| allocated.set(allocated.get().saturating_add(bytes)));
}

// SAFETY: each call goes to `System` unchanged; the count beside it neither
// allocates nor unwinds.
unsafe impl GlobalAlloc for Counting {
	unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
		count(layout.size());
		// SAFETY: the caller's layout, as `GlobalAlloc::alloc` requires.
		unsafe { System.alloc(layout) }
	}

	unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
		count(layout.size());
		// SAFETY: as for `alloc`.
		unsafe { System.alloc_zeroed(layout) }
	}

	unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
		// SAFETY: `ptr` came from this allocator with `layout`.
		unsafe { System.dealloc(ptr, layout) }
	}

	unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
		count(new_size.saturating_sub(layout.size()));
		// SAFETY: `ptr` came from this allocator with `layout`; the caller
		// upholds `new_size`'s contract.
		unsafe { System.realloc(ptr, layout, new_size) }
	}
}

/// The bytes this thread has asked for so far; what a run built is the
/// difference of two readings around it.
pub fn allocated() -> u64 {
	ALLOCATED.with(Cell::get)
}
