use super::*;

/// A session over the native filesystem that starts in `cwd` with exactly
/// `vars` (as the host env copy produced them).
#[cfg(windows)]
fn session_with(vars: HashMap<String, String>, cwd: &std::path::Path) -> ShellSessionCore {
	let runtime = tokio::runtime::Handle::current();
	let slot = VfsFs::new(Fs::native(), runtime.clone());
	let cwd = path_bytes(cwd);
	let session = Session::new(SessionConfig {
		env: vars
			.into_iter()
			.map(|(key, value)| (BString::from(key), BString::from(value)))
			.collect(),
		cwd: cwd.clone(),
		fs: Box::new(slot.clone()),
		vfs: Some(slot.clone()),
		runtime,
		output_decoding: None,
		term_grace: crate::host::TERM_GRACE,
	})
	.expect("start session");
	ShellSessionCore {
		session,
		slot,
		filesystem: Fs::native(),
		cwd,
		reader_grace: super::super::CANCEL_READER_GRACE,
	}
}

/// The shell starts in, and a run's requested working directory moves it
/// to, the long form of a directory handed over in its 8.3 short spelling.
/// (A `cd` written in a command keeps the spelling it names, as bash's does;
/// the long form is pi's for the directories it hands the shell.)
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn working_dir_stores_long_form() {
	let Some((_root, _long, short)) = short_alias_fixture() else {
		return;
	};

	let shell = Shell::new(None);
	let parent = short
		.parent()
		.expect("parent")
		.to_string_lossy()
		.into_owned();
	for cwd in [parent, short.to_string_lossy().into_owned()] {
		shell
			.run(
				ShellRunOptions { command: ":".into(), cwd: Some(cwd), ..Default::default() },
				None,
				CancelToken::default(),
			)
			.await
			.expect("run in requested cwd");
	}
	let result = shell
		.run(
			ShellRunOptions { command: ":".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("run");
	let working_dir = std::path::PathBuf::from(result.working_dir.expect("working dir"));
	assert_eq!(
		working_dir.file_name(),
		Some(std::ffi::OsStr::new(LONG_DIR_NAME)),
		"cd {}",
		short.display()
	);
}

/// Host TEMP/TMP paths must not export the short profile spelling after
/// entering the directory.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn inherited_short_temp_matches_pwd_after_cd() {
	let Some((short, expected, _guard)) = short_temp_fixture() else {
		return;
	};
	let mut vars = HashMap::new();
	copy_env_into(
		&mut vars,
		["TEMP", "TMP", "TMPDIR"]
			.into_iter()
			.map(|key| (std::ffi::OsString::from(key), short.as_os_str().to_os_string())),
	);
	let mut shell = session_with(vars, short.parent().expect("parent"));

	assert_cd_temp_matches_pwd(&mut shell, &expected).await;
}

/// The agent forwards its host env as `session_env`, applied after the
/// direct host copy; a short TEMP arriving that way must be expanded too,
/// or it overwrites the expanded host value.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn session_env_short_temp_matches_pwd_after_cd() {
	let Some((short, expected, _guard)) = short_temp_fixture() else {
		return;
	};
	let short_str = short.to_str().expect("utf8 short temp").to_string();
	let env = ["TEMP", "TMP", "TMPDIR"]
		.into_iter()
		.map(|key| (key.to_string(), short_str.clone()))
		.collect();
	let config = ShellConfig {
		session_env:   Some(env),
		snapshot_path: None,
		minimizer:     None,
		filesystem:    Fs::native(),
		seed:          None,
	};
	let mut session = create_session(&config).await.expect("create_session");

	assert_cd_temp_matches_pwd(&mut session, &expected).await;
}

