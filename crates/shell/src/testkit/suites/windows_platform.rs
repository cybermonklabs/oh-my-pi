//! The shell on a Windows engine (`EngineConfig::platform`), run on any
//! host: what `omp zsh` and the bash tool show a Windows user.

use std::{
	io,
	sync::{Arc, Mutex},
	task::{Context, Poll},
};

use bstr::BString;

use crate::{
	bash::{
		EngineConfig, ExitStatus, ExtProc, ModeId, Platform, Script, ShellInit, Signal, SpawnSpec,
	},
	testkit::{FakeHost, Fault, MemFs, Rig},
};

/// Run `src` as zsh on a Windows engine with `env`; stdout and stderr.
fn zsh_on_windows(env: &[(&str, &str)], src: &str) -> (String, String) {
	let init = ShellInit {
		mode: ModeId::Zsh,
		argv0: "zsh".into(),
		env: env
			.iter()
			.map(|(k, v)| (BString::from(*k), BString::from(*v)))
			.collect(),
		..ShellInit::default()
	};
	let cfg = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	let mut rig = Rig::with_config(FakeHost::new(), init, cfg);
	rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
	)
}

/// Windows paths hold `:` (`C:\…`): `$path` splits `PATH` on `;`, and an
/// assignment to `path` joins with `;`, the separator child programs read.
/// Split on `:`, `${path[1]}` was `C`.
#[test]
fn path_tie_uses_the_windows_separator() {
	let (out, err) = zsh_on_windows(
		&[("PATH", "C:\\Windows;C:\\Program Files\\Git\\cmd")],
		"print -rl -- ${#path} ${path[1]}; path+=('D:\\tools'); print -r -- $PATH",
	);
	assert_eq!(out, "2\nC:\\Windows\nC:\\Windows;C:\\Program Files\\Git\\cmd;D:\\tools\n");
	assert_eq!(err, "");
}

/// Without an imported `PATH`, zsh's default list uses the Windows
/// separator too, so the tie sees its four directories.
#[test]
fn default_path_splits_into_its_directories() {
	let (out, _) = zsh_on_windows(&[], "print -r -- ${#path} ${path[1]}");
	assert_eq!(out, "4 /bin\n");
}

/// zsh on Windows reports MSYS2's `OSTYPE` (plugins branch on
/// `[[ $OSTYPE == msys* ]]`), not `linux-gnu`.
#[test]
fn ostype_is_msys() {
	let (out, _) = zsh_on_windows(&[], "print -r -- $OSTYPE");
	assert_eq!(out, "msys\n");
}

/// `PWD` and `HOME` start in the `/` spelling `cd` keeps, so `~`, `%~`
/// and `:t` agree with them from the first prompt.
#[test]
fn pwd_and_home_start_with_slashes() {
	let init = ShellInit {
		mode: ModeId::Zsh,
		argv0: "zsh".into(),
		env: vec![(BString::from("HOME"), BString::from(r"C:\Users\b"))],
		cwd: BString::from(r"C:\Users\b\src"),
		..ShellInit::default()
	};
	let cfg = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	let mut rig = Rig::with_config(FakeHost::new(), init, cfg);
	rig.run(Script::command(b"print -r -- $PWD $HOME ${PWD:t} ${(D)PWD}".to_vec()), Fault::None);
	assert_eq!(
		String::from_utf8_lossy(&rig.host.stdout.bytes()),
		"C:/Users/b/src C:/Users/b src ~/src\n"
	);
}

/// Windows always exports `USERNAME`; reading it in zsh printed a lossy
/// emulation-mode-boundary warning ("bash variable … shadowed by the zsh
/// special") on every run.
#[test]
fn an_imported_username_is_no_lossy_crossing() {
	let (out, err) = zsh_on_windows(&[("USERNAME", "b")], "print -r -- ${+USERNAME}");
	assert_eq!(out, "1\n");
	assert_eq!(err, "");
}

/// Run `src` in `mode` on a `platform` engine; stdout.
fn run_on(mode: ModeId, platform: Platform, src: &str) -> String {
	let argv0 = if mode == ModeId::Zsh { "zsh" } else { "bash" };
	let init = ShellInit { mode, argv0: argv0.into(), ..ShellInit::default() };
	let cfg = EngineConfig { platform, ..EngineConfig::default() };
	let mut rig = Rig::with_config(FakeHost::new(), init, cfg);
	rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned()
}

/// An asynchronous command without job control ignores `INT` and `QUIT`,
/// on every platform, so the console's Ctrl-C passes it by on Windows.
/// zsh's lists the ignore and may trap it, and the shell's own traps stay
/// unset (the zsh output as zsh 5.9 prints it on Linux). bash's (bash 5.3
/// `setup_async_signals`) lists nothing and may trap it
/// (`process_signals`' `an_asynchronous_command_ignores_int_and_quit`
/// measures the rest against bash 5.3.20 and zsh 5.9).
#[test]
fn async_commands_ignore_interrupts() {
	let zsh =
		"( trap; trap 'print own' INT; trap ) & wait; print -r -- $(< <(trap)); trap; print done";
	let bash = "( trap; trap 'echo own' INT; trap -p INT ) & wait; trap -p INT; echo done";
	let zsh_out = "trap -- '' INT\ntrap -- '' QUIT\ntrap -- 'print own' INT\ntrap -- '' QUIT\ntrap \
	               -- '' INT trap -- '' QUIT\ndone\n";
	assert_eq!(run_on(ModeId::Zsh, Platform::Windows, zsh), zsh_out);
	assert_eq!(run_on(ModeId::Bash, Platform::Windows, bash), "trap -- 'echo own' SIGINT\ndone\n");
	assert_eq!(run_on(ModeId::Zsh, Platform::Linux, zsh), zsh_out);
	assert_eq!(run_on(ModeId::Bash, Platform::Linux, bash), "trap -- 'echo own' SIGINT\ndone\n");
}

/// Asynchronous commands forked from the same state share its ignores; one
/// forked after the shell changed that state starts from the change. zsh's
/// ignore is records (`trap -- '' INT`), on every platform: a function
/// defined between the two runs in the second as defined then. bash's is no
/// record (`Vproc::async_ignored`): the second lists the trap set between
/// them, and no ignore.
#[test]
fn async_commands_list_traps_set_between_them() {
	let zsh =
		"f() { print 1; }; ( trap; f ) & wait; f() { print 2; }; ( trap; f ) & wait; print done";
	let zsh_out = "trap -- '' INT\ntrap -- '' QUIT\n1\ntrap -- '' INT\ntrap -- '' QUIT\n2\ndone\n";
	for platform in [Platform::Windows, Platform::Linux] {
		assert_eq!(run_on(ModeId::Zsh, platform, zsh), zsh_out);
	}
	let bash = "( trap -p ) & wait; trap 'echo t' TERM; ( trap -p ) & wait; echo done";
	assert_eq!(run_on(ModeId::Bash, Platform::Windows, bash), "trap -- 'echo t' SIGTERM\ndone\n");
}

/// bash's asynchronous commands forked before and after the shell set a
/// trap both ignore `INT`, on a Windows engine as on Linux: a `kill -INT` of
/// itself does nothing in either.
/// [`async_commands_list_traps_set_between_them`] reads only what `trap -p`
/// lists, which is the same whether `INT` is ignored or not.
#[test]
fn async_commands_forked_before_and_after_a_trap_ignore_int() {
	let src = "( kill -INT $BASHPID; echo a1 ) & wait; trap 'echo t' TERM; ( kill -INT $BASHPID; \
	           echo a2 ) & wait; echo done";
	for platform in [Platform::Windows, Platform::Linux] {
		let windows = platform == Platform::Windows;
		assert_eq!(run_on(ModeId::Bash, platform, src), "a1\na2\ndone\n", "windows={windows}");
	}
}

/// bash's asynchronous command ignores `INT` on a Windows engine as on
/// Linux: a `kill -INT` of itself does nothing, and a program it starts
/// gets `INT` ignored (bash 5.3 `setup_async_signals`).
/// [`async_commands_ignore_interrupts`] reads only what `trap` lists, which
/// is the same whether `INT` is ignored or not.
#[test]
fn an_asynchronous_bash_command_ignores_int_on_every_platform() {
	use std::sync::{Arc, Mutex};

	use crate::bash::{Signal, SpawnSpec};

	let src = "( kill -INT $BASHPID; echo a1 ) & wait; echo done";
	for platform in [Platform::Windows, Platform::Linux] {
		let windows = platform == Platform::Windows;
		assert_eq!(run_on(ModeId::Bash, platform, src), "a1\ndone\n", "windows={windows}");
		let seen = Arc::new(Mutex::new(Vec::new()));
		let masks = Arc::clone(&seen);
		let host = FakeHost::new().with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
			masks.lock().unwrap().push(spec.sigmask_ign);
			Err(std::io::ErrorKind::NotFound.into())
		}));
		let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..ShellInit::default() };
		let cfg = EngineConfig { platform, ..EngineConfig::default() };
		let mut rig = Rig::with_config(host, init, cfg);
		rig.run(Script::command(b"( /x/p ) & wait".to_vec()), Fault::None);
		let masks = seen.lock().unwrap().clone();
		assert!(masks.len() == 1 && masks[0].contains(Signal::Int), "windows={windows}: {masks:?}");
	}
}

/// Windows `CreateProcessW` surfaces memory/pagefile exhaustion as raw OS
/// errors `ERROR_NOT_ENOUGH_MEMORY` (8), `ERROR_OUTOFMEMORY` (14) and
/// `ERROR_COMMITMENT_LIMIT` (1455), which Rust leaves uncategorized rather
/// than `ErrorKind::OutOfMemory`. `refused` must report `Diag::Refused`
/// directly without opening or slurping the executable into memory.
#[test]
fn windows_oom_spawn_errors_report_refused_without_reading_executable() {
	let mut pe = vec![b'M', b'Z', 0x90, 0x00];
	pe.resize(256 * 1024, 0xcc);
	for code in [8, 14, 1455] {
		let fs = crate::testkit::MemFs::new();
		fs.add_file("/bin/gh.exe", &pe, 0o755);
		let host = FakeHost::new()
			.with_fs(fs.clone())
			.with_spawner(Box::new(move |_| Err(std::io::Error::from_raw_os_error(code))));
		let init = ShellInit {
			mode: ModeId::Bash,
			argv0: "bash".into(),
			env: vec![
				(BString::from("PATH"), BString::from("/bin")),
				(BString::from("PATHEXT"), BString::from(".EXE")),
			],
			..ShellInit::default()
		};
		let cfg = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
		let mut rig = Rig::with_config(host, init, cfg);
		let status = rig.run(Script::command(b"gh".to_vec()), Fault::None);
		let stderr = String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned();
		assert_eq!(status, 126, "code={code} stderr={stderr}");
		assert!(
			stderr.starts_with("bash: line 1: /bin/gh.exe: ")
				&& !stderr.contains("cannot execute binary file")
				&& !stderr.contains("bad interpreter"),
			"code={code} stderr={stderr}"
		);
		assert_eq!(fs.opens(), 0, "code={code} must not open executable on OOM");
		assert_eq!(fs.bytes_read(), 0, "code={code} must not read executable on OOM");
	}
}

/// When `refused`, `ENOEXEC` (`193` on Windows) or `bash /path/to/bin`
/// inspects a file for `#!` or binary NUL bytes, it reads only a bounded
/// header prefix instead of slurping multi-megabyte binaries, while text
/// scripts larger than the header cap still execute in full.
#[test]
fn binary_and_shebang_inspection_bounds_header_reads_without_truncating_scripts() {
	let mut pe = vec![b'M', b'Z', 0x90, 0x00];
	pe.resize(256 * 1024, 0xcc);
	let mut long_script = b"# ".to_vec();
	long_script.extend(std::iter::repeat_n(b'x', 4096));
	long_script.extend_from_slice(b"\necho full-script-ran\n");

	let run_case = |mode: ModeId, code: i32, cmd: &[u8]| -> (i32, String, String, u64) {
		let fs = crate::testkit::MemFs::new();
		fs.add_file("/bin/gh.exe", &pe, 0o755);
		fs.add_file("/bin/long.sh", &long_script, 0o755);
		fs.reset_io_counts();
		let host = FakeHost::new()
			.with_fs(fs.clone())
			.with_spawner(Box::new(move |_| Err(std::io::Error::from_raw_os_error(code))));
		let argv0 = if mode == ModeId::Zsh { "zsh" } else { "bash" };
		let init = ShellInit {
			mode,
			argv0: argv0.into(),
			env: vec![
				(BString::from("PATH"), BString::from("/bin")),
				(BString::from("PATHEXT"), BString::from(".EXE")),
			],
			..ShellInit::default()
		};
		let cfg = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
		let mut rig = Rig::with_config(host, init, cfg);
		let status = rig.run(Script::command(cmd.to_vec()), Fault::None);
		(
			status,
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
			fs.bytes_read(),
		)
	};

	// 1. Bash `refused` on non-OOM error (e.g. ERROR_ACCESS_DENIED = 5) checks
	//    `#!` in <= 1 KiB.
	let (st, _, err, read) = run_case(ModeId::Bash, 5, b"gh");
	assert_eq!(st, 126, "{err}");
	assert!(read <= 1024, "expected bounded header read in bash refused, got {read} bytes");

	// 2. Zsh `zsh_refused` on `ERROR_BAD_EXE_FORMAT` (193) checks `#!` + binary
	//    in <= 2 KiB total.
	let (st, _, err, read) = run_case(ModeId::Zsh, 193, b"/bin/gh.exe");
	assert_eq!(st, 126, "{err}");
	assert!(err.contains("cannot execute binary file"), "{err}");
	assert!(read <= 2048, "expected bounded header read in zsh enoexec, got {read} bytes");

	// 3. Bash `ENOEXEC` (`ERROR_BAD_EXE_FORMAT` = 193) rejects binary in <= 1
	//    KiB.
	let (st, _, err, read) = run_case(ModeId::Bash, 193, b"/bin/gh.exe");
	assert_eq!(st, 126, "{err}");
	assert!(err.contains("cannot execute binary file"), "{err}");
	assert!(read <= 1024, "expected bounded header read in run_script_file, got {read} bytes");

	// 4. Nested `bash /bin/gh.exe` rejects binary in <= 1 KiB.
	let (st, _, err, read) = run_case(ModeId::Bash, 193, b"bash /bin/gh.exe");
	assert_eq!(st, 126, "{err}");
	assert!(err.contains("cannot execute binary file"), "{err}");
	assert!(read <= 1024, "expected bounded header read in nested script, got {read} bytes");

	// 5. Text script larger than the 1 KiB header cap still reads and executes
	//    completely.
	let (st, out, err, read) = run_case(ModeId::Bash, 193, b"/bin/long.sh");
	assert_eq!(st, 0, "{err}");
	assert_eq!(out, "full-script-ran\n");
	assert!(read >= long_script.len() as u64, "expected full script read, got {read}");

	// 6. A long script through an fd path (`/dev/fd/N`, `/dev/stdin`) cannot be
	//    read twice: the header probe must not consume its first bytes.
	for cmd in [&b"bash /dev/fd/3 3< /bin/long.sh"[..], b"/dev/fd/3 3< /bin/long.sh"] {
		let (st, out, err, _) = run_case(ModeId::Bash, 193, cmd);
		assert_eq!((st, out.as_str(), err.as_str()), (0, "full-script-ran\n", ""));
	}
}

/// An external that has exited 0 by the time it exists.
struct Ran;

impl ExtProc for Ran {
	fn pid(&self) -> u32 {
		79
	}

	fn poll_wait(&mut self, _cx: &mut Context<'_>) -> Poll<ExitStatus> {
		Poll::Ready(ExitStatus::Exited(0))
	}

	fn signal(&mut self, _sig: Signal) -> io::Result<()> {
		Ok(())
	}

	fn stop(&mut self) -> io::Result<()> {
		Ok(())
	}

	fn cont(&mut self) -> io::Result<()> {
		Ok(())
	}
}

/// Files a command search chooses among: `p` in `/aa`, `/bb` and `/cc`, a
/// script `scr` in `/aa` and `/bb` that prints which one it is, and `a.exe`
/// and `a.bat` in `/ww`. The names have two letters: on a Windows engine
/// a one-letter top directory is an MSYS drive (`/a/p` is `A:/p`).
fn search_fs() -> MemFs {
	let fs = MemFs::new();
	for d in ["aa", "bb", "cc"] {
		fs.add_file(&format!("/{d}/p"), format!("#!/bin/sh\necho {d}\n").as_bytes(), 0o755);
	}
	for d in ["aa", "bb"] {
		fs.add_file(&format!("/{d}/scr"), format!("print sourced-{d}\n").as_bytes(), 0o644);
	}
	fs.add_file("/ww/a.exe", b"MZ", 0o755);
	fs.add_file("/ww/a.bat", b"@echo bat\r\n", 0o755);
	fs
}

/// Run `src` as zsh on a `platform` engine over `fs`: its stdout, and the
/// file each external it started runs, in order.
fn zsh_search(fs: &MemFs, platform: Platform, src: &str) -> (String, Vec<String>) {
	let (_, out, _, ran) = zsh_full(fs, platform, src);
	(out, ran)
}

/// [`zsh_search`] with the exit status and stderr: the status, stdout,
/// stderr and the files the run started.
fn zsh_full(fs: &MemFs, platform: Platform, src: &str) -> (i32, String, String, Vec<String>) {
	let seen = Arc::new(Mutex::new(Vec::new()));
	let files = Arc::clone(&seen);
	let host =
		FakeHost::new()
			.with_fs(fs.clone())
			.with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
				files.lock().unwrap().push(spec.path.to_string());
				Ok(Box::new(Ran) as Box<dyn ExtProc>)
			}));
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..ShellInit::default() };
	let cfg = EngineConfig { platform, ..EngineConfig::default() };
	let mut rig = Rig::with_config(host, init, cfg);
	let st = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	let out = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
	let err = String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned();
	let ran = seen.lock().unwrap().clone();
	(st, out, err, ran)
}

/// The files a run started, as [`zsh_search`] lists them.
fn files(names: &[&str]) -> Vec<String> {
	names.iter().map(|&n| n.to_owned()).collect()
}

/// Run `src` as bash on a `platform` engine over `fs`: its stdout, its
/// stderr, and the file each external it started runs, in order, without
/// `.` steps; a file `fs` lacks does not start (`ENOENT`).
fn bash_search(fs: &MemFs, platform: Platform, src: &str) -> (String, String, Vec<String>) {
	bash_search_refusing(fs, platform, src, &[])
}

/// [`bash_search`] where the files `refused` do not start either
/// (`EACCES`: files of mode 644).
fn bash_search_refusing(
	fs: &MemFs,
	platform: Platform,
	src: &str,
	refused: &'static [&'static str],
) -> (String, String, Vec<String>) {
	let seen = Arc::new(Mutex::new(Vec::new()));
	let files = Arc::clone(&seen);
	let held = fs.clone();
	let host =
		FakeHost::new()
			.with_fs(fs.clone())
			.with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
				let path = spec.path.to_string().replace("/./", "/");
				if held.read(&path).is_none() {
					return Err(io::Error::from_raw_os_error(2));
				}
				if refused.contains(&path.as_str()) {
					return Err(io::Error::from_raw_os_error(13));
				}
				files.lock().unwrap().push(path);
				Ok(Box::new(Ran) as Box<dyn ExtProc>)
			}));
	let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..ShellInit::default() };
	let cfg = EngineConfig { platform, ..EngineConfig::default() };
	let mut rig = Rig::with_config(host, init, cfg);
	rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	let out = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
	let err = String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned();
	let ran = seen.lock().unwrap().clone();
	(out, err, ran)
}

/// [`search_fs`] with `p` also in `/ww/bb` and `/xx/bb`, for a relative
/// `$PATH` element `bb` read from `/ww` or `/xx` (`/cc` has none).
fn relative_fs() -> MemFs {
	let fs = search_fs();
	for d in ["ww", "xx"] {
		fs.add_file(&format!("/{d}/bb/p"), format!("#!/bin/sh\necho r{d}\n").as_bytes(), 0o755);
	}
	fs
}

/// A [`bash_search`] outcome.
fn outcome(out: &str, err: &str, ran: &[&str]) -> (String, String, Vec<String>) {
	(out.to_owned(), err.to_owned(), files(ran))
}

/// A command search reads the special `PATH`, past a zsh local that hides
/// it (`local -h PATH`, an ordinary parameter): zsh 5.9 runs `$A/p` for
/// `PATH=$A; f() { local -h PATH=$B; p; }; f; p` both times, and `f() {
/// local -h PATH=$B; hash p; }; f; hash` lists `p=$A/p`. The engine read
/// the hidden local, ran `$B/p` and kept `p=$B/p` hashed after the
/// return, so the caller ran a program its own `PATH` does not name. The
/// controls in the same shapes: a hidden `path` gives the same answers,
/// and a local `PATH` (the special itself) runs `$B/p` inside and empties
/// the table at the return.
#[test]
fn a_command_search_reads_past_a_hidden_zsh_local() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let hashed = |decl: &str| {
			zsh_search(&fs, platform, &format!("PATH=/aa; f() {{ local {decl}; hash p; }}; f; hash")).0
		};
		assert_eq!(hashed("PATH=/bb"), "", "control: local PATH on {platform:?}");
		assert_eq!(hashed("-h path=(/bb)"), "p=/aa/p\n", "hidden path on {platform:?}");
		assert_eq!(hashed("-h PATH=/bb"), "p=/aa/p\n", "hidden PATH on {platform:?}");
		let ran = |decl: &str| {
			zsh_search(&fs, platform, &format!("PATH=/aa; f() {{ local {decl}; p; }}; f; p")).1
		};
		assert_eq!(
			ran("PATH=/bb"),
			files(&["/bb/p", "/aa/p"]),
			"control: local PATH on {platform:?}"
		);
		assert_eq!(ran("-h path=(/bb)"), files(&["/aa/p", "/aa/p"]), "hidden path on {platform:?}");
		assert_eq!(ran("-h PATH=/bb"), files(&["/aa/p", "/aa/p"]), "hidden PATH on {platform:?}");
	}
}

