import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { acquireLinterClient, clearLinterClientCache, runLinterRequest } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import { BIOME_CLEANUP_DEADLINE_MS } from "../../src/lsp/clients/biome-process";
import type { Diagnostic, LinterClient, ServerConfig } from "../../src/lsp/types";
import * as biomeScheduler from "../../src/lsp/clients/biome-scheduler";
import * as biomeService from "../../src/thread/services/biome";
import { biomeThreadService } from "../../src/thread/services/biome";
import type { BiomeWorkerProbe } from "../fixtures/biome-worker";
import { answersBiomeVersion } from "../helpers/fake-biome";
import { writeFakeExecutable } from "../helpers/fake-executable";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";
import type { BunFile } from "bun";

const FIXTURE = new URL("../fixtures/biome-worker.ts", import.meta.url);

/** Fake Biome tail: a report with one finding named after the linted file. */
const REPORT = `
const target = process.argv.at(-1);
console.log(JSON.stringify({ diagnostics: [{ message: require("node:path").basename(target), severity: "error",
	category: "lint/test", location: { path: target, start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }] }));
process.exit(1);
`;

/** The content each format test hands Biome. */
const SOURCE = "export const value = 1;\n";

/** The finding messages, or the failure, of one lint. */
function outcome(lint: Promise<Diagnostic[]>): Promise<string[] | string> {
	return lint.then(
		diagnostics => diagnostics.map(diagnostic => diagnostic.message),
		error => String(error),
	);
}

async function waitForFile(file: string): Promise<void> {
	// A real child process publishes readiness through the filesystem.
	const deadline = Date.now() + 5_000;
	while (!(await Bun.file(file).exists())) {
		if (Date.now() > deadline) throw new Error(`Fixture did not create ${file}`);
		await Bun.sleep(10);
	}
}

