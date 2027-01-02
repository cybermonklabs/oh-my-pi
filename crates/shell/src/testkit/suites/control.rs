//! Control, restore and store-failure behaviour of the shell.

use std::{fmt::Write as _, sync::Arc};

use bstr::{BStr, BString};
use strum::IntoEnumIterator as _;

use crate::{
	bash::{
		Attrs, Budget, CallOutcome, Cx, Engine, EngineConfig, Incompatibility, JobId, MemStore,
		RestoreError, RestoreOpts, RunId, RunStdio, Script, Shell, ShellApi, ShellError, SigTarget,
		Signal, StateStore, Step, VarValue, Vpid, VprocSel,
		ir::IR_VERSION,
		os_pid_limit,
		store::{BlobSlot, Change, JobFact, Key, Record, Table, Var},
		zshopt::ZshOpt,
	},
	testkit::{
		FakeHost, Fault, Rig,
		fault::skeleton_init,
		run::{Stop, advance},
	},
};

/// Pin released bytes without adding a hashing dependency to the test crate.
fn fixture(bytes: &'static [u8], expected: &str) -> &'static [u8] {
	let mut hex = String::with_capacity(64);
	for byte in sha256(bytes) {
		let _ = write!(hex, "{byte:02x}");
	}
	assert_eq!(hex, expected, "a released engine's fixture changed");
	bytes
}

/// SHA-256 for the fixed store fixtures (FIPS 180-4, sections 5 and 6.2).
fn sha256(bytes: &[u8]) -> [u8; 32] {
	fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
		const K: [u32; 64] = [
			0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
			0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
			0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
			0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
			0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
			0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
			0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
			0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
			0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
			0xc67178f2,
		];
		let mut words = [0u32; 64];
		for (dst, src) in words.iter_mut().zip(block.as_chunks::<4>().0) {
			*dst = u32::from_be_bytes(*src);
		}
		for i in 16..64 {
			let x = words[i - 15];
			let y = words[i - 2];
			let s0 = x.rotate_right(7) ^ x.rotate_right(18) ^ (x >> 3);
			let s1 = y.rotate_right(17) ^ y.rotate_right(19) ^ (y >> 10);
			words[i] = words[i - 16]
				.wrapping_add(s0)
				.wrapping_add(words[i - 7])
				.wrapping_add(s1);
		}
		let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
		for (word, key) in words.into_iter().zip(K) {
			let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
			let choose = (e & f) ^ (!e & g);
			let t1 = h
				.wrapping_add(s1)
				.wrapping_add(choose)
				.wrapping_add(key)
				.wrapping_add(word);
			let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
			let majority = (a & b) ^ (a & c) ^ (b & c);
			let t2 = s0.wrapping_add(majority);
			(h, g, f, e, d, c, b, a) = (g, f, e, d.wrapping_add(t1), c, b, a, t1.wrapping_add(t2));
		}
		for (dst, word) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
			*dst = dst.wrapping_add(word);
		}
	}
	let mut state: [u32; 8] = [
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
		0x5be0cd19,
	];
	let (blocks, rest) = bytes.as_chunks::<64>();
	for block in blocks {
		compress(&mut state, block);
	}
	let mut end = [0u8; 128];
	end[..rest.len()].copy_from_slice(rest);
	end[rest.len()] = 0x80;
	let n = if rest.len() < 56 { 64 } else { 128 };
	end[n - 8..n].copy_from_slice(&(bytes.len() as u64).wrapping_mul(8).to_be_bytes());
	for block in end[..n].as_chunks::<64>().0 {
		compress(&mut state, block);
	}
	let mut digest = [0u8; 32];
	for (dst, word) in digest.as_chunks_mut::<4>().0.iter_mut().zip(state) {
		*dst = word.to_be_bytes();
	}
	digest
}

#[test]
fn fixture_hash_matches_sha256_vectors() {
	fixture(b"", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
	fixture(b"abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	fixture(
		b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
		"248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
	);
}

fn rig() -> Rig {
	Rig::new(FakeHost::new(), skeleton_init(&[]))
}

#[test]
fn cancel_kill_ends_every_run_and_the_shell_stays_usable() {
	let mut r = rig();
	let busy = r
		.shell()
		.submit(Script::command(&b"while true; do :; done"[..]));
	let small = Budget { max_ops: 50, max_ns: u64::MAX };
	let (shell, host, store) = r.parts();
	assert_eq!(advance(shell, host, store, busy, small), Stop::Yield);
	shell.control().cancel(Signal::Kill);
	assert_eq!(advance(shell, host, store, busy, small), Stop::Done(137));
	assert_eq!(r.run(Script::command(&b"echo after"[..]), Fault::None), 0);
	assert_eq!(r.host.stdout.bytes(), b"after\n");
}

/// A cancel of a root script spares the job an earlier root script started
/// (bash's interrupt reaches only the foreground job) when the host does not
/// mark its commands. When it does ([`Shell::start_command`]), an earlier
/// root script of the same command is no earlier work, and the cancel ends
/// its job too.
#[test]
fn a_cancel_spares_an_earlier_scripts_job_unless_the_host_marks_one_command() {
	let mut seen = Vec::new();
	for marked in [false, true] {
		let mut r = rig();
		if marked {
			r.shell().start_command();
		}
		let started = r.run(Script::command(&b"{ while :; do :; done; } & p=$!"[..]), Fault::None);
		assert_eq!(started, 0);
		let busy = r
			.shell()
			.submit(Script::command(&b"while :; do :; done"[..]));
		let small = Budget { max_ops: 50, max_ns: u64::MAX };
		let (shell, host, store) = r.parts();
		assert_eq!(advance(shell, host, store, busy, small), Stop::Yield);
		shell.control().cancel(Signal::Kill);
		let status = loop {
			match advance(shell, host, store, busy, Budget::default()) {
				Stop::Done(status) => break status,
				Stop::Yield => {},
				other => panic!("unexpected {other:?} after the cancel"),
			}
		};
		assert_eq!(status, 137);
		if marked {
			r.shell().start_command();
		}
		let probe = b"kill -0 \"$p\" 2>/dev/null && echo alive || echo gone";
		assert_eq!(r.run(Script::command(&probe[..]), Fault::None), 0);
		seen.push((marked, String::from_utf8_lossy(&r.host.stdout.bytes()).into_owned()));
	}
	assert_eq!(seen, [(false, "alive\n".to_owned()), (true, "gone\n".to_owned())]);
}

#[test]
fn virtual_term_signal_to_all_kills_like_bash() {
	let mut r = rig();
	let id = r
		.shell()
		.submit(Script::command(&b"while :; do :; done"[..]));
	let small = Budget { max_ops: 10, max_ns: u64::MAX };
	let (shell, host, store) = r.parts();
	assert_eq!(advance(shell, host, store, id, small), Stop::Yield);
	shell.control().signal(SigTarget::All, Signal::Term);
	assert_eq!(advance(shell, host, store, id, small), Stop::Done(143));
}

#[test]
fn pause_holds_until_resume() {
	let mut r = rig();
	let id = r.shell().submit(Script::command(&b"echo a; echo b"[..]));
	let (shell, host, store) = r.parts();
	shell.control().pause();
	for _ in 0..3 {
		let step = shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default());
		assert!(matches!(step, Step::Paused));
	}
	assert!(host.stdout.bytes().is_empty(), "nothing runs while paused");
	shell.control().resume();
	assert_eq!(advance(shell, host, store, id, Budget::default()), Stop::Done(0));
	assert_eq!(host.stdout.bytes(), b"a\nb\n");
}

