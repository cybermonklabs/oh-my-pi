//! Warm spares against real interpreters: a spawn a spare serves must be
//! indistinguishable from a fresh `python3`.

use std::{
	ffi::OsStr,
	fs,
	os::unix::{
		ffi::{OsStrExt as _, OsStringExt as _},
		fs::symlink,
	},
	path::{Path, PathBuf},
	process::Command,
	thread,
	time::{Duration, Instant},
};

use bstr::{BString, ByteSlice};
use parking_lot::Mutex;

use super::{Job, Mode, Parsed, is_python, parse, ready_spares};
use crate::{
	bash::{EnvView, ExitStatus, ExtProc, FdRef, SigSet, Signal, StdioSpec},
	sys::spawn::{
		NativeSpawner, SpawnConfig,
		imp::tests::{MemFile, NEW, spec, wait},
	},
};

/// A `python3` on `PATH` that spares support (3.10+, the reference
/// implementation, with ctypes); the warm tests pass vacuously without one.
fn python() -> Option<BString> {
	let path = std::env::var_os("PATH")?;
	let found = std::env::split_paths(&path)
		.map(|dir| dir.join("python3"))
		.find(|candidate| candidate.is_file())?;
	let supported = Command::new(&found)
		.args([
			"-c",
			"import ctypes, sys; sys.exit(sys.version_info < (3, 10) or sys.implementation.name != \
			 'cpython')",
		])
		.status()
		.is_ok_and(|status| status.success());
	supported.then(|| found.into_os_string().into_vec().into())
}

/// `PATH` and `HOME` from the test's environment, plus `vars`.
fn env(vars: &[(&str, &str)]) -> EnvView {
	let vars: Vec<(&str, &[u8])> = vars
		.iter()
		.map(|&(name, value)| (name, value.as_bytes()))
		.collect();
	env_bytes(&vars)
}

/// [`env`] with values that need not be UTF-8, such as a path.
fn env_bytes(vars: &[(&str, &[u8])]) -> EnvView {
	let mut pairs: Vec<(BString, BString)> = ["PATH", "HOME"]
		.iter()
		.filter_map(|name| {
			let value = std::env::var_os(name)?;
			Some(((*name).into(), value.into_vec().into()))
		})
		.collect();
	pairs.extend(
		vars
			.iter()
			.map(|&(name, value)| (name.into(), value.into())),
	);
	EnvView::new(pairs)
}

fn spawner(warm: bool) -> NativeSpawner {
	NativeSpawner::new(SpawnConfig { warm_python: warm, ..SpawnConfig::default() })
}

/// Held by every test that starts spares. The pool is process-wide and
/// keeps at most [`MAX_SPARES`](super::MAX_SPARES) while the harness runs
/// tests on parallel threads: concurrent tests would evict or serve each
/// other's spares.
static SPARES: Mutex<()> = Mutex::new(());

/// The pid of the ready spare that a warm spawn of `case` with `python` in
/// `cwd` and `env` takes, waiting for one to finish starting. Spares of
/// earlier tests stay in the pool, some with the case's options and
/// environment but another interpreter (a link to `python3`): the spare
/// must have the spawn's whole key, as [`claim`](super::claim) matches it.
fn ready_spare(python: &BString, cwd: &Path, env: &EnvView, case: &Case<'_>) -> i32 {
	let argv = command_line(python, case);
	let cwd = cwd.as_os_str().as_encoded_bytes();
	let key = Job::new(python, &argv, env, cwd)
		.expect("a spare can serve the case")
		.key;
	let deadline = Instant::now() + Duration::from_secs(30);
	loop {
		if let Some(&(pid, _)) = ready_spares().iter().find(|(_, ready)| *ready == key) {
			return pid;
		}
		assert!(Instant::now() < deadline, "no spare became ready");
		thread::sleep(Duration::from_millis(10));
	}
}

#[derive(Default)]
struct Case<'a> {
	argv0:        Option<&'a str>,
	args:         &'a [&'a str],
	stdin:        &'a [u8],
	umask:        Option<u32>,
	ignored:      SigSet,
	fd3:          bool,
	close_stdout: bool,
}

#[derive(Debug, PartialEq, Eq)]
struct Outcome {
	status: ExitStatus,
	stdout: BString,
	stderr: BString,
	fd3:    BString,
}

/// `case`'s argument vector: `argv[0]` is `python` unless the case names
/// another.
fn command_line(python: &BString, case: &Case<'_>) -> Vec<BString> {
	let argv0 = case.argv0.map_or_else(|| python.clone(), BString::from);
	std::iter::once(argv0)
		.chain(case.args.iter().map(|a| BString::from(*a)))
		.collect()
}

