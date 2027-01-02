//! Pipeline streaming contracts: builtin/compound/function pipeline stages
//! run concurrently and deliver output chunks while the command is still
//! running, instead of buffering until exit.
#![cfg(unix)]

use std::{
	path::Path,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	time::{Duration, Instant},
};

use omp_shell::{
	cancel::CancelToken,
	shell::{ShellExecuteOptions, execute_shell},
};

/// How long a gated producer waits for its first chunk to reach the
/// consumer before the test lets it end anyway.
const GATE_BOUND: Duration = Duration::from_secs(20);

/// The shell's own bound on a gated run: well past [`GATE_BOUND`].
const GATED_TIMEOUT_MS: u32 = 60_000;

async fn run_collecting(command: &str) -> (Option<Duration>, Duration, String) {
	let (tx, rx) = flume::unbounded::<String>();
	let start = Instant::now();

	let collector = tokio::spawn(async move {
		let mut first_hit: Option<Duration> = None;
		let mut output = String::new();
		while let Ok(chunk) = rx.recv_async().await {
			if first_hit.is_none() && chunk.contains("hit") {
				first_hit = Some(start.elapsed());
			}
			output.push_str(&chunk);
		}
		(first_hit, output)
	});

	let result = execute_shell(
		ShellExecuteOptions {
			command: command.to_string(),
			timeout_ms: Some(30_000),
			..Default::default()
		},
		Some(tx),
		CancelToken::new(None),
	)
	.await
	.expect("shell execution");
	let total = start.elapsed();
	assert_eq!(result.exit_code, Some(0), "command failed: {command}");

	let (first_hit, output) = collector.await.expect("collector task");
	(first_hit, total, output)
}

/// Whether a `hit` chunk of `template`'s output reached the consumer while
/// its producer was still running. Each `{gate}` in `template` is replaced by
/// the quoted path of a file that does not exist yet; the producer waits
/// until it does. The test creates it once it has seen the chunk, or after
/// [`GATE_BOUND`] without one, so that a run which buffers its output still
/// ends.
#[expect(
	clippy::literal_string_with_formatting_args,
	reason = "`{gate}` is the template's placeholder for the gate's path, not Rust formatting."
)]
async fn hit_while_running(template: &str) -> bool {
	let dir = tempfile::tempdir().expect("gate directory");
	let gate = dir.path().join("gate");
	let quoted = gate
		.to_str()
		.filter(|path| !path.contains('\''))
		.expect("a path the test can quote");
	let command = template.replace("{gate}", &format!("'{quoted}'"));
	let (tx, rx) = flume::unbounded::<String>();
	let bound_passed = Arc::new(AtomicBool::new(false));

	let collector = tokio::spawn({
		let (gate, bound_passed) = (gate.clone(), Arc::clone(&bound_passed));
		async move {
			let mut seen_while_running = None;
			while let Ok(chunk) = rx.recv_async().await {
				if seen_while_running.is_none() && chunk.contains("hit") {
					seen_while_running = Some(!bound_passed.load(Ordering::SeqCst));
					open_gate(&gate);
				}
			}
			seen_while_running.unwrap_or(false)
		}
	});
	let fallback = tokio::spawn({
		let (gate, bound_passed) = (gate.clone(), Arc::clone(&bound_passed));
		async move {
			tokio::time::sleep(GATE_BOUND).await;
			bound_passed.store(true, Ordering::SeqCst);
			open_gate(&gate);
		}
	});

	let result = execute_shell(
		ShellExecuteOptions {
			command: command.clone(),
			timeout_ms: Some(GATED_TIMEOUT_MS),
			..Default::default()
		},
		Some(tx),
		CancelToken::new(None),
	)
	.await
	.expect("shell execution");
	fallback.abort();
	assert_eq!(result.exit_code, Some(0), "command failed: {command}");
	collector.await.expect("collector task")
}

fn open_gate(gate: &Path) {
	std::fs::write(gate, b"").expect("create the gate file");
}

/// A pipeline stage's output must reach the chunk callback while the pipeline
/// is still running. Regression: compound and function stages used to execute
/// inline during pipeline spawn, so downstream stages (and the consumer) saw
/// nothing until the stage exited; utility builtins used to hold stdout in an
/// exit-flushed `BufWriter`.
///
/// Each producer runs until the test has seen its first line, so only output
/// held back until the producer ends fails the check. How long a stage takes
/// to start does not: `grep` once needed 0.7 s before it read its input, on a
/// loaded machine, and failed a check that compared the first chunk's time
/// with half the run's.
#[tokio::test]
async fn pipeline_stages_stream_before_exit() {
	let wait = "until [ -e {gate} ]; do sleep 0.05; done";
	for template in [
		format!("echo hit; {wait}"),
		format!("{{ echo hit; {wait}; }} | cat"),
		format!("{{ echo hit; {wait}; }} | grep ."),
		format!("f() {{ echo hit; {wait}; }}; f | cat"),
	] {
		assert!(
			hit_while_running(&template).await,
			"`{template}`: no output reached the consumer in {GATE_BOUND:?} while the producer ran: \
			 buffered until exit"
		);
	}
}

/// Regression: a compound stage that outfills the connecting pipe's buffer
/// used to deadlock the whole shell — the stage ran inline during pipeline
/// spawn, blocking on a pipe whose reader had not been spawned yet.
#[tokio::test]
async fn compound_stage_larger_than_pipe_buffer_does_not_deadlock() {
	let (_, _, output) = run_collecting("{ seq 1 200000; echo hit; } | head -n 1").await;
	// The merged channel may also carry seq's EPIPE diagnostic once head
	// closes the pipe; the contract is that head emitted its line and the
	// pipeline terminated.
	assert_eq!(output.lines().next(), Some("1"));
}
