//! `bash`/`sh` run in-engine as a nested shell (`Resolved::SelfShell`): a
//! fresh shell's state, its own `$0`/`$$`/positional parameters, bash's
//! invocation grammar and messages; a script without `#!` starts one too.
//! Goldens from bash 5.3.20 (`bash -c SRC` with `$0` = `bash`, the nested
//! `bash`/`sh` being 5.3.20 too).

use std::sync::Arc;

use parking_lot::Mutex;

use super::run;
use crate::{
	bash::{SigSet, Signal, SpawnSpec},
	testkit::{FakeHost, Fault, MemFs, run_script},
};

/// The OS's "exec format error".
const ENOEXEC: i32 = if cfg!(windows) { 193 } else { 8 };

/// Only exported variables and functions reach the new shell; aliases,
/// other functions and shell variables do not, `SHLVL` grows and
/// `$BASH_SUBSHELL` starts over.
#[test]
fn starts_from_the_exported_environment() {
	let (out, err, _) = run(
		"x=1; export y=2; f() { :; }; alias a=b; ( : ) ; bash -c 'echo \"[$x][$y]\"; type f a; echo \
		 $BASH_SUBSHELL $SHLVL'; :",
	);
	assert_eq!(out, "[][2]\n0 2\n");
	assert_eq!(err, "bash: line 1: type: f: not found\nbash: line 1: type: a: not found\n");
	let (out, ..) = run("f() { echo F; }; export -f f; bash -c f");
	assert_eq!(out, "F\n");
}

#[test]
fn nested_shells_do_not_reveal_later_root_bindings() {
	let (out, err, status) = run(
		"private=hidden; export kept=before; ( bash -c 'echo \
		 \"${private-absent}:${later-absent}:$kept\"; type -t added || :' ) & later=after; \
		 kept=after; added() { :; }; wait",
	);
	assert_eq!(status, 0);
	assert_eq!(out, "absent:absent:before\n");
	assert_eq!(err, "");
}

/// A new shell is a new process: its `$SECONDS` counts from zero and its
/// `$RANDOM` generator is its own (it does not continue the shell's
/// 19344 after `RANDOM=7`); the shell's own go on unmoved.
#[test]
fn starts_its_own_random_and_seconds() {
	let (out, err, status) = run(
		"SECONDS=5000; RANDOM=7; bash -c 'echo $SECONDS; [ $RANDOM != 19344 ] && echo fresh'; echo \
		 $SECONDS $RANDOM",
	);
	assert_eq!((out.as_str(), err.as_str(), status), ("0\nfresh\n5000 19344\n", "", 0));
}

#[test]
fn takes_its_name_and_arguments() {
	let (out, ..) = run("bash -c 'echo $0 $# $1' name a b");
	assert_eq!(out, "name 2 a\n");
	let (out, ..) = run("echo 'echo from stdin $0 $#' | bash -s a b");
	assert_eq!(out, "from stdin bash 2\n");
	let (out, ..) = run("echo $$ >/dev/null; bash -c '[ $$ != $PPID ] && echo own pid'");
	assert_eq!(out, "own pid\n");
}

/// A nested script must resolve files beside itself through `BASH_SOURCE`, not
/// the caller's directory.
#[test]
fn nested_script_resolves_its_own_directory() {
	let fs = MemFs::new();
	fs.add_file("/sub/probe.sh", b"source \"${BASH_SOURCE[0]%/*}/helper.sh\"\n", 0o644);
	fs.add_file("/sub/helper.sh", b"echo loaded\n", 0o644);
	let out = run_script(FakeHost::new().with_fs(fs), b"bash sub/probe.sh", &[], Fault::None);
	assert_eq!(
		(String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr), out.status),
		("loaded\n".into(), "".into(), 0)
	);
}

