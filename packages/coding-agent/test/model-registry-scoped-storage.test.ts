import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { getModelCacheWriteStats, readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import {
	resolveEndpointModelCacheProviderId,
	resolveModelCacheProviderId,
	resolveOllamaModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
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
const unavailable = () => new Response("", { status: 503 });

/** The value of an `Authorization` header that carries `key`. */
const bearer = (key: string) => ["Bearer", key].join(" ");

/** A JWT-shaped token: the account it names is `sub`, and `iat` changes on each refresh. */
const loginToken = (sub: string, iat: number) =>
	`e30.${Buffer.from(JSON.stringify({ sub, iat })).toString("base64url")}.sig`;

/** A `!command` value that prints the content of `file`. */
function commandReading(file: string): string {
	const script = `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(file)}, "utf8"))`;
	return `!"${process.execPath}" -e '${script}'`;
}

/** Lets `count` turns of the event loop run. */
async function turns(count: number): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** One stored list, as the cache database holds it. */
interface StoredRow {
	ids: string[];
	updatedAt: number;
	authoritative: number;
	hash: string;
	freshness: { updatedAt: number; authoritative: number } | undefined;
}

/** Every stored list in the cache database at `cacheDbPath`, by the name it is stored under. */
function storedRows(cacheDbPath: string): Map<string, StoredRow> {
	const rows = new Map<string, StoredRow>();
	if (!fs.existsSync(cacheDbPath)) return rows;
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const payloads = db
			.query<
				{ provider_id: string; updated_at: number; authoritative: number; models_hash: string; models: string },
				[]
			>("SELECT provider_id, updated_at, authoritative, models_hash, models FROM model_cache")
			.all();
		const freshness = db
			.query<{ provider_id: string; updated_at: number; authoritative: number }, []>(
				"SELECT provider_id, updated_at, authoritative FROM model_cache_freshness",
			)
			.all();
		for (const row of payloads) {
			const side = freshness.find(entry => entry.provider_id === row.provider_id);
			rows.set(row.provider_id, {
				ids: (JSON.parse(row.models) as { id: string }[]).map(model => model.id),
				updatedAt: row.updated_at,
				authoritative: row.authoritative,
				hash: row.models_hash,
				freshness: side && { updatedAt: side.updated_at, authoritative: side.authoritative },
			});
		}
	} finally {
		db.close();
	}
	return rows;
}

/** The names of the stored lists that hold a row `id`. */
function listsHolding(cacheDbPath: string, id: string): string[] {
	return [...storedRows(cacheDbPath)].filter(([, row]) => row.ids.includes(id)).map(([name]) => name);
}

/** The names of the stored lists that belong to `provider` (its bare name or a name it leads). */
function listsOf(cacheDbPath: string, provider: string): string[] {
	return [...storedRows(cacheDbPath).keys()].filter(name => name === provider || name.startsWith(`${provider}:`));
}

/** The ids `registry` offers for `provider`. */
const offered = (registry: ModelRegistry, provider: string) =>
	registry
		.getAll()
		.filter(model => model.provider === provider)
		.map(model => model.id);

/** Resolves once `count` rows wait for the cache writer, or once `settled` says the pass ended first. */
async function untilQueued(count: number, settled: () => boolean): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (getModelCacheWriteStats().queuedWrites < count && !settled()) {
		if (Date.now() > deadline) throw new Error(`fewer than ${count} cache writes ever queued`);
		await turns(1);
	}
}

