//! What the root of a script leaves running once its process ended
//! ([`Shell::leave`]): the work goes on without the root, as the processes
//! a real shell forked go on once it exited. A signal from outside is then
//! the process group's, and each job takes it by its own trap; `kill $$`
//! finds no such process; an image keeps that the root left; and work that
//! waits on a host callout is not handed to another process
//! ([`Shell::hand_over`]). The outputs are those of zsh 5.9 and bash 5.3.0
//! (bash 5.2.37 gives the same) for the same scripts, their jobs released
//! once the shell exited (`crates/shell/tests/root_end_outlived.rs` runs
//! them as processes).

use std::{
	future::Future,
	io,
	pin::Pin,
	sync::Arc,
	task::{Context, Poll, Waker},
	time::Duration,
};

use bstr::BString;
use parking_lot::Mutex;

use crate::{
	bash::{
		Budget, CallOutcome, Cx, ExitStatus, ExtProc, Lost, MemStore, ModeId, Script, Shell,
		ShellApi, ShellInit, SigTarget, Signal, SpawnFuture, SpawnSpec, Step, Vpid,
	},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// The engine calls of this suite that c7201da6 lacks, in one place.
mod head {
	use crate::bash::{Cx, Lost, Shell};

	/// [`Shell::leave`].
	pub fn leave(shell: &mut Shell) {
		shell.leave();
	}

	/// What [`Shell::hand_over`] lost, or `None` where it keeps the work in
	/// this process.
	pub fn hand_over(shell: &mut Shell, cx: &mut Cx<'_>) -> Option<Vec<Lost>> {
		shell
			.hand_over(cx)
			.expect("image the shell")
			.map(|(report, _)| report.lost)
	}
}

/// The file the work of each case waits for.
const RELEASE: &str = "/release";

/// The loop the work of each case waits in.
const WAIT: &str = "while [ ! -e /release ]; do :; done";

fn bash() -> ShellInit {
	skeleton_init(&[])
}

fn zsh() -> ShellInit {
	ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) }
}

/// Step `rig`'s shell at most `turns` times, or until nothing of it runs;
/// whether it ran out of turns.
fn step(rig: &mut Rig, turns: u32) -> bool {
	let (shell, host, store) = rig.parts();
	for _ in 0..turns {
		match shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default()) {
			Step::Idle => return false,
			Step::Blocked => {
				if !host.fire_next_timer() {
					std::thread::sleep(Duration::from_millis(1));
				}
			},
			Step::Paused => shell.control().resume(),
			Step::Call { call, .. } => panic!("no callout expected: {call:?}"),
			Step::Done { .. } | Step::Yield | Step::SuspendReady => {},
		}
	}
	true
}

/// Run `script` (`_W_` stands for [`WAIT`]) to the end of its root, which
/// then leaves; `between` acts on the rig; then release the work, let it
/// end, and give what the shell wrote.
fn left(init: ShellInit, script: &str, between: impl FnOnce(&mut Rig)) -> (String, String) {
	let mut rig = Rig::new(FakeHost::new(), init);
	let script = script.replace("_W_", WAIT);
	let status = rig.run(Script::command(script.into_bytes()), Fault::None);
	assert_eq!(status, 0, "the root ends with 0");
	head::leave(rig.shell());
	between(&mut rig);
	rig.host.fs.add_file(RELEASE, b"", 0o644);
	assert!(!step(&mut rig, 100_000), "the work ends once released");
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
	)
}

/// A `TERM` from outside to the shell, taken before the release, once
/// each job had turns enough to set its trap and wait: each then ends by
/// it, one by its trap's `exit`, the other of the signal.
fn term_from_outside(rig: &mut Rig) {
	assert!(step(rig, 200), "the work waits for its release");
	rig.shell()
		.control()
		.signal(SigTarget::Outside(Vpid(Vpid::BASE)), Signal::Term);
	assert!(!step(rig, 200), "the signal ends each job");
}

/// Two jobs, one trapping `TERM`.
const TWO_JOBS: &str =
	"{ trap 'echo A:term; exit 5' TERM; _W_; echo A:bg; } &\n{ _W_; echo B:bg; } &\necho main";

/// After the root left, a signal from outside reaches each job, as the
/// process group's reaches each process: the job that traps it runs its
/// trap, the other dies of it.
#[test]
fn an_outside_signal_reaches_each_job_once_the_root_left() {
	for init in [bash(), zsh()] {
		let ran = left(init, TWO_JOBS, term_from_outside);
		assert_eq!(ran, ("main\nA:term\n".to_owned(), String::new()));
	}
}