/// Windows env names are case-insensitive: a host `Temp`/`Tmp`/`TmpDir`
/// must surface as the uppercase names shell scripts read. Relative values
/// are not paths to expand and pass through verbatim.
#[cfg(windows)]
#[test]
fn inherited_temp_keys_fold_to_uppercase() {
	let mut vars = HashMap::new();
	copy_env_into(
		&mut vars,
		[("Temp", "rel\\temp"), ("Tmp", "rel\\tmp"), ("TmpDir", "rel\\tmpdir")]
			.into_iter()
			.map(|(key, value)| (key.into(), value.into())),
	);

	assert_eq!(vars.get("TEMP").map(String::as_str), Some("rel\\temp"));
	assert_eq!(vars.get("TMP").map(String::as_str), Some("rel\\tmp"));
	assert_eq!(vars.get("TMPDIR").map(String::as_str), Some("rel\\tmpdir"));
	assert_eq!(vars.get("Temp"), None);
}

/// A host cwd spelled with 8.3 short names matches the stored long form of
/// the same directory, so no redundant directory change runs.
#[cfg(windows)]
#[test]
fn short_spelled_cwd_matches_stored_long_form() {
	let Some((_root, long, short)) = short_alias_fixture() else {
		return;
	};

	assert!(
		working_dir_matches(&path_bytes(&long), &short.to_string_lossy()),
		"short spelling {} should match stored {}",
		short.display(),
		long.display()
	);
}

/// Shell initialization must recover when a long-running host's inherited
/// working directory is deleted. This runs in a child process because cwd is
/// process-global.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn shell_initializes_after_process_cwd_is_deleted() {
	const MARKER: &str = "PI_SHELL_TEST_DELETED_CWD";
	if std::env::var_os(MARKER).is_none() {
		run_isolated_kill_test(
			"shell::tests::env_cwd::shell_initializes_after_process_cwd_is_deleted",
			MARKER,
			false,
		)
		.await;
		return;
	}

	let dir = tempfile::tempdir().expect("temporary cwd");
	std::env::set_current_dir(dir.path()).expect("enter temporary cwd");
	std::fs::remove_dir(dir.path()).expect("delete process cwd");

	let mut session = default_session().await;
	let fallback = std::env::var_os("HOME").map_or_else(|| "/".into(), std::path::PathBuf::from);
	assert_eq!(session.working_dir(), fallback);
	// The shell works there.
	let ran = session
		.run_test("pwd", &TestStdio::null())
		.await
		.expect("run");
	assert_eq!(ran.status, 0);
}

/// Native Windows tools write the ANSI code page to pipes. On a Chinese
/// system that is GBK; treating it as UTF-8 used to turn `echo 中文` into
/// replacement characters.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn cmd_echo_chinese_decodes_from_system_acp() {
	// SAFETY: GetACP has no preconditions.
	let acp = unsafe { windows_sys::Win32::Globalization::GetACP() };
	if acp != 936 {
		return;
	}
	let (result, output) = execute_captured("cmd.exe /c echo 中文".to_string()).await;
	assert_eq!(result.exit_code, Some(0), "{output:?}");
	assert!(output.contains("中文"), "garbled command output: {output:?}");
}

/// Regression for issue #8925: a host env entry whose key or value is not
/// valid Unicode must be skipped, not fatal. `std::env::vars()` panics on
/// the first one (e.g. the corrupt `GHOSTTY_BIN_DIR` cmux/Ghostty stages,
/// bytes `9d d9 50`) before any command runs; `copy_env_into` reads via
/// `vars_os()` and drops corrupt entries while still copying the rest and
/// merging duplicate `PATH` values.
#[cfg(unix)]
#[test]
fn copy_env_skips_non_utf8_entries_and_merges_path() {
	use std::os::unix::ffi::OsStringExt;

	// GHOSTTY_BIN_DIR with the corrupt bytes, a normal var, a corrupt key,
	// and a duplicate PATH — in host-env iteration order.
	let entries = vec![
		(std::ffi::OsString::from("PATH"), std::ffi::OsString::from("/usr/bin:/bin")),
		(
			std::ffi::OsString::from("GHOSTTY_BIN_DIR"),
			std::ffi::OsString::from_vec(vec![0x9d, 0xd9, 0x50]),
		),
		(std::ffi::OsString::from("HOME"), std::ffi::OsString::from("/home/tester")),
		(std::ffi::OsString::from_vec(vec![0xff, b'B', b'A', b'D']), std::ffi::OsString::from("x")),
		(std::ffi::OsString::from("PATH"), std::ffi::OsString::from("/opt/bin")),
	];
	let mut vars = HashMap::new();
	copy_env_into(&mut vars, entries.into_iter());

	let value = |name: &str| vars.get(name).cloned();
	assert_eq!(value("PATH").as_deref(), Some("/opt/bin"), "PATH is merged/preserved");
	assert_eq!(value("HOME").as_deref(), Some("/home/tester"), "valid entry copied");
	assert!(value("GHOSTTY_BIN_DIR").is_none(), "non-UTF-8 value must be skipped");
	assert!(value("BAD").is_none(), "non-UTF-8 key must be skipped");
}

