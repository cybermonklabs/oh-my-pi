//! Which process runs each program a fork starts, and the pid the shell
//! shows for each fork (`$BASHPID`, zsh's `$sysparams[pid]`, `$!`). bash
//! and zsh fork a process for a subshell, a pipeline stage, a substitution
//! and a background job; the programs a fork starts are its children, but
//! the one it runs with `exec` in its own place (its last command, as each
//! shell decides). obash runs its forks in one process, and gives a fork a
//! process of its own, a helper, once it starts a program or its pid is
//! read: the same tree of processes.
//!
//! Each case prints `R $$` first, `A <pid> <ppid>` from each program
//! (`/bin/sh -c 'echo A $$ $PPID'`) and `B <pid>` for the shell's own view
//! of its process. Pids are renamed: the root's `$$` is `R`, the test's own
//! pid `H`, others `P1`, `P2`, ... as they first appear. The expected trees
//! were measured with bash 5.3.0 and 5.2.37 and with zsh 5.9; each row runs
//! the real shell too where it is there.
//!
//! A helper ends with its fork. When obash is killed (`SIGKILL`), each
//! helper ends the programs it started (`TERM`, then `KILL`), where the
//! forks of bash and zsh would run on: nothing of the run is left behind.
//! A program that took its helper's place runs on, as in bash and zsh.

#![cfg(target_os = "linux")]

mod process_support;
mod pty_support;
mod zsh_oracle;

use std::{
	io::{BufRead, BufReader},
	path::{Path, PathBuf},
	time::{Duration, Instant},
};

use process_support::Run;
use pty_support::{TIMEOUT, live};

/// The program each case runs.
const A: &str = "/bin/sh -c 'echo A $$ $PPID'";

/// `text` as `name` runs it: `@A` a program, `@B` the shell's own pid.
fn script(name: &str, text: &str) -> String {
	let (prefix, b) = if name == "zsh" {
		("zmodload zsh/system; echo R $$; ", "echo B $sysparams[pid]")
	} else {
		("echo R $$; ", "echo B $BASHPID")
	};
	format!("{prefix}{}", text.replace("@A", A).replace("@B", b))
}

/// `text`'s output with its pids renamed (the module's header), its status
/// when not 0 and its errors.
fn normalize(out: &process_support::Outcome) -> String {
	let mut names = std::collections::HashMap::new();
	names.insert(std::process::id().to_string(), "H".to_owned());
	let mut others = 0;
	let mut lines = Vec::new();
	let stdout = String::from_utf8_lossy(&out.stdout);
	for (i, line) in stdout.lines().enumerate() {
		let parts: Vec<&str> = line.split_whitespace().collect();
		if i == 0 && parts.len() == 2 && parts[0] == "R" {
			names.insert(parts[1].to_owned(), "R".to_owned());
		}
		let renamed: Vec<String> = parts
			.iter()
			.map(|p| {
				if p.bytes().all(|c| c.is_ascii_digit()) {
					names
						.entry((*p).to_owned())
						.or_insert_with(|| {
							others += 1;
							format!("P{others}")
						})
						.clone()
				} else {
					(*p).to_owned()
				}
			})
			.collect();
		lines.push(renamed.join(" "));
	}
	let mut text = lines.join(" | ");
	match out.end() {
		Some(process_support::End::Exit(0)) => {},
		end => text.push_str(&format!(" || {end:?}")),
	}
	let err = String::from_utf8_lossy(&out.stderr);
	if !err.trim().is_empty() {
		text.push_str(&format!(" || ERR {}", err.trim()));
	}
	text
}

/// The tree of processes `text` gives with `program` as `name`.
fn tree(program: &Path, name: &'static str, text: &str) -> String {
	normalize(&Run::script(program, name, script(name, text)).go())
}

/// Whether the real zsh loads `zsh/system`, which the zsh cases read their
/// pids with.
fn zsh_has_system(zsh: &Path) -> bool {
	Run::script(zsh, "zsh", "zmodload zsh/system && print ok")
		.go()
		.stdout
		== b"ok\n"
}