/// The same, with the shell imaged and restored once the root left: the
/// image keeps that it left.
#[test]
fn an_image_keeps_that_the_root_left() {
	for init in [bash(), zsh()] {
		let ran = left(init, TWO_JOBS, |rig| {
			rig.snapshot();
			term_from_outside(rig);
		});
		assert_eq!(ran, ("main\nA:term\n".to_owned(), String::new()));
	}
}

/// `kill $$` in a job once the root left: no such process, status 1.
#[test]
fn a_job_finds_the_root_that_left_gone() {
	let script = "{ _W_; kill $$; echo k=$?; } & echo main";
	let pid = FakeHost::new().pid;
	assert_eq!(
		left(bash(), script, |_| {}),
		("main\nk=1\n".to_owned(), format!("bash: line 1: kill: ({pid}) - No such process\n"))
	);
	assert_eq!(
		left(zsh(), script, |_| {}),
		("main\nk=1\n".to_owned(), format!("zsh:kill:1: kill {pid} failed: no such process\n"))
	);
}

/// Control: a job that ends by itself once released writes as it did
/// before the root's end changed anything.
#[test]
fn a_released_job_ends_by_itself() {
	for init in [bash(), zsh()] {
		let ran = left(init, "{ _W_; echo bg; } & echo main", |_| {});
		assert_eq!(ran, ("main\nbg\n".to_owned(), String::new()));
	}
}

/// Bring `shell` to a safepoint and ask it to hand its work over.
fn hand_over_at_a_safepoint(
	shell: &mut Shell,
	host: &mut FakeHost,
	store: &mut MemStore,
) -> Option<Vec<Lost>> {
	shell.control().request_suspend();
	loop {
		match shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default()) {
			Step::SuspendReady => break,
			Step::Idle => panic!("the work ended before the safepoint"),
			Step::Call { call, .. } => panic!("no callout expected: {call:?}"),
			_ => {},
		}
	}
	head::hand_over(shell, &mut Cx { host, store })
}

/// Work that waits for a host callout's answer stays in its process: the
/// callout's caller could answer no other.
#[test]
fn work_that_waits_for_a_callout_is_not_handed_over() {
	for init in [bash(), zsh()] {
		let mut host = FakeHost::new();
		host.tool(
			"hold",
			Arc::new(|_: &mut ShellApi<'_, '_>, _: &[BString]| -> CallOutcome {
				CallOutcome::Exit(0)
			}),
		);
		let mut rig = Rig::new(host, init);
		let (shell, host, store) = rig.parts();
		let run = shell.submit(Script::command(b"{ hold; echo bg; } & echo main".to_vec()));
		let mut done = false;
		let mut held = None;
		// The root may end before its job had a turn, as a real shell may
		// exit before its child ran: step on until the job called out.
		for _ in 0..10_000 {
			match shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default()) {
				Step::Done { run: r, status } if r == run => {
					assert_eq!(status, 0, "the root ends with 0");
					head::leave(shell);
					done = true;
				},
				Step::Call { id, .. } => held = Some(id),
				Step::Idle => panic!("the run ended unreported"),
				_ => {},
			}
			if done && held.is_some() {
				break;
			}
		}
		assert!(done, "the root ended");
		let held = held.expect("the job called out");
		assert_eq!(hand_over_at_a_safepoint(shell, host, store), None, "kept with its callout");
		shell.complete(held, CallOutcome::Exit(0));
		assert!(!step(&mut rig, 10_000), "the job ends once answered");
		assert_eq!(String::from_utf8_lossy(&rig.host.stdout.bytes()), "main\nbg\n");
	}
}

/// Control: work of shell code alone is handed over, losing nothing.
#[test]
fn work_of_shell_code_is_handed_over_whole() {
	for init in [bash(), zsh()] {
		let mut rig = Rig::new(FakeHost::new(), init);
		let script = format!("{{ {WAIT}; echo bg; }} & echo main");
		assert_eq!(rig.run(Script::command(script.into_bytes()), Fault::None), 0);
		head::leave(rig.shell());
		let (shell, host, store) = rig.parts();
		assert_eq!(
			hand_over_at_a_safepoint(shell, host, store),
			Some(Vec::new()),
			"handed over, nothing lost"
		);
		rig.host.fs.add_file(RELEASE, b"", 0o644);
		assert!(!step(&mut rig, 100_000), "the work ends once released");
		assert_eq!(String::from_utf8_lossy(&rig.host.stdout.bytes()), "main\nbg\n");
	}
}