#[test]
fn root_state_persists_across_runs_and_snapshots() {
	let mut r = rig();
	r.run(Script::command(&b"x=1; y=keep"[..]), Fault::None);
	r.snapshot();
	r.run(Script::command(&b"x+=2; echo $x $y; false"[..]), Fault::None);
	r.snapshot();
	r.run(Script::command(&b"echo $?"[..]), Fault::None);
	assert_eq!(r.host.stdout.bytes(), b"12 keep\n1\n");
}

#[test]
fn subshell_runs_do_not_leak_into_the_root() {
	let mut r = rig();
	r.run(Script::command(&b"x=root"[..]), Fault::None);
	let sub = Script {
		vproc: crate::bash::VprocSel::NewSubshell,
		env: vec![("E".into(), "env".into())],
		args: Some(vec!["p1".into()]),
		..Script::command(&b"x=sub; echo $x $E $1"[..])
	};
	r.run(sub, Fault::Snapshot { every: 2 });
	r.run(Script::command(&b"echo $x $E $1"[..]), Fault::None);
	assert_eq!(r.host.stdout.bytes(), b"sub env p1\nroot\n");
}

/// A vpid base an OS pid can take is refused, by `create` and by
/// `restore` (a vpid would name a real process to `kill`, `wait` and the
/// user's tools); the system's limit itself, the least number no process
/// has, is taken. Shells built on any base below it ran.
#[test]
fn a_vpid_base_an_os_pid_can_take_is_refused() {
	let Some(limit) = os_pid_limit() else {
		return;
	};
	let low = Engine::new(EngineConfig { vpid_base: limit - 1, ..EngineConfig::default() });
	let mut host = FakeHost::new();
	let mut store = MemStore::new();
	let err =
		Shell::create(&low, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[])).err();
	assert!(
		matches!(err, Some(ShellError::VpidBase { base, limit: l }) if base == limit - 1 && l == limit),
		"create refuses base {}: {err:?}",
		limit - 1
	);

	let at = Engine::new(EngineConfig { vpid_base: limit, ..EngineConfig::default() });
	let shell =
		Shell::create(&at, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]));
	assert!(shell.is_ok(), "the limit itself is taken: {:?}", shell.err());
	drop(shell);
	let err =
		Shell::restore(&low, &mut Cx { host: &mut host, store: &mut store }, RestoreOpts::default())
			.err();
	assert!(
		matches!(err, Some(RestoreError::VpidBase { base, limit: l }) if base == limit - 1 && l == limit),
		"restore refuses base {}: {err:?}",
		limit - 1
	);
	let restored =
		Shell::restore(&at, &mut Cx { host: &mut host, store: &mut store }, RestoreOpts::default());
	assert!(restored.is_ok(), "restore takes the limit: {:?}", restored.err());
}

/// A vpid base at the last vpid ([`Vpid::CEILING`]) or above it leaves no
/// vpid for any child (the shell itself takes the base): `create` and
/// `restore` refuse it. One below the last vpid leaves the last one for a
/// child, and is taken.
#[test]
fn a_vpid_base_that_leaves_no_vpid_is_refused() {
	let top = Engine::new(EngineConfig { vpid_base: Vpid::CEILING - 1, ..EngineConfig::default() });
	let mut host = FakeHost::new();
	let mut store = MemStore::new();
	for base in [Vpid::CEILING, u32::MAX] {
		let high = Engine::new(EngineConfig { vpid_base: base, ..EngineConfig::default() });
		let err =
			Shell::create(&high, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
				.err();
		assert!(
			matches!(err, Some(ShellError::VpidBaseAtCeiling { base: b }) if b == base),
			"create refuses base {base}: {err:?}"
		);
	}
	let shell =
		Shell::create(&top, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]));
	assert!(shell.is_ok(), "one below the last vpid is taken: {:?}", shell.err());
	drop(shell);
	for base in [Vpid::CEILING, u32::MAX] {
		let high = Engine::new(EngineConfig { vpid_base: base, ..EngineConfig::default() });
		let err = Shell::restore(
			&high,
			&mut Cx { host: &mut host, store: &mut store },
			RestoreOpts::default(),
		)
		.err();
		assert!(
			matches!(err, Some(RestoreError::VpidBaseAtCeiling { base: b }) if b == base),
			"restore refuses base {base}: {err:?}"
		);
	}
	let restored =
		Shell::restore(&top, &mut Cx { host: &mut host, store: &mut store }, RestoreOpts::default());
	assert!(restored.is_ok(), "restore takes one below the last vpid: {:?}", restored.err());
}

