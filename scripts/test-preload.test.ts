import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..");
const fixture = path.join(import.meta.dir, "test-preload.fixture.ts");

/**
 * The per-test timeout of the fixture's run, which also bounds each hook of that run, a preloaded
 * file's included. Bun's default, 5 s, is too short for a loaded runner: the test starts a Worker, a
 * shell and a terminal, and took 5.5 s to 12 s on a machine at a load of 2,400. It ends only a test
 * or hook that waits: a child blocked in a synchronous call, or still loading its preload, runs on.
 */
const FIXTURE_TIMEOUT_MS = 60_000;
/**
 * Each case's own deadline for the fixture's run: its timeout, and time for the child to start and
 * to exit. At the deadline the case ends every process of the run. Bun's own cleanup at a case's
 * timeout sends the child one SIGTERM, which a child that ignores it outlives, and it reaches no
 * descendant: not one that keeps the child's pipes open after the child exits, and not the native
 * shell's or terminal's children, which start sessions of their own.
 */
const FIXTURE_DEADLINE_MS = FIXTURE_TIMEOUT_MS + 30_000;
/** How long the run's processes have after SIGTERM before SIGKILL, and the pipes after that. */
const KILL_GRACE_MS = 2_000;
/** A case's bound, which the deadline, the kill and the reads end well before. */
const CASE_TIMEOUT_MS = FIXTURE_DEADLINE_MS + 30_000;
/**
 * The name of the token each case gives its fixture's run. Every process of the run inherits it, in
 * any process group or session and after its parent is gone, so the case finds them all by it. The
 * `PI_TEST_` prefix keeps it through the test preload (scripts/test-env.ts).
 */
const RUN_TOKEN = "PI_TEST_PRELOAD_RUN";

/** The pids of the processes whose environment holds `entry` (`NAME=value`), on Linux. */
function processesWith(entry: string): number[] {
	if (process.platform !== "linux") return [];
	const pids: number[] = [];
	for (const name of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
		let environ: string;
		try {
			environ = fs.readFileSync(`/proc/${name}/environ`, "latin1");
		} catch {
			continue; // gone, or another user's
		}
		if (`\0${environ}`.includes(`\0${entry}\0`)) pids.push(Number(name));
	}
	return pids;
}

/** Ends every process whose environment holds `entry`: SIGTERM, then SIGKILL until none is left. */
async function endProcesses(entry: string): Promise<void> {
	let signal: NodeJS.Signals = "SIGTERM";
	for (let round = 0; round < 50; round++) {
		const pids = processesWith(entry);
		if (pids.length === 0) return;
		for (const pid of pids) {
			try {
				process.kill(pid, signal);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		}
		await Bun.sleep(signal === "SIGTERM" ? KILL_GRACE_MS : 100);
		signal = "SIGKILL";
	}
	throw new Error(`processes with ${entry} outlived 49 SIGKILLs: ${processesWith(entry).join(", ")}`);
}

/** Reads `stream` to its end, or what arrived before `stop` settles. */
async function readUntil(stream: ReadableStream<Uint8Array>, stop: Promise<void>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	void stop.then(() => reader.cancel());
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		text += decoder.decode(value, { stream: true });
	}
}

/** Every directory a `bun test` run starts in: the repository root and each workspace with tests. */
async function testRoots(): Promise<string[]> {
	const manifest: { workspaces: string[] | { packages: string[] } } = await Bun.file(
		path.join(repoRoot, "package.json"),
	).json();
	const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces.packages;
	const roots = ["."];
	for (const pattern of patterns) {
		for await (const dir of new Bun.Glob(pattern).scan({ cwd: repoRoot, onlyFiles: false })) {
			if (!fs.existsSync(path.join(repoRoot, dir, "package.json"))) continue;
			const tests = new Bun.Glob("{src,test}/**/*.test.ts").scan({ cwd: path.join(repoRoot, dir) });
			if (!(await tests.next()).done) roots.push(dir);
		}
	}
	return roots.sort();
}

const roots = await testRoots();

describe("the test preload", () => {
	it("finds the repository's test roots", () => {
		expect(roots).toEqual(expect.arrayContaining([".", "packages/ai", "packages/coding-agent", "packages/utils"]));
	});

	// A direct `bun test` starts without the marker, and Bun reads only the bunfig.toml of
	// the directory it runs in, so each test root must preload the marker on its own.
	it.each(roots)(
		"marks every child a direct `bun test` in %s spawns",
		async root => {
			// The run stays in this process's group, which ts.sh's `timeout` signals; the token lets the
			// case, and ts.sh after the unit, find the processes that leave it.
			const token = crypto.randomUUID();
			const entry = `${RUN_TOKEN}=${token}`;
			const proc = Bun.spawn([process.execPath, "test", "--timeout", String(FIXTURE_TIMEOUT_MS), fixture], {
				cwd: path.join(repoRoot, root),
				env: { ...process.env, PI_TEST_RUNTIME: undefined, [RUN_TOKEN]: token },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			// The one path that signals the run's processes, which the case awaits before it returns.
			let ending: Promise<void> | undefined;
			const endRun = () => (ending ??= endProcesses(entry));
			let deadline: string | undefined;
			const reads = Promise.withResolvers<void>();
			const timer = setTimeout(() => {
				deadline = `the fixture's run did not end within ${FIXTURE_DEADLINE_MS / 1000} s, so its processes were killed`;
				// A process without the token (one that cleared its environment) may still hold a pipe.
				void endRun()
					.then(() => Bun.sleep(KILL_GRACE_MS))
					.catch(() => {}) // the case's own await of endRun() reports it
					.finally(() => reads.resolve());
			}, FIXTURE_DEADLINE_MS);
			let output: [string, string, number];
			try {
				output = await Promise.all([
					readUntil(proc.stdout, reads.promise),
					readUntil(proc.stderr, reads.promise),
					proc.exited,
				]);
			} finally {
				clearTimeout(timer);
				// What the run left behind once the child exited, holding no pipe.
				await endRun();
			}
			const [stdout, stderr, exitCode] = output;
			const line = `${stdout}\n${stderr}`.split("\n").find(entry => entry.startsWith("CHILD_MARKERS "));
			expect({
				deadline,
				exitCode,
				// Bun writes the run's report, with each failure, to stderr.
				stderr: exitCode === 0 && deadline === undefined ? "" : stderr,
				received: line && JSON.parse(line.slice("CHILD_MARKERS ".length)),
			}).toEqual({
				deadline: undefined,
				exitCode: 0,
				stderr: "",
				received: {
					bunSpawn: "1",
					bunSpawnCmd: "1",
					bunSpawnSync: "1",
					bunSpawnSyncCmd: "1",
					processEnv: "1",
					nodeChildProcess: "1",
					bunShell: "1",
					// The next four copy the environment of the process, not the test's JavaScript
					// realm: native code reads it directly, and a Worker builds its children's from it.
					nativeShell: "1",
					nativePty: "1",
					workerBunSpawn: "1",
					workerBunSpawnSync: "1",
					// A test that runs a child as production removes the marker itself.
					removedByCaller: "unset",
				},
			});
		},
		CASE_TIMEOUT_MS,
	);
});
