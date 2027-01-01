import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as piUtils from "@oh-my-pi/pi-utils";
import { type BoundedRunOptions, type BoundedRunResult, type BoundedRunStop, TempDir } from "@oh-my-pi/pi-utils";
import { createSupervisorScript } from "@oh-my-pi/pi-utils/bounded-run";
import { createLspWritethrough } from "../../src/lsp";
import { clearLinterClientCache, runLinterRequest } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import * as biomeProcess from "../../src/lsp/clients/biome-process";
import * as biomeProject from "../../src/lsp/clients/biome-project";
import * as biomeScheduler from "../../src/lsp/clients/biome-scheduler";
import * as lspConfig from "../../src/lsp/config";
import { LspSession } from "../../src/lsp/session";
import type { LinterClient, ServerConfig } from "../../src/lsp/types";
import { type BiomeServiceGlobals, biomeThreadService } from "../../src/thread/services/biome";
import type { FileDiagnosticsResult } from "../../src/tools/details/lsp";
import { writeFakeExecutable } from "../helpers/fake-executable";

const MiB = 1024 * 1024;

let temp: TempDir;
let dir: string;

beforeEach(() => {
	temp = TempDir.createSync("@omp-biome-scan-bounds-");
	dir = fs.realpathSync(temp.path());
});
afterEach(() => {
	vi.restoreAllMocks();
	temp.removeSync();
});

// The stand-in Biome signals through the filesystem; its lifetime runs on the OS clock, not a fake one.
async function waitForFile(file: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!fs.existsSync(file)) {
		if (Date.now() > deadline) throw new Error(`no ${file} after 10 s`);
		await Bun.sleep(10);
	}
}

type Outcome<T> = { status: "fulfilled"; value: T } | { status: "rejected"; reason: unknown } | { status: "pending" };

/** How `promise` stands `ms` after this call: settled, or still pending. Real processes run on the OS clock. */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<Outcome<T>> {
	return Promise.race([
		promise.then(
			(value): Outcome<T> => ({ status: "fulfilled", value }),
			(reason): Outcome<T> => ({ status: "rejected", reason }),
		),
		Bun.sleep(ms).then((): Outcome<T> => ({ status: "pending" })),
	]);
}

/** Wait until `condition` holds, for at most `ms`: the stand-in Biome and its supervisor run on the OS clock. */
async function until(condition: () => boolean, ms: number): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`condition unmet after ${ms} ms`);
		await Bun.sleep(10);
	}
}

/** A process's state, parent and start time, from its stat (Linux). */
interface ProcStat {
	state: string;
	parent: number;
	start: string;
}

/** The stat of process `pid`, or undefined once it is gone. */
function procStat(pid: number): ProcStat | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch {
		return undefined;
	}
	const fields = raw.slice(raw.lastIndexOf(") ") + 2).split(" ");
	return { state: fields[0] ?? "", parent: Number(fields[1]), start: fields[19] ?? "" };
}

/**
 * Stop with SIGSTOP the supervisor whose pid the stand-in Biome wrote to `file`. `resume` continues it while the pid
 * still names that process.
 */
async function stopSupervisor(file: string): Promise<{ pid: number; resume: () => void }> {
	await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").trim() !== "", 10_000);
	const pid = Number(fs.readFileSync(file, "utf8"));
	const start = procStat(pid)?.start;
	// Control: the pid names a supervisor that this process started.
	expect(procStat(pid)?.parent).toBe(process.pid);
	process.kill(pid, "SIGSTOP");
	await until(() => procStat(pid)?.state === "T", 1_000);
	return {
		pid,
		resume: () => {
			if (start !== undefined && procStat(pid)?.start === start) process.kill(pid, "SIGCONT");
		},
	};
}

async function tick(): Promise<void> {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	await turn.promise;
}

