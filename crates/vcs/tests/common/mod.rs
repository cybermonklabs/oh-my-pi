//! Keeps the git and jj configuration of whoever runs the tests out of them.
//!
//! The unit tests (through `#[path]` in `src/lib.rs`) and each integration
//! test include this module. Tests compare the crate with the `git` on `PATH`
//! and with fixed expectations, so neither side may read the runner's global
//! or system configuration: a global `core.hooksPath` or `init.templateDir`,
//! a global commit hook that adds a trailer to each message, a
//! `commit.template`, signing, `user.*` or `init.defaultBranch` would change
//! what one side does and not the other. Git and the crate find that
//! configuration through the environment, in this process and in every git
//! it starts, so a test binary has to run with the isolated environment from
//! its start.
//!
//! Before `main`, [`isolate`] gives this process that environment. On Unix
//! it starts this test binary again in place of itself: it calls `execve`
//! with an environment built as a copy, so this process never changes its
//! own environment, and the process id stays the same. On Windows it does
//! not start the binary again: it changes the environment of this process in
//! place, which std documents as safe there also while other threads run.
//!
//! A launch whose first two arguments are [`KEEP_ENV`] keeps the environment
//! it inherits, whoever passes them: the pair alone is the opt-out, and
//! nothing checks the caller. The tests that run this binary again pass it
//! first, so that copy keeps the environment its parent gives it: a test of
//! the user's configuration names `HOME`, `XDG_CONFIG_HOME` or
//! `GIT_CONFIG_GLOBAL` for it. No launch inherits arguments, so every launch
//! without the pair first gets the isolated environment, whatever environment
//! it inherits.
//!
//! The fixtures' temporary directories (`tempfile`) lie below
//! `env::temp_dir()`. Git's discovery and the crate's walk up from a fixture
//! directory could reach a repository at or above it and read its
//! configuration, so [`isolate`] refuses to start the tests below a
//! repository marker ([`repository_marker`]).
//!
//! All of this runs before `main`, where std promises only best-effort
//! behaviour. The arguments on Linux come from `/proc/self/cmdline`, because
//! std has them before `main` only on glibc.

use std::{
	env,
	ffi::{OsStr, OsString},
	fs, io,
	path::{Path, PathBuf},
	process::{self, Command, Output},
	time::{SystemTime, UNIX_EPOCH},
};

/// The first arguments of a launch that keeps the environment it inherits,
/// whoever passes them. The tests that run this binary again pass them, so
/// the copy keeps the environment its parent gives it. libtest skips the
/// tests whose names contain the second one, and no test name can contain
/// it: no Rust identifier holds `-`.
pub(crate) const KEEP_ENV: [&str; 2] = ["--skip", "omp-vcs-test-keeps-env"];

/// The exit status of a test binary that cannot start its tests isolated.
const REFUSED: i32 = 101;

/// What the refusal of a temporary directory below a repository marker says,
/// before it names the marker.
const BELOW_A_REPOSITORY: &str = "lies below the repository marker";

/// Variables removed from the tests' environment.
const REMOVED: [&str; 23] = [
	// Configuration the runner's environment gives git.
	"GIT_CONFIG",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
	// What `git init` and `git commit` take from the environment before
	// configuration: templates (and their hooks), formats and the identity.
	"GIT_TEMPLATE_DIR",
	"GIT_DEFAULT_HASH",
	"GIT_DEFAULT_REF_FORMAT",
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_AUTHOR_DATE",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
	"GIT_COMMITTER_DATE",
	// The repository and pathspec overrides the crate removes from each git it
	// starts (`git::cli`). Under a hook they would point the tests' own git at
	// the runner's repository.
	"GIT_DIR",
	"GIT_COMMON_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_LITERAL_PATHSPECS",
	"GIT_GLOB_PATHSPECS",
	"GIT_NOGLOB_PATHSPECS",
	"GIT_ICASE_PATHSPECS",
	// The jj configuration files, read before those below `HOME` and
	// `XDG_CONFIG_HOME` (`jj::ops`).
	"JJ_CONFIG",
];

