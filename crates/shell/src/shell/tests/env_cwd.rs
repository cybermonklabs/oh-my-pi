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
		extras: None,
		output_decoding: None,
		term_grace: crate::host::TERM_GRACE,
	})
	.expect("start session");
	ShellSessionCore {
		session,
		slot,
		filesystem: Fs::native(),
		cwd,
		errexit: false,
		jobs: Vec::new(),
		reader_grace: super::super::CANCEL_READER_GRACE,
	}
}

/// The shell starts in, and a run's requested working directory moves it
/// to, the long form of a directory handed over in its 8.3 short spelling:
/// every component, ancestors as well as the leaf.
/// (A `cd` written in a command keeps the spelling it names, as bash's does;
/// the long form is pi's for the directories it hands the shell.)
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn working_dir_stores_long_form() {
	let Some((_root, long, short)) = short_alias_fixture("working_dir_stores_long_form") else {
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
	assert_eq!(working_dir, long, "cd {}", short.display());
}

/// Host TEMP/TMP paths must not export the short profile spelling after
/// entering the directory.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn inherited_short_temp_matches_pwd_after_cd() {
	let Some((short, expected, _guard)) =
		short_temp_fixture("inherited_short_temp_matches_pwd_after_cd")
	else {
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
	let Some((short, expected, _guard)) =
		short_temp_fixture("session_env_short_temp_matches_pwd_after_cd")
	else {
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
		extras:        None,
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
	let Some((_root, long, short)) =
		short_alias_fixture("short_spelled_cwd_matches_stored_long_form")
	else {
		return;
	};

	assert!(
		working_dir_matches(&path_bytes(&long), &short.to_string_lossy()),
		"short spelling {} should match stored {}",
		short.display(),
		long.display()
	);
}

/// The fixtures' long spelling ([`long_spelling`]) reads names as Windows
/// does: a component that is its directory's name in another case, beyond
/// ASCII too (`équipe` for `Équipe`), stays as written, and the 8.3 alias of
/// one becomes its long name.
#[cfg(windows)]
#[test]
fn long_spelling_reads_names_as_windows_does() {
	const NAME: &str = "Équipe-longue-name";
	let root = tempfile::tempdir().expect("tempdir");
	let dir = root.path().join(NAME);
	std::fs::create_dir(&dir).expect("create the directory");
	let base = long_spelling(root.path());
	let other_case = base.join("équipe-longue-name");
	assert_eq!(long_spelling(&other_case), other_case);
	let short = short_name_of(&dir);
	assert_eq!(long_spelling(&short), base.join(NAME), "{}", short.display());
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

/// On Windows an MSYS drive path (`/c/x`) names `C:\x` everywhere the shell
/// resolves a name, not only in pi's utilities: `test`, an input and an
/// output redirection, running a program, and `cd`, after which `$PWD` is
/// the drive spelling. Each of these used to reach `\c\x` on the current
/// drive and fail with "No such file or directory".
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn msys_drive_paths_reach_the_drive_for_every_consumer() {
	let msys = |path: &std::path::Path| {
		let text = path.to_str().expect("utf-8 path");
		let (drive, rest) = text.split_at(2);
		assert_eq!(drive.as_bytes()[1], b':', "a drive path: {text}");
		format!("/{}{}", drive[..1].to_ascii_lowercase(), rest.replace('\\', "/"))
	};
	let dir = tempfile::tempdir().expect("scratch");
	std::fs::write(dir.path().join("in.txt"), "line\n").expect("input file");
	let system_root = std::env::var_os("SystemRoot").expect("SystemRoot");
	// `where.exe`, not `cmd.exe`: cmd misreads its own command line when the
	// program path is spelled with `/` (`C:/…/cmd.exe` fails the same way).
	let program = std::path::Path::new(&system_root).join(r"System32\where.exe");
	let (dir_alias, program_alias) = (msys(dir.path()), msys(&program));
	let (result, output) = execute_captured(format!(
		"d='{dir_alias}'; [ -f \"$d/in.txt\" ] && echo test; read -r l < \"$d/in.txt\" && echo \
		 \"read $l\"; echo written > \"$d/out.txt\"; '{program_alias}' /q cmd.exe && echo exec; cd \
		 \"$d\" && echo \"$PWD\""
	))
	.await;
	assert_eq!(result.exit_code, Some(0), "{output}");
	let lines: Vec<&str> = output.lines().map(str::trim_end).collect();
	let pwd = dir.path().display().to_string();
	assert_eq!(lines, ["test", "read line", "exec", pwd.as_str()]);
	assert_eq!(
		std::fs::read_to_string(dir.path().join("out.txt")).expect("redirected output"),
		"written\n"
	);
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
		extras:        None,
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

/// On Windows an assignment to `PATHEXT`, its `unset`, and a `declare
/// PATHEXT` without a value empty the command hash table, as for `PATH`
/// (bash's `sv_path`; bash 5.2.37 empties it at `declare PATH`): a program
/// found and hashed with `PATHEXT` `.COM` is not found once it is `.BAT`,
/// is found again with `.COM`, and after `declare PATHEXT` and after
/// `unset PATHEXT` nothing is hashed. The probe is `hash-probe.com` (a copy
/// of `cmd.exe`): the engine resolves `name` to `name.exe` under any
/// `PATHEXT`, as Git for Windows' bash does (`omp_vfs::msys::with_exe`), so
/// a `.exe` probe would run after the table is emptied. The controls: an
/// `.exe` program runs with `PATHEXT` `.EXE`, before and after.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_pathext_change_empties_the_command_hash_table() {
	let dir = tempfile::tempdir().expect("probe directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	let cmd = system.join("System32").join("cmd.exe");
	fs::copy(&cmd, dir.path().join("hash-probe.com")).expect("copy cmd.exe to a .com");
	fs::copy(&cmd, dir.path().join("exe-probe.exe")).expect("copy cmd.exe to a .exe");
	let mut vars: HashMap<String, String> = std::env::vars()
		.filter(|(key, _)| !key.eq_ignore_ascii_case("PATH") && !key.eq_ignore_ascii_case("PATHEXT"))
		.collect();
	vars.insert("PATH".into(), dir.path().to_string_lossy().into_owned());
	vars.insert("PATHEXT".into(), ".EXE".into());
	let out = dir.path().join("codes");
	let command = format!(
		"exe-probe /c exit 7; a=$?; PATHEXT=.COM; hash-probe /c exit 7; b=$?; PATHEXT=.BAT; \
		 hash-probe /c exit 7; c=$?; PATHEXT=.COM; hash-probe /c exit 7; d=$?; declare PATHEXT; \
		 hash -t hash-probe > /dev/null 2>&1; e=$?; PATHEXT=.EXE; exe-probe /c exit 7; f=$?; unset \
		 PATHEXT; hash -t exe-probe > /dev/null 2>&1; printf '%s %s %s %s %s %s %s' \"$a\" \"$b\" \
		 \"$c\" \"$d\" \"$e\" \"$f\" \"$?\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path"))
	);
	let mut session = session_with(vars, dir.path());
	session
		.run_test(command, &TestStdio::null())
		.await
		.expect("run probe");
	assert_eq!(
		fs::read_to_string(&out).expect("probe output"),
		"7 7 127 7 1 7 1",
		"`.EXE` control, `.COM`, `.BAT`, `.COM` again, `hash -t` after `declare PATHEXT`, `.EXE` \
		 control again, then `hash -t` after `unset PATHEXT`"
	);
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
		run(format!("PATH={b}; hash -p {a}/hb-probe hb-probe; g() {{ local FOO=1; }}; g; hb-probe"))
			.await,
		"a",
		"control: a scope that binds no search variable keeps the hashed file"
	);
	assert_eq!(
		run(format!("PATH={b}; hb-probe; f() {{ local PATH={a}; hb-probe; }}; f; hb-probe")).await,
		"bab"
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

/// Paths resolve as Git for Windows' bash resolves them (#18937): a lookup of
/// `name` finds `name.exe` (JDK launchers check `[ -x "$JAVA_HOME/bin/java" ]`
/// with only `java.exe` present), while a write names the exact file; and
/// Git's `/usr/bin` is reachable, so `/usr/bin/env` runs.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn lookups_find_exe_files_and_git_root_paths() {
	let dir = tempfile::tempdir().expect("tempdir");
	std::fs::copy(r"C:\Windows\System32\whoami.exe", dir.path().join("tool.exe")).expect("tool.exe");
	let d = dir.path().to_string_lossy().replace('\\', "/");
	let (result, output) = execute_captured(format!(
		"test -x '{d}/tool' && echo exec; [ -f '{d}/tool' ] && echo file; '{d}/tool' >/dev/null && \
		 echo ran; echo w > '{d}/tool'; ls '{d}'"
	))
	.await;
	assert_eq!(result.exit_code, Some(0), "{output}");
	let lines: Vec<&str> = output.lines().map(str::trim_end).collect();
	assert_eq!(lines, ["exec", "file", "ran", "tool", "tool.exe"], "{output}");

	if omp_vfs::msys::git_roots().is_empty() {
		return;
	}
	let (result, output) =
		execute_captured("[ -x /usr/bin/env ] && /usr/bin/env echo via-env".into()).await;
	assert_eq!(result.exit_code, Some(0), "{output}");
	assert_eq!(output.trim_end(), "via-env");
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

/// pi's extras find a program as the shell's own search finds it, with the
/// session's `PATHEXT`, not the host process's. Each leg records its
/// status; a leg by name is the shell's own search (the control) for the
/// `env` leg after it. The probes are copies of cmd.exe, mostly `.com`
/// ones, because a missing name is found as `name.exe` whatever `PATHEXT`
/// says, as in Git for Windows' bash (`omp_vfs::msys::with_exe`). A probe
/// that is text runs nothing, so a leg that picks it fails.
///
/// With `.EXE` (the process's list has `.COM`) `pathext-probe.com` is not
/// found. `env` finds it with `.COM` given to it, for one command, or set in
/// the shell, and with the default list (which has `.COM`) when `env -u`,
/// `env -i` or an empty value takes `.EXE` away. With `.COM`: a path runs as
/// written (`./pathext-probe` is not spelled); a directory `pick` is passed
/// over for `pick.com`, not taken for `pick.exe` (text); a missing `order`
/// is `order.exe` before `order.com` (text); `twice.com` is not spelled
/// again as `twice.com.com`; `exe-probe` is `exe-probe.exe`.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn the_extras_search_with_the_session_pathext() {
	let dir = tempfile::tempdir().expect("probe directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	for probe in ["pathext-probe.com", "exe-probe.exe", "pick.com", "order.exe", "twice.com.com"] {
		fs::copy(system.join("System32").join("cmd.exe"), dir.path().join(probe))
			.expect("copy cmd.exe");
	}
	for text in ["pick.exe", "order.com"] {
		fs::write(dir.path().join(text), "not a program\r\n").expect("text probe");
	}
	fs::create_dir(dir.path().join("pick")).expect("directory probe");
	let out = dir.path().join("codes");
	let legs = [
		("pathext-probe /c exit 7", "127"),
		("env pathext-probe /c exit 7", "127"),
		("env PATHEXT=.COM pathext-probe /c exit 7", "7"),
		("PATHEXT=.COM env pathext-probe /c exit 7", "7"),
		("env -u PATHEXT pathext-probe /c exit 7", "7"),
		("env -i \"PATH=$PATH\" pathext-probe /c exit 7", "7"),
		("env PATHEXT= pathext-probe /c exit 7", "7"),
		("PATHEXT=.COM; hash -r; pathext-probe /c exit 7", "7"),
		("env pathext-probe /c exit 7", "7"),
		("./pathext-probe /c exit 7", "127"),
		("env ./pathext-probe /c exit 7", "127"),
		("pick /c exit 7", "7"),
		("env pick /c exit 7", "7"),
		("order /c exit 7", "7"),
		("env order /c exit 7", "7"),
		("twice.com /c exit 7", "127"),
		("env twice.com /c exit 7", "127"),
		("exe-probe /c exit 7", "7"),
		("env exe-probe /c exit 7", "7"),
	];
	let out_arg = quote_arg(out.to_str().expect("utf8 probe path"));
	let command = legs
		.iter()
		.map(|(leg, _)| format!("{leg}; printf '%s ' \"$?\" >> {out_arg}"))
		.collect::<Vec<_>>()
		.join("; ");
	let mut session = session_with(search_vars(dir.path(), ".EXE"), dir.path());
	session
		.run_test(command, &TestStdio::null())
		.await
		.expect("run probe");
	let codes = fs::read_to_string(&out).expect("probe output");
	let got: Vec<&str> = codes.split_whitespace().collect();
	let rows: Vec<String> = legs
		.iter()
		.zip(got.iter().copied().chain(std::iter::repeat("none")))
		.map(|((leg, want), got)| format!("{leg}: {got} (want {want})"))
		.collect();
	assert!(
		got.len() == legs.len() && legs.iter().zip(&got).all(|((_, want), got)| want == got),
		"{}",
		rows.join("\n")
	);
}

/// The git tool finds the git binary as the shell's own search does, with
/// the session's `PATHEXT` (the control, the tool off; `hash -r` empties the
/// table each search filled): `git.com` (a copy of cmd.exe) is not found
/// with `.EXE` and runs with `.COM`; then, with `PATH` at a directory that
/// holds `git.exe` and `PATHEXT` still `.COM`, the shell runs `git.exe` (a
/// missing name is found as `name.exe`, `omp_vfs::msys::with_exe`), and so
/// does the tool; then, in a directory with `git.exe` and a `git.com` that
/// is text, both take `git.exe`, the `.exe` lookup before the `PATHEXT`
/// spellings.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn the_git_tool_searches_with_the_session_pathext() {
	let dir = tempfile::tempdir().expect("probe directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	let exe_dir = dir.path().join("exe");
	let both_dir = dir.path().join("both");
	fs::create_dir(&exe_dir).expect("exe directory");
	fs::create_dir(&both_dir).expect("both directory");
	for git in [dir.path().join("git.com"), exe_dir.join("git.exe"), both_dir.join("git.exe")] {
		fs::copy(system.join("System32").join("cmd.exe"), git).expect("copy cmd.exe");
	}
	fs::write(both_dir.join("git.com"), "not a program\r\n").expect("text git.com");
	let out = dir.path().join("codes");
	let command = format!(
		"git /c exit 7; a=$?; PATHEXT=.COM; hash -r; git /c exit 7; b=$?; PATH={}; hash -r; git /c \
		 exit 7; c=$?; PATH={}; hash -r; git /c exit 7; printf '%s %s %s %s' \"$a\" \"$b\" \"$c\" \
		 \"$?\" > {}",
		quote_arg(exe_dir.to_str().expect("utf8 probe path")),
		quote_arg(both_dir.to_str().expect("utf8 probe path")),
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
			"127 7 7 7",
			"PI_GIT_GUARD={guard}: `git.com` with `.EXE`, then `.COM`, then `git.exe` with `.COM`, \
			 then `git.exe` beside a text `git.com`"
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

/// On Windows a drive-relative `PATH` entry (`C:bin`) is the shell's working
/// directory on that drive for every lookup: the shell's own search (the
/// control) and `env`'s. `command -v` and `type` of a drive-relative name
/// check the file at that drive, as running it does, with no `PATH` search
/// (`PATH` holds no such file).
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_windows_drive_relative_path_entry_is_at_the_shell_directory() {
	let dir = tempfile::tempdir().expect("probe directory");
	let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
	let cmd = system.join("System32").join("cmd.exe");
	fs::create_dir(dir.path().join("bin")).expect("probe PATH directory");
	fs::copy(&cmd, dir.path().join("bin").join("entry-probe.exe")).expect("copy cmd.exe");
	fs::copy(&cmd, dir.path().join("name-probe.exe")).expect("copy cmd.exe");
	let at = dir.path().to_str().expect("utf8 probe path");
	let drive = at.as_bytes()[0];
	assert!(
		drive.is_ascii_alphabetic() && at.as_bytes()[1] == b':',
		"the probe {at:?} is on no drive"
	);
	let entry = format!("{}:bin", char::from(drive));
	let name = format!("{}:name-probe.exe", char::from(drive));
	let out = dir.path().join("codes");
	let command = format!(
		"PATH={e}; entry-probe /c exit 7; a=$?; env entry-probe /c exit 7; b=$?; v=$(command -v \
		 {n}); c=$?; v=$(type {n}); d=$?; printf '%s %s %s %s' \"$a\" \"$b\" \"$c\" \"$d\" > {}",
		quote_arg(out.to_str().expect("utf8 probe path")),
		e = quote_arg(&entry),
		n = quote_arg(&name),
	);
	let mut session = session_with(std::env::vars().collect(), dir.path());
	session
		.run_test(command, &TestStdio::null())
		.await
		.expect("run probe");
	assert_eq!(
		fs::read_to_string(&out).expect("probe output"),
		"7 7 0 0",
		"with PATH={entry}: the shell's search, `env`'s, then `command -v` and `type` of {name}"
	);
}