/// Run `case` with `python` in `cwd`; its outcome and pid.
fn run(
	spawner: &NativeSpawner,
	python: &BString,
	cwd: &Path,
	env: &EnvView,
	case: &Case<'_>,
) -> (Outcome, i32) {
	let argv = command_line(python, case);
	let cwd = BString::from(cwd.as_os_str().as_encoded_bytes());
	let (stdout, stderr, fd3) = (MemFile::default(), MemFile::default(), MemFile::writer());
	let mut s = spec(&argv, env, NEW);
	s.path = python.as_bstr();
	s.cwd = cwd.as_bstr();
	s.stdio = [
		MemFile::reader(case.stdin).boxed(),
		if case.close_stdout {
			StdioSpec::Closed
		} else {
			stdout.boxed()
		},
		stderr.boxed(),
	];
	if case.fd3 {
		s.extra_fds = vec![(3, StdioSpec::Pipe(FdRef::from_file(Box::new(fd3.clone()))))];
	}
	if let Some(umask) = case.umask {
		s.umask = umask;
	}
	s.sigmask_ign = case.ignored;
	let mut p: Box<dyn ExtProc> = spawner.spawn(s).unwrap();
	let pid = p.pid() as i32;
	let status = wait(&mut p);
	drop(p);
	let outcome = Outcome {
		status,
		stdout: stdout.captured().into(),
		stderr: stderr.captured().into(),
		fd3: fd3.captured().into(),
	};
	(outcome, pid)
}

fn write(dir: &Path, name: &str, text: &str) -> PathBuf {
	let path = dir.join(name);
	fs::write(&path, text).unwrap();
	path
}

const PROBE: &str = r#"
import os, signal, sys, __main__
mask = os.umask(0)
os.umask(mask)
print(sys.argv, sys.orig_argv[1:], repr(sys.path[0]), vars(__main__).get("__file__"))
print(os.getcwd(), oct(mask), os.environ.get("PI_TOOL_CALL_ID"), os.environ.get("WARM_TEST"))
print(sorted(vars(__main__)), __spec__ and __spec__.name, type(__loader__).__name__)
for s in (sys.stdin, sys.stdout, sys.stderr):
    print(s and (s.name, s.line_buffering, s.write_through, s.encoding, s.errors, s.mode), file=sys.stderr)
print(signal.getsignal(signal.SIGINT), signal.getsignal(signal.SIGHUP), signal.getsignal(signal.SIGPIPE))
print(sorted(set(os.listdir("/dev/fd")).difference(os.environ.get("WARM_TEST_INHERITED", "").split(","))), sys.flags)
print(repr(sys.stdin.read()))
"#;

/// The descriptors above 2 that this test process holds open without
/// close-on-exec, `,`-separated: those it inherited (a CI runner gives some
/// to every step, actions/runner-images#3391). A fresh interpreter the cold
/// spawner forks keeps them; on macOS a spare does not, as `posix_spawn`
/// started it (`POSIX_SPAWN_CLOEXEC_DEFAULT`, as
/// `inherited_fds_reach_the_process` checks). [`PROBE`] leaves them out of
/// the descriptors it lists.
fn inherited_fds() -> String {
	let mut fds: Vec<i32> = fs::read_dir("/dev/fd")
		.unwrap()
		.filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
		.filter(|&fd| {
			// SAFETY: F_GETFD only reads the descriptor's flags (-1 once closed).
			let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
			fd > 2 && flags >= 0 && flags & libc::FD_CLOEXEC == 0
		})
		.collect();
	fds.sort_unstable();
	let fds: Vec<String> = fds.iter().map(ToString::to_string).collect();
	fds.join(",")
}