/// Has the C runtime call [`isolate`] before `main`, as it calls every
/// constructor.
#[used]
#[cfg_attr(target_vendor = "apple", unsafe(link_section = "__DATA,__mod_init_func"))]
#[cfg_attr(windows, unsafe(link_section = ".CRT$XCU"))]
#[cfg_attr(not(any(target_vendor = "apple", windows)), unsafe(link_section = ".init_array"))]
static ISOLATE: extern "C" fn() = isolate;

extern "C" fn isolate() {
	let isolated = arguments().and_then(|args| {
		// The pair opts out whoever passes it, but only as the first
		// arguments: a filter the caller gives later is not an opt-out.
		let first = args.get(1..3).unwrap_or_default();
		if first.len() == 2 && first.iter().zip(KEEP_ENV).all(|(arg, keep)| arg == keep) {
			return Ok(());
		}
		start_isolated(&args)
	});
	if let Err(message) = isolated {
		eprintln!("omp-vcs tests: {message}");
		process::exit(REFUSED);
	}
}

/// This process's arguments.
fn arguments() -> Result<Vec<OsString>, String> {
	#[cfg(target_os = "linux")]
	let args = {
		use std::os::unix::ffi::OsStringExt;
		let raw = fs::read("/proc/self/cmdline")
			.map_err(|err| format!("cannot read /proc/self/cmdline: {err}"))?;
		// Each argument ends with a NUL.
		let raw = raw.strip_suffix(&[0]).unwrap_or(&raw);
		if raw.is_empty() {
			Vec::new()
		} else {
			raw.split(|&byte| byte == 0)
				.map(|arg| OsString::from_vec(arg.to_vec()))
				.collect()
		}
	};
	#[cfg(not(target_os = "linux"))]
	let args = env::args_os().collect::<Vec<_>>();
	if args.is_empty() {
		return Err("this process has no arguments to start it again with".to_owned());
	}
	Ok(args)
}

/// Starts the tests with the isolated environment, or says why not.
fn start_isolated(args: &[OsString]) -> Result<(), String> {
	let temp = env::temp_dir();
	refuse_a_repository_above(&temp)?;
	let home = absent_dir(&temp)?;
	let mut changes: Vec<(&str, Option<OsString>)> = vec![
		// No system configuration, and an empty `GIT_CONFIG_GLOBAL` names no
		// global file, so neither `~/.gitconfig` nor
		// `$XDG_CONFIG_HOME/git/config` is read.
		("GIT_CONFIG_NOSYSTEM", Some("1".into())),
		("GIT_CONFIG_GLOBAL", Some("".into())),
		// Files git and jj read without configuration: the default
		// `core.excludesFile` and `core.attributesFile` under
		// `$XDG_CONFIG_HOME/git`, jj's files under `$XDG_CONFIG_HOME/jj` and
		// `~/.jjconfig.toml`, and what `~/` names.
		("HOME", Some(home.join("home").into())),
		("XDG_CONFIG_HOME", Some(home.join("config").into())),
	];
	changes.extend(REMOVED.iter().map(|&name| (name, None)));
	start(args, &changes)
}

/// Refuses a temporary directory at or below a repository marker: from a
/// fixture directory there, git's discovery and the crate's (`detect`,
/// `git::discover_info`, `jj::JjWorkspace::discover`) could reach a
/// repository and read its configuration. It looks up the directory as
/// spelled and as resolved.
fn refuse_a_repository_above(temp: &Path) -> Result<(), String> {
	let resolve =
		|err: io::Error| format!("cannot resolve the temporary directory {}: {err}", temp.display());
	let spelled = std::path::absolute(temp).map_err(resolve)?;
	let real = fs::canonicalize(&spelled).map_err(resolve)?;
	for root in [&spelled, &real] {
		for dir in root.ancestors() {
			if let Some(marker) = repository_marker(dir)? {
				return Err(format!(
					"the temporary directory {} {BELOW_A_REPOSITORY} {}. Set TMPDIR (TMP and TEMP on \
					 Windows) to a directory outside any repository.",
					temp.display(),
					marker.display()
				));
			}
		}
	}
	Ok(())
}

