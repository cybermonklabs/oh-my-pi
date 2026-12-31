#[cfg(unix)]
use std::{
	pin::{Pin, pin},
	task::Poll,
};

#[cfg(unix)]
use tokio::task::JoinHandle;

use super::*;

/// Brace expansion must not turn a large sequence into one literal word or
/// silently shorten a comma product. Goldens agree in Bash 5.2 and 5.3.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn brace_limit_preserves_complete_expansions() {
	let mut failures = Vec::new();
	for (command, expected) in [
		("echo {1..2000000} | wc -w", "2000000"),
		("a=( {1..1048577} ); echo ${#a[@]}", "1048577"),
		("for i in {1..3000000}; do :; done; echo \"i=$i\"", "i=3000000"),
		("a=( {x,{1..1024}}{1..1024} ); echo ${#a[@]}", "1049600"),
		// Refused only where the word runs.
		("if false; then echo {1..5000000}; fi; echo after", "after"),
		("f() { echo {1..5000000}; }; echo defined", "defined"),
	] {
		let (result, output) = run_command_capture(command, None, None, CancelToken::default()).await;
		if result.exit_code != Some(0) || output.trim() != expected {
			failures.push(format!(
				"{command:?}: status={:?}, output={output:?}, expected={expected:?}",
				result.exit_code
			));
		}
	}
	assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// Refusing an expansion must stop the command, not execute its literal or
/// partially expanded arguments. Includes run-time compound-value parsing.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn brace_limit_reports_oversized_expansions() {
	let mut failures = Vec::new();
	for (command, status) in [
		("echo {1..5000000}", 2),
		("f() { echo {1..5000000}; }; f", 2),
		("a=( {x,{1..2048}}{1..2048} ); echo ${#a[@]}", 2),
		// The sequence is counted before its items are built.
		(": {1..4194304}{1,2}", 2),
		("a=( \"${x:-\"{1..2049}\"}${x:-\"{1..2048}\"}\" ); echo ${#a[@]}", 2),
		("declare -a a='({1..5000000})'", 1),
	] {
		let (result, output) = run_command_capture(command, None, None, CancelToken::default()).await;
		if result.exit_code != Some(status)
			|| output.lines().count() != 1
			|| !output.contains("brace expansion:")
			|| !output.contains("over the limit of 4194304")
			|| output.contains("not supported")
		{
			failures.push(format!("{command:?}: status={:?}, output={output:?}", result.exit_code));
		}
	}
	assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[tokio::test(flavor = "multi_thread")]
async fn uutils_diff_reads_process_substitution_fds() {
	let (result, output) =
		run_command_capture("diff <(echo a) <(echo b)", None, None, CancelToken::default()).await;

	assert_eq!(result.exit_code, Some(1));
	assert!(output.contains("< a\n---\n> b\n"), "diff output missing changed lines: {output:?}");
}

/// `cat`, `grep` and `comm` open `/dev/fd/N` through the same descriptor mount
/// as `diff`, on Windows as on Unix.
#[tokio::test(flavor = "multi_thread")]
async fn builtins_read_process_substitution_fds() {
	let _guard = shell_test_lock().lock().await;
	let (result, output) = time::timeout(
		Duration::from_secs(5),
		capture_unlocked(
			"cat <(echo x); grep -c x <(echo x); comm -12 <(printf 'a\\nb\\n') <(printf 'b\\n')",
			None,
			None,
			CancelToken::default(),
		),
	)
	.await
	.expect("process substitution should not hang");

	assert_eq!((result.exit_code, output.as_str()), (Some(0), "x\n1\nb\n"));
}

/// An external inherits the shell's pipes and here-documents whether or not it
/// reads them. The bytes read ahead for it were missing from what the shell
/// read meanwhile: `diff - <(…)` compared a stream with a hole in it, and a
/// loop that starts background commands ended early, both without an error
/// (#23555).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn an_external_that_ignores_its_input_takes_none_of_it() {
	// The foreground external gives the background one's feed time to fill.
	let command = concat!(
		"idle() { /bin/sleep 0.1 </dev/null; \"$@\"; kill $!; }\n",
		"count() { local n=0; while read -r x; do n=$((n + 1)); /bin/sleep 0 </dev/null; done; ",
		"echo \"$1 $n\"; }\n",
		// More than the engine pipe, the OS pipe and the pump hold together.
		"a=$(seq 60000 | { /bin/sleep 30 <&0 & idle cat; } | cksum)\n",
		"[ \"$a\" = \"$(seq 60000 | cksum)\" ] && echo same\n",
		"seq 20 | { /bin/sleep 30 <&0 & idle count pipe; }\n",
		"{ /bin/sleep 30 <&0 & idle count here-string; } <<< \"$(seq 20)\"\n",
		// What was read ahead for the external is still input to the shell.
		"ready() { read -t 0 && read -r x && echo \"ready $x\"; }\n",
		"{ echo a; /bin/sleep 1; } | { /bin/sleep 30 <&0 & idle ready; }\n",
		// `read -t` has no effect on a file, which a long here-string is.
		"long() { read -t 0.001 -r x; echo \"$? ${#x}\"; }\n",
		"{ /bin/sleep 30 <&0 & idle long; } <<< \"$(printf '%0200000d' 0)\"",
	);
	let (result, output) = run_command_capture_within(
		Duration::from_secs(20),
		command,
		None,
		None,
		CancelToken::default(),
	)
	.await
	.expect("the idle externals are killed");

	assert_eq!(
		(result.exit_code, output.as_str()),
		(Some(0), "same\npipe 20\nhere-string 20\nready a\n0 200000\n")
	);
}

/// An external and the shell share one input, as in bash: the shell takes the
/// first line though the pipe was filled for the external before, and the
/// external, which reads once the shell did, finds the rest. So it does when a
/// builtin reads more than that line and gives the rest back, with a document
/// the pump had read to its end and with one it had not.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn an_external_reads_what_the_shell_left_of_a_shared_input() {
	let root = tempfile::tempdir().expect("scratch directory");
	let command = concat!(
		"share() { /bin/sh -c 'until [ -e go ]; do sleep 0.02; done; cat' <&0 & ",
		"/bin/sleep 0.1 </dev/null; \"$@\"; : > go; wait; rm go; }\n",
		"line() { read -r x; echo \"$x\"; }\n",
		"printf 'a\\nb\\nc\\n' | { share line; }\n",
		"{ share line; } <<< $'d\\ne\\nf'\n",
		"{ share head -n 1; } <<< $'g\\nh\\ni'\n",
		"{ share head -n 1; } <<< \"$(seq 60000)\" | cmp - <(seq 60000) && echo same",
	);
	let (result, output) = run_command_capture_within(
		Duration::from_secs(20),
		command,
		Some(root.path()),
		None,
		CancelToken::default(),
	)
	.await
	.expect("the external reads to the end of its input");

	assert_eq!((result.exit_code, output.as_str()), (Some(0), "a\nb\nc\nd\ne\nf\ng\nh\ni\nsame\n"));
}

/// The same with Windows programs, whose pipes work differently: `ping` never
/// reads the input it inherits, `findstr` reads all of it.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn windows_externals_share_input_with_the_shell() {
	let root = std::env::var("SystemRoot")
		.expect("Windows sets it")
		.replace('\\', "/");
	let command = concat!(
		"idle() { \"$sys/ping.exe\" -n 30 127.0.0.1 <&0 >/dev/null & sleep 0.3; \"$@\"; kill $!; }\n",
		"count() { local n=0; while read -r x; do n=$((n + 1)); done; echo \"$1 $n\"; }\n",
		"a=$(seq 60000 | { idle cat; } | cksum)\n",
		"[ \"$a\" = \"$(seq 60000 | cksum)\" ] && echo same\n",
		"seq 2000 | { idle count pipe; }\n",
		"{ idle count here-string; } <<< \"$(seq 2000)\"\n",
		"seq 60000 | cmp - <(\"$sys/ping.exe\" -n 1 127.0.0.1 >/dev/null; seq 60000) && echo \
		 identical\n",
		// The shell takes a line, the external the rest.
		"printf 'a\\nc\\nb\\n' | { read -r x; echo \"$x\"; \"$sys/findstr.exe\" . | tr -d '\\r'; }\n",
	);
	let (result, output) = run_command_capture_within(
		Duration::from_secs(60),
		&format!("sys='{root}/System32'\n{command}"),
		None,
		None,
		CancelToken::default(),
	)
	.await
	.expect("the idle externals are killed");

	assert_eq!(
		(result.exit_code, output.as_str()),
		(Some(0), "same\npipe 2000\nhere-string 2000\nidentical\na\nc\nb\n")
	);
}

/// Every run reads through a cancellable filesystem, and its redirects must
/// still open a FIFO as a blocking open does. A non-blocking open let a
/// reader that reads the descriptor itself (an external `cat`, `$(< f)`)
/// see EOF before a late writer connected; the writer then blocked forever.
///
/// Each writer and reader pair has a FIFO of its own. The shell opens
/// `< f` and `$(< f)` in this process, where the tests run as threads and
/// many fork: a child forked while the first reader holds its end keeps a
/// copy, and a second writer on the same FIFO could meet that copy before
/// `$(< f)` opened, which would then wait for a writer that had come and
/// gone.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn fifo_redirect_waits_for_a_late_writer() {
	let root = tempfile::tempdir().expect("scratch directory");
	for name in ["f", "g"] {
		omp_vfs::BlockingFs::native()
			.make_node(root.path().join(name), omp_vfs::NodeKind::Fifo, 0o600)
			.expect("create FIFO");
	}
	let (result, output) = run_command_capture(
		"/bin/sh -c 'sleep 0.15; echo one > f' & /bin/cat < f; /bin/sh -c 'sleep 0.15; echo two > \
		 g' & x=$(< g); echo \"x=$x\"; wait",
		Some(root.path()),
		None,
		CancelToken::default(),
	)
	.await;

	assert_eq!((result.exit_code, output.as_str()), (Some(0), "one\nx=two\n"));
}

/// A FIFO redirect's open waits for the other end, which is often a
/// background job queued on the same runtime worker: `echo hi > f & cat <
/// f` deadlocked when the open held the worker. On a one-worker runtime,
/// both orders must finish.
#[cfg(unix)]
#[test]
fn fifo_redirects_do_not_hold_the_worker_their_other_end_needs() {
	let root = tempfile::tempdir().expect("scratch directory");
	for name in ["f", "g"] {
		omp_vfs::BlockingFs::native()
			.make_node(root.path().join(name), omp_vfs::NodeKind::Fifo, 0o600)
			.expect("create FIFO");
	}
	let (result, output) = capture_on_runtime(
		"echo one > f & cat < f; cat < g & echo two > g; wait",
		Some(root.path().to_path_buf()),
		512,
	);

	assert_eq!((result.exit_code, output.as_str()), (Some(0), "one\ntwo\n"));
}

/// The session driver, external spawning, output pumps and process extras
/// are cooperative tasks: on a current-thread runtime a delayed writer and a
/// process extra piped into an intrinsic must both finish, with nothing
/// blocking the only thread they share.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn session_runs_pipelines_on_a_current_thread_runtime() {
	let _guard = shell_test_lock().lock().await;
	// A session that blocks the runtime's only thread never finishes, and the
	// runner's bound fails the test.
	let (result, output) = capture_unlocked(
		"{ /bin/sleep 0.05; echo late; } | /bin/cat; echo after; ps --help | head -n 1 | wc -l",
		None,
		None,
		CancelToken::default(),
	)
	.await;

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert!(output.starts_with("late\nafter\n"), "output: {output:?}");
	assert!(output.trim_end().ends_with('1'), "output: {output:?}");
}

/// grep and rg run on the session's runtime, and each asks whether an input
/// is the file its output lands in. On a current-thread runtime that check
/// must not block the only thread: it read the identity of a pipe end (stdin
/// from `printf`, stdout into `cat`) with pi-vfs's blocking `File::metadata`,
/// which panics there, so grep and rg ended with an internal error.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn grep_and_rg_check_their_output_file_on_a_current_thread_runtime() {
	let root = tempfile::tempdir().expect("scratch directory");
	std::fs::create_dir(root.path().join("d")).expect("create d");
	std::fs::write(root.path().join("d/f"), "x\ny\n").expect("write d/f");
	let _guard = shell_test_lock().lock().await;
	let (result, output) = time::timeout(
		Duration::from_secs(10),
		capture_unlocked(
			concat!(
				"printf 'x\\n' | grep x > out; echo \"grep stdin=$?\"; cat out\n",
				"grep x d/f | cat; echo \"grep file=$?\"\n",
				"grep -r x d | cat; echo \"grep dir=$?\"\n",
				"rg x d/f | cat; echo \"rg search=$?\"\n",
				"rg --files d | cat; echo \"rg files=$?\"\n",
			),
			Some(root.path()),
			None,
			CancelToken::default(),
		),
	)
	.await
	.expect("grep and rg must not block the runtime's only thread");

	assert_eq!(
		(result.exit_code, output.as_str()),
		(
			Some(0),
			"grep stdin=0\nx\nx\ngrep file=0\nd/f:x\ngrep dir=0\nx\nrg search=0\nd/f\nrg files=0\n"
		)
	);
}

/// Runs `script` in a fresh directory holding `d/f` (`x`, `y`) on the
/// calling (current-thread) runtime and returns its status and output.
#[cfg(unix)]
async fn run_in_tree(script: &str) -> (Option<i32>, String) {
	let root = tempfile::tempdir().expect("scratch directory");
	std::fs::create_dir(root.path().join("d")).expect("create d");
	std::fs::write(root.path().join("d/f"), "x\ny\n").expect("write d/f");
	let _guard = shell_test_lock().lock().await;
	let (result, output) = time::timeout(
		Duration::from_secs(10),
		capture_unlocked(script, Some(root.path()), None, CancelToken::default()),
	)
	.await
	.expect("the session must not block the runtime's only thread");
	(result.exit_code, output)
}

/// rg's `--line-buffered` and `--no-line-buffered` wrote through a raw
/// writer over stdout, which on an engine pipe is a provider file: its
/// blocking write panicked on a current-thread runtime, and rg printed
/// `rg: internal error` instead of its matches.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn rg_line_buffering_modes_reach_a_pipe_on_a_current_thread_runtime() {
	let ran = run_in_tree(concat!(
		"rg --line-buffered x d/f | cat\n",
		"rg --no-line-buffered x d/f | cat\n",
		"printf 'x\\n' | rg --line-buffered x | cat\n",
		"rg --line-buffered --files d | cat\n",
	))
	.await;
	assert_eq!(ran, (Some(0), "x\nx\nx\nd/f\n".to_string()));
}

/// Compares a command's complete output and status with a pipe and `$(…)`.
/// `redirect` sends only the expected stream into those transports:
/// `2>/dev/null` for stdout, `2>&1 >/dev/null` for stderr.
/// The merged reference also detects text sent to the wrong descriptor.
#[cfg(unix)]
async fn assert_output_reaches_a_pipe(command: &str, status: i32, redirect: &str) -> String {
	let (direct_status, direct) = run_in_tree(&format!("{command} 2>&1")).await;
	assert_eq!(direct_status, Some(status), "`{command}` on its own: {direct:?}");
	assert!(!direct.is_empty(), "`{command}` printed nothing on its own");
	let piped =
		run_in_tree(&format!("{command} {redirect} | cat; echo \"${{PIPESTATUS[0]}}\"")).await;
	assert_eq!(piped, (Some(0), format!("{direct}{status}\n")), "`{command}` through a pipe");
	let substituted =
		run_in_tree(&format!("v=$({command} {redirect}); s=$?; printf '%s\\n%s\\n' \"$v\" \"$s\""))
			.await;
	assert_eq!(
		substituted,
		(Some(0), format!("{}\n{status}\n", direct.trim_end_matches('\n'))),
		"`{command}` inside $(…)"
	);
	direct
}

/// A utility's `--help`, `--version` and usage error were written before its
/// body ran, with a blocking write on the runtime thread: into an engine pipe
/// or `$(…)` that panicked on a current-thread runtime, so nothing was
/// printed and the command failed. Each must keep its text and its status:
/// `--help` and `--version` 0, a usage error 2 (grep's).
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn early_output_of_a_utility_reaches_a_pipe_on_a_current_thread_runtime() {
	for (command, status, redirect) in [
		("grep --help", 0, "2>/dev/null"),
		("grep -V", 0, "2>/dev/null"),
		("cat --version", 0, "2>/dev/null"),
		("grep --no-such-flag", 2, "2>&1 >/dev/null"),
		("rg --help", 0, "2>/dev/null"),
	] {
		assert_output_reaches_a_pipe(command, status, redirect).await;
	}
}

/// find's own `-help` and `-version` wrote to the raw stdout from its async
/// body: into an engine pipe that panicked on a current-thread runtime
/// (`find: internal error`).
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn find_help_and_version_reach_a_pipe_on_a_current_thread_runtime() {
	assert_output_reaches_a_pipe("find -version", 0, "2>/dev/null").await;
	assert_output_reaches_a_pipe("find -help", 0, "2>/dev/null").await;
}

/// `-t` resolved a terminal name with a blocking filesystem query. For a
/// descriptor path whose descriptor is an engine pipe the query goes to a
/// provider, which panicked on a current-thread runtime: no output, status 1,
/// where a multi-thread runtime reports the unknown terminal.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn a_terminal_named_by_a_descriptor_path_resolves_on_a_current_thread_runtime() {
	let (status, output) = run_in_tree(concat!(
		"echo | ps -t omp-descriptor://0 2>&1 | cat\n",
		"echo | pgrep -t omp-descriptor://0 sleep 2>&1 | cat\n",
	))
	.await;
	assert_eq!(status, Some(0), "{output}");
	assert!(output.contains("ps: unknown terminal 'omp-descriptor://0'"), "{output}");
	assert_eq!(
		output
			.matches("unknown terminal 'omp-descriptor://0'")
			.count(),
		2,
		"{output}"
	);
}

/// Terminal resolution must finish before a later help option can return.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn ps_terminal_error_precedes_later_help_on_a_current_thread_runtime() {
	for selector in ["-t omp-descriptor://0", "--tty=omp-descriptor://0"] {
		let command = format!("{{ echo | PATH= ps {selector} --help; }}");
		let output = assert_output_reaches_a_pipe(&command, 2, "2>&1 >/dev/null").await;
		assert!(output.contains("ps: unknown terminal 'omp-descriptor://0'"), "{output}");
	}
}

/// A later version option must not discard an earlier terminal error.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn ps_terminal_error_precedes_later_version_on_a_current_thread_runtime() {
	for selector in ["--tty omp-descriptor://0", "-etomp-descriptor://0"] {
		let command = format!("{{ echo | PATH= ps {selector} --version; }}");
		let output = assert_output_reaches_a_pipe(&command, 2, "2>&1 >/dev/null").await;
		assert!(output.contains("ps: unknown terminal 'omp-descriptor://0'"), "{output}");
	}
}

/// Numeric, format and unsupported-option errors must not replace an earlier
/// terminal error. Empty PATH keeps unsupported options in the builtin.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn ps_terminal_error_precedes_later_syntax_errors_on_a_current_thread_runtime() {
	for arguments in [
		"t omp-descriptor://0 --pid invalid",
		"-t omp-descriptor://0 --format definitely_not_a_field",
		"--tty=omp-descriptor://0 --forest",
	] {
		let command = format!("{{ echo | PATH= ps {arguments}; }}");
		let output = assert_output_reaches_a_pipe(&command, 2, "2>&1 >/dev/null").await;
		assert!(output.contains("ps: unknown terminal 'omp-descriptor://0'"), "{output}");
	}
}

/// A background external command's FIFO redirect is opened by its child,
/// as in bash: the parent shell spawned it and then waited for the FIFO's
/// other end, which was the next command, so `/bin/cat < f & echo one > f`
/// never returned. Job control must still see the command's real pid:
/// `$!` is the pid the command itself reports, and `wait`, `jobs`, `kill
/// %N` and `kill $!` reach a command still waiting for its FIFO.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn background_external_command_opens_its_fifo_redirect_itself() {
	let root = tempfile::tempdir().expect("scratch directory");
	omp_vfs::BlockingFs::native()
		.make_node(root.path().join("f"), omp_vfs::NodeKind::Fifo, 0o600)
		.expect("create FIFO");
	let (result, output) = run_command_capture(
		concat!(
			// First, so the job is `%1`.
			"/bin/sleep 30 < f & jobs; kill %1; wait $!; echo \"kill-job=$?\"\n",
			"/bin/sleep 30 < f & kill $!; wait $!; echo \"kill-pid=$?\"\n",
			"/bin/cat < f & pid=$!; echo one > f; wait $pid; echo \"wait=$?\"\n",
			"/bin/sh -c 'echo $$' > f & bg=$!; read -r self < f; wait $bg\n",
			"[ \"$self\" = \"$bg\" ] && echo same-pid",
		),
		Some(root.path()),
		None,
		CancelToken::default(),
	)
	.await;

	assert_eq!(result.exit_code, Some(0), "{output}");
	assert!(output.contains("Running"), "`jobs` lists the waiting command: {output}");
	assert!(output.ends_with("kill-job=143\nkill-pid=143\none\nwait=0\nsame-pid\n"), "{output}");
}

/// `kill %1` aborts a background job without polling it again, so a FIFO
/// open it was waiting in is dropped, not cancelled. Its helper thread then
/// stayed in `open` and took the next writer's connection, whose data was
/// lost. A dropped open must leave no reader behind.
///
/// The release opens a real read end of the FIFO in this process for a
/// moment, and a child another test forks then keeps a copy, which the
/// check would read as a reader the drop left. So the body runs in a test
/// process of its own, where no other test runs.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn killed_job_leaves_no_reader_on_its_fifo() {
	use std::os::unix::fs::OpenOptionsExt;
	const NAME: &str = "shell::tests::session::killed_job_leaves_no_reader_on_its_fifo";
	const ALONE: &str = "PI_SHELL_TEST_ALONE";
	if std::env::var_os(ALONE).is_none_or(|name| name != NAME) {
		let mut command =
			tokio::process::Command::new(std::env::current_exe().expect("current test executable"));
		command
			.args(["--exact", NAME, "--nocapture", "--test-threads=1"])
			.env(ALONE, NAME)
			.kill_on_drop(true);
		crate::testkit::child::tokio_dies_with_this_process(&mut command);
		let output = command.output().await.expect("the run of its own");
		let (out, err) =
			(String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
		assert!(output.status.success(), "the run of its own failed:\n{out}\n{err}");
		assert!(out.contains("1 passed"), "the run of its own ran no test:\n{out}\n{err}");
		return;
	}
	let root = tempfile::tempdir().expect("scratch directory");
	let fifo = root.path().join("f");
	omp_vfs::BlockingFs::native()
		.make_node(&fifo, omp_vfs::NodeKind::Fifo, 0o600)
		.expect("create FIFO");
	let (result, output) = run_command_capture(
		"cat < f & sleep 0.2; kill %1; wait; echo done",
		Some(root.path()),
		None,
		CancelToken::default(),
	)
	.await;
	assert_eq!((result.exit_code, output.as_str()), (Some(0), "done\n"));

	// The drop of the open closed its helper's end before it returned: a
	// writer that does not wait finds no reader.
	let writer = std::fs::OpenOptions::new()
		.write(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(&fifo);
	assert_eq!(
		writer.err().and_then(|err| err.raw_os_error()),
		Some(libc::ENXIO),
		"a reader was left on the FIFO"
	);
}

/// The release of a killed job's FIFO open must be done when `kill`
/// returns: a release that came later woke the next command's open of the
/// same FIFO too, so that reader read EOF, its writer's data was lost, and
/// the writer then blocked with no reader.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn killed_job_releases_its_fifo_before_the_next_command() {
	let root = tempfile::tempdir().expect("scratch directory");
	omp_vfs::BlockingFs::native()
		.make_node(root.path().join("f"), omp_vfs::NodeKind::Fifo, 0o600)
		.expect("create FIFO");
	let (result, output) = run_command_capture(
		concat!(
			"for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do\n",
			"  cat < f & sleep 0.05; kill %%\n",
			"  /bin/cat < f > got & sleep 0.1; echo \"hi$i\" > f; wait\n",
			"  read -r x < got; [ \"$x\" = \"hi$i\" ] || echo \"lost $i\"\n",
			"done; echo done",
		),
		Some(root.path()),
		None,
		CancelToken::default(),
	)
	.await;

	assert_eq!((result.exit_code, output.as_str()), (Some(0), "done\n"));
}

/// A background external command's descriptor path (`/dev/stdout`) reaches
/// the shell's own output pipe and looked like a FIFO, so it was left to
/// the child, which then wrote to its `/dev/null` placeholder. And the
/// `/bin/sh` that makes deferred redirects stored the FIFO path in `f1`,
/// replacing an exported `f1` in the command's environment.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn deferred_redirects_keep_descriptor_paths_and_the_environment() {
	let root = tempfile::tempdir().expect("scratch directory");
	omp_vfs::BlockingFs::native()
		.make_node(root.path().join("f"), omp_vfs::NodeKind::Fifo, 0o600)
		.expect("create FIFO");
	let (result, output) = run_command_capture(
		concat!(
			"/bin/echo out > /dev/stdout & wait\n",
			"export f1=orig; /usr/bin/env > f & grep '^f1=' < f; wait",
		),
		Some(root.path()),
		None,
		CancelToken::default(),
	)
	.await;

	assert_eq!((result.exit_code, output.as_str()), (Some(0), "out\nf1=orig\n"));
}