/// Each case of `cases` (`(id, text, tree)`) with the obash under test,
/// then with the real shell where it is there: every mismatch at once.
fn check(name: &'static str, cases: &[(&str, &str, &str)]) {
	let mut shells = vec![PathBuf::from(pty_support::obash())];
	match process_support::real(name) {
		Some(real) if name != "zsh" || zsh_has_system(&real) => shells.push(real),
		Some(_) => zsh_oracle::uncompared("the real zsh cannot load zsh/system"),
		None => {},
	}
	let mut wrong = Vec::new();
	for shell in &shells {
		for &(id, text, want) in cases {
			let got = tree(shell, name, text);
			if got != want {
				wrong.push(format!(
					"{} as {name}: {id} {text:?}\n  want {want}\n  got  {got}",
					shell.display()
				));
			}
		}
	}
	assert!(wrong.is_empty(), "{} of the trees differ:\n{}", wrong.len(), wrong.join("\n"));
}

#[test]
fn trees_bash() {
	check("bash", BASH);
}

#[test]
fn trees_zsh() {
	check("zsh", ZSH);
}

/// The command name of process `pid`, if it lives.
fn comm(pid: i32) -> Option<String> {
	std::fs::read_to_string(format!("/proc/{pid}/comm"))
		.ok()
		.map(|c| c.trim_end().to_owned())
		.filter(|_| live(pid))
}

/// The live children of process `pid`: every process whose parent it is
/// (`/proc/PID/stat`; `task/PID/children` is not in every kernel).
fn children(pid: i32) -> Vec<i32> {
	pty_support::list_processes()
		.unwrap_or_default()
		.into_iter()
		.filter(|&p| {
			std::fs::read_to_string(format!("/proc/{p}/stat")).is_ok_and(|stat| {
				stat
					.rsplit_once(')')
					.and_then(|(_, rest)| rest.split_whitespace().nth(1))
					.and_then(|ppid| ppid.parse::<i32>().ok())
					== Some(pid)
			})
		})
		.filter(|&p| live(p))
		.collect()
}

/// Wait until `done` holds, for at most `limit`; whether it did.
fn within(limit: Duration, done: impl Fn() -> bool) -> bool {
	let deadline = Instant::now() + limit;
	while !done() {
		if Instant::now() >= deadline {
			return false;
		}
		std::thread::sleep(Duration::from_millis(10));
	}
	true
}

/// Kill `pid` if it still lives.
fn kill(pid: i32) {
	// SAFETY: kill takes integer ids; a gone process is ESRCH.
	unsafe { libc::kill(pid, libc::SIGKILL) };
}

/// `text` as `name` with `program`, killed (`SIGKILL`) once it printed
/// the pid of its job and that job runs `program_name`: the job's pid, its
/// children then, and the shell's end.
fn kill_shell_at(
	program: &Path,
	name: &'static str,
	text: &str,
	program_name: &str,
	at: impl Fn(i32) -> bool,
) -> (i32, Vec<i32>) {
	let mut started = Run::script(program, name, text).own_group().spawn();
	let shell = i32::try_from(started.child.id()).expect("a pid");
	let mut out = BufReader::new(started.child.stdout.take().expect("the shell's output"));
	let mut line = String::new();
	out.read_line(&mut line).expect("read the job's pid");
	let job: i32 = line
		.trim()
		.parse()
		.unwrap_or_else(|_| panic!("a pid, not {line:?}"));
	let ready = within(TIMEOUT, || at(job));
	let family = children(job);
	// SAFETY: kill takes integer ids; the shell is not reaped yet.
	unsafe { libc::kill(shell, libc::SIGKILL) };
	let status = started.child.wait().expect("reap the shell");
	assert!(ready, "{} as {name}: the job {job} did not run {program_name}", program.display());
	assert_eq!(
		std::os::unix::process::ExitStatusExt::signal(&status),
		Some(libc::SIGKILL),
		"{} as {name}: the shell died of the kill",
		program.display()
	);
	(job, family)
}

