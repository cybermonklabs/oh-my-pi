//! `omp_shell::process` command-line behavior and interactive prompts,
//! with zsh parity checked against `/bin/zsh`.

#![cfg(unix)]

mod pty_support;

use std::{ffi::CStr, io, os::unix::process::CommandExt, path::Path, process::Command};

use omp_shell::sys::proc::{self, ProcState};
use pty_support::{Spawn, TIMEOUT};

fn run(program: &str, args: &[&str]) -> (Vec<u8>, Vec<u8>, Option<i32>) {
	let out = Command::new(program)
		.arg0("zsh")
		.args(args)
		.env_remove("ZDOTDIR")
		.output()
		.expect("start the shell");
	(out.stdout, out.stderr, out.status.code())
}

/// obash as `zsh`, without pi's extras: its commands come from `PATH`, as
/// zsh's do.
fn obash(args: &[&str]) -> (Vec<u8>, Vec<u8>, Option<i32>) {
	let args: Vec<&str> = std::iter::once("--no-extras")
		.chain(args.iter().copied())
		.collect();
	run(pty_support::obash(), &args)
}

fn have_zsh() -> bool {
	Path::new("/bin/zsh").exists()
}

#[test]
fn interactive_bash_and_sh_show_a_prompt_before_and_after_commands() -> io::Result<()> {
	let prompted = |screen: &pty_support::Screen| {
		let text = screen.contents();
		text.ends_with('$') || text.ends_with('#')
	};
	for name in ["bash", "sh"] {
		let mut shell = Spawn::obash_as(name)
			.args(["--noprofile", "--norc"])
			.spawn()?;
		shell.wait_screen(TIMEOUT, prompted)?;
		shell.write("echo $((6 * 7))\r")?;
		shell.read_until("\r\n42\r\n", TIMEOUT)?;
		shell.wait_screen(TIMEOUT, prompted)?;
		shell.write("exit\r")?;
		assert_eq!(shell.wait(TIMEOUT)?.code(), Some(0));
	}
	Ok(())
}

#[test]
fn interactive_prompt_defaults_preserve_imported_values_and_stay_out_of_scripts() {
	for (interactive, prompt, expected) in [
		(true, Some("custom> "), "<custom> >\n"),
		(true, Some(""), "<>\n"),
		(false, None, "<unset>\n"),
	] {
		let mut command = Command::new(pty_support::obash());
		command
			.arg0("bash")
			.args(["--noprofile", "--norc"])
			.env_remove("ENV")
			.env_remove("BASH_ENV")
			.env_remove("PS1");
		if interactive {
			command.arg("-i");
		}
		if let Some(prompt) = prompt {
			command.env("PS1", prompt);
		}
		let out = command
			.args(["-c", "printf '<%s>\\n' \"${PS1-unset}\""])
			.output()
			.expect("start the shell");
		assert_eq!(out.status.code(), Some(0));
		assert_eq!(String::from_utf8_lossy(&out.stdout), expected);
	}
}

#[test]
fn help_is_zshs_in_each_emulation() {
	if !have_zsh() {
		return;
	}
	for args in [
		&["--help"][..],
		&["-f", "--help"],
		&["--emulate", "sh", "--help"],
		&["--emulate", "ksh", "--help"],
		&["-o", "shoptionletters", "--help"],
	] {
		let (out, err, status) = obash(args);
		assert_eq!(
			String::from_utf8_lossy(&out),
			String::from_utf8_lossy(&run("/bin/zsh", args).0),
			"{args:?}"
		);
		assert!(err.is_empty(), "{args:?}: {}", String::from_utf8_lossy(&err));
		assert_eq!(status, Some(0));
	}
}

#[test]
fn version_names_zsh_59() {
	let (out, _, status) = obash(&["--version"]);
	let text = String::from_utf8(out).unwrap();
	assert!(text.starts_with("zsh 5.9 (") && text.ends_with(")\n"), "{text}");
	assert_eq!(status, Some(0));
}