#[test]
fn submitted_subshells_keep_state_before_queued_root_changes() {
	for vproc in [
		VprocSel::NewSubshell,
		VprocSel::NewSubshellWithStdio([RunStdio::Inherit, RunStdio::Inherit, RunStdio::Inherit]),
	] {
		let mut r = rig();
		assert_eq!(
			r.run(Script::command(&b"kept=before; f() { echo old; }; set +f"[..]), Fault::None),
			0
		);
		let child = r.shell().submit(Script {
			vproc,
			..Script::command(
				&b"echo \"$kept:${later-absent}\"; f; type -t added; case $- in *f*) echo noglob;; \
				 *) echo glob;; esac"[..],
			)
		});
		let root = r.shell().submit(Script::command(
			&b"kept=after; later=after; f() { echo new; }; added() { :; }; set -f"[..],
		));
		let (shell, host, store) = r.parts();
		assert_eq!(advance(shell, host, store, root, Budget::default()), Stop::Done(0));
		assert_eq!(advance(shell, host, store, child, Budget::default()), Stop::Done(0));
		assert_eq!(host.stdout.bytes(), b"before:absent\nold\nglob\n");
		assert!(host.stderr.bytes().is_empty());
	}
}

#[test]
fn api_subshells_keep_state_before_caller_changes() {
	let mut r = rig();
	r.host.tool(
		"fork",
		Arc::new(|_: &mut ShellApi<'_, '_>, _: &[BString]| -> CallOutcome {
			unreachable!("the test driver answers `fork`")
		}),
	);
	assert_eq!(
		r.run(Script::command(&b"kept=before; f() { echo old; }; set +f"[..]), Fault::None),
		0
	);
	let (shell, host, store) = r.parts();
	let root =
		shell.submit(Script::command(&b"fork; f() { echo new; }; added() { :; }; set -f"[..]));
	let mut cx = Cx { host: &mut *host, store: &mut *store };
	let Step::Call { id, .. } = shell.step(&mut cx, Budget::default()) else {
		panic!("root must reach the fork callout");
	};
	let mut api = shell.api(&mut cx, id).expect("call is outstanding");
	let child = api
		.run_subshell(Script::command(
			&b"echo \"$kept:${later-absent}\"; f; type -t added; case $- in *f*) echo noglob;; \
			 *) echo glob;; esac"[..],
		))
		.expect("a vpid is left");
	api.set_var(BStr::new("kept"), VarValue::Str("after".into()), Attrs::NONE)
		.unwrap();
	api.set_var(BStr::new("later"), VarValue::Str("after".into()), Attrs::NONE)
		.unwrap();
	shell.complete(id, CallOutcome::Exit(0));
	assert_eq!(advance(shell, host, store, root, Budget::default()), Stop::Done(0));
	assert_eq!(advance(shell, host, store, child, Budget::default()), Stop::Done(0));
	assert_eq!(host.stdout.bytes(), b"before:absent\nold\nglob\n");
	assert!(host.stderr.bytes().is_empty());
}

#[test]
fn restore_rejects_corrupt_and_foreign_frames_and_can_drop_them() {
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut store = MemStore::new();
	let mut shell =
		Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
			.unwrap();
	let id = shell.submit(Script::command(&b"for i in 1 2 3; do echo $i; done"[..]));
	assert_eq!(
		advance(&mut shell, &mut host, &mut store, id, Budget { max_ops: 4, max_ns: u64::MAX }),
		Stop::Yield
	);
	shell
		.externalize(&mut Cx { host: &mut host, store: &mut store })
		.unwrap();
	drop(shell);
	let mut blob = store.get_blob(BlobSlot::Frames).unwrap().unwrap();

	blob[0] ^= 0xff;
	store.put_blob(BlobSlot::Frames, &blob).unwrap();
	let err = Shell::restore(
		&engine,
		&mut Cx { host: &mut host, store: &mut store },
		RestoreOpts::default(),
	)
	.err();
	assert!(
		matches!(err, Some(RestoreError::Incompatible { why: Incompatibility::Magic })),
		"a foreign blob is refused: {err:?}"
	);

	blob[0] ^= 0xff;
	blob.truncate(blob.len() - 3);
	store.put_blob(BlobSlot::Frames, &blob).unwrap();
	let err = Shell::restore(
		&engine,
		&mut Cx { host: &mut host, store: &mut store },
		RestoreOpts::default(),
	)
	.err();
	assert!(matches!(err, Some(RestoreError::Corrupt(_))), "a truncated blob is corrupt: {err:?}");

	let (mut shell, report) =
		Shell::restore(&engine, &mut Cx { host: &mut host, store: &mut store }, RestoreOpts {
			drop_frames: true,
			..RestoreOpts::default()
		})
		.unwrap();
	assert_eq!(report.abandoned, [id], "the header still names the abandoned run");
	assert!(store.get_blob(BlobSlot::Frames).unwrap().is_none(), "restore consumes the blob");
	let next = shell.submit(Script::command(&b"echo fresh"[..]));
	assert_eq!(advance(&mut shell, &mut host, &mut store, id, Budget::default()), Stop::Done(255));
	assert_eq!(advance(&mut shell, &mut host, &mut store, next, Budget::default()), Stop::Done(0));
	assert!(host.stdout.bytes().ends_with(b"fresh\n"));
}

/// A forked vproc's own `$RANDOM` generator and `$SECONDS` origin are in
/// the frames: a job restored mid-run draws on from its own seed and counts
/// from its own `SECONDS=`, not from the shell's later `RANDOM=99` and
/// `SECONDS=0` (19344 is the first value after `RANDOM=7`).
#[test]
fn restore_keeps_a_jobs_own_random_and_seconds() {
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut store = MemStore::new();
	let mut shell =
		Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
			.unwrap();
	let id = shell.submit(Script::command(
		&b"( RANDOM=7; SECONDS=500; i=0; while [ $i -lt 300 ]; do i=$((i+1)); done; echo \"$RANDOM \
		   $SECONDS\" ) & RANDOM=99; SECONDS=0; wait"[..],
	));
	assert_eq!(
		advance(&mut shell, &mut host, &mut store, id, Budget { max_ops: 400, max_ns: u64::MAX }),
		Stop::Yield,
		"the job still runs when the frame is taken"
	);
	shell
		.externalize(&mut Cx { host: &mut host, store: &mut store })
		.unwrap();
	drop(shell);
	let (mut shell, report) = Shell::restore(
		&engine,
		&mut Cx { host: &mut host, store: &mut store },
		RestoreOpts::default(),
	)
	.unwrap();
	assert!(report.abandoned.is_empty());
	assert_eq!(advance(&mut shell, &mut host, &mut store, id, Budget::default()), Stop::Done(0));
	assert_eq!(host.stdout.bytes(), b"19344 500\n");
	assert!(host.stderr.bytes().is_empty());
}