/// A fork's last program takes its process's place (`exec`): it runs on
/// when the shell is killed, as the forks of bash and zsh do.
fn exec_outlives_kill(name: &'static str) {
	let text = "( /bin/true; exec /bin/sleep 30 ) & echo $!; wait";
	let mut shells = vec![PathBuf::from(pty_support::obash())];
	shells.extend(process_support::real(name));
	for shell in shells {
		let (job, _) =
			kill_shell_at(&shell, name, text, "sleep", |job| comm(job).as_deref() == Some("sleep"));
		std::thread::sleep(Duration::from_millis(500));
		let still = comm(job);
		kill(job);
		assert_eq!(
			still.as_deref(),
			Some("sleep"),
			"{} as {name}: the job's program ran on after the shell's kill",
			shell.display()
		);
	}
}

#[test]
fn exec_outlives_kill_bash() {
	exec_outlives_kill("bash");
}

#[test]
fn exec_outlives_kill_zsh() {
	exec_outlives_kill("zsh");
}

/// The programs a helper started end with obash's kill (`TERM`, then
/// `KILL` after the spawner's grace), and so does the helper: nothing is
/// left. bash's and zsh's forks run on instead; obash's forks end with its
/// process.
fn helper_ends_with_kill(name: &'static str) {
	let text = "( /bin/sleep 30; : ) & echo $!; wait";
	let obash = PathBuf::from(pty_support::obash());
	let (job, family) = kill_shell_at(&obash, name, text, "sleep", |job| {
		children(job)
			.into_iter()
			.any(|c| comm(c).as_deref() == Some("sleep"))
	});
	let sleeps: Vec<i32> = family
		.into_iter()
		.filter(|&c| comm(c).as_deref() == Some("sleep"))
		.collect();
	let gone = within(Duration::from_secs(20), || !live(job) && sleeps.iter().all(|&c| !live(c)));
	for &pid in sleeps.iter().chain([&job]) {
		kill(pid);
	}
	assert!(!sleeps.is_empty(), "as {name}: the helper {job} started the sleep");
	assert!(gone, "as {name}: the helper {job} or its sleep {sleeps:?} ran on after obash's kill");
}

#[test]
fn helper_ends_with_kill_bash() {
	helper_ends_with_kill("bash");
}

#[test]
fn helper_ends_with_kill_zsh() {
	helper_ends_with_kill("zsh");
}

/// A fork whose process is killed ends as by that signal: `wait` gives
/// 128 + its number, and bash reports the job (`Killed`) under the pid the
/// shell gave it. The program the fork was running runs on, as the child of
/// a killed bash or zsh fork does.
fn helper_killed(name: &'static str) {
	let cmd = "( /bin/true; /bin/sleep 30 >/dev/null 2>&1; echo after )";
	let text = format!("{cmd} & echo $!; wait $!; echo st=$?");
	let obash = PathBuf::from(pty_support::obash());
	let mut shells = vec![obash.clone()];
	shells.extend(process_support::real(name));
	for shell in shells {
		let mut started = Run::script(&shell, name, &text).own_group().spawn();
		let mut out = BufReader::new(started.child.stdout.take().expect("the shell's output"));
		let mut err = started.child.stderr.take().expect("the shell's errors");
		let mut line = String::new();
		out.read_line(&mut line).expect("read the job's pid");
		let job: i32 = line
			.trim()
			.parse()
			.unwrap_or_else(|_| panic!("a pid, not {line:?}"));
		let sleeps = || -> Vec<i32> {
			children(job)
				.into_iter()
				.filter(|&c| comm(c).as_deref() == Some("sleep"))
				.collect()
		};
		let ran = within(TIMEOUT, || !sleeps().is_empty());
		let sleeping = sleeps();
		kill(job);
		let mut rest = String::new();
		std::io::Read::read_to_string(&mut out, &mut rest).expect("read the rest");
		let mut errors = String::new();
		std::io::Read::read_to_string(&mut err, &mut errors).expect("read the errors");
		let status = started.child.wait().expect("reap the shell");
		let ran_on = sleeping.iter().all(|&c| live(c));
		for &c in &sleeping {
			kill(c);
		}
		assert!(ran, "{} as {name}: the job {job} started the sleep", shell.display());
		assert_eq!(
			(rest.as_str(), status.code(), ran_on),
			("st=137\n", Some(0), true),
			"{} as {name}: the job ended as by KILL; its sleep ran on",
			shell.display()
		);
		// bash 5.3's notice (5.2 pads the description to fewer columns).
		let notice = format!(
			"bash: line 1: {job} Killed{:21}{}\n",
			"",
			cmd.replace(">/dev/null", "> /dev/null")
		);
		match (name, shell == obash) {
			("zsh", _) => assert_eq!(errors, "", "{} as zsh: no notice", shell.display()),
			(_, true) => assert_eq!(errors, notice, "obash as bash: the notice names the job's pid"),
			(_, false) => assert!(
				errors.contains(&format!("{job} Killed")),
				"{}: the notice names the job's pid: {errors:?}",
				shell.display()
			),
		}
	}
}

