/**
 * Starts `bun test` on a probe file, mostly with session, storage and agent-dir variables from the caller, and checks
 * that in a run that loads the test preload the test process does not see them in `process.env` or `Bun.env`; on Linux,
 * that a Bun child started with no env file does not inherit them and that an ordinary Bun child still loads the `.env`
 * files of its directory; and that scripts/bun-test.ts starts `bun test` without them.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const probe = path.join(import.meta.dir, "fixtures", "preload-env-probe.ts");
const preload = path.join(import.meta.dir, "preload.ts");
const launcher = path.join(repoRoot, "scripts", "bun-test.ts");

/** The repository root and every package with a suite: `bun test` reads the bunfig.toml of the directory it starts in. */
const testRoots = [
	".",
	...fs
		.readdirSync(path.join(repoRoot, "packages"))
		.filter(name => fs.existsSync(path.join(repoRoot, "packages", name, "test")))
		.map(name => `packages/${name}`),
];

/** What a parent omp session exports, and names no code reads yet: the preload clears the whole namespace. */
function callerSessionEnv(dir: TempDir): Record<string, string> {
	const dsnFile = dir.join("dsn");
	fs.writeFileSync(dsnFile, "sqlite::memory:\n");
	return {
		OMP_SESSION_STORAGE: "sql",
		OMP_SESSION_SQL_DSN_FILE: dsnFile,
		OMP_SESSION_EXCLUSIVE: "1",
		PI_SESSION_FILE: dir.join("session.jsonl"),
		PI_CODING_AGENT_DIR: dir.join("agent"),
		OMP_PRELOAD_PROBE_UNREAD: "1",
		PI_PRELOAD_PROBE_UNREAD: "1",
	};
}

/** Switches the preload keeps, and a variable outside omp's namespace: both show the probe reads the environment. */
const KEPT = { OMP_TEST_PRELOAD_PROBE: "1", PI_NO_PTY: "1", PRELOAD_PROBE_PLAIN: "1" };

/**
 * On Linux the preload starts a run that inherited a cleared variable again in a clean environment, so a child started
 * without an `env`, which gets the environment the run started with, is clean too. Elsewhere it clears JavaScript's view.
 */
const RESTARTS = process.platform === "linux";

interface ProbeRun {
	output: string;
	stderr: string;
	exitCode: number | null;
	signalCode: string | number | null;
	/**
	 * The probed names the test process saw (`test`), an ordinary Bun child it started without an `env` (`child`), and a
	 * Bun child that loads no env file (`passedOn`, the environment the run gives its children).
	 */
	seen: ProbeReport | null;
	/** The report of every probe file that ran. */
	reports: ProbeReport[];
}

interface ProbeReport {
	test: string[];
	child: string[];
	passedOn: string[];
}

/** `command` in `cwd`, with `env` over this process's environment, probing `names`. */
async function runCommand(
	command: string[],
	cwd: string,
	env: Record<string, string>,
	names: string[],
	stdio: Array<"pipe" | "ignore"> = [],
): Promise<ProbeRun> {
	const child = Bun.spawn(command, {
		cwd,
		env: { ...process.env, ...env, PRELOAD_PROBE_NAMES: names.join(",") },
		stdio: ["ignore", "pipe", "pipe", ...stdio],
	});
	const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	await child.exited;
	const output = `${stdout}\n${stderr}`;
	// A `--parallel` run prints what its workers print to its stderr.
	const reports = [...output.matchAll(/^PRELOAD_PROBE (.*)$/gm)].map(match => JSON.parse(match[1]) as ProbeReport);
	return {
		output,
		stderr,
		exitCode: child.exitCode,
		signalCode: child.signalCode,
		seen: reports[0] ?? null,
		reports,
	};
}

/** `bun test <args>` in `cwd`, with `env` over this process's environment, probing `names`. */
function runProbe(
	args: string[],
	cwd: string,
	env: Record<string, string>,
	names: string[],
	stdio: Array<"pipe" | "ignore"> = [],
): Promise<ProbeRun> {
	return runCommand([process.execPath, "test", ...args], cwd, env, names, stdio);
}

/**
 * A project outside the repository whose bunfig.toml loads `preloads` and then the test preload, holding a copy of the
 * probe as `probeName`.
 */
function probeProject(dir: string, probeName = "probe.ts", preloads: string[] = []): void {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "bunfig.toml"), `[test]\npreload = ${JSON.stringify([...preloads, preload])}\n`);
	fs.copyFileSync(probe, path.join(dir, probeName));
}