/// Every command search reads past a zsh local that hides `PATH`, as zsh
/// 5.9 does (each answer measured there with `PATH=$A`, `local -h
/// PATH=$B` and the same files): `whence`, `type` and `command -v`, `=p`
/// and the `:c` modifier, `$commands`, `.` of a script on the path, the
/// `path` array, and `whence -a` over a two-directory `PATH`. The
/// engine's answers named `$B`. The control for each: a local `PATH`, the
/// special itself, which every search reads.
#[test]
#[expect(
	clippy::literal_string_with_formatting_args,
	reason = "`${x:c}` is zsh's `:c` modifier, not a format argument"
)]
fn every_command_search_reads_past_a_hidden_zsh_local() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let sep = if platform == Platform::Windows {
			';'
		} else {
			':'
		};
		for (site, hidden, local) in [
			("whence -p p", "/aa/p\n", "/bb/p\n"),
			("type p", "p is /aa/p\n", "p is /bb/p\n"),
			("command -v p", "/aa/p\n", "/bb/p\n"),
			("print -r -- =p", "/aa/p\n", "/bb/p\n"),
			("x=p; print -r -- ${x:c}", "/aa/p\n", "/bb/p\n"),
			("print -r -- ${commands[p]}", "/aa/p\n", "/bb/p\n"),
			(". scr", "sourced-aa\n", "sourced-bb\n"),
			("print -r -- $path", "/aa\n", "/bb\n"),
		] {
			let run = |decl: &str| {
				zsh_search(&fs, platform, &format!("PATH=/aa; f() {{ local {decl}; {site}; }}; f")).0
			};
			assert_eq!(run("PATH=/bb"), local, "control: {site} on {platform:?}");
			assert_eq!(run("-h PATH=/bb"), hidden, "{site} on {platform:?}");
		}
		let all = |decl: &str| {
			let src = format!("PATH='/aa{sep}/bb'; f() {{ local {decl}; whence -a p; }}; f");
			zsh_search(&fs, platform, &src).0
		};
		assert_eq!(all("PATH=/cc"), "/cc/p\n", "control: whence -a on {platform:?}");
		assert_eq!(all("-h PATH=/cc"), "/aa/p\n/bb/p\n", "whence -a on {platform:?}");
	}
}

/// zsh 5.9 reports a command-table entry as hashed only when `hash
/// NAME=PATH` made it (zsh `HASHED`): after `p` ran, after `hash p`, and
/// after `hash -r` emptied a pin and `p` ran, `type p` prints `p is
/// $A/p`, `whence -w p` prints `p: command`, and `where p` lists `$A/p`
/// once. The engine reported every entry as a pin (`p is hashed to
/// $A/p`, `p: hashed`, `$A/p` twice). The control: after `hash p=$B/p`
/// zsh prints `p is hashed to $B/p` (`whence -vm p` too) and `p: hashed`,
/// and `where p` lists `$B/p` before the search's `$A/p`.
#[test]
fn a_zsh_search_entry_reads_as_a_command_and_a_hash_pin_as_hashed() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}")).0;
		let asked = "type p; whence -w p; where p";
		let searched = "p is /aa/p\np: command\n/aa/p\n";
		assert_eq!(
			run(&format!("hash p=/bb/p; {asked}; whence -vm p")),
			"p is hashed to /bb/p\np: hashed\n/bb/p\n/aa/p\np is hashed to /bb/p\n",
			"control: a pin on {platform:?}"
		);
		assert_eq!(run(&format!("p; {asked}")), searched, "after a run on {platform:?}");
		assert_eq!(run(&format!("hash p; {asked}")), searched, "after hash p on {platform:?}");
		let src = format!("hash p=/bb/p; hash -r; p; {asked}");
		assert_eq!(run(&src), searched, "after hash -r on {platform:?}");
	}
}

/// zsh 5.9's `findcmd` reads the command table's entry first while its
/// file is still a command: `hash p=$B/p; whence -p p` prints `$B/p`. The
/// engine searched `PATH` and printed `$A/p`. The control: an entry whose
/// file is not there (`hash p=/nonexist/p`) gives way to the search,
/// `$A/p`, in zsh and in the engine.
#[test]
fn zsh_whence_p_reads_the_command_table_entry_first() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}")).0;
		let missing = run("hash p=/nonexist/p; whence -p p");
		assert_eq!(missing, "/aa/p\n", "control: a missing file on {platform:?}");
		assert_eq!(run("hash p=/bb/p; whence -p p"), "/bb/p\n", "a pin on {platform:?}");
	}
}

/// zsh 5.9's `whence -m` puts every command of `PATH` in the command table
/// first (`filltable`), so the patterns match them: `whence -m p` prints
/// `$A/p` (status 0), `-vm` `p is $A/p`, `-wm` `p: command`, `-am` over
/// `$A:$B` `$A/p` and `$B/p`, and `hash` afterwards lists every file of
/// `$A`. The engine matched only what was hashed already and printed
/// nothing (status 1). The controls: an entry already there stays
/// (`hash p=$C/p; whence -m p` prints `$C/p`), and a pattern that matches
/// nothing has status 1, in zsh and in the engine.
#[test]
fn zsh_whence_m_lists_the_commands_of_the_path() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let sep = if platform == Platform::Windows {
			';'
		} else {
			':'
		};
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}")).0;
		assert_eq!(run("hash p=/cc/p; whence -m p"), "/cc/p\n", "control: a pin on {platform:?}");
		let none = run("whence -m 'zz*'; print st=$?");
		assert_eq!(none, "st=1\n", "control: no match on {platform:?}");
		assert_eq!(
			run("whence -m p; whence -vm p; whence -wm p; print st=$?"),
			"/aa/p\np is /aa/p\np: command\nst=0\n",
			"whence -m on {platform:?}"
		);
		let all = run(&format!("PATH='/aa{sep}/bb'; whence -am p"));
		assert_eq!(all, "/aa/p\n/bb/p\n", "whence -am on {platform:?}");
		let filled = run("whence -m '[p]'; hash");
		assert_eq!(filled, "/aa/p\np=/aa/p\nscr=/aa/scr\n", "the table after on {platform:?}");
	}
}

/// zsh 5.9's `whence -m` lists the aliases, the reserved words, the
/// functions, the builtins and then the command table that match, each in
/// turn, the disabled ones left out: `hash p; p() { :; }; alias p=x;
/// whence -m p` prints `x`, `p` and `$A/p`, and `disable print; whence -m
/// 'pri*'` prints `printf` and `private` with status 0. With `-a` only
/// the path search reports the commands it matched: `hash p=$C/p; whence
/// -am p` prints `$A/p`. The engine printed one answer per name (`x`), a
/// status of 1 for the disabled `print`, and `$C/p` before `$A/p`. The
/// controls: a name in one table alone (`alias zq=x`, or a function `zq`)
/// prints that one answer with status 0, in zsh and in the engine.
#[test]
fn zsh_whence_m_lists_each_table_in_turn() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}")).0;
		let alias = run("alias zq=x; whence -m zq; print st=$?");
		assert_eq!(alias, "x\nst=0\n", "control: an alias alone on {platform:?}");
		let func = run("zq() { :; }; whence -m zq; print st=$?");
		assert_eq!(func, "zq\nst=0\n", "control: a function alone on {platform:?}");
		let tables = run("hash p; p() { :; }; alias p=x; whence -m p");
		assert_eq!(tables, "x\np\n/aa/p\n", "every table on {platform:?}");
		let disabled = run("disable print; whence -m 'pri*'; echo st=$?");
		assert_eq!(disabled, "printf\nprivate\nst=0\n", "a disabled builtin on {platform:?}");
		assert_eq!(run("hash p=/cc/p; whence -am p"), "/aa/p\n", "whence -am on {platform:?}");
	}
}

/// zsh 5.9's `whence -a` reports a name without a leading `/` that it
/// finds nowhere, and sets status 1, only while no earlier name was found:
/// `whence -a p nosuch` prints `$A/p` with status 0, and `whence -av p
/// nosuch` prints `p is $A/p` with status 0 (no `nosuch not found`). The
/// engine reported each name on its own and returned 1. An absolute name
/// is not searched along `PATH` and is reported whenever it is no command
/// (`whence -av p /nosuch` prints `/nosuch not found`, status 1). The
/// controls: `whence -av nosuch p` prints `nosuch not found` and `p is
/// $A/p` with status 1, and `whence -av p /nosuch` as above, in zsh and in
/// the engine.
#[test]
fn zsh_whence_a_reports_a_miss_only_before_a_find() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}")).0;
		let before = run("whence -av nosuch p; print st=$?");
		assert_eq!(before, "nosuch not found\np is /aa/p\nst=1\n", "control on {platform:?}");
		let absolute = run("whence -av p /nosuch; print st=$?");
		let want = "p is /aa/p\n/nosuch not found\nst=1\n";
		assert_eq!(absolute, want, "control: an absolute name on {platform:?}");
		let after = run("whence -a p nosuch; print st=$?");
		assert_eq!(after, "/aa/p\nst=0\n", "a miss after a find on {platform:?}");
		let verbose = run("whence -av p nosuch; print st=$?");
		assert_eq!(verbose, "p is /aa/p\nst=0\n", "-v after a find on {platform:?}");
	}
}

/// zsh 5.9's `whence` takes a file as a command only when it is an
/// executable regular file (`iscom`): its `findcmd` passes over a command
/// table entry that is a directory (`hash p=$B; whence -p p` prints
/// `$A/p`), a name with a slash that is a directory (`whence -p $B`) and a
/// file it may not run (`whence -p scr`, mode 644) are no command (status
/// 1), and `whence -ap` passes over a directory of the name in `PATH`.
/// The engine printed `$B`, `$B`, `$A/scr` and the directory, each with
/// status 0. The controls: an entry that is a command (`hash zz=$A/p`)
/// prints `$A/p`, and `whence -p p` prints `$A/p`, in zsh and in the
/// engine.
#[test]
fn zsh_whence_takes_only_an_executable_file_as_a_command() {
	let fs = search_fs();
	fs.add_file("/dd/bb/x", b"", 0o755);
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}")).0;
		assert_eq!(run("hash zz=/aa/p; whence -p zz"), "/aa/p\n", "control: a pin on {platform:?}");
		assert_eq!(run("whence -p p; print st=$?"), "/aa/p\nst=0\n", "control on {platform:?}");
		let dir = run("hash p=/bb; whence -p p; print st=$?");
		assert_eq!(dir, "/aa/p\nst=0\n", "an entry that is a directory on {platform:?}");
		let slash = run("whence -p /bb; print st=$?");
		assert_eq!(slash, "st=1\n", "a directory named with a slash on {platform:?}");
		let plain = run("whence -p scr; print st=$?");
		assert_eq!(plain, "st=1\n", "a file it may not run on {platform:?}");
		let all = run("PATH=/dd; whence -ap bb; print st=$?");
		assert_eq!(all, "st=1\n", "whence -ap over a directory on {platform:?}");
	}
}

/// zsh 5.9's `whence` leaves out a disabled precommand modifier and a
/// disabled alias: after `disable noglob`, `whence -wm noglob` prints
/// nothing (status 1) and `whence -w noglob` prints `noglob: none`; after
/// `alias zq=on; disable -a zq` (or `alias -g zq=on`), `whence -m zq` and
/// `whence zq` print nothing (status 1). The engine printed `noglob:
/// builtin` and `on`, with status 0. The controls: the enabled ones,
/// `noglob: builtin` and `on` with status 0, in zsh and in the engine.
#[test]
fn zsh_whence_leaves_out_disabled_prefixes_and_aliases() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}")).0;
		let on = run("whence -wm noglob; print st=$?");
		assert_eq!(on, "noglob: builtin\nst=0\n", "control: noglob on {platform:?}");
		let on = run("alias zq=on; whence -m zq; whence zq; print st=$?");
		assert_eq!(on, "on\non\nst=0\n", "control: an alias on {platform:?}");
		let off = run("disable noglob; whence -wm noglob; print st=$?");
		assert_eq!(off, "st=1\n", "whence -wm, noglob disabled on {platform:?}");
		let off = run("disable noglob; whence -w noglob; print st=$?");
		assert_eq!(off, "noglob: none\nst=1\n", "whence -w, noglob disabled on {platform:?}");
		for alias in ["alias", "alias -g"] {
			let off = run(&format!("{alias} zq=on; disable -a zq; whence -m zq; print st=$?"));
			assert_eq!(off, "st=1\n", "whence -m, `{alias}` disabled on {platform:?}");
			let off = run(&format!("{alias} zq=on; disable -a zq; whence zq; print st=$?"));
			assert_eq!(off, "st=1\n", "whence, `{alias}` disabled on {platform:?}");
		}
	}
}

/// zsh 5.9's builtin table holds a builtin autoload stub
/// (`zmodload -ab zsh/stat zq`) as a builtin, so `whence -wm zq` prints
/// `zq: builtin` and `disable zq` disables it (`whence -w zq` then prints
/// `zq: none`, and `disable` lists `zq`). The engine's `whence -wm` printed
/// nothing (status 1) and `disable zq` failed with `no such hash table
/// element: zq`. The control: `whence -w zq` prints `zq: builtin`, in zsh
/// and in the engine.
#[test]
fn zsh_whence_m_and_disable_see_a_builtin_autoload_stub() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| {
			let src = format!("PATH=/aa; zmodload -ab zsh/stat zq; {src} 2>&1");
			zsh_search(&fs, platform, &src).0
		};
		assert_eq!(
			run("whence -w zq; print st=$?"),
			"zq: builtin\nst=0\n",
			"control on {platform:?}"
		);
		let matched = run("whence -wm zq; print st=$?");
		assert_eq!(matched, "zq: builtin\nst=0\n", "whence -wm on {platform:?}");
		let off = run("disable zq; print st=$?; whence -w zq; print st=$?; disable");
		assert_eq!(off, "st=0\nzq: none\nst=1\nzq\n", "disable on {platform:?}");
		let off = run("disable -m 'z[q]'; print st=$?; whence -w zq; print st=$?");
		assert_eq!(off, "st=0\nzq: none\nst=1\n", "disable -m on {platform:?}");
	}
}

/// zsh 5.9's `hash` lists an entry a search made as its directory and the
/// name, each quoted (`printcmdnamnode`): after `hash '['`, `hash -L`
/// prints `hash '['=$A/'['`, and over a directory `/s p`, `hash` prints
/// `q='/s p'/q`. The engine quoted the path whole (`'$A/['`, `'/s p/q'`).
/// The control: a `hash NAME=PATH` pin is one path, quoted whole (`hash
/// '['='$A/['`), in zsh and in the engine.
#[test]
fn zsh_hash_quotes_a_searched_entry_by_directory_and_name() {
	let fs = search_fs();
	fs.add_file("/aa/[", b"", 0o755);
	fs.add_file("/s p/q", b"", 0o755);
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}")).0;
		let pin = run("hash '['=/aa/'['; hash -L");
		assert_eq!(pin, "hash '['='/aa/['\n", "control: a pin on {platform:?}");
		let searched = run("hash '['; hash -L; hash");
		assert_eq!(searched, "hash '['=/aa/'['\n'['=/aa/'['\n", "hash '[' on {platform:?}");
		let spaced = run("PATH='/s p'; hash q; hash");
		assert_eq!(spaced, "q='/s p'/q\n", "a directory with a space on {platform:?}");
	}
}

/// The builtins of zsh 5.9's `builtin.c` name a bad pattern `bad pattern :
/// TEXT`: `whence -m '('`, `hash -m '('` and `unset -m '('` each print it
/// and set status 1. The engine printed `bad pattern: TEXT`. The control:
/// `print -m` (its own message in zsh) prints `bad pattern: (`.
#[test]
fn zsh_builtin_c_names_a_bad_pattern_as_zsh_does() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, src).0;
		let out = run("print -m '(' x 2>&1; print st=$?");
		assert_eq!(out, "zsh:print:1: bad pattern: (\nst=1\n", "control on {platform:?}");
		for name in ["whence", "hash", "unset"] {
			let out = run(&format!("{name} -m '(' 2>&1; print st=$?"));
			assert_eq!(out, format!("zsh:{name}:1: bad pattern : (\nst=1\n"), "{platform:?}");
		}
	}
}

/// zsh 5.9 empties the command hash table when `private` refuses a name
/// that chooses the file a bare command runs (`can't change scope of
/// existing param`): after `hash p=$B/p`, `f() { private PATH=$C; }; f; p`
/// runs `$A/p`, and so does `private path`, the array tied to `PATH`. Over
/// a local `path` of the function (`local path=($C); hash p=$B/p; private
/// path`) zsh runs `$C/p` inside and `$A/p` after the return. The engine
/// kept the pin for `path` and for the local. The control: a `private` of
/// another name keeps it. One assertion holds every row, so the control is
/// read even where another row fails.
#[test]
fn a_refused_private_path_empties_the_hash_table() {
	for platform in [Platform::Linux, Platform::Windows] {
		let decl = |d: &str| {
			format!(
				"zmodload zsh/param/private; PATH=/a; hash p=/b/p; f() {{ private {d}; }}; f; hash"
			)
		};
		let local = "zmodload zsh/param/private; PATH=/a; f() { local path=(/c); hash p=/b/p; \
		             private path; hash; }; f";
		let seen: Vec<String> = [decl("FOO=1"), decl("PATH=/c"), decl("path"), local.to_owned()]
			.iter()
			.map(|src| run_on(ModeId::Zsh, platform, src))
			.collect();
		assert_eq!(
			seen,
			vec!["p=/b/p\n", "", "", ""],
			"control `private FOO`, then `private PATH`, `private path`, and `private path` over a \
			 local, on {platform:?}"
		);
	}
}

/// bash 5.2.37 empties the command hash table at `local PATH` and
/// `declare PATH` without a value (`stupidly_hack_special_variables` runs
/// for every name `declare` handles): after `hash -p $B/p p`, `f() { local
/// PATH; p; }` finds no `p`, and `declare -x PATH` drops the pin too. The
/// engine ran the pin. The controls: `export PATH` and `readonly PATH`,
/// which bash 5.2.37 lets keep the pin, and a local of another name.
#[test]
fn a_bash_declaration_of_path_without_a_value_empties_the_hash_table() {
	for platform in [Platform::Linux, Platform::Windows] {
		let decl =
			|d: &str| format!("PATH=/a; hash -p /b/p p; f() {{ {d}; hash -t p; echo \"[$?]\"; }}; f");
		let seen: Vec<String> = [
			"export PATH",
			"readonly PATH",
			"local FOO",
			"local PATH",
			"declare PATH",
			"declare -x PATH",
		]
		.iter()
		.map(|d| run_on(ModeId::Bash, platform, &decl(d)))
		.collect();
		assert_eq!(
			seen,
			vec!["/b/p\n[0]\n", "/b/p\n[0]\n", "/b/p\n[0]\n", "[1]\n", "[1]\n", "[1]\n"],
			"controls `export PATH`, `readonly PATH` and `local FOO`, then `local PATH`, `declare \
			 PATH` and `declare -x PATH`, on {platform:?}"
		);
	}
}

/// On a Windows engine an assignment to `PATHEXT` empties the command hash
/// table, as one to `PATH` does (bash's `sv_path`, zsh's `arrfixenv`): a
/// name hashed while `PATHEXT` was one list may name no file under the
/// next. bash empties it for a new variable and for one it already has
/// (edited in place), and for `unset PATHEXT`; an assignment to an existing
/// `PATH` empties it on every platform. The controls: an unrelated
/// assignment keeps the entry, and on a Linux engine `PATHEXT` is an
/// ordinary name.
#[test]
fn a_pathext_change_empties_the_hash_table_on_windows() {
	let bash = "hash -p /x/a.exe a; FOO=1; hash -t a; echo \"[$?]\"; PATHEXT=.COM; hash -t a; echo \
	            \"[$?]\"; hash -p /x/a.exe a; PATHEXT=.EXE; hash -t a; echo \"[$?]\"; hash -p \
	            /x/a.exe a; unset PATHEXT; hash -t a; echo \"[$?]\"; PATH=/p; hash -p /x/a.exe a; \
	            PATH=/q; hash -t a; echo \"[$?]\"";
	let zsh = "hash a=/x/a.exe; FOO=1; hash; print '[1]'; PATHEXT=.COM; hash; print '[2]'; hash \
	           a=/x/a.exe; PATHEXT=.EXE; hash; print '[3]'";
	// Each run's whole output: a listing or `hash -t` line belongs to the
	// mark that follows it, so a listing after the wrong change cannot
	// satisfy another one's assertion.
	for (platform, bash_out, zsh_out) in [
		(Platform::Windows, "/x/a.exe\n[0]\n[1]\n[1]\n[1]\n[1]\n", "a=/x/a.exe\n[1]\n[2]\n[3]\n"),
		(
			Platform::Linux,
			"/x/a.exe\n[0]\n/x/a.exe\n[0]\n/x/a.exe\n[0]\n/x/a.exe\n[0]\n[1]\n",
			"a=/x/a.exe\n[1]\na=/x/a.exe\n[2]\na=/x/a.exe\n[3]\n",
		),
	] {
		assert_eq!(run_on(ModeId::Bash, platform, bash), bash_out, "bash on {platform:?}");
		assert_eq!(run_on(ModeId::Zsh, platform, zsh), zsh_out, "zsh on {platform:?}");
	}
}