/// The repository marker in `dir`, if it has one: a `.git` or `.jj` entry of
/// any type, or the files of a git directory (`HEAD` with `objects` and
/// `refs`, or with `commondir`). This is wider than what git and jj take for
/// a repository: a `.jj` that is a plain file, or that holds no `repo`, is
/// no jj workspace, but it stops the tests too.
fn repository_marker(dir: &Path) -> Result<Option<PathBuf>, String> {
	let exists = |name: &str| match dir.join(name).symlink_metadata() {
		Ok(_) => Ok(true),
		Err(err) if matches!(err.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => {
			Ok(false)
		},
		Err(err) => Err(format!("cannot tell whether {} exists: {err}", dir.join(name).display())),
	};
	for name in [".git", ".jj"] {
		if exists(name)? {
			return Ok(Some(dir.join(name)));
		}
	}
	if exists("HEAD")? && (exists("commondir")? || exists("objects")? && exists("refs")?) {
		return Ok(Some(dir.join("HEAD")));
	}
	Ok(None)
}

/// A directory below `temp`, named for this launch, that does not exist
/// when the tests start, so it holds no configuration then. jj may create it
/// during the tests, for its metadata of each repository, and it then stays.
fn absent_dir(temp: &Path) -> Result<PathBuf, String> {
	let nanos = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |since| since.as_nanos());
	for attempt in 0..100 {
		let dir = temp.join(format!("omp-vcs-test-{}-{nanos}-{attempt}", process::id()));
		match dir.symlink_metadata() {
			Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(dir),
			Ok(_) => {},
			Err(err) => return Err(format!("cannot tell whether {} exists: {err}", dir.display())),
		}
	}
	Err(format!("no free name for the tests' home below {}", temp.display()))
}

/// Replaces this process with this test binary, given `KEEP_ENV`, the same
/// arguments, and this process's environment with `changes` (a variable set
/// or removed). The arrays `execve` gets are copies: this process's own
/// environment does not change.
#[cfg(unix)]
fn start(args: &[OsString], changes: &[(&str, Option<OsString>)]) -> Result<(), String> {
	use std::{
		ffi::{CString, c_char, c_int},
		os::unix::ffi::OsStrExt,
		ptr,
	};
	unsafe extern "C" {
		fn execve(
			path: *const c_char,
			argv: *const *const c_char,
			envp: *const *const c_char,
		) -> c_int;
	}
	let string = |bytes: Vec<u8>| {
		CString::new(bytes).map_err(|_| "an argument or variable holds a NUL byte".to_owned())
	};
	let exe = env::current_exe().map_err(|err| format!("cannot find this test binary: {err}"))?;
	let path = string(exe.as_os_str().as_bytes().to_vec())?;
	let mut argv = Vec::new();
	argv.push(string(args[0].as_bytes().to_vec())?);
	for arg in KEEP_ENV {
		argv.push(string(arg.as_bytes().to_vec())?);
	}
	for arg in &args[1..] {
		argv.push(string(arg.as_bytes().to_vec())?);
	}
	let variable =
		|name: &OsStr, value: &OsStr| string([name.as_bytes(), b"=", value.as_bytes()].concat());
	let mut envp = Vec::new();
	for (name, value) in env::vars_os() {
		if !changes.iter().any(|(changed, _)| name == *changed) {
			envp.push(variable(&name, &value)?);
		}
	}
	for (name, value) in changes {
		if let Some(value) = value {
			envp.push(variable(OsStr::new(name), value)?);
		}
	}
	let argv = argv
		.iter()
		.map(|arg| arg.as_ptr())
		.chain([ptr::null()])
		.collect::<Vec<_>>();
	let envp = envp
		.iter()
		.map(|var| var.as_ptr())
		.chain([ptr::null()])
		.collect::<Vec<_>>();
	// SAFETY: each pointer is to a NUL-terminated string that outlives the
	// call, and both arrays end with a null pointer. execve returns only when
	// it fails, and then changes nothing in this process.
	unsafe { execve(path.as_ptr(), argv.as_ptr(), envp.as_ptr()) };
	Err(format!("cannot start {} again: {}", exe.display(), io::Error::last_os_error()))
}

/// Applies `changes` to this process's environment.
#[cfg(windows)]
#[expect(clippy::unnecessary_wraps, reason = "the Unix start, which can fail, has this signature")]
fn start(_args: &[OsString], changes: &[(&str, Option<OsString>)]) -> Result<(), String> {
	for (name, value) in changes {
		// SAFETY: std documents `set_var` and `remove_var` as safe on Windows,
		// also while other threads run.
		unsafe {
			match value {
				Some(value) => env::set_var(name, value),
				None => env::remove_var(name),
			}
		}
	}
	Ok(())
}