/// Every way to give the interpreter a program, its failures, and the
/// process state a job carries (descriptors, a closed stream, umask,
/// ignored signals, per-command variables) come out of a spare exactly as
/// out of a fresh interpreter, and the spare is the process that ran them.
/// The descriptors this test process inherited are left out of the
/// comparison ([`inherited_fds`]).
#[test]
fn a_spare_runs_every_kind_of_program_as_a_fresh_interpreter() {
	let Some(python) = python() else { return };
	let _spares = SPARES.lock();
	let dir = tempfile::tempdir().unwrap();
	let dir = dir.path().canonicalize().unwrap();
	write(&dir, "probe.py", PROBE);
	write(&dir, "probemod.py", PROBE);
	write(&dir, "fail.py", "def f():\n    return 1 / 0\n\nf()\n");
	write(&dir, "kbd.py", "raise KeyboardInterrupt\n");
	write(&dir, "bye.py", "import sys\nsys.exit(3)\n");
	fs::create_dir(dir.join("app")).unwrap();
	write(&dir.join("app"), "__main__.py", PROBE);
	let cases = [
		Case { args: &["probe.py", "a", "b"], stdin: b"fed", ..Case::default() },
		Case { args: &["-c", PROBE, "x"], ..Case::default() },
		Case { args: &["-m", "probemod", "y"], ..Case::default() },
		Case { args: &["app"], ..Case::default() },
		Case { args: &["-", "z"], stdin: PROBE.as_bytes(), ..Case::default() },
		Case { args: &[], stdin: PROBE.as_bytes(), ..Case::default() },
		Case { args: &["-u", "-B", "probe.py"], ..Case::default() },
		Case {
			args: &["probe.py"],
			umask: Some(0o027),
			ignored: SigSet::EMPTY.with(Signal::Hup),
			..Case::default()
		},
		Case { args: &["probe.py"], fd3: true, ..Case::default() },
		Case { args: &["probe.py"], close_stdout: true, ..Case::default() },
		Case { args: &["-c", "import os; os.write(3, b'three')"], fd3: true, ..Case::default() },
		Case { args: &["-c", "    print('indented')\n    print('command')"], ..Case::default() },
		Case { args: &["fail.py"], ..Case::default() },
		Case { args: &["bye.py"], ..Case::default() },
		Case { args: &["-c", "raise SystemExit('message')"], ..Case::default() },
		Case { args: &["missing.py"], ..Case::default() },
		Case { args: &["-m", "missing_module"], ..Case::default() },
		Case { args: &["-c", "raise KeyboardInterrupt"], ..Case::default() },
		Case { args: &["-m", "kbd"], ..Case::default() },
		Case { args: &["-c", "def f(:"], ..Case::default() },
	];
	let inherited = inherited_fds();
	let first_env =
		env(&[("PI_TOOL_CALL_ID", "first"), ("WARM_TEST", "1"), ("WARM_TEST_INHERITED", &inherited)]);
	let job_env =
		env(&[("PI_TOOL_CALL_ID", "job"), ("WARM_TEST", "1"), ("WARM_TEST_INHERITED", &inherited)]);
	let cold = spawner(false);
	let warm = spawner(true);
	for case in &cases {
		let (fresh, _) = run(&cold, &python, &dir, &job_env, case);
		// Start a spare for the case's options (or take the last one): its
		// per-command variable differs from the job's.
		run(&warm, &python, &dir, &first_env, case);
		let spare = ready_spare(&python, &dir, &job_env, case);
		let (served, pid) = run(&warm, &python, &dir, &job_env, case);
		assert_eq!(pid, spare, "{:?}: the spare served it", case.args);
		assert_eq!(served, fresh, "{:?}", case.args);
	}
}

/// The agent's `PYTHONUNBUFFERED` (`host/python.rs`) leaves a served job's
/// stdout unbuffered and stays out of what the job starts, with the touch
/// hook's `sitecustomize` on `PYTHONPATH`: it runs in the spare before any
/// job, and the spare must still start. The locale variables are the
/// agent's: without them macOS start-up adds variables of its own, whose
/// room would hide a variable the hook unset too early.
#[test]
fn a_served_job_keeps_the_agents_pythonunbuffered_to_itself() {
	let Some(python) = python() else { return };
	let _spares = SPARES.lock();
	// Read at run time: compiled in, it would tie the test binary to its
	// checkout and compile caches could not share it.
	let shell = std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR");
	let hook = format!("{shell}/../../packages/coding-agent/src/eval/touch-hook");
	let job_env = env(&[
		("PYTHONPATH", &hook),
		("PYTHONUNBUFFERED", "2"),
		("PYTHONDONTWRITEBYTECODE", "1"),
		("LC_CTYPE", "en_US.UTF-8"),
		("__CF_USER_TEXT_ENCODING", "0x1F5:0x0:0x0"),
	]);
	let case = Case {
		args: &[
			"-c",
			"import os, sys; print(sys.stdout.write_through, os.environ.get('PYTHONUNBUFFERED'))",
		],
		..Case::default()
	};
	let warm = spawner(true);
	run(&warm, &python, Path::new("/"), &job_env, &case);
	let spare = ready_spare(&python, Path::new("/"), &job_env, &case);
	let (served, pid) = run(&warm, &python, Path::new("/"), &job_env, &case);
	assert_eq!(pid, spare, "the spare served it");
	assert_eq!(served.stdout, "True None\n", "stderr: {}", served.stderr);
}

/// A venv interpreter invoked by relative path still finds its venv when
/// the shell serves the command with a ready spare.
#[test]
fn a_relative_interpreter_keeps_its_virtual_environment() {
	let Some(python) = python() else { return };
	let _spares = SPARES.lock();
	let dir = tempfile::tempdir().unwrap();
	let dir = dir.path().canonicalize().unwrap();
	assert!(
		Command::new(OsStr::from_bytes(&python))
			.args(["-I", "-m", "venv", "--without-pip", "."])
			.current_dir(&dir)
			.status()
			.unwrap()
			.success()
	);
	let path = dir.join("bin/python").into_os_string().into_vec().into();
	let env = env(&[("WARM_TEST", "relative-interpreter")]);
	let case = Case {
		argv0: Some("bin/python"),
		args: &["-c", "import sys; print(sys.executable, sys.prefix, sys.orig_argv[0], sep='\\n')"],
		..Case::default()
	};
	let warm = spawner(true);
	let (fresh, _) = run(&warm, &path, &dir, &env, &case);
	assert_eq!(fresh.status, ExitStatus::Exited(0));
	let spare = ready_spare(&path, &dir, &env, &case);
	let (served, pid) = run(&warm, &path, &dir, &env, &case);
	assert_eq!(pid, spare);
	assert_eq!(served, fresh);
}

