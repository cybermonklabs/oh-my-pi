//! A `~name`, `hash -d name` and a read of `$nameddirs` or `$userdirs`
//! beside a word that parks give zsh's value in an interactive shell, and
//! the op that holds them runs the substitution once. An op that parks
//! runs its expansion again and reads its replay log in the same order.
//! The first `~alice` looks `alice` up in the user database, which it
//! logs, and an interactive shell then names the directory. Before, a
//! later pass found the name in the table and read none of the logged
//! answer, so the next step read it in place of its own: `echo ~alice
//! "$(echo hi)"` ran its substitution without end at a full core, and
//! `hash -d alice bob` named bob's directory for the answer about alice.
//! A read of `$nameddirs` before `~d` saw the name that `~d` added in the
//! first pass.

use super::zsh_commands_replay::{run_bounded, runs};
use crate::testkit::MemFs;

/// Two users with home directories, `/runs` for the substitutions to
/// write to; every answer pending with probability `p_pending`.
fn world(p_pending: f64) -> MemFs {
	let fs = MemFs::with_latency(11, p_pending, 0);
	fs.add_user("alice", "/home/alice");
	fs.add_user("bob", "/home/bob");
	fs.add_dir("/home/alice");
	fs.add_dir("/home/bob");
	fs.add_dir("/runs");
	fs
}

/// Each row: its name (the file its substitution writes, if any), its
/// code, and what zsh 5.9 prints in an interactive shell (`zsh -f -i -c`)
/// with the same users.
const ROWS: [(&str, &str, &str); 13] = [
	("tilde", "echo ~alice $(echo x >> /runs/tilde; echo hi)", "/home/alice hi\n"),
	("twice", "echo ~alice ~bob $(echo x >> /runs/twice; echo hi)", "/home/alice /home/bob hi\n"),
	("path", "echo ~alice/x $(echo x >> /runs/path; echo hi)", "/home/alice/x hi\n"),
	(
		"keys",
		"echo x${(k)nameddirs}x ~alice $(echo x >> /runs/keys; echo hi)",
		"xx /home/alice hi\n",
	),
	(
		"users",
		"echo ${+userdirs[alice]} ~alice $(echo x >> /runs/users; echo hi)",
		"1 /home/alice hi\n",
	),
	("userdirs", "echo ${userdirs[bob]} $(echo x >> /runs/userdirs; echo hi)", "/home/bob hi\n"),
	("param", "d=/etc; echo ${+nameddirs[d]} ~d $(echo x >> /runs/param; echo hi)", "0 /etc hi\n"),
	(
		"paramkeys",
		"d=/etc; echo x${(k)nameddirs}x ~d $(echo x >> /runs/paramkeys; echo hi)",
		"xx /etc hi\n",
	),
	(
		"filled",
		": ~alice; echo ${+userdirs[alice]} ~alice $(echo x >> /runs/filled; echo hi)",
		"1 /home/alice hi\n",
	),
	(
		"hashd",
		"hash -d alice bob; echo ~alice ~bob; hash -d",
		"/home/alice /home/bob\nalice=/home/alice\nbob=/home/bob\n",
	),
	("hashdv", "hash -dv alice bob", "alice=/home/alice\nbob=/home/bob\n"),
	(
		"hashsub",
		"hash -d alice bob; echo ~bob $(echo x >> /runs/hashsub; echo hi)",
		"/home/bob hi\n",
	),
	(
		"cdable",
		"setopt cdablevars; cd bob; echo $PWD $(echo x >> /runs/cdable; echo hi)",
		"~bob\n/home/bob hi\n",
	),
];

/// Every row ends, prints zsh's output and runs its substitution once,
/// with every file-system answer at once and with every answer pending
/// first.
#[test]
fn a_named_directory_read_beside_a_parked_word_replays_in_order() {
	let mut got = Vec::new();
	let mut want = Vec::new();
	for p_pending in [0.0, 1.0] {
		for (row, code, out) in ROWS {
			let fs = world(p_pending);
			let ran = run_bounded(&fs, code, true);
			let subs = usize::from(code.contains("/runs/"));
			got.push((p_pending, row, ran, runs(&fs, row)));
			want.push((p_pending, row, Some((out.to_owned(), String::new())), subs));
		}
	}
	assert_eq!(got, want, "(p_pending, row, Some((stdout, stderr)) or None if not done, runs)");
}

/// Each row: its name, its code, and what zsh 5.9 prints, in an
/// interactive shell and in one that is not: a later word of the command
/// changes what the name stands for while a `~name` before it waits.
const LATER: [(&str, &str, &str); 3] = [
	("mathfn", "mf() { d=/usr }; functions -M mf 0 0; d=/opt; echo ~d $(( mf() ))", "/usr 0\n"),
	(
		"ndassign",
		"d=/opt; echo ~d ${nameddirs[d]::=/usr} $(echo x >> /runs/ndassign; echo hi)",
		"/usr /usr hi\n",
	),
	(
		"forloop",
		"mf() { d=/usr }; functions -M mf 0 0; d=/opt; for x in ~d $(( mf() )); do echo $x; done",
		"/usr\n0\n",
	),
];

/// Every row of [`LATER`] prints zsh's output and runs its substitution
/// once, in both shells, with every file-system answer at once and with
/// every answer pending first.
#[test]
fn a_named_directory_takes_what_a_later_word_gave_it() {
	let mut got = Vec::new();
	let mut want = Vec::new();
	for p_pending in [0.0, 1.0] {
		for interactive in [false, true] {
			for (row, code, out) in LATER {
				let fs = world(p_pending);
				let ran = run_bounded(&fs, code, interactive);
				let subs = usize::from(code.contains("/runs/"));
				got.push((p_pending, interactive, row, ran, runs(&fs, row)));
				want.push((p_pending, interactive, row, Some((out.to_owned(), String::new())), subs));
			}
		}
	}
	assert_eq!(
		got, want,
		"(p_pending, interactive, row, Some((stdout, stderr)) or None if not done, runs)"
	);
}
