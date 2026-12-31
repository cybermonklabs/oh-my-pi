//! zsh/computil's builtins (`comptags`, `comptry`, `compdescribe`,
//! `compquote`, `compfiles`, `compgroups`) run inside a completion widget
//! of `obash` invoked as `zsh -f -i`, against the real `/bin/zsh -f -i`
//! on the same pty session: the final screens must match.
//!
//! Each case defines a completion function in the rc file that runs the
//! builtin and keeps what it set in globals, binds it as a `zle -C`
//! widget to `^T`, types a command line and `^T`, kills the line and
//! prints the globals. The end-to-end cases drive compsys (`compinit`).
//!
//! After each step the line editor has handled the keys and waits for
//! more ([`Pty::zle_sync`]): completion functions print nothing while they
//! work, for as long as the load on the machine makes them take.

#![cfg(unix)]

mod comp_support;
mod pty_support;
mod zsh_oracle;

use std::{fs, io, path::Path, time::Duration};

use pty_support::{Pty, Spawn, ZLE_SYNC_SCRIPT, differential, have_real_zsh};

/// The bound of waits that run `compinit` or completion functions.
const SLOW: Duration = Duration::from_secs(120);

/// `zsh -f -i` with a plain prompt (a literal `%`, not `%#`, which is `#`
/// for root: [`compsys_kill_signals`]'s screen holds for any user) and the
/// rc file `rc`, in `cwd`.
fn spawn(real: bool, rc: &str, cwd: &Path) -> Spawn {
	let s = if real {
		Spawn::real_zsh()
	} else {
		Spawn::zsh()
	};
	s.args(["-f", "-i"])
		.env("PS1", "%% ")
		.rc_file(".zshrc", rc)
		.zle_sync()
		.size(24, 80)
		.cwd(cwd)
}

/// Type `text`, a line at a time, and wait until the shell has handled it
/// ([`Pty::type_lines`]).
fn keys(pty: &mut Pty, text: &str) -> io::Result<()> {
	pty.type_lines(text, SLOW)
}

/// Source the rc file, clear the screen, then `drive` (each shell's
/// session).
fn prepared(pty: &mut Pty, drive: &impl Fn(&mut Pty) -> io::Result<()>) -> io::Result<()> {
	pty.wait_raw(SLOW)?;
	// `compinit` prints nothing while it works: wait for the marker (the
	// echoed command line has it quoted apart), which also says the sync
	// FIFO is open.
	pty.write(format!(". ~/.zshrc; . ~/{ZLE_SYNC_SCRIPT}; print -r -- RC''DONE\r"))?;
	pty.read_until("RCDONE", SLOW)?;
	pty.zle_sync(SLOW)?;
	keys(pty, "\x0c")?;
	drive(pty)
}

/// Run `drive` against both shells in `cwd` after sourcing the rc file;
/// panic when the final screens differ.
fn same_in(cwd: &Path, rc: &str, drive: impl Fn(&mut Pty) -> io::Result<()>) {
	let run = |pty: &mut Pty| prepared(pty, &drive);
	if !have_real_zsh() {
		let mut ours = spawn(false, rc, cwd).spawn().expect("spawn obash");
		run(&mut ours).expect("pty session");
		return;
	}
	match differential(spawn(false, rc, cwd), spawn(true, rc, cwd), run) {
		Ok((ours, real)) => {
			assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
		},
		Err(e) => panic!("pty session failed: {e}"),
	}
}

/// [`same_in`] in a fresh empty directory.
fn same(rc: &str, drive: impl Fn(&mut Pty) -> io::Result<()>) {
	let dir = tempdir();
	same_in(&dir, rc, drive);
}

/// A fresh directory under the system temp dir.
fn tempdir() -> std::path::PathBuf {
	use std::sync::atomic::{AtomicU32, Ordering};
	static N: AtomicU32 = AtomicU32::new(0);
	let d = std::env::temp_dir().join(format!(
		"computil-pty-{}-{}",
		std::process::id(),
		N.fetch_add(1, Ordering::Relaxed)
	));
	let _ = fs::remove_dir_all(&d);
	fs::create_dir_all(&d).expect("temp dir");
	d
}