/// A later redirection of a descriptor that a deferred FIFO redirection
/// sets (`>f >/dev/null`), or a duplication, move or close of it, made
/// every deferred redirection in the parent after all: the parent opened
/// the FIFO and waited for its reader, the next command, so the shell
/// never returned. The child now makes them all, in the order written.
///
/// Each reader of the FIFO is `/bin/cat f`, a process of its own. The
/// builtin `cat <f` would open the FIFO in this process, where the tests run
/// as threads and many fork: a child forked while one reader holds the read
/// end keeps a copy, the next writer's open can meet that copy before the
/// next reader opens, and that reader then waits for a writer that has come
/// and gone. `redirections.rs` reads its FIFO with `/bin/cat` for the same
/// reason.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn later_redirects_of_a_deferred_descriptor_stay_in_the_child() {
	let root = tempfile::tempdir().expect("scratch directory");
	omp_vfs::BlockingFs::native()
		.make_node(root.path().join("f"), omp_vfs::NodeKind::Fifo, 0o600)
		.expect("create FIFO");
	let (result, output) = run_command_capture(
		concat!(
			"/bin/echo replaced >f >/dev/null & /bin/cat f; wait; echo \"replace=$?\"\n",
			"/bin/echo closed 3>f >&3 3>&- & /bin/cat f; wait\n",
			"/bin/echo moved 3>f 1>&3- & /bin/cat f; wait\n",
			"/bin/echo both >f &>/dev/null & /bin/cat f; wait; echo \"both=$?\"\n",
			"/bin/echo descriptor >f >/dev/stdout & /bin/cat f; wait",
		),
		Some(root.path()),
		None,
		CancelToken::default(),
	)
	.await;

	assert_eq!(
		(result.exit_code, output.as_str()),
		(Some(0), "replace=0\nclosed\nmoved\nboth=0\ndescriptor\n")
	);
}

/// A deferred duplication reads the descriptor this process holds, so the
/// null device that stands in for a deferred descriptor must not take its
/// place: `>f 1>&3 3>/dev/null` sent the output to the null device, the
/// move `>f 1>&4-` lost it, and so did the swap idiom. Each reader of the
/// FIFO is `/bin/cat f`, a process of its own, for the reason
/// `later_redirects_of_a_deferred_descriptor_stay_in_the_child` gives.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn deferred_duplications_read_the_descriptors_the_parent_holds() {
	let root = tempfile::tempdir().expect("scratch directory");
	omp_vfs::BlockingFs::native()
		.make_node(root.path().join("f"), omp_vfs::NodeKind::Fifo, 0o600)
		.expect("create FIFO");
	let (result, output) = run_command_capture(
		concat!(
			"{ /bin/echo dup3 >f 1>&3 3>/dev/null & /bin/cat f; wait; } 3>out3; cat out3\n",
			"{ /bin/echo moved4 >f 1>&4- & /bin/cat f; wait; } 4>out4; cat out4\n",
			"/bin/echo sw 2>f 3>&1 1>&2 2>&3 3>&- & /bin/cat f; wait",
		),
		Some(root.path()),
		None,
		CancelToken::default(),
	)
	.await;

	assert_eq!((result.exit_code, output.as_str()), (Some(0), "dup3\nmoved4\nsw\n"));
}

/// On macOS `poll` and kqueue report a FIFO's data but never its EOF, so
/// a builtin waiting for more input hung once the writer closed: `mapfile`
/// and `read` until cancelled, and `read -t` timed out instead of reading
/// EOF. Each writer here closes while its reader waits.
///
/// The writers are the test's own ([`HeldFifoWriter`]), each opened before
/// the shell opens its FIFO to read, so that open (the shell's blocking open
/// on its helper thread) finds a writer and never waits for one: under
/// gVisor before google/gvisor@d6786915 a reader waiting in `open(2)` can miss
/// a writer that opens and closes meanwhile, and wait for ever. A writer
/// closes 0.2 s after its reader has taken its bytes, as the shell's
/// `{ echo a; sleep 0.2; } > f &` did.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn builtins_waiting_on_a_fifo_see_its_writer_close() {
	let (status, output) = run_with_held_fifo_writers(concat!(
		"mapfile -t lines < f1; echo \"mapfile=${#lines[@]}\"\n",
		"while read -r l; do echo \"read=$l\"; done < f2\n",
		"read -t 5 -r x < f3; echo \"read-t=$? $x\"",
	))
	.await;
	assert_eq!((status, output.as_str()), (Some(0), "mapfile=1\nread=b\nread-t=1 c\n"));
}

/// A command that ends before it reads every FIFO still ends the test, with
/// its status and output: the writers it never read from close when it ends,
/// instead of the test waiting for a read that never comes.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_command_that_ends_before_reading_every_fifo_still_ends_the_test() {
	let (status, output) = run_with_held_fifo_writers(concat!(
		"mapfile -t lines < f1; echo \"mapfile=${#lines[@]}\"; exit 3\n",
		"while read -r l; do echo \"read=$l\"; done < f2\n",
		"read -t 5 -r x < f3; echo \"read-t=$? $x\"",
	))
	.await;
	assert_eq!((status, output.as_str()), (Some(3), "mapfile=1\n"));
}

/// Runs `command` in a directory with the FIFOs `f1` (holding `a\n`), `f2`
/// (`b\n`) and `f3` (`c`), whose writers the test holds
/// ([`HeldFifoWriter`]), and returns its status and output once every
/// writer is closed. A writer the command never read from closes when the
/// command ends, so a command that ends early leaves the caller its result
/// to assert at once.
#[cfg(unix)]
async fn run_with_held_fifo_writers(command: &'static str) -> (Option<i32>, String) {
	let root = tempfile::tempdir().expect("scratch directory");
	let ended = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
	let closers: Vec<_> = [("f1", "a\n"), ("f2", "b\n"), ("f3", "c")]
		.into_iter()
		.map(|(name, bytes)| {
			let writer = HeldFifoWriter::open(&root.path().join(name), bytes.as_bytes());
			let ended = std::sync::Arc::clone(&ended);
			std::thread::spawn(move || writer.close_once_read(&ended))
		})
		.collect();
	let (result, output) =
		run_command_capture(command, Some(root.path()), None, CancelToken::default()).await;
	ended.store(true, std::sync::atomic::Ordering::Release);
	for closer in closers {
		closer.join().expect("closer thread");
	}
	(result.exit_code, output)
}

/// A FIFO with a writer end the test holds: a reader of the test's own
/// opens it first (`O_NONBLOCK` never waits for a writer), then the writer
/// (`O_NONBLOCK`, which a reader lets succeed), so no open of the test's
/// waits for the other end. The test's reader only counts the bytes still
/// queued (`FIONREAD`); it never reads them.
#[cfg(unix)]
struct HeldFifoWriter {
	reader: std::fs::File,
	writer: std::fs::File,
}

#[cfg(unix)]
impl HeldFifoWriter {
	/// Makes the FIFO `path`, opens both ends, and writes `bytes`.
	fn open(path: &std::path::Path, bytes: &[u8]) -> Self {
		use std::{io::Write as _, os::unix::fs::OpenOptionsExt as _};
		omp_vfs::BlockingFs::native()
			.make_node(path, omp_vfs::NodeKind::Fifo, 0o600)
			.expect("create FIFO");
		let open = |read: bool| {
			std::fs::OpenOptions::new()
				.read(read)
				.write(!read)
				.custom_flags(libc::O_NONBLOCK)
				.open(path)
				.expect("open the test's end of the FIFO")
		};
		let reader = open(true);
		let mut writer = open(false);
		writer.write_all(bytes).expect("write the FIFO");
		Self { reader, writer }
	}

	/// Closes the writer 0.2 s after the shell's reader has taken every byte,
	/// so it closes while that reader waits for more; or at once when `ended`
	/// is set (the command ended before it took them), so no wait outlives
	/// the command.
	fn close_once_read(self, ended: &std::sync::atomic::AtomicBool) {
		use std::os::fd::AsRawFd as _;
		loop {
			if ended.load(std::sync::atomic::Ordering::Acquire) {
				return;
			}
			let mut queued: libc::c_int = 0;
			// SAFETY: FIONREAD writes one c_int through the pointer.
			let rc = unsafe { libc::ioctl(self.reader.as_raw_fd(), libc::FIONREAD, &raw mut queued) };
			assert_eq!(rc, 0, "FIONREAD: {}", std::io::Error::last_os_error());
			if queued == 0 {
				break;
			}
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
		std::thread::sleep(std::time::Duration::from_millis(200));
		drop(self.writer);
	}
}

/// Owned-shell pipeline stages already hold a blocking worker. Two `read`
/// stages fill a two-thread pool; offloading each read again would queue it
/// behind the workers its own stages hold, forever.
#[cfg(unix)]
#[test]
fn pipeline_reads_do_not_nest_on_a_full_blocking_pool() {
	let (result, output) =
		capture_on_runtime("printf 'a\\n' | read -r x | read -r y; printf 'done\\n'", None, 2);

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "done\n");
}

#[cfg(unix)]
#[test]
fn async_utilities_wait_for_a_slow_producer_without_blocking_the_worker() {
	let (result, output) =
		capture_on_runtime("{ sleep 0.3; echo hit; } | grep hit | rg hit", None, 512);

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "hit\n");
}

#[cfg(unix)]
#[test]
fn async_utilities_pipe_more_than_a_pipe_buffer() {
	let dir = tempfile::tempdir().expect("temp dir");
	for i in 0..3000 {
		std::fs::write(dir.path().join(format!("{}{i:05}", "f".repeat(40))), b"")
			.expect("create file");
	}

	let (result, output) =
		capture_on_runtime("find . -type f | grep -c f", Some(dir.path().to_path_buf()), 512);
	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "3000\n");
	let (result, output) =
		capture_on_runtime("fd -t f . | rg -c f", Some(dir.path().to_path_buf()), 512);
	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "3000\n");
}

#[cfg(unix)]
#[test]
fn async_utility_waiting_on_stdin_is_cancelled_by_timeout() {
	// The pipeline ends with its producer (1 s); `grep` must be cancelled at
	// 0.3 s while the producer still needs the worker.
	let (result, output) =
		capture_on_runtime("{ sleep 1; echo x; } | timeout 0.3 grep x", None, 512);

	assert_eq!((result.exit_code, output.as_str()), (Some(124), ""));
}

/// `read -t` ends at its deadline even on input that is always ready and
/// never holds the delimiter (`/dev/zero`), where no read ever waits.
/// bash's `read` skips NUL bytes, so nothing is assigned.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn read_timeout_ends_on_input_that_never_blocks() {
	// The clock starts once this run holds the shell test lock.
	let _guard = shell_test_lock().lock().await;
	let start = std::time::Instant::now();
	let (result, output) = time::timeout(
		Duration::from_secs(10),
		capture_unlocked(
			"read -t 0.3 x < /dev/zero; echo \"st=$? len=${#x}\"",
			None,
			None,
			CancelToken::default(),
		),
	)
	.await
	.expect("read -t must end at its deadline");
	assert_eq!((result.exit_code, output.as_str()), (Some(0), "st=142 len=0\n"));
	assert!(start.elapsed() < Duration::from_secs(2), "returned after {:?}", start.elapsed());
}

/// The parts of one `read -t` share one deadline. `read -N 2` of `é`, the
/// second byte 1 s late, takes two parts: the first ends with the two
/// bytes, one character, and the second waits for one more. The deadline
/// at 2 s ends it before the `X` at 2.5 s; a second part with a deadline of
/// its own, from 1 s, would take the `X`. `-n` and `-N` on `/dev/zero`,
/// and endless `\` continued lines from `yes`, end on their deadline too.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn read_timeout_spans_the_parts_of_one_read() {
	// The clock starts once this run holds the shell test lock.
	let _guard = shell_test_lock().lock().await;
	let start = std::time::Instant::now();
	let (result, output) = time::timeout(
		Duration::from_secs(20),
		capture_unlocked(
			concat!(
				"export LC_ALL=C.UTF-8\n",
				"{ printf '\\303'; sleep 1; printf '\\251'; sleep 1.5; printf X; } | ",
				"{ read -N 2 -t 2 x; echo \"parts=$? x=$x\"; }\n",
				"read -n 1 -t 0.3 x < /dev/zero; echo \"n=$?\"\n",
				"read -N 1 -t 0.3 x < /dev/zero; echo \"N=$?\"\n",
				"yes '\\' | { read -t 0.3 x; echo \"lines=$?\"; }",
			),
			None,
			None,
			CancelToken::default(),
		),
	)
	.await
	.expect("read -t must end at its deadline");
	assert_eq!(
		(result.exit_code, output.as_str()),
		(Some(0), "parts=142 x=é\nn=142\nN=142\nlines=142\n")
	);
	assert!(start.elapsed() < Duration::from_secs(10), "returned after {:?}", start.elapsed());
}

/// A cancel stops a `read` of endless input. Returning before the 2 s
/// cancel grace shows the engine ended the read; after the grace the run
/// is dropped while its read goes on.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancel_stops_an_endless_read() {
	// The clock starts once this run holds the shell test lock.
	let _guard = shell_test_lock().lock().await;
	let start = std::time::Instant::now();
	let (result, output) = time::timeout(
		Duration::from_secs(10),
		capture_unlocked("read x < /dev/zero", None, None, CancelToken::new(Some(300))),
	)
	.await
	.expect("the cancelled run must return");
	assert!(result.timed_out, "{result:?} output {output:?}");
	assert!(start.elapsed() < Duration::from_millis(1500), "returned after {:?}", start.elapsed());
}

/// A cancel stops a `read` of input that keeps nothing and never waits:
/// endless `\` continued lines from `yes`, and `read -n 1` on `/dev/zero`.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancel_stops_a_read_of_input_that_keeps_nothing() {
	for script in ["yes '\\' | read x", "read -n 1 x < /dev/zero"] {
		// The clock starts once this run holds the shell test lock.
		let _guard = shell_test_lock().lock().await;
		let start = std::time::Instant::now();
		let (result, output) = time::timeout(
			Duration::from_secs(10),
			capture_unlocked(script, None, None, CancelToken::new(Some(300))),
		)
		.await
		.expect("the cancelled run must return");
		assert!(result.timed_out, "{script}: {result:?} output {output:?}");
		let took = start.elapsed();
		assert!(took < Duration::from_millis(1500), "{script}: returned after {took:?}");
	}
}

/// A cancel stops `select` of empty replies that never wait (a file of 16 Mi
/// newlines): each shows the menu and asks again, and the loop gives the
/// turn back every 16 of them, so the cancel reaches it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancel_stops_select_of_endless_empty_replies() {
	let replies = tempfile::NamedTempFile::new().expect("temp file");
	std::fs::write(replies.path(), vec![b'\n'; 16 << 20]).expect("write the replies");
	let script = format!(
		"select x in a b; do :; done < '{}' 2>/dev/null; echo after",
		replies.path().display()
	);
	// The clock starts once this run holds the shell test lock.
	let _guard = shell_test_lock().lock().await;
	let start = std::time::Instant::now();
	let (result, output) = time::timeout(
		Duration::from_secs(120),
		capture_unlocked(&script, None, None, CancelToken::new(Some(300))),
	)
	.await
	.expect("the cancelled run must return");
	assert!(result.timed_out, "{result:?} output {output:?}");
	assert!(!output.contains("after"), "the script ran on: {output:?}");
	let took = start.elapsed();
	assert!(took < Duration::from_millis(1500), "returned after {took:?}");
}

/// `read` does not keep what it takes from an endless NUL source: bash
/// skips NUL bytes and the delimiter never comes. This process's sessions
/// keep at most `KEPT_LIMIT` bytes in one read, so a `read` that kept the
/// NULs would end with the input-limit error long before it took `TAKEN`;
/// this one must still be reading then, and end only by the cancel. The
/// limit and `rchar` are the process's, so the test runs in a process of
/// its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn endless_nul_input_is_not_kept() {
	const MARKER: &str = "PI_SHELL_TEST_ENDLESS_NUL_INPUT";
	// Far below `TAKEN`: a read that kept its input ends before the cancel.
	const KEPT_LIMIT: usize = 4 << 10;
	// Many times `KEPT_LIMIT`, over many turns of the engine's read loop, so
	// what the read keeps also carries across the turns it gives back.
	const TAKEN: u64 = 256 << 10;
	if std::env::var_os(MARKER).is_none() {
		// The child reads at full speed: no timed test of this process runs
		// beside it.
		let _guard = shell_test_lock().lock().await;
		run_isolated_kill_test("shell::tests::session::endless_nul_input_is_not_kept", MARKER, false)
			.await;
		return;
	}
	crate::session::TEST_INPUT_LIMIT.store(KEPT_LIMIT, Ordering::Relaxed);
	// Each reading of `/proc/self/io` adds to `rchar` too: left in, the
	// readings alone would add up to `TAKEN` while a read that never ran
	// waited.
	let mut own = 0;
	let mut taken = move || {
		let io = std::fs::read_to_string("/proc/self/io").expect("procfs");
		own += io.len() as u64;
		io.lines()
			.find_map(|line| line.strip_prefix("rchar:"))
			.and_then(|value| value.trim().parse::<u64>().ok())
			.expect("procfs rchar")
			.saturating_sub(own)
	};
	let start = taken();
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	// `capture_unlocked` runs under the shell test lock.
	let _guard = shell_test_lock().lock().await;
	let mut run = pin!(capture_unlocked("read x < /dev/zero", None, None, cancel));
	tokio::select! {
		(result, output) = &mut run => {
			panic!("the read ended before it took {TAKEN} bytes: {result:?} output {output:?}")
		},
		() = async {
			while taken().saturating_sub(start) < TAKEN {
				time::sleep(Duration::from_millis(10)).await;
			}
		} => {},
	}
	abort.abort(AbortReason::Signal);
	let (result, output) = run.await;
	assert!(result.cancelled, "{result:?} output {output:?}");
}

/// Keeping a NUL run as one does not change what `read` assigns from input
/// that mixes NUL bytes with text. A `\` takes the NUL after it, as in
/// bash, so the line does not continue.
#[cfg(unix)]
#[test]
fn read_drops_nul_bytes_between_text() {
	let (result, output) =
		capture_on_single_worker("read -r x < <(printf 'a\\0\\0\\0b\\n'); printf '[%s]\\n' \"$x\"");

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "[ab]\n");

	let (result, output) =
		capture_on_single_worker("read x < <(printf 'a\\\\\\0\\nb\\n'); printf '[%s]\\n' \"$x\"");

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "[a]\n");
}

/// A builtin keeps writing to the output pipe while nothing drains it (the
/// output channel is bounded and never read), so the pipe fills. The run
/// must still end at its timeout: a write that waits in the kernel for room
/// would hold the runtime's only worker, and then neither the timeout nor
/// the end of the run could come. The bound runs on this thread.
#[cfg(unix)]
#[test]
fn a_builtin_writing_to_a_full_output_pipe_still_times_out() {
	const BOUND: Duration = Duration::from_secs(10);
	let _guard = shell_test_lock().blocking_lock();
	let (chunks, undrained) = flume::bounded::<String>(1);
	let (tx, rx) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.expect("single-worker runtime");
		let options = ShellExecuteOptions {
			command: "while :; do echo 0123456789abcdefghi; done".to_string(),
			timeout_ms: Some(1000),
			..Default::default()
		};
		let _ = tx.send(runtime.block_on(execute_shell(
			options,
			Some(chunks),
			CancelToken::new(Some(1000)),
		)));
	});
	let result = rx
		.recv_timeout(BOUND)
		.unwrap_or_else(|_| panic!("DEADLINE fired: the run did not return within {BOUND:?}"))
		.expect("execute_shell");
	drop(undrained);
	assert!(result.timed_out, "{result:?}");
}

/// The writer-thread route, Darwin's only one, forced on Linux in this
/// test's child process: the same one-worker output-pipe run must reach
/// its timeout.
#[cfg(target_os = "linux")]
#[test]
fn a_builtin_writing_to_a_full_output_pipe_through_the_writer_thread_still_times_out() {
	crate::sys::in_blocking_writer_process(
		concat!(
			module_path!(),
			"::a_builtin_writing_to_a_full_output_pipe_through_the_writer_thread_still_times_out"
		),
		a_builtin_writing_to_a_full_output_pipe_still_times_out,
	);
}

/// Whether `pid` is a zombie: it exited and its parent has not reaped it.
#[cfg(target_os = "linux")]
fn is_zombie(pid: u32) -> bool {
	std::fs::read_to_string(format!("/proc/{pid}/stat"))
		.ok()
		.and_then(|stat| Some(stat.rsplit_once(')')?.1.trim_start().starts_with('Z')))
		.unwrap_or(false)
}

/// The shape that froze agents' shells, made deterministic: one builtin
/// write leaves the capture pipe's room off a `PIPE_BUF` multiple, and a
/// write larger than the pipe follows (`printf x; printf '%0300000d\n' 0`).
/// Under gVisor a pipe polls writable with one byte free, and a blocking
/// write of up to `PIPE_BUF` then waited in the kernel on the runtime's only
/// worker, where the capture's reader and every timer run. On a one-worker
/// runtime the run must deliver all its bytes, and a timer started beside
/// it must fire. That the timer fires is the claim, not its length: a write
/// that waits in the kernel there holds the capture's reader too, so the run
/// never returns and the bound fails the test, whatever the timer's length.
/// A 2 s timer started once the run has returned must fire too: nothing the
/// run leaves behind may hold the worker in the 2 s after it, however long
/// the run took.
#[cfg(unix)]
#[test]
fn a_run_that_overfills_its_capture_lets_a_timer_beside_it_fire() {
	const BOUND: Duration = Duration::from_secs(15);
	let _guard = shell_test_lock().blocking_lock();
	let (tx, rx) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.expect("single-worker runtime");
		let _ = tx.send(runtime.block_on(async {
			let timer = tokio::spawn(tokio::time::sleep(Duration::from_millis(1)));
			let run = capture_unlocked(
				"printf x; printf '%0300000d\\n' 0",
				None,
				None,
				CancelToken::default(),
			)
			.await;
			timer.await.expect("the timer task");
			tokio::spawn(tokio::time::sleep(Duration::from_secs(2)))
				.await
				.expect("the timer after the run");
			run
		}));
	});
	let (result, output) = rx.recv_timeout(BOUND).unwrap_or_else(|_| {
		panic!("DEADLINE fired: the run or a timer did not settle within {BOUND:?}")
	});
	assert_eq!(result.exit_code, Some(0), "{result:?}");
	assert_eq!(output.len(), 300_002, "every byte of the run reached the capture");
}

/// The pid `pidfile` names once the external that wrote it is gone from
/// procfs: reaped, since an exited child nobody reaped stays there as a
/// zombie (the control of the test below shows it). `Err` names what was
/// not seen within `limit`.
#[cfg(target_os = "linux")]
fn reaped_external(pidfile: &std::path::Path, limit: Duration) -> Result<u32, String> {
	let deadline = std::time::Instant::now() + limit;
	let pid = loop {
		// `echo $$ >` writes the whole line at once; until then it is empty.
		if let Some(pid) = std::fs::read_to_string(pidfile)
			.ok()
			.and_then(|line| line.strip_suffix('\n')?.parse::<u32>().ok())
		{
			break pid;
		}
		if std::time::Instant::now() >= deadline {
			return Err(format!(
				"the external wrote no pid to {} within {limit:?}",
				pidfile.display()
			));
		}
		std::thread::sleep(Duration::from_millis(1));
	};
	while std::path::Path::new(&format!("/proc/{pid}")).exists() {
		if std::time::Instant::now() >= deadline {
			return Err(format!(
				"the external {pid} was not reaped within {limit:?} (a zombie: {})",
				is_zombie(pid)
			));
		}
		std::thread::sleep(Duration::from_millis(1));
	}
	Ok(pid)
}

/// The name of the reap tests' runtime threads.
#[cfg(target_os = "linux")]
const REAP_RUNTIME: &str = "reap-runtime";

/// The tid and scheduler state (`R`, `S`, ...) of each of this process's
/// threads named `comm`, by tid.
#[cfg(target_os = "linux")]
fn thread_states(comm: &str) -> Vec<(u32, char)> {
	let mut states: Vec<(u32, char)> = std::fs::read_dir("/proc/self/task")
		.expect("this process's threads in /proc/self/task")
		.flatten()
		.filter_map(|task| {
			let name = std::fs::read_to_string(task.path().join("comm")).ok()?;
			if name.trim() != comm {
				return None;
			}
			let stat = std::fs::read_to_string(task.path().join("stat")).ok()?;
			let state = stat.rsplit_once(") ")?.1.chars().next()?;
			Some((task.file_name().to_str()?.parse().ok()?, state))
		})
		.collect();
	states.sort_unstable();
	states
}

/// Until the builtin's write to the full output pipe is seen waiting for
/// room. On both routes it reads: the run's output channel full (its reader
/// parks on it, so nothing drains the pipe any more); then, on two polls
/// 1 ms apart, every thread of the runtime ([`REAP_RUNTIME`]) asleep (`S`)
/// and, read after them, `runtime`'s only worker parked with one park/unpark
/// count (odd while parked) at both polls. A write that waits in the kernel
/// holds that worker instead.
///
/// On the private-reopen route the worker parks only while the write waits
/// for room (a readiness watch, or a retry timer where the pipe polls
/// writable with too little free: `StdFile::wait_for_room` in
/// `crates/shell/src/sys/fs.rs`), so that is enough. On the writer-thread
/// route (`writers`: the `obash-write` threads there were before the run)
/// the worker also parks for each hand-off, while the writer thread writes
/// the chunk; so there it also reads the writer threads the run started,
/// asleep at both polls (read first). The builtin echoes forever, so a
/// hand-off that completes wakes the worker at once (the writer thread wakes
/// its waiters before it waits for the next chunk, `BlockingWriter::start`),
/// and a writer thread writes to a pipe with room without sleeping: a writer
/// asleep, then the worker asleep and parked with the same count, means the
/// hand-off waits, the writer asleep in its write to the full pipe. Linux
/// shows a woken thread as `R` at once, so a worker woken but not yet run
/// fails the check. gVisor shows a woken task as `S` until it runs, so there
/// the check cannot rule out a woken writer thread or worker that has not
/// run for 1 ms or more on a loaded runner, just after a hand-off was made
/// or completed. `Err` names what was not seen within `limit`.
#[cfg(target_os = "linux")]
fn the_builtin_waits_for_room(
	undrained: &flume::Receiver<String>,
	runtime: &tokio::runtime::RuntimeMetrics,
	writers: Option<&std::collections::HashSet<u32>>,
	limit: Duration,
) -> Result<(), String> {
	let start = std::time::Instant::now();
	while !undrained.is_full() {
		if start.elapsed() >= limit {
			return Err(format!("the shell wrote nothing within {limit:?}"));
		}
		std::thread::sleep(Duration::from_millis(1));
	}
	let parked = || Some(runtime.worker_park_unpark_count(0)).filter(|n| !n.is_multiple_of(2));
	// The threads that must sleep, writer threads first; `None` while one
	// of them does not.
	let asleep = || -> Option<Vec<u32>> {
		let mut tids = Vec::new();
		if let Some(before) = writers {
			let started: Vec<(u32, char)> = thread_states("obash-write")
				.into_iter()
				.filter(|(tid, _)| !before.contains(tid))
				.collect();
			if started.is_empty() || started.iter().any(|&(_, state)| state != 'S') {
				return None;
			}
			tids.extend(started.into_iter().map(|(tid, _)| tid));
		}
		let threads = thread_states(REAP_RUNTIME);
		if threads.is_empty() || threads.iter().any(|&(_, state)| state != 'S') {
			return None;
		}
		tids.extend(threads.into_iter().map(|(tid, _)| tid));
		Some(tids)
	};
	let mut ever_parked = false;
	while start.elapsed() < limit {
		let first = asleep().zip(parked());
		std::thread::sleep(Duration::from_millis(1));
		if let Some((threads, count)) = first {
			ever_parked = true;
			if asleep().as_ref() == Some(&threads) && parked() == Some(count) {
				return Ok(());
			}
		}
		ever_parked |= parked().is_some();
	}
	Err(if ever_parked {
		format!(
			"the builtin's write was never seen waiting for room within {limit:?}: runtime threads \
			 {:?}, writer threads {:?}",
			thread_states(REAP_RUNTIME),
			thread_states("obash-write")
		)
	} else {
		"the runtime's only worker never went idle: the builtin's write held it".to_owned()
	})
}