test("a queued request with a longer budget than the request it would share an attempt with is not cut at that request's bound", async () => {
	const started = path.join(dir, "started");
	const release = path.join(dir, "release");
	const command = writeFakeExecutable(
		dir,
		"biome-budget",
		`
const fs = require("node:fs");
const target = process.argv.at(-1);
if (target.endsWith("blocker.ts")) {
	fs.writeFileSync(${JSON.stringify(started)}, "started");
	while (!fs.existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
	console.log('{"diagnostics":[]}');
} else {
	await Bun.sleep(2_500);
	console.log(JSON.stringify({ diagnostics: [{ category: "lint/test", severity: "error", message: "slow finding",
		location: { path: target, start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }] }));
	process.exit(1);
}
`,
	);
	const blocker = path.join(dir, "blocker.ts");
	const target = path.join(dir, "target.ts");
	await Bun.write(blocker, "export const blocker = 1;\n");
	await Bun.write(target, "export const target = 1;\n");
	const client = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir, { timeoutMs: 1_000 });
	const schedule = biomeScheduler.scheduleBiomeScan;
	const automaticQueued = Promise.withResolvers<void>();
	const explicitQueued = Promise.withResolvers<void>();
	let scheduled = 0;
	vi.spyOn(biomeScheduler, "scheduleBiomeScan").mockImplementation((...args) => {
		const pending = schedule(...args);
		scheduled++;
		if (scheduled === 2) automaticQueued.resolve();
		if (scheduled === 3) explicitQueued.resolve();
		return pending;
	});
	const automaticSignal = new AbortController();
	try {
		const blocking = client.lint(blocker, undefined, 20_000);
		await waitForFile(started);
		// An automatic request gets the runner's own bound; the explicit one grants a longer budget. The automatic one
		// is queued first, so an attempt they shared would be the automatic one's.
		const automatic = client.lint(target, automaticSignal.signal).then(
			() => "completed",
			error => String(error),
		);
		await automaticQueued.promise;
		const explicit = client.lint(target, undefined, 15_000).then(
			diagnostics => diagnostics.map(diagnostic => diagnostic.message),
			error => String(error),
		);
		await explicitQueued.promise;
		automaticSignal.abort(new Error("automatic consumer done"));
		await Bun.write(release, "release");

		expect(await explicit).toEqual(["slow finding"]);
		expect(await automatic).toMatch(/cancelled/);
		expect(await blocking).toEqual([]);
	} finally {
		await Bun.write(release, "release");
		await client.dispose();
	}
}, 40_000);

// Planted fault: format returns the output of a run that exited 0 although a bound ended it or its end was not seen.
test.each([
	["a bound ended it", { exceeded: "timeout" }],
	["its end was not seen", { unverified: "stopped (signalled)" }],
] as const)("a format returns the supplied content when its run exited 0 but %s", async (_name, outcome) => {
	const target = path.join(dir, "format.ts");
	vi.spyOn(biomeProcess, "runBiome").mockResolvedValue({
		stdout: "partially formatted\n",
		stderr: "",
		exitCode: 0,
		...outcome,
	});
	const client = new BiomeClient({ command: process.execPath, fileTypes: [".ts"], rootMarkers: [] }, dir);
	try {
		expect(await client.format(target, "export const value=1\n")).toBe("export const value=1\n");
	} finally {
		await client.dispose();
	}
});

/** A `runBounded` result: by default that of a run its caller's abort stopped, whose supervisor reported. */
function boundedResult(fields: Partial<BoundedRunResult> = {}): BoundedRunResult {
	return {
		stdout: "",
		stderr: "",
		stdoutTruncated: false,
		stderrTruncated: false,
		exit: null,
		stopped: "cancel",
		supervisor: "ok",
		...fields,
	};
}

/**
 * Hold every bounded run started from here on, as a supervisor still ending its run's processes does: none settles
 * until `release` settles them all with `result`. No process starts. `runs` counts the runs started; `stop` tells the
 * first run's caller that its supervisor began a stop, as a supervisor that reports the run's end late does.
 */
function holdBoundedRuns() {
	const settled = Promise.withResolvers<BoundedRunResult>();
	const started = Promise.withResolvers<void>();
	const options: BoundedRunOptions[] = [];
	const runs = vi.spyOn(piUtils, "runBounded").mockImplementation((_argv, runOptions) => {
		options.push(runOptions);
		started.resolve();
		return settled.promise;
	});
	return {
		runs,
		started: started.promise,
		stop: (cause: BoundedRunStop) => options[0]?.onStop?.(cause),
		release: (result = boundedResult()) => settled.resolve(result),
	};
}

/** Whether `pending` settles within the 4.5 s bound, with 1.5 s of slack for the event loop. */
async function settlesWithinBound(pending: Promise<unknown>): Promise<boolean> {
	let settled = false;
	const observed = pending.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	await Promise.race([observed, Bun.sleep(biomeProcess.BIOME_CLEANUP_DEADLINE_MS + 1_500)]);
	return settled;
}