/// A bare script operand missing from the cwd is looked up in the command's
/// `PATH`, keeping `$0`; zsh does so only under `pathscript`.
#[test]
fn nested_script_is_found_on_the_command_path() {
	let fs = MemFs::new();
	fs.add_file("/tools/probe.sh", b"echo \"$0 ${BASH_SOURCE[0]}\"\n", 0o644);
	fs.add_file("/tools/hi.sh", b"echo hi\n", 0o644);
	fs.add_file("/tools/local.sh", b"echo wrong\n", 0o644);
	fs.add_file("/local.sh", b"echo local\n", 0o644);
	let script = b"PATH=/tools bash probe.sh; PATH=/tools sh probe.sh; PATH=/tools bash local.sh
		PATH=/tools zsh -o pathscript hi.sh; PATH=/tools zsh hi.sh 2>/dev/null; echo $?
		PATH=/tools bash ./hi.sh";
	let out = run_script(FakeHost::new().with_fs(fs), script, &[], Fault::None);
	assert_eq!(
		(String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr), out.status),
		(
			"probe.sh /tools/probe.sh\nprobe.sh /tools/probe.sh\nlocal\nhi\n127\n".into(),
			"bash: ./hi.sh: No such file or directory\n".into(),
			127
		)
	);
}

/// The nested shell's exit status (after its EXIT trap) is the command's;
/// the trap runs on `exit`, `set -e` and at the end of its input alike.
#[test]
fn exit_status_and_exit_trap() {
	let (out, ..) = run("bash -c 'trap \"echo bye\" EXIT; exit 3'; echo $?");
	assert_eq!(out, "bye\n3\n");
	let (out, ..) = run("bash -e -c 'false; echo no'; echo $?");
	assert_eq!(out, "1\n");
	let (out, ..) = run("bash -c 'trap \"echo bye; exit 4\" EXIT; echo hi'; echo $?");
	assert_eq!(out, "hi\nbye\n4\n");
	let (out, ..) = run("echo 'trap \"echo bye\" EXIT; echo hi; false' | sh; echo $?");
	assert_eq!(out, "hi\nbye\n1\n");
	let fs = MemFs::new();
	fs.add_file("/t.sh", b"trap 'echo bye' EXIT\necho hi\n", 0o644);
	let out = run_script(FakeHost::new().with_fs(fs), b"bash /t.sh; echo $?", &[], Fault::None);
	assert_eq!(String::from_utf8_lossy(&out.stdout), "hi\nbye\n0\n");
}

/// Invocation flags: set flags, inherited `SHELLOPTS`, `sh` is posix mode.
#[test]
fn options_from_flags_environment_and_name() {
	let (out, ..) = run("set -f; bash -c 'echo $-'; export SHELLOPTS; bash -c 'echo $-'");
	assert_eq!(out, "hBc\nfhBc\n");
	let (out, ..) = run("sh -c 'shopt -o posix'; bash -c 'shopt -o posix'");
	// `shopt -o NAME` prints with shopt's `%-20s` (bare `shopt -o` and
	// `set -o` use `%-15s`); bash 5.3.20 output.
	assert_eq!(out, "posix               \ton\nposix               \toff\n");
}

/// bash's invocation errors, on the command's stderr, status 2.
#[test]
fn invocation_errors() {
	let (out, err, _) = run("bash -q; echo $?");
	assert_eq!(out, "2\n");
	assert!(err.starts_with(
		"bash: -q: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long \
		 option] [option] script-file ...\nGNU long options:\n\t--debug\n"
	));
	let (out, err, _) = run("bash -O badopt -c :; echo $?; bash -o badopt -c :; echo $?");
	assert_eq!(out, "2\n2\n");
	assert_eq!(
		err,
		"bash: line 0: badopt: invalid shell option name\nbash: line 0: bash: badopt: invalid \
		 option name\n"
	);
}

/// Signals the parent ignores stay ignored; other traps are reset.
#[test]
fn ignored_signals_stay_ignored() {
	let (out, ..) = run("trap '' USR1; trap 'echo x' USR2; bash -c trap");
	assert!(out.contains("trap -- '' SIGUSR1\n"), "{out}");
	assert!(!out.contains("USR2"), "{out}");
}

