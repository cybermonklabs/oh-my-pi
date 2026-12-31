//! The bash the tests compare obash with: `PI_TEST_REAL_BASH` when it is set
//! (macOS's `/bin/bash` is bash 3.2 and cannot be replaced, so the platform
//! checks point this at a current bash there), else `/bin/bash`. The one
//! place that picks it: `process_support`, whose cases need a bash of some
//! version, takes its path from [`path`] and checks the version itself.
//!
//! Without the variable (or with it empty) [`real_bash`] says so, on one line
//! naming the variable, each time it is called; a local run still uses
//! `/bin/bash`. The Rust gate (`.github/sami/rust-test.sh`) sets the variable
//! and fails each passing test whose output it does not list, so there a
//! variable that did not arrive fails each test that used another bash, by
//! its name.

#![allow(dead_code, reason = "each test crate uses a subset")]

use std::path::PathBuf;

/// `$PI_TEST_REAL_BASH` when it is set and not empty.
fn named() -> Option<PathBuf> {
	std::env::var_os("PI_TEST_REAL_BASH")
		.filter(|p| !p.is_empty())
		.map(PathBuf::from)
}

/// `$PI_TEST_REAL_BASH`, or `/bin/bash`, saying nothing: for a caller that
/// runs it only once its version passed, and reports a refusal itself.
pub fn path() -> PathBuf {
	named().unwrap_or_else(|| PathBuf::from("/bin/bash"))
}

/// The bash to compare with, of any version; `None` when neither is there.
pub fn real_bash() -> Option<PathBuf> {
	if let Some(path) = named() {
		return Some(path);
	}
	let bash = PathBuf::from("/bin/bash");
	if bash.exists() {
		eprintln!("real_bash: PI_TEST_REAL_BASH is not set or is empty; using /bin/bash");
		Some(bash)
	} else {
		eprintln!("real_bash: PI_TEST_REAL_BASH is not set or is empty, and there is no /bin/bash");
		None
	}
}
