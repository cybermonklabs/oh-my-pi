//! The words beside a pathname expansion expand once, as in bash, however
//! often the op that holds them runs again. A bash walk gives the turn back
//! after `glob::ANSWERS_PER_TURN` (4,096) answers, and any walk parks while
//! a file-system answer is pending; the op runs again each time. An
//! assignment, a `declare` or `local` compound value and a redirection
//! target expand their words before the walk and again when they run
//! again, so they keep a replay log of the expansion whenever a word can
//! glob. Before, they kept it only for a word that runs a command:
//! `a=( $((i++)) /t/*/* )` over 5,000 directories left `i=2` (bash 5.2:
//! `i=1`), and with every file-system answer pending `i=5002`. zsh words
//! keep the log whenever they hold a token, a glob character included, but
//! `$RANDOM` holds none: its draw is logged where the expansion reads it.

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, MemFs, Rig, fault::skeleton_init, run_script},
};

/// Directories under `/t`, each holding `f`: a walk of `/t/*/*` answers
/// more than `glob::ANSWERS_PER_TURN` questions. `d0000/only` is the one
/// match of `/t/*/only`, a redirection target.
const DIRS: usize = 5_000;

/// The tree over a file system whose answers are pending with probability
/// `p_pending`, and `/runs` for the command substitutions to write to.
fn tree(p_pending: f64) -> MemFs {
	let fs = MemFs::with_latency(7, p_pending, 0);
	for d in 0..DIRS {
		fs.add_file(&format!("/t/d{d:04}/f"), b"", 0o644);
	}
	fs.add_file("/t/d0000/only", b"", 0o644);
	fs.add_dir("/runs");
	fs
}

/// How many times each command substitution ran: the lines it wrote.
#[expect(clippy::naive_bytecount, reason = "a few short lines; no bytecount dependency")]
fn runs(fs: &MemFs, form: &str) -> usize {
	let text = fs.read(&format!("/runs/{form}")).unwrap_or_default();
	text.iter().filter(|&&c| c == b'\n').count()
}

