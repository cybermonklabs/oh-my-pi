/*!
The buffer a search is matching in.

While a searcher runs its matcher over one buffer, it records that buffer
here. A matcher that needs a fact about the whole buffer (omp's PCRE2 matcher
needs to know whether it is valid UTF-8) can then work it out once for the
buffer instead of once for every slice of it that the searcher and its sink
hand over.
*/

use std::{
    cell::Cell,
    sync::atomic::{AtomicU64, Ordering},
};

/// A recorded buffer: where it starts, how long it is, and a number that no
/// other recording in the process has.
#[derive(Clone, Copy)]
struct Recorded {
    start: *const u8,
    len: usize,
    id: u64,
}

thread_local! {
    static CURRENT: Cell<Option<Recorded>> = const { Cell::new(None) };
}

/// The number of the next recording. It is shared by all threads, so that
/// a fact cached under a number can move between threads, as the PCRE2
/// matcher's match-data blocks do.
static NEXT_ID: AtomicU64 = AtomicU64::new(0);

/// Puts the recording that was current before back, also on unwinding.
struct Restore(Option<Recorded>);

impl Drop for Restore {
    fn drop(&mut self) {
        CURRENT.with(|current| current.set(self.0));
    }
}

/// Runs `f` with `buf` recorded as the buffer this thread's search is
/// matching in, then puts back what was recorded before.
pub fn record<R>(buf: &[u8], f: impl FnOnce() -> R) -> R {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let recorded = Recorded { start: buf.as_ptr(), len: buf.len(), id };
    let _restore = Restore(CURRENT.with(|current| current.replace(Some(recorded))));
    f()
}

/// Calls `f` with the buffer recorded on this thread and the number of its
/// recording, or with `None` when no search on this thread records one.
///
/// Two calls see the same number only within one call of [`record`], on any
/// thread, so a fact cached under the number stays true of the buffer's
/// bytes.
pub fn with_recorded<R>(f: impl FnOnce(Option<(&[u8], u64)>) -> R) -> R {
    match CURRENT.with(Cell::get) {
        None => f(None),
        Some(recorded) => {
            // SAFETY: `CURRENT` holds a recording only while the call of
            // `record` that made it runs on this thread, and that call
            // borrows the buffer immutably for its whole length until it
            // returns, so the bytes are live and unchanged. The slice cannot
            // outlive `f`.
            let buf = unsafe {
                std::slice::from_raw_parts(recorded.start, recorded.len)
            };
            f(Some((buf, recorded.id)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_for_the_call_only() {
        let outer = b"outer".to_vec();
        let inner = b"in".to_vec();
        assert!(with_recorded(|r| r.is_none()));
        let (outer_id, inner_id) = record(&outer, || {
            let outer_id = with_recorded(|r| {
                let (buf, id) = r.unwrap();
                assert_eq!(buf, b"outer");
                id
            });
            let inner_id = record(&inner, || {
                with_recorded(|r| {
                    let (buf, id) = r.unwrap();
                    assert_eq!(buf, b"in");
                    id
                })
            });
            with_recorded(|r| assert_eq!(r.unwrap(), (&b"outer"[..], outer_id)));
            (outer_id, inner_id)
        });
        assert_ne!(outer_id, inner_id);
        assert!(with_recorded(|r| r.is_none()));
        // A new recording of the same bytes gets a new number.
        let again = record(&outer, || with_recorded(|r| r.unwrap().1));
        assert_ne!(again, outer_id);
    }

    #[test]
    fn unwinding_puts_the_recording_back() {
        let buf = b"x".to_vec();
        let result = std::panic::catch_unwind(|| {
            record(&buf, || panic!("inside"));
        });
        assert!(result.is_err());
        assert!(with_recorded(|r| r.is_none()));
    }
}