/** A Biome server whose adapter `runLinterRequest` leases from the adapter cache. */
function biomeServer(command: string): ServerConfig {
	return { command, fileTypes: [".ts"], rootMarkers: [], createClient: BiomeClient.create };
}

/**
 * Fill the adapter cache past its capacity, which retires every adapter cached before. The cache disposes a retired
 * adapter only once its last lease is released.
 */
async function retireCachedAdapters(): Promise<void> {
	const pressure: ServerConfig = {
		command: "pressure-linter",
		fileTypes: [".ts"],
		rootMarkers: [],
		createClient: (): LinterClient => ({ lint: async () => [], format: async (_file, content) => content }),
	};
	for (let index = 0; index < 128; index++) {
		await runLinterRequest(`pressure-${index}`, pressure, dir, "other.ts", leased => leased.lint("other.ts"));
	}
	await tick();
}

/** The listing of one owned run in state `state`. */
const ownedRun = (state: biomeProcess.BiomeRunState) => [{ argv: expect.any(Array), state }];

test("a format whose run outlives its cleanup deadline stays owned, and dispose waits for the run's end", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
	const runs = holdBoundedRuns();
	const client = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir);
	const controller = new AbortController();
	const formatting = client.format(path.join(dir, "format.ts"), "export const value=1\n", controller.signal).then(
		() => "completed",
		error => error,
	);
	await runs.started;
	controller.abort(new Error("write budget elapsed"));
	// runBiome's cleanup deadline is a fixed 4.5 s on the real clock, with no seam to drive it.
	expect(await settlesWithinBound(formatting)).toBe(true);
	expect(await formatting).toBeInstanceOf(biomeProcess.BiomeCleanupError);
	let disposed = false;
	const disposal = client.dispose().then(() => {
		disposed = true;
	});
	await tick();
	await tick();

	expect(client.nativeRuns()).toEqual(ownedRun("pending"));
	expect(disposed).toBe(false);

	runs.release();
	await disposal;

	expect(client.nativeRuns()).toEqual([]);
}, 30_000);

test("dispose begun while a format runs returns within its bound, and the run keeps its lease and listing until it ends", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
	const target = path.join(dir, "format.ts");
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd: dir }));
	const disposals = vi.spyOn(BiomeClient.prototype, "dispose");
	const runs = holdBoundedRuns();
	let client: BiomeClient | undefined;
	const formatting = runLinterRequest("biome", biomeServer(command), dir, target, leased => {
		client = leased as BiomeClient;
		return leased.format(target, "export const value=1\n");
	}).then(
		() => "completed",
		error => error,
	);
	let disposal: Promise<void> | undefined;
	try {
		await runs.started;
		let disposed = false;
		disposal = client!.dispose().then(() => {
			disposed = true;
		});
		// One bound from the start of dispose covers both the format's end and its run's end.
		await Promise.race([disposal, Bun.sleep(biomeProcess.BIOME_CLEANUP_DEADLINE_MS + 1_500)]);
		expect(disposed).toBe(true);
		expect(await formatting).toBeInstanceOf(biomeProcess.BiomeCleanupError);

		await retireCachedAdapters();
		expect(client!.nativeRuns()).toEqual(ownedRun("pending"));
		expect(disposals).toHaveBeenCalledTimes(1);

		runs.release();
		// A second disposal returns once the run's end is confirmed.
		await client!.dispose();

		expect(client!.nativeRuns()).toEqual([]);
		// The released lease let the cache dispose the retired adapter.
		expect(disposals).toHaveBeenCalledTimes(3);
	} finally {
		runs.release();
		await disposal;
		await clearLinterClientCache(dir);
	}
}, 30_000);

test("dispose begun while a lint runs returns within its bound, and the run keeps its listing until it ends", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
	const target = path.join(dir, "lint.ts");
	await Bun.write(target, "export const value = 1;\n");
	const runs = holdBoundedRuns();
	const client = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir);
	let disposal: Promise<void> | undefined;
	try {
		const linting = client.lint(target).then(
			() => "completed",
			error => error,
		);
		await runs.started;
		let disposed = false;
		disposal = client.dispose().then(() => {
			disposed = true;
		});
		// One bound from the start of dispose covers both the lint's end and its run's end.
		await Promise.race([disposal, Bun.sleep(biomeProcess.BIOME_CLEANUP_DEADLINE_MS + 1_500)]);
		expect(disposed).toBe(true);
		expect(await linting).toBeInstanceOf(biomeProcess.BiomeCleanupError);

		expect(client.nativeRuns()).toEqual(ownedRun("pending"));

		runs.release();
		// A second disposal returns once the run's end is confirmed.
		await client.dispose();

		expect(client.nativeRuns()).toEqual([]);
	} finally {
		runs.release();
		await disposal;
	}
}, 30_000);