/// Lets the external that reads `fifo` (`read _ < FIFO`) end: a line from a
/// writer that connects without waiting, once the external holds the read
/// end (until then the open fails with `ENXIO`). The writer is returned, to
/// stay open until the test ends. `Err` once `limit` passed without a
/// reader.
#[cfg(target_os = "linux")]
fn let_the_external_end(fifo: &std::path::Path, limit: Duration) -> Result<std::fs::File, String> {
	use std::os::unix::fs::OpenOptionsExt as _;

	let start = std::time::Instant::now();
	loop {
		match std::fs::OpenOptions::new()
			.write(true)
			.custom_flags(libc::O_NONBLOCK)
			.open(fifo)
		{
			Ok(mut writer) => {
				std::io::Write::write_all(&mut writer, b"\n")
					.map_err(|e| format!("the line to the external: {e}"))?;
				return Ok(writer);
			},
			Err(e) if e.raw_os_error() == Some(libc::ENXIO) && start.elapsed() < limit => {
				std::thread::sleep(Duration::from_millis(1));
			},
			Err(e) => return Err(format!("the external never opened {}: {e}", fifo.display())),
		}
	}
}

/// A real external child that exits while a builtin writes to a full
/// output pipe nothing drains must be reaped while that builtin still
/// writes: its `waitpid` runs on the runtime (the external's vproc drops it
/// once it exits, and `UnixProc`'s `Drop` reaps it,
/// `crates/shell/src/sys/spawn/unix.rs`), which a write that waited in the
/// kernel would hold for good. The child is `/bin/sh` by absolute path, so it
/// is an external process; it writes its own pid, then waits on a FIFO that
/// the test writes to once the builtin's write is seen waiting for room, so
/// it exits while that write waits (on gVisor, see the limit in
/// `the_builtin_waits_for_room`). A control first shows that the check
/// sees a child nobody reaped. The run never ends on its own: it is
/// cancelled once the external is seen reaped, so it ends by that cancel,
/// not by a timeout, and a cancelled run still ran when the reap was seen.
#[cfg(target_os = "linux")]
#[test]
fn an_external_child_of_a_run_with_a_full_output_pipe_is_reaped() {
	external_child_is_reaped(false);
}

/// [`an_external_child_of_a_run_with_a_full_output_pipe_is_reaped`], on the
/// writer-thread route when `writer_thread` (in a test's child process).
#[cfg(target_os = "linux")]
fn external_child_is_reaped(writer_thread: bool) {
	const BOUND: Duration = Duration::from_secs(15);
	const LIMIT: Duration = Duration::from_secs(10);
	let mut control = std::process::Command::new("/bin/true")
		.spawn()
		.expect("spawn the control");
	let seen = std::time::Instant::now();
	while !is_zombie(control.id()) {
		assert!(seen.elapsed() < Duration::from_secs(5), "the control never showed as a zombie");
		std::thread::sleep(Duration::from_millis(10));
	}
	control.wait().expect("reap the control");
	assert!(!is_zombie(control.id()), "the control was reaped");

	let _guard = shell_test_lock().blocking_lock();
	let dir = tempfile::tempdir().expect("scratch directory");
	let (pidfile, fifo) = (dir.path().join("pid"), dir.path().join("fifo"));
	omp_vfs::BlockingFs::native()
		.make_node(&fifo, omp_vfs::NodeKind::Fifo, 0o600)
		.expect("create FIFO");
	let command = format!(
		"/bin/sh -c 'echo $$ > {}; read _ < {}' & while :; do echo 0123456789abcdefghi; done",
		pidfile.display(),
		fifo.display()
	);
	let (chunks, undrained) = flume::bounded::<String>(1);
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let writers = writer_thread.then(crate::session::held::writer_threads);
	let runtime = tokio::runtime::Builder::new_multi_thread()
		.worker_threads(1)
		.thread_name(REAP_RUNTIME)
		.enable_all()
		.build()
		.expect("single-worker runtime");
	let metrics = runtime.metrics();
	let (tx, rx) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let options = ShellExecuteOptions { command, ..Default::default() };
		let result = runtime.block_on(execute_shell(options, Some(chunks), cancel));
		runtime.shutdown_timeout(Duration::from_secs(3));
		let _ = tx.send(result);
	});
	// The external is let go on every path, so it never waits on its FIFO
	// past the test.
	let waits = the_builtin_waits_for_room(&undrained, &metrics, writers.as_ref(), LIMIT);
	let writer = let_the_external_end(&fifo, LIMIT);
	waits.unwrap_or_else(|missed| panic!("{missed}"));
	let _writer = writer.unwrap_or_else(|missed| panic!("{missed}"));
	// The cancel comes once the reap was seen, or once 10 s passed without it.
	let reaped = reaped_external(&pidfile, LIMIT);
	abort.abort(AbortReason::Signal);
	// Drained from now on, the cancelled run ends at once; it does not end
	// on its own, so its end is still the cancel.
	let drain = std::thread::spawn(move || while undrained.recv().is_ok() {});
	let result = rx
		.recv_timeout(BOUND)
		.unwrap_or_else(|_| {
			panic!("DEADLINE fired: the run did not return within {BOUND:?} (the reap: {reaped:?})")
		})
		.expect("execute_shell");
	drain.join().expect("the drain");
	let pid = reaped.unwrap_or_else(|missed| panic!("{missed}"));
	// The end is the cancel that followed the reap, not the run's timeout.
	assert!(result.cancelled, "the run ended before the external {pid} was seen reaped: {result:?}");
}

/// The same through the writer-thread route, forced on Linux in this
/// test's child process.
#[cfg(target_os = "linux")]
#[test]
fn an_external_child_of_a_run_with_a_full_output_pipe_through_the_writer_thread_is_reaped() {
	crate::sys::in_blocking_writer_process(
		concat!(
			module_path!(),
			"::an_external_child_of_a_run_with_a_full_output_pipe_through_the_writer_thread_is_reaped"
		),
		|| external_child_is_reaped(true),
	);
}

/// A run that succeeded, as a failed close finds it.
#[cfg(unix)]
fn succeeded() -> RunOutcome {
	RunOutcome {
		status:    0,
		cancelled: false,
		exited:    false,
		cwd:       BString::default(),
		errexit:   false,
		units:     Vec::new(),
	}
}

/// A failed close is said on the command's stderr and fails the command.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn a_close_failure_is_reported_on_stderr_and_fails_the_command() {
	use std::io::Read as _;

	let (mut reader, writer) = pipe_to_files("output").expect("pipe");
	let mut stderr = crate::sys::StdFile::new(writer);
	let mut result = Ok(succeeded());
	let err = io::Error::other("lost");
	report_close_failure(&mut stderr, &err, &mut result, &CancellationToken::new()).await;
	drop(stderr);
	let mut said = String::new();
	reader.read_to_string(&mut said).expect("read the report");
	assert_eq!(said, "omp-shell: closing a file failed: lost\n");
	assert_eq!(result.map(|outcome| outcome.status).ok(), Some(1));
}

/// The report of a failed close goes to the run's output pipe. With that
/// pipe full and nothing draining it, the report must give up at its limit:
/// a write that waited in the kernel would hold the runtime's only worker
/// for good. The bound runs on this thread.
#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn a_close_failure_report_to_a_full_output_pipe_gives_up_at_its_limit() {
	use std::{io::Write as _, os::fd::AsRawFd};

	const BOUND: Duration = Duration::from_secs(10);
	let (reader, writer) = pipe_to_files("output").expect("pipe");
	// SAFETY: `F_GETPIPE_SZ` takes no argument; `writer` owns the fd.
	let capacity = unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_GETPIPE_SZ) };
	let capacity = usize::try_from(capacity).expect("F_GETPIPE_SZ");
	(&writer)
		.write_all(&vec![b'q'; capacity])
		.expect("fill the pipe");
	let mut stderr = crate::sys::StdFile::new(writer);
	let (tx, rx) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.expect("single-worker runtime");
		let mut result = Ok(succeeded());
		let err = io::Error::other("lost");
		runtime.block_on(report_close_failure(
			&mut stderr,
			&err,
			&mut result,
			&CancellationToken::new(),
		));
		let _ = tx.send(result.map(|outcome| outcome.status).ok());
	});
	let status = rx
		.recv_timeout(BOUND)
		.unwrap_or_else(|_| panic!("DEADLINE fired: the report did not return within {BOUND:?}"));
	assert_eq!(status, Some(1));
	drop(reader);
}

/// The report of a failed close is out before the run closes the
/// descriptor. Through a writer thread (Darwin, Windows, a Linux terminal,
/// socket or failed reopen), the record is taken at once and written later,
/// so the report must wait for its flush: otherwise the last write before the
/// close could fail with nobody waiting for it. The pipe is full when the
/// report starts, so the thread cannot have written the record at the first
/// poll; a report that returns there returned before its record was out.
#[cfg(target_os = "linux")]
#[test]
fn a_close_failure_report_through_the_writer_thread_returns_only_once_written() {
	crate::sys::in_blocking_writer_process(
		concat!(
			module_path!(),
			"::a_close_failure_report_through_the_writer_thread_returns_only_once_written"
		),
		|| {
			use std::{
				io::{Read as _, Write as _},
				os::fd::AsRawFd,
				pin::pin,
				task::Poll,
			};

			const RECORD: &[u8] = b"omp-shell: closing a file failed: lost\n";
			let (mut reader, writer) = pipe_to_files("output").expect("pipe");
			// SAFETY: `F_GETPIPE_SZ` takes no argument; `writer` owns the fd.
			let capacity = unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_GETPIPE_SZ) };
			let capacity = usize::try_from(capacity).expect("F_GETPIPE_SZ");
			(&writer)
				.write_all(&vec![b'q'; capacity])
				.expect("fill the pipe");
			let mut stderr = crate::sys::StdFile::new(writer);
			let runtime = tokio::runtime::Builder::new_current_thread()
				.enable_all()
				.build()
				.expect("runtime");
			let mut result = Ok(succeeded());
			let err = io::Error::other("lost");
			let token = CancellationToken::new();
			let drain = runtime.block_on(async {
				let mut report = pin!(report_close_failure(&mut stderr, &err, &mut result, &token));
				let first = std::future::poll_fn(|cx| Poll::Ready(report.as_mut().poll(cx))).await;
				assert!(
					first.is_pending(),
					"the report returned while the writer thread still held its record"
				);
				let drain = std::thread::spawn(move || {
					let mut all = Vec::new();
					reader.read_to_end(&mut all).expect("drain the output pipe");
					all
				});
				report.await;
				drain
			});
			drop(stderr);
			let all = drain.join().expect("the drain thread");
			assert_eq!(all.len(), capacity + RECORD.len());
			assert_eq!(&all[capacity..], RECORD, "the record reached the pipe whole");
			assert_eq!(result.map(|outcome| outcome.status).ok(), Some(1));
		},
	);
}

#[cfg(unix)]
#[test]
fn read_process_substitution_assigns_line() {
	let (result, output) =
		capture_on_single_worker("read -r line < <(printf 'ok\\n'); printf '%s\\n' \"$line\"");

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "ok\n");
}

#[cfg(unix)]
#[test]
fn read_process_substitution_delivers_lines_and_reaches_eof() {
	let (result, output) = capture_on_single_worker(
		"while IFS= read -r l; do export X=\"$l\"; done < <(printf 'v\\n'); printf '%s\\n' \"$X\"",
	);

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "v\n");
}

/// Builtins share the host process, so a descriptor path must reach the
/// command's descriptors rather than the host's: the host's fd 0 is its
/// terminal (`cat /dev/stdin` once blocked on the TUI's keystrokes for
/// good) and its fd 2 is not the capture pipe. Covers a utility operand,
/// a redirect, a utility output file, and `source`.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn descriptor_paths_reach_the_commands_descriptors() {
	// The first command is the shape that hung the TUI.
	let command = "for f in $(cat /dev/stdin <<'EOF'\na\nb\nEOF\n); do echo \"$f\"; done\necho \
	               to-stderr > /dev/stderr\necho via-tee | tee /dev/stderr > /dev/null\nsource \
	               /dev/stdin <<< 'echo sourced'";
	let (result, output) = run_command_capture(command, None, None, CancelToken::default()).await;

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "a\nb\nto-stderr\nvia-tee\nsourced\n");
}

/// A descriptor the shell does not have fails like a closed one, instead
/// of reaching whatever the host process holds at that number.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn descriptor_paths_never_reach_host_only_descriptors() {
	use std::os::fd::AsRawFd as _;

	let dir = unique_temp_dir("host-fd");
	let host_path = dir.join("host-only.txt");
	std::fs::write(&host_path, "host-only\n").expect("write host file");
	let host_file = std::fs::File::open(&host_path).expect("open host file");
	let fd = host_file.as_raw_fd();
	let command =
		format!("cat /dev/fd/{fd}; echo \"rc=$?\"; cat < /proc/self/fd/{fd}; echo \"rc=$?\"");

	let (_, output) = run_command_capture(&command, None, None, CancelToken::default()).await;
	drop(host_file);
	let _ = std::fs::remove_dir_all(&dir);

	assert!(!output.contains("host-only"), "read a host-only descriptor: {output:?}");
	assert_eq!(output.matches("rc=1").count(), 2, "both opens should fail: {output:?}");
}

/// `<(…)` operands resolve through the shell's descriptor table, so
/// utilities report the name the shell passed and script-file options read
/// them too.
#[tokio::test(flavor = "multi_thread")]
async fn process_substitution_operands_keep_the_shell_fd_name() {
	let command = "wc -l <(printf 'a\\nb\\n'); ls <(true); sed -n -f <(echo p) <<< from-sed";
	let (result, output) = run_command_capture(command, None, None, CancelToken::default()).await;

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "2 /dev/fd/63\n/dev/fd/63\nfrom-sed\n");
}

/// `sed`'s `w /dev/stdout` writes through sed's own output, as GNU sed
/// does: a second open of a redirected stdout truncates it and races the
/// primary output at its own offset.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn sed_w_dev_stdout_shares_sed_output() {
	let dir = unique_temp_dir("sed-w-stdout");
	let command = format!(
		"cd '{}'; printf 'a\\nb\\n' | sed 'w /dev/stdout' > f; cat f; printf 'c\\n' | sed -n \
		 's/c/d/w /dev/stdout'",
		dir.display()
	);
	let (result, output) = run_command_capture(&command, None, None, CancelToken::default()).await;
	let _ = std::fs::remove_dir_all(&dir);

	assert_eq!(result.exit_code, Some(0), "output: {output:?}");
	assert_eq!(output, "a\na\nb\nb\nd\n");
}

/// A descriptor the shell lacks is reported under the name the user
/// typed, and `readlink` reads `/dev/stdin` as the symlink it is instead
/// of the descriptor behind it.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn descriptor_paths_keep_their_spelling() {
	let command = "pgrep -F /dev/fd/9; sed 'w /dev/fd/9' <<< x; readlink /dev/stdin <<< x";
	let (_, output) = run_command_capture(command, None, None, CancelToken::default()).await;

	assert!(!output.contains("/dev/fd/-1"), "leaked the placeholder path: {output:?}");
	assert!(output.contains("cannot read pidfile '/dev/fd/9'"), "output: {output:?}");
	assert!(output.contains("couldn't open file /dev/fd/9:"), "output: {output:?}");
	assert!(output.ends_with("/proc/self/fd/0\n"), "output: {output:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn one_shot_completion_aborts_internal_background_jobs() {
	let marker = tempfile::NamedTempFile::new().expect("marker file");
	let marker_path = marker.path().to_string_lossy();
	std::fs::remove_file(marker.path()).expect("remove initial marker");
	let command = format!("{{ sleep 1; echo leaked > {}; }} &", quote_arg(&marker_path));

	execute_shell(
		ShellExecuteOptions { command, ..Default::default() },
		None,
		CancelToken::default(),
	)
	.await
	.expect("one-shot shell execution");
	// `execute_shell` returns after its short post-exit idle drain (~250ms),
	// while the background job cannot write the marker until its 1s sleep
	// elapses. Wait well past that delay so a job that outlived the dropped
	// session has demonstrably had its chance to run — the pre-fix leak fires
	// at ~1s and is caught here; the fixed path aborts the task on drop and
	// the marker never appears.
	time::sleep(Duration::from_millis(2000)).await;

	assert!(
		!marker.path().exists(),
		"an internal background job outlived its one-shot shell session"
	);
}

/// A background builtin started in a subshell ends with the subshell. Left
/// running it was out of reach — no process for `pkill`, no job for `kill
/// %N` — and spun for the life of the host. The group keeps `yes` the
/// builtin: a lone `yes &` runs `PATH`'s program, which runs on as its own
/// process, as in bash.
#[tokio::test(flavor = "multi_thread")]
async fn subshell_exit_ends_its_background_builtins() {
	let _guard = shell_test_lock().lock().await;
	let output = tempfile::NamedTempFile::new().expect("output file");
	let shell = Shell::new(None);
	let command = format!("({{ yes; }} > {} &)", quote_arg(&output.path().to_string_lossy()));

	shell
		.run(ShellRunOptions { command, ..Default::default() }, None, CancelToken::default())
		.await
		.expect("run subshell");

	assert!(!still_written(output.path()).await, "background `yes` outlived its subshell");
}

/// The most [`kill_jobspec_ends_in_process_background_job`] lets the
/// in-process `yes` put in its file. On the builds pods that `yes` writes
/// about 1.5 GB/s, and nothing at all once `kill %1` works: a `kill` that
/// never returns, or a `yes` it does not end, passes this within a few
/// milliseconds, where a time bound alone lets it write gigabytes.
const YES_OUTPUT_CAP: u64 = 16 << 20;

/// `kill %N` ends a background job running inside the shell, which has no
/// process to deliver the signal to. The group keeps `yes` the builtin (a
/// lone `yes &` runs `PATH`'s program). Bounded in what `yes` may write
/// ([`YES_OUTPUT_CAP`]) and in time: a `kill` that waits for ever, or a
/// `yes` it does not end, fails by name within milliseconds, the run
/// cancelled and the shell dropped first, which ends `yes`; the failure
/// says how much the file holds then.
#[tokio::test(flavor = "multi_thread")]
async fn kill_jobspec_ends_in_process_background_job() {
	let _guard = shell_test_lock().lock().await;
	let output = tempfile::NamedTempFile::new().expect("output file");
	let path = output.path();
	let shell = Shell::new(None);
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let command = format!("{{ yes; }} > {} & kill %1", quote_arg(&path.to_string_lossy()));
	let run = shell.run(ShellRunOptions { command, ..Default::default() }, None, cancel);

	let result = match within_output_cap(path, &abort, run).await {
		Ok(result) => result.expect("run kill"),
		Err(why) => {
			drop(shell);
			panic!("{why}; {} bytes once the shell was dropped", settled_len(path).await);
		},
	};
	assert_eq!(result.exit_code, Some(0), "kill %1 failed");
	let written = match within_output_cap(path, &abort, still_written(path)).await {
		Ok(written) => written,
		Err(why) => {
			drop(shell);
			panic!("{why}; {} bytes once the shell was dropped", settled_len(path).await);
		},
	};
	assert!(!written, "`yes` kept running after kill %1");
}

/// Run `body`, checking every 5 ms that the file at `path` holds at most
/// [`YES_OUTPUT_CAP`] bytes and that `body` has run under 10 s (the bound
/// the retained-session test below puts on each call). Once either fails:
/// the run `abort` cancels is cancelled, given 2 s, and `Err` says why.
async fn within_output_cap<T>(
	path: &std::path::Path,
	abort: &AbortToken,
	body: impl Future<Output = T>,
) -> Result<T, String> {
	let start = time::Instant::now();
	let mut body = std::pin::pin!(body);
	let why = loop {
		tokio::select! {
			biased;
			outcome = &mut body => return Ok(outcome),
			() = time::sleep(Duration::from_millis(5)) => {
				let len = file_len(path);
				if len > YES_OUTPUT_CAP {
					break format!("`yes` wrote {len} bytes, more than {YES_OUTPUT_CAP}: kill %1 did not end it");
				}
				if start.elapsed() >= Duration::from_secs(10) {
					break format!("kill %1 and its check did not end in 10 s ({len} bytes written)");
				}
			},
		}
	};
	abort.abort(AbortReason::Signal);
	let _ = time::timeout(Duration::from_secs(2), body).await;
	Err(why)
}

/// The length of the file at `path` once it stops growing: two looks
/// 50 ms apart agree, or 5 s have passed.
async fn settled_len(path: &std::path::Path) -> u64 {
	let mut last = file_len(path);
	for _ in 0..100 {
		time::sleep(Duration::from_millis(50)).await;
		let now = file_len(path);
		if now == last {
			break;
		}
		last = now;
	}
	last
}

fn file_len(path: &std::path::Path) -> u64 {
	std::fs::metadata(path).map_or(0, |m| m.len())
}

/// `VictorCano`'s #12309 follow-up trigger (2026-10-21): a backgrounded
/// compound loop — not a simple builtin command at job level — inside a
/// subshell must also end with the subshell, like a backgrounded `yes`.
#[tokio::test(flavor = "multi_thread")]
async fn subshell_exit_ends_backgrounded_compound_loops() {
	let _guard = shell_test_lock().lock().await;
	let output = tempfile::NamedTempFile::new().expect("output file");
	let shell = Shell::new(None);
	let command =
		format!("(while :; do echo x >> {}; done &)", quote_arg(&output.path().to_string_lossy()));

	shell
		.run(ShellRunOptions { command, ..Default::default() }, None, CancelToken::default())
		.await
		.expect("run compound loop");

	assert!(!still_written(output.path()).await, "background compound loop outlived its subshell");
}