/// A scope that restores `PATH` empties the command hash table, as an
/// assignment to `PATH` does (bash's `sv_path`, zsh's `arrfixenv`): a name
/// hashed while a function's own `PATH` was in force may name a file the
/// caller never reaches. Measured on bash 5.2.37 and zsh 5.9 with two
/// directories holding the same name: `PATH=$B; p; f() { local PATH=$A;
/// p; }; f; p` prints `b a b`, and a `hash -r` after the return changes
/// nothing. zsh ties `path` to `PATH`, so a local `path` empties it too;
/// in bash `path` is an ordinary name. A zsh local that hides the
/// special (`local -h path`, `local -h PATH`) is an ordinary parameter
/// and changes no search, so the entry stays, whether it was made before
/// the call or inside it: zsh 5.9 runs the pinned file in both. On a
/// Windows engine a local `PATHEXT` empties the table as well. The
/// controls: a local of another name keeps the entry, a zsh `local -h
/// path` keeps it (no search reads that array, so the base branch keeps
/// it too), and on a Linux engine `PATHEXT` and `path` are ordinary
/// names.
#[test]
fn a_scope_that_restores_path_empties_the_hash_table() {
	let bash = |decl: &str| {
		format!(
			"hash -p /x/a.exe a; f() {{ local {decl}; hash -p /x/b.exe a; }}; f; hash -t a; echo \
			 \"[$?]\""
		)
	};
	let zsh =
		|decl: &str| format!("hash a=/x/a.exe; f() {{ local {decl}; hash a=/x/b.exe; }}; f; hash");
	// Each run: whether `hash -t` failed (bash), and how often the entry
	// made inside the function is listed after the return.
	let bash_seen = |out: String| (out.contains("[1]"), out.matches("/x/b.exe").count());
	let zsh_seen = |out: String| out.matches("/x/b.exe").count();
	for platform in [Platform::Linux, Platform::Windows] {
		let windows = platform == Platform::Windows;
		let kept = usize::from(!windows);
		assert_eq!(
			bash_seen(run_on(ModeId::Bash, platform, &bash("FOO=1"))),
			(false, 1),
			"control: bash local FOO on {platform:?}"
		);
		assert_eq!(
			bash_seen(run_on(ModeId::Bash, platform, &bash("path=/q"))),
			(false, 1),
			"control: bash local path on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("FOO=1"))),
			1,
			"control: zsh local FOO on {platform:?}"
		);
		for decl in ["-h path", "-h path=(/q)"] {
			assert_eq!(
				zsh_seen(run_on(ModeId::Zsh, platform, &zsh(decl))),
				1,
				"control: zsh local {decl} on {platform:?}"
			);
		}
		assert_eq!(
			bash_seen(run_on(ModeId::Bash, platform, &bash("PATH=/q"))),
			(true, 0),
			"bash local PATH on {platform:?}"
		);
		assert_eq!(
			bash_seen(run_on(ModeId::Bash, platform, &bash("PATHEXT=.COM"))),
			(windows, kept),
			"bash local PATHEXT on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("PATH=/q"))),
			0,
			"zsh local PATH on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("path=(/q)"))),
			0,
			"zsh local path on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("PATHEXT=.COM"))),
			kept,
			"zsh local PATHEXT on {platform:?}"
		);
		for decl in ["-h PATH", "-h PATH=/q"] {
			assert_eq!(
				zsh_seen(run_on(ModeId::Zsh, platform, &zsh(decl))),
				1,
				"zsh local {decl} on {platform:?}"
			);
		}
	}
}

/// `unset PATH` empties the command hash table in both dialects, as an
/// assignment does: bash 5.2.37 and zsh 5.9 both answer 127 for a name
/// `hash` pinned before the unset. zsh unsets `path` with `PATH`, so
/// either name empties it; on a Windows engine `unset PATHEXT` does too.
/// The dialects part for a name that holds no value: bash empties the
/// table for `unset PATH` whether or not `PATH` was set
/// (`stupidly_hack_special_variables`, measured on bash 5.2.37), and
/// zsh 5.9 keeps it. The controls: an unrelated name keeps the entry, and
/// on a Linux engine `PATHEXT` is an ordinary name.
#[test]
fn unsetting_a_search_variable_empties_the_hash_table() {
	let bash = |setup: &str, name: &str| {
		format!("{setup}; hash -p /x/a.exe a; unset {name}; hash -t a; echo \"[$?]\"")
	};
	let zsh = |setup: &str, name: &str| format!("{setup}; hash a=/x/a.exe; unset {name}; hash");
	let bash_seen = |out: String| (out.contains("[1]"), out.matches("/x/a.exe").count());
	let zsh_seen = |out: String| out.matches("/x/a.exe").count();
	for platform in [Platform::Linux, Platform::Windows] {
		let windows = platform == Platform::Windows;
		let kept = usize::from(!windows);
		assert_eq!(
			bash_seen(run_on(ModeId::Bash, platform, &bash("FOO=1", "FOO"))),
			(false, 1),
			"control: bash unset FOO on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("FOO=1", "FOO"))),
			1,
			"control: zsh unset FOO on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("unset PATH", "PATH"))),
			1,
			"zsh unset an already unset PATH on {platform:?}"
		);
		assert_eq!(
			bash_seen(run_on(ModeId::Bash, platform, &bash("PATH=/p", "PATH"))),
			(true, 0),
			"bash unset PATH on {platform:?}"
		);
		assert_eq!(
			bash_seen(run_on(ModeId::Bash, platform, &bash("unset PATH", "PATH"))),
			(true, 0),
			"bash unset an already unset PATH on {platform:?}"
		);
		assert_eq!(
			bash_seen(run_on(ModeId::Bash, platform, &bash("PATHEXT=.COM", "PATHEXT"))),
			(windows, kept),
			"bash unset PATHEXT on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("PATH=/p", "PATH"))),
			0,
			"zsh unset PATH on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("path=(/p)", "path"))),
			0,
			"zsh unset path on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("PATHEXT=.COM", "PATHEXT"))),
			kept,
			"zsh unset PATHEXT on {platform:?}"
		);
	}
}

/// zsh 5.9 keeps a `hash` pin when a declaration changes only the
/// attributes of `PATH`: `export PATH`, `typeset -x`, `+x`, `-h` or `-hx
/// PATH`, `readonly PATH` and a function's `typeset -gh PATH` set no value,
/// so zsh's setter (`arrfixenv`) does not run, and `p` still runs the
/// pinned `$B/p`. A `typeset -x` or `-r path` over an already unique
/// `path` keeps it too: zsh runs the setter for the `-U` the command
/// itself gives, not for the flag the parameter already holds. The engine
/// emptied the table at each and ran `$A/p`. On a Windows engine `typeset
/// -x PATHEXT` over a unique `PATHEXT` keeps it the same way (zsh has no
/// `PATHEXT`; the rule is the one zsh 5.9 applies to `PATH`). The
/// controls: `typeset -g PATH` keeps the pin; `export PATH=$A` sets a
/// value, and `typeset -U path` (a repeated one too) sets the unique words
/// through the setter, so those empty the table, as `typeset -U PATHEXT`
/// does on a Windows engine.
#[test]
fn an_attribute_only_change_of_path_keeps_a_zsh_hash_pin() {
	for platform in [Platform::Linux, Platform::Windows] {
		let pathext = usize::from(platform != Platform::Windows);
		let pins = |decl: &str| {
			let src = format!("PATH=/a; hash p=/b/p; {decl}; hash");
			run_on(ModeId::Zsh, platform, &src)
				.matches("p=/b/p")
				.count()
		};
		for (decl, kept) in [
			("typeset -g PATH", 1),
			("export PATH=/a", 0),
			("typeset -U path", 0),
			("typeset -U path; hash p=/b/p; typeset -U path", 0),
			("PATHEXT=.EXE; hash p=/b/p; typeset -U PATHEXT", pathext),
		] {
			assert_eq!(pins(decl), kept, "control: zsh {decl} on {platform:?}");
		}
		for decl in [
			"export PATH",
			"typeset -x PATH",
			"typeset +x PATH",
			"typeset -h PATH",
			"typeset -hx PATH",
			"readonly PATH",
			"f() { typeset -gh PATH; }; f",
			"typeset -U path; hash p=/b/p; typeset -x path",
			"typeset -U path; hash p=/b/p; typeset -r path",
			"typeset -U PATH; hash p=/b/p; typeset -x PATH",
			"PATHEXT=.EXE; typeset -U PATHEXT; hash p=/b/p; typeset -x PATHEXT",
		] {
			assert_eq!(pins(decl), 1, "zsh {decl} on {platform:?}");
		}
	}
}

/// zsh 5.9 empties the command hash table at `local PATH` and `local path`
/// without a value: the new special starts empty through its setter, so
/// `hash` inside the function lists no pin and `p` finds nothing. It does
/// so after a global `unset PATH` or `unset path` too, where `local PATH`
/// and `typeset PATH` in a function make a new special over the unset one.
/// On a Windows engine a new local `PATHEXT` empties it too. A global
/// `PATH` that `typeset -h` hid stays hidden through `unset PATH` or `unset
/// path` (and a later assignment), so there `local PATH` and `typeset
/// PATH` make a plain parameter and keep the pin, and `local +h PATH` is
/// the special; `local +h PATH` over the set hidden `PATH` is too, and
/// `local path` is a new special either way. The engine kept the pin until
/// the function returned. The controls: `local FOO`, `typeset -g PATH` and
/// `local -h PATH` (a plain parameter that hides the special) keep the
/// pin, with `PATH` set and after `unset PATH`, as do `local PATH` at the
/// top level after `unset PATH` (no new level), `local PATH` or `typeset
/// PATH` after the unset of a hidden `PATH`, and `local +h PATH` over a
/// caller's `local -h PATH` (an ordinary parameter), as in zsh 5.9, and
/// on a Linux engine `PATHEXT` is an ordinary name. One assertion holds
/// every case, so the controls are read even where another case fails.
#[test]
fn a_new_zsh_local_path_empties_the_hash_table() {
	let in_f =
		|unset: &str, decl: &str| format!("PATH=/a; {unset}hash p=/b/p; f() {{ {decl}; hash; }}; f");
	for platform in [Platform::Linux, Platform::Windows] {
		let pathext = if platform == Platform::Windows {
			""
		} else {
			"p=/b/p\n"
		};
		let pin = "p=/b/p\n";
		let cases = [
			(in_f("", "local FOO"), pin),
			(in_f("", "typeset -g PATH"), pin),
			(in_f("", "local -h PATH"), pin),
			(in_f("unset PATH; ", "local FOO"), pin),
			(in_f("unset path; ", "local FOO"), pin),
			(in_f("unset PATH; ", "local -h PATH"), pin),
			(in_f("unset PATH; ", "typeset -g PATH"), pin),
			("PATH=/a; unset PATH; hash p=/b/p; local PATH; hash".to_owned(), pin),
			(in_f("typeset -h PATH; unset PATH; ", "local PATH"), pin),
			(in_f("typeset -h PATH=/q; unset PATH; ", "local PATH"), pin),
			(in_f("typeset -h PATH; unset path; ", "local PATH"), pin),
			(in_f("typeset -h PATH; unset PATH; PATH=/c; ", "local PATH"), pin),
			(in_f("typeset -h PATH; unset PATH; (( PATH = 3 )); ", "local PATH"), pin),
			(in_f("typeset -h PATH; unset PATH; export PATH=/c; ", "local PATH"), pin),
			(in_f("typeset -h PATH; g() { unset PATH; }; g; ", "local PATH"), pin),
			(in_f("typeset -h PATH; unset PATH; ", "typeset PATH"), pin),
			(
				"PATH=/a; hash p=/b/p; g() { local +h PATH; hash; }; f() { local -h PATH; g; }; f"
					.to_owned(),
				pin,
			),
			(in_f("", "local PATH"), ""),
			(in_f("", "local path"), ""),
			(in_f("", "local PATHEXT"), pathext),
			(in_f("unset PATH; ", "local PATH"), ""),
			(in_f("unset path; ", "local PATH"), ""),
			(in_f("unset PATH; ", "typeset PATH"), ""),
			(in_f("unset PATH; ", "local path"), ""),
			(in_f("typeset -h PATH; unset PATH; ", "local +h PATH"), ""),
			(in_f("typeset -h PATH; ", "local +h PATH"), ""),
			(in_f("typeset -h PATH; unset PATH; ", "local path"), ""),
		];
		let seen: Vec<(&str, String)> = cases
			.iter()
			.map(|(src, _)| (src.as_str(), run_on(ModeId::Zsh, platform, src)))
			.collect();
		let want: Vec<(&str, String)> = cases
			.iter()
			.map(|(src, out)| (src.as_str(), (*out).to_owned()))
			.collect();
		assert_eq!(
			seen, want,
			"controls `local FOO`, `typeset -g PATH`, `local -h PATH`, a top-level `local PATH` and \
			 `local PATH` after the unset of a hidden `PATH`, then `local PATH`, `local path`, \
			 `local PATHEXT` and `local +h PATH`, with `PATH` set and after an unset, on {platform:?}"
		);
	}
}

/// zsh 5.9 assigns a temporary `PATH` through its setter, which empties
/// the command hash table, only for a builtin or a function, and only once
/// the command's redirections succeed; the end of a builtin's temporary
/// scope does not empty it again. So `PATH=$C hash p=$B/p; p` runs the new
/// pin, and `PATH=$C p` of an external, a `PATH=$C : < missing` whose
/// redirection fails and `PATH=$C command :` (an external to zsh) keep the
/// caller's pin. The engine emptied the table at every temporary `PATH`
/// and again at the end of each. bash 5.2.37 empties it for every
/// temporary `PATH`, at its end too. The controls: `PATH=$C :` and
/// `PATH=$C g` of a function empty it, and so does the end of a function
/// that made a pin; on a Windows engine `PATHEXT=.COM :` does too, and on a
/// Linux engine `PATHEXT` is an ordinary name.
#[test]
fn a_temporary_zsh_path_empties_the_hash_table_for_a_builtin_or_function_only() {
	for platform in [Platform::Linux, Platform::Windows] {
		let pathext = if platform == Platform::Windows {
			""
		} else {
			"p=/b/p\n"
		};
		let zsh = [
			"PATH=/a; hash p=/b/p; PATH=/c :; hash",
			"PATH=/a; hash p=/b/p; g() { :; }; PATH=/c g; hash",
			"PATH=/a; g() { hash p=/b/p; }; PATH=/c g; hash",
			"PATH=/a; hash p=/b/p; PATHEXT=.COM :; hash",
			"PATH=/a; PATH=/c hash p=/b/p; hash",
			"PATH=/a; hash p=/b/p; PATH=/c p; hash",
			"PATH=/a; hash p=/b/p; PATH=/c : < /nonexistent/x; hash",
			"PATH=/a; hash p=/b/p; PATH=/c command :; hash",
		];
		let bash = [
			"PATH=/a; hash -p /b/p p; PATH=/c p; hash -t p; echo \"[$?]\"",
			"PATH=/a; PATH=/c hash -p /b/p p; hash -t p; echo \"[$?]\"",
		];
		let seen: Vec<String> = zsh
			.iter()
			.map(|src| run_on(ModeId::Zsh, platform, src))
			.chain(bash.iter().map(|src| run_on(ModeId::Bash, platform, src)))
			.collect();
		assert_eq!(
			seen,
			vec![
				"", "", "", pathext, "p=/b/p\n", "p=/b/p\n", "p=/b/p\n", "p=/b/p\n", "[1]\n", "[1]\n"
			],
			"zsh controls `PATH=/c :`, `PATH=/c g`, a pin made in `g` and `PATHEXT=.COM :`, then \
			 `PATH=/c hash`, an external, a failed redirection and `command :`; then bash for an \
			 external and `hash`, on {platform:?}"
		);
	}
}

/// zsh 5.9 empties the command hash table at `unset path` only when `PATH`
/// holds a value: after `unset path` or `unset PATH`, a pin made with `hash
/// p=$B/p` survives a second `unset path` (or `unset PATH`), and `p` runs
/// it. The engine emptied the table at every `unset path`. The control:
/// `unset path` of a set `PATH` empties it.
#[test]
fn a_second_zsh_unset_of_path_keeps_the_hash_pin() {
	for platform in [Platform::Linux, Platform::Windows] {
		let seen: Vec<String> = [
			"PATH=/a; hash p=/b/p; unset path; hash",
			"PATH=/a; unset path; hash p=/b/p; unset PATH; hash",
			"PATH=/a; unset path; hash p=/b/p; unset path; hash",
			"PATH=/a; unset PATH; hash p=/b/p; unset path; hash",
		]
		.iter()
		.map(|src| run_on(ModeId::Zsh, platform, src))
		.collect();
		assert_eq!(
			seen,
			vec!["", "p=/b/p\n", "p=/b/p\n", "p=/b/p\n"],
			"control `unset path` of a set `PATH`, then a second unset by each name, on {platform:?}"
		);
	}
}

/// bash 5.2.37 runs its hook for the word `declare` or `local` is given,
/// not for the variable a name reference leads to: after `declare -n
/// ref=PATH` and `hash -p $B/p p`, `declare ref`, `declare -x ref` and a
/// function's `local ref` keep the pin. The engine emptied the table. The
/// control: `declare PATH` empties it.
#[test]
fn a_bash_declaration_through_a_reference_to_path_keeps_the_hash_pin() {
	for platform in [Platform::Linux, Platform::Windows] {
		let seen: Vec<String> = [
			"declare PATH; hash -t p; echo \"[$?]\"",
			"declare ref; hash -t p; echo \"[$?]\"",
			"declare -x ref; hash -t p; echo \"[$?]\"",
			"f() { local ref; hash -t p; echo \"[$?]\"; }; f",
		]
		.iter()
		.map(|rest| {
			let src = format!("PATH=/a; declare -n ref=PATH; hash -p /b/p p; {rest}");
			run_on(ModeId::Bash, platform, &src)
		})
		.collect();
		assert_eq!(
			seen,
			vec!["[1]\n", "/b/p\n[0]\n", "/b/p\n[0]\n", "/b/p\n[0]\n"],
			"control `declare PATH`, then `declare ref`, `declare -x ref` and `local ref`, on \
			 {platform:?}"
		);
	}
}

/// bash 5.2.37 runs its hook at `unset PATH` of a name that holds no
/// value, unless the `unset` removes a function of that name instead:
/// after `PATH() { :; }`, `unset PATH` keeps a `hash -p` pin and `unset -v
/// PATH` drops it. `unset 'PATH[0]'` unsets a scalar `PATH` and drops the
/// pin, while `unset 'PATH[1]'` is an error that keeps it. The engine
/// emptied the table before it removed the function, and kept the pin at
/// `PATH[0]`. The controls: `unset PATH` with no function and `unset -v
/// PATH` drop the pin, and `unset -f PATH` and `unset 'PATH[1]'` keep it.
#[test]
fn a_bash_unset_empties_the_hash_table_only_when_it_unsets_path() {
	for platform in [Platform::Linux, Platform::Windows] {
		let seen: Vec<String> = [
			"unset PATH; hash -p /b/p p; unset PATH",
			"unset PATH; PATH() { :; }; hash -p /b/p p; unset -v PATH",
			"PATH=/a; PATH() { :; }; hash -p /b/p p; unset -f PATH",
			"PATH=/a; hash -p /b/p p; unset 'PATH[1]'",
			"unset PATH; PATH() { :; }; hash -p /b/p p; unset PATH",
			"PATH=/a; hash -p /b/p p; unset 'PATH[0]'",
		]
		.iter()
		.map(|src| run_on(ModeId::Bash, platform, &format!("{src}; hash -t p; echo \"[$?]\"")))
		.collect();
		assert_eq!(
			seen,
			vec!["[1]\n", "[1]\n", "/b/p\n[0]\n", "/b/p\n[0]\n", "/b/p\n[0]\n", "[1]\n"],
			"controls `unset PATH`, `unset -v PATH`, `unset -f PATH` and `unset 'PATH[1]'`, then \
			 `unset PATH` that removes the function and `unset 'PATH[0]'`, on {platform:?}"
		);
	}
}

/// zsh's `path` is the special `PATH`'s array, under a local that hides
/// `PATH` too: zsh 5.9 reads `${path[1]}` there as the caller's `$A`, and
/// `path=($C)` and `unset path` change the caller's `PATH`, which keeps
/// the change after the return (`$C`; unset, so `p` is not found). The
/// engine read and changed the hidden local, and the change was gone at
/// the return. `typeset -gU path` there marks the special too, so
/// `path+=($A)` keeps one `$A` (zsh 5.9 prints `$A`; the engine marked the
/// hidden local and printed `$A:$A`). The control: under a local `PATH`
/// (the special itself) `path=($C)` changes that local, and the caller's
/// `PATH` comes back.
#[test]
fn zsh_path_is_the_special_under_a_hidden_local() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let set = |decl: &str| {
			let src =
				format!("PATH=/aa; f() {{ local {decl}; path=(/cc); p; }}; f; p; print -r -- $PATH");
			zsh_search(&fs, platform, &src)
		};
		assert_eq!(
			set("PATH=/q"),
			("/aa\n".into(), files(&["/cc/p", "/aa/p"])),
			"control: {platform:?}"
		);
		let (out, _) = zsh_search(
			&fs,
			platform,
			"PATH=/aa; f() { local -h PATH=/q; print -r -- $PATH ${path[1]}; }; f",
		);
		assert_eq!(out, "/q /aa\n", "read on {platform:?}");
		assert_eq!(set("-h PATH=/q"), ("/cc\n".into(), files(&["/cc/p", "/cc/p"])), "{platform:?}");
		let (out, ran) = zsh_search(
			&fs,
			platform,
			"PATH=/aa; hash p=/bb/p; f() { local -h PATH=/q; unset path; }; f; print -r -- \
			 ${PATH-unset}; hash; p",
		);
		assert_eq!((out.as_str(), ran.len()), ("unset\n", 0), "unset path on {platform:?}");
		let (out, _) = zsh_search(
			&fs,
			platform,
			"PATH=/aa; f() { local -h PATH=/bb; typeset -gU path; path+=(/aa); }; f; print -r -- \
			 $PATH",
		);
		assert_eq!(out, "/aa\n", "typeset -gU path on {platform:?}");
	}
}

