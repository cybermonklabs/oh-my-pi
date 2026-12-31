import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as piUtils from "@oh-my-pi/pi-utils";
import { type BoundedRunResult, TempDir } from "@oh-my-pi/pi-utils";
import { clearLinterClientCache, runLinterRequest } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import * as biomeProcess from "../../src/lsp/clients/biome-process";
import * as biomeProject from "../../src/lsp/clients/biome-project";
import * as biomeScheduler from "../../src/lsp/clients/biome-scheduler";
import { LspSession } from "../../src/lsp/session";
import type { LinterClient, ServerConfig } from "../../src/lsp/types";
import { type BiomeServiceGlobals, biomeThreadService } from "../../src/thread/services/biome";
import { writeFakeExecutable } from "../helpers/fake-executable";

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
 * until `release` settles them all with `result`. No process starts. `runs` counts the runs started.
 */
function holdBoundedRuns() {
	const settled = Promise.withResolvers<BoundedRunResult>();
	const started = Promise.withResolvers<void>();
	const runs = vi.spyOn(piUtils, "runBounded").mockImplementation(() => {
		started.resolve();
		return settled.promise;
	});
	return {
		runs,
		started: started.promise,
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
