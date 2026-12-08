//! Pipeline-element breaks, inherited loop levels, fatal exits, and breaks
//! in in-shell substitutions and redirections, as bash 5.3.20 and zsh 5.9
//! run them. Each complete fixture record supplies both its script and its
//! expected stdout, stderr and status; no second copy of the scripts is
//! generated here. Selected in-engine rows also run across snapshots.
//!
//! `PI_LOOP_BASH` / `PI_LOOP_ZSH` select an oracle instead of obash.
//! With `PI_LOOP_BLESS`, that oracle re-records the selected rows; run one
//! test at a time (`--test-threads=1`) when updating the records.
#![cfg(unix)]

mod obash_support;

use std::{
	env, fs,
	os::unix::process::CommandExt,
	path::{Path, PathBuf},
	sync::atomic::{AtomicUsize, Ordering},
	thread,
};

use serde::{Deserialize, Serialize};

use crate::obash_support::{command, obash, output};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Dialect {
	Bash,
	Zsh,
}

impl Dialect {
	const fn name(self) -> &'static str {
		match self {
			Self::Bash => "bash",
			Self::Zsh => "zsh",
		}
	}
}

#[derive(Deserialize, Serialize)]
struct Row {
	id:     String,
	script: String,
	stdout: String,
	stderr: String,
	status: i32,
}

type Outcome = (String, String, i32);

#[derive(Clone, Copy)]
enum Runner<'a> {
	Obash,
	ObashSnapshots,
	Oracle(&'a str),
}

/// Cargo runs from the crate root; Bazel stages data under its runfiles root.
fn fixture(dialect: Dialect) -> PathBuf {
	let local = Path::new("tests/fixtures/break_in_a_pipeline_element");
	let root = if local.is_dir() {
		local.to_path_buf()
	} else {
		Path::new("crates/shell/tests/fixtures/break_in_a_pipeline_element").to_path_buf()
	};
	root.join(format!("{}.jsonl", dialect.name()))
}

fn recorded(dialect: Dialect) -> Vec<Row> {
	let text = fs::read_to_string(fixture(dialect)).expect("complete shell fixture records");
	text
		.lines()
		.map(|line| serde_json::from_str(line).expect("shell fixture row"))
		.collect()
}

/// Normalize only the shell-name prefix, as in the recorded oracle output.
fn normalized_stderr(stderr: &[u8]) -> String {
	String::from_utf8_lossy(stderr)
		.split_inclusive('\n')
		.map(|line| match line.find(": ") {
			Some(i)
				if !line[..i].contains(':')
					&& (line[..i].contains("bash")
						|| line[..i].contains("zsh")
						|| &line[..i] == "environment") =>
			{
				format!("SH{}", &line[i..])
			},
			_ => line.to_owned(),
		})
		.collect()
}

fn run_row(dialect: Dialect, runner: Runner<'_>, row: &Row) -> Outcome {
	let mut cmd = match runner {
		Runner::Oracle(program) => command(program),
		Runner::Obash | Runner::ObashSnapshots => obash(),
	};
	if matches!(runner, Runner::ObashSnapshots) {
		cmd.env("PI_SHELL_FAULT", "1:1");
	}
	if dialect == Dialect::Zsh {
		if !matches!(runner, Runner::Oracle(_)) {
			cmd.arg0("zsh");
		}
		cmd.arg("-f");
	}
	let out = if ["fatal/s/", "nofork/s/", "redir/s/"]
		.iter()
		.any(|prefix| row.id.starts_with(prefix))
	{
		let dir = tempfile::tempdir().expect("script directory");
		fs::write(dir.path().join("s.sh"), format!("{}\n", row.script)).expect("script file");
		output(cmd.current_dir(dir.path()).arg("s.sh"))
	} else {
		output(cmd.args(["-c", &row.script]))
	};
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		normalized_stderr(&out.stderr),
		out.status.code().unwrap_or(-1),
	)
}

/// Keep the old bounded eight-worker execution and deterministic result order.
fn run_all(dialect: Dialect, runner: Runner<'_>, rows: &[&Row]) -> Vec<Outcome> {
	let next = AtomicUsize::new(0);
	let results: Vec<Vec<(usize, Outcome)>> = thread::scope(|scope| {
		let workers: Vec<_> = (0..8)
			.map(|_| {
				scope.spawn(|| {
					let mut mine = Vec::new();
					loop {
						let i = next.fetch_add(1, Ordering::Relaxed);
						let Some(row) = rows.get(i) else {
							break;
						};
						mine.push((i, run_row(dialect, runner, row)));
					}
					mine
				})
			})
			.collect();
		workers
			.into_iter()
			.map(|worker| worker.join().unwrap())
			.collect()
	});
	let mut slots = vec![None; rows.len()];
	for (i, outcome) in results.into_iter().flatten() {
		slots[i] = Some(outcome);
	}
	slots.into_iter().map(Option::unwrap).collect()
}

