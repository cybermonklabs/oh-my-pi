import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..");
const fixture = path.join(import.meta.dir, "test-preload.fixture.ts");
const reaper = path.join(import.meta.dir, "test-preload.reaper.ts");

/**
 * The per-test timeout of the fixture's run, which also bounds each hook of that run, a preloaded
 * file's included. Bun's default, 5 s, is too short for a loaded runner: the test starts a Worker, a
 * shell and a terminal, and took 5.5 s to 12 s on a machine at a load of 2,400. It ends only a test
 * or hook that waits: a child blocked in a synchronous call, or still loading its preload, runs on.
 */
const FIXTURE_TIMEOUT_MS = 60_000;
/**
 * Each case's own deadline for the fixture's run: its timeout, and time for the child to start and
 * to exit. At the deadline the case stops the run, and the run's processes end however they behave.
 * Bun's own cleanup at a case's timeout sends the child one SIGTERM, which a child that ignores it
 * outlives, and reaches no descendant: not one that keeps the child's pipes open after the child
 * exits, and not the native shell's or terminal's children, which start sessions of their own.
 */
const FIXTURE_DEADLINE_MS = FIXTURE_TIMEOUT_MS + 30_000;
/**
 * How long the reaper has, after the deadline's SIGTERM, to end the run's processes (2 s of grace,
 * then SIGKILL) and exit, before the case kills it. A reaper in uninterruptible sleep outlives even
 * that SIGKILL, and the case then runs to its own bound.
 */
const STOP_MS = 10_000;
/** How long the pipes have after the last kill, and a process group outside Linux after SIGTERM. */
const KILL_GRACE_MS = 2_000;
/** A case's bound: the deadline, the stop and the pipes' grace (102 s) end well before it. */
const CASE_TIMEOUT_MS = FIXTURE_DEADLINE_MS + 30_000;

