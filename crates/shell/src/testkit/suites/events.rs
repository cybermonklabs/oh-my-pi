//! Event stream contract: goldens, span validity, mask gating, and verdicts.

use std::{fs, path::PathBuf};

use serde_json::Value;

use crate::{
	bash::{EventKind, EventMask, ModeId, Script, ShellInit, Verdict},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init, golden, run_script},
};

fn fixture(name: &str) -> PathBuf {
	super::fixtures("events").join(name)
}

#[test]
fn events_golden_for_loop() {
	let src = fs::read(fixture("for-loop.sh")).unwrap();
	let mut rig = Rig::new(FakeHost::new(), skeleton_init(&[]));
	assert_eq!(rig.run(Script::command(src), Fault::None), 0);
	let actual = golden::normalize(&rig.host.events);
	let expected =
		golden::parse_jsonl(&fs::read_to_string(fixture("for-loop.jsonl")).unwrap()).unwrap();
	if let Some(d) = golden::diff(&actual, &expected) {
		panic!("{d}");
	}
}

/// Every node event's span lies inside its unit's bytes, the unit was
/// announced before, and `node` is below the unit's node count.
#[test]
fn events_spans_are_within_announced_units() {
	let src = b"x=1\nif true; then\n  for i in a b; do echo \"$i$x\" && false || :; done\nfi\n{ echo z; }\n";
	let o = run_script(FakeHost::new(), src, &[], Fault::None);
	let mut units: Vec<(String, usize, u64)> = Vec::new();
	let mut node_events = 0;
	for e in &o.events {
		if e["kind"] == "UnitCompiled" {
			let d = &e["data"];
			units.push((
				d["unit"].as_str().unwrap().to_owned(),
				d["source"].as_str().unwrap().len(),
				d["nodes"].as_array().unwrap().len() as u64,
			));
			continue;
		}
		let Value::Object(node) = &e["node"] else {
			continue;
		};
		node_events += 1;
		let unit = node["unit"].as_str().unwrap();
		let (_, len, count) = units
			.iter()
			.find(|(u, ..)| u == unit)
			.expect("unit announced before use");
		assert!(node["node"].as_u64().unwrap() < *count);
		let span = &e["span"];
		let (lo, hi) = (span["lo"].as_u64().unwrap() as usize, span["hi"].as_u64().unwrap() as usize);
		assert!(lo <= hi && hi <= *len, "span {lo}..{hi} outside a {len}-byte unit");
		assert_eq!(span["origin"]["links"][0]["origin"], "Command");
	}
	assert_eq!(units.len(), 3, "one unit per top-level command");
	assert!(node_events > 10);
	assert_eq!(o.stdout, b"a1\nb1\nz\n");
}

/// `FuncEnter` points at the calling command in the caller's announced
/// unit; `FuncExit` shares the clock reading of the body's last `CmdEnd`
/// (only the frame's end ran since), and the call's own `CmdEnd` reads it.
#[test]
fn events_function_call_points_at_the_call_and_shares_the_exit_clock() {
	let mut rig = Rig::new(FakeHost::new(), skeleton_init(&[]));
	assert_eq!(rig.run(Script::command(&b"f() { :; }\nf a\n"[..]), Fault::None), 0);
	let events = &rig.host.events;
	let at = |kind: &str| {
		events
			.iter()
			.position(|e| e["kind"] == kind)
			.unwrap_or_else(|| panic!("no {kind} event"))
	};
	let enter = &events[at("FuncEnter")];
	let source = events
		.iter()
		.filter(|e| e["kind"] == "UnitCompiled" && e["data"]["unit"] == enter["node"]["unit"])
		.find_map(|e| e["data"]["source"].as_str())
		.expect("FuncEnter's unit announced before it");
	let span = &enter["span"];
	let (lo, hi) = (span["lo"].as_u64().unwrap() as usize, span["hi"].as_u64().unwrap() as usize);
	assert_eq!(&source[lo..hi], "f a");
	let exit = at("FuncExit");
	let t = |i: usize| events[i]["t_ns"].as_u64().unwrap();
	assert_eq!(events[exit - 1]["kind"], "CmdEnd", "the body ends just before");
	assert_eq!(t(exit), t(exit - 1));
	assert_eq!(events[exit + 1]["kind"], "CmdEnd", "the call ends just after");
	assert!(t(exit + 1) > t(exit), "the call's CmdEnd reads the clock");
}

