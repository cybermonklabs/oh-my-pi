import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { postmortem, ptree, TempDir } from "@oh-my-pi/pi-utils";
import { clearLinterClientCache, runLinterRequest } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import * as biomeProcess from "../../src/lsp/clients/biome-process";
import * as biomeProject from "../../src/lsp/clients/biome-project";
import * as biomeScheduler from "../../src/lsp/clients/biome-scheduler";
import { LspSession } from "../../src/lsp/session";
import type { LinterClient, ServerConfig } from "../../src/lsp/types";
import { type BiomeServiceGlobals, biomeThreadService } from "../../src/thread/services/biome";
import { answersBiomeProbes } from "../helpers/fake-biome";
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

test("a format that a bound ended returns the supplied content even when its run exited 0", async () => {
	const target = path.join(dir, "format.ts");
	vi.spyOn(biomeProcess, "runBiome").mockImplementation(async args => {
		if (args[0] === "--version") return { stdout: "Version: 2.5.15\n", stderr: "", exitCode: 0, ok: true };
		await Bun.write(target, "partially formatted\n");
		return { stdout: "", stderr: "", exitCode: 0, ok: true, exceeded: "timeout" };
	});
	const client = new BiomeClient({ command: process.execPath, fileTypes: [".ts"], rootMarkers: [] }, dir);
	try {
		expect(await client.format(target, "export const value=1\n")).toBe("export const value=1\n");
	} finally {
		await client.dispose();
	}
});

/** Record each run's exit-kill registration: every one made (`runs`), and those still registered (`exitKills`). */
function trackExitKills() {
	const register = postmortem.register;
	const exitKills = new Map<string, () => void>();
	const runs: string[] = [];
	const registered = Promise.withResolvers<void>();
	vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
		const cancel = register(id, callback, options);
		if (!id.startsWith("linter-cli:")) return cancel;
		runs.push(id);
		exitKills.set(id, cancel);
		registered.resolve();
		return () => {
			exitKills.delete(id);
			cancel();
		};
	});
	return {
		exitKills,
		runs,
		registered: registered.promise,
		/** Cancel the exit kills still registered, which a run whose exit is never confirmed keeps. */
		forget: () => {
			for (const cancel of exitKills.values()) cancel();
			exitKills.clear();
		},
	};
}

/** Hold the exit report of every native tree started from here on, and track the runs' exit kills. */
function holdBiomeExit() {
	const exit = Promise.withResolvers<ptree.ExecResult>();
	vi.spyOn(ptree.ChildProcess.prototype, "wait").mockReturnValue(exit.promise);
	return { ...trackExitKills(), release: () => exit.resolve({ stdout: "", stderr: "", exitCode: null, ok: false }) };
}

/**
 * Let each native tree's root report its own completion, but hold the exit of every process a stop pins until
 * `release`, and track the runs' exit kills.
 */
function holdPinnedExits() {
	const exit = Promise.withResolvers<boolean>();
	vi.spyOn(Process.prototype, "waitForExit").mockReturnValue(exit.promise);
	return { ...trackExitKills(), release: () => exit.resolve(true) };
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

test("a format whose native tree outlives its cleanup deadline keeps its exit kill, and dispose waits for the tree", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", `${answersBiomeProbes()}setInterval(() => {}, 60_000);\n`);
	const tree = holdBiomeExit();
	const client = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir);
	const controller = new AbortController();
	const formatting = client.format(path.join(dir, "format.ts"), "export const value=1\n", controller.signal).then(
		() => "completed",
		error => error,
	);
	await tree.registered;
	controller.abort(new Error("write budget elapsed"));
	// runBiome's cleanup deadline is a fixed 4.5 s on the real clock, with no seam to drive it.
	expect(await formatting).toBeInstanceOf(biomeProcess.BiomeCleanupError);
	let disposed = false;
	const disposal = client.dispose().then(() => {
		disposed = true;
	});
	await tick();
	await tick();

	expect(tree.exitKills.size).toBe(1);
	expect(disposed).toBe(false);

	tree.release();
	await disposal;

	expect(tree.exitKills.size).toBe(0);
}, 30_000);

