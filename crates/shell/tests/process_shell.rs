//! `omp_shell::process` command-line behavior and interactive prompts,
//! with zsh parity checked against the real zsh ([`zsh_oracle`]) and bash
//! parity against the real bash ([`process_support::real_bash`]).

#![cfg(unix)]

mod process_support;
mod pty_support;
mod zsh_oracle;

use std::{
	ffi::{CStr, OsStr, OsString},
	fs, io,
	os::unix::{
		fs::PermissionsExt as _,
		process::{CommandExt, ExitStatusExt as _},
	},
	process::Command,
};

use omp_shell::sys::proc;
use process_support::{End::Exit, Outcome, Run, have_zsh, real, real_bash};
use pty_support::{Spawn, TIMEOUT};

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
		let ours = Run::obash("zsh", args).go();
		assert_eq!(
			String::from_utf8_lossy(&ours.stdout),
			String::from_utf8_lossy(&Run::new(zsh_oracle::path(), "zsh", args).go().stdout),
			"{args:?}"
		);
		assert!(ours.stderr.is_empty(), "{args:?}: {}", String::from_utf8_lossy(&ours.stderr));
		assert_eq!(ours.code, Some(0));
	}
}

#[test]
fn version_names_zsh_59() {
	let ours = Run::obash("zsh", &["--version"]).go();
	let text = String::from_utf8_lossy(&ours.stdout);
	assert!(text.starts_with("zsh 5.9 (") && text.ends_with(")\n"), "{text}");
	assert_eq!(ours.code, Some(0));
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
		assert_eq!(
			Run::obash("zsh", args).go(),
			Run::new(zsh_oracle::path(), "zsh", args).go(),
			"{args:?}"
		);
	}
}

/// The name and home directory of the user running the tests: their
/// password database entry, if they have one.
fn passwd_entry() -> Option<(String, String)> {
	// SAFETY: getpwuid returns a pointer into static storage (or null),
	// read before any other call can replace it.
	unsafe {
		let pw = libc::getpwuid(libc::getuid());
		if pw.is_null() {
			return None;
		}
		let text =
			|p: *const libc::c_char| std::ffi::CStr::from_ptr(p).to_string_lossy().into_owned();
		Some((text((*pw).pw_name), text((*pw).pw_dir)))
	}
}

/// The login name of the test's session (`getlogin`), when it has one: the
/// shells the tests start share the session. glibc answers only for a
/// process with an audit login uid, or with a terminal it finds in utmp
/// (the shells' standard input is `/dev/null`); macOS answers the session's
/// login name, which can be another user's than the uid's.
fn login_name() -> Option<String> {
	// SAFETY: getlogin returns null or a NUL-terminated name in static
	// storage, copied out at once; nothing else in this process calls it.
	let name = unsafe { libc::getlogin() };
	if name.is_null() {
		return None;
	}
	// SAFETY: a NUL-terminated string, read before any other call.
	let name = unsafe { CStr::from_ptr(name) }
		.to_string_lossy()
		.into_owned();
	(!name.is_empty()).then_some(name)
}