#[test]
fn restore_drop_frames_abandons_the_running_script_with_255() {
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut store = MemStore::new();
	let mut shell =
		Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
			.unwrap();
	let id = shell.submit(Script::command(&b"while :; do :; done"[..]));
	assert_eq!(
		advance(&mut shell, &mut host, &mut store, id, Budget { max_ops: 9, max_ns: u64::MAX }),
		Stop::Yield
	);
	shell
		.externalize(&mut Cx { host: &mut host, store: &mut store })
		.unwrap();
	drop(shell);
	let (mut shell, report) =
		Shell::restore(&engine, &mut Cx { host: &mut host, store: &mut store }, RestoreOpts {
			drop_frames: true,
			..RestoreOpts::default()
		})
		.unwrap();
	assert_eq!(report.abandoned, [id]);
	assert!(matches!(
		shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default()),
		Step::Done { run, status: 255 } if run == id
	));
}

/// A store (`MemStore::to_bytes`) whose frames blob the engine of `ec1c0709`
/// (IR version 19, frames layout 39: no `Job::signal`, no
/// `JobTable::comsub`) externalized while run 1, `x=kept; ( { while :; do
/// :; done; } & jobs; wait $! ); echo after`, had its `( … )` waiting for
/// its running background job.
const OLD_LAYOUT_STORE: &[u8] = include_bytes!("../fixtures/frames/ec1c0709_subshell_job.store");
const OLD_LAYOUT_STORE_SHA256: &str =
	"11744ff4572dc0435b975dca693b65dfc29282c342f6812a153332ea1316cdcd";
const CUT13_LAYOUT_STORE: &[u8] = include_bytes!("../fixtures/frames/3444abaa_subshell_job.store");
const CUT13_LAYOUT_STORE_SHA256: &str =
	"3216b10f9a7ed874f472c9543cf1e2249f25f6ebefc5a9ce249fa70b8983a12e";

/// The IR version of the engine that wrote the `ec1c0709` fixtures.
const OLD_IR: u32 = 19;

/// Frames of an older engine are refused (the IR and layout versions are in
/// the header, and the build id), never decoded as this one's; with
/// `drop_frames` the store they came with restores, its run abandoned and
/// the root's state kept. (A blob of this IR but an older layout is
/// refused as another build's: `frames.rs`'
/// `the_header_check_refuses_another_layout`.)
#[test]
fn restore_refuses_frames_of_an_older_layout_and_keeps_their_store() {
	for (bytes, hash) in
		[(OLD_LAYOUT_STORE, OLD_LAYOUT_STORE_SHA256), (CUT13_LAYOUT_STORE, CUT13_LAYOUT_STORE_SHA256)]
	{
		let bytes = fixture(bytes, hash);
		let engine = Engine::new(EngineConfig::default());
		let mut host = FakeHost::new();
		let mut store = MemStore::from_bytes(bytes).expect("the old store decodes");
		assert!(store.get_blob(BlobSlot::Frames).unwrap().is_some(), "the old store holds frames");
		let err = Shell::restore(
			&engine,
			&mut Cx { host: &mut host, store: &mut store },
			RestoreOpts::default(),
		)
		.err();
		let older = Incompatibility::IrVersion { found: OLD_IR, expected: IR_VERSION };
		assert!(
			matches!(err, Some(RestoreError::Incompatible { why }) if why == older),
			"an older engine's frames are refused: {err:?}"
		);

		let mut store = MemStore::from_bytes(bytes).expect("the old store decodes");
		let (mut shell, report) =
			Shell::restore(&engine, &mut Cx { host: &mut host, store: &mut store }, RestoreOpts {
				drop_frames: true,
				..RestoreOpts::default()
			})
			.unwrap();
		assert_eq!(report.abandoned, [RunId(1)]);
		let next = shell.submit(Script::command(&b"echo \"$x\"; jobs; echo end"[..]));
		let budget = Budget::default();
		assert_eq!(advance(&mut shell, &mut host, &mut store, RunId(1), budget), Stop::Done(255));
		assert_eq!(advance(&mut shell, &mut host, &mut store, next, budget), Stop::Done(0));
		assert_eq!(host.stdout.bytes(), b"kept\nend\n");
	}
}

/// A store the engine of `ec1c0709` (`store::Job` as it was before the
/// job's signal was kept) wrote while run 1, `x=kept; { while :; do :;
/// done; } & { while :; do :; done; } & kill -KILL $!; wait %1; echo
/// after`, waited for job 1: the root's job table holds job 1 running and
/// job 2, which `KILL` ended, done with 137.
const OLD_ROOT_JOBS_STORE: &[u8] = include_bytes!("../fixtures/frames/ec1c0709_root_jobs.store");
const OLD_ROOT_JOBS_STORE_SHA256: &str =
	"ba68fb5f3131723dde44468708a1327892ede2da87405811417ec68f1c24b03a";
const CUT13_ROOT_JOBS_STORE: &[u8] = include_bytes!("../fixtures/frames/3444abaa_root_jobs.store");
const CUT13_ROOT_JOBS_STORE_SHA256: &str =
	"94b0ca7c23eaa08387ace7095e767c327ec4aad60fe1c39aff8d77e364a11a1f";

