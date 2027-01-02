import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { writeModelCache, writeModelCacheAsync } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { authService } from "@oh-my-pi/pi-coding-agent/thread/services/auth";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { MirrorProbe } from "./fixtures/model-registry-mirror-worker";
import { startServiceWorker } from "./helpers/service-worker";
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

/** A JWT-shaped Stencil login token: the account it names is `sub`, and `iat` changes on each refresh. */
const loginToken = (sub: string, iat: number) =>
	`e30.${Buffer.from(JSON.stringify({ sub, iat })).toString("base64url")}.sig`;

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

/** Stores `id` as the only row of the list `locator` names. */
function storeList(cacheDbPath: string, locator: string, provider: string, id: string) {
	writeModelCache(
		locator,
		Date.now(),
		[testModel({ id, provider, baseUrl: "https://opencode.ai/zen/go/v1", api: "openai-responses" })],
		true,
		"",
		cacheDbPath,
	);
}

/** Whether any list stored in `cacheDbPath`, whatever name it has, holds a row `id`. */
function storesModel(cacheDbPath: string, id: string): boolean {
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const rows = db.query<{ models: string }, []>("SELECT models FROM model_cache").all();
		return rows.some(row => row.models.includes(JSON.stringify(id)));
	} finally {
		db.close();
	}
}

