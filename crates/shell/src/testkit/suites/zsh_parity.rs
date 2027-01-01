//! zsh core parity: the built-in aliases (`createaliastable`), `.`/`source`
//! arguments and `$0`, `ZSH_EVAL_CONTEXT` of a `-c` string, `zexit`'s
//! `zshexit` hooks, `bye`, `logout`, the `EXIT` trap after an error, the
//! arithmetic argument of `exit` and its kin, and `zsh_directory_name` run
//! in the current shell.
//! Expected output comes from `/bin/zsh -f -c` 5.9 with the same files.

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// Run `src` as `zsh -f -c src` with `/tmp/pz/sf.zsh` (prints its
/// arguments and `$0`, then shifts) and `/tmp/pz/ec.zsh` (prints
/// `ZSH_EVAL_CONTEXT`): stdout, stderr, status.
fn zsh(src: &str) -> (String, String, i32) {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/pz");
	host
		.fs
		.add_file("/tmp/pz/sf.zsh", b"echo $# $* / $0\nshift\n", 0o644);
	host
		.fs
		.add_file("/tmp/pz/ec.zsh", b"echo $ZSH_EVAL_CONTEXT\n", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

#[test]
fn builtin_aliases_exist_under_f() {
	let (out, err, st) = zsh("alias; alias -L; which-command echo; unalias run-help; alias");
	assert_eq!(
		out,
		"run-help=man\nwhich-command=whence\nalias run-help=man\nalias \
		 which-command=whence\necho\nwhich-command=whence\n"
	);
	assert_eq!((err.as_str(), st), ("", 0));
}

#[test]
fn fpath_and_module_path_start_with_the_compiled_in_directories() {
	let (out, err, st) = zsh("typeset -p FPATH MODULE_PATH; echo ${+FPATH}");
	assert_eq!(
		out,
		"typeset -T FPATH fpath=( /usr/local/share/zsh/site-functions /usr/share/zsh/site-functions \
		 /usr/share/zsh/5.9/functions )\ntypeset -T MODULE_PATH module_path=( /usr/lib/zsh/5.9 \
		 )\n1\n"
	);
	assert_eq!((err.as_str(), st), ("", 0));
}

#[test]
fn source_arguments_are_the_positional_parameters_while_it_runs() {
	let (out, err, st) = zsh(
		"set -- p1 p2; source /tmp/pz/sf.zsh a b; echo after $# $*; f(){ source /tmp/pz/sf.zsh c; \
		 echo in $# $*; . /tmp/pz/sf.zsh; echo in2 $# $*; }; f x y; setopt nofunctionargzero; . \
		 /tmp/pz/sf.zsh q",
	);
	assert_eq!(
		out,
		"2 a b / /tmp/pz/sf.zsh\nafter 2 p1 p2\n1 c / /tmp/pz/sf.zsh\nin 2 x y\n2 x y / \
		 /tmp/pz/sf.zsh\nin2 1 y\n1 q / zsh\n"
	);
	assert_eq!((err.as_str(), st), ("", 0));
}

#[test]
fn eval_context_of_a_command_string_is_cmdarg() {
	let (out, err, st) = zsh(
		r#"echo $ZSH_EVAL_CONTEXT; echo $(echo $ZSH_EVAL_CONTEXT); f(){echo $ZSH_EVAL_CONTEXT}; f; eval "echo \$ZSH_EVAL_CONTEXT"; (echo $ZSH_EVAL_CONTEXT); source /tmp/pz/ec.zsh; echo $zsh_eval_context[1]"#,
	);
	assert_eq!(
		out,
		"cmdarg\ncmdarg:cmdsubst\ncmdarg:shfunc\ncmdarg:eval\ncmdarg\ncmdarg:file\ncmdarg\n"
	);
	assert_eq!((err.as_str(), st), ("", 0));
}

#[test]
fn zshexit_hooks_run_after_the_exit_trap_and_on_subshell_exit() {
	let (out, err, st) = zsh(
		r#"zshexit(){echo bye $?}; zshexit_functions=(g); g(){echo g $?}; trap "echo trap" EXIT; (echo sub; exit 3); echo "[$(exit 4)]"; (echo nohook); f(){ exit 5 }; f; echo notreached"#,
	);
	// The `exit` inside `f` is pending when the hooks start: only the
	// first one's body runs (zsh `doshfunc` sets `retflag` again).
	assert_eq!(out, "sub\nbye 3\ng 3\n[bye 4\ng 4]\nnohook\ntrap\nbye 5\n");
	assert_eq!((err.as_str(), st), ("", 5));
	let (out, err, st) =
		zsh("zshexit_functions=(g h); g(){echo g $?}; h(){echo h}; f(){ exit 5 }; f");
	assert_eq!((out.as_str(), err.as_str(), st), ("g 5\n", "", 5));
	let (out, err, st) = zsh("zshexit_functions=(g h); g(){echo g $?}; h(){echo h}; false");
	assert_eq!((out.as_str(), err.as_str(), st), ("g 1\nh\n", "", 1));
}

#[test]
fn exit_in_a_zshexit_hook_ends_only_that_hook() {
	let (out, err, st) =
		zsh("zshexit(){echo bye $?; exit 7; echo no}; zshexit_functions=(g); g(){echo g $?}; true");
	assert_eq!((out.as_str(), err.as_str(), st), ("bye 0\ng 0\n", "", 7));
	let (out, err, st) = zsh("zshexit(){echo bye $?}; false");
	assert_eq!((out.as_str(), err.as_str(), st), ("bye 1\n", "", 1));
}

#[test]
fn zsh_directory_name_runs_in_the_current_shell() {
	let (out, err, st) = zsh(
		"zsh_directory_name(){ [[ $1 = n ]] || return 1; count=$((count+1)); echo hook $count $2; \
		 reply=(/tmp) }; false; echo ~[x]/y $?; echo count=$count; \
		 zsh_directory_name_functions=(h); h(){ [[ $2 = z ]] || return 1; echo h; reply=(/var) }; \
		 echo ~[z]; echo count=$count",
	);
	assert_eq!(out, "hook 1 x\n/tmp/y 1\ncount=1\nhook 2 z\n/tmp\ncount=2\n");
	assert_eq!((err.as_str(), st), ("", 0));
}

#[test]
fn continue_in_the_last_iteration_leaves_the_loop_status_zero() {
	let (out, err, st) = zsh(
		"i=0; while (( i++ < 2 )); do (( i == 2 )) && continue; false; done; echo $?; for x in 1 2; \
		 do [[ $x = 2 ]] && continue; false; done; echo $?; i=0; until (( i++ >= 2 )); do (( i == 2 \
		 )) && continue; false; done; echo $?",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("0\n0\n0\n", "", 0));
}

#[test]
fn misc_glob_assign_makes_a_scalar_or_an_array() {
	let (out, err, st) = zsh(
		"setopt globassign; foo=/tmp/pz/*.zsh; print -l $foo; typeset -p foo; integer i n x; float \
		 f; i=ec; n=/tmp/pz/*.zsh; x=/tmp/pz/s*; f=2+2; typeset -p i n x f; unsetopt globassign; \
		 foo=/tmp/pz/*.zsh; print $foo",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		(
			"/tmp/pz/ec.zsh\n/tmp/pz/sf.zsh\ntypeset -a foo=( /tmp/pz/ec.zsh /tmp/pz/sf.zsh \
			 )\ntypeset -i i=0\ntypeset -a n=( /tmp/pz/ec.zsh /tmp/pz/sf.zsh )\ntypeset \
			 x=/tmp/pz/sf.zsh\ntypeset -E f=4.000000000e+00\n/tmp/pz/*.zsh\n",
			"",
			0
		)
	);
}

#[test]
fn misc_prompt_names_share_one_value() {
	let (out, err, st) = zsh(
		"PROMPT=x; echo $PS1 $prompt; PS2=y; echo $PROMPT2; unset PS1; echo ${+PS1} ${+PROMPT} \
		 \"[$PROMPT]\"; PS1=z; echo $PROMPT $prompt",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("x x\ny\n0 1 []\nz z\n", "", 0));
}

#[test]
fn misc_printf_directive_ends_at_a_nul() {
	let (out, err, st) = zsh("printf $'%\\0'; echo no");
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("no\n", "zsh:printf:1: %: invalid directive\n", 0)
	);
}

#[test]
fn misc_functions_get_their_own_optind_without_posix_builtins() {
	let (out, err, st) = zsh(
		"t() { local o i=0 n=$1; shift; while [ $i -lt $n ]; do i=$(( i + 1 )); getopts a: o \"$@\" \
		 2>/dev/null; done; printf '<%d>' \"$OPTIND\"; }; OPTIND=3; t 1; t 1 -- foo; t 2 -a -b; \
		 echo \" $OPTIND\"; setopt posixbuiltins; t 1 -a; t 1 -a; echo \" $OPTIND\"",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("<1><2><3> 3\n<3><3> 3\n", "", 0));
}

#[test]
fn misc_reserved_typeset_runs_its_builtin_over_functions_and_disable() {
	let (out, err, st) = zsh(
		"function typeset { echo fn; }; typeset x=1; echo $x; disable typeset; typeset y=2; echo \
		 $y; local z=3; echo $z",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("1\n2\n3\n", "", 0));
}

#[test]
fn misc_assigning_another_uid_fails() {
	let (out, err, st) = zsh("UID=$UID; echo ok; UID=$((UID+1)); echo no");
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("ok\n", "zsh:1: failed to change user ID: operation not permitted\n", 1)
	);
}

#[test]
fn misc_prefix_uid_assignment_that_fails_stops_the_command() {
	let (out, err, st) = zsh("eval 'UID=$((UID+1)) echo run'; echo \"st $?\"");
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("st 1\n", "(eval):1: failed to change user ID: operation not permitted\n", 0)
	);
}

#[test]
fn misc_no_exec_expands_words_but_sets_and_globs_nothing() {
	let (out, err, st) = zsh(
		"(setopt noexec; : ${(el.20..X.)$bar}); echo $?; (setopt noexec; echo ${unset_var?x}; x=1; \
		 echo *nomatch*; typeset -p x); echo $?; x=2; (setopt noexec; x=3; : ${x::=4}; echo $x); \
		 echo $x",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("1\n0\n2\n", "zsh:1: bad substitution\n", 0));
}

#[test]
fn misc_local_of_a_computed_special_is_the_special_restored_at_return() {
	let (out, err, st) = zsh(
		"f(){ local SECONDS=5; echo $SECONDS; local HISTSIZE=7; echo $HISTSIZE; local -F SECONDS; \
		 echo ${(t)SECONDS}; }; f; echo $SECONDS $HISTSIZE ${(t)SECONDS}; g(){ local RANDOM=3; echo \
		 $RANDOM; }; a=$(g); RANDOM=3; b=$RANDOM; [[ $a == $b ]] && echo same; h(){ local SECONDS; \
		 echo ${(t)SECONDS}; SECONDS=100; }; h; echo $SECONDS; k(){ local -h SECONDS=x; echo \
		 $SECONDS ${(t)SECONDS}; }; k; i(){ local IFS; print -r -- \"[${(q)IFS}]\"; IFS=:; }; i; \
		 print -r -- \"[${(q)IFS}]\"",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		(
			"5\n7\nfloat-local-special\n0 30 integer-special\nsame\ninteger-local-special\n0\nx \
			 scalar-local-hide\n['']\n[\\ $'\\t'$'\\n'$'\\0']\n",
			"",
			0
		)
	);
}

/// A zsh fork copies the `$RANDOM` generator (`rand()`'s state) and the
/// `$SECONDS` clock (`shtimer`): a child draws on from the shell's sequence
/// without moving it, and neither side's `SECONDS=` reaches the other (the
/// background job runs after the shell's `SECONDS=1000`). Goldens from
/// zsh 5.9.
#[test]
fn misc_forks_copy_random_and_seconds() {
	let (out, err, st) = zsh(
		"RANDOM=7; c=$( print $RANDOM ); p=$RANDOM; [[ $c == $p ]] && print continues; RANDOM=7; \
		 a=$RANDOM; RANDOM=7; ( : $RANDOM $RANDOM ) & wait; b=$RANDOM; [[ $a == $b ]] && print \
		 kept; SECONDS=100; ( SECONDS=5000 ) & wait; (( SECONDS < 5000 )) && print parent; ( (( \
		 SECONDS < 1000 )) && print child ) & SECONDS=1000; wait; print $SECONDS; x=$( SECONDS=7; \
		 print $SECONDS ); print $x",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("continues\nkept\nparent\nchild\n1000\n7\n", "", 0)
	);
}

#[test]
fn misc_started_as_sh_has_no_zsh_only_specials_and_no_ties() {
	let host = FakeHost::new();
	let init = ShellInit { mode: ModeId::ZshSh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let src = "PATH=/bin; export PATH; readonly PATH; typeset -p PATH; echo ${(t)PATH} ${+path} \
	           ${+PROMPT} ${+MANPATH} ${(t)ARGC}.; path=(a b); echo ${(t)path}";
	let st = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	assert_eq!(
		(
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
			st
		),
		(
			"export -r PATH=/bin\nscalar-readonly-export-special 0 0 0 .\narray\n".to_owned(),
			String::new(),
			0
		)
	);
}

#[test]
fn misc_seconds_switches_between_integer_and_float() {
	let (out, err, st) = zsh(
		"typeset -F SECONDS; echo ${(t)SECONDS}; typeset -F2 SECONDS; SECONDS=2.25; echo $SECONDS; \
		 typeset -p SECONDS; typeset -i SECONDS; echo ${(t)SECONDS}; SECONDS=5; echo $SECONDS; \
		 typeset -E SECONDS; echo ${(t)SECONDS}",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		(
			"float-special\n2.25\ntypeset -F SECONDS=2.25\ninteger-special\n2#101\nfloat-special\n",
			"",
			0
		)
	);
}

#[test]
fn redirkill_kill_reports_like_bin_kill() {
	let (out, err, st) = zsh(
		"kill; echo $?; kill -INT; echo $?; kill ''; echo $?; kill a b 1x; echo $?; kill -l 9 HUP x \
		 137 0 200; echo $?; kill -s; echo $?; kill -n; echo $?; kill -; echo $?; kill -9x 1; echo \
		 $?; kill -FOO 1; echo $?; kill -sint 1; echo $?; kill -- ; echo $?",
	);
	assert_eq!(out, "1\n1\n1\n3\nKILL\n1\nKILL\n0\n72\n1\n1\n1\n1\n1\n1\n1\n1\n");
	assert_eq!(
		err,
		"zsh:kill:1: not enough arguments\nzsh:kill:1: not enough arguments\nzsh:kill:1: illegal \
		 pid: \nzsh:kill:1: illegal pid: a\nzsh:kill:1: illegal pid: b\nzsh:kill:1: illegal pid: \
		 1x\nzsh:kill:1: unknown signal: SIGx\nzsh:kill:1: -s: argument expected\nzsh:kill:1: -n: \
		 argument expected\nzsh:kill:1: -: signal name expected\nzsh:kill:1: invalid signal number: \
		 -9x\nzsh:kill:1: unknown signal: SIGFOO\nzsh:kill:1: type kill -l for a list of \
		 signals\nzsh:kill:1: unknown signal: SIGSINT\nzsh:kill:1: type kill -l for a list of \
		 signals\nzsh:kill:1: not enough arguments\n"
	);
	assert_eq!(st, 0);
}

#[test]
fn redirkill_cd_hard_refuses_links_and_fixdir_stops_at_a_missing_dir() {
	let (out, err, st) = zsh(
		"zmodload zsh/files; mkdir /tmp/pz/real; ln -s /tmp/pz/real /tmp/pz/lnk; cd -s /tmp/pz/lnk; \
		 echo $?; cd /tmp/pz/lnk/../real; echo $? $PWD; cd /tmp/pz/nofile/..; echo $?",
	);
	assert_eq!(out, "1\n0 /tmp/pz/real\n1\n");
	assert_eq!(
		err,
		"zsh:cd:1: not a directory: /tmp/pz/lnk\nzsh:cd:1: no such file or directory: \
		 /tmp/pz/nofile/..\n"
	);
	assert_eq!(st, 0);
}

#[test]
fn redirkill_write_to_closed_stdout() {
	let (out, err, st) = zsh("print foo >&-; echo $?; (exec >&-; print foo); echo $?");
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("0\n0\n", "zsh:1: write error: bad file descriptor\n", 0)
	);
}