/// `ps`, `pgrep -f`, `pkill -f` and the session's leftover scan read the
/// argument strings and environment block: a served job shows its own
/// arguments and per-command variables there, an idle spare neither.
#[test]
fn process_listings_show_the_job_not_the_spare() {
	let Some(python) = python() else { return };
	let _spares = SPARES.lock();
	let dir = std::env::temp_dir();
	let warm = spawner(true);
	let cold = spawner(false);
	run(&warm, &python, &dir, &env(&[("OMP_BASH_SESSION", "first@1")]), &Case {
		args: &["-c", "pass"],
		..Case::default()
	});
	let env = env(&[("OMP_BASH_SESSION", "job@2")]);
	let job = Case { args: &["-c", "import time; time.sleep(60)", "marker"], ..Case::default() };
	let spare = ready_spare(&python, Path::new("/"), &env, &job);
	assert_eq!(listed(spare), ["omp: idle interpreter"]);
	assert_eq!(session(spare), None, "an idle spare belongs to no session");
	let argv = command_line(&python, &job);
	let mut fresh = cold.spawn(spec(&argv, &env, NEW)).unwrap();
	let mut served = warm.spawn(spec(&argv, &env, NEW)).unwrap();
	assert_eq!(served.pid() as i32, spare);
	let shown = listed(served.pid() as i32);
	assert_eq!(shown[1..], ["-c", "import time; time.sleep(60)", "marker"]);
	// A framework build's launcher re-executes the interpreter: the fresh
	// process shows its final command line once that happened.
	let deadline = Instant::now() + Duration::from_secs(10);
	while listed(fresh.pid() as i32) != shown && Instant::now() < deadline {
		thread::sleep(Duration::from_millis(10));
	}
	assert_eq!(shown, listed(fresh.pid() as i32), "the command line of a fresh interpreter");
	for p in [&mut fresh, &mut served] {
		assert_eq!(session(p.pid() as i32).as_deref(), Some(&b"job@2"[..]));
		p.signal(Signal::Kill).unwrap();
		wait(p);
	}
}

fn listed(pid: i32) -> Vec<String> {
	#[cfg(target_os = "macos")]
	{
		omp_builtins::proc_sys::args(pid)
	}
	#[cfg(not(target_os = "macos"))]
	{
		omp_builtins::proc_sys::cmdline(pid).unwrap_or_default()
	}
}

fn session(pid: i32) -> Option<Vec<u8>> {
	omp_builtins::proc_sys::env_value(pid, b"OMP_BASH_SESSION")
}

/// A module in the program's directory shadows the standard one in a fresh
/// interpreter; a spare that preloaded the standard one leaves the job to one.
#[test]
fn a_directory_shadowing_a_preloaded_module_gets_a_fresh_interpreter() {
	let Some(python) = python() else { return };
	let _spares = SPARES.lock();
	let dir = tempfile::tempdir().unwrap();
	write(dir.path(), "json.py", "LOCAL = True\n");
	write(dir.path(), "x.py", "import json\nprint(getattr(json, 'LOCAL', False))\n");
	let warm = spawner(true);
	let env = env(&[]);
	run(&warm, &python, dir.path(), &env, &Case { args: &["-c", "pass"], ..Case::default() });
	let shadowed = Case { args: &["x.py"], ..Case::default() };
	let spare = ready_spare(&python, dir.path(), &env, &shadowed);
	let (outcome, pid) = run(&warm, &python, dir.path(), &env, &shadowed);
	assert_eq!(outcome.stdout, "True\n");
	assert_ne!(pid, spare, "the spare declined");
}

/// What changes an import directory after a spare started (an install, a
/// new `sitecustomize`) changes what a fresh interpreter runs at start-up.
#[test]
fn an_install_after_the_spare_started_reaches_the_next_program() {
	let Some(python) = python() else { return };
	let _spares = SPARES.lock();
	let site = tempfile::tempdir().unwrap();
	let site_path = site.path().canonicalize().unwrap();
	let env = env(&[("PYTHONPATH", site_path.to_str().unwrap())]);
	let warm = spawner(true);
	let pass = Case { args: &["-c", "pass"], ..Case::default() };
	run(&warm, &python, Path::new("/"), &env, &pass);
	ready_spare(&python, Path::new("/"), &env, &pass);
	write(&site_path, "sitecustomize.py", "print('customized')\n");
	let (outcome, _) = run(&warm, &python, Path::new("/"), &env, &pass);
	assert_eq!(outcome.stdout, "customized\n");
}