/// A store from before the job's signal was kept decodes: its root's jobs
/// are in the store's own records, which keep their layout (what came later
/// is a record of its own, [`crate::bash::store::Record::JobFacts`]). Its
/// frames are refused; with `drop_frames` it restores, the run abandoned,
/// the variable kept, job 1 lost (137) and job 2 done with 137, and `jobs`
/// lists both as `Exit 137`, with no notice. Neither has a signal recorded:
/// obash did not see job 1 end, and job 2's store kept only its status,
/// which does not say that a signal ended it
/// ([`crate::bash::store::Job::set_facts`]); `Killed` would claim a signal
/// nobody saw.
#[test]
fn an_older_store_whose_root_has_jobs_restores() {
	for (bytes, hash) in [
		(OLD_ROOT_JOBS_STORE, OLD_ROOT_JOBS_STORE_SHA256),
		(CUT13_ROOT_JOBS_STORE, CUT13_ROOT_JOBS_STORE_SHA256),
	] {
		let bytes = fixture(bytes, hash);
		let engine = Engine::new(EngineConfig::default());
		let mut host = FakeHost::new();
		let mut store = MemStore::from_bytes(bytes).expect("the old store decodes");
		let err = Shell::restore(
			&engine,
			&mut Cx { host: &mut host, store: &mut store },
			RestoreOpts::default(),
		)
		.err();
		let older = Incompatibility::IrVersion { found: OLD_IR, expected: IR_VERSION };
		assert!(
			matches!(err, Some(RestoreError::Incompatible { why }) if why == older),
			"an older engine's frames are refused: {err:?}"
		);
		let mut store = MemStore::from_bytes(bytes).expect("the old store decodes");
		let (mut shell, report) =
			Shell::restore(&engine, &mut Cx { host: &mut host, store: &mut store }, RestoreOpts {
				drop_frames: true,
				..RestoreOpts::default()
			})
			.unwrap();
		assert_eq!(report.abandoned, [RunId(1)]);
		let next = shell.submit(Script::command(&b"echo \"$x\"; jobs; echo end"[..]));
		let budget = Budget::default();
		assert_eq!(advance(&mut shell, &mut host, &mut store, RunId(1), budget), Stop::Done(255));
		assert_eq!(advance(&mut shell, &mut host, &mut store, next, budget), Stop::Done(0));
		let text = "{ while :; do\n    :;\ndone; }";
		let exited = "Exit 137";
		assert_eq!(
			String::from_utf8_lossy(&host.stdout.bytes()),
			format!("kept\n[1]-  {exited:<27}{text}\n[2]+  {exited:<27}{text}\nend\n")
		);
		assert_eq!(String::from_utf8_lossy(&host.stderr.bytes()), "");
	}
}

/// A root job that exited with 137, restored from a store that holds no
/// facts for it, as a store written before the job's signal was kept holds
/// none (the store's image, `MemStore::to_bytes` and `from_bytes`, with
/// each [`crate::bash::store::Record::JobFacts`] deleted): `jobs` lists it
/// as `Exit 137`, with no notice. Its status alone does not say that a
/// signal ended it, and `Killed` would claim a signal nobody saw.
#[test]
fn an_older_stores_job_that_ended_with_137_lists_exit_137() {
	let mut r = rig();
	let job = format!("{{ exit 137; }} & {NONE_RUNNING}");
	r.run(Script::command(job.as_bytes()), Fault::None);
	r.snapshot();
	let mut store = MemStore::from_bytes(&r.store.to_bytes()).expect("the store image decodes");
	let mut facts = Vec::new();
	store
		.scan(Table::JobFacts, &mut |key, _| {
			if let Key::JobFacts(id) = key {
				facts.push(id);
			}
		})
		.expect("scan the job facts");
	for id in facts {
		store
			.apply(Change::Del(Key::JobFacts(id)))
			.expect("delete the job facts");
	}
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let (mut shell, _) = Shell::restore(
		&engine,
		&mut Cx { host: &mut host, store: &mut store },
		RestoreOpts::default(),
	)
	.expect("restore");
	let next = shell.submit(Script::command(&b"jobs"[..]));
	assert_eq!(advance(&mut shell, &mut host, &mut store, next, Budget::default()), Stop::Done(0));
	let out = String::from_utf8_lossy(&host.stdout.bytes()).into_owned();
	let err = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
	let listed = format!("[1]+  {:<27}{{ exit 137; }}\n", "Exit 137");
	assert_eq!((out, err), (listed, String::new()));
}
/// The store image (`MemStore::to_bytes`) Cut14 `34021711` (released as
/// `v18.18.6-sami.20261126-110039`) wrote with one record under each key
/// whose place in its enum the image keeps: every `MiscKey`, `OptId` and
/// `TrapKey` holds its own name (`Record::Misc` of the variant's `Debug`
/// text); every `ZshOpt` that is not an env option holds `Record::Opt(true)`,
/// and the variable `RELEASED_ZSH_OPTS` names them all, `,`-separated, in
/// Cut14's order; and one record of each other `KeyBuf` kind but functions
/// and jobs, which [`CUT14_ROOT_STORE`] holds.
const CUT14_KEYS_STORE: &[u8] = include_bytes!("../fixtures/frames/34021711_keys.store");
const CUT14_KEYS_STORE_SHA256: &str =
	"338ad73fd16ff976f8319dfc671ae6e9c80200837cefb1f02b9435eab286bd3d";

/// Keys renamed since Cut14 without moving: `(name now, name in Cut14)`, by
/// the variant's `Debug` text. A rename keeps a key's place, so the store
/// still reads; it is mapped here, never by writing the fixture again.
const RENAMED: &[(&str, &str)] = &[];

/// The name `now` had in Cut14 ([`RENAMED`]).
fn released_name(now: &str) -> &str {
	RENAMED
		.iter()
		.find(|(n, _)| *n == now)
		.map_or(now, |(_, was)| was)
}