/// The starts a fork's process was asked for: how many, and whether they
/// are answered yet (a start waits until then).
#[derive(Default)]
struct Starts {
	asked:   u32,
	answers: bool,
	waker:   Option<Waker>,
}

/// A start of a fork's program: it waits for [`Starts::answers`], then
/// gives a program that has exited with 7.
struct Start(Arc<Mutex<Starts>>);

impl Start {
	/// The starts are answered: wake the engine.
	fn answer(starts: &Mutex<Starts>) {
		let waker = {
			let mut starts = starts.lock();
			starts.answers = true;
			starts.waker.take()
		};
		if let Some(waker) = waker {
			waker.wake();
		}
	}
}

impl Future for Start {
	type Output = io::Result<Box<dyn ExtProc>>;

	fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
		let mut starts = self.0.lock();
		if !starts.answers {
			starts.waker = Some(cx.waker().clone());
			return Poll::Pending;
		}
		Poll::Ready(Ok(Box::new(Exited(7))))
	}
}

/// A program that has exited with a fixed status by the time it exists.
struct Exited(i32);

impl ExtProc for Exited {
	fn pid(&self) -> u32 {
		78
	}

	fn poll_wait(&mut self, _cx: &mut Context<'_>) -> Poll<ExitStatus> {
		Poll::Ready(ExitStatus::Exited(self.0))
	}

	fn signal(&mut self, _sig: Signal) -> io::Result<()> {
		Ok(())
	}

	fn stop(&mut self) -> io::Result<()> {
		Ok(())
	}

	fn cont(&mut self) -> io::Result<()> {
		Ok(())
	}
}

/// A start a fork's process was asked for may run its program before it
/// is answered: a safepoint neither drops it nor asks for it again, an
/// image loses it as a start ([`Lost::Start`], no pid: the work stays in
/// its process), no OS signal goes out for it, and the program is asked
/// for once.
#[test]
fn a_start_in_flight_is_asked_for_once() {
	for init in [bash(), zsh()] {
		let starts = Arc::new(Mutex::new(Starts::default()));
		let asked = Arc::clone(&starts);
		let host = FakeHost::new()
			.with_fork_processes()
			.with_spawn_future(Box::new(move |_: SpawnSpec<'_>| -> SpawnFuture {
				asked.lock().asked += 1;
				Box::pin(Start(Arc::clone(&asked)))
			}));
		let mut rig = Rig::new(host, init);
		let script = b"{ /fake/prog; echo st=$?; } & echo main".to_vec();
		assert_eq!(rig.run(Script::command(script), Fault::None), 0, "the root ends with 0");
		head::leave(rig.shell());
		assert!(step(&mut rig, 200), "the job waits for its start");
		assert_eq!(starts.lock().asked, 1, "the job asked for its program");
		let (shell, host, store) = rig.parts();
		let lost = hand_over_at_a_safepoint(shell, host, store);
		assert!(
			matches!(lost.as_deref(), Some([Lost::Start { .. }])),
			"an image loses the start in flight as a start: {lost:?}"
		);
		Start::answer(&starts);
		assert!(!step(&mut rig, 10_000), "the job ends once answered");
		assert_eq!(starts.lock().asked, 1, "the program was asked for once");
		assert_eq!(String::from_utf8_lossy(&rig.host.stdout.bytes()), "main\nst=7\n");
		assert!(rig.host.signalled.is_empty(), "OS signals went out: {:?}", rig.host.signalled);
	}
	// Control: an OS pid that no vproc has, signalled by `kill`, is seen.
	let mut rig = Rig::new(FakeHost::new(), bash());
	assert_eq!(rig.run(Script::command(b"kill -TERM 99999; :".to_vec()), Fault::None), 0);
	assert_eq!(rig.host.signalled, [(99999, Some(Signal::Term))], "the host sees a kill");
}

