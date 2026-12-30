import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import { acquireLinterClient, clearLinterClientCache, runLinterRequest } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import * as biomeProcess from "../../src/lsp/clients/biome-process";
import * as biomeProject from "../../src/lsp/clients/biome-project";
import { LspSession } from "../../src/lsp/session";
import type { Diagnostic, LinterClient, ServerConfig } from "../../src/lsp/types";

let temp: TempDir;
let cwd: string;

beforeEach(() => {
	temp = TempDir.createSync("@omp-linter-leases-");
	cwd = temp.path();
});
afterEach(async () => {
	await clearLinterClientCache();
	vi.restoreAllMocks();
	await temp.remove();
});

function diagnostics(file: string): Diagnostic[] {
	return [
		{ message: path.basename(file), range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
	];
}

class HeldClient implements LinterClient {
	disposals = 0;
	disposed = false;
	readonly entered = Promise.withResolvers<void>();
	readonly finish = Promise.withResolvers<void>();
	disposalGate?: Promise<void>;

	async lint(file: string): Promise<Diagnostic[]> {
		this.entered.resolve();
		await this.finish.promise;
		if (this.disposed) throw new Error("adapter disposed during request");
		return diagnostics(file);
	}

	async format(_file: string, content: string): Promise<string> {
		await this.finish.promise;
		if (this.disposed) throw new Error("adapter disposed during request");
		return content.trim();
	}

	async dispose(): Promise<void> {
		this.disposals++;
		this.disposed = true;
		await this.disposalGate;
	}
}

function fixture(onCreate?: (client: HeldClient) => void) {
	const clients: HeldClient[] = [];
	const config: ServerConfig = {
		command: "held-linter",
		fileTypes: [".ts"],
		rootMarkers: [],
		createClient: () => {
			const client = new HeldClient();
			clients.push(client);
			onCreate?.(client);
			return client;
		},
	};
	return { config, clients };
}

async function tick(): Promise<void> {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	await turn.promise;
}

describe("linter client leases", () => {
	test("129 simultaneous requests survive eviction and leave at most 128 reusable adapters", async () => {
		const { config, clients } = fixture();
		const requests = Array.from({ length: 129 }, (_, index) =>
			runLinterRequest(`server-${index}`, config, cwd, `${index}.ts`, client => client.lint(`${index}.ts`)),
		);
		const settled = Promise.allSettled(requests);
		try {
			await Promise.all(clients.map(client => client.entered.promise));
			expect(clients).toHaveLength(129);
			expect(clients.map(client => client.disposals)).toEqual(Array(129).fill(0));
			for (const client of clients) client.finish.resolve();
			expect(await Promise.all(requests)).toEqual(
				Array.from({ length: 129 }, (_, index) => diagnostics(`${index}.ts`)),
			);
			await tick();
			expect(clients[0]!.disposals).toBe(1);
			expect(clients.filter(client => !client.disposed).length).toBeLessThanOrEqual(128);
			await clearLinterClientCache(cwd);
			expect(clients.map(client => client.disposals)).toEqual(Array(129).fill(1));
		} finally {
			for (const client of clients) client.finish.resolve();
			await settled;
		}
	});

	test("abort after acquisition releases the adapter even though the request never runs", async () => {
		const controller = new AbortController();
		const { config, clients } = fixture();
		const request = vi.fn((client: LinterClient) => client.lint("aborted.ts"));
		const pending = runLinterRequest("aborted", config, cwd, "aborted.ts", request, controller.signal);
		controller.abort(new Error("stopped after acquire"));
		await expect(pending).rejects.toThrow("stopped after acquire");
		expect(request).not.toHaveBeenCalled();
		const other = fixture(client => client.finish.resolve());
		for (let index = 0; index < 128; index++) {
			expect(
				await runLinterRequest(`other-${index}`, other.config, cwd, "next.ts", client => client.lint("next.ts")),
			).toEqual(diagnostics("next.ts"));
		}
		await tick();
		expect(clients[0]!.disposals).toBe(1);
		await clearLinterClientCache(cwd);
		expect([...clients, ...other.clients].every(client => client.disposals === 1)).toBe(true);
	});

	test("replacement preserves a busy adapter and its lease never releases the replacement", async () => {
		const old = fixture();
		const replacement = fixture();
		const first = await acquireLinterClient("same", old.config, cwd, "old.ts");
		const oldRequest = first.client.lint("old.ts");
		const second = await acquireLinterClient("same", replacement.config, cwd, "new.ts");
		const newRequest = second.client.lint("new.ts");
		const settled = Promise.allSettled([oldRequest, newRequest]);
		try {
			await tick();
			expect(old.clients[0]!.disposals).toBe(0);
			old.clients[0]!.finish.resolve();
			expect(await oldRequest).toEqual(diagnostics("old.ts"));
			first.release();
			first.release();
			await tick();
			expect(old.clients[0]!.disposals).toBe(1);
			expect(replacement.clients[0]!.disposals).toBe(0);
			replacement.clients[0]!.finish.resolve();
			expect(await newRequest).toEqual(diagnostics("new.ts"));
			second.release();
			await clearLinterClientCache(cwd);
			expect(old.clients[0]!.disposals).toBe(1);
			expect(replacement.clients[0]!.disposals).toBe(1);
		} finally {
			old.clients[0]!.finish.resolve();
			replacement.clients[0]!.finish.resolve();
			first.release();
			second.release();
			await settled;
		}
	});

	test("scoped clear immediately disposes retired busy adapters without touching another cwd", async () => {
		const held = fixture();
		const other = fixture();
		const requests = Array.from({ length: 129 }, (_, index) =>
			runLinterRequest(`held-${index}`, held.config, cwd, `${index}.ts`, client => client.lint(`${index}.ts`)),
		);
		const settled = Promise.allSettled(requests);
		const otherCwd = path.join(cwd, "other");
		const live = runLinterRequest("other", other.config, otherCwd, "other.ts", client => client.lint("other.ts"));
		try {
			await Promise.all([...held.clients, ...other.clients].map(client => client.entered.promise));
			await clearLinterClientCache(cwd);
			expect(held.clients.map(client => client.disposals)).toEqual(Array(129).fill(1));
			expect(other.clients[0]!.disposals).toBe(0);
			for (const client of held.clients) client.finish.resolve();
			for (const result of await settled) {
				expect(result.status).toBe("rejected");
				if (result.status === "rejected") expect(String(result.reason)).toContain("disposed during request");
			}
			await tick();
			expect(held.clients.every(client => client.disposals === 1)).toBe(true);
			other.clients[0]!.finish.resolve();
			expect(await live).toEqual(diagnostics("other.ts"));
			await clearLinterClientCache(otherCwd);
			expect(other.clients[0]!.disposals).toBe(1);
		} finally {
			for (const client of [...held.clients, ...other.clients]) client.finish.resolve();
			await Promise.allSettled([...requests, live]);
		}
	});

	test.each(["idle", "busy"] as const)("scoped clear joins a removed %s adapter's started disposal", async state => {
		const gate = Promise.withResolvers<void>();
		const old = fixture(client => {
			client.disposalGate = gate.promise;
		});
		const next = fixture(client => client.finish.resolve());
		const other = fixture(client => client.finish.resolve());
		const first = await acquireLinterClient("replace", old.config, cwd, "first.ts");
		const pending = first.client.lint("first.ts");
		let clear: Promise<void> | undefined;
		try {
			if (state === "idle") {
				old.clients[0]!.finish.resolve();
				expect(await pending).toEqual(diagnostics("first.ts"));
				first.release();
			}
			expect(
				await runLinterRequest("replace", next.config, cwd, "next.ts", client => client.lint("next.ts")),
			).toEqual(diagnostics("next.ts"));
			if (state === "busy") {
				expect(old.clients[0]!.disposals).toBe(0);
				old.clients[0]!.finish.resolve();
				expect(await pending).toEqual(diagnostics("first.ts"));
				first.release();
			}
			await tick();
			expect(old.clients[0]!.disposals).toBe(1);
			const otherCwd = path.join(cwd, "unrelated");
			expect(
				await runLinterRequest("other", other.config, otherCwd, "other.ts", client => client.lint("other.ts")),
			).toEqual(diagnostics("other.ts"));
			let cleared = false;
			clear = clearLinterClientCache(cwd).then(() => {
				cleared = true;
			});
			await tick();
			expect(cleared).toBe(false);
			expect(other.clients[0]!.disposals).toBe(0);
			gate.resolve();
			await clear;
			expect(cleared).toBe(true);
			first.release();
			await clearLinterClientCache(cwd);
			expect(old.clients[0]!.disposals).toBe(1);
			expect(next.clients[0]!.disposals).toBe(1);
			expect(other.clients[0]!.disposals).toBe(0);
		} finally {
			old.clients[0]!.finish.resolve();
			gate.resolve();
			first.release();
			await Promise.allSettled([pending, ...(clear ? [clear] : [])]);
		}
	});

	test("acquisition failures leave the previous adapter usable and no orphaned entry", async () => {
		const original = fixture(client => client.finish.resolve());
		const lease = await acquireLinterClient("factory", original.config, cwd, "a.ts");
		await expect(
			acquireLinterClient(
				"factory",
				{
					...original.config,
					createClient: () => {
						throw new Error("factory failed");
					},
				},
				cwd,
				"a.ts",
			),
		).rejects.toThrow("factory failed");
		const again = await acquireLinterClient("factory", original.config, cwd, "a.ts");
		try {
			expect(await again.client.lint("a.ts")).toEqual(diagnostics("a.ts"));
			expect(original.clients).toHaveLength(1);
			expect(original.clients[0]!.disposals).toBe(0);
			vi.spyOn(biomeProject, "resolveBiomeProject").mockRejectedValue(new Error("project failed"));
			await expect(
				acquireLinterClient("biome", { ...original.config, createClient: BiomeClient.create }, cwd, "a.ts"),
			).rejects.toThrow("project failed");
			expect(await lease.client.format("a.ts", "  formatted  ")).toBe("formatted");
		} finally {
			lease.release();
			again.release();
		}
		const pressure = fixture(client => client.finish.resolve());
		for (let index = 0; index < 128; index++) {
			expect(
				await runLinterRequest(`failure-pressure-${index}`, pressure.config, cwd, "pressure.ts", client =>
					client.lint("pressure.ts"),
				),
			).toEqual(diagnostics("pressure.ts"));
		}
		await tick();
		expect(original.clients[0]!.disposals).toBe(1);
		await clearLinterClientCache(cwd);
		expect(original.clients[0]!.disposals).toBe(1);
		const fresh = await acquireLinterClient("factory", original.config, cwd, "a.ts");
		try {
			expect(original.clients).toHaveLength(2);
			expect(await fresh.client.lint("fresh.ts")).toEqual(diagnostics("fresh.ts"));
		} finally {
			fresh.release();
		}
	});

	test("clear joins every matching disposal before surfacing a rejection", async () => {
		const failedGate = Promise.withResolvers<void>();
		const heldGate = Promise.withResolvers<void>();
		const failed = fixture(client => {
			client.finish.resolve();
			client.disposalGate = failedGate.promise;
		});
		const held = fixture(client => {
			client.finish.resolve();
			client.disposalGate = heldGate.promise;
		});
		const replacement = fixture(client => client.finish.resolve());
		const other = fixture(client => client.finish.resolve());
		const first = await acquireLinterClient("rejecting", failed.config, cwd, "failed.ts");
		expect(await first.client.lint("failed.ts")).toEqual(diagnostics("failed.ts"));
		first.release();
		expect(
			await runLinterRequest("rejecting", replacement.config, cwd, "replacement.ts", client =>
				client.lint("replacement.ts"),
			),
		).toEqual(diagnostics("replacement.ts"));
		const busy = await acquireLinterClient("held", held.config, cwd, "held.ts");
		expect(await busy.client.lint("held.ts")).toEqual(diagnostics("held.ts"));
		const otherCwd = path.join(cwd, "unrelated");
		const unaffected = await acquireLinterClient("other", other.config, otherCwd, "other.ts");
		const failure = new Error("matching cleanup failed");
		let settled = false;
		const clearing = clearLinterClientCache(cwd).then(
			() => {
				settled = true;
				return undefined;
			},
			error => {
				settled = true;
				return error;
			},
		);
		try {
			failedGate.reject(failure);
			await tick();
			expect(failed.clients[0]!.disposals).toBe(1);
			expect(held.clients[0]!.disposals).toBe(1);
			expect(settled).toBe(false);
			expect(await unaffected.client.lint("other.ts")).toEqual(diagnostics("other.ts"));
			expect(other.clients[0]!.disposals).toBe(0);
			heldGate.resolve();
			expect(await clearing).toBe(failure);
			busy.release();
			await clearLinterClientCache(cwd);
			expect(failed.clients[0]!.disposals).toBe(1);
			expect(held.clients[0]!.disposals).toBe(1);
			expect(replacement.clients[0]!.disposals).toBe(1);
			expect(other.clients[0]!.disposals).toBe(0);
		} finally {
			failedGate.resolve();
			heldGate.resolve();
			first.release();
			busy.release();
			unaffected.release();
			await clearing;
			await clearLinterClientCache(otherCwd);
		}
		expect(other.clients[0]!.disposals).toBe(1);
	});

	test("clear surfaces a disposal failure while detached cleanup remains handled", async () => {
		const old = fixture(client => client.finish.resolve());
		const lease = await acquireLinterClient("failure", old.config, cwd, "a.ts");
		expect(await lease.client.lint("a.ts")).toEqual(diagnostics("a.ts"));
		const gate = Promise.withResolvers<void>();
		old.clients[0]!.disposalGate = gate.promise;
		lease.release();
		const next = fixture(client => client.finish.resolve());
		expect(await runLinterRequest("failure", next.config, cwd, "b.ts", client => client.lint("b.ts"))).toEqual(
			diagnostics("b.ts"),
		);
		const clearing = clearLinterClientCache(cwd);
		gate.reject(new Error("cleanup failed"));
		await expect(clearing).rejects.toThrow("cleanup failed");
		lease.release();
		expect(old.clients[0]!.disposals).toBe(1);
		await clearLinterClientCache(cwd);
	});

	test("a real Biome scheduler scan survives cache pressure until native work settles", async () => {
		const target = path.join(cwd, "active.ts");
		await Bun.write(path.join(cwd, "biome.json"), "{}\n");
		await Bun.write(target, "export const value = 1;\n");
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const run = vi.spyOn(biomeProcess, "runBiome").mockImplementation(async () => {
			entered.resolve();
			await finish.promise;
			return {
				stdout: JSON.stringify({
					diagnostics: [
						{
							message: "active finding",
							severity: "warning",
							location: { path: target, start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
						},
					],
				}),
				stderr: "",
				exitCode: 1,
				ok: false,
			};
		});
		const disposed = vi.spyOn(BiomeClient.prototype, "dispose");
		const config: ServerConfig = {
			command: process.execPath,
			fileTypes: [".ts"],
			rootMarkers: ["biome.json"],
			createClient: BiomeClient.create,
		};
		const pending = runLinterRequest("biome", config, cwd, target, (client, signal) => client.lint(target, signal));
		const settled = Promise.allSettled([pending]);
		try {
			await entered.promise;
			const pressure = fixture(client => client.finish.resolve());
			for (let index = 0; index < 128; index++) {
				expect(
					await runLinterRequest(`pressure-${index}`, pressure.config, cwd, "pressure.ts", client =>
						client.lint("pressure.ts"),
					),
				).toEqual(diagnostics("pressure.ts"));
			}
			expect(disposed).not.toHaveBeenCalled();
			finish.resolve();
			expect((await pending).map(entry => entry.message)).toEqual(["active finding"]);
			await clearLinterClientCache(cwd);
			expect(disposed).toHaveBeenCalledTimes(1);
			expect(run).toHaveBeenCalledTimes(1);
			expect(pressure.clients.every(client => client.disposals === 1)).toBe(true);
		} finally {
			finish.resolve();
			await settled;
		}
	});

	test("an early cancellation wrapper cannot release an adapter before its request settles", async () => {
		const controller = new AbortController();
		const owner = new LspSession();
		const actualRun = owner.run.bind(owner);
		vi.spyOn(owner, "run").mockImplementation((signal, request) => untilAborted(signal, actualRun(signal, request)));
		const held = new HeldClient();
		vi.spyOn(biomeProject, "resolveBiomeProject").mockImplementation(async config => ({ config, cwd }));
		vi.spyOn(BiomeClient, "create").mockReturnValue(held as unknown as BiomeClient);
		const config: ServerConfig = {
			command: "wrapper",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: BiomeClient.create,
		};
		let completed: Diagnostic[] | undefined;
		const pending = runLinterRequest(
			"biome",
			config,
			cwd,
			"held.ts",
			async client => {
				completed = await client.lint("held.ts");
				return completed;
			},
			controller.signal,
			owner,
		);
		try {
			await held.entered.promise;
			controller.abort(new Error("caller left"));
			await expect(pending).rejects.toThrow("caller left");
			const pressure = fixture(client => client.finish.resolve());
			for (let index = 0; index < 128; index++) {
				expect(
					await runLinterRequest(`pressure-${index}`, pressure.config, cwd, "other.ts", client =>
						client.lint("other.ts"),
					),
				).toEqual(diagnostics("other.ts"));
			}
			expect(held.disposals).toBe(0);
			held.finish.resolve();
			await owner.dispose();
			expect(completed).toEqual(diagnostics("held.ts"));
			await clearLinterClientCache(cwd);
			expect(held.disposals).toBe(1);
		} finally {
			held.finish.resolve();
			await owner.dispose();
		}
	});
});
