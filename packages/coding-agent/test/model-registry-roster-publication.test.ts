import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { isJudgmentApi } from "@oh-my-pi/pi-ai/judgment";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry, type ModelRegistryMirrorBatch } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { invalidateCommandConfig } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { testModel } from "./helpers/t-model-3";

const notFound: FetchImpl = async () => new Response("", { status: 404 });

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

/** The number of startup catalogs stored in `cacheDbPath`. */
function composedCatalogs(cacheDbPath: string): number {
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const row = db.query<{ count: number }, []>("SELECT count(*) AS count FROM composed_catalog").get();
		return row?.count ?? 0;
	} finally {
		db.close();
	}
}

/** Every value of every table in `cacheDbPath` as text; a byte value is read both as Latin-1 and as UTF-16. */
function storedText(cacheDbPath: string): string {
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const parts: string[] = [];
		const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all();
		for (const { name } of tables) {
			for (const row of db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).all()) {
				for (const value of Object.values(row)) {
					if (value instanceof Uint8Array) {
						const bytes = Buffer.from(value);
						parts.push(bytes.toString("latin1"), bytes.toString("utf16le"));
					} else {
						parts.push(String(value));
					}
				}
			}
		}
		return parts.join("\n");
	} finally {
		db.close();
	}
}