test("dispose begun after a lint's cleanup deadline waits for the run that outlived it", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
	const target = path.join(dir, "lint.ts");
	await Bun.write(target, "export const value = 1;\n");
	const runs = holdBoundedRuns();
	const client = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir);
	try {
		const controller = new AbortController();
		const linting = client.lint(target, controller.signal).then(
			() => "completed",
			error => error,
		);
		await runs.started;
		controller.abort(new Error("lint budget elapsed"));
		// runBiome's cleanup deadline is a fixed 4.5 s on the real clock, with no seam to drive it.
		expect(await settlesWithinBound(linting)).toBe(true);
		expect(await linting).toBeInstanceOf(biomeProcess.BiomeCleanupError);
		let disposed = false;
		const disposal = client.dispose().then(() => {
			disposed = true;
		});
		await tick();
		await tick();

		expect(disposed).toBe(false);
		expect(client.nativeRuns()).toEqual(ownedRun("pending"));

		runs.release();
		await disposal;

		expect(client.nativeRuns()).toEqual([]);
	} finally {
		runs.release();
	}
}, 30_000);

test("a run whose supervisor failed keeps its lease, and dispose returns at its bound listing the run", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
	const target = path.join(dir, "format.ts");
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd: dir }));
	const disposals = vi.spyOn(BiomeClient.prototype, "dispose");
	const runs = holdBoundedRuns();
	const controller = new AbortController();
	let client: BiomeClient | undefined;
	try {
		const formatting = runLinterRequest(
			"biome",
			biomeServer(command),
			dir,
			target,
			(leased, signal) => {
				client = leased as BiomeClient;
				return leased.format(target, "export const value=1\n", signal);
			},
			controller.signal,
		).then(
			() => "completed",
			error => error,
		);
		await runs.started;
		controller.abort(new Error("write budget elapsed"));
		// The run settles, but its supervisor was killed: nothing confirms that the run's processes have ended.
		runs.release(boundedResult({ supervisor: { failed: "the supervisor was killed by SIGKILL" } }));
		const failure = await formatting;

		expect(failure).toBeInstanceOf(biomeProcess.BiomeCleanupError);
		expect((failure as Error).message).toBe(biomeProcess.BIOME_EXIT_UNOBSERVABLE);

		// Cache pressure retires the adapter; only a released lease lets the cache dispose it.
		await retireCachedAdapters();
		expect(disposals).not.toHaveBeenCalled();

		let disposed = false;
		const started = Date.now();
		const disposal = client!.dispose().then(() => {
			disposed = true;
		});
		await tick();
		await tick();
		expect(disposed).toBe(false);
		await disposal;

		expect(Date.now() - started).toBeLessThan(biomeProcess.BIOME_CLEANUP_DEADLINE_MS + 2_000);
		expect(client!.nativeRuns()).toEqual(ownedRun("unobservable"));
		await tick();
		expect(disposals).toHaveBeenCalledTimes(1);
	} finally {
		disposals.mockResolvedValue(undefined);
		await clearLinterClientCache(dir);
	}
}, 30_000);