#[test]
fn command_strings_and_exit_statuses_match_zsh() {
	if !have_zsh() {
		return;
	}
	for args in [
		&["-f", "-c", "echo $ZSH_NAME $0; print -l a b"][..],
		&["-f", "-c", "exit 3"],
		&["-f", "-c", "print -r -- $ZSH_EXECUTION_STRING"],
		&["-f", "-c", "exit 300"],
		&["-f", "-c", "yes | head -1"],
		&["-f", "--no-such-option"],
	] {
		assert_eq!(obash(args), run("/bin/zsh", args), "{args:?}");
	}
}

/// A standalone shell abandons the externals still running when it exits:
/// a background job without `nohup` gets `TERM` and is gone shortly after.
#[test]
fn a_standalone_exit_ends_running_background_externals() {
	let out = Command::new(pty_support::obash())
		.args(["-c", "/bin/sleep 31 >/dev/null 2>&1 </dev/null & echo $!"])
		.output()
		.expect("start obash");
	assert_eq!(out.status.code(), Some(0));
	let pid: libc::pid_t = String::from_utf8(out.stdout)
		.expect("utf-8 pid")
		.trim()
		.parse()
		.expect("the job's pid");
	let deadline = std::time::Instant::now() + TIMEOUT;
	// A zombie has ended: under a PID 1 that reaps only its own child (a
	// container started with `exec runuser`), the orphaned sleep stays one,
	// and `kill(pid, 0)` still finds it.
	while proc::info(pid).is_some_and(|p| p.state != ProcState::Zombie) {
		assert!(std::time::Instant::now() < deadline, "sleep {pid} still runs after obash exited");
		std::thread::sleep(std::time::Duration::from_millis(20));
	}
}

/// `$!` of a background pipeline is its last process's pid (zsh runs that
/// stage in the job's shell), as the process reports `$$` itself; it was
/// the shell's virtual pid, unknown to the system.
#[test]
fn a_background_pipelines_bang_is_its_last_process() {
	let script = "T=$(/usr/bin/mktemp); /bin/sleep 0.1 | /bin/sh -c 'echo $$ >\"$1\"; exec \
	              /bin/sleep 0.1' sh $T & p=$!; wait; [[ $p == $(<$T) ]] && print last; /bin/rm -f \
	              $T";
	let args = ["-f", "-c", script];
	let ours = obash(&args);
	assert_eq!(ours, (b"last\n".to_vec(), Vec::new(), Some(0)));
	if have_zsh() {
		assert_eq!(ours, run("/bin/zsh", &args));
	}
}

/// What a shell printed and how it ended.
#[derive(Debug, PartialEq, Eq)]
struct Ran {
	stdout: Vec<u8>,
	stderr: Vec<u8>,
	code:   Option<i32>,
}

/// `script` run by `program` as `bash -c`; obash without pi's extras, as
/// [`obash`] runs it.
fn bash_c(program: &str, script: &str) -> Ran {
	let mut command = Command::new(program);
	command.arg0("bash");
	if program == pty_support::obash() {
		command.arg("--no-extras");
	}
	let out = command
		.args(["-c", script])
		.env_remove("ZDOTDIR")
		.output()
		.expect("start the shell");
	Ran { stdout: out.stdout, stderr: out.stderr, code: out.status.code() }
}

/// `/bin/bash` when it is bash 5.2 or later, to compare obash with; else
/// `None`, and the test says that it compares nothing.
fn host_bash() -> Option<&'static str> {
	const BASH: &str = "/bin/bash";
	let version = Command::new(BASH).arg("--version").output();
	let first = version.as_ref().ok().and_then(|out| {
		String::from_utf8_lossy(&out.stdout)
			.lines()
			.next()
			.map(str::to_owned)
	});
	let recent = first.as_deref().and_then(|line| {
		let mut numbers = line
			.split("version ")
			.nth(1)?
			.split(|c: char| !c.is_ascii_digit());
		let major: u32 = numbers.next()?.parse().ok()?;
		let minor: u32 = numbers.next()?.parse().ok()?;
		Some((major, minor) >= (5, 2))
	});
	if recent == Some(true) {
		Some(BASH)
	} else {
		eprintln!("{BASH} is not bash 5.2 or later ({first:?}): nothing is compared with bash");
		None
	}
}

