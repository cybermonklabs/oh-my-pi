import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type MessagePort, MessageChannel } from "node:worker_threads";
import { Process } from "@oh-my-pi/pi-natives";
import { acquireLinterClient, clearLinterClientCache, runLinterRequest } from "../../src/lsp/clients";
import { BiomeClient, type BiomeRoute, setBiomeRoute } from "../../src/lsp/clients/biome-client";
import {
	BIOME_CLEANUP_DEADLINE_MS,
	BiomeNativeRun,
	type BiomeRunReport,
	type BiomeRunState,
} from "../../src/lsp/clients/biome-process";
import * as lspConfig from "../../src/lsp/config";
import type { Diagnostic, LinterClient, ServerConfig } from "../../src/lsp/types";
import { createLspWritethrough } from "../../src/lsp/writethrough";
import * as biomeScheduler from "../../src/lsp/clients/biome-scheduler";
import * as biomeService from "../../src/thread/services/biome";
import { type RpcApi, type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { type BiomeServiceGlobals, biomeThreadService } from "../../src/thread/services/biome";
import type { BiomeWorkerProbe } from "../fixtures/biome-worker";
import { answersBiomeCheck, answersBiomeProbes, WRITE_MARK } from "../helpers/fake-biome";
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

/**
 * A test of a routed format through standard input, which a Windows path never takes (its backslash sends every format
 * there to the base's `format --write`).
 */
const stdinIt = process.platform === "win32" ? it.skip : it;

describe("biome thread service", () => {
	const dirs: string[] = [];
	const clients: BiomeClient[] = [];
	let fixture: ServiceWorker<BiomeWorkerProbe> | undefined;

	afterEach(async () => {
		await fixture?.stop();
		fixture = undefined;
		await Promise.all(clients.splice(0).map(client => client.dispose()));
		// A worker's request that left a run gets its answer before main confirms the run's exit: let main confirm the
		// runs a test leaves, so the next test's listing starts empty.
		await waitUntil(async () => biomeService.routedBiomeRuns().length === 0, 5_000);
		await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
		// A spy a test leaves in place carries its calls into a later file's spy on the same export.
		mock.restore();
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
		// Answers after 2 s: a format with the formatted content, through standard input or written to the file by
		// `format --write`, a lint with one finding.
		const command = writeFakeExecutable(
			root,
			"biome",
			`${answersBiomeProbes()}const fs = require("node:fs");
const args = process.argv.slice(2);
const write = args.includes("--write");
const input = args[0] === "format" && !write ? fs.readFileSync(0, "utf8") : "";
setTimeout(() => {
	if (write) fs.writeFileSync(args.at(-1), fs.readFileSync(args.at(-1), "utf8").replace(":number=", ": number = "));
	else if (args[0] === "format") process.stdout.write(input.replace(":number=", ": number = "));
	else {${REPORT}}
}, 2_000);
`,
		);
		fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
		const limits = { timeoutMs: 500 };
		const target = path.join(root, "slow.ts");
		const content = "export const v:number=1\n";
		// The file holds the content, as the write-through wrote it, so the format goes through standard input and then,
		// as on Windows, to `format --write`, where only the time limit keeps the stand-in's late format out of the result.
		await Bun.write(target, content);

		const results = await Promise.all([
			fixture.probe.format(command, root, target, content, limits),
			outcome(fixture.probe.lint(command, root, target, limits)),
		]);

		expect(results).toEqual([content, expect.stringContaining("ended at its time limit")]);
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
			// The worker's request stops waiting once the stand-in runs. Main answers it at once with the run's report,
			// and its stop then waits out its cleanup deadline.
			const started = Date.now();
			controller.abort(new Error("the worker's caller stopped waiting"));
			const failure = await failing;

			expect(failure).toContain("cancelled: the worker's caller stopped waiting");
			expect(Date.now() - started).toBeLessThan(BIOME_CLEANUP_DEADLINE_MS);
			const routedRuns = Reflect.get(biomeService, "routedBiomeRuns") as
				| (() => { pid: number; state: BiomeRunState }[])
				| undefined;
			const [running] = routedRuns?.() ?? [];
			expect(running).toEqual({ pid: expect.any(Number), state: "running" });
			expect(await probe.leasedRuns()).toEqual([running]);

			// Cache pressure retires the worker's adapter; only a released lease lets the cache dispose it.
			await probe.retireCachedAdapters(root);
			expect(await probe.disposals()).toBe(0);
			// At its cleanup deadline main marks the run pending, and the worker's adapter lists it so.
			const pending = { pid: running!.pid, state: "pending" as const };
			expect(
				await waitUntil(
					async () => Bun.deepEquals(await probe.leasedRuns(), [pending]),
					BIOME_CLEANUP_DEADLINE_MS + 3_000,
				),
			).toBe(true);
			expect(routedRuns?.()).toEqual([pending]);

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
	 * holds for the project. `beforeSpawn` runs once both requests have queued, before the scan starts. With
	 * `workerRequests`, that many requests of the worker's one adapter join the attempt (`workerLints` past the first).
	 * With `mainJoinsLast`, main's request, numbered first, holds its read of the target until the worker's first
	 * request has joined the scan, so it joins after that request.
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
		workerRequests = 1,
		mainJoinsLast = false,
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
		// One signature for every overload `Bun.file` has, so the spy forwards each call as it came.
		const actualFile = Bun.file.bind(Bun) as (...args: unknown[]) => BunFile;
		const reading = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let held = false;
		const file = mainJoinsLast
			? spyOn(Bun, "file").mockImplementation((name, ...args) => {
					const opened = actualFile(name, ...args);
					if (name !== hung) return opened;
					const read = opened.arrayBuffer.bind(opened);
					opened.arrayBuffer = async () => {
						// The first read of the target is main's, before its request joins the scan.
						if (!held) {
							held = true;
							reading.resolve();
							await resume.promise;
						}
						return read();
					};
					return opened;
				})
			: undefined;
		const cleanup = async () => {
			resume.resolve();
			file?.mockRestore();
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
			// Main's request is numbered first. It queues first, so its client's run starts the native tree and the
			// worker's joins that attempt; with `mainJoinsLast` the worker's request queues first.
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
			if (mainJoinsLast) {
				const read = await Promise.race([
					reading.promise.then(() => true),
					// A bound on the wait for main's read, so a request that never reads fails here.
					Bun.sleep(5_000).then(() => false),
				]);
				expect(read).toBe(true);
			} else {
				expect(await waitUntil(async () => requestsFor(hung) === 1, 5_000)).toBe(true);
			}
			const workerController = new AbortController();
			const workerLint = probe.leasedLint(command, root, hung, workerController.signal);
			if (mainJoinsLast) {
				expect(await waitUntil(async () => requestsFor(hung) === 1, 5_000)).toBe(true);
				resume.resolve();
			}
			expect(await waitUntil(async () => requestsFor(hung) === 2, 5_000)).toBe(true);
			const workerLints: { controller: AbortController; lint: Promise<string> }[] = [];
			for (let n = 2; n <= workerRequests; n++) {
				const controller = new AbortController();
				workerLints.push({ controller, lint: probe.leasedLint(command, root, hung, controller.signal) });
				expect(await waitUntil(async () => requestsFor(hung) === n + 1, 5_000)).toBe(true);
			}
			await beforeSpawn?.({ root, mainClient, mainController, mainLint });
			await Bun.write(release, "");
			expect(await blocked).toEqual(["blocker.ts"]);
			await afterAdmission?.();
			await waitForPid(pidFile);
			return {
				root,
				probe,
				mainClient,
				mainController,
				mainLint,
				workerController,
				workerLint,
				workerLints,
				exit,
				cleanup,
			};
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
			// Main answers the worker's caller at once with the run's report, before its cleanup deadline.
			run.workerController.abort(new Error("the worker's caller stopped waiting"));
			expect(await run.workerLint).toContain("cancelled: the worker's caller stopped waiting");
			// A run's pid is its subreaper's, not the pid the stand-in under it writes.
			const [running] = run.mainClient.nativeRuns();
			expect(running).toEqual({ pid: expect.any(Number), state: "running" });
			expect(biomeService.routedBiomeRuns()).toEqual([running]);
			expect(await run.probe.leasedRuns()).toEqual([running]);

			// At its cleanup deadline main marks the run pending, and the worker's adapter lists it so.
			const pending = [{ pid: running!.pid, state: "pending" as const }];
			expect(
				await waitUntil(
					async () => Bun.deepEquals(await run.probe.leasedRuns(), pending),
					BIOME_CLEANUP_DEADLINE_MS + 3_000,
				),
			).toBe(true);
			expect(run.mainClient.nativeRuns()).toEqual(pending);
			expect(biomeService.routedBiomeRuns()).toEqual(pending);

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
			expect(await run.probe.leasedRuns()).toEqual([running]);
			// Cache pressure retires the worker's adapter; only a released lease lets the cache dispose it.
			await run.probe.retireCachedAdapters(run.root);
			expect(await run.probe.disposals()).toBe(0);

			// Main's caller leaves last, so its stop ends the run, whose exit stays unconfirmed.
			run.mainController.abort(new Error("main's caller stopped waiting"));
			expect(await run.mainLint).toContain("cleanup is still pending");
			const pending = { pid: running.pid, state: "pending" as const };
			expect(biomeService.routedBiomeRuns()).toEqual([pending]);
			// The worker's adapter lists the run in the state main reports.
			expect(await run.probe.leasedRuns()).toEqual([pending]);
			expect(await run.probe.disposals()).toBe(0);

			run.exit.resolve(true);

			expect(await waitUntil(async () => (await run.probe.disposals()) === 1, 5_000)).toBe(true);
			expect(await run.probe.leasedRuns()).toEqual([]);
			expect(biomeService.routedBiomeRuns()).toEqual([]);
		} finally {
			await run.cleanup();
		}
	}, 30_000);

	it("lists a shared run once on a worker adapter whose two requests leave it, in the state main reports", async () => {
		const run = await joinedRun(false, undefined, undefined, 2);
		try {
			// Both of the worker adapter's requests leave the attempt, which goes on for main's request.
			run.workerController.abort(new Error("the worker's first caller stopped waiting"));
			expect(await run.workerLint).not.toBe("completed");
			const [second] = run.workerLints;
			second!.controller.abort(new Error("the worker's second caller stopped waiting"));
			expect(await second!.lint).not.toBe("completed");
			const [running] = run.mainClient.nativeRuns();
			expect(running).toEqual({ pid: expect.any(Number), state: "running" });
			expect(await run.probe.leasedRuns()).toEqual([running]);

			run.mainController.abort(new Error("main's caller stopped waiting"));
			expect(await run.mainLint).toContain("cleanup is still pending");
			expect(await run.probe.leasedRuns()).toEqual([{ pid: running!.pid, state: "pending" }]);

			run.exit.resolve(true);
			expect(await waitUntil(async () => (await run.probe.leasedRuns()).length === 0, 5_000)).toBe(true);
			expect(biomeService.routedBiomeRuns()).toEqual([]);
		} finally {
			await run.cleanup();
		}
	}, 30_000);

	it("lists on main, and keeps the worker's adapter leased for, a joined run that a newer state of the file supersedes while every caller still waits, until the run's exit is confirmed", async () => {
		const run = await joinedRun(false, undefined, undefined, 2);
		const hung = path.join(run.root, "hung.ts");
		const newerController = new AbortController();
		let newer: Promise<unknown> | undefined;
		try {
			const [running] = run.mainClient.nativeRuns();
			expect(running).toEqual({ pid: expect.any(Number), state: "running" });
			expect(biomeService.routedBiomeRuns()).toEqual([]);
			// A newer state of the file supersedes the attempt's three requests; no caller stops waiting. Main's request and
			// the worker's first leave an attempt that goes on for the worker's second, so each gets the run at once; the
			// worker's second request ends the attempt and gets its outcome after the stop.
			await Bun.write(hung, "export const value = 2;\n");
			newer = run.mainClient.lint(hung, newerController.signal);
			expect(await run.workerLint).toContain("superseded by a newer target state");
			expect(biomeService.routedBiomeRuns()).toEqual([running]);
			expect(await run.probe.leasedRuns()).toEqual([running]);
			// Cache pressure retires the worker's adapter; only a released lease lets the cache dispose it.
			await run.probe.retireCachedAdapters(run.root);
			expect(await run.probe.disposals()).toBe(0);

			// At its cleanup deadline the stop leaves the run's exit unconfirmed, and the worker's second request gets it.
			const pending = { pid: running!.pid, state: "pending" as const };
			expect(await run.workerLints[0]!.lint).toContain("cleanup is still pending");
			expect(biomeService.routedBiomeRuns()).toEqual([pending]);
			expect(await run.probe.leasedRuns()).toEqual([pending]);
			expect(await run.probe.disposals()).toBe(0);

			run.exit.resolve(true);

			expect(await waitUntil(async () => (await run.probe.disposals()) === 1, 5_000)).toBe(true);
			expect(await run.probe.leasedRuns()).toEqual([]);
			expect(biomeService.routedBiomeRuns()).toEqual([]);
		} finally {
			newerController.abort(new Error("the test ended"));
			await newer?.catch(() => {});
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
			expect(await run.workerLint).toContain("cancelled: the worker's caller stopped waiting");
			expect(await run.probe.leasedRuns()).toEqual([running]);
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

			// The worker's caller leaves; its adapter lists the run at once and keeps its lease until main confirms the
			// exit.
			run.workerController.abort(new Error("the worker's caller stopped waiting"));
			expect(await run.workerLint).toContain("cancelled: the worker's caller stopped waiting");
			expect(await run.probe.leasedRuns()).toEqual(listed);
			const pending = [{ pid: listed[0]!.pid, state: "pending" as const }];
			expect(
				await waitUntil(
					async () => Bun.deepEquals(await run.probe.leasedRuns(), pending),
					BIOME_CLEANUP_DEADLINE_MS + 3_000,
				),
			).toBe(true);
			expect(biomeService.routedBiomeRuns()).toEqual(pending);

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

	it("gives a joined run to main's request, numbered first, when the worker's request joined the scan before it", async () => {
		const run = await joinedRun(false, undefined, undefined, 1, true);
		try {
			// The run goes to the earliest request by number, not by when it joined: main's client lists it, and main
			// lists no worker's run while both callers wait.
			expect(run.mainClient.nativeRuns()).toEqual([{ pid: expect.any(Number), state: "running" }]);
			expect(biomeService.routedBiomeRuns()).toEqual([]);
		} finally {
			run.mainController.abort(new Error("end of probe"));
			run.workerController.abort(new Error("end of probe"));
			run.exit.resolve(true);
			await run.mainLint;
			await run.workerLint.catch(() => {});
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
			expect(await formatting).toBe("the worker's caller stopped waiting");
			expect(await probe.leasedRuns()).toEqual([running]);
			// Cache pressure retires the worker's adapter; only a released lease lets the cache dispose it.
			await probe.retireCachedAdapters(root);
			expect(await probe.disposals()).toBe(0);
			const pending = { pid: running.pid, state: "pending" as const };
			expect(
				await waitUntil(
					async () => Bun.deepEquals(await probe.leasedRuns(), [pending]),
					BIOME_CLEANUP_DEADLINE_MS + 3_000,
				),
			).toBe(true);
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

	stdinIt(
		"runs a worker's format, its check of the file and its version probes on main in the worker's environment, as they ran in the worker, and its lint in main's environment, as every lint on main runs",
		async () => {
			const root = await project("target.ts");
			await Bun.write(path.join(root, "biome.json"), "{}\n");
			const seen = path.join(root, "seen");
			await Bun.write(seen, "");
			// Records each run and the BIOME_CONFIG_PATH it got; a lint reports that value as its finding.
			const command = writeFakeExecutable(
				root,
				"biome",
				`const fs = require("node:fs");
const check = process.argv[2] === "format" && process.argv.includes("--reporter=json");
fs.appendFileSync(${JSON.stringify(seen)}, (check ? "check" : process.argv[2]) + " " + process.env.BIOME_CONFIG_PATH + "\\n");
if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
${answersBiomeCheck()}if (process.argv[2] === "format") {
	process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
	process.exit(0);
}
const target = process.argv.at(-1);
console.log(JSON.stringify({ diagnostics: [{ message: process.env.BIOME_CONFIG_PATH, severity: "error",
	category: "lint/test", location: { path: target, start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }] }));
process.exit(1);
`,
			);
			const before = Bun.env.BIOME_CONFIG_PATH;
			Bun.env.BIOME_CONFIG_PATH = path.join(root, "main.json");
			try {
				fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
				await fixture.probe.setEnv("BIOME_CONFIG_PATH", path.join(root, "worker.json"));
				const target = path.join(root, "target.ts");
				// The file holds the content, as the write-through wrote it, so Biome formats it through standard input.
				await Bun.write(target, "export const v:number=1\n");
				const formatted = await fixture.probe.format(command, root, target, "export const v:number=1\n");
				const lint = await outcome(fixture.probe.lint(command, root, target));

				expect({ formatted, lint, seen: (await Bun.file(seen).text()).trim().split("\n") }).toEqual({
					formatted: "export const v: number = 1\n",
					lint: [path.join(root, "main.json")],
					seen: [
						...["--version", "check", "format", "check"].map(run => `${run} ${path.join(root, "worker.json")}`),
						`lint ${path.join(root, "main.json")}`,
					],
				});
			} finally {
				if (before === undefined) delete Bun.env.BIOME_CONFIG_PATH;
				else Bun.env.BIOME_CONFIG_PATH = before;
			}
		},
		30_000,
	);

	it("shares a scan between a worker's lint and main's whatever the worker's environment, as one run in main's environment as it starts", async () => {
		const root = await project("blocker.ts", "shared.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const blocking = path.join(root, "blocking");
		const release = path.join(root, "release");
		const runs = path.join(root, "runs");
		const command = writeFakeExecutable(
			root,
			"biome",
			`const fs = require("node:fs");
if (process.argv.at(-1).endsWith("blocker.ts")) {
	fs.writeFileSync(${JSON.stringify(blocking)}, "");
	const timer = setInterval(() => {
		if (!fs.existsSync(${JSON.stringify(release)})) return;
		clearInterval(timer);
		${REPORT}
	}, 10);
} else {
	const target = process.argv.at(-1);
	fs.appendFileSync(${JSON.stringify(runs)}, String(process.env.OMP_BIOME_TEST_ENV) + "\\n");
	console.log(JSON.stringify({ diagnostics: [{ message: String(process.env.OMP_BIOME_TEST_ENV), severity: "error",
		category: "lint/test", location: { path: target, start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }] }));
	process.exit(1);
}`,
		);
		const schedule = spyOn(biomeScheduler, "scheduleBiomeScan");
		const shared = path.join(root, "shared.ts");
		const requestsFor = () => schedule.mock.calls.filter(call => call[2] === shared).length;
		const before = Bun.env.OMP_BIOME_TEST_ENV;
		Bun.env.OMP_BIOME_TEST_ENV = "requested";
		try {
			fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
			await fixture.probe.setEnv("OMP_BIOME_TEST_ENV", "worker");
			const blocked = lintOnMain(command, root, "blocker.ts");
			await waitForFile(blocking);
			const main = lintOnMain(command, root, "shared.ts");
			expect(await waitUntil(async () => requestsFor() === 1, 5_000)).toBe(true);
			const worker = outcome(fixture.probe.lint(command, root, shared));
			expect(await waitUntil(async () => requestsFor() === 2, 5_000)).toBe(true);
			// Main's environment changes while both requests wait; their run starts after the change.
			Bun.env.OMP_BIOME_TEST_ENV = "at-spawn";
			await Bun.write(release, "");

			expect({
				blocked: await blocked,
				main: await main,
				worker: await worker,
				runs: (await Bun.file(runs).text()).trim().split("\n"),
			}).toEqual({
				blocked: ["blocker.ts"],
				main: ["at-spawn"],
				worker: ["at-spawn"],
				runs: ["at-spawn"],
			});
		} finally {
			schedule.mockRestore();
			await Bun.write(release, "");
			if (before === undefined) delete Bun.env.OMP_BIOME_TEST_ENV;
			else Bun.env.OMP_BIOME_TEST_ENV = before;
		}
	}, 30_000);

	stdinIt(
		"reads a worker's server arguments on main as the worker's client reads them, so a routed format runs what a format in the worker would",
		async () => {
			const root = await project("target.ts");
			const argvFile = path.join(root, "argv.json");
			await Bun.write(argvFile, "[]");
			// Records each format's arguments and formats as Biome does, with the indent the arguments set: to standard
			// output for standard input, over the file for `format --write`.
			const command = writeFakeExecutable(
				root,
				"biome",
				`const fs = require("node:fs");
if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
${answersBiomeCheck()}
const args = process.argv.slice(2);
const recorded = fs.existsSync(${JSON.stringify(argvFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(argvFile)}, "utf8")) : [];
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify([...recorded, args]));
const spaced = args.includes("--indent-style") || args.some(arg => arg.startsWith("--indent-style="));
const formatted = "function f() {\\n" + (spaced ? "  " : "\\t") + "return 1;\\n}\\n";
if (args.includes("--write")) fs.writeFileSync(args.at(-1), formatted);
else process.stdout.write(formatted);
`,
			);
			const target = path.join(root, "target.ts");
			const content = "function f(){return 1}\n";
			fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
			const results: Record<string, { worker: string; written: boolean; main: string }> = {};
			const cases = [
				["format options", ["--indent-style=space", "--indent-width=4"]],
				["target-only fallback", ["--log-level=none", "--indent-style=space", "--indent-width=4"]],
			] as const;
			for (const [name, args] of cases) {
				// The file holds the content before each format, as the write-through wrote it.
				await Bun.write(target, content);
				const outcome = await fixture.probe.formatOutcome(command, root, target, content, [...args]);
				await Bun.write(target, content);
				const onMain = new BiomeClient({ command: "biome", args: [...args], resolvedCommand: command }, root);
				clients.push(onMain);
				results[name] = {
					worker: outcome.content,
					written: outcome.written,
					main: await onMain.format(target, content),
				};
			}
			for (const args of [
				["--log-level", "--", "--indent-style=space", "--indent-width=4"],
				["--indent-style", "--help", "space"],
				["--staged", "--log-level=none"],
			]) {
				await Bun.write(target, content);
				await expect(fixture.probe.formatOutcome(command, root, target, content, args)).rejects.toThrow(
					/requested file/,
				);
				const onMain = new BiomeClient({ command: "biome", args, resolvedCommand: command }, root);
				clients.push(onMain);
				await expect(onMain.format(target, content)).rejects.toThrow(/requested file/);
				expect(await Bun.file(target).text()).toBe(content);
			}

			const spaced = "function f() {\n  return 1;\n}\n";
			const stdin = [
				"format",
				"--log-level=none",
				`--stdin-file-path=${target}`,
				"--indent-style=space",
				"--indent-width=4",
			];
			const written = (args: readonly string[]) => ["format", "--write", ...args, target];
			expect({ results, argv: JSON.parse(await Bun.file(argvFile).text()) }).toEqual({
				results: {
					"format options": { worker: spaced, written: false, main: spaced },
					"target-only fallback": { worker: spaced, written: true, main: spaced },
				},
				// The worker and main both preserve a target-only fallback and refuse options that can widen it.
				argv: [stdin, stdin, ...cases.slice(1).flatMap(([, args]) => [written(args), written(args)])],
			});
		},
		30_000,
	);

	it("does not take a routed format's success that arrives after its caller stopped waiting", async () => {
		const root = await project("target.ts");
		const asked = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<{ content: string; written: boolean }>();
		setBiomeRoute({
			lint: () => Promise.reject(new Error("unexpected lint")),
			format: () => {
				asked.resolve();
				return reply.promise;
			},
		});
		try {
			const controller = new AbortController();
			const client = new BiomeClient({ command: "biome" }, root);
			clients.push(client);
			const formatting = client
				.format(path.join(root, "target.ts"), "export const x={a:1}\n", controller.signal)
				.then(
					content => content,
					error => `failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			await asked.promise;
			controller.abort(new Error("the caller stopped waiting"));
			// Main's success was already on its way when the caller left.
			reply.resolve({ content: "export const x = { a: 1 };\n", written: false });

			expect(await formatting).toBe("failed: the caller stopped waiting");
		} finally {
			setBiomeRoute(undefined);
		}
	});

	it("rejects a routed format whose caller already stopped waiting, and routes nothing, as a format on the caller's thread does", async () => {
		const root = await project("target.ts");
		let routed = 0;
		setBiomeRoute({
			lint: () => Promise.reject(new Error("unexpected lint")),
			format: async () => {
				routed++;
				return { content: "export const x = { a: 1 };\n", written: false };
			},
		});
		try {
			const client = new BiomeClient({ command: "biome" }, root);
			clients.push(client);
			const controller = new AbortController();
			controller.abort(new Error("the caller stopped waiting"));
			let thrown: unknown;
			let formatting: Promise<string> | undefined;
			try {
				formatting = client.format(path.join(root, "target.ts"), "export const x={a:1}\n", controller.signal);
			} catch (error) {
				thrown = error;
			}
			const settled = await formatting?.then(
				content => `formatted: ${content}`,
				error => `failed: ${error instanceof Error ? error.message : String(error)}`,
			);

			expect({ thrown, settled, routed }).toEqual({
				thrown: undefined,
				settled: "failed: the caller stopped waiting",
				routed: 0,
			});
		} finally {
			setBiomeRoute(undefined);
		}
	});

	/** What the test's main endpoint serves: main's route for formats, and a run's report. */
	type OwnerApi = {
		format: {
			args: Parameters<BiomeServiceGlobals["format"]>;
			result: Awaited<ReturnType<BiomeServiceGlobals["format"]>>;
		};
		report: { args: []; result: BiomeRunReport };
	};

	/** Two linked RpcLink endpoints on this thread: `owner` serves, `importer` calls. */
	function linkedEndpoints() {
		const { port1, port2 } = new MessageChannel();
		const endpoint = (port: MessagePort) => ({
			send: (frame: RpcFrame) => port.postMessage(frame),
			listen: (handler: (frame: RpcFrame) => void) => {
				port.on("message", handler);
				return () => port.off("message", handler);
			},
		});
		const owner = new RpcLink<OwnerApi, RpcApi>(endpoint(port1), { name: "main" });
		const importer = new RpcLink<RpcApi, OwnerApi>(endpoint(port2), { name: "worker" });
		return {
			owner,
			importer,
			close: () => {
				owner.close();
				importer.close();
				port1.close();
				port2.close();
			},
		};
	}

	/**
	 * Route this thread's Biome requests through `route`, as a worker's are, while `main` serves them as the main thread
	 * does: each call to `main` runs with no route, so the client main's service builds runs its request here.
	 */
	function routeAsWorker(route: (main: BiomeServiceGlobals) => BiomeRoute): BiomeServiceGlobals {
		const globals = (biomeThreadService.globals as () => BiomeServiceGlobals)();
		const serve = <T>(call: () => T): T => {
			setBiomeRoute(undefined);
			try {
				return call();
			} finally {
				setBiomeRoute(workerRoute);
			}
		};
		const main: BiomeServiceGlobals = {
			lint: (...args) => serve(() => globals.lint(...args)),
			format: (...args) => serve(() => globals.format(...args)),
		};
		const workerRoute = route(main);
		setBiomeRoute(workerRoute);
		return main;
	}

	it("keeps a worker adapter's lease for good, and routes no later request, when the link closes before main answers", async () => {
		const root = await project("target.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const pidFile = path.join(root, "format.pid");
		const command = hangingBiome(root, pidFile);
		const target = path.join(root, "target.ts");
		const link = linkedEndpoints();
		let calls = 0;
		const main = routeAsWorker(() => ({
			lint: () => Promise.reject(new Error("unexpected lint")),
			format: (...args) => link.importer.call("format", ...args),
		}));
		link.owner.handle("format", (...args: Parameters<BiomeServiceGlobals["format"]>) => {
			calls++;
			return main.format(...args);
		});
		const config: ServerConfig = { command, fileTypes: [".ts"], rootMarkers: [], createClient: BiomeClient.create };
		const lease = await acquireLinterClient("biome", config, root, target);
		const disposals = spyOn(lease.client as BiomeClient, "dispose");
		lease.release();
		const format = () =>
			runLinterRequest("biome", config, root, target, (client, signal) =>
				client.format(target, SOURCE, signal),
			).then(
				() => "completed",
				error => (error instanceof Error ? error.message : String(error)),
			);
		try {
			const first = format();
			await waitForPid(pidFile);
			link.importer.close("the worker's link closed");
			expect(await first).toContain("the worker's link closed");
			// Main still runs the format; the worker cannot see its exit, so its adapter stays leased.
			expect(biomeService.routedBiomeRuns()).toEqual([{ pid: expect.any(Number), state: "running" }]);
			await pressCache(root);
			expect(disposals).toHaveBeenCalledTimes(0);
			// A later request fails at once and holds no lease: main never gets it.
			expect(await format()).toContain("the worker's link closed");
			expect(calls).toBe(1);
			// Nor does a later request through another adapter: once released, cache pressure disposes that adapter.
			const other = await project("other.ts");
			await Bun.write(path.join(other, "biome.json"), "{}\n");
			const otherTarget = path.join(other, "other.ts");
			const otherLease = await acquireLinterClient("biome", config, other, otherTarget);
			const otherDisposals = spyOn(otherLease.client as BiomeClient, "dispose");
			otherLease.release();
			const otherFormat = runLinterRequest("biome", config, other, otherTarget, (client, signal) =>
				client.format(otherTarget, SOURCE, signal),
			).then(
				() => "completed",
				error => (error instanceof Error ? error.message : String(error)),
			);
			expect(await otherFormat).toContain("the worker's link closed");
			expect(calls).toBe(1);
			await pressCache(other);
			expect(otherDisposals).toHaveBeenCalledTimes(1);
		} finally {
			setBiomeRoute(undefined);
			// Main's link closing aborts the signal main imported, which stops the format there.
			link.close();
			disposals.mockRestore();
			await killStandIn(pidFile);
		}
	}, 30_000);

	it("formats a save made after a worker sent its format, before main starts it, in place, as the base's `format --write` formatted a save made after its write on the worker, and writes the content over a file unchanged since", async () => {
		const root = await project("target.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const target = path.join(root, "target.ts");
		// A log option sends the format to the base's way, which writes the content before `format --write`.
		const command = writeFakeExecutable(root, "biome-write", answersBiomeProbes("2.5.15", { write: true }));
		const saved = "export const saved = 2;\n";
		const outcomes = [];
		for (const save of [false, true]) {
			await Bun.write(target, SOURCE);
			let sent = 0;
			routeAsWorker(main => ({
				lint: (...args) => main.lint(...args),
				format: async (...args) => {
					sent++;
					if (save) {
						await Bun.write(`${target}.saved`, saved);
						await fs.rename(`${target}.saved`, target);
					}
					return main.format(...args);
				},
			}));
			try {
				const client = new BiomeClient(
					{ command, args: ["--log-level=none"], fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
					root,
				);
				const formatted = await client.format(target, SOURCE);
				outcomes.push({ save, sent, formatted, disk: await Bun.file(target).text() });
			} finally {
				setBiomeRoute(undefined);
			}
		}
		expect(outcomes).toEqual([
			{ save: false, sent: 1, formatted: SOURCE + WRITE_MARK, disk: SOURCE + WRITE_MARK },
			{ save: true, sent: 1, formatted: saved + WRITE_MARK, disk: saved + WRITE_MARK },
		]);
	});

	it("observes every import of a shared run's report, so a closing link leaves no rejection unhandled", async () => {
		const link = linkedEndpoints();
		const exit = Promise.withResolvers<"exited" | "unobservable">();
		const run = new BiomeNativeRun(12_345, exit.promise);
		link.owner.handle("report", () => run.report());
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const first = BiomeNativeRun.mirror(await link.importer.call("report"));
			const second = BiomeNativeRun.mirror(await link.importer.call("report"));
			link.importer.close("the worker's link closed");
			expect(await first.outcome).toBe("unobservable");
			await Bun.sleep(50);

			expect({ same: first === second, state: second.state, unhandled }).toEqual({
				same: true,
				state: "unobservable",
				unhandled: [],
			});
		} finally {
			process.off("unhandledRejection", onUnhandled);
			link.close();
			exit.resolve("exited");
		}
	});

	it("writes no stale result and loses no content when main's answer to a cancelled write-through format reaches the worker after the cleanup deadline", async () => {
		const root = await project("target.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const target = path.join(root, "target.ts");
		const pidFile = path.join(root, "format.pid");
		// The route forwards each format to main's service and holds main's answer until the test delivers it, as a link
		// that delivers nothing for longer than the cleanup deadline would.
		let delivery = Promise.withResolvers<void>();
		let answered = Promise.withResolvers<void>();
		routeAsWorker(main => ({
			lint: () => Promise.reject(new Error("unexpected lint")),
			format: async (client, filePath, content, signal, start) => {
				const relay = new AbortController();
				signal.addEventListener("abort", () => relay.abort(signal.reason), { once: true });
				const answer = await main.format(client, filePath, content, relay.signal, start);
				answered.resolve();
				await delivery.promise;
				return answer;
			},
		}));
		const exit = Promise.withResolvers<boolean>();
		const waitForExit = spyOn(Process.prototype, "waitForExit").mockReturnValue(exit.promise);
		const servers = spyOn(lspConfig, "getServersForFile");
		spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		const writethrough = createLspWritethrough(root, { enableFormat: true, enableDiagnostics: false });
		/** Write `content` through a Biome server running `command`, and cancel the write once `ready` settles. */
		const cancelledWrite = async (command: string, ready: () => Promise<unknown>) => {
			const config: ServerConfig = {
				command,
				resolvedCommand: command,
				fileTypes: [".ts"],
				rootMarkers: [],
				createClient: BiomeClient.create,
			};
			servers.mockReturnValue([["biome", config]]);
			const lease = await acquireLinterClient("biome", config, root, target);
			lease.release();
			const controller = new AbortController();
			const writing = writethrough(target, "export const x={a:1}\n", controller.signal);
			await ready();
			controller.abort(new Error("the caller stopped waiting"));
			return { returned: (await writing).finalContent, client: lease.client as BiomeClient };
		};
		try {
			// A format whose run goes on: main answers with the run's report as the caller stops waiting.
			const hanging = hangingBiome(root, pidFile);
			const left = await cancelledWrite(hanging, () => waitForPid(pidFile));
			await answered.promise;
			// The adapter's disposal returns before the answer arrives, so it lists no run yet.
			await clearLinterClientCache(root);
			expect(left.client.nativeRuns()).toEqual([]);
			await Bun.write(target, "export const unrelated = 79;\n");
			// Main marks the run pending at its cleanup deadline; only then does its answer reach the worker.
			expect(
				await waitUntil(
					async () => biomeService.routedBiomeRuns()[0]?.state === "pending",
					BIOME_CLEANUP_DEADLINE_MS + 3_000,
				),
			).toBe(true);
			delivery.resolve();
			expect(await waitUntil(async () => left.client.nativeRuns().length === 1, 5_000)).toBe(true);
			expect({
				returned: left.returned,
				runs: left.client.nativeRuns(),
				disk: await Bun.file(target).text(),
			}).toEqual({
				returned: "export const x={a:1}\n",
				runs: biomeService.routedBiomeRuns(),
				disk: "export const unrelated = 79;\n",
			});
			exit.resolve(true);
			await killStandIn(pidFile);
			expect(await waitUntil(async () => biomeService.routedBiomeRuns().length === 0, 5_000)).toBe(true);

			// A format that succeeds on main after the caller stopped waiting, whose answer arrives later still.
			delivery = Promise.withResolvers<void>();
			answered = Promise.withResolvers<void>();
			await Bun.write(target, "export const x={a:1}\n");
			const formatting = writeFakeExecutable(
				root,
				"biome-formats",
				`${answersBiomeProbes()}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace("{a:1}", "{ a: 1 }"));\n`,
			);
			const succeeded = await cancelledWrite(formatting, () => answered.promise);
			await Bun.write(target, "export const unrelated = 80;\n");
			delivery.resolve();
			// The worker settles the late success, and write-through's own continuation, within a few turns.
			await Bun.sleep(200);
			expect({ returned: succeeded.returned, disk: await Bun.file(target).text() }).toEqual({
				returned: "export const x={a:1}\n",
				disk: "export const unrelated = 80;\n",
			});
		} finally {
			delivery.resolve();
			setBiomeRoute(undefined);
			exit.resolve(true);
			waitForExit.mockRestore();
			servers.mockRestore();
			await clearLinterClientCache(root);
			await killStandIn(pidFile);
		}
	}, 40_000);

	it("lists the run a worker's request is on when its adapter's disposal returns, though main has not confirmed its exit", async () => {
		const root = await project("target.ts");
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const pidFile = path.join(root, "format.pid");
		const command = hangingBiome(root, pidFile);
		// Main confirms the run's exit only once the test lets the exits of the processes its stop pins be reported.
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

			// Disposal cancels the request; main answers it at once, before its own cleanup deadline.
			const disposed = await probe.disposeLeased();

			expect(disposed.runs).toEqual([running]);
			expect(disposed.ms).toBeLessThan(BIOME_CLEANUP_DEADLINE_MS + 500);
		} finally {
			exit.resolve(true);
			waitForExit.mockRestore();
			controller.abort(new Error("the test ended"));
			await formatting?.catch(() => {});
			await killStandIn(pidFile);
		}
	}, 30_000);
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
		`${answersBiomeProbes()}require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 60_000);\n`,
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