/// The strip must stay narrowly scoped: unrelated `GIT_*` names are part of
/// the shell contract (`GIT_EDITOR`, author identity) and must survive.
#[test]
fn git_repo_location_vars_exclude_unrelated_git_names() {
	assert!(!is_git_repo_location_var("GIT_EDITOR"));
	assert!(!is_git_repo_location_var("GIT_AUTHOR_NAME"));
}

/// Regression for issue #11082: the embedded shell copies the host
/// environment, and repo-location overrides in it (git hooks, `git
/// --git-dir` wrappers) must not reach child commands — `git` would ignore
/// the command's `cwd` and mutate the worktree the agent was launched from.
#[test]
fn copy_env_skips_git_repo_location_overrides() {
	let entries = vec![
		(std::ffi::OsString::from("GIT_DIR"), std::ffi::OsString::from("/primary/.git")),
		(std::ffi::OsString::from("GIT_WORK_TREE"), std::ffi::OsString::from("/primary")),
		(std::ffi::OsString::from("GIT_INDEX_FILE"), std::ffi::OsString::from("/primary/.git/index")),
		(std::ffi::OsString::from("GIT_EDITOR"), std::ffi::OsString::from("true")),
	];
	let mut vars = HashMap::new();
	copy_env_into(&mut vars, entries.into_iter());

	let value = |name: &str| vars.get(name).cloned();
	assert!(value("GIT_DIR").is_none(), "GIT_DIR must not reach child commands");
	assert!(value("GIT_WORK_TREE").is_none(), "GIT_WORK_TREE must not reach child commands");
	assert!(value("GIT_INDEX_FILE").is_none(), "GIT_INDEX_FILE must not reach child commands");
	assert_eq!(value("GIT_EDITOR").as_deref(), Some("true"), "unrelated git vars are kept");
}

/// The per-session env overlay is built from the same host environment, so
/// it must not reintroduce the repo-location overrides.
#[tokio::test(flavor = "multi_thread")]
async fn session_env_does_not_export_git_repo_location_overrides() {
	let dir = tempfile::tempdir().expect("probe directory");
	let out = dir.path().join("probe");
	let mut env = HashMap::new();
	env.insert("GIT_DIR".to_string(), "/primary/.git".to_string());
	env.insert("OMP_GIT_ENV_PROBE".to_string(), "kept".to_string());
	let config = ShellConfig {
		session_env:   Some(env),
		snapshot_path: None,
		minimizer:     None,
		filesystem:    Fs::native(),
		seed:          None,
	};
	let mut session = create_session(&config).await.expect("create_session");

	let command = format!(
		"printf '%s|%s' \"${{GIT_DIR-unset}}\" \"$OMP_GIT_ENV_PROBE\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path"))
	);
	session
		.run_test(command, &TestStdio::null())
		.await
		.expect("run probe");

	assert_eq!(fs::read_to_string(&out).expect("probe output"), "unset|kept");
}

