use std::{path, sync::LazyLock};

/// Cargo supplies the binary for the active checkout when running integration
/// tests. Older nextest releases use their own name for the same runtime path.
/// Bazel supplies a runfiles-relative path; make it absolute before a child
/// changes its working directory or passes it to another process.
pub fn obash_path() -> &'static str {
	static PATH: LazyLock<String> = LazyLock::new(|| {
		let executable = std::env::var("CARGO_BIN_EXE_obash")
			.or_else(|_| std::env::var("NEXTEST_BIN_EXE_obash"))
			.expect("test runner did not provide the obash executable path");
		// Bazel supplies a runfiles-relative path; rows change their cwd.
		path::absolute(executable)
			.expect("absolute obash executable path")
			.into_os_string()
			.into_string()
			.expect("UTF-8 obash executable path")
	});
	&PATH
}
