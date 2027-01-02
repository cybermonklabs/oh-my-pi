//! Signal parsing and `kill` behavior at the virtual-process boundary.

use std::{
	io,
	sync::{
		Arc,
		atomic::{AtomicU32, Ordering},
	},
	task::{Context, Poll},
};

use crate::{
	bash::{
		EngineConfig, ExitStatus, ExtProc, ModeId, Platform, Script, ShellInit, SigSet, Signal,
		SpawnSpec,
	},
	testkit::{FakeHost, Fault, Rig, run_script},
};

/// Run `src` as `zsh -c src` on a `platform` engine: stdout, stderr.
fn zsh_on(platform: Platform, src: &str) -> (String, String) {
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..ShellInit::default() };
	let cfg = EngineConfig { platform, ..EngineConfig::default() };
	let mut rig = Rig::with_config(FakeHost::new(), init, cfg);
	rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
	)
}

/// zsh's signal names on Linux, as its build makes them from glibc's
/// headers (`Src/signames1.awk`, `Src/signames2.awk`): zsh prefers `POLL`
/// to `IO` for 29 and, after 5.9 (zsh-users/zsh@6d40d9b6), `ABRT` to
/// `IOT` for 6. (zsh 5.9 against glibc 2.32 or later, which defines
/// `SIGIOT` first, has `IOT` there.)
const LINUX_SIGNALS: &str = "EXIT HUP INT QUIT ILL TRAP ABRT BUS FPE KILL USR1 SEGV USR2 PIPE \
                             ALRM TERM STKFLT CHLD CONT STOP TSTP TTIN TTOU URG XCPU XFSZ VTALRM \
                             PROF WINCH POLL PWR SYS ZERR DEBUG";

/// zsh 5.9's signal names on macOS: Darwin's `sys/signal.h` defines
/// `SIGABRT` 6 before `SIGIOT` (`SIGABRT`), `SIGEMT` 7, `SIGIO` 23 and
/// `SIGPOLL` only for strict POSIX, so the same build steps give these.
const MACOS_SIGNALS: &str = "EXIT HUP INT QUIT ILL TRAP ABRT EMT FPE KILL BUS SEGV SYS PIPE ALRM \
                             TERM URG STOP TSTP CONT CHLD TTIN TTOU IO XCPU XFSZ VTALRM PROF \
                             WINCH INFO USR1 USR2 ZERR DEBUG";

/// `$signals`, `kill -l` and `trap` name the signals as zsh after 5.9 does
/// on Linux; zsh's alternate names (`CLD`, `IO`, `IOT`) are taken as
/// input, and a trap set under one lists under it (`alt_sigs`,
/// `ZSIG_ALIAS`; zsh 5.9, whose own name for 6 is `IOT`, lists `IOT` too).
#[test]
fn zsh_names_the_signals_on_linux() {
	let (out, err) = zsh_on(
		Platform::Linux,
		"print -r -- $signals; kill -l; kill -l 6 29 17; kill -l IOT POLL IO CLD iot ABRT; print \
		 st=$?; trap 'print x' IOT; trap 'print y' POLL; trap; trap - ABRT POLL; trap; print st=$?",
	);
	let kill_l = LINUX_SIGNALS
		.strip_prefix("EXIT ")
		.and_then(|s| s.strip_suffix(" ZERR DEBUG"))
		.unwrap();
	assert_eq!(
		(out, err.as_str()),
		(
			format!(
				"{LINUX_SIGNALS}\n{kill_l}\nABRT\nPOLL\nCHLD\n6\n29\n29\n17\n6\n6\nst=0\ntrap -- \
				 'print x' IOT\ntrap -- 'print y' POLL\nst=0\n"
			),
			""
		)
	);
}

/// On macOS zsh's names are the signals' own: 6 is `ABRT`, 23 `IO`, and
/// after 5.9 `IOT` is a second name of `ABRT` there too.
#[test]
fn zsh_names_the_signals_on_macos() {
	let (out, err) = zsh_on(Platform::MacOs, "print -r -- $signals; kill -l 6 23 ABRT IO IOT");
	assert_eq!((out, err.as_str()), (format!("{MACOS_SIGNALS}\nABRT\nIO\n6\n23\n6\n"), ""));
}

