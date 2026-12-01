//! WIP measurement for can1357/oh-my-pi#21249, not part of the pull request.
//!
//! Times warm-cache walks of natives' `glob()` path: pattern `**/*`, hidden
//! entries skipped, ignore files honoured, no symlink followed, the listing
//! cache on (what autocomplete and @-mentions pass). One cold walk fills the
//! cache, then RUNS timed walks follow. The stats of two missing paths mark
//! the timed walks for strace.
//!
//! Usage: warm_bench ROOT RUNS [--node-modules]

use std::{path::PathBuf, time::Instant};

use omp_xfs::{
	FileType, Fs,
	glob::{self, GlobOptions},
	walk,
};

#[tokio::main]
async fn main() {
	let mut args = std::env::args().skip(1);
	let root = PathBuf::from(args.next().expect("ROOT"));
	let runs: usize = args.next().expect("RUNS").parse().expect("RUNS");
	let node_modules = args.next().as_deref() == Some("--node-modules");
	let fs = Fs::native();
	let opts = GlobOptions {
		pattern: "**/*".into(),
		recursive: true,
		include_node_modules: node_modules.then_some(true),
		walk: walk::Options { gitignore: true, cache: true, ..walk::Options::default() },
		..GlobOptions::default()
	};
	let start = Instant::now();
	let cold = glob::glob(&fs, &root, &opts).await.expect("glob");
	let cold_ms = start.elapsed().as_secs_f64() * 1e3;
	let dirs = cold.iter().filter(|m| m.file_type == FileType::Dir).count();
	let _ = std::fs::symlink_metadata("/xfs-bench-mark-begin");
	let mut times = Vec::with_capacity(runs);
	for _ in 0..runs {
		let start = Instant::now();
		let warm = glob::glob(&fs, &root, &opts).await.expect("glob");
		times.push(start.elapsed().as_secs_f64() * 1e3);
		assert_eq!(warm.len(), cold.len(), "a warm walk listed another tree");
	}
	let _ = std::fs::symlink_metadata("/xfs-bench-mark-end");
	times.sort_by(f64::total_cmp);
	let mean = times.iter().sum::<f64>() / times.len().max(1) as f64;
	println!(
		"bench: walk root={} matches={} dirs={dirs} cold={cold_ms:.1}ms runs={runs} median={:.2}ms \
		 min={:.2}ms max={:.2}ms mean={mean:.2}ms",
		root.display(),
		cold.len(),
		times.get(times.len() / 2).copied().unwrap_or(f64::NAN),
		times.first().copied().unwrap_or(f64::NAN),
		times.last().copied().unwrap_or(f64::NAN),
	);
}