#[test]
fn redirkill_readnullcmd_needs_nullcmd() {
	let (out, err, st) =
		zsh("unset NULLCMD; READNULLCMD=cat; print x >/tmp/pz/o; </tmp/pz/o; echo notreached");
	assert_eq!((out.as_str(), err.as_str(), st), ("", "zsh:1: redirection with no command\n", 1));
}

#[test]
fn redirkill_failed_dot_is_fatal_under_posix_builtins() {
	let (out, err, st) =
		zsh("setopt posixbuiltins; command . /nonexist; echo out $?; . /nonexist; echo notreached");
	assert_eq!(out, "out 127\n");
	assert_eq!(
		err,
		"zsh:.:1: no such file or directory: /nonexist\nzsh:.:1: no such file or directory: \
		 /nonexist\n"
	);
	assert_eq!(st, 1);
}

#[test]
fn redirkill_exec_redirection_keeps_assignments_under_posix_builtins() {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/pz");
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let src = "setopt posixbuiltins; x=45; x=$(print hi) exec >/tmp/pz/log; print x=$x";
	let st = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	assert_eq!(st, 0);
	assert_eq!(rig.host.fs.read("/tmp/pz/log").as_deref(), Some(&b"x=hi\n"[..]));
}

#[test]
fn redirkill_functions_value_shows_redirections_and_heredocs() {
	let (out, err, st) = zsh(
		"f() { echo a; } >/dev/null; print -r -- \"$functions[f]\"; fn() { cat <<-x \
		 <<-y\n\tfoo\n\tx\n\tbar\n\ty\n}; print -r -- \"$functions[fn]\"",
	);
	assert_eq!(out, "{\n\techo a\n} > /dev/null\n\tcat <<x <<y\nfoo\nx\nbar\ny\n");
	assert_eq!((err.as_str(), st), ("", 0));
}

#[test]
fn redirkill_equals_substitution_is_a_temporary_file() {
	let (out, err, st) = zsh(
		"f() { read -r l <$1; echo $l $+1; g=$1 }; f =(print hello); [[ -e $g ]] || echo removed; \
		 echo ${g%??????}; f =(<<<\"a b\"); TMPSUFFIX=.txt; f =(print x); echo ${g##*.}; [[ -e $g \
		 ]] || echo gone",
	);
	assert_eq!(out, "hello 1\nremoved\n/tmp/zsh\na b 1\nx 1\ntxt\ngone\n");
	assert_eq!((err.as_str(), st), ("", 0));
}

#[test]
fn trace_functions_t_and_t_local_and_function_dash_t() {
	let (out, err, st) = zsh(
		"f() g; g() :; functions -t f; f; functions +t f; functions -T f; f; function -T h { echo x \
		 }; h; functions h; () { :; } a",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("x\nh () {\n\t# traced\n\techo x\n}\n", "+f:1> g\n+g:1> :\n+f:1> g\n+h:0> echo x\n", 0)
	);
}

#[test]
fn trace_assignments_typeset_arguments_and_conditions() {
	let (out, err, st) = zsh(
		"set -x; x=1 y=\"a b\" z=; a=(1 \"b c\"); local -a l=(x y); local d=\"p q\" e; x=2 echo hi; \
		 [[ \"f o\" == \"f x\"* || -n \"\" ]]; [[ ! -z a && b < c ]]; set +x",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		(
			"hi\n",
			"+zsh:1> x=1 y='a b' z='' \n+zsh:1> a=( 1 'b c' ) \n+zsh:1> local -a l=( x y )\n+zsh:1> \
			 local d='p q' e\n+zsh:1> x=2 +zsh:1> echo hi\n+zsh:1> [[ 'f o' == f\\ x* || -n '' \
			 ]]\n+zsh:1> [[ ! -z a && b < c ]]\n+zsh:1> set +x\n",
			0
		)
	);
}

#[test]
fn trace_of_sourced_and_eval_code_keeps_the_stderr_before_redirection() {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/pz");
	host.fs.add_file("/tmp/pz/xt.in", b"print \"$*\"\n", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let src = "set -x; . /tmp/pz/xt.in a 2>/dev/null; eval \"print b\" 2>/dev/null; set +x";
	let st = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	assert_eq!(String::from_utf8_lossy(&rig.host.stdout.bytes()), "a\nb\n");
	assert_eq!(
		String::from_utf8_lossy(&rig.host.stderr.bytes()),
		"+zsh:1> . /tmp/pz/xt.in a\n+/tmp/pz/xt.in:1> print a\n+zsh:1> eval 'print b'\n+(eval):1> \
		 print b\n+zsh:1> set +x\n"
	);
	assert_eq!(st, 0);
}

#[test]
fn trace_xtrace_comes_back_after_a_call_and_self_redefinition_keeps_tracing() {
	let (out, err, st) =
		zsh("f() { set -x; :; }; f; echo after; g() { g() { :; }; }; functions -T g; g; functions g");
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("after\ng () {\n\t# traced\n\t:\n}\n", "+f:0> :\n", 0)
	);
}

/// [`zsh`] with autoloadable function files: `/tmp/pz/fn/af` (in
/// `$fpath`) and `/tmp/pz/ex/spec` (loaded by its absolute path).
fn zsh_fn(src: &str) -> (String, String, i32) {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/pz");
	host.fs.add_dir("/tmp/pz/fn");
	host.fs.add_dir("/tmp/pz/ex");
	host
		.fs
		.add_file("/tmp/pz/fn/af", b"print -r -- \"auto $0 $#\"\n", 0o644);
	host
		.fs
		.add_file("/tmp/pz/ex/spec", b"print -r -- \"spec $0\"\n", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

#[test]
fn funcs_user_math_functions_return_the_last_arithmetic_value() {
	let (out, err, st) = zsh(
		"functions -M m1; m1() { (( $# )) }; print $(( m1() )) $(( m1(1,2) )); functions -M m2 1 2 \
		 mx; mx() { (( $1 * 10 )) }; print $(( m2(3) )); functions -Ms sl 1 1 slf; slf() { (( ${#1} \
		 )) }; print $(( sl(a b c) )); functions -M; functions +M m1; functions -M; print $(( m1() \
		 ))",
	);
	assert_eq!(
		out,
		"0 2\n30\n5\nfunctions -Ms sl 1 1 slf\nfunctions -M m2 1 2 mx\nfunctions -M m1\nfunctions \
		 -Ms sl 1 1 slf\nfunctions -M m2 1 2 mx\n"
	);
	assert_eq!((err.as_str(), st), ("zsh:1: unknown function: m1\n", 1));
}

#[test]
fn funcs_autoload_by_path_copy_and_resolve() {
	let (out, err, st) = zsh_fn(
		"fpath=(/tmp/pz/fn); autoload -Uz af /tmp/pz/ex/spec; whence -v af spec; af 1 2; spec; \
		 whence -v af spec; functions -c af ag; ag x; autoload -R nope; echo st=$?",
	);
	assert_eq!(
		out,
		"af is an autoload shell function\nspec is an autoload shell function from \
		 /tmp/pz/ex/spec\nauto af 2\nspec spec\naf is a shell function from /tmp/pz/fn/af\nspec is \
		 a shell function from /tmp/pz/ex/spec\nauto ag 1\nst=1\n"
	);
	assert_eq!((err.as_str(), st), ("zsh:1: nope: function definition file not found\n", 0));
}

#[test]
fn funcs_expanded_names_handler_csh_and_funcnest() {
	let (out, err, st) = zsh(
		"function f$((1+1)) g { print $0; }; f2; g; functions f2; command_not_found_handler() { \
		 print nf $1; return 3 }; nosuch; echo $?; emulate csh -c \"emulate\"; ( FUNCNEST=0; h() { \
		 :; }; h; echo no ); echo $?",
	);
	assert_eq!(out, "f2\ng\nf2 () {\n\tprint $0\n}\nnf nosuch\n3\ncsh\n1\n");
	assert_eq!(
		(err.as_str(), st),
		("h:1: maximum nested function level reached; increase FUNCNEST?\n", 0)
	);
}

#[test]
fn funcs_autoload_runs_in_the_call_with_loadautofunc_context() {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/af");
	host
		.fs
		.add_file("/tmp/af/f2", b"print -r -- \"ctx=$zsh_eval_context\"\n", 0o644);
	host.fs.add_file(
		"/tmp/af/f1",
		b"f1() { print inner \"$@\" }\nprint loading\nf1 \"$@\"\n",
		0o644,
	);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let src = "fpath=(/tmp/af); autoload -Uz f2; f2; f2; autoload -Uk f1; f1 z";
	let st = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	assert_eq!(
		String::from_utf8_lossy(&rig.host.stdout.bytes()),
		"ctx=cmdarg shfunc loadautofunc\nctx=cmdarg shfunc\nloading\ninner z\ninner z\n"
	);
	assert_eq!((String::from_utf8_lossy(&rig.host.stderr.bytes()).as_ref(), st), ("", 0));
}

#[test]
fn redirkill_substitution_files_and_fds_keep_their_content() {
	let (out, err, st) = zsh(
		"IFS= read -rd '' x < =(print a); print -r -- \"[$x]\"; procfunc() { read -r l < <(read -r \
		 m < $1; print got $m); echo $l }; procfunc <(echo argument); print something=${:-=(echo \
		 'C,D),(F,G)'}; echo notreached",
	);
	assert_eq!(out, "[a\n]\ngot argument\n");
	assert_eq!((err.as_str(), st), ("zsh:1: unterminated `=(...)'\n", 1));
}

#[test]
fn funcs_math_functions_in_conditions_loops_and_nested_calls() {
	let (out, err, st) = zsh(
		"functions -M m1; m1() { (( 7 )) }; [[ \"m1()\" -eq 7 ]] && echo cond; for ((i=0; i<m1()-5; \
		 i++)) echo i$i; functions -M m3 1 1; m3() { (( $1 + 1 )) }; print $(( m3(m3(1)) )); x=1; \
		 (( m1() + x++ )); echo $x",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("cond\ni0\ni1\n3\n2\n", "", 0));
}

#[test]
fn subst_default_assignment_before_a_substitution_runs_it_once() {
	// The assignment sets the parameter before the substitution parks the
	// word: the replay must still take the assigning branch (the loop
	// p10k's prompt hit with `${_p9k__n:=63}…$((my_git_formatter(1)))`).
	let (out, err, st) = zsh(
		"f() { print -u2 call; fo=x$1 }; functions -M f 0 1; typeset n; unset m; echo \
		 ${n:=63}${$((f(1)))+$fo} ${m=a}$(echo hi) $n $m",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("63x1 ahi 63 a\n", "call\n", 0));
}

#[test]
fn subst_default_assignment_expands_to_text_not_a_pattern() {
	// p10k's `: ${_POWERLEVEL9K_CHRUBY_SHOW_ENGINE_PATTERN=*}` must not glob
	// (`no matches found: *` in an empty directory); `:-` still does.
	let (out, err, st) =
		zsh("unset a b; print -r -- ${a=*} ${b:=x*} $a $b; print -r -- ${c:-/nonexistent*}");
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("* x* * x*\n", "zsh:1: no matches found: /nonexistent*\n", 1)
	);
}

#[test]
fn subst_assignments_replay_their_state_for_later_words() {
	// Each substitution re-runs the word: a replay that kept the end state
	// of the previous pass (`n` = B) would skip `$(echo A)` and hand its
	// output to `$(echo C)` (p10k's per-segment `${_p9k__n::=}` resets).
	let (out, err, st) = zsh("typeset n; echo ${n::=}${n:-$(echo A)}${n::=B}$(echo C) $n");
	assert_eq!((out.as_str(), err.as_str(), st), ("ABC B\n", "", 0));
}

#[test]
fn trace_debug_trap_runs_once_per_list_with_zsh_debug_cmd() {
	let (out, err, st) = zsh(
		"fn() { setopt localtraps localoptions debugbeforecmd; trap 'print \"$LINENO: \
		 $ZSH_DEBUG_CMD\"' DEBUG; print a && print b || print c; x=y; (( LINENO == 0 )); }; fn",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("0: print a && print b || print c\na\nb\n0: x=y \n0: (( LINENO == 0 ))\n", "", 0)
	);
}

#[test]
fn trace_debug_trap_setting_errexit_skips_the_list() {
	let (out, err, st) = zsh(
		"fn() { setopt localtraps localoptions debugbeforecmd; trap '[[ $ZSH_DEBUG_CMD == *two* ]] \
		 && setopt errexit' DEBUG; print one; print two; print three; [[ -o errexit ]] && print \
		 set; }; fn; echo $?",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("one\nthree\n1\n", "", 0));
}

#[test]
fn trace_debug_trap_without_debug_before_cmd_runs_after_each_list() {
	let (out, err, st) = zsh(
		"unsetopt debugbeforecmd; fn() { trap 'print after $LINENO' DEBUG; :; trap - DEBUG; }; fn",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("after 0\nafter 0\n", "", 0));
}

#[test]
#[expect(
	clippy::literal_string_with_formatting_args,
	reason = "A zsh brace group is intentional fixture syntax, not Rust formatting."
)]
fn trace_functions_assignment_functions_source_and_functrace() {
	let (out, err, st) = zsh(
		"functions+=(a \"echo foo\"); a; functions+=(a \"echo bar\"); a; functions[b]=\"print -r \
		 b\"; b; f(){:}; print -r -- $functions_source[f]; h() { print -r -- $functrace; }; g() {\n  \
		 h\n}; g",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("foo\nbar\nb\nzsh\ng:1 zsh:3\n", "", 0));
}

#[test]
#[expect(
	clippy::literal_string_with_formatting_args,
	reason = "A zsh brace group is intentional fixture syntax, not Rust formatting."
)]
fn trace_ps4_command_stack_and_braceless_bodies_keep_the_callers_line() {
	let (out, err, st) = zsh(
		"PS4=\"%_> \"; set -x; if true; then true; else false; fi; while false; do :; done; { : } \
		 always { : }; set +x\nPS4=\"+%N:%i> \"\nf() g\ng() :\nset -x\nf\n() :",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		(
			"",
			"if> true\nthen> true\nwhile> false\ncursh> :\nalways> :\n> set +x\n+zsh:6> f\n+f:6> \
			 g\n+g:6> :\n+zsh:7> '(anon)'\n+(anon):7> :\n",
			0
		)
	);
}

