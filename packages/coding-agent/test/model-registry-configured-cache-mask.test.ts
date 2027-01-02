import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import * as modelCache from "@oh-my-pi/pi-catalog/model-cache";
import * as modelManager from "@oh-my-pi/pi-catalog/model-manager";
import { ModelRegistry, type ModelRegistryMirrorBatch } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { testModel } from "./helpers/t-model-3";

/** The request a fake fetch receives, from either argument form. */
function toRequest(input: Parameters<FetchImpl>[0], init: Parameters<FetchImpl>[1]): Request {
	return input instanceof Request ? new Request(input, init) : new Request(String(input), init);
}

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

const notFound: FetchImpl = async () => new Response("", { status: 404 });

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

/**
 * Waits until the registry has checked the key of its latest auth event again. A registry that offers no such wait
 * gets a few turns instead, so the row still reaches what it checks.
 */
async function settled(registry: ModelRegistry): Promise<void> {
	await (registry.authSettled?.() ?? turns(20));
}

/** A `!command` key that runs `script` with this process's runtime and prints what the script writes. */
const scriptKey = (script: string) => `!"${process.execPath}" -e '${script}'`;

/** A fake fetch that lists, at `address`, one row named by the key each request sends, and counts the requests. */
function keyedListing(address: string, counter: { requests: number }): FetchImpl {
	return async (input, init) => {
		const request = toRequest(input, init);
		if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
		counter.requests++;
		const key = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "keyless";
		return Response.json({ data: [{ id: `${key}-listed` }], has_more: false });
	};
}

/** Writes one configured `openai-models-list` entry for `provider` as the whole models file. */
function writeEntry(modelsPath: string, provider: string, entry: Record<string, unknown>): void {
	const config = { api: "openai-completions", discovery: { type: "openai-models-list" }, ...entry };
	fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [provider]: config } }));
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

/** The rosters a batch's discovery layer carries, or `previous` when the batch leaves them as they were. */
function rostersOf(batch: ModelRegistryMirrorBatch, previous: unknown): unknown {
	const layer = batch.discovery as { rosters?: unknown } | undefined;
	return layer?.rosters ?? previous;
}

/**
 * How the owner binds each source of `provider` in published `rosters`: a roster id, `pending` or `absent`. A layer
 * from before typed plans publishes no source records, so a row run against an older registry reads undefined.
 */
function publishedIds(rosters: unknown, provider: string): string[] | undefined {
	if (!Array.isArray(rosters)) return undefined;
	const entry: unknown = rosters.find(item => Array.isArray(item) && item[0] === provider);
	const plan = Array.isArray(entry) ? entry[1] : undefined;
	if (!Array.isArray(plan)) return undefined;
	return plan.map((source: { id?: unknown }) => (typeof source.id === "string" ? source.id : "?"));
}

/** The ids `registry` offers for `provider`, sorted. */
function offered(registry: ModelRegistry, provider: string): string[] {
	return registry
		.getAll()
		.filter(model => model.provider === provider)
		.map(model => model.id)
		.sort();
}