describe("ModelRegistry scoped storage", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** One auth store, models file and model cache, and the registries a row builds on them. */
	async function fixture(name: string, fetch: FetchImpl = notFound) {
		const tempDir = TempDir.createSync(`@model-registry-scoped-storage-${name}-`);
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
		/** Writes `providers` as the models file. */
		const configure = (providers: Record<string, unknown>) =>
			fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
		return { authStorage, modelsPath, cacheDbPath, tempDir, make, configure };
	}

	/** Restores the environment variable `name` when the row ends. */
	function keepEnv(name: string): void {
		const saved = process.env[name];
		cleanup.push(() => {
			if (saved === undefined) delete process.env[name];
			else process.env[name] = saved;
		});
	}

	describe("no list of another key (35)", () => {
		// A credential-named provider's stored list answers for the key that listed it. With key A's list stored and
		// no list stored for key B, a registry on key B offers none of A's rows: not from its offline read, not after
		// B's own request fails, and B's stored list holds none of them. The bundled models stay offered. The same key
		// A keeps its own list across a failed request (control). If this regresses, a new key is offered the models
		// of the previous key, which it may not be allowed to call, and its failed refresh stores them as its own.
		test.each([
			["LiteLLM", "another key", "litellm"],
			["LiteLLM", "the same key", "litellm"],
			["OpenCode Go", "another key", "opencode-go"],
			["OpenCode Go", "the same key", "opencode-go"],
		] as const)(
			"%s offers no other key's list when its own request fails: %s",
			async (_title, step, provider) => {
				const keys = ["scoped-fallback-key-a", "scoped-fallback-key-b"];
				const listed = "scoped-fallback-a-listed";
				let failing = false;
				const fx = await fixture(`fallback-${provider}`, async (input, init) => {
					const request = toRequest(input, init);
					const auth = request.headers.get("authorization");
					if (!auth || !new URL(request.url).pathname.endsWith("/models"))
						return new Response("", { status: 404 });
					if (failing || auth !== bearer(keys[0])) return unavailable();
					return Response.json({ data: [{ id: listed }] });
				});
				const bundled = getBundledModels(provider as Parameters<typeof getBundledModels>[0])[0]?.id;
				fx.authStorage.keys.setRuntime(provider, keys[0]);
				const lister = fx.make();
				await lister.refreshProvider(provider, "online");
				expect(lister.find(provider, listed)?.id).toBe(listed);
				const key = step === "another key" ? keys[1] : keys[0];
				fx.authStorage.keys.setRuntime(provider, key);
				failing = true;
				const restarted = fx.make();
				await restarted.hydrateCredentialScopedModelCaches(new Set([provider]));
				const hydrated = restarted.find(provider, listed)?.id;
				await restarted.refreshProvider(provider, "online");
				const afterFailure = restarted.find(provider, listed)?.id;
				const stored = readModelCache(
					resolveModelCacheProviderId(provider, { apiKey: key }),
					3_600_000,
					Date.now,
					fx.cacheDbPath,
				);
				if (step === "the same key") {
					expect({ hydrated, afterFailure }).toEqual({ hydrated: listed, afterFailure: listed });
					return;
				}
				expect({
					hydrated,
					afterFailure,
					storedHoldsA: stored?.models.some(model => model.id === listed) ?? false,
					bundled: bundled && restarted.find(provider, bundled)?.id,
				}).toEqual({ hydrated: undefined, afterFailure: undefined, storedHoldsA: false, bundled });
			},
			120_000,
		);
	});

	describe("the scope a listing's key proves (36)", () => {
		const envName = "OMP_SCOPED_STORAGE_FETCHER_KEY";
		const liteLlmBase = "http://localhost:4000/v1";

		/**
		 * An extension's fetcher for `provider`, whose key is `apiKey` and which lists the id `roster(key)` for the key
		 * it is called with.
		 */
		function fetcher(
			provider: string,
			baseUrl: string,
			asked: (string | undefined)[],
			roster: (key?: string) => string,
		) {
			const fetchDynamicModels = async (apiKey: string | undefined) => {
				asked.push(apiKey);
				return [{ ...definition, id: roster(apiKey) }];
			};
			return (registry: ModelRegistry, apiKey: string) =>
				registry.registerProvider(
					provider,
					{ api: "openai-completions", baseUrl, apiKey, fetchDynamicModels },
					`ext://model-registry-scoped-storage-${provider}`,
				);
		}

		// LiteLLM's stored list is named by the full key and the proxy address, so an extension's fetcher of LiteLLM
		// whose key is an env name or a `!command` lists under the key it is called with. After the value changes, a
		// registry built then offers none of the old value's rows before its online pass (its offline pass, which
		// resolves the key, reads only the list the new value names), and after it each value keeps its own list. The
		// same value after a restart reads its list with no request (control). If this regresses, a new LiteLLM
		// virtual key is offered the models the previous key may call.
		test.each([
			["the env value changed", "env", "changed"],
			["the env value unchanged", "env", "unchanged"],
			["the command output changed", "command", "changed"],
			["the command output unchanged", "command", "unchanged"],
		] as const)(
			"a LiteLLM fetcher names its list by the full key: %s",
			async (_title, source, step) => {
				keepEnv(envName);
				const fx = await fixture(`litellm-${source}-${step}`);
				const asked: (string | undefined)[] = [];
				const register = fetcher("litellm", liteLlmBase, asked, key => `${key}-listed`);
				const values = ["litellm-value-one", "litellm-value-two"];
				const ids = values.map(value => `${value}-listed`);
				const found = (registry: ModelRegistry) => ids.map(id => registry.find("litellm", id)?.id);
				const keyFile = path.join(fx.tempDir.path(), "key.txt");
				const reference = source === "env" ? envName : commandReading(keyFile);
				const setValue = (value: string) => {
					if (source === "env") process.env[envName] = value;
					else {
						fs.writeFileSync(keyFile, value);
						invalidateCommandConfig(reference);
					}
				};
				setValue(values[0]);
				const lister = fx.make();
				register(lister, reference);
				await lister.refreshRuntimeProviders("online");
				expect(asked).toEqual([values[0]]);
				// A registry built later, after the offline pass that reads its stored list.
				const restart = async () => {
					const registry = fx.make();
					register(registry, reference);
					await registry.refreshRuntimeProviders("offline");
					return registry;
				};
				if (step === "unchanged") {
					const restarted = await restart();
					expect({ found: found(restarted), asked }).toEqual({ found: [ids[0], undefined], asked: [values[0]] });
					return;
				}
				setValue(values[1]);
				const restarted = await restart();
				const cold = found(restarted);
				await restarted.refreshRuntimeProviders("online");
				const own = found(restarted);
				setValue(values[0]);
				const back = await restart();
				expect({ cold, own, back: found(back), asked }).toEqual({
					cold: [undefined, undefined],
					own: [undefined, ids[1]],
					back: [ids[0], undefined],
					asked: values,
				});
			},
			120_000,
		);

		// An OpenRouter entry whose key is a `!command` that has not run yet names its list by the key's value, which
		// only a pass resolves. Its first pass lists, offers the listed row and stores it under the list the value
		// names, which a registry built later reads with no request. If this regresses, the first pass of such an entry
		// lists nothing (the pass drops itself once its key resolves), or stores its list under a name no read takes.
		test("an entry whose key is a `!command` lists on its first pass", async () => {
			const listed = "acme/first-pass-listed";
			let asked = 0;
			const fx = await fixture("first-pass-command", async (input, init) => {
				if (!toRequest(input, init).url.startsWith("https://openrouter.ai/api/v1/models")) {
					return new Response("", { status: 404 });
				}
				asked++;
				return Response.json({
					data: [
						{
							id: listed,
							name: "First Pass Listed",
							context_length: 8192,
							supported_parameters: ["tools", "tool_choice"],
							pricing: { prompt: "0", completion: "0" },
							architecture: { modality: "text->text", input_modalities: ["text"] },
						},
					],
				});
			});
			const keyFile = path.join(fx.tempDir.path(), "key.txt");
			fs.writeFileSync(keyFile, "first-pass-key");
			fx.configure({
				openrouter: {
					baseUrl: "https://openrouter.ai/api/v1",
					api: "openai-completions",
					apiKey: commandReading(keyFile),
					discovery: { type: "openrouter" },
				},
			});
			const listing = fx.make();
			await listing.refreshDiscoverableProviders(["openrouter"], "online");
			const first = { offered: offered(listing, "openrouter").includes(listed), asked };
			const restarted = offered(fx.make(), "openrouter").includes(listed);
			expect({ first, restarted, asked }).toEqual({ first: { offered: true, asked: 1 }, restarted: true, asked: 1 });
		}, 120_000);

		// An entry whose key is a `!command` names its roster by the plan's list, which does not move while the command
		// runs again: after an invalidation its listed rows are hidden while the command reruns, and when it prints the
		// same value they come back with no list request. If this regresses (the plan names the list by the value the
		// command last printed), each invalidation moves the roster, and its rows are gone until the next pass.
		test("a `!command` key that prints the same value again keeps its entry's roster", async () => {
			const listed = "acme/same-value-listed";
			let asked = 0;
			const fx = await fixture("same-value-command", async (input, init) => {
				if (!toRequest(input, init).url.startsWith("https://openrouter.ai/api/v1/models")) {
					return new Response("", { status: 404 });
				}
				asked++;
				return Response.json({
					data: [
						{
							id: listed,
							name: "Same Value Listed",
							context_length: 8192,
							supported_parameters: ["tools", "tool_choice"],
							pricing: { prompt: "0", completion: "0" },
							architecture: { modality: "text->text", input_modalities: ["text"] },
						},
					],
				});
			});
			const keyFile = path.join(fx.tempDir.path(), "key.txt");
			fs.writeFileSync(keyFile, "same-value-key");
			fx.configure({
				openrouter: {
					baseUrl: "https://openrouter.ai/api/v1",
					api: "openai-completions",
					apiKey: commandReading(keyFile),
					discovery: { type: "openrouter" },
				},
			});
			const listing = fx.make();
			await listing.refreshDiscoverableProviders(["openrouter"], "online");
			const seen = () => ({ offered: offered(listing, "openrouter").includes(listed), asked });
			// Control: the first pass listed and offers the row.
			expect(seen()).toEqual({ offered: true, asked: 1 });
			listing.invalidateCommandConfigs("openrouter");
			// The key re-check runs the command again; a registry without that seam keeps the roster as it was.
			const settled = (listing as { authSettled?: () => Promise<void> }).authSettled;
			if (settled) await settled.call(listing);
			await turns(2);
			expect(seen()).toEqual({ offered: true, asked: 1 });
		}, 120_000);

		// Two LiteLLM virtual keys can name the same account subject and still list different models. Each full key
		// has its own stored list, for an extension's fetcher of LiteLLM and for LiteLLM's own manager: key B is offered
		// none of key A's rows before its pass, its pass lists its own, and key A then reads its own list again with no
		// request. If this regresses, two keys of one account share one list, and each is offered the other's models.
		test.each([
			["an extension's fetcher", "fetcher"],
			["LiteLLM's own manager", "native"],
		] as const)(
			"two LiteLLM keys of one account subject keep two lists: %s",
			async (_title, source) => {
				keepEnv(envName);
				const keys = [loginToken("litellm-subject", 1), loginToken("litellm-subject", 2)];
				const ids = ["litellm-subject-one-listed", "litellm-subject-two-listed"];
				const roster = (key?: string) => ids[keys.indexOf(key ?? "")] ?? "litellm-subject-unknown";
				const asked: (string | undefined)[] = [];
				const fx = await fixture(`litellm-subject-${source}`, async (input, init) => {
					const request = toRequest(input, init);
					const auth = request.headers.get("authorization");
					if (!auth || request.url !== `${liteLlmBase}/models`) return new Response("", { status: 404 });
					const key = keys.find(candidate => bearer(candidate) === auth);
					asked.push(key);
					return Response.json({ data: [{ id: roster(key) }] });
				});
				const found = (registry: ModelRegistry) => ids.map(id => registry.find("litellm", id)?.id);
				const register = fetcher("litellm", liteLlmBase, asked, roster);
				/** A registry on `key`, read as a restart reads it (offline) before any pass of its own. */
				const start = async (key: string) => {
					const registry = fx.make();
					if (source === "fetcher") {
						process.env[envName] = key;
						register(registry, envName);
					} else {
						fx.authStorage.keys.setRuntime("litellm", key);
						await registry.hydrateCredentialScopedModelCaches(new Set(["litellm"]));
					}
					return registry;
				};
				const list = (registry: ModelRegistry) =>
					source === "fetcher"
						? registry.refreshRuntimeProviders("online")
						: registry.refreshProvider("litellm", "online");
				await list(await start(keys[0]));
				expect(asked).toEqual([keys[0]]);
				const second = await start(keys[1]);
				const cold = found(second);
				await list(second);
				const own = found(second);
				const back = found(await start(keys[0]));
				expect({ cold, own, back, asked }).toEqual({
					cold: [undefined, undefined],
					own: [undefined, ids[1]],
					back: [ids[0], undefined],
					asked: keys,
				});
			},
			120_000,
		);

		// Anthropic has no helper that names a list by the full key, so an extension's fetcher of Anthropic whose key
		// is an env name or a `!command` keeps no stored list: a restart with the same value offers none of the last
		// pass's rows, lists again, and the cache holds none of them. A literal key is the key itself, so its list is
		// stored and a restart reads it with no request (control). If this regresses, a restart offers a key reference
		// the rows another value of it listed, with no way to tell the two values apart.
		test.each([
			["an env key", "env"],
			["a command key", "command"],
			["a literal key", "literal"],
		] as const)(
			"an Anthropic fetcher keeps no stored list for a key reference: %s",
			async (_title, source) => {
				keepEnv(envName);
				const fx = await fixture(`anthropic-${source}`);
				const asked: (string | undefined)[] = [];
				const listed = "anthropic-reference-listed";
				const register = fetcher("anthropic", "https://api.anthropic.com", asked, () => listed);
				const value = "anthropic-reference-value";
				const keyFile = path.join(fx.tempDir.path(), "key.txt");
				fs.writeFileSync(keyFile, value);
				process.env[envName] = value;
				const reference = source === "env" ? envName : source === "command" ? commandReading(keyFile) : value;
				const lister = fx.make();
				register(lister, reference);
				await lister.refreshRuntimeProviders("online");
				expect({ found: lister.find("anthropic", listed)?.id, asked }).toEqual({ found: listed, asked: [value] });
				const restarted = fx.make();
				register(restarted, reference);
				const cold = restarted.find("anthropic", listed)?.id;
				await restarted.refreshRuntimeProviders("online-if-uncached");
				const result = { cold, asked: asked.length, stored: listsHolding(fx.cacheDbPath, listed).length > 0 };
				if (source === "literal") expect(result).toEqual({ cold: listed, asked: 1, stored: true });
				else expect(result).toEqual({ cold: undefined, asked: 2, stored: false });
			},
			120_000,
		);
	});

	describe("the stored list of a reference-named source (38)", () => {
		const origin = "https://team-relay.example.invalid";
		const key = "team-relay-key";

		/**
		 * The entry for a custom provider at `baseUrl`: an explicit models list (`openai-models-list` with
		 * `injectV1: false`), or a vendor-protocol entry, whose list is asked the same way.
		 */
		const entry = (shape: "explicit" | "vendor", config: Record<string, unknown>) => ({
			api: "openai-completions",
			apiKey: key,
			...(shape === "explicit" && { discovery: { type: "openai-models-list", injectV1: false } }),
			...config,
		});

		/** A relay that lists `listed-<route>-<tenant>` at `/team/models` and `/team/v1/models`. */
		function relay(state: { failing: boolean; asked: string[] }): FetchImpl {
			return async (input, init) => {
				const request = toRequest(input, init);
				const url = new URL(request.url);
				if (url.origin !== origin || !url.pathname.endsWith("/models")) return new Response("", { status: 404 });
				state.asked.push(url.pathname);
				if (state.failing) return unavailable();
				const route = url.pathname === "/team/v1/models" ? "team-v1" : "team";
				return Response.json({ data: [{ id: `listed-${route}-${request.headers.get("x-tenant") ?? "none"}` }] });
			};
		}

		// With `injectV1: false` the address `/team` is asked at `/team/models` and `/team/v1` at `/team/v1/models`:
		// two lists, with the same key. An entry moved from one to the other offers none of the old list's rows after a
		// restart, cold and after a failed refresh (a 503 does not bring the old list back), and offers its own after
		// its pass. A literal tenant header changed with the address and key fixed is the same: the header shapes the
		// list. (A stored row that carried headers is offered at startup only when the entry sends its key as the
		// `Authorization` header, so the header arms set `authHeader`.) The same entry, unchanged, reads its stored list
		// with no request (control). If this regresses, a restart offers the rows another list answered, which the
		// moved entry's endpoint may not serve.
		test.each([
			["an explicit models list, /team to /team/v1", "explicit", "route", "moved"],
			["an explicit models list, the same route", "explicit", "route", "unchanged"],
			["an explicit models list, another literal tenant header", "explicit", "header", "moved"],
			["an explicit models list, the same literal tenant header", "explicit", "header", "unchanged"],
			["a vendor-protocol entry, /team to /team/v1", "vendor", "route", "moved"],
			["a vendor-protocol entry, the same route", "vendor", "route", "unchanged"],
			["a vendor-protocol entry, another literal tenant header", "vendor", "header", "moved"],
			["a vendor-protocol entry, the same literal tenant header", "vendor", "header", "unchanged"],
		] as const)(
			"a keyed entry reads only the list its route and headers give: %s",
			async (_title, shape, variant, step) => {
				// The explicit entry is of a provider with a full-key helper: a keyed configured non-vendor entry of a
				// provider without one keeps no stored list (decision D1(b)). A vendor-protocol entry keeps its literal
				// key.
				const provider = shape === "explicit" ? "bifrost" : "team-relay";
				const state = { failing: false, asked: [] as string[] };
				const fx = await fixture(`team-${shape}-${variant}-${step}`, relay(state));
				const first =
					variant === "route"
						? { baseUrl: `${origin}/team` }
						: { baseUrl: `${origin}/team`, authHeader: true, headers: { "x-tenant": "tenant-one" } };
				const second =
					variant === "route"
						? { baseUrl: `${origin}/team/v1` }
						: { baseUrl: `${origin}/team`, authHeader: true, headers: { "x-tenant": "tenant-two" } };
				const firstId = variant === "route" ? "listed-team-none" : "listed-team-tenant-one";
				const secondId = variant === "route" ? "listed-team-v1-none" : "listed-team-tenant-two";
				fx.configure({ [provider]: entry(shape, first) });
				const listing = fx.make();
				await listing.refreshDiscoverableProviders([provider], "online");
				expect(offered(listing, provider)).toEqual([firstId]);
				state.asked.length = 0;
				if (step === "unchanged") {
					expect({ rows: offered(fx.make(), provider), asked: state.asked }).toEqual({
						rows: [firstId],
						asked: [],
					});
					return;
				}
				fx.configure({ [provider]: entry(shape, second) });
				const restarted = fx.make();
				const cold = offered(restarted, provider).includes(firstId);
				state.failing = true;
				await restarted.refreshDiscoverableProviders([provider], "online");
				const afterFailure = offered(restarted, provider).includes(firstId);
				state.failing = false;
				await restarted.refreshDiscoverableProviders([provider], "online");
				expect({ cold, afterFailure, own: offered(restarted, provider) }).toEqual({
					cold: false,
					afterFailure: false,
					own: [secondId],
				});
			},
			120_000,
		);

		// A vendor-protocol entry with a literal key A moves to a new stored list. The list it read before the move may
		// hold another key's answer (written while another key shadowed A), so the old name is not read: with B's row
		// planted under A's old list, a registry on A offers none of it before A's pass. A's pass, then B's pass on the
		// same entry, leave A's new list whole: a registry on A again reads A's rows alone with no request. If this
		// regresses, a pinned key is offered the rows another key listed.
		test("a pinned key reads its new list, never the old one another key may have written", async () => {
			const provider = "team-pinned";
			const baseUrl = `${origin}/team`;
			const keys = ["team-pinned-key-a", "team-pinned-key-b"];
			const asked: string[] = [];
			const fx = await fixture("team-pinned", async (input, init) => {
				const request = toRequest(input, init);
				if (request.url !== `${baseUrl}/models`) return new Response("", { status: 404 });
				const auth = request.headers.get("authorization") ?? "";
				asked.push(auth);
				const listed = auth === bearer(keys[0]) ? "team-pinned-a-listed" : "team-pinned-b-listed";
				return Response.json({ data: [{ id: listed }] });
			});
			const oldList = resolveEndpointModelCacheProviderId(
				`${provider}:openai-models-list-bare-context-v10`,
				"vendor-openai-completions-v1",
				{ baseUrl, apiKey: keys[0] },
			);
			writeModelCache(
				oldList,
				Date.now(),
				[testModel({ id: "team-pinned-b-planted", provider, baseUrl, api: "openai-completions" })],
				true,
				"",
				fx.cacheDbPath,
			);
			const onKey = (apiKey: string) => fx.configure({ [provider]: { baseUrl, api: "openai-completions", apiKey } });
			onKey(keys[0]);
			const pinned = fx.make();
			const cold = offered(pinned, provider);
			await pinned.refreshDiscoverableProviders([provider], "online");
			onKey(keys[1]);
			await fx.make().refreshDiscoverableProviders([provider], "online");
			onKey(keys[0]);
			asked.length = 0;
			const back = offered(fx.make(), provider);
			expect({ cold, back, asked }).toEqual({ cold: [], back: ["team-pinned-a-listed"], asked: [] });
		}, 120_000);
	});

	describe("a configured entry's key (42)", () => {
		// A configured entry that sends a key keeps a stored list only where a scope proves that key (decision D1): a
		// custom proxy whose provider has no full-key helper reads and writes none, so a restart with the same key
		// offers none of the last pass's rows, lists again, and the cache holds none of them. A keyless entry is named
		// by its listing inputs alone, so a restart reads its list with no request (control). If this regresses, a
		// proxy's list answers for every key sent to it, another account's included.
		test.each([
			["a keyed entry", "keyed"],
			["a keyless entry", "keyless"],
		] as const)(
			"a keyed proxy without a full-key helper keeps no stored list across a restart: %s",
			async (_title, shape) => {
				const provider = `custom-proxy-${shape}`;
				const baseUrl = `https://custom-proxy-${shape}.example.invalid/v1`;
				const listed = `custom-proxy-${shape}-listed`;
				let asked = 0;
				const fx = await fixture(`custom-proxy-${shape}`, async (input, init) => {
					if (!toRequest(input, init).url.startsWith(`${baseUrl}/models`))
						return new Response("", { status: 404 });
					asked++;
					return Response.json({ data: [{ id: listed }] });
				});
				fx.configure({
					[provider]: {
						baseUrl,
						api: "openai-completions",
						...(shape === "keyed" ? { apiKey: "custom-proxy-key" } : { auth: "none" }),
						discovery: { type: "openai-models-list" },
					},
				});
				const listing = fx.make();
				await listing.refreshDiscoverableProviders([provider], "online");
				expect({ found: offered(listing, provider), asked }).toEqual({ found: [listed], asked: 1 });
				const restarted = fx.make();
				const cold = offered(restarted, provider).includes(listed);
				await restarted.refreshDiscoverableProviders([provider], "online-if-uncached");
				const result = { cold, asked, stored: listsHolding(fx.cacheDbPath, listed).length > 0 };
				if (shape === "keyless") expect(result).toEqual({ cold: true, asked: 1, stored: true });
				else expect(result).toEqual({ cold: false, asked: 2, stored: false });
			},
			120_000,
		);
	});

	describe("a listing with a dynamic header (39)", () => {
		const envName = "OMP_SCOPED_STORAGE_TENANT";
		const origin = "https://tenant-relay.example.invalid";

		// A header whose value comes from the environment or a `!command` changes what the list answers without any
		// change to the configuration, so its list is never stored or read: after the value changes, a registry offers
		// none of the old value's rows, cold and after a failed refresh, and its pass offers the new value's rows. The
		// cache holds no list for the entry at any point, for a keyed vendor-protocol entry and for a keyless models
		// list. (The keyed entry sends its key as the `Authorization` header, so its stored rows, which carried
		// headers, can be offered at startup.) A literal header value has its list stored (control), and the keyed
		// entry reads it after a restart with no request. If this regresses, a session offers the rows another header
		// value (another tenant) listed.
		test.each([
			["a keyed vendor-protocol entry, an env header", "keyed", "env"],
			["a keyed vendor-protocol entry, a command header", "keyed", "command"],
			["a keyed vendor-protocol entry, a literal header", "keyed", "literal"],
			["a keyless models list, an env header", "keyless", "env"],
			["a keyless models list, a command header", "keyless", "command"],
			["a keyless models list, a literal header", "keyless", "literal"],
		] as const)(
			"a dynamic header leaves the list unstored: %s",
			async (_title, shape, source) => {
				keepEnv(envName);
				const provider = `tenant-${shape}`;
				const baseUrl = `${origin}/v1`;
				let failing = false;
				const asked: string[] = [];
				const fx = await fixture(`tenant-${shape}-${source}`, async (input, init) => {
					const request = toRequest(input, init);
					if (request.url !== `${baseUrl}/models`) return new Response("", { status: 404 });
					asked.push(request.headers.get("x-tenant") ?? "none");
					if (failing) return unavailable();
					return Response.json({ data: [{ id: `listed-${request.headers.get("x-tenant") ?? "none"}` }] });
				});
				const tenantFile = path.join(fx.tempDir.path(), "tenant.txt");
				const value = source === "env" ? envName : source === "command" ? commandReading(tenantFile) : "tenant-one";
				const setTenant = (tenant: string) => {
					process.env[envName] = tenant;
					fs.writeFileSync(tenantFile, tenant);
					if (source === "command") invalidateCommandConfig(value);
				};
				setTenant("tenant-one");
				fx.configure({
					[provider]: {
						baseUrl,
						api: "openai-completions",
						headers: { "x-tenant": value },
						...(shape === "keyed"
							? { apiKey: "tenant-relay-key", authHeader: true }
							: { auth: "none", discovery: { type: "openai-models-list" } }),
					},
				});
				const lister = fx.make();
				await lister.refreshDiscoverableProviders([provider], "online");
				expect(offered(lister, provider)).toEqual(["listed-tenant-one"]);
				const storedFirst = listsOf(fx.cacheDbPath, provider);
				asked.length = 0;
				if (source === "literal") {
					const rows = offered(fx.make(), provider);
					expect({ rows: shape === "keyed" ? rows : undefined, asked, stored: storedFirst.length }).toEqual({
						rows: shape === "keyed" ? ["listed-tenant-one"] : undefined,
						asked: [],
						stored: 1,
					});
					return;
				}
				setTenant("tenant-two");
				const restarted = fx.make();
				const cold = offered(restarted, provider).includes("listed-tenant-one");
				failing = true;
				await restarted.refreshDiscoverableProviders([provider], "online");
				const afterFailure = offered(restarted, provider).includes("listed-tenant-one");
				failing = false;
				await restarted.refreshDiscoverableProviders([provider], "online");
				expect({
					cold,
					afterFailure,
					own: offered(restarted, provider),
					storedFirst,
					storedLast: listsOf(fx.cacheDbPath, provider),
				}).toEqual({
					cold: false,
					afterFailure: false,
					own: ["listed-tenant-two"],
					storedFirst: [],
					storedLast: [],
				});
			},
			120_000,
		);
	});

	describe("a source with no stored list (40)", () => {
		const envName = "OMP_SCOPED_STORAGE_RELAY_KEY";
		const relay = "https://anthropic-relay.example.invalid";

		// Anthropic at another address, with its key given as an env name, has no stored list (no helper names a list
		// by the full key). A list planted under the name the registry used before, authoritative and fresh, is not
		// read: the registry offers none of its rows and keeps offering the bundled Anthropic models (an endpoint's
		// list, read as its roster, would stop offering them), before and after a failed refresh, and the refresh
		// writes nothing to the cache. An empty answer writes nothing either. A literal key's own list is stored and
		// offered after a restart with no request (control). If this regresses, a list no current key proves hides the
		// bundled models and stands in for the endpoint's answer.
		test.each([
			["a failed refresh", "failed"],
			["an empty answer", "empty"],
			["a literal key's own list", "literal"],
		] as const)(
			"a planted list of a key reference is not read or written: %s",
			async (_title, step) => {
				keepEnv(envName);
				const asked: string[] = [];
				const fx = await fixture(`relay-${step}`, async (input, init) => {
					const request = toRequest(input, init);
					if (!request.url.startsWith(`${relay}/v1/models`)) return new Response("", { status: 404 });
					asked.push(request.url);
					if (step === "failed") return unavailable();
					const data = step === "empty" ? [] : [{ id: "relay-literal-listed", type: "model" }];
					return Response.json({ data, has_more: false });
				});
				const bundled =
					getBundledModels("anthropic").find(model => model.id === "claude-opus-4-5")?.id ??
					getBundledModels("anthropic")[0]?.id;
				process.env[envName] = "relay-env-key";
				const apiKey = step === "literal" ? "relay-literal-key" : envName;
				fx.configure({ anthropic: { baseUrl: relay, apiKey } });
				/** The ids `registry` offers for anthropic, of every kind. */
				const offeredIds = (registry: ModelRegistry) =>
					registry.getAvailableForProviders(new Set(["anthropic"]), "all").map(model => model.id);
				if (step === "literal") {
					await fx.make().refreshProvider("anthropic", "online");
					asked.length = 0;
					const restarted = fx.make();
					expect({ listed: offeredIds(restarted).includes("relay-literal-listed"), asked }).toEqual({
						listed: true,
						asked: [],
					});
					return;
				}
				const oldList = resolveEndpointModelCacheProviderId(
					resolveModelCacheProviderId("anthropic", { baseUrl: relay }),
					"endpoint-v3",
					{ baseUrl: relay, apiKey },
				);
				writeModelCache(
					oldList,
					Date.now(),
					[testModel({ id: "relay-planted", provider: "anthropic", baseUrl: relay, api: "anthropic-messages" })],
					true,
					"",
					fx.cacheDbPath,
				);
				const before = storedRows(fx.cacheDbPath);
				const registry = fx.make();
				const answers = () => {
					const ids = offeredIds(registry);
					return {
						planted: ids.includes("relay-planted"),
						bundled: bundled !== undefined && ids.includes(bundled),
					};
				};
				const cold = answers();
				await registry.refreshProvider("anthropic", "online");
				const after = answers();
				const expected = { planted: false, bundled: true };
				expect({
					asked: asked.length,
					cold,
					after: step === "failed" ? after : after.planted,
					stored: storedRows(fx.cacheDbPath),
				}).toEqual({
					asked: 1,
					cold: expected,
					after: step === "failed" ? expected : false,
					stored: before,
				});
			},
			120_000,
		);
	});

	describe("retiring an old list (45)", () => {
		const provider = "retire-entry";
		const baseUrl = "https://retire-entry.example.invalid/v1";
		const oldList = `${provider}:openai-models-list-context-v10`;
		const adjacent = `${oldList}:adjacent`;

		/** Stores `id` as the only row of the list `name`. */
		const plant = (cacheDbPath: string, name: string, id: string) =>
			writeModelCache(
				name,
				Date.now(),
				[testModel({ id, provider, baseUrl, api: "openai-completions" })],
				true,
				"",
				cacheDbPath,
			);

		/** A keyless models-list entry at `baseUrl`, whose endpoint lists `retire-listed` unless told to fail. */
		async function retireFixture(
			name: string,
			state: { failing: boolean; asked: number; entered?: () => void; hold?: Promise<void> },
		) {
			const fx = await fixture(name, async (input, init) => {
				if (toRequest(input, init).url !== `${baseUrl}/models`) return new Response("", { status: 404 });
				state.asked++;
				state.entered?.();
				await state.hold;
				if (state.failing) return unavailable();
				return Response.json({ data: [{ id: "retire-listed" }] });
			});
			fx.configure({
				[provider]: { baseUrl, api: "openai-completions", auth: "none", discovery: { type: "openai-models-list" } },
			});
			plant(fx.cacheDbPath, oldList, "retire-planted");
			plant(fx.cacheDbPath, adjacent, "retire-adjacent");
			return fx;
		}

		// The entry's list before this change is stored under a name only this entry read. A successful pass stores
		// the current list and removes that exact old name in the same write, so no later reader finds it, in this
		// process or another: a registry built then offers none of the old rows before its pass, asks the endpoint
		// even though the old list is fresh, and after its pass the old name is gone while a name that only starts
		// with it stays. A pass whose list equals the stored one removes an old name that came back. If this
		// regresses, the old list stays readable after the upgrade, or a write removes lists it does not own.
		test.each([
			["a pass that stores a new list", "new"],
			["a pass whose list equals the stored one", "equal"],
		] as const)(
			"a successful pass retires the entry's exact old list: %s",
			async (_title, step) => {
				const state = { failing: false, asked: 0 };
				const fx = await retireFixture(`retire-${step}`, state);
				const registry = fx.make();
				const cold = offered(registry, provider).includes("retire-planted");
				if (step === "equal") {
					await registry.refreshDiscoverableProviders([provider], "online");
					plant(fx.cacheDbPath, oldList, "retire-planted");
				}
				// A read in this process before the write, which the write must not leave answering.
				readModelCache(oldList, 3_600_000, Date.now, fx.cacheDbPath);
				await registry.refreshDiscoverableProviders([provider], step === "equal" ? "online" : "online-if-uncached");
				const rows = storedRows(fx.cacheDbPath);
				expect({
					cold,
					asked: state.asked,
					offered: offered(registry, provider),
					old: rows.get(oldList)?.ids,
					read: readModelCache(oldList, 3_600_000, Date.now, fx.cacheDbPath)?.models.map(model => model.id),
					adjacent: rows.get(adjacent)?.ids,
				}).toEqual({
					cold: false,
					asked: step === "equal" ? 2 : 1,
					offered: ["retire-listed"],
					old: undefined,
					read: undefined,
					adjacent: ["retire-adjacent"],
				});
			},
			120_000,
		);

		// Only a successful listing retires the old list. A failed pass, whose write re-stores what it had, and a pass
		// whose entry moves while its answer is held, which stores nothing, leave the old list exactly as it was. If
		// this regresses, a failed or abandoned refresh removes the only list a reader of the old name has.
		test.each([
			["a failed pass", "failed"],
			["a pass whose entry moves while its answer is held", "moved"],
		] as const)(
			"a pass that stores no answer of its own leaves the old list: %s",
			async (_title, step) => {
				const hold = Promise.withResolvers<void>();
				const entered = Promise.withResolvers<void>();
				const state = {
					failing: step === "failed",
					asked: 0,
					entered: entered.resolve,
					hold: step === "moved" ? hold.promise : undefined,
				};
				const fx = await retireFixture(`retire-kept-${step}`, state);
				const before = storedRows(fx.cacheDbPath).get(oldList);
				const registry = fx.make();
				const pass = registry.refreshDiscoverableProviders([provider], "online");
				if (step === "moved") {
					try {
						await Promise.race([entered.promise, pass]);
						fx.configure({
							[provider]: {
								baseUrl: "https://retire-moved.example.invalid/v1",
								api: "openai-completions",
								auth: "none",
								discovery: { type: "openai-models-list" },
							},
						});
						await registry.refresh("offline");
					} finally {
						hold.resolve();
					}
				}
				await pass;
				const rows = storedRows(fx.cacheDbPath);
				expect({ asked: state.asked, old: rows.get(oldList), adjacent: rows.has(adjacent) }).toEqual({
					asked: 1,
					old: before,
					adjacent: true,
				});
			},
			120_000,
		);

		// A pass whose write waits behind another connection's write lock changes nothing while it waits: the old list
		// reads as it was. Once the lock is released, the write lands and retires the old list. If this regresses, a
		// reader sees the old list gone before the new one is stored, or the old list outlives the write.
		test("a write waiting behind a lock leaves the old list until it lands, then retires it", async () => {
			const state = { failing: false, asked: 0 };
			const fx = await retireFixture("retire-locked", state);
			const before = storedRows(fx.cacheDbPath).get(oldList);
			const registry = fx.make();
			const blocker = new Database(fx.cacheDbPath);
			let whileWaiting: string[] | undefined;
			let queuedUnderLock = false;
			try {
				blocker.run("BEGIN IMMEDIATE");
				const queued = getModelCacheWriteStats().queuedWrites;
				let settled = false;
				const pass = registry.refreshDiscoverableProviders([provider], "online").finally(() => {
					settled = true;
				});
				await untilQueued(queued + 1, () => settled);
				queuedUnderLock = getModelCacheWriteStats().queuedWrites > queued;
				const row = blocker
					.query<{ models: string }, [string]>("SELECT models FROM model_cache WHERE provider_id = ?")
					.get(oldList);
				whileWaiting = row ? (JSON.parse(row.models) as { id: string }[]).map(model => model.id) : undefined;
				blocker.run("COMMIT");
				await pass;
			} finally {
				if (blocker.inTransaction) blocker.run("ROLLBACK");
				blocker.close();
			}
			const after = storedRows(fx.cacheDbPath).get(oldList)?.ids;
			expect({ queuedUnderLock, whileWaiting, after }).toEqual({
				queuedUnderLock: true,
				whileWaiting: before?.ids,
				after: undefined,
			});
		}, 120_000);
	});

	describe("shared stored lists (47)", () => {
		const relay = "https://shared-relay.example.invalid/api/v1";
		const savedOllama = ["OLLAMA_BASE_URL", "OLLAMA_HOST"] as const;

		// Some stored names are read by more than one source. An explicit OpenRouter-backed entry on `anthropic` stored
		// its list under the bare name `anthropic`, which Anthropic's own manager still reads; the implicit Ollama
		// entry reads Ollama's address-named list. After such an entry refreshes, a registry without the entry (the
		// native reader) still finds the list it had. If this regresses, configuring and then removing an entry
		// deletes the native provider's stored models.
		test.each([
			["the bare anthropic list", "anthropic"],
			["the native Ollama list", "ollama"],
		] as const)(
			"an entry's refresh leaves a list the native reader shares: %s",
			async (_title, provider) => {
				for (const name of savedOllama) {
					keepEnv(name);
					delete process.env[name];
				}
				let asked = 0;
				const fx = await fixture(`shared-${provider}`, async (input, init) => {
					if (!toRequest(input, init).url.startsWith("https://openrouter.ai/api/v1/models")) {
						return new Response("", { status: 404 });
					}
					asked++;
					return Response.json({
						data: [
							{
								id: "acme/shared-relay-listed",
								name: "Shared Relay Listed",
								context_length: 8192,
								supported_parameters: ["tools", "tool_choice"],
								pricing: { prompt: "0", completion: "0" },
								architecture: { modality: "text->text", input_modalities: ["text"] },
							},
						],
					});
				});
				const kept = `${provider}-native-kept`;
				const nativeList = provider === "anthropic" ? "anthropic" : resolveOllamaModelCacheProviderId("ollama");
				writeModelCache(
					nativeList,
					Date.now(),
					[
						testModel(
							provider === "anthropic"
								? { id: kept, provider, baseUrl: "https://api.anthropic.com", api: "anthropic-messages" }
								: { id: kept, provider, baseUrl: "http://127.0.0.1:11434", api: "openai-responses" },
						),
					],
					true,
					"",
					fx.cacheDbPath,
				);
				fx.configure({
					[provider]: {
						baseUrl: relay,
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openrouter" },
					},
				});
				await fx.make().refreshDiscoverableProviders([provider], "online");
				fx.configure({});
				if (provider === "anthropic") fx.authStorage.keys.setRuntime(provider, "shared-native-key");
				const native = fx.make();
				expect({
					asked,
					found: native.find(provider, kept)?.id,
					stored: storedRows(fx.cacheDbPath).get(nativeList)?.ids,
				}).toEqual({
					asked: 1,
					found: kept,
					stored: [kept],
				});
			},
			120_000,
		);
	});

	describe("a write's proof (48)", () => {
		const liteLlmBase = "http://localhost:4000/v1";
		const source = "ext://model-registry-scoped-storage-proof";

		/**
		 * A LiteLLM fetcher (Q) and a custom provider (P) that share one `!command` key. Q's pass lists
		 * `<key>-listed`, and its list's write waits behind another connection's write lock while the row acts.
		 */
		async function sharedCommand(name: string, act: (owner: ModelRegistry, command: string, file: string) => void) {
			const fx = await fixture(name);
			const keyFile = path.join(fx.tempDir.path(), "key.txt");
			const command = commandReading(keyFile);
			fs.writeFileSync(keyFile, "proof-key-a");
			const oldList = resolveEndpointModelCacheProviderId("litellm", "runtime-v3", {
				baseUrl: liteLlmBase,
				apiKey: command,
				source,
			});
			writeModelCache(
				oldList,
				Date.now(),
				[testModel({ id: "proof-planted", provider: "litellm", baseUrl: liteLlmBase })],
				true,
				"",
				fx.cacheDbPath,
			);
			fx.configure({
				"proof-peer": {
					baseUrl: "https://proof-peer.example.invalid/v1",
					api: "openai-completions",
					apiKey: command,
					models: [{ id: "proof-peer-model" }],
				},
			});
			const entered = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<void>();
			const owner = fx.make();
			owner.registerProvider(
				"litellm",
				{
					api: "openai-completions",
					baseUrl: liteLlmBase,
					apiKey: command,
					fetchDynamicModels: async (apiKey: string | undefined) => {
						entered.resolve();
						await answer.promise;
						return [{ ...definition, id: `${apiKey}-listed` }];
					},
				},
				source,
			);
			const before = storedRows(fx.cacheDbPath).get(oldList);
			const blocker = new Database(fx.cacheDbPath);
			let queuedUnderLock = false;
			try {
				let settled = false;
				const pass = owner.refreshRuntimeProviders("online").finally(() => {
					settled = true;
				});
				await Promise.race([entered.promise, pass]);
				blocker.run("BEGIN IMMEDIATE");
				const queued = getModelCacheWriteStats().queuedWrites;
				answer.resolve();
				await untilQueued(queued + 1, () => settled);
				queuedUnderLock = getModelCacheWriteStats().queuedWrites > queued;
				act(owner, command, keyFile);
				blocker.run("COMMIT");
				await pass;
			} finally {
				answer.resolve();
				if (blocker.inTransaction) blocker.run("ROLLBACK");
				blocker.close();
			}
			await turns(5);
			return {
				queued: queuedUnderLock,
				landed: owner.find("litellm", "proof-key-a-listed")?.id,
				stored: listsHolding(fx.cacheDbPath, "proof-key-a-listed").length,
				oldList: storedRows(fx.cacheDbPath).get(oldList),
				before,
			};
		}

		// Q's write of key A's list waits behind another connection's lock. The command Q's key comes from is
		// invalidated through P, or through the command cache as the MCP manager does it, and prints key B; nothing
		// touches Q. When the lock is released, the write stores nothing, the old list stays as it was, and Q offers
		// none of A's rows. With the command unchanged, the same write under the same lock lands (control). If this
		// regresses, a key the command no longer gives has its models stored and offered after the lock clears.
		test.each([
			["invalidated through P", "peer"],
			["invalidated through the command cache", "cache"],
			["unchanged", "unchanged"],
		] as const)(
			"a queued write of a shared command's old key lands nothing: %s",
			async (_title, how) => {
				const result = await sharedCommand(`proof-${how}`, (owner, command, file) => {
					if (how === "unchanged") return;
					fs.writeFileSync(file, "proof-key-b");
					if (how === "peer") owner.invalidateCommandConfigs("proof-peer");
					else invalidateCommandConfig(command);
				});
				if (how === "unchanged") {
					expect({ queued: result.queued, landed: result.landed, stored: result.stored }).toEqual({
						queued: true,
						landed: "proof-key-a-listed",
						stored: 1,
					});
					return;
				}
				const { queued, landed, stored, oldList } = result;
				expect({ queued, landed, stored, oldList }).toEqual({
					queued: true,
					landed: undefined,
					stored: 0,
					oldList: result.before,
				});
			},
			120_000,
		);

		// The same write with its proof unchanged lands under its new name and retires Q's exact old list in the same
		// transaction. If this regresses, the fetcher's old list stays readable next to the new one.
		test("a queued write whose proof holds retires the old list when it lands", async () => {
			const result = await sharedCommand("proof-retires", () => {});
			expect({ queued: result.queued, landed: result.landed, oldList: result.oldList?.ids }).toEqual({
				queued: true,
				landed: "proof-key-a-listed",
				oldList: undefined,
			});
		}, 120_000);
	});
});