test("dispose begun while a format runs returns within its bound, and the run keeps its lease, exit kill and listing until its tree exits", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", `${answersBiomeProbes()}setInterval(() => {}, 60_000);\n`);
	const target = path.join(dir, "format.ts");
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd: dir }));
	const disposals = vi.spyOn(BiomeClient.prototype, "dispose");
	const tree = holdBiomeExit();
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
		await tree.registered;
		let disposed = false;
		disposal = client!.dispose().then(() => {
			disposed = true;
		});
		// One bound from the start of dispose covers both the format's end and its tree's exit.
		await Promise.race([disposal, Bun.sleep(biomeProcess.BIOME_CLEANUP_DEADLINE_MS + 1_500)]);
		expect(disposed).toBe(true);
		expect(await formatting).toBeInstanceOf(biomeProcess.BiomeCleanupError);

		await retireCachedAdapters();
		expect(tree.exitKills.size).toBe(1);
		expect(client!.nativeRuns()).toEqual([{ pid: expect.any(Number), state: "pending" }]);
		expect(disposals).toHaveBeenCalledTimes(1);

		tree.release();
		// A second disposal returns once the tree's exit is confirmed.
		await client!.dispose();

		expect(tree.exitKills.size).toBe(0);
		expect(client!.nativeRuns()).toEqual([]);
		// The released lease let the cache dispose the retired adapter.
		expect(disposals).toHaveBeenCalledTimes(3);
	} finally {
		tree.release();
		await disposal;
		await clearLinterClientCache(dir);
	}
}, 30_000);

test("dispose begun while a lint runs returns within its bound, and the run keeps its exit kill and listing until its tree exits", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", `${answersBiomeProbes()}setInterval(() => {}, 60_000);\n`);
	const target = path.join(dir, "lint.ts");
	await Bun.write(target, "export const value = 1;\n");
	const tree = holdBiomeExit();
	const client = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir);
	let disposal: Promise<void> | undefined;
	try {
		const linting = client.lint(target).then(
			() => "completed",
			error => error,
		);
		await tree.registered;
		let disposed = false;
		disposal = client.dispose().then(() => {
			disposed = true;
		});
		// One bound from the start of dispose covers both the lint's end and its tree's exit.
		await Promise.race([disposal, Bun.sleep(biomeProcess.BIOME_CLEANUP_DEADLINE_MS + 1_500)]);
		expect(disposed).toBe(true);
		expect(await linting).toBeInstanceOf(biomeProcess.BiomeCleanupError);

		expect(tree.exitKills.size).toBe(1);
		expect(client.nativeRuns()).toEqual([{ pid: expect.any(Number), state: "pending" }]);

		tree.release();
		// A second disposal returns once the tree's exit is confirmed.
		await client.dispose();

		expect(tree.exitKills.size).toBe(0);
		expect(client.nativeRuns()).toEqual([]);
	} finally {
		tree.release();
		await disposal;
	}
}, 30_000);

test("dispose begun after a lint's cleanup deadline waits for the tree that outlived it", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", `${answersBiomeProbes()}setInterval(() => {}, 60_000);\n`);
	const target = path.join(dir, "lint.ts");
	await Bun.write(target, "export const value = 1;\n");
	const tree = holdBiomeExit();
	const client = new BiomeClient({ command, fileTypes: [".ts"], rootMarkers: [] }, dir);
	try {
		const controller = new AbortController();
		const linting = client.lint(target, controller.signal).then(
			() => "completed",
			error => error,
		);
		await tree.registered;
		controller.abort(new Error("lint budget elapsed"));
		// runBiome's cleanup deadline is a fixed 4.5 s on the real clock, with no seam to drive it.
		expect(await linting).toBeInstanceOf(biomeProcess.BiomeCleanupError);
		let disposed = false;
		const disposal = client.dispose().then(() => {
			disposed = true;
		});
		await tick();
		await tick();

		expect(disposed).toBe(false);
		expect(tree.exitKills.size).toBe(1);

		tree.release();
		await disposal;

		expect(tree.exitKills.size).toBe(0);
	} finally {
		tree.release();
	}
}, 30_000);