/// A released store's keys keep their places. A store image numbers a key
/// by its variant's index, so a key placed before another, or one taken
/// out, makes every store written before read one key's records as
/// another's (Cut14 composed `MiscKey::CellsPlain` before `HeldIgnored`,
/// which a store of `HeldIgnored`'s own branch had one place earlier): a new
/// key goes last. A key renamed without a move is mapped to its old name in
/// [`RENAMED`], not handled by writing the fixture again.
#[test]
fn a_released_stores_keys_keep_their_places() {
	let mut store = MemStore::from_bytes(fixture(CUT14_KEYS_STORE, CUT14_KEYS_STORE_SHA256))
		.expect("Cut14's key store decodes");
	let mut moved = Vec::new();
	for table in [Table::Misc, Table::Opt, Table::Trap] {
		store
			.scan(table, &mut |key, record| {
				let name = match key {
					Key::Misc(k) => format!("{k:?}"),
					Key::Opt(o) => format!("{o:?}"),
					Key::Trap(t) => format!("{t:?}"),
					other => format!("{other:?}"),
				};
				if *record != Record::Misc(released_name(&name).into()) {
					moved.push(format!("{name} holds {record:?}"));
				}
			})
			.unwrap();
	}
	let released = match store.record(Key::Var(BStr::new("RELEASED_ZSH_OPTS"))) {
		Some(Record::Var(Var { value: VarValue::Str(names), .. })) => names.to_string(),
		other => panic!("Cut14's list of zsh options: {other:?}"),
	};
	let now: Vec<String> = ZshOpt::iter()
		.map(|z| released_name(&format!("{z:?}")).to_owned())
		.collect();
	for (i, was) in released.split(',').enumerate() {
		if now.get(i).map(String::as_str) != Some(was) {
			moved.push(format!("ZshOpt {i}: {was} in Cut14, {:?} now", now.get(i)));
		}
	}
	let text = |s: &str| Record::Var(Var { attrs: Attrs::NONE, value: VarValue::Str(s.into()) });
	let kinds = [
		(Key::Alias(BStr::new("pin")), Record::Alias("alias".into())),
		(Key::Proc(Vpid(9)), Record::Proc { parent: Some(Vpid(1)), status: Some(3) }),
		(Key::DirStack, Record::DirStack(vec!["/dir".into()])),
		(Key::CmdHash(BStr::new("pin")), Record::CmdHash { path: "/bin/pin".into(), hits: 2 }),
		(Key::Scope(0), Record::Scope {
			func:       Some("pin".into()),
			positional: None,
			zsh:        None,
		}),
		(Key::Local { depth: 0, name: BStr::new("pin_local") }, text("local")),
		(Key::ZshAlias { suffix: true, name: BStr::new("pin") }, Record::Alias("suffix".into())),
		(Key::JobFacts(JobId(5)), Record::JobFacts(vec![JobFact::Signal(Signal::Kill)])),
		(Key::BgPid(Vpid(7)), Record::Misc("3:7:0".into())),
	];
	for (key, want) in kinds {
		let have = store.record(key);
		if have != Some(&want) {
			moved.push(format!("{key:?} holds {have:?}"));
		}
	}
	assert!(
		moved.is_empty(),
		"keys of the released Cut14 store moved (a new key goes last):\n{}",
		moved.join("\n")
	);
}

/// A store Cut14 `34021711` wrote, its frames blob taken out, after run 1,
/// `x=kept; f() { echo "f:$1"; }; unset EPOCHSECONDS; { exit 3; } & p=$!;
/// wait $p; { while :; do :; done; } & kill -KILL $!`: a variable, a
/// function, a value cell `unset` removed (`MiscKey::CellsPlain`), a kept
/// status (`Key::BgPid`), a job a signal ended (`Key::JobFacts`), and the
/// held ignores every bash root store has (`MiscKey::HeldIgnored`).
const CUT14_ROOT_STORE: &[u8] = include_bytes!("../fixtures/frames/34021711_root.store");
const CUT14_ROOT_STORE_SHA256: &str =
	"3eac3898bdba0f516967eb29c4f4359dd7431ff8e14522e02a2d821ab8ef1efb";

/// A store a released engine wrote restores and runs on: the root's
/// variable, function, removed value cell and kept status are there, and
/// the killed job is reported.
#[test]
fn a_store_cut14_wrote_restores() {
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut store = MemStore::from_bytes(fixture(CUT14_ROOT_STORE, CUT14_ROOT_STORE_SHA256))
		.expect("Cut14's store decodes");
	let (mut shell, report) = Shell::restore(
		&engine,
		&mut Cx { host: &mut host, store: &mut store },
		RestoreOpts::default(),
	)
	.expect("Cut14's store restores");
	assert!(report.abandoned.is_empty(), "no run was in flight: {:?}", report.abandoned);
	let id = shell.submit(Script::command(
		&b"echo \"$x\"; f a; echo \"c=${EPOCHSECONDS-unset}\"; wait \"$p\"; echo \"st=$?\""[..],
	));
	assert_eq!(advance(&mut shell, &mut host, &mut store, id, Budget::default()), Stop::Done(0));
	assert_eq!(host.stdout.bytes(), b"kept\nf:a\nc=unset\nst=3\n");
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	let err = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
	assert!(err.contains(&*killed), "the killed job is reported: {err:?}");
}

/// The signal that ended a root job outlives a store image
/// (`MemStore::to_bytes`, `from_bytes`) and a restore: the next run's first
/// line reports the job as the shell would have.
#[test]
fn a_root_jobs_signal_outlives_a_store_image() {
	let mut r = rig();
	r.run(Script::command(&b"{ while :; do :; done; } & kill -KILL $!"[..]), Fault::None);
	assert_eq!(r.host.stderr.bytes(), b"", "nothing reports in the first run");
	r.snapshot();
	assert_eq!(r.run(Script::command(&b"echo next"[..]), Fault::None), 0);
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	let err = String::from_utf8_lossy(&r.host.stderr.bytes()).into_owned();
	let tail = format!(" {killed:<27}{{ while :; do\n    :;\ndone; }}\n");
	let pid = err
		.strip_prefix("bash: line 1: ")
		.and_then(|e| e.strip_suffix(tail.as_str()));
	assert!(pid.is_some_and(|p| p.trim().parse::<u32>().is_ok()), "{err:?}");
	assert_eq!(r.host.stdout.bytes(), b"next\n");
}

/// The signal that ended a subshell's job outlives every snapshot of a run
/// (a subshell's job table is in the frames image, its jobs' signals beside
/// it): under `Fault::Snapshot { every: 1 }` the subshell's `wait` prints the
/// notice the uninterrupted run prints.
#[test]
fn a_subshells_killed_job_keeps_its_signal_across_snapshots() {
	let src = b"( { while :; do :; done; } & kill -KILL $!; wait $!; echo st=$? )";
	let run = |fault| {
		let mut r = rig();
		let status = r.run(Script::command(&src[..]), fault);
		(status, r.host.stdout.bytes(), r.host.stderr.bytes())
	};
	let plain = run(Fault::None);
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	assert!(
		plain.1 == b"st=137\n" && String::from_utf8_lossy(&plain.2).contains(&*killed),
		"the uninterrupted run: {plain:?}"
	);
	assert_eq!(run(Fault::Snapshot { every: 1 }), plain);
}

/// Until no job of the shell's table runs (`jobs -r` into `/tmp/running`,
/// the test host's in-memory file; builtins only, which report nothing), at
/// most 100,000 passes; then the shell says so on standard error and exits
/// with 97.
const NONE_RUNNING: &str = "n=0; while jobs -r >/tmp/running; [ -s /tmp/running ]; do n=$((n + \
                            1)); [ $n -le 100000 ] || { echo still running >&2; exit 97; }; done";