/// The variable that makes a process of this test binary a version
/// manager's shim ([`exec_as_shim`]): the interpreter that shim runs.
#[cfg(any(target_os = "linux", target_vendor = "apple"))]
const SHIM_TARGET: &std::ffi::CStr = c"WARM_TEST_SHIM_TARGET";

/// [`exec_as_shim`], run by the loader before `main` in each process of
/// this test binary.
#[cfg(any(target_os = "linux", target_vendor = "apple"))]
#[used]
#[cfg_attr(target_vendor = "apple", unsafe(link_section = "__DATA,__mod_init_func"))]
#[cfg_attr(target_os = "linux", unsafe(link_section = ".init_array"))]
static EXEC_AS_SHIM: ShimEntry = exec_as_shim;

/// Darwin's loader passes an initializer `argc` and `argv`.
#[cfg(target_vendor = "apple")]
type ShimEntry = extern "C" fn(libc::c_int, *mut *const libc::c_char);

/// musl's loader calls an `.init_array` entry with no arguments (glibc's
/// passes `argc` and `argv`), so on Linux the entry takes none.
#[cfg(target_os = "linux")]
type ShimEntry = extern "C" fn();

/// Where [`SHIM_TARGET`] is set, become that interpreter as a version
/// manager's shim binary (mise's) does: exec it with this process's
/// arguments, `argv[0]` naming it. Elsewhere return. Before `main` it calls
/// only the C library.
#[cfg(target_vendor = "apple")]
extern "C" fn exec_as_shim(argc: libc::c_int, argv: *mut *const libc::c_char) {
	// SAFETY: a NUL-terminated name; nothing changes the environment before
	// `main`.
	let target = unsafe { libc::getenv(SHIM_TARGET.as_ptr()) };
	if target.is_null() || argc < 1 || argv.is_null() {
		return;
	}
	// SAFETY: `argv` holds `argc` arguments and a null, and is writable;
	// `execv` returns only when it failed, and the process then ends
	// without running `main`.
	unsafe {
		*argv = target.cast_const();
		libc::execv(target, argv.cast_const());
		libc::_exit(127);
	}
}

/// [`exec_as_shim`] on Linux, where the entry gets no arguments: they come
/// from the kernel's copy, `/proc/self/cmdline`, each ending in a NUL.
/// Before `main` it reads that file and allocates, nothing else.
#[cfg(target_os = "linux")]
extern "C" fn exec_as_shim() {
	// SAFETY: a NUL-terminated name; nothing changes the environment before
	// `main`.
	let target = unsafe { libc::getenv(SHIM_TARGET.as_ptr()) };
	if target.is_null() {
		return;
	}
	let cmdline = match std::fs::read("/proc/self/cmdline") {
		Ok(cmdline) if cmdline.last() == Some(&0) => cmdline,
		// SAFETY: ends the process before `main`.
		_ => unsafe { libc::_exit(127) },
	};
	let argv: Vec<*const libc::c_char> = std::iter::once(target.cast_const())
		.chain(
			cmdline
				.split_inclusive(|&byte| byte == 0)
				.skip(1)
				.map(|arg| arg.as_ptr().cast()),
		)
		.chain(std::iter::once(std::ptr::null()))
		.collect();
	// SAFETY: `argv` holds the target and this process's arguments after
	// `argv[0]`, each NUL-terminated (`cmdline` keeps them until `execv`),
	// then a null; `execv` returns only when it failed, and the process then
	// ends without running `main`.
	unsafe {
		libc::execv(target, argv.as_ptr());
		libc::_exit(127);
	}
}