/// A signal the parent ignores, by a subshell's `''` trap or as an
/// asynchronous command (bash 5.3 `setup_async_signals`), is ignored when
/// the nested shell starts: it lists it as a `''` trap, ignores it itself,
/// and starts its programs with it ignored (each spawn fails here: 127,
/// nothing runs). Goldens: bash 5.3.20, its programs' `SigIgn` 6 (`INT` and
/// `QUIT`) and 2 (`INT`).
#[test]
fn a_signal_its_parent_ignores_is_an_ignoring_trap_in_a_nested_shell() {
	let both = SigSet::EMPTY.with(Signal::Int).with(Signal::Quit);
	let int = SigSet::EMPTY.with(Signal::Int);
	let mut wrong = Vec::new();
	for (src, want, masks) in [
		(
			"( bash -c 'trap -p INT QUIT; /x/p' ) & wait",
			"trap -- '' SIGINT\ntrap -- '' SIGQUIT\n",
			vec![both],
		),
		("( trap '' INT; bash -c 'trap -p INT; /x/p' )", "trap -- '' SIGINT\n", vec![int]),
		("( bash -c 'kill -INT $$; echo alive' ) & wait; echo st=$?", "alive\nst=0\n", vec![]),
	] {
		let seen = Arc::new(Mutex::new(Vec::new()));
		let record = Arc::clone(&seen);
		let host = FakeHost::new().with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
			record.lock().push(spec.sigmask_ign);
			Err(std::io::ErrorKind::NotFound.into())
		}));
		let out = run_script(host, src.as_bytes(), &[], Fault::None);
		let text = String::from_utf8_lossy(&out.stdout);
		let spawned = seen.lock().clone();
		if text != want || spawned != masks {
			wrong.push(format!("{src:?}\n  got:  {text:?} {spawned:?}\n  want: {want:?} {masks:?}"));
		}
	}
	assert!(wrong.is_empty(), "{} of the rows differ:\n{}", wrong.len(), wrong.join("\n"));
}

/// A script the OS will not execute (`ENOEXEC`) that a background job runs:
/// bash 5.3.20 starts it in the job's own process, with `INT` and `QUIT`
/// ignored as an asynchronous command's, only where it is the job's whole
/// command or a stage of the job's pipeline (substitutions in its words and
/// a `!` change nothing), or run by `exec` while the process still holds
/// `INT` ignored itself (not after its own `trap … INT; trap - INT`). Run by
/// a fork inside the job (a `( … )`, a `{ …; }`, a list), it starts with
/// `INT` back at its default (the fork's `restore_original_signals`) and
/// `QUIT` still ignored: it does not list `INT`, starts its programs without
/// it, and dies of its own `INT`. Goldens: bash 5.3.20 (`SigIgn` 6 and 4).
#[test]
fn a_script_without_shebang_in_a_job_ignores_int_only_in_the_jobs_own_process() {
	let both = SigSet::EMPTY.with(Signal::Int).with(Signal::Quit);
	let quit = SigSet::EMPTY.with(Signal::Quit);
	let kept = "trap -- '' SIGINT\ntrap -- '' SIGQUIT\nalive\n";
	let reset = "trap -- '' SIGQUIT\n";
	let mut wrong = Vec::new();
	for (src, want, masks) in [
		("/work/ns & wait", kept, vec![both]),
		("/work/ns 2>/dev/null & wait", kept, vec![both]),
		("true | /work/ns & wait", kept, vec![both]),
		("( exec /work/ns ) & wait", kept, vec![both]),
		("( /work/ns ) & wait", reset, vec![quit]),
		("{ /work/ns; } & wait", reset, vec![quit]),
		("( :; /work/ns ) & wait", reset, vec![quit]),
		(": && /work/ns & wait", reset, vec![quit]),
		("( true | /work/ns ) & wait", reset, vec![quit]),
		("f() { /work/ns; }; f & wait", reset, vec![quit]),
		("/work/ns \"$(echo a)\" & wait", kept, vec![both]),
		("/work/ns `echo a` & wait", kept, vec![both]),
		("/work/ns <(:) & wait", kept, vec![both]),
		("/work/ns 2>\"$(echo /dev/null)\" & wait", kept, vec![both]),
		("true | /work/ns \"$(echo a)\" & wait", kept, vec![both]),
		("! /work/ns & wait", kept, vec![both]),
		("( trap '' INT; trap - INT; exec /work/ns ) & wait", reset, vec![quit]),
		("( trap '' INT; trap - INT; ( exec /work/ns ) ) & wait", reset, vec![quit]),
		("( trap 'echo x' INT; trap - INT; exec /work/ns ) & wait", reset, vec![quit]),
	] {
		let fs = MemFs::new();
		fs.add_file("/work/ns", b"trap -p INT QUIT; /x/p; kill -INT $$; echo alive\n", 0o755);
		let seen = Arc::new(Mutex::new(Vec::new()));
		let record = Arc::clone(&seen);
		let host = FakeHost::new()
			.with_fs(fs)
			.with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
				if spec.path == "/work/ns" {
					return Err(std::io::Error::from_raw_os_error(ENOEXEC));
				}
				record.lock().push(spec.sigmask_ign);
				Err(std::io::ErrorKind::NotFound.into())
			}));
		let out = run_script(host, src.as_bytes(), &[], Fault::None);
		let text = String::from_utf8_lossy(&out.stdout);
		let spawned = seen.lock().clone();
		if text != want || spawned != masks {
			wrong.push(format!("{src:?}\n  got:  {text:?} {spawned:?}\n  want: {want:?} {masks:?}"));
		}
	}
	assert!(wrong.is_empty(), "{} of the rows differ:\n{}", wrong.len(), wrong.join("\n"));
}