/// zsh 5.9 makes a local whose name's visible parameter is no special an
/// ordinary parameter (`typeset_single` makes a new special only over a
/// special without `PM_HIDE`): under a function's `local -h PATH`, or
/// after `typeset -h PATH` at the top level, a called function's `local
/// PATH=$C` changes no search and its return keeps the hash table, and an
/// unset hidden local assigned again stays ordinary. zsh runs the `hash`
/// pin `$B/p`, or `$A/p` with no pin, in each. The engine made the
/// special local, ran `$C/p` and dropped the pin. The controls: the same
/// without `-h`, and `typeset +h PATH=$C` over the top-level mark (zsh
/// makes the special local).
#[test]
fn a_local_under_a_hidden_zsh_path_is_ordinary() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, src);
		let nested = |outer: &str| {
			run(&format!(
				"PATH=/aa; hash p=/bb/p; g() {{ local PATH=/cc; }}; f() {{ local {outer}; g; }}; f; \
				 hash"
			))
			.0
		};
		let top = |decl: &str| {
			run(&format!("PATH=/aa; typeset -h PATH; hash p=/bb/p; f() {{ {decl}; p; }}; f; p")).1
		};
		let again = |decl: &str, name: &str, value: &str| {
			let src = format!(
				"PATH=/aa; hash p=/bb/p; f() {{ local {decl}; unset {name}; {name}={value}; p; }}; f; \
				 p"
			);
			run(&src).1
		};
		assert_eq!(nested("FOO=1"), "", "control: nested under FOO on {platform:?}");
		assert_eq!(
			top("typeset +h PATH=/cc"),
			files(&["/cc/p", "/aa/p"]),
			"control: +h on {platform:?}"
		);
		assert_eq!(
			again("PATH=/cc", "PATH", "/cc"),
			files(&["/cc/p", "/aa/p"]),
			"control: local PATH on {platform:?}"
		);
		assert_eq!(nested("-h PATH=/q"), "p=/bb/p\n", "nested under -h on {platform:?}");
		let (_, ran) =
			run("PATH=/aa; g() { local PATH=/cc; p; }; f() { local -h PATH=/q; g; }; f; p");
		assert_eq!(ran, files(&["/aa/p", "/aa/p"]), "search under nested on {platform:?}");
		assert_eq!(top("local PATH=/cc"), files(&["/bb/p", "/bb/p"]), "top-level -h on {platform:?}");
		assert_eq!(again("-h PATH=/cc", "PATH", "/cc"), files(&["/bb/p", "/bb/p"]), "{platform:?}");
		assert_eq!(
			again("-h path=(/cc)", "path", "(/cc)"),
			files(&["/bb/p", "/bb/p"]),
			"{platform:?}"
		);
	}
}

/// After a global `unset PATH` (or `unset path`) zsh 5.9 keeps the
/// special, unset, so a function's `local PATH` over it is the special
/// again, not an ordinary local: `PATH=$A; unset PATH; f() { local
/// PATH=$C; p; }; f; p` runs `$C/p` and then answers 127, also when the
/// value comes after the declaration, after `unset path`, and through a
/// called function. The engine keeps no parameter of the name after the
/// unset; without the unset rule in `typeset_single` the local would be
/// marked ordinary and every search would read past it. The controls: a
/// local `PATH` over a set one runs `$C/p`, and an unrelated local over
/// the unset special runs nothing. One assertion holds every case.
#[test]
fn a_zsh_local_path_over_an_unset_path_is_the_special() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let cases = [
			("PATH=/aa; f() { local PATH=/cc; p; }; f", files(&["/cc/p"])),
			("PATH=/aa; unset PATH; f() { local FOO; p; }; f", files(&[])),
			("PATH=/aa; unset PATH; f() { local PATH=/cc; p; }; f; p", files(&["/cc/p"])),
			("PATH=/aa; unset PATH; f() { local PATH; PATH=/cc; p; }; f", files(&["/cc/p"])),
			("PATH=/aa; unset path; f() { local PATH=/cc; p; }; f", files(&["/cc/p"])),
			("PATH=/aa; unset PATH; g() { p; }; f() { local PATH=/cc; g; }; f", files(&["/cc/p"])),
		];
		let seen: Vec<(&str, Vec<String>)> = cases
			.iter()
			.map(|(src, _)| (*src, zsh_search(&fs, platform, src).1))
			.collect();
		let want: Vec<(&str, Vec<String>)> =
			cases.iter().map(|(src, ran)| (*src, ran.clone())).collect();
		assert_eq!(seen, want, "controls first, on {platform:?}");
	}
}

/// zsh 5.9's `unset path` under `local -h PATH` unsets the special `PATH`
/// past the local, and a global `PATH` that `typeset -h` hid stays hidden
/// through it, unset: `PATH=/a; typeset -h PATH; f() { local -h PATH=/q;
/// unset path; }; f; print ${+PATH}; hash p=/b/p; g() { local PATH; hash;
/// }; g` prints `0`, and a later function's `local PATH` is a plain
/// parameter that keeps the pin. The engine kept the hidden `PATH` set
/// (`1`) or, reaching it, removed it with its `-h` (the pin went). The
/// control, read in the same assertion: the same unset at the top level.
#[test]
fn a_zsh_unset_path_under_a_hidden_local_keeps_a_hidden_path_hidden() {
	for platform in [Platform::Linux, Platform::Windows] {
		let cases = [
			"PATH=/a; typeset -h PATH; unset path; print ${+PATH}; hash p=/b/p; g() { local PATH; \
			 hash; }; g",
			"PATH=/a; typeset -h PATH; f() { local -h PATH=/q; unset path; }; f; print ${+PATH}; \
			 hash p=/b/p; g() { local PATH; hash; }; g",
		];
		let seen: Vec<(&str, String)> = cases
			.iter()
			.map(|src| (*src, run_on(ModeId::Zsh, platform, src)))
			.collect();
		let want: Vec<(&str, String)> = cases
			.iter()
			.map(|src| (*src, "0\np=/b/p\n".to_owned()))
			.collect();
		assert_eq!(seen, want, "control at the top level first, on {platform:?}");
	}
}

/// `typeset ±h` on an existing local changes neither an ordinary local
/// into the special nor the special into an ordinary local, as in zsh
/// 5.9: after `local -h PATH=$C; typeset +h PATH` the search still reads
/// past the local (zsh runs the `hash` pin `$B/p` inside and after the
/// return), and after `local PATH=$B; local -h PATH=$C` in one function
/// the search reads that local (`$C/p`) and its return restores `$A`.
/// Without the rule the first local became the special (the pin went at
/// the return) and the second an ordinary one (the search read `$A`).
/// `typeset +h` takes only the flag off: `${(t)PATH}` of that ordinary
/// local is `scalar-local`, where the engine, which kept the flag as the
/// kind, printed `scalar-local-hide` (x01). The control: `typeset +h` of a
/// local of another name keeps the pin.
#[test]
fn typeset_h_on_an_existing_zsh_local_keeps_its_kind() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, src).1;
		assert_eq!(
			run("PATH=/aa; hash p=/bb/p; f() { local -h FOO=1; typeset +h FOO; p; }; f; p"),
			files(&["/bb/p", "/bb/p"]),
			"control: typeset +h FOO on {platform:?}"
		);
		assert_eq!(
			run("PATH=/aa; hash p=/bb/p; f() { local -h PATH=/cc; typeset +h PATH; p; }; f; p"),
			files(&["/bb/p", "/bb/p"]),
			"typeset +h on {platform:?}"
		);
		assert_eq!(
			run("PATH=/aa; f() { local PATH=/bb; local -h PATH=/cc; p; }; f; p"),
			files(&["/cc/p", "/aa/p"]),
			"local -h over a local PATH on {platform:?}"
		);
		let (out, _) = zsh_search(
			&fs,
			platform,
			"PATH=/aa; f() { local -h PATH=/bb; typeset +h PATH; print -r -- ${(t)PATH}; }; f",
		);
		assert_eq!(out, "scalar-local\n", "x01: the type after typeset +h on {platform:?}");
	}
}

/// zsh 5.9 keeps `-h` on a special local as a mark (`local PATH=$B; local
/// -h PATH=$C`, or `typeset -h PATH` on it); the local stays the special,
/// and a local a called function makes of that name is an ordinary
/// parameter (zsh `typeset_single` makes no new special over a `PM_HIDE`
/// one): zsh runs `$C/p` in `g() { local PATH=$A; p; }` and in `f`, and
/// `$A/p` after the return; under `typeset -h PATH` `g`'s `local PATH=$C`
/// runs `f`'s `$B/p`. The engine dropped the mark, so `g`'s local was the
/// special. `typeset +h` takes the mark off, and `g`'s local is the
/// special again (`$C/p`). The control: without `-h`, `g` runs `$C/p`.
#[test]
fn a_hide_mark_on_a_zsh_special_local_makes_nested_locals_ordinary() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |f: &str, g: &str| {
			let src = format!(
				"PATH=/aa; f() {{ local PATH=/bb; {f}; g; p; }}; g() {{ local PATH={g}; p; }}; f; p"
			);
			zsh_search(&fs, platform, &src).1
		};
		let plain = run(":", "/cc");
		assert_eq!(plain, files(&["/cc/p", "/bb/p", "/aa/p"]), "control: no -h on {platform:?}");
		let c12 = run("local -h PATH=/cc", "/aa");
		assert_eq!(c12, files(&["/cc/p", "/cc/p", "/aa/p"]), "local -h on {platform:?}");
		let mark = run("typeset -h PATH", "/cc");
		assert_eq!(mark, files(&["/bb/p", "/bb/p", "/aa/p"]), "typeset -h on {platform:?}");
		let unmark = run("typeset -h PATH; typeset +h PATH", "/cc");
		assert_eq!(unmark, files(&["/cc/p", "/bb/p", "/aa/p"]), "typeset +h on {platform:?}");
	}
}

/// `${(t)PATH}` names what zsh 5.9 names: a local hiding the special is
/// `scalar-local` (after `unset` and a new value, and under a top-level
/// `typeset -h PATH`), a special local is
/// `scalar-local-tied-special` (`-hide` with its mark), and the top-level
/// mark keeps `-special`. A function call's prefix assignment makes no
/// local (`x=2 f`: `scalar-export`). The engine showed `-hide` on the
/// ordinary locals, no `-local` on a special local, `-local` on a prefix
/// assignment, and dropped `-special` at the top level. The control: in
/// `PATH=$B f` neither `PATH` nor `path` shows `-local`.
#[test]
fn zsh_type_of_path_names_its_local_and_hide_marks() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}")).0;
		let t = |body: &str| run(&format!("f() {{ {body}; print -r -- ${{(t)PATH}}; }}; f"));
		let control = run("f() { print -r -- ${(t)PATH} ${(t)path}; }; PATH=/bb f");
		assert!(!control.contains("local"), "control on {platform:?}: {control}");
		assert_eq!(t("local -h PATH=/bb; unset PATH; PATH=/cc"), "scalar-local\n", "{platform:?}");
		assert_eq!(
			t("local PATH=/bb"),
			"scalar-local-tied-special\n",
			"special local on {platform:?}"
		);
		assert_eq!(
			t("local PATH=/bb; local -h PATH=/cc"),
			"scalar-local-tied-hide-special\n",
			"marked special local on {platform:?}"
		);
		let under = run("typeset -h PATH; f() { local PATH=/bb; print -r -- ${(t)PATH}; }; f");
		assert_eq!(under, "scalar-local\n", "under a top-level mark on {platform:?}");
		let top = run("typeset -h PATH; print -r -- ${(t)PATH}");
		assert!(top.ends_with("-hide-special\n"), "top-level mark on {platform:?}: {top}");
		let prefix = run("x=1; f() { print -r -- ${(t)x}; }; x=2 f");
		assert_eq!(prefix, "scalar-export\n", "prefix assignment on {platform:?}");
	}
}

/// zsh 5.9 makes only the side of a special tie it names local: after
/// `local path`, `${(t)PATH}` has no `-local` and `path` starts empty;
/// after `local PATH`, `${(t)path}` has none. Over the other side made
/// local at the same level zsh saves and empties nothing (its partner is
/// "already local"): `local PATH=$B; local path` keeps `$B`, `local
/// path=($B); local PATH` keeps `$B` in `PATH` and brings `$A` back at the
/// return, and `local PATH=$B; local -U path; path+=($B)` keeps one `$B`.
/// The engine made `PATH` local for `local path`, so it printed `PATH=$B`
/// for that `local PATH`, kept a second `$B`, and `typeset -U path` after
/// `local path` lost the mark. The control: `local path=($B)` alone runs
/// `$B/p`, then `$A/p` after the return.
#[test]
fn zsh_local_makes_only_the_named_side_of_a_tie_local() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}"));
		let (_, ran) = run("f() { local path=(/bb); p; }; f; p");
		assert_eq!(ran, files(&["/bb/p", "/aa/p"]), "control on {platform:?}");
		let (out, _) = run(
			"f() { local path; print -r -- ${(t)path} \"[$PATH]\"; [[ ${(t)PATH} = *local* ]] || \
			 print scalar-not-local; }; f; print -r -- $path",
		);
		assert_eq!(
			out, "array-local-tied-special []\nscalar-not-local\n/aa\n",
			"local path on {platform:?}"
		);
		let (out, _) = run("f() { local PATH=/bb; print -r -- ${(t)path}; }; f");
		assert_eq!(out, "array-tied-special\n", "local PATH on {platform:?}");
		let (out, ran) =
			run("f() { local PATH=/bb; local path; print -r -- $path; path+=(/cc); p; }; f; p");
		assert_eq!((out.as_str(), ran), ("/bb\n", files(&["/bb/p", "/aa/p"])), "{platform:?}");
		let (out, ran) = run(
			"f() { local path=(/bb); local PATH; print -r -- \"[$path]\"; p; }; f; p; print -r -- \
			 $path",
		);
		assert_eq!((out.as_str(), ran), ("[/bb]\n/aa\n", files(&["/bb/p", "/aa/p"])), "{platform:?}");
		let (out, _) =
			run("f() { local PATH=/bb; local -U path; path+=(/bb); print -r -- $path; }; f");
		assert_eq!(out, "/bb\n", "local -U path over a local PATH on {platform:?}");
		let (out, _) = run(
			"f() { local path; typeset -U path; path+=(/aa /aa); print -r -- $path ${(t)path}; }; f",
		);
		assert_eq!(out, "/aa array-local-tied-unique-special\n", "typeset -U path on {platform:?}");
	}
}

/// zsh 5.9 makes `path` itself local for `typeset -U path` under a local
/// that hides `PATH` (`local -h PATH=$B`): unique, and at that level not
/// saved or emptied, so its value stays after the return (`path+=($A)`
/// keeps one `$A`; `path=($C $A $C)` leaves `$C $A`, which runs `$C/p`
/// after it). From a called function it starts empty and its return
/// brings the value back. The engine made the hiding local's level a new
/// local `PATH` or none at all: it kept `$A $A` and `$C $A $C`, and the
/// called function's `$PATH` read its own new local. The control: under a
/// local `PATH=$B` (the special) `typeset -U path` keeps `$B`, and the
/// return brings `$A` back.
#[test]
fn a_zsh_local_path_over_a_hidden_path_is_the_array_itself() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}"));
		let (out, _) = run(
			"f() { local PATH=/bb; typeset -U path; path+=(/aa /aa); print -r -- $path; }; f; print \
			 -r -- $path",
		);
		assert_eq!(out, "/bb /aa\n/aa\n", "control on {platform:?}");
		let (out, _) = run(
			"f() { local -h PATH=/bb; typeset -U path; path+=(/aa); print -r -- $path ${(t)path}; }; \
			 f; print -r -- $path ${(t)path}",
		);
		assert_eq!(
			out, "/aa array-local-tied-unique-special\n/aa array-tied-special\n",
			"x23 on {platform:?}"
		);
		let (out, ran) = run(
			"f() { local -h PATH=/bb; typeset -U path; path=(/cc /aa /cc); p; }; f; print -r -- \
			 $path; p",
		);
		assert_eq!((out.as_str(), ran), ("/cc /aa\n", files(&["/cc/p", "/cc/p"])), "{platform:?}");
		let (out, _) = run(
			"f() { local -h PATH=/bb; g; print -r -- $PATH $path; }; g() { typeset -U path; \
			 path+=(/aa /cc); print -r -- $PATH $path; }; f; print -r -- $path",
		);
		assert_eq!(out, "/bb /aa /cc\n/bb /aa\n/aa\n", "from a called function on {platform:?}");
	}
}

/// zsh 5.9 tries the relative `$PATH` elements before the directory of a
/// command's hash entry, from the working directory, and spells what it
/// finds there as `$PATH` spells it. With `PATH=bb:$A` in `/`, after `hash
/// -f`, `whence -p p`, `=p` and `${x:c}` print `bb/p`, and an empty
/// element spells `p`. Running `p` runs `bb/p` and hashes `$A/p` (zsh
/// hashes no file in a relative element), so after `cd /cc` it runs
/// `$A/p`; `hash p` hashes `$A/p`, and with no absolute element it fails
/// (`no such command`) while `p` still runs `bb/p`. The join took the entry
/// first, spelled an empty element `./p`, and hashed `/bb/p`, which it
/// then ran from anywhere. The control: with `PATH=$B:$A` every spelling
/// is `$B/p`.
#[test]
#[expect(
	clippy::literal_string_with_formatting_args,
	reason = "`${x:c}` is zsh's `:c` modifier, not a format argument"
)]
fn zsh_relative_path_elements_come_before_a_hash_entry() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let sep = if platform == Platform::Windows {
			";"
		} else {
			":"
		};
		// Quoted: `;` separates the elements on Windows.
		let run =
			|path: &str, src: &str| zsh_search(&fs, platform, &format!("cd /; PATH='{path}'; {src}"));
		let (out, _) = run(&format!("/bb{sep}/aa"), "hash -f; whence -p p; print -r -- =p");
		assert_eq!(out, "/bb/p\n/bb/p\n", "control on {platform:?}");
		let rel = format!("bb{sep}/aa");
		let (out, _) = run(&rel, "hash -f; whence -p p; print -r -- =p; x=p; print -r -- ${x:c}");
		assert_eq!(out, "bb/p\nbb/p\nbb/p\n", "spelling on {platform:?}");
		let (out, ran) = run(&rel, "p; cd /cc; p; hash");
		assert_eq!(
			(out.as_str(), ran),
			("p=/aa/p\n", files(&["/bb/p", "/aa/p"])),
			"run on {platform:?}"
		);
		let (out, _) = run(&format!("{sep}/aa"), "cd /bb; whence -p p");
		assert_eq!(out, "p\n", "an empty element on {platform:?}");
		let (out, _) = run(&rel, "hash p; hash");
		assert_eq!(out, "p=/aa/p\n", "hash p on {platform:?}");
		let (out, ran) = run("bb", "hash p 2>&1; print st=$?; p; hash");
		assert_eq!(
			(out.as_str(), ran),
			("zsh:hash:1: no such command: p\nst=1\n", files(&["/bb/p"])),
			"no absolute element on {platform:?}"
		);
	}
}

/// zsh 5.9 runs a command's hash entry first and, when it cannot run (its
/// file is gone, a directory, or a file it may not run), tries every
/// `$PATH` element in turn, and the table keeps the entry: `hash
/// p=/nonexist/p; p` runs `$A/p` and `hash` still lists `p=/nonexist/p`;
/// so do `hash p=$C` (a directory) and `hash p=$A/scr` (mode 644), and an
/// entry `hash -f` made for a directory `p` (`PATH=$D:$A`) runs `$A/p`
/// and stays. When the search finds no command either, the entry stays
/// too: `hash q=/nonexist/q; q` is `command not found` (127), and `hash
/// scr=/nonexist/scr; scr` tries `$A/scr`, the file of mode 644 (zsh:
/// `permission denied`, 126). The engine ran the entry alone (`command not
/// found`, or the directory). The control: an entry that can run (`hash
/// p=$B/p`) runs `$B/p`. One assertion holds every case.
#[test]
fn a_zsh_hash_entry_that_cannot_run_gives_way_to_the_path_search() {
	let fs = search_fs();
	fs.add_file("/dd/p/x", b"", 0o755);
	for platform in [Platform::Linux, Platform::Windows] {
		let sep = if platform == Platform::Windows {
			';'
		} else {
			':'
		};
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}; hash"));
		let seen: Vec<(String, Vec<String>)> = [
			"hash p=/bb/p; p; print st=$?".to_owned(),
			"hash p=/nonexist/p; p; print st=$?".to_owned(),
			"hash p=/cc; p; print st=$?".to_owned(),
			"hash p=/aa/scr; p; print st=$?".to_owned(),
			format!("PATH='/dd{sep}/aa'; hash -f; p; print st=$?"),
			"hash q=/nonexist/q; q; print st=$?".to_owned(),
			"hash scr=/nonexist/scr; scr".to_owned(),
		]
		.iter()
		.map(|src| run(src))
		.collect();
		assert_eq!(
			seen,
			vec![
				("st=0\np=/bb/p\n".to_owned(), files(&["/bb/p"])),
				("st=0\np=/nonexist/p\n".to_owned(), files(&["/aa/p"])),
				("st=0\np=/cc\n".to_owned(), files(&["/aa/p"])),
				("st=0\np=/aa/scr\n".to_owned(), files(&["/aa/p"])),
				("st=0\np=/dd/p\nscr=/aa/scr\n".to_owned(), files(&["/aa/p"])),
				("st=127\nq=/nonexist/q\n".to_owned(), files(&[])),
				("scr=/nonexist/scr\n".to_owned(), files(&["/aa/scr"])),
			],
			"control (an entry that runs), then a removed file, a directory, a file of mode 644, a \
			 directory `hash -f` found, no command anywhere, and only a file of mode 644, on \
			 {platform:?}"
		);
	}
}

/// zsh 5.9 joins a `$PATH` element and a command name with a `/` whatever
/// the element ends with: with `PATH=$A/`, `p` runs and hashes `$A//p`,
/// `whence -v p` prints `p is $A//p`, `hash p` hashes `$A//p` (`hash`,
/// `hash -L`), `whence -p p` and `=p` print it; `whence -a` and `hash -f`
/// spell every file so. The engine wrote one `/` (`$A/p`). The control:
/// `PATH=$A` spells `$A/p`.
#[test]
fn a_zsh_path_element_ending_in_a_slash_spells_two() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |path: &str| {
			let src = format!(
				"PATH='{path}'; p; hash; hash -r; whence -v p; hash p; hash; hash -L; whence -p p; \
				 print -r -- =p; p; hash -r; whence -a p; hash -f; hash"
			);
			zsh_search(&fs, platform, &src)
		};
		let spelled = |dir: &str| {
			let file = format!("{dir}/p");
			(
				format!(
					"p={file}\np is {file}\np={file}\nhash \
					 p={file}\n{file}\n{file}\n{file}\np={file}\nscr={dir}/scr\n"
				),
				vec![file.clone(), file],
			)
		};
		assert_eq!(run("/aa"), spelled("/aa"), "control on {platform:?}");
		assert_eq!(run("/aa/"), spelled("/aa/"), "a trailing slash on {platform:?}");
	}
}

