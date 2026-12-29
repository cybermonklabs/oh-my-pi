import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

// run-rs-task.ts decides whether the Rust half of `bun check` runs. Each case
// copies the real script into a throwaway git repo and runs `check:rs` there with
// `cargo` shadowed by a stub on PATH, so a case observes exactly what a
// contributor does: whether cargo ran, the line the gate printed, and its exit
// code. No Rust is built.

const cleanups: (() => Promise<void>)[] = [];
// Each case builds and clones a repository and spawns bun; on a loaded host
// that outruns bun's 5 s default.
const CASE_TIMEOUT_MS = 30_000;

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface Fixture {
	root: string;
	/** Bare-bones stand-in for the main repository: two commits on `main`. */
	origin: string;
	/** A full clone of `origin`, so `origin/main` exists. */
	work: string;
	shimDir: string;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
	const result = await $`git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false ${args}`
		.cwd(cwd)
		.quiet();
	return result.text();
}

async function writeExecutable(file: string, content: string): Promise<void> {
	await Bun.write(file, content);
	await fs.chmod(file, 0o755);
}

async function makeFixture(): Promise<Fixture> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-run-rs-task-"));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const origin = path.join(root, "origin");
	const work = path.join(root, "work");
	const shimDir = path.join(root, "bin");
	// `rustup` fails so the script falls back to the `cargo` on PATH: the stub.
	await writeExecutable(path.join(shimDir, "rustup"), "#!/bin/sh\nexit 1\n");
	await writeExecutable(path.join(shimDir, "cargo"), '#!/bin/sh\necho "cargo-stub $*"\n');

	// The script with the modules it imports for test:rs's environment, at their repository paths,
	// and the root's bunfig.toml, which a checkout has.
	const repoRoot = path.join(import.meta.dir, "..");
	for (const file of [
		"bunfig.toml",
		"scripts/run-rs-task.ts",
		"scripts/test-env.ts",
		"scripts/test-env-names.json",
		"scripts/process-environment.ts",
		"packages/utils/src/test-runtime.ts",
	]) {
		await Bun.write(path.join(origin, file), Bun.file(path.join(repoRoot, file)));
	}
	await Bun.write(path.join(origin, "packages/app/src/a.ts"), "export const a = 1;\n");
	await Bun.write(path.join(origin, "crates/x/src/lib.rs"), "pub fn x() {}\n");
	await git(origin, "init", "-q", "-b", "main");
	await git(origin, "add", "-A");
	await git(origin, "commit", "-q", "-m", "base");
	// A second commit, so a depth-1 clone is really shallow.
	await commitFile(origin, "packages/app/src/a.ts", "export const a = 2;\n", "second");
	await git(root, "clone", "-q", origin, work);
	return { root, origin, work, shimDir };
}

async function commitFile(repo: string, file: string, content: string, message: string): Promise<void> {
	await Bun.write(path.join(repo, file), content);
	await git(repo, "add", "-A");
	await git(repo, "commit", "-q", "-m", message);
}

/** What a contributor sees from one gate run. */
interface CheckRsResult {
	exitCode: number;
	output: string;
	cargoRan: boolean;
}

