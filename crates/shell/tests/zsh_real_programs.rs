//! zsh parity where real programs run: filename generation for an
//! external command (its errors, its qualifiers' code, `$_`), `exec` of a
//! directory, the command table, and a process substitution under
//! `noexec`. The obash binary runs as `zsh -f -c -- SCRIPT` in a new empty
//! directory.
//! Expected output from zsh 5.9 (`zshusers/zsh:5.9`, `zsh -f -c -- SCRIPT`,
//! GNU coreutils) in the same setup.

#![cfg(target_os = "linux")]

mod obash_support;

use std::os::unix::process::CommandExt;

use crate::obash_support::{obash, output};

/// Run `script` as `zsh -f -c -- script` in a new empty directory: stdout,
/// stderr, status.
fn zsh(script: &str) -> (String, String, i32) {
	let dir = tempfile::tempdir().unwrap();
	let mut cmd = obash();
	cmd.arg0("zsh");
	let out = output(cmd.current_dir(dir.path()).args(["-f", "-c", "--", script]));
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status.code().unwrap_or(-1),
	)
}

/// zsh `execcmd_exec` forks for an external command before it generates
/// file names (exec.c:3570, 3611): a glob error there ends the child only,
/// also for a pipeline stage. A word that is no pattern, a `(N)` pattern
/// with no match, and `noglob` pass the words to `ls` as they are.
#[test]
fn glob_errors_beside_real_programs() {
	for (src, out, err, st) in [
		("ls [; print st=$?", "st=2\n", "ls: cannot access '[': No such file or directory\n", 0),
		("ls x* | cat; print st=$?", "st=0\n", "zsh:1: no matches found: x*\n", 0),
		("print x* | cat; print st=$?", "st=0\n", "zsh:1: no matches found: x*\n", 0),
		(
			"noglob command ls x*; print st=$?",
			"st=2\n",
			"ls: cannot access 'x*': No such file or directory\n",
			0,
		),
		("ls x*(N) >/dev/null; print st=$?", "st=0\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execute`: `exec NAME` looks `NAME` up on `PATH` as any command does,
/// so a directory of that name in the current directory is `command not
/// found` (127, exec.c:828); a path to it cannot run (`permission denied`,
/// 126), and a path to nothing is `no such file or directory` (127).
#[test]
fn exec_of_a_directory_or_a_missing_path() {
	for (src, out, err, st) in [
		("mkdir zzdir; exec zzdir; print st=$?", "", "zsh:1: command not found: zzdir\n", 127),
		("mkdir zzdir; exec ./zzdir; print st=$?", "", "zsh:1: permission denied: ./zzdir\n", 126),
		(
			"mkdir zzdir; (exec ./zzdir); print st=$?",
			"st=126\n",
			"zsh:1: permission denied: ./zzdir\n",
			0,
		),
		(
			"mkdir zzdir; (exec zzdir); print st=$?",
			"st=127\n",
			"zsh:1: command not found: zzdir\n",
			0,
		),
		(
			"exec /nonexistent/zz; print st=$?",
			"",
			"zsh:1: no such file or directory: /nonexistent/zz\n",
			127,
		),
		(
			"(exec /nonexistent/zz); print st=$?",
			"st=127\n",
			"zsh:1: no such file or directory: /nonexistent/zz\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `bin_unset` gets an element's node first: `getpmcommand` for a
/// command name not hashed fills the whole command table from `PATH` under
/// `HASH_LIST_ALL` (on by default), so `hash` lists commands afterwards.
#[test]
fn unset_of_a_command_not_hashed_fills_the_table() {
	let count = "(( $(hash | wc -l) > 0 )) && print filled || print empty";
	for (src, out) in [
		(format!("zmodload zsh/parameter; unset 'commands[zz_nosuch]'; {count}"), "filled\n"),
		(format!("zmodload zsh/parameter; {count}"), "empty\n"),
		(
			format!(
				"zmodload zsh/parameter; unsetopt hashlistall; unset 'commands[zz_nosuch]'; {count}"
			),
			"empty\n",
		),
	] {
		assert_eq!(zsh(&src), (out.to_owned(), String::new(), 0), "{src}");
	}
}

/// A builtin `disable` turned off leaves the command to `PATH`: `true` and
/// `command true` run the program, `whence -w` and `type` name it. Before
/// zsh/parameter loads, `commands` is a scalar stub, so an element unset is
/// the range error, and the table then finds `ls` on `PATH`.
#[test]
fn disabled_builtins_beside_real_programs() {
	for (src, out, err, st) in [
		("disable true; command true; print st=$?", "st=0\n", "", 0),
		("disable true; true; print st=$?", "st=0\n", "", 0),
		(
			"PATH=/usr/bin:/bin; disable echo; whence -w echo; type echo",
			"echo: command\necho is /usr/bin/echo\n",
			"",
			0,
		),
		(
			"unset 'commands[ls]'; print st=$? ${+commands[ls]}",
			"st=1 1\n",
			"zsh:1: commands: assignment to invalid subscript range\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execcmd_exec` forks for an external command before it generates
/// file names (exec.c:3570-3613): a glob qualifier's shell code (`+NAME`,
/// `e:…:`) runs in that child, so what it sets (a variable, `REPLY`, a
/// `cd`) stays there, and its `exit` ends only the child, whose status is
/// the command's. A builtin or a function generates its words in the
/// shell. Also behind `command`, for a name not found (the handler runs in
/// the child), with prefix assignments and redirections, and in a
/// subshell, a pipeline or a background job.
#[test]
fn glob_qualifier_code_runs_in_the_child_of_an_external() {
	for (src, out, err, st) in [
		(
			"n=0; > file; hook() { (( n++ )); return 0; }; /bin/echo *(+hook); print n=$n",
			"file\nn=0\n",
			"",
			0,
		),
		("> file; x=0; /bin/echo *(e:'x=1':); print x=$x", "file\nx=0\n", "", 0),
		(
			"mkdir d; > file; h() { cd d; return 0 }; o=$PWD; /bin/echo {d,file}(N+h); [[ $PWD == $o \
			 ]] && print same",
			"d\nsame\n",
			"",
			0,
		),
		("> file; x=0; print *(e:'x=1':); print x=$x", "file\nx=1\n", "", 0),
		("> file; f() { print f: $@ }; x=0; f *(e:'x=1':); print x=$x", "f: file\nx=1\n", "", 0),
		("> file; x=0; /bin/sh -c 'exit 3' *(e:'x=1':); print st=$? x=$x", "st=3 x=0\n", "", 0),
		(
			"> file; x=0; /bin/echo *(e:'x=1':)nomatch; print st=$? x=$x",
			"st=1 x=0\n",
			"zsh:1: no matches found: *(e:x=1:)nomatch\n",
			0,
		),
		(
			"> file; x=0; Y=5 /bin/sh -c 'echo Y=$Y' *(e:'x=1':); print x=$x Y=$Y",
			"Y=5\nx=0 Y=\n",
			"",
			0,
		),
		("> file; x=0; /bin/echo *(e:'x=1':) >out; cat out; print x=$x", "file\nx=0\n", "", 0),
		("> file; /bin/echo *(e:'exit 7':); print st=$?", "st=7\n", "", 0),
		(
			"> file; x=0; nosuchcmd *(e:'x=1':); print st=$? x=$x",
			"st=127 x=0\n",
			"zsh:1: command not found: nosuchcmd\n",
			0,
		),
		(
			"> file; command_not_found_handler() { print handled x=$x; return 9 }; x=0; nosuchcmd \
			 *(e:'x=1':); print st=$? x=$x",
			"handled x=1\nst=9 x=0\n",
			"",
			0,
		),
		("> file; x=0; /bin/echo *(e:'x=1':) & wait; print x=$x", "file\nx=0\n", "", 0),
		(
			"> file; trap 'print exit x=$x' EXIT; x=0; /bin/echo *(e:'x=1':)",
			"file\nexit x=0\n",
			"",
			0,
		),
		("REPLY=x; > f; /bin/echo *(e:true:) >/dev/null; print $REPLY", "x\n", "", 0),
		("> file; x=0; command /bin/echo *(e:'x=1':); print x=$x", "file\nx=0\n", "", 0),
		("> file; x=0; exec /bin/echo *(e:'x=1':)", "file\n", "", 0),
		(
			"> file; x=0; (/bin/echo *(e:'x=1':); print in x=$x); print out x=$x",
			"file\nin x=0\nout x=0\n",
			"",
			0,
		),
		(
			"> file; x=0; /bin/echo *(e:'print -u2 q; x=1':) 2>err; print x=$x; cat err",
			"file\nx=0\n",
			"q\n",
			0,
		),
		("> file; x=0; /bin/echo *(e:'x=1':) | cat; print x=$x", "file\nx=0\n", "", 0),
		("> file; x=0; /bin/echo *(N) *(e:'x=1':); print x=$x", "file file\nx=0\n", "", 0),
		(
			"> file; x=0; for i in 1 2; do /bin/echo $i *(e:'(( x++ ))':); done; print x=$x",
			"x=0\n",
			"zsh:1: no matches found: *(e:(( x++ )):)\nzsh:1: no matches found: *(e:(( x++ )):)\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh sets `$_` to the last word before it generates the file names of
/// the words after the command word (exec.c:3406, 3611), for an external
/// and a builtin: the pattern as written. A qualifier's code that ran
/// since sets it again (`true`). A command word that is a pattern is
/// generated first; `noglob` and a `(N)` pattern before the last word
/// change nothing.
#[test]
fn the_last_word_is_taken_before_filename_generation() {
	for (src, out) in [
		("> a; /bin/echo *(e:'true':) >/dev/null; print -r -- $_", "*(e:true:)\n"),
		("> a; /bin/echo * >/dev/null; print -r -- $_", "*\n"),
		("> a; print *(e:true:) >/dev/null; print -r -- $_", "true\n"),
		("> a; print * >/dev/null; print -r -- $_", "*\n"),
		("> a; print ${:-*} >/dev/null; print -r -- $_", "*\n"),
		("> a; print *(N) x >/dev/null; print -r -- $_", "x\n"),
		("> a; noglob print * >/dev/null; print -r -- $_", "*\n"),
		("> a; /bin/ech* a >/dev/null; print -r -- $_", "a\n"),
		("> a; /bin/ech* >/dev/null; print -r -- $_", "/bin/echo\n"),
		("> a; setopt globsubst; v='*'; print $v >/dev/null; print -r -- $_", "a\n"),
	] {
		assert_eq!(zsh(src), (out.to_owned(), String::new(), 0), "{src}");
	}
}

/// The command word is generated in the shell before zsh decides to
/// fork (exec.c:3237), so a later word's error is the child's, and the
/// list goes on; under `posixbuiltins` the loop goes on after `command`,
/// so `noglob` after `command -p --` is a modifier.
#[test]
fn the_command_word_is_generated_in_the_shell() {
	for (src, out, err, st) in [
		(
			": >zztest; chmod +x zztest; path=(. /bin /usr/bin); zz* miss*; print after=$?",
			"after=1\n",
			"zsh:1: no matches found: miss*\n",
			0,
		),
		(
			"setopt posixbuiltins; command -p -- noglob /bin/echo miss*; print after=$?",
			"miss*\nafter=0\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// A pipeline stage whose external fails filename generation in its child
/// while the writer has written: status 1, the writer's 0 (the control of
/// the stated limit on `print hi | /bin/cat nomatch*`, where the writer
/// may still be writing when the stage ends).
#[test]
fn a_stage_glob_error_after_the_writer_wrote() {
	for (src, out) in [
		("print hi | { read -r x; /bin/cat nomatch*; }; print -r -- $? $pipestatus", "1 0 1\n"),
		(
			"print hi | { read -r x; print -r -- got=$x; /bin/cat nomatch*; }; print -r -- $? \
			 $pipestatus",
			"got=hi\n1 0 1\n",
		),
	] {
		assert_eq!(
			zsh(src),
			(out.to_owned(), "zsh:1: no matches found: nomatch*\n".to_owned(), 0),
			"{src}"
		);
	}
}

/// zsh under `noexec` expands a redirection's target before it tests
/// `EXECOPT` (exec.c:3641-3679), so a process substitution there runs, with
/// `noexec` on: its `builtin NAME` check prints. The shell does not wait for
/// it; the `sleep` at the end lets it run before the shell exits.
#[test]
fn noexec_starts_a_redirection_process_substitution() {
	assert_eq!(
		zsh("f() { setopt localoptions noexec; cat < <(builtin bad); }; f; print after=$?; sleep 1"),
		("after=0\n".to_owned(), "f: no such builtin: bad\n".to_owned(), 0)
	);
}

/// zsh tests each file as its walk meets it (glob.c `insert`): after a
/// glob qualifier's code moved the shell (`cd`), the later files are
/// tested in the directory it moved to, where a relative name may be
/// missing. One word per brace expansion, so the order does not depend on
/// how the file system lists a directory.
#[test]
fn a_qualifier_code_that_moves_the_shell_moves_the_later_tests() {
	for (src, out, err, st) in [
		(
			"mkdir d; > file; h() { cd d; return 0 }; print {d,file}(N+h); print -r -- ${PWD:t}",
			"d\nd\n",
			"",
			0,
		),
		("mkdir d; > file; h() { cd d; cd ..; return 0 }; print {d,file}(N+h)", "d file\n", "", 0),
		(
			"mkdir -p a/x b/x; h() { cd /; return 0 }; print {a,b}/x(N+h); print -r -- $PWD",
			"a/x\n/\n",
			"",
			0,
		),
		("mkdir d; > file; print {d,file}(Ne:'cd d':); print -r -- ${PWD:t}", "d\nd\n", "", 0),
		(
			"mkdir d; > file; h() { cd d; return 0 }; print {d,file}(+h); print -r -- ${PWD:t}",
			"",
			"zsh:1: no matches found: file(+h)\n",
			1,
		),
		(
			"mkdir -p d/e; > file; h() { cd d; return 0 }; print {d,e}(N+h/)",
			"d e\n",
			"h:cd: no such file or directory: d\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh runs a glob qualifier's code with `execode(…, "globqual")`: `xtrace`
/// traces it, at the lines of the command, and `zsh_eval_context` names it
/// `globqual`. An assignment it traced sets zsh's `doneps4`, so the words
/// of the external command (`makecline`) follow without `PS4`; a command
/// after the assignment clears it, and a builtin or prefix assignments
/// print `PS4` anyway.
#[test]
fn a_qualifier_code_is_traced() {
	for (src, out, err) in [
		("> file; setopt xtrace; print *(e:'x=1':)", "file\n", "+zsh:1> x=1 \n+zsh:1> print file\n"),
		(
			"> file; setopt xtrace; print *(e:'print hi >&2':)",
			"file\n",
			"+zsh:1> print hi\nhi\n+zsh:1> print file\n",
		),
		(
			"> file; setopt xtrace; f() { x=1 }; print *(+f)",
			"file\n",
			"+zsh:1> f\n+f:0> x=1 \n+zsh:1> print file\n",
		),
		(
			"> file; setopt xtrace; f() { x=1 }; /bin/echo *(+f)",
			"file\n",
			"+zsh:1> f\n+f:0> x=1 \n/bin/echo file\n",
		),
		(
			"> file; setopt xtrace; A=1 /bin/echo *(e:'x=1':)",
			"file\n",
			"+zsh:1> x=1 \n+zsh:1> A=1 /bin/echo file\n",
		),
		(
			"> file; setopt xtrace; /bin/echo *(e:'x=1; true':)",
			"file\n",
			"+zsh:1> x=1 \n+zsh:1> true\n+zsh:1> /bin/echo file\n",
		),
		(
			"> a; > b; setopt xtrace; /bin/echo *(e:'x=1':)",
			"a b\n",
			"+zsh:1> x=1 \n+zsh:1> x=1 \n/bin/echo a b\n",
		),
		(
			"> file; setopt xtrace; command /bin/echo *(e:'x=1':)",
			"file\n",
			"+zsh:1> x=1 \n/bin/echo file\n",
		),
		(
			"> file; PS4='%N>'; setopt xtrace; /bin/echo *(e:'x=1':)",
			"file\n",
			"zsh>x=1 \n/bin/echo file\n",
		),
		(
			"> file\nsetopt xtrace\n/bin/echo *(e:'x=1':)\n",
			"file\n",
			"+zsh:3> x=1 \n/bin/echo file\n",
		),
		(
			"> file\nsetopt xtrace\nprint *(e:'x=1\ny=2':)\n",
			"file\n",
			"+zsh:3> x=1 \n+zsh:4> y=2 \n+zsh:3> print file\n",
		),
		("> file; print *(e:'print -r -- $zsh_eval_context':)", "cmdarg globqual\nfile\n", ""),
		(
			"> file; setopt xtrace; exec /bin/echo *(e:'x=1':)",
			"file\n",
			"+zsh:1> x=1 \n/bin/echo file\n",
		),
		(
			"> file; setopt xtrace; nosuch *(e:'x=1':); print st=$?",
			"st=127\n",
			"+zsh:1> x=1 \nnosuch file\nzsh:1: command not found: nosuch\n+zsh:1> print 'st=127'\n",
		),
		(
			"> file; setopt xtrace; /bin/echo *(e:'x=1':) >/dev/null; /bin/echo hi >/dev/null",
			"",
			"+zsh:1> x=1 \n/bin/echo file\n+zsh:1> /bin/echo hi\n",
		),
		(
			"> file; setopt xtrace; x=0; /bin/echo *(e:'x=1':) 2>/dev/null; print x=$x 2>/dev/null",
			"file\nx=0\n",
			"+zsh:1> x=0 \n+zsh:1> x=1 \n/bin/echo file\n+zsh:1> print 'x=0'\n",
		),
		(
			"> file; setopt xtrace; /bin/echo *(e:'print -u2 hi':)",
			"file\n",
			"+zsh:1> print -u2 hi\nhi\n+zsh:1> /bin/echo file\n",
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), 0), "{src}");
	}
}

/// zsh `execcmd_exec` refuses `exec NAME` under `restricted` in its
/// precommand loop (exec.c:3321): `exec: NAME: restricted`, status 1, before
/// any redirection is expanded, and the command line ends.
#[test]
#[expect(
	clippy::literal_string_with_formatting_args,
	reason = "A zsh brace group is intentional fixture syntax, not Rust formatting."
)]
fn restricted_exec_is_refused_before_redirections() {
	for (src, out, err, st) in [
		(
			"setopt restricted; exec missing >$(print -u2 expanded; print out); print after=$?",
			"",
			"zsh:exec:1: missing: restricted\n",
			1,
		),
		(
			"setopt restricted; exec missing 2>/dev/null; print after=$?",
			"",
			"zsh:exec:1: missing: restricted\n",
			1,
		),
		(
			"setopt restricted; B=1 exec missing <$(print -u2 ex; print x); print after=$?",
			"",
			"zsh:exec:1: missing: restricted\n",
			1,
		),
		(
			"setopt restricted; exec -c missing >$(print -u2 ex); print after=$?",
			"",
			"zsh:exec:1: missing: restricted\n",
			1,
		),
		(
			"setopt restricted; exec command ls >$(print -u2 x); print after",
			"",
			"zsh:exec:1: ls: restricted\n",
			1,
		),
		("setopt restricted; f() { : }; exec f; print after", "", "zsh:exec:1: f: restricted\n", 1),
		(
			"setopt restricted; exec -a foo ls >$(print -u2 x); print after",
			"",
			"zsh:exec:1: ls: restricted\n",
			1,
		),
		("setopt restricted; B=1 exec; print B=$B", "B=1\n", "", 0),
		(
			"setopt restricted; exec noglob ls <$(print -u2 x); print after",
			"",
			"zsh:exec:1: ls: restricted\n",
			1,
		),
		(
			"setopt restricted posixbuiltins; exec print hi >$(print -u2 x); print after",
			"",
			"zsh:exec:1: print: restricted\n",
			1,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// A last pipeline stage whose simple command ends before zsh decides to
/// fork (no such builtin, no command word, a lone precommand modifier) sets
/// no `STAT_CURSH` (exec.c:3589): `$?` and `$pipestatus` are the earlier
/// stages' (jobs.c:424, 534), unless they ended while the stage waited for
/// a command substitution: then `$?` is the stage's own status (jobs.c:535).
/// `errexit`, `ERR_RETURN` and the ZERR trap judge the pipeline's status.
/// zsh 5.9 crashes (139) on `false | command -p 2>/dev/null`; that row pins
/// the engine's own output.
#[test]
fn pipeline_stage_that_runs_nothing_adds_no_status() {
	for (src, out, err, st) in [
		(
			"f() { setopt localoptions noexec errexit; : | builtin bad; }; f; print after=$?",
			"after=0\n",
			"f: no such builtin: bad\n",
			0,
		),
		(": | builtin bad; print st=$?", "st=0\n", "zsh:1: no such builtin: bad\n", 0),
		("false | builtin bad; print st=$?", "st=1\n", "zsh:1: no such builtin: bad\n", 0),
		(
			"setopt errexit; : | builtin bad; print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		(
			"f() { setopt localoptions noexec; false | builtin bad; }; f; print after=$?",
			"after=0\n",
			"f: no such builtin: bad\n",
			0,
		),
		(": | builtin bad; print $? $pipestatus", "0 0\n", "zsh:1: no such builtin: bad\n", 0),
		("false | builtin bad; print $? $pipestatus", "1 1\n", "zsh:1: no such builtin: bad\n", 0),
		(
			"true | false | builtin bad; print $? $pipestatus",
			"1 0 1\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		(
			"setopt pipefail; false | builtin bad; print $? $pipestatus",
			"1 1\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		(": | true; print $? $pipestatus", "0 0 0\n", "", 0),
		("builtin bad; print $? $pipestatus", "1 1\n", "zsh:1: no such builtin: bad\n", 0),
		(
			"false | builtin bad | cat; print $? $pipestatus",
			"0 1 1 0\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		("false | command; print $? $pipestatus", "1 1\n", "", 0),
		("false | a=1; print $? $pipestatus a=$a", "1 1 a=1\n", "", 0),
		("false | { true }; print $? $pipestatus", "0 1 0\n", "", 0),
		("f() { return 3 }; false | f; print $? $pipestatus", "3 1 3\n", "", 0),
		("false | exec; print $? $pipestatus", "1 1\n", "", 0),
		("false | builtin; print $? $pipestatus", "1 1\n", "", 0),
		("false | noglob; print $? $pipestatus", "1 1\n", "", 0),
		("false | $e; print $? $pipestatus", "1 1\n", "", 0),
		("setopt errexit; false | builtin bad; print st=$?", "", "zsh:1: no such builtin: bad\n", 1),
		("! true | builtin bad; print $? $pipestatus", "1 0\n", "zsh:1: no such builtin: bad\n", 0),
		("false | command -p; print $? $pipestatus", "1 1\n", "", 0),
		("false | a=1 >/dev/null; print $? $pipestatus", "0 1 0\n", "", 0),
		(
			"false | builtin bad 2>/dev/null; print $? $pipestatus",
			"1 1\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		("false | { a=1 }; print $? $pipestatus", "0 1 0\n", "", 0),
		(
			"false | { builtin bad }; print $? $pipestatus",
			"1 1 1\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		(
			"false | (builtin bad); print $? $pipestatus",
			"1 1 1\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		("true | builtin bad; print $? $pipestatus", "0 0\n", "zsh:1: no such builtin: bad\n", 0),
		("false | builtin bad && print yes || print no", "no\n", "zsh:1: no such builtin: bad\n", 0),
		(
			"f() { false | builtin bad }; f; print $? $pipestatus",
			"1 1\n",
			"f: no such builtin: bad\n",
			0,
		),
		("false | command; print $?; false | a=1 | cat; print $? $pipestatus", "1\n0 1 0 0\n", "", 0),
		(
			"setopt xtrace; false | a=1; print $? $pipestatus",
			"1 1\n",
			"+zsh:1> a=1 \n+zsh:1> false\n+zsh:1> print 1 1\n",
			0,
		),
		("false | a=$(exit 3); print $? $pipestatus", "3 1\n", "", 0),
		("false | $(exit 3); print $? $pipestatus", "3 1\n", "", 0),
		("sleep 1 | a=$(exit 3); print $? $pipestatus", "0 0\n", "", 0),
		(
			"false | command -p 2>/dev/null; print $? $pipestatus",
			"",
			"zsh:1: redirection with no command\n",
			1,
		),
		(
			"setopt errexit; : | builtin bad; print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		(
			"f() { setopt localoptions noexec errexit; false | builtin bad; }; f; print after=$?",
			"after=0\n",
			"f: no such builtin: bad\n",
			0,
		),
		("setopt errexit; sleep 1 | a=$(exit 3); print st=$?", "st=0\n", "", 0),
		("setopt errexit; false | a=$(exit 3); print st=$?", "", "", 3),
		(
			"TRAPZERR() { print -u2 zerr }; : | builtin bad; print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		(
			"f() { setopt localoptions errreturn; : | builtin bad; print in=$?; }; f; print after=$?",
			"in=0\nafter=0\n",
			"f: no such builtin: bad\n",
			0,
		),
		("setopt errexit; : | command; print st=$?", "st=0\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// Under `noexec` an assignment in a pipeline's last stage is made (zsh
/// runs the stage as a complex command); a lone assignment is not.
#[test]
fn noexec_makes_a_pipeline_stage_assignments() {
	for (src, out, err, st) in [
		("f() { setopt localoptions noexec; : | a=y; }; f; print a=${+a}", "a=1\n", "", 0),
		("f() { setopt localoptions noexec; : | a=y | :; }; f; print a=${+a}", "a=0\n", "", 0),
		("f() { setopt localoptions noexec; a=y; }; f; print a=${+a}", "a=0\n", "", 0),
		(
			"f() { setopt localoptions noexec; : | a=y; }; f; print a=${+a} ${(t)a}",
			"a=1 scalar\n",
			"",
			0,
		),
		("f() { setopt localoptions noexec; : | a=(y); }; f; print ${(t)a}", "array\n", "", 0),
		("f() { setopt localoptions noexec; : | a=y b=z; }; f; print ${+a}${+b}", "11\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// Under `noexec` a `{var}` redirection to a process substitution is still
/// checked: a readonly `var` is an error (exec.c:3750); to a file it is not.
#[test]
fn noexec_checks_a_process_substitution_fd_variable() {
	for (src, out, err, st) in [
		(
			"readonly fd=9\nf() { setopt localoptions noexec; : {fd}< <(:); }; f; print after=$?",
			"after=1\n",
			"f: can't allocate file descriptor to readonly parameter fd\n",
			0,
		),
		(
			"readonly fd=9\nf() { setopt localoptions noexec; : {fd}<x; }; f; print after=$?",
			"after=0\n",
			"",
			0,
		),
		(
			"readonly fd=9\nf() { setopt localoptions noexec; : {fd}<<<x; }; f; print after=$?",
			"after=0\n",
			"",
			0,
		),
		(
			"readonly fd=9\nf() { setopt localoptions noexec; : {fd}> >(:); }; f; print after=$?",
			"after=1\n",
			"f: can't allocate file descriptor to readonly parameter fd\n",
			0,
		),
		(
			"readonly fd=9\nf() { setopt localoptions noexec; : {fd}<> <(:); }; f; print after=$?",
			"after=1\n",
			"f: can't allocate file descriptor to readonly parameter fd\n",
			0,
		),
		(
			"setopt restricted; f() { setopt localoptions noexec; : > >(:); }; f; print after=$?",
			"after=0\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `N>&WORD`: a WORD that is not a number names a file opened for
/// writing on fd N (and fd 2 for the default fd); a number goes through
/// `zstrtol` (a truncation warning, then the low 32 bits).
#[test]
fn dup_redirection_to_a_name_or_a_long_number() {
	for (src, out, err, st) in [
		(
			"f() { setopt localoptions noexec; : 2>&name; }; f; print after=$? exists=$([[ -e name \
			 ]] && print yes)",
			"after=0 exists=\n",
			"",
			0,
		),
		(": 2>&name; print after=$? $(ls)", "after=0 name\n", "", 0),
		("print hi 1>&name; print after=$? $(ls) $(cat name)", "after=0 name hi\n", "", 0),
		(
			"setopt restricted; f() { setopt localoptions noexec; : 2>&name; }; f; print after=$?",
			"after=1\n",
			"f: writing redirection not allowed in restricted mode\n",
			0,
		),
		(": 3>&name; print $? $(ls)", "0 name\n", "", 0),
		(": {v}>&name; print $? $(ls) ${+v}", "0 name 1\n", "", 0),
		("setopt noclobber; : >x; print hi 1>&x; print $?", "1\n", "zsh:1: file exists: x\n", 0),
		("print hi 2>&name; print $? $(ls)", "hi\n0 name\n", "", 0),
		("print -u2 hi 2>&name; print $? $(cat name)", "0 hi hi\n", "", 0),
		("print hi 1>&name 2>&1; print $? $(cat name)", "0 hi\n", "", 0),
		(
			"setopt restricted; print hi 1>&name; print $? $(ls)",
			"1\n",
			"zsh:1: writing redirection not allowed in restricted mode\n",
			0,
		),
		(": <&0004294967296; print $?", "0\n", "", 0),
		("print hi >&4294967297; print $?", "hi\n0\n", "", 0),
		(
			": <&9999999999999999999; print $?",
			"1\n",
			"zsh:1: number truncated after 18 digits: 9999999999999999999\nzsh:1: -1486618625: bad \
			 file descriptor\n",
			0,
		),
		(
			"f() { setopt localoptions noexec; : 1>&name; }; f; print after=$? $(ls)",
			"after=0\n",
			"",
			0,
		),
		(": <&4294967296; print after=$?", "after=0\n", "", 0),
		(": <&4294967297; print after=$?", "after=0\n", "", 0),
		(
			": <&99999999999999999999; print after=$?",
			"after=1\n",
			"zsh:1: number truncated after 19 digits: 99999999999999999999\nzsh:1: -1981284353: bad \
			 file descriptor\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh runs the last command of `-c` in place of the shell when no trap is
/// set (exec.c:3570-3573): a glob qualifier's code of that external runs in
/// the shell (`ZSH_SUBSHELL` 0); elsewhere it runs in the forked child.
#[test]
fn qualifier_code_of_the_command_run_in_place() {
	for (src, out, err, st) in [
		(": >f\n/bin/echo *(e:'REPLY=$ZSH_SUBSHELL':)", "0\n", "", 0),
		(": >f\n/bin/echo *(e:'REPLY=$ZSH_SUBSHELL':); :", "1\n", "", 0),
		(": >f\ntrap 'print t' EXIT; /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':)", "1\nt\n", "", 0),
		(": >f\n( /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':) )", "1\n", "", 0),
		(": >f\nf() { /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':) }; f", "1\n", "", 0),
		(": >f\nprint x | /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':)", "1\n", "", 0),
		(": >f\nx=1; /bin/echo *(e:'x=2':); print $x", "f\n1\n", "", 0),
		(": >f\n/bin/echo *(e:'print -u2 $ZSH_SUBSHELL':) ; :", "f\n", "1\n", 0),
		(": >f\nexec /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':)", "0\n", "", 0),
		(": >f\n{ /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':) }", "0\n", "", 0),
		(": >f\nif true; then /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':); fi", "0\n", "", 0),
		(": >f\ntrue && /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':)", "0\n", "", 0),
		(": >f\n/bin/echo *(e:'REPLY=$ZSH_SUBSHELL':) &\nwait", "1\n", "", 0),
		(": >f\nfor i in 1; do /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':); done", "0\n", "", 0),
		(": >f\n! /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':)", "1\n", "", 1),
		(": >f\n/bin/echo *(e:'REPLY=$ZSH_SUBSHELL':) >/dev/stderr", "", "0\n", 0),
		(": >f\nx=1 /bin/echo *(e:'REPLY=$ZSH_SUBSHELL':)", "0\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh runs the code of every trailing qualifier group, and of each word
/// with a qualifier, also when two words are equal.
#[test]
fn qualifier_code_of_every_group_and_word() {
	for (src, out, err, st) in [
		(
			": >f\nsetopt extendedglob\nx=outer\n/bin/echo *(#qe:'x=inner':)(#q.)\nprint $x",
			"f\nouter\n",
			"",
			0,
		),
		(
			": >f\nsetopt extendedglob\nx=outer\n/bin/echo *(#q.)(#qe:'x=inner':)\nprint $x",
			"f\nouter\n",
			"",
			0,
		),
		(
			": >f\nsetopt extendedglob\n/bin/echo *(#qe:'x=inner':)(#q.)(#qN)\nprint ${x-unset}",
			"f\nunset\n",
			"",
			0,
		),
		(
			": >file\nn=0\nq() { n=$((n+1)); }\nprint *(+q) *(+q)\nprint calls=$n",
			"file file\ncalls=2\n",
			"",
			0,
		),
		(
			": >file\nn=0\nq() { n=$((n+1)); }\nprint *(+q) ./*(+q)\nprint calls=$n",
			"file ./file\ncalls=2\n",
			"",
			0,
		),
		(
			": >file\nn=0\nq() { n=$((n+1)); }\nprint *(+q); print *(+q)\nprint calls=$n",
			"file\nfile\ncalls=2\n",
			"",
			0,
		),
		(
			": >file\nn=0\nq() { n=$((n+1)); }\nprint {file,file}(+q)\nprint calls=$n",
			"file file\ncalls=2\n",
			"",
			0,
		),
		(
			": >file\nn=0\nq() { n=$((n+1)); }\nprint *(+q) *(+q) *(+q)\nprint calls=$n",
			"file file file\ncalls=3\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh's trace of a simple command with no command word: a newline alone
/// (exec.c:3309); `exec` with redirections only traces its assignments
/// with no newline (exec.c:3893).
#[test]
fn trace_of_a_command_with_no_command_word() {
	for (src, out, err, st) in [
		("setopt xtrace; noglob; print done", "done\n", "\n+zsh:1> print done\n", 0),
		("setopt xtrace; builtin; print done", "done\n", "\n+zsh:1> print done\n", 0),
		("setopt xtrace; exec; print done", "done\n", "\n+zsh:1> print done\n", 0),
		("setopt xtrace; -; print done", "done\n", "\n+zsh:1> print done\n", 0),
		("setopt xtrace; command; print done", "done\n", "+zsh:1> print done\n", 0),
		("setopt xtrace; e=; $e; print done", "done\n", "+zsh:1> e='' \n\n+zsh:1> print done\n", 0),
		("setopt xtrace; exec 3>/dev/null; print done", "done\n", "+zsh:1> print done\n", 0),
		(
			"setopt xtrace; x=1 exec 3>/dev/null; print done",
			"done\n",
			"+zsh:1> x=1 +zsh:1> print done\n",
			0,
		),
		("setopt xtrace; B=9 noglob; print $B", "9\n", "+zsh:1> B=9 \n+zsh:1> print 9\n", 0),
		("setopt xtrace; noglob; builtin; print done", "done\n", "\n\n+zsh:1> print done\n", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// `exec` ends the shell without its `EXIT` trap, also when the program
/// cannot run (zsh `_realexit`).
#[test]
fn exec_runs_no_exit_trap() {
	for (src, out, err, st) in [
		(
			"trap 'print exit:$?' EXIT; command_not_found_handler() { print handler; return 17; }; \
			 exec missing; print after=$?",
			"handler\n",
			"",
			17,
		),
		(
			"TRAPEXIT() { print exit:$?; }; command_not_found_handler() { print handler; return 17; \
			 }; exec missing",
			"handler\n",
			"",
			17,
		),
		(
			"trap 'print exit:$?' EXIT; exec missing; print after=$?",
			"",
			"zsh:1: command not found: missing\n",
			127,
		),
		(
			"(trap 'echo X' EXIT; exec /no-such-file); echo st=$?",
			"st=127\n",
			"zsh:1: no such file or directory: /no-such-file\n",
			0,
		),
		(
			"trap 'echo X' EXIT; exec /no-such-file",
			"",
			"zsh:1: no such file or directory: /no-such-file\n",
			127,
		),
		("trap 'echo X' EXIT; exec print hi", "hi\n", "", 0),
		("trap 'echo X' EXIT; exec /bin/true", "", "", 0),
		("TRAPEXIT() { echo X }; exec /etc", "", "zsh:1: permission denied: /etc\n", 126),
		("trap 'echo X' EXIT; exec missing", "", "zsh:1: command not found: missing\n", 127),
		("(trap 'echo X' EXIT; exec print hi); echo st=$?", "hi\nst=0\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// `disable noglob` makes `noglob` a command name like any other word.
#[test]
fn disabled_noglob_is_not_found() {
	for (src, out, err, st) in [
		(
			": >f\nx=out\ndisable noglob\nnoglob /bin/echo *(e:'x=in':)\nprint x=$x status=$?",
			"x=out status=127\n",
			"zsh:4: command not found: noglob\n",
			0,
		),
		(
			"disable exec; exec /bin/echo hi; print st=$?",
			"st=127\n",
			"zsh:1: command not found: exec\n",
			0,
		),
		(
			"disable builtin; builtin echo hi; print st=$?",
			"st=127\n",
			"zsh:1: command not found: builtin\n",
			0,
		),
		(
			"disable command; command echo hi; print st=$?",
			"st=127\n",
			"zsh:1: command not found: command\n",
			0,
		),
		(
			"disable -r noglob 2>&1; print st=$?",
			"zsh:disable:1: no such hash table element: noglob\nst=1\n",
			"",
			0,
		),
		("disable noglob; enable noglob; noglob print *; print st=$?", "*\nst=0\n", "", 0),
		(
			"disable nocorrect; nocorrect print hi; print st=$?",
			"hi\nst=0\n",
			"zsh:disable:1: no such hash table element: nocorrect\n",
			0,
		),
		("disable -; - print hi; print st=$?", "hi\nst=0\n", "", 0),
		(
			"disable noglob; B=1 noglob; print st=$? B=$B",
			"st=127 B=\n",
			"zsh:1: command not found: noglob\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh calls `command_not_found_handler` as a function, never an alias of
/// that name.
#[test]
fn command_not_found_handler_is_no_alias() {
	for (src, out, err, st) in [
		(
			"command_not_found_handler() { print handler:$1; return 17; }\nalias \
			 command_not_found_handler='print alias'\nexec missing",
			"handler:missing\n",
			"",
			17,
		),
		(
			"command_not_found_handler() { print handler:$1 $#; return 17; }\nexec missing 'a b' c",
			"handler:missing 3\n",
			"",
			17,
		),
		(
			"command_not_found_handler() { print h:$1 }; alias command_not_found_handler='print \
			 alias'; missing; print st=$?",
			"h:missing\nst=0\n",
			"",
			0,
		),
		(
			"command_not_found_handler() { print h $ZSH_SUBSHELL }; nosuch; exec nosuch2",
			"h 1\nh 1\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh closes the trace's copy of stderr in the child that runs
/// `command_not_found_handler` (exec.c:731) and calls it with no trace
/// (`doshfunc`): nothing of it is traced until a function it calls sets
/// the trace to stderr again (exec.c:5485).
#[test]
fn command_not_found_handler_is_not_traced() {
	for (src, out, err, st) in [
		(
			"setopt xtrace; command_not_found_handler() { print h }; nosuch a",
			"h\n",
			"+zsh:1> nosuch a\n",
			0,
		),
		(
			"setopt xtrace; g() { print g }; command_not_found_handler() { print h; g; print after \
			 }; nosuch a",
			"h\ng\nafter\n",
			"+zsh:1> nosuch a\n+g:0> print g\n+command_not_found_handler:0> print after\n",
			0,
		),
		(
			"setopt xtrace; command_not_found_handler() { print h }; (exec nosuch a); print st=$?",
			"h\nst=0\n",
			"+zsh:1> nosuch a\n+zsh:1> print 'st=0'\n",
			0,
		),
		(
			"setopt xtrace; command_not_found_handler() { print $(print in) }; nosuch",
			"in\n",
			"+zsh:1> nosuch\n",
			0,
		),
		(
			"command_not_found_handler() { setopt xtrace; print h }; nosuch; print st=$?",
			"h\nst=0\n",
			"+command_not_found_handler:0> print h\n",
			0,
		),
		(
			"setopt xtrace; command_not_found_handler() { return 3 }; nosuch; print st=$?",
			"st=3\n",
			"+zsh:1> nosuch\n+zsh:1> print 'st=3'\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// `exec` with redirections and no command under `noexec`: with
/// `posixbuiltins` zsh makes its prefix assignments (no value), as an
/// assignment statement with redirections (exec.c:3884-3888).
#[test]
fn noexec_exec_assignments_under_posixbuiltins() {
	for (src, out, err, st) in [
		(
			"setopt posixbuiltins\nf() { setopt localoptions noexec; x=1 exec >out; }; f; print -r \
			 -- ${+x} ${(qq)x}",
			"1 ''\n",
			"",
			0,
		),
		(
			"f() { setopt localoptions noexec; x=1 exec >out; }; f; print -r -- ${+x} ${(qq)x}",
			"0 ''\n",
			"",
			0,
		),
		("setopt posixbuiltins; x=1 exec 2>out; print -r -- ${(qq)x}", "'1'\n", "", 0),
		("x=1 exec 2>out; print -r -- ${+x} ${(qq)x}", "0 ''\n", "", 0),
		(
			"setopt posixbuiltins\nf() { setopt localoptions noexec; x=1 y=2 exec >out; }; f; print \
			 -r -- ${+x}${+y}",
			"11\n",
			"",
			0,
		),
		(
			"setopt posixbuiltins\nf() { setopt localoptions noexec; x=(1) exec >out; }; f; print -r \
			 -- ${(t)x}",
			"array\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execarith` under `XTRACE` (exec.c:5150-5168): `PS4((`, the
/// substituted text, the trace of what a math function runs, then ` ))`;
/// an arithmetic `for` header traces each part as `execfor` does.
#[test]
fn arith_command_trace() {
	for (src, out, err, st) in [
		("setopt xtrace; (( 1 ))", "", "+zsh:1> ((  1  ))\n", 0),
		(
			"functions -M m 0 0 mf; mf() { y=1 }; setopt xtrace; (( m() ))",
			"",
			"+zsh:1> ((  m() +mf:0> y=1 \n ))\n",
			1,
		),
		(
			"setopt xtrace; ((a=1)); ((a++ > 5)); print $? $a",
			"1 2\n",
			"+zsh:1> (( a=1 ))\n+zsh:1> (( a++ > 5 ))\n+zsh:1> print 1 2\n",
			0,
		),
		(
			"setopt xtrace; (( 1/0 )); print st=$?",
			"st=2\n",
			"+zsh:1> ((  1/0 zsh:1: division by zero\n ))\n+zsh:1> print 'st=2'\n",
			0,
		),
		(
			"functions -M m 1 1 mf; mf() { print -u2 in:$1; (( $1 * 2 )) }; x=3; setopt xtrace; (( y \
			 = m($x) )); print y=$y",
			"y=6\n",
			"+zsh:1> ((  y = m(3) +mf:0> print -u2 in:3\nin:3\n+mf:0> ((  3 * 2  ))\n ))\n+zsh:1> \
			 print 'y=6'\n",
			0,
		),
		(
			"functions -M m 1 1 mf; mf() { print -u2 in:$1; (( $1 * 2 )) }; x=3; (( y = m($x) )); \
			 print y=$y",
			"y=6\n",
			"in:3\n",
			0,
		),
		("setopt xtrace; repeat 1+1 do :; done", "", "+zsh:1> :\n+zsh:1> :\n", 0),
		(
			"setopt xtrace; if (( 1 )); then :; fi; (( 0 )) || print no",
			"no\n",
			"+zsh:1> ((  1  ))\n+zsh:1> :\n+zsh:1> ((  0  ))\n+zsh:1> print no\n",
			0,
		),
		("PS4='%N:%i> '; setopt xtrace; f() { (( 1 )) }; f", "", "zsh:1> f\nf:0> ((  1  ))\n", 0),
		(
			"functions -M m 1 1 mf; mf() { (( $1 + 1 )) }; setopt xtrace; (( m(1) + m(2) )); print \
			 st=$?",
			"st=0\n",
			"+zsh:1> ((  m(1) + m(2) +mf:0> ((  1 + 1  ))\n+mf:0> ((  2 + 1  ))\n ))\n+zsh:1> print \
			 'st=0'\n",
			0,
		),
		(
			"setopt xtrace; x=3; (( x > 2 )) && print big",
			"big\n",
			"+zsh:1> x=3 \n+zsh:1> ((  x > 2  ))\n+zsh:1> print big\n",
			0,
		),
		(
			"setopt xtrace; i=0; while (( i++ < 2 )); do :; done",
			"",
			"+zsh:1> i=0 \n+zsh:1> ((  i++ < 2  ))\n+zsh:1> :\n+zsh:1> ((  i++ < 2  ))\n+zsh:1> \
			 :\n+zsh:1> ((  i++ < 2  ))\n",
			0,
		),
		(
			"functions -M m 0 0 mf; mf() { (( 5 )) }; setopt xtrace; print $(( m() ))",
			"5\n",
			"+mf:0> ((  5  ))\n+zsh:1> print 5\n",
			0,
		),
		(
			"setopt xtrace; (( \"1\" + '2' ))",
			"",
			"+zsh:1> ((  \"1\" + '2' zsh:1: bad math expression: operand expected at `'2' '\n ))\n",
			2,
		),
		(
			"setopt xtrace; for ((i=0; i<2; i++)) do :; done",
			"",
			"+zsh:1> i=0\n+zsh:1> i<2\n+zsh:1> :\n+zsh:1> i++\n+zsh:1> i<2\n+zsh:1> :\n+zsh:1> \
			 i++\n+zsh:1> i<2\n",
			0,
		),
		(
			"setopt xtrace; for (( i = $(print 0); i < 1; i++ )) do print $i; done",
			"0\n",
			"+zsh:1> print 0\n+zsh:1> i = 0\n+zsh:1> i < 1\n+zsh:1> print 0\n+zsh:1> i++ \n+zsh:1> i \
			 < 1\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh checks a `{var}` target (`checkclobberparam`) before it opens the
/// file of `{var}>&NAME`: a readonly `var` leaves the file as it was, also
/// under `noclobber`.
#[test]
fn fd_variable_is_checked_before_the_file_opens() {
	for (src, out, err, st) in [
		(
			"print keep >out; readonly fd=9; : {fd}>&out; print status=$?; cat out",
			"status=1\nkeep\n",
			"zsh:1: can't allocate file descriptor to readonly parameter fd\n",
			0,
		),
		(
			"print keep >out; readonly fd=9; setopt noclobber; : {fd}>&out; print status=$?; cat out",
			"status=1\nkeep\n",
			"zsh:1: can't allocate file descriptor to readonly parameter fd\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// Under `noclobber` zsh refuses a `{var}` whose value names a descriptor
/// that a `{var}` redirection opened (`FDT_EXTERNAL`, exec.c:2153); an
/// inherited descriptor such as 1 does not count, also under `noexec`.
#[test]
fn noclobber_refuses_only_an_fd_variable_descriptor() {
	for (src, out, err, st) in [
		(": >taken; fd=1; setopt noclobber; : {fd}> >(:); print status=$?", "status=0\n", "", 0),
		(": >taken; fd=1; setopt noclobber; : {fd}>y; print status=$?", "status=0\n", "", 0),
		(
			": >taken; fd=1; f() { setopt localoptions noexec noclobber; : {fd}> >(:); }; f; print \
			 status=$?",
			"status=0\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// A last stage that ran nothing is not in `$pipestatus`, so `pipefail`
/// judges the earlier stages only, also after a command substitution in
/// that stage; `errexit`, `ERR_RETURN` and ZERR follow that status.
#[test]
fn pipefail_leaves_out_a_stage_that_ran_nothing() {
	for (src, out, err, st) in [
		("setopt errexit pipefail; false | a=$(sleep .25; exit 0); print survived", "", "", 1),
		(
			"setopt errexit pipefail; true | a=$(sleep .25; exit 3); print survived",
			"survived\n",
			"",
			0,
		),
		(
			"TRAPZERR() { print -r -- \"trap:$?:$pipestatus\"; }; setopt errexit pipefail; false | \
			 true | a=$(sleep .15; exit 0); print after",
			"trap:1:1 0\n",
			"",
			1,
		),
		(
			"f() { setopt localoptions errreturn pipefail; false | true | a=$(sleep .15; exit 3) || \
			 print -r -- or:$?:$pipestatus; print inside; }; f; print outer=$?",
			"or:1:1 0\ninside\nouter=0\n",
			"",
			0,
		),
		("setopt pipefail; false | a=$(exit 3); print $? $pipestatus", "1 1\n", "", 0),
		("setopt pipefail; true | a=$(exit 3); print $? $pipestatus", "0 0\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execute` applies `exec -a`, `exec -l` and `ARGV0` before the
/// lookup, so `command_not_found_handler` gets that name; `exec` of a
/// directory that `PATH` does not hold is not found.
#[test]
fn command_not_found_handler_gets_the_exec_name() {
	for (src, out, err, st) in [
		(
			"command_not_found_handler() { print -r -- \"h:$*\"; return 5; }; exec -a alias nosuch \
			 arg; print not-reached",
			"h:alias arg\n",
			"",
			5,
		),
		(
			"command_not_found_handler() { print -r -- \"h:$*\"; return 5; }; exec -l nosuch arg; \
			 print not-reached",
			"h:-nosuch arg\n",
			"",
			5,
		),
		(
			"command_not_found_handler() { print -r -- \"h:$*\"; return 5; }; ARGV0=alias exec \
			 nosuch arg; print not-reached",
			"h:alias arg\n",
			"",
			5,
		),
		(
			"command_not_found_handler() { print -r -- \"h:$*\"; return 5; }; ARGV0=alias nosuch \
			 arg; print after=$?",
			"h:alias arg\nafter=5\n",
			"",
			0,
		),
		("mkdir d; exec d; print not-reached", "", "zsh:1: command not found: d\n", 127),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}