fn assert_recorded(dialect: Dialect, rows: &[&Row], got: &[Outcome]) {
	let mut differ = Vec::new();
	for (row, outcome) in rows.iter().zip(got) {
		if (&outcome.0, &outcome.1, outcome.2) != (&row.stdout, &row.stderr, row.status) {
			differ.push(format!(
				"{}: `{}`\n  {}: {:?}\n  got: {outcome:?}",
				row.id,
				row.script,
				dialect.name(),
				(&row.stdout, &row.stderr, row.status)
			));
		}
	}
	assert!(
		differ.is_empty(),
		"{} of {} rows differ:\n{}",
		differ.len(),
		rows.len(),
		differ.join("\n")
	);
}

fn assert_rows(dialect: Dialect, prefix: &str) {
	let oracle = env::var(match dialect {
		Dialect::Bash => "PI_LOOP_BASH",
		Dialect::Zsh => "PI_LOOP_ZSH",
	})
	.ok();
	let runner = oracle.as_deref().map_or(Runner::Obash, Runner::Oracle);
	let mut records = recorded(dialect);
	assert_eq!(
		records.len(),
		if dialect == Dialect::Bash { 1153 } else { 497 },
		"all old scenarios remain recorded"
	);
	let rows: Vec<&Row> = records
		.iter()
		.filter(|row| row.id.starts_with(prefix))
		.collect();
	assert!(!rows.is_empty(), "no {prefix} fixture rows");
	let got = run_all(dialect, runner, &rows);
	if oracle.is_some() && env::var_os("PI_LOOP_BLESS").is_some() {
		for (row, (stdout, stderr, status)) in records
			.iter_mut()
			.filter(|row| row.id.starts_with(prefix))
			.zip(got)
		{
			row.stdout = stdout;
			row.stderr = stderr;
			row.status = status;
		}
		let mut text = String::new();
		for row in records {
			text.push_str(&serde_json::to_string(&row).unwrap());
			text.push('\n');
		}
		fs::write(fixture(dialect), text).expect("oracle fixture records");
	} else {
		assert_recorded(dialect, &rows, &got);
	}
}

const BASH_SNAPSHOT_ROWS: &[&str] = &[
	"grid/for/break/none/last/none",
	"grid/while/continue/2/first/pipefail",
	"grid/until/break/2/middle/none",
	"grid/cmdsub/break/none/alone/none",
	"grid/cmdsub/continue/2/last/lastpipe",
	"fork/x1/cmdsub-own-loop-break2",
	"fork/x1/bg-simple",
	"fork/lines/cmdsub",
	"fatal/c/top-element-builtin-reader",
	"fatal/c/subshell-element-builtin-reader",
	"nofork/c/funsub-in-cmdsub-more",
	"redir/c/subshell-continue",
	"redir/c/while-continue",
	"redir/c/for-continue",
];

const ZSH_SNAPSHOT_ROWS: &[&str] = &[
	"grid/subshell/break/2/alone/none",
	"grid/for/continue/none/middle/pipefail",
	"grid/cmdsub/break/2/last/none",
	"grid/function/break/none/first/none",
	"fork/x1/cmdsub-exit-trap",
	"fork/x1/bg-subshell",
];

fn assert_rows_under_snapshots(dialect: Dialect, ids: &[&str]) {
	let records = recorded(dialect);
	let rows: Vec<&Row> = records
		.iter()
		.filter(|row| ids.contains(&row.id.as_str()))
		.collect();
	assert_eq!(rows.len(), ids.len(), "a snapshot row id names no row");
	let got = run_all(dialect, Runner::ObashSnapshots, &rows);
	assert_recorded(dialect, &rows, &got);
}

#[test]
fn bash_grid_matches_bash() {
	assert_rows(Dialect::Bash, "grid/");
}

#[test]
fn zsh_grid_matches_zsh() {
	assert_rows(Dialect::Zsh, "grid/");
}

#[test]
fn bash_forks_match_bash() {
	assert_rows(Dialect::Bash, "fork/");
}

#[test]
fn zsh_forks_match_zsh() {
	assert_rows(Dialect::Zsh, "fork/");
}

#[test]
fn bash_fatal_errors_match_bash() {
	assert_rows(Dialect::Bash, "fatal/");
}

#[test]
fn bash_nofork_breaks_match_bash() {
	assert_rows(Dialect::Bash, "nofork/");
}

#[test]
fn bash_redirection_breaks_match_bash() {
	assert_rows(Dialect::Bash, "redir/");
}

#[test]
fn bash_childs_loops_survive_a_snapshot() {
	assert_rows_under_snapshots(Dialect::Bash, BASH_SNAPSHOT_ROWS);
}

#[test]
fn zsh_childs_loops_survive_a_snapshot() {
	assert_rows_under_snapshots(Dialect::Zsh, ZSH_SNAPSHOT_ROWS);
}
