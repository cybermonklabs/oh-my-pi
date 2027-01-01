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
/// reads `x` as the first pass did. A word before a `$((…))` that assigns
/// `x` (`x = 5`, `x++`, with or without a `${x::=2}` in it or after it,
/// to an integer or a local) reads `x` as it was before that `$((…))`. A
/// name that a math function made read-only after a `${x::=2}` keeps its
/// value, and the command goes on. A file read after a `$((…))`, an
/// assignment or a command substitution wrote the file reads what was
/// written, also when the `$((…))` or the assignment read it before. A
/// `typeset -i` whose math writes `x` before a command substitution keeps
/// that write.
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
x=2; z=(10 20 30); s='z[${x::=2}]'; a=( "$x" $(( x = 5 )) $(( s )) $(true) ); echo "math write then a write a=$a x=$x"
x=2; z=(10 20 30); s='z[${x::=2}]'; a=( "$x" $(( x = 5, s )) $(true) ); echo "math write and a write a=$a x=$x"
x=2; z=(10 20 30); s='z[${x::=2}]'; a=( ${y::=$x} $(( x = 5 )) $(( s )) $(true) ); echo "math write after a word a=$a x=$x y=$y"
x=2; z=(10 20 30); s='z[${x::=2}]'; a=( ${#x} $(( x = 55 )) $(( s )) $(true) ); echo "math write after a length a=$a x=$x"
x=0; a=( $x $(( x = 5 )) $(true) ); echo "math write after a read a=$a x=$x"
x=0; a=( "$x" $(( x++ )) "$x" $(true) ); echo "math increment after a read a=$a x=$x"
x=old; z=(10 20 30); s='z[${x::=2}]'; a=( "$x" $(( s )) "$x" $(true) $(( x = 5 )) "$x" $(true) "$x" $(true) ); echo "math write between parks a=$a x=$x"
typeset -i t13=7; z=(10 20 30); s='z[${t13::=2}]'; a=( "$t13" $(( t13 = 9 )) $(( s )) "$t13" $(true) ); echo "math write to an integer a=$a t13=$t13"
x=glob; z=(10 20 30); s='z[${x::=2}]'; g() { local x=old; a=( "$x" $(( s )) $(( x = 5 )) "$x" $(true) ); echo "math write to a local a=$a x=$x" }; g; echo "global x=$x"
x=1; z=(10 20 30); s='z[${x::=2}]'; a=( "$x" $(( s )) "$x" $(( x = 1 )) "$x" $(true) ); echo "math write of the old value a=$a x=$x"
x=old; z=(10 20 30); s='z[${x::=2}]'; a=( $(( s )) ${x::=2} "$x" $(( x = 7 )) "$x" $(true) ); echo "math write after two writes a=$a x=$x"
n=0; a=( "$n" $(( n++ )) "$n" $(( n++ )) "$n" $(true) ); echo "two math increments a=$a n=$n"
r6=old; z=(10 20 30); s='z[${r6::=2}]'; f() { typeset -gr r6; (( 0 )) }; functions -M f 0 0; a=( $(( s )) $(( f() )) "$r6" $(true) ); echo "read-only since a=$a r6=$r6"
r7=old; f() { typeset -gr r7; (( 0 )) }; functions -M f 0 0; a=( ${r7::=2} $(( f() )) "$r7" $(true) ); echo "read-only after a word a=$a r7=$r7"
r8=old; z=(10 20 30); s='z[${r8::=2}]'; f() { typeset -gr r8; (( 0 )) }; functions -M f 0 0; print -r -- $(( s )) $(( f() )) "read-only in print r8=$r8"
r9=old; z=(10 20 30); s='z[${r9::=2}]'; f() { typeset -gr r9; (( 0 )) }; functions -M f 0 0; a=( $(( s )) $(( f() )) "$r9" ); echo "read-only without a substitution a=$a r9=$r9"
r10=old; z=(10 20 30); s='z[${r10::=2}]'; f() { typeset -gr r10; (( 0 )) }; functions -M f 0 0; a=( $(( s )) $(true) $(( f() )) "$r10" ); echo "read-only after a substitution a=$a r10=$r10"
g2=old; z=(10 20 30); s='z[${g2::=2}]'; f() { unset g2; typeset -gr g2=2; (( 0 )) }; functions -M f 0 0; a=( $(( s )) $(( f() )) "$g2" $(true) ); echo "read-only again a=$a g2=$g2 t=${(t)g2}"
unset g3; z=(10 20 30); s='z[${g3::=2}]'; f() { typeset -gr g3; (( 0 )) }; functions -M f 0 0; a=( $(( s )) $(( f() )) "$g3" $(true) ); echo "read-only from unset a=$a g3=$g3 t=${(t)g3}"
g4=old; h4=oy; z=(10 20 30); s='z[${g4::=2}+${h4::=3}]'; f() { typeset -gr h4; (( 0 )) }; functions -M f 0 0; a=( $(( s )) $(( f() )) "$g4" "$h4" $(true) ); echo "one of two read-only a=$a g4=$g4 h4=$h4"
print -rn -- one > q1; x=old; z=(10 20 30); s='z[${x::=2}*0+$(print -r -- 1)+${#mapfile[q1]}*0]'; a=( $(( s )) $(print -rn -- three > q1) ${mapfile[q1]} ); echo "read after a rewrite a=$a"
print -rn -- one > q2; x=old; z=(10 20 30); s='z[${x::=2}*0+$(print -r -- 1)+${#mapfile[q2]}*0]'; a=( $(( s )) $(print -rn -- three > q2) $(true) ${mapfile[q2]} ); echo "read after a rewrite and a park a=$a"
print -rn -- one > q3; z=(10 20 30); s='z[$(print -r -- 1)+${#mapfile[q3]}*0]'; a=( $(( s )) $(print -rn -- three > q3) ${mapfile[q3]} ); echo "read after a rewrite, no write a=$a"
print -n 1 > q4; echo "read after a math increment" $(( mapfile[q4]++ )) ${mapfile[q4]}
print -n 1 > q5; echo "read after a math write" $(( mapfile[q5] = 5 )) ${mapfile[q5]}
print -n a > q6; x=${mapfile[q6]} mapfile[q6]=c y=${mapfile[q6]}; echo "read after an assignment $x $y"
print -n a > q7; x=${mapfile[q7]} mapfile[q7]+=b y=${mapfile[q7]}; echo "read after an append $x $y"
print -r -- one > q8; a=( "$(< q8)" $(print -r -- two > q8) "$(< q8)" ); echo "file read twice a=$a"
x=old; z=(10 20 30); s='z[${x::=2}+$(print -r -- 0)]'; typeset -i ty=s; echo "typeset after a write ty=$ty x=$x"
x=old; z=(10 20 30); s='z[$(( x = 2 ))+$(print -r -- 0)]'; typeset -i ty=s; echo "typeset after a math write ty=$ty x=$x"
x=1; z=(10 20 30); s='z[$(( x++ ))+$(print -r -- 0)]'; typeset -i ty=s; echo "typeset after a math increment ty=$ty x=$x"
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
math write then a write a=2 5 20 x=2
math write and a write a=2 20 x=2
math write after a word a=2 5 20 x=2 y=2
math write after a length a=1 55 20 x=2
math write after a read a=0 5 x=5
math increment after a read a=0 0 1 x=1
math write between parks a=old 20 2 5 5 5 x=5
math write to an integer a=7 9 20 2 t13=2
math write to a local a=old 20 5 5 x=5
global x=glob
math write of the old value a=1 20 2 1 1 x=1
math write after two writes a=20 2 2 7 7 x=7
two math increments a=0 0 1 1 2 n=2
read-only since a=20 0 2 r6=2
read-only after a word a=2 0 2 r7=2
20 0 read-only in print r8=2
read-only without a substitution a=20 0 2 r9=2
read-only after a substitution a=20 0 2 r10=2
read-only again a=20 0 2 g2=2 t=scalar-readonly
read-only from unset a=20 0 2 g3=2 t=scalar-readonly
one of two read-only a=0 0 2 3 g4=2 h4=3
read after a rewrite a=10 three
read after a rewrite and a park a=10 three
read after a rewrite, no write a=10 three
read after a math increment 1 2
read after a math write 5 5
read after an assignment a c
read after an append a ab
file read twice a=one two
typeset after a write ty=20 x=2
typeset after a math write ty=20 x=2
typeset after a math increment ty=10 x=2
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
