//! pi's extras through a [`Session`]: utilities and process builtins as engine
//! tasks, the command-running extras as tool calls, pi's gates, and the
//! withheld `suspend`, with real processes.

#![cfg(unix)]

use std::{
	io::{self, Read as _, Seek as _},
	os::unix::ffi::OsStrExt as _,
	path::Path,
	sync::Arc,
	time::{Duration, Instant},
};

use async_trait::async_trait;
use bstr::BString;
use omp_vfs::{FileHandle, FileSystem, FileType, Metadata, OpenOptions, Permissions, ReadDir};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
	bash::{Event, EventData, EventKind, EventMask, EventSink, WaitKey},
	session::{RunOptions, RunStdio, Session, SessionConfig},
	vfs::VfsFs,
};

fn utf8_locale() -> &'static str {
	if cfg!(target_os = "linux") {
		"C.UTF-8"
	} else {
		"en_US.UTF-8"
	}
}

/// The process environment without pi's switches, plus `extra`.
fn env_with(extra: &[(&str, &str)]) -> Vec<(BString, BString)> {
	std::env::vars_os()
		.filter(|(name, _)| !name.as_bytes().starts_with(b"PI_"))
		.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
		.chain(
			extra
				.iter()
				.map(|&(k, v)| (BString::from(k), BString::from(v))),
		)
		.collect()
}

fn session_in(dir: &Path, extra: &[(&str, &str)]) -> Session {
	session_with(dir, env_with(extra))
}

/// A session in `dir` whose environment is `env` alone.
fn session_with(dir: &Path, env: Vec<(BString, BString)>) -> Session {
	Session::new(SessionConfig {
		env,
		cwd: BString::from(dir.as_os_str().as_bytes()),
		fs: Box::new(crate::sys::StdFs::default()),
		vfs: None,
		runtime: tokio::runtime::Handle::current(),
		extras: None,
		output_decoding: None,
		term_grace: crate::host::TERM_GRACE,
	})
	.unwrap()
}

fn session() -> Session {
	session_in(&std::env::current_dir().unwrap(), &[])
}

struct Ran {
	status:    i32,
	cancelled: bool,
	stdout:    String,
	stderr:    String,
	elapsed:   Duration,
}

fn read_back(mut file: std::fs::File) -> String {
	file.rewind().unwrap();
	let mut text = String::new();
	file.read_to_string(&mut text).unwrap();
	text
}

async fn run_with(s: &mut Session, options: RunOptions, cancel: CancellationToken) -> Ran {
	let (out, err) = (tempfile::tempfile().unwrap(), tempfile::tempfile().unwrap());
	let stdio = RunStdio {
		stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
		stdout: Some(out.try_clone().unwrap()),
		stderr: Some(err.try_clone().unwrap()),
	};
	let started = Instant::now();
	let outcome = s.run_with(options, stdio, cancel).await.unwrap();
	Ran {
		status:    outcome.status,
		cancelled: outcome.cancelled,
		stdout:    read_back(out),
		stderr:    read_back(err),
		elapsed:   started.elapsed(),
	}
}

async fn run(s: &mut Session, command: &str) -> Ran {
	run_with(s, RunOptions::new(command), CancellationToken::new()).await
}

