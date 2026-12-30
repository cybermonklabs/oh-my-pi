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
	// What each run shows: its `[…]` marks in order, and how many times the
	// hashed path was listed.
	let seen = |out: String| {
		let marks: Vec<String> = out
			.lines()
			.filter(|line| line.starts_with('['))
			.map(str::to_owned)
			.collect();
		(marks.join(" "), out.matches("/x/a.exe").count())
	};
	for (platform, bash_seen, zsh_seen) in [
		(Platform::Windows, ("[0] [1] [1] [1] [1]", 1), ("[1] [2] [3]", 1)),
		(Platform::Linux, ("[0] [0] [0] [0] [1]", 4), ("[1] [2] [3]", 3)),
	] {
		let (marks, listed) = seen(run_on(ModeId::Bash, platform, bash));
		assert_eq!((marks.as_str(), listed), bash_seen, "bash on {platform:?}");
		let (marks, listed) = seen(run_on(ModeId::Zsh, platform, zsh));
		assert_eq!((marks.as_str(), listed), zsh_seen, "zsh on {platform:?}");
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
/// controls: a local of another name keeps the entry, and on a Linux
/// engine `PATHEXT` and `path` are ordinary names.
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
			bash_seen(run_on(ModeId::Bash, platform, &bash("PATH=/q"))),
			(true, 0),
			"bash local PATH on {platform:?}"
		);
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
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("FOO=1"))),
			1,
			"control: zsh local FOO on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("PATHEXT=.COM"))),
			kept,
			"zsh local PATHEXT on {platform:?}"
		);
		for decl in ["-h path=(/q)", "-h PATH=/q"] {
			assert_eq!(
				zsh_seen(run_on(ModeId::Zsh, platform, &zsh(decl))),
				1,
				"zsh local {decl} on {platform:?}"
			);
		}
	}
}

/// A zsh local that hides a search variable (`local -h`) keeps the
/// command hash table, with the pin made before the call: an ordinary
/// parameter of that name changes no search, and zsh 5.9 runs the pinned
/// file after the function returns. The control in the same shape: a
/// local of the tied `path` restores `PATH` and empties the table.
#[test]
fn a_hidden_zsh_local_keeps_a_pin_made_before_the_call() {
	let zsh = |decl: &str| format!("hash a=/x/a.exe; f() {{ local {decl}; }}; f; hash");
	let listed = |out: String| out.matches("/x/a.exe").count();
	for platform in [Platform::Linux, Platform::Windows] {
		for decl in ["-h path=(/q)", "-h PATH=/q", "FOO=1"] {
			assert_eq!(
				listed(run_on(ModeId::Zsh, platform, &zsh(decl))),
				1,
				"zsh local {decl} on {platform:?}"
			);
		}
		assert_eq!(
			listed(run_on(ModeId::Zsh, platform, &zsh("path=(/q)"))),
			0,
			"control: zsh local path on {platform:?}"
		);
		assert_eq!(
			listed(run_on(ModeId::Zsh, platform, &zsh("PATH=/q"))),
			0,
			"control: zsh local PATH on {platform:?}"
		);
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
			bash_seen(run_on(ModeId::Bash, platform, &bash("FOO=1", "FOO"))),
			(false, 1),
			"control: bash unset FOO on {platform:?}"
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
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("unset PATH", "PATH"))),
			1,
			"zsh unset an already unset PATH on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("FOO=1", "FOO"))),
			1,
			"control: zsh unset FOO on {platform:?}"
		);
		assert_eq!(
			zsh_seen(run_on(ModeId::Zsh, platform, &zsh("PATHEXT=.COM", "PATHEXT"))),
			kept,
			"zsh unset PATHEXT on {platform:?}"
		);
	}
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