/// libtest's name of the test `test` of `module` (`module_path!()`).
pub(crate) fn test_name(module: &str, test: &str) -> String {
	let module = module.split_once("::").map_or("", |(_, module)| module);
	format!("{module}::{test}")
}

/// What a run of a test in a copy of this binary printed.
pub(crate) struct Run {
	pub(crate) output: Output,
	pub(crate) stdout: String,
	pub(crate) stderr: String,
}

impl Run {
	/// Whether it ran exactly one test, which passed.
	pub(crate) fn passed_one(&self) -> bool {
		self.output.status.success() && self.stdout.contains(" 1 passed;")
	}

	/// Whether it refused to start its tests below the repository `marker`.
	pub(crate) fn refused_below(&self, marker: &Path) -> bool {
		self.output.status.code() == Some(REFUSED)
			&& self.stderr.contains(BELOW_A_REPOSITORY)
			&& self.stderr.contains(&marker.display().to_string())
			&& !self.stdout.contains("running ")
	}

	pub(crate) fn text(&self) -> String {
		format!("{}\n{}{}", self.output.status, self.stdout, self.stderr)
	}
}

/// Runs libtest's test `name` alone in a copy of this binary, with `set` and
/// `removed` applied to its environment. A launch like any other when
/// `keep_env` is false; a child that keeps its environment, as the tests'
/// own children do, when it is true.
pub(crate) fn run_test(
	name: &str,
	keep_env: bool,
	set: &[(&str, &OsStr)],
	removed: &[&str],
) -> Run {
	let mut command = Command::new(env::current_exe().unwrap());
	if keep_env {
		command.args(KEEP_ENV);
	}
	command.args(["--exact", name]).envs(set.iter().copied());
	for name in removed {
		command.env_remove(name);
	}
	let output = command.output().unwrap();
	let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
	let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
	Run { output, stdout, stderr }
}

/// The git on `PATH` in `dir`. It inherits no ceiling that would hide a
/// repository above `dir`.
fn probe_git(dir: &Path, args: &[&str], removed: &[&str]) -> Output {
	let mut command = Command::new("git");
	command
		.args(args)
		.current_dir(dir)
		.env_remove("GIT_CEILING_DIRECTORIES")
		.env_remove("GIT_DISCOVERY_ACROSS_FILESYSTEM");
	for name in removed {
		command.env_remove(name);
	}
	command.output().unwrap()
}

/// A control for [`isolate`]. From a fresh temporary directory, the git this
/// test binary runs lists no configuration, finds no repository above it to
/// write to, and in a repository made there takes that repository for the
/// one it works in. No jj configuration file is named.
#[test]
fn git_reads_no_configuration_of_the_runner() {
	let temp = tempfile::tempdir().unwrap();
	let plain = temp.path().join("plain");
	let repo = temp.path().join("repo");
	fs::create_dir(&plain).unwrap();
	fs::create_dir(&repo).unwrap();
	let listed = probe_git(&plain, &["config", "--list", "--show-scope", "--show-origin"], &[]);
	// Outside any repository, with no configuration file named, a raw write
	// has nowhere to go.
	let write = probe_git(&plain, &["config", "omp.probe", "written"], &[]);
	// The repository is made, and then located as a reference, without the
	// repository overrides; only the query that inherits them can show them.
	let overrides = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"];
	let init = probe_git(&repo, &["init", "-q"], &overrides);
	let locate =
		["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"];
	let reference = probe_git(&repo, &locate, &overrides);
	let located = probe_git(&repo, &locate, &[]);
	let jj_config = env::var_os("JJ_CONFIG");

	let located_here =
		reference.status.success() && located.status.success() && located.stdout == reference.stdout;
	let text = |output: &Output| {
		format!(
			"{}: {}{}",
			output.status,
			String::from_utf8_lossy(&output.stdout),
			String::from_utf8_lossy(&output.stderr)
		)
	};
	let report = format!(
		"config --list: {}\nconfig omp.probe written: {}\ninit: {}\nrev-parse without the \
		 overrides: {}\nrev-parse: {}\nJJ_CONFIG: {jj_config:?}",
		text(&listed),
		text(&write),
		text(&init),
		text(&reference),
		text(&located)
	);
	assert!(
		listed.status.success()
			&& listed.stdout.is_empty()
			&& !write.status.success()
			&& init.status.success()
			&& located_here
			&& jj_config.is_none(),
		"git or jj reached something outside the test in {}:\n{report}",
		repo.display()
	);
}