describe("test preload", () => {
	it.each(testRoots)(
		"clears a caller's omp variables from a bun test started in %s",
		async root => {
			using dir = TempDir.createSync("omp-preload-env-");
			const caller = callerSessionEnv(dir);
			const names = [...Object.keys(caller), ...Object.keys(KEPT)];
			const run = await runProbe([probe], path.join(repoRoot, root), { ...caller, ...KEPT }, names);
			expect(run.exitCode, run.output).toBe(0);
			expect(run.seen?.test, run.output).toEqual(Object.keys(KEPT));
			if (RESTARTS) expect(run.seen?.passedOn, run.output).toEqual(Object.keys(KEPT));
		},
		30_000,
	);

	// No bunfig.toml loads the preload below a package directory, so there only the launcher keeps the variables out.
	it.each(["packages/coding-agent/test", "packages/coding-agent/test/session-manager"])(
		"clears a caller's omp variables from a bun test that scripts/bun-test.ts starts in %s",
		async cwd => {
			using dir = TempDir.createSync("omp-preload-env-");
			const caller = callerSessionEnv(dir);
			const names = [...Object.keys(caller), ...Object.keys(KEPT)];
			const run = await runCommand(
				[process.execPath, "--no-env-file", launcher, probe],
				path.join(repoRoot, cwd),
				{ ...caller, ...KEPT },
				names,
			);
			expect(run.exitCode, run.output).toBe(0);
			expect(run.seen?.test, run.output).toEqual(Object.keys(KEPT));
			expect(run.seen?.passedOn, run.output).toEqual(Object.keys(KEPT));
		},
		30_000,
	);

	// Bun changes to the `--cwd` directory before the preload runs, so a run started again in it must not change again.
	// The directory holds no env file, so an ordinary Bun child sees only what the run gives it.
	it.each([[["--cwd", "cwd with spaces"]], [["--cwd=cwd with spaces"]]])(
		"runs the suite a relative %p names",
		async cwdArgs => {
			using dir = TempDir.createSync("omp-preload-env-");
			probeProject(dir.join("cwd with spaces"), "relative probe.ts");
			const caller = callerSessionEnv(dir);
			const names = [...Object.keys(caller), ...Object.keys(KEPT)];
			const run = await runProbe(["./relative probe.ts", ...cwdArgs], dir.path(), { ...caller, ...KEPT }, names);
			expect(run.exitCode, run.output).toBe(0);
			expect(run.seen?.test, run.output).toEqual(Object.keys(KEPT));
			if (RESTARTS) {
				expect(run.seen?.child, run.output).toEqual(Object.keys(KEPT));
				expect(run.seen?.passedOn, run.output).toEqual(Object.keys(KEPT));
			}
		},
		30_000,
	);

	// The run loads env files into its environment; the preload clears the omp variables among them and passes on the
	// others. An ordinary Bun child loads the `.env` files of its directory again itself: that the preload cannot stop.
	it.each([
		[".env", [], true],
		[".env.test", [], true],
		["probe.env", ["--env-file", "probe.env"], false],
		["probe.env", ["--env-file=probe.env"], false],
	] as const)(
		"keeps the omp variables %s sets out of the run and passes on the others (%p)",
		async (file, envFileArgs, childLoadsFile) => {
			using dir = TempDir.createSync("omp-preload-env-");
			probeProject(dir.path());
			fs.writeFileSync(
				dir.join(file),
				`PI_CODING_AGENT_DIR=${dir.join("agent")}\nOMP_PRELOAD_PROBE_UNREAD=1\nPRELOAD_PROBE_DOTENV=1\n`,
			);
			const names = ["PI_CODING_AGENT_DIR", "OMP_PRELOAD_PROBE_UNREAD", "PRELOAD_PROBE_DOTENV"];
			const run = await runProbe([...envFileArgs, "./probe.ts"], dir.path(), {}, names);
			expect(run.exitCode, run.output).toBe(0);
			expect(run.seen?.test, run.output).toEqual(["PRELOAD_PROBE_DOTENV"]);
			if (RESTARTS) {
				expect(run.seen?.passedOn, run.output).toEqual(["PRELOAD_PROBE_DOTENV"]);
				expect(run.seen?.child, run.output).toEqual(childLoadsFile ? names : ["PRELOAD_PROBE_DOTENV"]);
			}
		},
		30_000,
	);

	// Values that look like the options a restart drops stay what they are: a test name pattern, a preload's name.
	it.each([
		[["-t", "--cwd=marker|reports"]],
		[["-t", "--env-file=marker|reports"]],
		[["--test-name-pattern=--cwd=marker|reports"]],
		[["--test-name-pattern", "--env-file=marker|reports"]],
		[["--preload", "--env-file=marker.ts"]],
	])(
		"keeps the arguments %p when it restarts",
		async extraArgs => {
			using dir = TempDir.createSync("omp-preload-env-");
			probeProject(dir.path());
			fs.mkdirSync(dir.join("node_modules"));
			fs.writeFileSync(
				dir.join("node_modules", "--env-file=marker.ts"),
				"process.env.PRELOAD_PROBE_MARKER = '1';\n",
			);
			const caller = callerSessionEnv(dir);
			const names = [...Object.keys(caller), ...Object.keys(KEPT), "PRELOAD_PROBE_MARKER"];
			const run = await runProbe(["./probe.ts", ...extraArgs], dir.path(), { ...caller, ...KEPT }, names);
			expect(run.exitCode, run.output).toBe(0);
			const marked = extraArgs[0] === "--preload" ? ["PRELOAD_PROBE_MARKER"] : [];
			expect(run.seen?.test, run.output).toEqual([...Object.keys(KEPT), ...marked]);
		},
		30_000,
	);

	it.each(["SIGTERM", "SIGINT"])(
		"ends by %s when a signal kills the run, as a run that inherited nothing to clear does",
		async signal => {
			using dir = TempDir.createSync("omp-preload-env-");
			const cwd = path.join(repoRoot, "packages/coding-agent");
			const control = await runProbe([probe], cwd, { PRELOAD_PROBE_KILL: signal }, []);
			expect(control.signalCode, control.output).toBe(signal);
			const run = await runProbe([probe], cwd, { ...callerSessionEnv(dir), PRELOAD_PROBE_KILL: signal }, []);
			expect(run.exitCode, run.output).toBeNull();
			expect(run.signalCode, run.output).toBe(signal);
		},
		30_000,
	);

	// Bun marks every descriptor above stderr close-on-exec as it starts, so the new start closes any its caller passed.
	it.skipIf(!RESTARTS)(
		"starts again in a clean environment when its caller passed a descriptor above stderr",
		async () => {
			using dir = TempDir.createSync("omp-preload-env-");
			const caller = callerSessionEnv(dir);
			const names = [...Object.keys(caller), ...Object.keys(KEPT)];
			const cwd = path.join(repoRoot, "packages/coding-agent");
			const run = await runProbe([probe], cwd, { ...caller, ...KEPT }, names, ["pipe"]);
			expect(run.exitCode, run.output).toBe(0);
			expect(run.seen?.test, run.output).toEqual(Object.keys(KEPT));
			expect(run.seen?.passedOn, run.output).toEqual(Object.keys(KEPT));
		},
		30_000,
	);

	// Under `--watch` Bun holds every module it loaded open, the preload too, and runs the suite again when one changes.
	it.skipIf(!RESTARTS)(
		"starts a --watch run again in a clean environment, and runs it again clean after a change",
		async () => {
			using dir = TempDir.createSync("omp-preload-env-");
			probeProject(dir.path());
			const caller = callerSessionEnv(dir);
			const names = [...Object.keys(caller), ...Object.keys(KEPT)];
			const child = Bun.spawn([process.execPath, "test", "--watch", "./probe.ts"], {
				cwd: dir.path(),
				env: { ...process.env, ...caller, ...KEPT, PRELOAD_PROBE_NAMES: names.join(",") },
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 25_000,
			});
			const stderr = new Response(child.stderr).text();
			const decoder = new TextDecoder();
			let stdout = "";
			let edited = false;
			for await (const chunk of child.stdout) {
				stdout += decoder.decode(chunk, { stream: true });
				const reports = stdout.match(/^PRELOAD_PROBE .*$/gm)?.length ?? 0;
				if (reports >= 2) break;
				if (reports === 1 && !edited) {
					edited = true;
					fs.appendFileSync(dir.join("probe.ts"), "// changed\n");
				}
			}
			child.kill();
			await child.exited;
			const output = `${stdout}\n${await stderr}`;
			const seen = [...stdout.matchAll(/^PRELOAD_PROBE (.*)$/gm)].map(match => JSON.parse(match[1]));
			expect(seen.length, output).toBe(2);
			for (const run of seen) {
				expect(run.test, output).toEqual(Object.keys(KEPT));
				expect(run.passedOn, output).toEqual(Object.keys(KEPT));
			}
		},
		30_000,
	);

	// A `--parallel` coordinator does not load the preload, and its workers cannot start again (see preload.ts): a
	// parallel run is clean when it starts clean, as scripts/bun-test.ts starts it. Started directly from a caller with
	// the variables set, its workers refuse, and no test runs.
	it.each([
		["bun test", false],
		["bun test", true],
		["scripts/bun-test.ts", false],
		["scripts/bun-test.ts", true],
	] as const)(
		"runs two files with --parallel=2 through %s, the caller's variables set: %p",
		async (via, dirty) => {
			using dir = TempDir.createSync("omp-preload-env-");
			probeProject(dir.path(), "a.test.ts");
			fs.copyFileSync(probe, dir.join("b.test.ts"));
			const caller = callerSessionEnv(dir);
			const names = [...Object.keys(caller), ...Object.keys(KEPT)];
			const args = ["--parallel=2", "./a.test.ts", "./b.test.ts"];
			const command =
				via === "bun test"
					? [process.execPath, "test", ...args]
					: [process.execPath, "--no-env-file", launcher, ...args];
			const run = await runCommand(command, dir.path(), { ...(dirty ? caller : {}), ...KEPT }, names);
			if (dirty && via === "bun test" && RESTARTS) {
				expect(run.exitCode, run.output).toBe(1);
				expect(run.reports, run.output).toEqual([]);
				expect(run.stderr).toContain("this --parallel worker got");
				expect(run.stderr).toContain("PI_CODING_AGENT_DIR");
				expect(run.stderr).toContain(launcher);
				return;
			}
			expect(run.exitCode, run.output).toBe(0);
			expect(run.reports.length, run.output).toBe(2);
			for (const seen of run.reports) {
				expect(seen.test, run.output).toEqual(Object.keys(KEPT));
				if (dirty && via === "bun test") continue; // Elsewhere than Linux the workers clear JavaScript's view only.
				expect(seen.child, run.output).toEqual(Object.keys(KEPT));
				expect(seen.passedOn, run.output).toEqual(Object.keys(KEPT));
			}
		},
		30_000,
	);

	// The CI runner adds --parallel to every chunk. Its smallest chunk, one package's suite, passes from a caller with the
	// variables set as from one without: a worker that got one would refuse and fail the chunk.
	it.each([false, true])(
		"runs a chunk of scripts/ci-test-ts.ts with --parallel, the caller's variables set: %p",
		async dirty => {
			using dir = TempDir.createSync("omp-preload-env-");
			const runner = path.join(repoRoot, "scripts", "ci-test-ts.ts");
			// The runner starts `bun test` by name: let that be the Bun that runs this test.
			const env = {
				...(dirty ? callerSessionEnv(dir) : {}),
				PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
			};
			const plan = await runCommand([process.execPath, runner, "workspace", "--dry-run"], repoRoot, env, []);
			const chunks = [...plan.output.matchAll(/^==> (.+)$/gm)].map(match => match[1]);
			const shard = chunks.indexOf("packages/omptype") + 1;
			expect(shard, plan.output).toBeGreaterThan(0);
			// A worker that starts again without its connection can spin: the runner's watchdog ends the chunk in time.
			const run = await runCommand(
				[process.execPath, runner, "workspace", "--full"],
				repoRoot,
				{ ...env, OMP_TEST_SHARD: `${shard}/${chunks.length}`, OMP_TEST_CHUNK_TIMEOUT: "90" },
				[],
			);
			expect(run.exitCode, run.output).toBe(0);
			expect(run.output).toMatch(/^\$ bun test .*--parallel=/m);
			expect(run.output).not.toContain("test preload:");
		},
		120_000,
	);

	it.skipIf(!RESTARTS).each([
		[
			"refused",
			'process.execve = () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); };\n',
			"EACCES",
		],
		["unavailable", "delete process.execve;\n", "process.execve"],
	])(
		"fails, and runs no test, when a new start is %s",
		async (_case, breakExecve, reason) => {
			using dir = TempDir.createSync("omp-preload-env-");
			fs.writeFileSync(dir.join("break-execve.ts"), breakExecve);
			probeProject(dir.path(), "probe.ts", [dir.join("break-execve.ts")]);
			const run = await runProbe(["./probe.ts"], dir.path(), callerSessionEnv(dir), []);
			expect(run.exitCode, run.output).toBe(1);
			expect(run.seen, run.output).toBeNull();
			expect(run.stderr).toContain(reason);
		},
		30_000,
	);
});
