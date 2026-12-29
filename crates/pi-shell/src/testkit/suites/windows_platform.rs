//! The shell on a Windows engine (`EngineConfig::platform`), run on any
//! host: what `omp zsh` and the bash tool show a Windows user.

use bstr::BString;

use crate::{
	bash::{EngineConfig, ModeId, Platform, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig},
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