/// The smoke test's name in this binary.
fn smoke_test() -> String {
	test_name(module_path!(), "git_reads_no_configuration_of_the_runner")
}

/// A launch is isolated whatever environment it inherits, the marker an
/// earlier version trusted included: each source of configuration and each
/// repository override reaches a copy that keeps its environment
/// ([`KEEP_ENV`]), and none reaches a copy launched like any other. No launch
/// writes to a decoy file but the one a kept source names for a raw write.
#[test]
fn a_launch_is_isolated_whatever_it_inherits() {
	let sources = [
		"GIT_CONFIG_GLOBAL",
		"GIT_CONFIG",
		"GIT_CONFIG_SYSTEM",
		"HOME",
		"XDG_CONFIG_HOME",
		"GIT_CONFIG_COUNT",
		"GIT_CONFIG_PARAMETERS",
		"JJ_CONFIG",
		"GIT_DIR",
		"GIT_COMMON_DIR",
		"GIT_WORK_TREE",
	];
	let smoke = smoke_test();
	let failures = std::thread::scope(|scope| {
		let checks = sources.map(|source| {
			let smoke = &smoke;
			scope.spawn(move || inherited_source_failures(smoke, source))
		});
		checks
			.into_iter()
			.flat_map(|check| check.join().unwrap())
			.collect::<Vec<_>>()
	});
	assert!(failures.is_empty(), "{}", failures.join("\n\n"));
}

/// What a source adds to the environment and removes from it, what the smoke
/// test prints when the source reaches it, and the decoy a raw write reaches
/// then.
type Source<'a> = (Vec<(&'a str, OsString)>, &'a [&'a str], String, Option<&'a Path>);