/** Signals every process in the group `group` leads; a group with no process left is no error. */
function signalGroup(group: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-group, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

/** Whether the process that started as `pid` at `start` (clock ticks since boot) still runs. */
function stillRuns({ pid, start }: { pid: number; start: number }): boolean {
	let stat: string;
	try {
		stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch {
		return false;
	}
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return fields[0] !== "Z" && Number(fields[19]) === start;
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

	// The reaper's looks at its children only find whom to signal: it reports complete when the kernel says
	// it has no child left. Looks that miss a live adopted child (two in a row, as two fork-and-exits can
	// make them; or every look) are made by TEST_PRELOAD_REAPER_BLIND_LOOKS.
	it.if(process.platform === "linux")(
		"reports a complete cleanup only when the kernel says no child is left",
		async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-preload-reaper-"));
			const left: number[] = [];
			try {
				const reap = async (blind: string) => {
					const report = path.join(dir, `report-${blind}.json`);
					const pidFile = path.join(dir, `pid-${blind}`);
					const proc = Bun.spawn(
						[
							process.execPath,
							"--no-env-file",
							reaper,
							report,
							"--",
							"sh",
							"-c",
							`sleep 600 >/dev/null 2>&1 & echo $! > '${pidFile}'`,
						],
						{
							env: { ...process.env, TEST_PRELOAD_REAPER_BLIND_LOOKS: blind },
							stdin: "ignore",
							stdout: "ignore",
							stderr: "inherit",
						},
					);
					await proc.exited;
					const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
					let running = false;
					try {
						// The reaper reaped what it ended; a live process here is one it left.
						running = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[0] !== "Z";
					} catch {
						// gone
					}
					if (running) left.push(pid);
					const { complete } = JSON.parse(fs.readFileSync(report, "utf8")) as { complete: boolean };
					return { exit: proc.exitCode, complete, running };
				};
				expect(await reap("2")).toEqual({ exit: 0, complete: true, running: false });
				expect(await reap("all")).toEqual({ exit: 0, complete: false, running: true });
			} finally {
				for (const pid of left) process.kill(pid, "SIGKILL");
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
		60_000,
	); // each blind look waits 100 ms: about 6 s for the reaper that never sees its child

	// A direct `bun test` starts without the marker, and Bun reads only the bunfig.toml of
	// the directory it runs in, so each test root must preload the marker on its own.
	it.each(roots)(
		"marks every child a direct `bun test` in %s spawns",
		async root => {
			const linux = process.platform === "linux";
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-preload-case-"));
			const report = path.join(dir, "reaper.json");
			const run = [process.execPath, "test", "--timeout", String(FIXTURE_TIMEOUT_MS), fixture];
			// On Linux a child subreaper runs the fixture (test-preload.reaper.ts): every process of the run
			// stays below it until it ends, and it ends them all when the run ends or at the deadline. It
			// stays in this process's group, which ts.sh's `timeout` and a terminal's Ctrl-C signal.
			// Elsewhere the run leads a process group of its own, which the deadline signals.
			const proc = Bun.spawn(linux ? [process.execPath, "--no-env-file", reaper, report, "--", ...run] : run, {
				cwd: path.join(repoRoot, root),
				env: { ...process.env, PI_TEST_RUNTIME: undefined },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				detached: !linux,
			});
			let deadline: string | undefined;
			const reads = Promise.withResolvers<void>();
			// The deadline's stop, the one path that signals the run, which the case awaits before it returns.
			// Its waits are real time: it ends real processes that ignore what they are sent.
			let stopping: Promise<void> | undefined;
			const stop = async () => {
				deadline = `the fixture's run did not end within ${FIXTURE_DEADLINE_MS / 1000} s, so it was stopped`;
				if (linux) {
					// The reaper ends every process below it and exits; one that does not is killed through
					// Bun's handle, which signals it only while Bun has not seen it exit. If it dies before
					// writing its report, the processes below it go to the next subreaper up (ts.sh's
					// `sc.py reap` in CI, which ends them) or to init (a local run), and the case fails.
					proc.kill("SIGTERM");
					await Promise.race([proc.exited, Bun.sleep(STOP_MS)]);
					proc.kill("SIGKILL");
				} else {
					// A process group, signalled by its number: the group leader is this case's unreaped
					// child, so the number still names it here.
					signalGroup(proc.pid, "SIGTERM");
					await Bun.sleep(KILL_GRACE_MS);
					signalGroup(proc.pid, "SIGKILL");
				}
				// A process that is not the run's own any more may still hold a pipe.
				await Bun.sleep(KILL_GRACE_MS);
				reads.resolve();
			};
			const timer = setTimeout(() => {
				stopping = stop();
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
				await stopping;
				// Outside Linux, what the run left in its group once it ended, holding no pipe.
				if (!linux) signalGroup(proc.pid, "SIGKILL");
			}
			let cleanup: unknown;
			try {
				cleanup = linux ? JSON.parse(fs.readFileSync(report, "utf8")) : undefined;
			} catch (error) {
				cleanup = `no report from the reaper: ${error}`;
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
			const [stdout, stderr, exitCode] = output;
			const lines = `${stdout}\n${stderr}`.split("\n");
			const line = lines.find(entry => entry.startsWith("CHILD_MARKERS "));
			const descendantsLine = lines.find(entry => entry.startsWith("CHILD_DESCENDANTS "));
			const descendants: Record<string, { pid: number; start: number }> | undefined =
				descendantsLine && JSON.parse(descendantsLine.slice("CHILD_DESCENDANTS ".length));
			expect({
				deadline,
				exitCode,
				// Bun writes the run's report, with each failure, to stderr.
				stderr: exitCode === 0 && deadline === undefined ? "" : stderr,
				// The reaper ended every process it found below it.
				cleanup: (cleanup as { complete?: unknown } | undefined)?.complete === true ? "complete" : cleanup,
				// The descendants the fixture left in sessions of their own are gone once the case ends.
				descendants: descendants && {
					of: Object.keys(descendants).sort(),
					stillRunning: Object.entries(descendants)
						.filter(([, descendant]) => stillRuns(descendant))
						.map(([name, { pid }]) => `${name}: ${pid}`),
				},
				received: line && JSON.parse(line.slice("CHILD_MARKERS ".length)),
			}).toEqual({
				deadline: undefined,
				exitCode: 0,
				stderr: "",
				cleanup: linux ? "complete" : undefined,
				descendants: linux ? { of: ["pty", "shell"], stillRunning: [] } : undefined,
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