/// stdout of `command`, which must succeed.
async fn out(s: &mut Session, command: &str) -> String {
	let ran = run(s, command).await;
	assert_eq!(ran.status, 0, "{command}: stderr {:?}", ran.stderr);
	ran.stdout
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sort_is_pis_extra() {
	let mut s = session();
	assert_eq!(out(&mut s, "printf 'b\\na\\n' | sort").await, "a\nb\n");
	assert_eq!(out(&mut s, "type sort").await, "sort is a shell builtin\n");
	assert_eq!(out(&mut s, "command -v sort").await, "sort\n");
	// No PATH needed: the extra is not a program.
	assert_eq!(out(&mut s, "(PATH=/nonexistent; printf 'b\\na\\n' | sort)").await, "a\nb\n");
	// Process builtins are extras too.
	assert_eq!(out(&mut s, "type -t sleep ps").await, "builtin\nbuiltin\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn extras_compose_with_builtins_and_each_other() {
	let mut s = session();
	assert_eq!(out(&mut s, "echo x | cat | head -n1").await, "x\n");
	assert_eq!(out(&mut s, "printf '1\\n2\\n3\\n' | cat | head -n1").await, "1\n");
	assert_eq!(
		out(&mut s, "printf 'b\\na\\n' | sort | while read -r l; do echo \"<$l>\"; done").await,
		"<a>\n<b>\n"
	);
	assert_eq!(out(&mut s, "x=$(printf 'b\\na\\n' | sort); echo \"[$x]\"").await, "[a\nb]\n");
	assert_eq!(out(&mut s, "printf 'b\\na\\n' | sort | tr a-z A-Z").await, "A\nB\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_extra_reads_no_input_it_does_not_use() {
	let mut s = session();
	// `basename` never reads fd 0: the loop keeps every line.
	assert_eq!(
		out(&mut s, "printf 'a\\nb\\nc\\n' | while read -r l; do basename \"/x/$l\"; done").await,
		"a\nb\nc\n"
	);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn failures_keep_their_status() {
	let mut s = session();
	let ran = run(&mut s, "sort < /definitely/missing").await;
	assert_eq!(ran.status, 1, "stderr: {:?}", ran.stderr);
	assert!(ran.stderr.contains("/definitely/missing"), "stderr: {:?}", ran.stderr);
	let ran = run(&mut s, "sort /definitely/missing").await;
	assert_ne!(ran.status, 0);
	assert!(ran.stderr.starts_with("sort: "), "stderr: {:?}", ran.stderr);
	assert!(ran.stderr.contains("No such file or directory"), "stderr: {:?}", ran.stderr);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn background_extras_are_jobs() {
	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	let ran = run(
		&mut s,
		"printf 'b\\na\\n' > in.txt; sort < in.txt > out.txt & wait $!; echo \"status $?\"; cat \
		 out.txt",
	)
	.await;
	assert_eq!(
		(ran.status, ran.stdout.as_str()),
		(0, "status 0\na\nb\n"),
		"stderr: {:?}",
		ran.stderr
	);
	assert_eq!(out(&mut s, "sleep 0.1 & sleep 0.1 & wait; echo done").await, "done\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_ends_an_extra_promptly() {
	/// Rings when a command of the run parks on a native task: an extra
	/// runs and the shell waits for it.
	#[derive(Default)]
	struct ParkedOnExtra(tokio::sync::Notify);
	impl EventSink for ParkedOnExtra {
		fn mask(&self) -> EventMask {
			EventMask::of(EventKind::Blocked)
		}

		fn event(&self, ev: &Event<'_>) {
			if let EventData::Blocked { key: WaitKey::Task(_) } = ev.data {
				self.0.notify_one();
			}
		}
	}

	let mut s = session();
	let cancel = CancellationToken::new();
	let parked = Arc::new(ParkedOnExtra::default());
	// The sleep outlives the runner's bound: only the cancel ends it.
	let sleep = format!("sleep {}", crate::testkit::child::LIFETIME.as_secs());
	let options = RunOptions { events: Some(parked.clone()), ..RunOptions::new(sleep) };
	let trigger = cancel.clone();
	// The cancel reaches `sleep` while it runs, not the command before it
	// starts.
	let cancelling = async {
		tokio::time::timeout(Duration::from_secs(20), parked.0.notified())
			.await
			.expect("the shell never parked on `sleep`");
		trigger.cancel();
	};
	let (ran, ()) = tokio::join!(run_with(&mut s, options, cancel), cancelling);
	assert!(ran.cancelled);
	// The claim is that the cancel ends the extra promptly: the runner's bound
	// fails a run that never ends, not one that ends late.
	assert!(ran.elapsed < Duration::from_secs(5), "took {:?}", ran.elapsed);
	// The session stays usable.
	assert_eq!(out(&mut s, "echo alive").await, "alive\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pis_switches_hand_utilities_to_path() {
	let dir = std::env::current_dir().unwrap();
	let mut off = session_in(&dir, &[("PI_DISABLE_UUTILS_BUILTINS", "1")]);
	assert_eq!(out(&mut off, "type -t sort").await, "file\n");
	assert_eq!(out(&mut off, "printf 'b\\na\\n' | sort").await, "a\nb\n");
	assert_eq!(out(&mut off, "type -t sleep").await, "builtin\n", "process builtins stay");
	let mut rm_off = session_in(&dir, &[("PI_DISABLE_RM_BUILTIN", "1")]);
	assert_eq!(out(&mut rm_off, "type -t rm mv").await, "file\nbuiltin\n");
	let mut destructive = session_in(&dir, &[("PI_DISABLE_UUTILS_DESTRUCTIVE", "true")]);
	assert_eq!(out(&mut destructive, "type -t cp cat").await, "file\nbuiltin\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_runs_its_command_through_the_shell() {
	let mut s = session();
	assert_eq!(out(&mut s, "type -t env xargs find").await, "builtin\nbuiltin\nbuiltin\n");
	assert_eq!(out(&mut s, "env FOO=1 sh -c 'echo $FOO'").await, "1\n");
	assert_eq!(out(&mut s, "HOME=/h; env -u HOME sh -c 'echo ${HOME-unset}'").await, "unset\n");
	assert_eq!(out(&mut s, "env -i FOO=2 sh -c 'echo \"$FOO-${HOME-none}\"'").await, "2-none\n");
	assert_eq!(out(&mut s, "env -i FOO=2 printenv FOO").await, "2\n");
	// The change stays in the command's subshell.
	assert_eq!(out(&mut s, "export BAR=x; env BAR=y true; echo $BAR").await, "x\n");
	// Its stdin is the caller's.
	assert_eq!(out(&mut s, "echo piped | env cat").await, "piped\n");
}

/// The lines of `out` a row compares: an entry of one of the names `A`,
/// `B`, `X`, `L` and `_`, or a line that is no entry, joined with `|`.
fn entries_of_interest(out: &str) -> String {
	out.lines()
		.filter(|line| !line.is_empty())
		.filter(|line| match line.split_once('=') {
			Some((name, _)) if name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') => {
				["A", "B", "X", "L", "_"].contains(&name)
			},
			_ => true,
		})
		.collect::<Vec<_>>()
		.join("|")
}

/// Each row run in a session whose environment is `B=1 A=2
/// PATH=/usr/bin:/bin`, as itself and as the command of `zsh -f -c`: the
/// runs that differ from bash's or zsh's.
async fn passed_env_mismatches(rows: &[(&str, &str, &str)]) -> Vec<String> {
	let dir = tempfile::tempdir().unwrap();
	let env = [("B", "1"), ("A", "2"), ("PATH", "/usr/bin:/bin")]
		.map(|(name, value)| (BString::from(name), BString::from(value)))
		.to_vec();
	let mut s = session_with(dir.path(), env);
	let mut bad = Vec::new();
	for &(src, bash, zsh) in rows {
		let quoted = format!("zsh -fc '{}'", src.replace('\'', "'\\''"));
		for (command, want) in [(src.to_owned(), bash), (quoted, zsh)] {
			let ran = run(&mut s, &command).await;
			let got = (entries_of_interest(&ran.stdout), ran.status);
			if got != (want.to_owned(), 0) {
				bad.push(format!("{command:?}\n  want {want:?}\n  got  {got:?} {:?}", ran.stderr));
			}
		}
	}
	bad
}

/// A utility the shell runs (`env`, `printenv`) gets `_` as the file the
/// shell found for it. A program that `env`, `xargs` or `find -exec` runs
/// gets the utility's environment as the utility got it from the shell:
/// in the shell's order,
/// with `_` the file the shell found for the utility, which it passes on
/// as it is (to a nested `env` and to `sh` too), and with `env`'s changes
/// applied as `setenv` and `unsetenv` do: a new name last, one set again
/// (`_` too) in its place, one taken out gone. Expected output from
/// `bash -c` 5.3.0 and `zsh -f -c` 5.9 started by `env -i B=1 A=2
/// PATH=/usr/bin:/bin` (GNU coreutils and findutils, `sh` dash), the same
/// in 3 runs; the two differ only in the shell's own order (bash passes a
/// function's locals and a command's temporary environment first).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_utilitys_program_gets_the_utilitys_environment() {
	let bad = passed_env_mismatches(&[
		("env X=1 /usr/bin/env", "B=1|A=2|_=/usr/bin/env|X=1", "B=1|A=2|_=/usr/bin/env|X=1"),
		("env sh -c 'echo \"sh:$_\"'", "sh:/usr/bin/env", "sh:/usr/bin/env"),
		("env printenv _", "/usr/bin/env", "/usr/bin/env"),
		("env -i X=1 /usr/bin/env", "X=1", "X=1"),
		("env -u B /usr/bin/env", "A=2|_=/usr/bin/env", "A=2|_=/usr/bin/env"),
		("env B=9 /usr/bin/env", "B=9|A=2|_=/usr/bin/env", "B=9|A=2|_=/usr/bin/env"),
		("xargs /usr/bin/env </dev/null", "B=1|A=2|_=/usr/bin/xargs", "B=1|A=2|_=/usr/bin/xargs"),
		(
			"find . -maxdepth 0 -exec /usr/bin/env ';'",
			"B=1|A=2|_=/usr/bin/find",
			"B=1|A=2|_=/usr/bin/find",
		),
		("xargs sh -c 'echo \"sh:$_\"' </dev/null", "sh:/usr/bin/xargs", "sh:/usr/bin/xargs"),
		(
			"find . -maxdepth 0 -exec sh -c 'echo \"sh:$_\"' ';'",
			"sh:/usr/bin/find",
			"sh:/usr/bin/find",
		),
		(
			"f(){ local -x L=1; env /usr/bin/env; }; f",
			"L=1|B=1|A=2|_=/usr/bin/env",
			"B=1|A=2|L=1|_=/usr/bin/env",
		),
		("X=5 env /usr/bin/env", "X=5|B=1|A=2|_=/usr/bin/env", "B=1|A=2|X=5|_=/usr/bin/env"),
		("env _=x /usr/bin/env", "B=1|A=2|_=x", "B=1|A=2|_=x"),
		("env env X=1 /usr/bin/env", "B=1|A=2|_=/usr/bin/env|X=1", "B=1|A=2|_=/usr/bin/env|X=1"),
		("xargs printenv _ </dev/null", "/usr/bin/xargs", "/usr/bin/xargs"),
		("find . -maxdepth 0 -exec printenv _ ';'", "/usr/bin/find", "/usr/bin/find"),
		("echo x | xargs -I{} /usr/bin/env", "B=1|A=2|_=/usr/bin/xargs", "B=1|A=2|_=/usr/bin/xargs"),
		("env", "B=1|A=2|_=/usr/bin/env", "B=1|A=2|_=/usr/bin/env"),
		("printenv _", "/usr/bin/printenv", "/usr/bin/printenv"),
		("env -u _ /usr/bin/env", "B=1|A=2", "B=1|A=2"),
		("f(){ env; }; X=3 f", "X=3|B=1|A=2|_=/usr/bin/env", "B=1|A=2|X=3|_=/usr/bin/env"),
	])
	.await;
	assert!(bad.is_empty(), "{} runs differ:\n{}", bad.len(), bad.join("\n"));
}

/// Control: a wrong expectation is reported, for bash and for zsh.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn control_a_wrong_passed_environment_is_reported() {
	let bad = passed_env_mismatches(&[("env X=1 /usr/bin/env", "X=1|B=1|A=2", "X=1|B=1|A=2")]).await;
	assert_eq!(bad.len(), 2, "{bad:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_clear_and_unset_remove_inherited_non_shell_entries() {
	// What a program spawned with an empty environment sees anyway: a test
	// runner may add variables to every process this one spawns (cango's
	// tracer adds `CANGO_TRACE`).
	let injected = std::process::Command::new("/usr/bin/env")
		.env_clear()
		.output()
		.unwrap()
		.stdout;
	let injected: Vec<&[u8]> = injected
		.split(|&b| b == b'\n')
		.filter_map(|line| line.split(|&b| b == b'=').next())
		.filter(|name| !name.is_empty())
		.collect();
	let own = |out: String| -> String {
		let mut kept = String::new();
		for line in out.lines() {
			if !injected.contains(&line.split('=').next().unwrap_or_default().as_bytes()) {
				kept.push_str(line);
				kept.push('\n');
			}
		}
		kept
	};
	let mut s = session_in(&std::env::current_dir().unwrap(), &[
		("PI_PROBE-DASH", "1"),
		("PI_PROBE_PLAIN", "1"),
	]);
	let plain = out(&mut s, "/usr/bin/env").await;
	assert!(plain.lines().any(|line| line == "PI_PROBE-DASH=1"));
	assert!(plain.lines().any(|line| line == "PI_PROBE_PLAIN=1"));
	assert_eq!(own(out(&mut s, "env -i /usr/bin/env").await), "");
	assert_eq!(own(out(&mut s, "env -i A=1 /usr/bin/env").await), "A=1\n");
	assert_eq!(own(out(&mut s, "env -i 'PI_PROBE-DASH=2' /usr/bin/env").await), "PI_PROBE-DASH=2\n");
	// A command-prefix assignment shadows the exported global: clearing or
	// removing the binding must not uncover the global's value.
	assert_eq!(own(out(&mut s, "PI_PROBE_PLAIN=temp env -i /usr/bin/env").await), "");
	let shadowed = out(&mut s, "PI_PROBE_PLAIN=temp env -u PI_PROBE_PLAIN /usr/bin/env").await;
	assert!(
		!shadowed
			.lines()
			.any(|line| line.starts_with("PI_PROBE_PLAIN="))
	);
	assert_eq!(
		own(out(&mut s, "f() { local -x PI_PROBE_PLAIN=local; env -i /usr/bin/env; }; f").await),
		""
	);
	let unset = out(&mut s, "env -u 'PI_PROBE-DASH' /usr/bin/env").await;
	assert!(!unset.lines().any(|line| line.starts_with("PI_PROBE-DASH=")));
	assert!(unset.lines().any(|line| line == "PI_PROBE_PLAIN=1"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_runs_builtins_and_programs() {
	let mut s = session();
	assert_eq!(out(&mut s, "printf '1\\n2\\n' | xargs -n1 echo").await, "1\n2\n");
	assert_eq!(out(&mut s, "echo hi | xargs sh -c 'echo \"[$1]\"' sh").await, "[hi]\n");
	assert_eq!(out(&mut s, "echo hi | xargs /bin/echo").await, "hi\n");
	assert_eq!(out(&mut s, "printf 'b\\na\\n' | xargs -n1 echo | sort").await, "a\nb\n");
}

/// `sh` behind a symlink at a path of about 3500 bytes (the directory goes
/// with the guard). Linux's `execve` copies the program's path onto the new
/// stack with the command line, while xargs counts only the command line and
/// the environment against `sysconf(_SC_ARG_MAX)`, with 2048 bytes to spare:
/// Linux refuses a line xargs filled. gVisor counts neither the path nor the
/// environment against the argument strings' limit, so it refuses a full line
/// only in a process with [`ROOM_TO_REFUSE`] (see [`with_room_to_refuse`]).
#[cfg(target_os = "linux")]
fn sh_at_a_long_path() -> (tempfile::TempDir, String) {
	let dir = tempfile::tempdir().unwrap();
	let mut path = dir.path().to_path_buf();
	while path.as_os_str().len() < 3300 {
		path.push("d".repeat(250));
	}
	std::fs::create_dir_all(&path).unwrap();
	path.push("sh");
	std::os::unix::fs::symlink("/bin/sh", &path).unwrap();
	let path = path.into_os_string().into_string().unwrap();
	assert!(path.len() < 4000, "{} bytes is too close to PATH_MAX", path.len());
	(dir, path)
}

/// The soft stack limit, in bytes, of the process each test that needs a full
/// line refused runs in ([`with_room_to_refuse`]). glibc's
/// `sysconf(_SC_ARG_MAX)` and Linux's exec limit are each a quarter of it,
/// 4 MiB. gVisor's `execve` takes 2 MiB of argument strings, with their NULs,
/// whatever the stack limit (`ExecMaxTotalSize` in gVisor's
/// `pkg/sentry/syscalls/linux/sys_thread.go`), and counts the environment
/// apart. So at this limit a full line xargs or find fills holds about 4 MiB
/// of strings, which gVisor refuses as Linux does, and half of one runs on
/// both. At 8 MiB, a pod's default and the most a setuid program such as
/// `sudo` starts with (Linux caps a secure exec's soft stack limit at
/// `_STK_LIM`), xargs' full line holds less than 2 MiB of strings, and gVisor
/// runs it whole.
#[cfg(target_os = "linux")]
const ROOM_TO_REFUSE: libc::rlim_t = 16 << 20;

/// The variable naming the test a child process of this test binary runs
/// with [`ROOM_TO_REFUSE`].
#[cfg(target_os = "linux")]
const ROOM_TO_REFUSE_TEST: &str = "PI_SHELL_TEST_ROOM_TO_REFUSE";

/// Whether the test `name` of this module runs its checks here: the first
/// call of each test whose checks need the system to refuse a full line.
///
/// In a child process of this test binary that runs `name` alone (named by
/// [`ROOM_TO_REFUSE_TEST`]), it sets the process's soft stack limit to
/// [`ROOM_TO_REFUSE`] and returns `true`; the limit is the whole process's,
/// so only a process that runs one test sets it. Anywhere else it runs `name`
/// in such a child, and returns `false` once the child passed, or panics with
/// the child's output.
#[cfg(target_os = "linux")]
async fn with_room_to_refuse(name: &str) -> bool {
	let test = format!("suites::extras::{name}");
	if std::env::var_os(ROOM_TO_REFUSE_TEST).is_some_and(|named| named == test.as_str()) {
		let mut stack = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
		// SAFETY: getrlimit writes into the struct it is given.
		assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_STACK, &raw mut stack) }, 0);
		assert!(
			stack.rlim_max >= ROOM_TO_REFUSE,
			"the hard stack limit {} is below {ROOM_TO_REFUSE} bytes: gVisor would run every full \
			 line",
			stack.rlim_max
		);
		stack.rlim_cur = ROOM_TO_REFUSE;
		// SAFETY: a plain setrlimit of this process, which runs this test alone.
		let set = unsafe { libc::setrlimit(libc::RLIMIT_STACK, &raw const stack) };
		assert_eq!(set, 0, "setrlimit: {}", io::Error::last_os_error());
		// SAFETY: plain call without pointer arguments.
		let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) };
		assert_eq!(arg_max as libc::rlim_t, ROOM_TO_REFUSE / 4, "sysconf(_SC_ARG_MAX)");
		return true;
	}
	let child = tokio::process::Command::new(std::env::current_exe().unwrap())
		.args(["--exact", &test, "--nocapture", "--test-threads=1"])
		.env(ROOM_TO_REFUSE_TEST, &test)
		.stdin(std::process::Stdio::null())
		.output()
		.await
		.unwrap();
	let (out, err) =
		(String::from_utf8_lossy(&child.stdout), String::from_utf8_lossy(&child.stderr));
	assert!(
		child.status.success() && out.contains("1 passed"),
		"{test} with a {ROOM_TO_REFUSE}-byte stack: {}\n{out}{err}",
		child.status
	);
	false
}

/// A command that prints an `@ N` line for its N arguments, then each of
/// them on a line of its own: `sh -c` and its script, as shell words.
#[cfg(target_os = "linux")]
const SHOW_ARGS: &str = r#"-c 'echo "@ $#"; printf "%s\n" "$@"' sh"#;

/// The arguments of each line [`SHOW_ARGS`] ran, in order.
#[cfg(target_os = "linux")]
fn lines_run(stdout: &str) -> Vec<Vec<&str>> {
	let mut lines: Vec<(usize, Vec<&str>)> = Vec::new();
	for row in stdout.lines() {
		match row.strip_prefix("@ ") {
			Some(count) => lines.push((count.parse().unwrap(), Vec::new())),
			None => lines
				.last_mut()
				.expect("an argument before any line")
				.1
				.push(row),
		}
	}
	for (count, args) in &lines {
		assert_eq!(*count, args.len(), "a line printed its arguments whole");
	}
	lines.into_iter().map(|(_, args)| args).collect()
}

/// Words of 255 bytes, more than one line holds, written one per line to
/// `words` in `dir`: run by [`sh_at_a_long_path`], the first, full line
/// xargs builds of them is one the kernel refuses.
#[cfg(target_os = "linux")]
fn words_past_a_full_line(dir: &Path) -> Vec<String> {
	// SAFETY: plain call without pointer arguments.
	let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize;
	let words: Vec<String> = (0..arg_max / 256)
		.map(|i| format!("{i:07}{}", "x".repeat(248)))
		.collect();
	std::fs::write(dir.join("words"), words.join("\n") + "\n").unwrap();
	words
}

/// How often `stderr` reports a command line the system refused as too
/// long: in `E2BIG`'s words, or in `ENAMETOOLONG`'s or `ENOMEM`'s, which GKE
/// Sandbox (gVisor) says instead (`ENOMEM` when the line's strings end
/// exactly on its 2 MiB, which depends on the long path's length).
#[cfg(target_os = "linux")]
fn too_long_reports(stderr: &str) -> usize {
	["Argument list too long", "File name too long", "Cannot allocate memory"]
		.iter()
		.map(|words| stderr.matches(words).count())
		.sum()
}

/// xargs in the shell: a full line the kernel refuses as too long runs
/// again as two halves, with nothing printed for the refusal, and every
/// argument still runs once, in order; one argument too long on its own is
/// xargs' error, GNU's, printed once.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_splits_a_line_the_kernel_refuses_as_too_long() {
	if !with_room_to_refuse("xargs_splits_a_line_the_kernel_refuses_as_too_long").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	let mut s = session_in(dir.path(), &[]);
	let (_long, sh) = sh_at_a_long_path();
	let ran = run(&mut s, &format!("xargs -t -a words {sh} {SHOW_ARGS}")).await;
	// `-t` traces each line before it is tried.
	let (traces, reported): (Vec<&str>, Vec<&str>) =
		ran.stderr.lines().partition(|line| line.starts_with(&sh));
	assert_eq!((ran.status, reported), (0, vec![]), "every line runs, and nothing else is reported");
	let lines = lines_run(&ran.stdout);
	assert!(lines.concat() == words, "the arguments did not each run once, in order");
	let tried: Vec<usize> = traces
		.iter()
		.map(|trace| trace.split(' ').filter(|word| word.len() == 255).count())
		.collect();
	let full = tried[0];
	assert!(
		lines[0].len() < full && tried.get(1) == Some(&(full / 2)),
		"the first, full line of {full} arguments was not refused and halved: {} ran first, and the \
		 next line tried had {:?}",
		lines[0].len(),
		tried.get(1)
	);

	// One argument that fits xargs' count after the long path (a full
	// line's arguments, 256 bytes and an argv pointer each, less a margin),
	// which the kernel refuses.
	let big = "x".repeat(full * (256 + size_of::<*const u8>()) - 128);
	std::fs::write(dir.path().join("big"), format!("{big}\n")).unwrap();
	let ran = run(&mut s, &format!("xargs -a big {sh} {SHOW_ARGS}")).await;
	assert_eq!((ran.status, ran.stdout.as_str()), (1, ""), "{}", ran.stderr);
	assert_eq!(ran.stderr, "xargs: can't call exec() due to argument size restrictions\n");
}

/// xargs in the shell, for a full line whose argument strings, with their
/// NULs, end exactly on gVisor's 2 MiB with more to come: GKE Sandbox before
/// google/gvisor@bd278996 refuses it with `ENOMEM`, not `ENAMETOOLONG`, and
/// it still runs again as two halves with nothing printed; every argument
/// runs once, in order. Other systems refuse the line as any full line
/// ([`sh_at_a_long_path`]), so the checks hold everywhere. The first word's
/// length puts a string boundary on the 2 MiB, whatever the long path's
/// length (it depends on `TMPDIR`).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_splits_a_line_whose_strings_end_on_gvisors_limit() {
	if !with_room_to_refuse("xargs_splits_a_line_whose_strings_end_on_gvisors_limit").await {
		return;
	}
	/// gVisor's `ExecMaxTotalSize`.
	const GVISOR_EXEC_ARGS_MAX: usize = 2 << 20;
	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	let (_long, sh) = sh_at_a_long_path();
	// The strings xargs puts before the words, as `sh {SHOW_ARGS}` gives
	// them: the program, `-c`, the script, `sh`.
	let script = r#"echo "@ $#"; printf "%s\n" "$@""#;
	assert_eq!(SHOW_ARGS, format!("-c '{script}' sh"), "the script is SHOW_ARGS'");
	let before: usize = [sh.as_str(), "-c", script, "sh"]
		.iter()
		.map(|arg| arg.len() + 1)
		.sum();
	// A first word that brings them to a multiple of 256, then words of 256
	// bytes with their NULs: a word ends on every multiple, 2 MiB too.
	let mut first = (256 - (before + 1) % 256) % 256;
	if first < 8 {
		first += 256;
	}
	assert_eq!((before + first + 1) % 256, 0);
	// SAFETY: plain call without pointer arguments.
	let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize;
	let words: Vec<String> = std::iter::once("f".repeat(first))
		.chain((0..arg_max / 256).map(|i| format!("{i:07}{}", "x".repeat(248))))
		.collect();
	std::fs::write(dir.path().join("words"), words.join("\n") + "\n").unwrap();
	let ran = run(&mut s, &format!("xargs -t -a words {sh} {SHOW_ARGS}")).await;
	// `-t` traces each line before it is tried.
	let (traces, reported): (Vec<&str>, Vec<&str>) =
		ran.stderr.lines().partition(|line| line.starts_with(&sh));
	assert_eq!((ran.status, reported), (0, vec![]), "every line runs, and nothing else is reported");
	let lines = lines_run(&ran.stdout);
	assert!(lines.concat() == words, "the arguments did not each run once, in order");
	let tried: Vec<usize> = traces
		.iter()
		.map(|trace| {
			trace
				.split(' ')
				.filter(|word| word.len() == 255 || word.len() == first)
				.count()
		})
		.collect();
	let full = tried[0];
	// The full line's strings pass 2 MiB, so one of its words ends on it.
	let strings = before + first + 1 + (full - 1) * 256;
	assert!(strings > GVISOR_EXEC_ARGS_MAX, "the full line has {strings} bytes of strings");
	assert!(
		lines[0].len() < full && tried.get(1) == Some(&(full / 2)),
		"the first, full line of {full} arguments was not refused and halved: {} ran first, and the \
		 next line tried had {:?}",
		lines[0].len(),
		tried.get(1)
	);
}

/// `find -exec ... {} +` in the shell: it sizes its batches against the
/// process's environment, but its commands get the shell's, so a large
/// exported variable the process lacks makes the kernel refuse a full batch,
/// which runs again as two halves with nothing printed for the refusal, and
/// every file still runs once, in find's order. A line of one file the
/// kernel refuses is find's error, printed once.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_plus_splits_a_batch_the_kernel_refuses_as_too_long() {
	if !with_room_to_refuse("find_exec_plus_splits_a_batch_the_kernel_refuses_as_too_long").await {
		return;
	}
	let show_files = format!("find many -type f -exec /bin/sh {SHOW_ARGS} {{}} +");
	let dir = tempfile::tempdir().unwrap();
	std::fs::create_dir(dir.path().join("many")).unwrap();
	// SAFETY: plain call without pointer arguments.
	let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize;
	// More file arguments, of about 260 bytes each, than one line holds.
	let count = arg_max / 250;
	for i in 0..count {
		std::fs::write(
			dir.path()
				.join("many")
				.join(format!("{i:06}{}", "f".repeat(240))),
			b"",
		)
		.unwrap();
	}
	// The lines find builds, from the builtin `echo`: no exec limit refuses
	// it (gVisor refuses even a `/bin/sh` line here).
	let ran = run(&mut session_in(dir.path(), &[]), "find many -type f -exec echo {} +").await;
	assert_eq!((ran.status, ran.stderr.as_str()), (0, ""));
	let echoed: Vec<Vec<&str>> = ran
		.stdout
		.lines()
		.map(|line| line.split(' ').collect())
		.collect();
	// A full line for the `sh` command holds as many files, or one fewer:
	// its words take less room than one more file.
	let full = echoed[0].len();

	let pad = "x".repeat(16 * 1024);
	let ran = run(&mut session_in(dir.path(), &[("FIND_TEST_PAD", &pad)]), &show_files).await;
	assert_eq!(
		(ran.status, ran.stderr.as_str()),
		(0, ""),
		"every line runs, and nothing is reported"
	);
	let lines = lines_run(&ran.stdout);
	assert!(lines.concat() == echoed.concat(), "the files did not each run once, in find's order");
	assert!(
		lines[0].len() + 1 < full,
		"the first, full line was not refused and split: {} of about {full} files ran first",
		lines[0].len()
	);

	// An environment as large as the whole limit leaves no room for any line.
	let one = tempfile::tempdir().unwrap();
	std::fs::create_dir(one.path().join("many")).unwrap();
	std::fs::write(one.path().join("many/only"), b"").unwrap();
	let pad = "x".repeat(arg_max);
	let ran = run(&mut session_in(one.path(), &[("FIND_TEST_PAD", &pad)]), &show_files).await;
	assert_eq!((ran.status, ran.stdout.as_str()), (1, ""), "{}", ran.stderr);
	assert_eq!(too_long_reports(&ran.stderr), 1, "{}", ran.stderr);
}

/// A builtin's own `exec` that the system refuses as too long is the
/// shell's: its diagnostic and status 126 (`xargs` 123, `find` 1), and the
/// builtin runs once. Retrying it in halves, as for a program `xargs` or
/// `find` runs, would repeat what the builtin did before the `exec`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_builtins_refused_exec_is_not_retried() {
	let dir = tempfile::tempdir().unwrap();
	// SAFETY: plain call without pointer arguments.
	let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize;
	// An environment string longer than the whole limit: the `exec` is
	// refused with `E2BIG` whatever its arguments.
	std::fs::write(dir.path().join("pad"), "x".repeat(arg_max + 1)).unwrap();
	std::fs::create_dir(dir.path().join("many")).unwrap();
	for n in 1..=10 {
		std::fs::write(dir.path().join("many").join(n.to_string()), b"").unwrap();
	}
	let side_then_exec = r#"'echo SIDE; PAD=$(cat pad) exec /bin/sh -c "echo ran" sh'"#;
	let mut s = session_in(dir.path(), &[]);
	for (command, status) in [
		(format!("printf '%s\\n' 1 2 3 4 5 6 7 8 9 10 | xargs eval {side_then_exec}"), 123),
		(format!("find many -type f -exec eval {side_then_exec} {{}} +"), 1),
	] {
		let ran = run(&mut s, &command).await;
		assert_eq!(
			(ran.status, ran.stdout.as_str()),
			(status, "SIDE\n"),
			"{command}: {}",
			ran.stderr
		);
		assert_eq!(too_long_reports(&ran.stderr), 1, "{command}: {}", ran.stderr);
		assert!(!ran.stderr.contains("could not be run"), "{command}: {}", ran.stderr);
	}
}

