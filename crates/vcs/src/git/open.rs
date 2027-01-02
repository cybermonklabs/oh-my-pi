//! Lazy gitoxide handle management for [`GitRepo`](super::GitRepo).
//!
//! Owns the single place a `gix::ThreadSafeRepository` is opened: isolated
//! from ambient `GIT_DIR`/`GIT_INDEX_FILE`-style environment overrides (the
//! wrapper always operates on the discovered repository), while still honoring
//! user/system config for identity and diff settings. gitoxide cannot read
//! reftable references: a reftable repository opens only for object-database
//! and index work ([`GitRepo::gix_objects`], [`GitRepo::gix_commit`]), and
//! every ref or revision on it resolves through [`super::cli`].

use std::{
	ffi::{OsStr, OsString},
	path::PathBuf,
};

use gix::{
	open::{Options, Permissions, permissions},
	sec::{Permission, Trust},
};

use super::{GitRepo, cli};
use crate::error::{Error, Result};

impl GitRepo {
	/// Thread-local gitoxide repository for this checkout, opening the shared
	/// thread-safe handle on first use.
	///
	/// Errors on reftable repositories: they are unreadable in-process and
	/// every operation on them must use the CLI fallback instead.
	pub(crate) fn gix(&self) -> Result<gix::Repository> {
		if self.info().is_reftable {
			return Err(Error::backend(
				"git open",
				"reftable repository cannot be opened in-process; use the CLI fallback",
			));
		}
		self.gix_objects()
	}

	/// [`gix`](Self::gix) for work on objects and index files alone, which
	/// opens reftable repositories too. gitoxide sees none of their refs, so
	/// code on this handle must never resolve a ref or revision through it:
	/// use [`resolve_ref`](Self::resolve_ref) / [`head_sha`](Self::head_sha).
	pub(crate) fn gix_objects(&self) -> Result<gix::Repository> {
		if let Some(repo) = self.gix.get() {
			return Ok(repo.to_thread_local());
		}
		let opened = open_discovered(self, open_options()?)?;
		// A concurrent open may have won the race; either handle is equivalent.
		let repo = self.gix.get_or_init(move || opened);
		Ok(repo.to_thread_local())
	}

	/// Freshly opened gitoxide repository, bypassing the cached handle.
	///
	/// The cached handle snapshots config and refs at first open; callers that
	/// must observe out-of-band mutations (config writes, remote edits) pay
	/// for a fresh open instead.
	pub(crate) fn gix_fresh(&self) -> Result<gix::Repository> {
		self.open_fresh(open_options()?)
	}

	/// Freshly opened handle for the commit path, with the `GIT_*` config that
	/// [`commit_open_options`] allows. Never build pathspecs on it. Opens
	/// reftable repositories like [`gix_objects`](Self::gix_objects): the
	/// commit path reads and moves `HEAD` through the backend-aware helpers.
	pub(crate) fn gix_commit(&self) -> Result<gix::Repository> {
		Ok(open_discovered(self, commit_open_options())?.to_thread_local())
	}

	fn open_fresh(&self, options: Options) -> Result<gix::Repository> {
		if self.info().is_reftable {
			return Err(Error::backend(
				"git open",
				"reftable repository cannot be opened in-process; use the CLI fallback",
			));
		}
		Ok(open_discovered(self, options)?.to_thread_local())
	}
}

/// Open the discovered `.git` entry (directory, or gitfile for linked
/// worktrees and separate git dirs).
///
/// Never pass the checkout root: gix treats any `*.git` path as the metadata
/// directory itself instead of probing `<path>/.git`, so a checkout named
/// `repo.git` would fail to open. The entry also keeps gix deriving the work
/// tree from it, which the resolved `git_dir` alone cannot for separate git
/// dirs.
fn open_discovered(repo: &GitRepo, options: Options) -> Result<gix::ThreadSafeRepository> {
	options
		.open(&repo.info().git_entry_path)
		.map_err(|err| Error::backend("git open", err))
}