test("a tree whose exit cannot be observed keeps its exit kill and lease, and dispose returns at its bound listing the run", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", `${answersBiomeProbes()}setInterval(() => {}, 60_000);\n`);
	const target = path.join(dir, "format.ts");
	vi.spyOn(Process, "fromPid").mockImplementation(() => {
		throw new Error("process table unreadable");
	});
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd: dir }));
	const disposals = vi.spyOn(BiomeClient.prototype, "dispose");
	const tree = holdBiomeExit();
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
		await tree.registered;
		controller.abort(new Error("write budget elapsed"));
		// The exit report arrives, but nothing confirms that the tree's processes have exited.
		tree.release();
		const failure = await formatting;

		expect(tree.exitKills.size).toBe(1);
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
		expect(tree.exitKills.size).toBe(1);
		expect(client!.nativeRuns()).toEqual([{ pid: expect.any(Number), state: "unobservable" }]);
		await tick();
		expect(disposals).toHaveBeenCalledTimes(1);
	} finally {
		tree.forget();
		disposals.mockResolvedValue(undefined);
		await clearLinterClientCache(dir);
	}
}, 30_000);

/**
 * Lint once through the adapter cache with a client that has `limits`, which make the run's own bound stop it, while
 * the processes that stop pins are held from exiting; then release them.
 */
async function expectBoundStopKeepsOwnership(limits: biomeProcess.LinterCliLimits): Promise<void> {
	const command = writeFakeExecutable(dir, "biome-hang", `${answersBiomeProbes()}setInterval(() => {}, 60_000);\n`);
	const target = path.join(dir, "lint.ts");
	const next = path.join(dir, "next.ts");
	await Bun.write(target, "export const value = 1;\n");
	await Bun.write(next, "export const next = 1;\n");
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd: dir }));
	vi.spyOn(BiomeClient, "create").mockImplementation((config, cwd) => new BiomeClient(config, cwd, limits));
	const disposals = vi.spyOn(BiomeClient.prototype, "dispose");
	const tree = holdPinnedExits();
	let client: BiomeClient | undefined;
	try {
		const failure = await runLinterRequest("biome", biomeServer(command), dir, target, leased => {
			client = leased as BiomeClient;
			return leased.lint(target);
		}).then(
			() => "completed",
			error => error,
		);

		// The tree's root has reported its completion, but nothing has seen the pinned processes exit.
		expect(tree.exitKills.size).toBe(1);
		expect(failure).toBeInstanceOf(biomeProcess.BiomeCleanupError);
		expect(client!.nativeRuns()).toEqual([{ pid: expect.any(Number), state: "pending" }]);
		await expect(client!.lint(next)).rejects.toThrow("cleanup is still pending");
		expect(tree.runs).toHaveLength(1);
		await retireCachedAdapters();
		expect(disposals).not.toHaveBeenCalled();

		tree.release();
		// A disposal returns once the pinned processes are seen gone.
		await client!.dispose();

		expect(tree.exitKills.size).toBe(0);
		expect(client!.nativeRuns()).toEqual([]);
		// The released lease let the cache dispose the retired adapter.
		expect(disposals).toHaveBeenCalledTimes(2);
	} finally {
		tree.release();
		await clearLinterClientCache(dir);
	}
}

test("a lint its timeout stops keeps its exit kill, lease and listing, and starts no next scan, until its pinned processes are seen gone", async () => {
	await expectBoundStopKeepsOwnership({ timeoutMs: 500 });
}, 30_000);

test.skipIf(process.platform !== "linux")(
	"a lint its memory cap stops keeps its exit kill, lease and listing, and starts no next scan, until its pinned processes are seen gone",
	async () => {
		await expectBoundStopKeepsOwnership({ maxRssBytes: 1 });
	},
	30_000,
);

/**
 * Give every native tree started from here on a stdout that never reaches EOF, as when a process outside the tree
 * keeps the pipe's write end open; cancelling its reader still ends a pending read.
 */