/// `kill %N` must reach a backgrounded compound loop in a retained session
/// (the bash-tool persistent shell keeps its job table alive, so the loop
/// legitimately outlives the call — the agent's only off-switch is the
/// jobspec). Uses a writing loop so liveness is observable without timing.
/// A hanging `kill %1`, the wedge the reporter hit on 18.12.5, hangs the
/// test until the runner's bound fails it.
#[tokio::test(flavor = "multi_thread")]
async fn kill_jobspec_ends_backgrounded_compound_loop_in_retained_session() {
	let _guard = shell_test_lock().lock().await;
	let output = tempfile::NamedTempFile::new().expect("output file");
	let shell = Shell::new(None);
	let sub =
		format!("(while :; do echo x >> {}; done) &", quote_arg(&output.path().to_string_lossy()));

	shell
		.run(ShellRunOptions { command: sub, ..Default::default() }, None, CancelToken::default())
		.await
		.expect("run backgrounded subshell loop");
	// The loop has started once it has written.
	while fs::metadata(output.path()).map_or(0, |meta| meta.len()) == 0 {
		time::sleep(Duration::from_millis(10)).await;
	}

	let kill = shell
		.run(
			ShellRunOptions { command: "kill %1".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("kill %1");
	assert_eq!(kill.exit_code, Some(0), "kill %1 failed");
	assert!(!still_written(output.path()).await, "kill %1 did not end the compound loop");
}

/// `live_background_job_count` reports 0 when the session has no live
/// external background jobs and 1 while one is running. The host relies on
/// this to retain a per-call shell whose `&`/`nohup` child is still alive
/// instead of dropping it (which would SIGKILL the child via kill-on-drop).
/// `sh -c` forces an external process because the bare `sleep` builtin runs
/// in-process and is intentionally not counted.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn live_background_job_count_tracks_external_background_jobs() {
	let _guard = shell_test_lock().lock().await;
	let shell = Shell::new(None);

	// No session core materialized yet.
	assert_eq!(shell.live_background_job_count().await, 0);

	// A foreground-only command leaves nothing in the background.
	shell
		.run(
			ShellRunOptions { command: "true".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("run true");
	assert_eq!(shell.live_background_job_count().await, 0);

	// An external background process is tracked while it runs.
	shell
		.run(
			ShellRunOptions { command: "/bin/sh -c 'sleep 30' &".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("run sleep");
	assert_eq!(shell.live_background_job_count().await, 1);

	// Dropping the shell at scope end reaps the child via kill-on-drop.
	shell.abort().await;
}

/// `close` ends the session's background jobs at once, an in-engine loop
/// among them, as the host does with a released shell that nothing still
/// needs. Dropping the shell ends them only once it is collected. A later run
/// gets a fresh session. The loop writes, so its end is seen without timing.
#[tokio::test(flavor = "multi_thread")]
async fn close_ends_an_in_engine_background_loop_at_once() {
	let _guard = shell_test_lock().lock().await;
	let output = tempfile::NamedTempFile::new().expect("output file");
	let shell = Shell::new(None);
	let run = |command: String| {
		shell.run(ShellRunOptions { command, ..Default::default() }, None, CancelToken::default())
	};
	let path = quote_arg(&output.path().to_string_lossy());
	run(format!("while :; do echo x >> {path}; done &"))
		.await
		.expect("start the loop");
	while fs::metadata(output.path()).map_or(0, |meta| meta.len()) == 0 {
		time::sleep(Duration::from_millis(10)).await;
	}
	shell.close().await;
	assert!(!still_written(output.path()).await, "the loop outlived close");
	let after = run("true".into()).await.expect("run after close");
	assert_eq!(after.exit_code, Some(0));
	assert_eq!(shell.live_background_job_count().await, 0, "a fresh session has no jobs");
	shell.abort().await;
}

/// A command that times out ends what it started, but a server or VM an
/// earlier command left running with `&` lives on, and so does the session
/// that owns it (its variables included).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn timeout_spares_background_jobs_of_earlier_commands() {
	let _guard = shell_test_lock().lock().await;
	let shell = Shell::new(None);
	shell
		.run(
			ShellRunOptions {
				command: "/bin/sh -c 'sleep 30' & early=$!".into(),
				..Default::default()
			},
			None,
			CancelToken::default(),
		)
		.await
		.expect("start the earlier job");

	let timed_out = shell
		.run(
			ShellRunOptions {
				command: "/bin/sh -c 'sleep 30' & sleep 30".into(),
				..Default::default()
			},
			None,
			CancelToken::new(Some(300)),
		)
		.await
		.expect("run that times out");
	assert!(timed_out.timed_out);
	assert_eq!(
		shell.live_background_job_count().await,
		1,
		"the timed-out command's own job must end, the earlier one must not"
	);

	let probe = shell
		.run(
			ShellRunOptions { command: "kill -0 \"$early\"".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("probe the earlier job");
	assert_eq!(probe.exit_code, Some(0), "the earlier job died with the timed-out command");
}

/// A timeout ends the background job its command started also when the
/// minimizer runs the command as several scripts and the timeout comes in a
/// later one, where the job's script is an earlier one; a job an earlier
/// command started still lives on, and so does the session. The unminimized
/// arm is the control.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_timeout_in_a_later_minimizer_segment_ends_the_commands_own_job() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("scratch directory");
	let mut seen = Vec::new();
	for minimized in [false, true] {
		let minimizer =
			minimized.then(|| printf_minimizer(&root.path().join("minimizer.toml"), None));
		let shell = Shell::new(Some(ShellOptions { minimizer, ..Default::default() }));
		let run = async |command: &str, timeout_ms: Option<u32>| {
			let (tx, rx) = flume::unbounded::<String>();
			let opts = ShellRunOptions { command: command.to_owned(), ..Default::default() };
			let result = time::timeout(
				Duration::from_secs(120),
				shell.run(opts, Some(tx), CancelToken::new(timeout_ms)),
			)
			.await
			.unwrap_or_else(|_| panic!("{command:?} ran for 120 s"))
			.expect("shell result");
			(result.timed_out, rx.drain().collect::<String>())
		};
		let defined = run("start_job() { sh -c 'sleep 30' & }; x=kept", None).await;
		assert_eq!(defined, (false, String::new()));
		let (timed_out, _) = run("start_job; sleep 30", Some(3000)).await;
		let own = (timed_out, shell.live_background_job_count().await);
		// The timeout left the session and its state.
		let (_, state) = run("type start_job >/dev/null && echo \"$x\"", None).await;
		run("sh -c 'sleep 30' & early=$!", None).await;
		let (timed_out, _) = run("start_job; sleep 30", Some(3000)).await;
		let earlier = (timed_out, shell.live_background_job_count().await);
		let (_, probe) = run("kill -0 \"$early\" && echo alive", None).await;
		seen.push((minimized, own, state, earlier, probe));
	}
	let want =
		|minimized| (minimized, (true, 0), "kept\n".to_owned(), (true, 1), "alive\n".to_owned());
	assert_eq!(seen, [want(false), want(true)]);
}

/// The status and merged output of `command` on `shell`, run in `cwd`, and
/// how many root scripts it ran as (the minimizer runs a chain as several).
/// Fails, naming `command`, if it runs for longer than 120 s.
#[cfg(unix)]
async fn traced_output(
	shell: &Shell,
	cwd: &std::path::Path,
	command: &str,
) -> (Option<i32>, String, usize) {
	use crate::bash::trace::{RunTrace, history::HistoryData};
	let trace = Arc::new(RunTrace::new(command));
	let (tx, rx) = flume::unbounded::<String>();
	let opts = ShellRunOptions {
		command: command.to_owned(),
		cwd: Some(cwd.to_str().expect("utf8 cwd").to_owned()),
		trace: Some(Arc::clone(&trace)),
		..Default::default()
	};
	let result =
		time::timeout(Duration::from_secs(120), shell.run(opts, Some(tx), CancelToken::default()))
			.await
			.unwrap_or_else(|_| panic!("{command:?} ran for 120 s"))
			.expect("shell result");
	let scripts = trace
		.snapshot()
		.history
		.iter()
		.filter(|entry| matches!(entry.data, HistoryData::RunStart))
		.count();
	(result.exit_code, rx.drain().collect(), scripts)
}

/// SIGKILL `pid`, a child of the test's shell; returns once that shell has
/// reaped it.
#[cfg(unix)]
async fn kill_and_reap(pid: i32) {
	// SAFETY: plain signal delivery to a child this test started.
	assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0, "kill {pid}");
	let deadline = time::Instant::now() + Duration::from_secs(60);
	// SAFETY: signal 0 only probes this pid's existence.
	while unsafe { libc::kill(pid, 0) } == 0 {
		assert!(time::Instant::now() < deadline, "{pid} was not reaped in 60 s");
		time::sleep(Duration::from_millis(10)).await;
	}
	let probe = std::io::Error::last_os_error();
	assert_eq!(probe.raw_os_error(), Some(libc::ESRCH), "probe of {pid}: {probe}");
}

/// The signal text in bash's notice of a job `kill -9` ended, with the
/// spaces around it: the C library's `strsignal` text, glibc's `Killed`,
/// Darwin's `Killed: 9` (`j_strsignal`).
#[cfg(unix)]
fn killed_notice() -> String {
	format!(" {} ", crate::testkit::strsignal(libc::SIGKILL))
}

/// A job that an earlier command started gives no notice in a later
/// command's output: not when it died between the two commands, not when a
/// trap the shell ran first reads a line, not when the later command killed
/// it, and not from a later `wait`, which still gets its status. The same
/// holds when the minimizer runs the later command as several scripts. A
/// command's own job that a signal killed keeps its notice, at the line the
/// command reads next, as bash gives it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_later_command_prints_no_notice_of_an_earlier_commands_job() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("scratch directory");
	let cwd = root.path();
	for minimized in [false, true] {
		let minimizer = minimized.then(|| printf_minimizer(&cwd.join("minimizer.toml"), None));
		let shell = Shell::new(Some(ShellOptions { minimizer, ..Default::default() }));
		let output = async |command: &str| {
			let (status, out, _) = traced_output(&shell, cwd, command).await;
			(status, out)
		};
		// A background `sleep` that runs on after its command; its pid.
		let start_job = async |before: &str| {
			let (status, out) =
				output(&format!("{before}/bin/sleep 30 >/dev/null 2>&1 & echo $!")).await;
			assert_eq!(status, Some(0), "{out:?}");
			out.trim().parse::<i32>().expect("the job's pid")
		};

		// Each case's output, and the output it must be.
		let mut seen = Vec::new();
		let pid = start_job("").await;
		kill_and_reap(pid).await;
		seen.push((
			"a job killed between commands",
			output("echo one; echo done").await,
			"one\ndone\n",
		));

		// The shell runs the trap its job's end queued before the next
		// command's first line.
		let pid = start_job("trap : CHLD; ").await;
		kill_and_reap(pid).await;
		seen.push(("a trap run before the next command", output("echo done").await, "done\n"));
		seen.push(("the trap reset", output("trap - CHLD").await, ""));

		let pid = start_job("").await;
		let killer = format!(
			"echo one; kill -9 {pid}; while kill -0 {pid} 2>/dev/null; do sleep 0.01; done\necho \
			 after"
		);
		seen.push((
			"an earlier command's job this command killed",
			output(&killer).await,
			"one\nafter\n",
		));

		let pid = start_job("").await;
		let waiter = format!(": > ready; wait {pid}; echo \"status=$?\"");
		let waiting = output(&waiter);
		let killing = async {
			time::timeout(Duration::from_secs(60), exists(&cwd.join("ready")))
				.await
				.expect("the waiting command made `ready` within 60 s");
			kill_and_reap(pid).await;
		};
		let (waited, ()) = tokio::join!(waiting, killing);
		std::fs::remove_file(cwd.join("ready")).expect("remove ready");
		seen.push(("a wait for an earlier command's job", waited, "status=137\n"));

		let wrong: Vec<_> = seen
			.iter()
			.filter(|(_, got, want)| *got != (Some(0), (*want).to_owned()))
			.collect();
		assert!(wrong.is_empty(), "minimized={minimized}: {wrong:#?}");

		// The control: the notice of a command's own job. Through a
		// function, the minimizer runs the command as four scripts; the job
		// is still this command's own.
		let defined = output("start_job() { /bin/sleep 30 >/dev/null 2>&1 & p=$!; }").await;
		assert_eq!(defined, (Some(0), String::new()));
		let (status, own, scripts) =
			traced_output(&shell, cwd, "start_job; kill -9 \"$p\"; wait \"$p\"; echo done").await;
		assert_eq!(status, Some(0));
		assert_eq!(scripts > 1, minimized, "minimized={minimized}: {scripts} root scripts");
		assert!(
			own.contains(&killed_notice()) && own.ends_with("done\n"),
			"minimized={minimized}: {own:?}"
		);
		let (status, own) = output(
			"/bin/sleep 30 >/dev/null 2>&1 & p=$!; kill -9 $p; while kill -0 $p 2>/dev/null; do \
			 sleep 0.01; done\necho after",
		)
		.await;
		assert_eq!(status, Some(0));
		assert!(
			own.contains(&killed_notice()) && own.ends_with("after\n"),
			"minimized={minimized}: {own:?}"
		);
		assert_eq!(output("echo last").await, (Some(0), "last\n".to_owned()));
	}
}

/// A fork starts from its shell's state after the last command, a killed
/// job included: the fork's first command is a later command too, and gives
/// no notice of that job; its `wait` gets the status.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_forks_first_command_prints_no_notice_of_an_earlier_commands_job() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("scratch directory");
	let cwd = root.path();
	let shell = Shell::new(None);
	// The job dies after the command's last line read: its notice waits for
	// a next line.
	let started = traced_output(
		&shell,
		cwd,
		"/bin/sleep 30 >/dev/null 2>&1 & p=$!; kill -9 \"$p\"; while kill -0 \"$p\" 2>/dev/null; do \
		 sleep 0.01; done",
	)
	.await;
	assert_eq!(started, (Some(0), String::new(), 1));
	let fork = shell.fork();
	let forked = traced_output(&fork, cwd, "echo fork; wait \"$p\"; echo \"wait=$?\"").await;
	let source = traced_output(&shell, cwd, "echo source; wait \"$p\"; echo \"wait=$?\"").await;
	assert_eq!(
		(forked, source),
		((Some(0), "fork\nwait=137\n".to_owned(), 1), (Some(0), "source\nwait=137\n".to_owned(), 1))
	);
}

/// The startup files (the snapshot) and the command after them are one
/// command, as `bash -c` runs them as one script: a job the startup files
/// killed keeps its notice there, one-shot and in a shell's first command,
/// and only there.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_command_after_the_startup_files_keeps_their_jobs_notice() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("scratch directory");
	let cwd = root.path();
	let snapshot = cwd.join("startup.sh");
	std::fs::write(
		&snapshot,
		"/bin/sleep 30 >/dev/null 2>&1 & p=$!; kill -9 \"$p\"; while kill -0 \"$p\" 2>/dev/null; do \
		 sleep 0.01; done\n",
	)
	.expect("write the startup file");
	let snapshot_path = Some(snapshot.to_str().expect("utf8 path").to_owned());
	let command = "echo done; wait \"$p\"; echo \"wait=$?\"";

	let (tx, rx) = flume::unbounded::<String>();
	let options = ShellExecuteOptions {
		command: command.to_owned(),
		cwd: Some(cwd.to_str().expect("utf8 cwd").to_owned()),
		snapshot_path: snapshot_path.clone(),
		..Default::default()
	};
	let one_shot = time::timeout(
		Duration::from_secs(120),
		execute_shell(options, Some(tx), CancelToken::default()),
	)
	.await
	.expect("the one-shot command ran for 120 s")
	.expect("one-shot result");
	let one_shot = (one_shot.exit_code, rx.drain().collect::<String>());

	let shell = Shell::new(Some(ShellOptions { snapshot_path, ..Default::default() }));
	let (status, out, _) = traced_output(&shell, cwd, command).await;
	let first = (status, out);
	for (name, (status, out)) in [("one-shot", one_shot), ("the shell's first command", first)] {
		assert!(
			status == Some(0) && out.contains(&killed_notice()) && out.ends_with("done\nwait=137\n"),
			"{name}: {status:?} {out:?}"
		);
	}
	let second = traced_output(&shell, cwd, "echo second").await;
	assert_eq!(second, (Some(0), "second\n".to_owned(), 1));
}

/// A run that has to be dropped leaves its session in an unknown state, so
/// the next run gets a new one. The dropped run's command ignores TERM and
/// its KILL waits for the shell's long grace, so it cannot wind down within
/// the run's own grace after the cancel. A variable the old session set is
/// gone in the new one; before the drop, a later run still sees it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_run_gives_the_next_run_a_new_session() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("scratch directory");
	let mut gate = crate::testkit::child::Gate::new();
	gate.link(&root.path().join("gate"));
	let shell = Arc::new(shell_with_a_long_grace());
	let run = |command: String, cancel: CancelToken| {
		let shell = Arc::clone(&shell);
		let cwd = root.path().to_str().expect("utf8 cwd").to_owned();
		tokio::spawn(async move {
			let (tx, rx) = flume::unbounded::<String>();
			let opts = ShellRunOptions { command, cwd: Some(cwd), ..Default::default() };
			let result = shell
				.run(opts, Some(tx), cancel)
				.await
				.expect("shell result");
			(result, rx.drain().collect::<String>())
		})
	};
	let output = async |command: &str| {
		let task = run(command.to_owned(), CancelToken::default());
		task.await.expect("run task").1
	};
	let echo = "echo \"${x-new}\"";
	output("x=kept").await;
	assert_eq!(output(echo).await, "kept\n", "a run keeps the variables of the runs before it");
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let held = format!(
		"/bin/sh -c 'trap \"\" TERM; : > ready; {}' 3< gate",
		crate::testkit::child::AWAIT_GATE
	);
	let dropped = run(held, cancel);
	exists(&root.path().join("ready")).await;
	abort.abort(AbortReason::Signal);
	let (result, _) = dropped.await.expect("run task");
	assert!(result.cancelled, "{result:?}");
	gate.open();
	assert_eq!(output(echo).await, "new\n", "the run after a dropped run reused its session");
}

/// An exited `&` child must be waited on while the persistent shell is
/// idle, not only when the host submits another command. Keep its status
/// for a later explicit `wait` after the OS process has disappeared.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn persistent_shell_reaps_background_child_without_followup_run() {
	let _guard = shell_test_lock().lock().await;
	let shell = Shell::new(None);
	// `$!` names the job for `wait`; the child reports its OS pid itself. It
	// exits once the test releases `gate`, after the run has returned, so
	// only the idle shell can reap it.
	let pidfile = tempfile::NamedTempFile::new().expect("child pidfile");
	let gates = tempfile::tempdir().expect("gate directory");
	let gate = gates.path().join("gate");
	gate_fifo(&gate);
	let child = "echo $$ > \"$1\"; read _ < \"$2\"; exit 7";
	let started = shell
		.run(
			ShellRunOptions {
				command: format!(
					"/bin/sh -c {} _ {} {} >/dev/null 2>&1 & pid=$!",
					quote_arg(child),
					quote_arg(&pidfile.path().to_string_lossy()),
					quote_arg(&gate.to_string_lossy())
				),
				..Default::default()
			},
			None,
			CancelToken::default(),
		)
		.await
		.expect("start external background child");
	assert_eq!(started.exit_code, Some(0));
	let pid = loop {
		if let Ok(pid) = fs::read_to_string(pidfile.path())
			.unwrap_or_default()
			.trim()
			.parse::<i32>()
		{
			break pid;
		}
		time::sleep(Duration::from_millis(20)).await;
	};
	assert!(pid > 0);
	let _released = release_gate(&gate);

	// No calls to the shell (including the live-job counter) until this
	// child has exited and its parent has reaped it. Waits as long as that
	// takes: a child never reaped hangs the test until the runner's timeout.
	loop {
		// SAFETY: signal 0 only probes this pid's existence.
		if unsafe { libc::kill(pid, 0) } == -1 {
			let err = io::Error::last_os_error();
			assert_eq!(err.raw_os_error(), Some(libc::ESRCH), "probe child: {err}");
			break;
		}
		time::sleep(Duration::from_millis(20)).await;
	}

	assert_eq!(shell.live_background_job_count().await, 0);

	let waited = shell
		.run(
			ShellRunOptions { command: "wait \"$pid\"".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("wait for already-reaped child");
	assert_eq!(waited.exit_code, Some(7));
}

/// A short-lived stage of a background pipeline must be reaped even if
/// another stage is still running. The pipeline's last-stage status must
/// remain available to `wait` after both children have been reaped.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn persistent_shell_reaps_early_exiting_background_pipeline_stage() {
	let _guard = shell_test_lock().lock().await;
	let shell = Shell::new(None);
	let first_pidfile = tempfile::NamedTempFile::new().expect("pipeline pidfile");
	let last_pidfile = tempfile::NamedTempFile::new().expect("last stage pidfile");
	// `$!` names the job for `wait`; each stage reports its OS pid itself.
	// The first stage's `sleep 600` (`testkit::child::LIFETIME`) outlives the
	// test runner's bound, so only the test ends it. The last stage exits
	// once the test releases `gate`, after the run has returned.
	let gates = tempfile::tempdir().expect("gate directory");
	let gate = gates.path().join("gate");
	gate_fifo(&gate);
	let first = format!("echo $$ > \"$1\"; exec {} 600", crate::testkit::child::on_path("sleep"));
	let last = "echo $$ > \"$1\"; read _ < \"$2\"; exit 9";
	let command = format!(
		"/bin/sh -c {} _ {} | /bin/sh -c {} _ {} {} >/dev/null 2>&1 & pid=$!",
		quote_arg(&first),
		quote_arg(&first_pidfile.path().to_string_lossy()),
		quote_arg(last),
		quote_arg(&last_pidfile.path().to_string_lossy()),
		quote_arg(&gate.to_string_lossy())
	);
	let started = shell
		.run(ShellRunOptions { command, ..Default::default() }, None, CancelToken::default())
		.await
		.expect("start background pipeline");
	assert_eq!(started.exit_code, Some(0));
	let recorded = |pidfile: &std::path::Path| {
		let pidfile = pidfile.to_path_buf();
		async move {
			loop {
				if let Ok(pid) = fs::read_to_string(&pidfile)
					.unwrap_or_default()
					.trim()
					.parse::<i32>()
				{
					break pid;
				}
				time::sleep(Duration::from_millis(20)).await;
			}
		}
	};
	let last_pid = recorded(last_pidfile.path()).await;
	assert!(last_pid > 0);
	let first_pid = recorded(first_pidfile.path()).await;
	assert_ne!(first_pid, last_pid, "pipeline stages need distinct pids");
	let _released = release_gate(&gate);

	// A zombie still responds to signal 0. The last stage must disappear
	// while the first is alive, without another shell/tool invocation. Waits
	// as long as that takes (a stage never reaped hangs the test until the
	// runner's timeout).
	loop {
		// SAFETY: signal 0 only probes this pid's existence.
		if unsafe { libc::kill(last_pid, 0) } == -1 {
			let err = io::Error::last_os_error();
			assert_eq!(err.raw_os_error(), Some(libc::ESRCH), "probe child: {err}");
			break;
		}
		time::sleep(Duration::from_millis(20)).await;
	}
	// SAFETY: signal 0 only probes the other child, which must still be
	// running for this to prove independent reaping.
	assert_eq!(unsafe { libc::kill(first_pid, 0) }, 0, "first stage exited too soon");
	// SAFETY: end only this test-owned sleep so the final wait is prompt.
	assert_eq!(unsafe { libc::kill(first_pid, libc::SIGTERM) }, 0);

	let waited = shell
		.run(
			ShellRunOptions { command: "wait \"$pid\"".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("wait for background pipeline");
	assert_eq!(waited.exit_code, Some(9), "wait must report the pipeline's last stage");
}

/// `exit` and errexit end the command, not the session: later runs keep
/// the variables and functions set before them. Errexit itself ends with
/// the command that turned it on.
#[tokio::test(flavor = "multi_thread")]
async fn exit_and_errexit_keep_session_state() {
	let _guard = shell_test_lock().lock().await;
	let shell = Shell::new(None);
	let exit_code = async |command: &str| {
		shell
			.run(
				ShellRunOptions { command: command.into(), ..Default::default() },
				None,
				CancelToken::default(),
			)
			.await
			.expect("run")
			.exit_code
	};
	let state_intact = "test \"$PI_KEPT\" = kept && pi_kept_fn";

	let set_state = "set -e; PI_KEPT=kept; pi_kept_fn() { true; }; false; true";
	assert_eq!(exit_code(set_state).await, Some(1), "errexit stops the command");
	assert_eq!(exit_code(state_intact).await, Some(0), "state lost after errexit");
	assert_eq!(exit_code("false; true").await, Some(0), "errexit carried into a later command");
	assert_eq!(exit_code("exit 3").await, Some(3));
	assert_eq!(exit_code(state_intact).await, Some(0), "state lost after exit");
}

/// A command's `set -e` holds across every run of its segmented chain, and
/// the next command starts without it; the result says what the command left
/// behind (errexit on, another directory).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn errexit_and_cd_last_one_segmented_command() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("minimizer directory");
	let minimizer = printf_minimizer(&root.path().join("minimizer.toml"), None);
	let shell = Shell::new(Some(ShellOptions { minimizer: Some(minimizer), ..Default::default() }));
	let start = root.path().to_string_lossy().into_owned();
	let run = async |command: String| {
		let options = ShellRunOptions { command, cwd: Some(start.clone()), ..Default::default() };
		shell
			.run(options, None, CancelToken::default())
			.await
			.expect("run")
	};
	let repeated = format!("printf '{}'", "hello\\n".repeat(200));

	let left = run(format!("{repeated}; set -e; cd /; false; {repeated}")).await;
	let filter = left.minimized.as_ref().map(|m| m.filter.as_str());
	assert_eq!(filter, Some("chain"), "the command must run segment by segment");
	assert_eq!((left.exit_code, left.moved_cwd, left.errexit), (Some(1), true, true));

	let fresh = run(format!("{repeated}; false; {repeated}")).await;
	assert_eq!((fresh.exit_code, fresh.moved_cwd, fresh.errexit), (Some(0), false, false));
}

/// An EXIT trap belongs to one run, while signal traps persist in the session.
#[tokio::test(flavor = "multi_thread")]
async fn exit_trap_fires_once_per_session_run() {
	async fn run(shell: &mut ShellSessionCore, command: &str) -> (i32, String) {
		let output = tempfile::tempfile().expect("capture file");
		let result = shell
			.run_test(command, &TestStdio::null().stdout(&output))
			.await
			.expect("run");
		(exit_code(&result), read_capture(&output))
	}

	let mut shell = default_session().await;
	assert_eq!(
		run(&mut shell, "trap 'echo E' EXIT; trap 'echo T' USR1; echo a").await,
		(0, "a\nE\n".into())
	);
	assert_eq!(
		run(&mut shell, "trap -p EXIT; trap -p USR1; echo b").await,
		(0, "trap -- 'echo T' SIGUSR1\nb\n".into())
	);
	assert_eq!(run(&mut shell, "echo c").await, (0, "c\n".into()));
	assert_eq!(run(&mut shell, "echo d").await, (0, "d\n".into()));
	assert_eq!(run(&mut shell, "trap 'echo N' EXIT; echo e").await, (0, "e\nN\n".into()));
	assert_eq!(run(&mut shell, "echo f").await, (0, "f\n".into()));

	let mut shell = default_session().await;
	assert_eq!(run(&mut shell, "trap 'echo X' EXIT; exit 3").await, (3, "X\n".into()));
	assert_eq!(run(&mut shell, "echo g").await, (0, "g\n".into()));
	assert_eq!(run(&mut shell, "trap 'echo F' EXIT; f() { exit 3; }; f").await, (3, "F\n".into()));
	assert_eq!(run(&mut shell, "echo h").await, (0, "h\n".into()));
}

/// A command the session's shell runs in place of itself (an external, the
/// last command of a run) leaves the shell's own signal rules once it ends,
/// and so does one whose run was cancelled while it ran (the agent's shell
/// cancels a run at each timeout): the next run ignores `kill -QUIT $$` and
/// runs its EXIT trap on `kill -TERM $$`, as with no command before or a
/// builtin, and as the real bash runs the command alone ([`real_bash`]:
/// `QUIT` ignored; with an EXIT trap, `TERM` runs it, then ends the shell,
/// 143). The cancelled command makes a file once it runs, and the run is
/// cancelled once the file exists.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_command_run_in_place_leaves_the_shells_signal_rules() {
	async fn run(shell: &mut ShellSessionCore, command: &str) -> (i32, String) {
		let output = tempfile::tempfile().expect("capture file");
		let result = shell
			.run_test(command, &TestStdio::null().stdout(&output))
			.await
			.expect("run");
		(exit_code(&result), read_capture(&output))
	}
	/// Run `command`, which makes `ready` once it runs, and cancel the run
	/// once `ready` exists: its status.
	async fn cancelled(shell: &mut ShellSessionCore, command: &str, ready: &std::path::Path) -> i32 {
		let token = CancellationToken::new();
		let canceller = tokio::spawn({
			let (token, ready) = (token.clone(), ready.to_owned());
			async move {
				while !ready.exists() {
					time::sleep(Duration::from_millis(5)).await;
				}
				token.cancel();
			}
		});
		let result = shell
			.run_test_with(command, &TestStdio::null(), token)
			.await
			.expect("run");
		canceller.await.expect("the canceller");
		assert!(result.cancelled, "{command}: the run was cancelled");
		exit_code(&result)
	}

	let cases: [(&str, (i32, &str)); 2] = [
		("kill -QUIT $$; echo alive", (0, "alive\n")),
		("trap 'echo x' EXIT; kill -TERM $$; echo after", (143, "x\n")),
	];
	for (command, expected) in cases {
		if let Some(theirs) = real_bash(command) {
			assert_eq!((theirs.0, theirs.1.as_str()), expected, "the real bash: {command}");
		}
	}
	let dir = tempfile::tempdir().expect("a directory for the ready file");
	let ready = dir.path().join("ready");
	let runs_on = format!(
		"'{}' -c ': > \"$1\"; exec \"$2\" 30' sh '{}' '{}'",
		test_executable("sh").display(),
		ready.display(),
		test_executable("sleep").display()
	);
	let external = test_executable("true").display().to_string();
	let firsts = [None, Some("echo builtin"), Some(external.as_str()), Some(runs_on.as_str())];
	for first in firsts {
		for (command, (status, stdout)) in cases {
			let mut shell = default_session().await;
			match first {
				Some(first) if first == runs_on => {
					let _ = std::fs::remove_file(&ready);
					assert_eq!(cancelled(&mut shell, first, &ready).await, 143, "{first}");
				},
				Some(first) => assert_eq!(run(&mut shell, first).await.0, 0, "{first}"),
				None => {},
			}
			assert_eq!(
				run(&mut shell, command).await,
				(status, stdout.into()),
				"after {first:?}: {command}"
			);
		}
	}
}