/// The number of lines `-t` traced for `program` in `stderr`: the lines
/// xargs tried.
#[cfg(target_os = "linux")]
fn lines_tried(stderr: &str, program: &str) -> usize {
	stderr
		.lines()
		.filter(|line| line.starts_with(program))
		.count()
}

/// The number of lines of `stderr` that are `marker` alone: the lines a
/// trap, alias or function that echoes `marker` wrote. A count of `marker`
/// anywhere in `stderr` also counts it in the lines `-t` traced, whose
/// program path ([`sh_at_a_long_path`]) holds a temporary directory's random
/// name, which can hold `marker` (`.tmpDBGWJU` once).
#[cfg(target_os = "linux")]
fn lines_said(stderr: &str, marker: &str) -> usize {
	stderr.lines().filter(|line| *line == marker).count()
}

/// No function of the caller's runs in the commands xargs runs, as no
/// function of a shell runs in a real xargs' children: not one named `exec`,
/// `builtin` or `command` in place of the words a callout generates
/// (`builtin exec` for a program, `command` for a builtin), which a retry of
/// a refused line would run again each time.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_function_of_the_callers_runs_for_the_words_xargs_generates() {
	if !with_room_to_refuse("no_function_of_the_callers_runs_for_the_words_xargs_generates").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	std::fs::write(dir.path().join("two"), "1\n2\n").unwrap();
	let (_long, sh) = sh_at_a_long_path();
	for function in [
		r#"exec() { echo SIDE >&2; builtin exec "$@"; }"#,
		r#"builtin() { echo SIDE >&2; command builtin "$@"; }"#,
		r#"command() { echo SIDE >&2; builtin command "$@"; }"#,
	] {
		let mut s = session_in(dir.path(), &[]);
		let ran = run(&mut s, &format!("{function}; xargs -t -a words {sh} {SHOW_ARGS}")).await;
		let tried = lines_tried(&ran.stderr, &sh);
		assert!(tried > 2, "{function}: no line was refused and split: {tried} tried");
		let side = lines_said(&ran.stderr, "SIDE");
		assert_eq!((ran.status, side), (0, 0), "{function}: the function ran: {}", ran.stderr);
		assert!(
			lines_run(&ran.stdout).concat() == words,
			"{function}: the arguments did not each run once"
		);
		let ran = run(&mut s, "xargs -n1 -a two echo").await;
		let side = ran.stderr.matches("SIDE").count();
		assert_eq!(
			(ran.status, ran.stdout.as_str(), side),
			(0, "1\n2\n", 0),
			"{function}: {}",
			ran.stderr
		);
	}
}

/// The commands xargs runs start with none of the caller's functions, as
/// a program's children do: `xargs eval f` finds no `f` directly, in a
/// pipeline, in `( … )` or in `$( … )`, and the caller's
/// `command_not_found_handle` does not run. The caller keeps them, and an
/// exported one still reaches programs in the environment, unless `env -i`
/// clears it (a read-only one too).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_commands_xargs_runs_have_none_of_the_callers_functions() {
	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	let f = "f() { echo F; }";
	for command in ["eval f", "eval 'f | cat; :'", "eval '(f); :'", "eval 'echo $(f); :'"] {
		let ran = run(&mut s, &format!("{f}; echo x | xargs {command}")).await;
		assert!(!ran.stdout.contains('F'), "{command}: the caller's f ran: {}", ran.stdout);
		assert!(ran.stderr.contains("f: command not found"), "{command}: {}", ran.stderr);
	}
	let hook = "command_not_found_handle() { echo HOOK >&2; return 127; }";
	let ran = run(&mut s, &format!("{hook}; echo x | xargs eval nosuchcmd")).await;
	assert!(!ran.stderr.contains("HOOK"), "the caller's hook ran: {}", ran.stderr);
	assert_eq!(ran.status, 123, "{}", ran.stderr);
	let ran = run(&mut s, &format!("{f}; echo x | xargs eval f; f")).await;
	assert_eq!(ran.stdout, "F\n", "the caller lost its f: {}", ran.stderr);

	// No input: xargs runs `/usr/bin/env` once, with no argument.
	let ran = run(&mut s, &format!("{f}; export -f f; xargs /usr/bin/env < /dev/null")).await;
	assert!(ran.stdout.contains("BASH_FUNC_f%%=() "), "the exported f did not reach the program");
	let readonly = format!("{f}; export -f f; readonly -f f; xargs env -i /usr/bin/env < /dev/null");
	let ran = run(&mut s, &readonly).await;
	assert_eq!((ran.status, ran.stderr.as_str()), (0, ""), "{}", ran.stdout);
	assert!(!ran.stdout.contains("BASH_FUNC_f"), "env -i left the exported f: {}", ran.stdout);
}

/// A function the command xargs or `find -exec` runs defines itself is its
/// own, and runs: in `eval`, in a pipeline of it, and in a sourced file.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_function_the_command_defines_runs_in_xargs_and_find() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("lib.sh"), "h() { echo H; }\nh\n").unwrap();
	std::fs::create_dir_all(dir.path().join("r/a")).unwrap();
	std::fs::write(dir.path().join("r/0"), "").unwrap();
	std::fs::write(dir.path().join("r/a/0"), "").unwrap();
	let mut s = session_in(dir.path(), &[]);
	let g = "g() { echo G; }";
	for (command, said) in [
		(format!("echo x | xargs eval '{g}; g; :'"), "G\n"),
		(format!("echo x | xargs eval '{g}; g | cat; :'"), "G\n"),
		("echo x | xargs source lib.sh".to_owned(), "H\n"),
		(format!("find r -name 0 -exec eval '{g}; g' \\;"), "G\nG\n"),
	] {
		let ran = run(&mut s, &command).await;
		assert_eq!((ran.status, ran.stdout.as_str()), (0, said), "{command}: {}", ran.stderr);
	}
}

/// The words a callout generates (`builtin exec`, `command`, and `env`'s
/// `export` and `unset`) take none of the caller's aliases, as a program's
/// children have none: an alias would run once per attempt of a refused
/// line. Nor does the caller's `enable -n` stop them.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_words_a_callout_generates_take_no_alias_or_disabled_builtin() {
	if !with_room_to_refuse("the_words_a_callout_generates_take_no_alias_or_disabled_builtin").await
	{
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	std::fs::write(dir.path().join("two"), "1\n2\n").unwrap();
	let (_long, sh) = sh_at_a_long_path();
	for (alias, wrapper) in [
		("builtin", ""),
		("command", "env "),
		("export", "env PI_TEST_VAR=1 "),
		("unset", "env -u HOME "),
	] {
		let aliased = format!("shopt -s expand_aliases; alias {alias}='echo SIDE >&2; {alias}'");
		let command = format!("{aliased}; xargs -t -a words {wrapper}{sh} {SHOW_ARGS}");
		let ran = run(&mut session_in(dir.path(), &[]), &command).await;
		let tried = ran
			.stderr
			.lines()
			.filter(|line| line.starts_with(&format!("{wrapper}{sh}")))
			.count();
		assert!(tried > 2, "alias {alias}: no line was refused and split: {tried} tried");
		let side = lines_said(&ran.stderr, "SIDE");
		assert_eq!((ran.status, side), (0, 0), "alias {alias} ran: {}", ran.stderr);
		assert!(
			lines_run(&ran.stdout).concat() == words,
			"alias {alias}: the arguments did not each run once"
		);
	}
	let printf = crate::testkit::child::on_path("printf");
	for (builtin, command, said) in [
		("builtin", format!("xargs -a two {printf} '%s\\n'"), "1\n2\n"),
		("exec", format!("xargs -a two {printf} '%s\\n'"), "1\n2\n"),
		("command", "xargs -a two echo".to_owned(), "1 2\n"),
	] {
		let ran =
			run(&mut session_in(dir.path(), &[]), &format!("enable -n {builtin}; {command}")).await;
		assert_eq!(
			(ran.status, ran.stdout.as_str()),
			(0, said),
			"enable -n {builtin}: {}",
			ran.stderr
		);
	}
}

/// The caller's `set -x` traces `xargs` once, and none of the commands it
/// runs or retries, as GNU's xargs' children do not trace: with a refused
/// line, directly and through `env`. The caller still traces what follows.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_callers_xtrace_does_not_trace_the_commands_xargs_runs() {
	if !with_room_to_refuse("the_callers_xtrace_does_not_trace_the_commands_xargs_runs").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	let (_long, sh) = sh_at_a_long_path();
	for wrapper in ["", "env "] {
		let command = format!("set -x; xargs -t -a words {wrapper}{sh} {SHOW_ARGS}; : after");
		let ran = run(&mut session_in(dir.path(), &[]), &command).await;
		let tried = ran
			.stderr
			.lines()
			.filter(|line| line.starts_with(&format!("{wrapper}{sh}")))
			.count();
		assert!(tried > 2, "{wrapper}: no line was refused and split: {tried} tried");
		let traced: Vec<&str> = ran
			.stderr
			.lines()
			.filter(|line| line.starts_with('+'))
			.collect();
		assert_eq!(traced.len(), 2, "{wrapper}: {traced:?}");
		assert!(
			traced[0].starts_with("+ xargs ") && traced[1] == "+ : after",
			"{wrapper}: {traced:?}"
		);
		assert!(
			lines_run(&ran.stdout).concat() == words,
			"{wrapper}: the arguments did not each run once"
		);
	}
}

/// `env --env0-from=FILE` reads FILE before it runs its command, so it does
/// not hand a refusal of that command as too long up to xargs: a retry
/// would read FILE again, and a FIFO gives its data once (the retry would
/// wait for a writer forever). env keeps the refusal: the shell's
/// diagnostic, and xargs tries each of its two lines once (the full one,
/// refused, then the rest), with FILE (a provider file that counts how
/// often it is opened) read once for each, and exits 123.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_does_not_hand_up_a_refusal_after_reading_env0_from() {
	if !with_room_to_refuse("env_does_not_hand_up_a_refusal_after_reading_env0_from").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	words_past_a_full_line(dir.path());
	let (_long, sh) = sh_at_a_long_path();
	let env0 = Arc::new(Env0::default());
	let vfs = VfsFs::new(omp_vfs::Fs::new(env0.clone()), tokio::runtime::Handle::current());
	let mut s = Session::new(SessionConfig {
		env:             env_with(&[]),
		cwd:             BString::from(dir.path().as_os_str().as_bytes()),
		fs:              Box::new(vfs.clone()),
		vfs:             Some(vfs),
		runtime:         tokio::runtime::Handle::current(),
		extras:          None,
		output_decoding: None,
		term_grace:      crate::host::TERM_GRACE,
	})
	.unwrap();
	// Without `-i`: the program's environment, larger than xargs counted
	// by `A=1`, keeps the full line refused.
	let command = format!("xargs -t -a words env --env0-from=mem://env0 {sh} {SHOW_ARGS}");
	let ran = run(&mut s, &command).await;
	let tried = ran
		.stderr
		.lines()
		.filter(|line| line.starts_with("env --env0-from"))
		.count();
	assert_eq!((ran.status, tried), (123, 2), "the refused line was retried: {}", ran.stderr);
	assert_eq!(too_long_reports(&ran.stderr), 1, "{}", ran.stderr);
	let opens = env0.opens.load(std::sync::atomic::Ordering::SeqCst);
	assert_eq!(opens, tried, "env read --env0-from again: {}", ran.stderr);
}