test("a lint its timeout stops keeps its lease and listing, and starts no next scan, until its supervisor reports the run's end", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
	const target = path.join(dir, "lint.ts");
	const next = path.join(dir, "next.ts");
	await Bun.write(target, "export const value = 1;\n");
	await Bun.write(next, "export const next = 1;\n");
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd: dir }));
	vi.spyOn(BiomeClient, "create").mockImplementation(
		(config, cwd) => new BiomeClient(config, cwd, { timeoutMs: 500 }),
	);
	const disposals = vi.spyOn(BiomeClient.prototype, "dispose");
	const runs = holdBoundedRuns();
	let client: BiomeClient | undefined;
	try {
		// The supervisor stops the run at its 500 ms bound; the held run stands for one still ending its processes.
		const failing = runLinterRequest("biome", biomeServer(command), dir, target, leased => {
			client = leased as BiomeClient;
			return leased.lint(target);
		}).then(
			() => "completed",
			error => error,
		);

		// The 500 ms bound starts the 4.5 s cleanup deadline, which the bound below covers with its slack.
		expect(await settlesWithinBound(failing)).toBe(true);
		expect(await failing).toBeInstanceOf(biomeProcess.BiomeCleanupError);
		expect(client!.nativeRuns()).toEqual(ownedRun("pending"));
		await expect(client!.lint(next)).rejects.toThrow("cleanup is still pending");
		expect(runs.runs).toHaveBeenCalledTimes(1);
		await retireCachedAdapters();
		expect(disposals).not.toHaveBeenCalled();

		runs.release(boundedResult({ stopped: "deadline" }));
		// A disposal returns once the supervisor has reported the run's end.
		await client!.dispose();

		expect(client!.nativeRuns()).toEqual([]);
		// The released lease let the cache dispose the retired adapter.
		expect(disposals).toHaveBeenCalledTimes(2);
	} finally {
		runs.release();
		await clearLinterClientCache(dir);
	}
}, 30_000);

test("a lint its timeout stops releases its run, lease and the next scan once its processes are gone", async () => {
	const command = writeFakeExecutable(
		dir,
		"biome-hang-once",
		`
if (process.argv.at(-1).endsWith("next.ts")) console.log('{"diagnostics":[]}');
else setInterval(() => {}, 60_000);
`,
	);
	const target = path.join(dir, "lint.ts");
	const next = path.join(dir, "next.ts");
	await Bun.write(target, "export const value = 1;\n");
	await Bun.write(next, "export const next = 1;\n");
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd: dir }));
	vi.spyOn(BiomeClient, "create").mockImplementation(
		(config, cwd) => new BiomeClient(config, cwd, { timeoutMs: 500 }),
	);
	const disposals = vi.spyOn(BiomeClient.prototype, "dispose");
	const runs = vi.spyOn(piUtils, "runBounded");
	let client: BiomeClient | undefined;
	try {
		const linting = runLinterRequest("biome", biomeServer(command), dir, target, leased => {
			client = leased as BiomeClient;
			return leased.lint(target);
		}).then(
			() => "completed",
			error => error,
		);

		expect(await settlesWithinBound(linting)).toBe(true);
		expect(client!.nativeRuns()).toEqual([]);
		expect(String(await linting)).toContain("time limit");

		expect(await client!.lint(next)).toEqual([]);
		expect(runs).toHaveBeenCalledTimes(2);
		// The lease was released too: cache pressure lets the cache dispose the retired adapter.
		await retireCachedAdapters();
		expect(disposals).toHaveBeenCalledTimes(1);
	} finally {
		await clearLinterClientCache(dir);
	}
}, 30_000);

// The supervisor's notice of a memory or output stop starts the cleanup deadline, as the caller's abort and the run's
// time limit do; the run's 25 s time limit cannot end this wait.
// Planted faults: (a) runBiome starts no cleanup deadline on the stop notice; (b) runBiome does not name the bound;
// (c) the scheduler gives another file's scan this file's bound.
test.each([
	["memory", "memory cap"],
	["output", "output cap"],
] as const)(
	"a lint its %s stops fails within the cleanup deadline of the stop, naming the bound, while its supervisor has not reported",
	async (cause, bound) => {
		const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
		const target = path.join(dir, "lint.ts");
		const next = path.join(dir, "next.ts");
		await Bun.write(target, "export const value = 1;\n");
		await Bun.write(next, "export const next = 1;\n");
		const runs = holdBoundedRuns();
		const client = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir);
		try {
			const linting = client.lint(target).then(
				() => "completed",
				error => error,
			);
			await runs.started;
			runs.stop(cause);
			// runBiome's cleanup deadline is a fixed 4.5 s on the real clock, with no seam to drive it.
			expect(await settlesWithinBound(linting)).toBe(true);
			const failure = await linting;
			expect(failure).toBeInstanceOf(biomeProcess.BiomeCleanupError);
			expect((failure as Error).message).toBe(
				`Biome lint ended at its ${bound}; the file is unverified, and native process tree cleanup is still pending`,
			);
			expect(client.nativeRuns()).toEqual(ownedRun("pending"));
			// Another file's scan waits for that cleanup, and does not report this file's bound.
			expect(String(await client.lint(next).catch(error => error))).toBe(
				"Error: Biome diagnostics incomplete: native process tree cleanup is still pending",
			);

			runs.release(boundedResult({ stopped: cause }));
			await client.dispose();
			expect(client.nativeRuns()).toEqual([]);
		} finally {
			runs.release();
			await client.dispose();
		}
	},
	30_000,
);