/// Run `script` (`_W_` stands for [`WAIT`]) until its root wrote `main`,
/// give it `sig` as `target` says, step it until its root ended, then
/// release the work and let it end: what the shell wrote, its lines
/// sorted (the jobs write once released, in either order), and the
/// signal the root died of.
fn alive(
	init: ShellInit,
	script: &str,
	target: SigTarget,
	sig: Signal,
) -> (Vec<String>, Option<i32>) {
	let mut rig = Rig::new(FakeHost::new(), init);
	let (shell, host, store) = rig.parts();
	let run = shell.submit(Script::command(script.replace("_W_", WAIT).into_bytes()));
	let mut sent = false;
	for _ in 0..100_000 {
		if !sent && host.stdout.bytes().starts_with(b"main\n") {
			shell.control().signal(target, sig);
			sent = true;
		}
		match shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default()) {
			Step::Done { run: r, .. } if r == run => break,
			Step::Idle => panic!("the run ended unreported"),
			Step::Blocked => {
				if !host.fire_next_timer() {
					std::thread::sleep(Duration::from_millis(1));
				}
			},
			Step::Paused => shell.control().resume(),
			Step::Call { call, .. } => panic!("no callout expected: {call:?}"),
			_ => {},
		}
	}
	assert!(sent, "the root wrote main");
	let died = shell.killed_by();
	head::leave(shell);
	rig.host.fs.add_file(RELEASE, b"", 0o644);
	assert!(!step(&mut rig, 100_000), "the work ends once released");
	let out = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
	let mut lines: Vec<String> = out.lines().map(str::to_owned).collect();
	lines.sort();
	(lines, died)
}

/// Two jobs, one trapping `TERM`, the root waiting for them.
const TWO_JOBS_WAITED: &str = "{ trap 'echo A:term; exit 5' TERM; _W_; echo A:bg; } &\n{ _W_; \
                               echo B:bg; } &\necho main; wait; echo after";

fn lines(text: &[&str]) -> Vec<String> {
	let mut lines: Vec<String> = text.iter().map(|&l| l.to_owned()).collect();
	lines.sort();
	lines
}

/// A signal to the shell's process group reaches each job beside the
/// root, as it reaches each process of a real shell's: the job that traps
/// it runs its trap, the other dies of it with the root.
#[test]
fn a_group_signal_reaches_each_job_while_the_root_lives() {
	for init in [bash(), zsh()] {
		let ran = alive(init, TWO_JOBS_WAITED, SigTarget::Group(Vpid(Vpid::BASE)), Signal::Term);
		assert_eq!(ran, (lines(&["main", "A:term"]), Some(15)));
	}
}

/// A signal to the shell's pid alone ends the root; the jobs go on.
#[test]
fn a_signal_to_the_pid_alone_leaves_the_jobs() {
	for init in [bash(), zsh()] {
		let ran = alive(init, TWO_JOBS_WAITED, SigTarget::Alone(Vpid(Vpid::BASE)), Signal::Term);
		assert_eq!(ran, (lines(&["main", "A:bg", "B:bg"]), Some(15)));
	}
}

/// Control: one the host could not tell apart is the root's, as before.
#[test]
fn an_untold_signal_is_the_roots_while_it_lives() {
	for init in [bash(), zsh()] {
		let ran = alive(init, TWO_JOBS_WAITED, SigTarget::Outside(Vpid(Vpid::BASE)), Signal::Term);
		assert_eq!(ran, (lines(&["main", "A:bg", "B:bg"]), Some(15)));
	}
}

/// The root's trap runs for the group's signal, and its `wait` ends; each
/// job dies of the signal by its default.
#[test]
fn a_group_signal_the_root_traps_still_reaches_the_jobs() {
	let script = format!("trap 'echo root:usr1' USR1\n{TWO_JOBS_WAITED}");
	for init in [bash(), zsh()] {
		let ran = alive(init, &script, SigTarget::Group(Vpid(Vpid::BASE)), Signal::Usr1);
		assert_eq!(ran, (lines(&["main", "root:usr1", "after"]), None));
	}
}

/// The host runs its sentinel while a job runs shell code beside the live
/// root ([`Shell::signal_work`]): not before the job, nor once the root
/// left.
#[test]
fn signal_work_is_a_job_of_shell_code_beside_the_live_root() {
	for init in [bash(), zsh()] {
		let mut rig = Rig::new(FakeHost::new(), init);
		assert!(!rig.shell().signal_work(), "no job yet");
		let script = format!("{{ {WAIT}; echo bg; }} & echo main");
		assert_eq!(rig.run(Script::command(script.into_bytes()), Fault::None), 0);
		assert!(rig.shell().signal_work(), "the job runs shell code");
		head::leave(rig.shell());
		assert!(!rig.shell().signal_work(), "the root left");
		rig.host.fs.add_file(RELEASE, b"", 0o644);
		assert!(!step(&mut rig, 100_000), "the work ends once released");
	}
}