/// A directory of commands that cannot run, for xargs and find: `words`
/// (`1` to `3`), `findroot` with a file in it and one in `findroot/a`, and
/// - `noexec`, a script without the execute bit, which no lookup finds
///   executable;
/// - `ia`, a script whose `#!` interpreter is `noexec`: the system refuses its
///   `exec` with `EACCES` (also for root, as no execute bit is set);
/// - `s`, a script whose `#!` interpreter is a symlink to a name past
///   `NAME_MAX` (`ENAMETOOLONG` of a path, on a line no system refuses);
/// - `mi`, a script whose `#!` interpreter does not exist (`ENOENT`);
/// - `bin`, an executable that is no program (`ENOEXEC`), which runs as a
///   script, as `execvp` runs it with `/bin/sh`.
#[cfg(target_os = "linux")]
fn cannot_run_dir() -> tempfile::TempDir {
	let dir = tempfile::tempdir().unwrap();
	let at = |name: &str| dir.path().join(name);
	let write = |name: &str, text: &str, mode: u32| {
		crate::testkit::program::write(&at(name), text, mode);
	};
	std::fs::write(at("words"), "1\n2\n3\n").unwrap();
	std::fs::create_dir_all(at("findroot/a")).unwrap();
	std::fs::write(at("findroot/f1"), "").unwrap();
	std::fs::write(at("findroot/a/f2"), "").unwrap();
	write("noexec", "echo ran\n", 0o644);
	write("ia", &format!("#!{}\n", at("noexec").display()), 0o755);
	std::os::unix::fs::symlink(at(&"0".repeat(256)), at("ll")).unwrap();
	write("s", &format!("#!{}\n", at("ll").display()), 0o755);
	write("mi", "#!/nonexistent/interpreter\n", 0o755);
	std::fs::create_dir(at("d")).unwrap();
	// `program::write` takes text, not NUL bytes; a child writes this
	// binary too, so no concurrent fork inherits its write descriptor.
	let status = std::process::Command::new("/bin/sh")
		.args([
			"-c",
			"printf '\\177ELF\\002\\001\\001garbage\\000\\000\\000' > \"$1\" && chmod 755 \"$1\"",
			"sh",
		])
		.arg(at("bin"))
		.status()
		.unwrap();
	assert!(status.success(), "write the binary fixture: {status}");
	dir
}

/// The script of [`cannot_run_dir`] whose `exec` the shell must report:
/// its `#!` interpreter is past `NAME_MAX`. Missing and unexecutable
/// interpreters are refused by the command lookup before any run.
#[cfg(target_os = "linux")]
const REFUSED_EXECS: [(&str, &str); 1] = [("s", "File name too long")];

/// How many lines of `stderr` are the shell's diagnostic for `program`
/// refused with the text `said`: a line naming `program` and saying `said`
/// that is no utility's own (`xargs:`, `find:`).
#[cfg(target_os = "linux")]
fn shell_reports(stderr: &str, program: &str, said: &str) -> usize {
	stderr
		.lines()
		.filter(|line| !line.starts_with("xargs:") && !line.starts_with("find:"))
		.filter(|line| line.contains(&format!("{program}: ")) && line.contains(said))
		.count()
}

/// Runs `xargs -t -n1 PROGRAM < words` in `dir` ([`cannot_run_dir`]) for a
/// program no lookup finds runnable, and asserts that xargs tries the first
/// line only, stops, and exits `status`, with the one line `said` and
/// nothing else.
#[cfg(target_os = "linux")]
async fn assert_xargs_cannot_run(dir: &Path, program: &str, status: i32, said: &str) {
	let ran = run(&mut session_in(dir, &[]), &format!("xargs -t -n1 {program} < words")).await;
	let (tried, reported): (Vec<&str>, Vec<&str>) = ran
		.stderr
		.lines()
		.partition(|line| line.starts_with(&format!("{program} ")));
	assert_eq!((ran.status, ran.stdout.as_str()), (status, ""), "{program}: {}", ran.stderr);
	assert_eq!(tried, [format!("{program} 1")], "{program}: xargs did not stop at the first line");
	assert_eq!(reported, [said], "{program}");
}

/// A command no lookup finds: 127 and `xargs: NAME: No such file or
/// directory`, and xargs stops, for a name on `PATH`, a path, and a
/// script whose `#!` interpreter does not exist.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_stops_with_127_for_a_command_it_cannot_find() {
	let dir = cannot_run_dir();
	for program in ["no-such-command-here", "./nosuch", "./mi"] {
		let said = format!("xargs: {program}: No such file or directory");
		assert_xargs_cannot_run(dir.path(), program, 127, &said).await;
	}
}

/// A file the lookup refuses: no execute bit, an unexecutable `#!`
/// interpreter, or a directory. xargs stops at its first command with 126
/// and `xargs: Command could not be run: permission denied`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_stops_with_126_for_a_command_it_may_not_run() {
	let dir = cannot_run_dir();
	let said = "xargs: Command could not be run: permission denied";
	for program in ["./noexec", "./ia", "./d"] {
		assert_xargs_cannot_run(dir.path(), program, 126, said).await;
	}
}

/// A program whose `#!` interpreter is past `NAME_MAX`: the shell reports
/// the exec refusal for each line (status 126), xargs goes on to every line
/// and exits 123, and splits nothing. Under `timeout`, which ran, it is
/// timeout's failure in coreutils' words (status 126, xargs 123).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_leaves_a_refused_exec_to_the_shell() {
	let dir = cannot_run_dir();
	for (name, said) in REFUSED_EXECS {
		let program = format!("./{name}");
		let ran =
			run(&mut session_in(dir.path(), &[]), &format!("xargs -t -n1 {program} < words")).await;
		let tried = lines_tried(&ran.stderr, &program);
		assert_eq!(
			(ran.status, ran.stdout.as_str(), tried),
			(123, "", 3),
			"{program}: {}",
			ran.stderr
		);
		assert_eq!(shell_reports(&ran.stderr, &program, said), 3, "{program}: {}", ran.stderr);
		assert!(!ran.stderr.contains("xargs:"), "{program}: {}", ran.stderr);
	}
	let ran =
		run(&mut session_in(dir.path(), &[("LC_ALL", "C")]), "xargs -t timeout 5s ./s < words").await;
	let said: Vec<&str> = ran.stderr.lines().collect();
	let expected =
		["timeout 5s ./s 1 2 3", "timeout: failed to run command './s': File name too long"];
	assert_eq!((ran.status, said), (123, expected.to_vec()), "{}", ran.stderr);
}

/// A file the system cannot run as a program (`ENOEXEC`) runs as a script,
/// as `execvp` runs it with `/bin/sh`: this one fails as a script (status
/// 126 from the shell), and xargs goes on to every line, exiting 123; the
/// message is the shell's, not xargs'.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_runs_a_file_that_is_no_program_as_a_script() {
	let dir = cannot_run_dir();
	let ran = run(&mut session_in(dir.path(), &[]), "xargs -t -n1 ./bin < words").await;
	assert_eq!((ran.status, lines_tried(&ran.stderr, "./bin")), (123, 3), "{}", ran.stderr);
	assert!(!ran.stderr.contains("xargs:"), "{}", ran.stderr);
}

/// `find -exec … +` and `-exec … ;` with a command no lookup finds
/// runnable: `Failed to run NAME: ERROR` for each command line, in any
/// locale, as at 9058ab9d; find goes on, and exits 1 for `+` (0 for `;`,
/// whose failure is only the test's). One batch per directory with
/// `-execdir`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_reports_a_command_it_cannot_start() {
	let dir = cannot_run_dir();
	let p = dir.path();
	let abs = |name: &str| p.join(name).display().to_string();
	for locale in ["C", utf8_locale()] {
		let mut s = session_in(p, &[("LC_ALL", locale)]);
		let mut check = async |command: String, program: &str, said: &str, times: usize, rc: i32| {
			let ran = run(&mut s, &format!("{command}; echo rc=$?")).await;
			assert_eq!(ran.stdout, format!("rc={rc}\n"), "{locale} {command}: {}", ran.stderr);
			let message = format!("Failed to run {program}: {said}");
			let said: Vec<&str> = ran.stderr.lines().collect();
			assert_eq!(said, vec![message.as_str(); times], "{locale} {command}");
		};
		for (program, said) in [
			("no-such-command-here", "entity not found"),
			("./noexec", "permission denied"),
			("./d", "permission denied"),
			("./ia", "permission denied"),
			("./mi", "entity not found"),
		] {
			check(format!("find findroot -type f -exec {program} {{}} +"), program, said, 1, 1).await;
			check(format!("find findroot -type f -exec {program} {{}} \\;"), program, said, 2, 0)
				.await;
		}
		for (name, said) in [
			("noexec", "permission denied"),
			("nosuch", "entity not found"),
			("ia", "permission denied"),
			("mi", "entity not found"),
		] {
			let execdir = format!("find findroot -type f -execdir {} {{}} +", abs(name));
			check(execdir, &abs(name), said, 2, 1).await;
		}
	}
}

/// `find -exec … +`, `-exec … ;` and `-execdir … +` with a program whose
/// `#!` interpreter is past `NAME_MAX`: the shell reports it once per
/// command line (status 126), find writes nothing of its own, goes on, and
/// exits 1 for `+` (0 for `;`). A file that is no program runs as a script,
/// as `execvp` runs it.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_leaves_a_refused_exec_to_the_shell() {
	let dir = cannot_run_dir();
	let p = dir.path();
	let mut s = session_in(p, &[]);
	for (name, said) in REFUSED_EXECS {
		let program = format!("./{name}");
		let absolute = p.join(name).display().to_string();
		for (command, shown, times, rc) in [
			(format!("find findroot -type f -exec {program} {{}} +"), &program, 1, 1),
			(format!("find findroot -type f -exec {program} {{}} \\;"), &program, 2, 0),
			(format!("find findroot -type f -execdir {absolute} {{}} +"), &absolute, 2, 1),
		] {
			let ran = run(&mut s, &format!("{command}; echo rc=$?")).await;
			assert_eq!(ran.stdout, format!("rc={rc}\n"), "{command}: {}", ran.stderr);
			assert_eq!(shell_reports(&ran.stderr, shown, said), times, "{command}: {}", ran.stderr);
			assert!(!ran.stderr.contains("find:"), "{command}: {}", ran.stderr);
		}
	}
	let ran = run(&mut s, "find findroot -type f -exec ./bin {} +; echo rc=$?").await;
	assert_eq!(ran.stdout, "rc=1\n", "{}", ran.stderr);
	assert!(!ran.stderr.contains("find:"), "{}", ran.stderr);
}

/// Runs `WRAPPER "$P"` (`env`, `timeout 5`, `nohup`), `P` being `program`,
/// in `dir` in the locale `locale` with the variables `env`, as pi's, and
/// asserts `expected`: the status, stdout and stderr that GNU coreutils 9.4
/// (with glibc 2.39) gives there, measured as `/usr/bin/NAME`, named `NAME`.
/// Where `/usr/bin/NAME --version` names coreutils 9.4, that program runs
/// too, as a second check of the expected line itself; elsewhere (another
/// version, another implementation, or no `/usr/bin/NAME`, as on NixOS)
/// pi's line is still checked. For a command the wrapper cannot run, the
/// line is coreutils' words (`env: ‘NAME’: …`, `timeout: failed to run
/// command ‘NAME’: …`, `nohup: failed to run command 'NAME': …`), with
/// 126, or 127 when nothing is found.
#[cfg(target_os = "linux")]
async fn assert_wrapper_as_coreutils(
	dir: &Path,
	wrapper: &str,
	program: impl AsRef<std::ffi::OsStr>,
	locale: &str,
	env: &[(&str, &str)],
	expected: (i32, &str, &str),
) {
	assert_wrapper_beside_coreutils(dir, wrapper, program, locale, env, expected, expected).await;
}

/// [`assert_wrapper_as_coreutils`] for a case whose coreutils 9.4 line is
/// `coreutils`, not `expected`.
#[cfg(target_os = "linux")]
async fn assert_wrapper_beside_coreutils(
	dir: &Path,
	wrapper: &str,
	program: impl AsRef<std::ffi::OsStr>,
	locale: &str,
	env: &[(&str, &str)],
	expected: (i32, &str, &str),
	coreutils: (i32, &str, &str),
) {
	use std::os::unix::process::CommandExt as _;

	let program = program.as_ref();
	let mut vars = env_with(&[("LC_ALL", locale)]);
	vars.push((BString::from("P"), BString::from(program.as_bytes())));
	vars.extend(
		env.iter()
			.map(|&(name, value)| (BString::from(name), BString::from(value))),
	);
	let ran = run(&mut session_with(dir, vars), &format!("{wrapper} \"$P\"")).await;
	let case = format!("LC_ALL={locale} {env:?} {wrapper} {program:?}");
	assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), expected, "{case}");
	let words: Vec<&str> = wrapper.split(' ').collect();
	let gnu_path = format!("/usr/bin/{}", words[0]);
	if !is_coreutils_9_4(&gnu_path) {
		return;
	}
	let gnu = std::process::Command::new(&gnu_path)
		.arg0(words[0])
		.args(&words[1..])
		.arg(program)
		.current_dir(dir)
		.env("LC_ALL", locale)
		.envs(env.iter().copied())
		.stdin(std::process::Stdio::null())
		.output()
		.unwrap();
	let (gnu_out, gnu_err) =
		(String::from_utf8_lossy(&gnu.stdout), String::from_utf8_lossy(&gnu.stderr));
	let gnu = (gnu.status.code().unwrap(), &*gnu_out, &*gnu_err);
	assert_eq!(gnu, coreutils, "{case}: {gnu_path}, coreutils 9.4 itself");
}

/// Whether the program at `path` is GNU coreutils 9.4, as the first line of
/// its `--version` says: the version [`assert_wrapper_as_coreutils`]'s
/// lines were measured with.
#[cfg(target_os = "linux")]
fn is_coreutils_9_4(path: &str) -> bool {
	std::process::Command::new(path)
		.arg("--version")
		.stdin(std::process::Stdio::null())
		.output()
		.is_ok_and(|out| {
			out.stdout
				.split(|&byte| byte == b'\n')
				.next()
				.is_some_and(|line| line.ends_with(b" (GNU coreutils) 9.4"))
		})
}

/// `env PROGRAM` for a program of [`cannot_run_dir`] it cannot run, in the
/// C and the UTF-8 locale, as coreutils 9.4's `env` reports it: not found
/// by name or by path, a `#!` interpreter that does not exist, no execute
/// bit, a `#!` interpreter without one (`EACCES` at `exec`), and a `#!`
/// interpreter past `NAME_MAX` (`ENAMETOOLONG`).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_reports_a_command_it_cannot_run_as_coreutils() {
	let dir = cannot_run_dir();
	for (locale, program, status, stderr) in [
		(
			"C",
			"no-such-command-here",
			127,
			"env: 'no-such-command-here': No such file or directory\n",
		),
		("C", "./nosuch", 127, "env: './nosuch': No such file or directory\n"),
		("C", "./mi", 127, "env: './mi': No such file or directory\n"),
		("C", "./noexec", 126, "env: './noexec': Permission denied\n"),
		("C", "./ia", 126, "env: './ia': Permission denied\n"),
		("C", "./s", 126, "env: './s': File name too long\n"),
		(
			utf8_locale(),
			"no-such-command-here",
			127,
			"env: ‘no-such-command-here’: No such file or directory\n",
		),
		(utf8_locale(), "./nosuch", 127, "env: ‘./nosuch’: No such file or directory\n"),
		(utf8_locale(), "./mi", 127, "env: ‘./mi’: No such file or directory\n"),
		(utf8_locale(), "./noexec", 126, "env: ‘./noexec’: Permission denied\n"),
		(utf8_locale(), "./ia", 126, "env: ‘./ia’: Permission denied\n"),
		(utf8_locale(), "./s", 126, "env: ‘./s’: File name too long\n"),
	] {
		assert_wrapper_as_coreutils(dir.path(), "env", program, locale, &[], (status, "", stderr))
			.await;
	}
}