/// `command` as the real bash 5.2 or later runs it alone (`bash -c`, with
/// `$PI_TEST_REAL_BASH` or `/bin/bash`): its status, 128 + n for a death by
/// signal n, and its standard output. `None` where there is no such bash,
/// which it says (`UNCOMPARED:`).
#[cfg(unix)]
fn real_bash(command: &str) -> Option<(i32, String)> {
	let bash = std::env::var_os("PI_TEST_REAL_BASH")
		.filter(|path| !path.is_empty())
		.unwrap_or_else(|| "/bin/bash".into());
	let version = std::process::Command::new(&bash).arg("--version").output();
	let first = version.as_ref().map_or_else(
		|err| err.to_string(),
		|out| {
			String::from_utf8_lossy(&out.stdout)
				.lines()
				.next()
				.unwrap_or_default()
				.to_owned()
		},
	);
	let found = first.split("version ").nth(1).and_then(|v| {
		let mut numbers = v.split(|c: char| !c.is_ascii_digit());
		Some((numbers.next()?.parse::<u32>().ok()?, numbers.next()?.parse::<u32>().ok()?))
	});
	if found.is_none_or(|v| v < (5, 2)) {
		let test = std::thread::current().name().unwrap_or_default().to_owned();
		eprintln!("UNCOMPARED: {test}: {} is not bash 5.2 or later ({first})", bash.display());
		return None;
	}
	let out = std::process::Command::new(&bash)
		.args(["-c", command])
		.stdin(std::process::Stdio::null())
		.output()
		.expect("run the real bash");
	let status = out
		.status
		.code()
		.unwrap_or_else(|| 128 + out.status.signal().unwrap_or_default());
	Some((status, String::from_utf8_lossy(&out.stdout).into_owned()))
}

/// A session's shell runs in its host's process (the agent's bash tool in
/// omp), so a signal it dies of ends the run, never the host: `kill -TERM
/// $$`, `kill -INT $$` and an `INT` death after the EXIT trap each end the
/// run with 128 + the signal's number, as the real bash's process would
/// end, and the same session runs the next command. Only the process
/// shell's entry (`process::Exit::end`, `omp bash`) ends its process by the
/// signal. This test's own process going on is the host's.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_signal_the_session_shell_dies_of_ends_the_run_not_the_host() {
	async fn run(shell: &mut ShellSessionCore, command: &str) -> (i32, String) {
		let output = tempfile::tempfile().expect("capture file");
		let result = shell
			.run_test(command, &TestStdio::null().stdout(&output))
			.await
			.expect("run");
		(exit_code(&result), read_capture(&output))
	}

	let mut shell = default_session().await;
	for (command, ended) in [
		("kill -TERM $$; echo after", (143, "")),
		("kill -INT $$; echo after", (130, "")),
		("trap 'echo x' EXIT; kill -INT $$; echo after", (130, "x\n")),
	] {
		assert_eq!(run(&mut shell, command).await, (ended.0, ended.1.into()), "{command}");
		if let Some(theirs) = real_bash(command) {
			assert_eq!((theirs.0, theirs.1.as_str()), ended, "the real bash: {command}");
		}
		assert_eq!(run(&mut shell, "echo alive").await, (0, "alive\n".into()), "after {command}");
	}
}

/// `Shell::pids` reports the in-flight run's live external children without
/// waiting on the session lock that the running command holds, and goes
/// empty once the run returns — including through cancellation.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn pids_reports_in_flight_children_until_run_returns() {
	let _guard = shell_test_lock().lock().await;
	let shell = Arc::new(Shell::new(None));
	assert!(shell.pids().is_empty(), "no run in flight");

	// The bare `sleep` builtin runs in-process; use the external binary.
	let sleep = test_executable("sleep");
	let run = tokio::spawn({
		let shell = shell.clone();
		async move {
			shell
				.run(
					ShellRunOptions {
						command: format!("'{}' 30", sleep.display()),
						..Default::default()
					},
					None,
					CancelToken::default(),
				)
				.await
		}
	});

	let pids = loop {
		let pids = shell.pids();
		if !pids.is_empty() {
			break pids;
		}
		time::sleep(Duration::from_millis(10)).await;
	};
	assert_eq!(pids.len(), 1, "exactly the sleep child: {pids:?}");
	let child = proctree::Process::from_pid(pids[0]).expect("reported pid is alive");
	assert_eq!(child.status(), proctree::ProcessStatus::Running);

	shell.abort().await;
	// Returns either on the abort (`cancelled`) or at the sleep's own end.
	let result = run.await.expect("run task").expect("run result");
	assert!(result.cancelled, "run was aborted");
	assert!(shell.pids().is_empty(), "pids cleared once the run returns");
}

/// Run `command` on `shell`, which must succeed; its output.
async fn run_ok(shell: &Shell, command: &str) -> String {
	let (tx, rx) = flume::unbounded();
	let result = shell
		.run(
			ShellRunOptions { command: command.into(), ..Default::default() },
			Some(tx),
			CancelToken::default(),
		)
		.await
		.expect("run");
	assert_eq!(result.exit_code, Some(0), "{command}");
	rx.drain().collect()
}

/// Start `command` on `shell`, then hold the run until `gate` exists;
/// returns once it is held.
#[cfg(unix)]
async fn run_held(shell: &Arc<Shell>, command: &str, gate: &Path) -> JoinHandle<String> {
	let started = gate.with_extension("started");
	let owner = tokio::spawn({
		let shell = shell.clone();
		let command = format!(
			"{command}; : > {}; while [ ! -e {} ]; do sleep 0.01; done",
			quote_arg(&started.to_string_lossy()),
			quote_arg(&gate.to_string_lossy())
		);
		async move { run_ok(&shell, &command).await }
	});
	exists(&started).await;
	owner
}

/// Open `gate` and wait for the run [`run_held`] holds on it to end.
#[cfg(unix)]
async fn release_held(owner: JoinHandle<String>, gate: &Path) {
	fs::write(gate, "").expect("open gate");
	owner.await.expect("held command task");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn busy_fork_keeps_its_own_units_after_adoption() {
	let _guard = shell_test_lock().lock().await;
	let dir = tempfile::tempdir().unwrap();
	let gate = dir.path().join("release-root");
	let shell = Arc::new(Shell::new(None));
	let launch = || ShellRunOptions {
		command: "/bin/sleep 15 & pid=$!".into(),
		observe_jobs: true,
		..Default::default()
	};
	let [source]: [crate::units::UnitInfo; 1] = shell
		.run(launch(), None, CancelToken::default())
		.await
		.unwrap()
		.jobs
		.try_into()
		.unwrap();
	let held = run_held(&shell, ":", &gate).await;
	let fork = shell.fork();
	let [branch]: [crate::units::UnitInfo; 1] = fork
		.run(launch(), None, CancelToken::default())
		.await
		.unwrap()
		.jobs
		.try_into()
		.unwrap();
	assert_eq!(source.token, branch.token, "separate shells allocate independently");
	assert_ne!(source.pid, branch.pid);
	assert!(shell.adopt(&fork));
	assert!(fork.cancel_job(branch.token));
	let waited = fork
		.run(
			ShellRunOptions { command: "wait \"$pid\"".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.unwrap();
	assert!(waited.exit_code.is_some_and(|s| s > 128));
	assert!(fork.job_exit(branch.token).is_some());
	assert!(shell.job_exit(source.token).is_none());
	assert!(shell.cancel_job(source.token), "the busy source can control its own unit");
	release_held(held, &gate).await;
}

/// A fork taken while a command runs starts from the state that command
/// started from (variables, functions, cwd), without waiting for it; what the
/// fork sets stays in the fork; sibling forks draw different `$RANDOM`s.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn fork_starts_from_the_state_before_the_running_command() {
	let _guard = shell_test_lock().lock().await;
	let dir = tempfile::tempdir().expect("scratch directory");
	let dir_path = dir.path().canonicalize().expect("canonical dir");
	let gate = dir_path.join("gate");
	let shell = Arc::new(Shell::new(None));
	run_ok(
		&shell,
		&format!(
			"PI_FORK_VAR=before; pi_fork_fn() {{ printf 'fn:%s' \"$1\"; }}; cd {}; RANDOM=7",
			quote_arg(&dir_path.to_string_lossy())
		),
	)
	.await;

	let owner = run_held(&shell, "PI_FORK_VAR=during", &gate).await;
	let fork = shell.fork();
	// A fork that waited for the running command would wait for the gate this
	// test opens only after it, and hang until the runner's bound.
	let seen = run_ok(
		&fork,
		"printf '%s|%s|%s' \"$PI_FORK_VAR\" \"$(pi_fork_fn x)\" \"$PWD\"; PI_FORK_VAR=fork",
	)
	.await;
	assert_eq!(seen, format!("before|fn:x|{}", dir_path.display()));
	let random = "echo $RANDOM $RANDOM $RANDOM";
	assert_ne!(run_ok(&shell.fork(), random).await, run_ok(&shell.fork(), random).await);

	release_held(owner, &gate).await;
	assert_eq!(run_ok(&shell, "printf %s \"$PI_FORK_VAR\"").await, "during");
}

/// A fork of a busy shell leaves the jobs that shell still runs out of its
/// listings. Named, they say whose they are; the fork cannot wait for them
/// and can signal only one that is a program.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn fork_hides_the_jobs_the_busy_shell_still_runs() {
	let _guard = shell_test_lock().lock().await;
	let dir = tempfile::tempdir().unwrap();
	let gate = dir.path().join("release");
	let shell = Arc::new(Shell::new(None));
	run_ok(&shell, "serve() { sleep 60; }; serve api & /bin/sleep 60 &").await;
	let owner = run_held(&shell, ":", &gate).await;
	for (command, expected) in [
		("jobs; jobs -l; emulate zsh; jobs; jobs -p; jobs -r; echo end", "end\n"),
		("jobs %1 | grep -c 'Running .* &  (from another session)$'", "1\n"),
		("sleep 9 & jobs | grep -c Running; jobs | grep -c another; kill $!", "1\n0\n"),
		(
			"m=$(wait %1 2>&1; wait $! 2>&1); echo \"$m\" | grep -c 'it runs in another session$'",
			"2\n",
		),
		("wait %1 2> /dev/null; echo $?", "127\n"),
		("wait $! 2> /dev/null; echo $?", "127\n"),
		("wait -n %1 2> /dev/null; echo $?", "127\n"),
		("wait -n; echo $?", "127\n"),
		("jobs -p; jobs -r; jobs -s; echo end", "end\n"),
		("(exit 3) & for pid in $(jobs -p); do wait $pid; echo $?; done", "3\n"),
		("emulate zsh; : & disown %3; echo $?", "0\n"),
		// Its own job is all a plain `wait` waits for, without a complaint.
		("(exit 3) & wait; echo $?", "0\n"),
		("kill %1 2> /dev/null; echo $?", "1\n"),
		("kill -0 %2 && kill -0 $! && kill %2; echo $?", "0\n"),
	] {
		let seen = time::timeout(Duration::from_secs(5), run_ok(&shell.fork(), command))
			.await
			.unwrap_or_else(|_| panic!("{command} hung"));
		assert_eq!(seen, expected, "{command}");
	}
	release_held(owner, &gate).await;
	assert_eq!(run_ok(&shell, "wait %2; echo $?; kill %1; wait %1; echo $?").await, "143\n143\n");
}

/// A fork follows the busy shell's jobs while it runs, and that shell's end.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn fork_sees_jobs_that_end_while_it_runs() {
	let _guard = shell_test_lock().lock().await;
	let dir = tempfile::tempdir().unwrap();
	let gate = dir.path().join("release");
	let shell = Arc::new(Shell::new(None));
	let cwd = quote_arg(&dir.path().to_string_lossy());
	run_ok(
		&shell,
		&format!("cd {cwd}; (while [ ! -e go ]; do sleep 0.01; done; exit 3) & /bin/sleep 60 &"),
	)
	.await;
	let owner = run_held(&shell, ":", &gate).await;
	let fork = shell.fork();
	let poll = async |command: &str| {
		time::timeout(Duration::from_secs(5), run_ok(&fork, command))
			.await
			.expect("the job never ended for the fork")
	};
	let seen =
		poll("jobs; : > go; until jobs | grep -q 'Exit 3'; do sleep 0.01; done; wait %1; echo $?")
			.await;
	assert_eq!(seen, "3\n");
	release_held(owner, &gate).await;
	drop(shell);
	let lost = poll("until jobs | grep -q 'sleep 60'; do sleep 0.01; done; wait %2; echo $?").await;
	assert_eq!(lost, "137\n");
}

/// A fork of a fork follows a job from the shell that runs it, not from the
/// idle fork between them.
#[tokio::test(flavor = "multi_thread")]
async fn nested_fork_follows_the_shell_that_runs_the_job() {
	let _guard = shell_test_lock().lock().await;
	let dir = tempfile::tempdir().unwrap();
	let shell = Shell::new(None);
	let cwd = quote_arg(&dir.path().to_string_lossy());
	run_ok(
		&shell,
		&format!(
			"cd {cwd}; serve() {{ while [ ! -e go ]; do sleep 0.01; done; return 3; }}; serve &"
		),
	)
	.await;
	let fork = shell.fork();
	assert_eq!(run_ok(&fork, "jobs").await, "");
	let nested = fork.fork();
	let seen = time::timeout(
		Duration::from_secs(5),
		run_ok(
			&nested,
			"jobs; : > go; until jobs | grep -q 'Exit 3 .*  (from another session)$'; do sleep 0.01; \
			 done; wait %1; echo $?",
		),
	)
	.await
	.expect("the job never ended for the nested fork");
	assert_eq!(seen, "3\n");
	assert_eq!(run_ok(&shell, "wait %1; echo $?").await, "3\n");
}

/// A job that ends while the shell is busy has ended in the next fork too,
/// with its status, whether or not the running command waited for it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn fork_sees_jobs_that_ended_during_the_running_command() {
	let _guard = shell_test_lock().lock().await;
	let dir = tempfile::tempdir().unwrap();
	let gate = dir.path().join("release");
	let shell = Arc::new(Shell::new(None));
	let cwd = quote_arg(&dir.path().to_string_lossy());
	let wait_for_go = "while [ ! -e go ]; do sleep 0.01; done";
	run_ok(&shell, &format!("cd {cwd}; ({wait_for_go}; exit 3) & ({wait_for_go}; exit 4) &")).await;
	let owner = run_held(
		&shell,
		"set_by_owner=1; : > go; wait %2; while [ \"$(jobs -r)\" ]; do :; done",
		&gate,
	)
	.await;
	let seen =
		run_ok(&shell.fork(), "jobs -r; wait %1; echo $?; wait %2; echo $? ${set_by_owner-unset}")
			.await;
	release_held(owner, &gate).await;
	assert_eq!(seen, "3\n4 unset\n");
	assert_eq!(run_ok(&shell, "wait %1; echo $?").await, "3\n");
}

/// `adopt` carries what a fork of a busy shell set back into it: forks taken
/// afterwards see it at once, the shell takes it when its command ends, a
/// name both changed keeps the value of the command that ended last, and the
/// working directory stays the shell's.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn adopt_carries_a_fork_back_and_the_last_command_to_end_wins() {
	let _guard = shell_test_lock().lock().await;
	let dir = tempfile::tempdir().expect("scratch directory");
	let dir_path = dir.path().canonicalize().expect("canonical dir");
	fs::create_dir(dir_path.join("sub")).expect("subdirectory");
	let gate = dir_path.join("gate");
	let shell = Arc::new(Shell::new(None));
	let setup = format!("cd {}; PI_A=base; PI_B=base", quote_arg(&dir_path.to_string_lossy()));
	run_ok(&shell, &setup).await;

	let owner = run_held(&shell, "PI_B=owner", &gate).await;
	let fork = shell.fork();
	run_ok(&fork, "PI_A=fork; PI_B=fork; pi_fn() { printf fn; }; cd sub").await;
	assert!(shell.adopt(&fork));
	let read = "printf '%s|%s|%s|%s' \"$PI_A\" \"$PI_B\" \"$(pi_fn)\" \"$PWD\"";
	let cwd = dir_path.display();
	assert_eq!(run_ok(&shell.fork(), read).await, format!("fork|fork|fn|{cwd}"));

	release_held(owner, &gate).await;
	assert_eq!(run_ok(&shell, read).await, format!("fork|owner|fn|{cwd}"));

	let fork = shell.fork();
	run_ok(&fork, "PI_B=late").await;
	assert!(shell.adopt(&fork));
	assert_eq!(run_ok(&shell, "printf %s \"$PI_B\"").await, "late");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_minimizer_trace_spans_submissions_without_early_completion() {
	use crate::bash::{
		event::NodeKind,
		trace::{RunTrace, history::HistoryData},
	};
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("trace chain directory");
	let mut gate = crate::testkit::child::Gate::new();
	let gate_link = root.path().join("gate");
	gate.link(&gate_link);
	let minimizer = printf_minimizer(&root.path().join("minimizer.toml"), None);
	let repeated = format!("printf '{}'", "hello\\n".repeat(200));
	let gate_command = format!(
		"/bin/sh -c '{}' 3< {}",
		crate::testkit::child::AWAIT_GATE,
		quote_arg(&gate_link.to_string_lossy())
	);
	let command =
		format!("{repeated}; {gate_command}; {repeated}; false && printf skipped; {repeated}; false");
	let trace = Arc::new(RunTrace::new(command.as_str()));
	let shell = Shell::new(Some(ShellOptions { minimizer: Some(minimizer), ..Default::default() }));
	let (tx, rx) = flume::unbounded::<String>();
	let options = ShellRunOptions {
		command: command.clone(),
		trace: Some(trace.clone()),
		..Default::default()
	};
	let probe = async {
		loop {
			let snapshot = trace.snapshot();
			if snapshot.history.iter().any(|entry| entry.segment == Some(1)
				&& matches!(&entry.data, HistoryData::CmdExpanded { argv, .. } if argv.first().is_some_and(|arg| arg.as_slice() == b"/bin/sh")))
			{
				assert_eq!(snapshot.status, None, "first segment RunEnd cannot end the logical call");
				assert!(snapshot.history.iter().any(|entry| entry.segment == Some(0)
					&& matches!(entry.data, HistoryData::RunEnd { status: 0 }) && !entry.logical_end));
				gate.open();
				break;
			}
			tokio::task::yield_now().await;
		}
	};
	let (result, ()) = tokio::join!(shell.run(options, Some(tx), CancelToken::default()), probe);
	let result = result.expect("real segmented run");
	assert_eq!(result.exit_code, Some(1));
	assert_eq!(rx.drain().collect::<String>(), "hello\n".repeat(600));
	let minimized = result
		.minimized
		.expect("segmentation/minimization stays active");
	assert_eq!(minimized.filter, "chain");
	assert_eq!(minimized.text, "HI\n".repeat(600));
	let snapshot = trace.snapshot();
	assert_eq!(snapshot.status, Some(1));
	let output: String = snapshot
		.history
		.iter()
		.filter_map(|entry| match &entry.data {
			HistoryData::Output { text, .. } => Some(String::from_utf8_lossy(text).into_owned()),
			_ => None,
		})
		.collect();
	assert_eq!(output, "hello\n".repeat(600));
	let mut source_offsets = std::collections::HashSet::new();
	for entry in &snapshot.history {
		if matches!(entry.data, HistoryData::Output { .. }) {
			let unit = &snapshot.units[entry.u.expect("exact segment unit") as usize];
			let node = &unit.nodes[entry.n.expect("exact segment producer") as usize];
			let at = unit.at.expect("AST-planned source location") as usize;
			assert_eq!(
				&command.as_bytes()[at + node.lo as usize..at + node.hi as usize],
				repeated.as_bytes()
			);
			source_offsets.insert(at);
		}
	}
	assert_eq!(
		source_offsets.len(),
		3,
		"identical repeated commands before and after a skipped operand have distinct authoritative \
		 spans"
	);
	let boundaries: Vec<_> = snapshot
		.history
		.iter()
		.filter(|entry| {
			matches!(entry.data, HistoryData::RunEnd { .. }) && entry.vpid == snapshot.root_vpid
		})
		.collect();
	assert_eq!(
		boundaries.len(),
		6,
		"skipped && operand is never submitted, but later semicolon operands continue"
	);
	assert!(boundaries[..5].iter().all(|entry| !entry.logical_end));
	assert!(boundaries[5].logical_end);
	assert_eq!(boundaries[5].logical_status, Some(1));
	assert_eq!(snapshot.history.first().unwrap().t_ns, 0);
	assert!(
		snapshot
			.history
			.windows(2)
			.filter(|entries| entries[0].segment != entries[1].segment)
			.all(|entries| entries[1].t_ns >= entries[0].t_ns),
		"actual segment transitions share one measured clock"
	);
	assert!(
		snapshot.history.iter().any(|entry| entry.segment == Some(3)
			&& matches!(entry.data, HistoryData::CmdEnd { status: 1, .. })
			&& entry.n.zip(entry.u).is_some_and(|(n, u)| {
				let unit = &snapshot.units[u as usize];
				let node = &unit.nodes[n as usize];
				node.k == NodeKind::Simple
					&& unit.at.is_some_and(|at| {
						&command.as_bytes()
							[at as usize + node.lo as usize..at as usize + node.hi as usize]
							== b"false"
					})
			})),
		"known brace wrapper maps false back to its original bytes"
	);
	assert!(!snapshot.history.iter().any(|entry| matches!(&entry.data,
		HistoryData::CmdExpanded { argv, .. } if argv.iter().any(|arg| arg.as_slice() == b"skipped"))));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_false_and_printf_skips_second_and_returns_nonzero() {
	let root = unique_temp_dir("false-and");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	let (result, output) =
		run_command_capture("false && printf skipped", None, Some(minimizer), CancelToken::default())
			.await;
	let _ = std::fs::remove_dir_all(&root);
	assert_eq!(result.exit_code, Some(1));
	assert!(!result.cancelled);
	assert!(!result.timed_out);
	assert_eq!(output, "");
	// `false && printf` short-circuits: nothing is rewritten, so a no-op
	// chain must surface no minimizer telemetry (None).
	assert!(result.minimized.is_none(), "chain noop must not surface telemetry");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_false_semicolon_printf_continues_and_returns_last_code() {
	let root = unique_temp_dir("false-semi");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	let expected = "hello\n".repeat(200);
	let command = format!("false ; printf '{}'", "hello\\n".repeat(200));
	let (result, output) =
		run_command_capture(&command, None, Some(minimizer), CancelToken::default()).await;
	let _ = std::fs::remove_dir_all(&root);
	let minimized = result.minimized.expect("long output should be minimized");
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(output, expected);
	assert_eq!(minimized.filter, "chain");
	assert_eq!(minimized.original_text, expected);
	assert_eq!(minimized.text, "HI\n".repeat(200));
}

/// Like jq, the built-in jq reports an input that fails and exits 0 when it
/// is not the last. Such a run is never shortened, even when the error does
/// not start a line; long successful output that only looks like an error
/// still is.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn jq_run_that_reported_an_error_is_not_minimized() {
	let root = unique_temp_dir("jq-error");
	std::fs::write(root.join("in.jsonl"), "1\n2\n3\n").expect("write input");
	let _guard = shell_test_lock().lock().await;
	let run = async |command: &str| {
		let (tx, rx) = flume::unbounded::<String>();
		let options = ShellExecuteOptions {
			command: command.to_string(),
			cwd: Some(root.to_string_lossy().into_owned()),
			// the built-in jq even when the environment turns builtins off
			session_env: Some(HashMap::from([(
				"PI_DISABLE_UUTILS_BUILTINS".to_string(),
				"0".to_string(),
			)])),
			minimizer: Some(minimizer::MinimizerOptions { enabled: Some(true), ..Default::default() }),
			..Default::default()
		};
		let result = execute_shell(options, Some(tx), CancelToken::default())
			.await
			.expect("execute_shell");
		let output: String = rx.drain().collect();
		(result, output)
	};
	let rows = r#"range(0; 200) | "row with many fields and a longer string value""#;
	// `stderr` writes no newline, so the error lands mid-line
	let failing = format!(
		r#"jq -r 'if . == 2 then "prefix" | stderr | error("boom") else {rows} end' in.jsonl"#
	);
	for command in [failing.clone(), format!("cd . && {failing}")] {
		let (result, output) = run(&command).await;
		assert_eq!(result.exit_code, Some(0), "{command}");
		assert!(output.contains("prefixjq: error (at in.jsonl:2): boom"), "{command}: {output:?}");
		assert!(result.minimized.is_none(), "{command}: {:?}", result.minimized);
		// Without the reported error the jq filter would shorten this capture.
		let filtered = minimizer::apply(&failing, &output, 0, &minimizer::MinimizerConfig {
			enabled: true,
			..Default::default()
		});
		assert!(filtered.changed, "{command}");
	}
	for value in ["Error: expected user data", "jq: error is data"] {
		let command = format!(r#"jq -nr 'range(0; 1000) | "{value}"'"#);
		let (result, _) = run(&command).await;
		assert_eq!(result.exit_code, Some(0), "{command}");
		assert!(result.minimized.is_some(), "{command} is shortened");
	}
	let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_cd_tmp_and_pwd_persists_state_across_segments() {
	let root = unique_temp_dir("cwd");
	let tmp_dir = root.join("tmp");
	std::fs::create_dir_all(&tmp_dir).expect("create nested tmp dir");
	let settings_path = root.join("minimizer.toml");
	std::fs::write(
		&settings_path,
		r#"
schema_version = 1

[filters.pwd]
match_command = "^pwd$"
replace = [{ pattern = "^.+$", replacement = "PWD" }]
"#,
	)
	.expect("write settings");
	let minimizer = minimizer::MinimizerOptions {
		enabled: Some(true),
		settings_path: Some(settings_path.to_string_lossy().into_owned()),
		..Default::default()
	};

	let expected = format!("{}\n", tmp_dir.display());
	let (result, output) =
		run_command_capture("cd tmp && pwd", Some(&root), Some(minimizer), CancelToken::default())
			.await;
	let _ = std::fs::remove_dir_all(&root);
	assert!(result.minimized.is_none(), "short pwd output must not be minimized");
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(output, expected);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn whole_command_exceeding_capture_cap_streams_raw_without_minimized() {
	let root = unique_temp_dir("whole-cap");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), Some(1024));
	let (result, output) =
		run_command_capture("printf '%1200s' x", None, Some(minimizer), CancelToken::default()).await;
	let _ = std::fs::remove_dir_all(&root);
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(output.len(), 1200);
	assert!(output.ends_with('x'));
	// Output exceeded the capture cap: streamed raw and never buffered, so
	// nothing was minimized. `minimized` must be absent (not a `too-large`
	// result with empty `text`, which would mislead presence-keyed
	// consumers).
	assert!(result.minimized.is_none());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_printf_chain_preserves_raw_original_text() {
	let root = unique_temp_dir("minimizer");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	let hello = "hello\n".repeat(200);
	let world = "world\n".repeat(200);
	let command =
		format!("printf '{}' ; printf '{}'", "hello\\n".repeat(200), "world\\n".repeat(200));
	let (result, output) =
		run_command_capture(&command, None, Some(minimizer), CancelToken::default()).await;
	let _ = std::fs::remove_dir_all(&root);
	let minimized = result.minimized.expect("long output should be minimized");
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(output, format!("{hello}{world}"));
	assert_eq!(minimized.filter, "chain");
	assert_eq!(minimized.original_text, format!("{hello}{world}"));
	assert_eq!(minimized.text, format!("{}{}", "HI\n".repeat(200), world));
	assert_eq!(minimized.input_bytes, (hello.len() + world.len()) as u32);
	assert_eq!(minimized.output_bytes, ("HI\n".repeat(200).len() + world.len()) as u32);
}

/// Regression: a quoted here-doc followed by another command must execute
/// instead of failing with "unterminated here document". The minimizer's
/// segmented runner used to rebuild each segment by re-printing the parsed
/// AST, which re-emitted the `<<'PY'` close tag as the quoted `'PY'` — an
/// invalid delimiter that left the body unterminated. Here-doc-bearing
/// commands now bail out of segmentation and run whole via the single path.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn quoted_heredoc_in_chain_runs_via_single_path() {
	let root = unique_temp_dir("heredoc-chain");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	let (result, output) = run_command_capture(
		"cat <<'PY'\nhello $USER\nPY\nprintf 'after\\n'",
		None,
		Some(minimizer),
		CancelToken::default(),
	)
	.await;
	let _ = std::fs::remove_dir_all(&root);
	assert_eq!(result.exit_code, Some(0));
	// Quoted delimiter keeps the body literal ($USER unexpanded) and the
	// trailing command still runs in order.
	assert_eq!(output, "hello $USER\nafter\n");
	assert!(!output.contains("unterminated"));
}

/// Regression for #23554: an EXIT trap set in a chain, directly or through
/// `command` / `builtin`, runs after the whole chain, not after its segment.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn exit_trap_in_chain_runs_after_the_chain() {
	let root = unique_temp_dir("trap-chain");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	for command in [
		"trap 'echo EXIT' EXIT ; echo start ; echo end",
		"command trap 'echo EXIT' EXIT ; echo start ; echo end",
		"builtin trap 'echo EXIT' EXIT ; echo start ; echo end",
	] {
		let (result, output) =
			run_command_capture(command, None, Some(minimizer.clone()), CancelToken::default()).await;
		assert_eq!(result.exit_code, Some(0), "{command}");
		assert_eq!(output, "start\nend\nEXIT\n", "{command}");
	}
	let _ = std::fs::remove_dir_all(&root);
}

/// Regression: a `&&` / `;` chain whose later pipeline stage is a compound
/// command (`while … done`) must execute instead of failing with
/// "omp-natives:command: syntax error at end of input". The segmented chain
/// runner rebuilt each segment by re-printing the parsed AST, but only
/// validated the *first* pipeline stage — so a compound later stage was
/// reconstructed without its terminator and re-run as invalid shell. Such a
/// command now bails out of segmentation and runs whole via the single path.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn compound_stage_in_chain_runs_via_single_path() {
	let root = unique_temp_dir("compound-chain");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	let (result, output) = run_command_capture(
		"printf 'start\\n' && seq 5 | while read n; do echo \"n=$n\"; done | head -2",
		None,
		Some(minimizer),
		CancelToken::default(),
	)
	.await;
	let _ = std::fs::remove_dir_all(&root);
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(output, "start\nn=1\nn=2\n");
	assert!(!output.contains("syntax error"));
	// Ran whole (unsegmented), so nothing was minimized.
	assert!(result.minimized.is_none());
}