/// Files a command search chooses among: `p` in `/a`, `/b` and `/c`, a
/// script `scr` in `/a` and `/b` that prints which one it is, and `a.exe`
/// and `a.bat` in `/w`.
fn search_fs() -> MemFs {
	let fs = MemFs::new();
	for d in ["a", "b", "c"] {
		fs.add_file(&format!("/{d}/p"), format!("#!/bin/sh\necho {d}\n").as_bytes(), 0o755);
	}
	for d in ["a", "b"] {
		fs.add_file(&format!("/{d}/scr"), format!("print sourced-{d}\n").as_bytes(), 0o644);
	}
	fs.add_file("/w/a.exe", b"MZ", 0o755);
	fs.add_file("/w/a.bat", b"@echo bat\r\n", 0o755);
	fs
}

/// Run `src` as zsh on a `platform` engine over `fs`: its stdout, and the
/// file each external it started runs, in order.
fn zsh_search(fs: &MemFs, platform: Platform, src: &str) -> (String, Vec<String>) {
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
	rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	let out = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
	let ran = seen.lock().unwrap().clone();
	(out, ran)
}

/// The files a run started, as [`zsh_search`] lists them.
fn files(names: &[&str]) -> Vec<String> {
	names.iter().map(|&n| n.to_owned()).collect()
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
			zsh_search(&fs, platform, &format!("PATH=/a; f() {{ local {decl}; hash p; }}; f; hash")).0
		};
		assert_eq!(hashed("-h PATH=/b"), "p=/a/p\n", "hidden PATH on {platform:?}");
		assert_eq!(hashed("-h path=(/b)"), "p=/a/p\n", "control: hidden path on {platform:?}");
		assert_eq!(hashed("PATH=/b"), "", "control: local PATH on {platform:?}");
		let ran = |decl: &str| {
			zsh_search(&fs, platform, &format!("PATH=/a; f() {{ local {decl}; p; }}; f; p")).1
		};
		assert_eq!(ran("-h PATH=/b"), files(&["/a/p", "/a/p"]), "hidden PATH on {platform:?}");
		assert_eq!(ran("-h path=(/b)"), files(&["/a/p", "/a/p"]), "control: hidden path");
		assert_eq!(ran("PATH=/b"), files(&["/b/p", "/a/p"]), "control: local PATH on {platform:?}");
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
			("whence -p p", "/a/p\n", "/b/p\n"),
			("type p", "p is /a/p\n", "p is /b/p\n"),
			("command -v p", "/a/p\n", "/b/p\n"),
			("print -r -- =p", "/a/p\n", "/b/p\n"),
			("x=p; print -r -- ${x:c}", "/a/p\n", "/b/p\n"),
			("print -r -- ${commands[p]}", "/a/p\n", "/b/p\n"),
			(". scr", "sourced-a\n", "sourced-b\n"),
			("print -r -- $path", "/a\n", "/b\n"),
		] {
			let run = |decl: &str| {
				zsh_search(&fs, platform, &format!("PATH=/a; f() {{ local {decl}; {site}; }}; f")).0
			};
			assert_eq!(run("-h PATH=/b"), hidden, "{site} on {platform:?}");
			assert_eq!(run("PATH=/b"), local, "control: {site} on {platform:?}");
		}
		let all = |decl: &str| {
			let src = format!("PATH='/a{sep}/b'; f() {{ local {decl}; whence -a p; }}; f");
			zsh_search(&fs, platform, &src).0
		};
		assert_eq!(all("-h PATH=/c"), "/a/p\n/b/p\n", "whence -a on {platform:?}");
		assert_eq!(all("PATH=/c"), "/c/p\n", "control: whence -a on {platform:?}");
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
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/a; {src}")).0;
		let asked = "type p; whence -w p; where p";
		let searched = "p is /a/p\np: command\n/a/p\n";
		assert_eq!(run(&format!("p; {asked}")), searched, "after a run on {platform:?}");
		assert_eq!(run(&format!("hash p; {asked}")), searched, "after hash p on {platform:?}");
		let src = format!("hash p=/b/p; hash -r; p; {asked}");
		assert_eq!(run(&src), searched, "after hash -r on {platform:?}");
		assert_eq!(
			run(&format!("hash p=/b/p; {asked}; whence -vm p")),
			"p is hashed to /b/p\np: hashed\n/b/p\n/a/p\np is hashed to /b/p\n",
			"control: a pin on {platform:?}"
		);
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
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/a; {src}")).0;
		assert_eq!(run("hash p=/b/p; whence -p p"), "/b/p\n", "a pin on {platform:?}");
		let missing = run("hash p=/nonexist/p; whence -p p");
		assert_eq!(missing, "/a/p\n", "control: a missing file on {platform:?}");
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
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/a; {src}")).0;
		assert_eq!(
			run("whence -m p; whence -vm p; whence -wm p; print st=$?"),
			"/a/p\np is /a/p\np: command\nst=0\n",
			"whence -m on {platform:?}"
		);
		let all = run(&format!("PATH='/a{sep}/b'; whence -am p"));
		assert_eq!(all, "/a/p\n/b/p\n", "whence -am on {platform:?}");
		let filled = run("whence -m '[p]'; hash");
		assert_eq!(filled, "/a/p\np=/a/p\nscr=/a/scr\n", "the table after on {platform:?}");
		assert_eq!(run("hash p=/c/p; whence -m p"), "/c/p\n", "control: a pin on {platform:?}");
		let none = run("whence -m 'zz*'; print st=$?");
		assert_eq!(none, "st=1\n", "control: no match on {platform:?}");
	}
}