/// `timeout 5 PROGRAM` for a program it cannot run, as coreutils 9.4's
/// `timeout` reports it: the programs of
/// [`env_reports_a_command_it_cannot_run_as_coreutils`], and a directory
/// (`EACCES` at `exec`), which `timeout` and `nohup` hand to the shell's
/// `exec` as written.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_reports_a_command_it_cannot_run_as_coreutils() {
	let dir = cannot_run_dir();
	for (locale, program, status, stderr) in [
		(
			"C",
			"no-such-command-here",
			127,
			"timeout: failed to run command 'no-such-command-here': No such file or directory\n",
		),
		(
			"C",
			"./nosuch",
			127,
			"timeout: failed to run command './nosuch': No such file or directory\n",
		),
		("C", "./mi", 127, "timeout: failed to run command './mi': No such file or directory\n"),
		("C", "./noexec", 126, "timeout: failed to run command './noexec': Permission denied\n"),
		("C", "./ia", 126, "timeout: failed to run command './ia': Permission denied\n"),
		("C", "./s", 126, "timeout: failed to run command './s': File name too long\n"),
		("C", "./d", 126, "timeout: failed to run command './d': Permission denied\n"),
		(
			utf8_locale(),
			"no-such-command-here",
			127,
			"timeout: failed to run command ‘no-such-command-here’: No such file or directory\n",
		),
		(
			utf8_locale(),
			"./nosuch",
			127,
			"timeout: failed to run command ‘./nosuch’: No such file or directory\n",
		),
		(
			utf8_locale(),
			"./mi",
			127,
			"timeout: failed to run command ‘./mi’: No such file or directory\n",
		),
		(
			utf8_locale(),
			"./noexec",
			126,
			"timeout: failed to run command ‘./noexec’: Permission denied\n",
		),
		(utf8_locale(), "./ia", 126, "timeout: failed to run command ‘./ia’: Permission denied\n"),
		(utf8_locale(), "./s", 126, "timeout: failed to run command ‘./s’: File name too long\n"),
		(utf8_locale(), "./d", 126, "timeout: failed to run command ‘./d’: Permission denied\n"),
	] {
		let expected = (status, "", stderr);
		assert_wrapper_as_coreutils(dir.path(), "timeout 5", program, locale, &[], expected).await;
	}
}

/// `nohup PROGRAM` for a program it cannot run, as coreutils 9.4's `nohup`
/// reports it, for the programs of
/// [`timeout_reports_a_command_it_cannot_run_as_coreutils`]. `nohup` quotes
/// as a shell word, the same in both locales.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nohup_reports_a_command_it_cannot_run_as_coreutils() {
	let dir = cannot_run_dir();
	for locale in ["C", utf8_locale()] {
		for (program, status, stderr) in [
			("", 127, "nohup: failed to run command '': No such file or directory\n"),
			(
				"no-such-command-here",
				127,
				"nohup: failed to run command 'no-such-command-here': No such file or directory\n",
			),
			("./nosuch", 127, "nohup: failed to run command './nosuch': No such file or directory\n"),
			("./mi", 127, "nohup: failed to run command './mi': No such file or directory\n"),
			("./noexec", 126, "nohup: failed to run command './noexec': Permission denied\n"),
			("./ia", 126, "nohup: failed to run command './ia': Permission denied\n"),
			("./s", 126, "nohup: failed to run command './s': File name too long\n"),
			("./d", 126, "nohup: failed to run command './d': Permission denied\n"),
		] {
			let expected = (status, "", stderr);
			for wrapper in ["nohup", "nohup --"] {
				assert_wrapper_as_coreutils(dir.path(), wrapper, program, locale, &[], expected).await;
			}
		}
		for program in ["--", "--help", "--version"] {
			let stderr =
				format!("nohup: failed to run command '{program}': No such file or directory\n");
			assert_wrapper_as_coreutils(
				dir.path(),
				"nohup --",
				program,
				locale,
				&[],
				(127, "", &stderr),
			)
			.await;
		}
	}
}

/// A name the wrappers cannot find is quoted as coreutils 9.4 quotes it:
/// `env` and `timeout` as GNU's `quote` in the locale (`'it\'s'` in C,
/// `‘it's’` in UTF-8, C escapes for a tab, octal escapes for `é` in C),
/// `nohup` as a shell word (`"it's"`, `'t'$'\t''ab'`). `env` adds its hint
/// for a name with a blank, which a `#!` line may have split.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrappers_quote_a_name_they_cannot_run_as_coreutils() {
	let dir = tempfile::tempdir().unwrap();
	let cases: [(&str, &str, [&str; 3]); 12] = [
		("C", "it's", [
			"env: 'it\\'s': No such file or directory\n",
			"timeout: failed to run command 'it\\'s': No such file or directory\n",
			"nohup: failed to run command \"it's\": No such file or directory\n",
		]),
		("C", "it's\"q", [
			"env: 'it\\'s\"q': No such file or directory\n",
			"timeout: failed to run command 'it\\'s\"q': No such file or directory\n",
			"nohup: failed to run command 'it'\\''s\"q': No such file or directory\n",
		]),
		("C", "a b", [
			"env: 'a b': No such file or directory\nenv: use -[v]S to pass options in shebang lines\n",
			"timeout: failed to run command 'a b': No such file or directory\n",
			"nohup: failed to run command 'a b': No such file or directory\n",
		]),
		("C", "t\tab", [
			"env: 't\\tab': No such file or directory\nenv: use -[v]S to pass options in shebang \
			 lines\n",
			"timeout: failed to run command 't\\tab': No such file or directory\n",
			"nohup: failed to run command 't'$'\\t''ab': No such file or directory\n",
		]),
		("C", "b\\s", [
			"env: 'b\\\\s': No such file or directory\n",
			"timeout: failed to run command 'b\\\\s': No such file or directory\n",
			"nohup: failed to run command 'b\\s': No such file or directory\n",
		]),
		("C", "é", [
			"env: '\\303\\251': No such file or directory\n",
			"timeout: failed to run command '\\303\\251': No such file or directory\n",
			"nohup: failed to run command ''$'\\303\\251': No such file or directory\n",
		]),
		(utf8_locale(), "it's", [
			"env: ‘it's’: No such file or directory\n",
			"timeout: failed to run command ‘it's’: No such file or directory\n",
			"nohup: failed to run command \"it's\": No such file or directory\n",
		]),
		(utf8_locale(), "it's\"q", [
			"env: ‘it's\"q’: No such file or directory\n",
			"timeout: failed to run command ‘it's\"q’: No such file or directory\n",
			"nohup: failed to run command 'it'\\''s\"q': No such file or directory\n",
		]),
		(utf8_locale(), "a b", [
			"env: ‘a b’: No such file or directory\nenv: use -[v]S to pass options in shebang lines\n",
			"timeout: failed to run command ‘a b’: No such file or directory\n",
			"nohup: failed to run command 'a b': No such file or directory\n",
		]),
		(utf8_locale(), "t\tab", [
			"env: ‘t\\tab’: No such file or directory\nenv: use -[v]S to pass options in shebang \
			 lines\n",
			"timeout: failed to run command ‘t\\tab’: No such file or directory\n",
			"nohup: failed to run command 't'$'\\t''ab': No such file or directory\n",
		]),
		(utf8_locale(), "b\\s", [
			"env: ‘b\\\\s’: No such file or directory\n",
			"timeout: failed to run command ‘b\\\\s’: No such file or directory\n",
			"nohup: failed to run command 'b\\s': No such file or directory\n",
		]),
		(utf8_locale(), "é", [
			"env: ‘é’: No such file or directory\n",
			"timeout: failed to run command ‘é’: No such file or directory\n",
			"nohup: failed to run command 'é': No such file or directory\n",
		]),
	];
	let byte_cases: [(&str, &[u8], [&str; 3]); 6] = [
		("C", b"bad\xff", [
			"env: 'bad\\377': No such file or directory\n",
			"timeout: failed to run command 'bad\\377': No such file or directory\n",
			"nohup: failed to run command 'bad'$'\\377': No such file or directory\n",
		]),
		(utf8_locale(), b"bad\xff", [
			"env: ‘bad\\377’: No such file or directory\n",
			"timeout: failed to run command ‘bad\\377’: No such file or directory\n",
			"nohup: failed to run command 'bad'$'\\377': No such file or directory\n",
		]),
		("C", b"it's\xff", [
			"env: 'it\\'s\\377': No such file or directory\n",
			"timeout: failed to run command 'it\\'s\\377': No such file or directory\n",
			"nohup: failed to run command 'it'\\''s'$'\\377': No such file or directory\n",
		]),
		(utf8_locale(), b"it's\xff", [
			"env: ‘it's\\377’: No such file or directory\n",
			"timeout: failed to run command ‘it's\\377’: No such file or directory\n",
			"nohup: failed to run command 'it'\\''s'$'\\377': No such file or directory\n",
		]),
		("C", b"pre\xff\xc3\xa9\xfepost", [
			"env: 'pre\\377\\303\\251\\376post': No such file or directory\n",
			"timeout: failed to run command 'pre\\377\\303\\251\\376post': No such file or \
			 directory\n",
			"nohup: failed to run command 'pre'$'\\377\\303\\251\\376''post': No such file or \
			 directory\n",
		]),
		(utf8_locale(), b"pre\xff\xc3\xa9\xfepost", [
			"env: ‘pre\\377é\\376post’: No such file or directory\n",
			"timeout: failed to run command ‘pre\\377é\\376post’: No such file or directory\n",
			"nohup: failed to run command 'pre'$'\\377''é'$'\\376''post': No such file or directory\n",
		]),
	];
	for (locale, name, said) in cases
		.into_iter()
		.map(|(locale, name, said)| (locale, name.as_bytes(), said))
		.chain(byte_cases)
	{
		for (wrapper, stderr) in ["env", "timeout 5", "nohup"]
			.into_iter()
			.zip(said)
			.chain([("nohup --", said[2])])
		{
			let expected = (127, "", stderr);
			// coreutils 9.4's nohup quoting bug, fixed in 9.6: it starts the word
			// for this name with a stray `''`, which pi does not copy.
			let coreutils = if wrapper.starts_with("nohup") && name == b"it's\xff" {
				(
					127,
					"",
					"nohup: failed to run command '''it'\\''s'$'\\377': No such file or directory\n",
				)
			} else {
				expected
			};
			assert_wrapper_beside_coreutils(
				dir.path(),
				wrapper,
				std::ffi::OsStr::from_bytes(name),
				locale,
				&[],
				expected,
				coreutils,
			)
			.await;
		}
	}
}

/// A locale environment whose `LC_CTYPE` loads but another category does
/// not (`xx_YY.UTF-8` exists nowhere): coreutils' `setlocale(LC_ALL, "")`
/// fails as a whole and leaves C, so `env`, `timeout` and `nohup` quote as in C
/// (`'it\'s'`, octal escapes for `é`), as coreutils 9.4 does. `LC_ALL` is
/// empty, so each category is read from its own variable, then `LANG`; the
/// last case names the missing locale in `LANG`, for every category left
/// unnamed.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrappers_quote_in_c_when_a_category_does_not_load() {
	const MISSING: &str = "xx_YY.UTF-8";
	let dir = tempfile::tempdir().unwrap();
	let cases: [&[(&str, &str)]; 3] = [
		&[("LC_CTYPE", utf8_locale()), ("LC_TIME", MISSING)],
		&[("LC_CTYPE", utf8_locale()), ("LC_MESSAGES", MISSING)],
		&[("LANG", MISSING), ("LC_CTYPE", utf8_locale())],
	];
	for env in cases {
		for (name, env_said, timeout_said, nohup_said) in [
			(
				"it's",
				"env: 'it\\'s': No such file or directory\n",
				"timeout: failed to run command 'it\\'s': No such file or directory\n",
				"nohup: failed to run command \"it's\": No such file or directory\n",
			),
			(
				"é",
				"env: '\\303\\251': No such file or directory\n",
				"timeout: failed to run command '\\303\\251': No such file or directory\n",
				"nohup: failed to run command ''$'\\303\\251': No such file or directory\n",
			),
			(
				"plain",
				"env: 'plain': No such file or directory\n",
				"timeout: failed to run command 'plain': No such file or directory\n",
				"nohup: failed to run command 'plain': No such file or directory\n",
			),
		] {
			for (wrapper, said) in
				[("env", env_said), ("timeout 5", timeout_said), ("nohup", nohup_said)]
			{
				assert_wrapper_as_coreutils(dir.path(), wrapper, name, "", env, (127, "", said)).await;
			}
		}
	}
}

/// An invalid byte in the attempted command name must not become U+FFFD.
#[tokio::test(flavor = "multi_thread")]
async fn env_preserves_invalid_utf8_program_bytes_in_its_diagnostic() {
	let dir = tempfile::tempdir().unwrap();
	for (locale, quoted) in [("C", "'bad\\377'"), (utf8_locale(), "‘bad\\377’")] {
		let mut s = session_in(dir.path(), &[("LC_ALL", locale)]);
		let ran = run(&mut s, "env $'bad\\377'").await;
		assert_eq!(ran.status, 127, "{}", ran.stderr);
		assert_eq!(ran.stdout, "");
		assert_eq!(ran.stderr, format!("env: {quoted}: No such file or directory\n"));
	}
}

/// `timeout` and `nohup` find a command as the shell does: a file that
/// cannot be run earlier on `PATH` is passed over for one that can, and a
/// name the shell's hash table holds runs from it (where coreutils, which
/// sees no hash table, finds nothing). bash 5.2's `timeout` and `nohup`
/// are programs, so `PATH` is coreutils' reference here; the hash table is
/// the shell's. `a/foo` has no execute bit, so no user may run it, root
/// included. `b/foo` has the group's alone: its owner may not run it, and
/// root may, as `access(2)` answers for the user the test runs as.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_find_a_command_as_the_shell_does() {
	let dir = tempfile::tempdir().unwrap();
	let p = dir.path();
	for (sub, mode) in [("a", 0o644), ("b", 0o614), ("c", 0o755)] {
		std::fs::create_dir(p.join(sub)).unwrap();
		let file = p.join(sub).join("foo");
		crate::testkit::program::write(
			&file,
			&format!("#!/bin/sh\necho {}\n", sub.to_uppercase()),
			mode,
		);
	}
	let b_foo = std::ffi::CString::new(p.join("b/foo").as_os_str().as_bytes()).unwrap();
	// SAFETY: access reads the NUL-terminated path it is given.
	let b_runs = unsafe { libc::access(b_foo.as_ptr(), libc::X_OK) } == 0;
	let found = if b_runs { "B\n" } else { "C\n" };
	let path = format!(
		"{}:{}:{}:{}",
		p.join("a").display(),
		p.join("b").display(),
		p.join("c").display(),
		std::env::var("PATH").unwrap()
	);
	let echo = crate::testkit::child::on_path("echo");
	crate::testkit::program::write(
		&p.join("b").join(std::ffi::OsStr::from_bytes(b"echo\xff")),
		"#!/bin/sh\nprintf '<%s>\\n' \"$@\"\n",
		0o755,
	);
	for wrapper in ["timeout 5", "nohup", "nohup --"] {
		let vars = [("PATH", path.as_str())];
		assert_wrapper_as_coreutils(p, wrapper, "foo", "C", &vars, (0, found, "")).await;
		let ran =
			run(&mut session_in(p, &[]), &format!("hash -p {echo} myecho; {wrapper} myecho hi")).await;
		assert_eq!(
			(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
			(0, "hi\n", ""),
			"{wrapper}"
		);
		for locale in ["C", utf8_locale()] {
			let ran = run(
				&mut session_in(p, &[("PATH", path.as_str()), ("LC_ALL", locale)]),
				&format!("{wrapper} $'echo\\377' $'arg\\376 with space' > received"),
			)
			.await;
			assert_eq!(
				(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
				(0, "", ""),
				"{locale} {wrapper}"
			);
			assert_eq!(
				std::fs::read(p.join("received")).unwrap(),
				b"<arg\xfe with space>\n",
				"{locale} {wrapper}"
			);
		}
	}
}

/// `set -x` traces the wrapper's command line as the caller wrote it, and
/// none of the words that run its program; a DEBUG trap under `set -T` sees
/// only the caller's command, as for a program bash runs.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_trace_only_their_own_command_line() {
	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	let (echo, truth) =
		(crate::testkit::child::on_path("echo"), crate::testkit::child::on_path("true"));
	for wrapper in ["timeout 5", "nohup", "nohup --"] {
		let ran = run(&mut s, &format!("set -x; {wrapper} {echo} hi")).await;
		assert_eq!(
			(ran.stdout.as_str(), ran.stderr.as_str()),
			("hi\n", &*format!("+ {wrapper} {echo} hi\n")),
			"{wrapper}"
		);
		let ran = run(
			&mut s,
			&format!(
				"set +x -T; trap 'echo \"D:$BASH_COMMAND\" >&2' DEBUG; {wrapper} {truth}; trap - DEBUG"
			),
		)
		.await;
		let seen: Vec<&str> = ran
			.stderr
			.lines()
			.filter(|line| line.starts_with("D:"))
			.collect();
		assert_eq!(
			seen,
			[format!("D:{wrapper} {truth}"), "D:trap - DEBUG".to_owned()],
			"{wrapper}: {}",
			ran.stderr
		);
	}
}