/// A segment that carries a file redirect is still segmented, and the
/// segment text the runner executes must carry the redirect through to the
/// shell **without losing it**.
/// `echo hidden >/dev/null` suppresses its own stdout: if the segment text
/// dropped the redirect, `hidden` would leak into the captured output.
/// Proves the segmented path is semantically sound for the
/// redirect-bearing shapes the per-stage whitelist accepts (not just
/// syntactically parseable).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_chain_with_redirect_executes_correctly() {
	let root = unique_temp_dir("redirect-chain");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	let expected = "hello\n".repeat(200);
	let command = format!("echo hidden >/dev/null && printf '{}'", "hello\\n".repeat(200));
	let (result, output) =
		run_command_capture(&command, None, Some(minimizer), CancelToken::default()).await;
	let _ = std::fs::remove_dir_all(&root);
	assert_eq!(result.exit_code, Some(0));
	// The redirect survived reconstruction: segment 1's stdout went to
	// /dev/null, so only segment 2's output is captured.
	assert!(!output.contains("hidden"), "redirect must suppress segment-1 stdout");
	assert_eq!(output, expected);
	let minimized = result.minimized.expect("long output should be minimized");
	assert_eq!(minimized.original_text, expected);
	assert_eq!(minimized.text, "HI\n".repeat(200));
	assert!(!output.contains("syntax error"));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_chain_carries_changes_to_run_variables() {
	let _guard = shell_test_lock().lock().await;
	let root = unique_temp_dir("chain-env");
	let shell = Shell::new(Some(ShellOptions {
		minimizer: Some(printf_minimizer(&root.join("minimizer.toml"), None)),
		..Default::default()
	}));
	let long = format!("printf '{}'", "hello\\n".repeat(200));
	let hello = "hello\n".repeat(200);
	let run = HashMap::from([("CI".to_owned(), "true".to_owned())]);
	// The last row needs a session that never had the variable, but the session
	// starts from the host's environment, and an agent's shell exports CI=true.
	// Clear it in the session before the rows.
	shell
		.run(
			ShellRunOptions { command: "unset CI".to_owned(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("run");
	for (env, command, expected) in [
		(Some(&run), format!("unset CI && {long}; echo \"${{CI-unset}}\""), "unset\n"),
		(Some(&run), format!("read -r CI </dev/null; {long}; echo \"[$CI]\""), "[]\n"),
		(Some(&run), format!("export CI=no; {long}; /bin/sh -c 'echo $CI'"), "no\n"),
		// The session never had the variable.
		(None, format!("{long}; echo \"${{CI-unset}}\""), "unset\n"),
	] {
		let (tx, rx) = flume::unbounded::<String>();
		let options =
			ShellRunOptions { command: command.clone(), env: env.cloned(), ..Default::default() };
		let result = shell
			.run(options, Some(tx), CancelToken::default())
			.await
			.expect("run");
		assert_eq!(rx.drain().collect::<String>(), format!("{hello}{expected}"), "{command}");
		assert!(result.minimized.is_some(), "{command}");
	}
	let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_chain_exceeding_aggregate_capture_cap_stays_raw() {
	let root = unique_temp_dir("aggregate-cap");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), Some(1024));
	let (result, output) = run_command_capture(
		"printf '%600s' x ; printf '%600s' y",
		None,
		Some(minimizer),
		CancelToken::default(),
	)
	.await;
	let _ = std::fs::remove_dir_all(&root);
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(output.len(), 1200);
	assert!(output.ends_with('y'));
	// Aggregate cap exceeded: the chain streamed its output raw and was not
	// minimized, so `minimized` is absent (not an empty-text `too-large`).
	assert!(result.minimized.is_none());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_timeout_in_first_segment_prevents_later_segments() {
	let root = unique_temp_dir("timeout");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	let (result, output) = run_command_capture(
		"sleep 1 && printf later",
		None,
		Some(minimizer),
		CancelToken::new(Some(10)),
	)
	.await;
	let _ = std::fs::remove_dir_all(&root);
	assert!(result.exit_code.is_none());
	assert!(!result.cancelled);
	assert!(result.timed_out);
	assert!(result.minimized.is_none());
	assert!(!output.contains("later"));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn segmented_cancel_in_first_segment_prevents_later_segments() {
	let root = unique_temp_dir("cancel");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	// The first segment's redirection makes `started` as the segment begins,
	// before its sleep.
	let started = root.join("started");
	let command = format!("sleep 1 > {} && printf later", quote_arg(&started.to_string_lossy()));
	let mut cancel_token = CancelToken::default();
	let abort_token = cancel_token.emplace_abort_token();
	let cancel_task = tokio::spawn(async move {
		// Only polling sees the file appear: checks 1 ms apart at first, at
		// most 20 ms apart later.
		let mut backoff = crate::testkit::Backoff::new();
		while !started.exists() {
			time::sleep(backoff.pause()).await;
		}
		abort_token.abort(AbortReason::Signal);
	});
	let (result, output) = run_command_capture_within(
		Duration::from_secs(10),
		&command,
		None,
		Some(minimizer),
		cancel_token,
	)
	.await
	.expect("the cancelled run did not end within 10 s");
	// Still waiting when the first segment never started: the run, which its
	// own sleep ends, bounds the wait.
	cancel_task.abort();
	cancel_task
		.await
		.expect("the first segment never started before the run ended");
	let _ = std::fs::remove_dir_all(&root);
	assert!(result.exit_code.is_none());
	assert!(result.cancelled);
	assert!(!result.timed_out);
	assert!(result.minimized.is_none());
	assert!(!output.contains("later"));
}
/// End-to-end verification that the embedded shell, as `create_session`
/// builds it, spawns external commands in a **separate session** from the
/// host.
///
/// It boots a real session, runs a child that prints its PID then sleeps,
/// and asks the kernel for that PID's session via `getsid(2)` while the
/// child is still alive. A child left in the host's session would report
/// `getsid(child_pid) == getsid(0)`; with `setsid` the child is its own
/// session leader (`getsid(child_pid) == child_pid`).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn embedded_external_command_runs_in_its_own_session() {
	use std::io::Read as _;

	// SAFETY: `getsid(0)` only queries the current process session; the
	// return value is checked. Inside a PID namespace (the containerized CI
	// runner) the host's session leader can live outside the namespace, so
	// `getsid(0)` legitimately reports 0 — only -1 is a real failure. The
	// child-session invariants below (own session, distinct from host) stay
	// meaningful.
	let host_sid = unsafe { libc::getsid(0) };
	assert!(host_sid >= 0, "getsid(0) failed: {}", std::io::Error::last_os_error());

	// Build the same kind of session omp-natives uses in production.
	let mut session = default_session().await;
	// The child prints its pid and waits for the test's gate, so the
	// `getsid` below reads a live process whatever the host's speed.
	let root = tempfile::tempdir().expect("gate directory");
	let mut gate = crate::testkit::child::Gate::new();
	let gate_link = root.path().join("gate");
	gate.link(&gate_link);

	// Output pipe shared between the child and a concurrent reader. The
	// reader runs on a blocking thread because pipe reads are blocking. The
	// run holds its own duplicates of the write end, so the reader sees EOF
	// once the run ends.
	let (mut reader, writer) = pipe_to_files("e2e").expect("pipe");
	let stdio = TestStdio::null().stdout(&writer).stderr(&writer);
	drop(writer);

	// (pid_tx, pid_rx) — reader task signals the test as soon as it has the
	// PID.
	let (pid_tx, pid_rx) = tokio::sync::oneshot::channel::<i32>();
	let reader_handle = tokio::task::spawn_blocking(move || {
		let mut buf = Vec::new();
		// Read just enough to capture the PID line. The child sleeps after
		// printing so the pipe will not back-pressure.
		let mut chunk = [0u8; 64];
		let mut pid_tx = Some(pid_tx);
		while let Ok(n) = reader.read(&mut chunk)
			&& n > 0
		{
			buf.extend_from_slice(&chunk[..n]);
			if pid_tx.is_some()
				&& let Some(line_end) = buf.iter().position(|&byte| byte == b'\n')
				&& let Ok(line) = std::str::from_utf8(&buf[..line_end])
				&& let Ok(pid) = line.trim().parse::<i32>()
			{
				let _ = pid_tx
					.take()
					.expect("pid sender should be present")
					.send(pid);
			}
		}
		buf
	});

	// Run the session in the background so we can call `getsid(child_pid)`
	// while the child is still alive.
	let command = format!(
		"/bin/sh -c 'printf \"%d\\n\" \"$$\"; {}' 3< {}",
		crate::testkit::child::AWAIT_GATE,
		quote_arg(&gate_link.to_string_lossy())
	);
	let shell_handle = tokio::spawn(async move {
		let exec = session.run_test(command, &stdio).await.expect("run_test");
		drop(stdio);
		(session, exec)
	});

	let child_pid = pid_rx
		.await
		.expect("reader closed pid channel without sending");
	assert!(child_pid > 0, "got non-positive child pid: {child_pid}");

	// Snapshot the child's session ID while the child still waits for its
	// release. POSIX guarantees `getsid` against a live PID returns the
	// session of that process.
	// SAFETY: `child_pid` is a positive PID from the child; errors are
	// reported via the checked return value.
	let child_sid = unsafe { libc::getsid(child_pid) };
	assert!(
		child_sid > 0,
		"getsid({child_pid}) failed: {} (child may have already exited)",
		std::io::Error::last_os_error(),
	);

	// Release the child, then drain the session task and the pipe reader.
	gate.open();
	let (_session, exec) = shell_handle.await.expect("shell task panicked");
	assert_eq!(exec.status, 0, "unexpected exit: {}", exit_code(&exec));
	let _ = reader_handle.await;

	assert_ne!(
		child_sid, host_sid,
		"child PID {child_pid} inherited host session {host_sid}; setsid() did not run — the \
		 embedded-host bug is back",
	);
	assert_eq!(
		child_sid, child_pid,
		"child PID {child_pid} should be its own session leader after setsid",
	);
}

/// A shell whose cancel grace is long ([`ShellOptions::cancel_grace`]), so a
/// test decides when what runs inside the grace is done, not the host.
#[cfg(unix)]
fn shell_with_a_long_grace() -> Shell {
	Shell::new(Some(ShellOptions {
		cancel_grace: Some(crate::testkit::child::LIFETIME),
		..Default::default()
	}))
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancellation_allows_background_term_cleanup_while_builtin_is_running() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("cleanup directory");
	let script = root.path().join("cleanup.sh");
	// The trap says it started, waits for the test's gate, writes, and marks
	// its end. The script waits on the gate too, so it ends with a killed
	// test.
	let await_gate = crate::testkit::child::AWAIT_GATE;
	fs::write(
		&script,
		format!(
			"trap ': > trapped; {await_gate}; printf cleaned >> cleaned; : > finished; exit 0' \
			 TERM\n: > ready\n{await_gate}\n"
		),
	)
	.expect("cleanup script");
	let mut gate = crate::testkit::child::Gate::new();
	gate.link(&root.path().join("gate"));
	// The trap takes as long as the test keeps it, inside a long grace.
	let shell = shell_with_a_long_grace();
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let cwd = root.path().to_str().expect("utf8 cwd").to_owned();
	let task = tokio::spawn(async move {
		shell
			.run(
				ShellRunOptions {
					command: format!(
						"/bin/sh cleanup.sh 3< gate & sleep {}",
						crate::testkit::child::LIFETIME.as_secs()
					),
					cwd: Some(cwd),
					..Default::default()
				},
				None,
				cancel,
			)
			.await
	});
	exists(&root.path().join("ready")).await;
	abort.abort(AbortReason::Signal);
	// The background child's trap runs during the grace; the test ends it.
	exists(&root.path().join("trapped")).await;
	gate.open();
	let result = task.await.expect("run task").expect("shell result");
	assert!(result.cancelled);
	// The run returns without waiting for its background child; its trap
	// ends when the test is past the gate, however late that is.
	exists(&root.path().join("finished")).await;
	assert_eq!(fs::read_to_string(root.path().join("cleaned")).expect("TERM cleanup"), "cleaned");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancellation_keeps_output_open_for_a_term_trap_that_writes() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("cleanup directory");
	let await_gate = crate::testkit::child::AWAIT_GATE;
	fs::write(
		root.path().join("cleanup.sh"),
		format!(
			"trap ': > trapped; {await_gate}; echo flushing; printf cleaned > cleaned; : > finished; \
			 exit 0' TERM\n: > ready\n{await_gate}\n"
		),
	)
	.expect("cleanup script");
	let mut gate = crate::testkit::child::Gate::new();
	gate.link(&root.path().join("gate"));
	// The readers stay open for the grace after the cancel, and the TERM
	// grace lets the trap finish: both are long here, so the trap writes
	// when the test releases it, not inside a window it has to beat.
	let shell = shell_with_a_long_grace();
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let cwd = root.path().to_str().expect("utf8 cwd").to_owned();
	let task = tokio::spawn(async move {
		shell
			.run(
				ShellRunOptions {
					command: "/bin/sh cleanup.sh 3< gate".into(),
					cwd: Some(cwd),
					..Default::default()
				},
				None,
				cancel,
			)
			.await
	});
	exists(&root.path().join("ready")).await;
	abort.abort(AbortReason::Signal);
	exists(&root.path().join("trapped")).await;
	gate.open();
	// Waits as long as that takes: a run the abort did not end is failed by
	// the test runner.
	let result = task.await.expect("run task").expect("shell result");
	assert!(result.cancelled);
	// The run can return before the trap ends: wait for the trap's own mark.
	exists(&root.path().join("finished")).await;
	assert_eq!(
		fs::read_to_string(root.path().join("cleaned")).expect("TERM cleanup after writing output"),
		"cleaned"
	);
}

/// One shell's cancel grace is its own: while a shell with a long grace
/// waits out a TERM trap the test holds, another shell with pi's grace
/// cancels a run whose `sleep` ignores TERM, and the `sleep` ends, killed
/// after pi's 1 s grace. A grace that reached across shells would leave it
/// running for the long one, and the test runner would fail the test. (The
/// run itself returns either way, after the shell's own wait for its task.)
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_long_cancel_grace_is_one_shells_own() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("scratch directory");
	let await_gate = crate::testkit::child::AWAIT_GATE;
	fs::write(
		root.path().join("held.sh"),
		format!("trap ': > trapped; {await_gate}; exit 0' TERM\n: > ready\n{await_gate}\n"),
	)
	.expect("held script");
	let mut gate = crate::testkit::child::Gate::new();
	gate.link(&root.path().join("gate"));
	let run = |shell: Shell, command: String, cancel: CancelToken| {
		let cwd = root.path().to_str().expect("utf8 cwd").to_owned();
		tokio::spawn(async move {
			shell
				.run(ShellRunOptions { command, cwd: Some(cwd), ..Default::default() }, None, cancel)
				.await
		})
	};
	let mut long_cancel = CancelToken::default();
	let long_abort = long_cancel.emplace_abort_token();
	let long = run(shell_with_a_long_grace(), "/bin/sh held.sh 3< gate".into(), long_cancel);
	exists(&root.path().join("ready")).await;
	long_abort.abort(AbortReason::Signal);
	exists(&root.path().join("trapped")).await;
	// The long grace is in force now.
	let mut short_cancel = CancelToken::default();
	let short_abort = short_cancel.emplace_abort_token();
	let pidfile = root.path().join("sleep.pid");
	let command = format!(
		"trap '' TERM; {} {} & echo $! > {}; wait",
		crate::testkit::child::on_path("sleep"),
		crate::testkit::child::LIFETIME.as_secs(),
		pidfile.display()
	);
	let short = run(Shell::new(None), command, short_cancel);
	let pid = loop {
		if let Some(pid) = fs::read_to_string(&pidfile)
			.ok()
			.and_then(|text| text.trim().parse::<i32>().ok())
		{
			break pid;
		}
		time::sleep(Duration::from_millis(10)).await;
	};
	short_abort.abort(AbortReason::Signal);
	let short = short.await.expect("run task").expect("shell result");
	// Only KILL ends the `sleep`; waits as long as that takes.
	while crate::sys::proc::info(pid).is_some_and(|p| p.state != crate::sys::proc::ProcState::Zombie)
	{
		time::sleep(Duration::from_millis(20)).await;
	}
	gate.open();
	let long = long.await.expect("run task").expect("shell result");
	assert!(short.cancelled && long.cancelled, "{short:?} {long:?}");
}

/// A cancelled run whose child exits on TERM returns as soon as the child
/// is gone, without waiting out the grace before KILL. The grace is
/// [`crate::testkit::child::LIFETIME`], past the runner's bound: a cancel
/// that waited it out would hang the test, so no elapsed time is measured.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn termination_returns_early_after_the_child_exits() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("scratch directory");
	let shell = shell_with_a_long_grace();
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let cwd = root.path().to_str().expect("utf8 cwd").to_owned();
	let task = tokio::spawn(async move {
		shell
			.run(
				ShellRunOptions {
					command: format!(
						"/bin/sh -c ': > ready; exec sleep {}'",
						crate::testkit::child::LIFETIME.as_secs()
					),
					cwd: Some(cwd),
					..Default::default()
				},
				None,
				cancel,
			)
			.await
	});
	while !root.path().join("ready").exists() {
		time::sleep(Duration::from_millis(10)).await;
	}
	abort.abort(AbortReason::Signal);
	let result = task.await.expect("run task").expect("shell result");
	assert!(result.cancelled);
}

/// Cancelling one `Shell::run` must only signal processes spawned by that
/// run. Run B starts first so its old host-descendant baseline would not
/// include run A's later-spawned child; pre-fix, cancelling B classified A's
/// child as "new" and SIGTERM'd it, so run A returned 143 instead of 0.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancelling_one_run_spares_a_concurrent_runs_child() {
	let _guard = shell_test_lock().lock().await;

	let shell_b = Shell::new(None);
	let (tx_b, rx_b) = flume::unbounded::<String>();
	let mut ct_b = CancelToken::default();
	let abort_b = ct_b.emplace_abort_token();
	let handle_b = tokio::spawn(async move {
		shell_b
			.run(
				ShellRunOptions {
					command: format!(
						"/bin/sh -c 'printf \"ready\\n\"; sleep {}'",
						crate::testkit::child::LIFETIME.as_secs()
					),
					..Default::default()
				},
				Some(tx_b),
				ct_b,
			)
			.await
	});

	let mut b_output = String::new();
	let b_ready = loop {
		let chunk = rx_b
			.recv_async()
			.await
			.expect("run B ended before printing readiness");
		b_output.push_str(&chunk);
		if let Some(line_end) = b_output.find('\n') {
			break b_output[..line_end].to_string();
		}
	};
	assert_eq!(b_ready.trim(), "ready", "run B should reach its long sleep before run A starts");

	// Run A's child lives until the test releases `gate`, after run B's
	// cancel has run its course: a TERM that cancel sent it would end it
	// first.
	let gates = tempfile::tempdir().expect("gate directory");
	let gate = gates.path().join("gate");
	gate_fifo(&gate);
	let command_a = format!(
		"/bin/sh -c 'printf \"%d\\n\" \"$$\"; read _ < \"$1\"' sh {}",
		quote_arg(&gate.to_string_lossy())
	);
	let shell_a = Shell::new(None);
	let (tx_a, rx_a) = flume::unbounded::<String>();
	let handle_a = tokio::spawn(async move {
		shell_a
			.run(
				ShellRunOptions { command: command_a, ..Default::default() },
				Some(tx_a),
				CancelToken::default(),
			)
			.await
	});

	let mut a_output = String::new();
	let a_child_pid = loop {
		let chunk = rx_a
			.recv_async()
			.await
			.expect("run A ended before printing its child pid");
		a_output.push_str(&chunk);
		if let Some(line_end) = a_output.find('\n') {
			break a_output[..line_end]
				.trim()
				.parse::<i32>()
				.expect("run A pid line should be an integer");
		}
	};
	assert!(a_child_pid > 0, "got non-positive run A child pid: {a_child_pid}");

	abort_b.abort(AbortReason::Signal);

	let result_b = time::timeout(Duration::from_secs(10), handle_b)
		.await
		.expect("run B timed out")
		.expect("run B task panicked")
		.expect("run B failed");
	// Run B's cancel goes on after B returns: a kill thread waits TERM_GRACE,
	// then KILLs B's child and sweeps B's session, and reports nothing. A's
	// child must still be alive then, so this time is the claim.
	time::sleep(crate::host::TERM_GRACE + Duration::from_millis(500)).await;
	let _released = release_gate(&gate);
	let result_a = time::timeout(Duration::from_secs(10), handle_a)
		.await
		.expect("run A timed out")
		.expect("run A task panicked")
		.expect("run A failed");

	assert_eq!(result_a.exit_code, Some(0), "cancelling run B must not SIGTERM run A's child");
	assert!(!result_a.cancelled, "run A was never cancelled");
	assert!(result_b.cancelled, "run B should report cancellation");
}