/// bash 5.2 hashes a find in a relative `$PATH` element as spelled (`bb/p`,
/// `./p` for `.` or an empty element: `HASH_RELPATH`), and `phash_search`
/// tries it from the working directory: `PATH=bb:$A; p; cd /xx; p` runs
/// `/xx/bb/p`; from `/cc` it runs `bb/p`, which fails (`bb/p: No such file
/// or directory`, 127); a `./p` entry whose `./p` is gone is searched for
/// again and hashed anew. The join hashed the absolute file and ran it from
/// anywhere. The controls: absolute elements (`$B`, `/ww/bb`).
#[test]
fn a_bash_relative_path_element_is_hashed_as_spelled() {
	let fs = relative_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let sep = if platform == Platform::Windows {
			";"
		} else {
			":"
		};
		let run = |path: &str, src: &str| {
			bash_search(&fs, platform, &format!("PATH='{}'; {src}", path.replace(':', sep)))
		};
		let seen = vec![
			run("/bb:/aa", "cd /ww; p; cd /xx; p; hash"),
			run("/ww/bb:/aa", "cd /ww; p; cd /xx; p; hash"),
			run("bb:/aa", "cd /ww; p; cd /xx; p; hash"),
			run(".:/aa", "cd /ww/bb; p; cd /xx/bb; p; hash"),
			run(":/aa", "cd /ww/bb; p; cd /xx/bb; p; hash"),
			run(".:/aa", "cd /ww/bb; p; cd /xx; p; hash"),
			run("bb:/aa", "cd /ww; p; cd /cc; p; echo st=$?; hash"),
		];
		assert_eq!(
			seen,
			vec![
				outcome("hits\tcommand\n   2\t/bb/p\n", "", &["/bb/p", "/bb/p"]),
				outcome("hits\tcommand\n   2\t/ww/bb/p\n", "", &["/ww/bb/p", "/ww/bb/p"]),
				outcome("hits\tcommand\n   2\tbb/p\n", "", &["/ww/bb/p", "/xx/bb/p"]),
				outcome("hits\tcommand\n   2\t./p\n", "", &["/ww/bb/p", "/xx/bb/p"]),
				outcome("hits\tcommand\n   2\t./p\n", "", &["/ww/bb/p", "/xx/bb/p"]),
				outcome("hits\tcommand\n   1\t/aa/p\n", "", &["/ww/bb/p", "/aa/p"]),
				outcome(
					"st=127\nhits\tcommand\n   2\tbb/p\n",
					"bash: line 1: bb/p: No such file or directory\n",
					&["/ww/bb/p"],
				),
			],
			"{platform:?}"
		);
	}
}

/// bash 5.2 marks an entry found after `.` in `$PATH` (`HASH_CHKDOT`):
/// `phash_search` runs `./p` first when that is an executable file, and
/// `hash -t`, `command -v` and `type` show `./p`; `hash -l` shows the
/// entry. `hash p` marks its find too. The join ran the entry from
/// anywhere. The control: `.` after the entry's directory.
#[test]
fn a_bash_hash_entry_found_after_dot_tries_dot_first() {
	let fs = relative_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let sep = if platform == Platform::Windows {
			";"
		} else {
			":"
		};
		let run = |path: &str, src: &str| {
			bash_search(&fs, platform, &format!("PATH='{}'; {src}", path.replace(':', sep)))
		};
		let seen = vec![
			run("/aa:.", "cd /xx; p; cd /ww/bb; p; hash -t p"),
			run(".:/aa", "cd /xx; p; cd /ww/bb; p; hash; hash -t p; type p"),
			run(":/aa", "cd /xx; p; cd /ww/bb; p; hash -l"),
			run(".:/aa", "cd /; hash p; cd /ww/bb; p; hash -t p"),
			run(".:/aa", "cd /xx; p; cd /ww/bb; command -v p; hash -t p; p"),
		];
		assert_eq!(
			seen,
			vec![
				outcome("/aa/p\n", "", &["/aa/p", "/aa/p"]),
				outcome("hits\tcommand\n   2\t/aa/p\n./p\np is hashed (./p)\n", "", &[
					"/aa/p", "/ww/bb/p"
				],),
				outcome("builtin hash -p /aa/p p\n", "", &["/aa/p", "/ww/bb/p"]),
				outcome("./p\n", "", &["/ww/bb/p"]),
				outcome("./p\n./p\n", "", &["/aa/p", "/ww/bb/p"]),
			],
			"{platform:?}"
		);
	}
}

/// bash 5.2's `type`, `command -v` and `hash -t` show a relative entry as
/// `phash_search` gives it: `./bb/p` where that is an executable file, the
/// entry elsewhere, and nothing for a `./p` entry whose `./p` is gone
/// (`hash: p: not found`; `type` searches `$PATH`). Each lookup counts one
/// hit, `hash -t` too, also when the builtin runs again after a later
/// name's probe (`type p nosuch`). `hash -l` and `hash` list the entry. The
/// join showed and listed the absolute file, counted no `hash -t`, and
/// counted a `type` lookup again at each later probe. The control: one
/// `type` of an absolute entry.
#[test]
fn a_bash_hash_lookup_spells_a_relative_entry_from_the_working_directory() {
	let fs = relative_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let sep = if platform == Platform::Windows {
			";"
		} else {
			":"
		};
		let run = |path: &str, src: &str| {
			bash_search(&fs, platform, &format!("PATH='{}'; {src}", path.replace(':', sep)))
		};
		let seen = vec![
			run("/aa", "hash -p /aa/p p; type p; hash"),
			run("/aa", "hash -p /aa/p p; type p nosuch; hash"),
			run("bb:/aa", "cd /ww; p; cd /xx; type p; command -v p; hash -t p"),
			run("bb:/aa", "cd /ww; hash -t p; hash p; hash -t p; hash"),
			run("bb:/aa", "cd /ww; hash p; hash -t p; hash -t p; hash"),
			run("bb:/aa", "cd /ww; hash p; cd /xx; p; hash -t p"),
			run(".:/aa", "cd /ww/bb; p; cd /xx; hash -t p; echo st=$?; type p; hash"),
			run("bb:/aa", "cd /ww; p; cd /cc; hash -t p; type p; command -v p; hash -l"),
			run("bb:/aa", "cd /ww; p; cd /xx; hash -l; hash -p bb/p q; q; cd /ww; q"),
		];
		assert_eq!(
			seen,
			vec![
				outcome("p is hashed (/aa/p)\nhits\tcommand\n   1\t/aa/p\n", "", &[]),
				outcome(
					"p is hashed (/aa/p)\nhits\tcommand\n   1\t/aa/p\n",
					"bash: line 1: type: nosuch: not found\n",
					&[],
				),
				outcome("p is hashed (./bb/p)\n./bb/p\n./bb/p\n", "", &["/ww/bb/p"]),
				outcome(
					"./bb/p\nhits\tcommand\n   1\tbb/p\n",
					"bash: line 1: hash: p: not found\n",
					&[],
				),
				outcome("./bb/p\n./bb/p\nhits\tcommand\n   2\tbb/p\n", "", &[]),
				outcome("./bb/p\n", "", &["/xx/bb/p"]),
				outcome(
					"st=1\np is /aa/p\nhits\tcommand\n   3\t./p\n",
					"bash: line 1: hash: p: not found\n",
					&["/ww/bb/p"],
				),
				outcome("bb/p\np is hashed (bb/p)\nbb/p\nbuiltin hash -p bb/p p\n", "", &["/ww/bb/p"],),
				outcome("builtin hash -p bb/p p\n", "", &["/ww/bb/p", "/xx/bb/p", "/ww/bb/p"]),
			],
			"{platform:?}"
		);
	}
}

/// bash 5.2 names a command that fails to start by the file it tried: a
/// relative hash entry as spelled (`bb/p`, `./bb/p`: `No such file or
/// directory` after a `cd` away from it). The join named the absolute file
/// (`/cc/bb/p`). The control: a command name with `/`.
#[test]
fn a_bash_refused_hash_entry_is_named_as_spelled() {
	let fs = relative_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| bash_search(&fs, platform, src);
		let seen = vec![
			run("cd /cc; bb/p; echo st=$?"),
			run("cd /ww; hash -p bb/p q; cd /cc; q; echo st=$?; hash -t q; echo st=$?; type q"),
			run("cd /ww; hash -p ./bb/p q; cd /cc; q; echo st=$?; hash -t q; echo st=$?"),
		];
		let missing = |name: &str| format!("bash: line 1: {name}: No such file or directory\n");
		assert_eq!(
			seen,
			vec![
				outcome("st=127\n", &missing("bb/p"), &[]),
				outcome("st=127\nbb/p\nst=0\nq is hashed (bb/p)\n", &missing("bb/p"), &[]),
				outcome("st=127\n./bb/p\nst=0\n", &missing("./bb/p"), &[]),
			],
			"{platform:?}"
		);
	}
}

/// bash 5.3's `type -a` reads no hash entry and lists every executable
/// file of the `$PATH` search, each as its element spells it (`bb/p`,
/// `./p`), the same file twice when two elements name it; `type -P` and
/// `type` without `-a` show the hash entry, and `type -aP` shows it and
/// then every file of the search. bash 5.2 stopped `type -aP` at the
/// entry: `./bb/p\n./bb/p\n` for the sixth case, `/cc/p\nfile\n` for the
/// ninth. The join showed the entry (`p is hashed (…)`) and then the first
/// find only. The control: a name with one find and no entry.
#[test]
fn a_bash_type_a_lists_every_path_match_and_no_hash_entry() {
	let fs = relative_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let sep = if platform == Platform::Windows {
			";"
		} else {
			":"
		};
		let run = |path: &str, src: &str| {
			bash_search(&fs, platform, &format!("PATH='{}'; {src}", path.replace(':', sep)))
		};
		let seen = vec![
			run("/aa", "type -a p"),
			run("/bb:/aa", "type -a p"),
			run("/bb:/aa", "p; type -a p"),
			run("/bb:/aa", "hash -p /cc/p p; type -a p; type -ap p; type p"),
			run("bb:/aa", "cd /ww; p; type -a p; type -ap p; type -at p"),
			run("bb:/aa", "cd /ww; p; type -aP p; type -P p"),
			run(":/aa:.", "cd /ww/bb; type -a p"),
			run("/bb:/aa", "p() { :; }; type -at p"),
			run("/bb:/aa", "hash -p /cc/p p; type -aP p; type -aPt p"),
		];
		assert_eq!(
			seen,
			vec![
				outcome("p is /aa/p\n", "", &[]),
				outcome("p is /bb/p\np is /aa/p\n", "", &[]),
				outcome("p is /bb/p\np is /aa/p\n", "", &["/bb/p"]),
				outcome("p is /bb/p\np is /aa/p\n/bb/p\n/aa/p\np is hashed (/cc/p)\n", "", &[]),
				outcome("p is bb/p\np is /aa/p\nbb/p\n/aa/p\nfile\nfile\n", "", &["/ww/bb/p"]),
				outcome("./bb/p\nbb/p\n/aa/p\n./bb/p\n", "", &["/ww/bb/p"]),
				outcome("p is ./p\np is /aa/p\np is ./p\n", "", &[]),
				outcome("function\nfile\nfile\n", "", &[]),
				outcome("/cc/p\n/bb/p\n/aa/p\nfile\nfile\nfile\n", "", &[]),
			],
			"{platform:?}"
		);
	}
}

/// bash 5.3 searches an empty `PATH` as `.`: the working directory's
/// file runs and is hashed as `./p`, `type`, `command -v` and `hash` find
/// it there, a temporary `PATH=` too, and a name it lacks is `command not
/// found`. bash 5.2 took the name itself as the command, which its search
/// hashed nowhere. Its output for the second to tenth cases, in order:
/// - `hash: hash table empty\np is /ww/bb/p\n/ww/bb/p\n` (stderr `hash: p: not
///   found`, `type: p: not found`);
/// - `hash: hash table empty\n`;
/// - `st=127\nhash: hash table empty\n` (`p: No such file or directory`);
/// - `p is /ww/bb/p\n/ww/bb/p\n/ww/bb/p\nst=0\nhits\tcommand\n   0\tp\n`;
/// - `p is /ww/bb/p\n/ww/bb/p\n`;
/// - nothing (stderr `type: p: not found`);
/// - `st=127\nhash: hash table empty\n` (`hash: p: not found`, `type: p: not
///   found`, `p: No such file or directory`);
/// - `st=126\nhash: hash table empty\nst=1\nst=1\n` (`np: Permission denied`,
///   `type: np: not found`);
/// - `st=127\nhits\tcommand\n   1\t./p\n` (`p: No such file or directory`).
///
/// The control: `PATH=.`, which both versions search.
#[test]
fn a_bash_empty_path_searches_the_working_directory() {
	let fs = relative_fs();
	fs.add_file("/ww/np", b"echo np\n", 0o644);
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| bash_search_refusing(&fs, platform, src, &["/ww/np"]);
		let seen = vec![
			run("cd /ww/bb; PATH=.; p; hash; type p"),
			run("cd /ww/bb; PATH=; p; hash; hash -t p; type p; command -v p; type -a p"),
			run("cd /ww/bb; PATH=; p; cd /xx/bb; p; hash"),
			run("cd /ww/bb; PATH=; p; cd /xx; p; echo st=$?; hash"),
			run("cd /ww/bb; PATH=''; type p; type -P p; command -v p; hash p; echo st=$?; hash"),
			run("cd /ww/bb; PATH=/aa; PATH= type p; PATH= command -v p"),
			run("cd /ww/bb; PATH=; type -a p; type -aP p; type -ap p; p; type -aP p"),
			run("cd /ww/bb; PATH=; p; cd /; hash -t p; type p; p; echo st=$?; hash"),
			run("cd /ww; PATH=; np; echo st=$?; hash; type np; echo st=$?; command -v np; echo st=$?"),
			run("cd /ww/bb; PATH=; hash -p ./p p; cd /ww; p; echo st=$?; hash"),
		];
		let line = |m: &str| format!("bash: line 1: {m}\n");
		assert_eq!(
			seen,
			vec![
				outcome("hits\tcommand\n   1\t./p\np is hashed (./p)\n", "", &["/ww/bb/p"]),
				outcome("hits\tcommand\n   1\t./p\n./p\np is hashed (./p)\n./p\np is ./p\n", "", &[
					"/ww/bb/p"
				],),
				outcome("hits\tcommand\n   2\t./p\n", "", &["/ww/bb/p", "/xx/bb/p"]),
				outcome("st=127\nhits\tcommand\n   2\t./p\n", &line("p: command not found"), &[
					"/ww/bb/p"
				],),
				outcome("p is ./p\n./p\n./p\nst=0\nhits\tcommand\n   0\t./p\n", "", &[]),
				outcome("p is ./p\n./p\n", "", &[]),
				outcome("p is ./p\n./p\n./p\n./p\n./p\n", "", &["/ww/bb/p"]),
				outcome(
					"st=127\nhits\tcommand\n   4\t./p\n",
					&[
						line("hash: p: not found"),
						line("type: p: not found"),
						line("p: command not found")
					]
					.concat(),
					&["/ww/bb/p"],
				),
				outcome(
					"st=126\nhits\tcommand\n   1\t./np\nnp is ./np\nst=0\n./np\nst=0\n",
					&line("./np: Permission denied"),
					&[],
				),
				outcome("st=127\nhits\tcommand\n   1\t./p\n", &line("p: command not found"), &[]),
			],
			"control (`PATH=.`), then an empty `PATH`, on {platform:?}"
		);
	}
}

/// bash 5.3 with `PATH` unset runs the name itself, a file of the working
/// directory, and hashes it as written (`p`) when it may run; a lookup
/// tries `./p` for that entry, and the entry runs when `./p` is gone (`p:
/// No such file or directory`). `type`, `command -v` and `hash` find the
/// file there (`type` as a full path), `type -a` finds nothing, and a file
/// that may not run, or none, fails as the name (`np: Permission denied`,
/// `p: No such file or directory`). bash 5.2 hashed nothing. Its output for
/// the second, third and ninth cases, in order (the others are the same in
/// both):
/// - `hash: hash table empty\np is /ww/bb/p\n/ww/bb/p\n/ww/bb/p\n` (stderr
///   `hash: p: not found`, `type: p: not found`);
/// - `st=127\nhash: hash table empty\n`;
/// - `st=127\nhash: hash table empty\n`.
///
/// The engine searched the working directory and hashed `./p`, as for an
/// empty `PATH`. The control: a `PATH` set again is searched (both
/// versions).
#[test]
fn a_bash_unset_path_runs_the_name_in_the_working_directory() {
	let fs = relative_fs();
	fs.add_file("/ww/np", b"echo np\n", 0o644);
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| bash_search_refusing(&fs, platform, src, &["/ww/np"]);
		let seen = vec![
			run("cd /ww/bb; unset PATH; p; cd /ww; bb/p; PATH=/aa; p; hash"),
			run(
				"cd /ww/bb; unset PATH; p; hash; hash -t p; type p; command -v p; type -a p; type -P p",
			),
			run("cd /ww/bb; unset PATH; p; cd /xx/bb; p; cd /xx; p; echo st=$?; hash"),
			run(
				"cd /ww/bb; unset PATH; type p; command -v p; type -P p; type -t p; type -a p; echo \
				 st=$?",
			),
			run("cd /ww/bb; unset PATH; hash p; echo st=$?; hash; type p"),
			run("cd /; unset PATH; p; echo st=$?; hash"),
			run(
				"cd /ww; unset PATH; np; echo st=$?; hash; type np; echo st=$?; command -v np; echo \
				 st=$?",
			),
			run("cd /ww; unset PATH; hash np; echo st=$?; hash"),
			run("cd /ww/bb; unset PATH; p; cd /; p; echo st=$?; cd /ww/bb; hash -l; p; hash"),
			run(
				"cd /ww/bb; unset PATH; hash -p ./p p; cd /ww; p; echo st=$?; hash; type p; echo st=$?",
			),
		];
		let line = |m: &str| format!("bash: line 1: {m}\n");
		assert_eq!(
			seen,
			vec![
				outcome("hits\tcommand\n   1\t/aa/p\n", "", &["/ww/bb/p", "/ww/bb/p", "/aa/p"]),
				outcome(
					"hits\tcommand\n   1\tp\n./p\np is hashed (./p)\n./p\n./p\n",
					&line("type: p: not found"),
					&["/ww/bb/p"],
				),
				outcome("st=127\nhits\tcommand\n   3\tp\n", &line("p: No such file or directory"), &[
					"/ww/bb/p", "/xx/bb/p"
				],),
				outcome(
					"p is /ww/bb/p\n/ww/bb/p\n/ww/bb/p\nfile\nst=1\n",
					&line("type: p: not found"),
					&[],
				),
				outcome("st=0\nhits\tcommand\n   0\tp\np is hashed (./p)\n", "", &[]),
				outcome("st=127\nhash: hash table empty\n", &line("p: No such file or directory"), &[],),
				outcome(
					"st=126\nhash: hash table empty\nst=1\nst=1\n",
					&[line("np: Permission denied"), line("type: np: not found")].concat(),
					&[],
				),
				outcome("st=1\nhash: hash table empty\n", &line("hash: np: not found"), &[]),
				outcome(
					"st=127\nbuiltin hash -p p p\nhits\tcommand\n   3\tp\n",
					&line("p: No such file or directory"),
					&["/ww/bb/p", "/ww/bb/p"],
				),
				outcome(
					"st=127\nhits\tcommand\n   1\t./p\nst=1\n",
					&[line("p: No such file or directory"), line("type: p: not found")].concat(),
					&[],
				),
			],
			"control (`PATH` set again), then `PATH` unset, on {platform:?}"
		);
	}
}

/// bash 5.3's `hash`: a path with no name (`-p P`, with `-r`, `-l` or
/// `--` too) is a usage error, status 2; `-d` of a name the table lacks is
/// `not found`, status 1, also before any entry was made; `-t` and `-d`
/// need a name; `hashing disabled` comes before the options. bash 5.2 took
/// `hash -p /x` as `hash` and `hash -r -p /x` as `hash -r`, and passed
/// `hash -d p` before any entry was made. Its output for the second to
/// seventh cases and the ninth, in order: `hash: hash table
/// empty\nst=0\n`, `st=0\n`, `st=0\n`, `hash: hash table empty\nst=0\n`,
/// `st=0\n`, `st=0\n`, `st=0\nst=1\n` (stderr `hash: q: not found` alone).
/// The join printed nothing for a path with no name (status 0), listed the
/// table for `hash -t`, and named the missing `-d` argument before
/// `hashing disabled`. The control: `-d` of an entry.
#[test]
fn a_bash_hash_needs_a_name_for_a_path_and_reports_a_missing_entry() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| bash_search(&fs, platform, &format!("PATH=/aa; {src}"));
		let seen = vec![
			run("hash p; hash -d p; echo st=$?; hash"),
			run("hash -p /x; echo st=$?"),
			run("hash -r -p /x; echo st=$?"),
			run("hash -l -p /x; echo st=$?"),
			run("hash -p /x --; echo st=$?"),
			run("hash -d nosuch; echo st=$?"),
			run("hash -r; hash -d p; echo st=$?"),
			run("hash p; hash -r; hash -d p; echo st=$?"),
			run("hash -d p q; echo st=$?; hash p; hash -d q p; echo st=$?"),
			run("hash -t; echo st=$?; hash -d; echo st=$?"),
			run("set +h; hash -d; echo st=$?; hash -z; echo st=$?"),
		];
		let line = |m: &str| format!("bash: line 1: {m}\n");
		let usage = "hash: usage: hash [-lr] [-p pathname] [-dt] [name ...]\n";
		let disabled = line("hash: hashing disabled");
		assert_eq!(
			seen,
			vec![
				outcome("st=0\nhash: hash table empty\n", "", &[]),
				outcome("st=2\n", usage, &[]),
				outcome("st=2\n", usage, &[]),
				outcome("st=2\n", usage, &[]),
				outcome("st=2\n", usage, &[]),
				outcome("st=1\n", &line("hash: nosuch: not found"), &[]),
				outcome("st=1\n", &line("hash: p: not found"), &[]),
				outcome("st=1\n", &line("hash: p: not found"), &[]),
				outcome(
					"st=1\nst=1\n",
					&[
						line("hash: p: not found"),
						line("hash: q: not found"),
						line("hash: q: not found")
					]
					.concat(),
					&[],
				),
				outcome(
					"st=1\nst=1\n",
					&[
						line("hash: -t: option requires an argument"),
						line("hash: -d: option requires an argument"),
					]
					.concat(),
					&[],
				),
				outcome("st=1\nst=1\n", &[disabled.clone(), disabled.clone()].concat(), &[]),
			],
			"control (`-d` of an entry), then the other forms, on {platform:?}"
		);
	}
}