/// bash's `command_not_found_handle` runs in the command's fork as a
/// function call, not as a command: the fork's `Subshell` comes first, then
/// the call's `FuncEnter` and `FuncExit` (its name and status), with no
/// command event that names the handler; a restored shell runs it the same
/// way. `$1` is the missing command's name, as in bash 5.3.
#[test]
fn events_not_found_handler_is_a_call_in_the_fork() {
	let src =
		&b"command_not_found_handle() { echo \"h $1\"; return 3; }\nnosuch_x a\necho st:$?\n"[..];
	for fault in [Fault::None, Fault::Snapshot { every: 1 }, Fault::Snapshot { every: 7 }] {
		let mut rig = Rig::new(FakeHost::new(), skeleton_init(&[]));
		assert_eq!(rig.run(Script::command(src), fault), 0, "{fault:?}");
		assert_eq!(rig.host.stdout.bytes(), b"h nosuch_x\nst:3\n", "{fault:?}");
		if fault != Fault::None {
			continue;
		}
		let events = &rig.host.events;
		let kinds: Vec<&str> = events
			.iter()
			.filter_map(|e| e["kind"].as_str())
			.filter(|k| matches!(*k, "Subshell" | "FuncEnter" | "FuncExit"))
			.collect();
		assert_eq!(kinds, ["Subshell", "FuncEnter", "FuncExit"]);
		let exit = events
			.iter()
			.find(|e| e["kind"] == "FuncExit")
			.expect("the call's FuncExit");
		assert_eq!(exit["data"]["name"], "command_not_found_handle");
		assert_eq!(exit["data"]["status"], 3);
		let fork = events
			.iter()
			.position(|e| e["kind"] == "Subshell")
			.expect("the handler's fork");
		let named = events[fork..]
			.iter()
			.filter(|e| e["kind"] == "CmdExpanded")
			.find(|e| e["data"]["argv"][0] == "command_not_found_handle");
		assert!(named.is_none(), "the handler ran as a command: {named:?}");
	}
}

/// Run `src` as zsh (with snapshots too: the same output); the events of
/// the run without faults.
fn zsh_events(src: &[u8], stdout: &[u8]) -> Vec<Value> {
	let mut events = Vec::new();
	for fault in [Fault::None, Fault::Snapshot { every: 1 }, Fault::Snapshot { every: 7 }] {
		let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new(), init);
		assert_eq!(rig.run(Script::command(src.to_vec()), fault), 0, "{fault:?}");
		assert_eq!(rig.host.stdout.bytes(), stdout, "{fault:?}");
		if fault == Fault::None {
			events = rig.host.events.clone();
		}
	}
	events
}

/// The `FuncEnter`s and `FuncExit`s of `events`, with their names (and
/// the `FuncExit`s' statuses).
fn calls(events: &[Value]) -> Vec<(String, String, Value)> {
	events
		.iter()
		.filter(|e| matches!(e["kind"].as_str(), Some("FuncEnter" | "FuncExit")))
		.map(|e| {
			let kind = e["kind"].as_str().unwrap_or_default().to_owned();
			let name = e["data"]["name"].as_str().unwrap_or_default().to_owned();
			(kind, name, e["data"]["status"].clone())
		})
		.collect()
}

/// A zsh user math function (`functions -M`) runs in the current shell for
/// the arithmetic that calls it, not as a command: its `FuncEnter` pairs
/// with a `FuncExit`, with the function's status. zsh 5.9 prints 6: the
/// value is `return`'s.
#[test]
fn events_math_function_call_exits() {
	let src = b"m() { (( $1 * 2 )); return 5 }\nfunctions -M m 1 1\nprint $(( m(3) + 1 ))\n";
	let events = zsh_events(src, b"6\n");
	assert_eq!(calls(&events), [
		("FuncEnter".to_owned(), "m".to_owned(), Value::Null),
		("FuncExit".to_owned(), "m".to_owned(), Value::from(5)),
	]);
}