/// Cancelling while `Shell::run` is still sourcing a snapshot must terminate
/// the foreground process spawned by that snapshot. The snapshot runs before
/// the user command, so this specifically guards the shared cancel token and
/// spawn registry wiring passed into `source_snapshot`.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancelling_while_sourcing_snapshot_kills_snapshot_foreground_child() {
	let _guard = shell_test_lock().lock().await;
	let root = unique_temp_dir("snapshot-cancel");
	let snapshot_path = root.join("snapshot.sh");
	let pid_path = root.join("snapshot-child.pid");
	let escaped_pid_path = pid_path.to_string_lossy().replace('\'', "'\\''");
	std::fs::write(
		&snapshot_path,
		format!(
			"/bin/sh -c 'printf \"%d\\n\" \"$$\" > \"$1\"; sleep {}' sh '{escaped_pid_path}'\n",
			crate::testkit::child::LIFETIME.as_secs()
		),
	)
	.expect("write snapshot file");

	let shell = Shell::new(Some(ShellOptions {
		snapshot_path: Some(snapshot_path.to_string_lossy().into_owned()),
		..Default::default()
	}));
	let mut cancel_token = CancelToken::default();
	let abort_token = cancel_token.emplace_abort_token();
	let run_handle = tokio::spawn(async move {
		shell
			.run(
				ShellRunOptions { command: "printf done".into(), ..Default::default() },
				None,
				cancel_token,
			)
			.await
	});

	let child_pid = loop {
		if let Ok(pid_text) = std::fs::read_to_string(&pid_path)
			&& let Ok(pid) = pid_text.trim().parse::<i32>()
			&& pid > 0
		{
			break pid;
		}
		time::sleep(Duration::from_millis(20)).await;
	};

	abort_token.abort(AbortReason::Signal);

	let result = run_handle
		.await
		.expect("snapshot sourcing run task panicked")
		.expect("shell run failed while cancelling snapshot sourcing");
	assert!(result.cancelled, "cancelling while sourcing a snapshot should report cancellation");
	assert_eq!(
		result.exit_code, None,
		"cancelled snapshot sourcing run should not report an exit code"
	);
	assert!(
		!result.timed_out,
		"signal cancellation during snapshot sourcing must not report timeout"
	);

	// The child sleeps past the runner's bound: if the cancel did not end it,
	// this waits until the runner fails the test.
	loop {
		// SAFETY: `child_pid` came from the foreground `sh` spawned by the
		// snapshot; `kill(pid, 0)` only probes whether that process still
		// exists.
		let kill_result = unsafe { libc::kill(child_pid, 0) };
		if kill_result == -1 {
			let err = std::io::Error::last_os_error();
			if err.raw_os_error() == Some(libc::ESRCH) {
				break;
			}
			panic!(
				"kill({child_pid}, 0) failed with unexpected error while checking snapshot child \
				 cleanup: {err}"
			);
		}
		time::sleep(Duration::from_millis(20)).await;
	}
	let _ = std::fs::remove_dir_all(&root);
}

/// Regression for the `suspended (tty input)` bug: an **interactive child
/// inside a pipeline** (`zsh -i ... | awk`) used to stay in the host
/// session, open `/dev/tty`, `tcsetpgrp` itself to the foreground, and
/// leave the embedded host (OMP) stopped on its next tty read. The earlier
/// embedded-host fix carved pipelines out of `detach_session` because a
/// later stage that `setpgid`-joined a detached leader failed with EPERM.
///
/// This test boots a real embedded session and runs a two-stage
/// pipeline whose first stage prints its PID then sleeps (forwarded to us
/// by `cat`). It asserts two contracts at once:
///   1. the first stage runs in its **own session** (`getsid == own pid`), so
///      it can never reach the host's controlling tty — guards the decision;
///      and
///   2. the pipeline still exits **successfully**, proving the second stage
///      spawned without the cross-session `setpgid` EPERM — guards the wiring
///      that skips `process_group(...)` for detached children.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn embedded_pipeline_stage_runs_in_its_own_session() {
	use std::io::Read as _;

	// SAFETY: `getsid(0)` only queries the current process session; checked
	// below. In a PID namespace (containerized CI) the host's session leader
	// can live outside the namespace, so `getsid(0)` reports 0, not an error;
	// only -1 is a real failure.
	let host_sid = unsafe { libc::getsid(0) };
	assert!(host_sid >= 0, "getsid(0) failed: {}", std::io::Error::last_os_error());

	let mut session = default_session().await;

	// The run holds its own duplicates of the write end, so the reader sees
	// EOF once the run ends.
	let (mut reader, writer) = pipe_to_files("e2e-pipe").expect("pipe");
	let stdio = TestStdio::null().stdout(&writer).stderr(&writer);
	drop(writer);

	let (pid_tx, pid_rx) = tokio::sync::oneshot::channel::<i32>();
	let reader_handle = tokio::task::spawn_blocking(move || {
		let mut buf = Vec::new();
		let mut chunk = [0u8; 64];
		let mut pid_tx = Some(pid_tx);
		while let Ok(n) = reader.read(&mut chunk)
			&& n > 0
		{
			buf.extend_from_slice(&chunk[..n]);
			if pid_tx.is_some()
				&& let Some(line_end) = buf.iter().position(|&byte| byte == b'\n')
				&& let Ok(line) = std::str::from_utf8(&buf[..line_end])
				&& let Ok(pid) = line.trim().parse::<i32>()
			{
				let _ = pid_tx
					.take()
					.expect("pid sender should be present")
					.send(pid);
			}
		}
		buf
	});

	let root = tempfile::tempdir().expect("gate directory");
	let mut gate = crate::testkit::child::Gate::new();
	let gate_link = root.path().join("gate");
	gate.link(&gate_link);
	let command = format!(
		"/bin/sh -c 'printf \"%d\\n\" \"$$\"; {}' 3< {} | /bin/sh -c cat",
		crate::testkit::child::AWAIT_GATE,
		quote_arg(&gate_link.to_string_lossy())
	);
	let shell_handle = tokio::spawn(async move {
		// First stage prints its own PID and waits for the test's gate;
		// `/bin/sh -c cat` forwards the PID line to our reader and exits on EOF.
		// The first stage leads the pipeline's process group, while the
		// second stage is the join-or-detach process that would EPERM
		// without the wiring fix.
		let exec = session.run_test(&command, &stdio).await.expect("run_test");
		drop(stdio);
		(session, exec)
	});

	let child_pid = pid_rx
		.await
		.expect("reader closed pid channel without sending");
	assert!(child_pid > 0, "got non-positive child pid: {child_pid}");

	// SAFETY: `child_pid` is a live positive PID (still waiting for the
	// gate); the return value is checked.
	let child_sid = unsafe { libc::getsid(child_pid) };
	assert!(
		child_sid > 0,
		"getsid({child_pid}) failed: {} (child may have already exited)",
		std::io::Error::last_os_error(),
	);

	gate.open();
	let (_session, exec) = shell_handle.await.expect("shell task panicked");
	// Guards the wiring: the second stage spawned without a cross-session
	// `setpgid` EPERM, so the whole pipeline succeeded.
	assert_eq!(
		exec.status,
		0,
		"pipeline did not succeed (second stage may have hit setpgid EPERM): {}",
		exit_code(&exec),
	);
	let _ = reader_handle.await;

	// Guards the decision: a pipeline stage must not share the host session,
	// or it could seize the controlling tty and SIGTTIN the host.
	assert_ne!(
		child_sid, host_sid,
		"pipeline stage PID {child_pid} inherited host session {host_sid}; it could seize the \
		 controlling tty — the pipeline tty-suspend bug is back",
	);
	assert_eq!(
		child_sid, child_pid,
		"pipeline stage PID {child_pid} should be its own session leader after setsid",
	);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn wait_accepts_last_background_process_id() {
	let options = ShellExecuteOptions {
		command: "sh -c 'exit 7' & mover=$!; wait \"$mover\"".to_string(),
		..Default::default()
	};

	let result = execute_shell(options, None, CancelToken::default())
		.await
		.expect("execute should succeed");

	assert_eq!(result.exit_code, Some(7));
	assert!(!result.cancelled);
	assert!(!result.timed_out);
}

/// `wait -n -p` names the job that finished first. The slow job cannot
/// finish before `wait -n` returns: it waits for the file `released`, which
/// the script makes only after `wait -n`, so the fast job finishes first
/// however late it starts. (A `sleep 0.2` in the slow job let a host that
/// started the fast job more than 0.2 s after it see the slow one first, and
/// bash 5.3 then answers with the slow job too.) A `wait -n` that waited for
/// both would wait for itself: after 30 s, far above the milliseconds a
/// correct run takes, the test makes the file, and the slow job's status
/// fails the script. Bare `sh` runs in the engine: the slow job is a child
/// of the test's shell and ends with the test process. Should it run as an
/// external process instead, which leads a session of its own, it ends, with
/// 97, once its parent, this test process (`$PPID`), is gone: after a killed
/// test nothing would make the file.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn wait_n_p_records_completed_process_id() {
	let dir = tempfile::tempdir().expect("temp dir");
	let released = dir.path().join("released");
	let guard = tokio::spawn(async move {
		tokio::time::sleep(std::time::Duration::from_secs(30)).await;
		let _ = std::fs::write(released, b"");
	});
	let options = ShellExecuteOptions {
		command: "sh -c 'until [ -e released ]; do kill -0 \"$PPID\" 2>/dev/null || exit 97; sleep \
		          0.01; done; exit 42' & slow=$!; sh -c 'exit 13' & fast=$!; wait -n -p hit \
		          \"$slow\" \"$fast\"; status=$?; : > released; wait \"$slow\"; [ \"$status\" -eq \
		          13 ] && [ \"$hit\" = \"$fast\" ]"
			.to_string(),
		cwd: Some(dir.path().to_string_lossy().into_owned()),
		..Default::default()
	};

	let result = execute_shell(options, None, CancelToken::default())
		.await
		.expect("execute should succeed");
	guard.abort();

	assert_eq!(result.exit_code, Some(0), "wait -n did not name the fast job, the first to finish");
	assert!(!result.cancelled);
	assert!(!result.timed_out);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn wait_f_accepts_process_id() {
	let options = ShellExecuteOptions {
		command: "sh -c 'exit 5' & child=$!; wait -f \"$child\"".to_string(),
		..Default::default()
	};

	let result = execute_shell(options, None, CancelToken::default())
		.await
		.expect("execute should succeed");

	assert_eq!(result.exit_code, Some(5));
	assert!(!result.cancelled);
	assert!(!result.timed_out);
}
#[tokio::test]
async fn abort_state_signals_cancel_token() {
	let abort_state = ShellAbortState::default();
	let mut cancel_token = CancelToken::default();
	let abort_token = cancel_token.emplace_abort_token();

	abort_state.set(abort_state.next_run(), abort_token).await;
	abort_state.abort().await;

	let reason = cancel_token.wait().await;
	assert!(matches!(reason, AbortReason::Signal));
}

/// Poll `future` once: its output if that finished it.
#[cfg(unix)]
async fn poll_once<F: Future + Unpin>(future: &mut F) -> Option<F::Output> {
	std::future::poll_fn(|cx| {
		Poll::Ready(match Pin::new(&mut *future).poll(cx) {
			Poll::Ready(output) => Some(output),
			Poll::Pending => None,
		})
	})
	.await
}

/// Spawn a run of the external `sleep` on `shell`.
#[cfg(unix)]
fn spawn_sleep_run(shell: &Arc<Shell>) -> JoinHandle<Result<ShellRunResult>> {
	let shell = shell.clone();
	let sleep = test_executable("sleep");
	tokio::spawn(async move {
		shell
			.run(
				ShellRunOptions { command: format!("'{}' 30", sleep.display()), ..Default::default() },
				None,
				CancelToken::default(),
			)
			.await
	})
}

/// The in-flight run's one live child once it is not `other`.
#[cfg(unix)]
async fn wait_for_run_pid(shell: &Shell, other: Option<i32>) -> i32 {
	time::timeout(Duration::from_secs(5), async {
		loop {
			if let [pid] = shell.pids()[..]
				&& Some(pid) != other
			{
				break pid;
			}
			time::sleep(Duration::from_millis(10)).await;
		}
	})
	.await
	.expect("run never reported its child")
}

/// `Shell::abort` must end `run`, which then reaps its child.
#[cfg(unix)]
async fn assert_abort_ends(shell: &Shell, run: JoinHandle<Result<ShellRunResult>>) {
	shell.abort().await;
	let result = time::timeout(Duration::from_secs(5), run)
		.await
		.expect("Shell::abort did not end the run")
		.expect("run task")
		.expect("run result");
	assert!(result.cancelled, "run was aborted");
	assert!(shell.pids().is_empty(), "the run's child was reaped");
}

/// A run ends its command and releases the session before its outer future
/// cleans up, so a queued run can publish its abort token in between. That
/// cleanup must leave the token alone, or `Shell::abort` misses the queued
/// run. The first run's future is held at that point by not polling it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn finished_run_cleanup_keeps_queued_runs_abort_token() {
	let _guard = shell_test_lock().lock().await;
	let shell = Arc::new(Shell::new(None));
	let dir = tempfile::tempdir().expect("temp dir");
	let marker = dir.path().join("ran");
	let gate = dir.path().join("gate");
	// The command waits for the gate, so the run cannot end before the first
	// poll returns, however loaded the host is.
	let mut first = pin!(shell.run(
		ShellRunOptions {
			command: format!(
				"while [ ! -e {} ]; do sleep 0.01; done; : > {}",
				quote_arg(&gate.to_string_lossy()),
				quote_arg(&marker.to_string_lossy())
			),
			..Default::default()
		},
		None,
		CancelToken::default(),
	));
	assert!(poll_once(&mut first).await.is_none(), "first run is in flight");
	fs::write(&gate, "").expect("open gate");
	time::timeout(Duration::from_secs(5), async {
		while !marker.exists() {
			time::sleep(Duration::from_millis(10)).await;
		}
	})
	.await
	.expect("first run never ran its command");

	let second = spawn_sleep_run(&shell);
	wait_for_run_pid(&shell, None).await;
	first.await.expect("first run");
	assert_abort_ends(&shell, second).await;
}

/// As above, for a run that is cancelled: its cleanup waits for its command
/// to wind down, after which the queued run publishes its token. The command
/// catches TERM and winds down only when the test opens its gate, so the poll
/// that cancels it finds it still there, however late that poll looks.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancelled_run_cleanup_keeps_queued_runs_abort_token() {
	let _guard = shell_test_lock().lock().await;
	let shell = Arc::new(shell_with_a_long_grace());
	let root = tempfile::tempdir().expect("scratch directory");
	let await_gate = crate::testkit::child::AWAIT_GATE;
	fs::write(
		root.path().join("held.sh"),
		format!("trap '{await_gate}; exit 0' TERM\n: > ready\n{await_gate}\n"),
	)
	.expect("held script");
	let mut gate = crate::testkit::child::Gate::new();
	gate.link(&root.path().join("gate"));
	let mut cancel_token = CancelToken::default();
	let cancel_first = cancel_token.emplace_abort_token();
	let mut first = pin!(shell.run(
		ShellRunOptions {
			command: "/bin/sh held.sh 3< gate".into(),
			cwd: Some(root.path().to_str().expect("utf8 cwd").to_owned()),
			..Default::default()
		},
		None,
		cancel_token,
	));
	assert!(poll_once(&mut first).await.is_none(), "first run is in flight");
	exists(&root.path().join("ready")).await;
	let first_pid = wait_for_run_pid(&shell, None).await;

	let second = spawn_sleep_run(&shell);
	cancel_first.abort(AbortReason::Signal);
	assert!(poll_once(&mut first).await.is_none(), "first run waits for its command");
	gate.open();
	wait_for_run_pid(&shell, Some(first_pid)).await;
	assert!(first.await.expect("first run").cancelled, "first run was cancelled");
	assert_abort_ends(&shell, second).await;
}

#[cfg(unix)]
#[tokio::test]
async fn read_output_stops_when_cancelled_before_pipe_eof() {
	let (reader, _writer) = pipe_to_files("test").expect("test pipe should be created");
	let cancel = CancellationToken::new();
	let (activity_tx, _activity_rx) = flume::bounded(1);
	let mut reading = Box::pin(read_output(reader, None, cancel.clone(), activity_tx));
	// One poll registers the pipe and parks the reader on its readiness, so
	// the cancel reaches a reader that waits for data.
	let first = std::future::poll_fn(|cx| std::task::Poll::Ready(reading.as_mut().poll(cx))).await;
	assert!(first.is_pending(), "the reader ended before it waited for data");
	let handle = tokio::spawn(reading);

	cancel.cancel();

	// The writer stays open, so only the cancel ends the reader.
	handle.await.expect("reader task should not panic");
}

/// A background job holds only stderr. Its cutoff cannot invalidate stdout.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn ignored_stderr_cutoff_preserves_complete_stdout() {
	let shell = Shell::new(None);
	let (stdout, out) = flume::unbounded();
	let streams = StreamSinks { stdout: Some(stdout), stderr: None };
	let options =
		ShellRunOptions { command: "sleep 3 >/dev/null & printf done".into(), ..Default::default() };
	let result = shell
		.run_streams(options, streams, CancelToken::default())
		.await
		.unwrap();
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(&out.try_recv().unwrap()[..], b"done");
	assert!(!result.incomplete);
}

/// A background job that keeps writing to an ignored stderr cannot hold its
/// reader past the cutoff, nor invalidate stdout.
#[tokio::test(flavor = "multi_thread")]
async fn a_chatty_ignored_stderr_preserves_complete_stdout() {
	let shell = Shell::new(None);
	let (stdout, out) = flume::unbounded();
	let streams = StreamSinks { stdout: Some(stdout), stderr: None };
	let options = ShellRunOptions {
		command: "while :; do echo x >&2; sleep 0.02; done >/dev/null & printf done".into(),
		..Default::default()
	};
	let result = shell
		.run_streams(options, streams, CancelToken::default())
		.await
		.expect("session run");
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(&out.try_recv().expect("stdout")[..], b"done");
	assert!(!result.incomplete);
}

/// Cancelling a run with an unread sink must close the sender without resetting
/// the session.
#[tokio::test(flavor = "multi_thread")]
async fn cancel_releases_stalled_stream_and_preserves_session() {
	let shell = Shell::new(None);
	let (stdout, out) = flume::bounded(0);
	let (stderr, err) = flume::bounded(1);
	let streams = StreamSinks { stdout: Some(stdout), stderr: Some(stderr) };
	let mut token = CancelToken::default();
	let abort = token.emplace_abort_token();
	let options = ShellRunOptions {
		command: "marker=kept; printf blocked; printf ready >&2; sleep 30".into(),
		..Default::default()
	};
	let cancel = async move {
		err.recv_async().await.expect("command started");
		abort.abort(AbortReason::Signal);
	};
	let (result, ()) = time::timeout(Duration::from_secs(12), async {
		tokio::join!(shell.run_streams(options, streams, token), cancel)
	})
	.await
	.expect("cancellation stalled");
	let result = result.expect("cancelled run");
	assert!(result.cancelled && result.incomplete);
	assert!(out.is_disconnected(), "a detached reader still owns the sender");
	let options =
		ShellRunOptions { command: r#"test "$marker" = kept"#.into(), ..Default::default() };
	let next = shell
		.run(options, None, CancelToken::default())
		.await
		.expect("next command");
	assert_eq!(next.exit_code, Some(0), "session state lost");
}

/// A continuous one-shot writer must see a broken pipe when its receiver goes
/// away.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn one_shot_disconnect_stops_continuous_writer() {
	let (stdout, out) = flume::bounded(1);
	let streams = StreamSinks { stdout: Some(stdout), stderr: None };
	let options = ShellExecuteOptions { command: "/usr/bin/yes".into(), ..Default::default() };
	let consume = async move {
		out.recv_async().await.expect("writer started");
		drop(out);
	};
	let (result, ()) =
		tokio::join!(execute_shell_streams(options, streams, CancelToken::new(Some(5000))), consume);
	let result = result.expect("one-shot execution");
	assert!(!result.timed_out && !result.cancelled);
	assert!(result.incomplete);
	assert_eq!(result.exit_code, Some(128 + libc::SIGPIPE));
}

#[tokio::test(flavor = "multi_thread")]
async fn disconnected_session_sink_reports_loss_without_breaking_the_writer() {
	let shell = Shell::new(None);
	let (stdout, out) = flume::bounded(1);
	drop(out);
	let streams = StreamSinks { stdout: Some(stdout), stderr: None };
	let options =
		ShellRunOptions { command: "printf '%1048576s' x".to_owned(), ..Default::default() };
	let result = time::timeout(
		Duration::from_secs(10),
		shell.run_streams(options, streams, CancelToken::default()),
	)
	.await
	.expect("session wedged")
	.expect("session run");
	assert_eq!(result.exit_code, Some(0));
	assert!(result.incomplete);
}

#[tokio::test(flavor = "multi_thread")]
async fn session_timeout_preserves_a_disconnected_streams_delivery_failure() {
	let shell = Shell::new(None);
	let (stdout, out) = flume::bounded(1);
	drop(out);
	let (stderr, err) = flume::bounded(1);
	let streams = StreamSinks { stdout: Some(stdout), stderr: Some(stderr) };
	let options = ShellRunOptions {
		command: "printf lost; printf ready >&2; sleep 30".to_owned(),
		..Default::default()
	};
	let result = shell
		.run_streams(options, streams, CancelToken::new(Some(1000)))
		.await
		.expect("session run");
	assert_eq!(&err.try_recv().expect("command started")[..], b"ready");
	assert!(result.timed_out);
	assert!(result.incomplete);
}

#[tokio::test(flavor = "multi_thread")]
async fn one_shot_cancel_preserves_a_disconnected_streams_delivery_failure() {
	let (stdout, out) = flume::bounded(1);
	drop(out);
	let (stderr, err) = flume::bounded(1);
	let streams = StreamSinks { stdout: Some(stdout), stderr: Some(stderr) };
	let options = ShellExecuteOptions {
		command: "printf lost; printf ready >&2; sleep 30".to_owned(),
		..Default::default()
	};
	let mut token = CancelToken::default();
	let abort = token.emplace_abort_token();
	let cancel = async move {
		err.recv_async().await.expect("command started");
		abort.abort(AbortReason::Signal);
	};
	let (result, ()) = tokio::join!(execute_shell_streams(options, streams, token), cancel);
	let result = result.expect("one-shot run");
	assert!(result.cancelled);
	assert!(result.incomplete);
}

/// A sink that never reads cannot hold the session after the writer exits
/// or make a truncated response appear complete.
#[tokio::test(flavor = "multi_thread")]
async fn session_reports_undelivered_bytes_when_a_sink_stops_reading() {
	let shell = Shell::new(None);
	let (stdout, _out) = flume::bounded(0);
	let streams = StreamSinks { stdout: Some(stdout), stderr: None };
	let options = ShellRunOptions { command: "printf data".to_owned(), ..Default::default() };
	let result = time::timeout(
		Duration::from_secs(10),
		shell.run_streams(options, streams, CancelToken::default()),
	)
	.await
	.expect("session wedged")
	.expect("session run");
	assert_eq!(result.exit_code, Some(0));
	assert!(result.incomplete);
}

/// A consumer that pauses past the post-exit idle wait gets every byte, and the
/// result says so.
#[tokio::test(flavor = "multi_thread")]
async fn session_streams_are_complete_after_a_consumer_pause() {
	let shell = Shell::new(None);
	let (stdout, out) = flume::bounded(1);
	let streams = StreamSinks { stdout: Some(stdout), stderr: None };
	// One chunk taken, one queued, one parked on the sink, the rest in the pipe.
	let options = ShellRunOptions {
		command: "for c in a b c d e; do printf $c; sleep 0.05; done".to_owned(),
		..Default::default()
	};
	let consume = async move {
		let mut read = out.recv_async().await.expect("first chunk").to_vec();
		time::sleep(Duration::from_millis(1000)).await;
		while let Ok(chunk) = out.recv_async().await {
			read.extend_from_slice(&chunk);
		}
		read
	};
	let (result, read) =
		tokio::join!(shell.run_streams(options, streams, CancelToken::default()), consume);
	let result = result.expect("session run");
	assert_eq!(read, b"abcde");
	assert_eq!(result.exit_code, Some(0));
	assert!(!result.incomplete);
}

/// A consumer can wait for a diagnostic before accepting any stdout.
#[tokio::test(flavor = "multi_thread")]
async fn session_stderr_progresses_while_stdout_is_backpressured() {
	let shell = Shell::new(None);
	let (stdout, out) = flume::bounded(0);
	let (stderr, err) = flume::bounded(0);
	let streams = StreamSinks { stdout: Some(stdout), stderr: Some(stderr) };
	let options =
		ShellRunOptions { command: "printf A; printf B >&2".to_owned(), ..Default::default() };
	let consume = async {
		assert_eq!(err.recv_async().await.expect("diagnostic").as_ref(), b"B");
		assert_eq!(out.recv_async().await.expect("payload").as_ref(), b"A");
	};
	let (result, ()) = time::timeout(Duration::from_secs(5), async {
		tokio::join!(shell.run_streams(options, streams, CancelToken::default()), consume)
	})
	.await
	.expect("the streams blocked each other");
	assert_eq!(result.expect("session run").exit_code, Some(0));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn execute_shell_streams_separates_stdout_and_stderr() {
	let (stdout_tx, stdout_rx) = flume::unbounded::<Bytes>();
	let (stderr_tx, stderr_rx) = flume::unbounded::<Bytes>();
	let options =
		ShellExecuteOptions { command: "echo out; echo err 1>&2".to_string(), ..Default::default() };
	let streams = StreamSinks { stdout: Some(stdout_tx), stderr: Some(stderr_tx) };
	let result = execute_shell_streams(options, streams, CancelToken::default())
		.await
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(0));
	assert!(!result.cancelled);

	let mut stdout = Vec::new();
	while let Ok(chunk) = stdout_rx.recv_async().await {
		stdout.extend_from_slice(&chunk);
	}
	let mut stderr = Vec::new();
	while let Ok(chunk) = stderr_rx.recv_async().await {
		stderr.extend_from_slice(&chunk);
	}
	assert_eq!(stdout, b"out\n");
	assert_eq!(stderr, b"err\n");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn execute_shell_streams_works_when_sinks_are_none() {
	// Both sinks `None` — pipes must still drain so the child can exit.
	let options = ShellExecuteOptions {
		command: "yes done | head -n 100 1>&2; echo final".to_string(),
		..Default::default()
	};
	let result = execute_shell_streams(options, StreamSinks::default(), CancelToken::default())
		.await
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(0));
}

