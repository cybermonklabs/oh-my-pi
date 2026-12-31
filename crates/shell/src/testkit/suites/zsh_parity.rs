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
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}