/// A function or a builtin still runs under `timeout` and `nohup` (pi's
/// own), though a program they cannot run is reported as coreutils does.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_still_run_functions_and_builtins() {
	let dir = cannot_run_dir();
	let mut s = session_in(dir.path(), &[]);
	for wrapper in ["timeout 5", "nohup", "nohup --"] {
		let ran =
			run(&mut s, &format!("f() {{ echo F \"$@\"; }}; {wrapper} f 1; {wrapper} echo b")).await;
		assert_eq!((ran.status, ran.stdout.as_str()), (0, "F 1\nb\n"), "{wrapper}: {}", ran.stderr);
	}
}

/// A long line (more than `_POSIX_ARG_MAX`) whose program is a `#!` script
/// with an interpreter past `NAME_MAX`: its `ENAMETOOLONG` is the
/// interpreter's, not the line's, so nothing is split. xargs tries the line
/// once, the shell reports it (status 126), and xargs exits 123 (by path,
/// and by a name found on `PATH`); `find -exec … +` gets one diagnostic per
/// command line.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_long_line_refused_for_its_interpreter_is_not_split() {
	let dir = cannot_run_dir();
	let p = dir.path();
	let words: Vec<String> = (0..10).map(|n| format!("{n:0>500}")).collect();
	std::fs::write(p.join("long"), words.join("\n") + "\n").unwrap();
	std::fs::create_dir(p.join("path")).unwrap();
	crate::testkit::program::write(
		&p.join("path/s"),
		&std::fs::read_to_string(p.join("s")).unwrap(),
		0o755,
	);
	let path = format!("{}:{}", p.join("path").display(), std::env::var("PATH").unwrap_or_default());
	let mut s = session_in(p, &[("PATH", &path)]);
	for program in ["./s", "s"] {
		let ran = run(&mut s, &format!("xargs -t -a long {program}")).await;
		let tried = lines_tried(&ran.stderr, program);
		assert_eq!((ran.status, tried), (123, 1), "{program}: {}", ran.stderr);
		assert_eq!(
			shell_reports(&ran.stderr, "s", "File name too long"),
			1,
			"{program}: {}",
			ran.stderr
		);
		assert!(!ran.stderr.contains("xargs:"), "{program}: {}", ran.stderr);
	}
	let pad = "x".repeat(4100);
	for (command, times) in [
		(format!("find findroot -type f -exec ./s {pad} {{}} +"), 1),
		(format!("find findroot -type f -execdir {} {pad} {{}} +", p.join("s").display()), 2),
	] {
		let ran = run(&mut s, &format!("{command}; echo rc=$?")).await;
		assert_eq!(ran.stdout, "rc=1\n", "{}", ran.stderr);
		assert_eq!(ran.stderr.matches("File name too long").count(), times, "{}", ran.stderr);
	}
}

/// A script without `#!` gets as its `$0` the path it ran by, as at
/// 9058ab9d: xargs runs a program by the path its lookup found (a name
/// with `/` joined to the working directory), while `timeout` and `nohup`
/// run a name with `/` as written, through the shell's `exec`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_script_without_a_shebang_gets_the_path_it_ran_by_as_dollar_zero() {
	let dir = tempfile::tempdir().unwrap();
	let script = dir.path().join("ns");
	crate::testkit::program::write(&script, "echo \"0=$0\"\n", 0o755);
	let mut s = session_in(dir.path(), &[]);
	let found = format!("0={}/./ns\n", dir.path().display());
	for (wrapper, zero) in [("", found.as_str()), ("timeout 5 ", "0=./ns\n"), ("nohup ", "0=./ns\n")]
	{
		let ran = run(&mut s, &format!("echo x | xargs {wrapper}./ns")).await;
		assert_eq!((ran.status, ran.stdout.as_str()), (0, zero), "{wrapper}: {}", ran.stderr);
	}
}

/// A missing `#!` interpreter is refused before the command runs, under
/// xargs, `find -exec +`, `find -exec ;` and `find -execdir`. The utility
/// reports the command as written in both C and UTF-8 locales.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_missing_interpreter_is_reported_by_the_command_lookup() {
	let dir = cannot_run_dir();
	let cases = [
		("printf 'a\\nb\\n' | xargs -n1 ./mi", 127, "xargs: ./mi: No such file or directory\n"),
		("find findroot -name f1 -exec ./mi {} +", 1, "Failed to run ./mi: entity not found\n"),
		("find findroot -name f1 -exec ./mi {} \\;", 0, "Failed to run ./mi: entity not found\n"),
		(
			"find findroot -name f2 -execdir ../../mi {} +",
			1,
			"Failed to run ../../mi: entity not found\n",
		),
	];
	for locale in ["C", utf8_locale()] {
		let mut s = session_in(dir.path(), &[("LC_ALL", locale)]);
		for (command, status, stderr) in &cases {
			let ran = run(&mut s, command).await;
			assert_eq!((ran.status, ran.stderr.as_str()), (*status, *stderr), "{locale} {command}");
		}
	}
}

/// `xargs env NAME=VALUE PROG`, `xargs command PROG` and `xargs exec PROG`
/// run PROG as `xargs PROG` does, since those builtins run nothing before
/// they `exec` it: a line the system refuses as too long is split, as GNU's
/// xargs splits it for the program `env`, and `env`'s variables reach PROG.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_line_is_split_through_env_command_and_exec() {
	if !with_room_to_refuse("a_refused_line_is_split_through_env_command_and_exec").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	let (_long, sh) = sh_at_a_long_path();
	let mut s = session_in(dir.path(), &[]);
	for wrapper in ["env PI_TEST_VAR=set", "command", "command --", "exec", "builtin exec"] {
		let ran = run(&mut s, &format!("xargs -t -a words {wrapper} {sh} {SHOW_ARGS}")).await;
		let (traces, reported): (Vec<&str>, Vec<&str>) = ran
			.stderr
			.lines()
			.partition(|line| line.starts_with(wrapper));
		assert_eq!(
			(ran.status, reported),
			(0, vec![]),
			"{wrapper}: every line runs, and nothing else is reported"
		);
		assert!(traces.len() > 2, "{wrapper}: no line was refused and split: {} tried", traces.len());
		assert!(
			lines_run(&ran.stdout).concat() == words,
			"{wrapper}: the arguments did not each run once, in order"
		);
	}
	let ran =
		run(&mut s, r#"echo x | xargs env PI_TEST_VAR=set /bin/sh -c 'echo "$PI_TEST_VAR $1"' sh"#)
			.await;
	assert_eq!((ran.status, ran.stdout.as_str()), (0, "set x\n"), "{}", ran.stderr);
}

/// What a wrapper prints itself for each attempt, on stderr: `env`'s
/// `--debug` trace and `--list-signal-handling` list (GNU's `env` prints
/// them only for the pieces that run, as the system refuses its own exec
/// before it starts; pi's `env` prints them before the command, so for
/// every attempt).
#[cfg(target_os = "linux")]
fn wrapper_output(line: &str) -> bool {
	line.starts_with("executing: ") || line.starts_with("   arg[") || line.ends_with("): IGNORE")
}

/// Runs `xargs -t -a words COMMAND` in `s`, where `COMMAND` (shell words)
/// runs [`SHOW_ARGS`] over `words` ([`words_past_a_full_line`]) through a
/// wrapper and `-t` traces each line with `trace` first: the line splits as
/// GNU's xargs splits a line whose wrapper program the system refused, and
/// as the program alone splits. Every word runs once, in order; the first,
/// full line is refused and halved; nothing is printed for a refusal but
/// the wrapper's own output ([`wrapper_output`]), once for each attempt.
/// Returns the arguments of the full line.
#[cfg(target_os = "linux")]
async fn assert_split_through(
	s: &mut Session,
	command: &str,
	trace: &str,
	words: &[String],
) -> usize {
	let ran = run(s, &format!("xargs -t -a words {command}")).await;
	let (traces, reported): (Vec<&str>, Vec<&str>) =
		ran.stderr.lines().partition(|line| line.starts_with(trace));
	let (own, reported): (Vec<&str>, Vec<&str>) =
		reported.into_iter().partition(|line| wrapper_output(line));
	assert_eq!(
		(ran.status, reported),
		(0, vec![]),
		"{command}: every line runs, and nothing else is reported"
	);
	let executing = own
		.iter()
		.filter(|line| line.starts_with("executing: "))
		.count();
	assert!(
		executing == 0 || executing == traces.len(),
		"{command}: {executing} traces for {} attempts",
		traces.len()
	);
	assert!(
		lines_run(&ran.stdout).concat() == words,
		"{command}: the arguments did not each run once, in order"
	);
	let tried: Vec<usize> = traces
		.iter()
		.map(|trace| trace.split(' ').filter(|word| word.len() == 255).count())
		.collect();
	let full = tried[0];
	let first = lines_run(&ran.stdout)[0].len();
	assert!(
		first < full && tried.get(1) == Some(&(full / 2)),
		"{command}: the first, full line of {full} arguments was not refused and halved: {first} \
		 ran first, and the next line tried had {:?}",
		tried.get(1)
	);
	full
}

/// Runs `xargs -a big COMMAND` in `s`, `big` holding one argument the
/// system refuses even alone: GNU's error and status 1, as GNU's xargs ends
/// when the system refuses a wrapper program with one argument, and nothing
/// runs.
#[cfg(target_os = "linux")]
async fn assert_refused_alone_through(s: &mut Session, command: &str) {
	let ran = run(s, &format!("xargs -a big {command}")).await;
	let reported: Vec<&str> = ran
		.stderr
		.lines()
		.filter(|line| !wrapper_output(line))
		.collect();
	assert_eq!(
		(ran.status, ran.stdout.as_str(), reported),
		(1, "", vec!["xargs: can't call exec() due to argument size restrictions"]),
		"{command}"
	);
}

/// Writes `big` in `dir`: one argument of about the room a line of `full`
/// words has (256 bytes and an argv pointer each), less room for the widest
/// wrapper, which xargs fits and the kernel refuses: one string past
/// `MAX_ARG_STRLEN` (128 KiB), and past the whole limit with the long path.
#[cfg(target_os = "linux")]
fn big_argument(dir: &Path, full: usize) {
	let big = "x".repeat(full * (256 + size_of::<*const u8>()) - 8192);
	std::fs::write(dir.join("big"), format!("{big}\n")).unwrap();
}

/// `xargs env OPTIONS PROG`: `env` applies its options as it does anywhere,
/// then hands a refusal of PROG's line as too long up to xargs, which
/// splits the line as GNU's xargs splits it for the program `env`; one
/// argument refused alone is xargs' error. Measured against GNU findutils
/// 4.9.0 and coreutils 9.4 (`-a` is pi's only).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_line_is_split_through_env_and_its_options() {
	if !with_room_to_refuse("a_refused_line_is_split_through_env_and_its_options").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	let (_long, sh) = sh_at_a_long_path();
	let mut s = session_in(dir.path(), &[]);
	let full = assert_split_through(&mut s, &format!("{sh} {SHOW_ARGS}"), &sh, &words).await;
	big_argument(dir.path(), full);
	for (options, trace) in [
		("-u HOME".to_owned(), "env -u HOME".to_owned()),
		("-C /".to_owned(), "env -C /".to_owned()),
		("-S '-u HOME'".to_owned(), "env -S -u HOME".to_owned()),
		("-v".to_owned(), "env -v".to_owned()),
		("--default-signal=USR1".to_owned(), "env --default-signal=USR1".to_owned()),
		("--list-signal-handling".to_owned(), "env --list-signal-handling".to_owned()),
	] {
		let command = format!("env {options} {sh} {SHOW_ARGS}");
		assert_split_through(&mut s, &command, &trace, &words).await;
		assert_refused_alone_through(&mut s, &command).await;
	}
	// `-i` leaves the program less than xargs counted, and with `-a` the
	// long path xargs counted is no longer in `argv`: the line is refused
	// only when the uncounted path the kernel copies outweighs xargs' own
	// environment, in a session that has little more than a `PATH`.
	let mut small =
		session_with(dir.path(), vec![(BString::from("PATH"), BString::from("/usr/bin:/bin"))]);
	let long_dir = Path::new(&sh).parent().unwrap().display().to_string();
	// A bare `sh` is the engine's own shell, which no `exec` refuses: `PATH`
	// finds this program by another name.
	std::os::unix::fs::symlink("/bin/sh", Path::new(&long_dir).join("longsh")).unwrap();
	for (command, trace) in [
		(format!("env -i {sh} {SHOW_ARGS}"), "env -i".to_owned()),
		(format!("env -a sh PATH={long_dir} longsh {SHOW_ARGS}"), "env -a sh PATH=".to_owned()),
	] {
		assert_split_through(&mut small, &command, &trace, &words).await;
		assert_refused_alone_through(&mut small, &command).await;
	}
	// The options still apply to every piece.
	let ran =
		run(&mut s, r#"echo x | xargs env -i -C / /bin/sh -c 'echo "$(pwd) ${HOME-unset} $1"' sh"#)
			.await;
	assert_eq!((ran.status, ran.stdout.as_str()), (0, "/ unset x\n"), "{}", ran.stderr);
}

/// `xargs nohup PROG`: pi's `nohup` does nothing visible before PROG starts
/// (no `nohup.out`, no notice), so it hands a refusal of PROG's line as too
/// long up to xargs, which splits the line as GNU's xargs splits it for the
/// program `nohup`, each piece with a `nohup` of its own; one argument
/// refused alone is xargs' error.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_line_is_split_through_nohup() {
	if !with_room_to_refuse("a_refused_line_is_split_through_nohup").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	let (_long, sh) = sh_at_a_long_path();
	let mut s = session_in(dir.path(), &[]);
	let full = assert_split_through(&mut s, &format!("{sh} {SHOW_ARGS}"), &sh, &words).await;
	big_argument(dir.path(), full);
	for wrapper in ["nohup", "nohup --"] {
		let command = format!("{wrapper} {sh} {SHOW_ARGS}");
		assert_split_through(&mut s, &command, wrapper, &words).await;
		assert_refused_alone_through(&mut s, &command).await;
	}
	let echo = crate::testkit::child::on_path("echo");
	let ran = run(&mut s, &format!("printf '1\\n2\\n' | xargs nohup {echo}")).await;
	assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), (0, "1 2\n", ""));
}

/// `xargs ifne -n PROG`: the commands xargs runs read the null device, so
/// `ifne -n` has read nothing a retry would miss when it starts PROG; it
/// hands a refusal of PROG's line as too long up to xargs, which splits the
/// line as for the program alone; one argument refused alone is xargs'
/// error. Without `-n`, empty input runs nothing.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_line_is_split_through_ifne() {
	if !with_room_to_refuse("a_refused_line_is_split_through_ifne").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	let (_long, sh) = sh_at_a_long_path();
	let mut s = session_in(dir.path(), &[]);
	let full = assert_split_through(&mut s, &format!("{sh} {SHOW_ARGS}"), &sh, &words).await;
	big_argument(dir.path(), full);
	let command = format!("ifne -n {sh} {SHOW_ARGS}");
	assert_split_through(&mut s, &command, "ifne -n", &words).await;
	assert_refused_alone_through(&mut s, &command).await;
	let ran = run(&mut s, &format!("xargs -a words ifne {sh} {SHOW_ARGS}")).await;
	assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), (0, "", ""));
}