/// A Windows host spells its search path `Path`, and the agent forwards its
/// host env as `session_env`. The shell imports the name as `PATH`, the
/// spelling its case-sensitive variables and the extras runner (which reads
/// `PATH` exactly) use, so a program found only through it runs, by name
/// and through `env`. `env` runs the file it found, `path-only-probe.exe`
/// (`exec` adds no extension to a path), by its path spelled with `\` (as
/// in `exec_runs_a_windows_path_spelled_with_backslashes`). Without its
/// directory neither finds it.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_session_env_path_spelled_path_finds_programs() {
	let dir = tempfile::tempdir().expect("probe directory");
	let bin = dir.path().join("bin");
	fs::create_dir(&bin).expect("bin directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	fs::copy(system.join("System32").join("cmd.exe"), bin.join("path-only-probe.exe"))
		.expect("copy cmd.exe");
	let host_path = std::env::var("Path").unwrap_or_default();
	let out = dir.path().join("codes");
	let command = format!(
		"path-only-probe /c exit 7; a=$?; env path-only-probe /c exit 7; printf '%s %s' \"$a\" \
		 \"$?\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path"))
	);
	let run = async |path: String| {
		let config = ShellConfig {
			session_env:   Some(HashMap::from([("Path".to_owned(), path)])),
			snapshot_path: None,
			minimizer:     None,
			filesystem:    Fs::native(),
			seed:          None,
		};
		let mut session = create_session(&config).await.expect("create_session");
		let _ = fs::remove_file(&out);
		session
			.run_test(command.clone(), &TestStdio::null())
			.await
			.expect("run probe");
		fs::read_to_string(&out).expect("probe output")
	};
	assert_eq!(run(host_path.clone()).await, "127 127", "control: the program is on no path");
	assert_eq!(run(format!("{};{host_path}", bin.display())).await, "7 7");
}

/// On Windows an assignment to `PATHEXT`, and its `unset`, empty the
/// command hash table, as for `PATH` (bash's `sv_path`): a program found
/// and hashed with `PATHEXT` `.EXE` is not found once it is `.COM`, and
/// after `unset PATHEXT` nothing is hashed. The controls: with `.EXE` it
/// runs, before and after.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_pathext_change_empties_the_command_hash_table() {
	let dir = tempfile::tempdir().expect("probe directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	fs::copy(system.join("System32").join("cmd.exe"), dir.path().join("hash-probe.exe"))
		.expect("copy cmd.exe");
	let mut vars: HashMap<String, String> = std::env::vars()
		.filter(|(key, _)| !key.eq_ignore_ascii_case("PATH") && !key.eq_ignore_ascii_case("PATHEXT"))
		.collect();
	vars.insert("PATH".into(), dir.path().to_string_lossy().into_owned());
	vars.insert("PATHEXT".into(), ".EXE".into());
	let out = dir.path().join("codes");
	let command = format!(
		"hash-probe /c exit 7; a=$?; PATHEXT=.COM; hash-probe /c exit 7; b=$?; PATHEXT=.EXE; \
		 hash-probe /c exit 7; c=$?; unset PATHEXT; hash -t hash-probe > /dev/null 2>&1; printf '%s \
		 %s %s %s' \"$a\" \"$b\" \"$c\" \"$?\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path"))
	);
	let mut session = session_with(vars, dir.path());
	session
		.run_test(command, &TestStdio::null())
		.await
		.expect("run probe");
	assert_eq!(
		fs::read_to_string(&out).expect("probe output"),
		"7 127 7 1",
		"`.EXE`, `.COM`, `.EXE` again, then `hash -t` after `unset PATHEXT`"
	);
}