/// What [`a_launch_is_isolated_whatever_it_inherits`] finds wrong with
/// `source`, run with decoys of its own.
fn inherited_source_failures(smoke: &str, source: &str) -> Vec<String> {
	let decoy = tempfile::tempdir().unwrap();
	let path = |name: &str| decoy.path().join(name);
	for (name, key) in [
		("global.gitconfig", "global"),
		("redirected.gitconfig", "redirected"),
		("system.gitconfig", "system"),
		("home/.gitconfig", "home"),
		("xdg/git/config", "xdg"),
	] {
		fs::create_dir_all(path(name).parent().unwrap()).unwrap();
		fs::write(path(name), format!("[decoy]\n\tleak = {key}\n")).unwrap();
	}
	fs::write(path("jj.toml"), "user.name = \"decoy\"\n").unwrap();
	let repo = path("repo");
	fs::create_dir(&repo).unwrap();
	let init = probe_git(&repo, &["init", "-q"], &[]);
	assert!(init.status.success(), "{}", String::from_utf8_lossy(&init.stderr));
	// Every file a source names, so a write to any of them shows.
	let decoys = [
		path("global.gitconfig"),
		path("redirected.gitconfig"),
		path("system.gitconfig"),
		repo.join(".git/config"),
		path("home/.gitconfig"),
		path("xdg/git/config"),
		path("jj.toml"),
	];
	let contents = || {
		decoys
			.each_ref()
			.map(|file| fs::read_to_string(file).unwrap())
	};
	let before = contents();

	// Git spells the paths it prints its own way (separators, resolved links),
	// but keeps the decoy directory's name.
	let repo_text = decoy
		.path()
		.file_name()
		.unwrap()
		.to_string_lossy()
		.into_owned();
	let leak = |key: &str| format!("decoy.leak={key}");
	let (set, removed, seen, written): Source<'_> = match source {
		"GIT_CONFIG_GLOBAL" => {
			(vec![(source, path("global.gitconfig").into())], &[], leak("global"), None)
		},
		"GIT_CONFIG" => (
			vec![(source, path("redirected.gitconfig").into())],
			&[],
			leak("redirected"),
			Some(decoys[1].as_path()),
		),
		"GIT_CONFIG_SYSTEM" => (
			vec![(source, path("system.gitconfig").into())],
			&["GIT_CONFIG_NOSYSTEM"],
			leak("system"),
			None,
		),
		"HOME" => (vec![(source, path("home").into())], &["GIT_CONFIG_GLOBAL"], leak("home"), None),
		"XDG_CONFIG_HOME" => {
			(vec![(source, path("xdg").into())], &["GIT_CONFIG_GLOBAL"], leak("xdg"), None)
		},
		"GIT_CONFIG_COUNT" => (
			vec![
				(source, "1".into()),
				("GIT_CONFIG_KEY_0", "decoy.leak".into()),
				("GIT_CONFIG_VALUE_0", "count".into()),
			],
			&[],
			leak("count"),
			None,
		),
		"GIT_CONFIG_PARAMETERS" => {
			(vec![(source, "'decoy.leak'='parameters'".into())], &[], leak("parameters"), None)
		},
		"JJ_CONFIG" => (vec![(source, path("jj.toml").into())], &[], "JJ_CONFIG: Some(".into(), None),
		"GIT_DIR" => {
			(vec![(source, repo.join(".git").into())], &[], repo_text, Some(decoys[3].as_path()))
		},
		"GIT_COMMON_DIR" => (vec![(source, repo.join(".git").into())], &[], repo_text, None),
		"GIT_WORK_TREE" => (vec![(source, repo.into())], &[], repo_text, None),
		_ => unreachable!("{source}"),
	};
	// The marker that an earlier version trusted.
	let marker = ("OMP_VCS_TEST_GIT_ISOLATED", OsStr::new("1"));
	let set = set
		.iter()
		.map(|(name, value)| (*name, value.as_os_str()))
		.chain([marker])
		.collect::<Vec<_>>();
	let changed = |before: &[String], after: &[String]| {
		decoys
			.iter()
			.zip(before.iter().zip(after))
			.filter(|(_, (before, after))| before != after)
			.map(|(file, _)| file.display().to_string())
			.collect::<Vec<_>>()
	};

	let mut failures = Vec::new();
	let launched = run_test(smoke, false, &set, removed);
	if !launched.passed_one() || launched.text().contains(seen.as_str()) {
		failures.push(format!("{source} reached a launch:\n{}", launched.text()));
	}
	let after_launch = contents();
	if after_launch != before {
		failures.push(format!("{source}: a launch wrote to {:?}", changed(&before, &after_launch)));
	}
	let kept = run_test(smoke, true, &set, removed);
	if kept.output.status.success() || !kept.text().contains(seen.as_str()) {
		failures
			.push(format!("control: {source} did not reach a copy that keeps it:\n{}", kept.text()));
	}
	let expected = written
		.map(|file| file.display().to_string())
		.into_iter()
		.collect::<Vec<_>>();
	let reached = changed(&after_launch, &contents());
	if reached != expected {
		failures
			.push(format!("control: {source} let the raw write reach {reached:?}, not {expected:?}"));
	}
	failures
}

/// A repository above the temporary directory stops a launch before any test
/// starts. The control: a copy that keeps its environment runs the smoke
/// test, and git finds that repository from the fixture directory.
#[test]
fn a_repository_above_the_temp_dir_stops_a_launch() {
	let decoy = tempfile::tempdir().unwrap();
	for args in [&["init", "-q"][..], &["config", "decoy.leak", "repository"]] {
		let output = probe_git(decoy.path(), args, &[]);
		assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
	}
	let temp = decoy.path().join("tmp");
	fs::create_dir(&temp).unwrap();
	let set = [("TMPDIR", temp.as_os_str()), ("TMP", temp.as_os_str()), ("TEMP", temp.as_os_str())];
	let launched = run_test(&smoke_test(), false, &set, &[]);
	assert!(
		launched.refused_below(&decoy.path().join(".git")),
		"a launch below {} started its tests:\n{}",
		decoy.path().display(),
		launched.text()
	);
	let kept = run_test(&smoke_test(), true, &set, &[]);
	assert!(
		!kept.output.status.success() && kept.text().contains("decoy.leak=repository"),
		"control: git did not find the repository above the temporary directory:\n{}",
		kept.text()
	);
}