/// Load the persisted worktree index straight from disk, reconstructing it from
/// `HEAD^{tree}` (or an empty index when `HEAD` is unborn) if no index file
/// exists. A reftable repository's `HEAD` resolves through the CLI.
///
/// Reads bypass gix's shared, mtime-gated index snapshot. The cached
/// [`gix`](GitRepo::gix) handle shares one
/// `SharedFileSnapshot<gix_index::File>` across every thread-local clone and
/// only reloads it when the index file's mtime is *strictly* newer than the
/// snapshot — gix's freshness check is deliberately sub-second-racy (`gix_fs`
/// `recent_snapshot` notes it "relies on sub-section precision or else is a
/// race … up to the caller"). The in-process mutators here write a fresh index
/// within the same mtime tick as the read that populated the snapshot, so a
/// later read through that snapshot would return the pre-mutation index — e.g.
/// a commit right after staging sees an unchanged tree and fails with "nothing
/// to commit, working tree clean". Reading the index from disk makes
/// mutate→read deterministic regardless of filesystem timestamp granularity.
pub(crate) fn load_index_or_head(
	repo: &gix::Repository,
	op: &'static str,
) -> Result<gix::index::File> {
	match repo.open_index() {
		Ok(index) => Ok(index),
		Err(err) if is_missing_index_file(repo, &err) => {
			// gitoxide cannot read a reftable `HEAD`: its stub names
			// `refs/heads/.invalid`.
			let reftable = repo
				.config_snapshot()
				.string("extensions.refStorage")
				.is_some_and(|value| value.eq_ignore_ascii_case(b"reftable"));
			if !reftable {
				return Ok(repo
					.index_or_load_from_head_or_empty()
					.map_err(|err| Error::backend(op, err))?
					.into_owned());
			}
			match reftable_head_tree(repo)? {
				Some(tree) => repo
					.index_from_tree(&tree)
					.map_err(|err| Error::backend(op, err)),
				None => Ok(repo
					.index_or_empty()
					.map_err(|err| Error::backend(op, err))?
					.into_owned_or_cloned()),
			}
		},
		Err(err) => Err(Error::backend(op, err)),
	}
}

/// `HEAD^{tree}` of a reftable repository through the CLI; `None` while `HEAD`
/// is unborn.
fn reftable_head_tree(repo: &gix::Repository) -> Result<Option<gix::hash::ObjectId>> {
	let args = ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"].map(str::to_owned);
	let output = cli::run_sync(repo.git_dir(), &args, cli::COMMAND_TIMEOUT)?;
	// `--verify --quiet` exits 1 for an unborn `HEAD`; anything else is a real
	// failure.
	if output.exit_code == 1 {
		return Ok(None);
	}
	let output = output.into_checked(&args)?;
	gix::hash::ObjectId::from_hex(output.stdout.trim().as_bytes())
		.map(Some)
		.map_err(|err| Error::backend("git rev-parse HEAD^{tree}", err))
}

/// The worktree index itself is absent, rather than a required split-index
/// file.
fn is_missing_index_file(repo: &gix::Repository, err: &gix::Error) -> bool {
	err.downcast_any_ref::<gix::index::file::init::OpenError>()
		.is_some_and(|err| {
			err.source.kind() == std::io::ErrorKind::NotFound && err.path == repo.index_path()
		})
}

/// Load the persisted worktree index straight from disk, falling back to an
/// empty index (never `HEAD^{tree}`) when no index file exists.
///
/// Same snapshot-bypass rationale as [`load_index_or_head`]; the empty-index
/// fallback matches gix's [`index_or_empty`](gix::Repository::index_or_empty).
pub(crate) fn load_index_or_empty(
	repo: &gix::Repository,
	op: &'static str,
) -> Result<gix::index::File> {
	match repo.open_index() {
		Ok(index) => Ok(index),
		Err(err) if is_missing_index_file(repo, &err) => Ok(repo
			.index_or_empty()
			.map_err(|err| Error::backend(op, err))?
			.into_owned_or_cloned()),
		Err(err) => Err(Error::backend(op, err)),
	}
}

/// Start a status query over an explicitly supplied index.
pub(crate) fn status_with_index<'repo>(
	repo: &'repo gix::Repository,
	op: &'static str,
	index: gix::index::File,
) -> Result<gix::status::Platform<'repo, gix::progress::Discard>> {
	Ok(repo
		.status(gix::progress::Discard)
		.map_err(|err| Error::backend(op, err))?
		.index(index.into()))
}

/// Start a status query with an index loaded directly from disk.
///
/// Supplying the index is required even after other read paths bypass the
/// shared snapshot: [`gix::Repository::status`] otherwise reacquires that same
/// mtime-gated snapshot internally.
pub(crate) fn status_with_fresh_index<'repo>(
	repo: &'repo gix::Repository,
	op: &'static str,
) -> Result<gix::status::Platform<'repo, gix::progress::Discard>> {
	status_with_index(repo, op, load_index_or_empty(repo, op)?)
}

/// [`status_with_fresh_index`] that stays out of submodule checkouts, which
/// gitoxide would walk under their own config, filter drivers included. Pair it
/// with [`GitRepo::gix_passive`].
pub(crate) fn passive_status<'repo>(
	repo: &'repo gix::Repository,
	op: &'static str,
) -> Result<gix::status::Platform<'repo, gix::progress::Discard>> {
	Ok(status_with_fresh_index(repo, op)?.index_worktree_submodules(gix::status::Submodule::Given {
		ignore:      gix::submodule::config::Ignore::Dirty,
		check_dirty: false,
	}))
}