/// An rc file binding `^T` to the completion function `_t` with `body`.
fn widget(body: &str) -> String {
	format!("_t() {{\n{body}\n}}\nzle -C t complete-word _t\nbindkey '^T' t\n")
}

/// Type `line`, run the widget, kill the line and print `out`.
fn complete_then_print(line: &str) -> impl Fn(&mut Pty) -> io::Result<()> + '_ {
	move |pty| {
		keys(pty, line)?;
		keys(pty, "\x14")?;
		keys(pty, "\x15print -rl -- \"${out[@]}\"\r")
	}
}

#[test]
fn builtins_refuse_outside_completion() {
	same("", |pty| {
		keys(
			pty,
			"comptags -i x a; comptry a; compdescribe -i a b; compquote x; compfiles -p a; \
			 compgroups g; comparguments -i x; compvalues -i x; echo $?\r",
		)
	});
}

#[test]
fn comptags_and_comptry_sets() {
	let rc = widget(
		"out=()\ncomptags -i ctx a b c d e:lbl\ncomptry a b x\ncomptry -s c d\ncomptry a\ncomptags \
		 -T; out+=(T$?)\ncomptags -C cc; out+=($cc)\nwhile comptags -N; do comptags -S s; \
		 out+=(\"${(j:,:)s}\"); comptags -R a; out+=(R$?); done\nout+=(N$?)\ncomptags -T; out+=(T$?)",
	);
	same(&rc, complete_then_print("foo "));
}

#[test]
fn comptags_a_walks_labels() {
	let rc = widget(
		"out=()\ncomptags -i ctx files opts\ncomptry files files:-local:local\\ files \
		 files:globbed:desc opts\ncomptags -N\nwhile comptags -A files t d; do out+=(\"$t|$d\"); \
		 done\nout+=(A$?)\ncomptags -A opts t; out+=(\"$t\" $?)",
	);
	same(&rc, complete_then_print("foo "));
}

#[test]
fn comptry_m_patterns_and_braces() {
	let rc = widget(
		"out=()\ncomptags -i ctx alpha beta gamma delta alpine\ncomptry -m 'al* {g,d}*:lab' \
		 'beta'\ncomptags -N; comptags -S s; out+=(\"${(j:,:)s}\")\ncomptags -N; comptags -S s; \
		 out+=(\"${(j:,:)s}\" $?)",
	);
	same(&rc, complete_then_print("foo "));
}

#[test]
fn comptags_errors() {
	let rc = widget(
		"out=()\ncomptags -x; out+=($?)\ncomptags -Q a; out+=($?)\ncomptags -N; out+=($?)\ncomptry \
		 a; out+=($?)\ncomptags -i ctx a\ncomptags -C; out+=($?)\ncomptags -C a b; \
		 out+=($?)\ncomptags -i-; out+=($?)",
	);
	same(&rc, complete_then_print("foo "));
}

#[test]
fn compdescribe_descriptions() {
	let rc = widget(
		"out=()\nlocal -a a m o\na=('foo:first thing' 'bar:second thing' baz 'qu\\:x:has \
		 colon')\no=(-J grp -X expl)\ncompdescribe -I '' 30 ' -- ' o a\nwhile compdescribe -g csl \
		 opts mats dpys; \
		 do\nout+=(\"$csl|${(j:,:)opts}|${(j:,:)mats}|${(j:,:)dpys}\")\ndone\nout+=(G$?)",
	);
	same(&rc, complete_then_print("foo "));
}

#[test]
fn compdescribe_groups_same_descriptions() {
	let rc = widget(
		"out=()\nlocal -a a b o\na=('-a:all things' '--all:all things' '-b:brief' '-c:all things' \
		 -d)\nb=(x1 x2 x3 x4 x5)\no=(-V opts)\ncompdescribe -I '' 40 ' -- ' o -g a b -q\nwhile \
		 compdescribe -g csl opts mats dpys; \
		 do\nout+=(\"$csl|${(j:,:)opts}|${(j:,:)mats}|${(j:,:)dpys}\")\ndone",
	);
	same(&rc, complete_then_print("foo "));
}