/// `~user` is that user's home from the password database, in bash
/// (`tilde_expand_word`, `getpwnam`) as in zsh, and an unknown user's stays
/// as written: obash's bash left every other user's `~root` as written. The
/// same inside a parameter expansion's word, for a builtin, a function and
/// an assignment (`${v:-~root}` once stopped those commands: the lookup can
/// wait, and the words were taken for words that cannot), where `~$me` stays
/// as written (tilde expansion comes before parameter expansion).
#[test]
fn a_tilde_with_another_users_name_is_that_users_home() {
	// SAFETY: getpwnam returns null or an entry in static storage, read
	// before any other call can replace it.
	let root_home = unsafe {
		let pw = libc::getpwnam(c"root".as_ptr());
		if pw.is_null() {
			eprintln!("no password database entry for root: nothing is tested");
			return;
		}
		CStr::from_ptr((*pw).pw_dir).to_string_lossy().into_owned()
	};
	let script = format!(
		"echo ~root ~root/x ~no-such-user-pi/x\nunset v; me=root\necho ${{v:-~root}} ${{v-~root/x}} \
		 ${{v:-~$me}} ${{v:-~no-such-user-pi}}\nx=${{v:-~root}}; echo \"$x\"\nf() {{ echo \"$@\"; \
		 }}; f ${{v:-~root}}\nw={root_home}/x; echo ${{w#~root}}\necho ~root:x ~no-such-user-pi:x \
		 a:~root\na=([0]=~root); echo \"${{a[0]}}\"\n"
	);
	let ours = bash_c(pty_support::obash(), &script);
	assert_eq!(
		(String::from_utf8_lossy(&ours.stdout).into_owned(), ours.code),
		(
			format!(
				"{root_home} {root_home}/x ~no-such-user-pi/x\n{root_home} {root_home}/x ~root \
				 ~no-such-user-pi\n{root_home}\n{root_home}\n/x\n{root_home}:x ~no-such-user-pi:x \
				 a:~root\n{root_home}\n"
			),
			Some(0)
		),
		"{}",
		String::from_utf8_lossy(&ours.stderr)
	);
	if let Some(bash) = host_bash() {
		assert_eq!(ours, bash_c(bash, &script));
	}
	// Where bash 5.2 and 5.3 agree (checked with 5.2.21 and 5.3.20): a
	// quote before the prefix's `/` keeps an ordinary word's `~root:` (bash
	// `bash_tilde_find_word`, general.c:1201); in double quotes a `${v:=~root}`
	// or `${v=~root}` operand is not tilde-expanded, as it is not assigned;
	// in an assignment's value the `-`/`:-` operand is an assignment context
	// (`~` after `:` too), the `:=` operand and a quoted operand are not.
	let more = "printf '<%s>\\n' ~root:\"x\" ~root:x\"y\" ~root:\\x ~root:'x' ~root\\:x\nunset v; \
	            printf '<%s>\\n' ${v:-~root:\"x\"} ${v:-~root:x}\nunset v; printf '<%s>\\n' \
	            \"${v:=~root}\" \"$v\"; unset v; printf '<%s>\\n' \"${v=~root}\" \"$v\"; unset v; \
	            printf '<%s>\\n' \"${v:=~}\" \"$v\"\nunset v; printf '<%s>\\n' ${v:=~root} \
	            \"$v\"\nunset v; x=${v:-a:~root}; y=${v:-~root:~root}; z=${v-a:~root}; \
	            w=\"${v:-a:~root}\"; printf '<%s>\\n' \"$x\" \"$y\" \"$z\" \"$w\"\nunset v; \
	            u=${v:=a:~root}; printf '<%s>\\n' \"$u\" \"$v\"\nunset v; declare d=${v:-a:~root}; \
	            export e=${v:-a:~root}; printf '<%s>\\n' \"$d\" \"$e\"\n";
	let ours = bash_c(pty_support::obash(), more);
	// One line each, `@` root's home.
	let want: String = [
		"<~root:x>",
		"<~root:xy>",
		"<~root:x>",
		"<~root:x>",
		"<~root:x>",
		"<~root:x>",
		"<@:x>",
		"<~root>",
		"<~root>",
		"<~root>",
		"<~root>",
		"<~>",
		"<~>",
		"<@>",
		"<@>",
		"<a:@>",
		"<@:@>",
		"<a:@>",
		"<a:~root>",
		"<a:~root>",
		"<a:~root>",
		"<a:@>",
		"<a:@>",
	]
	.iter()
	.map(|line| line.replace('@', &root_home) + "\n")
	.collect();
	assert_eq!(
		(String::from_utf8_lossy(&ours.stdout).into_owned(), ours.code),
		(want, Some(0)),
		"{}",
		String::from_utf8_lossy(&ours.stderr)
	);
	if let Some(bash) = host_bash() {
		assert_eq!(ours, bash_c(bash, more));
	}
	// bash starts a tilde-prefix after a `:` in a `${…}` word only in an
	// assignment's value (subst.c:11452: `W_ASSIGNMENT` or `W_ASSIGNRHS`),
	// and in posix mode only where the word has `W_TILDEEXP`, which such a
	// word lacks: not in an ordinary argument that looks like an assignment,
	// not in an indexed array's element. The word keeps its leading prefix
	// in posix mode (subst.c:11486-11493 take it with the assignment's
	// rules). A `${v:=w}` word is an assignment's value with no prefix after
	// a `:` (`W_ASSIGNRHS|W_NOASSNTILDE`, subst.c:4494), and is no element
	// of the array its own element holds; in double quotes, a `${w:-~u}`
	// inside it is quoted too. A here-string is an assignment's value (also
	// in posix mode). In posix mode an indexed array's keyed value expands
	// no prefix at all, where an unkeyed one keeps its leading one. bash
	// 5.2.21 and 5.3.20 agree on each.
	let values = [
		(
			"unset v; echo x=${v:-a:~root}; printf '<%s>\\n' x=${v:-a:~root}; f() { echo \"$@\"; }; \
			 f x=${v:-a:~root}\na=([0]=${v:-a:~root}); declare -a b=([0]=${v:-a:~root}); echo \
			 \"${a[0]} ${b[0]}\"\nunset v; printf '<%s>\\n' ${v:=~root:\"x\"} \"$v\"; unset v; \
			 x=${v:=~root:\"x\"}; printf '<%s>\\n' \"$x\" \"$v\"\nunset v w; printf '<%s>\\n' \
			 \"${v:=${w:-~root}}\" \"$v\"\ncat <<< ~root:\"x\"; cat <<< a:~root; unset v; cat <<< \
			 ${v:-a:~root}\n",
			[
				"x=a:~root",
				"<x=a:~root>",
				"x=a:~root",
				"a:~root a:~root",
				"<@:x>",
				"<@:x>",
				"<@:x>",
				"<@:x>",
				"<~root>",
				"<~root>",
				"@:x",
				"a:@",
				"a:@",
			]
			.as_slice(),
		),
		(
			"set -o posix; unset v; x=${v:-a:~root}; export y=${v:-a:~root}; declare \
			 z=${v:-a:~root}; echo \"$x $y $z\"; x=a:~root; export w=a:~root; echo \"$x $w\"; cat \
			 <<< a:~root; cat <<< ${v:-a:~root}\nunset v; x=${v:-~root:\"x\"}; local_in() { local \
			 l=${v:-~root:\"x\"}; echo \"$l\"; }; readonly ro=${v:-~root:\"x\"}; echo \"$x $ro\"; \
			 local_in\na=([0]=a:~root [1]=~root); declare -a b=([0]=a:~root); c=(a:~root ~root); \
			 echo \"${a[0]} ${a[1]} ${b[0]} ${c[0]} ${c[1]}\"\n",
			[
				"a:~root a:~root a:~root",
				"a:@ a:@",
				"a:@",
				"a:~root",
				"@:x @:x",
				"@:x",
				"a:~root ~root a:~root a:~root @",
			]
			.as_slice(),
		),
		(
			"unset v w; a=([0]=${v:=${w:-a:~root}}); printf '%s | %s\\n' \"${a[0]}\" \"$v\"\nunset v \
			 w; declare -a b=([0]=${v:=${w:-a:~root}}); printf '%s | %s\\n' \"${b[0]}\" \"$v\"\n",
			["a:@ | a:@", "a:@ | a:@"].as_slice(),
		),
	];
	for (script, lines) in values {
		let ours = bash_c(pty_support::obash(), script);
		let want: String = lines
			.iter()
			.map(|line| line.replace('@', &root_home) + "\n")
			.collect();
		assert_eq!(
			(String::from_utf8_lossy(&ours.stdout).into_owned(), ours.code),
			(want, Some(0)),
			"{script}: {}",
			String::from_utf8_lossy(&ours.stderr)
		);
		if let Some(bash) = host_bash() {
			assert_eq!(ours, bash_c(bash, script), "{script}");
		}
	}
	// A keyed value of an associative array is expanded as an assignment's
	// value, `~` after `:` too, a `${…}` in it as one too (in posix mode its
	// leading prefix only), and so is an associative array's key, through a
	// reference to it as well: bash 5.3 (arrayfunc.c:865 and :1062 call
	// expand_assignment_string_to_string, whose expand_string_assignment sets
	// W_TILDEEXP, subst.c:4375) prints `/root a:/root /root`, `a:/root`,
	// `/root:x` and the keys `/root` and `/root/x`, 5.3.20 on Linux. An
	// indexed array's subscript is no tilde-prefix but arithmetic: `[~root]`
	// is `~root`, -1, a bad subscript of an empty array, and `[~]` a syntax
	// error (5.3.20: `[~root]=1: bad array subscript`, `a[~root]: bad array
	// subscript`, `~: arithmetic syntax error: operand expected (error token
	// is "~")`, each ending the command list with 1). bash 5.2 (the Linux
	// runners') keeps `~root` in the associative forms and words its errors
	// otherwise, so these are obash's own expectations, not compared with
	// the host's bash.
	let assoc = "declare -A m=([k]=~root) q=([k]=a:~root) s=([~root]=1); declare -A n t u; \
	             n=([k]=~root); t=([~root]=1); u[~root]=1; unset v; declare -A \
	             c=([k]=${v:-a:~root}); echo \"${m[k]} ${q[k]} ${n[k]} ${!s[@]} ${!t[@]} ${!u[@]} \
	             ${c[k]}\"; declare -A g; declare -n h=g; h[~root]=1; declare -n i=h; \
	             i[~root/x]=2; for k in \"${!g[@]}\"; do echo \"<$k>\"; done | LC_ALL=C sort; set \
	             -o posix; unset v; declare -A d=([k]=${v:-~root:\"x\"}); echo \"${d[k]}\"";
	let ours = bash_c(pty_support::obash(), assoc);
	let r = &root_home;
	assert_eq!(
		(String::from_utf8_lossy(&ours.stdout).into_owned(), ours.code),
		(format!("{r} a:{r} {r} {r} {r} {r} a:{r}\n<{r}/x>\n<{r}>\n{r}:x\n"), Some(0)),
		"{}",
		String::from_utf8_lossy(&ours.stderr)
	);
	for (script, error) in [
		("a=([~root]=1); echo \"st $?\"", "[~root]=1: bad array subscript\n"),
		(
			"a=([~]=1); echo \"st $?\"",
			"~: arithmetic syntax error: operand expected (error token is \"~\")\n",
		),
		("a[~root]=1; echo \"st $?\"", "a[~root]: bad array subscript\n"),
		(
			"a[~]=1; echo \"st $?\"",
			"~: arithmetic syntax error: operand expected (error token is \"~\")\n",
		),
	] {
		let ours = bash_c(pty_support::obash(), script);
		let stderr = String::from_utf8_lossy(&ours.stderr);
		assert_eq!(
			(String::from_utf8_lossy(&ours.stdout).into_owned(), ours.code, stderr.ends_with(error)),
			(String::new(), Some(1), true),
			"{script}: {stderr}"
		);
	}
}
