//! A read of zsh's `$commands` beside a word that parks (a command
//! substitution, a file read, a file-system answer that is pending) gives
//! zsh's value, and the op that holds it runs the substitution once. An
//! op that parks runs its expansion again and reads its replay log in the
//! same order. The first read of `$commands` under `HASH_LIST_ALL` fills
//! the command table from a listing of each `$PATH` directory, which it
//! logs. Before, a later pass found the table filled and read none of
//! those listings, so the next step read a listing in place of its own
//! answer: `echo $commands[ls] "$(echo hi)"` ran its substitution without
//! end at a full core, and `echo $commands[ls] $(< f)` gave the file's text
//! as empty and printed an error whose text was a command name. A `=ls`
//! before such a read logged its `$PATH` search, and a later pass found
//! `ls` hashed by the fill and read none of it. The read's answers stay in
//! the log: a directory listed again later in the command is listed
//! again, and the table holds what the read filled at the end even where
//! the next pass emptied it (it puts `$PATH` back).

use crate::{
	bash::{Budget, ModeId, Script, ShellInit},
	testkit::{
		FakeHost, MemFs, Rig,
		fault::skeleton_init,
		run::{Stop, advance_or_blocked, wait_runnable},
	},
};

/// The ops [`run_bounded`] gives a row, over every step: about twenty
/// times the 43 the longest correct row runs (`exec`, the table filled;
/// a named-directory row runs at most 23).
const MAX_OPS: u64 = 1_000;

/// The ops of one step of [`run_bounded`].
const STEP: Budget = Budget { max_ops: 100, max_ns: u64::MAX };

/// `$PATH`'s directories (`/bin2/ls` is hidden by `/bin1/ls`; `notes` is
/// no executable and `sub` a directory, which `HASH_EXECUTABLES_ONLY`
/// leaves out), a file to read and `/runs` for the substitutions to write
/// to; every answer pending with probability `p_pending`.
fn world(p_pending: f64) -> MemFs {
	let fs = MemFs::with_latency(11, p_pending, 0);
	for (path, mode) in [
		("/bin1/ls", 0o755),
		("/bin1/cat", 0o755),
		("/bin1/notes", 0o644),
		("/bin2/ls", 0o755),
		("/bin2/tr", 0o755),
	] {
		fs.add_file(path, b"", mode);
	}
	fs.add_dir("/bin1/sub");
	fs.add_file("/etc/motd", b"hello\n", 0o644);
	fs.add_dir("/runs");
	fs
}

/// How many times a row's command substitution ran: the lines it wrote.
#[expect(clippy::naive_bytecount, reason = "a few short lines; no bytecount dependency")]
pub(super) fn runs(fs: &MemFs, row: &str) -> usize {
	let text = fs.read(&format!("/runs/{row}")).unwrap_or_default();
	text.iter().filter(|&&c| c == b'\n').count()
}

/// Run `src` in zsh over `fs` (an interactive shell if `interactive`): its
/// output, or `None` when it was not done after [`MAX_OPS`] ops. An op
/// that parks (on the substitution's output, on a pending answer) ends the
/// step with every vproc blocked; the ops count on across the steps, and
/// no clock is read, so a run that never ends fails after the same work on
/// every machine.
pub(super) fn run_bounded(fs: &MemFs, src: &str, interactive: bool) -> Option<(String, String)> {
	let init =
		ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), interactive, ..skeleton_init(&[]) };
	let mut rig = Rig::new(FakeHost::new().with_fs(fs.clone()), init);
	let (shell, host, store) = rig.parts();
	let id = shell.submit(Script::command(src.as_bytes().to_vec()));
	while shell.ops() < MAX_OPS {
		match advance_or_blocked(shell, host, store, id, STEP) {
			Stop::Done(_) => {
				return Some((
					String::from_utf8_lossy(&host.stdout.bytes()).into_owned(),
					String::from_utf8_lossy(&host.stderr.bytes()).into_owned(),
				));
			},
			Stop::Yield => {},
			Stop::Blocked => {
				if !host.fire_next_timer() {
					wait_runnable(&shell.control());
				}
			},
			Stop::Paused => panic!("`{src}`: paused"),
		}
	}
	None
}