#[test]
fn command_not_found_handle_runs_in_a_subshell() {
	let (out, err, _) = run(
		"command_not_found_handle() { echo \"hook: $*\"; x=set; return 7; }; nosuch a b; echo $? \
		 \"[$x]\"",
	);
	assert_eq!(out, "hook: nosuch a b\n7 []\n");
	assert_eq!(err, "");
}

/// bash runs `command_not_found_handle` in `execute_disk_command`'s child,
/// which keeps `subshell_level` and sets no `top_level` of its own: the
/// handler sees the shell's `BASH_SUBSHELL`, and an expansion error there
/// leaves its fork with 127 where the shell would (a `-c` string, a
/// pipeline stage) and 1 inside `( … )` or `$( … )`. Values from bash 5.3.
#[test]
fn command_not_found_handle_keeps_the_subshell_level() {
	let sub = "command_not_found_handle(){ echo $BASH_SUBSHELL; }; ";
	let unset = "command_not_found_handle(){ echo in; : ${v?oops}; }; ";
	let oops = "bash: line 1: v: oops\n";
	for (src, out, err) in [
		(format!("{sub}zz_r4c_missing"), "0\n", ""),
		(
			"command_not_found_handle(){ echo $BASH_SUBSHELL; (echo $BASH_SUBSHELL); echo $(echo \
			 $BASH_SUBSHELL); }; zz_r4c_missing"
				.to_owned(),
			"0\n1\n1\n",
			"",
		),
		(format!("( {sub}zz_r4c_missing )"), "1\n", ""),
		(format!("{sub}zz_r4c_missing & wait $!; echo st:$?"), "1\nst:0\n", ""),
		(
			format!("{sub}zz_r4c_missing | while read -r x; do echo \"$x\"; done; echo st:$?"),
			"0\nst:0\n",
			"",
		),
		(format!("{sub}x=$(zz_r4c_missing); echo $x"), "1\n", ""),
		(
			"command_not_found_handle(){ : ${v_unset?oops}; }; zz_r4c_missing; echo st:$?".to_owned(),
			"st:127\n",
			"bash: line 1: v_unset: oops\n",
		),
		(
			"set -u; command_not_found_handle(){ echo $v_unset; echo no; }; zz_r4c_missing; echo \
			 st:$?"
				.to_owned(),
			"st:127\n",
			"bash: line 1: v_unset: unbound variable\n",
		),
		(
			format!(
				"{unset}zz_r4c_missing | while read -r x; do echo \"$x\"; done; echo st:$? \
				 ${{PIPESTATUS[*]}}"
			),
			"in\nst:0 127 0\n",
			oops,
		),
		(format!("{unset}x=$(zz_r4c_missing); echo st:$? $x"), "st:1 in\n", oops),
		(format!("{unset}( zz_r4c_missing; echo no ); echo st:$?"), "in\nno\nst:0\n", oops),
	] {
		let (o, e, _) = run(&src);
		assert_eq!((o.as_str(), e.as_str()), (out, err), "{src}");
	}
}