#[test]
fn compdescribe_plain_and_errors() {
	let rc = widget(
		"out=()\ncompdescribe -i '' 20 '(a b:c x\\,y)' -- -X foo\ncompdescribe -g csl opts mats \
		 dpys; out+=(\"$?|$csl|${(j:,:)opts}|${(j:,:)mats}|${(j:,:)dpys}\")\ncompdescribe -g csl \
		 opts mats dpys; out+=($?)\ncompdescribe -g a b; out+=($?)\ncompdescribe -i x; \
		 out+=($?)\ncompdescribe -i '' 20 nosuch; out+=($?)\ncompdescribe -z a b c; out+=($?)",
	);
	same(&rc, complete_then_print("foo "));
}

#[test]
fn compquote_follows_the_quoting() {
	let rc = widget(
		"a='x y$z'; b=('a b' \"c'd\" '=e f'); c=$a; d=(\"${b[@]}\")\ncompquote a b; compquote -p c \
		 d; compquote nosuch\ninteger i=3; compquote i\nout=(\"$a\" \"${b[@]}\" \"$c\" \"${d[@]}\")",
	);
	same(&rc, |pty| {
		for line in ["foo ", "foo 'x", "foo \"x", "foo $'x"] {
			keys(pty, line)?;
			keys(pty, "\x14")?;
			keys(pty, "\x15print -rl -- \"${out[@]}\"\r")?;
		}
		Ok(())
	});
}

#[test]
fn compfiles_patterns_and_others() {
	let dir = tempdir();
	for d in ["sub", "sub/deep", "other"] {
		fs::create_dir_all(dir.join(d)).expect("mkdir");
	}
	for f in ["ab.c", "ab.h", ".hidden", "sub/x.c"] {
		fs::write(dir.join(f), "").expect("write");
	}
	let rc = widget(
		"out=()\nlocal -a n acc fake\nn=(''); compfiles -p n acc '' '' '' fake '*.c' '*'; \
		 out+=(\"${(j:,:)n}\")\nn=(''); compfiles -P n acc '' '' '' fake; \
		 out+=(\"${(j:,:)n}\")\nn=(''); compfiles -p- n acc '' '' yes fake '*'; \
		 out+=(\"${(j:,:)n}\")\nacc=(true); n=(''); compfiles -p n acc '' '' '' fake '*'; \
		 out+=(\"${(j:,:)n}\")\nacc=(); fake=('.:fake1 fake\\ 2'); n=(.); compfiles -p n acc / '' \
		 .. fake '*'; out+=(\"${(j:,:)n}\")\nn=(sub/a sub/b other/c); compfiles -r n sub/x; \
		 out+=($? \"${(j:,:)n}\")\nn=(sub/a other/c); compfiles -r n x; out+=($? \
		 \"${(j:,:)n}\")\nn=(a a); compfiles -r n x; out+=($?)\nlocal -a ign; n=($PWD/sub/deep/.. \
		 $PWD $PWD/other); compfiles -i n ign 'parent pwd' $PWD/; \
		 out+=(\"${(j:,:)ign}\")\ncompfiles -q n; out+=($?); compfiles -p n; out+=($?); compfiles \
		 x; out+=($?)",
	);
	same_in(&dir, &rc, |pty| {
		for line in ["ls ab", "ls .h", "ls a\\*"] {
			keys(pty, line)?;
			keys(pty, "\x14")?;
			keys(pty, "\x15print -rl -- \"${out[@]}\"\r")?;
		}
		Ok(())
	});
}

#[test]
fn compgroups_orders_groups() {
	let rc =
		widget("compgroups one two\ncompadd -J two zz yy\ncompadd -V one bb aa\ncompadd -J one cc");
	// The second `^T` waits for the first completion: obash puts the
	// terminal in canonical mode for a moment while it completes, and a
	// `^T` typed then is the kernel's `VSTATUS` on macOS.
	same(&rc, |pty| {
		keys(pty, "foo \x14")?;
		keys(pty, "\x14")
	});
}