/// Each row: its name (the file its substitution writes, if any), its
/// code, and what zsh 5.9 prints with an empty command table and with one
/// an earlier command filled (`: ${#commands}`), on a tree like [`world`].
const ROWS: [(&str, &str, &str, &str); 36] = [
	(
		"quoted",
		r#"echo $commands[ls] "$(echo x >> /runs/quoted; echo hi)"; print ok"#,
		"/bin1/ls hi\nok\n",
		"/bin1/ls hi\nok\n",
	),
	("set", "echo ${+commands[ls]} $(echo x >> /runs/set; echo hi)", "1 hi\n", "1 hi\n"),
	(
		"assign",
		"x=${commands[ls]}:$(echo x >> /runs/assign; echo hi); print -r -- $x",
		"/bin1/ls:hi\n",
		"/bin1/ls:hi\n",
	),
	(
		"string",
		r#"echo "ls is ${commands[ls]} at $(echo x >> /runs/string; echo 2027)""#,
		"ls is /bin1/ls at 2027\n",
		"ls is /bin1/ls at 2027\n",
	),
	(
		"arith",
		"(( $+commands[ls] + $(echo x >> /runs/arith; echo 1) )); print st=$?",
		"st=0\n",
		"st=0\n",
	),
	(
		"twice",
		"echo $commands[ls] $commands[cat] $(echo x >> /runs/twice; echo hi)",
		"/bin1/ls /bin1/cat hi\n",
		"/bin1/ls /bin1/cat hi\n",
	),
	(
		"path",
		"echo $commands[ls] ${PATH::=/none} $commands[ls] $(echo x >> /runs/path; echo hi)",
		"/bin1/ls /none hi\n",
		"/bin1/ls /none hi\n",
	),
	(
		"pathscan",
		"echo ${+commands[ls]} ${PATH::=/none} ${#commands} $(echo x >> /runs/pathscan; echo hi)",
		"1 /none 0 hi\n",
		"1 /none 0 hi\n",
	),
	(
		"rehash",
		"rehash; echo $commands[ls] $(echo x >> /runs/rehash; echo hi)",
		"/bin1/ls hi\n",
		"/bin1/ls hi\n",
	),
	(
		"hashr",
		"hash -r; echo $commands[ls] $(echo x >> /runs/hashr; echo hi)",
		"/bin1/ls hi\n",
		"/bin1/ls hi\n",
	),
	(
		"exec",
		"setopt hashexecutablesonly; echo $commands[ls] ${+commands[notes]} ${+commands[sub]} \
		 ${#commands} $(echo x >> /runs/exec; echo hi)",
		"/bin1/ls 0 0 3 hi\n",
		"/bin1/ls 1 1 5 hi\n",
	),
	("empty", "PATH=; echo x$commands[ls]x $(echo x >> /runs/empty; echo hi)", "xx hi\n", "xx hi\n"),
	(
		"fails",
		"PATH=/none:$PATH; echo $commands[ls] $(echo x >> /runs/fails; echo hi)",
		"/bin1/ls hi\n",
		"/bin1/ls hi\n",
	),
	(
		"scan",
		"echo ${#commands} ${(k)+commands[tr]} $(echo x >> /runs/scan; echo hi)",
		"5 1 hi\n",
		"5 1 hi\n",
	),
	("read", "echo $commands[ls] $(< /etc/motd)", "/bin1/ls hello\n", "/bin1/ls hello\n"),
	(
		"equals",
		"echo =ls $commands[ls] $(echo x >> /runs/equals; echo hi)",
		"/bin1/ls /bin1/ls hi\n",
		"/bin1/ls /bin1/ls hi\n",
	),
	(
		"pathfill",
		"echo ${PATH::=/bin2} ${+commands[ls]} $(echo x >> /runs/pathfill; echo hi); hash",
		"/bin2 1 hi\nls=/bin2/ls\ntr=/bin2/tr\n",
		"/bin2 1 hi\nls=/bin2/ls\ntr=/bin2/tr\n",
	),
	(
		"hashlistall",
		"echo ${PATH::=/bin2} ${+commands[ls]} $(echo x >> /runs/hashlistall; echo hi); unsetopt \
		 hashlistall; echo ${+commands[tr]}",
		"/bin2 1 hi\n1\n",
		"/bin2 1 hi\n1\n",
	),
	(
		"listing",
		"zmodload zsh/mapfile; cd /bin2; echo ${+commands[ls]} $(: > /bin2/new; echo x >> \
		 /runs/listing) ${(ok)mapfile}",
		"1 ls new tr\n",
		"1 ls new tr\n",
	),
	(
		"math",
		"cat=40; (( y = commands[nosuch] + $# )); print y=$y st=$?",
		"y=0 st=1\n",
		"y=0 st=1\n",
	),
	(
		"mathfor",
		"cat=40; for (( i = commands[nosuch] + $#; i < 1; i++ )); do print i=$i; done",
		"i=0\n",
		"i=0\n",
	),
	(
		"mathonce",
		"cat=40; n=0; (( n++, y = commands[nosuch] + $(echo x >> /runs/mathonce; echo 0) )); print \
		 n=$n y=$y",
		"n=1 y=0\n",
		"n=1 y=0\n",
	),
	("mathplain", "n=0; (( n++, y = commands[nosuch] )); print n=$n y=$y", "n=1 y=0\n", "n=1 y=0\n"),
	("mathunset", "unset m; (( m += 2, y = commands[nosuch] )); print m=$m", "m=2\n", "m=2\n"),
	(
		"mathinteger",
		"integer k=3; (( k *= 2, y = commands[nosuch] )); print k=$k; typeset -p k",
		"k=6\ntypeset -i k=6\n",
		"k=6\ntypeset -i k=6\n",
	),
	(
		"mathindex",
		"a=(10 20 30); i=1; (( y = a[i++] + commands[nosuch] )); print i=$i y=$y",
		"i=2 y=10\n",
		"i=2 y=10\n",
	),
	(
		"mathpath",
		"mf() { PATH=/bin2:/bin1 }; functions -M mf 0 0; echo ${+commands[ls]} $(( mf() )); echo \
		 $commands[ls] $commands[cat]; hash",
		"1 0\n/bin2/ls \
		 /bin1/cat\ncat=/bin1/cat\nls=/bin2/ls\nnotes=/bin1/notes\nsub=/bin1/sub\ntr=/bin2/tr\n",
		"1 0\n/bin2/ls \
		 /bin1/cat\ncat=/bin1/cat\nls=/bin2/ls\nnotes=/bin1/notes\nsub=/bin1/sub\ntr=/bin2/tr\n",
	),
	(
		"mathhashr",
		"mf() { hash -r }; functions -M mf 0 0; echo ${+commands[ls]} $(( mf() )); hash; echo \
		 $commands[cat]",
		"1 0\n/bin1/cat\n",
		"1 0\n/bin1/cat\n",
	),
	(
		"pathlater",
		"echo ${+commands[ls]} ${PATH::=/bin2:/bin1} $(echo x >> /runs/pathlater); echo \
		 $commands[ls] $commands[cat]; hash",
		"1 /bin2:/bin1\n/bin2/ls \
		 /bin1/cat\ncat=/bin1/cat\nls=/bin2/ls\nnotes=/bin1/notes\nsub=/bin1/sub\ntr=/bin2/tr\n",
		"1 /bin2:/bin1\n/bin2/ls \
		 /bin1/cat\ncat=/bin1/cat\nls=/bin2/ls\nnotes=/bin1/notes\nsub=/bin1/sub\ntr=/bin2/tr\n",
	),
	(
		"pathtwice",
		"echo ${PATH::=/bin2} ${+commands[ls]} ${PATH::=/bin2:/bin1} $(echo x >> /runs/pathtwice); \
		 hash; echo $commands[ls]",
		"/bin2 1 /bin2:/bin1\n/bin2/ls\n",
		"/bin2 1 /bin2:/bin1\n/bin2/ls\n",
	),
	(
		"traphashr",
		"trap 'hash -r' USR1; echo ${+commands[ls]} $(kill -USR1 $$; echo x >> /runs/traphashr) $(< \
		 /etc/motd); hash; echo $commands[cat]",
		"1 hello\n/bin1/cat\n",
		"1 hello\n/bin1/cat\n",
	),
	(
		"trappath",
		"trap 'PATH=/bin2:/bin1' USR1; echo ${+commands[ls]} $(kill -USR1 $$; echo x >> \
		 /runs/trappath) $(< /etc/motd); echo $commands[ls] $commands[cat]; hash",
		"1 hello\n/bin2/ls \
		 /bin1/cat\ncat=/bin1/cat\nls=/bin2/ls\nnotes=/bin1/notes\nsub=/bin1/sub\ntr=/bin2/tr\n",
		"1 hello\n/bin2/ls \
		 /bin1/cat\ncat=/bin1/cat\nls=/bin2/ls\nnotes=/bin1/notes\nsub=/bin1/sub\ntr=/bin2/tr\n",
	),
	("condeq", "[[ 0 -eq commands[nosuch] ]] && echo yes; echo end", "yes\nend\n", "yes\nend\n"),
	(
		"condfunc",
		"f() { [[ 0 -eq commands[nosuch] ]] && echo yes; echo end }; f; echo after",
		"yes\nend\nafter\n",
		"yes\nend\nafter\n",
	),
	(
		"condsub",
		"[[ commands[nosuch] -lt 1 && $(echo x >> /runs/condsub; echo 2) -eq 2 ]] && echo both; \
		 echo end",
		"both\nend\n",
		"both\nend\n",
	),
	("condassign", "k=3; [[ 'k *= 2' -eq 'y = commands[nosuch]' ]]; echo k=$k", "k=6\n", "k=6\n"),
];

