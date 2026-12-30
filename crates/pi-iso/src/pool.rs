//! A fixed pool of threads for blocking isolation work.
//!
//! Starting, stopping and walking a checkout block for as long as the copy,
//! the mount or the removal takes. On tokio's blocking pool each such call
//! that finds every thread busy starts a new one (up to 512), and a burst of
//! isolated spawns started about 30. In glibc each new thread may get a malloc
//! arena of its own, and an arena keeps the memory its thread used once the
//! thread is gone: `malloc_trim` does not shrink the top of a non-main arena.
//! [`POOL_THREADS`] threads that live as long as the process use at most that
//! many arenas, however many runs a session starts.

use std::{
	panic::{self, AssertUnwindSafe},
	sync::{Arc, LazyLock, Mutex, PoisonError, mpsc},
	thread,
};

use tokio::sync::oneshot;

use crate::{IsoError, IsoResult};

/// Threads in the pool: the isolation work that runs at once.
pub const POOL_THREADS: usize = 4;

type Job = Box<dyn FnOnce() + Send>;

/// Where jobs go, or why the pool could not start. The threads start on the
/// first job.
static POOL: LazyLock<Result<mpsc::Sender<Job>, String>> = LazyLock::new(start);

fn start() -> Result<mpsc::Sender<Job>, String> {
	let (jobs, queue) = mpsc::channel::<Job>();
	let queue = Arc::new(Mutex::new(queue));
	for index in 0..POOL_THREADS {
		let queue = Arc::clone(&queue);
		thread::Builder::new()
			.name(format!("pi-iso-pool-{index}"))
			.spawn(move || {
				loop {
					let job = queue.lock().unwrap_or_else(PoisonError::into_inner).recv();
					let Ok(job) = job else {
						return;
					};
					// A job that panics drops its result's sender: its caller gets
					// the error, and the thread stays in the pool.
					let _ = panic::catch_unwind(AssertUnwindSafe(job));
				}
			})
			.map_err(|err| format!("start isolation pool thread {index}: {err}"))?;
	}
	Ok(jobs)
}

/// Runs `work` on the pool, and waits for its result without blocking the
/// caller's runtime thread.
///
/// # Errors
/// [`IsoError::Other`] when the pool could not start, or `work` panicked.
pub async fn run<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> IsoResult<T> {
	let jobs = POOL.as_ref().map_err(IsoError::other)?;
	let (done, result) = oneshot::channel();
	jobs
		.send(Box::new(move || {
			let _ = done.send(work());
		}))
		.map_err(|_| IsoError::other("the isolation pool stopped"))?;
	result
		.await
		.map_err(|_| IsoError::other("an isolation pool job panicked"))
}

#[cfg(test)]
mod tests {
	use std::{
		collections::HashSet,
		sync::{Arc, Barrier},
	};

	use super::*;

	/// Every job in `jobs` started at once on the caller's runtime; their
	/// results in order.
	async fn run_all<T: Send + 'static>(
		jobs: impl IntoIterator<Item = impl FnOnce() -> T + Send + 'static>,
	) -> Vec<IsoResult<T>> {
		let handles: Vec<_> = jobs.into_iter().map(|job| tokio::spawn(run(job))).collect();
		let mut results = Vec::with_capacity(handles.len());
		for handle in handles {
			results.push(handle.await.expect("the task ran"));
		}
		results
	}

	/// Work runs on the pool's threads, [`POOL_THREADS`] of them at once and
	/// no more, and a panicking job fails only its own caller.
	#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
	async fn runs_work_on_a_fixed_set_of_threads() {
		let barrier = Arc::new(Barrier::new(POOL_THREADS));
		// Every job waits until all of them hold a thread: the pool runs that
		// many at once.
		let names: HashSet<_> = run_all((0..POOL_THREADS).map(|_| {
			let barrier = Arc::clone(&barrier);
			move || {
				barrier.wait();
				thread::current().name().map(str::to_owned)
			}
		}))
		.await
		.into_iter()
		.map(|name| name.expect("ran").expect("a named thread"))
		.collect();
		assert_eq!(names.len(), POOL_THREADS);
		assert!(names.iter().all(|name| name.starts_with("pi-iso-pool-")), "{names:?}");

		let err = run(|| panic!("a job that panics"))
			.await
			.expect_err("the panic fails its caller");
		assert!(err.to_string().contains("panicked"), "{err}");
		let threads: HashSet<_> = run_all((0..POOL_THREADS * 4).map(|_| || thread::current().id()))
			.await
			.into_iter()
			.map(|id| id.expect("ran after the panic"))
			.collect();
		assert!(threads.len() <= POOL_THREADS, "{} threads", threads.len());
	}
}
