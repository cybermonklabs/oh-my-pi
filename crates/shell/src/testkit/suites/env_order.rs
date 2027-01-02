//! The order of the environment a program gets. zsh passes its `environ`:
//! the imported entries as they came, then each name as it gets an entry,
//! a local or a function's prefix assignment moving the name last and the
//! end of its scope moving the outer entry last, a command's prefix
//! assignments and `_` in place or last. bash passes each of its hash
//! tables in turn (the names that are no identifiers, the command's
//! temporary environment, each function's locals from the innermost, the
//! global variables, the functions), each table listing its bucket order
//! of the names in the order they were created, then `_`. Expected output
//! from `zsh -f -c` 5.9 and `bash -c` 5.3.0 started by `env -i` with the
//! row's environment and `PATH`, the same in 3 runs; a row's `/usr/bin/env`
//! is a fake here that reports, for each run, the entries it was handed
//! with the row's names, in order, joined with `|`.

use std::{
	io,
	sync::Arc,
	task::{Context, Poll},
};

use bstr::{BString, ByteSlice};
use parking_lot::Mutex;

use crate::{
	bash::{ExitStatus, ExtProc, ModeId, Script, ShellInit, Signal, SpawnSpec},
	testkit::{FakeHost, Fault, MemFs, Rig, fault::skeleton_init},
};

/// One row: the mode, the environment, the script, the names its
/// `/usr/bin/env` runs report, and what each run reported in zsh or bash.
struct Row {
	mode:  ModeId,
	env:   &'static [(&'static str, &'static str)],
	src:   &'static str,
	names: &'static [&'static str],
	runs:  &'static [&'static str],
}

/// An `env` that has exited.
struct Exited;

impl ExtProc for Exited {
	fn pid(&self) -> u32 {
		7002
	}

	fn poll_wait(&mut self, _: &mut Context<'_>) -> Poll<ExitStatus> {
		Poll::Ready(ExitStatus::Exited(0))
	}

	fn signal(&mut self, _: Signal) -> io::Result<()> {
		Ok(())
	}

	fn stop(&mut self) -> io::Result<()> {
		Ok(())
	}

	fn cont(&mut self) -> io::Result<()> {
		Ok(())
	}
}

/// A host whose `/usr/bin/env` adds the entries with `names` it was given,
/// in order and joined with `|`, to `log`. An exported function's entry
/// shows as its name alone: its text is no question of order.
fn host(log: &Arc<Mutex<Vec<String>>>, names: &'static [&'static str]) -> FakeHost {
	let fs = MemFs::new();
	fs.add_file("/usr/bin/env", b"", 0o755);
	let log = Arc::clone(log);
	FakeHost::new()
		.with_fs(fs)
		.with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
			let entries: Vec<String> = spec
				.env
				.iter()
				.filter(|(name, _)| names.iter().any(|n| n.as_bytes() == name.as_bytes()))
				.map(|(name, value)| {
					if name.starts_with(b"BASH_FUNC_") {
						name.to_str_lossy().into_owned()
					} else {
						format!("{}={}", name.to_str_lossy(), value.to_str_lossy())
					}
				})
				.collect();
			log.lock().push(entries.join("|"));
			Ok(Box::new(Exited) as Box<dyn ExtProc>)
		}))
}

/// Each row run plainly and with the shell externalized and restored after
/// every op and after every third: the runs that differ from zsh or bash.
fn mismatches(rows: &[Row]) -> Vec<String> {
	let mut bad = Vec::new();
	for r in rows {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let log = Arc::default();
			let argv0 = if matches!(r.mode, ModeId::Bash) {
				"bash"
			} else {
				"zsh"
			};
			let mut init = ShellInit { mode: r.mode, argv0: argv0.into(), ..skeleton_init(&[]) };
			init.env.extend(
				r.env
					.iter()
					.map(|&(n, v)| (BString::from(n), BString::from(v))),
			);
			let mut rig = Rig::new(host(&log, r.names), init);
			let status = rig.run(Script::command(r.src.as_bytes().to_vec()), fault);
			let got = (
				log.lock().clone(),
				String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
				status,
			);
			let (shell, host, store) = rig.parts();
			host.assert_no_leaks(shell, store);
			let want = (r.runs.iter().map(|&run| run.to_owned()).collect(), String::new(), 0);
			if got != want {
				bad.push(format!(
					"{:?} {:?} {:?} (restored every {every} ops)\n  want {want:?}\n  got  {got:?}",
					r.mode, r.env, r.src
				));
			}
		}
	}
	bad
}