/// zsh 5.9's `whence -m` lists the aliases, the reserved words, the
/// functions, the builtins and then the command table that match, each in
/// turn, the disabled ones left out: `hash p; p() { :; }; alias p=x;
/// whence -m p` prints `x`, `p` and `$A/p`, and `disable print; whence -m
/// 'pri*'` prints `printf` and `private` with status 0. With `-a` only
/// the path search reports the commands it matched: `hash p=$C/p; whence
/// -am p` prints `$A/p`. The engine printed one answer per name (`x`), a
/// status of 1 for the disabled `print`, and `$C/p` before `$A/p`.
#[test]
fn zsh_whence_m_lists_each_table_in_turn() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/a; {src}")).0;
		let tables = run("hash p; p() { :; }; alias p=x; whence -m p");
		assert_eq!(tables, "x\np\n/a/p\n", "every table on {platform:?}");
		let disabled = run("disable print; whence -m 'pri*'; echo st=$?");
		assert_eq!(disabled, "printf\nprivate\nst=0\n", "a disabled builtin on {platform:?}");
		assert_eq!(run("hash p=/c/p; whence -am p"), "/a/p\n", "whence -am on {platform:?}");
	}
}

/// zsh 5.9's `whence -a` reports a name it finds nowhere, and sets status
/// 1, only while no earlier name was found: `whence -a p nosuch` prints
/// `$A/p` with status 0, and `whence -av p nosuch` prints `p is $A/p` with
/// status 0 (no `nosuch not found`). The engine reported each name on its
/// own and returned 1. The control: `whence -av nosuch p` prints `nosuch
/// not found` and `p is $A/p` with status 1, in zsh and in the engine.
#[test]
fn zsh_whence_a_reports_a_miss_only_before_a_find() {
	let fs = search_fs();
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/a; {src}")).0;
		let after = run("whence -a p nosuch; print st=$?");
		assert_eq!(after, "/a/p\nst=0\n", "a miss after a find on {platform:?}");
		let verbose = run("whence -av p nosuch; print st=$?");
		assert_eq!(verbose, "p is /a/p\nst=0\n", "-v after a find on {platform:?}");
		let before = run("whence -av nosuch p; print st=$?");
		assert_eq!(before, "nosuch not found\np is /a/p\nst=1\n", "control on {platform:?}");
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
		for name in ["whence", "hash", "unset"] {
			let out = run(&format!("{name} -m '(' 2>&1; print st=$?"));
			assert_eq!(out, format!("zsh:{name}:1: bad pattern : (\nst=1\n"), "{platform:?}");
		}
		let out = run("print -m '(' x 2>&1; print st=$?");
		assert_eq!(out, "zsh:print:1: bad pattern: (\nst=1\n", "control on {platform:?}");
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
		let (out, _) = zsh_search(
			&fs,
			platform,
			"PATH=/a; f() { local -h PATH=/q; print -r -- $PATH ${path[1]}; }; f",
		);
		assert_eq!(out, "/q /a\n", "read on {platform:?}");
		let set = |decl: &str| {
			let src =
				format!("PATH=/a; f() {{ local {decl}; path=(/c); p; }}; f; p; print -r -- $PATH");
			zsh_search(&fs, platform, &src)
		};
		assert_eq!(set("-h PATH=/q"), ("/c\n".into(), files(&["/c/p", "/c/p"])), "{platform:?}");
		assert_eq!(
			set("PATH=/q"),
			("/a\n".into(), files(&["/c/p", "/a/p"])),
			"control: {platform:?}"
		);
		let (out, ran) = zsh_search(
			&fs,
			platform,
			"PATH=/a; hash p=/b/p; f() { local -h PATH=/q; unset path; }; f; print -r -- \
			 ${PATH-unset}; hash; p",
		);
		assert_eq!((out.as_str(), ran.len()), ("unset\n", 0), "unset path on {platform:?}");
		let (out, _) = zsh_search(
			&fs,
			platform,
			"PATH=/a; f() { local -h PATH=/b; typeset -gU path; path+=(/a); }; f; print -r -- $PATH",
		);
		assert_eq!(out, "/a\n", "typeset -gU path on {platform:?}");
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
				"PATH=/a; hash p=/b/p; g() {{ local PATH=/c; }}; f() {{ local {outer}; g; }}; f; hash"
			))
			.0
		};
		assert_eq!(nested("-h PATH=/q"), "p=/b/p\n", "nested under -h on {platform:?}");
		assert_eq!(nested("FOO=1"), "", "control: nested under FOO on {platform:?}");
		let (_, ran) = run("PATH=/a; g() { local PATH=/c; p; }; f() { local -h PATH=/q; g; }; f; p");
		assert_eq!(ran, files(&["/a/p", "/a/p"]), "search under nested on {platform:?}");
		let top = |decl: &str| {
			run(&format!("PATH=/a; typeset -h PATH; hash p=/b/p; f() {{ {decl}; p; }}; f; p")).1
		};
		assert_eq!(top("local PATH=/c"), files(&["/b/p", "/b/p"]), "top-level -h on {platform:?}");
		assert_eq!(
			top("typeset +h PATH=/c"),
			files(&["/c/p", "/a/p"]),
			"control: +h on {platform:?}"
		);
		let again = |decl: &str, name: &str, value: &str| {
			let src = format!(
				"PATH=/a; hash p=/b/p; f() {{ local {decl}; unset {name}; {name}={value}; p; }}; f; p"
			);
			run(&src).1
		};
		assert_eq!(again("-h PATH=/c", "PATH", "/c"), files(&["/b/p", "/b/p"]), "{platform:?}");
		assert_eq!(again("-h path=(/c)", "path", "(/c)"), files(&["/b/p", "/b/p"]), "{platform:?}");
		assert_eq!(
			again("PATH=/c", "PATH", "/c"),
			files(&["/c/p", "/a/p"]),
			"control: local PATH on {platform:?}"
		);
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
			run("PATH=/a; hash p=/b/p; f() { local -h PATH=/c; typeset +h PATH; p; }; f; p"),
			files(&["/b/p", "/b/p"]),
			"typeset +h on {platform:?}"
		);
		assert_eq!(
			run("PATH=/a; f() { local PATH=/b; local -h PATH=/c; p; }; f; p"),
			files(&["/c/p", "/a/p"]),
			"local -h over a local PATH on {platform:?}"
		);
		assert_eq!(
			run("PATH=/a; hash p=/b/p; f() { local -h FOO=1; typeset +h FOO; p; }; f; p"),
			files(&["/b/p", "/b/p"]),
			"control: typeset +h FOO on {platform:?}"
		);
		let (out, _) = zsh_search(
			&fs,
			platform,
			"PATH=/a; f() { local -h PATH=/b; typeset +h PATH; print -r -- ${(t)PATH}; }; f",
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
				"PATH=/a; f() {{ local PATH=/b; {f}; g; p; }}; g() {{ local PATH={g}; p; }}; f; p"
			);
			zsh_search(&fs, platform, &src).1
		};
		let c12 = run("local -h PATH=/c", "/a");
		assert_eq!(c12, files(&["/c/p", "/c/p", "/a/p"]), "local -h on {platform:?}");
		let mark = run("typeset -h PATH", "/c");
		assert_eq!(mark, files(&["/b/p", "/b/p", "/a/p"]), "typeset -h on {platform:?}");
		let unmark = run("typeset -h PATH; typeset +h PATH", "/c");
		assert_eq!(unmark, files(&["/c/p", "/b/p", "/a/p"]), "typeset +h on {platform:?}");
		let plain = run(":", "/c");
		assert_eq!(plain, files(&["/c/p", "/b/p", "/a/p"]), "control: no -h on {platform:?}");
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
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/a; {src}")).0;
		let t = |body: &str| run(&format!("f() {{ {body}; print -r -- ${{(t)PATH}}; }}; f"));
		assert_eq!(t("local -h PATH=/b; unset PATH; PATH=/c"), "scalar-local\n", "{platform:?}");
		assert_eq!(
			t("local PATH=/b"),
			"scalar-local-tied-special\n",
			"special local on {platform:?}"
		);
		assert_eq!(
			t("local PATH=/b; local -h PATH=/c"),
			"scalar-local-tied-hide-special\n",
			"marked special local on {platform:?}"
		);
		let under = run("typeset -h PATH; f() { local PATH=/b; print -r -- ${(t)PATH}; }; f");
		assert_eq!(under, "scalar-local\n", "under a top-level mark on {platform:?}");
		let top = run("typeset -h PATH; print -r -- ${(t)PATH}");
		assert!(top.ends_with("-hide-special\n"), "top-level mark on {platform:?}: {top}");
		let prefix = run("x=1; f() { print -r -- ${(t)x}; }; x=2 f");
		assert_eq!(prefix, "scalar-export\n", "prefix assignment on {platform:?}");
		let control = run("f() { print -r -- ${(t)PATH} ${(t)path}; }; PATH=/b f");
		assert!(!control.contains("local"), "control on {platform:?}: {control}");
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
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/a; {src}"));
		let (out, _) = run(
			"f() { local path; print -r -- ${(t)path} \"[$PATH]\"; [[ ${(t)PATH} = *local* ]] || \
			 print scalar-not-local; }; f; print -r -- $path",
		);
		assert_eq!(
			out, "array-local-tied-special []\nscalar-not-local\n/a\n",
			"local path on {platform:?}"
		);
		let (out, _) = run("f() { local PATH=/b; print -r -- ${(t)path}; }; f");
		assert_eq!(out, "array-tied-special\n", "local PATH on {platform:?}");
		let (out, ran) =
			run("f() { local PATH=/b; local path; print -r -- $path; path+=(/c); p; }; f; p");
		assert_eq!((out.as_str(), ran), ("/b\n", files(&["/b/p", "/a/p"])), "{platform:?}");
		let (out, ran) = run(
			"f() { local path=(/b); local PATH; print -r -- \"[$path]\"; p; }; f; p; print -r -- \
			 $path",
		);
		assert_eq!((out.as_str(), ran), ("[/b]\n/a\n", files(&["/b/p", "/a/p"])), "{platform:?}");
		let (out, _) = run("f() { local PATH=/b; local -U path; path+=(/b); print -r -- $path; }; f");
		assert_eq!(out, "/b\n", "local -U path over a local PATH on {platform:?}");
		let (out, _) = run(
			"f() { local path; typeset -U path; path+=(/a /a); print -r -- $path ${(t)path}; }; f",
		);
		assert_eq!(out, "/a array-local-tied-unique-special\n", "typeset -U path on {platform:?}");
		let (_, ran) = run("f() { local path=(/b); p; }; f; p");
		assert_eq!(ran, files(&["/b/p", "/a/p"]), "control on {platform:?}");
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
		let run = |src: &str| zsh_search(&fs, platform, &format!("PATH=/a; {src}"));
		let (out, _) = run(
			"f() { local -h PATH=/b; typeset -U path; path+=(/a); print -r -- $path ${(t)path}; }; \
			 f; print -r -- $path ${(t)path}",
		);
		assert_eq!(
			out, "/a array-local-tied-unique-special\n/a array-tied-special\n",
			"x23 on {platform:?}"
		);
		let (out, ran) = run(
			"f() { local -h PATH=/b; typeset -U path; path=(/c /a /c); p; }; f; print -r -- $path; p",
		);
		assert_eq!((out.as_str(), ran), ("/c /a\n", files(&["/c/p", "/c/p"])), "{platform:?}");
		let (out, _) = run(
			"f() { local -h PATH=/b; g; print -r -- $PATH $path; }; g() { typeset -U path; path+=(/a \
			 /c); print -r -- $PATH $path; }; f; print -r -- $path",
		);
		assert_eq!(out, "/b /a /c\n/b /a\n/a\n", "from a called function on {platform:?}");
		let (out, _) = run(
			"f() { local PATH=/b; typeset -U path; path+=(/a /a); print -r -- $path; }; f; print -r \
			 -- $path",
		);
		assert_eq!(out, "/b /a\n/a\n", "control on {platform:?}");
	}
}

