import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { acquireLinterClient, clearLinterClientCache, runLinterRequest } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import * as biomeProcess from "../../src/lsp/clients/biome-process";
import * as biomeProject from "../../src/lsp/clients/biome-project";
import type { Diagnostic, LinterClient, ServerConfig } from "../../src/lsp/types";

function diagnostic(message: string): Diagnostic {
	return { message, severity: 2, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };
}

class HeldClient implements LinterClient {
	readonly started = Promise.withResolvers<void>();
	disposeCalls = 0;
	resourceOwned = true;

	constructor(
		readonly label: string,
		readonly finish: Promise<void> = Promise.resolve(),
		readonly cleanup: Promise<void> = Promise.resolve(),
	) {}

	async lint(target: string): Promise<Diagnostic[]> {
		this.started.resolve();
		await this.finish;
		if (this.disposeCalls > 0) throw new Error("Adapter disposed before diagnostics completed");
		return [diagnostic(`${this.label}:${path.basename(target)}`)];
	}

	async format(target: string, content: string): Promise<string> {
		await this.lint(target);
		return `${content}\n`;
	}

	async dispose(): Promise<void> {
		this.disposeCalls++;
		await this.cleanup;
		this.resourceOwned = false;
	}
}

function configFor(createClient: (config: ServerConfig, cwd: string) => LinterClient): ServerConfig {
	return { command: "held-linter", fileTypes: [".ts"], rootMarkers: [], createClient };
}

