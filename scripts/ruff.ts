#!/usr/bin/env bun
/**
 * `bun run lint:py` and `bun run fix:py`: ruff over `sdk/python/` with the
 * ruff pinned below, run as `python3 -m ruff`.
 *
 * A `python3` whose ruff is another version, or that has none, is refused
 * before ruff runs, so the lane's result does not depend on the ruff a machine
 * has installed. The rules and the layout ruff applies are in
 * sdk/python/omp-rpc/pyproject.toml; the version is pinned here, since that
 * package names no development dependencies.
 *
 * Usage: bun scripts/ruff.ts check|fix
 */
import * as path from "node:path";

const repoRoot = path.join(import.meta.dir, "..");
const RUFF_VERSION = "0.17.5";
const TARGETS = ["sdk/python"];

const mode = process.argv[2];
if (mode !== "check" && mode !== "fix") {
	console.error("usage: bun scripts/ruff.ts check|fix");
	process.exit(2);
}
const lane = mode === "check" ? "lint:py" : "fix:py";

const probe = Bun.spawnSync(["python3", "-m", "ruff", "--version"], { cwd: repoRoot, stdout: "pipe", stderr: "pipe" });
const found = probe.exitCode === 0 ? probe.stdout.toString("utf-8").trim() : null;
if (found !== `ruff ${RUFF_VERSION}`) {
	console.error(
		`${lane} needs ruff ${RUFF_VERSION} (scripts/ruff.ts), but ${found ? `python3 -m ruff runs ${found}` : "python3 has no ruff module"}. ` +
			`Install it with \`python3 -m pip install ruff==${RUFF_VERSION}\`.`,
	);
	process.exit(1);
}

const steps =
	mode === "check"
		? [
				["check", ...TARGETS],
				["format", "--check", ...TARGETS],
			]
		: [
				["check", "--fix", ...TARGETS],
				["format", ...TARGETS],
			];
for (const args of steps) {
	const run = Bun.spawnSync(["python3", "-m", "ruff", ...args], {
		cwd: repoRoot,
		stdout: "inherit",
		stderr: "inherit",
	});
	if (run.exitCode !== 0) process.exit(run.exitCode || 1);
}