/// `xargs timeout DURATION PROG`: `timeout` starts PROG and supervises it;
/// a refusal of PROG's line as too long comes before any signal, so
/// `timeout` hands it up to xargs, which splits the line as GNU's xargs
/// splits it for the program `timeout`, each piece under a `timeout` of its
/// own, through a nested wrapper too; one argument refused alone is xargs'
/// error. Outside a callout the refusal stays `timeout`'s: the shell's
/// diagnostic, status 126. Each check is of what comes before any deadline,
/// so no `timeout` here expires: its deadline comes only when the test
/// creates its gate ([`crate::tools::TIMEOUT_GATE_VAR`]), which it never
/// does. With a real limit, a line a loaded host keeps running past it was
/// killed, and read as a line that failed (`find` exits 1, saying nothing).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_line_is_split_through_timeout() {
	if !with_room_to_refuse("a_refused_line_is_split_through_timeout").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	let (_long, sh) = sh_at_a_long_path();
	let never = dir.path().join("never");
	let gate = (crate::tools::TIMEOUT_GATE_VAR, never.to_str().unwrap());
	let mut s = session_in(dir.path(), &[gate]);
	let full = assert_split_through(&mut s, &format!("{sh} {SHOW_ARGS}"), &sh, &words).await;
	big_argument(dir.path(), full);
	for wrapper in
		["timeout 5s", "timeout -k 1s 5s", "timeout 5s env PI_TEST_VAR=set", "timeout 5s nohup"]
	{
		let command = format!("{wrapper} {sh} {SHOW_ARGS}");
		assert_split_through(&mut s, &command, wrapper, &words).await;
		assert_refused_alone_through(&mut s, &command).await;
	}
	let echo = crate::testkit::child::on_path("echo");
	let ran = run(&mut s, &format!("printf '1\\n2\\n' | xargs timeout 5s {echo}")).await;
	assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), (0, "1 2\n", ""));
	let ran = run(&mut s, "printf '1\\n' | xargs timeout 5s false").await;
	assert_eq!((ran.status, ran.stderr.as_str()), (123, ""));
	// SAFETY: plain call without pointer arguments.
	let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize;
	std::fs::write(dir.path().join("pad"), "x".repeat(arg_max + 1)).unwrap();
	let ran = run(&mut s, "PAD=$(cat pad) timeout 5s /bin/sh -c 'echo ran'").await;
	assert_eq!((ran.status, ran.stdout.as_str()), (126, ""), "{}", ran.stderr);
	assert_eq!(too_long_reports(&ran.stderr), 1, "{}", ran.stderr);
	// `timeout`'s own subshell stands for the program too: no function runs.
	let ran = run(&mut s, "f() { echo SIDE; }; echo x | xargs timeout 5s f").await;
	assert_eq!((ran.status, ran.stdout.as_str()), (123, ""), "{}", ran.stderr);

	// `find -exec … +` runs its lines through the same callouts: a batch
	// refused under `timeout` splits too (the batches are sized against the
	// process's environment, which lacks the session's pad).
	std::fs::create_dir(dir.path().join("many")).unwrap();
	let mut files: Vec<String> = (0..arg_max / 250)
		.map(|i| format!("many/{i:06}{}", "f".repeat(240)))
		.collect();
	for file in &files {
		std::fs::write(dir.path().join(file), b"").unwrap();
	}
	let batches = run(&mut s, "find many -type f -exec echo {} +")
		.await
		.stdout
		.lines()
		.count();
	let pad = "x".repeat(16 * 1024);
	let mut padded = session_in(dir.path(), &[("FIND_TEST_PAD", &pad), gate]);
	let command = format!("find many -type f -exec timeout 5s /bin/sh {SHOW_ARGS} {{}} +");
	let ran = run(&mut padded, &command).await;
	assert_eq!(
		(ran.status, ran.stderr.as_str()),
		(0, ""),
		"every batch runs, and nothing is reported"
	);
	let lines = lines_run(&ran.stdout);
	assert!(
		lines.len() > batches,
		"no batch was refused and split: {} lines for {batches} batches",
		lines.len()
	);
	let mut ran_files: Vec<&str> = lines.concat();
	ran_files.sort_unstable();
	files.sort_unstable();
	assert!(ran_files == files, "the files did not each run once");
}

/// The commands xargs runs run none of the caller's DEBUG or ERR traps,
/// even under `set -T` and `set -E`, as a program's children run none:
/// each trap runs in the caller, once, for xargs, however many lines xargs
/// starts or retries.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_callers_debug_and_err_traps_do_not_run_in_xargs_commands() {
	if !with_room_to_refuse("the_callers_debug_and_err_traps_do_not_run_in_xargs_commands").await {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	std::fs::write(dir.path().join("two"), "1\n2\n").unwrap();
	let (_long, sh) = sh_at_a_long_path();
	let debug = "set -T; trap 'echo DBG >&2' DEBUG";

	let echo = crate::testkit::child::on_path("echo");
	let ran = run(&mut session_in(dir.path(), &[]), &format!("{debug}; xargs -a two {echo}")).await;
	assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), (0, "1 2\n", "DBG\n"));

	let refused = format!("{debug}; xargs -t -a words {sh} {SHOW_ARGS}");
	let ran = run(&mut session_in(dir.path(), &[]), &refused).await;
	let tried = lines_tried(&ran.stderr, &sh);
	assert!(tried > 2, "no line was refused and split: {tried} tried");
	assert_eq!((ran.status, lines_said(&ran.stderr, "DBG")), (0, 1), "{}", ran.stderr);
	assert!(
		lines_run(&ran.stdout).concat() == words,
		"the arguments did not each run once, in order"
	);

	let err = "set -E; trap 'echo ERR >&2' ERR; xargs -n1 -a two false";
	let ran = run(&mut session_in(dir.path(), &[]), err).await;
	assert_eq!((ran.status, ran.stderr.as_str()), (123, "ERR\n"));
}

/// A directory inside `root` whose path is longer than `PATH_MAX`, made
/// one level at a time through the descriptor of the one before: nothing
/// starts in it, since the system refuses its path with `ENAMETOOLONG`.
#[cfg(target_os = "linux")]
fn deeper_than_path_max(root: &Path) -> std::path::PathBuf {
	use std::os::fd::{AsRawFd as _, FromRawFd as _};
	let name = "d".repeat(200);
	let levels = crate::sys::PATH_MAX / (name.len() + 1) + 1;
	let c_name = std::ffi::CString::new(name.as_str()).unwrap();
	let mut dir = std::fs::File::open(root).unwrap();
	for _ in 0..levels {
		// SAFETY: `dir` is an open directory and `c_name` NUL-terminated.
		let made = unsafe { libc::mkdirat(dir.as_raw_fd(), c_name.as_ptr(), 0o755) };
		assert_eq!(made, 0, "mkdirat: {}", io::Error::last_os_error());
		// SAFETY: as above; the new descriptor is owned by the `File`.
		let fd = unsafe {
			libc::openat(
				dir.as_raw_fd(),
				c_name.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
			)
		};
		assert!(fd >= 0, "openat: {}", io::Error::last_os_error());
		// SAFETY: `fd` is a descriptor just opened and owned by nothing else.
		dir = unsafe { std::fs::File::from_raw_fd(fd) };
	}
	let mut path = root.to_path_buf();
	for _ in 0..levels {
		path.push(&name);
	}
	assert!(path.as_os_str().len() >= crate::sys::PATH_MAX);
	path
}

/// `ENAMETOOLONG` from a working directory longer than `PATH_MAX` is no
/// command line too long: the shell reports the program it could not start,
/// as for any other refusal (status 126), xargs goes on to the next line and
/// exits 123, and it splits nothing, since fewer arguments cannot help.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_working_directory_past_path_max_is_no_line_too_long() {
	let dir = tempfile::tempdir().unwrap();
	let ten = dir.path().join("ten");
	std::fs::write(&ten, "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n").unwrap();
	let deep = deeper_than_path_max(dir.path());
	let printf = crate::testkit::child::on_path("printf");
	let command = format!("xargs -t -n5 -a {} {printf} '%s\\n'", ten.display());
	let ran = run(&mut session_in(&deep, &[]), &command).await;
	let tried = lines_tried(&ran.stderr, &printf);
	assert_eq!((ran.status, ran.stdout.as_str(), tried), (123, "", 2), "{}", ran.stderr);
	assert_eq!(shell_reports(&ran.stderr, &printf, "File name too long"), 2, "{}", ran.stderr);
	assert!(!ran.stderr.contains("xargs:"), "{}", ran.stderr);
}

/// `tail -f` writing into an engine pipe (no native handle) notices while
/// idle that the extra reading it exited, as it does on a native pipe. The
/// run returns only once `tail` stopped following, however long the host
/// takes; one that keeps following is failed by the test runner
/// (`.config/nextest.toml`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tail_follow_stops_once_the_extra_reading_it_exits() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("log"), "first\nsecond\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	let ran = run(&mut s, "tail -f log | head -n1").await;
	assert_eq!(ran.stdout, "first\n", "stderr: {:?}", ran.stderr);
}

/// Files an extra creates get the shell's `umask`, whether it runs as a task
/// (`touch`, `mkdir`) or a tool call (`find -fprint`), looser or stricter
/// than the process's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn extras_create_files_under_the_shell_umask() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	let mode = |name: &str| {
		std::fs::metadata(dir.path().join(name))
			.unwrap()
			.permissions()
			.mode()
			& 0o777
	};
	out(&mut s, "umask 077; touch strict; mkdir strict-dir; find . -maxdepth 0 -fprint strict-find")
		.await;
	assert_eq!(mode("strict"), 0o600);
	assert_eq!(mode("strict-dir"), 0o700);
	assert_eq!(mode("strict-find"), 0o600);
	out(&mut s, "umask 000; touch loose; mkdir loose-dir; find . -maxdepth 0 -fprint loose-find")
		.await;
	assert_eq!(mode("loose"), 0o666);
	assert_eq!(mode("loose-dir"), 0o777);
	assert_eq!(mode("loose-find"), 0o666);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_does_not_run_functions_and_reports_missing_commands() {
	let mut s = session();
	// pi's runner never ran shell functions: `f` is looked up as a program.
	let ran = run(&mut s, "f(){ echo fn; }; echo a | xargs f; echo \"status $?\"").await;
	assert_eq!(ran.stdout, "status 127\n", "stderr: {:?}", ran.stderr);
	assert!(ran.stderr.contains("xargs: f"), "stderr: {:?}", ran.stderr);
	let ran = run(&mut s, "echo a | xargs no-such-command-here; echo \"status $?\"").await;
	assert_eq!(ran.stdout, "status 127\n", "stderr: {:?}", ran.stderr);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_runs_commands() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("x"), "hello\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	assert_eq!(out(&mut s, "find . -name x -exec echo {} \\;").await, "./x\n");
	assert_eq!(out(&mut s, "find . -name x -exec cat {} +").await, "hello\n");
}

/// A shell a utility starts in another directory (`find -execdir`) has that
/// directory as `$PWD`: like bash, it does not keep an inherited `$PWD` that
/// names another one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_run_in_another_directory_gets_it_as_pwd() {
	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	std::fs::create_dir_all(root.join("sub/inner")).unwrap();
	let mut s = session_in(&root, &[]);
	let sub = root.join("sub").display().to_string();
	let command = "find sub -mindepth 1 -name inner -execdir sh -c 'echo \"$PWD\"; pwd' {} \\;";
	assert_eq!(out(&mut s, command).await, format!("{sub}\n{sub}\n"));
}

/// A new shell keeps an inherited absolute `$PWD` that names its working
/// directory, however it is spelled (`D/`, a symlink to `D`), as bash 5.2.37
/// does, and the inherited `$PWD` where the working directory is gone; any
/// other `$PWD` gives way to the working directory, before `BASH_ENV` is
/// expanded. Only a bash or `sh` started in POSIX mode (`--posix`,
/// `-o posix`, `POSIXLY_CORRECT`) writes the kept `$PWD` in its lexical form
/// (a leading `//` kept), or the working directory where that form is no
/// directory; not `sh` itself, an imported `SHELLOPTS`, nor a script with no
/// `#!`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_inherited_pwd_stays_only_where_it_names_the_working_directory() {
	use std::os::unix::fs::symlink;

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	for path in ["d/real", "s/r/sub", "s/r/q", "dd/x"] {
		std::fs::create_dir_all(root.join(path)).unwrap();
	}
	symlink("real", root.join("d/link")).unwrap();
	symlink("r/sub", root.join("s/l")).unwrap();
	crate::testkit::program::write(&root.join("d/nosb"), "echo \"$PWD\"\n", 0o755);
	std::fs::write(root.join("d/rc"), "echo rc-in-d\n").unwrap();
	std::fs::write(root.join("s/rc"), "echo rc-in-s\n").unwrap();
	let d = root.join("d").display().to_string();
	let top = root.join("s").display().to_string();
	let gone = root.join("dd/x").display().to_string();
	let both = "'echo \"$PWD\"; pwd'";
	let one = "'echo \"$PWD\"'";
	let mut s = session_in(&root, &[]);
	for (command, expected) in [
		(format!("cd {d} && PWD={d}/ bash -c {both}"), format!("{d}/\n{d}\n")),
		(format!("cd {d} && PWD={d}/ sh -c {both}"), format!("{d}/\n{d}\n")),
		(format!("cd {d} && PWD={d}/ bash --posix -c {both}"), format!("{d}\n{d}\n")),
		(format!("cd {d} && sh -c 'PWD={d}/ ./nosb'"), format!("{d}/\n")),
		(format!("cd {d} && env SHELLOPTS=posix PWD={d}/ bash -c {one}"), format!("{d}/\n")),
		(format!("cd {d}/real && PWD={d}/link bash -c {one}"), format!("{d}/link\n")),
		(format!("cd {d} && PWD=/ bash -c {both}"), format!("{d}\n{d}\n")),
		(format!("cd {d} && PWD={top} BASH_ENV='$PWD/rc' bash -c {one}"), format!("rc-in-d\n{d}\n")),
		(format!("cd / && PWD=// bash --posix -c {one}"), "//\n".to_owned()),
		(format!("cd {d} && PWD=/{d} bash --posix -c {one}"), format!("/{d}\n")),
		(format!("cd {top}/r/q && PWD={top}/l/../q bash --posix -c {one}"), format!("{top}/r/q\n")),
		(format!("cd {gone} && rmdir ../x && PWD=/ bash -c {one}"), "/\n".to_owned()),
	] {
		assert_eq!(out(&mut s, &command).await, expected, "{command}");
	}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fd_exec_runs_commands() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("x"), "hello\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	assert_eq!(out(&mut s, "fd -x echo {/}").await, "x\n");
	assert_eq!(out(&mut s, "fd -X cat").await, "hello\n");
}

