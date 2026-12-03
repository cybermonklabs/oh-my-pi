//! WIP repro, not for upstream: a test body runs `ROUNDS` times beside a
//! thread that forks `/bin/true` the whole time (the fork path, through a
//! no-op `pre_exec`), as other tests' threads fork their programs. Each
//! failed round is recorded with its diagnostic.

use std::{
	collections::BTreeMap,
	path::Path,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	thread::JoinHandle,
};

pub(super) const ROUNDS: usize = 300;

/// The forking thread.
pub(super) struct Forker {
	stop:   Arc<AtomicBool>,
	thread: JoinHandle<usize>,
}

impl Forker {
	pub(super) fn start() -> Self {
		let stop = Arc::new(AtomicBool::new(false));
		let thread = {
			let stop = stop.clone();
			std::thread::spawn(move || {
				let mut children = 0usize;
				while !stop.load(Ordering::Relaxed) {
					let mut cmd = std::process::Command::new("/bin/true");
					// SAFETY: the hook does nothing; it makes std fork and exec, as the
					// shell's own spawns with a process group do.
					unsafe { std::os::unix::process::CommandExt::pre_exec(&mut cmd, || Ok(())) };
					let _ = cmd.status();
					children += 1;
				}
				children
			})
		};
		Self { stop, thread }
	}

	/// Stops the thread; the number of children it forked.
	pub(super) fn stop(self) -> usize {
		self.stop.store(true, Ordering::Relaxed);
		self.thread.join().expect("forker")
	}
}

/// The failed rounds of one test.
#[derive(Default)]
pub(super) struct Tally {
	failures: Vec<String>,
	by_diag:  BTreeMap<String, usize>,
}

impl Tally {
	pub(super) fn fail(&mut self, round: usize, key: String, detail: &str) {
		*self.by_diag.entry(key.clone()).or_default() += 1;
		self.failures.push(format!("round {round}: {key} {detail}"));
	}

	/// Prints the count and fails the test if any round failed.
	pub(super) fn finish(self, name: &str, children: usize) {
		let summary = format!(
			"repro {name}: {} of {ROUNDS} rounds failed beside {children} forked children; by \
			 diagnostic: {:?}",
			self.failures.len(),
			self.by_diag
		);
		println!("{summary}");
		assert!(self.failures.is_empty(), "{summary}\n{}", self.failures.join("\n"));
	}
}

/// Every process holding `path` open now, as `pid N (comm) fd M`.
pub(super) fn holders(path: &Path) -> Vec<String> {
	let mut found = Vec::new();
	let Ok(procs) = std::fs::read_dir("/proc") else {
		return found;
	};
	for entry in procs.flatten() {
		let name = entry.file_name();
		let Some(pid) = name.to_str().filter(|p| p.bytes().all(|b| b.is_ascii_digit())) else {
			continue;
		};
		let Ok(fds) = std::fs::read_dir(entry.path().join("fd")) else {
			continue;
		};
		for fd in fds.flatten() {
			if std::fs::read_link(fd.path()).is_ok_and(|target| target == path) {
				let comm = std::fs::read_to_string(entry.path().join("comm")).unwrap_or_default();
				found.push(format!(
					"pid {pid} ({}) fd {}",
					comm.trim(),
					fd.file_name().to_string_lossy()
				));
			}
		}
	}
	found
}