/// `script` run as `name` by `program` under `wrap` (a command and its
/// arguments, or none), with `USER=nobody-by-env` and neither `HOME` nor
/// `LOGNAME` set.
fn without_home(
	wrap: &[&'static str],
	program: impl AsRef<OsStr>,
	name: &'static str,
	script: &str,
) -> Outcome {
	Run::script(program, name, script)
		.under(wrap)
		.env("USER", "nobody-by-env")
		.env_remove("HOME")
		.env_remove("LOGNAME")
		.go()
}

const ZSH_USER: &str = "print -r -- \"[$USERNAME] [$HOME] [$(print ~)] [${(%):-%n}] [$LOGNAME]\"";
const BASH_USER: &str =
	"PS1='\\u'; echo \"[${PS1@P}] [${HOME-unset}] [$(echo ~)] [${LOGNAME-unset}]\"";
/// [`BASH_USER`] without `~`.
const BASH_USER_BUT_TILDE: &str =
	"PS1='\\u'; echo \"[${PS1@P}] [${HOME-unset}] [${LOGNAME-unset}]\"";

/// zsh names the user (`USERNAME`, `%n`) and sets the default `HOME` from
/// the password database, and `LOGNAME` from the session's login name
/// ([`login_name`]) when there is one, else from the password database too
/// (zsh 5.9 `Src/params.c:841-846`); bash names the user (`\u`) and expands
/// `~` from it without setting `HOME` or `LOGNAME`; neither reads `USER`.
/// Where the uid running the tests has no entry, the case is reported
/// `UNCOMPARED:` (the next test checks that case as uid 54321, [`AsUid`]).
/// Linux CI gives the shells no login name ([`login_name`]): the case of
/// one is checked on macOS, where the session's can differ from the uid's.
#[test]
fn the_user_name_and_home_come_from_the_password_database() {
	let Some((name, home)) = passwd_entry() else {
		zsh_oracle::uncompared("the uid running the tests has no password database entry");
		return;
	};
	let login = login_name().unwrap_or_else(|| name.clone());
	for (shell, script, want) in [
		("zsh", ZSH_USER, format!("[{name}] [{home}] [{home}] [{name}] [{login}]\n")),
		("bash", BASH_USER, format!("[{name}] [unset] [{home}] [unset]\n")),
	] {
		let ours = without_home(&[], pty_support::obash(), shell, script);
		assert_eq!(
			(String::from_utf8_lossy(&ours.stdout).into_owned(), ours.code),
			(want, Some(0)),
			"{shell}: {}",
			String::from_utf8_lossy(&ours.stderr)
		);
		if let Some(real) = real(shell) {
			assert_eq!(ours, without_home(&[], real, shell, script));
		}
	}
}

/// A uid without a password database entry: zsh has an empty `USERNAME`
/// and `%n` and `HOME=/`, and `LOGNAME` from the session's login name when
/// there is one ([`login_name`]), else empty; bash says `I have no name!`
/// for `\u` and `/` for `~` (`shell.c`'s `get_current_user_info`, whose
/// home `variables.c`'s `sh_get_home_dir` gives the tilde library) and sets
/// no `LOGNAME`; neither takes `USER`. The uid runs as [`AsUid`] says; where
/// it cannot, the test says so.
#[test]
fn a_uid_without_a_password_entry_has_each_shells_defaults() {
	let as_uid = match AsUid::new() {
		Ok(as_uid) => as_uid,
		Err(why) => {
			zsh_oracle::uncompared(&format!("no way to run a uid without an entry: {why}"));
			return;
		},
	};
	// Under Linux's user namespace `getlogin` finds no entry for the uid;
	// macOS keeps the session's login name across `sudo` and `chroot -u`.
	let login = match as_uid {
		AsUid::Namespace => String::new(),
		AsUid::Root(_) => login_name().unwrap_or_default(),
	};
	for (shell, script, want) in [
		("zsh", ZSH_USER, format!("[] [/] [/] [] [{login}]\n")),
		("bash", BASH_USER, "[I have no name!] [unset] [/] [unset]\n".to_owned()),
	] {
		let ours = as_uid.run(None, shell, script);
		assert_eq!(
			(String::from_utf8_lossy(&ours.stdout).into_owned(), ours.code),
			(want, Some(0)),
			"{shell}: {}",
			String::from_utf8_lossy(&ours.stderr)
		);
		if let Some(real) = real(shell) {
			// A bash built `--with-installed-readline` (Homebrew's, the macOS
			// legs') takes its tilde library from that readline, whose own
			// `sh_get_home_dir` (`lib/readline/shell.c`) has no home for a uid
			// without an entry and expands `~` to nothing. bash's own gives
			// `/` (above), as a bash with its bundled readline prints, so `~`
			// is left out of the comparison with a bash linked to a
			// readline library of its own (`otool -L`), and only there.
			let script = if shell == "bash" && links_a_readline_library(&real) {
				BASH_USER_BUT_TILDE
			} else {
				script
			};
			assert_eq!(as_uid.run(None, shell, script), as_uid.run(Some(&real), shell, script));
		}
	}
}

/// Whether the program at `path` is linked to a readline library of its own
/// (macOS: `otool -L` lists `libreadline`). False where `otool` cannot say.
fn links_a_readline_library(path: &std::path::Path) -> bool {
	cfg!(target_os = "macos")
		&& Command::new("otool")
			.arg("-L")
			.arg(path)
			.output()
			.is_ok_and(|out| {
				out.status.success() && String::from_utf8_lossy(&out.stdout).contains("libreadline")
			})
}

/// `~user` is that user's home from the password database, in bash
/// (`tilde_expand_word`, `getpwnam`) as in zsh, and an unknown user's stays
/// as written: obash's bash left every other user's `~root` as written (seen
/// on macOS, where the stand-in database's check ran it). The same inside a
/// parameter expansion's word, for a builtin, a function and an assignment
/// (`${v:-~root}` once stopped those commands: the lookup can wait, and the
/// words were taken for words that cannot), where `~$me` stays as written
/// (tilde expansion comes before parameter expansion).
#[test]
fn a_tilde_with_another_users_name_is_that_users_home() {
	// SAFETY: getpwnam returns null or an entry in static storage, read
	// before any other call can replace it.
	let root_home = unsafe {
		let pw = libc::getpwnam(c"root".as_ptr());
		if pw.is_null() {
			zsh_oracle::uncompared("no password database entry for root");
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
	let ours = Run::script(pty_support::obash(), "bash", &script).go();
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
	if let Some(bash) = real_bash() {
		assert_eq!(ours, Run::script(&bash, "bash", &script).go());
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
	let ours = Run::script(pty_support::obash(), "bash", more).go();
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
	if let Some(bash) = real_bash() {
		assert_eq!(ours, Run::script(&bash, "bash", more).go());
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
		let ours = Run::script(pty_support::obash(), "bash", script).go();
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
		if let Some(bash) = real_bash() {
			assert_eq!(ours, Run::script(&bash, "bash", script).go(), "{script}");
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
	let ours = Run::script(pty_support::obash(), "bash", assoc).go();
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
		let ours = Run::script(pty_support::obash(), "bash", script).go();
		let stderr = String::from_utf8_lossy(&ours.stderr);
		assert_eq!(
			(String::from_utf8_lossy(&ours.stdout).into_owned(), ours.code, stderr.ends_with(error)),
			(String::new(), Some(1), true),
			"{script}: {stderr}"
		);
	}
}

/// How the test runs a shell as uid 54321, which has no password database
/// entry.
enum AsUid {
	/// Linux: an unprivileged user namespace that maps the uid
	/// (`unshare --map-user`).
	Namespace,
	/// macOS, which has no user namespaces: root runs the shell as the uid
	/// (`sudo -n chroot -u`), obash and the real shell from copies in this
	/// directory, which the uid can reach (a home under `/Users` is not open
	/// to other users). The macOS legs' user may use `sudo` without a
	/// password.
	Root(tempfile::TempDir),
}

/// [`AsUid::Namespace`]'s command.
const NAMESPACE: [&str; 4] = ["unshare", "--user", "--map-user=54321", "--map-group=54321"];

/// [`AsUid::Root`]'s command: the program and its arguments follow.
const AS_ROOT: [&str; 8] = ["sudo", "-n", "/usr/sbin/chroot", "-u", "54321", "-g", "54321", "/"];

impl AsUid {
	/// The way this machine has, or why it has none.
	fn new() -> Result<Self, String> {
		if !cfg!(target_os = "macos") {
			let probe = Command::new(NAMESPACE[0])
				.args(&NAMESPACE[1..])
				.arg("true")
				.output();
			return if probe.as_ref().is_ok_and(|out| out.status.success()) {
				Ok(Self::Namespace)
			} else {
				Err(format!("no user namespace to map it: {probe:?}"))
			};
		}
		// SAFETY: getpwuid returns null or a pointer into static storage,
		// only compared with null here.
		if !unsafe { libc::getpwuid(54321) }.is_null() {
			return Err("uid 54321 has a password database entry here".into());
		}
		let probe = Command::new(AS_ROOT[0])
			.args(&AS_ROOT[1..])
			.arg("/usr/bin/true")
			.output();
		if !probe.as_ref().is_ok_and(|out| out.status.success()) {
			return Err(format!("root cannot run a program as it (`sudo -n chroot -u`): {probe:?}"));
		}
		let dir = tempfile::Builder::new()
			.prefix("pi-uid-")
			.tempdir_in("/tmp")
			.map_err(|e| format!("no directory under /tmp: {e}"))?;
		let open =
			|path: &std::path::Path| fs::set_permissions(path, fs::Permissions::from_mode(0o755));
		let copy = dir.path().join("obash");
		open(dir.path())
			.and_then(|()| fs::copy(pty_support::obash(), &copy))
			.and_then(|_| open(&copy))
			.and_then(|()| std::os::unix::fs::symlink(&copy, dir.path().join("zsh")))
			.and_then(|()| std::os::unix::fs::symlink(&copy, dir.path().join("bash")))
			.map_err(|e| format!("no copy of obash the uid can run: {e}"))?;
		Ok(Self::Root(dir))
	}

	/// `script` run as `name` by `program` (obash when `None`) as the uid,
	/// with `USER=nobody-by-env` and neither `HOME` nor `LOGNAME` set.
	fn run(&self, program: Option<&std::path::Path>, name: &'static str, script: &str) -> Outcome {
		let obash = std::path::Path::new(pty_support::obash());
		let Self::Root(dir) = self else {
			return without_home(&NAMESPACE, program.unwrap_or(obash), name, script);
		};
		// The shell's name is its file's: obash's links are named so, and so
		// is the real shell's copy (`real/<name>`). `env -i` drops what
		// `sudo` sets (`USER`, `LOGNAME`, `SUDO_*`, `HOME`).
		let shell = match program {
			None => dir.path().join(name),
			Some(real) => {
				let copy = dir.path().join("real").join(name);
				if !copy.exists() {
					let open = |path: &std::path::Path| {
						fs::set_permissions(path, fs::Permissions::from_mode(0o755))
					};
					fs::create_dir_all(dir.path().join("real"))
						.and_then(|()| open(&dir.path().join("real")))
						.and_then(|()| fs::copy(real, &copy))
						.and_then(|_| open(&copy))
						.unwrap_or_else(|e| panic!("a copy of {} the uid can run: {e}", real.display()));
				}
				copy
			},
		};
		let flags: &[&str] = if name == "zsh" {
			&["-f", "-c"]
		} else {
			&["-c"]
		};
		let out = Command::new(AS_ROOT[0])
			.args(&AS_ROOT[1..])
			.args(["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "USER=nobody-by-env"])
			.arg(&shell)
			.args(flags)
			.arg(script)
			.output()
			.expect("start sudo");
		Outcome {
			stdout: out.stdout,
			stderr: out.stderr,
			code:   out.status.code(),
			signal: out.status.signal(),
			core:   out.status.core_dumped(),
		}
	}
}

/// A standalone shell abandons the externals still running when it exits:
/// a background job without `nohup` gets `TERM`, which ends it. The job's
/// `sleep 600` (`testkit::child::LIFETIME`) outlives the test runner's
/// bound, so only that `TERM` can end it; the test waits for it as long as
/// that takes.
#[test]
fn a_standalone_exit_ends_running_background_externals() {
	let sleep = omp_shell::testkit::child::on_path("sleep");
	let out = Command::new(pty_support::obash())
		.arg("-c")
		.arg(format!("{sleep} 600 >/dev/null 2>&1 </dev/null & echo $!"))
		.output()
		.expect("start obash");
	assert_eq!(out.status.code(), Some(0));
	let pid: libc::pid_t = String::from_utf8(out.stdout)
		.expect("utf-8 pid")
		.trim()
		.parse()
		.expect("the job's pid");
	// A zombie has ended: under a PID 1 that reaps only its own child (a
	// container started with `exec runuser`), an orphan stays one.
	while proc::info(pid).is_some_and(|p| p.state != proc::ProcState::Zombie) {
		std::thread::sleep(std::time::Duration::from_millis(20));
	}
}

/// `$!` of a background pipeline is its last process's pid (zsh runs that
/// stage in the job's shell), as the process reports `$$` itself; it was
/// the shell's virtual pid, unknown to the system.
#[test]
fn a_background_pipelines_bang_is_its_last_process() {
	let script = "T=$(mktemp); /bin/sleep 0.1 | /bin/sh -c 'echo $$ >\"$1\"; exec /bin/sleep 0.1' \
	              sh $T & p=$!; wait; [[ $p == $(<$T) ]] && print last; /bin/rm -f $T";
	let ours = Run::script(pty_support::obash(), "zsh", script).go();
	assert_eq!(
		(ours.stdout.as_slice(), ours.stderr.as_slice(), ours.code),
		(&b"last\n"[..], &b""[..], Some(0))
	);
	if have_zsh() {
		assert_eq!(ours, Run::script(zsh_oracle::path(), "zsh", script).go());
	}
}

/// A login-HOME case: obash runs as `argv0` with `--noprofile` and `args`
/// (and `env` set), without `HOME`, and prints `stdout`.
struct LoginCase {
	argv0:  &'static str,
	args:   Vec<OsString>,
	env:    Option<&'static str>,
	stdout: String,
}

/// bash sets `HOME` from the password database when the environment has
/// none only as a login shell by `argv[0]` (`-bash`, `-sh`), not with `-l`
/// (`-bash -l` sets none) and not in posix mode at startup (`-o posix`,
/// `--posix`, `POSIXLY_CORRECT`, `POSIX_PEDANTIC`; an `sh`'s posix mode
/// starts after). `$0` does not decide: it is the name after `-c string`,
/// or the script. Each shell runs with `--noprofile`: a login shell (`-l`)
/// reads the machine's `/etc/profile` and the user's `~/.profile`, whose
/// commands are the machine's (rustup's `. "$HOME/.cargo/env"` prints an
/// error where `HOME` is unset); `--noprofile` leaves `HOME` as it is.
#[test]
fn bash_sets_home_only_as_a_login_shell_by_argv0() {
	const SHOW: &str = "echo \"[${HOME-unset}] [$0]\"";
	let Some((_, home)) = passwd_entry() else {
		zsh_oracle::uncompared("the uid running the tests has no password database entry");
		return;
	};
	let dir = tempfile::tempdir().expect("a directory for the script");
	let script = dir.path().join("s.sh");
	fs::write(&script, format!("{SHOW}\n")).expect("write the script");
	let show = OsString::from(SHOW);
	let case = |argv0, args: &[&OsStr], env, stdout: String| LoginCase {
		argv0,
		args: std::iter::once(OsStr::new("--noprofile"))
			.chain(args.iter().copied())
			.map(OsStr::to_owned)
			.collect(),
		env,
		stdout,
	};
	let os = |s: &'static str| OsStr::new(s);
	let cases = [
		case("bash", &[os("-c"), &show, os("-x")], None, "[unset] [-x]\n".into()),
		case("-bash", &[script.as_os_str()], None, format!("[{home}] [{}]\n", script.display())),
		case("-sh", &[os("-c"), &show], None, format!("[{home}] [-sh]\n")),
		case("-bash", &[os("-l"), os("-c"), &show], None, "[unset] [-bash]\n".into()),
		case("-bash", &[os("-c"), &show], None, format!("[{home}] [-bash]\n")),
		case("bash", &[os("-l"), os("-c"), &show], None, "[unset] [bash]\n".into()),
		case("-bash", &[os("-o"), os("posix"), os("-c"), &show], None, "[unset] [-bash]\n".into()),
		case("-bash", &[os("+o"), os("posix"), os("-c"), &show], None, format!("[{home}] [-bash]\n")),
		case("-bash", &[os("--posix"), os("-c"), &show], None, "[unset] [-bash]\n".into()),
		case("-bash", &[os("-c"), &show], Some("POSIXLY_CORRECT"), "[unset] [-bash]\n".into()),
		case("-bash", &[os("-c"), &show], Some("POSIX_PEDANTIC"), "[unset] [-bash]\n".into()),
	];
	for LoginCase { argv0, args, env, stdout } in cases {
		let run = |program: &OsStr| {
			let run = Run::new(program, argv0, &args).env_remove("HOME");
			match env {
				Some(name) => run.env(name, "1"),
				None => run,
			}
			.go()
		};
		let ours = run(OsStr::new(pty_support::obash()));
		let shown = format!("{argv0} {args:?} with {env:?}");
		assert_eq!(String::from_utf8_lossy(&ours.stdout), stdout, "{shown}: {ours:?}");
		if let Some(bash) = real_bash() {
			assert_eq!(ours, run(bash.as_os_str()), "{shown}");
		}
	}
}

/// A login shell without `HOME` reads its profile in the home the password
/// database names: bash expands the startup files' `~` as any other
/// (`HOME`, else `sh_get_home_dir`). The database names a home of the
/// test's, whose `.profile` prints a line ([`password_database_home`]).
#[test]
fn a_login_shell_without_home_reads_the_profile_in_its_password_database_home() {
	let dir = tempfile::tempdir().expect("a directory for the home and the files");
	let home = dir.path().join("home");
	fs::create_dir(&home).expect("make the home");
	fs::write(home.join(".profile"), "echo profile-read\n").expect("write the profile");
	let Some(run) = password_database_home(dir.path(), &home) else {
		return;
	};
	let ours = run(OsStr::new(pty_support::obash()));
	assert_eq!(
		(String::from_utf8_lossy(&ours.stdout), ours.end()),
		("profile-read\nbody\n".into(), Some(Exit(0))),
		"{ours:?}"
	);
	if let Some(bash) = real_bash() {
		assert_eq!(ours, run(bash.as_os_str()));
	}
}

/// A shell's run of [`password_database_home`]: the shell's program in,
/// how it ended out.
type LoginRun = Box<dyn Fn(&OsStr) -> Outcome>;

/// How a shell runs as `bash -l -c 'echo body'`, without `HOME`, with a
/// password database whose entry for its user names `home` (files in
/// `dir`). Linux: a user and mount namespace (`unshare --user
/// --map-root-user --mount`) where the test's own database is bind-mounted
/// over `/etc/passwd`, and `/etc/profile` is an empty file. macOS, which
/// has no namespaces and whose database is the directory service's: a
/// library built here (`cc`) and loaded into the shell
/// (`DYLD_INSERT_LIBRARIES`; neither obash nor Homebrew's bash is a protected
/// program) gives the entry of the shell's own user, and no other, the home
/// ([`PW_INTERPOSER`]); `/etc/profile` is the machine's, which prints
/// nothing. Before the case, obash under the library must still name a
/// witness account's own home for `~witness` (root, daemon or nobody: the
/// first that is not the test's own user, whose entry the library does
/// change), or a library that changed every entry would pass. Only a machine
/// with no C compiler at all (`cc` not on PATH) cannot build the library,
/// and the test says so; the CI runner carries Xcode and its tools, so a
/// `cc` that runs and fails, or any other reason the probe cannot prove the
/// compiler absent, is a broken fixture and fails the test. `None`, the test
/// reported uncompared, where neither case can be made.
fn password_database_home(dir: &std::path::Path, home: &std::path::Path) -> Option<LoginRun> {
	if cfg!(target_os = "macos") {
		let (src, lib) = (dir.join("pw.c"), dir.join("pw.dylib"));
		fs::write(&src, PW_INTERPOSER).expect("write the library's source");
		let built = match Command::new("cc")
			.args(["-dynamiclib", "-o"])
			.arg(&lib)
			.arg(&src)
			.output()
		{
			Ok(out) => out,
			Err(err) if err.kind() == io::ErrorKind::NotFound => {
				zsh_oracle::uncompared(&format!(
					"no C compiler (`cc`) to build a library giving the shell a password database \
					 home: {err}"
				));
				return None;
			},
			Err(err) => panic!("the password database library's compiler could not start: {err}"),
		};
		assert!(
			built.status.success(),
			"the password database library did not build ({}): {}",
			built.status,
			String::from_utf8_lossy(&built.stderr)
		);
		let home = home.to_owned();
		let run = move |program: &OsStr, args: &[&str]| {
			Run::new(program, "bash", args)
				.env("DYLD_INSERT_LIBRARIES", &lib)
				.env("PI_TEST_PW_HOME", &home)
				.env_remove("HOME")
				.env_remove("BASH_ENV")
				.env_remove("ENV")
				.go()
		};
		// SAFETY: getuid cannot fail; getpwnam returns null or an entry in
		// static storage, read before any other call can replace it.
		let witness = unsafe {
			let me = libc::getuid();
			[c"root", c"daemon", c"nobody"]
				.into_iter()
				.find_map(|name| {
					let pw = libc::getpwnam(name.as_ptr());
					(!pw.is_null() && (*pw).pw_uid != me).then(|| {
						(
							name.to_string_lossy().into_owned(),
							CStr::from_ptr((*pw).pw_dir).to_string_lossy().into_owned(),
						)
					})
				})
		};
		let (name, witness_home) =
			witness.expect("an account other than the test's user: root, daemon or nobody");
		let seen = run(OsStr::new(pty_support::obash()), &["-c", &format!("echo ~{name}")]);
		assert_eq!(
			String::from_utf8_lossy(&seen.stdout),
			format!("{witness_home}\n"),
			"the stand-in password database gives another user's entry ({name}) the test's home: \
			 {seen:?}"
		);
		return Some(Box::new(move |program: &OsStr| run(program, &["-l", "-c", "echo body"])));
	}
	const MOUNT: &str = "mount --bind \"$PI_TEST_PASSWD\" /etc/passwd && mount --bind \
	                     \"$PI_TEST_PROFILE\" /etc/profile && exec \"$0\" \"$@\"";
	const WRAP: [&str; 7] =
		["unshare", "--user", "--map-root-user", "--mount", "/bin/sh", "-c", MOUNT];
	let passwd = dir.join("passwd");
	fs::write(&passwd, format!("root:x:0:0:root:{}:/bin/sh\n", home.display()))
		.expect("write the password database");
	let profile = dir.join("profile");
	fs::write(&profile, "").expect("write /etc/profile's stand-in");
	let probe = Command::new(WRAP[0])
		.args(&WRAP[1..])
		.arg("true")
		.env("PI_TEST_PASSWD", &passwd)
		.env("PI_TEST_PROFILE", &profile)
		.output();
	if !probe.as_ref().is_ok_and(|out| out.status.success()) {
		zsh_oracle::uncompared(&format!(
			"no user and mount namespace to give the shell a password database: {probe:?}"
		));
		return None;
	}
	Some(Box::new(move |program: &OsStr| {
		Run::new(program, "bash", &["-l", "-c", "echo body"])
			.under(&WRAP)
			.env("PI_TEST_PASSWD", &passwd)
			.env("PI_TEST_PROFILE", &profile)
			.env_remove("HOME")
			.env_remove("BASH_ENV")
			.env_remove("ENV")
			.go()
	}))
}

/// macOS's stand-in password database ([`password_database_home`]): the
/// entry of the process's own user (`getuid`) that the C library's lookups
/// return has `$PI_TEST_PW_HOME` for its home, and every other entry its
/// own (dyld's `__interpose`, which leaves the library's own calls to the
/// real functions). The library takes `DYLD_INSERT_LIBRARIES` out of the
/// environment as it loads, so the shell passes it to no program it runs
/// (`/etc/profile`'s `path_helper`, an arm64e program, cannot load it).
const PW_INTERPOSER: &str = r#"#include <pwd.h>
#include <stdlib.h>
#include <unistd.h>
static struct passwd *home(struct passwd *pw) {
	const char *h = getenv("PI_TEST_PW_HOME");
	if (pw && h && pw->pw_uid == getuid()) pw->pw_dir = (char *)h;
	return pw;
}
static struct passwd *by_uid(uid_t u) { return home(getpwuid(u)); }
static struct passwd *by_name(const char *n) { return home(getpwnam(n)); }
static int by_uid_r(uid_t u, struct passwd *pw, char *b, size_t n, struct passwd **r) {
	int e = getpwuid_r(u, pw, b, n, r);
	if (e == 0 && *r) home(*r);
	return e;
}
static int by_name_r(const char *s, struct passwd *pw, char *b, size_t n, struct passwd **r) {
	int e = getpwnam_r(s, pw, b, n, r);
	if (e == 0 && *r) home(*r);
	return e;
}
__attribute__((constructor)) static void leave_the_environment(void) { unsetenv("DYLD_INSERT_LIBRARIES"); }
__attribute__((used)) static const struct { const void *with, *of; } interposers[]
	__attribute__((section("__DATA,__interpose"))) = {
	{ (const void *)by_uid, (const void *)getpwuid },
	{ (const void *)by_name, (const void *)getpwnam },
	{ (const void *)by_uid_r, (const void *)getpwuid_r },
	{ (const void *)by_name_r, (const void *)getpwnam_r },
};
"#;

/// The bash cases need bash 5.2 or later
/// ([`process_support::BASH_OLDEST`]): an older bash is refused, with a
/// reason naming the version it found, which [`real_bash`] prints on an
/// `UNCOMPARED:` line. Here a stand-in reports the bash of Ubuntu 22.04,
/// 5.1.16; this test prints nothing. The stand-in is written by a child
/// `sh` ([`write_program`]), not by this process.
#[test]
fn the_real_bash_must_be_5_2_or_later() {
	for (line, new_enough) in [
		("GNU bash, version 5.2.21(1)-release (x86_64-pc-linux-gnu)", true),
		("GNU bash, version 5.3.0(1)-release (aarch64-apple-darwin24)", true),
		("GNU bash, version 5.10.0(1)-release", true),
		("GNU bash, version 6.0.0(1)-release", true),
		("GNU bash, version 5.1.16(1)-release (x86_64-pc-linux-gnu)", false),
		("GNU bash, version 5.0.17(1)-release (x86_64-pc-linux-gnu)", false),
		("GNU bash, version 3.2.57(1)-release (arm64-apple-darwin23)", false),
		("zsh 5.9 (x86_64-ubuntu-linux-gnu)", false),
	] {
		assert_eq!(
			process_support::bash_version(line).is_some_and(|v| v >= process_support::BASH_OLDEST),
			new_enough,
			"{line}"
		);
	}
	let dir = tempfile::tempdir().expect("a directory for a stand-in bash");
	let fake = dir.path().join("bash");
	for (version, accepted) in [("5.1.16", false), ("5.2.21", true)] {
		write_program(
			&fake,
			&format!(
				"#!/bin/sh\necho 'GNU bash, version {version}(1)-release (x86_64-pc-linux-gnu)'\n"
			),
		);
		match process_support::bash_at(fake.clone()) {
			Ok(_) => assert!(accepted, "bash {version} was taken"),
			Err(refusal) => {
				assert!(!accepted, "bash {version} was refused: {refusal}");
				assert!(refusal.contains(&format!("version {version}(1)")), "{refusal}");
			},
		}
	}
}

/// Writes `text` to `path`, mode 0755, through a child `sh`, as the vfs
/// tests' `write_program` does. This binary runs its tests as threads of
/// one process: a child another test's thread forks while this process
/// holds the program open for writing keeps a copy of that descriptor until
/// it execs, and running the program meanwhile fails with `ETXTBSY` ("Text
/// file busy"). A child `sh` that wrote it and exited holds none.
fn write_program(path: &std::path::Path, text: &str) {
	let status = Command::new("/bin/sh")
		.args(["-c", "printf '%s' \"$2\" > \"$1\" && chmod 755 \"$1\"", "sh"])
		.arg(path)
		.arg(text)
		.status()
		.unwrap_or_else(|error| panic!("writing {}: {error}", path.display()));
	assert!(status.success(), "writing {}: {status}", path.display());
}

/// A run starts with a core size limit of 1 byte ([`Run`]): a pipe
/// `core_pattern` refuses a dump at 1 and takes any other limit as none,
/// and a file dump needs more than 1 byte. (A hard limit of 0 allows only
/// 0.)
#[cfg(target_os = "linux")]
#[test]
fn a_run_starts_with_a_core_size_limit_of_one_byte() {
	let out = Run::new("/bin/cat", "cat", &["/proc/self/limits"]).go();
	let text = String::from_utf8_lossy(&out.stdout);
	let fields: Vec<&str> = text
		.lines()
		.find(|l| l.starts_with("Max core file size"))
		.unwrap_or_else(|| panic!("no core limit in /proc/self/limits: {out:?}"))
		.split_whitespace()
		.collect();
	let (soft, hard) = (fields[4], fields[5]);
	assert_eq!(soft, if hard == "0" { "0" } else { "1" }, "{fields:?}");
}

/// A run reaches its program by a relative path from any directory, as the
/// obash under test is named under Bazel (its runfiles path,
/// `crates/shell/obash`): one in another directory ([`Run::dumping_in`])
/// and one through a link in a temporary one ([`Run::under`]). Here obash
/// is named by its path relative to the test's directory.
#[test]
fn a_run_reaches_its_program_by_a_relative_path_from_another_directory() {
	let here = std::env::current_dir().expect("the test's directory");
	let obash = fs::canonicalize(pty_support::obash()).expect("the obash under test");
	let here = fs::canonicalize(here).expect("the test's directory");
	let common = here
		.components()
		.zip(obash.components())
		.take_while(|(a, b)| a == b)
		.count();
	let mut relative = std::path::PathBuf::new();
	for _ in here.components().skip(common) {
		relative.push("..");
	}
	relative.extend(obash.components().skip(common));
	assert!(relative.is_relative() && relative.components().count() > 1, "{relative:?}");
	let dir = tempfile::tempdir().expect("another directory");
	let elsewhere = Run::new(&relative, "bash", &["-c", "echo ok"])
		.dumping_in(dir.path())
		.go();
	assert_eq!((elsewhere.stdout.as_slice(), elsewhere.end()), (&b"ok\n"[..], Some(Exit(0))));
	let linked = Run::new(&relative, "bash", &["-c", "echo ok"])
		.under(&["env"])
		.go();
	assert_eq!((linked.stdout.as_slice(), linked.end()), (&b"ok\n"[..], Some(Exit(0))));
}

/// zsh 5.9 runs the program the special `PATH` names, past a function's
/// local that hides it (`local -h PATH`, an ordinary parameter), and a
/// scope that binds only an ordinary local of that name keeps the `hash`
/// pins. Three directories hold a `pinprobe` that prints `search`,
/// `pinned` or `third`, and each script below prints in zsh 5.9 what it
/// expects. obash, a real process starting real programs, ran `third`,
/// the hidden local's, and dropped the pin. The control: a local `PATH`,
/// the special itself, runs `third` inside and `search` after the return;
/// it is checked first.
#[test]
fn a_hidden_zsh_local_path_runs_the_callers_program() {
	use std::{fs, os::unix::fs::PermissionsExt};

	let dir = tempfile::tempdir().expect("probe directories");
	for (name, word) in [("A", "search"), ("B", "pinned"), ("C", "third")] {
		let sub = dir.path().join(name);
		fs::create_dir(&sub).expect("probe directory");
		let probe = sub.join("pinprobe");
		fs::write(&probe, format!("#!/bin/sh\nprintf '%s\\n' {word}\n")).expect("probe file");
		fs::set_permissions(&probe, fs::Permissions::from_mode(0o755)).expect("probe mode");
	}
	// obash as `zsh -f -c SCRIPT` (the member's `Run::script`, which the
	// join's test support does not have).
	let run = |body: &str| {
		let script = format!("PATH=$A\n{body}\n");
		let out = Command::new(pty_support::obash())
			.arg0("zsh")
			.args(["-f", "-c", &script])
			.env("A", dir.path().join("A"))
			.env("B", dir.path().join("B"))
			.env("C", dir.path().join("C"))
			.env_remove("ZDOTDIR")
			.output()
			.expect("start the shell");
		assert_eq!(out.status.code(), Some(0), "{body}: {out:?}");
		String::from_utf8_lossy(&out.stdout).into_owned()
	};
	let pin = "hash pinprobe=$B/pinprobe";
	assert_eq!(
		run(&format!("{pin}; f() {{ local PATH=$C; pinprobe; }}; f; pinprobe")),
		"third\nsearch\n",
		"control: a local PATH"
	);
	assert_eq!(run("f() { local -h PATH=$C; pinprobe; }; f; pinprobe"), "search\nsearch\n");
	assert_eq!(
		run(&format!(
			"g() {{ local PATH=$C; pinprobe; }}; f() {{ local -h PATH=$C; {pin}; g; pinprobe; }}; f; \
			 pinprobe"
		)),
		"pinned\npinned\npinned\n"
	);
	assert_eq!(
		run(&format!(
			"{pin}; f() {{ local -h PATH=$C; unset PATH; PATH=$C; pinprobe; }}; f; pinprobe"
		)),
		"pinned\npinned\n"
	);
}