/// awk's command strings are command lines of the shell itself, so pi's
/// builtins run in them; a missing command is the shell's 127.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn awk_runs_command_lines_in_the_shell() {
	let mut s = session();
	assert_eq!(
		out(&mut s, "awk 'BEGIN { system(\"type sort\") }'").await,
		"sort is a shell builtin\n"
	);
	assert_eq!(
		out(&mut s, "printf 'b\\na\\n' | awk '{ print | \"sort\" } END { close(\"sort\") }'").await,
		"a\nb\n"
	);
	assert_eq!(
		out(&mut s, "awk 'BEGIN { while ((\"echo hi\" | getline line) > 0) print \"got \" line }'")
			.await,
		"got hi\n"
	);
	let ran = run(&mut s, "awk 'BEGIN { print system(\"no-such-command-here\") }'").await;
	assert_eq!(ran.stdout, "127\n", "stderr: {:?}", ran.stderr);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ifne_runs_its_command_on_input() {
	let mut s = session();
	assert_eq!(out(&mut s, "printf 'x\\n' | ifne cat").await, "x\n");
	assert_eq!(out(&mut s, "printf '' | ifne echo nonempty; echo \"s $?\"").await, "s 0\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn suspend_is_withheld_and_exec_spares_pi() {
	let mut s = session();
	let ran = run(&mut s, "suspend -f; echo \"status $?\"").await;
	assert_eq!(ran.stdout, "status 1\n");
	assert_eq!(ran.stderr, "suspend: not available in this shell\n");
	assert_eq!(out(&mut s, "(exec /bin/echo hi); echo after").await, "hi\nafter\n");
	// `exec` of a program ends the run, not pi; the session goes on.
	assert_eq!(out(&mut s, "exec /bin/echo bye; echo unreachable").await, "bye\n");
	assert_eq!(out(&mut s, "echo alive").await, "alive\n");
}

// ---------------------------------------------------------------------------
// Provider filesystems.

const NOTES: &[u8] = b"pear\napple\n";

/// One read-only provider file, `mem://notes`; every other path is the host's.
#[derive(Debug)]
struct Notes;

#[async_trait]
impl FileSystem for Notes {
	fn is_native_local(&self, path: &Path) -> bool {
		!omp_vfs::is_virtual_path(path)
	}

	async fn open(&self, path: &Path, _options: &OpenOptions) -> io::Result<omp_vfs::File> {
		if path != Path::new("mem://notes") {
			return Err(io::ErrorKind::NotFound.into());
		}
		Ok(omp_vfs::File::from_handle(BytesHandle { data: NOTES, pos: Mutex::new(0) }))
	}

	async fn metadata(&self, path: &Path) -> io::Result<Metadata> {
		if path != Path::new("mem://notes") {
			return Err(io::ErrorKind::NotFound.into());
		}
		Ok(file_meta(NOTES))
	}

	async fn read_dir(&self, _path: &Path) -> io::Result<ReadDir> {
		Err(io::ErrorKind::NotFound.into())
	}
}

#[cfg(target_os = "linux")]
const ENV0: &[u8] = b"A=1\0";

/// One read-only provider file, `mem://env0` (`A=1`, for `env
/// --env0-from`), that counts how often it is opened; every other path is
/// the host's.
#[cfg(target_os = "linux")]
#[derive(Debug, Default)]
struct Env0 {
	opens: std::sync::atomic::AtomicUsize,
}

#[cfg(target_os = "linux")]
#[async_trait]
impl FileSystem for Env0 {
	fn is_native_local(&self, path: &Path) -> bool {
		!omp_vfs::is_virtual_path(path)
	}

	async fn open(&self, path: &Path, _options: &OpenOptions) -> io::Result<omp_vfs::File> {
		if path != Path::new("mem://env0") {
			return Err(io::ErrorKind::NotFound.into());
		}
		self.opens.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
		Ok(omp_vfs::File::from_handle(BytesHandle { data: ENV0, pos: Mutex::new(0) }))
	}

	async fn metadata(&self, path: &Path) -> io::Result<Metadata> {
		if path != Path::new("mem://env0") {
			return Err(io::ErrorKind::NotFound.into());
		}
		Ok(file_meta(ENV0))
	}

	async fn read_dir(&self, _path: &Path) -> io::Result<ReadDir> {
		Err(io::ErrorKind::NotFound.into())
	}
}

/// The metadata of a provider file holding `data`.
fn file_meta(data: &[u8]) -> Metadata {
	Metadata::new(
		FileType::from_kind(omp_vfs::FileKind::File),
		data.len() as u64,
		Permissions::from_mode(0o644),
	)
}

/// An open provider file holding `data`.
#[derive(Debug)]
struct BytesHandle {
	data: &'static [u8],
	pos:  Mutex<usize>,
}

#[async_trait]
impl FileHandle for BytesHandle {
	async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
		let mut pos = self.pos.lock();
		let n = (self.data.len() - *pos).min(buf.len());
		buf[..n].copy_from_slice(&self.data[*pos..*pos + n]);
		*pos += n;
		Ok(n)
	}

	async fn write(&self, _buf: &[u8]) -> io::Result<usize> {
		Err(io::ErrorKind::PermissionDenied.into())
	}

	async fn seek(&self, pos: io::SeekFrom) -> io::Result<u64> {
		let mut at = self.pos.lock();
		*at = match pos {
			io::SeekFrom::Start(to) => usize::try_from(to)
				.unwrap_or(usize::MAX)
				.min(self.data.len()),
			_ => return Err(io::ErrorKind::Unsupported.into()),
		};
		Ok(*at as u64)
	}

	async fn metadata(&self) -> io::Result<Metadata> {
		Ok(file_meta(self.data))
	}
}

/// A session in the current directory whose filesystem serves [`Notes`].
fn notes_session() -> Session {
	let vfs = VfsFs::new(omp_vfs::Fs::new(Arc::new(Notes)), tokio::runtime::Handle::current());
	let cwd = std::env::current_dir().unwrap();
	Session::new(SessionConfig {
		env:             env_with(&[]),
		cwd:             BString::from(cwd.as_os_str().as_bytes()),
		fs:              Box::new(vfs.clone()),
		vfs:             Some(vfs),
		runtime:         tokio::runtime::Handle::current(),
		extras:          None,
		output_decoding: None,
		term_grace:      crate::host::TERM_GRACE,
	})
	.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn utilities_read_provider_files() {
	let mut s = notes_session();
	assert_eq!(out(&mut s, "sort mem://notes").await, "apple\npear\n");
	assert_eq!(out(&mut s, "head -n1 mem://notes").await, "pear\n");
	assert_eq!(out(&mut s, "cat mem://notes | sort | head -n1").await, "apple\n");
	assert_eq!(out(&mut s, "x=$(sort mem://notes); echo \"[$x]\"").await, "[apple\npear]\n");
}

/// A directory holding `a.txt`, by its real path.
fn watched_dir() -> (tempfile::TempDir, std::path::PathBuf) {
	let dir = tempfile::tempdir().unwrap();
	let root = dir.path().canonicalize().unwrap();
	std::fs::write(root.join("a.txt"), "first\n").unwrap();
	(dir, root)
}

/// `entr` runs its utility as a command of the shell: a builtin, a shell
/// command line with the changed file as `$0`, and a missing command in
/// entr's own words.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn entr_runs_its_utility_through_the_shell() {
	let (_dir, root) = watched_dir();
	let mut s = session_in(&root, &[("SHELL", "/bin/sh")]);
	let file = root.join("a.txt");
	assert_eq!(
		out(&mut s, "echo a.txt | entr -z echo ran /_").await,
		format!("ran {}\n", file.display())
	);

	let ran = run(&mut s, "echo a.txt | entr -zs 'echo \"changed $0\"; exit 4'").await;
	assert_eq!(
		(ran.status, ran.stdout),
		(4, format!("changed {}\n", file.display())),
		"{}",
		ran.stderr
	);

	let ran = run(&mut s, "echo a.txt | entr -z no-such-utility").await;
	assert_eq!(
		(ran.status, ran.stderr.as_str()),
		(1, "entr: exec no-such-utility: No such file or directory\n")
	);
}

/// `entr -r` ends the running utility's process before it starts the next,
/// and a cancelled `entr` leaves none behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn entr_reload_replaces_the_process_and_cancel_ends_it() {
	let (_dir, root) = watched_dir();
	let logs = tempfile::tempdir().unwrap();
	let pids = logs.path().join("pids");
	let started = || -> Vec<i32> {
		std::fs::read_to_string(&pids)
			.unwrap_or_default()
			.lines()
			.filter_map(|line| line.parse().ok())
			.collect()
	};
	let alive = |pid: i32| {
		// SAFETY: signal 0 only probes existence.
		unsafe { libc::kill(pid, 0) == 0 }
	};
	let mut s = session_in(&root, &[]);
	let cancel = CancellationToken::new();
	let command =
		format!("echo a.txt | entr -r /bin/sh -c 'echo $$ >> {}; exec sleep 30'", pids.display());
	let trigger = cancel.clone();
	let probe = async {
		let deadline = Instant::now() + Duration::from_secs(20);
		let mut touched = Instant::now();
		// A change `entr` discounts right after the start is made again.
		while started().len() < 2 {
			assert!(Instant::now() < deadline, "started {:?}", started());
			if !started().is_empty() && touched.elapsed() >= Duration::from_millis(500) {
				std::fs::write(root.join("a.txt"), "again\n").unwrap();
				touched = Instant::now();
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		let pids = started();
		let replaced = !alive(pids[0]);
		trigger.cancel();
		(pids, replaced)
	};
	let (ran, (pids, replaced)) =
		tokio::join!(run_with(&mut s, RunOptions::new(command), cancel), probe);
	assert!(ran.cancelled, "status {} stderr {:?}", ran.status, ran.stderr);
	assert!(replaced, "the first utility {} was still running beside the second", pids[0]);
	let gone = Instant::now();
	while pids.iter().any(|&pid| alive(pid)) {
		assert!(gone.elapsed() < Duration::from_secs(5), "a utility of {pids:?} survived the cancel");
		tokio::time::sleep(Duration::from_millis(20)).await;
	}
}

/// `watchexec` runs its command as a command line of the shell itself, or
/// with `-n` as an argv, and `-1` reports the command's status.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_runs_its_command_through_the_shell() {
	let (_dir, root) = watched_dir();
	let mut s = session_in(&root, &[]);
	assert_eq!(
		out(&mut s, "watchexec -1 -q 'greet() { echo \"hello $1\"; }; greet shell; type cat'").await,
		"hello shell\ncat is a shell builtin\n"
	);
	assert_eq!(out(&mut s, "watchexec -1 -q -n -- echo 'a  b' '$HOME'").await, "a  b $HOME\n");
	let ran = run(&mut s, "watchexec -1 -E CODE=7 'exit $CODE'").await;
	assert_eq!(
		(ran.status, ran.stderr.as_str()),
		(7, "[Running: exit $CODE]\n[Command exited with 7]\n")
	);
}

/// `watchexec -r` stops the running command's process before it starts the
/// next, `-s` signals the command where it runs, and a cancelled `watchexec`
/// leaves no process behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_restarts_signals_and_cancels_its_command() {
	let (_dir, root) = watched_dir();
	let logs = tempfile::tempdir().unwrap();
	let pids = logs.path().join("pids");
	let started = || -> Vec<i32> {
		std::fs::read_to_string(&pids)
			.unwrap_or_default()
			.lines()
			.filter_map(|line| line.parse().ok())
			.collect()
	};
	let alive = |pid: i32| {
		// SAFETY: signal 0 only probes existence.
		unsafe { libc::kill(pid, 0) == 0 }
	};
	let mut s = session_in(&root, &[]);
	let cancel = CancellationToken::new();
	let command = format!(
		"watchexec -r -e trigger -n -- /bin/sh -c 'echo $$ >> {}; exec sleep 30'",
		pids.display()
	);
	let trigger = cancel.clone();
	let probe = async {
		let deadline = Instant::now() + Duration::from_secs(20);
		let mut touched = Instant::now();
		while started().len() < 2 {
			assert!(Instant::now() < deadline, "started {:?}", started());
			if !started().is_empty() && touched.elapsed() >= Duration::from_millis(500) {
				std::fs::write(root.join("a.trigger"), "again\n").unwrap();
				touched = Instant::now();
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		let pids = started();
		let replaced = !alive(pids[0]);
		trigger.cancel();
		(pids, replaced)
	};
	let (ran, (pids, replaced)) =
		tokio::join!(run_with(&mut s, RunOptions::new(command), cancel), probe);
	assert!(ran.cancelled, "status {} stderr {:?}", ran.status, ran.stderr);
	assert!(replaced, "the first command {} was still running beside the second", pids[0]);
	let gone = Instant::now();
	while pids.iter().any(|&pid| alive(pid)) {
		assert!(gone.elapsed() < Duration::from_secs(5), "a command of {pids:?} survived the cancel");
		tokio::time::sleep(Duration::from_millis(20)).await;
	}

	// A signal reaches a command that runs in the shell itself: its trap
	// runs, and the command goes on.
	let log = logs.path().join("log");
	let seen = || std::fs::read_to_string(&log).unwrap_or_default();
	let cancel = CancellationToken::new();
	let command = format!(
		"watchexec -s USR1 -e trigger 'trap \"echo reloaded >> {log}\" USR1; echo ready >> {log}; \
		 while :; do sleep 0.05; done'",
		log = log.display()
	);
	let trigger = cancel.clone();
	let probe = async {
		let deadline = Instant::now() + Duration::from_secs(20);
		let mut touched = Instant::now();
		while !seen().contains("reloaded") {
			assert!(Instant::now() < deadline, "saw {:?}", seen());
			if seen().contains("ready") && touched.elapsed() >= Duration::from_millis(500) {
				std::fs::write(root.join("b.trigger"), "again\n").unwrap();
				touched = Instant::now();
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		trigger.cancel();
	};
	let (ran, ()) = tokio::join!(run_with(&mut s, RunOptions::new(command), cancel), probe);
	assert!(ran.cancelled, "status {} stderr {:?}", ran.status, ran.stderr);
	assert_eq!(seen().matches("ready").count(), 1, "the command was restarted: {:?}", seen());
}

/// `watchexec -j` runs its filter programs as the shell's `jq` over each
/// event: only events a program answers `true` for reach the command, and a
/// program that does not compile ends `watchexec` before it watches.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_filter_programs_decide_which_events_run_the_command() {
	let (_dir, root) = watched_dir();
	let mut s = session_in(&root, &[]);
	let ran = run(&mut s, "watchexec -1 -j 'any(.tags[' -n true").await;
	assert_eq!(ran.status, 1, "{}", ran.stdout);
	assert!(ran.stderr.contains("invalid filter program: any(.tags["), "{}", ran.stderr);

	let command = r#"watchexec -p -1 -q -e trigger --emit-events-to=stdio -j 'any(.tags[] | select(.kind == "path"); .absolute | test("keep"))' cat"#;
	let done = std::sync::atomic::AtomicBool::new(false);
	let probe = async {
		while !done.load(std::sync::atomic::Ordering::Relaxed) {
			std::fs::write(root.join("drop.trigger"), "x").unwrap();
			std::fs::write(root.join("keep.trigger"), "x").unwrap();
			tokio::time::sleep(Duration::from_millis(200)).await;
		}
	};
	let watching = async {
		let ran = run(&mut s, command).await;
		done.store(true, std::sync::atomic::Ordering::Relaxed);
		ran
	};
	let (ran, ()) = tokio::join!(watching, probe);
	assert_eq!(ran.status, 0, "{}", ran.stderr);
	let keep = root.join("keep.trigger");
	assert!(!ran.stdout.is_empty(), "{}", ran.stderr);
	for line in ran.stdout.lines() {
		assert!(line.ends_with(&format!(":{}", keep.display())), "{}", ran.stdout);
	}
}

/// zsh's `sysseek` on a provider file that cannot take the seek (`-w end`:
/// the provider's length is not the shell's to know) fails with status 2
/// and records `ESPIPE`, so `syserror` prints the host's text for it
/// (`Illegal seek`), as for a pipe, not errno 0's (`Success`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sysseek_on_an_unseekable_provider_file_records_espipe() {
	let mut s = notes_session();
	let ran = run(
		&mut s,
		"emulate zsh -c 'zmodload zsh/system; exec 3< mem://notes; sysseek -u 3 -w end 0; echo $?; \
		 syserror'",
	)
	.await;
	let espipe = crate::bash::diag::strerror(&io::Error::from_raw_os_error(libc::ESPIPE));
	assert_eq!(
		(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
		(0, "2\n", format!("{espipe}\n").as_str())
	);
}