/// A `TRAPNAL` function named by zsh's name of a signal on Linux
/// (`TRAPABRT`) or one of its alternates (`TRAPIOT`, `TRAPIO` for `POLL`)
/// is the signal's trap: the signal sent to the shell calls it with the
/// number.
#[test]
fn a_trapnal_function_is_found_by_zshs_names_on_linux() {
	let (out, err) = zsh_on(
		Platform::Linux,
		"TRAPABRT() { print abrt $1 }; kill -ABRT $$; TRAPIOT() { print iot $1 }; kill -IOT $$; \
		 TRAPIO() { print io $1 }; kill -POLL $$; print st=$?",
	);
	assert_eq!((out.as_str(), err.as_str()), ("abrt 6\niot 6\nio 29\nst=0\n", ""));
}

#[test]
fn signal_specs_follow_the_configured_platform() {
	assert_eq!(Signal::parse_spec(b"SIGUSR1", Platform::Linux), Some(Signal::Usr1));
	assert_eq!(Signal::parse_spec(b"10", Platform::Linux), Some(Signal::Usr1));
	assert_eq!(Signal::parse_spec(b"30", Platform::MacOs), Some(Signal::Usr1));
	assert_eq!(Signal::parse_spec(b"10", Platform::MacOs), Some(Signal::Bus));
	assert_eq!(Signal::parse_spec(b"sigusr1", Platform::MacOs), Some(Signal::Usr1));
	assert_eq!(Signal::parse_spec(b"EMT", Platform::MacOs), Some(Signal::Emt));
	assert_eq!(Signal::parse_spec(b"EMT", Platform::Linux), None);
	assert_eq!(Signal::parse_spec(b"STKFLT", Platform::Linux), Some(Signal::Stkflt));
	assert_eq!(Signal::parse_spec(b"STKFLT", Platform::MacOs), None);
	assert_eq!(Signal::parse_spec(b"0", Platform::Linux), None);
	assert_eq!(Signal::parse_spec(b"BOGUS", Platform::Linux), None);
}

#[test]
fn realtime_names_numbers_and_sets_are_platform_specific() {
	for n in 34..=64 {
		let signal = Signal::from_number(n, Platform::Linux).unwrap();
		assert_eq!(signal.number(Platform::Linux), n);
		assert_eq!(
			Signal::parse_spec(format!("RTMIN+{}", n - 34).as_bytes(), Platform::Linux),
			Some(signal)
		);
		assert_eq!(
			Signal::parse_spec(format!("SIGRTMAX-{}", 64 - n).as_bytes(), Platform::Linux),
			Some(signal)
		);
		assert_eq!(Signal::from_number(n, Platform::MacOs), None);
	}
	assert_eq!(Signal::parse_spec(b"RTMIN+31", Platform::Linux), None);
	assert_eq!(Signal::parse_spec(b"RTMAX-31", Platform::Linux), None);
	assert_eq!(Signal::parse_spec(b"RTMAX", Platform::MacOs), None);
	assert_eq!(Signal::parse_spec(b"RTMIN", Platform::Windows), None);
	let set = SigSet::EMPTY.with(Signal::Rtmin).with(Signal::Rtmax);
	assert!(set.contains(Signal::Rtmin));
	assert!(set.contains(Signal::Rtmax));
	assert!(!set.without(Signal::Rtmax).contains(Signal::Rtmax));
}

#[cfg(target_os = "linux")]
#[test]
fn realtime_kill_lists_and_delivers_on_virtual_bus() {
	let result = run_script(
		FakeHost::new(),
		b"trap 'echo trapped' RTMAX; kill -s RTMIN+30 $$; kill -l 64; kill -l RTMAX-30",
		&[],
		Fault::None,
	);
	assert_eq!(result.stdout, b"trapped\nRTMAX\n34\n");
	assert_eq!(result.status, 0);
}

#[test]
fn kill_checks_self_and_rejects_bad_targets_and_signals() {
	let result = run_script(
		FakeHost::new(),
		b"kill -0 $$; echo $?; kill -BOGUS $$; echo $?; kill -0 not-a-pid; echo $?",
		&[],
		Fault::None,
	);
	assert_eq!(result.stdout, b"0\n1\n1\n");
	assert_eq!(result.status, 0);
}