#[test]
fn expandmb_multibyte_subscripts_case_padding_and_delimiters() {
	let (out, err, st) = zsh(
		"LANG=en_US.UTF-8; a=ténébreux; print ${a[2]} ${a[2,4]} ${a[-3,-1]} ${#a} ${a:1:3}; print \
		 ${(U)a} ${(L)${(U)a}}; b=\"l'état c'est moi\"; print ${(C)b}; a[-1]=; print $a; print \
		 ${a[(i)b]} ${a[(r)é*]}; print ${(l:4::¥:)a[1]}; x=été; print ${x:s/é/E/} ${x/é/E} \
		 ${(r£5££X£)x}",
	);
	assert_eq!(
		out,
		"é éné eux 9 éné\nTÉNÉBREUX ténébreux\nL'État C'Est Moi\nténébreu\n5 é\n¥¥¥t\nEté Eté \
		 étéXX\n"
	);
	assert_eq!((err.as_str(), st), ("", 0));
}

// Failure mode: an element read that loads only that element of the
// array (not the whole array) loses zsh's answers at the edges: negative
// and out-of-range indices, an empty element, `${+…}`, `(t)`, defaults,
// a subscript of the element, a range. Outputs from zsh 5.9.
#[test]
fn element_reads_answer_as_zsh_at_every_index() {
	let (out, err, st) = zsh(
		"a=(one two three '' five); print -r -- \"1:$a[1] -1:$a[-1] -2:${a[-2]} 4:[${a[4]}] \
		 0:[$a[0]] 9:[${a[9]}] -9:[${a[-9]}]\"; print -r -- \"def:${a[9]:-dflt} set:${+a[2]} \
		 set9:${+a[9]} set-1:${+a[-1]} type:${(t)a[1]}\"; print -r -- \"nested:${a[2][1,2]} \
		 len:${#a[3]} upper:${(U)a[1]} range:${a[2,3]}\"; i=3; print -r -- \"var:$a[i] \
		 expr:$a[i+1]\"",
	);
	assert_eq!(
		out,
		"1:one -1:five -2: 4:[] 0:[] 9:[] -9:[]\ndef:dflt set:1 set9:0 set-1:1 type:a\nnested:tw \
		 len:5 upper:ONE range:two three\nvar:three expr:\n"
	);
	assert_eq!((err.as_str(), st), ("", 0));
}

// Failure mode: a plain assignment or arithmetic on an ordinary variable,
// written to the store directly, loses what zsh's parameter code does
// for the variable: an integer's output base, a float's display, case
// and padding flags, modifiers and subscripts in the value, `GLOB_SUBST`,
// a new variable's type, a read-only refusal. Outputs from zsh 5.9.
#[test]
fn plain_assignments_keep_what_parameters_do() {
	let (out, err, _) = zsh(
		"a=one; integer n=7; typeset -i 16 h=255; float f=1.5; typeset -u U=low; typeset -L 6 L=ab; \
		 x=pre$a-$n/$h; print -r -- \"$x\"; x=$f; print -r -- \"$x\"; x=$a:u$a[2]; print -r -- \
		 \"$x\"; x=$U[$L]; print -r -- \"$x\"; setopt globsubst; s=\"*\"; x=$s; print -r -- \"$x\"; \
		 unsetopt globsubst; (( n = n * 3 )); (( h = h + 1 )); (( f = f * 2 )); print -r -- $n $h \
		 $f ${(t)n} ${(t)h}; (( u = 4 )); print -r -- $u ${(t)u}; typeset -r ro=1; (( ro = 2 )); \
		 print -r -- after",
	);
	assert_eq!(
		out,
		"preone-7/16#FF\n1.500000000e+00\nONEn\n\n*\n21 16#100 3.000000000e+00 integer integer\n4 \
		 integer\nafter\n"
	);
	assert!(err.contains("read-only variable: ro"), "{err}");
}

#[test]
fn expandmb_identifiers_admit_multibyte_letters_unless_posix_identifiers() {
	let (out, err, st) = zsh(
		"LANG=en_US.UTF-8; eval 'hähä=3; print $hähä'; eval 'for ß in x; do print $ß; done'; setopt \
		 posixidentifiers; (eval 'hä=1')",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("3\nx\n", "(eval):1: command not found: hä=1\n", 127)
	);
}

#[test]
fn expandmb_read_multibyte_delimiters_and_visible_characters() {
	let (out, err, st) = zsh(
		"LANG=en_US.UTF-8; read -d £ x <<< 'a£b'; print $x; IFS=«; read -d » -A arr <<< 'p«q«r»s'; \
		 print -l $arr; b=あ; c=$'\\x01'; print -r -- ${(V)b} ${(V)c}",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("a\np\nq\nr\nあ ^A\n", "", 0));
}

#[test]
fn expandmb_printf_q_tabs_and_unprintable_command_names() {
	let (out, err, st) = zsh(
		"LANG=en_US.UTF-8; printf '%q%q\\n' 你你; printf '%q|\\n'; print -X8 -r -- \
		 $'one\\t１２\\tthree'; $'\\xe9x'",
	);
	assert_eq!(out, "你你\n|\none     １２    three\n");
	assert_eq!((err.as_str(), st), ("zsh:1: command not found: \\M-ix\n", 127));
}

#[test]
fn expandmb_underscore_around_functions_and_definitions() {
	let (out, err, st) = zsh(
		"a=1 b=2; : One; function { : Two; echo $_; }; print -l \"[$_]\"; f(){ :; }; : a b; f; echo \
		 \"[$_]\"; g() {}; echo \"[$_]\"",
	);
	assert_eq!((out.as_str(), err.as_str(), st), ("Two\n[]\n[f]\n[]\n", "", 0));
}

#[test]
fn expandmb_z_flag_follows_csh_junkie_quotes() {
	let (out, err, st) =
		zsh("b=$'# \\' single\\nword'; setopt CSH_JUNKIE_QUOTES; printf '<%s>\\n' \"${(@Z+n+)b}\"");
	assert_eq!((out.as_str(), err.as_str(), st), ("<#>\n<' single>\n<word>\n", "", 0));
}

#[test]
fn expandmb_unset_special_stays_exported_and_p_rejects_arrays() {
	let (out, err, st) = zsh(
		"export HOME=/h; unset HOME; HOME=/x; typeset -p HOME; s1=foo s2=bar; val=(s1 s2); print \
		 ${${(P)val}[1,3]}",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("export HOME=/x\n", "zsh:1: parameter name reference used with array\n", 1)
	);
}

#[test]
fn expandmb_unicode_escape_in_c_locale_is_an_error() {
	let (out, err, st) = zsh("(LC_ALL=C; print $'\\u00e9'; echo notreached); echo st=$?");
	assert_eq!((out.as_str(), err.as_str(), st), ("st=1\n", "zsh:1: character not in range\n", 0));
}

#[test]
fn expandmb_glob_qualifiers_run_shell_code() {
	let host = FakeHost::new().with_fs(crate::testkit::MemFs::new());
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	// zsh: `$n` expands before the glob runs the code.
	let src = "zmodload zsh/files; cd /tmp; mkdir pg; cd pg; mkdir d; : > a > b > c > d/x; print \
	           *(e:'[[ $REPLY != b ]]':); print *(.e:'reply=(${REPLY}X ${REPLY}Y)':); n=0; f() { \
	           (( ++n )); [[ $REPLY = [ac] ]] }; print *(+f) $n; print $n; print */*(e^'reply=( \
	           /tmp/pg/*/${REPLY:t} )'^)";
	let st = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	assert_eq!(
		(
			String::from_utf8_lossy(&rig.host.stdout.bytes()).as_ref(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).as_ref(),
			st
		),
		("a c d\naX aY bX bY cX cY\na c 0\n4\n/tmp/pg/d/x\n", "", 0)
	);
}

