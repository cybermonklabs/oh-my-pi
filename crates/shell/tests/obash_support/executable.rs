use std::sync::LazyLock;

/// Cargo supplies the binary for the active checkout when running integration
/// tests. Older nextest releases use their own name for the same runtime path.
/// Bazel supplies a runfiles-relative path; make it absolute before a child
/// changes its working directory or passes it to another process.
pub fn obash_path() -> &'static str {
	static PATH: LazyLock<String> = LazyLock::new(|| {
		let path = std::env::var("CARGO_BIN_EXE_obash")
			.or_else(|_| std::env::var("NEXTEST_BIN_EXE_obash"))
			.expect("test runner did not provide the obash executable path");
		std::path::absolute(path)
			.expect("the obash path")
			.into_os_string()
			.into_string()
			.expect("the obash path is UTF-8")
	});
	&PATH
}
