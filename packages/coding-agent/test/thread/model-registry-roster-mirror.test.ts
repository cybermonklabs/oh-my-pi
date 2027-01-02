import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { invalidateCommandConfig } from "../../src/config/resolve-config-value";
import { authService } from "../../src/thread/services/auth";
import type { MirrorProbe, RosterAnswers } from "../fixtures/model-registry-mirror-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const WORKER_URL = new URL("../fixtures/model-registry-mirror-worker.ts", import.meta.url);

/** The address a fake `fetch` was asked for. */
const urlOf = (input: unknown) => (input instanceof Request ? input.url : String(input));

/** Lets `count` turns of the event loop run. */
async function turns(count: number): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Lets turns run until `check` holds, for at most ten seconds of the real clock. Returns whether it held. */
async function until(check: () => boolean): Promise<boolean> {
	const deadline = Date.now() + 10_000;
	while (!check()) {
		if (Date.now() > deadline) return false;
		await turns(1);
	}
	return true;
}

/** Waits for the registry's auth re-resolution; a registry without that barrier gets event-loop turns instead. */
async function authSettled(registry: ModelRegistry): Promise<void> {
	if ("authSettled" in registry && typeof registry.authSettled === "function") await registry.authSettled();
	else await turns(20);
}

/** Main batches changes per microtask; let that flush post them ahead of the next probe call. */
async function flushToMirrors(): Promise<void> {
	await Promise.resolve();
}

/** What `registry` offers of `provider`, as the fixture's `rosterAnswers` reads it on a mirror. */
function rosterAnswers(registry: ModelRegistry, provider: string, ids: readonly string[]): RosterAnswers {
	const ofProvider = (models: readonly { provider: string; id: string }[]) =>
		models.filter(model => model.provider === provider).map(model => model.id);
	return {
		available: ofProvider(registry.getAvailable()),
		direct: ofProvider(registry.getAvailableForProviders(new Set([provider]))),
		found: ids.map(id => registry.find(provider, id)?.id),
	};
}

/** A row of `provider` at OpenCode Go's address. */
function openCodeRow(id: string, provider = "opencode-go") {
	return buildModel({
		id,
		name: `Model ${id}`,
		provider,
		baseUrl: "https://opencode.ai/zen/go/v1",
		api: "openai-responses",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
		maxTokens: 4_096,
	});
}

/** The name of the stored list that holds a row `id`, whatever name it has; undefined when none does. */
function storedLocator(cacheDbPath: string, id: string): string | undefined {
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const rows = db
			.query<{ provider_id: string; models: string }, []>("SELECT provider_id, models FROM model_cache")
			.all();
		return rows.find(row => row.models.includes(JSON.stringify(id)))?.provider_id;
	} finally {
		db.close();
	}
}