#[test]
fn funcs_commands_lists_every_entry_of_path() {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/ctst");
	host.fs.add_dir("/tmp/ctst/sub");
	host
		.fs
		.add_file("/tmp/ctst/ztst.zsh", b"#!/bin/sh\n", 0o755);
	host.fs.add_file("/tmp/ctst/plain", b"", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let src = "path=( /tmp/ctst ); print -r -- ${(k)commands[(I)zt*]} ${+commands[ztst.zsh]} \
	           $commands[plain]; hash; hash -r; hash; hash -f; hash; unsetopt hashlistall; \
	           path=(/tmp/ctst); echo ${+commands[plain]}; setopt hashexecutablesonly hashlistall; \
	           echo ${(k)commands}";
	let st = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	assert_eq!(
		String::from_utf8_lossy(&rig.host.stdout.bytes()),
		concat!(
			"ztst.zsh 1 /tmp/ctst/plain\n",
			"plain=/tmp/ctst/plain\n",
			"sub=/tmp/ctst/sub\n",
			"ztst.zsh=/tmp/ctst/ztst.zsh\n",
			"plain=/tmp/ctst/plain\n",
			"sub=/tmp/ctst/sub\n",
			"ztst.zsh=/tmp/ctst/ztst.zsh\n",
			"0\n",
			"ztst.zsh\n",
		)
	);
	assert_eq!((String::from_utf8_lossy(&rig.host.stderr.bytes()).as_ref(), st), ("", 0));
}

#[test]
fn expandmb_quoting_backslashes_the_history_character() {
	// Non-interactive: only `$'…'` quoting knows the history character.
	let (out, err, st) = zsh(
		"setopt banghist; x=$'\\x21foo'; print -r -- ${(q)x} ${(qq)x} ${(qqqq)x} ${(qqq)x}; \
		 histchars=@; y=$'@a!b'; print -r -- ${(qqqq)y}; unsetopt banghist; print -r -- ${(qqqq)x}",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("!foo '!foo' $'\\!foo' \"!foo\"\n$'\\@a!b'\n$'!foo'\n", "", 0)
	);
}

#[test]
fn expandmb_sorting_follows_lc_collate() {
	// The expected order is the C library's for en_US.UTF-8: case apart from
	// byte order everywhere, and glibc's and macOS's put `oracle_ob.py`
	// before `oracle.py` where the Universal C Runtime (Windows) puts `.`
	// before `_` (its `_strcoll_l` and `_strxfrm_l` agree, platform checks
	// run 49818971819). Whether the host has the locale is asked of the C
	// library apart from obash: `newlocale` on a POSIX C library (no program
	// on PATH needed), and every supported Windows' C runtime has it (the
	// same run). Where the host has it, obash must find its collator; only
	// where the C library has no such locale does the test say so.
	#[cfg(unix)]
	// SAFETY: a valid C string and no base locale; a locale object made is
	// freed at once.
	let host_has_it = unsafe {
		let loc =
			libc::newlocale(libc::LC_COLLATE_MASK, c"en_US.UTF-8".as_ptr(), core::ptr::null_mut());
		!loc.is_null() && {
			libc::freelocale(loc);
			true
		}
	};
	#[cfg(windows)]
	let host_has_it = true;
	if !host_has_it {
		eprintln!("skipped: the C library has no en_US.UTF-8 locale on this host");
		return;
	}
	assert!(
		crate::sys::langinfo::Collator::new(b"en_US.UTF-8").is_some(),
		"the host has en_US.UTF-8, and obash found no collator for it"
	);
	let (first, second) = if cfg!(windows) {
		("oracle.py", "oracle_ob.py")
	} else {
		("oracle_ob.py", "oracle.py")
	};
	let (out, err, st) = zsh(
		"LANG=en_US.UTF-8; a=(oracle.py oracle_ob.py drive.py B a b10 b9); print ${(o)a}; print \
		 ${(On)a}; LC_COLLATE=C; print ${(o)a}",
	);
	let want = format!(
		"a B b10 b9 drive.py {first} {second}\n{second} {first} drive.py b10 b9 B a\nB a b10 b9 \
		 drive.py oracle.py oracle_ob.py\n"
	);
	assert_eq!((out.as_str(), err.as_str(), st), (want.as_str(), "", 0));
}

#[test]
fn trace_funcsourcetrace_and_funcfiletrace_for_autoloaded_and_sourced_functions() {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/fst");
	host.fs.add_file(
		"/tmp/fst/myf",
		b"print -r -- \"A: $funcsourcetrace / $funcfiletrace / $functrace\"\nh\n",
		0o644,
	);
	host.fs.add_file(
		"/tmp/fst/src.zsh",
		b"\n\nsf() {\n  print -r -- \"S: $funcsourcetrace / $funcfiletrace / $functrace\"\n}\nsf\n",
		0o644,
	);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let src = "h() {\n  print -r -- \"H: $funcsourcetrace / $funcfiletrace / \
	           $functrace\"\n}\nfpath=(/tmp/fst); autoload -U myf; myf\ng() {\n\n  myf\n}\ng\n. \
	           /tmp/fst/src.zsh";
	let st = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	assert_eq!(
		String::from_utf8_lossy(&rig.host.stdout.bytes()),
		"A: /tmp/fst/myf:0 / zsh:4 / zsh:4\nH: zsh:1 /tmp/fst/myf:0 / /tmp/fst/myf:2 zsh:4 / myf:2 \
		 zsh:4\nA: /tmp/fst/myf:0 zsh:5 / zsh:7 zsh:9 / g:2 zsh:9\nH: zsh:1 /tmp/fst/myf:0 zsh:5 / \
		 /tmp/fst/myf:2 zsh:7 zsh:9 / myf:2 g:2 zsh:9\nS: /tmp/fst/src.zsh:3 /tmp/fst/src.zsh:0 / \
		 /tmp/fst/src.zsh:6 zsh:10 / /tmp/fst/src.zsh:6 zsh:10\n"
	);
	assert_eq!(
		(String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(), st),
		(String::new(), 0)
	);
}

#[test]
fn expandmb_quoting_keeps_printable_multibyte_characters() {
	let (out, err, st) = zsh(
		"LC_ALL=en_US.UTF-8; x=€1; y=$'\\x01é'; print -r -- \"[${(q)x}] [${(q+)x}] [${(qqqq)x}] \
		 [${(q)y}] [${(qqqq)y}] [${(qqq)x}]\"",
	);
	assert_eq!(
		(out.as_str(), err.as_str(), st),
		("[€1] [€1] [$'€1'] [$'\\001'é] [$'\\001é'] [\"€1\"]\n", "", 0)
	);
}

/// `bye` is `exit` under another name (zsh 5.9 `bin_break`'s `BIN_EXIT`):
/// a builtin of zsh/main, its status read as arithmetic and cut to 8 bits,
/// `$?` without one; a function's `EXIT` trap runs first; a second
/// argument is an error the shell goes on after. `ttyctl` is a builtin
/// too.
#[test]
fn bye_is_exit_under_another_name() {
	for (src, out, err, st) in [
		("whence -w bye ttyctl", "bye: builtin\nttyctl: builtin\n", "", 0),
		(
			"type bye ttyctl; whence -v bye",
			"bye is a shell builtin\nttyctl is a shell builtin\nbye is a shell builtin\n",
			"",
			0,
		),
		("print $builtins[bye] $builtins[ttyctl]", "defined defined\n", "", 0),
		("print ${(k)builtins[(I)(bye|ttyctl|exit|logout)]}", "exit logout ttyctl bye\n", "", 0),
		("bye 3; echo after", "", "", 3),
		("false; bye; echo after", "", "", 1),
		("f() { bye 4; echo in-f; }; f; echo after", "", "", 4),
		("(bye 5); echo st=$?", "st=5\n", "", 0),
		("bye 1 2; echo st=$?", "st=1\n", "zsh:bye:1: too many arguments\n", 0),
		("bye x; echo after", "", "", 0),
		("bye -1", "", "", 255),
		("bye 256", "", "", 0),
		("bye -- 7", "", "", 7),
		("trap 'echo trapped' EXIT; bye 2", "trapped\n", "", 2),
		("f() { trap 'echo ftrap' EXIT; bye 6; echo no; }; f; echo after", "ftrap\n", "", 6),
		("echo $(bye 3; echo no) st=$?", "st=3\n", "", 0),
		("builtin bye 8", "", "", 8),
		("disable bye; bye; echo st=$?", "st=127\n", "zsh:1: command not found: bye\n", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `logout` (zsh 5.9 `bin_break`'s `BIN_LOGOUT`): outside a login shell
/// it is an error, `not login shell` (bash's words are not zsh's), which
/// abandons the command line with status 1; a second argument is an error
/// the shell goes on after. With `login` set it is `exit`, its argument
/// read once.
#[test]
fn zsh_logout_outside_a_login_shell_is_an_error() {
	for (src, out, err, st) in [
		("logout; echo st=$?", "", "zsh:logout:1: not login shell\n", 1),
		("logout 3 4; echo st=$?", "st=1\n", "zsh:logout:1: too many arguments\n", 0),
		("(logout); echo st=$?", "st=1\n", "zsh:logout:1: not login shell\n", 0),
		("logout x; echo after", "", "zsh:logout:1: not login shell\n", 1),
		("f() { logout; echo in-f; }; f; echo st=$?", "", "f:logout: not login shell\n", 1),
		("echo $(logout; echo no) st=$?", "st=1\n", "zsh:logout:1: not login shell\n", 0),
		("logout -- 2; echo st=$?", "", "zsh:logout:1: not login shell\n", 1),
		(
			"{ logout } always { echo always }; echo after",
			"always\n",
			"zsh:logout:1: not login shell\n",
			1,
		),
		(
			"logout 3 4; logout; echo st=$?",
			"",
			"zsh:logout:1: too many arguments\nzsh:logout:1: not login shell\n",
			1,
		),
		("setopt login; logout 3; echo no", "", "", 3),
		("setopt login; x=1; trap 'echo x=$x' EXIT; logout 'x++'", "x=2\n", "", 1),
		("setopt login; (logout 5); echo st=$?", "st=5\n", "", 0),
		("setopt login; logout 3 4; echo st=$?", "st=1\n", "zsh:logout:1: too many arguments\n", 0),
		(
			"setopt login; f() { trap 'echo ftrap' EXIT; logout 6; echo no; }; f; echo after",
			"ftrap\n",
			"",
			6,
		),
		("setopt login; false; logout; echo no", "", "", 1),
		("setopt login; unsetopt login; logout; echo no", "", "zsh:logout:1: not login shell\n", 1),
		("setopt login; echo $(logout 4; echo no) st=$?", "st=4\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// An error that ends a `-c` string or a subshell drops its `EXIT` trap: zsh
/// 5.9 runs both with `execlist`'s `exiting` set, and at their end
/// `dotrap(SIGEXIT)` does nothing while the error is set, then drops the
/// trap (exec.c). The rejected `logout` is one such error, and `break`
/// outside a loop, an arithmetic error or a function's error are others.
/// Controls: `${x?}` leaves through `zexit`, which clears the error and
/// runs the trap; `eval` clears it; a subshell that ends without one runs
/// its trap; `continueonerror` does not go on in a `-c` string or a
/// subshell.
#[test]
fn an_error_that_ends_a_c_string_or_subshell_drops_its_exit_trap() {
	for (src, out, err, st) in [
		("trap 'echo EXIT:$?' EXIT; logout; echo after", "", "zsh:logout:1: not login shell\n", 1),
		(
			"trap 'echo EXIT' EXIT; break; echo after",
			"",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			1,
		),
		("trap 'echo EXIT' EXIT; echo $((1/0)); echo after", "", "zsh:1: division by zero\n", 1),
		(
			"f() { logout; echo in-f; }; trap 'echo EXIT' EXIT; f; echo after",
			"",
			"f:logout: not login shell\n",
			1,
		),
		(
			"(trap 'echo SUB' EXIT; logout; echo in); echo st=$?",
			"st=1\n",
			"zsh:logout:1: not login shell\n",
			0,
		),
		(
			"{ trap 'echo SUB' EXIT; logout; echo in } | while read -r l; do echo got:$l; done; echo \
			 st=$pipestatus",
			"st=1 0\n",
			"zsh:logout:1: not login shell\n",
			0,
		),
		(
			"{ trap 'echo SUB' EXIT; echo in } | while read -r l; do echo got:$l; done; echo \
			 st=$pipestatus",
			"got:in\ngot:SUB\nst=0 0\n",
			"",
			0,
		),
		(
			"trap 'echo EXIT' EXIT; { logout } always { echo always }; echo after",
			"always\n",
			"zsh:logout:1: not login shell\n",
			1,
		),
		(
			"trap 'echo EXIT' EXIT; x=$(trap 'echo SUB' EXIT; logout; echo in); echo \"x=$x st=$?\"",
			"x= st=1\nEXIT\n",
			"zsh:logout:1: not login shell\n",
			0,
		),
		(
			"setopt continueonerror; trap 'echo EXIT' EXIT; logout; echo after",
			"",
			"zsh:logout:1: not login shell\n",
			1,
		),
		(
			"(trap 'echo SUB' EXIT; setopt continueonerror; logout; echo in); echo st=$?",
			"st=1\n",
			"zsh:logout:1: not login shell\n",
			0,
		),
		(
			"trap 'echo EXIT:$?' EXIT; echo ${x?}; echo after",
			"EXIT:1\n",
			"zsh:1: x: parameter not set\n",
			1,
		),
		(
			"trap 'echo EXIT' EXIT; eval logout; echo after",
			"after\nEXIT\n",
			"(eval):logout:1: not login shell\n",
			0,
		),
		("(trap 'echo SUB' EXIT; false; echo in); echo st=$?", "in\nSUB\nst=0\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// A script file ends in zsh's `loop`, whose `zexit` clears the error
/// before it runs the `EXIT` trap: the trap runs after the error that ends
/// the script, and under `continueonerror` the script goes on. A subshell
/// in it still drops its own trap. Expected from `zsh -f /tmp/pz/s.zsh`.
#[test]
fn an_error_that_ends_a_script_file_runs_its_exit_trap() {
	for (src, out, err, st) in [
		(
			"trap 'echo EXIT:$?' EXIT\nlogout\necho after\n",
			"EXIT:1\n",
			"/tmp/pz/s.zsh:logout:2: not login shell\n",
			1,
		),
		(
			"trap 'echo EXIT:$?' EXIT\nbreak\necho after\n",
			"EXIT:1\n",
			"/tmp/pz/s.zsh:break:2: not in while, until, select, or repeat loop\n",
			1,
		),
		(
			"setopt continueonerror\ntrap 'echo EXIT:$?' EXIT\nlogout\necho after:$?\n",
			"after:1\nEXIT:0\n",
			"/tmp/pz/s.zsh:logout:3: not login shell\n",
			0,
		),
		(
			"trap 'echo EXIT:$?' EXIT\n(trap 'echo SUB' EXIT; logout; echo in)\necho st=$?\n",
			"st=1\nEXIT:0\n",
			"/tmp/pz/s.zsh:logout:2: not login shell\n",
			0,
		),
		(
			"trap 'echo EXIT:$?' EXIT\nbye 1/0\necho after\n",
			"EXIT:0\n",
			"/tmp/pz/s.zsh:2: division by zero\n",
			0,
		),
	] {
		let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new(), init);
		let script = Script {
			origin: crate::bash::event::Origin::File("/tmp/pz/s.zsh".into()),
			..Script::command(src.as_bytes().to_vec())
		};
		let s = rig.run(script, Fault::None);
		let o = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
		let e = String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned();
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// A `.` file that an error ends returns 126 (zsh `bin_dot`: `128 -
/// SOURCE_ERROR`), and the caller goes on; a file that ends otherwise
/// returns its last status or its `return`'s. A file not found is 127.
#[test]
fn a_dot_file_that_an_error_ends_returns_126() {
	for (src, out, err, st) in [
		(
			"echo 'logout; echo in' > /tmp/pz/lo.zsh; . /tmp/pz/lo.zsh; echo st=$?",
			"st=126\n",
			"/tmp/pz/lo.zsh:logout:1: not login shell\n",
			0,
		),
		(
			"echo 'echo $((1/0)); echo in' > /tmp/pz/lo.zsh; source /tmp/pz/lo.zsh; echo st=$?",
			"st=126\n",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			0,
		),
		(
			"echo 'return 1/0; echo in' > /tmp/pz/lo.zsh; . /tmp/pz/lo.zsh; echo st=$?",
			"st=126\n",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			0,
		),
		("echo 'false' > /tmp/pz/lo.zsh; . /tmp/pz/lo.zsh; echo st=$?", "st=1\n", "", 0),
		("echo 'return 3; echo in' > /tmp/pz/lo.zsh; . /tmp/pz/lo.zsh; echo st=$?", "st=3\n", "", 0),
		(
			"f() { . /tmp/pz/nosuch.zsh; echo in:$?; }; f; echo st=$?",
			"in:127\nst=0\n",
			"f:.: no such file or directory: /tmp/pz/nosuch.zsh\n",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// The argument of `exit`, `bye`, `logout`, `return`, `break` and
/// `continue` is zsh arithmetic (`mathevali`): a bad one is reported in
/// zsh's words, without the builtin's name, and reads as 0 with the error
/// set. `exit` then leaves with 0 (`zexit` clears the error and the `EXIT`
/// trap runs; a function's own `EXIT` trap does not); a rejected `logout`,
/// `break` or `continue` abandons the line with 1, printing nothing more;
/// `return` in a function returns 0 and abandons the caller's line.
/// `exit 300` leaves `$?` 300 in the `EXIT` trap and the shell's status
/// 44.
#[test]
fn exit_family_arguments_are_zsh_arithmetic() {
	for (src, out, err, st) in [
		("trap 'echo EXIT:$?' EXIT; bye 1/0; echo after", "EXIT:0\n", "zsh:1: division by zero\n", 0),
		(
			"trap 'echo EXIT:$?' EXIT; exit 1/0; echo after",
			"EXIT:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"setopt login; trap 'echo EXIT:$?' EXIT; logout 1/0; echo after",
			"EXIT:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		("trap 'echo EXIT:$?' EXIT; logout 1/0; echo after", "", "zsh:1: division by zero\n", 1),
		(
			"trap 'echo EXIT:$?' EXIT; return 1/0; echo after",
			"EXIT:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		("f() { return 1/0; echo in; }; f; echo after", "", "f: division by zero\n", 0),
		("for i in 1; do break 1/0; echo in; done; echo after", "", "zsh:1: division by zero\n", 1),
		(
			"for i in 1 2; do continue 1/0; echo in; done; echo after",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		("(exit 1/0); echo st=$?", "st=0\n", "zsh:1: division by zero\n", 0),
		(
			"trap 'echo EXIT:$?' EXIT; eval 'exit 1/0'; echo after",
			"EXIT:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo EXIT:$?' EXIT; f() { trap 'echo F:$?' EXIT; exit 1/0; }; f; echo after",
			"EXIT:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"bye 'x='; echo after",
			"",
			"zsh:1: bad math expression: operand expected at end of string\n",
			0,
		),
		("trap 'echo EXIT:$?' EXIT; exit 300", "EXIT:300\n", "", 44),
		("f() { exit 300; }; trap 'echo EXIT:$?' EXIT; f", "EXIT:300\n", "", 44),
		("(exit 300); echo st=$?", "st=44\n", "", 0),
		("echo $(exit 300) st=$?", "st=44\n", "", 0),
		("trap 'echo EXIT:$?' EXIT; exit -1", "EXIT:-1\n", "", 255),
		("trap 'echo EXIT:$?' EXIT; return -1", "EXIT:-1\n", "", 255),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `exectry` keeps the error (`errflag`, `TRY_BLOCK_ERROR`) apart
/// from `retflag`, `breaks` and a pending `exit`: the always-list runs with
/// the error cleared and `TRY_BLOCK_ERROR` 1, then the error is set again
/// unless the always-list made it 0, and the `return`, `break` or `exit`
/// goes on beside it. `TRY_BLOCK_ERROR` is a number: it reads what was
/// assigned, also outside any always-list (-1 until then). An always-list
/// that ends early drops its own error and keeps a pending `return` or
/// `exit`; `$?` after it is the try-list's. A `return` outside functions
/// and `.` files, and an `exit` still pending when the functions are done,
/// leave at once (`zexit`): no always-list runs.
#[test]
fn an_always_list_keeps_an_error_apart_from_return_and_exit() {
	for (src, out, err, st) in [
		(
			"f(){ { bye 1/0; } always { print err=$TRY_BLOCK_ERROR; }; }; f; print after:$?",
			"err=1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ { exit 1/0; } always { print err=$TRY_BLOCK_ERROR; }; }; f; print after:$?",
			"err=1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ trap 'print FEXIT' EXIT; { bye 1/0; } always { TRY_BLOCK_ERROR=0; }; }; f; print \
			 after:$?",
			"FEXIT\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ trap 'print FEXIT' EXIT; { bye 1/0; } always { print e=$TRY_BLOCK_ERROR; }; print \
			 inside; }; f; print after:$?",
			"e=1\n",
			"f: division by zero\n",
			0,
		),
		(
			"trap 'print TEXIT:$?' EXIT; f(){ trap 'print FEXIT' EXIT; { exit 1/0; } always { \
			 TRY_BLOCK_ERROR=0; }; }; f; print after:$?",
			"FEXIT\nTEXIT:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ { exit 4; } always { TRY_BLOCK_ERROR=1; print e=$TRY_BLOCK_ERROR; }; print inside; \
			 }; trap 'print TEXIT:$?' EXIT; f; print after:$?",
			"e=1\nTEXIT:4\n",
			"",
			4,
		),
		(
			"f(){ { { bye 1/0; } always { print e1=$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; } always \
			 { print e2=$TRY_BLOCK_ERROR; }; }; trap 'print TEXIT:$?' EXIT; f; print after:$?",
			"e1=1\ne2=0\nTEXIT:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ { bye 1/0; } always { g(){ trap 'print GEXIT' EXIT; print g; }; g; }; }; f; print \
			 after",
			"g\nGEXIT\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ { return 1/0; } always { TRY_BLOCK_ERROR=0; }; print inside; }; f; print outside:$?",
			"outside:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ { return 1/0; } always { print in=$TRY_BLOCK_ERROR; }; print inside; }; f; print \
			 outside:$?",
			"in=1\n",
			"f: division by zero\n",
			1,
		),
		(
			"f(){ { { return 1/0; } always { print in1=$TRY_BLOCK_ERROR; }; } always { print \
			 in2=$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print inside; }; f; print outside:$?",
			"in1=1\nin2=1\noutside:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ { { return 1/0; } always { print in1=$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print \
			 mid; } always { print in2=$TRY_BLOCK_ERROR; }; print inside; }; f; print outside:$?",
			"in1=1\nin2=0\noutside:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ { return 3; } always { TRY_BLOCK_ERROR=1; }; print inside; }; f; print outside:$?",
			"",
			"",
			3,
		),
		(
			"for i in 1 2; do { break; } always { TRY_BLOCK_ERROR=1; }; print in$i; done; print \
			 outside:$?",
			"",
			"",
			0,
		),
		(
			"{ print a } always { TRY_BLOCK_ERROR=5; print v=$TRY_BLOCK_ERROR }; print d",
			"a\nv=5\n",
			"",
			0,
		),
		(
			"print out=$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=3; print now=$TRY_BLOCK_ERROR; { true } \
			 always { print in=$TRY_BLOCK_ERROR }; print after=$TRY_BLOCK_ERROR",
			"out=-1\nnow=3\nin=0\nafter=3\n",
			"",
			0,
		),
		(
			"print $TRY_BLOCK_INTERRUPT; { true } always { print $TRY_BLOCK_INTERRUPT }; \
			 TRY_BLOCK_ERROR=3; print $TRY_BLOCK_INTERRUPT",
			"-1\n0\n-1\n",
			"",
			0,
		),
		(
			"f(){ { print $((1/0)); } always { print err=$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; \
			 print inside; }; f; print outside:$?",
			"err=1\ninside\noutside:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"{ print $((1/0)) } always { TRY_BLOCK_ERROR=0 }; print st=$?",
			"st=1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"f(){ { return 3; } always { print err=$TRY_BLOCK_ERROR; }; print inside; }; f; print \
			 outside:$?",
			"err=0\noutside:3\n",
			"",
			0,
		),
		(
			"f(){ { exit 3; } always { print err=$TRY_BLOCK_ERROR; }; print inside; }; f; print \
			 after:$?",
			"err=0\n",
			"",
			3,
		),
		(
			"f(){ { bye 2; } always { g(){ trap 'print GEXIT' EXIT; print g; }; g; }; }; f; print \
			 after",
			"g\nGEXIT\n",
			"",
			2,
		),
		("f(){ { return 3; } always { return 7; }; print no; }; f; print st=$?", "st=3\n", "", 0),
		(
			"f(){ { return 1/0; } always { return 7; }; }; f; print status=$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"f(){ for i in 1; do { return 3; } always { break; }; done; print body; }; f; print \
			 status=$?",
			"status=3\n",
			"",
			0,
		),
		(
			"trap 'print EXIT:$?' EXIT; f(){ { bye 7; } always { print $((1/0)); }; }; f",
			"EXIT:7\n",
			"f: division by zero\n",
			7,
		),
		(
			"f(){ trap 'print F:$?' EXIT; { bye 1/0; } always { print before=$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; }; trap 'print G:$?' EXIT; f",
			"before=1\nF:1\nG:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"{ true; } always { print $((1/0)); print no; }; print next:$?",
			"next:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"f(){ { true; } always { print $((1/0)); print no; }; print inf:$?; }; f; print after:$?",
			"inf:0\nafter:0\n",
			"f: division by zero\n",
			0,
		),
		("f(){ { true; } always { return 5; }; print no; }; f; print st=$?", "st=0\n", "", 0),
		("f(){ { false; } always { return 5; }; }; f; print st=$?", "st=1\n", "", 0),
		(
			"f(){ { print $((1/0)); } always { break; }; }; for i in 1; do f; print inloop; done; \
			 print end:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"f(){ { { return 3; } always { print $((1/0)); }; } always { print \
			 outer:$TRY_BLOCK_ERROR; }; print no; }; f; print st=$?",
			"outer:0\nst=3\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ { return 3; } always { { print $((1/0)); } always { print inner; }; print \
			 after-inner; }; }; f; print st=$?",
			"inner\nst=3\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ { false; } always { print $((1/0)); }; print inf:$?; }; f; print after:$?",
			"inf:1\nafter:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"for i in 1 2; do { print $((1/0)); } always { continue; }; print body$i; done; print \
			 end:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		("f(){ { return 3; } always { TRY_BLOCK_ERROR=1; return 4; }; }; f; print st=$?", "", "", 3),
		(
			"f(){ while true; do { break; } always { return 4; }; done; print no; }; f; print st=$?",
			"st=0\n",
			"",
			0,
		),
		(
			"f(){ { return 3; } always { print $((1/0)); }; print no; }; f; print st=$?",
			"st=3\n",
			"f: division by zero\n",
			0,
		),
		("{ return 2; } always { print A; }; print no", "", "", 2),
		(
			"trap 'print EXIT:$?' EXIT; g(){ bye 3; }; { g; } always { print A; }; print no",
			"EXIT:3\n",
			"",
			3,
		),
		(
			"setopt errexit; trap 'print Z' ZERR; trap 'print EXIT:$?' EXIT; return 3; print no",
			"EXIT:3\n",
			"",
			3,
		),
		(
			"trap 'print EXIT:$?' EXIT; { return 1/0; } always { print A; }; print no",
			"EXIT:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print EXIT:$?' EXIT; { eval 'return 2'; } always { print A; }; print no",
			"EXIT:2\n",
			"",
			2,
		),
		(
			"trap 'print EXIT:$?' EXIT; g(){ exit 3; }; for i in 1; do { g; } always { print A; }; \
			 done; print no",
			"EXIT:3\n",
			"",
			3,
		),
		(
			"trap 'print EXIT:$?' EXIT; g(){ bye 3; }; { { g; } always { print A; }; } always { \
			 print B; }; print no",
			"EXIT:3\n",
			"",
			3,
		),
		(
			"trap 'print EXIT:$?' EXIT; f(){ return 2; }; { f; return 4; } always { print A; }; \
			 print no",
			"EXIT:4\n",
			"",
			4,
		),
		(
			"trap 'print EXIT:$?' EXIT; g(){ bye 3; }; f(){ { g; } always { print A; }; print nof; \
			 }; f; print no",
			"A\nEXIT:3\n",
			"",
			3,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` under `errexit`: the failed command's own list exits the
/// shell while the error is set, so in a `.` file no always-list, `ZERR`
/// or `EXIT` trap runs and `bin_dot` never returns its 126 (status 1).
/// An error that leaves `$?` 0 (`return 1/0`) ends the `.` file instead,
/// and `errexit` then applies to its 126. Controls: a condition (`||`,
/// `if`, a function called in one) keeps `errexit` off in the file, which
/// returns 126; `errreturn` returns 126; without `errexit` the caller goes
/// on; a file that ends with `false` is no error.
#[test]
fn under_errexit_an_error_in_a_dot_file_exits_at_once() {
	for (src, out, err, st) in [
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errexit; trap 'echo EXIT:$?' \
			 EXIT; . /tmp/pz/lo.zsh; echo after",
			"",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			1,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errexit; . /tmp/pz/lo.zsh; echo \
			 after",
			"",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			1,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errexit; f() { . \
			 /tmp/pz/lo.zsh; echo f; }; f; echo after:$?",
			"",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			1,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errexit; trap 'echo Z' ZERR; . \
			 /tmp/pz/lo.zsh; echo after",
			"",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			1,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errexit; eval '. \
			 /tmp/pz/lo.zsh'; echo after",
			"",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			1,
		),
		(
			"echo '{ print $((1/0)) } always { echo A }' > /tmp/pz/lo.zsh; setopt errexit; trap \
			 'echo EXIT' EXIT; . /tmp/pz/lo.zsh; echo after",
			"",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			1,
		),
		(
			"echo 'g() { print $((1/0)); }; g; echo in' > /tmp/pz/lo.zsh; setopt errexit; . \
			 /tmp/pz/lo.zsh; echo after",
			"",
			"g: division by zero\n",
			1,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errexit; . /tmp/pz/lo.zsh || \
			 echo cond:$?; echo after",
			"cond:126\nafter\n",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			0,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errexit; if . /tmp/pz/lo.zsh; \
			 then echo yes; else echo no:$?; fi",
			"no:126\n",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			0,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errexit; eval '. \
			 /tmp/pz/lo.zsh' || echo c:$?; echo after",
			"c:126\nafter\n",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			0,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errexit; f() { . \
			 /tmp/pz/lo.zsh; echo f:$?; }; f || echo c; echo after",
			"f:126\nafter\n",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			0,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; setopt errreturn; f() { . \
			 /tmp/pz/lo.zsh; echo f; }; f; echo after:$?",
			"",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			126,
		),
		(
			"echo 'print $((1/0)); echo in' > /tmp/pz/lo.zsh; trap 'echo EXIT:$?' EXIT; . \
			 /tmp/pz/lo.zsh; echo after:$?",
			"after:126\nEXIT:0\n",
			"/tmp/pz/lo.zsh:1: division by zero\n",
			0,
		),
		(
			"echo false > /tmp/pz/lo.zsh; setopt errexit; trap 'echo EXIT:$?' EXIT; . \
			 /tmp/pz/lo.zsh; echo after",
			"EXIT:1\n",
			"",
			1,
		),
		(
			"print -l 'f() { return 1/0; }; f' 'print inbad' > /tmp/pz/ret.zsh; setopt errexit; trap \
			 'print EXIT:$?' EXIT; . /tmp/pz/ret.zsh; print after",
			"EXIT:126\n",
			"f: division by zero\n",
			126,
		),
		(
			"print -l 'return 1/0' 'print inbad' > /tmp/pz/topret.zsh; setopt errexit; trap 'print \
			 EXIT:$?' EXIT; . /tmp/pz/topret.zsh; print after",
			"EXIT:126\n",
			"/tmp/pz/topret.zsh:1: division by zero\n",
			126,
		),
		(
			"print -l 'f() { return 1/0; }; f' 'print inbad' > /tmp/pz/ret.zsh; setopt errexit; f(){ \
			 . /tmp/pz/ret.zsh; print f:$?; }; f; print after:$?",
			"",
			"f: division by zero\n",
			126,
		),
		(
			"print -l 'f() { return 1/0; }; f' 'print inbad' > /tmp/pz/ret.zsh; setopt errexit; trap \
			 'print Z' ZERR; . /tmp/pz/ret.zsh; print after",
			"Z\n",
			"f: division by zero\n",
			126,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` under `errexit` runs the `EXIT` trap in effect, then
/// `realexit`: inside a function that is the function's own, if it set
/// one (`starttrapscope` keeps the shell's away while a function runs),
/// so the shell's `EXIT` trap does not run. Controls: the function's own
/// trap runs; a subshell's status and the top level's own `false` exit
/// through the shell's trap; a function in a condition does not exit.
#[test]
fn under_errexit_a_function_runs_only_its_own_exit_trap() {
	for (src, out, err, st) in [
		("setopt errexit; trap 'print EXIT:$?' EXIT; f(){ return 3; }; f; print after", "", "", 3),
		("setopt errexit; trap 'print EXIT:$?' EXIT; f(){ false; }; f; print after", "", "", 1),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ false; print no; }; f; print after",
			"",
			"",
			1,
		),
		("setopt errexit; trap 'print EXIT:$?' EXIT; f(){ return 3; }; f", "", "", 3),
		(
			"print -l 'f() { return 3; }; f' 'print inbad:$?' > /tmp/pz/ret3.zsh; setopt errexit; \
			 trap 'print EXIT:$?' EXIT; . /tmp/pz/ret3.zsh; print after",
			"",
			"",
			3,
		),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ return 3; }; f || print alt; g(){ f; \
			 print g; }; g; print after",
			"alt\n",
			"",
			3,
		),
		(
			"setopt errexit; trap 'print Z' ZERR; trap 'print EXIT:$?' EXIT; f(){ return 3; }; f; \
			 print after",
			"Z\n",
			"",
			3,
		),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ false; }; { f; } always { print A; }; \
			 print no",
			"",
			"",
			1,
		),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ { false; } always { print A; }; }; f; \
			 print no",
			"",
			"",
			1,
		),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ trap 'print FX' EXIT; g; }; g(){ false; \
			 }; f; print no",
			"",
			"",
			1,
		),
		("setopt errexit; trap 'print EXIT:$?' EXIT; f(){ return 3; }; eval f; print no", "", "", 3),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ g(){ return 4; }; g; }; f; print no",
			"",
			"",
			4,
		),
		("setopt errexit; TRAPEXIT(){ print TE:$?; }; f(){ false; }; f; print no", "", "", 1),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ trap 'print FX:$?' EXIT; false; }; f; \
			 print after",
			"FX:1\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ trap 'print FX:$?' EXIT; return 5; }; \
			 f; print no",
			"FX:5\n",
			"",
			5,
		),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ false; }; ( f ); print no:$?",
			"EXIT:1\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; f(){ false; }; f && print y; print after:$?",
			"after:1\nEXIT:0\n",
			"",
			0,
		),
		("setopt errexit; trap 'print EXIT:$?' EXIT; false; print after", "EXIT:1\n", "", 1),
		("setopt errexit; f(){ TRAPEXIT(){ print F:$?; }; false; }; f", "F:1\n", "", 1),
		("setopt errexit; f(){ TRAPEXIT(){ print F:$?; }; false; }; f; print no", "F:1\n", "", 1),
		("setopt errexit; TRAPEXIT(){ print X:$?; }; f(){ false; }; f; print no", "", "", 1),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// How long one row run by [`zsh_bounded`] may take: each takes
/// milliseconds, so this only ends one that would never end.
const ROW_BOUND: std::time::Duration = std::time::Duration::from_secs(60);

/// [`zsh`] on a thread, ending the test binary with a failure that names
/// the test when it has not returned within [`ROW_BOUND`]. A panic would
/// fail the test, but the worker thread cannot be stopped and would run on
/// until the binary's memory limit; exiting with 101 (libtest's failure
/// code) reports the hang by name instead.
fn zsh_bounded(src: &str) -> (String, String, i32) {
	let src = src.to_owned();
	let (tx, rx) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let _ = tx.send(zsh(&src));
	});
	rx.recv_timeout(ROW_BOUND).unwrap_or_else(|_| {
		use std::io::Write;
		let test = std::thread::current()
			.name()
			.unwrap_or("<unnamed>")
			.to_owned();
		let _ = writeln!(
			std::io::stderr(),
			"test {test} ... FAILED: a row did not end within {ROW_BOUND:?}; ending the test binary"
		);
		std::process::exit(101)
	})
}

/// zsh `exectry`: an always-list's own `break` or `continue` keeps its
/// count of loops, and `contflag` stays set when the try-list's or the
/// always-list's end set it.
#[test]
fn an_always_list_break_or_continue_joins_the_pending_one() {
	for (src, out, err, st) in [
		(
			"for i in 1 2; do print $i; for j in a b; do { continue 2; } always { break 2; }; done; \
			 done; print done",
			"1\n2\ndone\n",
			"",
			0,
		),
		(
			"for i in 1 2; do print $i; for j in a b; do { break 2; } always { continue 2; }; done; \
			 done; print done",
			"1\n2\ndone\n",
			"",
			0,
		),
		(
			"for i in 1 2; do print $i; for j in a b; do print $j; { continue; } always { break 2; \
			 }; done; done; print done",
			"1\na\n2\na\ndone\n",
			"",
			0,
		),
		(
			"for i in 1 2; do print $i; for j in a b; do print $j; { break; } always { continue; }; \
			 print no; done; done; print done",
			"1\na\nb\n2\na\nb\ndone\n",
			"",
			0,
		),
		(
			"for i in 1 2; do print $i; for j in a b; do print $j; { break 2; } always { continue; \
			 }; print no; done; done; print done",
			"1\na\nb\n2\na\nb\ndone\n",
			"",
			0,
		),
		(
			"for i in 1 2; do print $i; for j in a b; do print $j; { continue 2; } always { break; \
			 }; print no; done; done; print done",
			"1\na\nb\n2\na\nb\ndone\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh's `for`, `while`, `until` and `repeat` loops stop with `$?` 1 when
/// an error (`errflag`) ends their body (loop.c); a `break` or a `return`
/// leaves them first (`breaks`, `retflag`) and keeps the status, and a
/// `continue` goes on in its loop, which then sees the error. A function
/// trap that returns non-zero (`dotrapargs`) leaves the interrupted
/// function's loops first; its caller's see the error.
#[test]
fn an_error_through_a_loop_leaves_status_one() {
	for (src, out, err, st) in [
		(
			"for i in 1 2; do { :; } always { TRY_BLOCK_ERROR=5; continue; }; done; print after",
			"",
			"",
			1,
		),
		(
			"for i in 1 2; do { :; } always { TRY_BLOCK_ERROR=5; break; }; done; print after",
			"",
			"",
			0,
		),
		("f(){ return 1/0; }; for i in 1; do f; done; print after", "", "f: division by zero\n", 1),
		(
			"i=0; while (( i++ < 2 )); do { :; } always { TRY_BLOCK_ERROR=5; continue; }; done; \
			 print after",
			"",
			"",
			1,
		),
		("repeat 2 { { :; } always { TRY_BLOCK_ERROR=5; continue; } }; print after", "", "", 1),
		(
			"for i in 1 2; do print $i; { :; } always { TRY_BLOCK_ERROR=5; }; done; print after:$?",
			"1\n",
			"",
			1,
		),
		(
			"f(){ for i in 1 2; do { :; } always { TRY_BLOCK_ERROR=5; continue; }; done; print inf; \
			 }; f; print after:$?",
			"",
			"",
			1,
		),
		(
			"f(){ return 1/0; }; { for i in 1; do f; done; } always { print A:$?/$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1/1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ return 1/0; }; { f; } always { print A:$?/$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; \
			 print after:$?",
			"A:0/1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ return 1/0; }; { i=0; while (( i++ < 1 )); do f; done; } always { print \
			 A:$?/$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1/1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ return 1/0; }; { repeat 1 f; } always { print A:$?/$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1/1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ return 1/0; }; { for ((i=0;i<1;i++)); do f; done; } always { print \
			 A:$?/$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1/1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ return 1/0; }; { if true; then f; fi; } always { print A:$?/$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:0/1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ return 1/0; }; { case x in x) f;; esac; } always { print A:$?/$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:0/1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ return 1/0; }; { i=0; until (( i++ >= 1 )); do f; done; } always { print \
			 A:$?/$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1/1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ for i in 1; do return 1/0; done; }; f; print after:$?",
			"",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ return 1/0; }; { while f; do :; done; } always { print A:$?; TRY_BLOCK_ERROR=0; }",
			"A:1\n",
			"f: division by zero\n",
			1,
		),
		(
			"for i in 1 2; do for j in a b; do { :; } always { TRY_BLOCK_ERROR=1; break; }; done; \
			 print no; done; print after:$?",
			"",
			"",
			1,
		),
		(
			"for i in 1; do { :; } always { TRY_BLOCK_ERROR=1; break 2; }; done; print after:$?",
			"",
			"",
			0,
		),
		(
			"{ for i in 1; do { (exit 5); } always { TRY_BLOCK_ERROR=1; }; done; } always { print \
			 A:$?; TRY_BLOCK_ERROR=0; }",
			"A:1\n",
			"",
			1,
		),
		(
			"f(){ return 1/0; }; eval 'for i in 1; do f; done'; print ev:$?",
			"ev:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ for i in 1; do { :; } always { TRY_BLOCK_ERROR=1; }; done; }; for j in 1; do f; \
			 done; print after:$?",
			"",
			"",
			1,
		),
		(
			"TRAPZERR(){ return 3; }; f(){ false; print no; }; for i in 1; do f; print inl; done; \
			 print after:$?",
			"",
			"",
			1,
		),
		(
			"TRAPZERR(){ return 3; }; f(){ for i in 1; do false; done; }; { for j in 1 2; do f; \
			 print inl; done; } always { print A:$?; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1\n",
			"",
			3,
		),
		(
			"TRAPZERR(){ return 3; }; f(){ false; }; { for j in 1; do f; done; } always { print \
			 A:$?; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1\n",
			"",
			3,
		),
		(
			"TRAPZERR(){ return 3; }; f(){ for i in 1; do false; print no; done; print inf; }; f; \
			 print after:$?",
			"",
			"",
			3,
		),
		(
			"TRAPZERR(){ return 3; }; f(){ for i in 1; do false; done; }; { f; } always { print \
			 A:$?; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:3\n",
			"",
			3,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `exit` in a function (`bin_break`) returns 0: the always-lists and
/// `EXIT` traps that run while the functions return see `$?` 0, and the
/// shell leaves with the status the `exit` gave, also under `errexit`
/// (`realexit` uses `exit_val`). A `.` file does not end the return
/// (`bin_dot` keeps `retflag` while the exit is pending). A call an
/// always-list makes meanwhile makes its caller return in turn when it
/// was as deep as the `exit` (`doshfunc`: `exit_level`, which only
/// `bin_break` sets).
#[test]
fn a_pending_exit_leaves_status_zero_until_the_shell_exits() {
	for (src, out, err, st) in [
		(
			"trap 'print X:$?' EXIT; g(){ exit 7; }; f(){ trap 'print F:$?' EXIT; { g; } always { \
			 print A:$?; }; }; { f; } always { print outer; }",
			"A:0\nF:0\nX:7\n",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print X:$?' EXIT; f(){ trap 'print F:$?' EXIT; { exit 7; } always \
			 { true; }; }; f",
			"F:0\nX:7\n",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print X:$?' EXIT; f(){ trap 'print F:$?' EXIT; { exit 7; } always \
			 { false; }; }; f",
			"F:1\n",
			"",
			7,
		),
		("g(){ exit 7; }; f(){ g; print after_g:$?; }; f; print top:$?", "", "", 7),
		("f(){ { exit 3; } always { print A:$?; }; }; f; print no", "A:0\n", "", 3),
		("trap 'print X:$?' EXIT; f(){ exit 3; }; f", "X:3\n", "", 3),
		("TRAPEXIT(){ print X:$?; }; f(){ exit 3; }; f", "X:3\n", "", 3),
		("zshexit(){ print H:$?; }; f(){ exit 3; }; f", "H:3\n", "", 3),
		("f(){ trap 'print F:$?' EXIT; exit 3; }; f; print no", "F:0\n", "", 3),
		("f(){ { exit 3; } always { print A:$?; return 9; }; }; f; print no", "A:0\n", "", 3),
		("setopt errexit; f(){ { exit 7; } always { print A:$?; false; }; }; f", "A:0\n", "", 7),
		(
			"setopt errexit; zshexit(){ print H:$?; }; f(){ { exit 7; } always { false; }; }; f",
			"",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print X:$?' EXIT; f(){ { exit 7; } always { false; }; }; f",
			"",
			"",
			7,
		),
		("g(){ exit 7; }; f(){ { g; } always { print A:$?; }; }; f", "A:0\n", "", 7),
		("setopt errexit; f(){ { exit 7; } always { false; }; }; ( f ); print st:$?", "", "", 7),
		(
			"print -l 'print dot' 'return 0' > /tmp/pz/pr.zsh; trap 'print X:$?' EXIT; g(){ exit 7; \
			 }; f(){ { g; } always { . /tmp/pz/pr.zsh; print after_dot; }; }; f",
			"dot\nX:7\n",
			"",
			7,
		),
		(
			"print -l 'print dot' 'return 0' > /tmp/pz/pr.zsh; f(){ { :; } always { . \
			 /tmp/pz/pr.zsh; print after_dot; }; }; f",
			"dot\nafter_dot\n",
			"",
			0,
		),
		(
			"print -l 'print dot' 'return 0' > /tmp/pz/pr.zsh; g(){ exit 7; }; f(){ { g; } always { \
			 . /tmp/pz/pr.zsh; print after_dot; }; print after_f; }; f; print no",
			"dot\n",
			"",
			7,
		),
		(
			"print -l 'print dot' 'return 0' > /tmp/pz/pr.zsh; g(){ exit 7; }; h(){ . \
			 /tmp/pz/pr.zsh; print after_h_dot; }; f(){ { g; } always { h; print after_h; }; }; f",
			"dot\n",
			"",
			7,
		),
		(
			"print -l false 'print no_dot' > /tmp/pz/df.zsh; setopt errreturn; g(){ exit 7; }; f(){ \
			 { g; } always { . /tmp/pz/df.zsh; print after_dot; }; }; f",
			"",
			"",
			7,
		),
		(
			"print -l '{ exit 1/0; } always { print DA:$?/$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; \
			 return 5; }; print after_dot' > /tmp/pz/dce.zsh; trap 'print X:$?' EXIT; f(){ trap \
			 'print F:$?' EXIT; { . /tmp/pz/dce.zsh; } always { print FA:$?/$TRY_BLOCK_ERROR; }; }; f",
			"DA:0/1\nFA:1/0\nF:1\nX:0\n",
			"/tmp/pz/dce.zsh:1: division by zero\n",
			0,
		),
		(
			"print -l '{ exit 7; } always { print DA:$?; return 5; }; print after_dot' > \
			 /tmp/pz/de.zsh; trap 'print X:$?' EXIT; f(){ { . /tmp/pz/de.zsh; } always { print \
			 FA:$?; }; print after_f; }; f; print no",
			"DA:0\nFA:0\nX:7\n",
			"",
			7,
		),
		(
			"print -l '{ exit 7; } always { print DA:$?; return 5; }; print after_dot' > \
			 /tmp/pz/de.zsh; trap 'print X:$?' EXIT; . /tmp/pz/de.zsh; print no",
			"X:7\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { g; } always { k; print after_k; }; }; f",
			"k\n",
			"",
			7,
		),
		(
			"k(){ print k; }; f(){ { exit 7; } always { k; print after_k; }; }; f",
			"k\nafter_k\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { { g; } always { exit 7; }; } always { k; print \
			 after_k; }; }; f",
			"k\nafter_k\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { g; } always { ( k; print sub ); print after_k; \
			 }; }; f",
			"k\nafter_k\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { g; } always { eval k; print after_k; }; }; f",
			"k\n",
			"",
			7,
		),
		(
			"h(){ exit 7; }; g(){ h; }; k(){ print k; }; f(){ { g; } always { k; print after_k; }; \
			 }; f",
			"k\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { g; } always { k; print after_k; }; }; { f; } \
			 always { k; print top_after; }",
			"k\n",
			"",
			7,
		),
		(
			"f(){ trap '{ exit 7; } always { print TA:$?; }; print no' USR1; kill -USR1 $$; print \
			 after; }; f; print top",
			"TA:0\n",
			"",
			7,
		),
		("f() { { exit 7; } always { echo A:$?; }; }; f", "A:0\n", "", 7),
		(
			"trap '{ echo T; exit 7; } always { echo A:$?; }' USR1; f() { kill -USR1 $$; echo f; }; f",
			"T\nA:0\n",
			"",
			7,
		),
		(
			"f() { trap 'echo X' EXIT; { exit 7; } always { TRY_BLOCK_ERROR=1; echo \
			 A:$TRY_BLOCK_ERROR; }; }; f",
			"A:1\n",
			"",
			7,
		),
		(
			"f() { { return 5; } always { TRY_BLOCK_ERROR=1; echo A:$TRY_BLOCK_ERROR; }; echo no; }; \
			 f; echo after:$?",
			"A:1\n",
			"",
			5,
		),
		(
			"f() { { exit 7; } always { TRY_BLOCK_ERROR=1; echo A:$TRY_BLOCK_ERROR; }; echo no; }; \
			 f; echo after:$?",
			"A:1\n",
			"",
			7,
		),
		(
			"f() { { return 5; } always { TRY_BLOCK_ERROR=1; }; echo no; }; { f; } always { echo \
			 B:$TRY_BLOCK_ERROR; }; echo after:$?",
			"B:1\n",
			"",
			5,
		),
		(
			"f() { { print $((1/0)); } always { TRY_BLOCK_ERROR=0; echo A:$TRY_BLOCK_ERROR; }; echo \
			 f2; }; f; echo after:$?",
			"A:0\nf2\nafter:0\n",
			"f: division by zero\n",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// A subshell of a function keeps `locallevel` (zsh `entersubsh`):
/// `return` there ends its commands after the always-lists in the way,
/// and the subshell exits with the status. At the top level `return`
/// leaves at once.
#[test]
fn a_return_in_a_subshell_of_a_function_runs_the_always_lists() {
	for (src, out, err, st) in [
		("f(){ ({ return 6; } always { print A; }); print sub:$?; }; f", "A\nsub:6\n", "", 0),
		("({ return 6; } always { print A; }); print sub:$?", "sub:6\n", "", 0),
		("f(){ ( return 6; print no ); print sub:$?; }; f", "sub:6\n", "", 0),
		(
			"f(){ print x$( { return 6; } always { print A; } ); print st:$?; }; f",
			"xA\nst:0\n",
			"",
			0,
		),
		("f(){ { ( return 6 ); print in:$?; } always { print A; }; }; f", "in:6\nA\n", "", 0),
		(
			"f(){ ( g(){ :; }; g; { return 6; } always { print A; }; print no ); print sub:$?; }; f",
			"A\nsub:6\n",
			"",
			0,
		),
		("f(){ ( print sub; return 6; print no ); print st:$?; }; f", "sub\nst:6\n", "", 0),
		("f(){ ( trap 'print SX:$?' EXIT; return 6 ); print st:$?; }; f", "SX:6\nst:6\n", "", 0),
		("f(){ ( exit 6; print no ); print st:$?; }; f", "st:6\n", "", 0),
		("f(){ ( { exit 6; } always { print A:$?; }; print no ); print st:$?; }; f", "st:6\n", "", 0),
		(
			"f(){ print x$( { return 6; } always { print A; }; print no ); print st:$?; }; f",
			"xA\nst:0\n",
			"",
			0,
		),
		(
			"f(){ ( g(){ exit 6; }; { g; } always { print A:$?; }; print no ); print st:$?; }; f",
			"st:6\n",
			"",
			0,
		),
		("f(){ ( return 1/0; print no ); print st:$?; }; f", "st:0\n", "f: division by zero\n", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `zexit` while the shell exits (`shell_exiting == -1`): an `exit`,
/// or a `return` no function or `.` file takes, sets the status the shell
/// leaves with and ends the innermost function, `.` file or trap action
/// after the always-lists in the way, which see `$?` 0; the hooks start
/// with the `$?` the shell had.
#[test]
fn exit_or_return_while_the_shell_exits_ends_the_trap_action() {
	for (src, out, err, st) in [
		(
			"trap '{ print X:$?; return 6; } always { print XA; }' EXIT; { return 4; } always { \
			 print A; }",
			"X:4\nXA\n",
			"",
			6,
		),
		("TRAPEXIT(){ print X:$?; return 6; }; { return 4; } always { print A; }", "X:4\n", "", 4),
		("trap 'print X:$?; return 6; print no' EXIT; return 4", "X:4\n", "", 6),
		("zshexit(){ print H:$?; return 6; }; return 4", "H:4\n", "", 4),
		("trap 'print X:$?; return 6; print no' EXIT; exit 4", "X:4\n", "", 6),
		(
			"zshexit(){ { print H:$?; return 6; } always { print HA; }; }; { return 4; } always { \
			 print A; }",
			"H:4\nHA\n",
			"",
			4,
		),
		(
			"trap '{ print X:$?; exit 6; } always { print XA:$?; }; print no' EXIT; exit 4",
			"X:4\nXA:0\n",
			"",
			6,
		),
		(
			"trap '{ print X:$?; exit 6; } always { print XA:$?; }' EXIT; f(){ exit 4; }; f",
			"X:4\nXA:0\n",
			"",
			6,
		),
		(
			"zshexit(){ { print H:$?; exit 6; } always { print HA:$?; }; print no; }; exit 4",
			"H:4\nHA:0\n",
			"",
			6,
		),
		("trap 'f(){ return 6; }; f; print X:$?' EXIT; exit 4", "X:6\n", "", 4),
		(
			"trap 'print X:$?; return 6' EXIT; f(){ return 4; }; f; print after:$?",
			"after:4\nX:0\n",
			"",
			6,
		),
		("trap 'print X:$?; return 6' EXIT; print hi", "hi\nX:0\n", "", 6),
		("trap 'print X:$?; exit 6' EXIT; print hi", "hi\nX:0\n", "", 6),
		("( trap 'print X:$?; return 6' EXIT; print sub ); print st:$?", "sub\nX:0\nst:6\n", "", 0),
		("trap 'print X:$?; exit 6; print no' EXIT; exit 4", "X:4\n", "", 6),
		("trap '{ print X:$?; return; } always { print XA:$?; }' EXIT; exit 4", "X:4\nXA:0\n", "", 0),
		("zshexit(){ print H:$?; }; trap 'print X:$?; return 6' EXIT; exit 4", "X:4\nH:4\n", "", 6),
		(
			"zshexit(){ print H:$?; }; trap '{ return 6; } always { print XA; }; print no' EXIT; \
			 exit 4",
			"XA\nH:4\n",
			"",
			6,
		),
		(
			"trap 'for i in 1 2; do print X$i; { return 6; } always { print XA; }; done; print no' \
			 EXIT; exit 4",
			"X1\nXA\n",
			"",
			6,
		),
		("trap 'f(){ exit 6; print no; }; f; print X2:$?' EXIT; exit 4", "X2:0\n", "", 6),
		("zshexit(){ print H:$?; }; trap 'exit 6' EXIT; exit 4", "H:4\n", "", 6),
		("setopt errexit; trap 'false; print no' EXIT; exit 3", "", "", 3),
		("TRAPEXIT(){ { exit 6; } always { print XA:$?; }; print no; }; exit 4", "XA:0\n", "", 6),
		(
			"print -l 'print in_dot' 'return 3' > /tmp/pz/dr3.zsh; trap 'print X:$?; . \
			 /tmp/pz/dr3.zsh; print after_dot:$?' EXIT; exit 4",
			"X:4\nin_dot\nafter_dot:3\n",
			"",
			4,
		),
		(
			"(trap '{ exit 6; } always { print XA:$?; }' EXIT; exit 4); print st:$?",
			"XA:0\nst:6\n",
			"",
			0,
		),
		(
			"trap 'echo X:$?; break; echo tail' EXIT; f() { for i in 1; do exit 7; done; }; f",
			"X:7\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			7,
		),
		(
			"trap 'echo X:$?; break; echo tail' EXIT; f() { exit 7; }; f",
			"X:7\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			7,
		),
		(
			"trap 'echo X:$?; break; echo tail' EXIT; exit 7",
			"X:7\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			7,
		),
		(
			"trap 'echo X:$?; print $((1/0)); echo tail' EXIT; f() { exit 7; }; f",
			"X:7\n",
			"zsh:1: division by zero\n",
			7,
		),
		(
			"trap 'echo X:$?; print $((1/0)); echo tail' EXIT; exit 7",
			"X:7\n",
			"zsh:1: division by zero\n",
			7,
		),
		(
			"trap 'echo X:$?; print $((1/0)); echo tail' EXIT; false",
			"X:1\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"zshexit(){ echo H:$?; }; trap 'echo X:$?; print $((1/0))' EXIT; f() { exit 7; }; f",
			"X:7\nH:1\n",
			"zsh:1: division by zero\n",
			7,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` runs the ZERR trap after an explicit `return N` (N not
/// 0) that an always-list delays, inside the function, before the
/// always-list (under `errexit` the shell then exits at once); with none,
/// the caller's check of the call runs it. Not where the call is a
/// condition.
#[test]
fn the_zerr_trap_runs_after_an_explicit_return() {
	for (src, out, err, st) in [
		(
			"trap 'print Z:$?' ZERR; f(){ { true; } always { return 3; }; }; f; print after:$?",
			"Z:3\nafter:0\n",
			"",
			0,
		),
		("trap 'print Z:$?' ZERR; f(){ return 3; }; f; print after:$?", "Z:3\nafter:3\n", "", 0),
		(
			"trap 'print Z:$?' ZERR; f(){ { true; } always { return 3; }; print no; }; f; print \
			 after:$?",
			"Z:3\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { true; } always { return 3; }; }; g(){ f; print g:$?; }; \
			 g; print after:$?",
			"Z:3\ng:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 3; } always { print A; }; }; f; print after:$?",
			"Z:3\nA\nZ:3\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 3; } always { print A; }; }; g(){ f; print g:$?; \
			 }; g; print after:$?",
			"Z:3\nA\nZ:3\ng:3\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { false; } always { return 3; }; }; f; print after:$?",
			"Z:1\nZ:3\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 3; } always { ! true; }; }; f; print after:$?",
			"Z:3\nZ:3\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 3; } always { print A; }; }; f || print alt; \
			 print after:$?",
			"A\nalt\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print Z:$?' ZERR; f(){ { return 3; } always { print A; }; }; f; \
			 print no",
			"Z:3\n",
			"",
			3,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { ! true; } always { :; }; }; f; print after:$?",
			"Z:1\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 3; } always { false; }; }; f; print after:$?",
			"Z:3\nZ:1\nafter:3\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `entersubsh` keeps `exit_pending`, `exit_level` and `shell_exiting`
/// and sets `exit_val` to 0: a subshell, command substitution or pipeline
/// stage forked while an `exit` is pending or the shell exits leaves with
/// 0 unless it runs `exit` itself (`_realexit`), and one whose call returns
/// as deep as the pending `exit` ran leaves at once. While the shell
/// exits, `exit` and `return` there end its commands after the
/// always-lists in the way, and it runs no `zshexit` hook. Only `zexit`
/// makes the shell exit: an `EXIT` trap that runs because a `-c` string
/// or a subshell ran out of commands runs with `shell_exiting` 0.
#[test]
fn a_fork_keeps_a_pending_exit_and_the_exiting_state() {
	for (src, out, err, st) in [
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { g; } always { ( k; print sub ); print \
			 after_k:$?; }; }; f",
			"k\nafter_k:0\n",
			"",
			7,
		),
		(
			"f(){ { exit 7; } always { ( print sub; false ); print st:$?; }; }; f; print top",
			"sub\nst:0\n",
			"",
			7,
		),
		("f(){ { exit 7; } always { ( true ); print st:$?; }; }; f", "st:0\n", "", 7),
		("f(){ { exit 7; } always { print x$(false)y:$?; }; }; f", "xy:0\n", "", 7),
		("f(){ { exit 7; } always { true | false; print ps:$pipestatus; }; }; f", "ps:0 1\n", "", 7),
		(
			"g(){ exit 7; }; f(){ { g; } always { ( k(){ print k; }; k; print sub ); print st:$?; }; \
			 }; f",
			"k\nst:0\n",
			"",
			7,
		),
		(
			"k(){ print k; }; f(){ { exit 7; } always { ( k; print sub ); print st:$?; }; }; f",
			"k\nsub\nst:0\n",
			"",
			7,
		),
		("f(){ { exit 7; } always { ( exit 3 ); print st:$?; }; }; f", "st:3\n", "", 7),
		(
			"f(){ { exit 7; } always { { print a; } | cat; print ps:$pipestatus; }; }; f",
			"a\nps:0 0\n",
			"",
			7,
		),
		("f(){ { exit 7; } always { ( : ) & wait $!; print w:$?; }; }; f", "w:0\n", "", 7),
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { g; } always { x=$(k; print sub); print x=$x \
			 st:$?; }; }; f",
			"x=k st:0\n",
			"",
			7,
		),
		("f(){ { exit 7; } always { x=$(true); print st:$?; }; }; f", "st:0\n", "", 7),
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { g; } always { ( k; print sub ) | cat; print \
			 ps:$pipestatus; }; }; f",
			"k\nps:0 0\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { g; } always { ( { k; } always { print A; }; \
			 print sub ); print st:$?; }; }; f",
			"k\nst:0\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; k(){ print k; }; f(){ { g; } always { ( k; print sub ); print st:$?; }; \
			 }; ( f; print no ); print top:$?",
			"k\nst:0\ntop:7\n",
			"",
			0,
		),
		(
			"g(){ exit 7; }; k(){ exit 5; }; f(){ { g; } always { ( k; print sub ); print st:$?; }; \
			 }; f",
			"st:5\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; f(){ { g; } always { ( trap 'print T' EXIT; true ); print st:$?; }; }; f",
			"T\nst:0\n",
			"",
			7,
		),
		("f(){ { exit 7; } always { ( return 4 ); print st:$?; }; }; f", "st:0\n", "", 7),
		(
			"k(){ print k; }; f(){ { exit 7; } always { ( h(){ k; print h; }; h; print sub ); print \
			 st:$?; }; }; f",
			"k\nh\nsub\nst:0\n",
			"",
			7,
		),
		(
			"f(){ ( print s; false ); print st:$?; ( true ); print st:$?; }; f",
			"s\nst:1\nst:0\n",
			"",
			0,
		),
		(
			"f() { { g; } always { ( h; echo sub-after ); echo fa:$?; }; }; g() { exit 7; }; h() { \
			 echo H; }; f; echo top",
			"H\nfa:0\n",
			"",
			7,
		),
		(
			"f() { { g; } always { echo \"[$( h; echo sub-after )]\"; echo fa:$?; }; }; g() { exit \
			 7; }; h() { echo H; }; f",
			"[H]\nfa:0\n",
			"",
			7,
		),
		(
			"f() { trap '( h; echo sub-after ); echo x:$?' EXIT; g; }; g() { exit 7; }; h() { echo \
			 H; }; f",
			"H\nx:0\n",
			"",
			7,
		),
		("f() { { g; } always { ( exit 3 ); echo fa:$?; }; }; g() { exit 7; }; f", "fa:3\n", "", 7),
		(
			"f() { { g; } always { ( k() { h; echo k-after; }; k; echo sub-after ); echo fa:$?; }; \
			 }; g() { exit 7; }; h() { echo H; }; f",
			"H\nk-after\nfa:0\n",
			"",
			7,
		),
		("trap '( false ); print st:$?' EXIT; exit 4", "st:0\n", "", 4),
		("trap '( print in; exit 3; print no ); print st:$?' EXIT; exit 4", "in\nst:3\n", "", 4),
		("trap 'x=$(false); print st:$?' EXIT; exit 4", "st:0\n", "", 4),
		("zshexit(){ ( false ); print st:$?; }; exit 4", "st:0\n", "", 4),
		("trap '( print a; false; print b ); print st:$?' EXIT; exit 4", "a\nb\nst:0\n", "", 4),
		("TRAPEXIT(){ ( false ); print st:$?; }; exit 4", "st:0\n", "", 4),
		("trap '( f(){ exit 3; }; f; print no ); print st:$?' EXIT; exit 4", "no\nst:3\n", "", 4),
		("trap '( setopt errexit; false; print no ); print st:$?' EXIT; exit 4", "st:0\n", "", 4),
		("trap 'false | true; print ps:$pipestatus' EXIT; exit 4", "ps:0 0\n", "", 4),
		("trap '( false ); print st:$?' EXIT; false", "st:1\n", "", 1),
		("f(){ trap '( false ); print st:$?' EXIT; }; f; print top", "st:1\ntop\n", "", 0),
		("zshexit(){ ( exit 3 ); print st:$?; }; print x", "x\nst:3\n", "", 0),
		(
			"trap '( { exit 3; } always { print A:$?; }; print no ); print st:$?' EXIT; exit 4",
			"A:0\nst:3\n",
			"",
			4,
		),
		("trap '( exit 3 ) ; print st:$?; exit 5' EXIT; exit 4", "st:3\n", "", 5),
		("trap '( return 4; print no ); print st:$?' EXIT; exit 4", "st:4\n", "", 4),
		(
			"trap '( { return 4; } always { print A:$?; }; print no ); print st:$?' EXIT; exit 4",
			"A:0\nst:4\n",
			"",
			4,
		),
		(
			"zshexit(){ ( { exit 3; } always { print A:$?; }; print no ); print st:$?; }; print x",
			"x\nA:0\nst:3\n",
			"",
			0,
		),
		(
			"trap '( print a | cat; print ps:$pipestatus ); print st:$?' EXIT; exit 4",
			"a\nps:0 0\nst:0\n",
			"",
			4,
		),
		(
			"f(){ { exit 7; } always { ( trap 'print T:$?' EXIT; false ); print st:$?; }; }; f",
			"T:1\nst:0\n",
			"",
			7,
		),
		(
			"f(){ { exit 7; } always { ( setopt errexit; false; print no ); print st:$?; }; }; f",
			"st:0\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; f(){ { g; } always { ( h(){ exit 3; }; h; print no ); print st:$?; }; \
			 }; f",
			"st:3\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; f(){ { g; } always { ( { k; } always { print A:$?; }; print no ); print \
			 st:$?; }; }; k(){ :; }; f",
			"st:0\n",
			"",
			7,
		),
		(
			"f(){ { exit 7; } always { ( (false); print in:$? ); print st:$?; }; }; f",
			"in:0\nst:0\n",
			"",
			7,
		),
		("( trap '( false ); print st:$?' EXIT; false ); print out:$?", "st:1\nout:1\n", "", 0),
		("( trap '( false ); print st:$?' EXIT; exit 3 ); print out:$?", "st:0\nout:3\n", "", 0),
		("( trap '( false ); print st:$?' EXIT; false; exit ); print out:$?", "st:0\nout:1\n", "", 0),
		(
			"x=$( trap '( false ); print st:$?' EXIT; false ); print \"$x\" out:$?",
			"st:1 out:1\n",
			"",
			0,
		),
		(
			"print a | { trap '( false ); print st:$? >&2' EXIT; false; }; print out:$?",
			"out:1\n",
			"st:1\n",
			0,
		),
	] {
		let (o, e, s) = zsh_bounded(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` checks a try command's status after its always-list
/// also while a `return`, `break`, `continue` or `exit` is pending: for a
/// non-zero status the ZERR trap runs first, unless the always-list's last
/// command ran it, was a compound command or a `!` pipeline, or the try
/// command is a condition. An operand of `&&` or `||` other than the last
/// is not checked while nothing is pending; with a flow pending it is
/// checked in the list's own context.
#[test]
fn the_try_command_runs_the_zerr_trap_before_a_pending_flow() {
	for (src, out, err, st) in [
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; { { return 3; } always { print A; }; } \
			 always { print B; }; }; f; print after:$?",
			"Z:3\nA\nZ:3\nB\nZ:3\nafter:3\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; { false; } always { return 0; }; }; f; \
			 print after:$?",
			"Z:1\nZ:1\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; for i in 1; do { false; } always { break; }; done; print \
			 after:$?",
			"Z:1\nZ:1\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; for i in 1 2; do { false; } always { continue; }; print no; \
			 done; print after:$?",
			"Z:1\nZ:1\nZ:1\nZ:1\nafter:1\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; { return 3; } always { false; }; print \
			 no; }; f; print after:$?",
			"Z:3\nZ:1\nafter:3\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; { return 3; } always { true; }; }; f; \
			 print after:$?",
			"Z:3\nZ:3\nafter:3\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; { return 3; } always { true; } || print \
			 alt; print no; }; f; print after:$?",
			"Z:3\nafter:3\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; if { return 3; } always { true; }; then \
			 print y; fi; }; f; print after:$?",
			"after:3\n",
			"",
			0,
		),
		(
			"setopt errexit; f(){ { ! true; } always { return 0; }; print no; }; f; print after:$?",
			"",
			"",
			1,
		),
		(
			"f(){ setopt errreturn; { ! true; } always { return 0; }; print no; }; f; print after:$?",
			"",
			"",
			1,
		),
		(
			"f(){ setopt localtraps; TRAPZERR(){ print Z:$?; }; { false; } always { return 0; }; }; \
			 f; print after:$?",
			"Z:1\nZ:1\nafter:1\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; { false; } always { exit 7; }; }; f; \
			 print after:$?",
			"Z:1\nZ:1\n",
			"",
			7,
		),
		(
			"g(){ exit 7; }; f(){ setopt localtraps; trap 'print Z:$?' ZERR; { false; } always { g; \
			 }; print no; }; f; print after:$?",
			"Z:1\nZ:1\n",
			"",
			7,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?:$LINENO' ZERR; {\n false\n} always {\n return \
			 0\n}\n}; f; print after:$?",
			"Z:1:1\nZ:1:0\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; for i in 1; do { ! true; } always { break; }; done; print \
			 after:$?",
			"Z:1\nafter:1\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; { { false; } always { return 0; }; } \
			 always { print B; }; }; f; print after:$?",
			"Z:1\nZ:1\nB\nZ:1\nafter:1\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; while true; do { false; } always { \
			 return 0; }; done; }; f; print after:$?",
			"Z:1\nZ:1\nafter:1\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; { false; } always { return 0; }; }; f \
			 && print ok; print after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print Z:$?' ZERR; for i in 1; do { ! true; } always { break; }; \
			 done; print after:$?",
			"Z:1\n",
			"",
			1,
		),
		("f(){ { ! true; } always { return 0; }; }; f; print after:$?", "after:1\n", "", 0),
		("setopt errexit; { ! true; }; print no", "no\n", "", 0),
		("setopt errexit; { ! true; } always { :; }; print no", "", "", 1),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 3; } always { print A; } || print alt; print no; \
			 }; f; print after:$?",
			"A\nZ:3\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; { false; } always { true; } || print alt; print after:$?",
			"alt\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 3; } || print alt; print no; }; f; print after:$?",
			"Z:3\nafter:3\n",
			"",
			0,
		),
		("f(){ trap 'print Z:$LINENO' ZERR; {\n ! true\n} always {\n :\n}\n}; f", "Z:0\n", "", 1),
		("trap 'print Z:$LINENO' ZERR\n{\n ! true\n} always {\n :\n}", "Z:2\n", "", 1),
		(
			"trap 'print Z:$?' ZERR; f(){ return 3 || print alt; print no; }; f; print after:$?",
			"Z:3\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 3; } always { print A; } && print and; print no; \
			 }; f; print after:$?",
			"A\nZ:3\nafter:3\n",
			"",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print Z:$?' ZERR; { return 3; } always { true; } || print \
			 alt; print no; }; f; print after:$?",
			"Z:3\nafter:3\n",
			"",
			0,
		),
		("setopt errexit; { ! true; } always { :; }; print no", "", "", 1),
		("setopt errexit; { ! true; } always { ! true; }; print no:$?", "no:1\n", "", 0),
		("setopt errexit; { ! true; } always { true || false; }; print no:$?", "", "", 1),
		("setopt errexit; { ! true; } always { false || true; }; print no:$?", "", "", 1),
		("setopt errexit; { ! true; } always { { ! true; }; }; print no:$?", "no:1\n", "", 0),
		(
			"setopt errexit; { ! true; } always { if false; then :; fi; }; print no:$?",
			"no:1\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print X:$?' EXIT; f(){ { ! true; } always { :; }; print no; }; f; \
			 print after",
			"",
			"",
			1,
		),
		(
			"f(){ setopt errreturn; { ! true; } always { :; }; print no; }; f; print after:$?",
			"",
			"",
			1,
		),
		(
			"setopt errexit; for i in 1 2; do { ! true; } always { continue; }; done; print no",
			"",
			"",
			1,
		),
		(
			"setopt errexit; f(){ { ! true; } always { :; } || print alt; print f:$?; }; f; print \
			 after:$?",
			"alt\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errexit; if { ! true; } always { :; }; then print y; else print n; fi; print \
			 after",
			"n\nafter\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print Z:$?' ZERR; { ! true; } always { :; }; print no",
			"Z:1\n",
			"",
			1,
		),
		("setopt errexit; { ! true; } always { : | false | true; }; print no:$?", "", "", 1),
		(
			"setopt errexit; f(){ { ! true; } always { return 0; }; print no; }; f; print after:$?",
			"",
			"",
			1,
		),
		(
			"trap 'print Z:$?' ZERR; { ! true; } always { ! true; }; print after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; { ! true; } always { true && ! true; }; print after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; { ! true; } always { false && true; }; print after:$?",
			"Z:1\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; { ! true; } always { { ! true; }; }; print after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; { ! true; } always { if true; then ! true; fi; }; print after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; { ! true; } always { ! false || :; }; print after:$?",
			"Z:1\nafter:1\n",
			"",
			0,
		),
		("setopt errexit; { ! true; } always { ! false || :; }; print no", "", "", 1),
		(
			"setopt errexit; f(){ { ! true; } always { :; }; print no; }; if f; then print y; else \
			 print n:$?; fi",
			"no\ny\n",
			"",
			0,
		),
		(
			"f(){ setopt localoptions errreturn; { ! true; } always { :; }; print no; }; if f; then \
			 print y; else print n:$?; fi",
			"n:1\n",
			"",
			0,
		),
		(
			"setopt errexit; { ! true; } always { for i in 1; do :; done; }; print no:$?",
			"no:1\n",
			"",
			0,
		),
		(
			"setopt errexit; { ! true; } always { case x in x) :;; esac; }; print no:$?",
			"no:1\n",
			"",
			0,
		),
		("setopt errexit; { ! true; } always { : && { :; }; }; print no:$?", "no:1\n", "", 0),
		("setopt errexit; { ! true; } always { { :; } || :; }; print no:$?", "no:1\n", "", 0),
		("setopt errexit; { ! true; } always { (:); }; print no:$?", "", "", 1),
		("setopt errexit; { ! true; } always { [[ x = x ]]; }; print no", "", "", 1),
		(
			"setopt errexit; { ! true; } always { { ! true; } always { ! true; }; }; print no:$?",
			"no:1\n",
			"",
			0,
		),
		("setopt errexit; { ! true; } always { { :; } always { :; }; }; print no:$?", "", "", 1),
		(
			"setopt errexit; trap 'print X:$?' EXIT; { ! true; } always { :; }; print no",
			"X:1\n",
			"",
			1,
		),
		("setopt errexit; zshexit(){ print H; }; { ! true; } always { :; }; print no", "", "", 1),
		(
			"trap 'print Z:$LINENO' ZERR\nprint a\n{\n ! true\n} always {\n :\n}\nprint b",
			"a\nZ:3\nb\n",
			"",
			0,
		),
		(
			"f(){\n trap 'print Z:$LINENO' ZERR\n {\n  return 3\n } always {\n  :\n }\n}\nf",
			"Z:3\nZ:2\n",
			"",
			3,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { ! true; } always { print A; }; print f; }; f; print \
			 after:$?",
			"A\nZ:1\nf\nafter:0\n",
			"",
			0,
		),
		("setopt errexit; while true; do { ! true; } always { break; }; done; print no", "", "", 1),
		(
			"setopt errexit; f(){ { ! true; } always { :; }; print no; }; f || print alt:$?; print \
			 after",
			"no\nafter\n",
			"",
			0,
		),
		("setopt errexit; { ! true; } always { repeat 1 :; }; print no:$?", "no:1\n", "", 0),
		(
			"setopt errexit; { ! true; } always { for ((i=0;i<1;i++)) :; }; print no:$?",
			"no:1\n",
			"",
			0,
		),
		("setopt errexit; { ! true; } always { select x in; do :; done; }; print no:$?", "", "", 1),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ { return 7; print no; } always { print A; }; print \
			 no2; }; f; print after:$?",
			"Z:f\nA\nZ:f\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ { false; } always { print A; }; print f2; }; f; \
			 print after:$?",
			"Z:f\nA\nZ:f\nf2\nafter:0\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh leaves through `realexit` for `errexit` and `ERR_RETURN` at the
/// top level: the `EXIT` trap in effect runs, the `zshexit` hooks do not.
/// `exit` (also in a ZERR trap), `return` and an error still run them.
/// `errexit` in a hook leaves at once with the status the shell leaves
/// with (`exit_val`): no later hook runs.
#[test]
fn under_errexit_no_zshexit_hook_runs() {
	for (src, out, err, st) in [
		("setopt errexit; zshexit(){ print H:$?; }; false; print no", "", "", 1),
		("setopt errexit; zshexit(){ print H:$?; }; f(){ false; }; f; print no", "", "", 1),
		("zshexit(){ print H:$?; }; return 3; print no", "H:3\n", "", 3),
		("zshexit(){ print H:$?; }; g(){ bye 4; }; { g; } always { print A; }", "H:4\n", "", 4),
		(
			"setopt errexit; trap 'print EXIT:$?' EXIT; zshexit(){ print H:$?; }; false",
			"EXIT:1\n",
			"",
			1,
		),
		(
			"print -l 'print $((1/0))' 'print inbad' > /tmp/pz/bad.zsh; setopt errexit; zshexit(){ \
			 print H:$?; }; . /tmp/pz/bad.zsh; print after",
			"",
			"/tmp/pz/bad.zsh:1: division by zero\n",
			1,
		),
		("setopt errexit; trap 'print Z' ZERR; zshexit(){ print H:$?; }; false", "Z\n", "", 1),
		("setopt errexit; trap 'exit 5' ZERR; zshexit(){ print H:$?; }; false", "H:5\n", "", 5),
		("setopt errexit; zshexit(){ print H:$?; }; ( false ); print no:$?", "", "", 1),
		("zshexit(){ print H:$?; }; ( exit 3 ); print st=$?", "H:3\nst=3\nH:0\n", "", 0),
		("setopt errreturn; zshexit(){ print H:$?; }; false; print no", "", "", 1),
		("setopt errexit; zshexit(){ print H:$?; }; f(){ return 3; }; f; print no", "", "", 3),
		(
			"setopt errexit; zshexit(){ print H:$?; }; f(){ trap 'print FX:$?' EXIT; false; }; f",
			"FX:1\n",
			"",
			1,
		),
		(
			"setopt errexit; zshexit(){ print H:$?; }; ( zshexit(){ print SH:$?; }; false ); print no",
			"",
			"",
			1,
		),
		(
			"zshexit(){ print H:$?; }; print $((1/0)); print no",
			"H:1\n",
			"zsh:1: division by zero\n",
			1,
		),
		("zshexit(){ setopt errexit; print H:$?; false; print no; }; exit 4", "H:0\n", "", 4),
		(
			"zshexit(){ print H1; }; zshexit_functions=(z2); z2(){ setopt errexit; false; print no2; \
			 }; exit 4",
			"H1\n",
			"",
			4,
		),
		("zshexit(){ setopt localoptions errexit; false; print no; }; f(){ exit 4; }; f", "", "", 4),
		("setopt errexit; zshexit(){ print H:$?; false; print H2; }; exit 4", "H:4\n", "", 4),
		(
			"zshexit(){ setopt errexit; false; print no; }; zshexit_functions=(z2); z2(){ print Z2; \
			 }; exit 4",
			"",
			"",
			4,
		),
		(
			"zshexit(){ print H1; }; zshexit_functions=(z2 z3); z2(){ setopt errexit; false; print \
			 no2; }; z3(){ print Z3; }; exit 4",
			"H1\n",
			"",
			4,
		),
		("trap 'setopt errexit; false; print no' EXIT; zshexit(){ print H:$?; }; exit 4", "", "", 4),
		(
			"setopt errexit; trap 'print X:$?; false; print no' EXIT; zshexit(){ print H:$?; }; exit \
			 4",
			"X:4\n",
			"",
			4,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh runs the `EXIT` trap of a script file from `zexit` (`loop`, then
/// init.c:1391), with `shell_exiting` -1, so a fork made in it leaves with
/// 0; a `-c` string's `execlist` runs it with `shell_exiting` 0
/// (exec.c:1597), and the fork leaves with its own `$?`.
#[test]
fn a_script_file_ends_through_zexit() {
	let src = "trap '( false ); print st:$?' EXIT; false";
	for (origin, out) in [
		(crate::bash::event::Origin::File("/tmp/pz/x.zsh".into()), "st:0\n"),
		(crate::bash::event::Origin::Command, "st:1\n"),
	] {
		let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new(), init);
		let script = Script { origin, ..Script::command(src.as_bytes().to_vec()) };
		let status = rig.run(script, Fault::None);
		let o = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
		let e = String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned();
		assert_eq!((o.as_str(), e.as_str(), status), (out, "", 1), "{out}");
	}
}