const dirs: string[] = [];
afterEach(async () => {
	await clearLinterClientCache();
	vi.restoreAllMocks();
	await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function pressure(config: ServerConfig, cwd = "/leases"): Promise<void> {
	await Promise.all(
		Array.from({ length: 128 }, (_, index) =>
			runLinterRequest(`pressure-${index}`, config, cwd, "pressure.ts", client => client.lint("pressure.ts")),
		),
	);
}

describe("linter client leases", () => {
	test("completes all 129 simultaneous requests without evicting their active resources", async () => {
		const finish = Promise.withResolvers<void>();
		const clients: HeldClient[] = [];
		const config = configFor((_config, cwd) => {
			const client = new HeldClient(cwd, finish.promise);
			clients.push(client);
			return client;
		});
		const requests = Array.from({ length: 129 }, (_, index) =>
			runLinterRequest("held", config, `/leases/${index}`, "target.ts", client => client.lint("target.ts")),
		);
		const completed = Promise.allSettled(requests);
		try {
			await Promise.all(clients.map(client => client.started.promise));
			expect(clients).toHaveLength(129);
			expect(clients.every(client => client.disposeCalls === 0 && client.resourceOwned)).toBe(true);
			finish.resolve();
			expect(await completed).toEqual(
				clients.map(client => ({ status: "fulfilled", value: [diagnostic(`${client.label}:target.ts`)] })),
			);
			await Promise.resolve();
			expect(clients[0]?.disposeCalls).toBe(1);
			expect(clients.filter(client => client.resourceOwned)).toHaveLength(128);
			await clearLinterClientCache();
			expect(clients.every(client => client.disposeCalls === 1 && !client.resourceOwned)).toBe(true);
		} finally {
			finish.resolve();
			await completed;
		}
	});

	test("releases an acquisition aborted before request invocation", async () => {
		const controller = new AbortController();
		const client = new HeldClient("aborted");
		const config = configFor(() => {
			controller.abort(new Error("abort between acquisition and invocation"));
			return client;
		});
		let invoked = false;
		await expect(
			runLinterRequest(
				"aborted",
				config,
				"/leases",
				"target.ts",
				async adapter => {
					invoked = true;
					return adapter.lint("target.ts");
				},
				controller.signal,
			),
		).rejects.toThrow(/abort between acquisition/);
		expect(invoked).toBe(false);
		await pressure(configFor(() => new HeldClient("pressure")));
		expect(client.disposeCalls).toBe(1);
		expect(client.resourceOwned).toBe(false);
	});

	test("keeps ownership until the request settles after an outer cancellation returns", async () => {
		const finish = Promise.withResolvers<void>();
		const client = new HeldClient("still-running", finish.promise);
		const controller = new AbortController();
		const request = runLinterRequest(
			"held",
			configFor(() => client),
			"/leases",
			"target.ts",
			adapter => adapter.lint("target.ts"),
			controller.signal,
		);
		const completed = Promise.allSettled([request]);
		const outer = untilAborted(controller.signal, () => request);
		try {
			await client.started.promise;
			controller.abort(new Error("caller stopped waiting"));
			await expect(outer).rejects.toThrow(/caller stopped waiting/);
			await pressure(configFor(() => new HeldClient("pressure")));
			expect(client.disposeCalls).toBe(0);
			expect(client.resourceOwned).toBe(true);
			finish.resolve();
			expect(await request).toEqual([diagnostic("still-running:target.ts")]);
			await clearLinterClientCache();
			expect(client.disposeCalls).toBe(1);
			expect(client.resourceOwned).toBe(false);
		} finally {
			finish.resolve();
			await completed;
		}
	});

	test("releases the replaced busy adapter rather than its replacement under the same key", async () => {
		const finish = Promise.withResolvers<void>();
		const old = new HeldClient("old", finish.promise);
		const replacement = new HeldClient("new");
		const lease = await acquireLinterClient(
			"same",
			configFor(() => old),
			"/leases",
			"target.ts",
		);
		const request = lease.client.lint("target.ts");
		const completed = Promise.allSettled([request]);
		const next = await acquireLinterClient(
			"same",
			configFor(() => replacement),
			"/leases",
			"target.ts",
		);
		try {
			expect(old.disposeCalls).toBe(0);
			expect(await next.client.format("target.ts", "new content")).toBe("new content\n");
			finish.resolve();
			expect(await request).toEqual([diagnostic("old:target.ts")]);
			lease.release();
			lease.release();
			await Promise.resolve();
			await Promise.resolve();
			expect(old.disposeCalls).toBe(1);
			expect(old.resourceOwned).toBe(false);
			expect(replacement.disposeCalls).toBe(0);
			expect(await next.client.lint("next.ts")).toEqual([diagnostic("new:next.ts")]);
		} finally {
			finish.resolve();
			await completed;
			lease.release();
			next.release();
		}
		await clearLinterClientCache();
		expect(old.disposeCalls).toBe(1);
		expect(replacement.disposeCalls).toBe(1);
		expect(replacement.resourceOwned).toBe(false);
	});

	test.each(["idle", "formerly busy"] as const)(
		"scoped clear joins already-started cleanup of a removed %s adapter",
		async state => {
			const cleanup = Promise.withResolvers<void>();
			const old = new HeldClient("old", Promise.resolve(), cleanup.promise);
			const other = new HeldClient("other");
			const lease = await acquireLinterClient(
				"same",
				configFor(() => old),
				"/matching",
				"target.ts",
			);
			expect(await lease.client.lint("target.ts")).toEqual([diagnostic("old:target.ts")]);
			if (state === "idle") lease.release();
			const next = await acquireLinterClient(
				"same",
				configFor(() => new HeldClient("new")),
				"/matching",
				"target.ts",
			);
			const untouched = await acquireLinterClient(
				"other",
				configFor(() => other),
				"/other",
				"target.ts",
			);
			if (state === "formerly busy") lease.release();
			await Promise.resolve();
			expect(old.disposeCalls).toBe(1);
			let joined = false;
			const clear = clearLinterClientCache("/matching").then(() => {
				joined = true;
			});
			try {
				// Drain resolved promises for this turn; only cleanup.resolve() can finish the held disposal.
				await setImmediate();
				expect(joined).toBe(false);
				expect(old.resourceOwned).toBe(true);
				expect(other.disposeCalls).toBe(0);
				expect(await untouched.client.lint("other.ts")).toEqual([diagnostic("other:other.ts")]);
				cleanup.resolve();
				await clear;
				expect(old.resourceOwned).toBe(false);
				lease.release();
				next.release();
				await clearLinterClientCache("/matching");
				expect(old.disposeCalls).toBe(1);
				expect(other.resourceOwned).toBe(true);
			} finally {
				cleanup.resolve();
				await clear;
				lease.release();
				next.release();
				untouched.release();
			}
			await clearLinterClientCache("/other");
			expect(other.disposeCalls).toBe(1);
			expect(other.resourceOwned).toBe(false);
		},
	);

	test("scoped clear waits for matching cleanup after another disposal rejects before surfacing its failure", async () => {
		const cleanup = Promise.withResolvers<void>();
		const failure = Promise.withResolvers<void>();
		const reason = new Error("adapter cleanup failed");
		const failed = new HeldClient("failed", Promise.resolve(), failure.promise);
		const held = new HeldClient("held", Promise.resolve(), cleanup.promise);
		const other = new HeldClient("other");
		const failedLease = await acquireLinterClient(
			"failed",
			configFor(() => failed),
			"/matching",
			"target.ts",
		);
		const heldLease = await acquireLinterClient(
			"held",
			configFor(() => held),
			"/matching",
			"target.ts",
		);
		const otherLease = await acquireLinterClient(
			"other",
			configFor(() => other),
			"/other",
			"target.ts",
		);
		expect(await heldLease.client.lint("target.ts")).toEqual([diagnostic("held:target.ts")]);
		let settled = false;
		const outcome = clearLinterClientCache("/matching").then(
			() => {
				settled = true;
				return { status: "fulfilled" };
			},
			error => {
				settled = true;
				return { status: "rejected", reason: error };
			},
		);
		try {
			await Promise.resolve();
			expect(failed.disposeCalls).toBe(1);
			expect(held.disposeCalls).toBe(1);
			failure.reject(reason);
			// Drain the rejected cleanup's continuations; the other cleanup has no timer.
			await setImmediate();
			expect(settled).toBe(false);
			expect(held.resourceOwned).toBe(true);
			expect(other.disposeCalls).toBe(0);
			expect(await otherLease.client.lint("during.ts")).toEqual([diagnostic("other:during.ts")]);
			cleanup.resolve();
			expect(await outcome).toEqual({ status: "rejected", reason });
			expect(held.resourceOwned).toBe(false);
			failedLease.release();
			heldLease.release();
			await clearLinterClientCache("/matching");
			expect(failed.disposeCalls).toBe(1);
			expect(held.disposeCalls).toBe(1);
			expect(await otherLease.client.lint("after.ts")).toEqual([diagnostic("other:after.ts")]);
		} finally {
			failure.reject(reason);
			cleanup.resolve();
			await outcome;
			failedLease.release();
			heldLease.release();
			otherLease.release();
		}
		await clearLinterClientCache("/other");
		expect(other.disposeCalls).toBe(1);
		expect(other.resourceOwned).toBe(false);
	});

	test("scoped clear immediately disposes a retired busy adapter and later release never disposes twice", async () => {
		const old = new HeldClient("old");
		const lease = await acquireLinterClient(
			"same",
			configFor(() => old),
			"/matching",
			"target.ts",
		);
		expect(await lease.client.lint("target.ts")).toEqual([diagnostic("old:target.ts")]);
		const replacement = new HeldClient("new");
		const next = await acquireLinterClient(
			"same",
			configFor(() => replacement),
			"/matching",
			"target.ts",
		);
		expect(old.disposeCalls).toBe(0);
		await clearLinterClientCache("/matching");
		expect(old.resourceOwned).toBe(false);
		lease.release();
		next.release();
		await clearLinterClientCache("/matching");
		expect(old.disposeCalls).toBe(1);
		expect(replacement.disposeCalls).toBe(1);
		expect(replacement.resourceOwned).toBe(false);
	});

	test("failed acquisition preserves the old adapter and creates no unowned replacement", async () => {
		const clients: HeldClient[] = [];
		const config = configFor(() => {
			const client = new HeldClient("old");
			clients.push(client);
			return client;
		});
		const lease = await acquireLinterClient("same", config, "/leases", "target.ts");
		await expect(
			acquireLinterClient(
				"same",
				configFor(() => {
					throw new Error("factory rejected");
				}),
				"/leases",
				"target.ts",
			),
		).rejects.toThrow(/factory rejected/);
		const next = await acquireLinterClient("same", config, "/leases", "target.ts");
		const old = clients[0]!;
		expect(next.client).toBe(old);
		expect(clients).toHaveLength(1);
		expect(await next.client.lint("target.ts")).toEqual([diagnostic("old:target.ts")]);
		const factory = spyOn(BiomeClient, "create");
		spyOn(biomeProject, "resolveBiomeProject").mockRejectedValue(new Error("project rejected"));
		await expect(
			acquireLinterClient("biome", { ...config, createClient: BiomeClient.create }, "/leases", "bad.ts"),
		).rejects.toThrow(/project rejected/);
		expect(factory).not.toHaveBeenCalled();
		expect(old.disposeCalls).toBe(0);
		lease.release();
		next.release();
		await clearLinterClientCache();
		expect(old.disposeCalls).toBe(1);
		expect(old.resourceOwned).toBe(false);
	});

	test("active Biome scheduler diagnostics survive pressure past 128 reusable adapters", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-linter-lease-"));
		dirs.push(cwd);
		const target = path.join(cwd, "target.ts");
		await Bun.write(path.join(cwd, "biome.json"), "{}\n");
		await Bun.write(target, "export const value = 1;\n");
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		let scanSignal: AbortSignal | undefined;
		const native = spyOn(biomeProcess, "runBiome").mockImplementation(async (_args, _cwd, _command, signal) => {
			scanSignal = signal;
			started.resolve();
			await finish.promise;
			signal?.throwIfAborted();
			return {
				stdout: JSON.stringify({
					diagnostics: [
						{
							message: "native finding",
							severity: "warning",
							category: "lint/lease",
							location: { path: target, start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
						},
					],
				}),
				stderr: "",
				exitCode: 0,
				ok: true,
			};
		});
		const disposal = spyOn(BiomeClient.prototype, "dispose");
		const config: ServerConfig = {
			command: process.execPath,
			fileTypes: [".ts"],
			rootMarkers: ["biome.json"],
			createClient: BiomeClient.create,
		};
		const request = runLinterRequest("biome", config, cwd, target, (client, signal) => client.lint(target, signal));
		const completed = Promise.allSettled([request]);
		try {
			await started.promise;
			await pressure(configFor(() => new HeldClient("pressure")));
			expect(scanSignal?.aborted).toBe(false);
			expect(disposal).not.toHaveBeenCalled();
			finish.resolve();
			expect(await request).toEqual([{ ...diagnostic("native finding"), source: "biome", code: "lint/lease" }]);
			await clearLinterClientCache(cwd);
			expect(disposal).toHaveBeenCalledTimes(1);
			expect(native).toHaveBeenCalledTimes(1);
		} finally {
			finish.resolve();
			await completed;
		}
	});
});