/** `value` as JSON, or as text when it does not serialize. */
function textOf(value: unknown): string {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/** A batch as a mirror in another thread receives it: serialized, then read back. */
function onWire(batch: ModelRegistryMirrorBatch): Record<string, unknown> {
	return JSON.parse(JSON.stringify(batch));
}

/** The discovery layer of a serialized batch, when it has one. */
function layerOf(batch: Record<string, unknown>): Record<string, unknown> | undefined {
	const layer = batch.discovery;
	return typeof layer === "object" && layer !== null ? Object.fromEntries(Object.entries(layer)) : undefined;
}

/** The plan a published `rosters` or `landed` list gives `provider`. */
function planOf(pairs: unknown, provider: string): unknown {
	if (!Array.isArray(pairs)) return undefined;
	const pair: unknown = pairs.find(entry => Array.isArray(entry) && entry[0] === provider);
	return Array.isArray(pair) ? pair[1] : undefined;
}

/** A published source, reduced to the fields a row checks; `rest` names every other field it carries. */
interface SourceRecord {
	kind: unknown;
	id: unknown;
	vendorEndpoint: unknown;
	catalogHost: unknown;
	list: unknown;
	rest: string[];
}

/** The sources of a published plan; undefined when the plan is no list of sources. */
function sourcesOf(plan: unknown): SourceRecord[] | undefined {
	if (!Array.isArray(plan)) return undefined;
	return plan.map((source: Record<string, unknown>) => {
		const { kind, id, vendorEndpoint, catalogHost, list, ...rest } = source;
		return { kind, id, vendorEndpoint, catalogHost, list, rest: Object.keys(rest) };
	});
}

/** The sources as a row compares them: the id only by its type. */
const shapeOf = (sources: SourceRecord[] | undefined) => sources?.map(source => ({ ...source, id: typeof source.id }));

describe("ModelRegistry roster publication", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** One auth store, models file and model cache, and the registries a row builds on them. */
	async function fixture(name: string, fetch: FetchImpl = notFound) {
		const tempDir = TempDir.createSync(`@model-registry-roster-publication-${name}-`);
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
		/** A mirror of `owner` that applies every batch the owner sends. */
		const mirrorOf = (owner: ModelRegistry) => {
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
			cleanup.push(subscription.unsubscribe);
			mirror.applyMirrorBatch(subscription.snapshot);
			return mirror;
		};
		/** A mirror of `owner` that applies the owner's batches only when the row delivers them, in order. */
		const heldMirrorOf = (owner: ModelRegistry) => {
			const mirror = make(owner);
			const pending: ModelRegistryMirrorBatch[] = [];
			const subscription = owner.subscribeMirror(batch => pending.push(batch));
			cleanup.push(subscription.unsubscribe);
			mirror.applyMirrorBatch(subscription.snapshot);
			const deliver = (count = pending.length) => {
				for (const batch of pending.splice(0, count)) mirror.applyMirrorBatch(batch);
			};
			return { mirror, pending, deliver };
		};
		/** Counts env keys as absent, so only the keys a row sets make a provider available. */
		const maskEnvKeys = () => {
			const source = authStorage.keys.source.bind(authStorage.keys);
			const spy = spyOn(authStorage.keys, "source").mockImplementation((provider, options) => {
				const auth = source(provider, options);
				return auth?.kind === "env" ? undefined : auth;
			});
			cleanup.push(() => spy.mockRestore());
		};
		return { authStorage, modelsPath, cacheDbPath, dir: tempDir.path(), make, mirrorOf, heldMirrorOf, maskEnvKeys };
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
		const noted = (step: string) =>
			fs
				.readFileSync(log, "utf8")
				.split("\n")
				.filter(line => line === step).length;
		return {
			command: scriptKey(script),
			/** Writes `key` for the next run; the writer waits for a run to open the FIFO. */
			release(key: string) {
				writers.push(Bun.spawn(["sh", "-c", 'printf "%s" "$0" > "$1"', key, fifo], { stdout: "ignore" }));
			},
			/** How many runs have read a key. */
			reads: () => noted("read"),
		};
	}

	/** A configured entry that lists `address`'s `/models` with `apiKey`. */
	function configuredEntry(modelsPath: string, provider: string, address: string, apiKey: string) {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						baseUrl: address,
						api: "openai-completions",
						apiKey,
						discovery: { type: "openai-models-list" },
					},
				},
			}),
		);
	}

	const anthropic = "anthropic";
	/** A model of anthropic's bundled catalog, which every gateway here lists too. */
	const listed = "claude-sonnet-4-5";

	/** Anthropic registered at `gateway`, whose list adds `gatewayOnly`; each registry counts the requests it sends. */
	async function gatewayFixture(name: string, gateway: string, gatewayOnly: string) {
		const seen = { requests: 0 };
		const fx = await fixture(name, async input => {
			if (!urlOf(input).startsWith(`${gateway}/models`)) return new Response("", { status: 404 });
			seen.requests++;
			return Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false });
		});
		const register = (registry: ModelRegistry) =>
			registry.registerProvider(
				anthropic,
				{ api: "anthropic-messages", baseUrl: gateway, apiKey: `${name}-key` },
				`ext://model-registry-roster-publication-${name}`,
			);
		/** A registry registered at the gateway; a mirror, with no registration of its own, when `owner` is given. */
		const make = (owner?: ModelRegistry) => {
			const registry = fx.make(owner);
			if (!owner) register(registry);
			return registry;
		};
		/** Stores `id` as anthropic's own list, which it reads at its own endpoint. */
		const storeOwnList = (id: string) =>
			writeModelCache(
				resolveModelCacheProviderId(anthropic),
				Date.now(),
				[{ ...getBundledModel(anthropic, listed), id, name: "Stored row" }],
				false,
				"",
				fx.cacheDbPath,
			);
		/** What `registry` offers of anthropic, and a lookup of each of `ids`. */
		const answers = (registry: ModelRegistry, ids: readonly string[]) => ({
			available: registry
				.getAvailable()
				.filter(model => model.provider === anthropic)
				.map(model => model.id),
			found: ids.map(id => registry.find(anthropic, id)?.id),
		});
		/** Sets `rule` for anthropic until the row ends. */
		const setRule = (rule: Readonly<Record<string, unknown>>) => {
			setRuntimeProviderRule(anthropic, rule);
			cleanup.push(() => setRuntimeProviderRule(anthropic, undefined));
		};
		return { ...fx, seen, make, storeOwnList, answers, setRule };
	}

	// A same-thread mirror checks the owner's slices against the rules it reads itself. An endpoint-hosts rule makes
	// the gateway anthropic's own endpoint; the mirror reads after the rule and so takes anthropic's own stored list,
	// and only then gets the gateway pass's batch, which carries that pass's rows and its mark over the stored list.
	// The late mark must not drop the stored row the mirror read. The owner's next pass at the same endpoint then
	// lands a mark of its own, which must drop it: its batch comes after the owner's follow of the rule, in order,
	// after the rejected one. In each step the mirror answers as a registry built from the same inputs. If this
	// regresses, a late batch drops the provider's own models from a mirror, or a mirror keeps a stored list that the
	// owner's next pass replaced.
	test("a mirror drops a row it read for the owner's mark of its roster, not for a late gateway mark", async () => {
		const gatewayOnly = "claude-gateway-only-mark";
		const stored = "claude-stored-own-endpoint-mark";
		const newer = "claude-stored-newer-mark";
		const ids = [listed, gatewayOnly, stored, newer];
		const fx = await gatewayFixture("late-mark", "https://late-mark.example.invalid/v1", gatewayOnly);
		fx.storeOwnList(stored);
		const owner = fx.make();
		const { mirror, pending, deliver } = fx.heldMirrorOf(owner);
		await owner.refreshProvider(anthropic, "online");
		await Promise.resolve();
		// The gateway pass's batches, which the mirror gets only after it read under the rule.
		const gatewayBatches = pending.length;
		expect(gatewayBatches).toBeGreaterThan(0);
		fx.setRule({ "endpoint-hosts": ["late-mark.example.invalid"] });
		const preloaded = fx.answers(mirror, ids).found;
		deliver(gatewayBatches);
		// Oracle: a registry built after the rule, before the owner's next pass.
		const afterRule = fx.answers(fx.make(), ids);
		expect(afterRule.found).toEqual([listed, undefined, stored, undefined]);
		expect({ preloaded, mirror: fx.answers(mirror, ids) }).toEqual({
			preloaded: afterRule.found,
			mirror: afterRule,
		});
		// The owner follows the rule, then another session stores a newer list and the owner's next pass lands.
		fx.answers(owner, ids);
		await Promise.resolve();
		fx.storeOwnList(newer);
		await owner.refreshProvider(anthropic, "online");
		await Promise.resolve();
		const ownerAnswers = fx.answers(owner, ids);
		deliver();
		// Oracle: a registry built after the next pass.
		const afterPass = fx.answers(fx.make(), ids);
		expect(afterPass.found).toEqual([listed, gatewayOnly, undefined, newer]);
		expect({ owner: ownerAnswers, mirror: fx.answers(mirror, ids) }).toEqual({ owner: afterPass, mirror: afterPass });
	}, 120_000);

	// A mirror adopts the owner's slice of a provider, and also keeps state from its own read of another provider's
	// stored list. When the owner withdraws its slice (a key change moves OpenCode Go to another key's list, by a key
	// set at runtime or a registration), the owner's next batch carries no slice for it: the mirror drops the adopted
	// rows and state, and answers as a registry built with the new key before any hydration. The state of its own read
	// stays. The same key set again withdraws nothing. If this regresses, a mirror keeps offering the old key's models,
	// or reports their list as current, after the owner dropped them; or it loses the note of its own cached list.
	test.each([
		["another key is set at runtime", "set"],
		["a registration gives another key", "register"],
		["the same key is set again", "same"],
	] as const)(
		"a mirror drops an adopted slice the owner withdraws and keeps its own read: %s",
		async (_title, change) => {
			const fx = await fixture(`adopted-${change}`);
			const provider = "opencode-go";
			const source = "ext://model-registry-roster-publication-adopted";
			const keys = [`adopted-${change}-one`, `adopted-${change}-two`];
			const ids = keys.map(key => `${key}-listed`);
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: keys[0] }), provider, ids[0]);
			const local = `adopted-${change}-local`;
			fx.authStorage.keys.setRuntime(anthropic, `adopted-${change}-local-key`);
			writeModelCache(
				anthropic,
				Date.now(),
				[
					testModel({
						id: local,
						provider: anthropic,
						baseUrl: "https://api.anthropic.com",
						api: "anthropic-messages",
					}),
				],
				true,
				"",
				fx.cacheDbPath,
			);
			const give = (registry: ModelRegistry, apiKey: string) => {
				if (change === "register") registry.registerProvider(provider, { apiKey }, source);
				else fx.authStorage.keys.setRuntime(provider, apiKey);
			};
			const answers = (registry: ModelRegistry) => ({
				found: ids.map(id => registry.find(provider, id)?.id),
				stale: registry.getProviderDiscoveryState(provider)?.stale,
			});
			const owner = fx.make();
			give(owner, keys[0]);
			await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
			const adopted = answers(owner);
			expect(adopted.found).toEqual([ids[0], undefined]);
			const mirror = fx.mirrorOf(owner);
			// Control: the mirror offers the slice it adopted, and its own read of anthropic's stored list.
			expect(answers(mirror)).toEqual(adopted);
			expect(mirror.find(anthropic, local)?.id).toBe(local);
			const ownRead = fx.make();
			expect(ownRead.find(anthropic, local)?.id).toBe(local);
			const localState = ownRead.getProviderDiscoveryState(anthropic);
			expect(localState?.models).toContain(local);
			expect(mirror.getProviderDiscoveryState(anthropic)).toEqual(localState);
			give(owner, change === "same" ? keys[0] : keys[1]);
			await authSettled(owner);
			await Promise.resolve();
			// Oracle: a registry built after the change, before any hydration.
			const fresh = fx.make();
			if (change === "register") give(fresh, keys[1]);
			const expected = change === "same" ? adopted : answers(fresh);
			expect(expected.found).toEqual(change === "same" ? [ids[0], undefined] : [undefined, undefined]);
			expect({
				owner: answers(owner),
				mirror: answers(mirror),
				local: mirror.find(anthropic, local)?.id,
				localState: mirror.getProviderDiscoveryState(anthropic),
			}).toEqual({ owner: expected, mirror: expected, local, localState });
		},
		120_000,
	);

	// A credential-named provider's plan names no list; the key it resolves does. A key change keeps the plan's text
	// and changes only the key. A batch the owner sent before the change carries the old key's slice; a mirror in
	// the same thread that gets it after the change must not offer it under the new key: it answers as a registry
	// built with the new key before any hydration, and the owner's next batch leaves it so. With the batch delivered
	// before the change, the mirror offers the old key's rows (control), and after it drops them. The same key set
	// again keeps them. If this regresses, a late batch gives a mirror the old key's models under the new key.
	test.each([
		["the batch arrives before the key change", "before"],
		["the batch arrives after the key change", "after"],
		["the batch arrives after the same key is set again", "same"],
	] as const)(
		"a mirror pairs a batch sent before a key change only with the old key: %s",
		async (_title, arrival) => {
			const fx = await fixture(`late-binding-${arrival}`);
			const provider = "opencode-go";
			const scope = new Set([provider]);
			const keys = [`late-binding-${arrival}-one`, `late-binding-${arrival}-two`];
			const ids = keys.map(key => `${key}-listed`);
			for (const [index, apiKey] of keys.entries()) {
				storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey }), provider, ids[index]);
			}
			const answers = (registry: ModelRegistry) => ({
				found: ids.map(id => registry.find(provider, id)?.id),
				stale: registry.getProviderDiscoveryState(provider)?.stale,
			});
			fx.authStorage.keys.setRuntime(provider, keys[0]);
			const owner = fx.make();
			const { mirror, pending, deliver } = fx.heldMirrorOf(owner);
			await owner.hydrateCredentialScopedModelCaches(scope);
			await Promise.resolve();
			const hydrated = answers(owner);
			expect(hydrated.found).toEqual([ids[0], undefined]);
			expect(pending.length).toBeGreaterThan(0);
			if (arrival === "before") {
				deliver();
				expect(answers(mirror)).toEqual(hydrated);
			}
			fx.authStorage.keys.setRuntime(provider, arrival === "same" ? keys[0] : keys[1]);
			// Oracle: a registry built with the second key, before and after its hydration.
			const fresh = fx.make();
			const unread = answers(fresh);
			await fresh.hydrateCredentialScopedModelCaches(scope);
			const read = answers(fresh);
			expect({ unread: unread.found, read: read.found }).toEqual({
				unread: arrival === "same" ? [undefined, undefined] : [undefined, undefined],
				read: arrival === "same" ? [ids[0], undefined] : [undefined, ids[1]],
			});
			const current = arrival === "same" ? hydrated : unread;
			const late = arrival === "before" ? current : (deliver(), answers(mirror));
			await authSettled(owner);
			await Promise.resolve();
			deliver();
			expect({ late, owner: answers(owner), mirror: answers(mirror) }).toEqual({
				late: current,
				owner: current,
				mirror: current,
			});
			if (arrival === "same") return;
			await owner.hydrateCredentialScopedModelCaches(scope);
			await Promise.resolve();
			deliver();
			expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: read, mirror: read });
		},
		120_000,
	);

	// The owner publishes each provider's plan (`rosters`) and the plan each slice landed under (`landed`). Each source
	// in them carries its kind, an opaque id and two decisions: whether the address is the vendor's own endpoint
	// (`vendorEndpoint`) and whether it is a catalog host (`catalogHost`). A `list` goes only with a constant vendor
	// list: anthropic at a private gateway sends none, and at its own endpoint (an endpoint-hosts rule) sends the bare
	// provider list. The serialized snapshot and the delta after a pass name the same id. If this regresses, a mirror
	// in another thread gets a private list name, or cannot tell which slice belongs to which plan.
	test("published plans carry each source's kind, id and decisions, and a list only for a vendor list", async () => {
		const gateway = "https://wire-fields.example.invalid/v1";
		const fx = await gatewayFixture("wire-fields", gateway, "claude-wire-fields-only");
		const owner = fx.make();
		const batches: Record<string, unknown>[] = [];
		const subscription = owner.subscribeMirror(batch => batches.push(onWire(batch)));
		cleanup.push(subscription.unsubscribe);
		const snapshot = sourcesOf(planOf(layerOf(onWire(subscription.snapshot))?.rosters, anthropic));
		await owner.refreshProvider(anthropic, "online");
		await Promise.resolve();
		const landed = batches
			.map(batch => sourcesOf(planOf(layerOf(batch)?.landed, anthropic)))
			.filter(sources => sources !== undefined)
			.at(-1);
		fx.setRule({ "endpoint-hosts": [new URL(gateway).hostname] });
		const followed = batches.length;
		owner.getAll();
		await Promise.resolve();
		const vendor = batches
			.slice(followed)
			.map(batch => sourcesOf(planOf(layerOf(batch)?.rosters, anthropic)))
			.filter(sources => sources !== undefined)
			.at(-1);
		const endpoint = {
			kind: "endpoint",
			id: "string" as const,
			vendorEndpoint: false,
			catalogHost: false,
			list: undefined,
			rest: [] as string[],
		};
		expect({ snapshot: shapeOf(snapshot), landed: shapeOf(landed), vendor: shapeOf(vendor) }).toEqual({
			snapshot: [endpoint],
			landed: [endpoint],
			vendor: [
				{
					kind: "vendor",
					id: "string",
					vendorEndpoint: true,
					catalogHost: true,
					list: resolveModelCacheProviderId(anthropic),
					rest: [],
				},
			],
		});
		expect(landed?.[0]?.id).toBe(snapshot?.[0]?.id);
	}, 120_000);

	// A private address can hold secrets in its user info, path and query. The published plans (`rosters`, `landed`)
	// of the serialized snapshot and of the delta after a pass carry none of it. Control: the same batches carry the
	// address elsewhere (the registration the owner replays), so a scan of them sees it. If this regresses, a key or
	// token in an address goes to every worker's copy of the plans.
	test("published plans carry no part of a private address", async () => {
		const markers = ["user-marker", "pass-marker", "path-marker", "query-marker"];
		const gateway = "https://user-marker:pass-marker@marker-host.example.invalid:8443/path-marker/v1?q=query-marker";
		const gatewayOnly = "claude-marker-address-only";
		const fx = await fixture("address-markers", async input => {
			if (!urlOf(input).includes("marker-host.example.invalid")) return new Response("", { status: 404 });
			return Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false });
		});
		const owner = fx.make();
		owner.registerProvider(
			anthropic,
			{ api: "anthropic-messages", baseUrl: gateway, apiKey: "address-markers-key" },
			"ext://model-registry-roster-publication-address-markers",
		);
		const batches: Record<string, unknown>[] = [];
		const subscription = owner.subscribeMirror(batch => batches.push(onWire(batch)));
		cleanup.push(subscription.unsubscribe);
		const snapshot = onWire(subscription.snapshot);
		await owner.refreshProvider(anthropic, "online");
		owner.getAll();
		await Promise.resolve();
		const plans = [snapshot, ...batches].map(batch => {
			const layer = layerOf(batch);
			return { rosters: planOf(layer?.rosters, anthropic), landed: planOf(layer?.landed, anthropic) };
		});
		const carried = markers.filter(marker => textOf(plans).includes(marker));
		expect({
			rosters: plans[0]?.rosters !== undefined,
			landed: plans.some(plan => plan.landed !== undefined),
			elsewhere: textOf([snapshot, ...batches]).includes("path-marker"),
			carried,
		}).toEqual({ rosters: true, landed: true, elsewhere: true, carried: [] });
	}, 120_000);

	// The port of an address decides whether it is the vendor's own endpoint, but not whether its host is a catalog
	// host. An endpoint-hosts rule for the host of a gateway on port 8443 keeps the source a private endpoint and
	// changes only its catalog-host decision, which moves its list. A same-thread mirror that gets the batch of the
	// gateway's pass from before the rule after it must not take that batch's rows: it answers as a registry built
	// after the rule. Control: the batch delivered before the rule gives the mirror the owner's rows. If this
	// regresses, a mirror offers a list the owner's rules no longer read.
	test.each([
		["the batch arrives before the rule", "before"],
		["the batch arrives after the rule", "after"],
	] as const)(
		"a mirror rejects a late batch whose catalog-host decision changed at a port: %s",
		async (_title, arrival) => {
			const gatewayOnly = `claude-port-host-only-${arrival}`;
			const ids = [listed, gatewayOnly];
			const fx = await gatewayFixture(
				`port-host-${arrival}`,
				`https://port-host-${arrival}.example.invalid:8443/v1`,
				gatewayOnly,
			);
			const owner = fx.make();
			const { mirror, pending, deliver } = fx.heldMirrorOf(owner);
			await owner.refreshProvider(anthropic, "online");
			await Promise.resolve();
			expect(pending.length).toBeGreaterThan(0);
			const ownerBefore = fx.answers(owner, ids);
			expect(ownerBefore.found).toEqual(ids);
			if (arrival === "before") {
				deliver();
				expect(fx.answers(mirror, ids)).toEqual(ownerBefore);
				return;
			}
			fx.setRule({ "endpoint-hosts": [`port-host-${arrival}.example.invalid`] });
			fx.answers(mirror, ids);
			deliver();
			// Oracle: a registry built after the rule.
			const expected = fx.answers(fx.make(), ids);
			expect(expected.found).toEqual([listed, undefined]);
			expect(fx.answers(mirror, ids)).toEqual(expected);
		},
		120_000,
	);

	// The id a published source carries names the roster only for the owner's lifetime. It goes in `rosters` and
	// `landed` alone: the stored model cache, the catalog the registry returns and the log never hold it. The row takes
	// the id from the serialized snapshot and from the delta after a pass, then scans every table of the cache
	// database, the returned catalog and everything logged. Controls: a model id the gateway lists is found in the
	// database and the catalog, and a line the row logs is found in the log. If this regresses, a later run reads an
	// id that names another roster, or logs show an id that was meant to stay in memory.
	test("a published source id stays out of the stored cache, the catalog and the log", async () => {
		const gateway = "https://id-scan.example.invalid/v1";
		const marker = "claude-id-scan-marker";
		const logMarker = "roster-publication-id-scan-log-marker";
		const logged: string[] = [];
		for (const level of ["debug", "info", "warn", "error"] as const) {
			const spy = spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				logged.push(textOf(args));
			});
			cleanup.push(() => spy.mockRestore());
		}
		const fx = await gatewayFixture("id-scan", gateway, marker);
		const owner = fx.make();
		const batches: Record<string, unknown>[] = [];
		const subscription = owner.subscribeMirror(batch => batches.push(onWire(batch)));
		cleanup.push(subscription.unsubscribe);
		const id = sourcesOf(planOf(layerOf(onWire(subscription.snapshot))?.rosters, anthropic))?.[0]?.id;
		await owner.refreshProvider(anthropic, "online");
		await Promise.resolve();
		const landedIds = batches.map(batch => sourcesOf(planOf(layerOf(batch)?.landed, anthropic))?.[0]?.id);
		expect({ id: typeof id, landed: landedIds.filter(landed => landed !== undefined).at(-1) }).toEqual({
			id: "string",
			landed: id,
		});
		logger.debug(logMarker, { row: "id-scan" });
		const catalog = textOf({
			all: owner.getAll("all"),
			available: owner.getAvailable("all"),
			state: owner.getProviderDiscoveryState(anthropic),
			fresh: fx.make().getAll("all"),
		});
		const stored = storedText(fx.cacheDbPath);
		const log = logged.join("\n");
		const quoted = JSON.stringify(id);
		expect({
			controls: { stored: stored.includes(marker), catalog: catalog.includes(marker), log: log.includes(logMarker) },
			id: { stored: stored.includes(String(id)), catalog: catalog.includes(quoted), log: log.includes(quoted) },
		}).toEqual({
			controls: { stored: true, catalog: true, log: true },
			id: { stored: false, catalog: false, log: false },
		});
	}, 120_000);

	// A refresh that rewrites many stored lists logs which providers it rewrote. The names of stored lists at private
	// addresses hash the address and key, so the log names providers, never those list names. Eight built-in
	// providers at private gateways are listed in one online refresh. Control: the rewrite line is logged, and the
	// private list names are in the database. If this regresses, a debug log carries the names of private lists,
	// which other code can read back as a roster's identity.
	test("a refresh that rewrites many stored lists logs provider names, not private list names", async () => {
		const providers = ["anthropic", "openai", "xai", "mistral", "cerebras", "fireworks", "moonshot", "zai"];
		const gatewayOf = (provider: string) => `https://rewrite-log-${provider}.example.invalid/v1`;
		const logged: string[] = [];
		for (const level of ["debug", "info", "warn", "error"] as const) {
			const spy = spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				logged.push(textOf(args));
			});
			cleanup.push(() => spy.mockRestore());
		}
		const fx = await fixture("rewrite-log", async input => {
			const provider = providers.find(name => urlOf(input).startsWith(`${gatewayOf(name)}/models`));
			if (!provider) return new Response("", { status: 404 });
			return Response.json({
				object: "list",
				data: [{ id: `${provider}-rewrite-log-only`, object: "model", type: "model" }],
				has_more: false,
			});
		});
		fx.maskEnvKeys();
		const owner = fx.make();
		for (const provider of providers) {
			owner.registerProvider(
				provider,
				{ baseUrl: gatewayOf(provider), apiKey: `rewrite-log-${provider}-key` },
				"ext://model-registry-roster-publication-rewrite-log",
			);
		}
		await owner.refresh("online");
		const db = new Database(fx.cacheDbPath, { readonly: true });
		const locators = db
			.query<{ provider_id: string }, []>("SELECT provider_id FROM model_cache")
			.all()
			.map(row => row.provider_id)
			.filter(locator => providers.some(provider => locator.startsWith(`${provider}:`)));
		db.close();
		const rewrites = logged.filter(line => line.includes("rewrote many model cache rows"));
		expect({
			rewriteLogged: rewrites.length > 0,
			privateLists: locators.length > 5,
			logged: locators.filter(locator => rewrites.some(line => line.includes(locator))),
		}).toEqual({ rewriteLogged: true, privateLists: true, logged: [] });
	}, 120_000);

	// A configured entry's list is named by its key where the provider has a full-key helper (Verda does, so its entry
	// follows decision D1(a)). With a `!command` key whose run has not printed yet, the key is pending: the startup
	// read takes no list, and never the one an older release stored under the entry's old keyless name. Once the
	// command prints, the registry reads the list the key names, with no request: an earlier session's pass stored
	// it. With a literal key the startup read takes that list at once. If this regresses, a session started while a
	// key command runs offers an old list stored under no key, which may belong to another key.
	test.each([
		["a literal key", "literal"],
		["a held command key", "command"],
	] as const)(
		"a configured startup read takes no old keyless list while its key is pending: %s",
		async (_title, keyKind) => {
			const provider = "verda";
			const address = `https://seeded-configured-${keyKind}.example.invalid/v1`;
			const value = `seeded-configured-${keyKind}-key`;
			const current = `seeded-configured-${keyKind}-current`;
			const legacy = `seeded-configured-${keyKind}-legacy`;
			let requests = 0;
			const fx = await fixture(`seeded-${keyKind}`, async input => {
				if (!urlOf(input).startsWith(`${address}/models`)) return new Response("", { status: 404 });
				requests++;
				return Response.json({ data: [{ id: current }], has_more: false });
			});
			const held = heldKey(fx.dir, "seeded");
			configuredEntry(fx.modelsPath, provider, address, keyKind === "command" ? held.command : value);
			// An earlier session lists the entry once and stores its list.
			const earlier = fx.make();
			const pass = earlier.refreshDiscoverableProviders([provider], "online");
			if (keyKind === "command") held.release(value);
			await pass;
			expect({ requests, found: earlier.find(provider, current)?.id }).toEqual({ requests: 1, found: current });
			invalidateCommandConfig(held.command);
			// An older release stored the entry's list under its keyless name.
			if (keyKind === "command") {
				writeModelCache(
					`${provider}:openai-models-list-context-v10`,
					Date.now(),
					[testModel({ id: legacy, provider, baseUrl: address, api: "openai-completions" })],
					true,
					"",
					fx.cacheDbPath,
				);
			}
			const found = (registry: ModelRegistry) => [current, legacy].map(id => registry.find(provider, id)?.id);
			const owner = fx.make();
			const during = found(owner);
			if (keyKind === "command") held.release(value);
			await until(() => owner.find(provider, current) !== undefined);
			expect({ during: keyKind === "command" ? during[1] : during, after: found(owner), requests }).toEqual({
				during: keyKind === "command" ? undefined : [current, undefined],
				after: [current, undefined],
				requests: 1,
			});
		},
		120_000,
	);

	// The startup check that rules out a native judge may say "none" only from lists it has read. A configured entry
	// whose provider has a full-key helper (Verda) and whose `!command` key has not printed yet names no list: the
	// check must not rule a judge out, whether or not a list is stored. Once the key prints, a list with a native
	// judge (an earlier session stored it) keeps the judge in, and no stored list rules it out. Controls: a literal
	// key with no stored list rules the judge out, and with the judge's list keeps it in. If this regresses, a session
	// started while a key command runs skips the judge the user configured, and picks another model for the judge
	// role.
	test.each([
		["a literal key and no stored list", "literal", "cold"],
		["a literal key and a stored judge", "literal", "judge"],
		["a held command key and no stored list", "command", "cold"],
		["a held command key and a stored judge", "command", "judge"],
	] as const)(
		"the native-judge startup check proves no judge only from a read list: %s",
		async (_title, keyKind, stored) => {
			const provider = "verda";
			const address = `https://judge-configured-${keyKind}-${stored}.example.invalid/v1`;
			const value = `judge-configured-${keyKind}-key`;
			const listedId = `judge-configured-${keyKind}-listed`;
			const judge = `judge-configured-${keyKind}-judge`;
			const fx = await fixture(`judge-${keyKind}-${stored}`, async input =>
				urlOf(input).startsWith(`${address}/models`)
					? Response.json({ data: [{ id: listedId }], has_more: false })
					: new Response("", { status: 404 }),
			);
			fx.maskEnvKeys();
			const held = heldKey(fx.dir, "judge");
			configuredEntry(fx.modelsPath, provider, address, keyKind === "command" ? held.command : value);
			if (stored === "judge") {
				// An earlier session lists the entry once; its stored list then holds a native judge.
				const earlier = fx.make();
				const pass = earlier.refreshDiscoverableProviders([provider], "online");
				if (keyKind === "command") held.release(value);
				await pass;
				const locator = storedLocator(fx.cacheDbPath, listedId);
				expect(locator).toBeDefined();
				const row = buildModel({
					id: judge,
					name: "Configured Judge",
					provider,
					api: "typesafe",
					kind: "judge",
					baseUrl: address,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 1024,
				});
				writeModelCache(locator ?? "", Date.now(), [row], true, "", fx.cacheDbPath);
				invalidateCommandConfig(held.command);
			}
			const canRuleOut = (registry: ModelRegistry) => registry.canRuleOutNativeJudgeAtStartup(isJudgmentApi);
			const registry = fx.make();
			const during = await canRuleOut(registry);
			if (keyKind === "command") held.release(value);
			await until(() => keyKind === "literal" || held.reads() > (stored === "judge" ? 1 : 0));
			await authSettled(registry);
			let after = await canRuleOut(registry);
			// A key that printed and named no stored list rules the judge out once the registry has read it.
			const deadline = Date.now() + 10_000;
			while (!after && stored === "cold" && Date.now() < deadline) {
				await turns(1);
				after = await canRuleOut(registry);
			}
			expect({ during, after }).toEqual({
				during: keyKind === "literal" && stored === "cold",
				after: stored === "cold",
			});
		},
		120_000,
	);

	// The check that a startup role's model is not shadowed by another provider's model may say "none" only from lists
	// it has read. The role names anthropic, which has a key. OpenCode Go's stored list, named by its key, holds a
	// model with the role's id. With a `!command` key that has not printed yet the list is unknown, so the check must
	// not say "none"; once the key prints and the list is hydrated it names the collision. Controls: with a literal
	// key the hydrated check names the collision, and an id no list holds gets "none". If this regresses, a startup
	// role resolves to one provider while another provider's model with the same id would have shadowed it, so the
	// session runs a different model than the role names.
	test.each([
		["a literal key", "literal"],
		["a held command key", "command"],
	] as const)(
		"the startup role check proves no collision only from a read list: %s",
		async (_title, keyKind) => {
			const provider = "opencode-go";
			const value = `role-collision-${keyKind}-key`;
			const shared = `role-collision-${keyKind}-shared`;
			const fx = await fixture(`role-collision-${keyKind}`);
			fx.maskEnvKeys();
			fx.authStorage.keys.setRuntime(anthropic, `role-collision-${keyKind}-anthropic-key`);
			const held = heldKey(fx.dir, "role");
			fs.writeFileSync(
				fx.modelsPath,
				JSON.stringify({ providers: { [provider]: { apiKey: keyKind === "command" ? held.command : value } } }),
			);
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: value }), provider, shared);
			const registry = fx.make();
			const during = registry.hydratedStartupRoleBlocker(anthropic, new Set([shared]));
			if (keyKind === "command") held.release(value);
			await registry.hydrateCredentialScopedModelCaches(new Set([provider]));
			expect({
				during: keyKind === "literal" ? "not checked" : during,
				shared: registry.hydratedStartupRoleBlocker(anthropic, new Set([shared])),
				none: registry.hydratedStartupRoleBlocker(anthropic, new Set([`role-collision-${keyKind}-none`])),
			}).toEqual({ during: expect.anything(), shared: `collision:literal-id:${provider}`, none: undefined });
		},
		120_000,
	);

	// The stored startup catalog is keyed by the lists its inputs name. While a configured entry's `!command` key has
	// not printed, its list is unknown where the provider has a full-key helper (Verda), so a full read must not store
	// a startup catalog keyed as if the entry had no list. Control: with a literal key the same read stores one. If
	// this regresses, a later session can reuse a startup catalog that was built without the entry's list.
	test.each([
		["a literal key", "literal", 1],
		["a held command key", "command", 0],
	] as const)(
		"a full startup read stores no catalog while a configured key is pending: %s",
		async (_title, keyKind, catalogs) => {
			const provider = "verda";
			const address = `https://descriptor-configured-${keyKind}.example.invalid/v1`;
			const fx = await fixture(`descriptor-${keyKind}`);
			const held = heldKey(fx.dir, "descriptor");
			configuredEntry(fx.modelsPath, provider, address, keyKind === "command" ? held.command : "descriptor-key");
			fx.make().getAll();
			expect(composedCatalogs(fx.cacheDbPath)).toBe(catalogs);
		},
		120_000,
	);

	// The owner prepares a provider whose key only a `!command` prints: once the command prints, it reads the stored
	// list that key names. OpenCode Go's key is such a command, and the lists of two keys are stored. While the
	// command is held, a registration gives the provider another literal key; the command then prints the first key.
	// The preparation started under the first key belongs to an old generation: neither the owner, nor its mirror,
	// nor any batch the owner sends may offer the first key's row, and after a hydration the owner and the mirror
	// answer as a registry built with the new key. Control: a registration of the same key value keeps the
	// preparation's list, and both answer as a registry built with that key. Precondition, moved case: the owner's
	// preparation ran the held command once, so the row tests a preparation that existed. If this regresses, a
	// preparation that a key change made stale offers the old key's models under the new key.
	test.each([
		["another key is registered while the preparation is held", "moved"],
		["the same key is registered while the preparation is held", "same"],
	] as const)(
		"an offline preparation started under an old key publishes nothing after the key moves: %s",
		async (_title, change) => {
			const provider = "opencode-go";
			const scope = new Set([provider]);
			const source = "ext://model-registry-roster-publication-old-generation";
			const keys = [`old-generation-${change}-one`, `old-generation-${change}-two`];
			const ids = keys.map(key => `${key}-listed`);
			let requests = 0;
			const fx = await fixture(`old-generation-${change}`, async () => {
				requests++;
				return new Response("", { status: 404 });
			});
			const held = heldKey(fx.dir, "old-generation");
			fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [provider]: { apiKey: held.command } } }));
			for (const [index, apiKey] of keys.entries()) {
				storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey }), provider, ids[index]);
			}
			const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
			const owner = fx.make();
			const mirror = fx.mirrorOf(owner);
			const sent: string[] = [];
			const subscription = owner.subscribeMirror(batch => sent.push(JSON.stringify(batch)));
			cleanup.push(subscription.unsubscribe);
			const key = change === "moved" ? keys[1] : keys[0];
			owner.registerProvider(provider, { apiKey: key }, source);
			held.release(keys[0]);
			await until(() => held.reads() > 0);
			if (change === "moved") {
				expect(held.reads(), "precondition: the owner's preparation ran the held key command once").toBe(1);
			}
			await authSettled(owner);
			await Promise.resolve();
			const settled = { owner: found(owner)[0], mirror: found(mirror)[0] };
			// Oracle: a registry built with the registered key, after its hydration.
			const fresh = fx.make();
			fresh.registerProvider(provider, { apiKey: key }, source);
			await fresh.hydrateCredentialScopedModelCaches(scope);
			const expected = found(fresh);
			expect(expected).toEqual(change === "moved" ? [undefined, ids[1]] : [ids[0], undefined]);
			await owner.hydrateCredentialScopedModelCaches(scope);
			await Promise.resolve();
			expect({
				settled: change === "moved" ? settled : "not checked",
				sentOld: change === "moved" && sent.some(batch => batch.includes(JSON.stringify(ids[0]))),
				owner: found(owner),
				mirror: found(mirror),
				requests,
			}).toEqual({
				settled: change === "moved" ? { owner: undefined, mirror: undefined } : "not checked",
				sentOld: false,
				owner: expected,
				mirror: expected,
				requests: 0,
			});
		},
		120_000,
	);
});