/// Every row matches zsh or bash in each of the three runs.
fn check(rows: &[Row]) {
	let bad = mismatches(rows);
	assert!(bad.is_empty(), "{} of {} runs differ:\n{}", bad.len(), rows.len() * 3, bad.join("\n"));
}

/// zsh: an imported entry keeps its place and `_` takes its place, a
/// `BASH_FUNC_` entry too (zsh defines no function from it); `OLDPWD`
/// starts as `PWD`, last or in an imported entry's place; an export, an
/// export after `unset` or `typeset +x`, and a new name's prefix assignment
/// go last; an assignment keeps the place, and so does an external's prefix
/// assignment (made in its child), during the command and after it, `exec`
/// too; a local or a builtin's or function's prefix assignment moves the
/// name last, and the outer entry goes last again when the function or
/// builtin ends, the names a scope bound in the order of zsh's parameter
/// table; a subshell keeps its own order.
#[test]
fn zsh_passes_its_environ_in_order() {
	check(&[
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "export C=3; unset A; export A=4; f(){ local -x B=5; /usr/bin/env; }; f; \
			        /usr/bin/env",
			names: &["A", "B", "C", "_"],
			runs:  &["C=3|A=4|B=5|_=/usr/bin/env", "C=3|A=4|B=1|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "X=1 Y=2 /usr/bin/env; B=9 /usr/bin/env",
			names: &["A", "B", "X", "Y", "_"],
			runs:  &["B=1|A=2|X=1|Y=2|_=/usr/bin/env", "B=9|A=2|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "B=9 /usr/bin/env; /usr/bin/env",
			names: &["A", "B", "_"],
			runs:  &["B=9|A=2|_=/usr/bin/env", "B=1|A=2|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "g(){ /usr/bin/env; }; B=9 g; /usr/bin/env",
			names: &["A", "B", "_"],
			runs:  &["A=2|B=9|_=/usr/bin/env", "A=2|B=1|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "B=9 :; /usr/bin/env",
			names: &["A", "B", "_"],
			runs:  &["A=2|B=1|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "B=9 exec /usr/bin/env",
			names: &["A", "B", "_"],
			runs:  &["B=9|A=2|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "g(){ /usr/bin/env; }; A=7 Z=1 g; /usr/bin/env",
			names: &["A", "B", "Z", "_"],
			runs:  &["B=1|A=7|Z=1|_=/usr/bin/env", "B=1|A=2|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "typeset +x B; export B; /usr/bin/env; B=3; /usr/bin/env",
			names: &["A", "B", "_"],
			runs:  &["A=2|B=1|_=/usr/bin/env", "A=2|B=3|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("_", "foo"), ("A", "1")],
			src:   "/usr/bin/env",
			names: &["_", "A"],
			runs:  &["_=/usr/bin/env|A=1"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("XA", "1"), ("XB", "2"), ("QQ", "3"), ("ZZ", "4"), ("MM", "5")],
			src:   "f(){ local MM ZZ QQ XB XA; }; f; /usr/bin/env",
			names: &["XA", "XB", "QQ", "ZZ", "MM", "_"],
			runs:  &["QQ=3|ZZ=4|MM=5|XA=1|XB=2|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "( export N=1; f(){ local -x B=5; /usr/bin/env; }; f; /usr/bin/env )",
			names: &["A", "B", "N", "_"],
			runs:  &["A=2|N=1|B=5|_=/usr/bin/env", "A=2|N=1|B=1|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("BASH_FUNC_f%%", "() {  echo hi\n}"), ("A", "2")],
			src:   "(( ${+functions[f]} )) && exit 3; /usr/bin/env; f(){ echo hi; }; /usr/bin/env",
			names: &["A", "B", "BASH_FUNC_f%%", "BASH_FUNC_f()", "_"],
			runs:  &["B=1|BASH_FUNC_f%%|A=2|_=/usr/bin/env", "B=1|BASH_FUNC_f%%|A=2|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "/usr/bin/env",
			names: &["A", "B", "PWD", "OLDPWD", "_"],
			runs:  &["B=1|A=2|PWD=/|OLDPWD=/|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Zsh,
			env:   &[("OLDPWD", "/x"), ("B", "1")],
			src:   "/usr/bin/env",
			names: &["B", "PWD", "OLDPWD", "_"],
			runs:  &["OLDPWD=/|B=1|PWD=/|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::ZshSh,
			env:   &[("B", "1"), ("A", "2")],
			src:   "/usr/bin/env",
			names: &["A", "B", "PWD", "OLDPWD", "_"],
			runs:  &["B=1|A=2|PWD=/|OLDPWD=/|_=/usr/bin/env"],
		},
	]);
}

/// bash: the entries whose names are no identifiers, the temporary
/// environment, each function's locals from the innermost (a table that
/// grows when it holds twice its buckets), the global variables, the
/// functions, each table in its bucket order, newest first in a bucket;
/// `_` last. An imported variable was created in the environment's order,
/// one recreated after `unset` at the end; a subshell keeps the tables.
#[test]
fn bash_passes_its_tables_in_order() {
	check(&[
		Row {
			mode:  ModeId::Bash,
			env:   &[("B", "1"), ("A", "2")],
			src:   "export C=3; unset A; export A=4; f(){ local -x B=5; /usr/bin/env; }; f; \
			        /usr/bin/env",
			names: &["A", "B", "C", "_"],
			runs:  &["B=5|C=3|A=4|_=/usr/bin/env", "C=3|B=1|A=4|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Bash,
			env:   &[("B", "1"), ("A", "2")],
			src:   "X=1 Y=2 /usr/bin/env",
			names: &["A", "B", "X", "Y", "_"],
			runs:  &["Y=2|X=1|B=1|A=2|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Bash,
			env:   &[("B", "1"), ("A", "2")],
			src:   "g(){ /usr/bin/env; }; A=7 Z=1 g; /usr/bin/env",
			names: &["A", "B", "Z", "_"],
			runs:  &["Z=1|A=7|B=1|_=/usr/bin/env", "B=1|A=2|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Bash,
			env:   &[],
			src:   "f(){ local -x L1=1 L2=2 L3=3 L4=4 L5=5 L6=6 L7=7 L8=8 L9=9; g; }; g(){ local -x \
			        M=1; /usr/bin/env; }; f",
			names: &["M", "L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8", "L9"],
			runs:  &["M=1|L9=9|L8=8|L1=1|L3=3|L2=2|L5=5|L4=4|L7=7|L6=6"],
		},
		Row {
			mode:  ModeId::Bash,
			env:   &[("JP", "4"), ("CLH", "2"), ("E1", "3"), ("BKD", "1")],
			src:   "export E0=1 JQ=2; /usr/bin/env",
			names: &["BKD", "CLH", "E1", "JP", "E0", "JQ", "_"],
			runs:  &["BKD=1|CLH=2|JQ=2|E0=1|E1=3|JP=4|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Bash,
			env:   &[("A-B", "1"), ("C", "2"), ("x.y", "3")],
			src:   "f(){ :; }; export -f f; X=1 /usr/bin/env",
			names: &["x.y", "A-B", "X", "C", "BASH_FUNC_f%%", "_"],
			runs:  &["x.y=3|A-B=1|X=1|C=2|BASH_FUNC_f%%|_=/usr/bin/env"],
		},
		Row {
			mode:  ModeId::Bash,
			env:   &[("B", "1"), ("A", "2")],
			src:   "( export N=1; f(){ local -x B=5; /usr/bin/env; }; f; /usr/bin/env )",
			names: &["A", "B", "N", "_"],
			runs:  &["B=5|N=1|A=2|_=/usr/bin/env", "N=1|B=1|A=2|_=/usr/bin/env"],
		},
	]);
}

/// Control: a wrong expectation is reported, in each of the three runs.
#[test]
fn control_a_wrong_expectation_is_reported() {
	let row = Row {
		mode:  ModeId::Zsh,
		env:   &[("B", "1"), ("A", "2")],
		src:   "/usr/bin/env",
		names: &["A", "B"],
		runs:  &["A=2|B=1"],
	};
	assert_eq!(mismatches(&[row]).len(), 3);
}