/// Each form with `$((i++))`, with `$RANDOM` after `RANDOM=42` (its value,
/// or for a redirection target the next draw, against a draw with no glob),
/// and with a command substitution that appends a line to a file.
const BASH: &str = r#"RANDOM=42; r1=$RANDOM; r2=$RANDOM
same() { [[ $1 == "$2" ]] && echo same || echo "differs: $1 against $2"; }
i=0; a=( $((i++)) /t/*/* ); echo "assign i=$i n=${#a[@]}"
RANDOM=42; a=( $RANDOM /t/*/* ); echo "assign random $(same "${a[0]}" "$r1")"
a=( $(echo x >> /runs/assign) /t/*/* )
i=0; declare -a b=( $((i++)) /t/*/* ); echo "declare i=$i n=${#b[@]}"
RANDOM=42; declare -a b=( $RANDOM /t/*/* ); echo "declare random $(same "${b[0]}" "$r1")"
declare -a b=( $(echo x >> /runs/declare) /t/*/* )
f() { local -a c=( $((i++)) /t/*/* ); echo "local i=$i n=${#c[@]}"; }; i=0; f
g() { local -a c=( $RANDOM /t/*/* ); echo "local random $(same "${c[0]}" "$r1")"; }; RANDOM=42; g
h() { local -a c=( $(echo x >> /runs/local) /t/*/* ); }; h
i=0; : >> ${z[$((i++))]}/t/*/only; echo "redirect i=$i"
RANDOM=42; : >> ${z[$RANDOM]}/t/*/only; x=$RANDOM; echo "redirect random $(same "$x" "$r2")"
: >> ${z[$(echo x >> /runs/redirect)0]}/t/*/only
"#;

const BASH_OUT: &str = "assign i=1 n=5002
assign random same
declare i=1 n=5002
declare random same
local i=1 n=5002
local random same
redirect i=1
redirect random same
";

/// In bash, with every answer at once (the walk gives the turn back) and
/// with every answer pending first. The patterns are absolute: the test
/// file system keys paths as written, and a relative bash walk lists `.`
/// under the working directory (`/t/.`), no name there.
#[test]
fn bash_words_beside_a_long_glob_expand_once() {
	let forms = ["assign", "declare", "local", "redirect"];
	let got = [0.0, 1.0].map(|p_pending| {
		let fs = tree(p_pending);
		let out = run_script(FakeHost::new().with_fs(fs.clone()), BASH.as_bytes(), &[], Fault::None);
		let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
		let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
		(p_pending, stdout, stderr, forms.map(|form| (form, runs(&fs, form))))
	});
	let want = [0.0, 1.0].map(|p_pending| {
		(p_pending, BASH_OUT.to_owned(), String::new(), forms.map(|form| (form, 1)))
	});
	assert_eq!(got, want, "(p_pending, stdout, stderr, command substitution runs)");
}

/// zsh walks never give the turn back, but park while an answer is
/// pending: an assignment, a redirection target (`multios` globs it) and
/// an anonymous function's arguments, with `$((i++))`, `$RANDOM` after
/// `RANDOM=42` (its value and the next draw, against two draws with no
/// park) and a command substitution beside the glob. A command
/// substitution parks too: `$RANDOM` beside one, with no glob. So do a
/// math function's call (which appends a line to a file) and a read of
/// zsh/mapfile's `mapfile`: an arithmetic command, an arithmetic `for`
/// header and `$((…))` with a draw before such a call or read, and a
/// seed in a word (its value, the draw after it and the next one). A math
/// error ends the expansion: zsh reads `RANDOM` when the operator after
/// it applies, so `RANDOM + 1/0` draws nothing and `RANDOM + f() + 1/0`
/// draws once, before the call parks. A `${x::=2}` that runs in `$((…))`
/// through a variable's value leaves `x` as it was for an earlier word,
/// and the replay takes that `$((…))`'s value even when a math function
/// called after it changed what it reads. What assigns `x` after such a
/// `${x::=2}` (`$(( x = 1 ))`, `$(( x += 5 ))`, a math function) keeps
/// its value, also a value equal to the one `${x::=2}` replaced; two
/// such writes that the pass put back are both made again, the first
/// with the value it reads on the replay. A subscript's `${#x}` reads `x`
/// as it was before the subscript's `${x::=2}`, a subscript that also
/// assigns `${y[1]::=1}` is assigned, and a `$((…))` that parks twice
/// reads `x` as the first pass did.
const ZSH: &str = r#"cd /t
RANDOM=42; r1=$RANDOM; r2=$RANDOM
same() { [[ $1 == "$2" ]] && echo same || echo "differs: $1 against $2"; }
i=0; a=( $((i++)) */* ); echo "assign i=$i n=${#a}"
RANDOM=42; a=( $RANDOM */* ); x=$RANDOM; echo "assign random $(same "$a[1] $x" "$r1 $r2")"
RANDOM=42; i=0; a=( $((i++ + RANDOM)) */* ); x=$RANDOM; echo "arithmetic i=$i $(same "$a[1] $x" "$r1 $r2")"
RANDOM=42; a=( $RANDOM $(true) ); x=$RANDOM; echo "substitution random $(same "$a[1] $x" "$r1 $r2")"
a=( $(echo x >> /runs/assign) */* )
i=0; : >> ${z[$((i++))]}*/only; echo "redirect i=$i"
RANDOM=42; : >> ${z[$RANDOM]}*/only; x=$RANDOM; echo "redirect random $(same "$x" "$r2")"
: >> ${z[$(echo x >> /runs/redirect)0]}*/only
i=0; () { echo "anonymous i=$i n=$#"; } $((i++)) */*
RANDOM=42; () { x=$RANDOM; echo "anonymous random $(same "$1 $x" "$r1 $r2")"; } $RANDOM */*
() { :; } $(echo x >> /runs/anonymous) */*
RANDOM=7; s1=$RANDOM; s2=$RANDOM; x=1
f() { print x >> /runs/math$1; (( 5 )) }; functions -M f 1 1
RANDOM=42; (( y = $x + RANDOM + f(1) )); n=$RANDOM; echo "arith command $(same "$y $n" "$((r1 + 6)) $r2")"
RANDOM=42; for (( j = $x + RANDOM + f(2); j < 0; )) do :; done; n=$RANDOM; echo "arith for $(same "$j $n" "$((r1 + 6)) $r2")"
RANDOM=42; a=( $(( $x + RANDOM + f(3) )) $(true) ); n=$RANDOM; echo "math function $(same "$a[1] $n" "$((r1 + 6)) $r2")"
RANDOM=42; a=( ${RANDOM::=7} $RANDOM $(true) ); n=$RANDOM; echo "seed $(same "$a $n" "7 $s1 $s2")"
zmodload zsh/mapfile; (( w = $x + mapfile[/t/n] )); echo "mapfile arith w=$w"
RANDOM=42; a=( $(( RANDOM + mapfile[/t/n] )) $(true) ); n=$RANDOM; echo "mapfile $(same "$a[1] $n" "$((r1 + 3)) $r2")"
RANDOM=42; { a=( $(( RANDOM + 1/0 )) $(true) ) } always { TRY_BLOCK_ERROR=0 } 2>/dev/null
n=$RANDOM; echo "error $(same "$n" "$r1")"
RANDOM=42; { a=( $(( RANDOM + f(4) + 1/0 )) $(true) ) } always { TRY_BLOCK_ERROR=0 } 2>/dev/null
n=$RANDOM; echo "error after a call $(same "$n" "$r2")"
x=old; z=(a b c); s='z[${x::=2}]'; a=( ${x} $(( s )) $(true) ); echo "wrote in math a=$a x=$x"
x=old; i=0; z=(10 20 30); s='z[${x::=2}]'; t='z[$(print -r -- 3)]'; g() { i=1; (( 9 )) }; functions -M g 0 0
a=( $(( s+0, i ? 7 : t )) $(( g() )) ); echo "wrote then call a=$a i=$i x=$x"
x=old; z=(a b c); s='z[${x::=2}]'; a=( $(( s )) $(( x = 1 )) "$x" $(true) ); echo "math assignment after a write a=$a x=$x"
x=old; z=(a b c); s='z[${x::=2}]'; a=( $(( s )) $(( x += 5 )) "$x" $(true) ); echo "math increment after a write a=$a x=$x"
x=0; z=(a b c); s='z[${x::=2}]'; a=( $(( s )) $(( x = 0 )) "$x" $(true) ); echo "math assignment of the old value a=$a x=$x"
x=old; z=(a b c); s='z[${x::=2}]'; h() { x=1; (( 0 )) }; functions -M h 0 0
a=( $(( s )) $(( h() )) "$x" $(true) ); echo "math function after a write a=$a x=$x"
x=old; z=(10 20 30); z[${#x}+${x::=2}*0+$(print -r -- 0)]=q; echo "subscript with a write z=$z x=$x"
x=0; y=(0); z=(a b); z[${x::=1}+${y[1]::=1}+$(print 0)]=q; echo "subscript with two writes z=$z x=$x y=$y"
x=3; z=(10 20 30); s='z[$x+0*${x::=1}+0*$((x=3))+$(print 0)+$(print 0)]'; a=( $((s)) "${x::=3}" ); echo "math parked twice a=$a x=$x"
x=0; y=1; z=(10 20); s='z[${x::=2}]'; a=( $((0*${x::=$y})) $((s)) $((y=3)) "$x" $(true) ); echo "two writes put back a=$a x=$x"
"#;

const ZSH_OUT: &str = "assign i=1 n=5002
assign random same
arithmetic i=1 same
substitution random same
redirect i=1
redirect random same
anonymous i=1 n=5002
anonymous random same
arith command same
arith for same
math function same
seed same
mapfile arith w=4
mapfile same
error same
error after a call same
wrote in math a=old 0 x=2
wrote then call a=30 9 i=1 x=2
math assignment after a write a=0 1 1 x=1
math increment after a write a=0 7 7 x=7
math assignment of the old value a=0 0 0 x=0
math function after a write a=0 0 1 x=1
subscript with a write z=10 20 q x=2
subscript with two writes z=a q x=1 y=1
math parked twice a=30 3 x=3
two writes put back a=0 20 3 2 x=2
";

#[test]
fn zsh_words_beside_a_glob_expand_once_while_answers_are_pending() {
	let fs = tree(1.0);
	fs.add_file("/t/n", b"3", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(FakeHost::new().with_fs(fs.clone()), init);
	rig.run(Script::command(ZSH.as_bytes().to_vec()), Fault::None);
	assert_eq!(
		(
			String::from_utf8_lossy(&rig.host.stdout.bytes()).as_ref(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).as_ref()
		),
		(ZSH_OUT, "")
	);
	for form in ["assign", "redirect", "anonymous", "math1", "math2", "math3", "math4"] {
		assert_eq!(runs(&fs, form), 1, "{form}: command substitution runs");
	}
}