#[test]
fn kill_accepts_attached_signal_options() {
	let result = run_script(FakeHost::new(), b"trap 'echo term' TERM; kill -sTERM $$; kill -n15 $$; kill -nBAD $$; echo $?; kill -sBAD $$; echo $?", &[], Fault::None);
	assert_eq!(result.stdout, b"term\nterm\n1\n1\n");
	assert_eq!(result.status, 0);
}

#[test]
fn kill_lists_signal_names_and_exit_statuses() {
	let result =
		run_script(FakeHost::new(), b"kill -l TERM; kill -l 15; kill -l 143", &[], Fault::None);
	assert_eq!(result.stdout, b"15\nTERM\nTERM\n");
	assert_eq!(result.status, 0);
}

#[test]
fn kill_numbered_job_terminates_its_pipeline_after_snapshot() {
	for fault in [Fault::None, Fault::Snapshot { every: 17 }] {
		let mut host = FakeHost::new();
		host.countdown("hold", 10_000, 0);
		host.countdown("delay", 4, 0);
		let result = run_script(
			host,
			b"hold | hold & p=$!; delay; kill -KILL %1; wait \"$p\"; echo status=$?",
			&[],
			fault,
		);
		assert_eq!(result.stdout, b"status=137\n", "{fault:?}");
		assert_eq!(result.status, 0, "{fault:?}");
	}
}

/// An external that exits with status 0 at its second poll: at the first
/// it wakes the shell and is not done, so the shell runs its other vprocs
/// before it takes the exit in, as a real program's run gives them time.
struct ExitsNext {
	polled: bool,
}

impl ExtProc for ExitsNext {
	fn pid(&self) -> u32 {
		78
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		if self.polled {
			return Poll::Ready(ExitStatus::Exited(0));
		}
		self.polled = true;
		cx.waker().wake_by_ref();
		Poll::Pending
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

/// A job `kill` ends while its pid is still to be decided (`kill`'s held
/// signal, so the job spawns no program) is one bash reaps as it waits for
/// the next foreground external, also when another external was reaped
/// before the `kill`: the plain `wait` then finds no job and reports none,
/// and `jobs` reports the job killed. The externals are the fake host's
/// ([`ExitsNext`]), so no clock or real process orders anything: the job
/// ends while the shell waits for the second one.
///
/// Failure mode: the held path marked the job unreaped without clearing
/// the flag that lets a reap skip its scan
/// ([`crate::bash::vm::proc::JobTable::mark_unreaped`]); after the first
/// external's reap the second one's skipped the job, so the `wait` waited
/// for it and printed its notice, and `jobs` listed nothing.
#[test]
fn a_held_kill_is_reaped_by_the_next_foreground_external() {
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	let mut found = Vec::new();
	for (job, text) in [(":", ":"), ("f", "f"), ("read -r x </dev/null", "read -r x < /dev/null")] {
		let spawns = Arc::new(AtomicU32::new(0));
		let counted = Arc::clone(&spawns);
		let host = FakeHost::new().with_spawner(Box::new(move |_: SpawnSpec<'_>| {
			counted.fetch_add(1, Ordering::Relaxed);
			Ok(Box::new(ExitsNext { polled: false }) as Box<dyn ExtProc>)
		}));
		let src = format!(
			"f() {{ /x/true; }}; /x/true; {job} & kill -KILL %1; /x/true; wait; echo \"w=$?\"; jobs; \
			 echo end"
		);
		let result = run_script(host, src.as_bytes(), &[], Fault::None);
		// Two spawns: the foreground externals, and no program of the job's.
		let got = (
			String::from_utf8_lossy(&result.stdout).into_owned(),
			String::from_utf8_lossy(&result.stderr).into_owned(),
			result.status,
			spawns.load(Ordering::Relaxed),
		);
		let want = (format!("w=0\n[1]+  {killed:<27}{text}\nend\n"), String::new(), 0, 2);
		if got != want {
			found.push(format!("`{src}`\n  want: {want:?}\n  got:  {got:?}"));
		}
	}
	assert!(found.is_empty(), "{}", found.join("\n"));
}

#[test]
fn kill_signals_root_from_a_background_vproc() {
	let result = run_script(
		FakeHost::new(),
		b"trap 'echo trapped' USR1; (kill -s USR1 $$) & wait; echo done",
		&[],
		Fault::None,
	);
	assert_eq!(result.stdout, b"trapped\ndone\n");
	assert_eq!(result.status, 0);
}