// ---- compsys end to end ----------------------------------------------------

/// The rc file of the compsys cases.
const COMPINIT: &str = "autoload -U compinit\ncompinit -u -D\n";

#[test]
fn compsys_describe_lists_git_subcommands() {
	same(COMPINIT, |pty| keys(pty, "git \t"));
}

#[test]
fn compsys_ls_long_options() {
	same(COMPINIT, |pty| keys(pty, "ls --\t"));
}

#[test]
fn compsys_tar_options() {
	same(COMPINIT, |pty| keys(pty, "tar -\t"));
}

#[test]
fn compsys_ssh_hosts_and_options() {
	same(COMPINIT, |pty| {
		keys(pty, "ssh \t")?;
		keys(pty, "\x15ssh -\t")
	});
}

/// zsh 5.9's screen for `kill -<Tab>` on Linux: the signal names of its
/// build against glibc 2.32 or later (6 is `IOT`, 29 `POLL`), as the
/// Debian/Ubuntu zsh 5.9 shows them. A live `/bin/zsh` would test the C
/// library it was built against, not obash.
#[cfg(target_os = "linux")]
const KILL_SIGNALS_5_9: &str =
	"% kill -\n-l  -- list signal names or numbers of specified signals\n-n  -- specify signal \
	 number\n-s  -- specify signal name\n-ALRM    -FPE     -IOT     -PROF    -STKFLT  -TRAP    \
	 -URG     -WINCH\n-BUS     -HUP     -KILL    -PWR     -STOP    -TSTP    -USR1    -XCPU\n-CHLD    \
	 -ILL     -PIPE    -QUIT    -SYS     -TTIN    -USR2    -XFSZ\n-CONT    -INT     -POLL    -SEGV    \
	 -TERM    -TTOU    -VTALRM";

/// The same screen with zsh after 5.9's names (zsh-users/zsh@6d40d9b6):
/// 6 is `ABRT`, which sorts first.
#[cfg(target_os = "linux")]
const KILL_SIGNALS_AFTER_5_9: &str =
	"% kill -\n-l  -- list signal names or numbers of specified signals\n-n  -- specify signal \
	 number\n-s  -- specify signal name\n-ABRT    -CONT    -INT     -PROF    -STKFLT  -TRAP    \
	 -URG     -WINCH\n-ALRM    -FPE     -KILL    -PWR     -STOP    -TSTP    -USR1    -XCPU\n-BUS     \
	 -HUP     -PIPE    -QUIT    -SYS     -TTIN    -USR2    -XFSZ\n-CHLD    -ILL     -POLL    -SEGV    \
	 -TERM    -TTOU    -VTALRM";

/// On Linux obash's screen is zsh after 5.9's ([`KILL_SIGNALS_AFTER_5_9`]),
/// which names 6 `ABRT` where zsh 5.9's names it `IOT`
/// ([`KILL_SIGNALS_5_9`]), with zsh 5.9's installed completion functions;
/// elsewhere it is compared with the real zsh.
#[cfg(target_os = "linux")]
#[test]
fn compsys_kill_signals() {
	let drive = |pty: &mut Pty| keys(pty, "kill -\t");
	let Some(fpath) = comp_support::compsys_fpath() else {
		return;
	};
	let rc = format!("fpath=( {} )\n{COMPINIT}", comp_support::fpath_words(&fpath));
	let dir = tempdir();
	let mut ours = spawn(false, &rc, &dir).spawn().expect("spawn obash");
	prepared(&mut ours, &drive).expect("pty session");
	// obash names 6 `ABRT` (`IOT` its second name), as zsh after 5.9
	// does: a screen with `-IOT`, zsh 5.9's, is a regression.
	let screen = ours.screen().contents();
	assert_eq!(
		screen, KILL_SIGNALS_AFTER_5_9,
		"obash screen:\n{screen}\n--- zsh 5.9 (6 is IOT there):\n{KILL_SIGNALS_5_9}"
	);
}