// A write's deferred report of a real memory stop whose supervisor reports late (it holds its report until the test
// makes a file): the write returns at its wait, and its deferred report names the memory cap within the cleanup
// deadline of the stop, not when the 22 s diagnostics pipeline gives up. The budgets and clocks are production ones;
// only the executable and its 128 MiB cap are the test's. Real timers: the run is a real process on the OS clock.
// Planted fault: runBiome starts no cleanup deadline on the stop notice.
// Linux only, as the other memory cap tests: the stop needs the supervisor's memory cap, which a run without a
// supervisor (Windows) does not have. Planted fault: the guard removed, so on such a run no stop notice comes.
test.skipIf(process.platform !== "linux")(
	"a write's deferred Biome report names the memory cap within the cleanup deadline of a stop that its supervisor reports late",
	async () => {
		const target = path.join(dir, "write.ts");
		const gate = path.join(dir, "report");
		const command = writeFakeExecutable(
			dir,
			"biome-allocate",
			`const held = [];
setInterval(() => { if (held.length < 64) held.push(Buffer.alloc(8 * 1024 * 1024, 1)); }, 20);
`,
		);
		const client = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir, { maxRssBytes: 128 * MiB });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			["biome", { command, fileTypes: [".ts"], rootMarkers: [], createClient: () => client }],
		]);
		const bounded = piUtils.runBounded;
		const supervisorScript = createSupervisorScript({ testHooks: { holdReport: gate } });
		const stopped = Promise.withResolvers<number>();
		vi.spyOn(piUtils, "runBounded").mockImplementation((argv, options) =>
			bounded(argv, {
				...options,
				onStop: cause => {
					stopped.resolve(performance.now());
					options.onStop?.(cause);
				},
				testHooks: { supervisorScript },
			}),
		);
		const deferred = Promise.withResolvers<FileDiagnosticsResult>();
		try {
			const result = await createLspWritethrough(dir, { enableDiagnostics: true })(
				target,
				"export const value = 1;\n",
				undefined,
				undefined,
				undefined,
				() => ({
					onDeferredDiagnostics: deferred.resolve,
					signal: new AbortController().signal,
					finalize: () => {},
				}),
			);
			expect(result.diagnosticsDeferred).toBe(true);
			const stop = await settleWithin(stopped.promise, 10_000);
			expect(stop.status).toBe("fulfilled");
			const stopAt = stop.status === "fulfilled" ? stop.value : performance.now();
			const wait = stopAt + biomeProcess.BIOME_CLEANUP_DEADLINE_MS + 1_500 - performance.now();
			const report = await settleWithin(deferred.promise, Math.max(0, wait));
			expect(report).toMatchObject({
				status: "fulfilled",
				value: { summary: expect.stringContaining("biome: Biome lint ended at its memory cap") },
			});
		} finally {
			fs.writeFileSync(gate, "");
			// The write leased `client` from the adapter cache, where a later test's cache pressure would dispose it
			// again.
			await clearLinterClientCache(dir);
			await client.dispose();
		}
	},
	30_000,
);