/// A version manager's shim (mise, pyenv) starts the interpreter the
/// directory it starts in asks for: a spare for it, started elsewhere, would
/// run another version. Such an interpreter reports an executable that is not
/// the program the spawn named: here the shim is this test binary, which
/// execs the interpreter as mise's shim binary does ([`exec_as_shim`]). A
/// script shim gets no spare to begin with (`interpreter` refuses `#!`), and
/// a link run with another `argv[0]` fakes no shim on a macOS framework
/// build, which takes `sys.executable` from the path the kernel ran. A plain
/// link still gets a spare.
#[cfg(any(target_os = "linux", target_vendor = "apple"))]
#[test]
fn a_version_managers_shim_gets_no_spare() {
	let Some(python) = python() else {
		return;
	};
	let _spares = SPARES.lock();
	let dir = tempfile::tempdir().unwrap();
	let env = env_bytes(&[(SHIM_TARGET.to_str().unwrap(), python.as_slice())]);
	let spawner = spawner(true);
	let link = |name: &str, to: &OsStr| {
		let bin = dir.path().join(name);
		fs::create_dir(&bin).unwrap();
		let link = bin.join("python3");
		symlink(to, &link).unwrap();
		BString::from(link.as_os_str().as_bytes())
	};
	let direct = link("direct", OsStr::from_bytes(&python));
	let shim = link("shim", std::env::current_exe().unwrap().as_os_str());

	run(&spawner, &direct, dir.path(), &env, &Case { args: &["-c", "pass"], ..Case::default() });
	let of = |path: &BString| ready_spares().iter().any(|(_, key)| key.path == *path);
	let deadline = Instant::now() + Duration::from_secs(30);
	while !of(&direct) {
		assert!(Instant::now() < deadline, "no spare for a link to an interpreter");
		thread::sleep(Duration::from_millis(10));
	}

	let case = Case { args: &["-c", "print('ran')"], ..Case::default() };
	let refused = || {
		super::POOL
			.lock()
			.broken
			.iter()
			.any(|(path, _)| *path == shim)
	};
	while !refused() {
		let (outcome, _) = run(&spawner, &shim, dir.path(), &env, &case);
		assert_eq!(outcome.stdout, "ran\n", "the shim runs the interpreter: {outcome:?}");
		assert!(!of(&shim), "a spare for a shim became ready");
		assert!(Instant::now() < deadline, "the shim is still tried");
		thread::sleep(Duration::from_millis(10));
	}
}

/// Options split as the interpreter's parser splits them, and the command
/// lines a spare cannot serve.
#[test]
fn python_command_lines_split_as_the_interpreter_splits_them() {
	let split = |words: &[&str]| {
		let argv: Vec<BString> = words.iter().map(|w| BString::from(*w)).collect();
		parse(&argv).map(|Parsed { flags, mode, operand, sys_argv }| {
			let flags: Vec<String> = flags.iter().map(ToString::to_string).collect();
			let sys_argv: Vec<String> = sys_argv
				.iter()
				.map(|a| a.to_str_lossy().into_owned())
				.collect();
			(flags, mode, operand.to_str_lossy().into_owned(), sys_argv)
		})
	};
	let owned = |words: &[&str]| words.iter().map(ToString::to_string).collect::<Vec<_>>();
	assert_eq!(
		split(&["python3", "-uc", "print(1)", "a"]),
		Some((owned(&["-u"]), Mode::Command, "print(1)".into(), owned(&["-c", "a"])))
	);
	assert_eq!(
		split(&["python3", "-OO", "-cpass"]),
		Some((owned(&["-O", "-O"]), Mode::Command, "pass".into(), owned(&["-c"])))
	);
	assert_eq!(
		split(&["python3", "-W", "ignore", "-Xutf8", "x.py", "-v"]),
		Some((
			owned(&["-W", "ignore", "-X", "utf8"]),
			Mode::Script,
			"x.py".into(),
			owned(&["x.py", "-v"])
		))
	);
	assert_eq!(
		split(&["python3", "-m", "json.tool", "f"]),
		Some((owned(&[]), Mode::Module, "json.tool".into(), owned(&["-m", "f"])))
	);
	assert_eq!(
		split(&["python3", "--", "-x.py"]),
		Some((owned(&[]), Mode::Script, "-x.py".into(), owned(&["-x.py"])))
	);
	assert_eq!(
		split(&["python3", "-", "a"]),
		Some((owned(&[]), Mode::Stdin, String::new(), owned(&["-", "a"])))
	);
	assert_eq!(split(&["python3"]), Some((owned(&[]), Mode::Stdin, String::new(), owned(&[""]))));
	for refused in [
		&["python3", "-i", "x.py"][..],
		&["python3", "-v", "x.py"],
		&["python3", "-x", "x.py"],
		&["python3", "-X", "importtime", "x.py"],
		&["python3", "--version"],
		&["python3", "-c"],
	] {
		assert_eq!(split(refused), None, "{refused:?}");
	}
	for name in ["python", "python3", "/usr/bin/python3.12", "/x/python3.13t"] {
		assert!(is_python(name.as_bytes()), "{name}");
	}
	for name in ["python2", "python3-config", "pythonw", "ipython", "python3.x", "pythont"] {
		assert!(!is_python(name.as_bytes()), "{name}");
	}
}

/// The signals of each thread [`record_mask`] read as it started, by name,
/// as a bit per signal number, in the order the threads started.
static THREAD_MASKS: Mutex<Vec<(&'static str, u64)>> = Mutex::new(Vec::new());

/// Records the calling thread's blocked signals (1 to 31) under `name`: the
/// pool's threads call it first ([`super::janitor`], [`super::start_spare`]).
pub(super) fn record_mask(name: &'static str) {
	// SAFETY: plain data, filled by pthread_sigmask.
	let mut mask: libc::sigset_t = unsafe { std::mem::zeroed() };
	// SAFETY: a null new set only reads the thread's mask.
	unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, std::ptr::null(), &raw mut mask) };
	let blocked = (1..=31)
		// SAFETY: `mask` is an initialized set, and each number a valid signal.
		.filter(|&sig| unsafe { libc::sigismember(&raw const mask, sig) } == 1)
		.fold(0_u64, |bits, sig| bits | 1 << sig);
	THREAD_MASKS.lock().push((name, blocked));
}