function holdStdoutOpen() {
	const wait = ptree.ChildProcess.prototype.wait;
	const writers: ReadableStreamDefaultController<Uint8Array>[] = [];
	const spy = vi.spyOn(ptree.ChildProcess.prototype, "wait").mockImplementation(function (
		this: ptree.ChildProcess,
		options?: ptree.WaitOptions,
	) {
		const held = new ReadableStream<Uint8Array>({ start: writer => void writers.push(writer) });
		const proc = this.proc;
		const stdoutHeld = new Proxy(proc, {
			get(target, key) {
				if (key === "stdout") return held;
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		Object.defineProperty(this, "proc", { value: stdoutHeld });
		return wait.call(this, options);
	});
	return {
		/** Give later trees their real stdout and let every held one reach EOF. */
		release: () => {
			spy.mockRestore();
			for (const writer of writers.splice(0)) {
				try {
					writer.close();
				} catch {
					// A stdout whose reader the stop already cancelled is closed.
				}
			}
		},
	};
}

test("a lint its timeout stops is confirmed from its processes' exit while its stdout never reaches EOF", async () => {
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
	const kills = trackExitKills();
	const stdout = holdStdoutOpen();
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
		// The pinned processes are gone, so the run is released though its stdout is still open.
		expect(kills.exitKills.size).toBe(0);
		expect(client!.nativeRuns()).toEqual([]);
		expect(String(await linting)).toContain("time limit");

		stdout.release();
		expect(await client!.lint(next)).toEqual([]);
		expect(kills.runs).toHaveLength(2);
		// The lease was released too: cache pressure lets the cache dispose the retired adapter.
		await retireCachedAdapters();
		expect(disposals).toHaveBeenCalledTimes(1);
	} finally {
		stdout.release();
		await clearLinterClientCache(dir);
		kills.forget();
	}
}, 30_000);

test("session cancellation and disposal return within the bound while a project resolution stalls, and keep an unconfirmed run owned", async () => {
	const command = writeFakeExecutable(dir, "biome-hang", `${answersBiomeProbes()}setInterval(() => {}, 60_000);\n`);
	const running = path.join(dir, "running.ts");
	const stalled = path.join(dir, "stalled.ts");
	await Bun.write(running, "export const running = 1;\n");
	await Bun.write(stalled, "export const stalled = 1;\n");
	const resolution = Promise.withResolvers<void>();
	vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async (config, target) => {
		if (target === stalled) await resolution.promise;
		return { config, cwd: dir };
	});
	const tree = holdBiomeExit();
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
		await tree.registered;

		expect(await settlesWithinBound(session.cancelRequests())).toBe(true);
		expect(await linting).toBeInstanceOf(biomeProcess.BiomeCleanupError);
		expect(tree.exitKills.size).toBe(1);
		expect(client!.nativeRuns()).toEqual([{ pid: expect.any(Number), state: "pending" }]);

		expect(await settlesWithinBound(session.dispose())).toBe(true);
		expect(tree.exitKills.size).toBe(1);

		// The stalled request resumes after its cancellation and starts no native run.
		resolution.resolve();
		expect(String(await stalling)).toContain("LSP requests cancelled");
		expect(tree.runs).toHaveLength(1);

		tree.release();
		await client!.dispose();
		expect(tree.exitKills.size).toBe(0);
		expect(client!.nativeRuns()).toEqual([]);
	} finally {
		resolution.resolve();
		tree.release();
		session.abort();
		await Promise.allSettled([linting, stalling]);
		await clearLinterClientCache(dir);
	}
}, 40_000);

test("a run that a bound ended is unsuccessful even when its leader exited 0", async () => {
	const command = writeFakeExecutable(dir, "biome-exit-0", "");
	vi.spyOn(ptree.ChildProcess.prototype, "wait").mockResolvedValue({
		stdout: "partial report",
		stderr: "",
		exitCode: 0,
		ok: true,
		exitError: new ptree.TimeoutError(1_000, ""),
	});

	const result = await biomeProcess.runBiome(
		["lint"],
		dir,
		command,
		undefined,
		{ timeoutMs: 1_000 },
		new biomeProcess.BiomeRunOwner(),
	);

	expect(result).toMatchObject({ stdout: "", ok: false, exitCode: -1, exceeded: "timeout" });
});

test("the main thread runs a worker's lint with the worker caller's budget", async () => {
	const lint = vi.spyOn(BiomeClient.prototype, "lint").mockResolvedValue([]);
	const globals = (biomeThreadService.globals as () => BiomeServiceGlobals)();
	const signal = new AbortController().signal;

	await globals.lint(
		{ command: process.execPath, args: [], cwd: dir, limits: {}, env: {} },
		path.join(dir, "routed.ts"),
		signal,
		15_000,
	);

	expect(lint).toHaveBeenCalledWith(path.join(dir, "routed.ts"), signal, 15_000);
});
