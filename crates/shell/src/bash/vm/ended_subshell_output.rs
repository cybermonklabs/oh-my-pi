use std::{
	io::Read as _,
	os::unix::net::UnixStream,
	task::{Context, Wake},
	time::{Duration, Instant},
};

use super::*;
use crate::testkit::{FakeHost, Rig, fault::skeleton_init};

/// A shell whose fd 2 is a socket, which its `StdFile` writes on its
/// writer thread; and the socket's other end.
fn shell_with_stderr_on_a_thread() -> (Rig, UnixStream) {
	let mut rig = Rig::new(FakeHost::default(), skeleton_init(&[]));
	let (ours, peer) = UnixStream::pair().unwrap();
	peer
		.set_read_timeout(Some(Duration::from_secs(10)))
		.unwrap();
	let file = crate::sys::StdFile::new(std::fs::File::from(std::os::fd::OwnedFd::from(ours)));
	rig.shell().procs[0]
		.fds
		.set(2, Some(FdRef::open(Box::new(file), FdOrigin::Host)));
	(rig, peer)
}

/// Step until the shell blocks or the run ends, at most 1,000 steps: the
/// run's status when it ended.
fn step_until_blocked_or_done(rig: &mut Rig) -> Option<i32> {
	for _ in 0..1_000 {
		let (shell, host, store) = rig.parts();
		match shell.step(&mut Cx { host, store }, Budget::default()) {
			Step::Blocked => return None,
			Step::Done { status, .. } => return Some(status),
			_ => {},
		}
	}
	panic!("the shell neither blocked nor ended its run within 1,000 steps");
}

/// The socket's other end, read up to and with the first newline (each
/// read bounded by the socket's 10 s timeout).
fn read_line(peer: &mut UnixStream) -> String {
	let mut got = Vec::new();
	let mut byte = [0u8; 1];
	while !got.ends_with(b"\n") {
		match peer.read(&mut byte) {
			Ok(1) => got.push(byte[0]),
			Ok(_) => break,
			Err(e) => panic!("reading fd 2: {e}, after {:?}", String::from_utf8_lossy(&got)),
		}
	}
	String::from_utf8_lossy(&got).into_owned()
}

/// Submit `script` with the writer threads held, and step until the shell
/// blocks: the run must not end while fd 2's message is held, and a
/// subshell of it is still there. `edit` changes the shell then. Also the
/// kernel's wake count just before the threads are let go: the thread's
/// wake can come as soon as they are.
fn run_until_held(script: &[u8], edit: impl FnOnce(&mut Rig)) -> (Rig, UnixStream, u64) {
	let (mut rig, peer) = shell_with_stderr_on_a_thread();
	let held = crate::sys::hold_writers();
	rig.shell().submit(Script::command(script.to_vec()));
	assert_eq!(
		step_until_blocked_or_done(&mut rig),
		None,
		"the run ended while its message to fd 2 was held"
	);
	assert!(
		rig.shell().procs.iter().any(|p| p.transient),
		"no subshell left while its message to fd 2 was held"
	);
	edit(&mut rig);
	let before = rig.shell().k.ctl.wakes();
	drop(held);
	(rig, peer, before)
}

/// Let fd 2's line out (it ends with `message`), wait for the writer
/// thread's wake past `before` (it marks the chunk done, then wakes the
/// kernel), then step: the run must end without the shell blocking, since
/// nothing it waits for is left. Its status and stdout.
fn finish_after_the_line(
	(mut rig, mut peer, before): (Rig, UnixStream, u64),
	message: &str,
) -> (i32, String) {
	let line = read_line(&mut peer);
	assert!(line.ends_with(message), "fd 2 got {line:?}, not a line ending {message:?}");
	let deadline = Instant::now() + Duration::from_secs(10);
	while rig.shell().k.ctl.wakes() == before {
		assert!(Instant::now() < deadline, "DEADLINE: the writer thread did not wake the kernel");
		std::thread::sleep(Duration::from_millis(1));
	}
	for _ in 0..1_000 {
		let (shell, host, store) = rig.parts();
		match shell.step(&mut Cx { host, store }, Budget::default()) {
			Step::Done { status, .. } => {
				return (status, String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned());
			},
			Step::Blocked => panic!(
				"the shell blocked with fd 2's line out and nothing left to wait for: the ended \
				 subshell was never reaped (stdout {:?})",
				String::from_utf8_lossy(&rig.host.stdout.bytes())
			),
			_ => {},
		}
	}
	panic!("the run did not end within 1,000 steps of fd 2's line going out");
}

/// A fatal expansion error in a subshell, a command substitution and a
/// background job: each ends once its message is out, with bash's status.
#[test]
fn a_fatal_message_held_by_the_writer_thread_ends_its_subshell_once_out() {
	crate::sys::in_blocking_writer_process(
		concat!(
			module_path!(),
			"::a_fatal_message_held_by_the_writer_thread_ends_its_subshell_once_out"
		),
		|| {
			for script in [
				&b"( : ${x:?u} ); echo \"st=$?\""[..],
				b"v=$(: ${x:?u}); echo \"st=$?\"",
				b"( : ${x:?u} ) & wait $!; echo \"st=$?\"",
			] {
				let held = run_until_held(script, |_| {});
				let got = finish_after_the_line(held, "line 1: x: u\n");
				assert_eq!(got, (0, "st=1\n".to_owned()), "{}", String::from_utf8_lossy(script));
			}
		},
	);
}