/// Signals the shell's handlers take, which no helper thread may take.
const SHELLS: [libc::c_int; 7] = [
	libc::SIGINT,
	libc::SIGTERM,
	libc::SIGHUP,
	libc::SIGQUIT,
	libc::SIGWINCH,
	libc::SIGCHLD,
	libc::SIGTSTP,
];

/// Signals a fault raises in the faulting thread, which a helper leaves
/// open (`SIGTRAP` keeps its creator's block).
const FAULTS: [libc::c_int; 5] =
	[libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGFPE, libc::SIGSYS];

/// Of a [`record_mask`] record, the shell's signals it left open and the
/// fault signals it blocked.
fn wrong_signals(blocked: u64) -> (Vec<libc::c_int>, Vec<libc::c_int>) {
	(
		SHELLS
			.into_iter()
			.filter(|&sig| blocked & 1 << sig == 0)
			.collect(),
		FAULTS
			.into_iter()
			.filter(|&sig| blocked & 1 << sig != 0)
			.collect(),
	)
}

/// Set in the process [`in_own_process`] starts.
const OWN_PROCESS: &str = "OMP_SHELL_WARM_OWN_PROCESS";

/// Runs the test `name` again in a process of its own ([`OWN_PROCESS`] set),
/// so the pool and the thread records it reads are its own, whatever ran
/// before it in this process (libtest and Bazel run many tests in one), and
/// fails with its output when that process fails or runs no test by that
/// name. Of its output a passing run passes on only what follows an
/// `UNKNOWN:` mark. True in that process.
fn in_own_process(name: &str) -> bool {
	if std::env::var_os(OWN_PROCESS).is_some() {
		return true;
	}
	let output = Command::new(std::env::current_exe().expect("the test binary"))
		.args(["--exact", name, "--nocapture", "--test-threads=1"])
		.env(OWN_PROCESS, "1")
		.output()
		.expect("run the test in a process of its own");
	let text = format!(
		"{}{}",
		String::from_utf8_lossy(&output.stdout),
		String::from_utf8_lossy(&output.stderr)
	);
	assert!(output.status.success(), "{name} failed in a process of its own:\n{text}");
	assert!(
		text.contains("test result: ok. 1 passed"),
		"{name} ran no test in a process of its own:\n{text}"
	);
	// libtest prints a test's first line after its name, so the mark is
	// looked for in the line.
	for line in text
		.lines()
		.filter_map(|line| line.find("UNKNOWN:").map(|at| &line[at..]))
	{
		println!("{line}");
	}
	false
}

/// Failure mode: the warm pool's threads (`omp-warm-start`, which starts a
/// spare, and `omp-warm-janitor`, which kills idle ones) took the shell's
/// signals: a process-directed SIGINT, SIGWINCH or SIGCHLD went to one of
/// them while the pool had spares, and the main thread acted on what came
/// after the signal before its handler's record. Each blocks every signal
/// but those a fault raises in the thread itself, as the spawner's other
/// helper threads do ([`crate::sys::thread::spawn_helper`]). Runs in a
/// process of its own, so both records are of the threads it started.
#[test]
fn the_warm_pools_threads_block_the_shells_signals() {
	if !in_own_process(
		"sys::spawn::unix::warm::tests::the_warm_pools_threads_block_the_shells_signals",
	) {
		return;
	}
	let Some(python) = python() else {
		println!("UNKNOWN: no python3 a spare supports, so no pool thread started");
		return;
	};
	let _spares = SPARES.lock();
	// A key no other test uses, so this spawn starts a spare of its own.
	let env = env(&[("WARM_TEST", "pool-thread-masks")]);
	let case = Case { args: &["-c", "pass"], ..Case::default() };
	// The cold spawn starts a spare of this key on `omp-warm-start`, which
	// starts the janitor once it adds the spare to the pool; the loop waits
	// for both threads' records.
	run(&spawner(true), &python, Path::new("/"), &env, &case);
	let names = ["omp-warm-start", "omp-warm-janitor"];
	let deadline = Instant::now() + Duration::from_secs(30);
	let masks = loop {
		let masks: Vec<(&str, u64)> = THREAD_MASKS
			.lock()
			.iter()
			.copied()
			.filter(|(name, _)| names.contains(name))
			.collect();
		if names
			.iter()
			.all(|name| masks.iter().any(|(started, _)| started == name))
		{
			break masks;
		}
		assert!(Instant::now() < deadline, "the pool's threads did not both start: {masks:?}");
		thread::sleep(Duration::from_millis(10));
	};
	for (name, blocked) in masks {
		let (open, shut) = wrong_signals(blocked);
		assert!(
			open.is_empty() && shut.is_empty(),
			"{name} takes the shell's signals {open:?} and blocks the fault signals {shut:?} (mask \
			 {blocked:#x})"
		);
	}
}