/// Open options for repositories the agent operates on.
///
/// - Environment: deny `GIT_*` location/object overrides — operations bind to
///   the discovered repository, mirroring the env-stripping the subprocess
///   wrapper performed. Home/XDG stay allowed so user config resolves.
/// - Config: user/system/git config allowed (identity, diff drivers), without
///   ever executing the git binary for its install-prefix config.
/// - Trust: full. This is a local dev tool operating on the user's own
///   checkout; ownership quarantine would only reject repos the user already
///   chose to work in.
fn open_options() -> Result<Options> {
	Ok(ConfigScopes::from_env(
		std::env::var_os("GIT_CONFIG_GLOBAL"),
		std::env::var_os("GIT_CONFIG_NOSYSTEM"),
	)?
	.apply(open_options_with(Permission::Deny), || {
		gix::config::Source::System.storage_location(&mut |_| None)
	}))
}

/// [`open_options`] for the commit path (`commitCreate` and its hooks), with
/// `GIT_*` variables allowed as `git commit` allows them: gix reads
/// `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM` and `GIT_CONFIG_NOSYSTEM` under
/// `git_prefix`, so the identity and hooks the user's global config names take
/// effect (#19819). The same gate lets `GIT_*_PATHSPECS` reach every pathspec
/// gix builds, so use this handle only for commit-path config reads; the
/// commit path builds no pathspec.
fn commit_open_options() -> Options {
	open_options_with(Permission::Allow)
}

fn open_options_with(prefix: Permission) -> Options {
	Options::default()
		.permissions(Permissions {
			env:        permissions::Environment {
				xdg_config_home: Permission::Allow,
				home:            Permission::Allow,
				http_transport:  Permission::Deny,
				identity:        Permission::Allow,
				objects:         Permission::Deny,
				git_prefix:      prefix,
				other:           Permission::Deny,
				ssh_prefix:      Permission::Deny,
			},
			config:     permissions::Config::all(),
			attributes: permissions::Attributes::all(),
		})
		.with(Trust::Full)
}

/// The index at `index_path`, or the repository's when `None`; `None` when an
/// alternate index does not exist yet.
pub(crate) fn load_index_at(
	repo: &gix::Repository,
	index_path: Option<&std::path::Path>,
) -> Result<Option<gix::index::File>> {
	let Some(path) = index_path else {
		return load_index_or_head(repo, "git read index").map(Some);
	};
	match std::fs::metadata(path) {
		Ok(_) => gix::index::File::at(
			path,
			repo.object_hash(),
			false,
			gix::index::decode::Options::default(),
		)
		.map(Some)
		.map_err(|err| Error::backend("git read alternate index", err)),
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
		Err(err) => Err(err.into()),
	}
}