/// A zsh trap function (`TRAPZERR`) is called directly (zsh `dotrapargs`),
/// not as a command: its `FuncEnter` pairs with a `FuncExit`, with the
/// function's status. zsh 5.9 prints `z` then `st:1`.
#[test]
fn events_trap_function_call_exits() {
	let src = b"TRAPZERR() { print z; }\nfalse\nprint st:$?\n";
	let events = zsh_events(src, b"z\nst:1\n");
	assert_eq!(calls(&events), [
		("FuncEnter".to_owned(), "TRAPZERR".to_owned(), Value::Null),
		("FuncExit".to_owned(), "TRAPZERR".to_owned(), Value::from(0)),
	]);
}

/// A function body is a unit of its own: it is announced when the function
/// is defined (at top level, by `eval`, inside another function), a `${ ;}`
/// body when it is parsed, and a restored shell announces again every unit
/// it can still run, so every node event names a unit announced before it
/// (since the last `Restored`: the host may be a new process).
#[test]
fn events_name_only_announced_units_also_after_restores() {
	let src = &b"f() { echo \"f $1\"; }\neval 'g() { echo g; f in-g; }'\nh() { k() { echo k; }; \
	             k; }\nf a; g; h; k; x=${ f nofork; }; echo \"$x\"\n"[..];
	for fault in [Fault::None, Fault::Snapshot { every: 1 }, Fault::Snapshot { every: 7 }] {
		let mut rig = Rig::new(FakeHost::new(), skeleton_init(&[]));
		assert_eq!(rig.run(Script::command(src), fault), 0);
		assert_eq!(rig.host.stdout.bytes(), b"f a\ng\nf in-g\nk\nk\nf nofork\n");
		let (missing, nodes) = golden::unannounced(&rig.host.events);
		assert!(missing.is_empty(), "{fault:?}: unannounced units in {missing:#?}");
		let bodies = rig
			.host
			.events
			.iter()
			.filter(|e| e["kind"] == "UnitCompiled")
			.filter_map(|e| e["data"]["unit"].as_str())
			.collect::<std::collections::HashSet<_>>()
			.len();
		assert!(bodies >= 6, "{fault:?}: 2 top-level units and 4 bodies, saw {bodies}");
		assert!(nodes > 20, "{fault:?}");
		if fault != Fault::None {
			assert!(rig.snapshots > 0, "{fault:?} restored nothing");
		}
	}
}

#[test]
fn events_opt_in_kinds_follow_the_mask() {
	let src = b"for i in 1 2; do true && false; done\n";
	let kinds = |mask: Option<EventMask>| {
		let mut rig = Rig::new(FakeHost::new(), skeleton_init(&[]));
		if let Some(m) = mask {
			rig.shell().set_event_mask(m);
		}
		rig.run(Script::command(&src[..]), Fault::None);
		rig.host
			.events
			.iter()
			.map(|e| e["kind"].as_str().unwrap().to_owned())
			.collect::<Vec<_>>()
	};
	let default = kinds(None);
	for k in ["Assign", "Branch", "IterStart", "LoopEnd"] {
		assert!(!default.iter().any(|d| d == k), "{k} is opt-in");
	}
	let all = kinds(Some(EventMask::ALL));
	assert_eq!(all.iter().filter(|k| *k == "IterStart").count(), 2);
	assert_eq!(all.iter().filter(|k| *k == "Branch").count(), 2, "one && decision per iteration");
	assert_eq!(all.iter().filter(|k| *k == "LoopEnd").count(), 1);
	assert!(kinds(Some(EventMask::NONE)).is_empty());
	let only = kinds(Some(EventMask::of(EventKind::RunEnd)));
	assert_eq!(only, ["RunEnd"]);
}

#[test]
fn events_branch_reports_taken_and_status() {
	let mut rig = Rig::new(FakeHost::new(), skeleton_init(&[]));
	rig.shell().set_event_mask(EventMask::of(EventKind::Branch));
	rig.run(
		Script::command(&b"if false; then :; elif true; then :; fi; false || true"[..]),
		Fault::None,
	);
	let b: Vec<(String, bool, i64)> = rig
		.host
		.events
		.iter()
		.map(|e| {
			let d = &e["data"];
			(
				d["construct"].as_str().unwrap().to_owned(),
				d["taken"].as_bool().unwrap(),
				d["status"].as_i64().unwrap(),
			)
		})
		.collect();
	assert_eq!(b, [("if".into(), false, 1), ("elif".into(), true, 0), ("or".into(), true, 1)]);
}