/// `typeset -h PATH` at the top level marks the global special, which
/// stays special: zsh 5.9 empties the command hash table at an assignment
/// after it, lists nothing for `PATH=$A; typeset -h PATH; hash p=/x/p;
/// PATH=$B; hash` or for `hash p=/x/p; typeset -h PATH=$B; hash`, and
/// searches `$B` after `typeset -h PATH=$B`. The engine read the mark as a
/// function's hidden local and kept the pin. The controls: the same
/// without `typeset -h` lists nothing, and a function's `local -h PATH`
/// keeps the pin.
#[test]
fn a_top_level_hide_mark_keeps_path_assignments_emptying_the_hash_table() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, src).0;
		let listed = |src: &str| run(src).matches("/x/p").count();
		assert_eq!(listed("PATH=/aa; hash p=/x/p; PATH=/bb; hash"), 0, "control: {platform:?}");
		assert_eq!(
			listed("PATH=/aa; f() { local -h PATH=/q; hash p=/x/p; PATH=/bb; hash; }; f"),
			1,
			"control: a function's hidden local on {platform:?}"
		);
		assert_eq!(
			listed("PATH=/aa; typeset -h PATH; hash p=/x/p; PATH=/bb; hash"),
			0,
			"{platform:?}"
		);
		assert_eq!(listed("PATH=/aa; hash p=/x/p; typeset -h PATH=/bb; hash"), 0, "{platform:?}");
		assert_eq!(run("PATH=/aa; typeset -h PATH=/bb; whence -p p"), "/bb/p\n", "{platform:?}");
	}
}

/// On a Windows engine a command search reads the `PATHEXT` a zsh local
/// hides (`local -h PATHEXT`), as it reads the `PATH` one hides (zsh has
/// no `PATHEXT` and no Windows build to measure; the rule is the one zsh
/// 5.9 applies to `PATH`): with `PATHEXT=.EXE` outside, `hash a` inside
/// hashes `a.exe`, and after the return no entry names `a.bat`. The engine
/// hashed `a.bat` inside and kept it. The control: a plain `local
/// PATHEXT=.BAT` hashes `a.bat` inside and empties the table at the
/// return.
#[test]
fn a_command_search_reads_past_a_hidden_zsh_local_pathext_on_windows() {
	let fs = search_fs();
	let run = |decl: &str| {
		let src = format!(
			"PATH=/ww; PATHEXT=.EXE; f() {{ local {decl}; hash a; hash; }}; f; print -- --; hash"
		);
		zsh_search(&fs, Platform::Windows, &src).0
	};
	assert_eq!(run("PATHEXT=.BAT"), "a=/ww/a.bat\n--\n", "control: local PATHEXT");
	assert_eq!(run("-h PATHEXT=.BAT"), "a=/ww/a.exe\n--\na=/ww/a.exe\n");
}

/// A zsh local that hides a search variable (`local -h`) keeps the
/// command hash table, with the pin made before the call: an ordinary
/// parameter of that name changes no search, and zsh 5.9 runs the pinned
/// file after the function returns. On a Windows engine a hidden
/// `PATHEXT` keeps it the same way (zsh has no `PATHEXT`; the rule is the
/// one zsh 5.9 applies to `PATH`). The controls in the same shape: a local
/// of the tied `path`, of `PATH`, and on a Windows engine of `PATHEXT`
/// restores it and empties the table; a local `FOO` keeps it. One
/// assertion holds every case, so the controls are read even where
/// another case fails.
#[test]
fn a_hidden_zsh_local_keeps_a_pin_made_before_the_call() {
	let zsh = |decl: &str| format!("hash a=/x/a.exe; f() {{ local {decl}; }}; f; hash");
	let listed = |out: String| out.matches("/x/a.exe").count();
	for platform in [Platform::Linux, Platform::Windows] {
		let pathext = usize::from(platform != Platform::Windows);
		let seen: Vec<usize> = [
			"path=(/q)",
			"PATH=/q",
			"PATHEXT=.COM",
			"FOO=1",
			"-h path=(/q)",
			"-h PATH=/q",
			"-h PATHEXT=.COM",
		]
		.iter()
		.map(|decl| listed(run_on(ModeId::Zsh, platform, &zsh(decl))))
		.collect();
		assert_eq!(
			seen,
			vec![0, 0, pathext, 1, 1, 1, 1],
			"controls `local path`, `local PATH`, `local PATHEXT` and `local FOO`, then `local -h` \
			 of `path`, `PATH` and `PATHEXT`, on {platform:?}"
		);
	}
}

/// zsh 5.9 makes a local over a visible parameter that carries `-h` an
/// ordinary parameter, also when `typeset -h path` marks a local `path`
/// (the special array) after it was made: `g() { local path=($C); p; };
/// f() { local path=($B); typeset -h path; g; p; }; f; p` runs `$B/p`,
/// `$B/p`, then `$A/p`. The engine made `g`'s local the special and ran
/// `$C/p` in `g` and in `f`. The control without `typeset -h path`: `g`'s
/// local is the special, and zsh runs `$C/p`, `$B/p`, `$A/p`. One
/// assertion holds both runs.
#[test]
fn a_hide_mark_on_a_zsh_path_local_makes_nested_path_locals_ordinary() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let ran = |mark: &str| {
			let src = format!(
				"PATH=/aa; g() {{ local path=(/cc); p; }}; f() {{ local path=(/bb); {mark}g; p; }}; \
				 f; p"
			);
			zsh_search(&fs, platform, &src).1
		};
		assert_eq!(
			(ran(""), ran("typeset -h path; ")),
			(files(&["/cc/p", "/bb/p", "/aa/p"]), files(&["/bb/p", "/bb/p", "/aa/p"])),
			"control without the mark, then with `typeset -h path`, on {platform:?}"
		);
	}
}

/// zsh 5.9 makes the second side of a tie local without a value, beside
/// its partner made local at the same level, as a marker only: `f() {
/// local path=($B); hash p=$C/p; local PATH; hash; p; }; f; p` keeps the
/// pin (`hash` lists `p=$C/p`, `f` runs `$C/p`), and so does `local
/// PATH=$B; …; local path`. The engine emptied the table at the second
/// local and ran `$B/p`. The controls: the second local with a value
/// (`local PATH=$A`, `local path=($A)`) sets the search and empties the
/// table: nothing is listed and `f` runs `$A/p`. After `f` the caller runs
/// `$A/p` in each. One assertion holds every case.
#[test]
fn a_valueless_second_zsh_tie_local_keeps_a_pin() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |body: &str| {
			zsh_search(&fs, platform, &format!("PATH=/aa; f() {{ {body}; hash; p; }}; f; p"))
		};
		let seen: Vec<(String, Vec<String>)> = [
			"local path=(/bb); hash p=/cc/p; local PATH=/aa",
			"local PATH=/bb; hash p=/cc/p; local path=(/aa)",
			"local path=(/bb); hash p=/cc/p; local PATH",
			"local PATH=/bb; hash p=/cc/p; local path",
		]
		.iter()
		.map(|body| run(body))
		.collect();
		let set = (String::new(), files(&["/aa/p", "/aa/p"]));
		let kept = ("p=/cc/p\n".to_owned(), files(&["/cc/p", "/aa/p"]));
		assert_eq!(
			seen,
			vec![set.clone(), set, kept.clone(), kept],
			"controls `local PATH=/aa` and `local path=(/aa)`, then `local PATH` and `local path`, \
			 on {platform:?}"
		);
	}
}

/// zsh 5.9 gives back no search path at the end of a scope whose `local
/// path` only marked the array local beside a `local -h PATH` of the same
/// level, so a pin made there stays: `f() { local -h PATH=$B; local
/// path=($C); hash p=$B/p; }; f; hash; p` lists `p=$B/p` and runs `$B/p`
/// (`PATH` is `$C` after `f`: the array set the special), and the same with
/// `local path`. The engine emptied the table when `f` ended and ran the
/// search's file. The controls: a pin made before the locals is emptied by
/// `local path=($C)` (`$C/p` runs), and a scope with a special `local
/// path=($C)` alone empties the table when it ends (`$A/p` runs). One
/// assertion holds every case.
#[test]
fn a_scope_end_of_a_zsh_path_marker_keeps_a_pin() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |body: &str| {
			let src = format!("PATH=/aa; f() {{ {body}; }}; f; print -r -- $PATH; hash; p");
			zsh_search(&fs, platform, &src)
		};
		let seen: Vec<(String, Vec<String>)> = [
			"hash p=/bb/p; local -h PATH=/bb; local path=(/cc)",
			"local path=(/cc); hash p=/bb/p",
			"local -h PATH=/bb; local path=(/cc); hash p=/bb/p",
			"local -h PATH=/bb; local path; hash p=/bb/p",
		]
		.iter()
		.map(|body| run(body))
		.collect();
		assert_eq!(
			seen,
			vec![
				("/cc\n".to_owned(), files(&["/cc/p"])),
				("/aa\n".to_owned(), files(&["/aa/p"])),
				("/cc\np=/bb/p\n".to_owned(), files(&["/bb/p"])),
				("/aa\np=/bb/p\n".to_owned(), files(&["/bb/p"])),
			],
			"controls (a pin before the locals, a special `local path` alone), then the marker \
			 `local path=(/cc)` and `local path`, on {platform:?}"
		);
	}
}

/// zsh 5.9 makes a prefix assignment to a name a hiding local binds
/// (`local -h PATH=$B; PATH=$C p`) that ordinary parameter, not the
/// special: the search, a called function's search and its `$path` read
/// past it (`$A/p` runs each time; `g` prints `$A`), and it empties no hash
/// table (`hash p=$C/p; f() { local -h PATH=$B; PATH=$B :; hash; p; }`
/// keeps the pin). The engine ran `$C/p` and printed `$C`, and emptied the
/// table. The control: over a special `local PATH=$B`, `PATH=$C p` runs
/// `$C/p`, then `$B/p` and `$A/p`. One assertion holds every case.
#[test]
fn a_zsh_prefix_assignment_over_a_hidden_local_is_ordinary() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/aa; {src}"));
		let seen: Vec<(String, Vec<String>)> = [
			"f() { local PATH=/bb; PATH=/cc p; p; }; f; p",
			"f() { local -h PATH=/bb; PATH=/cc p; p; }; f; p",
			"g() { p; print -r -- $path; }; f() { local -h PATH=/bb; PATH=/cc g; p; }; f; p",
			"hash p=/cc/p; f() { local -h PATH=/bb; PATH=/bb :; hash; p; }; f; p",
		]
		.iter()
		.map(|src| run(src))
		.collect();
		assert_eq!(
			seen,
			vec![
				(String::new(), files(&["/cc/p", "/bb/p", "/aa/p"])),
				(String::new(), files(&["/aa/p", "/aa/p", "/aa/p"])),
				("/aa\n".to_owned(), files(&["/aa/p", "/aa/p", "/aa/p"])),
				("p=/cc/p\n".to_owned(), files(&["/cc/p", "/cc/p"])),
			],
			"control over a special local, then three over a hiding local, on {platform:?}"
		);
	}
}

/// zsh 5.9 puts a special local's saved value back through the special's
/// set function when the function ends, so the scalar of a tie that was
/// unset where a function made either side local comes back set and
/// empty, and its array stays unset: `unset PATH; g() { local PATH=$C; };
/// g; print ${+PATH} ${+path}` prints `1 0`, also after `unset path`, for
/// `local PATH` without a value, for `local path=($C)`, for `FPATH`, and
/// for a caller's local `PATH` that `unset PATH` left unset. A `path=($B)`
/// in the function sets the array again, so it is set (and empty) after
/// it (`1 1`). The search finds nothing there either way. The join left
/// the scalar unset (`0 0`). The controls: over a set `PATH` both come
/// back; a `local -h PATH` (a hiding ordinary local) leaves both unset;
/// `HISTSIZE`, no tie, stays unset. One assertion holds every case.
#[test]
fn a_zsh_tie_local_over_an_unset_scalar_leaves_it_set_and_empty() {
	let fs = search_fs();
	let show = "print -r -- ${+PATH} ${+path} x$PATH x$path";
	for platform in [Platform::Linux, Platform::Windows] {
		let cases = [
			// Controls.
			(format!("PATH=/aa; g() {{ local PATH=/cc; }}; g; {show}"), "1 1 x/aa x/aa\n".to_owned()),
			(
				format!("PATH=/aa; unset PATH; g() {{ local -h PATH=/cc; }}; g; {show}"),
				"0 0 x x\n".to_owned(),
			),
			(
				"HISTSIZE=5; unset HISTSIZE; g() { local HISTSIZE=7; }; g; print -r -- ${+HISTSIZE} \
				 x$HISTSIZE"
					.to_owned(),
				"0 x\n".to_owned(),
			),
			// Set and empty.
			(
				format!("PATH=/aa; unset PATH; g() {{ local PATH=/cc; }}; g; {show}"),
				"1 0 x x\n".to_owned(),
			),
			(
				format!("PATH=/aa; unset path; g() {{ local PATH=/cc; }}; g; {show}"),
				"1 0 x x\n".to_owned(),
			),
			(
				format!("PATH=/aa; unset PATH; g() {{ local PATH; }}; g; {show}"),
				"1 0 x x\n".to_owned(),
			),
			(
				format!("PATH=/aa; unset PATH; g() {{ local path=(/cc); }}; g; {show}"),
				"1 0 x x\n".to_owned(),
			),
			(
				"FPATH=/aa; unset FPATH; g() { local FPATH=/cc; }; g; print -r -- ${+FPATH} ${+fpath} \
				 x$FPATH x$fpath"
					.to_owned(),
				"1 0 x x\n".to_owned(),
			),
			(
				format!(
					"PATH=/aa; g() {{ local PATH=/bb; unset PATH; h; print -r -- g ${{+PATH}} \
					 ${{+path}} x$PATH x$path; }}; h() {{ local PATH=/cc; }}; g; {show}"
				),
				"g 1 0 x x\n1 0 x/aa x\n".to_owned(),
			),
			(
				format!("PATH=/aa; unset PATH; g() {{ local PATH=/cc; }}; g; p; print st=$?; {show}"),
				"st=127\n1 0 x x\n".to_owned(),
			),
			(
				format!("PATH=/aa; unset PATH; g() {{ local PATH=/cc; path=(/bb); }}; g; {show}"),
				"1 1 x x\n".to_owned(),
			),
		];
		let seen: Vec<String> = cases
			.iter()
			.map(|(src, _)| zsh_search(&fs, platform, src).0)
			.collect();
		let want: Vec<String> = cases.iter().map(|(_, out)| out.clone()).collect();
		assert_eq!(seen, want, "three controls, then the scalar set and empty, on {platform:?}");
	}
}

/// zsh 5.9 keeps the special of a tie's scalar through a global `unset`,
/// so a function's `local` of it is a new special (`${(t)}` is
/// `scalar-local-tied-special`) for `PATH` and for every other tie that
/// holds its own value (`FPATH`, `CDPATH`, `MANPATH`), after `unset` of
/// either side, with or without a value, and in a second call; its array
/// stays unset in the function (`${+path}` is 0, `$path` empty), through
/// `PATH=/bb` there and in a function it calls. A global `FPATH` that
/// `typeset -h` hid stays hidden through the unset, so `local FPATH` is an
/// ordinary local (`scalar-local`, and unset after it) and `local +h
/// FPATH` the special (set and empty after it); an assignment sets it
/// again with its `-h` (`scalar-tied-hide-special`). `local +h PATH` over
/// a hidden unset `PATH` is the special with its array unset too. The
/// join made these locals ordinary (`scalar-local`) or left the array set
/// (`x/cc 1`). The controls: over a set `PATH` and a set `FPATH` the array
/// follows the local. One assertion holds every case.
#[test]
fn a_zsh_tie_local_over_an_unset_scalar_is_the_special_and_its_array_stays_unset() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let cases = [
			// Controls.
			("PATH=/aa; g() { local PATH=/cc; print -r -- g ${+path} x$path; }; g", "g 1 x/cc\n"),
			(
				"FPATH=/aa; g() { local FPATH=/cc; print -r -- ${+fpath} x$fpath; }; g; print -r -- \
				 x$FPATH",
				"1 x/cc\nx/aa\n",
			),
			// The special, its array unset in the function.
			(
				"PATH=/aa; unset PATH; g() { local PATH=/cc; print -r -- g ${+path} x$path; }; g",
				"g 0 x\n",
			),
			(
				"PATH=/aa; unset PATH; g() { local PATH=/cc; PATH=/bb; print -r -- g ${+path} x$path; \
				 }; g",
				"g 0 x\n",
			),
			(
				"PATH=/aa; unset PATH; g() { local PATH=/cc; h; print -r -- g ${+path}; }; h() { \
				 local PATH=/bb; print -r -- h x$path ${+path}; }; g",
				"h x 0\ng 0\n",
			),
			(
				"PATH=/aa; unset path; g() { local PATH=/cc; print -r -- ${(t)PATH} x$path ${+path}; \
				 }; g",
				"scalar-local-tied-special x 0\n",
			),
			(
				"FPATH=/aa; unset FPATH; g() { local FPATH=/cc; print -r -- ${(t)FPATH} ${+fpath}; }; \
				 g; g; print -r -- ${+FPATH} ${+fpath}",
				"scalar-local-tied-special 0\nscalar-local-tied-special 0\n1 0\n",
			),
			(
				"CDPATH=/aa; unset cdpath; g() { local CDPATH=/cc; print -r -- ${(t)CDPATH} \
				 ${+cdpath}; }; g; print -r -- ${+CDPATH} ${+cdpath}",
				"scalar-local-tied-special 0\n1 0\n",
			),
			(
				"MANPATH=/aa; unset MANPATH; g() { local MANPATH; print -r -- ${(t)MANPATH} \
				 ${+MANPATH} ${+manpath}; }; g; print -r -- ${+MANPATH} ${+manpath}",
				"scalar-local-tied-special 1 0\n1 0\n",
			),
			// A hidden global stays hidden through the unset.
			(
				"FPATH=/aa; typeset -h FPATH; unset FPATH; g() { local FPATH=/cc; print -r -- \
				 ${(t)FPATH}; }; g; print -r -- ${+FPATH} ${+fpath}",
				"scalar-local\n0 0\n",
			),
			(
				"FPATH=/aa; typeset -h FPATH; unset FPATH; g() { local +h FPATH=/cc; }; g; print -r \
				 -- ${+FPATH} ${+fpath}",
				"1 0\n",
			),
			(
				"FPATH=/aa; typeset -h FPATH; unset FPATH; FPATH=/bb; print -r -- ${(t)FPATH}",
				"scalar-tied-hide-special\n",
			),
			(
				"PATH=/aa; typeset -h PATH; unset PATH; g() { local +h PATH=/cc; print -r -- \
				 ${(t)PATH} x$path ${+path}; }; g; print -r -- ${+PATH} ${+path}",
				"scalar-local-tied-special x 0\n1 0\n",
			),
		];
		let seen: Vec<String> = cases
			.iter()
			.map(|(src, _)| zsh_search(&fs, platform, src).0)
			.collect();
		let want: Vec<String> = cases.iter().map(|(_, out)| (*out).to_owned()).collect();
		assert_eq!(
			seen, want,
			"two controls, then the special with its array unset, on {platform:?}"
		);
	}
}

/// At the top level zsh's `typeset` (or `local`, `readonly`) of a tie's
/// scalar over an unset one sets the special itself, no ordinary
/// parameter: zsh 5.9's `FPATH=$A; unset FPATH; typeset FPATH=$C; print
/// ${(t)FPATH}` prints `scalar-tied-special`, and so does the join. The
/// rule for a function's local (an ordinary local where no new special is
/// made) must not apply there, where no local is made; applied, it gave
/// `scalar` and `scalar-readonly`. The control: over a set `FPATH`. One
/// assertion holds every case.
#[test]
fn a_zsh_typeset_at_the_top_level_over_an_unset_tie_scalar_sets_the_special() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let cases = [
			// Control.
			(
				"FPATH=/aa; typeset FPATH=/cc; print -r -- ${(t)FPATH} $fpath",
				"scalar-tied-special /cc\n",
			),
			(
				"FPATH=/aa; unset FPATH; typeset FPATH=/cc; print -r -- ${(t)FPATH} ${(t)fpath} $fpath",
				"scalar-tied-special array-tied-special /cc\n",
			),
			(
				"CDPATH=/aa; unset cdpath; local CDPATH=/cc; print -r -- ${(t)CDPATH} $cdpath",
				"scalar-tied-special /cc\n",
			),
			(
				"MANPATH=/aa; unset MANPATH; readonly MANPATH=/cc; print -r -- ${(t)MANPATH}",
				"scalar-readonly-tied-special\n",
			),
		];
		let seen: Vec<String> = cases
			.iter()
			.map(|(src, _)| zsh_search(&fs, platform, src).0)
			.collect();
		let want: Vec<String> = cases.iter().map(|(_, out)| (*out).to_owned()).collect();
		assert_eq!(seen, want, "a control, then the special set again, on {platform:?}");
	}
}

