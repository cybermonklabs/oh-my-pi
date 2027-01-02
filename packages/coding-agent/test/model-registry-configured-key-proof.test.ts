import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import * as modelCache from "@oh-my-pi/pi-catalog/model-cache";
import { resolveEndpointModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { invalidateCommandConfig } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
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

/** The environment keys of the providers these rows use; each row starts with none of them set. */
const AUTH_ENV = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"LITELLM_API_KEY",
	"BIFROST_API_KEY",
	"OPENROUTER_API_KEY",
];

/** The id of the one model a list asked with `key` holds. */
const listed = (key: string) => `${key}-listed`;

/** The key a list request carries: its `x-api-key` header, else its bearer. */
function keyOf(request: Request): string {
	const apiKey = request.headers.get("x-api-key");
	if (apiKey) return apiKey;
	return (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
}

/** Lets `count` turns of the event loop run. */
async function turns(count: number): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Waits for the registry's auth re-resolution; a registry without that barrier gets event-loop turns instead. */
async function authSettled(registry: ModelRegistry): Promise<void> {
	if ("authSettled" in registry && typeof registry.authSettled === "function") await registry.authSettled();
	else await turns(20);
}

/** Every stored list in the cache database at `cacheDbPath`: its name and the ids of its rows. */
function storedRows(cacheDbPath: string): Map<string, string[]> {
	const rows = new Map<string, string[]>();
	if (!fs.existsSync(cacheDbPath)) return rows;
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const payloads = db
			.query<{ provider_id: string; models: string }, []>("SELECT provider_id, models FROM model_cache")
			.all();
		for (const row of payloads) {
			rows.set(
				row.provider_id,
				(JSON.parse(row.models) as { id: string }[]).map(model => model.id),
			);
		}
	} finally {
		db.close();
	}
	return rows;
}

/** The names of the stored lists that hold a row `id`. */
function listsHolding(cacheDbPath: string, id: string): string[] {
	return [...storedRows(cacheDbPath)].filter(([, ids]) => ids.includes(id)).map(([name]) => name);
}

/** Resolves once `count` rows wait for the cache writer, or once `settled` says the pass ended first. */
async function untilQueued(count: number, settled: () => boolean): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (modelCache.getModelCacheWriteStats().queuedWrites < count && !settled()) {
		if (Date.now() > deadline) throw new Error(`fewer than ${count} cache writes ever queued`);
		await turns(1);
	}
}

/** Each of `ids` that `registry` offers for `provider` (undefined for one it does not). */
function found(registry: ModelRegistry, provider: string, ids: readonly string[]): (string | undefined)[] {
	const offered = new Set(
		registry
			.getAll()
			.filter(model => model.provider === provider)
			.map(model => model.id),
	);
	return ids.map(id => (offered.has(id) ? id : undefined));
}

/** A `!command` value whose output a row sets, and whose next run it can hold. */
interface KeyCommand {
	/** The `!command` value. */
	command: string;
	/** Sets what a run that is not held prints. */
	print(value: string): void;
	/** Makes the next run claim the hold. */
	arm(): void;
	/** Resolves once the armed run has claimed the hold. */
	entered(): Promise<void>;
	/** Whether the armed run claims the hold within `ms` milliseconds. */
	claimed(ms: number): Promise<boolean>;
	/** Gives the held run `value` as its output. */
	release(value: string): Promise<void>;
	/** Frees a run still held when a row ends early. */
	drain(): void;
}

/**
 * A `!command` value that prints the text of its key file. Once armed, its next run claims a hold: it waits on a
 * FIFO until `release` writes that run's output.
 */