describe("ModelRegistry configured stored rosters", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** One auth store, models file and model cache, and the registries a row builds on them. */
	async function fixture(name: string, fetch: FetchImpl = notFound) {
		const tempDir = TempDir.createSync(`@model-registry-configured-cache-mask-${name}-`);
		cleanup.push(() => tempDir.remove().catch(() => {}));
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		cleanup.push(() => authStorage.close());
		const modelsPath = path.join(tempDir.path(), "models.json");
		const cacheDbPath = path.join(tempDir.path(), "models.db");
		const registries: ModelRegistry[] = [];
		cleanup.push(() => {
			for (const registry of registries) registry.dispose();
		});
		const make = (owner?: ModelRegistry) => {
			const registry = new ModelRegistry(authStorage, modelsPath, {
				settings: Settings.isolated(),
				cacheDbPath,
				owner,
				fetch,
			});
			registries.push(registry);
			return registry;
		};
		/** A mirror of `owner` that applies every batch the owner sends, then calls `onBatch` with it. */
		const mirrorOf = (
			owner: ModelRegistry,
			onBatch?: (mirror: ModelRegistry, batch: ModelRegistryMirrorBatch) => void,
		) => {
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => {
				mirror.applyMirrorBatch(batch);
				onBatch?.(mirror, batch);
			});
			cleanup.push(subscription.unsubscribe);
			mirror.applyMirrorBatch(subscription.snapshot);
			onBatch?.(mirror, subscription.snapshot);
			return mirror;
		};
		/** How `registry` publishes `provider`'s sources to a mirror that subscribes now. */
		const slotsOf = (registry: ModelRegistry, provider: string) => {
			const subscription = registry.subscribeMirror(() => {});
			try {
				return publishedIds(rostersOf(subscription.snapshot, undefined), provider);
			} finally {
				subscription.unsubscribe();
			}
		};
		return { authStorage, modelsPath, cacheDbPath, dir: tempDir.path(), make, mirrorOf, slotsOf };
	}

	/**
	 * A `!command` key whose runs wait until the gate opens and then print the key the gate holds. Any number of runs
	 * may wait at once; `close` makes later runs wait again. At cleanup the gate opens, so no run is left waiting.
	 */
	function gatedKey(dir: string, name: string) {
		const gate = path.join(dir, `${name}.gate`);
		const keyFile = path.join(dir, `${name}.key`);
		const log = path.join(dir, `${name}.log`);
		fs.writeFileSync(log, "");
		cleanup.push(() => fs.writeFileSync(gate, ""));
		const script = [
			`const fs = require("node:fs");`,
			`fs.appendFileSync(${JSON.stringify(log)}, "waits\\n");`,
			`const pause = new Int32Array(new SharedArrayBuffer(4));`,
			`while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(pause, 0, 0, 20);`,
			`process.stdout.write(fs.readFileSync(${JSON.stringify(keyFile)}, "utf8"));`,
		].join(" ");
		return {
			command: scriptKey(script),
			/** Lets every run, waiting or later, print `key`. */
			open(key: string) {
				fs.writeFileSync(keyFile, key);
				fs.writeFileSync(gate, "");
			},
			/** Makes later runs wait again. */
			close() {
				fs.rmSync(gate, { force: true });
			},
		};
	}

	/**
	 * Records the name of every stored list a registry asks the model cache for from now until the row ends; `batch`
	 * holds the names of the lists read together in one batch read, each with the registry lines that asked for it.
	 */
	function traceReads() {
		const names: string[] = [];
		const batch: string[] = [];
		const readMany = modelCache.readModelCaches;
		const readOne = modelCache.readModelCache;
		const readSources = modelCache.staticCatalogSources;
		const readHeaders = modelCache.readCacheForHeaderRestore;
		const spies = [
			spyOn(modelCache, "readModelCaches").mockImplementation(((ids, ...rest) => {
				names.push(...ids);
				const callers = (new Error().stack ?? "")
					.split("\n")
					.filter(frame => frame.includes("model-registry.ts"))
					.slice(0, 4)
					.map(frame => frame.replace(/^.*model-registry\.ts:(\d+):\d+.*$/, "$1"));
				batch.push(...ids.map(id => `${id} <- MR ${callers.join(",")}`));
				return readMany(ids, ...rest);
			}) as typeof readMany),
			spyOn(modelCache, "readModelCache").mockImplementation(((id, ...rest) => {
				names.push(id);
				return readOne(id, ...rest);
			}) as typeof readOne),
			spyOn(modelCache, "staticCatalogSources").mockImplementation(((ids, ...rest) => {
				names.push(...ids);
				return readSources(ids, ...rest);
			}) as typeof readSources),
			spyOn(modelCache, "readCacheForHeaderRestore").mockImplementation(((id, ...rest) => {
				names.push(id);
				return readHeaders(id, ...rest);
			}) as typeof readHeaders),
		];
		cleanup.push(() => {
			for (const spy of spies) spy.mockRestore();
		});
		return { names, batch };
	}

	describe("the mask of a configured entry's stored roster", () => {
		// A configured entry whose key a `!command` prints reads, at startup, the stored list its printed value names.
		// Invalidating that command may move the key, so until the command prints again the owner and its mirror offer
		// none of that list's rows, as they do for an extension's fetcher; when it prints the same value, the rows come
		// back with no request. If this regresses, a session offers, and a model switch can pick, the rows of a key it
		// may no longer hold while the new value is not known yet.
		test("an invalidated key command hides a configured stored roster until it prints the same value", async () => {
			const provider = "bifrost";
			const address = "https://mask-same.example.invalid/v1";
			const key = "mask-same-key";
			const listed = `${key}-listed`;
			const counter = { requests: 0 };
			const fx = await fixture("mask-same", keyedListing(address, counter));
			const gate = gatedKey(fx.dir, "mask-same");
			writeEntry(fx.modelsPath, provider, { baseUrl: address, apiKey: gate.command });
			gate.open(key);
			const lister = fx.make();
			await lister.refreshDiscoverableProviders([provider], "online");
			expect({ requests: counter.requests, listed: lister.find(provider, listed)?.id }).toEqual({
				requests: 1,
				listed,
			});
			lister.dispose();
			const owner = fx.make();
			const mirror = fx.mirrorOf(owner);
			// Control: the owner and its mirror read the stored list with no request.
			expect({ owner: offered(owner, provider), mirror: offered(mirror, provider), ...counter }).toEqual({
				owner: [listed],
				mirror: [listed],
				requests: 1,
			});
			gate.close();
			owner.invalidateCommandConfigs(provider);
			await Promise.resolve();
			const whileHeld = { owner: owner.find(provider, listed)?.id, mirror: mirror.find(provider, listed)?.id };
			gate.open(key);
			await settled(owner);
			await turns(5);
			const restored = { owner: offered(owner, provider), mirror: offered(mirror, provider), ...counter };
			expect(whileHeld).toEqual({ owner: undefined, mirror: undefined });
			expect(restored).toEqual({ owner: [listed], mirror: [listed], requests: 1 });
		}, 120_000);

		// When the invalidated command prints another value, the stored list the old value named is no list of the key
		// in force: once the key resolves, the owner and its mirror offer what a registry built now offers, which reads
		// the new value's list (none is stored). If this regresses, a session whose key helper now prints another key
		// keeps offering the old key's models until some later refresh replaces them.
		test("a configured entry's stored roster does not outlive its key command printing another value", async () => {
			const provider = "bifrost";
			const address = "https://mask-moved.example.invalid/v1";
			const keys = ["mask-moved-one", "mask-moved-two"];
			const listed = `${keys[0]}-listed`;
			const counter = { requests: 0 };
			const fx = await fixture("mask-moved", keyedListing(address, counter));
			const gate = gatedKey(fx.dir, "mask-moved");
			writeEntry(fx.modelsPath, provider, { baseUrl: address, apiKey: gate.command });
			gate.open(keys[0]);
			const lister = fx.make();
			await lister.refreshDiscoverableProviders([provider], "online");
			expect(lister.find(provider, listed)?.id).toBe(listed);
			lister.dispose();
			const owner = fx.make();
			const mirror = fx.mirrorOf(owner);
			expect({ owner: offered(owner, provider), mirror: offered(mirror, provider) }).toEqual({
				owner: [listed],
				mirror: [listed],
			});
			gate.close();
			owner.invalidateCommandConfigs(provider);
			gate.open(keys[1]);
			await settled(owner);
			await turns(5);
			// Oracle: a registry built now, whose key prints the second value.
			const fresh = fx.make();
			expect({
				owner: owner.find(provider, listed)?.id,
				mirror: mirror.find(provider, listed)?.id,
				fresh: fresh.find(provider, listed)?.id,
				requests: counter.requests,
			}).toEqual({ owner: undefined, mirror: undefined, fresh: undefined, requests: 1 });
		}, 120_000);

		// A registration that gives a configured entry another key moves its roster: the stored list the old key named is
		// no list of the new key, so the owner and its mirror drop its rows at once. The same key registered again moves
		// nothing (control). If this regresses, an extension that sets another key for a configured provider keeps the
		// old key's models on offer until a pass under the new key lands.
		test.each([
			["another key", "moved"],
			["the same key", "same"],
		] as const)(
			"a registration that gives a configured entry another key withdraws its stored roster at once: %s",
			async (_title, step) => {
				const provider = "bifrost";
				const address = `https://register-${step}.example.invalid/v1`;
				const source = `ext://model-registry-configured-cache-mask-register-${step}`;
				const key = `register-${step}-key`;
				const listed = `${key}-listed`;
				const fx = await fixture(`register-${step}`, keyedListing(address, { requests: 0 }));
				writeEntry(fx.modelsPath, provider, { baseUrl: address, apiKey: key });
				const lister = fx.make();
				await lister.refreshDiscoverableProviders([provider], "online");
				expect(lister.find(provider, listed)?.id).toBe(listed);
				lister.dispose();
				const owner = fx.make();
				const mirror = fx.mirrorOf(owner);
				expect({ owner: offered(owner, provider), mirror: offered(mirror, provider) }).toEqual({
					owner: [listed],
					mirror: [listed],
				});
				owner.registerProvider(provider, { apiKey: step === "moved" ? `register-${step}-other` : key }, source);
				const atOnce = owner.find(provider, listed)?.id;
				await Promise.resolve();
				const kept = step === "moved" ? undefined : listed;
				expect({ owner: atOnce, mirror: mirror.find(provider, listed)?.id }).toEqual({ owner: kept, mirror: kept });
			},
			120_000,
		);

		// A reload that gives a configured entry another key reads the stored list the new key names: the owner offers
		// it at once, with no request, as a registry built now does. This is the other side of the withdrawal above:
		// dropping a configured entry's stored rows on a move must not drop the rows the reload has just read under
		// the new key. If this regresses, a reload that changes a configured key leaves the provider with no models
		// until its next pass, though the new key's list is stored.
		test("a reload that moves a configured entry to another key offers that key's stored list at once", async () => {
			const provider = "bifrost";
			const address = "https://reload-moved.example.invalid/v1";
			const keys = ["reload-one", "reload-two"];
			const counter = { requests: 0 };
			const fx = await fixture("reload-moved", keyedListing(address, counter));
			for (const key of [keys[1], keys[0]]) {
				writeEntry(fx.modelsPath, provider, { baseUrl: address, apiKey: key });
				const lister = fx.make();
				await lister.refreshDiscoverableProviders([provider], "online");
				expect(lister.find(provider, `${key}-listed`)?.id).toBe(`${key}-listed`);
				lister.dispose();
			}
			const owner = fx.make();
			expect(offered(owner, provider)).toEqual([`${keys[0]}-listed`]);
			writeEntry(fx.modelsPath, provider, { baseUrl: address, apiKey: keys[1] });
			const later = new Date(Date.now() + 60_000);
			fs.utimesSync(fx.modelsPath, later, later);
			const refreshed = owner.refresh("offline");
			const atOnce = offered(owner, provider);
			await refreshed;
			expect({ atOnce, fresh: offered(fx.make(), provider), requests: counter.requests }).toEqual({
				atOnce: [`${keys[1]}-listed`],
				fresh: [`${keys[1]}-listed`],
				requests: 2,
			});
		}, 120_000);

		// While a configured entry's command key is checked again, every batch the owner sends publishes the entry as
		// pending: here a batch an unrelated registration queued in the same turn as the invalidation, and the first
		// snapshot of a mirror that subscribes meanwhile. No batch the mirror takes meanwhile offers the stored rows.
		// When the command prints the same value, a later batch gives them back. If this regresses, a mirror keeps
		// offering rows its owner has withdrawn, or a late mirror starts from them.
		test("a configured key re-check publishes pending in each batch and subscription, then restores", async () => {
			const provider = "bifrost";
			const address = "https://mask-publish.example.invalid/v1";
			const key = "mask-publish-key";
			const listed = `${key}-listed`;
			const fx = await fixture("mask-publish", keyedListing(address, { requests: 0 }));
			const gate = gatedKey(fx.dir, "mask-publish");
			writeEntry(fx.modelsPath, provider, { baseUrl: address, apiKey: gate.command });
			gate.open(key);
			const lister = fx.make();
			await lister.refreshDiscoverableProviders([provider], "online");
			expect(lister.find(provider, listed)?.id).toBe(listed);
			lister.dispose();
			const owner = fx.make();
			let phase: "before" | "held" | "after" = "before";
			let rosters: unknown;
			const seen: { phase: string; found: string | undefined; ids: string | undefined }[] = [];
			const mirror = fx.mirrorOf(owner, (applied, batch) => {
				rosters = rostersOf(batch, rosters);
				const ids = publishedIds(rosters, provider)?.join(",");
				seen.push({ phase, found: applied.find(provider, listed)?.id, ids });
			});
			expect(mirror.find(provider, listed)?.id).toBe(listed);
			gate.close();
			phase = "held";
			owner.registerProvider(
				"mask-publish-other",
				{ baseUrl: "https://mask-publish-other.example.invalid/v1" },
				"ext://model-registry-configured-cache-mask-publish-other",
			);
			owner.invalidateCommandConfigs(provider);
			await Promise.resolve();
			await turns(2);
			const late = fx.slotsOf(owner, provider);
			phase = "after";
			gate.open(key);
			await settled(owner);
			await turns(5);
			const held = seen.filter(batch => batch.phase === "held");
			expect({
				batches: held.length > 0,
				offeredIn: held.filter(batch => batch.found !== undefined).length,
				published: [...new Set(held.map(batch => batch.ids))],
				late,
			}).toEqual({ batches: true, offeredIn: 0, published: ["pending"], late: ["pending"] });
			expect(mirror.find(provider, listed)?.id).toBe(listed);
		}, 120_000);
	});

	describe("required auth with no key", () => {
		const envName = "BIFROST_API_KEY";
		const saved = process.env[envName];
		afterEach(() => {
			if (saved === undefined) delete process.env[envName];
			else process.env[envName] = saved;
		});

		// A keyless configured entry's stored list answers only for a listing that sends no key because none applies.
		// When the same entry comes to require a key and none is set, its slot is absent: a restart reads no stored list
		// for it, cold or at a refresh, sends no request, and offers none of the keyless list's rows; the owner publishes
		// the slot as absent. The entry that stays keyless reads its list (control). If this regresses, a provider whose
		// key is missing offers the rows a keyless listing stored, as if it needed no key.
		test.each([
			["the entry stays keyless", "keyless"],
			["the entry now requires a key and none is set", "required"],
		] as const)(
			"a configured entry reads a keyless stored list only while it needs no key: %s",
			async (_title, step) => {
				delete process.env[envName];
				const provider = "bifrost";
				const address = `https://required-${step}.example.invalid/v1`;
				const listed = "keyless-listed";
				const counter = { requests: 0 };
				const fx = await fixture(`required-${step}`, keyedListing(address, counter));
				writeEntry(fx.modelsPath, provider, { baseUrl: address, auth: "none" });
				const lister = fx.make();
				await lister.refreshDiscoverableProviders([provider], "online");
				expect(lister.find(provider, listed)?.id).toBe(listed);
				lister.dispose();
				const stored = storedLocator(fx.cacheDbPath, listed);
				expect(stored).toBeDefined();
				if (step === "required") writeEntry(fx.modelsPath, provider, { baseUrl: address });
				counter.requests = 0;
				const reads = traceReads();
				const restarted = fx.make();
				const cold = offered(restarted, provider);
				await restarted.refreshDiscoverableProviders([provider], "offline");
				const offline = offered(restarted, provider);
				if (step === "keyless") {
					expect({ cold, offline, read: reads.names.includes(stored ?? "") }).toEqual({
						cold: [listed],
						offline: [listed],
						read: true,
					});
					return;
				}
				await restarted.refreshDiscoverableProviders([provider], "online");
				expect({
					cold,
					offline,
					online: offered(restarted, provider),
					requests: counter.requests,
					reads: reads.names.filter(name => name === stored).length,
				}).toEqual({ cold: [], offline: [], online: [], requests: 0, reads: 0 });
				expect(fx.slotsOf(restarted, provider)).toEqual(["absent"]);
			},
			120_000,
		);
	});

	describe("an offline batch read", () => {
		// A fetcher whose key names its list by value keeps no stored list while its key has no value: here a key
		// command that printed nothing. An offline pass that reads several lists together reads none for it, and offers
		// no row stored under the name such a fetcher falls back to; the other fetcher's list is read in the same batch
		// (control). If this regresses, a slot that keeps no stored list still reads one, and a poisoned row under the
		// fallback name is one manager check away from being offered.
		test("an offline batch reads no stored list for a fetcher whose key command printed nothing", async () => {
			const fx = await fixture("batch-none");
			const empty = "litellm";
			const keyed = "bifrost";
			const poisoned = "batch-none-poisoned";
			modelCache.writeModelCache(
				`${empty}:runtime-v4`,
				Date.now(),
				[testModel({ id: poisoned, provider: empty, baseUrl: "https://batch-none-empty.example.invalid/v1" })],
				true,
				"",
				fx.cacheDbPath,
			);
			const owner = fx.make();
			const register = (provider: string, apiKey: string) =>
				owner.registerProvider(
					provider,
					{
						baseUrl: `https://batch-none-${provider}.example.invalid/v1`,
						api: "openai-completions",
						apiKey,
						fetchDynamicModels: async sent => [{ ...definition, id: `${sent ?? "none"}-listed` }],
					},
					`ext://model-registry-configured-cache-mask-batch-${provider}`,
				);
			// Control: the key command prints nothing.
			const silent = "process.exit(0)";
			expect(Bun.spawnSync([process.execPath, "-e", silent]).stdout.toString()).toBe("");
			register(empty, scriptKey(silent));
			register(keyed, "batch-none-key");
			const reads = traceReads();
			await owner.refreshDiscoverableProviders([empty, keyed], "offline");
			const belongs = (provider: string) => (name: string) => name === provider || name.startsWith(`${provider}:`);
			expect({
				emptyRead: reads.batch.filter(belongs(empty)),
				keyedRead: reads.batch.some(belongs(keyed)),
				poisoned: owner.find(empty, poisoned)?.id,
			}).toEqual({ emptyRead: [], keyedRead: true, poisoned: undefined });
		}, 120_000);
	});

	describe("configured payload inputs", () => {
		// An OpenRouter-backed entry writes its own serving address, query included, into every row it lists. An entry
		// that named `https://openrouter.ai/api/v1?tenant=a` and then names no address serves at OpenRouter's own
		// address: after a restart, cold and after a failed refresh, it offers no row that serves at the tenant address,
		// and its next pass lands rows at OpenRouter's address. Unchanged, it reads its rows with no request (control).
		// If this regresses, a restart sends requests with a tenant the entry no longer names.
		test.each([
			["the tenant address dropped", "dropped"],
			["the same tenant address", "unchanged"],
		] as const)(
			"an OpenRouter-backed entry serves none of its tenant address's rows once it names none: %s",
			async (_title, step) => {
				const provider = "tenant-relay";
				const tenant = "https://openrouter.ai/api/v1?tenant=a";
				const listed = "acme/tenant-listed";
				let failing = false;
				let requests = 0;
				const fx = await fixture(`tenant-${step}`, async (input, init) => {
					const url = toRequest(input, init).url;
					if (!url.startsWith("https://openrouter.ai/api/v1/models")) return new Response("", { status: 404 });
					requests++;
					if (failing) return new Response("", { status: 503 });
					return Response.json({
						data: [
							{
								id: listed,
								name: "Tenant Listed",
								context_length: 8192,
								supported_parameters: ["tools", "tool_choice"],
								pricing: { prompt: "0", completion: "0" },
								architecture: { modality: "text->text", input_modalities: ["text"] },
							},
						],
					});
				});
				const entry = (baseUrl: string | undefined) =>
					JSON.stringify({
						providers: {
							[provider]: {
								...(baseUrl ? { baseUrl } : {}),
								api: "openai-completions",
								auth: "none",
								discovery: { type: "openrouter" },
							},
						},
					});
				const served = (registry: ModelRegistry) => registry.find(provider, listed)?.baseUrl;
				fs.writeFileSync(fx.modelsPath, entry(tenant));
				const lister = fx.make();
				await lister.refreshDiscoverableProviders([provider], "online");
				expect(served(lister)).toBe(tenant);
				lister.dispose();
				requests = 0;
				if (step === "unchanged") {
					expect({ served: served(fx.make()), requests }).toEqual({ served: tenant, requests: 0 });
					return;
				}
				fs.writeFileSync(fx.modelsPath, entry(undefined));
				const restarted = fx.make();
				const cold = served(restarted);
				failing = true;
				await restarted.refreshDiscoverableProviders([provider], "online");
				const afterFailure = served(restarted);
				failing = false;
				await restarted.refreshDiscoverableProviders([provider], "online");
				expect({ cold, afterFailure, landed: served(restarted) }).toEqual({
					cold: undefined,
					afterFailure: undefined,
					landed: "https://openrouter.ai/api/v1",
				});
			},
			120_000,
		);

		// An entry inferred from a vendor protocol (an address and an API, no discovery block) builds each listed row
		// under its explicit endpoint `type`, and the type's catalog rules can set the row's API: under `llama.cpp` a
		// Qwen row asked over Responses is sent over Chat Completions. When only the type changes, a restart offers no
		// row built under the old type, cold and after a failed refresh, and its next pass lands rows built under the
		// new type. Unchanged, it reads its rows with no request (control). If this regresses, a restart sends a
		// retyped endpoint's requests over the API the old engine's rules chose.
		test.each([
			["another endpoint type", "moved"],
			["the same endpoint type", "unchanged"],
		] as const)(
			"an inferred vendor-protocol entry reads only the list built under its endpoint type: %s",
			async (_title, step) => {
				const provider = "typed-entry";
				const address = `https://typed-${step}.example.invalid/v1`;
				const listed = "qwen3.8-27b";
				let failing = false;
				let requests = 0;
				const fx = await fixture(`typed-${step}`, async (input, init) => {
					const url = toRequest(input, init).url;
					if (!url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
					requests++;
					if (failing) return new Response("", { status: 503 });
					return Response.json({ data: [{ id: listed }] });
				});
				const entry = (type: string) =>
					JSON.stringify({
						providers: { [provider]: { baseUrl: address, api: "openai-responses", auth: "none", type } },
					});
				const built = (registry: ModelRegistry) => {
					const model = registry.find(provider, listed);
					return model && { api: model.api, type: model.providerType };
				};
				fs.writeFileSync(fx.modelsPath, entry("llama.cpp"));
				const lister = fx.make();
				await lister.refreshDiscoverableProviders([provider], "online");
				// Control: the old type's rules moved the listed row to Chat Completions.
				expect(built(lister)).toEqual({ api: "openai-completions", type: "llama.cpp" });
				lister.dispose();
				requests = 0;
				if (step === "unchanged") {
					expect({ built: built(fx.make()), requests }).toEqual({
						built: { api: "openai-completions", type: "llama.cpp" },
						requests: 0,
					});
					return;
				}
				fs.writeFileSync(fx.modelsPath, entry("vllm"));
				const restarted = fx.make();
				const cold = built(restarted);
				failing = true;
				await restarted.refreshDiscoverableProviders([provider], "online");
				const afterFailure = built(restarted);
				failing = false;
				await restarted.refreshDiscoverableProviders([provider], "online");
				expect({
					cold: cold?.api === "openai-completions",
					afterFailure: afterFailure?.api === "openai-completions",
					landed: built(restarted),
				}).toEqual({ cold: false, afterFailure: false, landed: { api: "openai-responses", type: "vllm" } });
			},
			120_000,
		);
	});

	describe("catalog metrics", () => {
		// Catalog metrics come from the rows a pass lands. OpenCode Go's manager returns a scored row, then its key
		// moves while the pass waits for a slower provider before it lands. The rejected row is not offered, and its
		// scores reach neither the owner's catalog nor its mirror: a model of another provider with the same id gets no
		// score, as in a registry built under the new key. With the same key the row lands and scores that model
		// (control). If this regresses, a pass the key change rejected still ranks and labels models by its rows.
		test.each([
			["another key", "moved"],
			["the same key", "same"],
		] as const)(
			"a pass whose provider's key moved before it landed adds no catalog metrics: %s",
			async (_title, step) => {
				const provider = "opencode-go";
				const scored = "metrics-scored-model";
				const probe = "metrics-probe";
				const slow = "metrics-slow";
				const keys = ["metrics-key-one", "metrics-key-two"];
				const catalog = {
					[provider]: {
						id: provider,
						name: "OpenCode Go",
						models: { [scored]: { id: scored, name: "Scored", tool_call: true, int: 42.5, tps: 77 } },
					},
				};
				const fx = await fixture(`metrics-${step}`, async (input, init) => {
					const url = toRequest(input, init).url;
					if (url.startsWith("https://catalog.stencil.so/")) return Response.json(catalog);
					return new Response("", { status: 404 });
				});
				fs.writeFileSync(
					fx.modelsPath,
					JSON.stringify({
						providers: {
							[probe]: {
								baseUrl: "https://metrics-probe.example.invalid/v1",
								api: "openai-completions",
								apiKey: "metrics-probe-key",
								models: [{ id: scored }],
							},
						},
					}),
				);
				fx.authStorage.keys.setConfig(provider, keys[0]);
				let returned = false;
				const resolve = modelManager.resolveProviderModels;
				const spy = spyOn(modelManager, "resolveProviderModels").mockImplementation((async (options, ...rest) => {
					const result = await resolve(options, ...rest);
					if (options.providerId === provider) returned = true;
					return result;
				}) as typeof resolve);
				cleanup.push(() => spy.mockRestore());
				const scoreOf = (registry: ModelRegistry) =>
					registry.getAll().find(model => model.provider === probe && model.id === scored)?.int;
				const owner = fx.make();
				const mirror = fx.mirrorOf(owner);
				// Control: nothing scores the probe's model before a pass.
				expect({ owner: scoreOf(owner), mirror: scoreOf(mirror) }).toEqual({ owner: undefined, mirror: undefined });
				const entered = Promise.withResolvers<void>();
				const held = Promise.withResolvers<void>();
				owner.registerProvider(
					slow,
					{
						baseUrl: "https://metrics-slow.example.invalid/v1",
						api: "openai-completions",
						apiKey: "metrics-slow-key",
						fetchDynamicModels: async () => {
							entered.resolve();
							await held.promise;
							return [{ ...definition, id: "metrics-slow-listed" }];
						},
					},
					"ext://model-registry-configured-cache-mask-metrics-slow",
				);
				const pass = owner.refreshDiscoverableProviders([provider, slow], "online");
				let waited = false;
				let beforeMove: string | undefined;
				try {
					await entered.promise;
					// The manager's answer has reached the pass, which now waits for the slow provider.
					waited = await until(() => returned);
					await turns(10);
					// Precondition: the pass has not landed the row yet, so only the landing decides.
					beforeMove = owner.find(provider, scored)?.id;
					if (step === "moved") fx.authStorage.keys.setConfig(provider, keys[1]);
					await turns(2);
				} finally {
					held.resolve();
				}
				await pass;
				await settled(owner);
				await turns(5);
				expect({ waited, beforeMove }).toEqual({ waited: true, beforeMove: undefined });
				if (step === "same") {
					expect({
						offered: owner.find(provider, scored)?.int,
						owner: scoreOf(owner),
						mirror: scoreOf(mirror),
					}).toEqual({
						offered: 42.5,
						owner: 42.5,
						mirror: 42.5,
					});
					return;
				}
				// Oracle: a registry built under the new key, with no pass of its own.
				const fresh = fx.make();
				const subscription = owner.subscribeMirror(() => {});
				const layer = subscription.snapshot.discovery as
					| { catalog?: { metricRows?: { id: string }[] } }
					| undefined;
				const published = layer?.catalog?.metricRows?.some(row => row.id === scored) ?? false;
				subscription.unsubscribe();
				expect({
					offered: owner.find(provider, scored)?.id,
					owner: scoreOf(owner),
					mirror: scoreOf(mirror),
					fresh: scoreOf(fresh),
					published,
				}).toEqual({ offered: undefined, owner: undefined, mirror: undefined, fresh: undefined, published: false });
			},
			120_000,
		);
	});
});