describe("ModelRegistry auth transitions", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** One auth store, models file and model cache, and the registries a row builds on them. */
	async function fixture(name: string, fetch: FetchImpl = notFound) {
		const tempDir = TempDir.createSync(`@model-registry-auth-transition-${name}-`);
		cleanup.push(() => tempDir.remove().catch(() => {}));
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		cleanup.push(() => authStorage.close());
		const modelsPath = path.join(tempDir.path(), "models.json");
		const cacheDbPath = path.join(tempDir.path(), "models.db");
		const registries: ModelRegistry[] = [];
		cleanup.push(() => {
			for (const registry of registries) registry.dispose();
		});
		/** A registry on the fixture's stores; `isolated` false builds it with no settings, as a worker's owner is. */
		const make = (owner?: ModelRegistry, isolated = true) => {
			const registry = new ModelRegistry(authStorage, modelsPath, {
				settings: isolated ? Settings.isolated() : undefined,
				cacheDbPath,
				owner,
				fetch,
			});
			registries.push(registry);
			return registry;
		};
		/** A mirror of `owner` that applies every batch the owner sends, then calls `onBatch` with itself. */
		const mirrorOf = (owner: ModelRegistry, onBatch?: (mirror: ModelRegistry) => void) => {
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => {
				mirror.applyMirrorBatch(batch);
				onBatch?.(mirror);
			});
			cleanup.push(subscription.unsubscribe);
			mirror.applyMirrorBatch(subscription.snapshot);
			return mirror;
		};
		return { authStorage, modelsPath, cacheDbPath, dir: tempDir.path(), make, mirrorOf };
	}

	/**
	 * A `!command` key that reads a new FIFO, so each run waits until `release` writes the key it prints. Each run
	 * notes in a log when it starts to wait and when it has read. At cleanup a writer no run took is stopped, and a run
	 * still waiting reads end of file.
	 */
	function heldKey(dir: string, name: string) {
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
			`fs.appendFileSync(${JSON.stringify(log)}, "waits\\n");`,
			`const key = fs.readFileSync(${JSON.stringify(fifo)}, "utf8");`,
			`fs.appendFileSync(${JSON.stringify(log)}, "read\\n");`,
			`process.stdout.write(key);`,
		].join(" ");
		const noted = (step: string) => fs.readFileSync(log, "utf8").split("\n").includes(step);
		return {
			command: scriptKey(script),
			/** Writes `key` for the next run; the writer waits for a run to open the FIFO. */
			release(key: string) {
				writers.push(Bun.spawn(["sh", "-c", 'printf "%s" "$0" > "$1"', key, fifo], { stdout: "ignore" }));
			},
			waits: () => noted("waits"),
			read: () => noted("read"),
		};
	}

	describe("the owner fence", () => {
		// A key set or removed in the config tier outside registration (`keys.setConfig`, `keys.removeConfig`) changes
		// the key OpenCode Go's list is named by, so the owner and its mirror drop the old key's rows at once, and a
		// hydration then reads what the new key reads, as a registry built after the change does. The same key set
		// again, or another config key under a runtime key that still wins, moves nothing once the owner has checked
		// the key again. If this regresses, a session keeps offering the models of a key it no longer holds, or drops
		// the models of a key that did not change.
		test.each([
			["another config key is set", "set"],
			["the config key is removed", "removed"],
			["the same config key is set again", "same"],
			["another config key is set under a runtime key", "shadowed"],
		] as const)(
			"a config key change outside registration moves OpenCode Go's roster only with the key: %s",
			async (_title, change) => {
				const fx = await fixture(`config-${change}`);
				const provider = "opencode-go";
				const keys = ["config-auth-one", "config-auth-two"];
				const ids = keys.map(key => `${key}-listed`);
				for (const [index, key] of keys.entries()) {
					storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, ids[index]);
				}
				const scope = new Set([provider]);
				const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
				if (change === "shadowed") fx.authStorage.keys.setRuntime(provider, keys[0]);
				fx.authStorage.keys.setConfig(provider, keys[0]);
				const owner = fx.make();
				await owner.hydrateCredentialScopedModelCaches(scope);
				const mirror = fx.mirrorOf(owner);
				expect({ owner: found(owner), mirror: found(mirror) }).toEqual({
					owner: [ids[0], undefined],
					mirror: [ids[0], undefined],
				});
				if (change === "removed") fx.authStorage.keys.removeConfig(provider);
				else fx.authStorage.keys.setConfig(provider, change === "same" ? keys[0] : keys[1]);
				await Promise.resolve();
				const atChange = { owner: found(owner), mirror: found(mirror) };
				// Oracle: a registry built after the change, before and after its hydration.
				const fresh = fx.make();
				const unhydrated = found(fresh);
				await fresh.hydrateCredentialScopedModelCaches(scope);
				const hydrated = found(fresh);
				const moves = change === "set" || change === "removed";
				expect(hydrated).toEqual(moves ? [undefined, change === "set" ? ids[1] : undefined] : [ids[0], undefined]);
				if (moves) {
					expect(atChange).toEqual({ owner: unhydrated, mirror: unhydrated });
					await owner.hydrateCredentialScopedModelCaches(scope);
				} else {
					await settled(owner);
				}
				await Promise.resolve();
				expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: hydrated, mirror: hydrated });
			},
			120_000,
		);

		// An extension's fetcher lists with the key the owner resolved when its pass asked. A key event for the provider
		// while that request is out, here a config key whose command has not printed yet, fences the pass at once: its
		// answer lands nothing, in the owner or its mirror, though the new key has not resolved. A key event for another
		// provider leaves the pass alone, and its answer lands. If this regresses, a session offers the roster a replaced
		// key listed, through a request that the key change should have stopped.
		test.each([
			["a key event for the provider", "provider"],
			["a key event for another provider", "other"],
		] as const)(
			"a key event fences an extension fetcher's request still out: %s",
			async (_title, event) => {
				const fx = await fixture(`held-request-${event}`);
				const provider = "opencode-go";
				const source = "ext://model-registry-auth-transition-held-request";
				const key = "held-request-key";
				const listed = `${key}-listed`;
				const asked: (string | undefined)[] = [];
				const entered = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<void>();
				const owner = fx.make();
				owner.registerProvider(
					provider,
					{
						api: "openai-responses",
						apiKey: key,
						fetchDynamicModels: async apiKey => {
							asked.push(apiKey);
							entered.resolve();
							await answer.promise;
							return [{ ...definition, id: `${apiKey}-listed` }];
						},
					},
					source,
				);
				const mirror = fx.mirrorOf(owner);
				const held = heldKey(fx.dir, "held-request");
				const pass = owner.refreshRuntimeProviders("online");
				try {
					await Promise.race([entered.promise, pass]);
					if (event === "provider") fx.authStorage.keys.setConfig(provider, held.command);
					else fx.authStorage.keys.setRuntime("anthropic", "held-request-other-key");
				} finally {
					answer.resolve();
				}
				await pass;
				await Promise.resolve();
				const landed = event === "other" ? listed : undefined;
				expect({
					asked: asked[0],
					owner: owner.find(provider, listed)?.id,
					mirror: mirror.find(provider, listed)?.id,
				}).toEqual({ asked: key, owner: landed, mirror: landed });
				if (event === "provider") held.release(key);
				await settled(owner);
			},
			120_000,
		);

		// A pass's cache write that waits behind another connection's write lock is checked again before it commits. A
		// key event for the provider while it waits, a config key whose command has not printed yet, fences it: no
		// stored list takes the fenced rows, under any name, and the owner lands none of them. A key event for another
		// provider leaves the write to commit and the pass to land. If this regresses, a pass for a replaced key
		// rewrites that key's stored list after the change and offers its rows.
		test.each([
			["a key event for the provider", "provider"],
			["a key event for another provider", "other"],
		] as const)(
			"a key event fences an extension fetcher's cache write queued behind a lock: %s",
			async (_title, event) => {
				const fx = await fixture(`queued-write-${event}`);
				const provider = "opencode-go";
				const source = "ext://model-registry-auth-transition-queued-write";
				const key = "queued-write-key";
				const listed = `${key}-listed`;
				// The database exists, in its journal mode, before another connection locks it.
				writeModelCache("queued-write-seed", Date.now(), [], true, "", fx.cacheDbPath);
				const owner = fx.make();
				owner.registerProvider(
					provider,
					{
						api: "openai-responses",
						apiKey: key,
						fetchDynamicModels: async apiKey => [{ ...definition, id: `${apiKey}-listed` }],
					},
					source,
				);
				const held = heldKey(fx.dir, "queued-write");
				const blocker = new Database(fx.cacheDbPath);
				const realRun = Database.prototype.run;
				const writerBlocked = Promise.withResolvers<void>();
				const run = spyOn(Database.prototype, "run").mockImplementation(function (
					this: Database,
					...args: Parameters<typeof realRun>
				) {
					try {
						return realRun.apply(this, args);
					} catch (error) {
						// Only the shared writer takes the lock without waiting, and only for queued rows.
						if (this !== blocker && args[0] === "BEGIN IMMEDIATE") writerBlocked.resolve();
						throw error;
					}
				});
				try {
					blocker.run("BEGIN IMMEDIATE");
					const pass = owner.refreshRuntimeProviders("online");
					await Promise.race([writerBlocked.promise, pass]);
					if (event === "provider") fx.authStorage.keys.setConfig(provider, held.command);
					else fx.authStorage.keys.setRuntime("anthropic", "queued-write-other-key");
					blocker.run("COMMIT");
					await pass;
				} finally {
					if (blocker.inTransaction) blocker.run("ROLLBACK");
					blocker.close();
					run.mockRestore();
				}
				// The writer lands rows oldest first, so a row the pass left queued lands before this one.
				expect(await writeModelCacheAsync("queued-write-flush", Date.now(), [], true, "", fx.cacheDbPath)).toBe(
					"written",
				);
				const commits = event === "other";
				expect({ stored: storesModel(fx.cacheDbPath, listed), landed: owner.find(provider, listed)?.id }).toEqual({
					stored: commits,
					landed: commits ? listed : undefined,
				});
				if (event === "provider") held.release(key);
				await settled(owner);
			},
			120_000,
		);
	});

	describe("the mask and its restore", () => {
		// An extension's fetcher's stored list is the roster of the key it lists with, and a registry offers it from
		// its first read, with the authority to drop the bundled rows it does not list. A key event for the provider,
		// a config key whose command has not printed yet, may move that roster, so until the key resolves the owner
		// and its mirror offer what a registry with no stored list offers: no stored row, and the bundled rows back.
		// A list armed and not read yet is not read meanwhile. When the command prints the same key, the stored rows
		// come back with no listing. If this regresses, a session offers, and a model switch can pick, the rows of a
		// key it may no longer hold while the new key resolves.
		test.each([
			["after the owner read the stored list", "read"],
			["with the stored list armed and not read yet", "armed"],
		] as const)(
			"a key event hides an extension fetcher's stored roster until its key resolves: %s",
			async (_title, step) => {
				const fx = await fixture(`masked-${step}`);
				const provider = "opencode-go";
				const source = "ext://model-registry-auth-transition-masked";
				const key = "masked-key";
				const listed = `${key}-listed`;
				let lists = 0;
				const register = (registry: ModelRegistry, from = source) =>
					registry.registerProvider(
						provider,
						{
							api: "openai-responses",
							apiKey: key,
							fetchDynamicModels: async apiKey => {
								lists++;
								return [{ ...definition, id: `${apiKey}-listed` }];
							},
						},
						from,
					);
				const offered = (registry: ModelRegistry) =>
					registry
						.getAll()
						.filter(model => model.provider === provider)
						.map(model => model.id)
						.sort();
				// Oracle: the same fetcher from a source that stored no list, which offers the bundled rows.
				const unlisted = fx.make();
				register(unlisted, `${source}-unlisted`);
				const bare = offered(unlisted);
				unlisted.dispose();
				expect(bare).not.toContain(listed);
				const lister = fx.make();
				register(lister);
				await lister.refreshRuntimeProviders("online");
				lister.dispose();
				// Oracle: a registry built with the stored list, which reads it with no request.
				const restarted = fx.make();
				register(restarted);
				const stored = offered(restarted);
				restarted.dispose();
				expect({ lists, stored: stored.includes(listed), bare: bare.length > 0 }).toEqual({
					lists: 1,
					stored: true,
					bare: true,
				});
				const owner = fx.make();
				register(owner);
				const mirror = fx.mirrorOf(owner);
				if (step === "read") {
					// Control: the owner and its mirror offer the stored list.
					expect({ owner: offered(owner), mirror: offered(mirror) }).toEqual({ owner: stored, mirror: stored });
				}
				const held = heldKey(fx.dir, `masked-${step}`);
				fx.authStorage.keys.setConfig(provider, held.command);
				await Promise.resolve();
				const whileHeld = { owner: offered(owner), mirror: offered(mirror) };
				held.release(key);
				await settled(owner);
				await Promise.resolve();
				const restored = { owner: offered(owner), mirror: offered(mirror), lists };
				expect(whileHeld).toEqual({ owner: bare, mirror: bare });
				expect(restored).toEqual({ owner: stored, mirror: stored, lists: 1 });
			},
			120_000,
		);

		// Every read answers from the same state: the full available list, a lookup by id and the provider's own
		// available list. A key event masks the provider in each of them at once, though each was read, and memoized,
		// before the event; when the same key resolves, each offers the rows again, though each was read during the
		// re-check. The mirror answers as its owner after each batch. If this regresses, one of the reads keeps
		// offering the rows of a key under re-check, or keeps its pending answer after the rows came back.
		test("a key re-check masks and restores every memoized read at once", async () => {
			const fx = await fixture("memoized-reads");
			const provider = "opencode-go";
			const key = "memoized-reads-key";
			const listed = `${key}-listed`;
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, listed);
			fx.authStorage.keys.setConfig(provider, key);
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
			const mirror = fx.mirrorOf(owner);
			const reads = (registry: ModelRegistry) => ({
				available: registry.getAvailable().some(model => model.provider === provider && model.id === listed),
				found: registry.find(provider, listed)?.id,
				scoped: registry.getAvailableForProviders(new Set([provider])).some(model => model.id === listed),
			});
			const offers = { available: true, found: listed, scoped: true };
			const masked = { available: false, found: undefined, scoped: false };
			expect({ owner: reads(owner), mirror: reads(mirror) }).toEqual({ owner: offers, mirror: offers });
			const held = heldKey(fx.dir, "memoized-reads");
			fx.authStorage.keys.setConfig(provider, held.command);
			const ownerHeld = reads(owner);
			await Promise.resolve();
			const mirrorHeld = reads(mirror);
			held.release(key);
			await settled(owner);
			await Promise.resolve();
			expect(ownerHeld).toEqual(masked);
			expect(mirrorHeld).toEqual(masked);
			expect({ owner: reads(owner), mirror: reads(mirror) }).toEqual({ owner: offers, mirror: offers });
		}, 120_000);

		// A masked roster comes back only as the current configuration builds it. While a re-check of OpenCode Go's
		// command key waits, models.json gains a provider header and a model's new name, and the registry reloads it.
		// When the command prints the same key, the first answer for the row is either none or the row a registry built
		// now offers after its hydration, never the row as the old configuration built it. An unchanged reload gives
		// back the row as it was. If this regresses, a session offers a model under its old name and headers after the
		// user changed them.
		test.each([
			["models.json changes a provider header and a model name", "changed"],
			["models.json is written again unchanged", "unchanged"],
		] as const)(
			"a roster restored after a reload during its key re-check takes the current configuration: %s",
			async (_title, step) => {
				const fx = await fixture(`projection-${step}`);
				const provider = "opencode-go";
				const key = "projection-key";
				const listed = `${key}-listed`;
				const renamed = "Renamed by the current configuration";
				storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, listed);
				const held = heldKey(fx.dir, `projection-${step}`);
				const entry = (extra: Record<string, unknown>) =>
					JSON.stringify({ providers: { [provider]: { apiKey: held.command, ...extra } } });
				const answer = (registry: ModelRegistry) => {
					const model = registry.find(provider, listed);
					return model && { id: model.id, name: model.name, headers: model.headers };
				};
				fs.writeFileSync(fx.modelsPath, entry({}));
				const owner = fx.make();
				const hydration = owner.hydrateCredentialScopedModelCaches(new Set([provider]));
				held.release(key);
				await hydration;
				const before = answer(owner);
				expect(before?.id).toBe(listed);
				const other = "projection-other";
				const otherSource = "ext://model-registry-auth-transition-projection-other";
				owner.registerProvider(other, { baseUrl: "https://projection-other.example.invalid/v1" }, otherSource);
				// The re-check of the provider's command key starts, and waits for the command.
				owner.invalidateCommandConfigs(provider);
				fs.writeFileSync(
					fx.modelsPath,
					step === "changed"
						? entry({ headers: { "x-team": "current" }, modelOverrides: { [listed]: { name: renamed } } })
						: entry({}),
				);
				// The removal reloads models.json and keeps the discovered rows whose settings did not change.
				owner.unregisterProvider(other);
				held.release(key);
				await settled(owner);
				await Promise.resolve();
				const first = answer(owner);
				// Oracle: a registry built now, after its hydration.
				const fresh = fx.make();
				await fresh.hydrateCredentialScopedModelCaches(new Set([provider]));
				const current = answer(fresh);
				if (step === "unchanged") {
					expect({ current, first }).toEqual({ current: before, first: before });
					return;
				}
				expect(current?.name).toBe(renamed);
				expect({ first: first ?? current }).toEqual({ first: current });
			},
			120_000,
		);
	});

	describe("pending publication", () => {
		// While a key is checked again, the owner publishes its provider as pending in each batch it sends: here a batch
		// an unrelated registration queued just before a config key change that a runtime key shadows. Once the key
		// resolves to the same roster, a later batch gives the mirror the rows back. If this regresses, a mirror keeps
		// offering rows its owner has withdrawn, or never gets them back.
		test("a batch queued before a shadowed config change publishes pending, and a later one restores", async () => {
			const fx = await fixture("pending-queued");
			const provider = "opencode-go";
			const key = "pending-queued-key";
			const listed = `${key}-listed`;
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, listed);
			fx.authStorage.keys.setRuntime(provider, key);
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
			const delivered: (string | undefined)[] = [];
			const mirror = fx.mirrorOf(owner, applied => delivered.push(applied.find(provider, listed)?.id));
			expect(mirror.find(provider, listed)?.id).toBe(listed);
			// An unrelated registration queues a batch; a config key the runtime key shadows changes in the same turn.
			owner.registerProvider(
				"pending-queued-other",
				{ baseUrl: "https://pending-queued-other.example.invalid/v1" },
				"ext://model-registry-auth-transition-pending-queued-other",
			);
			fx.authStorage.keys.setConfig(provider, "pending-queued-shadowed-key");
			await Promise.resolve();
			const queued = [...delivered];
			await settled(owner);
			await turns(5);
			expect({ queued: queued[0], queuedBatches: queued.length > 0 }).toEqual({
				queued: undefined,
				queuedBatches: true,
			});
			expect({ owner: owner.find(provider, listed)?.id, mirror: mirror.find(provider, listed)?.id }).toEqual({
				owner: listed,
				mirror: listed,
			});
		}, 120_000);

		// A mirror that subscribes while a key is checked again takes the provider as pending from its first snapshot,
		// and when the command prints the same key a later batch gives it the rows. If this regresses, a late mirror
		// starts from rows the owner has withdrawn.
		test("a mirror that subscribes during a key re-check starts pending and takes the rows later", async () => {
			const fx = await fixture("pending-subscribe");
			const provider = "opencode-go";
			const key = "pending-subscribe-key";
			const listed = `${key}-listed`;
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, listed);
			fx.authStorage.keys.setConfig(provider, key);
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
			expect(owner.find(provider, listed)?.id).toBe(listed);
			const held = heldKey(fx.dir, "pending-subscribe");
			fx.authStorage.keys.setConfig(provider, held.command);
			const late = fx.mirrorOf(owner);
			const atSubscribe = late.find(provider, listed)?.id;
			held.release(key);
			await settled(owner);
			await turns(5);
			expect({ atSubscribe, restored: late.find(provider, listed)?.id }).toEqual({
				atSubscribe: undefined,
				restored: listed,
			});
		}, 120_000);

		// A worker's mirror reads its owner's batches. While a re-check of the same key waits for its command, the
		// worker answers as pending once it has taken the owner's batch, and after the command prints the same key it
		// offers the rows again. If this regresses, a worker keeps a roster its owner withdrew, or never gets the
		// restored one.
		test("a worker mirror takes pending during a held same-key re-check and the rows back after it", async () => {
			const fx = await fixture("pending-worker");
			const provider = "opencode-go";
			const key = "pending-worker-key";
			const listed = `${key}-listed`;
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, listed);
			fx.authStorage.keys.setConfig(provider, key);
			const owner = fx.make(undefined, false);
			await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
			const worker = await startServiceWorker<MirrorProbe>(
				new URL("./fixtures/model-registry-mirror-worker.ts", import.meta.url),
				[authService],
			);
			cleanup.push(() => worker.stop());
			const onWorker = async () => (await worker.probe.find(owner, provider, listed)) !== undefined;
			// Control: the worker offers the hydrated row.
			expect(await onWorker()).toBe(true);
			const held = heldKey(fx.dir, "pending-worker");
			fx.authStorage.keys.setConfig(provider, held.command);
			await Promise.resolve();
			const pending = await onWorker();
			held.release(key);
			await settled(owner);
			await turns(5);
			expect({ pending, restored: await onWorker() }).toEqual({ pending: false, restored: true });
		}, 120_000);

		// While a key is checked again, every batch the owner sends publishes its provider as pending: here the batches
		// sent while the command waits with a hydration out, before and after a registration that moves OpenCode Go to
		// another address. No batch the mirror takes before the command prints offers the old address's stored rows,
		// and the move sends at least one batch. If this regresses, a mirror offers, for a batch or more, the roster of
		// an address the provider has left, under a key that has not resolved.
		test("a batch a route-moving registration sends during a key re-check publishes pending", async () => {
			const fx = await fixture("pending-route");
			const provider = "opencode-go";
			const source = "ext://model-registry-auth-transition-pending-route";
			const moved = "https://opencode-go-relay.example.invalid/v1";
			const key = "pending-route-key";
			const listed = `${key}-listed`;
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, listed);
			const scope = new Set([provider]);
			fx.authStorage.keys.setConfig(provider, key);
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(scope);
			let phase: "held" | "moved" = "held";
			const seen: { phase: string; id: string | undefined }[] = [];
			const mirror = fx.mirrorOf(owner, applied => seen.push({ phase, id: applied.find(provider, listed)?.id }));
			expect(mirror.find(provider, listed)?.id).toBe(listed);
			const held = heldKey(fx.dir, "pending-route");
			const resolving = Promise.withResolvers<void>();
			const peek = fx.authStorage.keys.peek.bind(fx.authStorage.keys);
			const peeks = spyOn(fx.authStorage.keys, "peek").mockImplementation((id, options) => {
				const resolved = peek(id, options);
				if (id === provider) resolving.resolve();
				return resolved;
			});
			cleanup.push(() => peeks.mockRestore());
			fx.authStorage.keys.setConfig(provider, held.command);
			const hydration = owner.hydrateCredentialScopedModelCaches(scope);
			await Promise.race([resolving.promise, hydration]);
			phase = "moved";
			owner.registerProvider(provider, { baseUrl: moved }, source);
			await turns(20);
			const offeredIn = (step: string) =>
				seen.filter(batch => batch.phase === step && batch.id !== undefined).length;
			const beforePrint = {
				held: offeredIn("held"),
				moved: offeredIn("moved"),
				movedBatches: seen.some(batch => batch.phase === "moved"),
			};
			held.release(key);
			await hydration;
			await settled(owner);
			expect(beforePrint).toEqual({ held: 0, moved: 0, movedBatches: true });
		}, 120_000);
	});

	describe("the re-resolution guard", () => {
		// Only the latest key event may decide a roster. A key whose command waits to print (the second key) is replaced
		// by a third before it prints, and a hydration asked while the second waited gets its answer late. Neither the
		// owner nor any batch its mirror took offers the second key's stored rows, and a hydration after the events reads
		// the third key's list, as a registry built with it does. If this regresses, a slow key command the user already
		// replaced installs its roster over the newer key's.
		test("a key that resolves after a newer key event installs nothing", async () => {
			const fx = await fixture("reresolution-newer");
			const provider = "opencode-go";
			const keys = ["reresolution-one", "reresolution-two", "reresolution-three"];
			const ids = keys.map(key => `${key}-listed`);
			for (const [index, key] of keys.entries()) {
				storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, ids[index]);
			}
			const scope = new Set([provider]);
			const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
			fx.authStorage.keys.setConfig(provider, keys[0]);
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(scope);
			const seen: (string | undefined)[][] = [];
			const mirror = fx.mirrorOf(owner, applied => seen.push(found(applied)));
			expect(found(mirror)).toEqual([ids[0], undefined, undefined]);
			const held = heldKey(fx.dir, "reresolution-newer");
			const resolving = Promise.withResolvers<void>();
			const peek = fx.authStorage.keys.peek.bind(fx.authStorage.keys);
			const peeks = spyOn(fx.authStorage.keys, "peek").mockImplementation((id, options) => {
				const resolved = peek(id, options);
				if (id === provider) resolving.resolve();
				return resolved;
			});
			cleanup.push(() => peeks.mockRestore());
			fx.authStorage.keys.setConfig(provider, held.command);
			const hydration = owner.hydrateCredentialScopedModelCaches(scope);
			await Promise.race([resolving.promise, hydration]);
			fx.authStorage.keys.setConfig(provider, keys[2]);
			held.release(keys[1]);
			await hydration;
			await settled(owner);
			await Promise.resolve();
			expect({
				owner: found(owner)[1],
				mirror: found(mirror)[1],
				batches: seen.filter(answer => answer[1] !== undefined).length,
			}).toEqual({ owner: undefined, mirror: undefined, batches: 0 });
			// Oracle: a registry built with the third key, after its hydration.
			const fresh = fx.make();
			await fresh.hydrateCredentialScopedModelCaches(scope);
			const expected = found(fresh);
			expect(expected).toEqual([undefined, undefined, ids[2]]);
			await owner.hydrateCredentialScopedModelCaches(scope);
			await Promise.resolve();
			expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: expected, mirror: expected });
		}, 120_000);

		// A key re-check answers for the route it started under. While a re-check of the same key waits for its command,
		// a registration moves OpenCode Go to another address, whose stored list is another. When the command prints the
		// key again, neither the owner nor any batch its mirror takes after the print offers the old address's stored
		// rows: the owner offers what a registry at the new address offers after its hydration. If this regresses, a key
		// re-check restores the roster of an address the provider has left.
		test("a key that resolves after a route move restores nothing of the old route", async () => {
			const fx = await fixture("reresolution-route");
			const provider = "opencode-go";
			const source = "ext://model-registry-auth-transition-route";
			const moved = "https://opencode-go-relay.example.invalid/v1";
			const key = "reresolution-route-key";
			const listed = `${key}-listed`;
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, listed);
			const scope = new Set([provider]);
			fx.authStorage.keys.setConfig(provider, key);
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(scope);
			const seen: (string | undefined)[] = [];
			const mirror = fx.mirrorOf(owner, applied => seen.push(applied.find(provider, listed)?.id));
			expect(mirror.find(provider, listed)?.id).toBe(listed);
			const held = heldKey(fx.dir, "reresolution-route");
			const resolving = Promise.withResolvers<void>();
			const peek = fx.authStorage.keys.peek.bind(fx.authStorage.keys);
			const peeks = spyOn(fx.authStorage.keys, "peek").mockImplementation((id, options) => {
				const resolved = peek(id, options);
				if (id === provider) resolving.resolve();
				return resolved;
			});
			cleanup.push(() => peeks.mockRestore());
			fx.authStorage.keys.setConfig(provider, held.command);
			const hydration = owner.hydrateCredentialScopedModelCaches(scope);
			await Promise.race([resolving.promise, hydration]);
			owner.registerProvider(provider, { baseUrl: moved }, source);
			// The batches of the move reach the mirror before the command prints; the mask rows check those.
			await turns(20);
			const printedAt = seen.length;
			held.release(key);
			await hydration;
			await settled(owner);
			await Promise.resolve();
			// Oracle: a registry at the new address, after its hydration.
			const fresh = fx.make();
			fresh.registerProvider(provider, { baseUrl: moved }, source);
			await fresh.hydrateCredentialScopedModelCaches(scope);
			const expected = fresh.find(provider, listed)?.id;
			expect(expected).toBeUndefined();
			expect({
				owner: owner.find(provider, listed)?.id,
				mirror: mirror.find(provider, listed)?.id,
				batches: seen.slice(printedAt).filter(answer => answer !== undefined).length,
			}).toEqual({ owner: expected, mirror: expected, batches: 0 });
		}, 120_000);

		// The wait for auth settles only once the latest key event has been checked, and it starts no check itself. With
		// no event since the last check, it returns and runs no command. After a key whose command waits (the second)
		// and then another (the third), a wait asked in the same turn is still waiting after the second command printed,
		// and ends once the third did. If this regresses, a caller that waits for auth reads a roster the latest key has
		// not decided, or the wait runs key commands of its own.
		test("the auth wait covers the latest key event and starts no check", async () => {
			const fx = await fixture("auth-wait");
			const provider = "opencode-go";
			const keys = ["auth-wait-one", "auth-wait-two", "auth-wait-three"];
			const runs = path.join(fx.dir, "runs.log");
			const keyFile = path.join(fx.dir, "key.txt");
			fs.writeFileSync(runs, "");
			fs.writeFileSync(keyFile, keys[0]);
			const script = [
				`const fs = require("node:fs");`,
				`fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");`,
				`process.stdout.write(fs.readFileSync(${JSON.stringify(keyFile)}, "utf8"));`,
			].join(" ");
			const counted = scriptKey(script);
			fx.authStorage.keys.setConfig(provider, counted);
			const owner = fx.make();
			// No key event reached this registry and the key's command has never run, so a check would run it. (An
			// invalidation of the command is itself a signal the owner follows, so it cannot set up this state.)
			await turns(50);
			const idle = fs.readFileSync(runs, "utf8");
			await owner.authSettled();
			expect({ idle, after: fs.readFileSync(runs, "utf8") }).toEqual({ idle: "", after: "" });
			await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
			const second = heldKey(fx.dir, "auth-wait-second");
			const third = heldKey(fx.dir, "auth-wait-third");
			fx.authStorage.keys.setConfig(provider, second.command);
			await until(second.waits);
			fx.authStorage.keys.setConfig(provider, third.command);
			let done = false;
			const wait = owner.authSettled().then(() => {
				done = true;
			});
			await until(third.waits);
			second.release(keys[1]);
			await until(second.read);
			await turns(50);
			const afterSecond = done;
			third.release(keys[2]);
			await wait;
			expect({ afterSecond, done }).toEqual({ afterSecond: false, done: true });
		}, 120_000);
	});

	describe("command invalidation", () => {
		// Invalidating command-backed keys, for one provider, for all, or from a mirror that forwards it to its owner,
		// checks OpenCode Go's command key again with no refresh after it. When the command now prints another key, the
		// owner and its mirror stop offering the old key's rows; when it prints the same key, they keep them. If this
		// regresses, a session whose key helper now prints another key keeps offering the old key's models until some
		// later refresh.
		test.each([
			["the provider's commands, another key printed", "provider", "moved"],
			["every command, another key printed", "global", "moved"],
			["the provider's commands from a mirror, another key printed", "mirror", "moved"],
			["the provider's commands, the same key printed", "provider", "same"],
			["every command, the same key printed", "global", "same"],
			["the provider's commands from a mirror, the same key printed", "mirror", "same"],
		] as const)(
			"a command invalidation with no refresh moves OpenCode Go's roster only with the key: %s",
			async (_title, entry, output) => {
				const fx = await fixture(`invalidation-${entry}-${output}`);
				const provider = "opencode-go";
				const keys = ["invalidation-one", "invalidation-two"];
				const listed = `${keys[0]}-listed`;
				storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: keys[0] }), provider, listed);
				const keyFile = path.join(fx.dir, "key.txt");
				fs.writeFileSync(keyFile, keys[0]);
				const script = `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(keyFile)}, "utf8"))`;
				fs.writeFileSync(
					fx.modelsPath,
					JSON.stringify({ providers: { [provider]: { apiKey: scriptKey(script) } } }),
				);
				const owner = fx.make();
				await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
				const mirror = fx.mirrorOf(owner);
				expect({ owner: owner.find(provider, listed)?.id, mirror: mirror.find(provider, listed)?.id }).toEqual({
					owner: listed,
					mirror: listed,
				});
				if (output === "moved") fs.writeFileSync(keyFile, keys[1]);
				if (entry === "provider") owner.invalidateCommandConfigs(provider);
				else if (entry === "global") owner.invalidateCommandConfigs();
				else mirror.invalidateCommandConfigs(provider);
				await settled(owner);
				await Promise.resolve();
				const kept = output === "same" ? listed : undefined;
				expect({ owner: owner.find(provider, listed)?.id, mirror: mirror.find(provider, listed)?.id }).toEqual({
					owner: kept,
					mirror: kept,
				});
			},
			120_000,
		);
	});

	describe("removal", () => {
		// An extension's key for OpenCode Go sits above the key a login stored. Removing the extension's provider
		// removes its key, so the stored key decides the roster: the owner and its mirror offer at once what a registry
		// built after the removal offers, and its first hydration reads the stored key's list. When the stored key equals
		// the removed one, the roster stays once the owner has checked the key again. If this regresses, a session keeps
		// offering the removed key's models after the extension that supplied the key is gone.
		test.each([
			["a stored key distinct from the extension's", "distinct"],
			["a stored key equal to the extension's", "equal"],
		] as const)(
			"removing an extension's key gives OpenCode Go the roster of the stored key below it: %s",
			async (_title, stored) => {
				const fx = await fixture(`post-removal-${stored}`);
				const provider = "opencode-go";
				const source = "ext://model-registry-auth-transition-post-removal";
				const registered = "post-removal-registered";
				const login = stored === "distinct" ? "post-removal-login" : registered;
				const ids = [registered, "post-removal-login"].map(key => `${key}-listed`);
				for (const key of new Set([registered, login])) {
					storeList(
						fx.cacheDbPath,
						resolveModelCacheProviderId(provider, { apiKey: key }),
						provider,
						`${key}-listed`,
					);
				}
				const scope = new Set([provider]);
				const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
				await fx.authStorage.credentials.set(provider, { type: "api_key", key: login, source: "login" });
				const owner = fx.make();
				owner.registerProvider(provider, { apiKey: registered }, source);
				await owner.hydrateCredentialScopedModelCaches(scope);
				const mirror = fx.mirrorOf(owner);
				expect({ owner: found(owner), mirror: found(mirror) }).toEqual({
					owner: [ids[0], undefined],
					mirror: [ids[0], undefined],
				});
				owner.unregisterProvider(provider);
				await Promise.resolve();
				const atRemoval = { owner: found(owner), mirror: found(mirror) };
				// Oracle: a registry built after the removal, before and after its hydration.
				const fresh = fx.make();
				const unhydrated = found(fresh);
				await fresh.hydrateCredentialScopedModelCaches(scope);
				const hydrated = found(fresh);
				expect(hydrated).toEqual(stored === "distinct" ? [undefined, ids[1]] : [ids[0], undefined]);
				if (stored === "distinct") {
					expect(atRemoval).toEqual({ owner: unhydrated, mirror: unhydrated });
					await owner.hydrateCredentialScopedModelCaches(scope);
				} else {
					await settled(owner);
				}
				await Promise.resolve();
				expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: hydrated, mirror: hydrated });
			},
			120_000,
		);
	});

	describe("a token refresh of the same account", () => {
		// Stencil's lists are named by the address and the account the token names. A refreshed token of the same
		// account, set outside registration, moves nothing: after the owner has checked the key again, the owner and
		// its mirror offer the same rows, with the same state and authority, and nothing is asked again. If this
		// regresses, each token refresh drops Stencil's roster, or asks for it again.
		test.each([
			["direct discovery", "direct"],
			["a pi-native gateway", "gateway"],
		] as const)(
			"a refreshed Stencil token of the same account keeps the roster and asks nothing: %s",
			async (_title, route) => {
				const provider = "stencil";
				const cloud = "https://stencil-refresh.example.invalid";
				const gateway = "https://stencil-refresh-gateway.example.invalid";
				const listed = route === "direct" ? "zai/stencil-refresh-listed" : "stencil-refresh-listed";
				const source = "ext://model-registry-auth-transition-stencil-refresh";
				let requests = 0;
				const fx = await fixture(`stencil-refresh-${route}`, async (input, init) => {
					const request = toRequest(input, init);
					if (route === "direct" && request.url === `${cloud}/v1/models`) {
						requests++;
						return Response.json({ data: [{ id: listed, capabilities: ["streaming"] }] });
					}
					if (route === "gateway" && request.url.startsWith(`${gateway}/v1/pi/models`)) {
						requests++;
						return Response.json({
							models: [
								toPiNativeModelSpec(
									testModel({ id: listed, provider, baseUrl: gateway, api: "openai-completions" }),
								),
							],
						});
					}
					return new Response("", { status: 404 });
				});
				const authority = (registry: ModelRegistry) => {
					const inspection = registry.subscribeMirror(() => {});
					inspection.unsubscribe();
					const layer = inspection.snapshot.discovery;
					return layer && "catalog" in layer ? layer.catalog.authoritativeProviders.includes(provider) : undefined;
				};
				const answers = (registry: ModelRegistry) => ({
					offered: registry
						.getAll()
						.filter(model => model.provider === provider)
						.map(model => model.id)
						.sort(),
					found: registry.find(provider, listed)?.id,
					stale: registry.getProviderDiscoveryState(provider)?.stale,
				});
				if (route === "direct") {
					fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl: cloud } } }));
					fx.authStorage.keys.setRuntime(provider, loginToken("alice", 1));
				}
				const owner = fx.make();
				if (route === "gateway") {
					owner.registerProvider(
						provider,
						{ baseUrl: gateway, apiKey: loginToken("alice", 1), transport: "pi-native" },
						source,
					);
				}
				await owner.refreshProvider(provider, "online");
				const mirror = fx.mirrorOf(owner);
				const before = { owner: answers(owner), mirror: answers(mirror), authority: authority(owner), requests };
				expect(before.owner.found).toBe(listed);
				if (route === "direct") fx.authStorage.keys.setRuntime(provider, loginToken("alice", 2));
				else fx.authStorage.keys.setConfig(provider, loginToken("alice", 2));
				await settled(owner);
				await Promise.resolve();
				expect({ owner: answers(owner), mirror: answers(mirror), authority: authority(owner), requests }).toEqual(
					before,
				);
			},
			120_000,
		);
	});

	describe("one vector for every slot", () => {
		/** The registry's roster plan for `provider`, where the registry offers it; the bases keep it private. */
		const planOf = (registry: ModelRegistry, provider: string): unknown =>
			"rosterPlan" in registry && typeof registry.rosterPlan === "function"
				? registry.rosterPlan(provider)
				: undefined;
		/** The plan the provider's published slice landed under, from the registry's full discovery layer. */
		const landedOf = (registry: ModelRegistry, provider: string): unknown => {
			const inspection = registry.subscribeMirror(() => {});
			inspection.unsubscribe();
			const layer = inspection.snapshot.discovery;
			return layer && "catalog" in layer ? new Map(layer.landed).get(provider) : undefined;
		};
		/**
		 * Whether `plan` holds a slot as the new vector has it beside another as the old vector had it, counting only
		 * slots the two vectors hold differently. A plan that is not a list of slots cannot split.
		 */
		const splits = (plan: unknown, before: unknown, after: unknown) => {
			if (!Array.isArray(plan) || !Array.isArray(before) || !Array.isArray(after)) return false;
			const states = plan.map((slot, index) => {
				if (Bun.deepEquals(before[index], after[index])) return "same";
				if (Bun.deepEquals(slot, after[index])) return "new";
				return Bun.deepEquals(slot, before[index]) ? "old" : "other";
			});
			return states.includes("new") && states.includes("old");
		};

		// Codex's special manager and an extension's fetcher land one composite, whose plan holds both slots. The
		// signed-in account changes and the fetcher's answer changes, and a pass asks both; the fetcher's request (the
		// second slot) waits after the special manager's request for the new account has been answered. Until the
		// fetcher answers, each read of the owner and its mirror, every batch the mirror takes, the owner's roster plan
		// and the plan its slice landed under show both slots as they were, or neither slot's rows: never the new
		// account's rows beside the fetcher's old ones. After it answers, the owner and its mirror offer what a registry
		// built then offers after its own pass. If this regresses, a session offers one slot's new roster beside another
		// slot's roster of the previous state.
		test("a Codex pass shows both slots old or neither while its second slot is held", async () => {
			const provider = "openai-codex";
			const source = "ext://model-registry-auth-transition-vector";
			const special = (account: number) => `codex-vector-special-${account}`;
			const fetched = (answer: string) => `codex-vector-fetched-${answer}`;
			const ids = [special(1), special(2), fetched("old"), fetched("new")];
			const account = (n: number) => ({
				type: "oauth" as const,
				access: `codex-vector-access-${n}`,
				refresh: `codex-vector-refresh-${n}`,
				expires: Date.now() + 3_600_000,
				accountId: `codex-vector-account-${n}`,
			});
			// The account signed in when Codex's list is asked decides what the list holds.
			let signedIn = 1;
			const served: number[] = [];
			const fx = await fixture("vector-codex", async (input, init) => {
				const request = toRequest(input, init);
				if (!request.url.startsWith("https://chatgpt.com/backend-api/codex/models")) {
					return new Response("", { status: 404 });
				}
				served.push(signedIn);
				const slug = special(signedIn);
				return Response.json({
					models: [
						{
							slug,
							display_name: slug,
							context_window: 272_000,
							supported_in_api: true,
							input_modalities: ["text"],
						},
					],
				});
			});
			let answer = "old";
			const second = { armed: false, entered: false, answer: Promise.withResolvers<void>() };
			const register = (registry: ModelRegistry) =>
				registry.registerProvider(
					provider,
					{
						api: "openai-codex-responses",
						apiKey: "codex-vector-extension-key",
						fetchDynamicModels: async () => {
							const listing = answer;
							if (second.armed) {
								second.entered = true;
								await second.answer.promise;
							}
							return [{ ...definition, id: fetched(listing) }];
						},
					},
					source,
				);
			const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
			await fx.authStorage.credentials.set(provider, account(1));
			const owner = fx.make();
			register(owner);
			await owner.refreshProvider(provider, "online");
			let watching = false;
			const batches: (string | undefined)[][] = [];
			const mirror = fx.mirrorOf(owner, applied => {
				if (watching) batches.push(found(applied));
			});
			const before = found(owner);
			// Control: Codex's list was asked, and both slots offer their rows before the change.
			expect({ asked: served.length > 0, owner: before, mirror: found(mirror) }).toEqual({
				asked: true,
				owner: [special(1), undefined, fetched("old"), undefined],
				mirror: [special(1), undefined, fetched("old"), undefined],
			});
			const planBefore = planOf(owner, provider);
			const landedBefore = landedOf(owner, provider);
			await fx.authStorage.credentials.set(provider, account(2));
			signedIn = 2;
			answer = "new";
			second.armed = true;
			watching = true;
			const pass = owner.refreshProvider(provider, "online");
			const reached = await until(() => served.includes(2) && second.entered);
			await turns(20);
			const reads = [found(owner), found(mirror)];
			const plan = planOf(owner, provider);
			const landed = landedOf(owner, provider);
			watching = false;
			second.answer.resolve();
			await pass;
			await turns(5);
			// Oracle: a registry built after the change, after its own pass.
			const fresh = fx.make();
			register(fresh);
			await fresh.refreshProvider(provider, "online");
			const expected = found(fresh);
			expect(expected.slice(1)).toEqual([special(2), undefined, fetched("new")]);
			const none = ids.map(() => undefined);
			const observed = [...reads, ...batches];
			expect({
				reached,
				split: observed.filter(vector => !Bun.deepEquals(vector, before) && !Bun.deepEquals(vector, none)),
				plan: splits(plan, planBefore, planOf(fresh, provider)),
				landed: splits(landed, landedBefore, landedOf(fresh, provider)),
			}).toEqual({ reached: true, split: [], plan: false, landed: false });
			expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: expected, mirror: expected });
		}, 120_000);

		// Stencil's direct discovery and its pi-native gateway both list with the login. A logout moves both: each read
		// of the owner and its mirror, right after the logout and on each later turn, and every batch the mirror takes
		// show the direct and gateway rows as they were before it, or neither: never one slot withdrawn beside the
		// other's rows of the signed-out login. If this regresses, a session offers the signed-out login's roster
		// through one slot after the other slot dropped it.
		test("a Stencil logout withdraws the direct and gateway slots together or not at all", async () => {
			const provider = "stencil";
			const cloud = "https://stencil-vector.example.invalid";
			const gateway = "https://stencil-vector-gateway.example.invalid";
			const direct = "zai/stencil-vector-direct";
			const routed = "stencil-vector-gateway";
			const source = "ext://model-registry-auth-transition-vector-stencil";
			const token = loginToken("alice", 1);
			const gatewayBearers: (string | null)[] = [];
			const fx = await fixture("vector-stencil", async (input, init) => {
				const request = toRequest(input, init);
				if (request.url === `${cloud}/v1/models`) {
					return Response.json({ data: [{ id: direct, capabilities: ["streaming"] }] });
				}
				if (request.url.startsWith(`${gateway}/v1/pi/models`)) {
					gatewayBearers.push(request.headers.get("authorization"));
					return Response.json({
						models: [
							toPiNativeModelSpec(
								testModel({ id: routed, provider, baseUrl: gateway, api: "openai-completions" }),
							),
						],
					});
				}
				return new Response("", { status: 404 });
			});
			fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl: cloud } } }));
			fx.authStorage.keys.setRuntime(provider, token);
			const owner = fx.make();
			owner.registerProvider(provider, { baseUrl: gateway, transport: "pi-native" }, source);
			await owner.refreshProvider(provider, "online");
			const found = (registry: ModelRegistry) => [direct, routed].map(id => registry.find(provider, id)?.id);
			const batches: (string | undefined)[][] = [];
			const mirror = fx.mirrorOf(owner, applied => batches.push(found(applied)));
			const before = found(owner);
			// Control: the gateway lists with the login and offers its row, so the logout has rows to withdraw.
			const bearers = new Set(gatewayBearers);
			expect({ bearers: [...bearers], routed: before[1], mirror: found(mirror) }).toEqual({
				bearers: [`Bearer ${token}`],
				routed,
				mirror: before,
			});
			const from = batches.length;
			fx.authStorage.keys.removeRuntime(provider);
			const reads = [found(owner), found(mirror)];
			await Promise.resolve();
			reads.push(found(owner), found(mirror));
			for (let turn = 0; turn < 5; turn++) {
				await turns(1);
				reads.push(found(owner), found(mirror));
			}
			await settled(owner);
			await turns(5);
			reads.push(found(owner), found(mirror));
			const none = [undefined, undefined];
			const observed = [...reads, ...batches.slice(from)];
			expect(observed.filter(vector => !Bun.deepEquals(vector, before) && !Bun.deepEquals(vector, none))).toEqual(
				[],
			);
		}, 120_000);
	});
});