/// Off Linux obash's screen is compared with the real zsh's (on Linux with
/// zsh after 5.9's: the definition above).
#[cfg(not(target_os = "linux"))]
#[test]
fn compsys_kill_signals() {
	same(COMPINIT, |pty: &mut Pty| keys(pty, "kill -\t"));
}

#[test]
fn compsys_kill_processes() {
	// A fixed process list: the real one differs between the two shells.
	let rc = format!(
		"{COMPINIT}zstyle ':completion:*:*:kill:*:processes' command 'print -l \"  PID TTY TIME \
		 CMD\" \"  101 ttys001 0:00.01 alpha -x\" \"  202 ttys002 0:01.00 beta\"'\n"
	);
	same(&rc, |pty| {
		keys(pty, "kill \t")?;
		keys(pty, "\t")
	});
}

/// Complete `line` with compsys in a directory with files and
/// directories, groups and descriptions shown.
fn files_case(line: &'static str) {
	let dir = tempdir();
	for d in ["dir1", "dir2", ".hid"] {
		fs::create_dir_all(dir.join(d)).expect("mkdir");
	}
	for f in ["file1", "file2", "dir1/inner", "dir1/other", "x.c", "y.h"] {
		fs::write(dir.join(f), "").expect("write");
	}
	let rc = format!(
		"{COMPINIT}zstyle ':completion:*' group-name ''\nzstyle ':completion:*:descriptions' format \
		 '-- %d --'\n"
	);
	same_in(&dir, &rc, move |pty| keys(pty, line));
}

#[test]
fn compsys_files_list() {
	files_case("ls \t");
}

#[test]
fn compsys_directories_for_cd() {
	files_case("cd \t");
}

#[test]
fn compsys_files_in_a_subdirectory() {
	files_case("ls dir1/\t");
}

#[test]
fn compsys_files_with_a_glob_pattern() {
	files_case("cc \t");
}

#[test]
fn compsys_hidden_files() {
	files_case("ls .\t");
}

/// Completion lists sort by the collation of `LC_COLLATE`, set directly or
/// through `LC_ALL`: `en_US.UTF-8` orders case and punctuation apart from
/// byte order (glibc's, and macOS's from FreeBSD). A `compadd` list (the
/// sort of the permanent match lists) and an option list with descriptions
/// (`_describe`), compared with the real zsh. The completion snapshot cases
/// run in the C collation (`zsh_comp_pty`'s `LC_COLLATE=C`), so they cannot
/// tell. `locale -a` names the locale as glibc normalizes its codeset
/// (`en_US.utf8`) or as macOS names its directory (`en_US.UTF-8`).
#[test]
fn completion_lists_follow_lc_collate() {
	let locales = std::process::Command::new("locale").arg("-a").output();
	if !locales.is_ok_and(|o| {
		String::from_utf8_lossy(&o.stdout)
			.lines()
			.any(|l| matches!(l, "en_US.utf8" | "en_US.UTF-8"))
	}) {
		zsh_oracle::uncompared("no en_US.UTF-8 locale on this machine");
		// A test that compared nothing has not passed.
		assert!(
			zsh_oracle::allow_uncompared(),
			"UNCOMPARED is no pass: no en_US.UTF-8 locale on this machine; generate it, or set \
			 PI_TEST_ALLOW_UNCOMPARED=1 to let the test go on without it"
		);
		return;
	}
	for var in ["LC_ALL", "LC_COLLATE"] {
		let rc = format!(
			"{var}=en_US.UTF-8\n{}",
			widget("compadd -J g -- Foobar FooBaz quux Quux _alpha .beta Alpha b-c bc")
		);
		same(&rc, |pty| keys(pty, ": \x14"));
		same(&format!("{var}=en_US.UTF-8\n{COMPINIT}"), |pty| keys(pty, "print -\t"));
	}
}