function keyCommand(dir: string): KeyCommand {
	const [keyFile, armFile, takenFile, holdFile] = ["key", "arm", "taken", "hold"].map(name => path.join(dir, name));
	if (Bun.spawnSync(["mkfifo", holdFile]).exitCode !== 0) throw new Error("mkfifo could not make the hold");
	fs.writeFileSync(keyFile, "");
	const [key, arm, taken, hold] = [keyFile, armFile, takenFile, holdFile].map(file => JSON.stringify(file));
	const script = [
		`const fs = require("node:fs");`,
		`let held = false;`,
		`try { fs.renameSync(${arm}, ${taken}); held = true; } catch {}`,
		`process.stdout.write(fs.readFileSync(held ? ${hold} : ${key}, "utf8"));`,
	].join(" ");
	/** Writes `value` to a run waiting on the hold; false when no run has it open. */
	const answer = (value: string): boolean => {
		let fd: number;
		try {
			fd = fs.openSync(holdFile, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENXIO") return false;
			throw error;
		}
		try {
			fs.writeSync(fd, value);
		} finally {
			fs.closeSync(fd);
		}
		return true;
	};
	const claimed = async (ms: number): Promise<boolean> => {
		const start = performance.now();
		while (!fs.existsSync(takenFile)) {
			if (performance.now() - start > ms) return false;
			await turns(1);
		}
		return true;
	};
	return {
		command: `!"${process.execPath}" -e '${script}'`,
		print: (value: string) => fs.writeFileSync(keyFile, value),
		arm: () => fs.writeFileSync(armFile, ""),
		claimed,
		async entered(): Promise<void> {
			if (!(await claimed(20_000))) throw new Error("the key command never started");
		},
		async release(value: string): Promise<void> {
			const start = performance.now();
			while (!answer(value)) {
				if (performance.now() - start > 20_000) throw new Error("the held key command never read its output");
				await turns(1);
			}
		},
		drain: () => {
			answer("");
		},
	};
}

describe("ModelRegistry configured key proof", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** One auth store, models file and model cache, and the registries a row builds on them. */
	async function fixture(name: string, fetch: FetchImpl = notFound) {
		for (const variable of AUTH_ENV) {
			const saved = process.env[variable];
			delete process.env[variable];
			cleanup.push(() => {
				if (saved === undefined) delete process.env[variable];
				else process.env[variable] = saved;
			});
		}
		const tempDir = TempDir.createSync(`@model-registry-configured-key-proof-${name}-`);
		cleanup.push(() => tempDir.remove().catch(() => {}));
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		cleanup.push(() => authStorage.close());
		const modelsPath = path.join(tempDir.path(), "models.json");
		const cacheDbPath = path.join(tempDir.path(), "models.db");
		const registries: ModelRegistry[] = [];
		cleanup.push(() => {
			for (const registry of registries) registry.dispose();
		});
		const make = () => {
			const registry = new ModelRegistry(authStorage, modelsPath, {
				settings: Settings.isolated(),
				cacheDbPath,
				fetch,
			});
			registries.push(registry);
			return registry;
		};
		let alone = 0;
		/**
		 * A registry on an auth store of its own over `file` (the row's models file by default) and the same cache: it
		 * sets that file's keys in its own store, and no key a row sets in another store reaches it.
		 */
		const makeAlone = async (file = modelsPath) => {
			const storage = await AuthStorage.create(path.join(tempDir.path(), `auth-alone-${++alone}.db`));
			cleanup.push(() => storage.close());
			const registry = new ModelRegistry(storage, file, {
				settings: Settings.isolated(),
				cacheDbPath,
				fetch,
			});
			registries.push(registry);
			return registry;
		};
		/** Writes `providers` as the models file. */
		const configure = (providers: Record<string, unknown>) =>
			fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
		/** A key command in the row's directory, freed when the row ends. */
		const command = () => {
			const key = keyCommand(tempDir.path());
			cleanup.push(key.drain);
			return key;
		};
		return { authStorage, modelsPath, cacheDbPath, tempDir, make, makeAlone, configure, command };
	}

	/** Restores the environment variable `name` when the row ends. */
	function keepEnv(name: string): void {
		const saved = process.env[name];
		cleanup.push(() => {
			if (saved === undefined) delete process.env[name];
			else process.env[name] = saved;
		});
	}

	/**
	 * Records the stored lists the model cache is asked to read, by name, from the registry and its managers alike.
	 * A reader the catalog under test does not export is not watched.
	 */
	function cacheReads() {
		const target = modelCache as unknown as Record<string, (...args: unknown[]) => unknown>;
		const spies = ["readModelCache", "readCacheForHeaderRestore", "readModelCaches"]
			.filter(name => typeof target[name] === "function")
			.map(name => spyOn(target, name));
		cleanup.push(() => {
			for (const spy of spies) spy.mockRestore();
		});
		return {
			names: (): string[] => spies.flatMap(spy => spy.mock.calls.flatMap(call => [call[0]].flat() as string[])),
			clear: () => {
				for (const spy of spies) spy.mockClear();
			},
		};
	}

	/** A fake endpoint at `origin` whose list names the key each request sends (`listed(key)`); `sent` records it. */
	function keyedLister(origin: string, sent: string[]): FetchImpl {
		return async (input, init) => {
			const request = toRequest(input, init);
			const url = new URL(request.url);
			if (url.origin !== origin || !url.pathname.endsWith("/models")) return new Response("", { status: 404 });
			const key = keyOf(request);
			sent.push(key);
			return Response.json({ data: [{ id: listed(key), type: "model" }], has_more: false });
		};
	}

	describe("a configured entry's key in force", () => {
		// The key in force for a configured entry is the one the auth store's config tier holds. A config key set there
		// outside the models file (B, on the same auth store, over the file's A) is the key the entry's pass sends, and
		// the list the pass stores is named by that key: a registry built on the file's key A (an auth store of its
		// own, the same models file and cache) offers none of B's rows. This holds for a keyed list (an explicit models
		// list of a full-key helper) and a pinned literal (a vendor-protocol entry). The same key set again lists and
		// keeps A's list for A (control). If this regresses, the pass sends B and stores B's rows under A's name, and
		// a later session on key A offers models only B may call.
		test.each([
			["an explicit models list, another config key is set", "explicit", "changed"],
			["an explicit models list, the same config key is set again", "explicit", "same"],
			["a vendor-protocol entry, another config key is set", "vendor", "changed"],
			["a vendor-protocol entry, the same config key is set again", "vendor", "same"],
		] as const)(
			"a configured pass stores its list under the key it sends: %s",
			async (_title, shape, step) => {
				const provider = shape === "explicit" ? "bifrost" : "team-relay";
				const origin = `https://${provider}-proof.example.invalid`;
				const keys = [`${provider}-config-a`, `${provider}-config-b`];
				const ids = keys.map(listed);
				const sent: string[] = [];
				const fx = await fixture(`configured-${shape}-${step}`, keyedLister(origin, sent));
				fx.configure({
					[provider]: {
						baseUrl: shape === "explicit" ? `${origin}/v1` : `${origin}/team`,
						api: "openai-completions",
						apiKey: keys[0],
						...(shape === "explicit" && { discovery: { type: "openai-models-list" } }),
					},
				});
				const owner = fx.make();
				const key = step === "changed" ? keys[1] : keys[0];
				fx.authStorage.keys.setConfig(provider, key);
				await authSettled(owner);
				await owner.refreshDiscoverableProviders([provider], "online");
				const fresh = await fx.makeAlone();
				expect({ sent, owner: found(owner, provider, ids), fresh: found(fresh, provider, ids) }).toEqual({
					sent: [key],
					owner: step === "changed" ? [undefined, ids[1]] : [ids[0], undefined],
					fresh: step === "changed" ? [undefined, undefined] : [ids[0], undefined],
				});
			},
			120_000,
		);

		// A configured entry's roster answers for the key in force. After its pass lands key A's list, a config key
		// set outside the models file (B, on the same auth store) is a key event that may move the roster: the
		// registry's copy of the configured key (A) does not show B. Once the owner settles the event it offers none
		// of A's rows, with no list request. This holds for a keyed list (an explicit models list of a full-key
		// helper) and a pinned literal (a vendor-protocol entry), whose binding no keyed slot covers. The same key set
		// again is no event, and A's rows stay (control). If this regresses, the owner keeps offering the models of a
		// key no request sends any more.
		test.each([
			["an explicit models list, another config key is set", "explicit", "changed"],
			["an explicit models list, the same config key is set again", "explicit", "same"],
			["a vendor-protocol entry, another config key is set", "vendor", "changed"],
			["a vendor-protocol entry, the same config key is set again", "vendor", "same"],
		] as const)(
			"a config key set outside the models file hides the configured list of the file's key: %s",
			async (_title, shape, step) => {
				const provider = shape === "explicit" ? "bifrost" : "team-relay";
				const origin = `https://${provider}-hidden.example.invalid`;
				const keys = [`${provider}-hidden-a`, `${provider}-hidden-b`];
				const ids = keys.map(listed);
				const sent: string[] = [];
				const fx = await fixture(`hidden-${shape}-${step}`, keyedLister(origin, sent));
				fx.configure({
					[provider]: {
						baseUrl: shape === "explicit" ? `${origin}/v1` : `${origin}/team`,
						api: "openai-completions",
						apiKey: keys[0],
						...(shape === "explicit" && { discovery: { type: "openai-models-list" } }),
					},
				});
				const owner = fx.make();
				await owner.refreshDiscoverableProviders([provider], "online");
				expect({ sent, found: found(owner, provider, ids) }).toEqual({
					sent: [keys[0]],
					found: [ids[0], undefined],
				});
				sent.length = 0;
				fx.authStorage.keys.setConfig(provider, step === "changed" ? keys[1] : keys[0]);
				await authSettled(owner);
				expect({ sent, found: found(owner, provider, ids) }).toEqual({
					sent: [],
					found: step === "changed" ? [undefined, undefined] : [ids[0], undefined],
				});
			},
			120_000,
		);

		// A configured pass resolves the key it sends once, before its first cache read, and checks after that await
		// that its entry, key and generation still hold. Input: an explicit models list whose configured key is a
		// `!command` printing A, with A's list stored by an earlier session and the command's output invalidated; the
		// pass's run of the command is held; a config key B is then set outside the models file; the held run prints
		// A. Expected: no read of A's stored list after the hold, no request with A, and B's list lands (a move found
		// in preparation runs under the new generation). With nothing moved the same pass reads A's list and lands A
		// (control: the read probe sees the read it must not see in the other arm). If this regresses, a pass reads the
		// list of a key its entry left, and its answer stands for a key no longer in force.
		test.each([
			["another config key is set while it resolves", "changed"],
			["nothing moves", "same"],
		] as const)(
			"a configured pass reads no list of a key its entry left while the key resolved: %s",
			async (_title, step) => {
				const provider = "bifrost";
				const origin = "https://bifrost-gate.example.invalid";
				const keys = ["bifrost-gate-a", "bifrost-gate-b"];
				const ids = keys.map(listed);
				const sent: string[] = [];
				const fx = await fixture(`gate-${step}`, keyedLister(origin, sent));
				const key = fx.command();
				key.print(keys[0]);
				fx.configure({
					[provider]: {
						baseUrl: `${origin}/v1`,
						api: "openai-completions",
						apiKey: key.command,
						discovery: { type: "openai-models-list" },
					},
				});
				const earlier = fx.make();
				await earlier.refreshDiscoverableProviders([provider], "online");
				earlier.dispose();
				const oldLists = listsHolding(fx.cacheDbPath, ids[0]);
				invalidateCommandConfig(key.command);
				const reads = cacheReads();
				key.arm();
				const owner = fx.make();
				const pass = owner.refreshDiscoverableProviders([provider], "online");
				await key.entered();
				reads.clear();
				sent.length = 0;
				if (step === "changed") fx.authStorage.keys.setConfig(provider, keys[1]);
				await key.release(keys[0]);
				await pass;
				await authSettled(owner);
				const oldReads = reads.names().filter(name => oldLists.includes(name));
				if (step === "same") {
					expect({
						stored: oldLists.length,
						read: oldReads.length > 0,
						found: found(owner, provider, ids),
					}).toEqual({
						stored: 1,
						read: true,
						found: [ids[0], undefined],
					});
					return;
				}
				expect({
					stored: oldLists.length,
					oldReads,
					sentA: sent.includes(keys[0]),
					found: found(owner, provider, ids),
				}).toEqual({ stored: 1, oldReads: [], sentA: false, found: [undefined, ids[1]] });
			},
			120_000,
		);

		// After a pass under the file's key A stored A's list, a config key B set outside the models file on the same
		// auth store is the key the next pass sends, and each key's list holds only its own rows: a registry on key A
		// (an auth store of its own, the same models file and cache) offers A's rows alone, and one on a models file
		// with key B offers B's rows alone. The same key set again leaves A's list as it was (control). If this
		// regresses, the pass after the change stores B's answer under A's name, and a later session on A offers it.
		test.each([
			["another config key is set", "changed"],
			["the same config key is set again", "same"],
		] as const)(
			"after a pass under the file's key, each key reads only its own configured list: %s",
			async (_title, step) => {
				const provider = "bifrost";
				const origin = "https://bifrost-each.example.invalid";
				const keys = ["bifrost-each-a", "bifrost-each-b"];
				const ids = keys.map(listed);
				const sent: string[] = [];
				const fx = await fixture(`each-${step}`, keyedLister(origin, sent));
				const entry = (apiKey: string) => ({
					[provider]: {
						baseUrl: `${origin}/v1`,
						api: "openai-completions",
						apiKey,
						discovery: { type: "openai-models-list", injectV1: false },
					},
				});
				const fileB = path.join(fx.tempDir.path(), "models-b.json");
				fs.writeFileSync(fileB, JSON.stringify({ providers: entry(keys[1]) }));
				fx.configure(entry(keys[0]));
				const owner = fx.make();
				await owner.refreshDiscoverableProviders([provider], "online");
				expect(found(await fx.makeAlone(), provider, ids)).toEqual([ids[0], undefined]);
				const key = step === "changed" ? keys[1] : keys[0];
				fx.authStorage.keys.setConfig(provider, key);
				await authSettled(owner);
				await owner.refreshDiscoverableProviders([provider], "online");
				const freshA = await fx.makeAlone();
				const freshB = await fx.makeAlone(fileB);
				expect({ sent, A: found(freshA, provider, ids), B: found(freshB, provider, ids) }).toEqual({
					sent: [keys[0], key],
					A: [ids[0], undefined],
					B: step === "changed" ? [undefined, ids[1]] : [undefined, undefined],
				});
			},
			120_000,
		);
	});

	describe("a redirected endpoint's pinned key", () => {
		// Anthropic at another address with a literal key A keeps A's literal list name only while A is the key its
		// listing sends. A config key B set outside the models file on the same auth store is sent instead, so B's
		// rows are not stored under A's name: a registry built on key A (an auth store of its own, the same models file
		// and cache) offers none of them. The same key set again keeps A's list for A (control). If this regresses,
		// the pinned list of key A holds the models key B listed, and a later session on A offers them.
		test.each([
			["another config key is set", "changed"],
			["the same config key is set again", "same"],
		] as const)(
			"a redirected Anthropic endpoint stores its list under the key it sends: %s",
			async (_title, step) => {
				const relay = "https://anthropic-pinned-proof.example.invalid";
				const keys = ["anthropic-pinned-a", "anthropic-pinned-b"];
				const ids = keys.map(listed);
				const sent: string[] = [];
				const fx = await fixture(`pinned-${step}`, keyedLister(relay, sent));
				fx.configure({ anthropic: { baseUrl: relay, apiKey: keys[0] } });
				/** Each of the rows' ids that `registry` offers for anthropic, of every kind. */
				const offered = (registry: ModelRegistry) => {
					const all = new Set(
						registry.getAvailableForProviders(new Set(["anthropic"]), "all").map(model => model.id),
					);
					return ids.map(id => (all.has(id) ? id : undefined));
				};
				const owner = fx.make();
				const key = step === "changed" ? keys[1] : keys[0];
				fx.authStorage.keys.setConfig("anthropic", key);
				await authSettled(owner);
				await owner.refreshProvider("anthropic", "online");
				const fresh = await fx.makeAlone();
				expect({ sent, owner: offered(owner), fresh: offered(fresh) }).toEqual({
					sent: [key],
					owner: step === "changed" ? [undefined, ids[1]] : [ids[0], undefined],
					fresh: step === "changed" ? [undefined, undefined] : [ids[0], undefined],
				});
			},
			120_000,
		);
	});

	describe("a pi-native gateway's pinned key", () => {
		const origin = "https://gateway-pinned-proof.example.invalid";
		const source = "ext://model-registry-configured-key-proof-gateway";

		// An OpenRouter pi-native gateway registered with a literal key A keeps A's literal list name only while A is
		// the key its listing sends. After A's pass, a config key B set outside registration on the same auth store is
		// the key the next pass sends, and B's rows are not stored under A's name: after an offline pass, a registry
		// registered with A (an auth store of its own, the same cache) offers A's rows alone, and one registered with B
		// offers none of A's rows. The same key set again keeps A's list for A (control). If this regresses, the
		// pinned list of key A holds B's models, and a later session on A offers them.
		test.each([
			["another config key is set", "changed"],
			["the same config key is set again", "same"],
		] as const)(
			"a gateway stores no list of a config key set later under its registration key's name: %s",
			async (_title, step) => {
				const provider = "openrouter";
				const keys = ["gateway-pinned-a", "gateway-pinned-b"];
				const ids = keys.map(listed);
				const sent: string[] = [];
				const fx = await fixture(`gateway-${step}`, async (input, init) => {
					const request = toRequest(input, init);
					if (!request.url.startsWith(`${origin}/v1/pi/models`)) return new Response("", { status: 404 });
					const key = keyOf(request);
					sent.push(key);
					const row = testModel({ id: listed(key), provider, baseUrl: origin, api: "openai-completions" });
					return Response.json({ models: [toPiNativeModelSpec(row)] });
				});
				const register = (registry: ModelRegistry, apiKey: string) =>
					registry.registerProvider(provider, { baseUrl: origin, apiKey, transport: "pi-native" }, source);
				const owner = fx.make();
				register(owner, keys[0]);
				await owner.refreshProvider(provider, "online");
				expect(found(owner, provider, ids)).toEqual([ids[0], undefined]);
				const key = step === "changed" ? keys[1] : keys[0];
				fx.authStorage.keys.setConfig(provider, key);
				await authSettled(owner);
				await owner.refreshProvider(provider, "online");
				const freshA = await fx.makeAlone();
				register(freshA, keys[0]);
				await freshA.refreshProvider(provider, "offline");
				const freshB = await fx.makeAlone();
				register(freshB, keys[1]);
				await freshB.refreshProvider(provider, "offline");
				expect({ sent, A: found(freshA, provider, ids), B: found(freshB, provider, ids)[0] }).toEqual({
					sent: [keys[0], key],
					A: [ids[0], undefined],
					B: undefined,
				});
			},
			120_000,
		);
	});

	describe("an extension fetcher's key in force", () => {
		const envName = "OMP_CONFIGURED_KEY_PROOF_FETCHER_KEY";
		const liteLlmBase = "http://localhost:4000/v1";
		const source = "ext://model-registry-configured-key-proof-fetcher";

		// An extension's fetcher is given the key in force, and its stored list is named by that same key. A config key
		// B set outside registration on the same auth store replaces the registration's key A (a literal, or an env name
		// whose value is A) in the config tier: the fetcher is called with B, the owner offers B's list, and a registry
		// built with the registration's key A (an auth store of its own, the same cache) reads none of B's rows in its
		// offline pass. The same key set again calls the fetcher with A, and A's list is read back (control). If this
		// regresses, the fetcher lists with a key no request sends, or stores another key's answer under A's name.
		test.each([
			["a literal registration key, another config key is set", "literal", "changed"],
			["an environment registration key, another config key is set", "env", "changed"],
			["a literal registration key, the same config key is set again", "literal", "same"],
		] as const)(
			"an extension fetcher lists and stores with the key in force: %s",
			async (_title, kind, step) => {
				keepEnv(envName);
				const keys = ["fetcher-config-a", "fetcher-config-b"];
				const ids = keys.map(listed);
				process.env[envName] = keys[0];
				const reference = kind === "env" ? envName : keys[0];
				const fx = await fixture(`fetcher-${kind}-${step}`);
				const asked: (string | undefined)[] = [];
				const register = (registry: ModelRegistry) =>
					registry.registerProvider(
						"litellm",
						{
							api: "openai-completions",
							baseUrl: liteLlmBase,
							apiKey: reference,
							fetchDynamicModels: async (apiKey: string | undefined) => {
								asked.push(apiKey);
								return [{ ...definition, id: listed(String(apiKey)) }];
							},
						},
						source,
					);
				const owner = fx.make();
				register(owner);
				const key = step === "changed" ? keys[1] : keys[0];
				fx.authStorage.keys.setConfig("litellm", step === "changed" ? keys[1] : reference);
				await authSettled(owner);
				await owner.refreshRuntimeProviders("online");
				const sent = [...asked];
				const fresh = await fx.makeAlone();
				register(fresh);
				await fresh.refreshRuntimeProviders("offline");
				expect({ sent, owner: found(owner, "litellm", ids), fresh: found(fresh, "litellm", ids) }).toEqual({
					sent: [key],
					owner: step === "changed" ? [undefined, ids[1]] : [ids[0], undefined],
					fresh: step === "changed" ? [undefined, undefined] : [ids[0], undefined],
				});
			},
			120_000,
		);

		// An Anthropic extension fetcher registered with key A lists A's rows. A config key B set outside registration
		// on the same auth store is then the key in force: the next online pass calls the fetcher with B, and the
		// owner offers what a registry registered with B (an auth store of its own, the same cache) offers after its
		// own pass. The same key set again calls the fetcher with A once more and keeps A's rows (control). If this
		// regresses, the fetcher keeps listing with a key no request sends after the change.
		test.each([
			["another config key is set", "changed"],
			["the same config key is set again", "same"],
		] as const)(
			"an extension fetcher warmed under its registration key lists with a config key set later: %s",
			async (_title, step) => {
				const provider = "anthropic";
				const keys = ["warm-fetcher-a", "warm-fetcher-b"];
				const ids = keys.map(listed);
				const fx = await fixture(`warm-fetcher-${step}`);
				const asked: (string | undefined)[] = [];
				const register = (registry: ModelRegistry, apiKey: string) =>
					registry.registerProvider(
						provider,
						{
							api: "anthropic-messages",
							baseUrl: "https://api.anthropic.com",
							apiKey,
							fetchDynamicModels: async (key: string | undefined) => {
								asked.push(key);
								return key ? [{ ...definition, id: listed(key) }] : [];
							},
						},
						`${source}-warm`,
					);
				const owner = fx.make();
				register(owner, keys[0]);
				await owner.refreshRuntimeProviders("online");
				expect({ asked, owner: found(owner, provider, ids) }).toEqual({
					asked: [keys[0]],
					owner: [ids[0], undefined],
				});
				const key = step === "changed" ? keys[1] : keys[0];
				fx.authStorage.keys.setConfig(provider, key);
				await authSettled(owner);
				await owner.refreshRuntimeProviders("online");
				const fresh = await fx.makeAlone();
				register(fresh, key);
				await fresh.refreshRuntimeProviders("online");
				const own = found(fresh, provider, ids);
				expect({ asked, own, owner: found(owner, provider, ids) }).toEqual({
					asked: [keys[0], key, key],
					own: step === "changed" ? [undefined, ids[1]] : [ids[0], undefined],
					owner: own,
				});
			},
			120_000,
		);
	});

	describe("a write's proof of a stored command key", () => {
		const liteLlmBase = "http://localhost:4000/v1";
		const source = "ext://model-registry-configured-key-proof-stored";

		/**
		 * A LiteLLM fetcher (Q) whose key is a stored API key reference to a `!command` (no configured key), and a
		 * configured provider (P) whose key is the same command. Q's pass lists `<key>-listed` with the command's
		 * output A, and its list's write waits behind another connection's write lock while `act` runs.
		 */
		async function storedShared(name: string, act: "peer" | "cache" | "unchanged") {
			const fx = await fixture(name);
			const key = fx.command();
			key.print("stored-shared-a");
			const oldList = resolveEndpointModelCacheProviderId("litellm", "runtime-v3", {
				baseUrl: liteLlmBase,
				apiKey: "",
				source,
			});
			modelCache.writeModelCache(
				oldList,
				Date.now(),
				[testModel({ id: "stored-shared-planted", provider: "litellm", baseUrl: liteLlmBase })],
				true,
				"",
				fx.cacheDbPath,
			);
			fx.configure({
				"stored-peer": {
					baseUrl: "https://stored-peer.example.invalid/v1",
					api: "openai-completions",
					apiKey: key.command,
					models: [{ id: "stored-peer-model" }],
				},
			});
			await fx.authStorage.credentials.set("litellm", { type: "api_key", key: key.command });
			const entered = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<void>();
			const owner = fx.make();
			owner.registerProvider(
				"litellm",
				{
					api: "openai-completions",
					baseUrl: liteLlmBase,
					fetchDynamicModels: async (apiKey: string | undefined) => {
						entered.resolve();
						await answer.promise;
						return [{ ...definition, id: listed(String(apiKey)) }];
					},
				},
				source,
			);
			const before = storedRows(fx.cacheDbPath).get(oldList);
			const blocker = new Database(fx.cacheDbPath);
			let queued = false;
			let held = false;
			try {
				let settled = false;
				const pass = owner.refreshRuntimeProviders("online").finally(() => {
					settled = true;
				});
				await Promise.race([entered.promise, pass]);
				blocker.run("BEGIN IMMEDIATE");
				const count = modelCache.getModelCacheWriteStats().queuedWrites;
				answer.resolve();
				await untilQueued(count + 1, () => settled);
				queued = modelCache.getModelCacheWriteStats().queuedWrites > count;
				if (act !== "unchanged") {
					// The command now prints B; its next run, the key re-check the invalidation starts, is held.
					key.print("stored-shared-b");
					key.arm();
					if (act === "peer") owner.invalidateCommandConfigs("stored-peer");
					else invalidateCommandConfig(key.command);
					// A registry without the key re-check seam runs the command again only in a later pass.
					held = "authSettled" in owner && (await key.claimed(10_000));
				}
				blocker.run("COMMIT");
				await pass;
			} finally {
				answer.resolve();
				if (blocker.inTransaction) blocker.run("ROLLBACK");
				blocker.close();
			}
			await turns(5);
			const result = {
				queued,
				held,
				landed: owner.find("litellm", listed("stored-shared-a"))?.id,
				stored: listsHolding(fx.cacheDbPath, listed("stored-shared-a")).length,
				oldList: storedRows(fx.cacheDbPath).get(oldList),
				before,
				// The registry re-checks a key whose command was invalidated (the key re-check seam).
				rechecks: "authSettled" in owner,
			};
			if (held) await key.release("stored-shared-b");
			await authSettled(owner);
			return result;
		}

		// Q's write of key A's list waits behind another connection's lock. Q's key is a stored reference to the
		// command, not a configured key. The command is invalidated through P, or through the command cache as the
		// MCP manager does it, and prints B; the key re-check that runs it again is held, and the lock is released
		// while B is still held. The write checks the command's generation the pass captured: it stores nothing, the
		// old list stays as it was, and Q offers none of A's rows, before B resolves. With the command unchanged, the
		// same write under the same lock lands (control). If this regresses, the models of a key the command no longer
		// gives are stored, retire the old list, and are offered after the lock clears.
		test.each([
			["invalidated through P", "peer"],
			["invalidated through the command cache", "cache"],
			["unchanged", "unchanged"],
		] as const)(
			"a queued write of a stored command key's old value lands nothing: %s",
			async (_title, act) => {
				const result = await storedShared(`stored-${act}`, act);
				if (act === "unchanged") {
					expect({ queued: result.queued, landed: result.landed, stored: result.stored }).toEqual({
						queued: true,
						landed: listed("stored-shared-a"),
						stored: 1,
					});
					return;
				}
				const { queued, held, landed, stored, oldList } = result;
				expect({ queued, held, landed, stored, oldList }).toEqual({
					queued: true,
					held: result.rechecks,
					landed: undefined,
					stored: 0,
					oldList: result.before,
				});
			},
			120_000,
		);
	});
});