#[test]
fn helper_killed_bash() {
	helper_killed("bash");
}

#[test]
fn helper_killed_zsh() {
	helper_killed("zsh");
}

/// `(id, text, tree)` for bash 5.3.0 (5.2.37 gives the same).
const BASH: &[(&str, &str, &str)] = &[
	("top_notlast", "@A; :", "R R | A P1 R"),
	("sub_notlast", "( @B; @A; : )", "R R | B P1 | A P2 P1"),
	("sub_last", "( @B; @A )", "R R | B P1 | A P1 R"),
	("sub_only", "( @A )", "R R | A P1 R"),
	("sub_nested_notlast", "( @B; ( @B; @A; : ); : )", "R R | B P1 | B P2 | A P3 P2"),
	("sub_nested_last", "( @B; ( @B; @A ); : )", "R R | B P1 | B P2 | A P2 P1"),
	("sub_nested_tail", "( @B; ( @B; @A ) )", "R R | B P1 | B P2 | A P2 P1"),
	("stage1_group", "{ @B; @A; } | cat", "R R | B P1 | A P2 P1"),
	("stage1_simple", "@A | cat", "R R | A P1 R"),
	("stagelast_group", "cat </dev/null | { @B; @A; }", "R R | B P1 | A P2 P1"),
	("stagelast_simple", "cat </dev/null | @A", "R R | A P1 R"),
	(
		"stage_both",
		"{ @B; echo s1; @A; } | { @B; cat; echo s2; @A; }",
		"R R | B P1 | B P2 | s1 | A P3 P2 | s2 | A P4 P1",
	),
	("stage_sub", "( @B; @A; : ) | cat", "R R | B P1 | A P2 P1"),
	("cmdsub_notlast", "x=$( @B; @A; : ); echo \"$x\"", "R R | B P1 | A P2 P1"),
	("cmdsub_last", "x=$( @B; @A ); echo \"$x\"", "R R | B P1 | A P1 R"),
	("cmdsub_only", "x=$( @A ); echo \"$x\"", "R R | A P1 R"),
	("procsub_notlast", "cat <( @B; @A; : )", "R R | B P1 | A P2 P1"),
	("procsub_last", "cat <( @B; @A )", "R R | B P1 | A P1 R"),
	("procsub_only", "cat <( @A )", "R R | A P1 R"),
	("bg_simple", "@A & j=$!; wait; echo J $j", "R R | A P1 R | J P1"),
	("bg_group", "{ @B; @A; } & j=$!; wait; echo J $j", "R R | B P1 | A P2 P1 | J P1"),
	("bg_group_notlast", "{ @B; @A; :; } & j=$!; wait; echo J $j", "R R | B P1 | A P2 P1 | J P1"),
	("bg_sub_notlast", "( @B; @A; : ) & j=$!; wait; echo J $j", "R R | B P1 | A P2 P1 | J P1"),
	("bg_sub_only", "( @A ) & j=$!; wait; echo J $j", "R R | A P1 R | J P1"),
	("bg_pipe", "@A | cat & j=$!; wait; echo J $j", "R R | A P1 R | J P2"),
	("bg_in_sub", "( @B; @A & j=$!; wait; echo J $j; : )", "R R | B P1 | A P2 P1 | J P2"),
	("sub_exit_trap", "( trap 'echo t' EXIT; @B; @A )", "R R | B P1 | A P2 P1 | t"),
	("sub_ign_trap", "( trap '' TERM; @B; @A )", "R R | B P1 | A P1 R"),
	("sub_func_last", "f() { @A; }; ( @B; f )", "R R | B P1 | A P2 P1"),
	("stage_func", "f() { @B; @A; }; f | cat", "R R | B P1 | A P2 P1"),
	(
		"sub_eval_last",
		"X='/bin/sh -c '\\''echo A $$ $PPID'\\'''; ( @B; eval \"$X\" )",
		"R R | B P1 | A P2 P1",
	),
	(
		"sub_eval_notlast",
		"X='/bin/sh -c '\\''echo A $$ $PPID'\\'''; ( @B; eval \"$X; :\" )",
		"R R | B P1 | A P2 P1",
	),
	("sub_exec", "( @B; exec @A; echo no )", "R R | B P1 | A P1 R"),
	("sub_time", "{ time ( @B; @A ); } 2>/dev/null", "R R | B P1 | A P2 P1"),
	("sub_if_last", "( @B; if true; then @A; fi )", "R R | B P1 | A P2 P1"),
	("sub_and_last", "( @B; true && @A )", "R R | B P1 | A P2 P1"),
	("sub_bang", "( @B; ! @A )", "R R | B P1 | A P2 P1 || Some(Exit(1))"),
	("coproc_group", "coproc { @B; @A; }; cat <&${COPROC[0]}; wait", "R R | B P1 | A P2 P1"),
	("lastpipe", "shopt -s lastpipe; cat </dev/null | { @B; @A; }", "R R | B R | A P1 R"),
	("fsub_if_last", "( @B; if true; then @A; fi ); :", "R R | B P1 | A P2 P1"),
	("fsub_and_last", "( @B; true && @A ); :", "R R | B P1 | A P2 P1"),
	("fsub_bang", "( @B; ! @A ); :", "R R | B P1 | A P2 P1"),
	("fsub_func_last", "f() { @A; }; ( @B; f ); :", "R R | B P1 | A P2 P1"),
	("fsub_exit_trap", "( trap 'echo t' EXIT; @B; @A ); :", "R R | B P1 | A P2 P1 | t"),
	("fsub_ign_trap", "( trap '' TERM; @B; @A ); :", "R R | B P1 | A P1 R"),
	(
		"fsub_eval_last",
		"X='/bin/sh -c '\\''echo A $$ $PPID'\\'''; ( @B; eval \"$X\" ); :",
		"R R | B P1 | A P2 P1",
	),
	("fsub_exec", "( @B; exec @A; echo no ); :", "R R | B P1 | A P1 R"),
	("fsub_time", "{ time ( @B; @A ); } 2>/dev/null; :", "R R | B P1 | A P2 P1"),
	("fsub_in_group", "{ ( @B; @A ); }; :", "R R | B P1 | A P1 R"),
	("fsub_while", "( @B; while :; do @A; break; done ); :", "R R | B P1 | A P2 P1"),
	("fsub_case", "( @B; case x in x) @A;; esac ); :", "R R | B P1 | A P2 P1"),
	("fsub_redir", "( @B; @A 2>/dev/null ); :", "R R | B P1 | A P2 P1"),
	("fsub_assign", "( @B; V=1 @A ); :", "R R | B P1 | A P1 R"),
	("fsub_err_trap", "( trap 'echo e' ERR; @B; @A ); :", "R R | B P1 | A P2 P1"),
	("fsub_errexit", "( set -e; @B; @A ); :", "R R | B P1 | A P1 R"),
	("fsub_or", "( @B; false || @A ); :", "R R | B P1 | A P2 P1"),
];