/// zsh 5.9 tries the relative `$PATH` elements before the directory of a
/// command's hash entry, from the working directory, and spells what it
/// finds there as `$PATH` spells it. With `PATH=b:$A` in `/`, after `hash
/// -f`, `whence -p p`, `=p` and `${x:c}` print `b/p`, and an empty
/// element spells `p`. Running `p` runs `b/p` and hashes
/// `$A/p` (zsh hashes no file in a relative element), so after `cd /c` it
/// runs `$A/p`; `hash p` hashes `$A/p`, and with no absolute element it
/// fails (`no such command`) while `p` still runs `b/p`. The engine took
/// the entry first, spelled an empty element `./p`, and hashed `/b/p`,
/// which it then ran from anywhere. The control: with `PATH=$B:$A` every
/// spelling is `$B/p`.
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
		let rel = format!("b{sep}/a");
		let (out, _) = run(&rel, "hash -f; whence -p p; print -r -- =p; x=p; print -r -- ${x:c}");
		assert_eq!(out, "b/p\nb/p\nb/p\n", "spelling on {platform:?}");
		let (out, ran) = run(&rel, "p; cd /c; p; hash");
		assert_eq!(
			(out.as_str(), ran),
			("p=/a/p\n", files(&["/b/p", "/a/p"])),
			"run on {platform:?}"
		);
		let (out, _) = run(&format!("{sep}/a"), "cd /b; whence -p p");
		assert_eq!(out, "p\n", "an empty element on {platform:?}");
		let (out, _) = run(&rel, "hash p; hash");
		assert_eq!(out, "p=/a/p\n", "hash p on {platform:?}");
		let (out, ran) = run("b", "hash p 2>&1; print st=$?; p; hash");
		assert_eq!(
			(out.as_str(), ran),
			("zsh:hash:1: no such command: p\nst=1\n", files(&["/b/p"])),
			"no absolute element on {platform:?}"
		);
		let (out, _) = run(&format!("/b{sep}/a"), "hash -f; whence -p p; print -r -- =p");
		assert_eq!(out, "/b/p\n/b/p\n", "control on {platform:?}");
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
		assert_eq!(listed("PATH=/a; typeset -h PATH; hash p=/x/p; PATH=/b; hash"), 0, "{platform:?}");
		assert_eq!(listed("PATH=/a; hash p=/x/p; typeset -h PATH=/b; hash"), 0, "{platform:?}");
		assert_eq!(run("PATH=/a; typeset -h PATH=/b; whence -p p"), "/b/p\n", "{platform:?}");
		assert_eq!(listed("PATH=/a; hash p=/x/p; PATH=/b; hash"), 0, "control: {platform:?}");
		assert_eq!(
			listed("PATH=/a; f() { local -h PATH=/q; hash p=/x/p; PATH=/b; hash; }; f"),
			1,
			"control: a function's hidden local on {platform:?}"
		);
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
			"PATH=/w; PATHEXT=.EXE; f() {{ local {decl}; hash a; hash; }}; f; print -- --; hash"
		);
		zsh_search(&fs, Platform::Windows, &src).0
	};
	assert_eq!(run("-h PATHEXT=.BAT"), "a=/w/a.exe\n--\na=/w/a.exe\n");
	assert_eq!(run("PATHEXT=.BAT"), "a=/w/a.bat\n--\n", "control: local PATHEXT");
}