/// bash calls `command_not_found_handle` directly
/// (`execute_shell_function`), not as a command: no DEBUG trap,
/// `BASH_COMMAND` or trace line of its own. Under `set -T` the function's
/// entry DEBUG trap still sees the missing command; the trace keeps the
/// level of the command that was not found. Values from bash 5.3.
#[test]
fn command_not_found_handle_is_called_not_run_as_a_command() {
	let dbg = "set -T; trap 'echo D:$BASH_COMMAND' DEBUG; command_not_found_handle(){ echo R; }; ";
	let xt = "set -x; command_not_found_handle(){ echo R; }; ";
	for (src, out, err) in [
		(format!("{dbg}zz_r4c_missing"), "D:zz_r4c_missing\nD:zz_r4c_missing\nD:echo R\nR\n", ""),
		(format!("{dbg}( zz_r4c_missing )"), "D:zz_r4c_missing\nD:zz_r4c_missing\nD:echo R\nR\n", ""),
		(format!("{xt}zz_r4c_missing a"), "R\n", "+ zz_r4c_missing a\n+ echo R\n"),
		(
			format!("{xt}x=$(zz_r4c_missing a); echo $x"),
			"R\n",
			"++ zz_r4c_missing a\n++ echo R\n+ x=R\n+ echo R\n",
		),
	] {
		let (o, e, _) = run(&src);
		assert_eq!((o.as_str(), e.as_str()), (out, err), "{src}");
	}
}

/// A failed `exec` ends a non-interactive shell unless `execfail` is set.
#[test]
fn failed_exec_and_execfail() {
	let (out, err, status) = run("exec nosuch; echo after $?");
	assert_eq!(
		(out.as_str(), err.as_str(), status),
		("", "bash: line 1: exec: nosuch: not found\n", 127)
	);
	let (out, ..) = run("shopt -s execfail; exec nosuch; echo after $?");
	assert_eq!(out, "after 127\n");
}

/// A file the OS will not execute (`ENOEXEC`: no `#!`) runs as bash's
/// `shell_execve` runs it: a new shell started from the command's
/// environment (prefix assignments and exports, not shell variables,
/// functions or aliases), `$0` and the message prefix the path, the
/// arguments its positional parameters, its exit status the command's.
#[test]
fn a_script_without_shebang_starts_from_the_command_environment() {
	let fs = MemFs::new();
	fs.add_file(
		"/work/plain",
		b"echo \"$0|$#|$1|$2|[$x][$y][$z]\"; type f a\nnosuch\nexit 23\n",
		0o755,
	);
	let host = FakeHost::new()
		.with_fs(fs)
		.with_spawner(Box::new(|_: SpawnSpec<'_>| Err(std::io::Error::from_raw_os_error(ENOEXEC))));
	let src =
		"x=1; export y=2; f() { :; }; alias a=b; z=3 /work/plain 'two words' ';lit'; echo st=$?";
	let out = run_script(host, src.as_bytes(), &[], Fault::None);
	assert_eq!(
		String::from_utf8_lossy(&out.stdout),
		"/work/plain|2|two words|;lit|[][2][3]\nst=23\n"
	);
	assert_eq!(
		String::from_utf8_lossy(&out.stderr),
		"/work/plain: line 1: type: f: not found\n/work/plain: line 1: type: a: not \
		 found\n/work/plain: line 2: nosuch: command not found\n"
	);
}

/// On a filesystem that gives no file an inode (`MemFs`; on Windows every
/// file has inode 0), a new shell still keeps an inherited `$PWD` only where
/// it names the working directory, as bash 5.2.37 does: `/tmp/` in `/tmp`
/// stays, `/` gives way.
#[test]
fn an_inherited_pwd_without_inodes_stays_only_for_the_working_directory() {
	let (out, ..) =
		run("cd /tmp && PWD=/ bash -c 'echo \"$PWD\"' && PWD=/tmp/ bash -c 'echo \"$PWD\"'");
	assert_eq!(out, "/tmp\n/tmp/\n");
}