/// With `PI_GIT_GUARD` on, `git` is pi's tool, which runs the git binary on
/// the command's `PATH` by absolute path. On Windows that binary is
/// `git.exe`, and the tool runs that file: `exec` adds no extension to a
/// path. The probe's `git.exe` is a copy of `cmd.exe`, so `git /c exit 7`
/// exits 7 when it runs (the guard judges only git's own subcommands). With
/// the tool off, the shell's own search runs the same file.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn the_git_tool_runs_a_windows_git_by_its_file() {
	let dir = tempfile::tempdir().expect("probe directory");
	let bin = dir.path().join("bin");
	fs::create_dir(&bin).expect("bin directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	fs::copy(system.join("System32").join("cmd.exe"), bin.join("git.exe")).expect("copy cmd.exe");
	let path = format!("{};{}", bin.display(), std::env::var("Path").unwrap_or_default());
	let out = dir.path().join("code");
	let command = format!(
		"git /c exit 7; printf '%s' \"$?\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path"))
	);
	let run = async |guard: &str| {
		let config = ShellConfig {
			session_env:   Some(HashMap::from([
				("PATH".to_owned(), path.clone()),
				("PI_GIT_GUARD".to_owned(), guard.to_owned()),
				("PI_SMART_GIT".to_owned(), "0".to_owned()),
			])),
			snapshot_path: None,
			minimizer:     None,
			filesystem:    Fs::native(),
			seed:          None,
		};
		let mut session = create_session(&config).await.expect("create_session");
		let _ = fs::remove_file(&out);
		session
			.run_test(command.clone(), &TestStdio::null())
			.await
			.expect("run probe");
		fs::read_to_string(&out).expect("probe output")
	};
	assert_eq!(run("0").await, "7", "control: the shell's own search runs the probe");
	assert_eq!(run("1").await, "7");
}

/// The per-run env is the command's only: exported to what it runs, then
/// every name is back to what it was, and shell-owned names are not
/// overridden.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn per_run_env_is_scoped_to_the_run() {
	let _guard = shell_test_lock().lock().await;
	let shell = Shell::new(None);
	let run = async |command: &str, env: Option<HashMap<String, String>>| {
		let (tx, rx) = flume::unbounded();
		let result = shell
			.run(
				ShellRunOptions { command: command.into(), env, ..Default::default() },
				Some(tx),
				CancelToken::default(),
			)
			.await
			.expect("run");
		assert_eq!(result.exit_code, Some(0), "{command}");
		rx.drain().collect::<String>()
	};
	run("PI_SCOPED=before", None).await;
	let env = HashMap::from([
		("PI_SCOPED".to_owned(), "during".to_owned()),
		("PI_ONLY".to_owned(), "one".to_owned()),
		("SHLVL".to_owned(), "99".to_owned()),
	]);
	let during =
		run("printf '%s %s ' \"$PI_SCOPED\" \"$SHLVL\"; sh -c 'printf %s \"$PI_ONLY\"'", Some(env))
			.await;
	assert!(during.starts_with("during "), "{during}");
	assert!(!during.contains("99"), "a shell-owned name was overridden: {during}");
	assert!(during.ends_with("one"), "not exported to children: {during}");
	assert_eq!(
		run("printf '%s/%s' \"$PI_SCOPED\" \"${PI_ONLY-unset}\"", None).await,
		"before/unset"
	);
}

/// A function with a `local PATH` leaves no stale lookup: the call after
/// it returns searches the caller's own `PATH` again. Two directories
/// hold a `hb-probe` that prints its own letter; bash 5.2.37 and zsh 5.9
/// both print `b a b` for this script, and a `hash -r` after the return
/// changes nothing. The controls: a function that makes a local of
/// another name keeps the hashed file (nothing flushes the table), and
/// `unset PATH` after a `hash -p` answers 127, as both reference shells
/// do.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_restored_local_path_searches_for_the_command_again() {
	use std::os::unix::fs::PermissionsExt;

	let _guard = shell_test_lock().lock().await;
	let dir = tempfile::tempdir().expect("probe directory");
	for letter in ["a", "b"] {
		let sub = dir.path().join(letter);
		fs::create_dir(&sub).expect("probe subdirectory");
		let probe = sub.join("hb-probe");
		fs::write(&probe, format!("#!/bin/sh\nprintf {letter}\n")).expect("probe file");
		fs::set_permissions(&probe, fs::Permissions::from_mode(0o755)).expect("probe mode");
	}
	let a = dir.path().join("a").display().to_string();
	let b = dir.path().join("b").display().to_string();
	let shell = Shell::new(None);
	// One session runs them all, so each starts from an empty table.
	let run = async |command: String| {
		let (tx, rx) = flume::unbounded();
		let result = shell
			.run(
				ShellRunOptions { command: format!("hash -r; {command}"), ..Default::default() },
				Some(tx),
				CancelToken::default(),
			)
			.await
			.expect("run");
		assert_eq!(result.exit_code, Some(0));
		rx.drain().collect::<String>()
	};
	assert_eq!(
		run(format!("PATH={b}; hb-probe; f() {{ local PATH={a}; hb-probe; }}; f; hb-probe")).await,
		"bab"
	);
	assert_eq!(
		run(format!("PATH={b}; hash -p {a}/hb-probe hb-probe; g() {{ local FOO=1; }}; g; hb-probe"))
			.await,
		"a",
		"control: a scope that binds no search variable keeps the hashed file"
	);
	assert_eq!(
		run(format!(
			"PATH={a}; hash -p {b}/hb-probe hb-probe; unset PATH; hb-probe 2>/dev/null; printf '%s' \
			 \"$?\""
		))
		.await,
		"127"
	);
}