/// zsh 5.9 empties the command hash table when `private` refuses `PATH`
/// (`can't change scope of existing param`): `hash p=$B/p; f() { private
/// PATH=$C; }; f; p` runs `$A/p`. The engine kept the pin. The control: a
/// `private` of another name keeps it.
#[test]
fn a_refused_private_path_empties_the_hash_table() {
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |decl: &str| {
			let src = format!(
				"zmodload zsh/param/private; PATH=/a; hash p=/b/p; f() {{ private {decl}; }}; f; hash"
			);
			run_on(ModeId::Zsh, platform, &src)
		};
		assert_eq!(run("PATH=/c"), "", "private PATH on {platform:?}");
		assert_eq!(run("FOO=1"), "p=/b/p\n", "control: private FOO on {platform:?}");
	}
}

/// bash 5.2.37 empties the command hash table at `local PATH` and
/// `declare PATH` without a value (`stupidly_hack_special_variables` runs
/// for every name `declare` handles): after `hash -p $B/p p`, `f() { local
/// PATH; p; }` finds no `p`. The engine ran the pin. The controls:
/// `export PATH` and `readonly PATH`, which bash 5.2.37 lets keep the pin,
/// and a local of another name.
#[test]
fn a_bash_declaration_of_path_without_a_value_empties_the_hash_table() {
	for platform in [Platform::Linux, Platform::Windows] {
		let run = |decl: &str| {
			let src =
				format!("PATH=/a; hash -p /b/p p; f() {{ {decl}; hash -t p; echo \"[$?]\"; }}; f");
			run_on(ModeId::Bash, platform, &src)
		};
		assert_eq!(run("local PATH"), "[1]\n", "local PATH on {platform:?}");
		assert_eq!(run("declare PATH"), "[1]\n", "declare PATH on {platform:?}");
		assert_eq!(run("export PATH"), "/b/p\n[0]\n", "control: export PATH on {platform:?}");
		assert_eq!(run("readonly PATH"), "/b/p\n[0]\n", "control: readonly PATH on {platform:?}");
		assert_eq!(run("local FOO"), "/b/p\n[0]\n", "control: local FOO on {platform:?}");
	}
}
