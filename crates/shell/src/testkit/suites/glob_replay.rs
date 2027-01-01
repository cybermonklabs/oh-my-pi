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
//! keep the log whenever they hold a token, a glob character included.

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
/// an anonymous function's arguments, with `$((i++))` and a command
/// substitution beside the glob.
const ZSH: &str = r#"cd /t
i=0; a=( $((i++)) */* ); echo "assign i=$i n=${#a}"
a=( $(echo x >> /runs/assign) */* )
i=0; : >> ${z[$((i++))]}*/only; echo "redirect i=$i"
: >> ${z[$(echo x >> /runs/redirect)0]}*/only
i=0; () { echo "anonymous i=$i n=$#"; } $((i++)) */*
() { :; } $(echo x >> /runs/anonymous) */*
"#;

const ZSH_OUT: &str = "assign i=1 n=5002
redirect i=1
anonymous i=1 n=5002
";

#[test]
fn zsh_words_beside_a_glob_expand_once_while_answers_are_pending() {
	let fs = tree(1.0);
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
	for form in ["assign", "redirect", "anonymous"] {
		assert_eq!(runs(&fs, form), 1, "{form}: command substitution runs");
	}
}