/// How a root job ended outlives a store image (`MemStore::to_bytes`,
/// `from_bytes`) and a restore: one that exited with 137 is still listed as
/// `Exit 137`, with no notice (it has no signal recorded,
/// [`crate::bash::store::Job::signal`]). bash 5.3.20 lists
/// `{ exit 137; } &` as `Exit 137`.
#[test]
fn a_root_jobs_exit_with_137_outlives_a_store_image() {
	let mut r = rig();
	let job = format!("{{ exit 137; }} & {NONE_RUNNING}");
	r.run(Script::command(job.as_bytes()), Fault::None);
	r.snapshot();
	assert_eq!(r.run(Script::command(&b"jobs"[..]), Fault::None), 0);
	let out = String::from_utf8_lossy(&r.host.stdout.bytes()).into_owned();
	let err = String::from_utf8_lossy(&r.host.stderr.bytes()).into_owned();
	let listed = format!("[1]+  {:<27}{{ exit 137; }}\n", "Exit 137");
	assert_eq!((out, err), (listed, String::new()));
}

/// How a subshell's job ended outlives every snapshot of a run (a
/// subshell's job table is in the frames image, its jobs' facts beside it;
/// a job that exited has no signal recorded): under
/// `Fault::Snapshot { every: 1 }` the subshell's `jobs` lists the job that
/// exited with 137 as the uninterrupted run does, as `Exit 137`.
#[test]
fn a_subshells_job_that_exited_with_137_keeps_its_end_across_snapshots() {
	let src = format!("( {{ exit 137; }} & {NONE_RUNNING}; jobs )");
	let run = |fault| {
		let mut r = rig();
		let status = r.run(Script::command(src.as_bytes()), fault);
		(status, r.host.stdout.bytes(), r.host.stderr.bytes())
	};
	let plain = run(Fault::None);
	let listed = format!("[1]+  {:<27}{{ exit 137; }}\n", "Exit 137");
	assert_eq!(plain, (0, listed.into_bytes(), Vec::new()), "the uninterrupted run");
	assert_eq!(run(Fault::Snapshot { every: 1 }), plain);
}

/// An external that a `KILL` has ended by the time it is waited for.
struct KilledAtOnce;

impl crate::bash::ExtProc for KilledAtOnce {
	fn pid(&self) -> u32 {
		77
	}

	fn poll_wait(
		&mut self,
		_: &mut std::task::Context<'_>,
	) -> std::task::Poll<crate::bash::ExitStatus> {
		std::task::Poll::Ready(crate::bash::ExitStatus::Signaled(Signal::Kill))
	}

	fn signal(&mut self, _: Signal) -> std::io::Result<()> {
		Ok(())
	}

	fn stop(&mut self) -> std::io::Result<()> {
		Ok(())
	}

	fn cont(&mut self) -> std::io::Result<()> {
		Ok(())
	}
}

/// A subshell vproc that dies of the signal its external died of (bash ran
/// the external with `exec` in the subshell's process: the last command of a
/// `( … )`, a background job's) is reaped after its external ended: the
/// signal waits for the reap in [`crate::bash::vm::Kernel::deaths`], which the
/// frames image holds. Under `Fault::Snapshot { every: 1 }` each run prints
/// the notice and status of the run without a snapshot: an external killed
/// in a foreground subshell, in a background job, and in a subshell's job.
#[test]
fn a_killed_externals_death_outlives_every_snapshot() {
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	for (src, stdout) in [
		(&b"( : ; /x/k ); echo st=$?"[..], &b"st=137\n"[..]),
		(b"/x/k & wait $!; echo st=$?", b"st=137\n"),
		(b"( /x/k & wait $!; echo st=$? )", b"st=137\n"),
	] {
		let run = |fault| {
			let host = FakeHost::new().with_spawner(Box::new(|_: crate::bash::SpawnSpec<'_>| {
				Ok(Box::new(KilledAtOnce) as Box<dyn crate::bash::ExtProc>)
			}));
			let mut r = Rig::new(host, skeleton_init(&[]));
			let status = r.run(Script::command(src), fault);
			(status, r.host.stdout.bytes(), r.host.stderr.bytes())
		};
		let plain = run(Fault::None);
		let shown = String::from_utf8_lossy(src);
		assert!(
			plain.1 == stdout && String::from_utf8_lossy(&plain.2).contains(&*killed),
			"{shown}: the uninterrupted run: {plain:?}"
		);
		assert_eq!(run(Fault::Snapshot { every: 1 }), plain, "{shown}");
	}
}

/// The processes of a root pipeline job ([`crate::bash::store::Job::procs`])
/// outlive a store image (`MemStore::to_bytes`, `from_bytes`) and a
/// restore: the next run's first line reports the job as the run without
/// the image does, a line for each process `kill %1` ended, each with a pid
/// of its own, as bash forks each stage as it starts the job: those the
/// job's vproc started (`$!` waits for that) and those it had not started
/// yet, which ended with it (their vpids reserved as the job started). The
/// first run ends once `jobs -r` lists no running job (`GONE`: builtins
/// only, which report nothing; `/tmp` is the test host's in-memory one):
/// `kill -0 %1` succeeds for a finished job still listed, in bash 5.3.20
/// and 5.2.21 too, so a loop on it never ends there. The loop stops after
/// 100,000 passes, and says so on standard error.
#[test]
fn a_root_pipeline_jobs_processes_outlive_a_store_image() {
	const GONE: &str = "n=0; while jobs -r >/tmp/running; [ -s /tmp/running ]; do n=$((n+1)); [ $n \
	                    -le 100000 ] || { echo still running >&2; exit 97; }; done";
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	let text = "{ while :; do\n    :;\ndone; }";
	for start in [": $!; ", ""] {
		let run = |snapshot: bool| {
			let mut r = rig();
			let job = format!("{text} | {text} & {start}kill -KILL %1; {GONE}");
			r.run(Script::command(job.as_bytes()), Fault::None);
			assert_eq!(r.host.stderr.bytes(), b"", "nothing reports in the first run");
			if snapshot {
				r.snapshot();
			}
			let status = r.run(Script::command(&b"echo next"[..]), Fault::None);
			let out = |b: Vec<u8>| String::from_utf8_lossy(&b).into_owned();
			(status, out(r.host.stdout.bytes()), out(r.host.stderr.bytes()))
		};
		let plain = run(false);
		let lines: Vec<&str> = plain.2.lines().collect();
		let pid = |line: Option<&&str>, before: &str, after: &str| {
			line
				.and_then(|l| l.strip_prefix(before))
				.and_then(|l| l.strip_suffix(after))
				.and_then(|p| p.trim().parse::<u32>().ok())
		};
		let first = pid(lines.first(), "bash: line 1: ", &format!(" {killed:<27}{{ while :; do"));
		let second = pid(lines.get(3), "     ", &format!(" {:<25}| {{ while :; do", ""));
		assert!(
			plain.1 == "next\n" && lines.len() == 6 && first.zip(second).is_some_and(|(a, b)| a != b),
			"{start}without an image: {plain:?}"
		);
		assert_eq!(run(true), plain, "{start}");
	}
}