// The reviewer's case: the supervisor of a real lint is stopped with SIGSTOP past the host's backstop (the 1.2 s time
// limit, the 1 s grace and 10 s), and then runs again. Until it does, scans stay blocked and the lease stays held; its
// late report of the run's end then releases the run, the lease and the next scan. Real timers: the backstop and the
// supervisor are on the OS clock.
// Planted faults: (a) the host disconnects at its backstop, so the supervisor that runs again does not report; (b) the
// scheduler keeps the failure after the late report.
test.skipIf(process.platform !== "linux")(
	"a lint whose supervisor is stopped past the backstop releases its run, lease and the next scan once the supervisor runs again",
	async () => {
		const command = writeFakeExecutable(
			dir,
			"biome-stoppable",
			`const target = process.argv.at(-1);
require("node:fs").writeFileSync(target + ".supervisor", String(process.ppid));
if (target.endsWith("next.ts")) console.log('{"diagnostics":[]}');
else setInterval(() => {}, 60_000);
`,
		);
		const target = path.join(dir, "lint.ts");
		const next = path.join(dir, "next.ts");
		await Bun.write(target, "export const value = 1;\n");
		await Bun.write(next, "export const next = 1;\n");
		vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd: dir }));
		vi.spyOn(BiomeClient, "create").mockImplementation(
			(config, cwd) => new BiomeClient(config, cwd, { timeoutMs: 1_200 }),
		);
		const disposals = vi.spyOn(BiomeClient.prototype, "dispose");
		const other = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir);
		let client: BiomeClient | undefined;
		let supervisor: { resume: () => void } | undefined;
		try {
			const failing = runLinterRequest("biome", biomeServer(command), dir, target, leased => {
				client = leased as BiomeClient;
				return leased.lint(target);
			}).then(
				() => "completed",
				error => error,
			);
			supervisor = await stopSupervisor(`${target}.supervisor`);
			// The 1.2 s time limit starts the 4.5 s cleanup deadline.
			expect(await settlesWithinBound(failing)).toBe(true);
			expect(await failing).toBeInstanceOf(biomeProcess.BiomeCleanupError);
			// The host's backstop passes 12.2 s after the launch.
			await until(() => client!.nativeRuns()[0]?.state === "unobservable", 10_000);
			expect(String(await other.lint(next).catch(error => error))).toBe(
				`Error: ${biomeProcess.BIOME_EXIT_UNOBSERVABLE}`,
			);
			expect(fs.existsSync(`${next}.supervisor`)).toBe(false);
			await retireCachedAdapters();
			expect(disposals).not.toHaveBeenCalled();

			supervisor.resume();
			await until(() => client!.nativeRuns().length === 0, 5_000);
			expect(await other.lint(next)).toEqual([]);
			expect(fs.existsSync(`${next}.supervisor`)).toBe(true);
			// The released lease let the cache dispose the retired adapter.
			expect(disposals).toHaveBeenCalledTimes(1);
		} finally {
			supervisor?.resume();
			await other.dispose();
			await clearLinterClientCache(dir);
		}
	},
	40_000,
);

/** The result of a run whose supervisor the host stopped waiting for at its backstop, and its late report. */
function backstopResult() {
	const late = Promise.withResolvers<BoundedRunResult["supervisor"]>();
	const result = boundedResult({
		stopped: "deadline",
		supervisor: { failed: "the supervisor did not finish its stop" },
		lateSupervisor: late.promise,
	});
	return { result, late };
}

// While no late report comes, the run's end is unobservable: scans stay blocked and the lease stays held.
// Planted faults: (a) runBiome ignores the late report; (b) the scheduler keeps the failure after it.
test("a lint whose supervisor the host stopped waiting for blocks scans and keeps its lease until the supervisor's late report confirms the run's end", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
	const target = path.join(dir, "lint.ts");
	const next = path.join(dir, "next.ts");
	await Bun.write(target, "export const value = 1;\n");
	await Bun.write(next, "export const next = 1;\n");
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd: dir }));
	const disposals = vi.spyOn(BiomeClient.prototype, "dispose");
	const runs = holdBoundedRuns();
	const backstop = backstopResult();
	const other = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir);
	let client: BiomeClient | undefined;
	try {
		const failing = runLinterRequest("biome", biomeServer(command), dir, target, leased => {
			client = leased as BiomeClient;
			return leased.lint(target);
		}).then(
			() => "completed",
			error => error,
		);
		await runs.started;
		runs.release(backstop.result);
		expect(String(await failing)).toBe(`Error: ${biomeProcess.BIOME_EXIT_UNOBSERVABLE}`);
		expect(client!.nativeRuns()).toEqual(ownedRun("unobservable"));
		expect(String(await other.lint(next).catch(error => error))).toBe(
			`Error: ${biomeProcess.BIOME_EXIT_UNOBSERVABLE}`,
		);
		await retireCachedAdapters();
		expect(disposals).not.toHaveBeenCalled();
		expect(runs.runs).toHaveBeenCalledTimes(1);

		runs.runs.mockResolvedValue(
			boundedResult({ stdout: '{"diagnostics":[]}', exit: { code: 0 }, stopped: undefined }),
		);
		backstop.late.resolve("ok");
		await tick();
		expect(client!.nativeRuns()).toEqual([]);
		// The released lease let the cache dispose the retired adapter.
		expect(disposals).toHaveBeenCalledTimes(1);
		expect(await other.lint(next)).toEqual([]);
		expect(runs.runs).toHaveBeenCalledTimes(2);
	} finally {
		backstop.late.resolve("ok");
		runs.release();
		await other.dispose();
		await clearLinterClientCache(dir);
	}
});