/// How long an index write waits for another git process (a prompt's or an
/// editor's `git status`) to release `index.lock` before it fails.
const INDEX_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Takes the lock of the index at `index_path` (the repository's without
/// one), waiting up to [`INDEX_LOCK_WAIT`] for its holder. Taken before the
/// read a write derives from, so another process's write in between is not
/// overwritten.
pub(crate) fn lock_index(
	repo: &gix::Repository,
	index_path: Option<&std::path::Path>,
) -> Result<gix::lock::File> {
	gix::lock::File::acquire_to_update_resource(
		index_path.map_or_else(|| repo.index_path(), std::path::Path::to_owned),
		gix::lock::acquire::Fail::AfterDurationWithBackoff(INDEX_LOCK_WAIT),
		None,
		0,
	)
	.map_err(|err| Error::backend("git lock index", err))
}

/// Writes `index` into its held `lock` with `options`, for the caller to
/// commit over the index; `op` names the operation in errors.
pub(crate) fn write_index_to_lock(
	index: &gix::index::File,
	lock: gix::lock::File,
	options: gix::index::write::Options,
	op: &'static str,
) -> Result<gix::lock::File> {
	let mut out = std::io::BufWriter::with_capacity(64 * 1024, lock);
	index
		.write_to(&mut out, options)
		.map_err(|err| Error::backend(op, err))?;
	out.into_inner()
		.map_err(|err| Error::backend(op, err.into_error()))
}

/// How `GIT_CONFIG_GLOBAL` selects the user's configuration.
#[derive(Debug, PartialEq, Eq)]
enum GlobalConfigOverride {
	Absent,
	Disabled,
	File(PathBuf),
}

/// Apply git's global/system config overrides without admitting unrelated
/// `GIT_*` location or pathspec overrides on ordinary read handles.
#[derive(Debug, PartialEq, Eq)]
struct ConfigScopes {
	system:          bool,
	/// Unset reads the home defaults; set-empty reads no global configuration.
	global_override: GlobalConfigOverride,
}

impl ConfigScopes {
	fn from_env(global: Option<OsString>, nosystem: Option<OsString>) -> Result<Self> {
		let nosystem = match nosystem {
			Some(value) => git_env_bool("GIT_CONFIG_NOSYSTEM", &value)?,
			None => false,
		};
		Ok(Self {
			system:          !nosystem,
			global_override: match global {
				None => GlobalConfigOverride::Absent,
				Some(path) if path.is_empty() => GlobalConfigOverride::Disabled,
				Some(path) => GlobalConfigOverride::File(PathBuf::from(path)),
			},
		})
	}

	fn apply(self, mut options: Options, system_file: impl FnOnce() -> Option<PathBuf>) -> Options {
		let system_file = if self.system { system_file() } else { None };
		let config = &mut options.permissions.config;
		config.system = system_file.is_some();
		if !matches!(&self.global_override, GlobalConfigOverride::Absent) {
			config.git = false;
			config.user = false;
		}
		match (self.global_override, system_file) {
			// gix has no global-path setter. Its system slot follows installation
			// config and precedes repository config, preserving git's scope order.
			(GlobalConfigOverride::File(global_file), system_file) => {
				config.system = true;
				if let Some(system_file) = system_file {
					config.git_binary = true;
					options = options.git_installation_config_path(system_file);
				}
				options.system_config_path(global_file)
			},
			(GlobalConfigOverride::Absent | GlobalConfigOverride::Disabled, Some(system_file)) => {
				options.system_config_path(system_file)
			},
			(GlobalConfigOverride::Absent | GlobalConfigOverride::Disabled, None) => options,
		}
	}
}

/// Git accepts case-insensitive booleans or a C int with an optional k/m/g
/// suffix.
fn git_env_bool(name: &str, value: &OsStr) -> Result<bool> {
	let parsed = value
		.to_str()
		.and_then(|text| match text.to_ascii_lowercase().as_str() {
			"true" | "yes" | "on" => Some(true),
			"false" | "no" | "off" | "" => Some(false),
			_ => git_parse_int(text).map(|number| number != 0),
		});
	parsed.ok_or_else(|| {
		Error::backend(
			"git open",
			format!("bad boolean environment value '{}' for '{name}'", value.to_string_lossy()),
		)
	})
}

/// Match `git_parse_int`: strtoimax's whitespace/sign/radix, binary units, and
/// `INT_MIN..=INT_MAX` bounds, as git reads them since 2.50.0.
///
/// Older git versions refuse `INT_MIN` when they read their configuration.
/// This uses the newer bound without running git to choose its semantics;
/// an older git still reports its own refusal when invoked.
fn git_parse_int(value: &str) -> Option<i64> {
	let unsigned = value.trim_start_matches([' ', '\t', '\n', '\u{b}', '\u{c}', '\r']);
	let (negative, unsigned) = match unsigned.as_bytes().first() {
		Some(b'-') => (true, &unsigned[1..]),
		Some(b'+') => (false, &unsigned[1..]),
		_ => (false, unsigned),
	};
	let bytes = unsigned.as_bytes();
	let hex = bytes.len() > 2
		&& bytes[0] == b'0'
		&& matches!(bytes[1], b'x' | b'X')
		&& bytes[2].is_ascii_hexdigit();
	let (radix, digits) = if hex {
		(16, &unsigned[2..])
	} else if bytes.first() == Some(&b'0') {
		(8, unsigned)
	} else {
		(10, unsigned)
	};
	let digits_len = digits
		.bytes()
		.take_while(|byte| char::from(*byte).is_digit(radix))
		.count();
	if digits_len == 0 {
		return None;
	}
	let magnitude = i64::from_str_radix(&digits[..digits_len], radix).ok()?;
	let number = if negative { -magnitude } else { magnitude };
	let factor: i64 = match &digits[digits_len..] {
		"" => 1,
		"k" | "K" => 1 << 10,
		"m" | "M" => 1 << 20,
		"g" | "G" => 1 << 30,
		_ => return None,
	};
	let (min, max) = (i64::from(i32::MIN), i64::from(i32::MAX));
	if (number < 0 && min / factor > number) || (number > 0 && max / factor < number) {
		return None;
	}
	Some(number * factor)
}

#[cfg(test)]
mod tests {
	use std::{collections::BTreeSet, ffi::OsString, fs, path::PathBuf, process::Command};

	use super::{
		ConfigScopes, GlobalConfigOverride, Permission, git_env_bool, open_options_with, permissions,
	};

	#[test]
	fn config_scopes_read_the_variables_as_git_does() {
		let scopes = |global: Option<&str>, nosystem: Option<&str>| {
			ConfigScopes::from_env(global.map(OsString::from), nosystem.map(OsString::from)).unwrap()
		};
		assert_eq!(scopes(None, None), ConfigScopes {
			system:          true,
			global_override: GlobalConfigOverride::Absent,
		});
		assert_eq!(scopes(Some("/global"), None), ConfigScopes {
			system:          true,
			global_override: GlobalConfigOverride::File("/global".into()),
		});
		assert_eq!(scopes(Some(""), None), ConfigScopes {
			system:          true,
			global_override: GlobalConfigOverride::Disabled,
		});
		assert!(!scopes(None, Some("1")).system);
		assert!(scopes(None, Some("0")).system);
		let refused = ConfigScopes::from_env(None, Some("maybe".into())).unwrap_err();
		assert!(matches!(refused, crate::Error::Backend { .. }), "{refused:?}");
		assert_eq!(
			refused.to_string(),
			"git open: bad boolean environment value 'maybe' for 'GIT_CONFIG_NOSYSTEM'"
		);
	}

	const NOSYSTEM_CASES: &[(&str, Option<bool>)] = &[
		("true", Some(true)),
		("YES", Some(true)),
		("On", Some(true)),
		("false", Some(false)),
		("No", Some(false)),
		("OFF", Some(false)),
		("", Some(false)),
		("1", Some(true)),
		("0", Some(false)),
		("2", Some(true)),
		("-1", Some(true)),
		("+1", Some(true)),
		(" 1", Some(true)),
		("0x10", Some(true)),
		("0x0", Some(false)),
		("010", Some(true)),
		("1k", Some(true)),
		("1G", Some(true)),
		("0k", Some(false)),
		("2147483647", Some(true)),
		("-2147483647", Some(true)),
		("maybe", None),
		("1 ", None),
		(" yes", None),
		("0x", None),
		("08", None),
		("1x", None),
		("2g", None),
		("2147483648", None),
		("-2147483649", None),
		("-2097153k", None),
		("99999999999999999999", None),
	];

	/// Git 2.50.0 and later accept `INT_MIN` in each supported unit.
	const INT_MIN_CASES: &[&str] = &["-2147483648", "-2097152k", "-2048m", "-2g"];
	const INT_MIN_SINCE: (u32, u32) = (2, 50);

	#[test]
	fn git_env_bool_reads_each_class_as_git_does() {
		let int_min = INT_MIN_CASES.iter().map(|&value| (value, Some(true)));
		for (value, expected) in NOSYSTEM_CASES.iter().copied().chain(int_min) {
			let parsed = git_env_bool("GIT_CONFIG_NOSYSTEM", value.as_ref());
			if let Some(expected) = expected {
				assert_eq!(parsed.ok(), Some(expected), "GIT_CONFIG_NOSYSTEM={value:?}");
			} else {
				assert!(
					matches!(parsed, Err(crate::Error::Backend { .. })),
					"GIT_CONFIG_NOSYSTEM={value:?}: {parsed:?}"
				);
				assert_eq!(
					parsed.map_err(|error| error.to_string()),
					Err(format!(
						"git open: bad boolean environment value '{value}' for 'GIT_CONFIG_NOSYSTEM'"
					)),
					"GIT_CONFIG_NOSYSTEM={value:?}"
				);
			}
		}
	}

	/// The same values given to the git binary: a refused value fails with
	/// git's message, and a system file is read exactly when the value is false.
	/// [`INT_MIN_CASES`] are compared with the answer of this binary's version,
	/// as `git --version` names it: true from git 2.50.0, refused before.
	///
	/// The message's wording is the binary's own (git 2.43 says "bad boolean
	/// environment value", git 2.39 "bad boolean config value"), so it is read
	/// from the git this test runs: its refusal of `PROBE`, a value both sides
	/// refuse, gives the text around the value, and every other refused value
	/// must give that text with itself in its place.
	#[test]
	fn git_env_bool_matches_the_git_binary() {
		const PROBE: &str = "maybe";
		let temp = tempfile::tempdir().unwrap();
		let system = temp.path().join("system-gitconfig");
		fs::write(&system, "[probe]\n\tsystem = read\n").unwrap();
		let run = |value: &str| {
			Command::new("git")
				.args(["config", "--list"])
				.current_dir(temp.path())
				.env("GIT_CONFIG_GLOBAL", "/dev/null")
				.env("GIT_CONFIG_SYSTEM", &system)
				.env("GIT_CONFIG_NOSYSTEM", value)
				.env_remove("GIT_CONFIG_COUNT")
				.env_remove("GIT_CONFIG_PARAMETERS")
				.output()
				.unwrap()
		};

		assert!(NOSYSTEM_CASES.contains(&(PROBE, None)), "the probe is a value git_env_bool refuses");
		let probe = run(PROBE);
		assert!(!probe.status.success(), "git accepted GIT_CONFIG_NOSYSTEM={PROBE:?}");
		let probe_stderr = String::from_utf8_lossy(&probe.stderr).into_owned();
		let quoted_probe = format!("'{PROBE}'");
		let (before, after) = probe_stderr
			.split_once(&quoted_probe)
			.unwrap_or_else(|| panic!("git's refusal does not name the value: {probe_stderr}"));
		assert!(
			after.contains("GIT_CONFIG_NOSYSTEM"),
			"git's refusal does not name the variable: {probe_stderr}"
		);

		let version = Command::new("git").arg("--version").output().unwrap();
		assert!(version.status.success(), "git --version: {version:?}");
		let version = git_version(&String::from_utf8_lossy(&version.stdout));
		let int_min = (version >= INT_MIN_SINCE).then_some(true);
		let int_min = INT_MIN_CASES.iter().map(|&value| (value, int_min));
		for (value, expected) in NOSYSTEM_CASES.iter().copied().chain(int_min) {
			let output = run(value);
			let stdout = String::from_utf8_lossy(&output.stdout);
			let git = if output.status.success() {
				Some(!stdout.contains("probe.system=read"))
			} else {
				assert_eq!(
					String::from_utf8_lossy(&output.stderr),
					format!("{before}'{value}'{after}"),
					"GIT_CONFIG_NOSYSTEM={value:?}"
				);
				None
			};
			assert_eq!(git, expected, "GIT_CONFIG_NOSYSTEM={value:?} with git {version:?}");
		}
	}

	/// The `(major, minor)` release of a `git --version` answer.
	fn git_version(answer: &str) -> (u32, u32) {
		let numbers = answer.trim().strip_prefix("git version ");
		let parsed = numbers.and_then(|numbers| {
			let mut numbers = numbers.split(['.', ' ']).map(str::parse);
			Some((numbers.next()?.ok()?, numbers.next()?.ok()?))
		});
		parsed.unwrap_or_else(|| panic!("not a git version: {answer:?}"))
	}

	#[test]
	fn git_version_reads_each_release_form() {
		assert_eq!(git_version("git version 2.43.0\n"), (2, 43));
		assert_eq!(git_version("git version 2.39.5 (Apple Git-154)\n"), (2, 39));
		assert_eq!(git_version("git version 2.47.1.windows.1\n"), (2, 47));
		assert_eq!(git_version("git version 2.50.0.rc0\n"), (2, 50));
	}

	#[test]
	#[should_panic(expected = "not a git version")]
	fn git_version_refuses_an_answer_without_one() {
		git_version("git: command not found\n");
	}

	#[test]
	fn unset_global_keeps_every_scope_but_the_system_file_nosystem_skips() {
		let read = |scopes: ConfigScopes| {
			let system = scopes.system;
			scopes
				.apply(open_options_with(Permission::Deny), move || {
					assert!(system, "the system file is not asked for under GIT_CONFIG_NOSYSTEM");
					Some("/system-gitconfig".into())
				})
				.permissions
				.config
		};
		assert_eq!(
			read(ConfigScopes {
				system:          true,
				global_override: GlobalConfigOverride::Absent,
			}),
			permissions::Config::all()
		);
		assert_eq!(
			read(ConfigScopes {
				system:          false,
				global_override: GlobalConfigOverride::Absent,
			}),
			permissions::Config { system: false, ..permissions::Config::all() }
		);
	}

	#[test]
	fn set_global_drops_the_home_scopes() {
		let read = |global_override: GlobalConfigOverride| {
			ConfigScopes { system: true, global_override }
				.apply(open_options_with(Permission::Deny), || Some("/system-gitconfig".into()))
				.permissions
				.config
		};
		let without_home =
			permissions::Config { git: false, user: false, ..permissions::Config::all() };
		assert_eq!(read(GlobalConfigOverride::Disabled), without_home);
		// The explicit global file takes the system slot, moving system
		// configuration to the installation slot read with `git_binary`.
		assert_eq!(
			read(GlobalConfigOverride::File("/global-gitconfig".into())),
			permissions::Config { git_binary: true, ..without_home }
		);
	}

	fn read_scopes(
		scopes: ConfigScopes,
		global: Option<&str>,
	) -> (Vec<Option<String>>, BTreeSet<PathBuf>) {
		let temp = tempfile::tempdir().expect("tempdir");
		let real = fs::canonicalize(temp.path()).expect("canonical tempdir");
		let root = plain_spelling(&real);
		let system = root.join("system-gitconfig");
		fs::write(
			&system,
			"[user]\n\tname = System\n\temail = system@example.com\n[system]\n\tonly = yes\n",
		)
		.expect("write system file");
		fs::write(
			root.join("global-gitconfig"),
			"[user]\n\tname = Global\n\temail = global@example.com\n",
		)
		.expect("write global file");
		let repo = root.join("repo");
		let init = Command::new("git")
			.args(["init", "-q"])
			.arg(&repo)
			.env("GIT_CONFIG_GLOBAL", "/dev/null")
			.env("GIT_CONFIG_NOSYSTEM", "1")
			.output()
			.expect("run git init");
		assert!(init.status.success(), "git init: {}", String::from_utf8_lossy(&init.stderr));
		let local = repo.join(".git/config");
		let mut config = fs::read_to_string(&local).expect("read local config");
		config.push_str("[user]\n\temail = local@example.com\n");
		fs::write(&local, config).expect("write local config");

		let scopes = match global {
			Some(name) => {
				ConfigScopes { global_override: GlobalConfigOverride::File(root.join(name)), ..scopes }
			},
			None => scopes,
		};
		let repo = scopes
			.apply(open_options_with(Permission::Deny), || Some(system.clone()))
			.open(repo.join(".git"))
			.expect("open")
			.to_thread_local();
		let snapshot = repo.config_snapshot();
		let values = ["user.name", "user.email", "system.only"]
			.map(|key| snapshot.string(key).map(|value| value.to_string()))
			.to_vec();
		let files = snapshot
			.plumbing()
			.sections()
			.filter(|section| section.meta().source.kind() != gix::config::source::Kind::Override)
			.filter_map(|section| section.meta().path.clone())
			.map(|path| {
				path
					.strip_prefix(&root)
					.or_else(|_| path.strip_prefix(&real))
					.map(PathBuf::from)
					.unwrap_or(path)
			})
			.collect();
		(values, files)
	}

	/// `real` in a spelling the git binary opens. `fs::canonicalize` answers
	/// in the verbatim `\\?\C:\…` form on Windows, which Git for Windows
	/// refuses ("cannot mkdir \\?\C:\…: Invalid argument"); a temporary
	/// directory's plain spelling names the same directory (no device name,
	/// no trailing dot or space, within `MAX_PATH`). Elsewhere `real` as it
	/// is.
	fn plain_spelling(real: &std::path::Path) -> PathBuf {
		#[cfg(windows)]
		if let Some(plain) = real.to_str().and_then(|text| text.strip_prefix(r"\\?\"))
			&& !plain.starts_with(r"UNC\")
		{
			return PathBuf::from(plain);
		}
		real.to_path_buf()
	}

	fn files(names: &[&str]) -> BTreeSet<PathBuf> {
		names.iter().map(PathBuf::from).collect()
	}

	#[test]
	fn global_file_replaces_the_home_files_between_system_and_repository() {
		let set =
			ConfigScopes { system: true, global_override: GlobalConfigOverride::Absent };
		let (values, read) = read_scopes(set, Some("global-gitconfig"));
		assert_eq!(values, [
			Some("Global".into()),
			Some("local@example.com".into()),
			Some("yes".into())
		]);
		assert_eq!(read, files(&["system-gitconfig", "global-gitconfig", "repo/.git/config"]));
	}

	#[test]
	fn nosystem_skips_the_system_file_beside_a_global_file() {
		let set =
			ConfigScopes { system: false, global_override: GlobalConfigOverride::Absent };
		let (values, read) = read_scopes(set, Some("global-gitconfig"));
		assert_eq!(values, [Some("Global".into()), Some("local@example.com".into()), None]);
		assert_eq!(read, files(&["global-gitconfig", "repo/.git/config"]));
	}

	#[test]
	fn empty_global_reads_no_global_file() {
		let (values, read) = read_scopes(
			ConfigScopes { system: true, global_override: GlobalConfigOverride::Disabled },
			None,
		);
		assert_eq!(values, [
			Some("System".into()),
			Some("local@example.com".into()),
			Some("yes".into())
		]);
		assert_eq!(read, files(&["system-gitconfig", "repo/.git/config"]));

		let (values, read) = read_scopes(
			ConfigScopes { system: false, global_override: GlobalConfigOverride::Disabled },
			None,
		);
		assert_eq!(values, [None, Some("local@example.com".into()), None]);
		assert_eq!(read, files(&["repo/.git/config"]));
	}

	/// gix reads `HOME`, `XDG_CONFIG_HOME`, the identity variables and the
	/// `GIT_CONFIG_*` variables from the process environment, which tests
	/// sharing this process must not change, so each test here runs again as
	/// a child process with the environment it tests.
	#[cfg(unix)]
	mod environment {
		use std::{
			ffi::OsStr,
			fs,
			path::{Path, PathBuf},
			process::Command,
		};

		use crate::{git::GitRepo, types::CommitOptions};

		/// Names the repository that the child run of a test reads.
		const CHILD_REPO: &str = "OMP_VCS_OPEN_TEST_REPO";

		/// `git` in `dir`, reading no global or system configuration.
		fn git(dir: &Path, args: &[&str]) -> String {
			let output = Command::new("git")
				.arg("-C")
				.arg(dir)
				.args(args)
				.env("GIT_CONFIG_GLOBAL", "/dev/null")
				.env("GIT_CONFIG_NOSYSTEM", "1")
				.output()
				.unwrap();
			assert!(
				output.status.success(),
				"git {args:?}: {}",
				String::from_utf8_lossy(&output.stderr)
			);
			String::from_utf8(output.stdout)
				.unwrap()
				.trim_end()
				.to_owned()
		}

		/// A repository under `root` with one commit, whose own configuration
		/// names the identity `Config User <config@example.com>`.
		fn init_repo(root: &Path) -> PathBuf {
			let repo = root.join("repo");
			fs::create_dir(&repo).unwrap();
			git(&repo, &["init", "-q", "-b", "main"]);
			git(&repo, &["config", "user.name", "Config User"]);
			git(&repo, &["config", "user.email", "config@example.com"]);
			git(&repo, &["commit", "-q", "--allow-empty", "-m", "seed"]);
			repo
		}

		/// Runs the test named `test` again in a child process, with `env`
		/// added to this process's environment and no global or system
		/// configuration but what `env` names.
		fn run_in_child(test: &str, env: &[(&str, &OsStr)]) {
			let output = Command::new(std::env::current_exe().unwrap())
				.args(crate::test_common::KEEP_ENV)
				.args(["--exact", test])
				.env("GIT_CONFIG_NOSYSTEM", "1")
				.env_remove("GIT_CONFIG_GLOBAL")
				.env_remove("GIT_CONFIG_COUNT")
				.envs(env.iter().copied())
				.output()
				.unwrap();
			let stdout = String::from_utf8_lossy(&output.stdout);
			// A renamed test would run nothing and pass.
			assert!(
				output.status.success() && stdout.contains(" 1 passed;"),
				"{stdout}{}",
				String::from_utf8_lossy(&output.stderr)
			);
		}

		/// Ordinary reads take the user's configuration where git does: from
		/// `~/.gitconfig` under `HOME` and `git/config` under
		/// `XDG_CONFIG_HOME`, or from the one file `GIT_CONFIG_GLOBAL` names.
		/// `XDG_CONFIG_HOME` lies outside `HOME`, so no fallback to
		/// `~/.config` reaches its file.
		#[test]
		fn user_config_from_home_xdg_or_global() {
			const TEST: &str = "git::open::tests::environment::user_config_from_home_xdg_or_global";
			if let Some(root) = std::env::var_os(CHILD_REPO) {
				let repo = GitRepo::require(Path::new(&root)).unwrap();
				let read =
					["probe.home", "probe.xdg", "probe.global"].map(|key| repo.config_get(key).unwrap());
				let expected = if std::env::var_os("GIT_CONFIG_GLOBAL").is_some() {
					[None, None, Some("read")]
				} else {
					[Some("read"), Some("read"), None]
				};
				assert_eq!(read.each_ref().map(Option::as_deref), expected);
				return;
			}
			let temp = tempfile::tempdir().unwrap();
			let home = temp.path().join("home");
			let xdg = temp.path().join("xdg");
			let global = temp.path().join("global-gitconfig");
			fs::create_dir(&home).unwrap();
			fs::create_dir_all(xdg.join("git")).unwrap();
			fs::write(home.join(".gitconfig"), "[probe]\n\thome = read\n").unwrap();
			fs::write(xdg.join("git/config"), "[probe]\n\txdg = read\n").unwrap();
			fs::write(&global, "[probe]\n\tglobal = read\n").unwrap();
			let repo = init_repo(temp.path());
			let mut env = vec![
				(CHILD_REPO, repo.as_os_str()),
				("HOME", home.as_os_str()),
				("XDG_CONFIG_HOME", xdg.as_os_str()),
			];
			run_in_child(TEST, &env);
			env.push(("GIT_CONFIG_GLOBAL", global.as_os_str()));
			run_in_child(TEST, &env);
		}

		/// The identity `GIT_AUTHOR_*` and `GIT_COMMITTER_*` name wins over the
		/// configured `user.*` on both commit paths, as under `git commit`: a
		/// caller forces the identity of the agent's commits this way.
		#[test]
		fn commits_take_the_environment_identity() {
			const TEST: &str = "git::open::tests::environment::commits_take_the_environment_identity";
			if let Some(root) = std::env::var_os(CHILD_REPO) {
				let root = Path::new(&root);
				let repo = GitRepo::require(root).unwrap();
				let options = CommitOptions { allow_empty: true, ..Default::default() };
				let created = repo.commit_create("created", &options).unwrap();
				let written = repo
					.commit_tree("HEAD^{tree}", &["HEAD".to_owned()], "written", None)
					.unwrap();
				for id in [created, written] {
					assert_eq!(
						git(root, &["log", "-1", "--format=%an <%ae>|%cn <%ce>", id.as_str()]),
						"Env Author <author@example.com>|Env Committer <committer@example.com>"
					);
				}
				return;
			}
			let temp = tempfile::tempdir().unwrap();
			let home = temp.path().join("home");
			fs::create_dir(&home).unwrap();
			let repo = init_repo(temp.path());
			let env = [
				(CHILD_REPO, repo.as_os_str()),
				("HOME", home.as_os_str()),
				("XDG_CONFIG_HOME", home.as_os_str()),
				("GIT_AUTHOR_NAME", OsStr::new("Env Author")),
				("GIT_AUTHOR_EMAIL", OsStr::new("author@example.com")),
				("GIT_COMMITTER_NAME", OsStr::new("Env Committer")),
				("GIT_COMMITTER_EMAIL", OsStr::new("committer@example.com")),
			];
			run_in_child(TEST, &env);
		}
	}
}