/// `cd -P`, `pwd -P` and `set -P` resolve symlinks (`..` is the real
/// parent); `cd -L`/`pwd` keep the name as typed.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn physical_cd_and_pwd_resolve_symlinks() {
	let dir = tempfile::tempdir().expect("scratch");
	let root = dir.path().canonicalize().expect("canonical scratch");
	std::fs::create_dir_all(root.join("real/sub")).expect("real dir");
	std::os::unix::fs::symlink(root.join("real/sub"), root.join("link")).expect("symlink");
	let (result, output) = run_command_capture(
		"cd link && pwd && pwd -P && cd -P .. && pwd; cd -P ../link && echo \"$PWD\"; cd ..; set \
		 -P; cd ../link && pwd",
		Some(&root),
		None,
		CancelToken::default(),
	)
	.await;
	assert_eq!(result.exit_code, Some(0), "{output}");
	let (link, real) = (root.join("link"), root.join("real/sub"));
	let expected = [link.as_path(), &real, &root.join("real"), &real, &real]
		.map(|p| format!("{}\n", p.display()))
		.concat();
	assert_eq!(output, expected);
}

/// A run's `cwd` moves the shell and is reported; a missing directory fails
/// the run (as a failed `cd` would), and the next run starts over with a
/// fresh session.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn run_cwd_moves_the_shell_and_rejects_missing_directories() {
	let _guard = shell_test_lock().lock().await;
	let dir = tempfile::tempdir().expect("cwd");
	let dir_path = dir.path().canonicalize().expect("canonical cwd");
	let shell = Shell::new(None);
	let result = shell
		.run(
			ShellRunOptions {
				command: "cd ..; cd - >/dev/null".into(),
				cwd: Some(dir_path.to_string_lossy().into_owned()),
				..Default::default()
			},
			None,
			CancelToken::default(),
		)
		.await
		.expect("run in cwd");
	assert_eq!(result.working_dir.as_deref(), Some(dir_path.to_string_lossy().as_ref()));
	let missing = dir_path.join("missing");
	let err = shell
		.run(
			ShellRunOptions {
				command: ":".into(),
				cwd: Some(missing.to_string_lossy().into_owned()),
				..Default::default()
			},
			None,
			CancelToken::default(),
		)
		.await
		.expect_err("a missing cwd fails the run");
	assert!(err.to_string().contains("Failed to set cwd"), "{err}");
}