/// How each process of a pipeline ended ([`crate::bash::store::JobProc`])
/// outlives every snapshot of a run: of a root job (its record in the
/// store, written as each process ends while the job runs), of one under
/// `lastpipe` (which is for a pipeline bash waits for, not a job's), of a
/// subshell's job (the frames image, beside the subshell's job table) and
/// of a pipeline the shell waits for (the frames image, the `Spawn`'s
/// scratch). Under `pipefail` the first process, killed before the last
/// one ends, is the one the notice is for: under `Fault::Snapshot { every:
/// 1 }` each run prints the notice and status of the run without a
/// snapshot.
#[test]
fn a_pipelines_processes_outlive_every_snapshot() {
	const BUSY: &str = "{ i=0; while [ $i -lt 50 ]; do i=$((i+1)); done; }";
	let killed = Signal::Kill.description(EngineConfig::default().platform);
	for src in [
		format!("set -o pipefail; {{ kill -KILL $BASHPID; }} | {BUSY} & wait %1; echo st=$?"),
		format!(
			"shopt -s lastpipe; set -o pipefail; {{ kill -KILL $BASHPID; }} | {BUSY} & wait %1; echo \
			 st=$?"
		),
		format!("( set -o pipefail; {{ kill -KILL $BASHPID; }} | {BUSY} & wait %1; echo st=$? )"),
		format!("set -o pipefail; {{ kill -KILL $BASHPID; }} | {BUSY}; echo st=$?"),
	] {
		let run = |fault| {
			let mut r = rig();
			let status = r.run(Script::command(src.as_bytes()), fault);
			let out = |b: Vec<u8>| String::from_utf8_lossy(&b).into_owned();
			(status, out(r.host.stdout.bytes()), out(r.host.stderr.bytes()))
		};
		let plain = run(Fault::None);
		let first = format!(" {killed:<27}{{ kill -KILL $BASHPID; }}\n     ");
		let second = format!(" {:<27}| {{ i=0;", "Done");
		assert!(
			plain.1 == "st=137\n"
				&& plain.2.starts_with("bash: line 1: ")
				&& plain.2.contains(&first)
				&& plain.2.contains(&second),
			"{src}: the uninterrupted run: {plain:?}"
		);
		assert_eq!(run(Fault::Snapshot { every: 1 }), plain, "{src}");
	}
}

/// Every stage of a background job's pipeline is one subshell level below
/// the shell that started the job (bash forks each as an asynchronous
/// command), a group or a `( … )` stage too, and a lastpipe job's last
/// stage; a pipeline inside a job's group counts the group's level.
/// Goldens: bash 5.3.20 and 5.2.21, the same; zsh 5.9's `$ZSH_SUBSHELL`
/// the same for the first three.
#[test]
fn each_stage_of_a_jobs_pipeline_is_one_subshell_level_down() {
	let mut wrong = Vec::new();
	// The reading stage, `{ read l; echo "$l"; }`, stands for `cat` (the fake
	// host has no programs).
	const CAT: &str = "{ read l; echo \"$l\"; }";
	for (src, want) in [
		(format!("{{ echo g=$BASH_SUBSHELL; }} | {CAT} & wait"), "g=1\n"),
		("true | ( echo p=$BASH_SUBSHELL ) & wait".into(), "p=1\n"),
		(format!("echo s=$BASH_SUBSHELL | {CAT} & wait"), "s=1\n"),
		("true | { echo l=$BASH_SUBSHELL; } & wait".into(), "l=1\n"),
		(format!("true | {{ echo f=$BASH_SUBSHELL; }} | {CAT} & wait"), "f=1\n"),
		("true | ( ( echo pp=$BASH_SUBSHELL ) ) & wait".into(), "pp=2\n"),
		("shopt -s lastpipe; echo a | { read x; echo lp=$BASH_SUBSHELL; } & wait".into(), "lp=1\n"),
		("{ true | { echo n=$BASH_SUBSHELL; }; } & wait".into(), "n=2\n"),
		("( true | { echo m=$BASH_SUBSHELL; } ) & wait".into(), "m=2\n"),
		(format!("{{ echo fg=$BASH_SUBSHELL; }} | {CAT}"), "fg=1\n"),
	] {
		let mut r = rig();
		r.run(Script::command(src.as_bytes()), Fault::None);
		let out = String::from_utf8_lossy(&r.host.stdout.bytes()).into_owned();
		if out != want {
			wrong.push(format!("{src:?}: got {out:?}, want {want:?}"));
		}
	}
	assert!(wrong.is_empty(), "{} of the rows differ:\n{}", wrong.len(), wrong.join("\n"));
}

/// The status a `wait` collected outlives the job's entry and a store image
/// (bash's bgp list): a later run's `wait PID` returns it, with and without
/// a snapshot between the runs.
#[test]
fn a_waited_status_outlives_a_store_image() {
	for snapshot in [false, true] {
		let mut r = rig();
		r.run(Script::command(&b"{ exit 3; } & p=$!; wait $p; echo a=$?"[..]), Fault::None);
		if snapshot {
			r.snapshot();
		}
		assert_eq!(r.run(Script::command(&b"wait $p; echo b=$?"[..]), Fault::None), 0);
		assert_eq!(r.host.stdout.bytes(), b"a=3\nb=3\n", "snapshot: {snapshot}");
		assert_eq!(r.host.stderr.bytes(), b"", "snapshot: {snapshot}");
	}
}