/// The control: a subshell's write that is not its last op (`echo e >&2`
/// settles before the subshell goes on) ended before the fix and still
/// does, once its line is out and not before.
#[test]
fn a_subshells_write_that_is_not_its_last_op_ends_it_once_out() {
	crate::sys::in_blocking_writer_process(
		concat!(module_path!(), "::a_subshells_write_that_is_not_its_last_op_ends_it_once_out"),
		|| {
			let held = run_until_held(b"( echo e >&2 ); echo \"st=$?\"", |_| {});
			assert_eq!(finish_after_the_line(held, "e\n"), (0, "st=0\n".to_owned()));
		},
	);
}

/// A signal trap pending in a subshell that has ended and only waits for
/// its message to go out does not run there: the vproc's turns are for
/// the message alone, as bash's child, gone, runs nothing.
#[test]
fn an_ended_subshells_pending_trap_does_not_run() {
	crate::sys::in_blocking_writer_process(
		concat!(module_path!(), "::an_ended_subshells_pending_trap_does_not_run"),
		|| {
			let held =
				run_until_held(b"( trap 'echo trapped' USR1; : ${x:?u} ); echo \"st=$?\"", |rig| {
					let p = rig
						.shell()
						.procs
						.iter_mut()
						.find(|p| p.transient)
						.expect("the subshell");
					p.pending_traps = p.pending_traps.with(Signal::Usr1);
				});
			assert_eq!(finish_after_the_line(held, "line 1: x: u\n"), (0, "st=1\n".to_owned()));
		},
	);
}

/// Wakes the test's thread, which parks while the shell is blocked.
struct Unpark(std::thread::Thread);

impl Wake for Unpark {
	fn wake(self: Arc<Self>) {
		self.0.unpark();
	}
}

/// A cancel (`TERM`) while an ended subshell's message is held starts no
/// trap in that subshell: it has no code left to run one in, and is ended
/// with the run. The cancelled run's end is reported before any other
/// vproc runs again, so the shell is stepped on until it idles: a trap
/// started in the subshell would run then. The shell idles only once its
/// own writes to fd 2 are out, and they wait for the writer thread, which
/// marks the subshell's line done and wakes the kernel only after the line
/// is in the socket, so after the test may have read it: while the shell
/// is blocked, the test waits for that wake
/// ([`ControlHandle::poll_runnable`]), as a host does, and fails if the
/// shell has not idled within `IDLE_BOUND` of the line, or within
/// `WORK_BOUND` steps that did not block.
#[test]
fn a_cancel_runs_no_trap_in_an_ended_subshell() {
	/// From fd 2's line to the idle shell. Measured with this loop on
	/// gVisor and runc, as uid 1000 and as root, idle and beside 64 busy
	/// loops, alone and in the whole lib binary: at most 96.14 ms (runc,
	/// 64 busy loops). 10 s is over 100 times that and well inside the
	/// 240 s a test gets in `.config/nextest.toml`.
	const IDLE_BOUND: Duration = Duration::from_secs(10);
	/// The shell's own work from fd 2's line to the idle shell, in steps
	/// that did not block: a step that only finds the shell waiting for the
	/// writer thread is not counted, so the bound does not depend on when
	/// that thread runs, and a shell that spins in place of ending the
	/// cancelled run fails here long before `IDLE_BOUND`.
	const WORK_BOUND: u32 = 1_000;
	crate::sys::in_blocking_writer_process(
		concat!(module_path!(), "::a_cancel_runs_no_trap_in_an_ended_subshell"),
		|| {
			let (mut rig, mut peer, _) =
				run_until_held(b"( trap 'echo trapped' TERM; : ${x:?u} ); echo \"st=$?\"", |rig| {
					rig.shell().k.ctl.request_cancel(Signal::Term);
				});
			let line = read_line(&mut peer);
			assert!(line.ends_with("line 1: x: u\n"), "fd 2 got {line:?}");
			let deadline = Instant::now() + IDLE_BOUND;
			let ctl = rig.shell().control();
			let waker = Waker::from(Arc::new(Unpark(std::thread::current())));
			let mut cx = Context::from_waker(&waker);
			let (mut ended, mut working) = (false, 0u32);
			loop {
				let (shell, host, store) = rig.parts();
				let step = shell.step(&mut Cx { host, store }, Budget::default());
				assert!(
					Instant::now() < deadline,
					"the cancelled run did not end and idle within {IDLE_BOUND:?} of fd 2's line"
				);
				match step {
					Step::Idle => break,
					Step::Blocked => {
						while ctl.poll_runnable(&mut cx).is_pending() {
							let left = deadline.saturating_duration_since(Instant::now());
							assert!(
								!left.is_zero(),
								"the cancelled run did not end and idle within {IDLE_BOUND:?} of fd 2's \
								 line: the shell stayed blocked"
							);
							std::thread::park_timeout(left);
						}
					},
					step => {
						ended |= matches!(step, Step::Done { .. });
						working += 1;
						assert!(
							working < WORK_BOUND,
							"the cancelled run did not end and idle within {WORK_BOUND} steps that did \
							 not block"
						);
					},
				}
			}
			assert!(ended, "the shell idled before it reported the cancelled run's end");
			let out = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
			assert!(!out.contains("trapped"), "a trap ran in the ended subshell: stdout {out:?}");
		},
	);
}