/// On Windows `\` separates a path as `/` does, for `exec` as for a command
/// name: `exec C:\…\exec-probe.exe` runs that file, as naming it does (the
/// control), and does not search `PATH` for the whole word. pi's extras
/// (`env`, `xargs`) run each program they found that way.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn exec_runs_a_windows_path_spelled_with_backslashes() {
	let dir = tempfile::tempdir().expect("probe directory");
	let probe = dir.path().join("exec-probe.exe");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	fs::copy(system.join("System32").join("cmd.exe"), &probe).expect("copy cmd.exe");
	let spelled = probe.to_str().expect("utf8 probe path");
	assert!(
		spelled.contains('\\') && !spelled.contains('/'),
		"the probe path {spelled:?} has a `/`"
	);
	let out = dir.path().join("codes");
	let command = format!(
		"{p} /c exit 7; a=$?; (exec {p} /c exit 7); printf '%s %s' \"$a\" \"$?\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path")),
		p = quote_arg(spelled),
	);
	let config = ShellConfig {
		session_env:   None,
		snapshot_path: None,
		minimizer:     None,
		filesystem:    Fs::native(),
		seed:          None,
	};
	let mut session = create_session(&config).await.expect("create_session");
	session
		.run_test(command, &TestStdio::null())
		.await
		.expect("run probe");
	assert_eq!(
		fs::read_to_string(&out).expect("probe output"),
		"7 7",
		"naming the file, then `exec` of it"
	);
}

/// The session's env without its search variables, plus `PATH` = `dir`
/// and `PATHEXT` = `pathext`.
#[cfg(windows)]
fn search_vars(dir: &std::path::Path, pathext: &str) -> HashMap<String, String> {
	let mut vars: HashMap<String, String> = std::env::vars()
		.filter(|(key, _)| !key.eq_ignore_ascii_case("PATH") && !key.eq_ignore_ascii_case("PATHEXT"))
		.collect();
	vars.insert("PATH".into(), dir.to_string_lossy().into_owned());
	vars.insert("PATHEXT".into(), pathext.into());
	vars
}

/// pi's extras find a program with the session's `PATHEXT`, the value the
/// shell's own search reads, not the host process's. With `.EXE` both find
/// `pathext-probe.exe` (a copy of cmd.exe; the controls); with `.COM` only,
/// set in the shell, for one command, or by `env NAME=VALUE`, neither
/// finds it, where `env` used to run it by the process's `PATHEXT`.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn the_extras_search_with_the_session_pathext() {
	let dir = tempfile::tempdir().expect("probe directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	fs::copy(system.join("System32").join("cmd.exe"), dir.path().join("pathext-probe.exe"))
		.expect("copy cmd.exe");
	let out = dir.path().join("codes");
	let command = format!(
		"pathext-probe /c exit 7; a=$?; env pathext-probe /c exit 7; b=$?; PATHEXT=.COM \
		 pathext-probe /c exit 7; c=$?; env PATHEXT=.COM pathext-probe /c exit 7; d=$?; \
		 PATHEXT=.COM; pathext-probe /c exit 7; e=$?; env pathext-probe /c exit 7; printf '%s %s %s \
		 %s %s %s' \"$a\" \"$b\" \"$c\" \"$d\" \"$e\" \"$?\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path"))
	);
	let mut session = session_with(search_vars(dir.path(), ".EXE"), dir.path());
	session
		.run_test(command, &TestStdio::null())
		.await
		.expect("run probe");
	assert_eq!(
		fs::read_to_string(&out).expect("probe output"),
		"7 7 127 127 127 127",
		"by name and through `env`: `.EXE`, then `.COM` for one command, then `.COM`"
	);
}

/// The git tool finds the git binary with the session's `PATHEXT` too:
/// `git.exe` (a copy of cmd.exe) runs with `.EXE` and is not found with
/// `.COM` only, with the tool on as with the shell's own search (the
/// control, the tool off).
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn the_git_tool_searches_with_the_session_pathext() {
	let dir = tempfile::tempdir().expect("probe directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	fs::copy(system.join("System32").join("cmd.exe"), dir.path().join("git.exe"))
		.expect("copy cmd.exe");
	let out = dir.path().join("codes");
	let command = format!(
		"git /c exit 7; a=$?; PATHEXT=.COM; git /c exit 7; printf '%s %s' \"$a\" \"$?\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path"))
	);
	for guard in ["0", "1"] {
		let mut vars = search_vars(dir.path(), ".EXE");
		vars.insert("PI_GIT_GUARD".into(), guard.into());
		vars.insert("PI_SMART_GIT".into(), "0".into());
		let mut session = session_with(vars, dir.path());
		let _ = fs::remove_file(&out);
		session
			.run_test(command.clone(), &TestStdio::null())
			.await
			.expect("run probe");
		assert_eq!(
			fs::read_to_string(&out).expect("probe output"),
			"7 127",
			"PI_GIT_GUARD={guard}: `.EXE`, then `.COM`"
		);
	}
}