/// Control of the row above: the record tells a thread
/// [`crate::sys::thread::spawn_helper`] started from one a plain
/// `thread::Builder` started from this test's thread, which takes every
/// signal.
#[test]
fn the_mask_record_tells_a_helper_thread_from_a_plain_one() {
	let helper = crate::sys::thread::spawn_helper(thread::Builder::new(), || {
		record_mask("control-helper");
	})
	.expect("start a helper thread");
	let plain = thread::Builder::new()
		.spawn(|| record_mask("control-plain"))
		.expect("start a plain thread");
	helper.join().expect("the helper thread returns");
	plain.join().expect("the plain thread returns");
	let masks = THREAD_MASKS.lock().clone();
	let of = |name: &str| {
		masks
			.iter()
			.find(|(started, _)| *started == name)
			.map(|&(_, blocked)| wrong_signals(blocked))
	};
	assert_eq!(of("control-helper"), Some((vec![], vec![])), "the helper thread: {masks:?}");
	assert_eq!(of("control-plain"), Some((SHELLS.to_vec(), vec![])), "the plain thread: {masks:?}");
}

/// Failure mode: [`super::Pool::add`] started the janitor with its caller's
/// signals, so a caller that takes the shell's signals gave them to the
/// janitor; today its one caller is `omp-warm-start`, whose block the
/// janitor would inherit. The janitor blocks them whatever thread adds the
/// spare: here this test's thread, which takes every signal. Runs in a
/// process of its own, so no janitor runs before it.
#[test]
fn a_janitor_started_from_a_thread_that_takes_signals_blocks_them() {
	if !in_own_process(
		"sys::spawn::unix::warm::tests::a_janitor_started_from_a_thread_that_takes_signals_blocks_them",
	) {
		return;
	}
	let _spares = SPARES.lock();
	record_mask("janitor-row-caller");
	let (ctl, _theirs) = std::os::unix::net::UnixStream::pair().expect("a socket pair");
	let mut pool = super::POOL.lock();
	assert!(!pool.janitor, "a janitor runs before this row in a process of its own");
	let sleeper = Command::new("sleep")
		.arg("60")
		.spawn()
		.expect("spawn sleep");
	let pid = i32::try_from(sleeper.id()).expect("pid fits in i32");
	let spare = super::Spare {
		key: super::Key {
			path:  "janitor-row".into(),
			file:  super::FileId { dev: 0, ino: 0, size: 0, mtime: (0, 0) },
			argv0: "janitor-row".into(),
			flags: Vec::new(),
			env:   blake3::hash(b"janitor-row"),
			cwd:   None,
		},
		pid,
		ctl,
		ready: false,
		released: false,
		// Expired: the janitor kills and reaps it at once, then ends.
		expires: Instant::now(),
	};
	let evicted = pool.add(spare);
	if !pool.janitor {
		// Dropping the spare kills and reaps the sleep.
		pool.spares.retain(|spare| spare.pid != pid);
		panic!("the janitor did not start");
	}
	drop(pool);
	drop(evicted);
	// The janitor ends once it has killed and reaped the expired spare and
	// the pool is empty.
	let deadline = Instant::now() + Duration::from_secs(30);
	while super::POOL.lock().janitor {
		assert!(Instant::now() < deadline, "the janitor did not end");
		thread::sleep(Duration::from_millis(10));
	}
	// SAFETY: kill takes scalars; signal 0 only checks that the pid names a
	// process.
	let left = unsafe { libc::kill(pid, 0) } == 0;
	assert!(!left, "the janitor left the expired spare's process {pid} unreaped");
	// The janitor reaped it: this wait finds no child (`ECHILD`).
	let mut sleeper = sleeper;
	let _ = sleeper.wait();
	let masks = THREAD_MASKS.lock().clone();
	let of = |name: &str| {
		masks
			.iter()
			.find(|(started, _)| *started == name)
			.map(|&(_, blocked)| wrong_signals(blocked))
	};
	assert_eq!(
		of("janitor-row-caller"),
		Some((SHELLS.to_vec(), vec![])),
		"this test's thread takes the shell's signals, so a janitor that inherits them shows: \
		 {masks:?}"
	);
	assert_eq!(
		of("omp-warm-janitor"),
		Some((vec![], vec![])),
		"the janitor a signal-taking thread started (shell's signals it takes, fault signals it \
		 blocks): {masks:?}"
	);
}