/// The shell expands `$env:NAME` against the `env` shell variable by default,
/// collapsing PowerShell references like `Write-Host $env:OMPCODE` to
/// `:OMPCODE`. The session-level fallback below defines `env=$env` so the
/// expansion is the literal `$env:OMPCODE`, preserving the PowerShell
/// token when the command is forwarded to a child shell.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn powershell_env_reference_survives_expansion() {
	let (tx, rx) = flume::unbounded::<Bytes>();
	let options = ShellExecuteOptions {
		command: "printf '%s' \"$env:SystemRoot\"".to_string(),
		..Default::default()
	};
	let streams = StreamSinks { stdout: Some(tx), stderr: None };
	let result = execute_shell_streams(options, streams, CancelToken::default())
		.await
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(0));

	let mut stdout = Vec::new();
	while let Ok(chunk) = rx.recv_async().await {
		stdout.extend_from_slice(&chunk);
	}
	assert_eq!(stdout, b"$env:SystemRoot");
}

/// A user assignment to `env` in the command itself must shadow the
/// session-level fallback so callers that genuinely use a POSIX variable
/// named `env` see their value, not the literal `$env`.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn user_env_assignment_shadows_powershell_fallback() {
	let (tx, rx) = flume::unbounded::<Bytes>();
	let options = ShellExecuteOptions {
		command: "env=prod; printf '%s' \"$env:8080\"".to_string(),
		..Default::default()
	};
	let streams = StreamSinks { stdout: Some(tx), stderr: None };
	let result = execute_shell_streams(options, streams, CancelToken::default())
		.await
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(0));

	let mut stdout = Vec::new();
	while let Ok(chunk) = rx.recv_async().await {
		stdout.extend_from_slice(&chunk);
	}
	assert_eq!(stdout, b"prod:8080");
}

/// Quoted heredoc delimiters at EOF must behave like bash. The previous
/// parser rejected that shape unless the input stream ended with a newline,
/// which surfaced as `unterminated here document sequence; tag(s) [...]` for
/// normal paste-run Python snippets.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn quoted_heredoc_without_trailing_newline_runs() {
	let (result, output) =
		run_command_capture("cat <<'PY'\nhello $USER\nPY", None, None, CancelToken::default()).await;

	assert_eq!(result.exit_code, Some(0));
	assert_eq!(output, "hello $USER\n");
}

/// Regression for a Windows/macOS deadlock in
/// the shell's here-document setup (the old interpreter's
/// `setup_open_file_with_contents`). The body is
/// 256 KiB — well past the default pipe buffer on every platform
/// (Windows ~4 KiB, macOS 16-64 KiB, Linux 64 KiB), so any inline
/// `write_all` on the calling thread blocks forever. The `:` builtin
/// never reads its stdin, so the only way `echo done` runs is if the
/// heredoc writer is decoupled from the main thread (or, on Linux,
/// the pipe buffer was grown via `F_SETPIPE_SZ`). The
/// regression hangs, and the runner's bound fails it.
#[tokio::test(flavor = "multi_thread")]
async fn large_heredoc_does_not_deadlock() {
	let body = "X".repeat(256 * 1024);
	let command = format!(": <<'EOF'\n{body}\nEOF\necho done");
	let options = ShellExecuteOptions { command, ..Default::default() };

	let result = execute_shell(options, None, CancelToken::default())
		.await
		.expect("execute_shell errored");

	assert_eq!(result.exit_code, Some(0), "command did not run to completion");
}

/// The `nohup` builtin runs its operand command and surfaces that command's
/// own exit status — not nohup's (`125`/`126`/`127`) error codes.
#[tokio::test(flavor = "multi_thread")]
async fn nohup_builtin_propagates_command_exit_code() {
	let command = if cfg!(windows) {
		"nohup cmd /C exit 7"
	} else {
		"nohup sh -c 'exit 7'"
	};
	let options = ShellExecuteOptions { command: command.to_string(), ..Default::default() };
	let result = execute_shell(options, None, CancelToken::default())
		.await
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(7));
	assert!(!result.cancelled);
	assert!(!result.timed_out);
}

/// `nohup` is a no-op builtin in this embedded shell, but `nohup cmd &`
/// must still behave like a process-launching background command for `$!`.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn nohup_background_captures_operand_pid() {
	let (tx, rx) = flume::unbounded::<String>();
	let options = ShellExecuteOptions {
		command: "nohup sh -c 'exit 0' >/dev/null 2>&1 & pid=$!; printf 'pid=%s\n' \"$pid\"; test \
		          -n \"$pid\""
			.to_string(),
		..Default::default()
	};
	let result = execute_shell(options, Some(tx), CancelToken::default())
		.await
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(0));
	assert!(!result.cancelled);
	assert!(!result.timed_out);

	let mut out = String::new();
	while let Ok(chunk) = rx.recv_async().await {
		out.push_str(&chunk);
	}
	let pid = out
		.trim()
		.strip_prefix("pid=")
		.expect("nohup background PID output should include pid= prefix");
	assert!(pid.parse::<i32>().is_ok_and(|pid| pid > 0), "invalid PID output: {out:?}");
}

/// `env` runs its operand through `exec` in a subshell it hands a background
/// job to, so `env VAR=… cmd &` is known by the program's OS pid, like
/// `nohup cmd &` — a virtual pid (from 2^30, [`crate::bash::ids::Vpid`])
/// means the handoff did not happen and `o2ctl services add "$!"` fails.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn env_wrapped_background_program_is_known_by_its_os_pid() {
	let (tx, rx) = flume::unbounded::<String>();
	let options = ShellExecuteOptions {
		command: "env /bin/sh -c 'exit 0' >/dev/null 2>&1 & p=$!; echo p=$p; [ \"$p\" -lt \
		          1073741824 ]"
			.to_string(),
		..Default::default()
	};
	let result = execute_shell(options, Some(tx), CancelToken::default())
		.await
		.expect("execute should succeed");
	let mut out = String::new();
	while let Ok(chunk) = rx.recv_async().await {
		out.push_str(&chunk);
	}
	assert_eq!(
		result.exit_code,
		Some(0),
		"$! of `env sh -c … &` must be the program's OS pid: {out:?}"
	);
}

/// Only `env` hands its job over: `xargs` runs many commands, so its job
/// keeps the virtual pid that `kill` and `wait` can still reach once its
/// first child exits.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn xargs_background_job_keeps_its_virtual_pid() {
	let (tx, rx) = flume::unbounded::<String>();
	let options = ShellExecuteOptions {
		command: "xargs -n1 /bin/sh -c 'exit 0' <<< 'a b' >/dev/null 2>&1 & p=$!; echo p=$p; [ \
		          \"$p\" -ge 1073741824 ]"
			.to_string(),
		..Default::default()
	};
	let result = execute_shell(options, Some(tx), CancelToken::default())
		.await
		.expect("execute should succeed");
	let mut out = String::new();
	while let Ok(chunk) = rx.recv_async().await {
		out.push_str(&chunk);
	}
	assert_eq!(result.exit_code, Some(0), "$! of `xargs … &` must stay virtual: {out:?}");
}

/// `env`'s variable changes reach the program it runs, whether they are
/// applied to the subshell's state (`VAR=… external`) or by leading commands
/// (a builtin or a command line).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn env_changes_reach_the_program_it_runs() {
	for (command, expected) in [
		("env PI_TEST_MARKER=passed /bin/sh -c 'printf %s \"$PI_TEST_MARKER\"'", "passed"),
		("env FOO=old FOO=new /bin/sh -c 'printf %s \"$FOO\"'", "new"),
	] {
		let (tx, rx) = flume::unbounded::<String>();
		let options = ShellExecuteOptions { command: command.to_string(), ..Default::default() };
		let result = execute_shell(options, Some(tx), CancelToken::default())
			.await
			.expect("execute should succeed");
		let mut out = String::new();
		while let Ok(chunk) = rx.recv_async().await {
			out.push_str(&chunk);
		}
		assert_eq!(result.exit_code, Some(0), "command failed: {command}: {out:?}");
		assert_eq!(out.trim(), expected, "env did not apply: {command}: {out:?}");
	}
}

/// `nohup` with no operand mirrors coreutils: a `missing operand` diagnostic
/// and exit code 125 (a nohup-level error, distinct from any command code).
#[tokio::test(flavor = "multi_thread")]
async fn nohup_builtin_without_command_reports_missing_operand() {
	let (tx, rx) = flume::unbounded::<String>();
	let options = ShellExecuteOptions { command: "nohup".to_string(), ..Default::default() };
	let result = execute_shell(options, Some(tx), CancelToken::default())
		.await
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(125));
	let mut out = String::new();
	while let Ok(chunk) = rx.recv_async().await {
		out.push_str(&chunk);
	}
	assert!(out.contains("missing operand"), "expected a missing-operand diagnostic, got: {out:?}");
}

/// The contract that makes this a *builtin* and not the external tool: the
/// child must **not** inherit `SIGHUP = SIG_IGN`. Real `nohup` masks SIGHUP
/// (and it survives `exec`), so a process launched through `/usr/bin/nohup`
/// reports `IGN` here; the builtin runs the command as an ordinary
/// descendant, so it reports `DFL` and dies with the host on hangup. The
/// probe needs `getsid`-style signal introspection, so it is gated on
/// `python3` (skipped, not failed, when absent — matching the embedded
/// session-detach e2e suite).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn nohup_builtin_does_not_mask_sighup() {
	let python_ok = std::process::Command::new("python3")
		.arg("-c")
		.arg("pass")
		.stdout(std::process::Stdio::null())
		.stderr(std::process::Stdio::null())
		.status()
		.is_ok_and(|status| status.success());
	if !python_ok {
		eprintln!("skipping nohup_builtin_does_not_mask_sighup: python3 unavailable");
		return;
	}

	let probe = "import signal,sys; sys.stdout.write('IGN' if \
	             signal.getsignal(signal.SIGHUP)==signal.SIG_IGN else 'DFL')";
	let (tx, rx) = flume::unbounded::<String>();
	let options = ShellExecuteOptions {
		command: format!("nohup python3 -c \"{probe}\""),
		..Default::default()
	};
	let result = execute_shell(options, Some(tx), CancelToken::default())
		.await
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(0));
	let mut out = String::new();
	while let Ok(chunk) = rx.recv_async().await {
		out.push_str(&chunk);
	}
	assert!(
		out.contains("DFL") && !out.contains("IGN"),
		"builtin nohup masked SIGHUP like the external tool (output: {out:?})",
	);
}

/// Regression for #4078: the JS bridge hands the pipe readers a *bounded*
/// chunk channel. With a consumer slower than the producer the readers
/// must park on `send_async` (backpressuring the child through its pipe)
/// rather than buffer unboundedly — and, unlike a drop-on-full design,
/// every produced byte must still reach the consumer.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn streaming_output_backpressures_on_bounded_channel_without_loss() {
	const TOTAL_BYTES: usize = 1_048_576;
	let (tx, rx) = flume::bounded::<String>(4);
	let options = ShellExecuteOptions {
		command: format!("yes x | head -c {TOTAL_BYTES}"),
		..Default::default()
	};
	let run = tokio::spawn(execute_shell(options, Some(tx), CancelToken::default()));

	let mut received = 0usize;
	while let Ok(chunk) = rx.recv_async().await {
		received += chunk.len();
		// Slow consumer: forces the bounded queue to fill and the readers
		// to park between chunks.
		time::sleep(Duration::from_micros(50)).await;
	}

	let result = run
		.await
		.expect("run task should not panic")
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(0));
	assert!(!result.cancelled);
	assert!(!result.timed_out);
	assert_eq!(received, TOTAL_BYTES, "streamed bytes were dropped under backpressure");
}

/// How many of this process's descriptors are open on `path`.
#[cfg(target_os = "linux")]
fn descriptors_on(path: &std::path::Path) -> usize {
	std::fs::read_dir("/proc/self/fd")
		.expect("list this process's descriptors")
		.flatten()
		.filter(|fd| std::fs::read_link(fd.path()).is_ok_and(|target| target == path))
		.count()
}

/// The point of the tap: while `tail` holds its input back, the bytes the
/// producer already wrote are readable as stream 1. The abort then ends
/// the run, and with it the producer: `sleep infinity`, an extra that only
/// a cancel ends. Its writer can be released after the run reports: the
/// aborted extra unwinds on the session's runtime, and a task on that
/// runtime closes its descriptor, which a cancelled run does not wait for.
/// So the test waits, with no bound of its own (`testkit::child`), until
/// the tapped pipe has no writer left, and then requires the stream to be
/// closed. The stream's end alone would not do: it also ends when the last
/// reader (`tail`) goes, while the producer still holds the writer. A
/// writer that is never released keeps the test waiting until the test
/// runner stops it.
///
/// On Linux the test first waits until the producer's invocation exists,
/// so that the abort meets its writer: the producer's stderr is a file in
/// a fresh directory, and this process then holds two descriptors on it,
/// the shell's redirection and the `sleep` extra's duplicate of it, which
/// the invocation makes just after the extra's stdout handle. Elsewhere an
/// abort that lands before the producer exists passes, rightly: no writer
/// of the producer's is then held.
#[tokio::test(flavor = "multi_thread")]
async fn pipe_tap_exposes_input_a_later_stage_holds_back() {
	let _guard = shell_test_lock().lock().await;
	#[cfg(target_os = "linux")]
	let (_dir, stderr_path) = {
		let dir = tempfile::tempdir().expect("the producer's directory");
		let path = dir
			.path()
			.canonicalize()
			.expect("canonical path")
			.join("stderr");
		(dir, path)
	};
	#[cfg(target_os = "linux")]
	let stderr = format!(" 2>{}", quote_arg(&stderr_path.to_string_lossy()));
	#[cfg(not(target_os = "linux"))]
	let stderr = String::new();
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let (taps, run, rx) = run_tapped(
		&format!("{{ printf 'a\\nb\\nc\\n'; sleep infinity{stderr}; }} | tail -n 1"),
		None,
		cancel,
	);

	let seen = loop {
		if let Some(read) = taps.read(1, None)
			&& read.data == b"a\nb\nc\n"
		{
			break read;
		}
		time::sleep(Duration::from_millis(20)).await;
	};
	#[cfg(target_os = "linux")]
	while descriptors_on(&stderr_path) < 2 {
		time::sleep(Duration::from_millis(20)).await;
	}
	assert!(seen.open);
	assert!(rx.try_recv().is_err(), "tail printed before its input ended");
	// The taps list each regular file a redirection writes, so the producer's
	// stderr file is a stream of its own beside the pipe.
	let (pipes, files): (Vec<_>, Vec<_>) = taps
		.list()
		.into_iter()
		.partition(|stream| !matches!(stream.kind, crate::taps::StreamKind::File));
	let [stream] = pipes.try_into().expect("one pipe");
	#[cfg(target_os = "linux")]
	assert_eq!(
		files
			.iter()
			.map(|file| std::path::Path::new(&file.consumer))
			.collect::<Vec<_>>(),
		[stderr_path.as_path()]
	);
	#[cfg(not(target_os = "linux"))]
	assert!(files.is_empty(), "{files:?}");
	assert!(stream.producer.contains("printf"), "producer text: {}", stream.producer);
	assert!(stream.consumer.contains("tail"), "consumer text: {}", stream.consumer);
	assert_eq!(stream.node, None, "a run without a trace names no node");

	abort.abort(AbortReason::Signal);
	let result = run.await.expect("run task panicked").expect("run");
	assert!(result.cancelled);
	while taps.writers_gone(1) != Some(true) {
		time::sleep(Duration::from_millis(20)).await;
	}
	assert!(!taps.read(1, None).expect("stream 1").open);
}

/// A consumer that exits early still ends the pipeline at once through a
/// tapped pipe: the relay lets go of the producer's end when `head`
/// leaves, so `tail -f` (idle, no further writes) sees its pipe widowed.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn pipe_tap_widows_the_producer_when_the_consumer_exits() {
	let _guard = shell_test_lock().lock().await;
	let log = tempfile::NamedTempFile::new().expect("log file");
	std::fs::write(log.path(), "first\nsecond\n").expect("write log");
	let command = format!("tail -f {} | head -n 1", quote_arg(&log.path().to_string_lossy()));
	let (_taps, run, rx) = run_tapped(&command, None, CancelToken::default());

	// `tail -f` ends only once it sees its pipe widowed.
	let result = run.await.expect("run task panicked").expect("run");
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(collect_output(&rx).await, "first\n");
}

/// Every byte reaches the consumer unchanged, and the stream counts all of
/// them while retaining only its newest megabyte.
#[tokio::test(flavor = "multi_thread")]
async fn pipe_tap_forwards_every_byte_and_counts_them() {
	let _guard = shell_test_lock().lock().await;
	const LAST: usize = 200_000;
	let (taps, run, rx) = run_tapped(&format!("seq 1 {LAST} | wc -l"), None, CancelToken::default());

	let result = run.await.expect("run task panicked").expect("run");
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(collect_output(&rx).await.trim(), LAST.to_string());
	let written: usize = (1..=LAST).map(|n| n.to_string().len() + 1).sum();
	let read = taps.read(1, None).expect("stream 1");
	assert_eq!(read.end, written as u64);
	assert_eq!(read.data.len(), written.min(1 << 20));
	assert!(read.data.ends_with(format!("\n{LAST}\n").as_bytes()));
	assert!(!read.open);
}

/// A command whose output is redirected prints nothing: its file is a stream,
/// under the path the shell resolved in the directory it had moved to, and
/// reads what the command wrote so far while it still runs.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn pipe_tap_lists_the_file_a_command_redirects_into() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("output directory");
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let command = format!(
		"cd {} && {{ printf 'a\\nb\\n'; sleep 30; }} > run.log 2>/dev/null",
		quote_arg(&root.path().to_string_lossy()),
	);
	let (taps, run, rx) = run_tapped(&command, None, cancel);

	let seen = time::timeout(Duration::from_secs(10), async {
		loop {
			if let Some(read) = taps.read(1, None)
				&& read.data == b"a\nb\n"
			{
				return read;
			}
			time::sleep(Duration::from_millis(20)).await;
		}
	})
	.await
	.expect("the redirected output never became stream 1");
	assert!(seen.open);
	assert!(rx.try_recv().is_err(), "redirected output reached the run's own");
	// `/dev/null` is no file to read back.
	let [stream] = taps.list().try_into().expect("one stream");
	assert_eq!(stream.kind, crate::taps::StreamKind::File);
	assert_eq!(std::path::Path::new(&stream.consumer), root.path().join("run.log"));
	assert!(stream.producer.contains("printf"), "command text: {}", stream.producer);
	assert_eq!(stream.node, None, "a run without a trace names no node");

	abort.abort(AbortReason::Signal);
	time::timeout(Duration::from_secs(10), run)
		.await
		.expect("run did not stop after abort")
		.expect("run task panicked")
		.expect("run");
	assert!(!taps.read(1, None).expect("stream 1").open);
}

/// Source text of trace node `key` in `snapshot`.
fn traced_text(snapshot: &crate::bash::trace::Snapshot, key: NodeKey) -> String {
	let unit = &snapshot.units[key.unit as usize];
	let node = &unit.nodes[key.node.0 as usize];
	let source: &[u8] = if let Some(source) = &unit.source {
		source
	} else {
		let at = unit.at.expect("a unit with no source is located") as usize;
		&snapshot.script[at..at + unit.bytes as usize]
	};
	String::from_utf8_lossy(&source[node.lo as usize..node.hi as usize]).into_owned()
}

/// With a trace on the run, each tapped pipe names the stage writing into
/// it by its trace node, the key the UI selects a step by.
#[tokio::test(flavor = "multi_thread")]
async fn pipe_tap_names_each_producing_stage_by_its_trace_node() {
	let _guard = shell_test_lock().lock().await;
	let command = "printf 'a\\nb\\n' | sort | head -1";
	let trace = Arc::new(RunTrace::new(command));
	let before = std::time::SystemTime::now();
	let (taps, run, rx) = run_tapped(command, Some(Arc::clone(&trace)), CancelToken::default());
	let result = time::timeout(Duration::from_secs(10), run)
		.await
		.expect("run did not finish")
		.expect("run task panicked")
		.expect("run");
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(collect_output(&rx).await, "a\n");

	let snapshot = trace.snapshot();
	let streams = taps.list();
	let producers: Vec<(u32, String)> = streams
		.iter()
		.map(|stream| {
			let node = stream
				.node
				.unwrap_or_else(|| panic!("stream {} names no node", stream.id));
			(stream.id, traced_text(&snapshot, node))
		})
		.collect();
	assert_eq!(producers, [(1, "printf 'a\\nb\\n'".to_owned()), (2, "sort".to_owned())]);
	assert!(streams.iter().all(|stream| stream.modified >= before), "{streams:?}");
}

/// Every file a loop body redirects into names the one command that wrote
/// it: each iteration's stream carries the same trace node.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn pipe_tap_names_a_loop_body_s_files_by_one_trace_node() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("output directory");
	let command = format!(
		"dir={}; for i in 1 2; do echo $i > \"$dir/f$i\"; done",
		quote_arg(&root.path().to_string_lossy()),
	);
	let trace = Arc::new(RunTrace::new(command.as_str()));
	let (taps, run, _rx) = run_tapped(&command, Some(Arc::clone(&trace)), CancelToken::default());
	let result = time::timeout(Duration::from_secs(10), run)
		.await
		.expect("run did not finish")
		.expect("run task panicked")
		.expect("run");
	assert_eq!(result.exit_code, Some(0));

	let streams = taps.list();
	let files: Vec<&str> = streams
		.iter()
		.map(|stream| stream.consumer.as_str())
		.collect();
	let expected = [root.path().join("f1"), root.path().join("f2")];
	assert_eq!(
		files,
		expected
			.iter()
			.map(|path| path.to_str().unwrap())
			.collect::<Vec<_>>()
	);
	let node = streams[0].node.expect("the first file names its command");
	assert_eq!(streams[1].node, Some(node), "both iterations ran one command");
	let snapshot = trace.snapshot();
	assert_eq!(traced_text(&snapshot, node), "echo $i > \"$dir/f$i\"");
	assert_eq!(
		snapshot.units[node.unit as usize].nodes[node.node.0 as usize].k,
		crate::bash::event::NodeKind::Simple,
		"the command a step selects, not the pipeline or list of the same span"
	);
	assert!(
		streams
			.iter()
			.all(|stream| stream.modified > std::time::UNIX_EPOCH)
	);
}

/// A process's own shell ([`Shell::for_process`]) is the bash tool's shell on
/// the process's streams: pi's utilities run ahead of `PATH`, and an external
/// stays in the process's group instead of leading a session of its own, so
/// it shares the terminal the process leads.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn process_shell_runs_pi_utilities_and_keeps_externals_in_its_group() {
	let _guard = shell_test_lock().lock().await;
	let root = tempfile::tempdir().expect("output directory");
	let empty = root.path().join("empty");
	std::fs::create_dir(&empty).expect("empty search path");
	let (sum, group) = (root.path().join("sum"), root.path().join("group"));
	// Nothing reaches the test's own streams: every command redirects.
	let command = format!(
		"PATH={}; echo '{{\"a\":[40,2]}}' | jq '.a | add' > {}; /bin/sh -c '/bin/ps -o pgid= -p $$' \
		 > {} 2>&1",
		quote_arg(&empty.to_string_lossy()),
		quote_arg(&sum.to_string_lossy()),
		quote_arg(&group.to_string_lossy()),
	);
	let shell = Shell::for_process(ShellOptions::default());

	let result = time::timeout(
		Duration::from_secs(20),
		shell.run(ShellRunOptions { command, ..Default::default() }, None, CancelToken::default()),
	)
	.await
	.expect("process shell timed out")
	.expect("process shell run");

	assert_eq!(result.exit_code, Some(0));
	assert_eq!(std::fs::read_to_string(&sum).expect("jq output"), "42\n");
	// SAFETY: `getpgrp` only reads this process's group id.
	let own_group = unsafe { libc::getpgrp() };
	let child_group: i32 = std::fs::read_to_string(&group)
		.expect("ps output")
		.trim()
		.parse()
		.expect("a process group id");
	assert_eq!(child_group, own_group);
}

/// A failed close's record keeps its newline however long the error is:
/// it is cut to what one hand-off to the descriptor's writer thread takes
/// (on Windows every pipe write goes through one), so it goes out whole.
/// A record longer than a hand-off had its first 64 KiB handed off and its
/// rest, newline included, dropped.
#[test]
fn a_long_close_failure_record_goes_out_whole_with_its_newline() {
	use std::io::Read as _;

	let (mut reader, writer) = std::io::pipe().expect("pipe");
	#[cfg(unix)]
	let writer = std::fs::File::from(std::os::fd::OwnedFd::from(writer));
	#[cfg(windows)]
	let writer = std::fs::File::from(std::os::windows::io::OwnedHandle::from(writer));
	let drained = std::thread::spawn(move || {
		let mut all = Vec::new();
		reader.read_to_end(&mut all).expect("drain the output pipe");
		all
	});
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("runtime");
	let mut result = Ok(RunOutcome {
		status:    0,
		cancelled: false,
		exited:    false,
		cwd:       BString::default(),
		errexit:   false,
		units:     Vec::new(),
	});
	let err = io::Error::other("x".repeat(100 << 10));
	let mut stderr = crate::sys::StdFile::new(writer);
	runtime.block_on(report_close_failure(
		&mut stderr,
		&err,
		&mut result,
		&CancellationToken::new(),
	));
	drop(stderr);
	let all = drained.join().expect("the drain thread");
	assert!(all.starts_with(b"omp-shell: closing a file failed: "), "{} bytes", all.len());
	assert_eq!(all.last(), Some(&b'\n'), "the record lost its end: {} bytes", all.len());
	assert_eq!(result.map(|outcome| outcome.status).ok(), Some(1));
}