/// On Windows a drive-relative name (`C:drive-probe.exe`) names a path, that
/// drive's current directory: by name, through `exec` and through `env` it
/// runs the file in the shell's working directory, as the absolute spelling
/// does (the control), and no `PATH` search runs for it.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_windows_drive_relative_name_runs_the_file_at_that_drive() {
	let dir = tempfile::tempdir().expect("probe directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	let probe = dir.path().join("drive-probe.exe");
	fs::copy(system.join("System32").join("cmd.exe"), &probe).expect("copy cmd.exe");
	let absolute = probe.to_str().expect("utf8 probe path");
	let drive = absolute.as_bytes()[0];
	assert!(
		drive.is_ascii_alphabetic() && absolute.as_bytes()[1] == b':',
		"the probe {absolute:?} is on no drive"
	);
	let relative = format!("{}:drive-probe.exe", char::from(drive));
	let out = dir.path().join("codes");
	let command = format!(
		"{a} /c exit 7; a=$?; {r} /c exit 7; b=$?; (exec {r} /c exit 7); c=$?; env {r} /c exit 7; \
		 printf '%s %s %s %s' \"$a\" \"$b\" \"$c\" \"$?\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path")),
		a = quote_arg(absolute),
		r = quote_arg(&relative),
	);
	let mut session = session_with(std::env::vars().collect(), dir.path());
	session
		.run_test(command, &TestStdio::null())
		.await
		.expect("run probe");
	assert_eq!(
		fs::read_to_string(&out).expect("probe output"),
		"7 7 7 7",
		"the absolute spelling, then {relative} by name, through `exec` and through `env`"
	);
}

/// `exec` runs a Windows path in any mix of `\` and `/`, absolute or
/// relative. Each runs as `mixed-probe` (`exec -a`): the probe is a copy of
/// cmd.exe, which reads its switches from its whole command line, its own
/// name included, so a `/` in the name it is given makes it fail with "The
/// system cannot find the path specified." (exit 1) after it started.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn exec_runs_a_windows_path_in_any_mix_of_separators() {
	let dir = tempfile::tempdir().expect("probe directory");
	let nested = dir.path().join("sub").join("deep");
	fs::create_dir_all(&nested).expect("probe directories");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	let probe = nested.join("mixed-probe.exe");
	fs::copy(system.join("System32").join("cmd.exe"), &probe).expect("copy cmd.exe");
	let absolute = probe.to_str().expect("utf8 probe path").to_owned();
	let (base, file) = absolute.rsplit_once('\\').expect("a Windows probe path");
	let absolute_mixed = format!("{base}/{file}");
	let spellings = [
		absolute.as_str(),
		absolute_mixed.as_str(),
		"sub/deep/mixed-probe.exe",
		r"sub\deep\mixed-probe.exe",
		r"sub\deep/mixed-probe.exe",
		r".\sub/deep/mixed-probe.exe",
	];
	let out = dir.path().join("codes");
	let cases: Vec<String> = spellings
		.iter()
		.map(|spelling| format!("(exec -a mixed-probe {} /c exit 7); echo $?", quote_arg(spelling)))
		.collect();
	let command = format!(
		"{{ {}; }} > {}",
		cases.join("; "),
		quote_arg(out.to_str().expect("utf8 probe path"))
	);
	let mut session = session_with(std::env::vars().collect(), dir.path());
	session
		.run_test(command, &TestStdio::null())
		.await
		.expect("run probe");
	let codes = fs::read_to_string(&out).expect("probe output");
	assert_eq!(codes.lines().collect::<Vec<_>>(), ["7"; 6], "spellings {spellings:?}");
}
