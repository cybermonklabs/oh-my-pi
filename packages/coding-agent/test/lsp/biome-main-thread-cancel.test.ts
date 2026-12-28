import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { acquireLinterClient, clearLinterClientCache, runLinterRequest } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import { BIOME_CLEANUP_DEADLINE_MS } from "../../src/lsp/clients/biome-process";
import type { LinterClient, ServerConfig } from "../../src/lsp/types";
import { writeFakeExecutable } from "../helpers/fake-executable";

// Only the APIs of the base commit, so the same file runs there: a main-thread request keeps the base's behaviour.
describe("a main-thread Biome request whose caller stops waiting while the run's exit is unconfirmed", () => {
	const roots: string[] = [];

	afterEach(async () => {
		const done = roots.splice(0);
		await Promise.all(done.map(root => clearLinterClientCache(root)));
		await Promise.all(done.map(root => fs.rm(root, { recursive: true, force: true })));
	});

	for (const kind of ["lint", "format"] as const) {
		it(`${kind}: fails with the pending cleanup at the cleanup deadline, and keeps its adapter leased until the exit is confirmed`, async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-biome-main-cancel-")));
			roots.push(root);
			await Bun.write(path.join(root, "biome.json"), "{}\n");
			const target = path.join(root, "target.ts");
			await Bun.write(target, "export const value = 1;\n");
			const pidFile = path.join(root, "run.pid");
			// Answers `--version`; any other run writes its pid and runs until it is killed.
			const command = writeFakeExecutable(
				root,
				"biome",
				`if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 60_000);
`,
			);
			// The stop's pinned processes are seen gone only once the test lets their exits be reported.
			const exit = Promise.withResolvers<boolean>();
			const waitForExit = spyOn(Process.prototype, "waitForExit").mockReturnValue(exit.promise);
			const config: ServerConfig = {
				command,
				fileTypes: [".ts"],
				rootMarkers: [],
				createClient: BiomeClient.create,
			};
			const lease = await acquireLinterClient("biome", config, root, target);
			const client = lease.client as BiomeClient;
			const disposals = spyOn(client, "dispose");
			lease.release();
			const controller = new AbortController();
			try {
				const request = runLinterRequest(
					"biome",
					config,
					root,
					target,
					(linter: LinterClient, signal): Promise<unknown> =>
						kind === "lint"
							? linter.lint(target, signal)
							: linter.format(target, "export const value=1\n", signal),
					controller.signal,
				).then(
					() => "completed",
					error => (error instanceof Error ? error.message : String(error)),
				);
				await waitForFile(pidFile);
				const started = Date.now();
				controller.abort(new Error("the caller stopped waiting"));
				const failure = await request;
				const elapsed = Date.now() - started;

				expect(failure).toContain("cleanup is still pending");
				expect(elapsed).toBeGreaterThanOrEqual(BIOME_CLEANUP_DEADLINE_MS - 100);
				expect(elapsed).toBeLessThan(BIOME_CLEANUP_DEADLINE_MS + 3_000);
				expect(client.nativeRuns()).toEqual([{ pid: expect.any(Number), state: "pending" }]);
				// Cache pressure retires the adapter; only a released lease lets the cache dispose it.
				await pressCache(root, target);
				expect(disposals).toHaveBeenCalledTimes(0);

				exit.resolve(true);

				expect(await waitUntil(async () => disposals.mock.calls.length === 1, 5_000)).toBe(true);
				expect(client.nativeRuns()).toEqual([]);
			} finally {
				exit.resolve(true);
				waitForExit.mockRestore();
				disposals.mockRestore();
				await killPid(pidFile);
			}
		}, 30_000);
	}
});

async function pressCache(root: string, target: string): Promise<void> {
	const pressure: ServerConfig = {
		command: "pressure-linter",
		fileTypes: [".ts"],
		rootMarkers: [],
		createClient: () => ({ lint: async () => [], format: async (_file, content) => content }),
	};
	for (let index = 0; index <= 128; index++) {
		await runLinterRequest(`pressure-${index}`, pressure, root, target, client => client.lint(target));
	}
}

async function waitForFile(file: string): Promise<void> {
	// A real child process publishes readiness through the filesystem.
	const deadline = Date.now() + 5_000;
	while (!(await Bun.file(file).exists())) {
		if (Date.now() > deadline) throw new Error(`Stand-in did not create ${file}`);
		await Bun.sleep(10);
	}
}

// The stand-in runs on the real clock; a fake one cannot drive it.
async function waitUntil(condition: () => Promise<boolean>, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await condition()) return true;
		await Bun.sleep(25);
	}
	return condition();
}

async function killPid(file: string): Promise<void> {
	const pid = Number.parseInt(
		await Bun.file(file)
			.text()
			.catch(() => ""),
		10,
	);
	if (!(pid > 0)) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {}
}