describe("biome thread service", () => {
	const dirs: string[] = [];
	const clients: BiomeClient[] = [];
	let fixture: ServiceWorker<BiomeWorkerProbe> | undefined;

	afterEach(async () => {
		await fixture?.stop();
		fixture = undefined;
		await Promise.all(clients.splice(0).map(client => client.dispose()));
		await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
	});

	/** A directory holding a one-line TypeScript file for each of `files`. */
	async function project(...files: string[]): Promise<string> {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-biome-service-test-")));
		dirs.push(root);
		await Promise.all(files.map(file => Bun.write(path.join(root, file), "export const value = 1;\n")));
		return root;
	}

	function lintOnMain(command: string, root: string, file: string): Promise<string[] | string> {
		const client = new BiomeClient({ command }, root);
		clients.push(client);
		return outcome(client.lint(path.join(root, file)));
	}

	it("runs a worker's lint and a main-thread lint as one native scan at a time", async () => {
		const root = await project("worker.ts", "main.ts");
		const lock = path.join(root, "lock");
		const overlap = path.join(root, "overlap");
		const command = writeFakeExecutable(
			root,
			"biome",
			`
const fs = require("node:fs");
try { fs.closeSync(fs.openSync(${JSON.stringify(lock)}, "wx")); }
catch { fs.writeFileSync(${JSON.stringify(overlap)}, "overlap"); process.exit(3); }
// This separate native process needs real time; the test's fake clock cannot drive it.
await Bun.sleep(300);
fs.unlinkSync(${JSON.stringify(lock)});
${REPORT}`,
		);
		fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);

		const outcomes = await Promise.all([
			outcome(fixture.probe.lint(command, root, path.join(root, "worker.ts"))),
			lintOnMain(command, root, "main.ts"),
		]);

		expect({ outcomes, overlap: await Bun.file(overlap).exists() }).toEqual({
			outcomes: [["worker.ts"], ["main.ts"]],
			overlap: false,
		});
	}, 15_000);

	it("runs a worker's lint and format on main under the worker client's time limit", async () => {
		const root = await project("slow.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		// Answers after 2 s: a format with the formatted content, a lint with one finding.
		const command = writeFakeExecutable(
			root,
			"biome",
			`${answersBiomeVersion()}const fs = require("node:fs");
const args = process.argv.slice(2);
const input = args[0] === "format" ? fs.readFileSync(0, "utf8") : "";
setTimeout(() => {
	if (args[0] === "format") process.stdout.write(input.replace(":number=", ": number = "));
	else {${REPORT}}
}, 2_000);
`,
		);
		fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
		const limits = { timeoutMs: 500 };
		const target = path.join(root, "slow.ts");

		const results = await Promise.all([
			fixture.probe.format(command, root, target, "export const v:number=1\n", limits),
			outcome(fixture.probe.lint(command, root, target, limits)),
		]);

		expect(results).toEqual(["export const v:number=1\n", expect.stringContaining("ended at its time limit")]);
	}, 30_000);

	it("ends a stopped worker's native scan before the next main-thread scan starts", async () => {
		const root = await project("hung.ts", "next.ts");
		const pidFile = path.join(root, "hung.pid");
		const overlap = path.join(root, "overlap");
		const command = writeFakeExecutable(
			root,
			"biome",
			`
const fs = require("node:fs");
if (process.argv.at(-1).endsWith("hung.ts")) {
	fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
	setInterval(() => {}, 60_000);
} else {
	try {
		process.kill(Number(fs.readFileSync(${JSON.stringify(pidFile)}, "utf8")), 0);
		fs.writeFileSync(${JSON.stringify(overlap)}, "the stopped worker's scan is still running");
	} catch {}
	${REPORT}
}`,
		);
		fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
		const hung = outcome(fixture.probe.lint(command, root, path.join(root, "hung.ts")));
		await waitForPid(pidFile);
		try {
			await fixture.stop();
			fixture = undefined;

			const next = await lintOnMain(command, root, "next.ts");

			expect({ next, overlap: await Bun.file(overlap).exists() }).toEqual({ next: ["next.ts"], overlap: false });
		} finally {
			await killStandIn(pidFile);
			await hung;
		}
	}, 15_000);

	it("keeps a worker's adapter leased while the main thread lists the routed run whose exit is unconfirmed, through cache pressure", async () => {
		const root = await project("hung.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const pidFile = path.join(root, "hung.pid");
		const command = writeFakeExecutable(
			root,
			"biome",
			`require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 60_000);\n`,
		);
		// Main confirms the routed tree's exit only once the exits of the processes its stop pins are reported.
		const exit = Promise.withResolvers<boolean>();
		const waitForExit = spyOn(Process.prototype, "waitForExit").mockReturnValue(exit.promise);
		fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
		const probe = fixture.probe;
		try {
			const controller = new AbortController();
			const failing = probe.leasedLint(command, root, path.join(root, "hung.ts"), controller.signal);
			await waitForPid(pidFile);
			// The worker's request stops waiting once the stand-in runs; main's stop then waits out its cleanup deadline.
			const started = Date.now();
			controller.abort(new Error("the worker's caller stopped waiting"));
			const failure = await failing;

			expect(failure).toContain("cleanup is still pending");
			expect(Date.now() - started).toBeLessThan(BIOME_CLEANUP_DEADLINE_MS + 3_000);

			// Cache pressure retires the worker's adapter; only a released lease lets the cache dispose it.
			await probe.retireCachedAdapters(root);
			expect(await probe.disposals()).toBe(0);
			expect(await probe.leasedRuns()).toEqual([{ pid: expect.any(Number), state: "pending" }]);
			const routedRuns = Reflect.get(biomeService, "routedBiomeRuns") as
				| (() => { pid: number; state: string }[])
				| undefined;
			expect(routedRuns?.()).toEqual([{ pid: expect.any(Number), state: "pending" }]);

			exit.resolve(true);

			expect(await waitUntil(async () => (await probe.disposals()) === 1, 5_000)).toBe(true);
			expect(await probe.leasedRuns()).toEqual([]);
			expect(routedRuns?.()).toEqual([]);
		} finally {
			exit.resolve(true);
			waitForExit.mockRestore();
			await killStandIn(pidFile);
		}
	}, 30_000);

	it("lists on main a worker's routed run from its start until its exit is confirmed", async () => {
		const root = await project("hung.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const pidFile = path.join(root, "hung.pid");
		const command = writeFakeExecutable(
			root,
			"biome",
			`require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 60_000);\n`,
		);
		fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
		const probe = fixture.probe;
		const controller = new AbortController();
		const failing = probe.leasedLint(command, root, path.join(root, "hung.ts"), controller.signal);
		try {
			await waitForPid(pidFile);

			expect(biomeService.routedBiomeRuns()).toEqual([{ pid: expect.any(Number), state: "running" }]);

			// The stop ends the stand-in, and main confirms the exit.
			controller.abort(new Error("the worker's caller stopped waiting"));
			expect(await failing).not.toBe("completed");
			expect(await waitUntil(async () => biomeService.routedBiomeRuns().length === 0, 5_000)).toBe(true);
		} finally {
			// A failed check leaves the lint running; end it here, so it holds no scan slot past this test.
			controller.abort(new Error("the test ended"));
			await failing.catch(() => {});
			await killStandIn(pidFile);
		}
	}, 30_000);

	/**
	 * Start a main-thread lint of `hung.ts` and a worker's leased lint that joins its native attempt, behind a blocker
	 * that holds the scan slot until both have queued, with the stand-in's exit observation held until `exit` settles.
	 * With `leased`, main's request runs as the LSP tools run it: through `runLinterRequest`, on the adapter the cache
	 * holds for the project. `beforeSpawn` runs once both requests have queued, before the scan starts.
	 */
	async function joinedRun(
		leased = false,
		beforeSpawn?: (queued: {
			root: string;
			mainClient: BiomeClient;
			mainController: AbortController;
			mainLint: Promise<unknown>;
		}) => Promise<void>,
		afterAdmission?: () => Promise<void>,
	) {
		const root = await project("blocker.ts", "hung.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const blocking = path.join(root, "blocking");
		const release = path.join(root, "release");
		const pidFile = path.join(root, "hung.pid");
		const hung = path.join(root, "hung.ts");
		const command = writeFakeExecutable(
			root,
			"biome",
			`
const fs = require("node:fs");
if (process.argv.at(-1).endsWith("blocker.ts")) {
	// Holds the one native scan slot, so the lints after it queue, until the test releases it.
	fs.writeFileSync(${JSON.stringify(blocking)}, "");
	const timer = setInterval(() => {
		if (!fs.existsSync(${JSON.stringify(release)})) return;
		clearInterval(timer);
		${REPORT}
	}, 10);
} else {
	fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
	setInterval(() => {}, 60_000);
}`,
		);
		const schedule = spyOn(biomeScheduler, "scheduleBiomeScan");
		const requestsFor = (target: string) => schedule.mock.calls.filter(call => call[2] === target).length;
		const exit = Promise.withResolvers<boolean>();
		const waitForExit = spyOn(Process.prototype, "waitForExit").mockReturnValue(exit.promise);
		const cleanup = async () => {
			exit.resolve(true);
			waitForExit.mockRestore();
			schedule.mockRestore();
			await Bun.write(release, "");
			await killStandIn(pidFile);
			if (leased) await clearLinterClientCache(root);
		};
		try {
			fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
			const probe = fixture.probe;
			const blocker = new BiomeClient({ command }, root);
			clients.push(blocker);
			const config: ServerConfig = {
				command,
				fileTypes: [".ts"],
				rootMarkers: [],
				createClient: BiomeClient.create,
			};
			let mainClient: BiomeClient;
			if (leased) {
				const cached = await acquireLinterClient("biome", config, root, hung);
				cached.release();
				mainClient = cached.client as BiomeClient;
			} else {
				mainClient = new BiomeClient({ command }, root);
				clients.push(mainClient);
			}
			const blocked = outcome(blocker.lint(path.join(root, "blocker.ts")));
			await waitForFile(blocking);
			// Main's request queues first, so its client's run starts the native tree; the worker's joins that attempt.
			const mainController = new AbortController();
			const mainLint = outcome(
				leased
					? runLinterRequest(
							"biome",
							config,
							root,
							hung,
							(client: LinterClient, signal) => client.lint(hung, signal),
							mainController.signal,
						)
					: mainClient.lint(hung, mainController.signal),
			);
			expect(await waitUntil(async () => requestsFor(hung) === 1, 5_000)).toBe(true);
			const workerController = new AbortController();
			const workerLint = probe.leasedLint(command, root, hung, workerController.signal);
			expect(await waitUntil(async () => requestsFor(hung) === 2, 5_000)).toBe(true);
			await beforeSpawn?.({ root, mainClient, mainController, mainLint });
			await Bun.write(release, "");
			expect(await blocked).toEqual(["blocker.ts"]);
			await afterAdmission?.();
			await waitForPid(pidFile);
			return { root, probe, mainClient, mainController, mainLint, workerController, workerLint, exit, cleanup };
		} catch (error) {
			await cleanup();
			throw error;
		}
	}

	/** Cache pressure: enough other linters through the project's adapter cache to retire each adapter not leased. */
	async function pressCache(root: string): Promise<void> {
		const pressure: ServerConfig = {
			command: "pressure-linter",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({ lint: async () => [], format: async (_file, content) => content }),
		};
		const target = path.join(root, "hung.ts");
		for (let index = 0; index <= 128; index++) {
			await runLinterRequest(`pressure-${index}`, pressure, root, target, client => client.lint(target));
		}
	}

	it("lists on main a run a main-thread request started and a worker's request joined, until its exit is confirmed", async () => {
		const run = await joinedRun();
		try {
			// Main's caller leaves first and the attempt runs on for the worker; the worker's leaving stops it.
			run.mainController.abort(new Error("main's caller stopped waiting"));
			expect(await run.mainLint).toContain("cancelled");
			run.workerController.abort(new Error("the worker's caller stopped waiting"));
			expect(await run.workerLint).toContain("cleanup is still pending");

			// A run's pid is its subreaper's, not the pid the stand-in under it writes.
			const pending = run.mainClient.nativeRuns();
			expect(pending).toEqual([{ pid: expect.any(Number), state: "pending" }]);
			expect(biomeService.routedBiomeRuns()).toEqual(pending);
			expect(await run.probe.leasedRuns()).toEqual(pending);

			run.exit.resolve(true);

			expect(await waitUntil(async () => biomeService.routedBiomeRuns().length === 0, 5_000)).toBe(true);
			expect(await waitUntil(async () => (await run.probe.leasedRuns()).length === 0, 5_000)).toBe(true);
		} finally {
			await run.cleanup();
		}
	}, 30_000);

	it("keeps a worker's adapter leased through cache pressure when it leaves a joined run that goes on for main, until the run's exit is confirmed", async () => {
		const run = await joinedRun();
		try {
			// While both callers wait, the client whose request started the run lists it; main lists it as a worker's
			// run only from when the worker's caller leaves it.
			expect(run.mainClient.nativeRuns()).toEqual([{ pid: expect.any(Number), state: "running" }]);
			expect(biomeService.routedBiomeRuns()).toEqual([]);
			// The worker's caller leaves first; the attempt goes on for main's request.
			run.workerController.abort(new Error("the worker's caller stopped waiting"));
			expect(await run.workerLint).not.toBe("completed");
			const [running] = run.mainClient.nativeRuns();
			expect(running).toEqual({ pid: expect.any(Number), state: "running" });
			expect(biomeService.routedBiomeRuns()).toEqual([running]);
			expect((await run.probe.leasedRuns()).map(listed => listed.pid)).toEqual([running.pid]);
			// Cache pressure retires the worker's adapter; only a released lease lets the cache dispose it.
			await run.probe.retireCachedAdapters(run.root);
			expect(await run.probe.disposals()).toBe(0);

			// Main's caller leaves last, so its stop ends the run, whose exit stays unconfirmed.
			run.mainController.abort(new Error("main's caller stopped waiting"));
			expect(await run.mainLint).toContain("cleanup is still pending");
			const pending = { pid: running.pid, state: "pending" as const };
			expect(biomeService.routedBiomeRuns()).toEqual([pending]);
			expect((await run.probe.leasedRuns()).map(listed => listed.pid)).toEqual([running.pid]);
			expect(await run.probe.disposals()).toBe(0);

			run.exit.resolve(true);

			expect(await waitUntil(async () => (await run.probe.disposals()) === 1, 5_000)).toBe(true);
			expect(await run.probe.leasedRuns()).toEqual([]);
			expect(biomeService.routedBiomeRuns()).toEqual([]);
		} finally {
			await run.cleanup();
		}
	}, 30_000);

	it("keeps a main-thread adapter leased through cache pressure when its caller leaves the run it started that goes on for a worker, until the run's exit is confirmed", async () => {
		const run = await joinedRun(true);
		const disposals = spyOn(run.mainClient, "dispose");
		try {
			const [running] = run.mainClient.nativeRuns();
			expect(running).toEqual({ pid: expect.any(Number), state: "running" });
			// Main's caller leaves first; the attempt goes on for the worker's request.
			run.mainController.abort(new Error("main's caller stopped waiting"));
			expect(await run.mainLint).toContain("cancelled");
			// Cache pressure retires main's adapter; only a released lease lets the cache dispose it.
			await pressCache(run.root);
			expect(disposals).toHaveBeenCalledTimes(0);
			expect(run.mainClient.nativeRuns()).toEqual([running]);

			// The worker's caller leaves last, so its stop ends the run, whose exit stays unconfirmed.
			run.workerController.abort(new Error("the worker's caller stopped waiting"));
			expect(await run.workerLint).toContain("cleanup is still pending");
			expect(disposals).toHaveBeenCalledTimes(0);

			run.exit.resolve(true);

			expect(await waitUntil(async () => disposals.mock.calls.length === 1, 5_000)).toBe(true);
		} finally {
			disposals.mockRestore();
			await run.cleanup();
		}
	}, 30_000);

	it("starts a queued scan whose main-thread caller left for the worker's request that still waits, so main lists the run for the worker and no disposed adapter owns it", async () => {
		let disposals: ReturnType<typeof spyOn> | undefined;
		const run = await joinedRun(true, async queued => {
			// Main's caller leaves while the scan still queues, so main's adapter holds no run, and cache pressure
			// disposes it before the scan starts.
			disposals = spyOn(queued.mainClient, "dispose");
			queued.mainController.abort(new Error("main's caller stopped waiting"));
			expect(await queued.mainLint).toContain("cancelled");
			await pressCache(queued.root);
			expect(disposals).toHaveBeenCalledTimes(1);
		});
		try {
			const listed = biomeService.routedBiomeRuns();
			expect(listed).toEqual([{ pid: expect.any(Number), state: "running" }]);
			expect(run.mainClient.nativeRuns()).toEqual([]);

			// The worker's caller leaves; its adapter lists the run and keeps its lease until main confirms the exit.
			run.workerController.abort(new Error("the worker's caller stopped waiting"));
			expect(await run.workerLint).toContain("cleanup is still pending");
			const pending = [{ pid: listed[0]!.pid, state: "pending" as const }];
			expect(biomeService.routedBiomeRuns()).toEqual(pending);
			expect(await run.probe.leasedRuns()).toEqual(pending);

			run.exit.resolve(true);

			expect(await waitUntil(async () => biomeService.routedBiomeRuns().length === 0, 5_000)).toBe(true);
			expect(await waitUntil(async () => (await run.probe.leasedRuns()).length === 0, 5_000)).toBe(true);
		} finally {
			disposals?.mockRestore();
			await run.cleanup();
		}
	}, 30_000);

	it("keeps the remaining worker as owner when the first caller leaves during the pre-spawn snapshot", async () => {
		const takingSnapshot = Promise.withResolvers<void>();
		const resumeSnapshot = Promise.withResolvers<void>();
		// One signature for every overload `Bun.file` has, so the spy forwards each call as it came.
		const actualFile = Bun.file.bind(Bun) as (...args: unknown[]) => BunFile;
		let spy: ReturnType<typeof spyOn> | undefined;
		let disposals: ReturnType<typeof spyOn> | undefined;
		let queued:
			| { root: string; mainClient: BiomeClient; mainController: AbortController; mainLint: Promise<unknown> }
			| undefined;
		const run = await joinedRun(
			true,
			async current => {
				queued = current;
				disposals = spyOn(current.mainClient, "dispose");
				const hung = path.join(current.root, "hung.ts");
				spy = spyOn(Bun, "file").mockImplementation((file, ...args) => {
					const opened = actualFile(file, ...args);
					if (file === hung) {
						const read = opened.arrayBuffer.bind(opened);
						opened.arrayBuffer = async () => {
							takingSnapshot.resolve();
							await resumeSnapshot.promise;
							return read();
						};
					}
					return opened;
				});
			},
			async () => {
				try {
					await Promise.race([
						takingSnapshot.promise,
						Bun.sleep(5000).then(() => {
							throw new Error("did not reach the pre-spawn read");
						}),
					]);
					expect(biomeService.routedBiomeRuns()).toEqual([]);
					expect(queued!.mainClient.nativeRuns()).toEqual([]);
					queued!.mainController.abort(new Error("main's caller stopped waiting during the snapshot"));
					expect(await queued!.mainLint).toContain("cancelled");
					await pressCache(queued!.root);
					expect(disposals).toHaveBeenCalledTimes(1);
				} finally {
					spy?.mockRestore();
					resumeSnapshot.resolve();
				}
			},
		);
		try {
			expect(biomeService.routedBiomeRuns()).toEqual([{ pid: expect.any(Number), state: "running" }]);
			expect(run.mainClient.nativeRuns()).toEqual([]);
		} finally {
			run.workerController.abort(new Error("end of probe"));
			run.exit.resolve(true);
			await run.workerLint.catch(() => {});
			disposals?.mockRestore();
			await run.cleanup();
		}
	}, 30_000);

	it("runs a worker's Biome format on the main thread, which lists the run, and keeps the worker's adapter leased until the run's exit is confirmed", async () => {
		const root = await project("target.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const pidFile = path.join(root, "format.pid");
		const command = hangingBiome(root, pidFile);
		const exit = Promise.withResolvers<boolean>();
		const waitForExit = spyOn(Process.prototype, "waitForExit").mockReturnValue(exit.promise);
		const controller = new AbortController();
		let formatting: Promise<string> | undefined;
		try {
			fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
			const probe = fixture.probe;
			formatting = probe.leasedFormat(command, root, path.join(root, "target.ts"), SOURCE, controller.signal);
			await waitForPid(pidFile);
			const [running] = biomeService.routedBiomeRuns();
			expect(running).toEqual({ pid: expect.any(Number), state: "running" });

			controller.abort(new Error("the worker's caller stopped waiting"));
			expect(await formatting).toContain("cleanup is still pending");
			const pending = { pid: running.pid, state: "pending" as const };
			// Cache pressure retires the worker's adapter; only a released lease lets the cache dispose it.
			await probe.retireCachedAdapters(root);
			expect(await probe.disposals()).toBe(0);
			expect(await probe.leasedRuns()).toEqual([pending]);
			expect(biomeService.routedBiomeRuns()).toEqual([pending]);

			exit.resolve(true);

			expect(await waitUntil(async () => (await probe.disposals()) === 1, 5_000)).toBe(true);
			expect(biomeService.routedBiomeRuns()).toEqual([]);
		} finally {
			exit.resolve(true);
			waitForExit.mockRestore();
			controller.abort(new Error("the test ended"));
			await formatting?.catch(() => {});
			await killStandIn(pidFile);
		}
	}, 30_000);

	it("ends a worker's Biome format at the exit of the process", async () => {
		const root = await project("target.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const pidFile = path.join(root, "format.pid");
		const command = hangingBiome(root, pidFile);
		const host = path.join(root, "exit-host.ts");
		// The host formats in a worker, and exits from its main thread while the stand-in runs.
		await Bun.write(
			host,
			`import * as fs from "node:fs";
import { biomeThreadService } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/thread/services/biome"))};
import { startServiceWorker } from ${JSON.stringify(path.resolve(import.meta.dir, "../helpers/service-worker"))};
const [command, cwd, target, pidFile] = process.argv.slice(2);
const fixture = await startServiceWorker(new URL(${JSON.stringify(FIXTURE.href)}), [biomeThreadService]);
void fixture.probe.format(command, cwd, target, ${JSON.stringify(SOURCE)}).catch(() => {});
let pid = 0;
while (!(pid > 0)) {
	await Bun.sleep(25);
	pid = Number.parseInt(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8") : "", 10);
}
// Throws, and so fails the exit, when the stand-in has already ended.
process.kill(pid, 0);
process.exit(0);
`,
		);
		const run = Bun.spawn([process.execPath, host, command, root, path.join(root, "target.ts"), pidFile], {
			stdout: "ignore",
			stderr: "pipe",
		});
		try {
			const exited = await waitUntil(async () => run.exitCode !== null, 20_000);
			if (!exited) run.kill("SIGKILL");
			const stderr = await new Response(run.stderr).text();
			expect({ exited, code: run.exitCode }, stderr).toEqual({ exited: true, code: 0 });
			const pid = await waitForPid(pidFile);

			expect(await waitUntil(async () => !isRunning(pid), 5_000)).toBe(true);
		} finally {
			run.kill("SIGKILL");
			await killStandIn(pidFile);
		}
	}, 40_000);
});

// The worker thread and the stand-in run on the real clock; a fake one cannot drive them.
async function waitUntil(condition: () => Promise<boolean>, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!(await condition())) {
		if (Date.now() >= deadline) return false;
		await Bun.sleep(25);
	}
	return true;
}

/** The positive pid `file` holds, if it holds one yet. */
async function readPid(file: string): Promise<number | undefined> {
	const pid = Number.parseInt(
		await Bun.file(file)
			.text()
			.catch(() => ""),
		10,
	);
	return pid > 0 ? pid : undefined;
}

/** The pid a stand-in writes to `file` once it runs. */
async function waitForPid(file: string): Promise<number> {
	if (!(await waitUntil(async () => (await readPid(file)) !== undefined, 5_000))) throw new Error(`no pid in ${file}`);
	return (await readPid(file))!;
}

/** End the stand-in whose pid `file` holds, if it wrote one and still runs. */
async function killStandIn(file: string): Promise<void> {
	const pid = await readPid(file);
	if (pid === undefined) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {}
}

/** A Biome stand-in that writes its pid to `pidFile` and runs until it is killed; it answers `--version` first. */
function hangingBiome(root: string, pidFile: string): string {
	return writeFakeExecutable(
		root,
		"biome",
		`${answersBiomeVersion()}require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 60_000);\n`,
	);
}

/** Whether `pid` is a live process: it exists and, on Linux, is not a zombie waiting for its reaper. */
function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform !== "linux") return true;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat[stat.lastIndexOf(")") + 2] !== "Z";
	} catch {
		return false;
	}
}