describe("worker model registry mirror of published rosters", () => {
	let dir = "";
	let authStorage: AuthStorage;
	let modelsPath = "";
	let cacheDbPath = "";
	let worker: ServiceWorker<MirrorProbe>;
	let probe: MirrorProbe;
	const cleanup: Array<() => unknown> = [];

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-registry-roster-mirror-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		authStorage = createInMemoryAuthStorage();
		modelsPath = path.join(dir, "models.yml");
		cacheDbPath = path.join(dir, "models.db");
		fs.writeFileSync(modelsPath, "providers: {}\n");
		worker = await startServiceWorker<MirrorProbe>(WORKER_URL, [authService]);
		probe = worker.probe;
	});

	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
		await worker.stop();
		authStorage.close();
		removeSyncWithRetries(dir);
	});

	/** A main-thread registry on the row's stores, disposed when the row ends. */
	function make(fetch?: FetchImpl): ModelRegistry {
		const registry = new ModelRegistry(authStorage, modelsPath, { cacheDbPath, fetch });
		cleanup.push(() => registry.dispose());
		return registry;
	}

	/** A worker started now, with its own mirror of each registry it is asked about; stopped when the row ends. */
	async function lateWorker(): Promise<MirrorProbe> {
		const late = await startServiceWorker<MirrorProbe>(WORKER_URL, [authService]);
		cleanup.push(() => late.stop());
		return late.probe;
	}

	/**
	 * A `!command` key that reads a new FIFO, so each run waits until `release` writes the key it prints. Each run
	 * notes in a log when it has read. At cleanup a writer no run took is stopped, and a run still waiting reads end
	 * of file.
	 */
	function heldKey(name: string) {
		const fifo = path.join(dir, `${name}.fifo`);
		const log = path.join(dir, `${name}.log`);
		if (Bun.spawnSync(["mkfifo", fifo]).exitCode !== 0) throw new Error("mkfifo failed");
		fs.writeFileSync(log, "");
		const writers: Bun.Subprocess[] = [];
		cleanup.push(async () => {
			for (const writer of writers) writer.kill();
			await Promise.all(writers.map(writer => writer.exited));
			fs.closeSync(fs.openSync(fifo, "r+"));
		});
		const script = [
			`const fs = require("node:fs");`,
			`const key = fs.readFileSync(${JSON.stringify(fifo)}, "utf8");`,
			`fs.appendFileSync(${JSON.stringify(log)}, "read\\n");`,
			`process.stdout.write(key);`,
		].join(" ");
		return {
			command: `!"${process.execPath}" -e '${script}'`,
			/** Writes `key` for the next run; the writer waits for a run to open the FIFO. */
			release(key: string) {
				writers.push(Bun.spawn(["sh", "-c", 'printf "%s" "$0" > "$1"', key, fifo], { stdout: "ignore" }));
			},
		};
	}

	/** Stores OpenCode Go's list of each key, one row `<key>-listed` each, under the name that key gives. */
	function storeKeyLists(keys: readonly string[]): string[] {
		const ids = keys.map(key => `${key}-listed`);
		for (const [index, apiKey] of keys.entries()) {
			writeModelCache(
				resolveModelCacheProviderId("opencode-go", { apiKey }),
				Date.now(),
				[openCodeRow(ids[index])],
				true,
				"",
				cacheDbPath,
			);
		}
		return ids;
	}

	// A worker mirrors a main registry from the first call that names it: until then it gets no batch of it. Main
	// hydrates OpenCode Go's first key, then the key changes, all before the worker's first call. The worker then
	// answers what main and a registry built with the second key answer, before and after main's hydration, and
	// never the first key's models. If this regresses, a worker's first read after a key change offers the models of
	// a key main no longer holds.
	it("a worker that subscribes after a key change answers for the new key", async () => {
		const provider = "opencode-go";
		const keys = ["subscribe-key-one", "subscribe-key-two"];
		const ids = storeKeyLists(keys);
		authStorage.keys.setRuntime(provider, keys[0]);
		const owner = make();
		await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
		// Control: main offers the first key's list.
		expect(rosterAnswers(owner, provider, ids).found).toEqual([ids[0], undefined]);
		authStorage.keys.setRuntime(provider, keys[1]);
		await authSettled(owner);
		await flushToMirrors();
		// Oracle: a registry built with the second key, before and after its hydration.
		const fresh = make();
		const unread = rosterAnswers(fresh, provider, ids);
		await fresh.hydrateCredentialScopedModelCaches(new Set([provider]));
		const read = rosterAnswers(fresh, provider, ids);
		expect({ unread: unread.found, read: read.found }).toEqual({
			unread: [undefined, undefined],
			read: [undefined, ids[1]],
		});
		expect({
			main: rosterAnswers(owner, provider, ids),
			worker: await probe.rosterAnswers(owner, provider, ids),
		}).toEqual({ main: unread, worker: unread });
		await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
		await flushToMirrors();
		expect({
			main: rosterAnswers(owner, provider, ids),
			worker: await probe.rosterAnswers(owner, provider, ids),
		}).toEqual({ main: read, worker: read });
	}, 120_000);

	// A worker read can reach the worker before the batch that withdraws the old key's list. Main hydrates OpenCode
	// Go's first key and the worker offers it (control); the key then changes and the worker is asked at once, before
	// main's batch is sent. That early answer may still be the first key's or already the unread one, never the
	// second key's list, which nobody has read. Once the batch arrives the worker answers as main and a registry
	// built with the second key do. If this regresses, a worker offers a list under a key no pass has read for.
	it("a worker read before the withdrawal batch never answers for a list nobody read", async () => {
		const provider = "opencode-go";
		const keys = ["early-read-key-one", "early-read-key-two"];
		const ids = storeKeyLists(keys);
		authStorage.keys.setRuntime(provider, keys[0]);
		const owner = make();
		await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
		const old = rosterAnswers(owner, provider, ids);
		expect(old.found).toEqual([ids[0], undefined]);
		expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(old);
		authStorage.keys.setRuntime(provider, keys[1]);
		// Sent now, ahead of main's batch for the change.
		const early = probe.rosterAnswers(owner, provider, ids);
		await authSettled(owner);
		await flushToMirrors();
		const earlyAnswer = await early;
		// Oracle: a registry built with the second key, before and after its hydration.
		const fresh = make();
		const unread = rosterAnswers(fresh, provider, ids);
		await fresh.hydrateCredentialScopedModelCaches(new Set([provider]));
		const read = rosterAnswers(fresh, provider, ids);
		expect({ unread: unread.found, read: read.found }).toEqual({
			unread: [undefined, undefined],
			read: [undefined, ids[1]],
		});
		expect(earlyAnswer.found[1]).toBeUndefined();
		expect([old, unread]).toContainEqual(earlyAnswer);
		expect({
			main: rosterAnswers(owner, provider, ids),
			worker: await probe.rosterAnswers(owner, provider, ids),
		}).toEqual({ main: unread, worker: unread });
		await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
		await flushToMirrors();
		expect({
			main: rosterAnswers(owner, provider, ids),
			worker: await probe.rosterAnswers(owner, provider, ids),
		}).toEqual({ main: read, worker: read });
	}, 120_000);

	// A private endpoint's stored list is named from its address and key, which stay on main. An earlier session's
	// pass stored anthropic's list at a private gateway; main reads it before any pass of its own. The stored list is
	// then replaced by one with another model (a poisoned copy). An existing worker and a worker started later must
	// answer as main did: they take main's slice and never read the private list themselves. Control: a registry
	// built on main after the change reads the poisoned copy, so a worker that read it would show it. If this
	// regresses, a worker reads a list named from another thread's private address, or shows rows main never read.
	it("workers take main's read of a warm private list and open no private list themselves", async () => {
		const provider = "anthropic";
		const listed = "claude-sonnet-4-5";
		const gatewayOnly = "claude-private-warm-only";
		const poison = "claude-private-warm-poison";
		const ids = [listed, gatewayOnly, poison];
		const gateway = "https://private-warm.example.invalid/v1";
		const source = "ext://model-registry-roster-mirror-private-warm";
		let requests = 0;
		const fetch: FetchImpl = async input => {
			if (!urlOf(input).startsWith(`${gateway}/models`)) return new Response("", { status: 404 });
			requests++;
			return Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false });
		};
		const register = (registry: ModelRegistry) =>
			registry.registerProvider(
				provider,
				{ api: "anthropic-messages", baseUrl: gateway, apiKey: "private-warm-key" },
				source,
			);
		// An earlier session's pass stores the gateway's list.
		const earlier = make(fetch);
		register(earlier);
		await earlier.refreshProvider(provider, "online");
		expect(requests).toBe(1);
		const owner = make(fetch);
		register(owner);
		const mainAnswers = rosterAnswers(owner, provider, ids);
		expect(mainAnswers.found).toEqual([listed, gatewayOnly, undefined]);
		const locator = storedLocator(cacheDbPath, gatewayOnly);
		expect(locator).toBeDefined();
		writeModelCache(
			locator ?? "",
			Date.now(),
			[{ ...getBundledModel(provider, listed), id: poison, name: "Poisoned row", baseUrl: gateway }],
			true,
			"",
			cacheDbPath,
		);
		const control = make(fetch);
		register(control);
		expect(rosterAnswers(control, provider, ids).found.slice(1)).toEqual([undefined, poison]);
		await flushToMirrors();
		const late = await lateWorker();
		expect({
			main: rosterAnswers(owner, provider, ids),
			worker: await probe.rosterAnswers(owner, provider, ids),
			late: await late.rosterAnswers(owner, provider, ids),
			requests,
		}).toEqual({ main: mainAnswers, worker: mainAnswers, late: mainAnswers, requests: 1 });
	}, 120_000);

	// A worker cannot name a private list, but it takes the slice main landed from one. Main's pass lists anthropic at
	// a private gateway on port 8443; an existing worker and a worker started after the pass offer what main offers,
	// the gateway's own model included. If this regresses, workers offer none of a private gateway's models.
	it("workers adopt main's landed slice of a private gateway", async () => {
		const provider = "anthropic";
		const listed = "claude-sonnet-4-5";
		const gatewayOnly = "claude-private-accept-only";
		const ids = [listed, gatewayOnly];
		const gateway = "https://private-accept.example.invalid:8443/v1";
		const owner = make(async input =>
			urlOf(input).startsWith(`${gateway}/models`)
				? Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false })
				: new Response("", { status: 404 }),
		);
		owner.registerProvider(
			provider,
			{ api: "anthropic-messages", baseUrl: gateway, apiKey: "private-accept-key" },
			"ext://model-registry-roster-mirror-private-accept",
		);
		expect((await probe.rosterAnswers(owner, provider, ids)).found).toEqual([listed, undefined]);
		await owner.refreshProvider(provider, "online");
		await flushToMirrors();
		const mainAnswers = rosterAnswers(owner, provider, ids);
		expect(mainAnswers.found).toEqual(ids);
		const late = await lateWorker();
		expect({
			worker: await probe.rosterAnswers(owner, provider, ids),
			late: await late.rosterAnswers(owner, provider, ids),
		}).toEqual({ worker: mainAnswers, late: mainAnswers });
	}, 120_000);

	// A configured entry's list is named by its key. With a `!command` key whose run has not printed yet, main and a
	// worker offer none of the entry's models: the list is not known yet. Main then prepares the entry by itself, with
	// no refresh asked: once the command prints, main, the worker and a worker started later offer the list an
	// earlier session's pass stored, with no request. If this regresses, a session started while a key command runs
	// offers a list named by no key, or never offers the stored list until a refresh asks the network.
	it("main prepares a configured entry whose command key was pending, and workers follow it", async () => {
		// A provider with a full-key helper: a keyed configured entry of a provider without one keeps no stored list
		// (decision D1(b)), so no key could name one.
		const provider = "bifrost";
		const address = "https://worker-configured-command.example.invalid/v1";
		const value = "worker-configured-command-key";
		const current = "worker-configured-command-current";
		const ids = [current];
		let requests = 0;
		const fetch: FetchImpl = async input => {
			if (!urlOf(input).startsWith(`${address}/models`)) return new Response("", { status: 404 });
			requests++;
			return Response.json({ data: [{ id: current }], has_more: false });
		};
		const held = heldKey("worker-configured");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						baseUrl: address,
						api: "openai-completions",
						apiKey: held.command,
						discovery: { type: "openai-models-list" },
					},
				},
			}),
		);
		// An earlier session lists the entry once and stores its list.
		const earlier = make(fetch);
		const pass = earlier.refreshDiscoverableProviders([provider], "online");
		held.release(value);
		await pass;
		expect({ requests, found: earlier.find(provider, current)?.id }).toEqual({ requests: 1, found: current });
		invalidateCommandConfig(held.command);
		const owner = make(fetch);
		const none: RosterAnswers = { available: [], direct: [], found: [undefined] };
		const during = {
			main: rosterAnswers(owner, provider, ids),
			worker: await probe.rosterAnswers(owner, provider, ids),
		};
		held.release(value);
		await until(() => owner.find(provider, current) !== undefined);
		await flushToMirrors();
		const mainAnswers = rosterAnswers(owner, provider, ids);
		const late = await lateWorker();
		expect({
			during,
			main: mainAnswers.found,
			worker: await probe.rosterAnswers(owner, provider, ids),
			late: await late.rosterAnswers(owner, provider, ids),
			requests,
		}).toEqual({
			during: { main: none, worker: none },
			main: [current],
			worker: mainAnswers,
			late: mainAnswers,
			requests: 1,
		});
	}, 120_000);

	// A built-in provider's list can be named by a key only a `!command` prints. OpenCode Go's key is such a command,
	// and the list that key names is stored. Until the command prints, main and a worker offer none of it. Main then
	// prepares the provider by itself, with no hydration asked: once the command prints, main, the worker and a worker
	// started later offer the stored list, with no request. If this regresses, a session whose key comes from a
	// command never offers the provider's stored models until a refresh or hydration runs.
	it("main prepares a built-in provider whose command key was pending, and workers follow it", async () => {
		const provider = "opencode-go";
		const value = "worker-standard-command-key";
		const current = "worker-standard-command-current";
		const ids = [current];
		let requests = 0;
		const fetch: FetchImpl = async () => {
			requests++;
			return new Response("", { status: 404 });
		};
		const held = heldKey("worker-standard");
		fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [provider]: { apiKey: held.command } } }));
		writeModelCache(
			resolveModelCacheProviderId(provider, { apiKey: value }),
			Date.now(),
			[openCodeRow(current)],
			true,
			"",
			cacheDbPath,
		);
		const owner = make(fetch);
		// While the key is pending the bundled catalog stands and the stored row is not offered.
		const duringMain = rosterAnswers(owner, provider, ids);
		const duringWorker = await probe.rosterAnswers(owner, provider, ids);
		held.release(value);
		await until(() => owner.find(provider, current) !== undefined);
		await flushToMirrors();
		const mainAnswers = rosterAnswers(owner, provider, ids);
		const late = await lateWorker();
		expect({
			during: duringMain.found,
			duringWorker,
			main: mainAnswers.found,
			worker: await probe.rosterAnswers(owner, provider, ids),
			late: await late.rosterAnswers(owner, provider, ids),
			requests,
		}).toEqual({
			during: [undefined],
			duringWorker: duringMain,
			main: [current],
			worker: mainAnswers,
			late: mainAnswers,
			requests: 0,
		});
	}, 120_000);
});