/// zsh 5.9 keeps the node of every plain special, set or not, so a
/// function's local of one that was never set (`COLUMNS`, `LINES`,
/// `FUNCNEST`, `LC_ALL`, `TERMINFO`) is a new special with its type:
/// `f() { local COLUMNS=3+4; print $COLUMNS ${(t)COLUMNS}; }; f` prints `7
/// integer-local-special`, and a function `f` calls reads the same. The
/// shell keeps no binding of such a special, so the rule for an ordinary
/// local (no new special made) must not apply; applied, it gave `3+4
/// scalar-local`. The controls: `local -h COLUMNS` (ordinary, `3+4
/// scalar-local-hide`), a local over a set `HOME`, and over a `COLUMNS`
/// that `unset` left unset. One assertion holds every case.
#[test]
fn a_zsh_local_of_a_plain_special_never_set_is_the_special() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let cases = [
			// Controls.
			(
				"f() { local -h COLUMNS=3+4; print -r -- $COLUMNS ${(t)COLUMNS}; }; f",
				"3+4 scalar-local-hide\n",
			),
			("HOME=/aa; f() { local HOME=/cc; print -r -- ${(t)HOME}; }; f", "scalar-local-special\n"),
			(
				"COLUMNS=5; unset COLUMNS; f() { local COLUMNS=3+4; print -r -- $COLUMNS \
				 ${(t)COLUMNS}; }; f",
				"7 integer-local-special\n",
			),
			// Never set.
			(
				"f() { local COLUMNS=3+4; print -r -- $COLUMNS ${(t)COLUMNS}; }; f",
				"7 integer-local-special\n",
			),
			(
				"unset LINES; f() { local LINES=2*3; print -r -- $LINES ${(t)LINES}; }; f",
				"6 integer-local-special\n",
			),
			(
				"f() { local FUNCNEST=1+1; print -r -- $FUNCNEST ${(t)FUNCNEST}; }; f",
				"2 integer-local-special\n",
			),
			("f() { local LC_ALL=C; print -r -- ${(t)LC_ALL}; }; f", "scalar-local-special\n"),
			("f() { local TERMINFO=/aa; print -r -- ${(t)TERMINFO}; }; f", "scalar-local-special\n"),
			(
				"g() { print -r -- $COLUMNS ${(t)COLUMNS}; }; f() { local COLUMNS=2+2; g; }; f",
				"4 integer-local-special\n",
			),
		];
		let seen: Vec<String> = cases
			.iter()
			.map(|(src, _)| zsh_search(&fs, platform, src).0)
			.collect();
		let want: Vec<String> = cases.iter().map(|(_, out)| (*out).to_owned()).collect();
		assert_eq!(seen, want, "three controls, then the special, on {platform:?}");
	}
}

/// zsh 5.9 unsets the global `path` with its partner when one side of the
/// tie is unset under a function's special `local PATH` (the array has no
/// local): after `f() { local PATH=$B; unset path; }; f`, `PATH` is `$A`
/// again and `path` stays unset (`${+path}` is 0, `$parameters` has no
/// `path`, `typeset -p path` prints nothing), through `PATH=$C`, `PATH+=…`,
/// `export PATH`, a search (`p` runs `$A/p`), a `hash` pin, `typeset -U
/// path`, a second `f`, and a function's `local PATH` or `local path`
/// (which sees `path` unset, or its own), also a new `local PATH=$C` over
/// an unset `PATH`, or over a caller's local `PATH` unset by `unset path`
/// (zsh `createparam` revives only an array of its own level). `unset
/// PATH` in `f` does the same. `typeset -p PATH` still shows the array's
/// value, `path=( $A )`, as zsh's getter of `path` reads `PATH`.
/// `path+=($C)` sets it again from the value it still holds (`$A:$C`).
/// The engine set `path` again with `PATH` (`1 1 x$A x$A`). The
/// controls: `path=($C)` sets both; inside `f` both read unset; `unset
/// PATH` then `PATH=$C` sets both; a `local -h PATH` leaves both unset
/// after `f`; a `local path=($B)` with `unset PATH` gives both back. One
/// assertion holds every case.
#[test]
fn a_zsh_unset_of_one_tie_side_under_a_local_path_leaves_the_global_array_unset() {
	let fs = search_fs();
	let show = "print -r -- ${+PATH} ${+path} x$PATH x$path";
	for platform in [Platform::Linux, Platform::Windows] {
		let sep = if platform == Platform::Windows {
			';'
		} else {
			':'
		};
		let run = |src: &str| {
			let src = format!("PATH=/aa; f() {{ local PATH=/bb; unset path; }}; {src}");
			zsh_search(&fs, platform, &src)
		};
		let cases = [
			// Controls.
			(format!("f; path=(/cc); {show}"), "1 1 x/cc x/cc\n".to_owned(), vec![]),
			(
				format!("g() {{ local PATH=/bb; unset path; {show}; }}; g"),
				"0 0 x x\n".to_owned(),
				vec![],
			),
			(
				format!("f; unset PATH; {show}; PATH=/cc; {show}"),
				"0 0 x x\n1 1 x/cc x/cc\n".to_owned(),
				vec![],
			),
			(
				format!("g() {{ local -h PATH=/bb; unset path; }}; g; {show}"),
				"0 0 x x\n".to_owned(),
				vec![],
			),
			(
				format!("g() {{ local path=(/bb); unset PATH; }}; g; {show}"),
				"1 1 x/aa x/aa\n".to_owned(),
				vec![],
			),
			// Left unset.
			(format!("f; {show}"), "1 0 x/aa x\n".to_owned(), vec![]),
			(format!("f; PATH=/cc; {show}"), "1 0 x/cc x\n".to_owned(), vec![]),
			(format!("f; PATH+='{sep}/cc'; {show}"), format!("1 0 x/aa{sep}/cc x\n"), vec![]),
			(format!("f; export PATH; {show}"), "1 0 x/aa x\n".to_owned(), vec![]),
			(format!("f; p; {show}"), "1 0 x/aa x\n".to_owned(), vec!["/aa/p"]),
			(format!("f; hash p=/cc/p; p; {show}"), "1 0 x/aa x\n".to_owned(), vec!["/cc/p"]),
			(format!("f; typeset -U path; {show}"), "1 0 x/aa x\n".to_owned(), vec![]),
			(format!("f; f; {show}"), "1 0 x/aa x\n".to_owned(), vec![]),
			(
				format!(
					"f; typeset -p path; print st=$?; print -l ${{(k)parameters[(I)path]}}; {show}"
				),
				"st=0\n\n1 0 x/aa x\n".to_owned(),
				vec![],
			),
			(
				format!("f; g() {{ local path=(/bb); print -r -- ${{+path}} $path; }}; g; {show}"),
				"1 /bb\n1 0 x/aa x\n".to_owned(),
				vec![],
			),
			(
				format!("f; g() {{ local PATH=/bb; print -r -- ${{+path}} $path; }}; g; {show}"),
				"0\n1 0 x/aa x\n".to_owned(),
				vec![],
			),
			(
				format!("g() {{ local PATH=/bb; unset PATH; }}; g; {show}"),
				"1 0 x/aa x\n".to_owned(),
				vec![],
			),
			(
				format!(
					"f; unset PATH; g() {{ local PATH=/cc; print -r -- ${{+path}} x$path; }}; g; {show}"
				),
				"0 x\n1 0 x x\n".to_owned(),
				vec![],
			),
			(
				format!(
					"g() {{ local PATH=/bb; unset path; h; }}; h() {{ local PATH=/cc; print -r -- \
					 ${{+path}} x$path; }}; g; {show}"
				),
				"0 x\n1 0 x/aa x\n".to_owned(),
				vec![],
			),
			(
				format!("f; t=$(typeset -p PATH); print -r -- ${{t#* -T }}; {show}"),
				"PATH path=( /aa )\n1 0 x/aa x\n".to_owned(),
				vec![],
			),
			(format!("f; path+=(/cc); {show}"), format!("1 1 x/aa{sep}/cc x/aa /cc\n"), vec![]),
		];
		let seen: Vec<(String, Vec<String>)> = cases.iter().map(|(src, ..)| run(src)).collect();
		let want: Vec<(String, Vec<String>)> = cases
			.iter()
			.map(|(_, out, ran)| (out.clone(), files(ran)))
			.collect();
		assert_eq!(seen, want, "five controls, then the global `path` left unset, on {platform:?}");
	}
}

/// zsh 5.9's setter of a special tie's scalar splits the value it stores
/// (`colonsplit`), so an empty scalar is one empty word: `PATH=` makes
/// `path` `( '' )`, as `path=('')` does, and only `path=()` leaves it with
/// none. So for every special tie (`PATH`, `FPATH`, `CDPATH`, `MANPATH`,
/// `MODULE_PATH`, `MAILPATH`, `PSVAR`, `FIGNORE`, `WATCH`) after an
/// assignment (plain, `export`, `typeset`, `+=`, `read`, `${X::=}`, a
/// subscript), a function's `local X`, a prefix assignment and an `unset`,
/// and when a scope that bound the scalar ends (zsh puts the value back
/// through the setter, also over `path=()`); and for a `typeset -T` pair.
/// A local hiding the special (`local -h`) sets nothing. After `unset
/// WATCH` a function's `local WATCH` leaves `WATCH` unset, so `watch+=(b)`
/// is one word. The join kept only the scalar and read an empty one as no
/// word (`${#path}` was 0). The controls (`x=()`, `x=('' '')`, `X=:`,
/// `x=(''); x=()`, the hidden locals, a first `typeset -T`) read the same
/// at the join. One assertion per platform holds every case.
#[test]
fn an_empty_zsh_tie_scalar_is_one_empty_word() {
	// `@X@`/`@x@`: the tie's scalar and array; `@S@`: its separator.
	const SHOW: &str = r#"print -r -- ${#@x@} "<${(j:,:)@x@}>" "<$@X@>""#;
	const SPECIAL: [(&str, &str); 27] = [
		("@x@=(); @show@", "0 <> <>\n"),
		("@X@=; @show@", "1 <> <>\n"),
		("@x@=(''); @show@", "1 <> <>\n"),
		("@x@=('' ''); @show@", "2 <,> <@S@>\n"),
		("@X@=@S@; @show@", "2 <,> <@S@>\n"),
		("@x@=(''); @x@=(); @show@", "0 <> <>\n"),
		("@x@=(); @X@=; @show@", "1 <> <>\n"),
		("@X@=; @x@+=(b); @show@", "2 <,b> <@S@b>\n"),
		("@x@=(); export @X@=; @show@", "1 <> <>\n"),
		("@x@=(); typeset @X@=; @show@", "1 <> <>\n"),
		("@X@=/a; f() { local @X@=; @show@; }; f; @show@", "1 <> <>\n1 </a> </a>\n"),
		("@x@=(); f() { local @X@; @show@; }; f; @show@", "1 <> <>\n1 <> <>\n"),
		("@x@=(); f() { local @X@=/y; }; f; @show@", "1 <> <>\n"),
		("@X@=; f() { local @x@; @show@; }; f; @show@", "0 <> <>\n1 <> <>\n"),
		("@X@=; f() { local @X@; @x@=(); }; f; @show@", "1 <> <>\n"),
		("@x@=(); f() { local -h @X@=; @show@; }; f; @show@", "0 <> <>\n0 <> <>\n"),
		("@X@=; f() { local -h @X@=/y; @x@=(); }; f; @show@", "0 <> <>\n"),
		("@X@=/a; unset @X@; @X@=; @show@", "1 <> <>\n"),
		("g() { @show@; }; @x@=(); @X@= g; @show@", "1 <> <>\n1 <> <>\n"),
		("g() { :; }; @x@=(); @X@=/y g; @show@", "1 <> <>\n"),
		("@x@=(); @X@= true; @show@", "1 <> <>\n"),
		("@x@=(); (@X@=; @show@); @show@", "1 <> <>\n0 <> <>\n"),
		("@x@=(); @x@[1]=; @show@", "1 <> <>\n"),
		("@x@=(); @X@+=; @show@", "1 <> <>\n"),
		("@x@=(); print -r -- '' | read @X@; @show@", "1 <> <>\n"),
		("@x@=(); : ${@X@::=}; @show@", "1 <> <>\n"),
		("unset @X@; f() { local @X@=/c; }; f; @x@+=(b); @show@", "2 <,b> <@S@b>\n"),
	];
	const USER: [(&str, &str); 13] = [
		("typeset -T @X@ @x@; @show@", "0 <> <>\n"),
		("typeset -T @X@ @x@; @X@=; @show@", "1 <> <>\n"),
		("typeset -T @X@ @x@; @x@=(''); @show@", "1 <> <>\n"),
		("typeset -T @X@ @x@; @X@=@S@; @show@", "2 <,> <@S@>\n"),
		("typeset -T @X@ @x@; @x@=(); @X@=; @show@", "1 <> <>\n"),
		("typeset -T @X@ @x@; @X@=; @x@+=(b); @show@", "2 <,b> <@S@b>\n"),
		("typeset -T @X@ @x@; @x@=(); export @X@=; @show@", "1 <> <>\n"),
		("typeset -T @X@ @x@; @x@=(); typeset @X@=; @show@", "1 <> <>\n"),
		("@X@=; typeset -T @X@ @x@; @show@", "1 <> <>\n"),
		("typeset -T @X@= @x@; @show@", "1 <> <>\n"),
		("typeset -UT @X@ @x@; @X@=@S@; @show@", "1 <> <>\n"),
		("typeset -T @X@ @x@; f() { local -T @X@ @x@; @X@=; @show@; }; f", "1 <> <>\n"),
		("typeset -T @X@ @x@; @x@=(); @X@+=; @show@", "1 <> <>\n"),
	];
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let (mut seen, mut want) = (Vec::new(), Vec::new());
		let ties = [
			("PATH", "path"),
			("FPATH", "fpath"),
			("CDPATH", "cdpath"),
			("MANPATH", "manpath"),
			("MODULE_PATH", "module_path"),
			("MAILPATH", "mailpath"),
			("PSVAR", "psvar"),
			("FIGNORE", "fignore"),
			("WATCH", "watch"),
		];
		for (scalar, array) in ties {
			let dirs = matches!(scalar, "PATH" | "FPATH" | "CDPATH" | "MANPATH" | "MODULE_PATH");
			let sep = if dirs && platform == Platform::Windows {
				";"
			} else {
				":"
			};
			let fill = |t: &str| {
				t.replace("@show@", SHOW)
					.replace("@X@", scalar)
					.replace("@x@", array)
					.replace("@S@", sep)
			};
			for (src, out) in SPECIAL {
				let out = if array == "watch" && src.starts_with("unset") {
					"1 <b> <>\n"
				} else {
					out
				};
				seen.push((fill(src), zsh_search(&fs, platform, &fill(src)).0));
				want.push((fill(src), fill(out)));
			}
		}
		for (src, out) in USER {
			let fill = |t: &str| {
				t.replace("@show@", SHOW)
					.replace("@X@", "FOO")
					.replace("@x@", "foo")
					.replace("@S@", ":")
			};
			seen.push((fill(src), zsh_search(&fs, platform, &fill(src)).0));
			want.push((fill(src), fill(out)));
		}
		assert_eq!(seen, want, "an empty tie scalar and its controls, on {platform:?}");
	}
}

/// zsh 5.9 imports a special tie's scalar through its setter, so an empty
/// one in the environment is one empty word (`${#cdpath}` is 1), and `:`
/// is two. zsh never imports `MODULE_PATH` or `WATCH`: `module_path` keeps
/// its one directory and `watch` stays empty. The join read an empty
/// imported scalar as no word. The controls: with nothing imported the
/// lists are zsh's defaults, and `:` is two words at the join too.
#[test]
fn an_empty_zsh_tie_scalar_from_the_environment_is_one_empty_word() {
	let names = ["PATH", "FPATH", "CDPATH", "MANPATH", "MAILPATH", "PSVAR", "FIGNORE", "WATCH"];
	let src = "print -r -- ${#path} ${#fpath} ${#cdpath} ${#manpath} ${#mailpath} ${#psvar} \
	           ${#fignore} ${#watch} ${#module_path}";
	for platform in [Platform::Linux, Platform::Windows] {
		// `Some(true)`: each name's separator; `Some(false)`: empty.
		let run = |value: Option<bool>| {
			let sep = |n: &str| {
				let dirs = matches!(n, "PATH" | "FPATH" | "CDPATH" | "MANPATH");
				if dirs && platform == Platform::Windows {
					";"
				} else {
					":"
				}
			};
			let env = match value {
				Some(two) => names
					.iter()
					.map(|n| (BString::from(*n), BString::from(if two { sep(n) } else { "" })))
					.collect(),
				None => Vec::new(),
			};
			let init =
				ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), env, ..ShellInit::default() };
			let cfg = EngineConfig { platform, ..EngineConfig::default() };
			let mut rig = Rig::with_config(FakeHost::new(), init, cfg);
			rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned()
		};
		let seen = [run(None), run(Some(true)), run(Some(false))];
		let want = ["4 3 0 0 0 0 0 0 1\n", "2 2 2 2 2 2 2 0 1\n", "1 1 1 1 1 1 1 0 1\n"];
		assert_eq!(seen, want, "the defaults, `:` and an empty value imported, on {platform:?}");
	}
}

/// zsh 5.9's `unset` of one side of a special tie whose partner a
/// function's local hides (`f() { local -h PATH=$C; unset path; }; f`,
/// or `local -h path=($C); unset PATH`) walks past that ordinary local to
/// the partner's global special, unsets it and unlinks it: when the local
/// ends no partner is left, and its name is an ordinary parameter from
/// then on. `PATH=$A` after it makes an ordinary `scalar` that no search
/// reads (`p` is not found, a `hash` pin stays through it, `typeset -p`
/// shows `typeset PATH=$A`, a later `local PATH` is ordinary), while
/// `path`, still special, sets the search (`path=($B)` runs `$B/p`). The
/// other way round `PATH` stays special and `path` is ordinary. The
/// engine put the global partner back as the special. The controls: the
/// `unset path` at the top level and in a function without the hiding
/// local, inside `f` before the local ends, and under a special local
/// `PATH` of a function `f` calls. The answers are zsh 5.9's, with the
/// same files; where zsh's `p` printed its directory, the engine's list
/// of started files names it. One assertion holds every case.
#[test]
fn a_zsh_unset_of_a_tie_side_past_a_hidden_local_drops_its_partner() {
	let fs = search_fs();
	let d = "PATH=/aa; f() { local -h PATH=/cc; unset path; }; f; ";
	let s = "PATH=/aa; f() { local -h path=(/cc); unset PATH; }; f; ";
	let cases: [(String, &str, &[&str]); 21] = [
		// Controls.
		("PATH=/aa; unset path; hash p=/bb/p; g() { local PATH; hash; }; g".into(), "", &[]),
		(
			"PATH=/aa; f() { unset path; }; f; hash p=/bb/p; g() { local PATH; hash; }; g".into(),
			"",
			&[],
		),
		(
			"PATH=/aa; f() { local -h PATH=/cc; unset path; print -r -- ${+PATH} $PATH ${+path} \
			 ${(t)path}; }; f"
				.into(),
			"1 /cc 0\n",
			&[],
		),
		(
			"PATH=/aa; f() { local -h PATH=/cc; g; print -r -- ${+PATH} $PATH; }; g() { local \
			 PATH=/dd; unset path; }; f; print -r -- ${+PATH} ${+path}"
				.into(),
			"1 /cc\n0 0\n",
			&[],
		),
		// The partner is gone.
		(format!("{d}print -r -- ${{+PATH}} ${{+path}} ${{(t)PATH}} ${{(t)path}}"), "0 0\n", &[]),
		(
			format!("{d}PATH=/aa; print -r -- ${{(t)PATH}}; p; print -r -- st=$?"),
			"scalar\nst=127\n",
			&[],
		),
		(
			format!("{d}(PATH=/aa; print -r -- ${{(t)PATH}}; p; print -r -- st=$?)"),
			"scalar\nst=127\n",
			&[],
		),
		(
			format!(
				"{d}hash p=/bb/p; g() {{ local PATH; print -r -- ${{(t)PATH}}; hash; }}; g; hash; \
				 print -r -- ${{+PATH}} ${{+path}}"
			),
			"scalar-local\np=/bb/p\np=/bb/p\n0 0\n",
			&[],
		),
		(
			format!("{d}PATH=/aa; hash p=/bb/p; PATH=/cc; hash; unset PATH; hash"),
			"p=/bb/p\np=/bb/p\n",
			&[],
		),
		(format!("{d}export PATH=/aa; print -r -- ${{(t)PATH}}"), "scalar-export\n", &[]),
		(
			format!(
				"{d}typeset PATH=/bb; print -r -- ${{(t)PATH}}; local PATH=/cc; print -r -- \
				 ${{(t)PATH}}"
			),
			"scalar\nscalar\n",
			&[],
		),
		(
			format!("{d}PATH=/aa; typeset -p PATH; unset PATH; PATH=/bb; print -r -- ${{(t)PATH}}"),
			"typeset PATH=/aa\nscalar\n",
			&[],
		),
		(
			format!(
				"{d}print -r -- ${{(k)parameters[(I)PATH]}} ${{(k)parameters[(I)path]}} \
				 ${{parameters[path]}}"
			),
			"\n",
			&[],
		),
		(
			"PATH=/aa; typeset -h PATH; f() { local -h PATH=/cc; unset path; }; f; PATH=/aa; print \
			 -r -- ${(t)PATH} ${+path}; p; print -r -- st=$?"
				.into(),
			"scalar 0\nst=127\n",
			&[],
		),
		(
			"FPATH=/aa; f() { local -h FPATH=/cc; unset fpath; }; f; print -r -- ${+FPATH} \
			 ${+fpath}; FPATH=/bb; print -r -- ${(t)FPATH} x$fpath"
				.into(),
			"0 0\nscalar x\n",
			&[],
		),
		// `path` stays special and sets the search.
		(
			"PATH=/aa; f() { local -h PATH=/cc; unset path; path=(/bb); }; f; print -r -- ${+PATH} \
			 ${+path} x$PATH; p"
				.into(),
			"0 1 x\n",
			&["/bb/p"],
		),
		(
			format!(
				"{d}PATH=/aa; print -r -- ${{#path}} ${{+path}}; path+=(/bb); print -r -- $PATH \
				 $path; p"
			),
			"0 0\n/aa /bb\n",
			&["/bb/p"],
		),
		// The other way round.
		(
			format!("{s}print -r -- ${{+PATH}} ${{+path}} ${{(t)PATH}} ${{(t)path}} x$PATH"),
			"0 0 x\n",
			&[],
		),
		(
			format!(
				"{s}path=(/bb); print -r -- ${{(t)path}} ${{+PATH}} x$PATH; PATH=/aa; print -r -- \
				 ${{(t)path}} $path; p"
			),
			"array 0 x\narray /bb\n",
			&["/aa/p"],
		),
		(
			format!("{s}hash p=/bb/p; g() {{ local path; print -r -- ${{(t)path}}; hash; }}; g; hash"),
			"scalar-local\np=/bb/p\np=/bb/p\n",
			&[],
		),
		(format!("{s}PATH=/aa; p; print -r -- st=$? ${{+path}} ${{#path}}"), "st=0 0 0\n", &[
			"/aa/p",
		]),
	];
	for platform in [Platform::Linux, Platform::Windows] {
		let seen: Vec<(String, Vec<String>)> = cases
			.iter()
			.map(|(src, ..)| zsh_search(&fs, platform, src))
			.collect();
		let want: Vec<(String, Vec<String>)> = cases
			.iter()
			.map(|(_, out, ran)| ((*out).to_owned(), files(ran)))
			.collect();
		assert_eq!(seen, want, "four controls, then the partner dropped, on {platform:?}");
	}
}