async function runCheckRs(
	fixture: Fixture,
	cwd: string,
	env: Record<string, string> = {},
	bunArgs: string[] = [],
): Promise<CheckRsResult> {
	const base: Record<string, string | undefined> = { ...process.env };
	// The ambient environment must not decide the case: an omp shell exports
	// CI=true, a GitHub runner exports GITHUB_ACTIONS, and a git hook exports GIT_DIR.
	for (const key of ["CI", "GITHUB_ACTIONS", "OMP_FORCE_RUST_TASKS", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
		delete base[key];
	}
	const proc = Bun.spawn([process.execPath, ...bunArgs, "scripts/run-rs-task.ts", "check:rs"], {
		cwd,
		env: { ...base, ...env, PATH: `${fixture.shimDir}${path.delimiter}${process.env.PATH ?? ""}` },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	const output = `${stdout}${stderr}`;
	return { exitCode, output, cargoRan: output.includes("cargo-stub clippy") };
}

describe.skipIf(process.platform === "win32")("run-rs-task.ts check:rs", () => {
	// Failure mode: a contributor commits a Rust change, runs `bun check` on the
	// clean tree, and gets a green gate that never looked at their Rust.
	test(
		"a committed Rust change on a clean tree runs the Rust gate and names the file",
		async () => {
			const fixture = await makeFixture();
			await git(fixture.work, "switch", "-q", "-c", "feature");
			await commitFile(fixture.work, "crates/x/src/lib.rs", "pub fn x() -> u8 { 1 }\n", "rust change");

			const result = await runCheckRs(fixture, fixture.work);

			expect(result.cargoRan).toBe(true);
			expect(result.output).toContain("crates/x/src/lib.rs");
			expect(result.exitCode).toBe(0);
		},
		CASE_TIMEOUT_MS,
	);

	// Failure mode: omp exports CI=true into every agent command, so every agent's
	// `bun check` on a TypeScript-only change paid a full `cargo clippy --workspace`.
	test(
		"a TypeScript-only commit skips the Rust half under CI=true and says why",
		async () => {
			const fixture = await makeFixture();
			await git(fixture.work, "remote", "add", "upstream", `file://${fixture.origin}`);
			await git(fixture.work, "fetch", "-q", "upstream");
			await git(fixture.work, "switch", "-q", "--detach");
			await commitFile(fixture.work, "packages/app/src/a.ts", "export const a = 3;\n", "ts change");

			const result = await runCheckRs(fixture, fixture.work, { CI: "true" });

			expect(result.cargoRan).toBe(false);
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain("Skipping check:rs");
		},
		CASE_TIMEOUT_MS,
	);

	// Failure mode: a developer keeps a `.env` at the root of their checkout. Bun loaded it into this
	// runner before any of its code ran, so the file decided whether the Rust half ran, and every
	// name in it reached cargo, rustup and git. The checkout's bunfig.toml turns that load off; where
	// a runner starts without it, the runner drops what Bun loaded. A file the developer names with
	// `--env-file`, and the same name given at launch, still decide, as the developer means them to.
	test(
		"a `.env` in the checkout decides nothing, and a named file or the launch still does",
		async () => {
			const fixture = await makeFixture();
			await git(fixture.work, "remote", "add", "upstream", `file://${fixture.origin}`);
			await git(fixture.work, "fetch", "-q", "upstream");
			await git(fixture.work, "switch", "-q", "--detach");
			await commitFile(fixture.work, "packages/app/src/a.ts", "export const a = 3;\n", "ts change");
			await Bun.write(path.join(fixture.work, ".env"), "OMP_FORCE_RUST_TASKS=1\n");
			// What a Bun program started in the checkout reads of the file.
			const bunReads = () =>
				Bun.spawnSync([process.execPath, "-e", "process.stdout.write(process.env.OMP_FORCE_RUST_TASKS ?? '')"], {
					cwd: fixture.work,
					env: { ...process.env, OMP_FORCE_RUST_TASKS: undefined },
					stdout: "pipe",
				}).stdout.toString();
			const seen = (result: CheckRsResult) => ({
				ran: result.cargoRan,
				skipped: result.output.includes("Skipping check:rs"),
				exitCode: result.exitCode,
			});

			const withSetting = { bun: bunReads(), runner: seen(await runCheckRs(fixture, fixture.work)) };
			const named = seen(await runCheckRs(fixture, fixture.work, {}, ["--env-file=.env"]));
			const fromLaunch = seen(await runCheckRs(fixture, fixture.work, { OMP_FORCE_RUST_TASKS: "1" }));
			// Without the setting Bun loads the file, into the runner too, which drops it.
			await fs.rm(path.join(fixture.work, "bunfig.toml"));
			const withoutSetting = { bun: bunReads(), runner: seen(await runCheckRs(fixture, fixture.work)) };

			const skipped = { ran: false, skipped: true, exitCode: 0 };
			expect({ withSetting, withoutSetting, named: named.ran, fromLaunch: fromLaunch.ran }).toEqual({
				withSetting: { bun: "", runner: skipped },
				withoutSetting: { bun: "1", runner: skipped },
				named: true,
				fromLaunch: true,
			});
		},
		CASE_TIMEOUT_MS,
	);

	// Failure mode: `git status` folds an untracked directory into one
	// `crates/newcrate/` entry, so a brand-new crate looks like no Rust change at all.
	test(
		"a new untracked crate runs the Rust gate",
		async () => {
			const fixture = await makeFixture();
			await Bun.write(path.join(fixture.work, "crates/newcrate/Cargo.toml"), '[package]\nname = "newcrate"\n');
			await Bun.write(path.join(fixture.work, "crates/newcrate/src/lib.rs"), "pub fn y() {}\n");

			const result = await runCheckRs(fixture, fixture.work);

			expect(result.cargoRan).toBe(true);
			expect(result.output).toContain("crates/newcrate/");
		},
		CASE_TIMEOUT_MS,
	);
});

/** A cargo stub that prints the RUSTUP_TOOLCHAIN it was started with. */
const ECHO_TOOLCHAIN_CARGO = '#!/bin/sh\necho "cargo-stub toolchain=$RUSTUP_TOOLCHAIN $*"\n';

/**
 * A fixture whose `rustup which cargo` behaves as rustup does: it names the
 * cargo of the toolchain RUSTUP_TOOLCHAIN gives when that is set, else the
 * cargo of `toolchain`, the repository's pin. Each cargo sits in a
 * rustup-shaped toolchain directory and prints the RUSTUP_TOOLCHAIN it sees,
 * which is what cargo's rustup-proxied `fmt` and `clippy` subcommands obey.
 */
async function makeToolchainFixture(toolchain: string): Promise<Fixture> {
	const fixture = await makeFixture();
	const toolchains = path.join(fixture.root, "rustup-home", "toolchains");
	for (const name of [toolchain, "1.98.0"]) {
		await writeExecutable(path.join(toolchains, name, "bin", "cargo"), ECHO_TOOLCHAIN_CARGO);
	}
	await writeExecutable(
		path.join(fixture.shimDir, "rustup"),
		`#!/bin/sh\n[ "$1 $2" = "which cargo" ] || exit 1\necho ${JSON.stringify(toolchains)}/\${RUSTUP_TOOLCHAIN:-${toolchain}}/bin/cargo\n`,
	);
	return fixture;
}

describe.skipIf(process.platform === "win32")("run-rs-task.ts toolchain", () => {
	// Failure mode: a shell carries RUSTUP_TOOLCHAIN (mise exports its global rust
	// pin). rustup obeys it over `rust-toolchain.toml`, so `rustup which cargo`
	// names that toolchain's cargo, and cargo's rustup proxies run its rustfmt and
	// clippy too: `check:rs` reports format drift in files nobody touched, or the
	// build fails on the pinned nightly's features.
	test(
		"every cargo command runs the repository's pinned toolchain, not the caller's",
		async () => {
			const pinned = "nightly-2099-01-01-x86_64-unknown-linux-gnu";
			const fixture = await makeToolchainFixture(pinned);

			const result = await runCheckRs(fixture, fixture.work, {
				OMP_FORCE_RUST_TASKS: "1",
				RUSTUP_TOOLCHAIN: "1.98.0",
			});

			expect(result.exitCode).toBe(0);
			expect(result.output).toContain(`cargo-stub toolchain=${pinned} fmt --all -- --check`);
			expect(result.output).toContain(`cargo-stub toolchain=${pinned} clippy --workspace`);
			expect(result.output).not.toContain("toolchain=1.98.0");
		},
		CASE_TIMEOUT_MS,
	);

	// A cargo that is not a rustup toolchain's own binary names no toolchain, so
	// the caller's choice is left as it is rather than replaced by a guess.
	test(
		"a cargo found on PATH leaves the caller's RUSTUP_TOOLCHAIN alone",
		async () => {
			const fixture = await makeFixture();
			await writeExecutable(path.join(fixture.shimDir, "cargo"), ECHO_TOOLCHAIN_CARGO);

			const result = await runCheckRs(fixture, fixture.work, {
				OMP_FORCE_RUST_TASKS: "1",
				RUSTUP_TOOLCHAIN: "1.98.0",
			});

			expect(result.exitCode).toBe(0);
			expect(result.output).toContain("cargo-stub toolchain=1.98.0 fmt --all -- --check");
		},
		CASE_TIMEOUT_MS,
	);
});
