//! Windows `PATHEXT`: which files count as executable, and how a bare name
//! resolves to `name.exe` & co..
//!
//! The logic is platform-neutral so it is tested everywhere; only
//! [`Pathext::from_env`] reads the process environment.

use std::{
	ffi::OsStr,
	path::{Path, PathBuf},
};

/// Executable extensions, lowercased, each with its leading dot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pathext {
	exts: Vec<String>,
}

impl Pathext {
	/// Extensions used when `PATHEXT` is unset or empty.
	pub const FALLBACK: [&'static str; 4] = [".com", ".exe", ".bat", ".cmd"];

	/// Parse a `PATHEXT` value (`;`-separated, leading dot optional,
	/// case-insensitive); `None` or an empty list falls back to
	/// [`Pathext::FALLBACK`].
	pub fn parse(value: Option<&OsStr>) -> Self {
		let exts: Vec<String> = value.map_or_default(|v| {
			v.to_string_lossy()
				.split(';')
				.map(str::trim)
				.filter(|e| !e.is_empty())
				.map(|e| {
					let e = e.to_ascii_lowercase();
					if e.starts_with('.') {
						e
					} else {
						format!(".{e}")
					}
				})
				.collect()
		});
		if exts.is_empty() {
			return Self { exts: Self::FALLBACK.iter().map(|e| (*e).to_owned()).collect() };
		}
		Self { exts }
	}

	/// The normalized suffixes, each with its leading dot.
	pub fn into_extensions(self) -> Vec<String> {
		self.exts
	}

	/// From the process's `PATHEXT`.
	pub fn from_env() -> Self {
		Self::parse(std::env::var_os("PATHEXT").as_deref())
	}

	/// Whether `path` has an executable extension (no filesystem access).
	pub fn has_executable_extension(&self, path: &Path) -> bool {
		path
			.extension()
			.is_some_and(|ext| self.exts.iter().any(|e| ext.eq_ignore_ascii_case(&e[1..])))
	}

	/// The file the shell's own search finds for `path` on Windows, in its
	/// order: `path`, then, unless its name already ends in one of these
	/// extensions, `path` with each of them in turn
	/// ([`candidates`](crate::bash::vm::probe::candidates)), each looked up
	/// as the shell's `stat` does, a missing name as `name.exe`
	/// ([`omp_vfs::msys::with_exe`]). The first that is a regular file and
	/// that `accept`s wins; one that exists as anything else (a directory)
	/// is passed over, not tried as `name.exe`.
	pub fn search(&self, path: &Path, accept: impl Fn(&Path) -> bool) -> Option<PathBuf> {
		search(path, &self.exts, accept)
	}
}

/// [`Pathext::search`] with `extensions` (lowercased, each with its leading
/// dot); with none, the lookup of a path the shell runs as written: the path
/// itself, or, missing, `path.exe`.
pub fn search(
	path: &Path,
	extensions: &[String],
	accept: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
	let name = path
		.file_name()
		.map(|name| name.to_string_lossy().to_ascii_lowercase());
	let spelled = name.is_some_and(|name| extensions.iter().any(|ext| name.ends_with(ext.as_str())));
	let suffixes = if spelled { &[][..] } else { extensions };
	std::iter::once(path.to_path_buf())
		.chain(suffixes.iter().map(|ext| {
			let mut name = path.as_os_str().to_owned();
			name.push(ext);
			PathBuf::from(name)
		}))
		.find_map(|candidate| {
			omp_vfs::msys::with_exe(&candidate, |file| {
				std::fs::metadata(file)
					.map(|meta| (meta.is_file() && accept(file)).then(|| file.to_path_buf()))
			})
			.ok()
			.flatten()
		})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parsing_normalizes_dots_case_and_blanks() {
		let p = Pathext::parse(Some(OsStr::new(" .EXE;cmd;; .Py ")));
		assert_eq!(p.exts, [".exe", ".cmd", ".py"]);
		assert_eq!(Pathext::parse(Some(OsStr::new(";;"))).exts, Pathext::FALLBACK);
		assert_eq!(Pathext::parse(None).exts, Pathext::FALLBACK);
	}

	#[test]
	fn extension_match_is_case_insensitive() {
		let p = Pathext::parse(None);
		assert!(p.has_executable_extension(Path::new("tool.EXE")));
		assert!(!p.has_executable_extension(Path::new("tool.txt")));
		assert!(!p.has_executable_extension(Path::new("tool")));
	}

	/// The search tries the name, then its spellings in order; a name that
	/// already ends in one is not spelled again; a directory is passed over;
	/// `accept` can turn a file down. On Windows a missing candidate is
	/// tried as `name.exe` before the next one, as the shell's lookups do.
	#[test]
	fn search_tries_the_name_then_its_spellings_as_the_shell_does() {
		let dir = tempfile::tempdir().unwrap();
		let at = |name: &str| dir.path().join(name);
		for file in ["t.cmd", "t.bat", "u.bat.bat", "v", "v.bat", "w.bat"] {
			std::fs::write(at(file), b"").unwrap();
		}
		std::fs::create_dir(at("w")).unwrap();
		let p = Pathext::parse(None);
		assert_eq!(
			p.search(&at("t"), |_| true),
			Some(at("t.bat")),
			".bat precedes .cmd in the fallback list"
		);
		assert_eq!(
			p.search(&at("u.bat"), |_| true),
			None,
			"a name that ends in an extension is not spelled again"
		);
		assert_eq!(p.search(&at("v"), |_| true), Some(at("v")), "the name itself first");
		assert_eq!(
			p.search(&at("v"), |file| file != at("v").as_path()),
			Some(at("v.bat")),
			"a file turned down"
		);
		assert_eq!(p.search(&at("w"), |_| true), Some(at("w.bat")), "a directory is passed over");
		assert_eq!(p.search(&at("missing"), |_| true), None);
		assert_eq!(search(&at("t"), &[], |_| true), None, "no spellings for a path run as written");
		// With `.BAT` alone, a `.exe` found is the `name.exe` lookup, not a
		// spelling.
		#[cfg(windows)]
		{
			for file in ["x.exe", "x.bat", "w.exe", "y.bat.exe"] {
				std::fs::write(at(file), b"").unwrap();
			}
			let bat = Pathext::parse(Some(OsStr::new(".BAT")));
			assert_eq!(
				bat.search(&at("x"), |_| true),
				Some(at("x.exe")),
				"a missing name is `name.exe` first"
			);
			assert_eq!(
				bat.search(&at("w"), |_| true),
				Some(at("w.bat")),
				"a directory is not tried as `name.exe`"
			);
			assert_eq!(
				bat.search(&at("y"), |_| true),
				Some(at("y.bat.exe")),
				"each spelling is tried as `.exe` too"
			);
			assert_eq!(search(&at("x"), &[], |_| true), Some(at("x.exe")), "a path run as written");
		}
	}
}