/// zsh 5.9 keeps `typeset -h path` on the global array as on any special
/// (`PM_HIDE` on its node), so a function's `local path` is no new special
/// but an ordinary local: `PATH=$A; typeset -h path; f() { local
/// path=($C); print ${(t)path} $PATH; }; f` prints `array-local $A`, the
/// search reads past it (`p` runs a `hash` pin, which stays), `local path`
/// with no value is a `scalar-local`, and `${(t)path}` shows `-hide`
/// (`typeset -p path` does not). `typeset -g path=(…)` and `path=(…)`
/// set the special, and keep the mark. The engine made the new special
/// (`array-local-tied-special`, the pin gone). The controls: `typeset +h
/// path` takes the mark off, and `local PATH` is the special (zsh reads
/// the scalar's own mark there). One assertion holds every case.
#[test]
fn a_zsh_typeset_h_on_the_global_path_makes_a_local_path_ordinary() {
	let fs = search_fs();
	let h = "PATH=/aa; typeset -h path; ";
	let cases: [(String, &str, &[&str]); 12] = [
		// Controls.
		(
			format!(
				"{h}typeset +h path; print -r -- ${{(t)path}}; hash p=/bb/p; f() {{ local path=(/cc); \
				 print -r -- ${{(t)path}}; hash; }}; f; hash"
			),
			"array-tied-special\narray-local-tied-special\n",
			&[],
		),
		(
			format!(
				"{h}hash p=/bb/p; f() {{ local PATH=/cc; print -r -- ${{(t)PATH}} ${{(t)path}}; hash; \
				 }}; f; hash"
			),
			"scalar-local-tied-special array-tied-hide-special\n",
			&[],
		),
		// The mark.
		(
			format!(
				"{h}typeset -p path; print -r -- ${{(t)path}}; path=(/bb); print -r -- ${{(t)path}}"
			),
			"typeset -aT PATH path=( /aa )\narray-tied-hide-special\narray-tied-hide-special\n",
			&[],
		),
		(
			format!(
				"{h}hash p=/bb/p; f() {{ local path=(/cc); print -r -- ${{(t)path}} $PATH; hash; p; \
				 local +h path; print -r -- ${{(t)path}}; }}; f; hash"
			),
			"array-local /aa\np=/bb/p\narray-local\np=/bb/p\n",
			&["/bb/p"],
		),
		(
			format!(
				"{h}hash p=/bb/p; f() {{ local path; print -r -- ${{(t)path}} ${{#path}}; path=(/cc); \
				 hash; }}; f; hash"
			),
			"scalar-local 0\np=/bb/p\np=/bb/p\n",
			&[],
		),
		(
			format!(
				"{h}hash p=/bb/p; f() {{ local -a path; path=(/cc); print -r -- ${{(t)path}}; hash; \
				 }}; f; hash"
			),
			"array-local\np=/bb/p\np=/bb/p\n",
			&[],
		),
		(
			format!("{h}unset path; hash p=/bb/p; f() {{ local path; hash; }}; f; hash"),
			"p=/bb/p\np=/bb/p\n",
			&[],
		),
		(
			"FPATH=/aa; typeset -h fpath; f() { local fpath=(/cc); print -r -- ${(t)fpath} $FPATH; \
			 }; f; print -r -- ${(t)fpath}"
				.into(),
			"array-local /aa\narray-tied-hide-special\n",
			&[],
		),
		(
			"PATH=/aa; typeset -h PATH path; print -r -- ${(t)path}".into(),
			"array-tied-hide-special\n",
			&[],
		),
		(
			"PATH=/aa; typeset -hU path; path=(/bb /bb); print -r -- ${(t)path} $path".into(),
			"array-tied-unique-hide-special /bb\n",
			&[],
		),
		(
			format!(
				"{h}hash p=/bb/p; f() {{ typeset -g path=(/cc); hash; }}; f; print -r -- ${{(t)path}}"
			),
			"array-tied-hide-special\n",
			&[],
		),
		(
			format!("{h}hash p=/bb/p; path=(/cc); hash; print -r -- ${{(t)path}}"),
			"array-tied-hide-special\n",
			&[],
		),
	];
	for platform in [Platform::Linux, Platform::Windows] {
		let seen: Vec<(String, Vec<String>)> = cases
			.iter()
			.map(|(src, ..)| zsh_search(&fs, platform, src))
			.collect();
		let want: Vec<(String, Vec<String>)> = cases
			.iter()
			.map(|(_, out, ran)| ((*out).to_owned(), files(ran)))
			.collect();
		assert_eq!(seen, want, "two controls, then the local ordinary, on {platform:?}");
	}
}

/// zsh 5.9's `local` of a read-only computed special (`status`, `ARGC`,
/// `ZSH_SUBSHELL`, `TTYIDLE`, `PPID`) makes a local of the function's
/// level (`newspecial` sets `pm->level`, and keeps only `PM_READONLY`):
/// `${(t)status}` and `$parameters[status]` show
/// `integer-local-readonly-special` there and in a function it calls,
/// `typeset ZSH_SUBSHELL` prints its value, a second `local status`
/// prints `status=0`, and `typeset -p status` lists it. The engine showed
/// the global special (no `-local`, nothing printed). The controls: a
/// writable computed special (`EGID`), `$?` after the local ends, the
/// top-level `typeset -p` that lists none of them, and `unset` of the
/// local, which fails. The printed base is left out: zsh 5.9 prints
/// `typeset -i10 -r status=0`, and `-i10 -r` becomes `-ir`, the form
/// without a base. One assertion holds every case.
#[test]
fn a_zsh_local_of_a_read_only_special_is_a_local() {
	let fs = search_fs();
	let cases: [(&str, &str); 9] = [
		// Controls.
		("f() { local EGID; print -r -- ${(t)EGID}; }; f", "integer-local-special\n"),
		("f() { local status; false; }; f; print -r -- $?", "1\n"),
		("typeset -p PPID status ZSH_SUBSHELL; print -r -- end", "end\n"),
		(
			"f() { local status; unset status; print -r -- st=$?; }; f 2>&1",
			"f: read-only variable: status\n",
		),
		// The local.
		(
			"f() { local status; print -r -- ${(t)status} $parameters[status]; }; f; print -r -- \
			 ${(t)status} $parameters[status]",
			"integer-local-readonly-special integer-local-readonly-special\ninteger-readonly-special \
			 integer-readonly-special\n",
		),
		(
			"f() { local ARGC ZSH_SUBSHELL TTYIDLE PPID; print -r -- ${(t)ARGC} ${(t)ZSH_SUBSHELL} \
			 ${(t)TTYIDLE} ${(t)PPID}; }; f",
			"integer-local-readonly-special integer-local-readonly-special \
			 integer-local-readonly-special integer-local-readonly-special\n",
		),
		(
			"f() { local status; g; }; g() { print -r -- ${(t)status}; }; f",
			"integer-local-readonly-special\n",
		),
		(
			"f() { local ZSH_SUBSHELL; typeset ZSH_SUBSHELL; local -r status; local status; }; f",
			"ZSH_SUBSHELL=0\nstatus=0\n",
		),
		(
			"f() { local status; x=$(typeset -p status); print -r -- ${x/-i10 -/-i}; }; f",
			"typeset -ir status=0\n",
		),
	];
	for platform in [Platform::Linux, Platform::Windows] {
		let seen: Vec<String> = cases
			.iter()
			.map(|(src, _)| zsh_search(&fs, platform, src).0)
			.collect();
		let want: Vec<String> = cases.iter().map(|(_, out)| (*out).to_owned()).collect();
		assert_eq!(seen, want, "four controls, then the local, on {platform:?}");
	}
}

/// zsh 5.9 reports a value for a function's local of a read-only special
/// (`local -r PPID=3`, `local status=3`, `typeset -r PPID=3`) in the
/// special's set function, after `typeset_single` made the local and
/// returned it: the command line is abandoned, but the status stays 0, so
/// `f() { local -r PPID=3; }; f` exits 0 with `f: read-only variable:
/// PPID`. The engine exited 1. The controls: a read-only ordinary local
/// and a read-only global, which `typeset_single` itself refuses (status
/// 1). One assertion holds every case.
#[test]
fn a_value_for_a_zsh_read_only_special_local_abandons_the_line_with_status_0() {
	let fs = search_fs();
	let cases: [(&str, i32, &str); 5] = [
		// Controls.
		(
			"f() { local -r x=1; local x=2; print -r -- in; }; f; print -r -- after",
			1,
			"f: read-only variable: x\n",
		),
		(
			"readonly x=1; f() { x=2; print -r -- in; }; f; print -r -- after",
			1,
			"f: read-only variable: x\n",
		),
		// Status 0.
		(
			"f() { local -r PPID=3; print -r -- in; }; f; print -r -- after",
			0,
			"f: read-only variable: PPID\n",
		),
		(
			"false; f() { local status=3; print -r -- in; }; f; print -r -- after",
			0,
			"f: read-only variable: status\n",
		),
		("f() { typeset -r PPID=3; }; (exit 7); f", 0, "f: read-only variable: PPID\n"),
	];
	for platform in [Platform::Linux, Platform::Windows] {
		let seen: Vec<(i32, String, String)> = cases
			.iter()
			.map(|(src, ..)| {
				let (st, out, err, _) = zsh_full(&fs, platform, src);
				(st, out, err)
			})
			.collect();
		let want: Vec<(i32, String, String)> = cases
			.iter()
			.map(|(_, st, err)| (*st, String::new(), (*err).to_owned()))
			.collect();
		assert_eq!(seen, want, "two controls, then status 0, on {platform:?}");
	}
}

/// zsh 5.9 gives a numeric parameter declared without a value the value
/// 0 (`createparam`'s `u.val`): `local -i x; print x${x}x` prints `x0x`,
/// `-F` and `-E` show 0 in their style, and the width and base apply
/// (`16#0`, `000`). The engine kept it empty (`xx`; `typeset -p` already
/// showed 0). The controls: a value given, and `TYPESET_TO_UNSET`, under
/// which the parameter stays unset. One assertion holds every case.
#[test]
fn a_zsh_numeric_parameter_declared_without_a_value_is_0() {
	let fs = search_fs();
	let cases: [(&str, &str); 5] = [
		// Controls.
		("f() { local -i x=5; local -F y=1; print -r -- $x $y; }; f", "5 1.0000000000\n"),
		("setopt typeset_to_unset; integer u; float v; print -r -- ${+u} ${+v} x${u}x", "0 0 xx\n"),
		// 0.
		(
			"f() { local -i x; local -F y; local -E z; print -r -- x${x}x x${y}x x${z}x ${+x}; }; f",
			"x0x x0.0000000000x x0.000000000e+00x 1\n",
		),
		(
			"integer z; float w; typeset -i16 h; integer -Z 3 q; print -r -- x${z}x x${w}x $h \
			 x${q}x; (( z += 2 )); print -r -- $z",
			"x0x x0.000000000e+00x 16#0 x000x\n2\n",
		),
		("typeset -ri r; readonly -F s; print -r -- $r $s", "0 0.0000000000\n"),
	];
	for platform in [Platform::Linux, Platform::Windows] {
		let seen: Vec<String> = cases
			.iter()
			.map(|(src, _)| zsh_search(&fs, platform, src).0)
			.collect();
		let want: Vec<String> = cases.iter().map(|(_, out)| (*out).to_owned()).collect();
		assert_eq!(seen, want, "two controls, then 0, on {platform:?}");
	}
}

/// zsh 5.9's zsh/watch pair `WATCH` / `watch` shares one variable, each
/// side a feature of the module. `unset WATCH` before the module loads
/// removes the autoload stub, and the module then loads with no `WATCH`:
/// `${(t)WATCH}` is empty, `typeset -p WATCH` finds no such variable,
/// `watch` stays an `array-special` and a later `WATCH` (a plain scalar or
/// a function's plain local) is never `$watch`. `unset watch` makes
/// `watch` a plain name the same way, `zmodload -F zsh/watch -p:WATCH`
/// empties the variable and takes `WATCH` away, and a `WATCH` of the
/// shell makes `+p:WATCH` fail ("Can't add module parameter"). The engine
/// kept `WATCH` the special's own variable after all of these. The
/// controls (an assignment or a local after the unset, the other side
/// unset, a set `WATCH`) read the same at the join. One assertion per
/// platform holds every case.
#[test]
fn a_zsh_watch_side_whose_feature_is_off_is_no_parameter() {
	let fs = search_fs();
	let cases: [(&str, i32, &str, &str); 26] = [
		// Controls: an assignment after the unset, the other side unset, a local
		// after it, a set `WATCH`.
		(
			"unset WATCH; WATCH=/x; print -r -- ${(t)WATCH} ${(t)watch} $watch",
			0,
			"scalar array-special\n",
			"",
		),
		(
			r#"unset watch; print -r -- ${+WATCH} ${+watch} ${(t)WATCH} ${(t)watch}; watch=(a); print -r -- "<$WATCH>" ${(t)WATCH}"#,
			0,
			"1 0 scalar-special\n<> scalar-special\n",
			"",
		),
		(
			r#"unset WATCH; f() { local WATCH=/c; }; f; WATCH=/d; print -r -- ${(t)WATCH} "<$watch>" ${#watch}"#,
			0,
			"scalar <> 0\n",
			"",
		),
		(
			r#"WATCH=/a; f() { local WATCH=/c; }; f; watch+=(b); print -r -- "<$WATCH>" ${(t)WATCH} ${#watch}"#,
			0,
			"</a:b> scalar-special 2\n",
			"",
		),
		// `unset WATCH` of the autoload stub: zsh/watch loads with no `WATCH`.
		(
			"unset WATCH; print -r -- ${+WATCH} ${+watch} ${(t)WATCH} ${(t)watch} ${#watch}",
			0,
			"0 1 array-special 0\n",
			"",
		),
		(
			r#"unset WATCH; watch+=(b); print -r -- ${+WATCH} "<$WATCH>" ${(t)WATCH} ${#watch} ${(t)watch}"#,
			0,
			"0 <> 1 array-special\n",
			"",
		),
		(
			r#"unset WATCH; f() { local WATCH=/c; print -r -- ${(t)WATCH} ${(t)watch} $watch; }; f; print -r -- ${+WATCH} ${(t)WATCH} ${+watch} ${(t)watch} ${#watch}; watch+=(b); print -r -- "<$WATCH>" ${(t)WATCH} ${#watch}"#,
			0,
			"scalar-local array-special\n0 1 array-special 0\n<> 1\n",
			"",
		),
		(
			r#"unset WATCH; f() { local WATCH=/c; }; f; watch=(e); print -r -- ${(t)WATCH} "<$WATCH>" ${(t)watch} "<$watch>""#,
			0,
			"<> array-special <e>\n",
			"",
		),
		(
			r#"unset WATCH; f() { local WATCH; }; f; watch+=(b); print -r -- "<$WATCH>" ${(t)WATCH} ${#watch}"#,
			0,
			"<> 1\n",
			"",
		),
		(
			r#"unset WATCH; f() { local watch=(c); }; f; watch+=(b); print -r -- "<$WATCH>" ${(t)WATCH} ${#watch}"#,
			0,
			"<> 1\n",
			"",
		),
		(
			"unset WATCH; f() { local WATCH=/c; }; f; print -r -- ${(t)WATCH}; typeset -p WATCH watch",
			1,
			"\n",
			"zsh:typeset:1: no such variable: WATCH\n",
		),
		(
			"unset WATCH; zmodload -e zsh/watch && print loaded || print not; print -r -- ${+watch}; \
			 zmodload -e zsh/watch && print loaded2 || print not2; print -r -- ${+WATCH} \
			 ${(t)WATCH}; zmodload -lF zsh/watch",
			0,
			"not\n1\nloaded2\n0\n-b:log\n-p:WATCH\n+p:watch\n",
			"",
		),
		(
			"unset WATCH; zmodload -LF zsh/watch; zmodload -F zsh/watch; print -r -- ${(t)WATCH}",
			0,
			"\n",
			"zsh:zmodload:1: module `zsh/watch' is not yet loaded\n",
		),
		(
			"unset WATCH; print -r -- ${+watch}; unset WATCH; print st=$?; WATCH=/y; print -r -- \
			 ${(t)WATCH} ${#watch}",
			0,
			"1\nst=0\nscalar 0\n",
			"",
		),
		(
			"unset WATCH; WATCH=/y; print -r -- ${(t)WATCH}; zmodload -e zsh/watch && print l || \
			 print n; print -r -- ${#watch} $WATCH ${(t)WATCH}",
			0,
			"scalar\nn\n0 /y scalar\n",
			"",
		),
		// `PATH` and `MANPATH` stay special after the same steps.
		(
			r#"unset PATH; f() { local PATH=/c; print -r -- ${(t)PATH} ${(t)path} $path; }; f; print -r -- ${+PATH} ${+path} ${#path}; path+=(b); print -r -- "<$PATH>" ${#path}"#,
			0,
			"scalar-local-tied-special\n1 0 0\n<:b> 2\n",
			"",
		),
		(
			r#"unset MANPATH; f() { local MANPATH=/c; }; f; manpath+=(b); print -r -- "<$MANPATH>" ${(t)MANPATH} ${#manpath}"#,
			0,
			"<:b> scalar-tied-special 2\n",
			"",
		),
		// `unset watch` of its stub: `watch` is a plain name.
		(
			r#"unset watch; watch=(a); print -r -- ${(t)watch} "<$WATCH>" ${(t)WATCH}"#,
			0,
			"array <> scalar-special\n",
			"",
		),
		(
			r#"unset watch; print -r -- ${+WATCH}; watch=(a); print -r -- ${(t)watch} $watch "<$WATCH>"; WATCH=/n; print -r -- $watch"#,
			0,
			"1\narray a <>\na\n",
			"",
		),
		(
			r#"unset watch; watch=(a); print -r -- ${(t)watch} $watch; zmodload -e zsh/watch && print l || print n; print -r -- ${(t)WATCH} "<$WATCH>" ${(t)watch} $watch"#,
			0,
			"array a\nn\nscalar-special <> array a\n",
			"",
		),
		// `zmodload -F` turning a side off empties the variable, and on again
		// gives the special back.
		(
			"zmodload zsh/watch; WATCH=/a; zmodload -F zsh/watch -p:WATCH; print -r -- ${+WATCH} \
			 ${(t)WATCH} $watch; WATCH=/b; print -r -- $watch ${(t)WATCH}; unset WATCH; zmodload -F \
			 zsh/watch +p:WATCH; print -r -- ${(t)WATCH} $WATCH",
			0,
			"0\nscalar\nscalar-special\n",
			"",
		),
		(
			"zmodload zsh/watch; WATCH=/a; zmodload -F zsh/watch -p:WATCH; zmodload -F zsh/watch \
			 +p:WATCH; print -r -- ${(t)WATCH} $WATCH $watch",
			0,
			"scalar-special\n",
			"",
		),
		(
			"zmodload zsh/watch; WATCH=/a; zmodload -F zsh/watch -p:watch; print -r -- ${+watch} \
			 ${(t)watch}; watch=(q); print -r -- $WATCH ${(t)watch}",
			0,
			"0\narray\n",
			"",
		),
		// A `WATCH` of the shell blocks the feature.
		(
			"unset WATCH; print -r -- ${#watch}; WATCH=/y; zmodload -F zsh/watch +p:WATCH; print -r \
			 -- st=$? ${(t)WATCH} $WATCH",
			0,
			"0\nst=2 scalar /y\n",
			"zsh:1: Can't add module parameter `WATCH': parameter already exists\nzsh:zsh/watch:1: \
			 error when adding parameter `WATCH'\n",
		),
		(
			r#"unset WATCH; WATCH=/y; zmodload zsh/watch; print -r -- st=$? ${(t)WATCH} $WATCH "<$watch>""#,
			0,
			"st=2 scalar /y <>\n",
			"zsh:1: Can't add module parameter `WATCH': parameter already exists\nzsh:zsh/watch:1: \
			 error when adding parameter `WATCH'\n",
		),
		(
			"zmodload zsh/watch; zmodload -F zsh/watch -p:WATCH; WATCH=/b; zmodload -F zsh/watch \
			 +p:WATCH; print -r -- st=$? ${(t)WATCH} $WATCH",
			0,
			"st=2 scalar /b\n",
			"zsh:1: Can't add module parameter `WATCH': parameter already exists\nzsh:zsh/watch:1: \
			 error when adding parameter `WATCH'\n",
		),
	];
	for platform in [Platform::Linux, Platform::Windows] {
		let seen: Vec<(i32, String, String)> = cases
			.iter()
			.map(|(src, ..)| {
				let (st, out, err, _) = zsh_full(&fs, platform, src);
				(st, out, err)
			})
			.collect();
		let want: Vec<(i32, String, String)> = cases
			.iter()
			.map(|(_, st, out, err)| (*st, (*out).to_owned(), (*err).to_owned()))
			.collect();
		assert_eq!(seen, want, "four controls, then the cases, on {platform:?}");
	}
}