/// Every row ends, prints zsh's output and runs its substitution once:
/// with an empty command table and a filled one, with every file-system
/// answer at once and with every answer pending first.
#[test]
fn a_commands_read_beside_a_parked_word_replays_in_order() {
	let mut got = Vec::new();
	let mut want = Vec::new();
	for p_pending in [0.0, 1.0] {
		for (row, code, empty, filled) in ROWS {
			for (table, pre, out) in [("empty", "", empty), ("filled", ": ${#commands}; ", filled)] {
				let fs = world(p_pending);
				let src = format!("PATH=/bin1:/bin2\n{pre}{code}");
				let ran = run_bounded(&fs, &src, false);
				let subs = usize::from(code.contains("/runs/"));
				got.push((p_pending, row, table, ran, runs(&fs, row)));
				want.push((p_pending, row, table, Some((out.to_owned(), String::new())), subs));
			}
		}
	}
	assert_eq!(
		got, want,
		"(p_pending, row, table, Some((stdout, stderr)) or None if not done, runs)"
	);
}

/// Rows whose arithmetic parks after an assignment (the `$commands` read
/// fills the empty command table), with what zsh 5.9 prints on stdout and
/// stderr: a warning the assignment gives is printed once, in order with
/// an error and with what a math function prints before it (`2>&1`), and
/// a trap that comes while the fill waits, the window where the assignment
/// is put back, sees the state before the expression, as in zsh. Only an
/// empty table parks there; with a filled one the trap runs after the
/// command. A math function called after an assignment is refused, so it
/// cannot print between two warnings.
const SEEN: [(&str, &str, &str, &str); 11] = [
	("letcount", "k=3; let 'k *= 2' 'y = commands[nosuch]'; echo k=$k", "k=6\n", ""),
	(
		"letwarn",
		"setopt warncreateglobal; f() { let 'nv = 1' 'y = commands[nosuch]' 'nw = 2' }; f; echo \
		 nv=$nv nw=$nw",
		"nv=1 nw=2\n",
		"f: numeric parameter nv created globally in function f\nf: numeric parameter y created \
		 globally in function f\nf: numeric parameter nw created globally in function f\n",
	),
	(
		"warnmath",
		"setopt warncreateglobal; f() { (( nv = 1, y = commands[nosuch] )) }; f; echo nv=$nv",
		"nv=1\n",
		"f: numeric parameter nv created globally in function f\nf: numeric parameter y created \
		 globally in function f\n",
	),
	(
		"warncount",
		"setopt warncreateglobal; f() { (( nv++, y = commands[nosuch] )) }; f; echo nv=$nv",
		"nv=1\n",
		"f: numeric parameter nv created globally in function f\nf: numeric parameter y created \
		 globally in function f\n",
	),
	(
		"warnerror",
		"setopt warncreateglobal; f() { (( nv = 1, y = commands[nosuch], 1/0 )) }; f 2>&1; echo \
		 nv=$nv y=$y",
		"f: numeric parameter nv created globally in function f\nf: numeric parameter y created \
		 globally in function f\nf: division by zero\nnv=1 y=0\n",
		"",
	),
	(
		"warnmathfunc",
		"mp() { echo mp }; functions -M mp 0 0; setopt warncreateglobal; f() { (( mp(), nv = 1, y = \
		 commands[nosuch] )) }; f 2>&1; echo nv=$nv",
		"mp\nf: numeric parameter nv created globally in function f\nf: numeric parameter y created \
		 globally in function f\nnv=1\n",
		"",
	),
	(
		"warnplain",
		"setopt warncreateglobal; f() { (( nv = 1 )) }; f; echo nv=$nv",
		"nv=1\n",
		"f: numeric parameter nv created globally in function f\n",
	),
	(
		"warnsub",
		"setopt warncreateglobal; f() { (( nv = $(echo x >> /runs/warnsub; echo 1) )) }; f; echo \
		 nv=$nv",
		"nv=1\n",
		"f: numeric parameter nv created globally in function f\n",
	),
	(
		"warnredo",
		"setopt warncreateglobal; f() { : ${nv::=1} $(echo x >> /runs/warnredo) }; f; echo nv=$nv",
		"nv=1\n",
		"f: scalar parameter nv created globally in function f\n",
	),
	(
		"trapsub",
		"trap 'echo trap n=$n' USR1; n=0; (( n++, y = commands[nosuch] + $(echo x >> /runs/trapsub; \
		 kill -USR1 $$; echo 0) )); echo end n=$n",
		"trap n=0\nend n=1\n",
		"",
	),
	(
		"trapjob",
		"trap 'echo trap n=$n' USR1; { kill -USR1 $$ } & n=0; (( n++, y = commands[nosuch] + $(echo \
		 x >> /runs/trapjob; echo 0) )); echo end n=$n; wait",
		"trap n=0\nend n=1\n",
		"",
	),
];

/// Every row of [`SEEN`] ends, prints what zsh prints on both streams and
/// runs its substitution once, with every file-system answer at once and
/// with every answer pending first.
#[test]
fn what_a_parked_assignment_shows_is_shown_once() {
	let mut got = Vec::new();
	let mut want = Vec::new();
	for p_pending in [0.0, 1.0] {
		for (row, code, out, err) in SEEN {
			let fs = world(p_pending);
			let ran = run_bounded(&fs, &format!("PATH=/bin1:/bin2\n{code}"), false);
			let subs = usize::from(code.contains("/runs/"));
			got.push((p_pending, row, ran, runs(&fs, row)));
			want.push((p_pending, row, Some((out.to_owned(), err.to_owned())), subs));
		}
	}
	assert_eq!(got, want, "(p_pending, row, Some((stdout, stderr)) or None if not done, runs)");
}