/// An `Assign` preview cut inside a multi-byte character keeps the text
/// whole up to the character, so JSON consumers still read a string.
#[test]
fn events_assign_preview_cuts_on_a_char_boundary() {
	let prefix = "a".repeat(255);
	let src = format!("v={prefix}你; a=({prefix}你 b)\n");
	let mut rig = Rig::new(FakeHost::new(), skeleton_init(&[]));
	rig.shell().set_event_mask(EventMask::of(EventKind::Assign));
	assert_eq!(rig.run(Script::command(src.into_bytes()), Fault::None), 0);
	let previews: Vec<(&str, &str, u64)> = rig
		.host
		.events
		.iter()
		.map(|e| {
			let d = &e["data"];
			(
				d["name"].as_str().unwrap(),
				d["value"]
					.as_str()
					.unwrap_or_else(|| panic!("non-text preview: {d}")),
				d["full_len"].as_u64().unwrap(),
			)
		})
		.collect();
	assert_eq!(previews, [("v", prefix.as_str(), 258), ("a", prefix.as_str(), 260)]);
}

/// bash's notice of a command a signal killed is a `Diag` event that holds
/// the whole notice, the command too, as standard error does (bash 5.3: the
/// C library's description padded to 27 columns).
#[test]
fn events_diag_of_a_killed_command_holds_the_command() {
	use std::task::{Context, Poll};

	use crate::bash::{ExitStatus, ExtProc, Signal, SpawnSpec};

	/// An external that a `KILL` has ended.
	struct Killed;
	impl ExtProc for Killed {
		fn pid(&self) -> u32 {
			77
		}

		fn poll_wait(&mut self, _: &mut Context<'_>) -> Poll<ExitStatus> {
			Poll::Ready(ExitStatus::Signaled(Signal::Kill))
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
	let host = FakeHost::new()
		.with_spawner(Box::new(|_: SpawnSpec<'_>| Ok(Box::new(Killed) as Box<dyn ExtProc>)));
	let mut rig = Rig::new(host, skeleton_init(&[]));
	rig.shell().set_event_mask(EventMask::of(EventKind::Diag));
	assert_eq!(rig.run(Script::command(&b"/x/k one; echo st=$?"[..]), Fault::None), 0);
	// The description is the C library's `strsignal` text, as bash prints it
	// (`j_strsignal`) and obash on this platform: glibc's `Killed`, Darwin's
	// `Killed: 9`. Windows has no `strsignal`: obash prints glibc's there.
	#[cfg(unix)]
	let desc = super::strsignal(libc::SIGKILL);
	#[cfg(not(unix))]
	let desc = "Killed";
	let notice = format!("   77 {desc:<27}/x/k one");
	assert_eq!(
		String::from_utf8_lossy(&rig.host.stderr.bytes()),
		format!("bash: line 1: {notice}\n")
	);
	let messages: Vec<&str> = rig
		.host
		.events
		.iter()
		.map(|e| e["data"]["message"].as_str().unwrap_or_default())
		.collect();
	assert_eq!(messages, [notice]);
}

/// `Verdict::Pause` from the host stops the shell at that safepoint; the
/// rest of the run is unchanged after resume.
#[test]
fn events_pause_verdict_is_a_breakpoint() {
	let src = b"for i in 1 2 3; do echo $i; done";
	let mut host = FakeHost::new();
	let mut hits = 0;
	host.on_event(Box::new(move |e: &crate::bash::Event<'_>| {
		if e.kind == EventKind::CmdStart && hits < 2 {
			hits += 1;
			Verdict::Pause
		} else {
			Verdict::Continue
		}
	}));
	let mut rig = Rig::new(host, skeleton_init(&[]));
	assert_eq!(rig.run(Script::command(&src[..]), Fault::None), 0);
	assert_eq!(rig.host.stdout.bytes(), b"1\n2\n3\n");
	let stopped = rig
		.host
		.events
		.iter()
		.filter(|e| e["kind"] == "Stopped")
		.count();
	assert_eq!(stopped, 2);
}
