//! zsh/zselect on the fake host (ports of zsh 5.9
//! `Src/Modules/zselect.c`): argument errors, readiness of pipes, the
//! `reply` array and `-A` association, timeouts. Expected output comes
//! from `/bin/zsh -f -c` 5.9.

use super::zsh;

#[test]
fn zsh_mod_zselect_argument_errors() {
	let (out, err, st) = zsh(
		"zmodload zsh/zselect; zselect -t 0; echo $?; zselect -t; zselect -t x; zselect -t 1x; \
		 zselect x; zselect 1x; zselect -a; zselect -a 1a; zselect -A 9; zselect -z; zselect -r 9; \
		 echo $?",
	);
	assert_eq!(out, "1\n1\n");
	assert_eq!(
		err,
		"zsh:zselect:1: argument expected after -t\nzsh:zselect:1: number expected after \
		 -t\nzsh:zselect:1: garbage after -t argument: x\nzsh:zselect:1: expecting file descriptor: \
		 x\nzsh:zselect:1: garbage after file descriptor: x\nzsh:zselect:1: argument expected after \
		 -a\nzsh:zselect:1: invalid array name: 1a\nzsh:zselect:1: invalid array name: \
		 9\nzsh:zselect:1: expecting file descriptor: z\nzsh:zselect:1: error on select: bad file \
		 descriptor\n"
	);
	assert_eq!(st, 0);
}

#[test]
fn zsh_mod_zselect_reports_readable_pipes() {
	let (out, err, st) = zsh(
		"zmodload zsh/zselect; echo hi | zselect -r 0; echo $? $reply; echo hi | zselect -a out -A \
		 h -r 0; echo $? ${(kv)h} ${#out}; echo hi | zselect -a out -r 0; echo $out",
	);
	assert_eq!(out, "0 -r 0\n0 0 r 0\n-r 0\n");
	assert_eq!(err, "");
	assert_eq!(st, 0);
}

#[test]
fn zsh_mod_zselect_end_of_file_is_readable() {
	let (out, _, st) = zsh("zmodload zsh/zselect; : | zselect -r 0; echo $? $reply");
	assert_eq!(out, "0 -r 0\n");
	assert_eq!(st, 0);
}

#[test]
fn zsh_mod_zselect_times_out_on_a_silent_pipe() {
	let (out, _, st) = zsh(
		"zmodload zsh/zselect; reply=(old); zselect -t 5 -r 0 < <(zselect -t 100); echo $? $reply",
	);
	assert_eq!(out, "1 old\n");
	assert_eq!(st, 0);
}

#[test]
fn zsh_mod_zselect_waits_for_a_writer() {
	let (out, _, st) =
		zsh("zmodload zsh/zselect; zselect -t 500 -r 0 < <(zselect -t 5; print x); echo $? $reply");
	assert_eq!(out, "0 -r 0\n");
	assert_eq!(st, 0);
}

/// A command substitution's output is a pipe's write end: `zselect` never
/// finds it readable, and finds it writable. A here-document or
/// here-string is a file, ready both ways whatever way it is open.
/// Expected output from `/bin/zsh -f -c` 5.9 (as uid 1000).
#[test]
fn zsh_mod_zselect_answers_by_the_way_an_end_is_open() {
	let (out, err, st) = zsh(
		"zmodload zsh/zselect; a=$(zselect -t 0 -r 1; print -r -- \"st=$? [$reply]\"); print -r -- \
		 \"cap-r1: $a\"; b=$(zselect -t 0 -w 1; print -r -- \"st=$? [$reply]\"); print -r -- \
		 \"cap-w1: $b\"; zselect -t 0 -r 0 <<EOF\nhi\nEOF\nprint -r -- \"heredoc-r0: $? [$reply]\"; \
		 zselect -t 0 -w 0 <<EOF\nhi\nEOF\nprint -r -- \"heredoc-w0: $? [$reply]\"; zselect -t 0 -w \
		 0 <<< hi; print -r -- \"herestr-w0: $? [$reply]\"",
	);
	assert_eq!(
		out,
		"cap-r1: st=1 []\ncap-w1: st=0 [-w 1]\nheredoc-r0: 0 [-r 0]\nheredoc-w0: 0 [-w \
		 0]\nherestr-w0: 0 [-w 0]\n"
	);
	assert_eq!(err, "");
	assert_eq!(st, 0);
}

/// A timed wait on an in-memory pipe whose writer stays idle ends at its
/// timeout also when a snapshot drops its timer: the restored wait, whose
/// mark the restore keeps for an in-memory pipe, runs again and arms a new
/// one. So for `zselect -t` and for `read -t`. The writer writes `x` at
/// 3 s, after both timeouts: a wait whose timer was lost would read it
/// (`st=0`, `read=0 [x]`). Expected output from `zsh -f -c` 5.9. Control:
/// the same run with no snapshot.
#[test]
fn zsh_mod_zselect_times_out_after_a_snapshot() {
	use crate::{
		bash::{ModeId, Script, ShellInit},
		testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
	};
	let script = "zmodload zsh/zselect; ( zselect -t 300; print -r -- x ) | { zselect -t 50 -r 0; \
	              print -r -- \"st=$? [$reply]\"; read -t 1 x; print -r -- \"read=$? [$x]\"; }; \
	              print -r -- \"end=$?\"";
	for fault in [Fault::None, Fault::Snapshot { every: 100_000 }] {
		let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new(), init);
		let got = rig.run_turns(Script::command(script.as_bytes().to_vec()), fault, 10_000);
		let err = String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned();
		assert_eq!(got, Ok(0), "{fault:?}: {err}");
		assert_eq!(
			String::from_utf8_lossy(&rig.host.stdout.bytes()),
			"st=1 []\nread=1 []\nend=0\n",
			"{fault:?}: {err}"
		);
		assert_eq!(rig.snapshots > 0, fault != Fault::None, "{fault:?}");
	}
}