// A supervisor that runs again after the backstop but fails confirms nothing. Through `runBiome` with an owner of its
// own, not a lint: through a lint, the scheduler would start no Biome scan for the rest of this test process.
// Planted fault: the late report counted as a confirmation whatever it says.
test("a run whose supervisor's late report is a failure stays owned as unobservable", async () => {
	const backstop = backstopResult();
	vi.spyOn(piUtils, "runBounded").mockResolvedValue(backstop.result);
	const owner = new biomeProcess.BiomeRunOwner();

	const running = biomeProcess.runBiome(["lint"], dir, process.execPath, undefined, { timeoutMs: 1_000 }, owner);
	expect(String(await running.catch(error => error))).toBe(`Error: ${biomeProcess.BIOME_EXIT_UNOBSERVABLE}`);
	backstop.late.resolve({ failed: "the supervisor was killed by SIGKILL" });
	await tick();

	expect(owner.runs.map(run => run.state)).toEqual(["unobservable"]);
});

test("session cancellation and disposal return within the bound while a project resolution stalls, and keep an unconfirmed run owned", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
	const running = path.join(dir, "running.ts");
	const stalled = path.join(dir, "stalled.ts");
	await Bun.write(running, "export const running = 1;\n");
	await Bun.write(stalled, "export const stalled = 1;\n");
	const resolution = Promise.withResolvers<void>();
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async (config, target) => {
		if (target === stalled) await resolution.promise;
		return { config, cwd: dir };
	});
	const runs = holdBoundedRuns();
	const session = new LspSession();
	let client: BiomeClient | undefined;
	const lint = (target: string) =>
		runLinterRequest(
			"biome",
			biomeServer(command),
			dir,
			target,
			(leased, signal) => {
				client = leased as BiomeClient;
				return leased.lint(target, signal);
			},
			undefined,
			session,
		).then(
			() => "completed",
			error => error,
		);
	const linting = lint(running);
	const stalling = lint(stalled);
	try {
		await runs.started;

		expect(await settlesWithinBound(session.cancelRequests())).toBe(true);
		expect(await linting).toBeInstanceOf(biomeProcess.BiomeCleanupError);
		expect(client!.nativeRuns()).toEqual(ownedRun("pending"));

		expect(await settlesWithinBound(session.dispose())).toBe(true);
		expect(client!.nativeRuns()).toEqual(ownedRun("pending"));

		// The stalled request resumes after its cancellation and starts no native run.
		resolution.resolve();
		expect(String(await stalling)).toContain("LSP requests cancelled");
		expect(runs.runs).toHaveBeenCalledTimes(1);

		runs.release();
		await client!.dispose();
		expect(client!.nativeRuns()).toEqual([]);
	} finally {
		resolution.resolve();
		runs.release();
		session.abort();
		await Promise.allSettled([linting, stalling]);
		await clearLinterClientCache(dir);
	}
}, 40_000);

test("a run that a bound ended is unsuccessful even when its leader exited 0", async () => {
	vi.spyOn(piUtils, "runBounded").mockResolvedValue(
		boundedResult({ stdout: "partial report", exit: { code: 0 }, stopped: "deadline" }),
	);

	const result = await biomeProcess.runBiome(
		["lint"],
		dir,
		process.execPath,
		undefined,
		{ timeoutMs: 1_000 },
		new biomeProcess.BiomeRunOwner(),
	);

	expect(result).toMatchObject({ stdout: "", exitCode: -1, exceeded: "timeout" });
});

test("the main thread runs a worker's lint with the worker caller's budget", async () => {
	const lint = vi.spyOn(BiomeClient.prototype, "lint").mockResolvedValue([]);
	const globals = (biomeThreadService.globals as () => BiomeServiceGlobals)();
	const signal = new AbortController().signal;

	await globals.lint({ command: process.execPath, args: [], cwd: dir }, path.join(dir, "routed.ts"), signal, 15_000);

	expect(lint).toHaveBeenCalledWith(path.join(dir, "routed.ts"), signal, 15_000);
});