/// `(id, text, tree)` for zsh 5.9.
const ZSH: &[(&str, &str, &str)] = &[
	("top_notlast", "@A; :", "R R | A P1 R"),
	// The root's last `( … )` runs in its own process, not a fork of it.
	("sub_in_place", "( @B; echo P $sysparams[ppid] )", "R R | B R | P H"),
	("sub_notlast", "( @B; @A; : ); :", "R R | B P1 | A P2 P1"),
	("sub_last", "( @B; @A ); :", "R R | B P1 | A P1 R"),
	("sub_only", "( @A ); :", "R R | A P1 R"),
	("sub_nested_notlast", "( @B; ( @B; @A; : ); : ); :", "R R | B P1 | B P2 | A P3 P2"),
	("sub_nested_last", "( @B; ( @B; @A ); : ); :", "R R | B P1 | B P2 | A P2 P1"),
	("sub_nested_tail", "( @B; ( @B; @A ) ); :", "R R | B P1 | B P1 | A P1 R"),
	("stage1_group", "{ @B; @A; } | cat", "R R | B P1 | A P1 R"),
	("stage1_simple", "@A | cat", "R R | A P1 R"),
	("stagelast_group", "cat </dev/null | { @B; @A; }", "R R | B R | A P1 R"),
	("stagelast_simple", "cat </dev/null | @A", "R R | A P1 R"),
	(
		"stage_both",
		"{ @B; echo s1; @A; } | { @B; cat; echo s2; @A; }",
		"R R | B R | B P1 | s1 | A P1 R | s2 | A P2 R",
	),
	("stage_sub", "( @B; @A; : ) | cat", "R R | B P1 | A P2 P1"),
	("cmdsub_notlast", "x=$( @B; @A; : ); echo \"$x\"", "R R | B P1 | A P2 P1"),
	("cmdsub_last", "x=$( @B; @A ); echo \"$x\"", "R R | B P1 | A P1 R"),
	("cmdsub_only", "x=$( @A ); echo \"$x\"", "R R | A P1 R"),
	("procsub_notlast", "cat <( @B; @A; : )", "R R | B P1 | A P2 P1"),
	("procsub_last", "cat <( @B; @A )", "R R | B P1 | A P1 R"),
	("procsub_only", "cat <( @A )", "R R | A P1 R"),
	("bg_simple", "@A & j=$!; wait; echo J $j", "R R | A P1 R | J P1"),
	("bg_group", "{ @B; @A; } & j=$!; wait; echo J $j", "R R | B P1 | A P1 R | J P1"),
	("bg_group_notlast", "{ @B; @A; :; } & j=$!; wait; echo J $j", "R R | B P1 | A P2 P1 | J P1"),
	("bg_sub_notlast", "( @B; @A; : ) & j=$!; wait; echo J $j", "R R | B P1 | A P2 P1 | J P1"),
	("bg_sub_only", "( @A ) & j=$!; wait; echo J $j", "R R | A P1 R | J P1"),
	("bg_pipe", "@A | cat & j=$!; wait; echo J $j", "R R | A P1 R | J P2"),
	("bg_in_sub", "( @B; @A & j=$!; wait; echo J $j; : )", "R R | B R | A P1 R | J P1"),
	("sub_exit_trap", "( trap 'echo t' EXIT; @B; @A ); :", "R R | B P1 | A P2 P1 | t"),
	("sub_ign_trap", "( trap '' TERM; @B; @A ); :", "R R | B P1 | A P1 R"),
	("sub_func_last", "f() { @A; }; ( @B; f ); :", "R R | B P1 | A P2 P1"),
	("stage_func", "f() { @B; @A; }; f | cat", "R R | B P1 | A P2 P1"),
	(
		"sub_eval_last",
		"X='/bin/sh -c '\\''echo A $$ $PPID'\\'''; ( @B; eval \"$X\" ); :",
		"R R | B P1 | A P2 P1",
	),
	(
		"sub_eval_notlast",
		"X='/bin/sh -c '\\''echo A $$ $PPID'\\'''; ( @B; eval \"$X; :\" ); :",
		"R R | B P1 | A P2 P1",
	),
	("sub_exec", "( @B; exec @A; echo no ); :", "R R | B P1 | A P1 R"),
	("sub_time", "{ time ( @B; @A ); } 2>/dev/null; :", "R R | B P1 | A P1 R"),
	("sub_if_last", "( @B; if true; then @A; fi ); :", "R R | B P1 | A P1 R"),
	("sub_and_last", "( @B; true && @A ); :", "R R | B P1 | A P1 R"),
	("sub_bang", "( @B; ! @A ); :", "R R | B P1 | A P2 P1"),
	("fsub_in_group", "{ ( @B; @A ); }; :", "R R | B P1 | A P1 R"),
	("fsub_while", "( @B; while :; do @A; break; done ); :", "R R | B P1 | A P2 P1"),
	("fsub_case", "( @B; case x in x) @A;; esac ); :", "R R | B P1 | A P1 R"),
	("fsub_redir", "( @B; @A 2>/dev/null ); :", "R R | B P1 | A P1 R"),
	("fsub_assign", "( @B; V=1 @A ); :", "R R | B P1 | A P1 R"),
	("fsub_err_trap", "( trap 'echo e' ZERR; @B; @A ); :", "R R | B P1 | A P2 P1"),
	("fsub_errexit", "( set -e; @B; @A ); :", "R R | B P1 | A P1 R"),
	("fsub_or", "( @B; false || @A ); :", "R R | B P1 | A P1 R"),
	("ffor_last", "( @B; for i in 1; do @A; done ); :", "R R | B P1 | A P1 R"),
	("ffor_two", "( @B; for i in 1 2; do @A; done ); :", "R R | B P1 | A P2 P1 | A P1 R"),
	("fcase_fall", "( @B; case x in x) @A;& y) :;; esac ); :", "R R | B P1 | A P2 P1"),
	("fbrace_redir", "( @B; { @A; } 2>/dev/null ); :", "R R | B P1 | A P1 R"),
	("fif_else", "( @B; if false; then :; else @A; fi ); :", "R R | B P1 | A P1 R"),
	("fcond_and", "( @B; [[ -n x ]] && @A ); :", "R R | B P1 | A P1 R"),
	("stage_if", "{ @B; if true; then @A; fi; } | cat; :", "R R | B P1 | A P1 R"),
	("cmdsub_if", "x=$( @B; if true; then @A; fi ); echo \"$x\"; :", "R R | B P1 | A P1 R"),
	("bg_if", "{ @B; if true; then @A; fi; } & wait; :", "R R | B P1 | A P1 R"),
	("fsub_zerr_outer", "trap 'echo e' ZERR; ( @B; @A ); :", "R R | B P1 | A P2 P1"),
	("fsub_int_outer", "trap 'echo i' INT; ( @B; @A ); :", "R R | B P1 | A P1 R"),
	("fsub_ign_outer", "trap '' INT; ( @B; @A ); :", "R R | B P1 | A P1 R"),
	("fsub_nested_if", "( @B; ( @B; if true; then @A; fi ); : ); :", "R R | B P1 | B P2 | A P2 P1"),
	("fsub_own_int", "( trap 'echo i' INT; @B; @A ); :", "R R | B P1 | A P2 P1"),
	(
		"fsub_debug_outer",
		"trap 'echo d' DEBUG; ( @B; @A ); :",
		"R R | d | d | B P1 | d | A P2 P1 | d",
	),
	("fsub_trapint_outer", "TRAPINT() { echo i; }; ( @B; @A ); :", "R R | B P1 | A P2 P1"),
	("fsub_own_trapint", "( TRAPINT() { echo i; }; @B; @A ); :", "R R | B P1 | A P2 P1"),
	("fsub_exit_outer", "trap 'echo x' EXIT; ( @B; @A ); :", "R R | B P1 | A P1 R | x"),
	("fsub_zerr_func_outer", "TRAPZERR() { echo e; }; ( @B; @A ); :", "R R | B P1 | A P2 P1"),
	(
		"ffor_nested_last",
		"( @B; for i in 1; do for j in 1; do @A; done; done ); :",
		"R R | B P1 | A P1 R",
	),
];
