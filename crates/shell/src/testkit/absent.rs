//! A test's record of a capability its run-time probe found missing.
//!
//! sami checks' gVisor rows set `SC_ABSENT_DIR` to an empty directory of
//! their own for each run of a unit (`.github/sami-checks/gvisor-run.sh`),
//! and read each file there as the absence its test found (`sc.py`'s
//! `absent_records`), which an `absent: ` entry of `known-failures.txt`
//! must name. Where the variable is not set (a host row, Bazel), nothing is
//! recorded: the test prints the probe's line, and a reader of its output
//! takes that line as a skip.

use std::{ffi::OsStr, fs, io, io::Write as _, path::Path};

/// Records that `test` left out what needs a capability its run-time probe
/// found missing.
///
/// `test` is its function's name, as the reader finds it among the unit's
/// tests; `line` is the probe's whole line, which names the capability and
/// what the probe saw. Returns whether it recorded: where `SC_ABSENT_DIR` is
/// not set it does not, and the caller prints `line`.
pub fn record(test: &str, line: &str) -> bool {
	match std::env::var_os("SC_ABSENT_DIR") {
		Some(dir) => {
			record_in(&dir, test, line);
			true
		},
		None => false,
	}
}

/// Writes `line` to the file `<dir>/<test>`, made new. A file already there
/// that holds the same bytes is the same record (the test run again in the
/// same directory, as by nextest's own retries); any other content, or a
/// write that fails, fails the test.
fn record_in(dir: &OsStr, test: &str, line: &str) {
	let path = Path::new(dir).join(test);
	match fs::OpenOptions::new()
		.write(true)
		.create_new(true)
		.open(&path)
	{
		Ok(mut file) => file
			.write_all(line.as_bytes())
			.unwrap_or_else(|e| panic!("recording the absence in {}: {e}", path.display())),
		Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
			let held = fs::read(&path).unwrap_or_else(|e| panic!("reading {}: {e}", path.display()));
			assert!(
				held == line.as_bytes(),
				"{} already holds another absence: {:?}, not {line:?}",
				path.display(),
				String::from_utf8_lossy(&held)
			);
		},
		Err(e) => panic!("recording the absence in {}: {e}", path.display()),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A record is made new; the same bytes again are the same record, and
	/// other bytes under the same name fail the test. The lines hold no
	/// `ABSENT:`, since the panics caught here print them, and sami checks'
	/// skip-lines reads every line a passing test printed.
	#[test]
	fn a_record_is_new_or_the_same_bytes() {
		let dir = tempfile::tempdir().expect("the test's directory");
		record_in(dir.path().as_os_str(), "t", "probe: y");
		record_in(dir.path().as_os_str(), "t", "probe: y");
		assert_eq!(fs::read(dir.path().join("t")).expect("the record"), b"probe: y");
		let other = std::panic::catch_unwind(|| record_in(dir.path().as_os_str(), "t", "probe: z"));
		assert!(other.is_err(), "other bytes under the same name were taken");
		let gone = std::panic::catch_unwind(|| {
			record_in(dir.path().join("gone").as_os_str(), "t", "probe: y");
		});
		assert!(gone.is_err(), "a record in a directory that is not there was taken");
	}
}
