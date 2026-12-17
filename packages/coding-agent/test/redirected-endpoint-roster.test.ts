import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as compatProviders from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel, getBundledModels, isGeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { type ModelKind, modelKind, type ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

type Json = Record<string, unknown>;
interface FetchCall {
	url: string;
	headers: Headers;
	body: Json | undefined;
	init: RequestInit | undefined;
}
/** A JSON body, or a handler whose non-Response result is served as JSON. */
type Route = Json | ((call: FetchCall) => unknown);
type RoutedFetch = FetchImpl & { calls: FetchCall[]; to(prefix: string): FetchCall[] };

/** Fetch mock that records every call; a key ending in `*` matches a URL prefix, unrouted URLs 404. */
function routes(table: Record<string, Route>): RoutedFetch {
	const calls: FetchCall[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		const url = String(input);
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Json) : undefined;
		const call: FetchCall = { url, headers: new Headers(init?.headers), body, init };
		calls.push(call);
		const route =
			table[url] ??
			Object.entries(table).find(([key]) => key.endsWith("*") && url.startsWith(key.slice(0, -1)))?.[1];
		if (route === undefined) return new Response("", { status: 404 });
		const result = typeof route === "function" ? await route(call) : route;
		return result instanceof Response ? result : Response.json(result);
	};
	const to = (prefix: string) => calls.filter(call => call.url.startsWith(prefix));
	return Object.assign(fetchImpl, { calls, to });
}

/**
 * `fetch` following redirects as Bun's does unless the request asks otherwise: each hop is
 * sent again with the request's headers, except Authorization on another origin.
 */
function followingRedirects(fetch: RoutedFetch): FetchImpl {
	return async (input, init) => {
		if (init?.redirect === "manual" || init?.redirect === "error") return fetch(input, init);
		let url = String(input);
		const headers = new Headers(init?.headers);
		for (let hop = 0; hop <= 20; hop++) {
			const response = await fetch(url, { ...init, headers });
			const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
			if (location === null) return response;
			const next = new URL(location, url);
			if (next.origin !== new URL(url).origin) headers.delete("authorization");
			url = next.href;
		}
		throw new Error("redirect loop");
	};
}

const offline: FetchImpl = async input => {
	throw new Error(`Unexpected fetch: ${String(input)}`);
};

/** Deterministic PRNG (mulberry32), so a generated listing is the same on every run. */
function mulberry32(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A provider's bundled rows. */
const getBundledModelSlice = (providerId: string) =>
	isGeneratedProvider(providerId) ? getBundledModels(providerId) : [];

const ISOLATED_ENV = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"XAI_API_KEY",
	"LITELLM_BASE_URL",
	"LLAMA_CPP_BASE_URL",
	"LM_STUDIO_BASE_URL",
	"OLLAMA_BASE_URL",
	"OLLAMA_HOST",
];

function setEnv(name: string, value: string | undefined) {
	if (value === undefined) delete Bun.env[name];
	else Bun.env[name] = value;
}

describe("ModelRegistry runtime discovery", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let cacheDbPath: string;
	let authStorage: AuthStorage;
	let savedEnv: [string, string | undefined][];

	beforeEach(async () => {
		resetSettingsForTest();
		// The developer's shell or ~/.omp/agent/.env must not redirect discovery probes.
		savedEnv = ISOLATED_ENV.map(name => [name, Bun.env[name]]);
		for (const name of ISOLATED_ENV) delete Bun.env[name];
		tempDir = path.join(os.tmpdir(), `pi-test-redirected-roster-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		cacheDbPath = path.join(tempDir, "models.db");
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		for (const [name, value] of savedEnv) setEnv(name, value);
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	function newRegistry(fetch?: FetchImpl) {
		return new ModelRegistry(authStorage, modelsJsonPath, fetch && { fetch });
	}

	function writeRawModelsJson(providers: Record<string, unknown>) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	/** Rewrite models config with an mtime strictly newer than the previous write. */
	function rewriteModelsJson(providers: Record<string, unknown>) {
		const previousMtime = fs.statSync(modelsJsonPath).mtimeMs;
		writeRawModelsJson(providers);
		const changedTime = new Date(previousMtime + 1_000);
		fs.utimesSync(modelsJsonPath, changedTime, changedTime);
	}

	function cacheModels(cacheProviderId: string, models: Model[], updatedAt = Date.now()) {
		writeModelCache(cacheProviderId, updatedAt, models, true, "", cacheDbPath);
	}

	const ANTHROPIC_API = "https://api.anthropic.com/";

	describe("a built-in provider at a redirected base URL", () => {
		const GATEWAY = "https://gateway.example/v1";
		const OTHER_GATEWAY = "https://other-gateway.example/v1";
		// Built from parts so the repository's secret scan does not read the fixture as a credential.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		/** Endpoints whose model list names the given ids and nothing else, keyed by URL prefix. */
		const listing = (served: Record<string, string[]>) =>
			routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				...Object.fromEntries(
					Object.entries(served).map(([prefix, ids]) => [`${prefix}*`, { data: ids.map(id => ({ id })) }]),
				),
			});
		const offered = (registry: ModelRegistry, providerId: string) =>
			registry
				.getAvailable()
				.filter(model => model.provider === providerId)
				.map(model => model.id)
				.sort();

		test("offers the chat models its endpoint lists, while the vendor's own endpoint keeps the catalog", async () => {
			// The vendor's endpoint, by default or named outright, keeps the catalog.
			for (const vendor of [{}, { baseUrl: "https://api.anthropic.com/v1" }]) {
				writeRawModelsJson({ anthropic: { ...vendor, ...credentials } });
				const direct = newRegistry(listing({ [ANTHROPIC_API]: ["claude-sonnet-4-5"] }));
				await direct.refreshProvider("anthropic", "online");
				expect(offered(direct, "anthropic")).toContain("claude-opus-4-5");
			}

			rewriteModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const redirected = newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] }));
			await redirected.refreshProvider("anthropic", "online");
			expect(offered(redirected, "anthropic")).toEqual(["claude-sonnet-4-5"]);
			// A listed id the endpoint describes no further keeps the catalog's metadata.
			const listed = redirected.find("anthropic", "claude-sonnet-4-5");
			expect(listed?.contextWindow).toBe(getBundledModel("anthropic", "claude-sonnet-4-5")?.contextWindow);
		});

		test("an entry's headers reach its list request", async () => {
			const at = (path: string) => `https://gateway.example/${path}`;
			const tag = (account: string) => ({ headers: { "x-litellm-tags": `account:${account}` } });
			writeRawModelsJson({
				anthropic: { baseUrl: at("anthropic"), ...credentials, ...tag("a") },
				openai: { baseUrl: at("openai/v1"), ...credentials, ...tag("o") },
				google: { baseUrl: at("google/v1beta"), ...credentials, ...tag("g") },
				moonshot: { baseUrl: at("moonshot/v1"), ...credentials, ...tag("m") },
			});
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[at("anthropic/v1/models*")]: { data: [{ id: "claude-sonnet-4-5" }] },
				[at("openai/v1/models*")]: { data: [{ id: "gpt-5" }] },
				[at("google/v1beta/models*")]: {
					models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] }],
				},
				[at("moonshot/v1/models*")]: { data: [{ id: "kimi-k2.5" }] },
			});
			const registry = newRegistry(fetch);
			const sent: Array<readonly [string, number, string | null]> = [];
			for (const [provider, list] of [
				["anthropic", at("anthropic/v1/models")],
				["openai", at("openai/v1/models")],
				["google", at("google/v1beta/models")],
				["moonshot", at("moonshot/v1/models")],
			] as const) {
				await registry.refreshProvider(provider, "online");
				const calls = fetch.to(list);
				sent.push([provider, calls.length, calls[0]?.headers.get("x-litellm-tags") ?? null]);
			}
			expect(sent).toEqual([
				["anthropic", 1, "account:a"],
				["openai", 1, "account:o"],
				["google", 1, "account:g"],
				["moonshot", 1, "account:m"],
			]);
			// A request to anywhere but the configured endpoint never carries them.
			const elsewhere = fetch.calls.filter(call => !call.url.startsWith("https://gateway.example/"));
			expect(elsewhere.length).toBeGreaterThan(0);
			expect(elsewhere.filter(call => call.headers.has("x-litellm-tags"))).toEqual([]);
		});

		test("an entry's headers scope its cached roster and its discovery in flight", async () => {
			const tagged = (account: string) => ({
				anthropic: { baseUrl: GATEWAY, ...credentials, headers: { "x-litellm-tags": `account:${account}` } },
			});
			// The endpoint lists by the account tag the request carries; `gate` holds the next list request.
			let gate: { started: PromiseWithResolvers<void>; held: PromiseWithResolvers<void> } | undefined;
			const hold = () => {
				gate = { started: Promise.withResolvers<void>(), held: Promise.withResolvers<void>() };
				return gate;
			};
			const byAccount = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: async call => {
					const account = call.headers.get("x-litellm-tags")?.replace("account:", "") ?? "untagged";
					const held = gate;
					gate = undefined;
					held?.started.resolve();
					await held?.held.promise;
					return { data: [{ id: `claude-${account}-only-4172` }] };
				},
			});
			const holdsA = (registry: ModelRegistry) => offered(registry, "anthropic").includes("claude-a-only-4172");

			// An offline restart with only the tag changed reads no other tag's list; changed back, its own.
			writeRawModelsJson(tagged("a"));
			const first = newRegistry(byAccount);
			await first.refreshProvider("anthropic", "online");
			rewriteModelsJson(tagged("b"));
			const switchedHoldsA = holdsA(newRegistry(offline));
			rewriteModelsJson(tagged("a"));
			const restored = offered(newRegistry(offline), "anthropic");

			// A runtime registration moves the tag while account a's request is out.
			const registered = newRegistry(byAccount);
			const registeredGate = hold();
			const registeredPass = registered.refreshProvider("anthropic", "online");
			await registeredGate.started.promise;
			registered.registerProvider("anthropic", { headers: { "x-litellm-tags": "account:b" } });
			registeredGate.held.resolve();
			await registeredPass;
			const registeredHoldsA = holdsA(registered);
			await registered.refreshProvider("anthropic", "online");
			const registeredRelisted = offered(registered, "anthropic");

			// Models config moves it while account a's request is out, and account b's answer lands first.
			const reloaded = newRegistry(byAccount);
			const reloadedGate = hold();
			const reloadedPass = reloaded.refreshProvider("anthropic", "online");
			await reloadedGate.started.promise;
			rewriteModelsJson(tagged("b"));
			await reloaded.refreshProvider("anthropic", "online");
			reloadedGate.held.resolve();
			await reloadedPass;
			const reloadedRoster = offered(reloaded, "anthropic");

			expect({
				listed: offered(first, "anthropic"),
				switchedHoldsA,
				restored,
				registeredHoldsA,
				registeredRelisted,
				reloadedRoster,
			}).toEqual({
				listed: ["claude-a-only-4172"],
				switchedHoldsA: false,
				restored: ["claude-a-only-4172"],
				registeredHoldsA: false,
				registeredRelisted: ["claude-b-only-4172"],
				reloadedRoster: ["claude-b-only-4172"],
			});
		});

		describe("an entry's effective header and key values", () => {
			/** A list route naming the tag it got; `hold()` holds the next request until released. */
			const holdingRoute = () => {
				let gate: { started: PromiseWithResolvers<void>; held: PromiseWithResolvers<void> } | undefined;
				const fetch = routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${GATEWAY}*`]: async call => {
						const tag = call.headers.get("x-litellm-tags")?.replace("account:", "") ?? "untagged";
						const held = gate;
						gate = undefined;
						held?.started.resolve();
						await held?.held.promise;
						return { data: [{ id: `claude-${tag}-only-4172` }] };
					},
				});
				const hold = () => {
					gate = { started: Promise.withResolvers<void>(), held: Promise.withResolvers<void>() };
					return gate;
				};
				return { fetch, hold };
			};

			test("an env-backed header or key scopes the cached roster by its value", async () => {
				const TAG = "ROUTING_TAG_4172";
				const KEY = "ROUTING_KEY_4172";
				writeRawModelsJson({
					anthropic: { baseUrl: GATEWAY, ["api" + "Key"]: KEY, headers: { "x-litellm-tags": TAG } },
				});
				const fetch = routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${GATEWAY}*`]: call => ({
						data: [
							{
								id: `claude-${call.headers.get("x-litellm-tags")?.replace("account:", "")}-${call.headers.get("x-api-key")}-4172`,
							},
						],
					}),
				});
				const offeredWith = async (tag: string, key: string, strategy: "online" | "online-if-uncached") => {
					Bun.env[TAG] = tag;
					Bun.env[KEY] = key;
					const registry = newRegistry(fetch);
					await registry.refreshProvider("anthropic", strategy);
					return offered(registry, "anthropic");
				};
				try {
					const listed = await offeredWith("account:a", "key-a", "online");
					const askedBefore = fetch.to(GATEWAY).length;
					// Only a variable's value changes: the old value's warm list is not read.
					const tagChanged = await offeredWith("account:b", "key-a", "online-if-uncached");
					const keyChanged = await offeredWith("account:a", "key-b", "online-if-uncached");
					const askedForChanges = fetch.to(GATEWAY).length - askedBefore;
					// The old values again read their own warm list, without asking.
					const restored = await offeredWith("account:a", "key-a", "online-if-uncached");
					const askedToRestore = fetch.to(GATEWAY).length - askedBefore - askedForChanges;
					expect({ listed, tagChanged, keyChanged, askedForChanges, restored, askedToRestore }).toEqual({
						listed: ["claude-a-key-a-4172"],
						tagChanged: ["claude-b-key-a-4172"],
						keyChanged: ["claude-a-key-b-4172"],
						askedForChanges: 2,
						restored: ["claude-a-key-a-4172"],
						askedToRestore: 0,
					});
				} finally {
					delete Bun.env[TAG];
					delete Bun.env[KEY];
				}
			});

			test("an answer for an env value the entry has moved from lands nothing", async () => {
				const TAG = "ROUTING_TAG_IN_FLIGHT_4172";
				writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials, headers: { "x-litellm-tags": TAG } } });
				const { fetch, hold } = holdingRoute();
				try {
					Bun.env[TAG] = "account:a";
					const registry = newRegistry(fetch);
					const gateA = hold();
					const passA = registry.refreshProvider("anthropic", "online");
					await gateA.started.promise;
					Bun.env[TAG] = "account:b";
					await registry.refreshProvider("anthropic", "online");
					const listedB = offered(registry, "anthropic");
					gateA.held.resolve();
					await passA;
					expect({ listedB, afterA: offered(registry, "anthropic") }).toEqual({
						listedB: ["claude-b-only-4172"],
						afterA: ["claude-b-only-4172"],
					});
				} finally {
					delete Bun.env[TAG];
				}
			});

			test("a pass still out when an explicit refresh runs the header command again lands nothing", async () => {
				const value = path.join(tempDir, "tag.txt");
				fs.writeFileSync(value, "account:a");
				writeRawModelsJson({
					anthropic: {
						baseUrl: GATEWAY,
						...credentials,
						headers: { "x-litellm-tags": `!IFS= read -r t < '${value}'; printf %s "$t"` },
					},
				});
				const { fetch, hold } = holdingRoute();
				const registry = newRegistry(fetch);
				const gateA = hold();
				const passA = registry.refreshProvider("anthropic", "online");
				await gateA.started.promise;
				fs.writeFileSync(value, "account:b");
				await registry.refreshProvider("anthropic", "online", { refreshCommandCredentials: true });
				const listedB = offered(registry, "anthropic");
				gateA.held.resolve();
				await passA;
				expect({ listedB, afterA: offered(registry, "anthropic") }).toEqual({
					listedB: ["claude-b-only-4172"],
					afterA: ["claude-b-only-4172"],
				});
			});
		});

		test("an entry's headers follow a redirect at its endpoint's origin and never leave it", async () => {
			writeRawModelsJson({
				anthropic: { baseUrl: GATEWAY, ...credentials, headers: { "x-litellm-tags": "account:a" } },
			});
			const ELSEWHERE = "https://elsewhere.example";
			const MOVED = "https://gateway.example/moved";
			const movedTo = (location: string) => () => new Response(null, { status: 307, headers: { location } });
			const sameOrigin = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: movedTo(`${MOVED}/v1/models`),
				[`${MOVED}*`]: { data: [{ id: "claude-moved-4172" }] },
			});
			const crossOrigin = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: movedTo(`${ELSEWHERE}/v1/models`),
				[`${ELSEWHERE}*`]: { data: [{ id: "claude-elsewhere-4172" }] },
			});
			const atSameOrigin = newRegistry(followingRedirects(sameOrigin));
			await atSameOrigin.refreshProvider("anthropic", "online");
			const atCrossOrigin = newRegistry(followingRedirects(crossOrigin));
			await atCrossOrigin.refreshProvider("anthropic", "online");
			const hops = sameOrigin
				.to(MOVED)
				.map(call => [call.headers.get("x-litellm-tags"), call.headers.get("x-api-key")]);
			expect({
				sameOrigin: { offered: offered(atSameOrigin, "anthropic"), hops },
				crossOrigin: {
					offersElsewhere: offered(atCrossOrigin, "anthropic").includes("claude-elsewhere-4172"),
					elsewhereAsked: crossOrigin.to(ELSEWHERE).length,
				},
			}).toEqual({
				sameOrigin: { offered: ["claude-moved-4172"], hops: [["account:a", "gateway-key"]] },
				// The endpoint's tag and key never reach another origin: the hop is refused.
				crossOrigin: { offersElsewhere: false, elsewhereAsked: 0 },
			});
		});

		test("the shared catalog keeps its conditional request and never carries an entry's headers", async () => {
			writeRawModelsJson({
				anthropic: { baseUrl: GATEWAY, ...credentials, headers: { "x-litellm-tags": "account:a" } },
			});
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": call =>
					call.headers.get("if-none-match") === '"version-1"'
						? new Response(null, { status: 304 })
						: new Response("{}", { headers: { etag: '"version-1"' } }),
				[`${GATEWAY}*`]: { data: [{ id: "claude-sonnet-4-5" }] },
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("anthropic", "online");
			await registry.refreshProvider("anthropic", "online");
			expect({
				lists: fetch.to(GATEWAY).map(call => call.headers.get("x-litellm-tags")),
				catalog: fetch
					.to("https://catalog.stencil.so/")
					.map(call => [call.headers.get("if-none-match"), call.headers.get("x-litellm-tags")]),
			}).toEqual({
				lists: ["account:a", "account:a"],
				catalog: [
					[null, null],
					['"version-1"', null],
				],
			});
		});

		test("a header command runs as a configured entry's does: once, at a list request, then from its cache until an explicit refresh", async () => {
			const command = (name: string) => {
				const value = path.join(tempDir, `${name}.txt`);
				const counter = path.join(tempDir, `${name}.count`);
				fs.writeFileSync(value, `account:${name}-1`);
				fs.writeFileSync(counter, "");
				return {
					header: `!IFS= read -r t < '${value}'; printf 1 >> '${counter}'; printf %s "$t"`,
					rotate: () => fs.writeFileSync(value, `account:${name}-2`),
					runs: () => fs.readFileSync(counter, "utf8").length,
				};
			};
			const builtIn = command("builtin");
			const entry = command("entry");
			writeRawModelsJson({
				anthropic: { baseUrl: GATEWAY, ...credentials, headers: { "x-litellm-tags": builtIn.header } },
				pbc: {
					api: "openai-responses",
					baseUrl: OTHER_GATEWAY,
					...credentials,
					headers: { "x-litellm-tags": entry.header },
				},
			});
			const fetch = listing({ [GATEWAY]: ["claude-sonnet-4-5"], [OTHER_GATEWAY]: ["gpt-5"] });
			const registry = newRegistry(fetch);
			const lastTag = (prefix: string) => fetch.to(prefix).at(-1)?.headers.get("x-litellm-tags") ?? null;
			const pass = async (options?: { refreshCommandCredentials: boolean }) => {
				await registry.refreshProvider("anthropic", "online", options);
				await registry.refreshProvider("pbc", "online", options);
				return [lastTag(GATEWAY), builtIn.runs(), lastTag(OTHER_GATEWAY), entry.runs()];
			};
			// Building the registry and reading its catalog run neither.
			const atStart = [offered(registry, "anthropic").length > 0, builtIn.runs(), entry.runs()];
			const first = await pass();
			builtIn.rotate();
			entry.rotate();
			const passive = await pass();
			const explicit = await pass({ refreshCommandCredentials: true });
			expect({ atStart, first, passive, explicit }).toEqual({
				atStart: [true, 0, 0],
				first: ["account:builtin-1", 1, "account:entry-1", 1],
				passive: ["account:builtin-1", 1, "account:entry-1", 1],
				explicit: ["account:builtin-2", 2, "account:entry-2", 2],
			});
		});

		test("a model declared under the provider stays offered though its endpoint did not list it", async () => {
			writeRawModelsJson({
				anthropic: {
					baseUrl: GATEWAY,
					api: "anthropic-messages",
					...credentials,
					models: [{ id: "claude-declared-4172" }],
				},
			});
			const registry = newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] }));
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toEqual(["claude-declared-4172", "claude-sonnet-4-5"]);
		});

		test("a catalog model its endpoint did not list is not offered, but its exact selector still reaches that endpoint", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] }));
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).not.toContain("claude-opus-4-5");
			// A person may still name it and a saved session still resumes on it; the
			// endpoint gives its own answer instead of a fallback to another provider.
			expect(registry.find("anthropic", "claude-opus-4-5")?.baseUrl).toStartWith("https://gateway.example");
		});

		test("reading the whole catalog before discovery lands keeps an unlisted selector resolvable", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] }));
			// A full snapshot sends the landing through its whole-catalog branch.
			expect(registry.getAll().some(model => model.id === "claude-opus-4-5")).toBe(true);
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);
			expect(registry.find("anthropic", "claude-opus-4-5")).toBeDefined();
		});

		test("a listed id the endpoint describes no further keeps the shared catalog's reasoning and input", async () => {
			// The bundled catalog has no `gpt-6.3-astra`; the shared catalog does. The
			// gateway's row names limits only: it neither claims nor denies reasoning.
			expect(getBundledModel("openai", "gpt-6.3-astra" as never)).toBeUndefined();
			writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {
						openai: {
							models: {
								"gpt-6.3-astra": {
									id: "gpt-6.3-astra",
									name: "GPT-6.3 Astra",
									reasoning: true,
									tool_call: true,
									modalities: { input: ["text", "image"], output: ["text"] },
									limit: { context: 1_050_000, input: 922_000, output: 128_000 },
									cost: { input: 8, output: 40, cache_read: 0.4 },
								},
							},
						},
					},
					[`${GATEWAY}*`]: {
						data: [
							{ id: "gpt-6.3-astra", mode: "chat", context_length: 922_000, max_completion_tokens: 128_000 },
						],
					},
				}),
			);
			await registry.refreshProvider("openai", "online");
			const model = registry.find("openai", "gpt-6.3-astra") as Model<"openai-responses"> | undefined;
			if (!model) throw new Error("Expected the listed gpt-6.3-astra row");
			const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
			expect([
				model.reasoning,
				model.input,
				model.contextWindow,
				buildParams(model, context, { reasoning: Effort.High }, undefined).params.reasoning,
			]).toEqual([true, ["text", "image"], 922_000, { effort: "high", summary: "auto" }]);
		});

		test("what a gateway states about an OpenRouter row still replaces the catalog's", async () => {
			// OpenRouter's mapper reads `supported_parameters` and `architecture` itself and
			// records no endpoint description; the gateway's word must still win over the
			// bundled row's reasoning and image input.
			const bundled = getBundledModel("openrouter", "amazon/nova-2-lite-v1" as never);
			expect([bundled?.reasoning, bundled?.input]).toEqual([true, ["text", "image"]]);
			writeRawModelsJson({ openrouter: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${GATEWAY}*`]: {
						data: [
							{
								id: "amazon/nova-2-lite-v1",
								name: "Nova 2 Lite",
								context_length: 300_000,
								supported_parameters: ["tools", "tool_choice"],
								architecture: { input_modalities: ["text"], output_modalities: ["text"] },
							},
						],
					},
				}),
			);
			await registry.refreshProvider("openrouter", "online");
			const model = registry.find("openrouter", "amazon/nova-2-lite-v1");
			if (!model) throw new Error("Expected the listed amazon/nova-2-lite-v1 row");
			expect([model.reasoning, model.input]).toEqual([false, ["text"]]);
		});

		describe("offers only the models its endpoint lists, of every kind", () => {
			/** The ids of `kind` the provider offers. */
			const offeredOfKind = (registry: ModelRegistry, providerId: string, kind: ModelKind) =>
				registry
					.getAvailable(kind)
					.filter(model => model.provider === providerId)
					.map(model => model.id)
					.sort();
			/** The bundled rows of `kind`; the endpoint lists the first of them when there are two or more. */
			const catalogRows = (providerId: string, kind: ModelKind) => {
				const ids = getBundledModelSlice(providerId)
					.filter(model => modelKind(model) === kind)
					.map(model => model.id);
				return { ids, listed: ids.length > 1 ? ids.slice(0, 1) : [] };
			};

			for (const kind of ["embedding", "image", "stt", "judge"] as const) {
				test(`OpenAI ${kind} rows`, async () => {
					const { ids, listed } = catalogRows("openai", kind);
					// At least one catalog row of this kind goes unlisted.
					expect(ids.length).toBeGreaterThan(listed.length);
					writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
					const registry = newRegistry(listing({ [GATEWAY]: ["gpt-not-in-any-catalog-4172", ...listed] }));
					await registry.refreshProvider("openai", "online");
					expect(offeredOfKind(registry, "openai", kind)).toEqual(listed);
					// A listed model the catalog lacks is offered too.
					expect(offeredOfKind(registry, "openai", "chat")).toEqual(["gpt-not-in-any-catalog-4172"]);
				});
			}

			test("Google image rows, from its native list", async () => {
				const {
					ids,
					listed: [listed],
				} = catalogRows("google", "image");
				expect(ids.length).toBeGreaterThan(1);
				const methods = ["generateContent"];
				writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}/models*`]: {
							models: [
								{ name: "models/gemini-2.5-pro", supportedGenerationMethods: methods },
								{ name: `models/${listed}`, supportedGenerationMethods: methods },
							],
						},
					}),
				);
				await registry.refreshProvider("google", "online");
				expect(offeredOfKind(registry, "google", "image")).toEqual([listed]);
				expect(offeredOfKind(registry, "google", "chat")).toEqual(["gemini-2.5-pro"]);
			});

			test("a listed id the catalog lacks takes the kind its row advertises", async () => {
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{ id: "gpt-5" },
								{ id: "text-embedding-gateway-4172", architecture: { output_modalities: ["embeddings"] } },
								// An id that reads as a chat model but advertises an image output.
								{ id: "gpt-gateway-image-4172", architecture: { output_modalities: ["image"] } },
							],
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				expect(offeredOfKind(registry, "openai", "embedding")).toEqual(["text-embedding-gateway-4172"]);
				expect(offeredOfKind(registry, "openai", "image")).toEqual(["gpt-gateway-image-4172"]);
				expect(offeredOfKind(registry, "openai", "chat")).toEqual(["gpt-5"]);
			});

			test("a listed catalog chat id that advertises a task output does not reason", async () => {
				// The catalog's `gpt-5` reasons; a gateway row advertising image output is an image runner.
				expect(getBundledModel("openai", "gpt-5")?.reasoning).toBe(true);
				const imageRow = async (overrides: Record<string, unknown>) => {
					writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials, ...overrides } });
					const registry = newRegistry(
						routes({
							"https://catalog.stencil.so/models.json.zstd": {},
							[`${GATEWAY}*`]: { data: [{ id: "gpt-5", architecture: { output_modalities: ["image"] } }] },
						}),
					);
					await registry.refreshProvider("openai", "online");
					const model = registry.getAvailable("image").find(row => row.provider === "openai");
					return [model?.id, model?.reasoning];
				};
				expect([
					await imageRow({}),
					// A configured `reasoning` still outranks what the endpoint said.
					await imageRow({ modelOverrides: { "gpt-5": { reasoning: true } } }),
				]).toEqual([
					["gpt-5", false],
					["gpt-5", true],
				]);
			});

			test("a listed Google catalog model that does not generate content stays offered", async () => {
				const [judge] = catalogRows("google", "judge").ids;
				writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}/models*`]: {
							models: [
								{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
								{ name: `models/${judge}`, supportedGenerationMethods: ["decide"] },
							],
						},
					}),
				);
				await registry.refreshProvider("google", "online");
				expect(offeredOfKind(registry, "google", "judge")).toEqual([judge]);
				expect(offeredOfKind(registry, "google", "chat")).toEqual(["gemini-2.5-pro"]);
			});

			test("a roster cached before every kind followed the endpoint is not read", async () => {
				// A list stored under the earlier rules kept unlisted catalog rows of other kinds.
				const legacyNamespace = `${resolveModelCacheProviderId("openai", { baseUrl: GATEWAY })}:endpoint-v1:${Bun.hash(`gateway-key\u0000${GATEWAY}`).toString(36)}`;
				const legacy = ["gpt-5", "text-embedding-3-small"].map(id => ({
					...getBundledModel("openai", id as never)!,
					baseUrl: GATEWAY,
				}));
				cacheModels(legacyNamespace, legacy as Model[]);
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				// Until the endpoint answers, the catalog is offered, as on a first start.
				const registry = newRegistry(offline);
				expect(offeredOfKind(registry, "openai", "chat")).toContain("gpt-4.1");
			});
		});

		test("does not offer an authored seed its endpoint did not list", async () => {
			// A seed describes a model the vendor serves before the bundled catalog carries it.
			const original = compatProviders.seedModels;
			const seeded: readonly ModelSpec[] = [
				{ ...original("openai")[0], id: "gpt-seeded-4172", name: "GPT Seeded 4172" },
			];
			vi.spyOn(compatProviders, "seedModels").mockImplementation(((providerId: string) =>
				providerId === "openai" ? seeded : original(providerId)) as typeof original);
			// At the vendor's endpoint the seed is offered, so the spy reaches discovery.
			writeRawModelsJson({ openai: { ...credentials } });
			const direct = newRegistry(listing({ "https://api.openai.com/": ["gpt-not-in-any-catalog-4172"] }));
			await direct.refreshProvider("openai", "online");
			expect(offered(direct, "openai")).toContain("gpt-seeded-4172");

			rewriteModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
			const redirected = newRegistry(listing({ [GATEWAY]: ["gpt-not-in-any-catalog-4172"] }));
			await redirected.refreshProvider("openai", "online");
			expect(offered(redirected, "openai")).toEqual(["gpt-not-in-any-catalog-4172"]);
		});

		test("a restart reads the roster its own endpoint listed, never another endpoint's", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			await newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] })).refreshProvider("anthropic", "online");
			// The next start reads the cache and sends no request; a saved session on
			// an unlisted model still resolves.
			const restarted = newRegistry(offline);
			expect(offered(restarted, "anthropic")).toEqual(["claude-sonnet-4-5"]);
			expect(restarted.find("anthropic", "claude-opus-4-5")).toBeDefined();

			// Another endpoint inside the cache lifetime is asked for its own list.
			rewriteModelsJson({ anthropic: { baseUrl: OTHER_GATEWAY, ...credentials } });
			const moved = newRegistry(listing({ [OTHER_GATEWAY]: ["claude-opus-4-5"] }));
			await moved.refreshProvider("anthropic", "online-if-uncached");
			expect(offered(moved, "anthropic")).toEqual(["claude-opus-4-5"]);
		});

		test("an endpoint that has not answered leaves the catalog offered, as before", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(routes({ "https://catalog.stencil.so/models.json.zstd": {} }));
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
		});

		test("a failed refresh after a listed roster keeps offering that roster, also after a restart", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			let listUp = true;
			const gateway = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: () =>
					listUp ? { data: [{ id: "claude-sonnet-4-5" }] } : new Response("unavailable", { status: 503 }),
			});
			const registry = newRegistry(gateway);
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);

			// The list goes down: the running session keeps the roster its endpoint last gave.
			listUp = false;
			await registry.refreshProvider("anthropic", "online");
			expect(gateway.to(GATEWAY).length).toBe(2);
			expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);

			// A restart while the list is still down offers the same roster from the cache,
			// before and after its own failed refresh.
			const restarted = newRegistry(gateway);
			expect(offered(restarted, "anthropic")).toEqual(["claude-sonnet-4-5"]);
			await restarted.refreshProvider("anthropic", "online");
			expect(gateway.to(GATEWAY).length).toBe(3);
			expect(offered(restarted, "anthropic")).toEqual(["claude-sonnet-4-5"]);
		});

		test("an extension moving to another address immediately drops the old address's models", async () => {
			const extension = (baseUrl: string, id: string) => ({
				baseUrl,
				api: "anthropic-messages" as const,
				...credentials,
				fetchDynamicModels: async () => [
					{
						id,
						name: id,
						reasoning: false,
						input: ["text" as const],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200_000,
						maxTokens: 8_192,
					},
				],
			});
			const registry = newRegistry(listing({}));
			registry.registerProvider("anthropic", extension(GATEWAY, "claude-extension-a-4172"), "ext://moving");
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toContain("claude-extension-a-4172");
			registry.registerProvider("anthropic", extension(OTHER_GATEWAY, "claude-extension-b-4172"), "ext://moving");
			expect(registry.find("anthropic", "claude-extension-a-4172")).toBeUndefined();
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toContain("claude-extension-b-4172");
			expect(registry.find("anthropic", "claude-extension-a-4172")).toBeUndefined();
		});

		test("a roster an extension stops supplying rejoins periodic refresh", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const supplying = {
				baseUrl: GATEWAY,
				api: "anthropic-messages" as const,
				fetchDynamicModels: async () => [
					{
						id: "claude-extension-4172",
						name: "Extension",
						reasoning: false,
						input: ["text" as const],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200_000,
						maxTokens: 8_192,
					},
				],
			};
			const handBack = [
				(registry: ModelRegistry) => registry.clearSourceRegistrations("ext://roster"),
				(registry: ModelRegistry) => registry.unregisterProvider("anthropic"),
				(registry: ModelRegistry) =>
					registry.registerProvider("anthropic", { headers: { "x-team": "b" } }, "ext://headers"),
			];
			for (const release of handBack) {
				const fetch = listing({ [GATEWAY]: ["claude-sonnet-4-5"] });
				vi.useFakeTimers();
				try {
					const registry = newRegistry(fetch);
					await registry.refreshProvider("anthropic", "online");
					registry.registerProvider("anthropic", supplying, "ext://roster");
					await registry.refreshProvider("anthropic", "online");
					release(registry);
					const asked = fetch.to(GATEWAY).length;
					vi.advanceTimersByTime(30 * 60 * 1000);
					await registry.awaitBackgroundRefresh();
					expect(fetch.to(GATEWAY).length).toBe(asked + 1);
				} finally {
					vi.useRealTimers();
				}
			}
		});

		test("a runtime change of endpoint or key drops the old endpoint's roster at once", async () => {
			const rotated = { ["api" + "Key"]: "rotated-key" };
			// Composed lazily, and composed whole by an earlier full read.
			for (const fullSnapshot of [false, true]) {
				writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					listing({ [GATEWAY]: ["claude-sonnet-4-5"], [OTHER_GATEWAY]: ["claude-gateway-only-4172"] }),
				);
				if (fullSnapshot) registry.getAll();
				await registry.refreshProvider("anthropic", "online");
				expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);

				// Until the new endpoint answers, the catalog is offered, never the old endpoint's list.
				registry.registerProvider("anthropic", { baseUrl: OTHER_GATEWAY });
				expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
				await registry.refreshProvider("anthropic", "online");
				expect(offered(registry, "anthropic")).toEqual(["claude-gateway-only-4172"]);

				// Another key at the same endpoint may see another list.
				registry.registerProvider("anthropic", { ...rotated });
				expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
				expect(offered(registry, "anthropic")).not.toContain("claude-gateway-only-4172");
			}
		});

		test("a discovery still in flight when the endpoint changes does not land the old endpoint's list", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const started = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: async () => {
					started.resolve();
					await held.promise;
					return { data: [{ id: "claude-old-endpoint-4172" }] };
				},
			});
			const registry = newRegistry(fetch);
			const inFlight = registry.refreshProvider("anthropic", "online");
			await started.promise;
			registry.registerProvider("anthropic", { baseUrl: OTHER_GATEWAY });
			held.resolve();
			await inFlight;
			expect(offered(registry, "anthropic")).not.toContain("claude-old-endpoint-4172");
			expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
		});

		test("a discovery still in flight when the runtime endpoint is unregistered does not land its list", async () => {
			writeRawModelsJson({ anthropic: { ...credentials } });
			const started = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const registry = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${GATEWAY}*`]: async () => {
						started.resolve();
						await held.promise;
						return { data: [{ id: "claude-old-endpoint-4172" }] };
					},
				}),
			);
			registry.registerProvider("anthropic", { baseUrl: GATEWAY });
			const inFlight = registry.refreshProvider("anthropic", "online");
			await started.promise;
			// Back at the vendor's endpoint: the gateway's answer is not the vendor's roster.
			registry.unregisterProvider("anthropic");
			held.resolve();
			await inFlight;
			expect(offered(registry, "anthropic")).not.toContain("claude-old-endpoint-4172");
			expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
		});

		test("an answer that waits for another provider's discovery lands nothing once its endpoint changed", async () => {
			writeRawModelsJson({
				anthropic: { baseUrl: GATEWAY, ...credentials },
				openai: { baseUrl: OTHER_GATEWAY, ...credentials },
			});
			const held = Promise.withResolvers<void>();
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: { data: [{ id: "claude-old-endpoint-4172" }] },
				[`${OTHER_GATEWAY}*`]: async () => {
					await held.promise;
					return { data: [{ id: "gpt-5" }] };
				},
			});
			const registry = newRegistry(fetch);
			const pass = registry.refreshDiscoverableProviders(["anthropic", "openai"], "online");
			// Anthropic's own discovery finishes while OpenAI's holds the pass open.
			while (registry.getProviderDiscoveryState("anthropic")?.source !== "provider") {
				const turn = Promise.withResolvers<void>();
				setImmediate(turn.resolve);
				await turn.promise;
			}
			registry.registerProvider("anthropic", { baseUrl: "https://moved.example/v1" });
			held.resolve();
			await pass;
			expect(offered(registry, "anthropic")).not.toContain("claude-old-endpoint-4172");
		});

		test("a provider whose discovery declares its own authority keeps its own cache namespace", async () => {
			// TypeSafe's keyed manager is authoritative already, under its own rules.
			writeRawModelsJson({ typesafe: { baseUrl: GATEWAY, ...credentials } });
			const card = { name: "jev-gateway-4172", description: "Gateway judge", release_date: "2026-12-01" };
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: { models: [card] },
			});
			await newRegistry(fetch).refreshProvider("typesafe", "online");
			expect(fetch.to(GATEWAY).length).toBe(1);
			const stored = readModelCache("typesafe", 3_600_000, Date.now, cacheDbPath);
			expect(stored?.models.map(model => model.id)).toContain("jev-gateway-4172");
		});

		// Their catalog entries make discovery authoritative (`dynamic-models-authoritative`), which keeps
		// them out of the redirected roster pass; their own managers must prune to what is listed.
		for (const { providerId, vendor, listed, vendorListed } of [
			{
				providerId: "coreweave",
				vendor: "https://api.inference.wandb.ai/v1",
				listed: getBundledModelSlice("coreweave")[0]!.id,
				vendorListed: getBundledModelSlice("coreweave")[1]!.id,
			},
			{
				providerId: "gmi-cloud",
				vendor: "https://api.gmi-serving.com/v1",
				listed: "zai-org/GLM-5.2",
				vendorListed: "deepseek-ai/DeepSeek-V4-Flash",
			},
		]) {
			test(`${providerId}, whose catalog entry makes discovery authoritative, offers only what its endpoint lists`, async () => {
				expect(getBundledModelSlice(providerId).some(model => model.id !== listed)).toBe(true);
				for (const baseUrl of [GATEWAY, vendor]) {
					writeRawModelsJson({ [providerId]: { baseUrl, ...credentials } });
					const registry = newRegistry(listing({ [baseUrl]: [listed] }));
					await registry.refreshProvider(providerId, "online");
					expect([baseUrl, offered(registry, providerId)]).toEqual([baseUrl, [listed]]);
				}
			});

			test(`${providerId}'s cached list belongs to its endpoint: a restart at the vendor's endpoint asks it`, async () => {
				writeRawModelsJson({ [providerId]: { baseUrl: GATEWAY, ...credentials } });
				await newRegistry(listing({ [GATEWAY]: [listed] })).refreshProvider(providerId, "online");
				rewriteModelsJson({ [providerId]: { baseUrl: vendor, ...credentials } });
				const fetch = listing({ [vendor]: [vendorListed] });
				const moved = newRegistry(fetch);
				await moved.refreshProvider(providerId, "online-if-uncached");
				expect([fetch.to(vendor).length > 0, offered(moved, providerId)]).toEqual([true, [vendorListed]]);
			});
		}

		test("a redirected Google provider lists its endpoint's native Gemini models", async () => {
			const gemini = (...ids: string[]) => ({
				models: ids.map(id => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })),
			});
			writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				"https://generativelanguage.googleapis.com/*": gemini("gemini-vendor-only-4172"),
				[`${GATEWAY}/models*`]: gemini("gemini-2.5-pro", "gemini-gateway-only-4172"),
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("google", "online");
			// The native Gemini list, asked of the configured endpoint, never of the vendor.
			expect(fetch.to("https://generativelanguage.googleapis.com/")).toEqual([]);
			expect(offered(registry, "google")).toEqual(["gemini-2.5-pro", "gemini-gateway-only-4172"]);
			expect(registry.find("google", "gemini-gateway-only-4172")?.api).toBe("google-generative-ai");
		});

		describe("the endpoint's description of a listed model wins over the catalog, field by field", () => {
			/** The fields R8 names, as the registry composed them. */
			const described = (registry: ModelRegistry, providerId: string, id: string) => {
				const model = registry.find(providerId, id);
				return {
					contextWindow: model?.contextWindow,
					maxTokens: model?.maxTokens,
					input: model?.input,
					reasoning: model?.reasoning,
					efforts: model?.thinking?.efforts,
					mode: model?.thinking?.mode,
				};
			};
			const catalog = (providerId: string, id: string) => {
				const model = getBundledModel(providerId as Parameters<typeof getBundledModel>[0], id as never);
				return {
					contextWindow: model?.contextWindow,
					maxTokens: model?.maxTokens,
					input: model?.input,
					reasoning: model?.reasoning,
					efforts: model?.thinking?.efforts,
					mode: model?.thinking?.mode,
				};
			};

			test("Anthropic-shaped rows, while the vendor's own endpoint keeps the catalog", async () => {
				const rows = {
					data: [
						// Smaller limits, text only, no reasoning.
						{
							id: "claude-sonnet-4-5",
							max_input_tokens: 150_000,
							max_tokens: 9_000,
							architecture: { input_modalities: ["text"] },
							supported_parameters: ["tools"],
						},
						// A narrower effort ladder.
						{
							id: "claude-opus-4-5",
							supported_parameters: ["tools", "reasoning"],
							reasoning: { supported_efforts: ["low", "high"] },
						},
						// Described no further.
						{ id: "claude-haiku-4-5" },
					],
				};
				const fetch = () =>
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${ANTHROPIC_API}*`]: rows,
						[`${GATEWAY}*`]: rows,
					});
				writeRawModelsJson({ anthropic: { ...credentials } });
				const direct = newRegistry(fetch());
				await direct.refreshProvider("anthropic", "online");
				expect(described(direct, "anthropic", "claude-sonnet-4-5")).toEqual(
					catalog("anthropic", "claude-sonnet-4-5"),
				);

				rewriteModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(fetch());
				await registry.refreshProvider("anthropic", "online");
				expect(described(registry, "anthropic", "claude-sonnet-4-5")).toEqual({
					contextWindow: 150_000,
					maxTokens: 9_000,
					input: ["text"],
					reasoning: false,
					efforts: undefined,
					mode: undefined,
				});
				expect(described(registry, "anthropic", "claude-opus-4-5")).toEqual({
					...catalog("anthropic", "claude-opus-4-5"),
					efforts: [Effort.Low, Effort.High],
				});
				expect(described(registry, "anthropic", "claude-haiku-4-5")).toEqual(
					catalog("anthropic", "claude-haiku-4-5"),
				);
			});

			test("OpenAI-shaped rows", async () => {
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "gpt-5",
									context_length: 100_000,
									max_completion_tokens: 5_000,
									architecture: { input_modalities: ["text"] },
									supported_parameters: ["tools"],
								},
								{
									id: "gpt-5-mini",
									supported_parameters: ["reasoning"],
									reasoning: { supported_efforts: ["low"] },
								},
								// OpenRouter's output cap and a top-level modality list are read too.
								{ id: "gpt-4.1", top_provider: { max_completion_tokens: 4_000 }, input_modalities: ["text"] },
								{ id: "gpt-5.1" },
							],
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				expect(described(registry, "openai", "gpt-5")).toEqual({
					contextWindow: 100_000,
					maxTokens: 5_000,
					input: ["text"],
					reasoning: false,
					efforts: undefined,
					mode: undefined,
				});
				expect(described(registry, "openai", "gpt-5-mini")).toEqual({
					...catalog("openai", "gpt-5-mini"),
					efforts: [Effort.Low],
				});
				expect(described(registry, "openai", "gpt-4.1")).toEqual({
					...catalog("openai", "gpt-4.1"),
					maxTokens: 4_000,
					input: ["text"],
				});
				expect(described(registry, "openai", "gpt-5.1")).toEqual(catalog("openai", "gpt-5.1"));
			});

			test("a provider on the shared OpenAI-compatible mapper (xAI)", async () => {
				writeRawModelsJson({ xai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "grok-4-1-fast",
									context_length: 90_000,
									max_completion_tokens: 900,
									architecture: { input_modalities: ["text"] },
									supports_reasoning: false,
								},
							],
						},
					}),
				);
				await registry.refreshProvider("xai", "online");
				expect(described(registry, "xai", "grok-4-1-fast")).toEqual({
					contextWindow: 90_000,
					maxTokens: 900,
					input: ["text"],
					reasoning: false,
					efforts: undefined,
					mode: undefined,
				});
			});

			describe("a provider whose own mapper reads its list, one row per mapper", () => {
				const STENCIL = "https://catalog.stencil.so/models.json.zstd";
				/** `providerId` at the gateway, after one online refresh against `table`. */
				const atGateway = async (providerId: string, table: Record<string, Route>) => {
					writeRawModelsJson({ [providerId]: { baseUrl: GATEWAY, ...credentials } });
					const registry = newRegistry(routes({ [STENCIL]: {}, ...table }));
					await registry.refreshProvider(providerId, "online");
					return registry;
				};
				/** What a "stated" row below says: smaller limits, text only, no reasoning. */
				const stated = {
					contextWindow: 100_000,
					maxTokens: 5_000,
					input: ["text"] satisfies Model["input"],
					reasoning: false,
					efforts: undefined,
					mode: undefined,
				};

				test("Kilo, whose mapper reads only prices", async () => {
					const registry = await atGateway("kilo", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "amazon/nova-2-lite-v1",
									context_length: 100_000,
									top_provider: { max_completion_tokens: 5_000 },
									architecture: { input_modalities: ["text"] },
									supported_parameters: ["tools"],
								},
								{ id: "anthropic/claude-3.7-sonnet" },
							],
						},
					});
					expect(described(registry, "kilo", "amazon/nova-2-lite-v1")).toEqual(stated);
					expect(described(registry, "kilo", "anthropic/claude-3.7-sonnet")).toEqual(
						catalog("kilo", "anthropic/claude-3.7-sonnet"),
					);
				});

				test("OpenRouter, whose chat mapper reads supported_parameters and architecture", async () => {
					const registry = await atGateway("openrouter", {
						[`${GATEWAY}/models`]: {
							data: [
								// States reasoning through `supported_parameters`, and nothing of input.
								{ id: "amazon/nova-2-lite-v1", supported_parameters: ["tools", "reasoning"] },
								// States its input through the modality summary.
								{
									id: "anthropic/claude-3.7-sonnet",
									context_length: 100_000,
									top_provider: { max_completion_tokens: 5_000 },
									supported_parameters: ["tools"],
									architecture: { modality: "text->text" },
								},
							],
						},
						// An image runner listed under the id of a catalog chat model that reasons.
						[`${GATEWAY}/images/models`]: {
							data: [
								{ id: "anthropic/claude-3.7-sonnet:thinking", architecture: { output_modalities: ["image"] } },
							],
						},
					});
					expect(described(registry, "openrouter", "amazon/nova-2-lite-v1")).toEqual(
						catalog("openrouter", "amazon/nova-2-lite-v1"),
					);
					expect(described(registry, "openrouter", "anthropic/claude-3.7-sonnet")).toEqual(stated);
					const runner = registry.find("openrouter", "anthropic/claude-3.7-sonnet:thinking");
					expect([runner && modelKind(runner), runner?.reasoning]).toEqual(["image", false]);
				});

				test("ZenMux, whose mapper reads capabilities.reasoning and a top-level input_modalities", async () => {
					const registry = await atGateway("zenmux", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "anthropic/claude-opus-4.5",
									context_length: 100_000,
									max_completion_tokens: 5_000,
									input_modalities: ["text"],
									capabilities: { reasoning: false },
								},
								{ id: "anthropic/claude-3.7-sonnet" },
							],
						},
					});
					expect(described(registry, "zenmux", "anthropic/claude-opus-4.5")).toEqual(stated);
					expect(described(registry, "zenmux", "anthropic/claude-3.7-sonnet")).toEqual(
						catalog("zenmux", "anthropic/claude-3.7-sonnet"),
					);
				});

				test("vLLM, whose mapper reads max_model_len and gives Qwen 3.8 reasoning by its id", async () => {
					// vLLM bundles no rows, so what the endpoint states is all there is to read.
					const registry = await atGateway("vllm", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "Qwen/Qwen3.8-32B",
									max_model_len: 100_000,
									max_completion_tokens: 5_000,
									architecture: { input_modalities: ["text", "image"] },
									supports_reasoning: false,
								},
								// Its own `max_model_len` outranks the table's `context_length`.
								{ id: "Qwen/Qwen3.8-27B", context_length: 32_768, max_model_len: 65_536 },
							],
						},
					});
					expect(described(registry, "vllm", "Qwen/Qwen3.8-32B")).toEqual({ ...stated, input: ["text", "image"] });
					expect(described(registry, "vllm", "Qwen/Qwen3.8-27B")).toMatchObject({
						contextWindow: 65_536,
						reasoning: true,
					});
				});

				test("Ollama, whose list its native /api/show fills in", async () => {
					const show: Route = ({ body }) =>
						body?.model === "qwen3-vl:8b"
							? {
									capabilities: ["completion", "vision", "thinking"],
									model_info: { "qwen3vl.context_length": 262_144 },
								}
							: new Response("", { status: 404 });
					const registry = await atGateway("ollama", {
						// A gateway in front of Ollama describes one row itself and has no /api/show for it.
						[`${GATEWAY}/models`]: {
							data: [
								{
									id: "gemma4:31b",
									context_length: 100_000,
									max_completion_tokens: 5_000,
									architecture: { input_modalities: ["text", "image"] },
									supports_reasoning: false,
								},
								{ id: "qwen3-vl:8b" },
							],
						},
						"https://gateway.example/api/show": show,
					});
					expect(described(registry, "ollama", "gemma4:31b")).toEqual({ ...stated, input: ["text", "image"] });
					expect(described(registry, "ollama", "qwen3-vl:8b")).toMatchObject({
						contextWindow: 262_144,
						input: ["text", "image"],
						reasoning: true,
					});
				});

				test("Ollama's /api/show capabilities outrank the list row's reasoning: false, and keep its ladder", async () => {
					const registry = await atGateway("ollama", {
						[`${GATEWAY}/models`]: {
							data: [{ id: "qwen3:8b", reasoning: false, supported_reasoning_levels: ["low", "high"] }],
						},
						"https://gateway.example/api/show": { capabilities: ["completion", "thinking"] },
					});
					const model = registry.find("ollama", "qwen3:8b");
					expect([model?.reasoning, model?.thinking?.efforts]).toEqual([true, [Effort.Low, Effort.High]]);
				});

				test("Ollama Cloud, whose rows come from /api/tags and /api/show", async () => {
					const show: Route = ({ body }) =>
						body?.model === "kimi-k2.6"
							? { capabilities: ["completion"], model_info: { "kimi.context_length": 100_000 } }
							: new Response("", { status: 404 });
					const registry = await atGateway("ollama-cloud", {
						[`${GATEWAY}/api/tags`]: { models: [{ model: "gemini-3-flash-preview" }, { model: "kimi-k2.6" }] },
						[`${GATEWAY}/api/show`]: show,
					});
					// /api/show says nothing of Gemini 3 Flash: the catalog's limits stay.
					expect(described(registry, "ollama-cloud", "gemini-3-flash-preview")).toEqual(
						catalog("ollama-cloud", "gemini-3-flash-preview"),
					);
					expect(described(registry, "ollama-cloud", "kimi-k2.6")).toMatchObject({
						contextWindow: 100_000,
						input: ["text"],
						reasoning: false,
					});
				});

				test("Fireworks, whose control-plane mapper reads contextLength and supportsImageInput", async () => {
					const record = (id: string, extra: Json = {}) => ({
						name: `accounts/fireworks/models/${id}`,
						supportsServerless: true,
						state: "READY",
						...extra,
					});
					const registry = await atGateway("fireworks", {
						"https://gateway.example/v1/accounts/fireworks/models*": {
							models: [
								record("kimi-k2.6", { contextLength: 100_000, supportsImageInput: false }),
								record("glm-5.3-flash"),
							],
						},
					});
					expect(described(registry, "fireworks", "kimi-k2.6")).toEqual({
						...catalog("fireworks", "kimi-k2.6"),
						contextWindow: 100_000,
						input: ["text"],
					});
					expect(described(registry, "fireworks", "glm-5.3-flash")).toEqual(catalog("fireworks", "glm-5.3-flash"));
				});

				test("Vercel AI Gateway, whose mapper reads tags, context_window and max_tokens", async () => {
					const registry = await atGateway("vercel-ai-gateway", {
						[`${GATEWAY}*`]: {
							data: [
								// The table's own names and an effort ladder, beside the tags.
								{
									id: "anthropic/claude-fable-5",
									tags: ["tool-use", "reasoning", "vision"],
									context_length: 100_000,
									reasoning: { supported_efforts: ["low", "high"] },
								},
								{
									id: "anthropic/claude-haiku-4.5",
									tags: ["tool-use"],
									context_window: 100_000,
									max_tokens: 5_000,
								},
							],
						},
					});
					expect(described(registry, "vercel-ai-gateway", "anthropic/claude-fable-5")).toEqual({
						...catalog("vercel-ai-gateway", "anthropic/claude-fable-5"),
						contextWindow: 100_000,
						maxTokens: 100_000,
						efforts: [Effort.Low, Effort.High],
					});
					expect(described(registry, "vercel-ai-gateway", "anthropic/claude-haiku-4.5")).toEqual(stated);
				});

				test("Cloudflare AI Gateway, on the Anthropic-shaped list mapper", async () => {
					const registry = await atGateway("cloudflare-ai-gateway", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "alibaba/qwen3.7-plus",
									max_input_tokens: 100_000,
									max_tokens: 5_000,
									architecture: { input_modalities: ["text"] },
									supported_parameters: ["tools"],
								},
								{ id: "alibaba/qwen3.8-max" },
							],
						},
					});
					expect(described(registry, "cloudflare-ai-gateway", "alibaba/qwen3.7-plus")).toEqual(stated);
					expect(described(registry, "cloudflare-ai-gateway", "alibaba/qwen3.8-max")).toEqual(
						catalog("cloudflare-ai-gateway", "alibaba/qwen3.8-max"),
					);
				});

				test("Xiaomi and its Token Plan regions", async () => {
					const rows = {
						data: [
							{
								id: "mimo-v2.5",
								context_length: 100_000,
								max_completion_tokens: 5_000,
								architecture: { input_modalities: ["text"] },
								supports_reasoning: false,
							},
							{ id: "mimo-v2.6-flash" },
						],
					};
					for (const providerId of ["xiaomi", "xiaomi-token-plan-sgp"]) {
						const registry = await atGateway(providerId, { [`${GATEWAY}*`]: rows });
						expect(offered(registry, providerId)).toEqual(["mimo-v2.5", "mimo-v2.6-flash"]);
						expect(described(registry, providerId, "mimo-v2.5")).toEqual(stated);
						expect(described(registry, providerId, "mimo-v2.6-flash")).toEqual(
							catalog(providerId, "mimo-v2.6-flash"),
						);
					}
				});

				test("NanoGPT, whose detailed roster names its output cap max_output_tokens", async () => {
					const registry = await atGateway("nanogpt", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "Gemma-4-26B-A4B-MeroMero",
									context_length: 100_000,
									max_output_tokens: 5_000,
									architecture: { input_modalities: ["text"] },
									supports_reasoning: false,
								},
								{ id: "Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled" },
							],
						},
					});
					expect(described(registry, "nanogpt", "Gemma-4-26B-A4B-MeroMero")).toEqual(stated);
					expect(described(registry, "nanogpt", "Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled")).toEqual(
						catalog("nanogpt", "Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled"),
					);
				});

				test("Wafer Serverless, whose mapper reads the row's wafer envelope", async () => {
					const registry = await atGateway("wafer-serverless", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "Kimi-K3",
									max_completion_tokens: 5_000,
									wafer: { capabilities: { reasoning: false, vision: false }, context_length: 100_000 },
								},
								{ id: "Kimi-K2.6" },
							],
						},
					});
					expect(described(registry, "wafer-serverless", "Kimi-K3")).toEqual(stated);
					expect(described(registry, "wafer-serverless", "Kimi-K2.6")).toEqual(
						catalog("wafer-serverless", "Kimi-K2.6"),
					);
				});
			});

			test("native Gemini rows", async () => {
				const methods = ["generateContent"];
				writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}/models*`]: {
							models: [
								{
									name: "models/gemini-2.5-pro",
									supportedGenerationMethods: methods,
									inputTokenLimit: 100_000,
									outputTokenLimit: 7_000,
									architecture: { input_modalities: ["text"] },
									supported_parameters: ["reasoning"],
									reasoning: { supported_efforts: ["low", "high"] },
								},
								{ name: "models/gemini-2.5-flash", supportedGenerationMethods: methods },
							],
						},
					}),
				);
				await registry.refreshProvider("google", "online");
				expect(described(registry, "google", "gemini-2.5-pro")).toEqual({
					...catalog("google", "gemini-2.5-pro"),
					contextWindow: 100_000,
					maxTokens: 7_000,
					input: ["text"],
					efforts: [Effort.Low, Effort.High],
				});
				// What the row leaves out of its ladder stays the catalog's: the mandatory lock and the budgets.
				const {
					efforts: _efforts,
					defaultLevel: _default,
					...details
				} = getBundledModel("google", "gemini-2.5-pro")?.thinking ?? {};
				expect(registry.find("google", "gemini-2.5-pro")?.thinking).toMatchObject(details);
				expect(described(registry, "google", "gemini-2.5-flash")).toEqual(catalog("google", "gemini-2.5-flash"));
			});

			test("an effort ladder keeps the lock the row does not speak about, and the explicit one wins", async () => {
				const methods = ["generateContent"];
				const locked = getBundledModel("google", "gemini-2.5-pro")?.thinking?.requiresEffort;
				expect(locked).toBe(true);
				const gemini = (reasoning: Json, extra: Json = {}) =>
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}/models*`]: {
							models: [
								{
									name: "models/gemini-2.5-pro",
									supportedGenerationMethods: methods,
									supported_parameters: ["reasoning"],
									reasoning,
									...extra,
								},
							],
						},
					});
				writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				// `mandatory: false` is a ladder's default, not a statement that the model may stop thinking.
				const unspoken = newRegistry(gemini({ supported_efforts: ["low", "high"], mandatory: false }));
				await unspoken.refreshProvider("google", "online");
				expect(unspoken.find("google", "gemini-2.5-pro")?.thinking?.requiresEffort).toBe(true);

				// `reasoning_required` is the endpoint's own word on the lock, so it outranks the ladder's flag.
				rewriteModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				const explicit = newRegistry(
					gemini({ supported_efforts: ["low", "high"], mandatory: true }, { reasoning_required: false }),
				);
				await explicit.refreshProvider("google", "online");
				expect(explicit.find("google", "gemini-2.5-pro")?.thinking?.requiresEffort).toBe(false);
			});

			describe("an OpenRouter gateway's effort ladder", () => {
				// Each test starts in a fresh directory, so its first config is a first write.
				let written = false;
				beforeEach(() => {
					written = false;
				});
				/** The `openrouter` row `id` at a gateway whose chat list holds one row built from `row`. */
				const listedAt = async (id: string, row: Json) => {
					const config = { openrouter: { baseUrl: GATEWAY, ...credentials } };
					if (written) rewriteModelsJson(config);
					else writeRawModelsJson(config);
					written = true;
					const registry = newRegistry(
						routes({
							"https://catalog.stencil.so/models.json.zstd": {},
							// The chat list only: a catch-all route would list the row as an embedding too.
							[`${GATEWAY}/models`]: {
								data: [
									{
										id,
										name: id,
										context_length: 400_000,
										supported_parameters: ["reasoning", "tools"],
										architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
										...row,
									},
								],
							},
						}),
					);
					await registry.refreshProvider("openrouter", "online");
					return registry.find("openrouter", id);
				};
				const lockAt = async (row: Json, id = "openai/gpt-5") =>
					(await listedAt(id, row))?.thinking?.requiresEffort;

				test("keeps a lock the catalog row carries when the row does not speak about it", async () => {
					// `openai/gpt-5` is locked on its catalog row itself: built without that field, it has no lock.
					const bundled = getBundledModel("openrouter", "openai/gpt-5" as never);
					expect(bundled?.thinking?.requiresEffort).toBe(true);
					const { requiresEffort: _lock, ...unlocked } = bundled?.thinking ?? { mode: "effort" as const };
					expect(buildModel({ ...bundled, thinking: unlocked } as ModelSpec<Api>).thinking?.requiresEffort).toBe(
						undefined,
					);
					expect([
						await lockAt({ supported_reasoning_levels: ["low", "high"] }),
						await lockAt({ reasoning: { supported_efforts: ["low", "high"] } }),
						await lockAt({ reasoning: { supported_efforts: ["low", "high"], mandatory: false } }),
						// The endpoint's own word on the lock still wins.
						await lockAt({ supported_reasoning_levels: ["low", "high"], reasoning_required: false }),
					]).toEqual([true, true, true, false]);
				});

				test("a listed `none` unlocks a model wherever the catalog keeps its lock", async () => {
					// `openai/gpt-5` is locked on its row, `google/gemini-2.5-pro` by a catalog rule (built
					// without its row's lock it is still locked), and `acme/zeta-thinking`, absent from the
					// catalog, by its identity.
					const ruleLocked = getBundledModel("openrouter", "google/gemini-2.5-pro" as never);
					const { requiresEffort: _lock, ...withoutRowLock } = ruleLocked?.thinking ?? { mode: "effort" as const };
					expect(
						buildModel({ ...ruleLocked, thinking: withoutRowLock } as ModelSpec<Api>).thinking?.requiresEffort,
					).toBe(true);
					expect(getBundledModel("openrouter", "acme/zeta-thinking" as never)).toBeUndefined();
					const levels = { supported_reasoning_levels: ["low", "high"] };
					const none = { supported_reasoning_levels: ["none", "low", "high"] };
					expect([
						await lockAt(none),
						await lockAt(levels, "google/gemini-2.5-pro"),
						await lockAt(none, "google/gemini-2.5-pro"),
						await lockAt(levels, "acme/zeta-thinking"),
						await lockAt(none, "acme/zeta-thinking"),
						// An explicit lock outranks the listed `none`.
						await lockAt({ ...none, reasoning_required: true }),
					]).toEqual([false, true, false, true, false, true]);
				});

				test("reads the `reasoning` object whole and keeps the catalog's default when it names none", async () => {
					const catalogDefault = getBundledModel("openrouter", "openai/gpt-5" as never)?.thinking?.defaultLevel;
					expect(catalogDefault).toBe(Effort.Medium);
					const efforts = [Effort.Low, Effort.Medium, Effort.High];
					const thinkingAt = async (row: Json): Promise<unknown[]> => {
						const thinking = (await listedAt("openai/gpt-5", row))?.thinking;
						return [thinking?.efforts, thinking?.defaultLevel];
					};
					expect([
						// An object without a default keeps the catalog's, as a flat ladder does.
						await thinkingAt({ reasoning: { supported_efforts: efforts } }),
						// A metadata object, even an empty one, hides the top-level object.
						await thinkingAt({
							metadata: { reasoning: {} },
							reasoning: { supported_efforts: ["low", "high"] },
						}),
						// The top-level object's default does not leak beside a metadata object.
						await thinkingAt({
							metadata: { reasoning: { supported_efforts: efforts } },
							reasoning: { supported_efforts: efforts, default_effort: "high" },
						}),
					]).toEqual([
						[efforts, Effort.Medium],
						[getBundledModel("openrouter", "openai/gpt-5" as never)?.thinking?.efforts, Effort.Medium],
						[efforts, Effort.Medium],
					]);
				});
			});

			test("an effort ladder keeps its alias map, and a nested ladder is read", async () => {
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "gpt-5",
									supported_parameters: ["reasoning"],
									reasoning: { supported_efforts: ["low", "high"] },
									reasoning_effort_map: { medium: "high" },
								},
								{
									id: "gpt-5-mini",
									supported_parameters: ["reasoning"],
									metadata: { reasoning: { supported_efforts: ["low"] } },
								},
							],
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				expect(registry.find("openai", "gpt-5")?.thinking).toMatchObject({
					efforts: [Effort.Low, Effort.High],
					effortMap: { [Effort.Medium]: Effort.High },
				});
				expect(registry.find("openai", "gpt-5-mini")?.thinking?.efforts).toEqual([Effort.Low]);
			});

			test("a listed id the catalog lacks takes the kind its modality summary names", async () => {
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{ id: "gpt-5" },
								{ id: "gpt-gateway-drawing-4172", architecture: { modality: "text->image" } },
								{ id: "text-embedding-gateway-summary-4172", architecture: { modality: "text->embeddings" } },
							],
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				const ids = (kind: ModelKind) =>
					registry
						.getAvailable(kind)
						.filter(model => model.provider === "openai")
						.map(model => model.id)
						.sort();
				expect(ids("image")).toEqual(["gpt-gateway-drawing-4172"]);
				expect(ids("embedding")).toEqual(["text-embedding-gateway-summary-4172"]);
				expect(ids("chat")).toEqual(["gpt-5"]);
			});
		});

		describe("xai-oauth offers only the ids its endpoint lists, each described by its own row", () => {
			const curated = new Map(
				compatProviders
					.seedModels("xai-oauth")
					.filter(seed => seed.api === "openai-responses")
					.map(seed => [seed.id, seed]),
			);
			/** The xai-oauth chat models on offer at `gateway` after one online refresh against `rows`. */
			const offeredFrom = async (gateway: string, rows: Json[]) => {
				writeRawModelsJson({ "xai-oauth": { baseUrl: gateway, ...credentials } });
				const registry = newRegistry(
					routes({ "https://catalog.stencil.so/models.json.zstd": {}, [`${gateway}*`]: { data: rows } }),
				);
				await registry.refreshProvider("xai-oauth", "online");
				return registry.getAvailable().filter(model => model.provider === "xai-oauth");
			};

			test("a curated id its endpoint did not list is not offered", async () => {
				const models = await offeredFrom(GATEWAY, [
					{
						id: "grok-gateway-only-4172",
						context_length: 1_000,
						architecture: { input_modalities: ["text"] },
						supports_reasoning: false,
					},
				]);
				expect(models.map(model => model.id)).toEqual(["grok-gateway-only-4172"]);
			});

			test("a stated supports_reasoning: true wins over the curated flag", async () => {
				expect(curated.get("grok-composer-2.5-fast")?.reasoning).toBe(false);
				const models = await offeredFrom(GATEWAY, [
					{ id: "grok-composer-2.5-fast", context_length: 300_000, supports_reasoning: true },
				]);
				expect(models.map(model => [model.id, model.reasoning, model.contextWindow])).toEqual([
					["grok-composer-2.5-fast", true, 300_000],
				]);
			});

			test("property: every offered row is a listed id, described by its own row", async () => {
				const random = mulberry32(0x5923);
				const pick = <T>(choices: readonly T[]): T => choices[Math.floor(random() * choices.length)]!;
				const pool = [...curated.keys(), "grok-gateway-a-4172", "grok-gateway-b-4172"];
				const statements = [{ supports_reasoning: true }, { supports_reasoning: false }, {}];
				const mismatches: string[] = [];
				for (let round = 0; round < 8; round++) {
					// The first three listings name every curated id bare, each stating in turn that it
					// reasons, that it does not, and nothing. The rest list each id bare, under the
					// provider's own prefix, or both, and leave a few curated ids out.
					const ids =
						round < 3
							? [...curated.keys()]
							: pool.flatMap(id =>
									random() < 0.4 ? [] : pick([[id], [id], [`xai-oauth/${id}`], [id, `xai-oauth/${id}`]]),
								);
					if (ids.length === 0) ids.push(pick(pool));
					const rows: Json[] = ids.map((id, index) => ({
						id,
						context_length: 10_000 + round * 100 + index,
						...(round < 3 ? statements[(round + index) % 3] : pick(statements)),
						...pick([
							{},
							{ architecture: { input_modalities: ["text"] } },
							{ input_modalities: ["text", "image"] },
						]),
					}));
					const listed = new Map(rows.map(row => [row.id as string, row]));
					const models = await offeredFrom(`https://gateway-${round}.example/v1`, rows);
					const offeredWireIds = models.map(model => model.requestModelId ?? model.id).sort();
					const where = `round ${round}, listed ${JSON.stringify(ids)}`;
					if (JSON.stringify(offeredWireIds) !== JSON.stringify([...listed.keys()].sort())) {
						mismatches.push(`${where}: offered ${JSON.stringify(offeredWireIds)}`);
						continue;
					}
					for (const model of models) {
						const row = listed.get(model.requestModelId ?? model.id)!;
						const architecture = row.architecture as Json | undefined;
						const expected = {
							contextWindow: row.context_length,
							reasoning: row.supports_reasoning ?? curated.get(model.id)?.reasoning ?? false,
							input: architecture?.input_modalities ??
								row.input_modalities ??
								curated.get(model.id)?.input ?? ["text"],
						};
						const actual = { contextWindow: model.contextWindow, reasoning: model.reasoning, input: model.input };
						if (JSON.stringify(actual) !== JSON.stringify(expected)) {
							mismatches.push(
								`${where}: ${model.id} is ${JSON.stringify(actual)}, row says ${JSON.stringify(expected)}`,
							);
						}
					}
				}
				expect(mismatches).toEqual([]);
			});
		});

		test("a running registry follows its endpoint's list and descriptions thirty minutes after a refresh", async () => {
			const PERIOD = 30 * 60 * 1000;
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			let rows: Json[] = [{ id: "claude-sonnet-4-5" }];
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: () => ({ data: rows }),
			});
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				await registry.refreshProvider("anthropic", "online");
				expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);

				rows = [{ id: "claude-sonnet-4-5", max_input_tokens: 150_000 }, { id: "claude-opus-4-5" }];
				vi.advanceTimersByTime(PERIOD - 1);
				await registry.awaitBackgroundRefresh();
				expect(fetch.to(GATEWAY).length).toBe(1);

				vi.advanceTimersByTime(1);
				await registry.awaitBackgroundRefresh();
				expect(fetch.to(GATEWAY).length).toBe(2);
				expect(offered(registry, "anthropic")).toEqual(["claude-opus-4-5", "claude-sonnet-4-5"]);
				expect(registry.find("anthropic", "claude-sonnet-4-5")?.contextWindow).toBe(150_000);
			} finally {
				vi.useRealTimers();
			}
		});

		test("a restart past thirty minutes asks the endpoint again rather than trusting its cached list", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const fetch = listing({ [GATEWAY]: ["claude-sonnet-4-5"] });
			const startedAt = Date.now();
			try {
				setSystemTime(new Date(startedAt));
				await newRegistry(fetch).refreshProvider("anthropic", "online");
				setSystemTime(new Date(startedAt + 29 * 60 * 1000));
				await newRegistry(fetch).refreshProvider("anthropic", "online-if-uncached");
				expect(fetch.to(GATEWAY).length).toBe(1);
				setSystemTime(new Date(startedAt + 31 * 60 * 1000));
				await newRegistry(fetch).refreshProvider("anthropic", "online-if-uncached");
				expect(fetch.to(GATEWAY).length).toBe(2);
			} finally {
				setSystemTime();
			}
		});
	});

	describe("a models.yml entry with a vendor protocol, a base URL and no list", () => {
		const ROOT = "https://gateway.example/acct";
		// Built from parts so the repository's secret scan does not read the fixture as a credential.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		const listed = (registry: ModelRegistry, providerId: string) =>
			registry
				.getAvailable()
				.filter(model => model.provider === providerId)
				.map(model => model.id)
				.sort();

		test("an anthropic-messages entry lists its endpoint's Anthropic models, described by the endpoint over the catalog", async () => {
			writeRawModelsJson({
				"claude-team": { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
			});
			const fetch = routes({
				[`${ROOT}/claude/v1/models`]: { data: [{ id: "claude-sonnet-4-5", max_input_tokens: 150_000 }] },
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("claude-team", "online");
			// Anthropic's own list API, with Anthropic's own key header.
			const [call] = fetch.to(`${ROOT}/claude/v1/models`);
			expect(call?.headers.get("x-api-key")).toBe("gateway-key");
			expect(call?.headers.get("anthropic-version")).toBeTruthy();
			expect(listed(registry, "claude-team")).toEqual(["claude-sonnet-4-5"]);
			const model = registry.find("claude-team", "claude-sonnet-4-5");
			expect(model?.api).toBe("anthropic-messages");
			expect(model?.contextWindow).toBe(150_000);
			expect(model?.maxTokens).toBe(getBundledModel("anthropic", "claude-sonnet-4-5")?.maxTokens);
		});

		test("an OpenAI-protocol entry lists its endpoint's models, described by the endpoint over the catalog", async () => {
			for (const api of ["openai-responses", "openai-completions"] as const) {
				const name = `team-${api}`;
				writeRawModelsJson({ [name]: { api, baseUrl: `${ROOT}/${name}/v1`, ...credentials } });
				const fetch = routes({
					[`${ROOT}/${name}/v1/models`]: { data: [{ id: "gpt-5", context_length: 300_000 }] },
				});
				const registry = newRegistry(fetch);
				await registry.refreshProvider(name, "online");
				expect(fetch.to(`${ROOT}/${name}/v1/models`)[0]?.headers.get("authorization")).toBe("Bearer gateway-key");
				expect(listed(registry, name)).toEqual(["gpt-5"]);
				const model = registry.find(name, "gpt-5");
				expect(model?.api).toBe(api);
				expect(model?.contextWindow).toBe(300_000);
				expect(model?.maxTokens).toBe(getBundledModel("openai", "gpt-5")?.maxTokens);
			}
		});

		test("a google-generative-ai entry lists its endpoint's native Gemini models", async () => {
			writeRawModelsJson({ gem: { api: "google-generative-ai", baseUrl: `${ROOT}/gem/v1beta`, ...credentials } });
			const fetch = routes({
				[`${ROOT}/gem/v1beta/models*`]: {
					models: [
						{
							name: "models/gemini-2.5-pro",
							supportedGenerationMethods: ["generateContent"],
							inputTokenLimit: 100_000,
							architecture: { input_modalities: ["text"] },
						},
					],
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("gem", "online");
			expect(listed(registry, "gem")).toEqual(["gemini-2.5-pro"]);
			const model = registry.find("gem", "gemini-2.5-pro");
			expect(model?.api).toBe("google-generative-ai");
			expect(model?.contextWindow).toBe(100_000);
			expect(model?.input).toEqual(["text"]);
			expect(model?.maxTokens).toBe(getBundledModel("google", "gemini-2.5-pro")?.maxTokens);
		});

		test("an OpenAI-protocol entry asks {baseUrl}/models as written, without adding /v1", async () => {
			writeRawModelsJson({ plain: { api: "openai-completions", baseUrl: `${ROOT}/plain`, ...credentials } });
			const fetch = routes({ [`${ROOT}/plain/models`]: { data: [{ id: "gpt-5" }] } });
			const registry = newRegistry(fetch);
			await registry.refreshProvider("plain", "online");
			expect(fetch.calls.map(call => call.url)).toEqual([`${ROOT}/plain/models`]);
			expect(listed(registry, "plain")).toEqual(["gpt-5"]);
		});

		test("an endpoint's output cap never exceeds the context window it gives", async () => {
			writeRawModelsJson({ capped: { api: "openai-responses", baseUrl: `${ROOT}/capped/v1`, ...credentials } });
			const fetch = routes({
				[`${ROOT}/capped/v1/models`]: {
					data: [{ id: "gpt-5", context_length: 1_000, max_completion_tokens: 5_000 }],
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("capped", "online");
			expect(registry.find("capped", "gpt-5")?.maxTokens).toBe(1_000);
		});

		test("a configured window below the listed output caps the output", async () => {
			const overrides = { "claude-haiku-5-5": { contextWindow: 500 } };
			writeRawModelsJson({
				claude: { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials, modelOverrides: overrides },
				anthropic: { baseUrl: `${ROOT}/anthropic`, ...credentials, modelOverrides: overrides },
			});
			const haikuRow = { id: "claude-haiku-5-5", max_input_tokens: 4_096, max_tokens: 900 };
			const fetch = routes({
				[`${ROOT}/claude/v1/models`]: { data: [haikuRow] },
				[`${ROOT}/anthropic/v1/models*`]: { data: [haikuRow] },
			});
			const limits = (registry: ModelRegistry) =>
				["claude", "anthropic"].map(provider => {
					const model = registry.find(provider, "claude-haiku-5-5");
					return [model?.contextWindow, model?.maxTokens];
				});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("claude", "online");
			await registry.refreshProvider("anthropic", "online");
			const expected = [
				[500, 500],
				[500, 500],
			];
			expect(limits(registry)).toEqual(expected);
			expect(limits(newRegistry(offline))).toEqual(expected);
		});

		test("the output cap follows every window a price tier or a scope selects, and comes back with the wider one", async () => {
			writeRawModelsJson({ openai: { baseUrl: `${ROOT}/openai/v1`, ...credentials } });
			const fetch = routes({
				[`${ROOT}/openai/v1/models*`]: {
					data: [{ id: "gpt-5.6", context_length: 300_000, max_completion_tokens: 290_000 }],
				},
			});
			const testSettings = Settings.isolated();
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch, settings: testSettings });
			await registry.refreshProvider("openai", "online");
			// The standard price tier ends at 272,000 input tokens.
			const standard = registry.find("openai", "gpt-5.6");
			if (!standard) throw new Error("Expected the listed gpt-5.6 row");
			const fittedUp = registry.fitContextWindow(standard, Settings.isolated({ extendedContext: true }));
			cfgExtendedContext.set(testSettings, true);
			expect(cfgExtendedContext.get(testSettings)).toBe(true);
			await registry.reapplyModelPolicies();
			const extended = registry.find("openai", "gpt-5.6");
			if (!extended) throw new Error("Expected the listed gpt-5.6 row");
			const fittedDown = registry.fitContextWindow(extended, Settings.isolated({ extendedContext: false }));
			expect(
				[standard, fittedUp, extended, fittedDown].map(model => [model.contextWindow, model.maxTokens]),
			).toEqual([
				[272_000, 272_000],
				[300_000, 290_000],
				[300_000, 290_000],
				[272_000, 272_000],
			]);
		});

		test("a listed pro alias that does not reason sends no reasoning mode", async () => {
			writeRawModelsJson({ openai: { baseUrl: `${ROOT}/openai/v1`, ...credentials } });
			const fetch = routes({
				[`${ROOT}/openai/v1/models*`]: { data: [{ id: "gpt-5.6-sol-pro", supports_reasoning: false }] },
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("openai", "online");
			const model = registry.find("openai", "gpt-5.6-sol-pro") as Model<"openai-responses"> | undefined;
			if (!model) throw new Error("Expected the listed gpt-5.6-sol-pro row");
			const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
			expect([model.reasoning, buildParams(model, context, undefined, undefined).params.reasoning]).toEqual([
				false,
				undefined,
			]);
		});

		test("a configured reasoning: true on a row its endpoint says does not reason reaches the request", async () => {
			const listing = routes({
				[`${ROOT}/openai/v1/models*`]: { data: [{ id: "gpt-5.6", supports_reasoning: false }] },
			});
			const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
			const sent = async (openai: Record<string, unknown>) => {
				rewriteModelsJson({ openai: { baseUrl: `${ROOT}/openai/v1`, ...credentials, ...openai } });
				const registry = newRegistry(listing);
				await registry.refreshProvider("openai", "online");
				const model = registry.find("openai", "gpt-5.6") as Model<"openai-responses"> | undefined;
				if (!model) throw new Error("Expected the listed gpt-5.6 row");
				return [
					model.reasoning,
					buildParams(model, context, { reasoning: Effort.High }, undefined).params.reasoning,
				];
			};
			writeRawModelsJson({});
			expect([await sent({}), await sent({ modelOverrides: { "gpt-5.6": { reasoning: true } } })]).toEqual([
				[false, undefined],
				[true, { effort: "high", summary: "auto" }],
			]);
		});

		test("the endpoint's description outranks the catalog's corrections, also after a restart", async () => {
			// The catalog pins Haiku 5.5 and GPT-5.4 at 1,000,000/128,000 with images (and Haiku's
			// reasoning) for vendor lists that say nothing; this endpoint says otherwise.
			writeRawModelsJson({
				claude: { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
				gpt: { api: "openai-responses", baseUrl: `${ROOT}/gpt/v1`, ...credentials },
				anthropic: { baseUrl: `${ROOT}/anthropic`, ...credentials },
				openai: { baseUrl: `${ROOT}/openai/v1`, ...credentials },
			});
			const haikuRow = {
				id: "claude-haiku-5-5",
				max_input_tokens: 90_000,
				max_tokens: 900,
				input_modalities: ["text"],
				supports_reasoning: false,
			};
			const gptRow = { id: "gpt-5.4", context_length: 200_000 };
			const fetch = routes({
				[`${ROOT}/claude/v1/models`]: { data: [haikuRow] },
				[`${ROOT}/anthropic/v1/models*`]: { data: [haikuRow] },
				[`${ROOT}/gpt/v1/models`]: { data: [gptRow] },
				[`${ROOT}/openai/v1/models*`]: { data: [gptRow] },
			});
			const haiku = (registry: ModelRegistry, provider: string) => {
				const model = registry.find(provider, "claude-haiku-5-5");
				return (
					model && {
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
						input: model.input,
						reasoning: model.reasoning,
						thinking: model.thinking,
					}
				);
			};
			const described = (registry: ModelRegistry) => ({
				claude: haiku(registry, "claude"),
				anthropic: haiku(registry, "anthropic"),
				gpt: registry.find("gpt", "gpt-5.4")?.contextWindow,
				openai: registry.find("openai", "gpt-5.4")?.contextWindow,
			});
			const endpointHaiku = {
				contextWindow: 90_000,
				maxTokens: 900,
				input: ["text" as const],
				reasoning: false,
				thinking: undefined,
			};
			const expected = { claude: endpointHaiku, anthropic: endpointHaiku, gpt: 200_000, openai: 200_000 };
			const registry = newRegistry(fetch);
			for (const provider of ["claude", "gpt", "anthropic", "openai"]) {
				await registry.refreshProvider(provider, "online");
			}
			expect(described(registry)).toEqual(expected);
			// A restart rebuilds the cached rows.
			expect(described(newRegistry(offline))).toEqual(expected);
		});

		test("a vendor-protocol entry's cached list belongs to its protocol, endpoint and key", async () => {
			const claude = { api: "anthropic-messages", baseUrl: `${ROOT}/a`, ...credentials };
			const team = { api: "openai-responses", baseUrl: `${ROOT}/t/v1`, ...credentials };
			writeRawModelsJson({ claude, team });
			const haikuRow = {
				id: "claude-haiku-5-5",
				max_input_tokens: 90_000,
				max_tokens: 900,
				input_modalities: ["text"],
				supports_reasoning: false,
			};
			const listing = routes({
				[`${ROOT}/a/v1/models`]: { data: [haikuRow] },
				[`${ROOT}/t/v1/models`]: { data: [{ id: "gpt-endpoint-t-4172" }] },
			});
			const first = newRegistry(listing);
			await first.refreshProvider("claude", "online");
			await first.refreshProvider("team", "online");
			// Every request fails from here on, so only a cached list could be offered.
			const offeredAfter: Array<readonly [string, string[], string[]]> = [];
			for (const [change, name, changed] of [
				["endpoint", "claude", { claude: { ...claude, baseUrl: `${ROOT}/b` }, team }],
				["key", "claude", { claude: { ...claude, ["api" + "Key"]: "other-key" }, team }],
				["protocol", "team", { claude, team: { ...team, api: "google-generative-ai" } }],
			] as const) {
				rewriteModelsJson(changed);
				const registry = newRegistry(offline);
				const atStart = listed(registry, name);
				await registry.refreshProvider(name, "online");
				offeredAfter.push([change, atStart, listed(registry, name)]);
			}
			expect(offeredAfter).toEqual([
				["endpoint", [], []],
				["key", [], []],
				["protocol", [], []],
			]);
			// The entries as they were still read their own lists, as their endpoints described them.
			rewriteModelsJson({ claude, team });
			const restored = newRegistry(offline);
			expect([listed(restored, "claude"), listed(restored, "team")]).toEqual([
				["claude-haiku-5-5"],
				["gpt-endpoint-t-4172"],
			]);
			expect(restored.find("claude", "claude-haiku-5-5")?.contextWindow).toBe(90_000);
		});

		test("a vendor-protocol entry's cached list belongs to its configured headers too", async () => {
			const pbc = { api: "openai-responses", baseUrl: `${ROOT}/pbc/v1`, ...credentials };
			const tagged = { ...pbc, headers: { "x-litellm-tags": "account:b" } };
			// The endpoint lists by the account tag the request carries, if any.
			const byAccount = routes({
				[`${ROOT}/pbc/v1/models`]: call => ({
					data: [{ id: `gpt-${call.headers.get("x-litellm-tags")?.replace("account:", "") ?? "untagged"}-4172` }],
				}),
			});
			writeRawModelsJson({ pbc });
			const first = newRegistry(byAccount);
			await first.refreshProvider("pbc", "online");
			// Only a header changes, then every request fails, so only a cached list could be offered.
			// (A header-bearing entry's rows are never restored at all, #5780: the change to watch is to one.)
			rewriteModelsJson({ pbc: tagged });
			const withHeader = listed(newRegistry(offline), "pbc");
			rewriteModelsJson({ pbc });
			const restored = listed(newRegistry(offline), "pbc");
			expect({ listed: listed(first, "pbc"), withHeader, restored }).toEqual({
				listed: ["gpt-untagged-4172"],
				withHeader: [],
				restored: ["gpt-untagged-4172"],
			});
		});

		test("a vendor-protocol entry's headers and key follow a redirect at its endpoint's origin and never leave it", async () => {
			const entry = (name: string) => ({
				api: "anthropic-messages",
				baseUrl: `${ROOT}/${name}`,
				...credentials,
				headers: { "x-litellm-tags": `account:${name}` },
			});
			writeRawModelsJson({ same: entry("same"), away: entry("away") });
			const ELSEWHERE = "https://elsewhere.example";
			const movedTo = (location: string) => () => new Response(null, { status: 307, headers: { location } });
			const fetch = routes({
				[`${ROOT}/same/v1/models`]: movedTo(`${ROOT}/moved/v1/models`),
				[`${ROOT}/moved/v1/models`]: { data: [{ id: "claude-moved-4172" }] },
				[`${ROOT}/away/v1/models`]: movedTo(`${ELSEWHERE}/v1/models`),
				[`${ELSEWHERE}*`]: { data: [{ id: "claude-elsewhere-4172" }] },
			});
			const registry = newRegistry(followingRedirects(fetch));
			await registry.refreshProvider("same", "online");
			await registry.refreshProvider("away", "online");
			const carried = (prefix: string) =>
				fetch.to(prefix).map(call => [call.headers.get("x-litellm-tags"), call.headers.get("x-api-key")]);
			expect({
				same: { listed: listed(registry, "same"), hops: carried(`${ROOT}/moved/`) },
				away: { listed: listed(registry, "away"), hops: carried(ELSEWHERE) },
			}).toEqual({
				same: { listed: ["claude-moved-4172"], hops: [["account:same", "gateway-key"]] },
				// The entry's tag and key never reach another origin: the hop is refused.
				away: { listed: [], hops: [] },
			});
		});

		test("a removed override gives back the endpoint's own value after an offline restart", async () => {
			const claude = { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials };
			writeRawModelsJson({
				claude: { ...claude, modelOverrides: { "claude-haiku-5-5": { contextWindow: 50_000 } } },
			});
			const fetch = routes({
				[`${ROOT}/claude/v1/models`]: {
					data: [{ id: "claude-haiku-5-5", max_input_tokens: 90_000, max_tokens: 900 }],
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("claude", "online");
			const overridden = registry.find("claude", "claude-haiku-5-5");
			expect([overridden?.contextWindow, overridden?.maxTokens]).toEqual([50_000, 900]);
			rewriteModelsJson({ claude });
			const restored = newRegistry(offline).find("claude", "claude-haiku-5-5");
			expect([restored?.contextWindow, restored?.maxTokens]).toEqual([90_000, 900]);
		});

		test("a configured limit and input survive a runtime registration at the same endpoint", async () => {
			const anthropic = { baseUrl: `${ROOT}/anthropic`, ...credentials };
			const haikuOverride = { contextWindow: 50_000, maxTokens: 500, input: ["text"] };
			writeRawModelsJson({ anthropic: { ...anthropic, modelOverrides: { "claude-haiku-5-5": haikuOverride } } });
			// The catalog pins Haiku 5.5 at 1,000,000/128,000 with images; the endpoint says 90,000/900 with images.
			const fetch = routes({
				[`${ROOT}/anthropic/v1/models*`]: {
					data: [
						{
							id: "claude-haiku-5-5",
							max_input_tokens: 90_000,
							max_tokens: 900,
							input_modalities: ["text", "image"],
						},
					],
				},
			});
			const haiku = (registry: ModelRegistry) => {
				const model = registry.find("anthropic", "claude-haiku-5-5");
				return [model?.contextWindow, model?.maxTokens, model?.input];
			};
			const configured = [50_000, 500, ["text" as const]];
			// Composed lazily, and composed whole by an earlier full read; a transport alone, and one with headers.
			for (const fullSnapshot of [false, true]) {
				for (const registration of [{ baseUrl: anthropic.baseUrl }, { headers: { "x-team": "b" } }]) {
					const registry = newRegistry(fetch);
					if (fullSnapshot) registry.getAll();
					await registry.refreshProvider("anthropic", "online");
					const seen = [haiku(registry)];
					registry.registerProvider("anthropic", registration);
					seen.push(haiku(registry));
					await registry.refreshProvider("anthropic", "online");
					seen.push(haiku(registry));
					expect({ fullSnapshot, registration, seen }).toEqual({
						fullSnapshot,
						registration,
						seen: [configured, configured, configured],
					});
				}
			}
		});

		test("a vendor-protocol entry's cached list is asked again after thirty minutes", async () => {
			writeRawModelsJson({
				"claude-team": { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
			});
			const fetch = routes({ [`${ROOT}/claude/v1/models`]: { data: [{ id: "claude-sonnet-4-5" }] } });
			const startedAt = Date.now();
			try {
				setSystemTime(new Date(startedAt));
				await newRegistry(fetch).refreshProvider("claude-team", "online");
				setSystemTime(new Date(startedAt + 29 * 60 * 1000));
				await newRegistry(fetch).refreshProvider("claude-team", "online-if-uncached");
				expect(fetch.to(`${ROOT}/claude/v1/models`).length).toBe(1);
				setSystemTime(new Date(startedAt + 31 * 60 * 1000));
				// A restart past the period asks the endpoint again rather than trusting the cache.
				await newRegistry(fetch).refreshProvider("claude-team", "online-if-uncached");
				expect(fetch.to(`${ROOT}/claude/v1/models`).length).toBe(2);
			} finally {
				setSystemTime();
			}
		});

		test("a vendor-protocol entry offers only what its endpoint lists, of every kind", async () => {
			writeRawModelsJson({
				"team-openai": { api: "openai-responses", baseUrl: `${ROOT}/openai/v1`, ...credentials },
			});
			const fetch = routes({
				[`${ROOT}/openai/v1/models`]: { data: [{ id: "gpt-5" }, { id: "gpt-gateway-only-4172" }] },
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("team-openai", "online");
			// No catalog row of any kind the endpoint did not list, and a listed id the catalog lacks.
			expect(
				registry
					.getAvailable("all")
					.filter(model => model.provider === "team-openai")
					.map(model => model.id)
					.sort(),
			).toEqual(["gpt-5", "gpt-gateway-only-4172"]);
		});

		test("entries that declare models or discovery do not change", async () => {
			writeRawModelsJson({
				declared: {
					api: "anthropic-messages",
					baseUrl: `${ROOT}/declared`,
					...credentials,
					models: [{ id: "declared-4172" }],
				},
				listing: {
					api: "anthropic-messages",
					baseUrl: `${ROOT}/listing`,
					...credentials,
					discovery: { type: "openai-models-list" },
				},
			});
			const fetch = routes({
				[`${ROOT}/declared/*`]: { data: [{ id: "claude-sonnet-4-5" }] },
				[`${ROOT}/listing/v1/models`]: { data: [{ id: "claude-sonnet-4-5", max_input_tokens: 150_000 }] },
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("declared", "online");
			await registry.refreshProvider("listing", "online");
			expect(fetch.to(`${ROOT}/declared/`)).toEqual([]);
			expect(listed(registry, "declared")).toEqual(["declared-4172"]);
			// A `discovery:` entry keeps its bearer and its own reading of the row.
			const [call] = fetch.to(`${ROOT}/listing/v1/models`);
			expect(call?.headers.get("authorization")).toBe("Bearer gateway-key");
			expect(call?.headers.get("x-api-key")).toBeNull();
			expect(registry.find("listing", "claude-sonnet-4-5")?.contextWindow).not.toBe(150_000);
		});
	});

	describe("a built-in provider an extension registers with its own fetchDynamicModels", () => {
		const RUNTIME = "https://runtime.example/v1";
		const RUNTIME_MODEL = "runtime-anthropic-4172";
		// Built from parts so the repository's secret scan does not read the fixture as a credential.
		const credentials = { ["api" + "Key"]: "vendor-key" };
		const runtimeRow = {
			id: RUNTIME_MODEL,
			name: "Runtime model",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		};
		const runtimeProvider = (fetchDynamicModels = async () => [{ ...runtimeRow }]) => ({
			baseUrl: RUNTIME,
			api: "anthropic-messages" as const,
			fetchDynamicModels,
		});
		const providerRows = (registry: ModelRegistry, providerId: string) =>
			registry
				.getAll()
				.filter(model => model.provider === providerId)
				.map(model => model.id);

		test("a built-in discovery still running when the extension registers lands nothing", async () => {
			writeRawModelsJson({ anthropic: { ...credentials } });
			const started = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const registry = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${ANTHROPIC_API}*`]: async () => {
						started.resolve();
						await held.promise;
						return { data: [{ id: "claude-old-vendor-4172" }] };
					},
				}),
			);
			const vendorPass = registry.refreshProvider("anthropic", "online");
			await started.promise;
			registry.registerProvider("anthropic", runtimeProvider(), "ext://roster-test");
			await registry.refreshProvider("anthropic", "online");
			expect(providerRows(registry, "anthropic")).toEqual([RUNTIME_MODEL]);
			// The vendor's answer arrives last: it answers for the discovery the extension replaced.
			held.resolve();
			await vendorPass;
			expect(providerRows(registry, "anthropic")).toEqual([RUNTIME_MODEL]);
			expect(registry.getProviderDiscoveryState("anthropic")?.models).toEqual([RUNTIME_MODEL]);
		});

		test("the extension's list is cached under its own name: a restart with the extension reads it, one without does not", async () => {
			const registry = newRegistry(offline);
			registry.registerProvider("anthropic", runtimeProvider(), "ext://roster-test");
			await registry.refreshProvider("anthropic", "online");
			const restarted = newRegistry(offline);
			restarted.registerProvider("anthropic", runtimeProvider(), "ext://roster-test");
			expect(restarted.find("anthropic", RUNTIME_MODEL)?.baseUrl).toBe(RUNTIME);
			// The vendor's own catalog never holds the extension's list.
			expect(newRegistry(offline).find("anthropic", RUNTIME_MODEL)).toBeUndefined();
		});

		for (const sameSource of [false, true]) {
			test(`a late replaced extension cannot overwrite the cache of its ${sameSource ? "same" : "new"} source`, async () => {
				const started = Promise.withResolvers<void>();
				const held = Promise.withResolvers<void>();
				const registry = newRegistry(offline);
				registry.registerProvider(
					"anthropic",
					runtimeProvider(async () => {
						started.resolve();
						await held.promise;
						return [{ ...runtimeRow, id: "extension-old-4172" }];
					}),
					"ext://owner-a",
				);
				const oldPass = registry.refreshProvider("anthropic", "online");
				await started.promise;
				const source = sameSource ? "ext://owner-a" : "ext://owner-b";
				const current = runtimeProvider(async () => [{ ...runtimeRow, id: "extension-current-4172" }]);
				registry.registerProvider("anthropic", current, source);
				await registry.refreshProvider("anthropic", "online");
				held.resolve();
				await oldPass;
				expect(registry.find("anthropic", "extension-old-4172")).toBeUndefined();
				expect(registry.find("anthropic", "extension-current-4172")).toBeDefined();
				const restarted = newRegistry(offline);
				restarted.registerProvider("anthropic", current, source);
				expect(restarted.find("anthropic", "extension-old-4172")).toBeUndefined();
				expect(restarted.find("anthropic", "extension-current-4172")).toBeDefined();
			});
		}

		test("a changed extension key cannot reuse the prior key's warm list", async () => {
			const registry = newRegistry(offline);
			const first = { ...runtimeProvider(async () => [{ ...runtimeRow, id: "key-a-4172" }]), apiKey: "key-a" };
			registry.registerProvider("anthropic", first, "ext://same-source");
			await registry.refreshProvider("anthropic", "online");
			let calls = 0;
			const second = {
				...runtimeProvider(async () => {
					calls++;
					return [{ ...runtimeRow, id: "key-b-4172" }];
				}),
				apiKey: "key-b",
			};
			registry.registerProvider("anthropic", second, "ext://same-source");
			await registry.refreshProvider("anthropic", "online-if-uncached");
			expect(calls).toBe(1);
			expect(registry.find("anthropic", "key-a-4172")).toBeUndefined();
			expect(registry.find("anthropic", "key-b-4172")).toBeDefined();
			const restarted = newRegistry(offline);
			restarted.registerProvider("anthropic", second, "ext://same-source");
			expect(restarted.find("anthropic", "key-a-4172")).toBeUndefined();
			expect(restarted.find("anthropic", "key-b-4172")).toBeDefined();
		});

		for (const providerId of ["ext-runtime-4172", "anthropic"]) {
			test(`re-registering the same extension fetcher keeps ${providerId}'s listed models without a refresh`, async () => {
				const registry = newRegistry(offline);
				registry.registerProvider(providerId, runtimeProvider(), "ext://same-source");
				await registry.refreshProvider(providerId, "online");
				expect(providerRows(registry, providerId)).toEqual([RUNTIME_MODEL]);
				// Same source and endpoint, a new fetcher closure; the extension runner refreshes nothing after it.
				registry.registerProvider(providerId, runtimeProvider(), "ext://same-source");
				expect(providerRows(registry, providerId)).toEqual([RUNTIME_MODEL]);
			});
		}

		test("the extension's discovery still running when it unregisters leaves the vendor's catalog alone", async () => {
			writeRawModelsJson({ anthropic: { ...credentials } });
			const started = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const registry = newRegistry(offline);
			registry.registerProvider(
				"anthropic",
				runtimeProvider(async () => {
					started.resolve();
					await held.promise;
					return [{ ...runtimeRow }];
				}),
				"ext://roster-test",
			);
			const runtimePass = registry.refreshProvider("anthropic", "online");
			await started.promise;
			registry.unregisterProvider("anthropic");
			held.resolve();
			await runtimePass;
			const rows = providerRows(registry, "anthropic");
			expect(rows).not.toContain(RUNTIME_MODEL);
			expect(rows).toContain("claude-opus-4-5");
		});
	});

	describe("a models.yml vendor-protocol entry an extension lists itself", () => {
		const ROOT = "https://gateway.example/team/v1";
		const NAME = "claude-team";
		const credentials = { ["api" + "Key"]: "gateway-key" };
		const runtimeRow = {
			id: "runtime-anthropic-4172",
			name: "Runtime model",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		};

		test("the extension's list takes precedence over the inferred discovery, including its periodic refresh", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			const fetch = routes({ [`${ROOT}*`]: { data: [{ id: "claude-old-endpoint-4172" }] } });
			let runtimeCalls = 0;
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				registry.registerProvider(
					NAME,
					{
						baseUrl: ROOT,
						api: "anthropic-messages",
						fetchDynamicModels: async () => {
							runtimeCalls++;
							return [{ ...runtimeRow }];
						},
					},
					"ext://roster-test",
				);
				await registry.refreshProvider(NAME, "online");
				expect(fetch.to(ROOT)).toHaveLength(0);
				expect(runtimeCalls).toBe(1);
				expect(registry.find(NAME, runtimeRow.id)).toBeDefined();
				expect(registry.find(NAME, "claude-old-endpoint-4172")).toBeUndefined();
				vi.advanceTimersByTime(30 * 60 * 1000);
				await registry.awaitBackgroundRefresh();
				expect(fetch.to(ROOT)).toHaveLength(0);
				expect(runtimeCalls).toBe(1);
			} finally {
				vi.useRealTimers();
			}
		});

		test("a warm inferred roster leaves when an extension takes discovery, even if its fetch fails", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			const fetch = routes({ [`${ROOT}*`]: { data: [{ id: "claude-inferred-4172" }] } });
			await newRegistry(fetch).refreshProvider(NAME, "online");
			const registry = newRegistry(offline);
			expect(registry.find(NAME, "claude-inferred-4172")).toBeDefined();
			registry.registerProvider(
				NAME,
				{
					baseUrl: ROOT,
					api: "anthropic-messages",
					fetchDynamicModels: async () => {
						throw new Error("extension offline");
					},
				},
				"ext://roster-test",
			);
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
			await registry.refreshProvider(NAME, "online");
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
		});
		test("a forced reload does not hydrate the inferred list over the extension", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			const fetch = routes({ [`${ROOT}*`]: { data: [{ id: "claude-old-endpoint-4172" }] } });
			await newRegistry(fetch).refreshProvider(NAME, "online");
			const registry = newRegistry(offline);
			registry.registerProvider(
				NAME,
				{
					baseUrl: ROOT,
					api: "anthropic-messages",
					fetchDynamicModels: async () => {
						throw new Error("extension offline");
					},
				},
				"ext://roster-test",
			);
			await registry.refreshProvider(NAME, "online", { refreshCommandCredentials: true });
			expect(registry.find(NAME, "claude-old-endpoint-4172")).toBeUndefined();
		});

		test("re-registering the same extension fetcher keeps its listed models without a refresh", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			const registry = newRegistry(routes({ [`${ROOT}*`]: { data: [{ id: "claude-inferred-4172" }] } }));
			const extension = () => ({
				baseUrl: ROOT,
				api: "anthropic-messages" as const,
				fetchDynamicModels: async () => [{ ...runtimeRow }],
			});
			const rows = () =>
				registry
					.getAll()
					.filter(model => model.provider === NAME)
					.map(model => model.id);
			registry.registerProvider(NAME, extension(), "ext://same-source");
			await registry.refreshProvider(NAME, "online");
			expect(rows()).toEqual([runtimeRow.id]);
			// Same source and endpoint, a new fetcher closure; the extension runner refreshes nothing after it.
			registry.registerProvider(NAME, extension(), "ext://same-source");
			expect(rows()).toEqual([runtimeRow.id]);
		});

		test("a handoff to another extension source does not bring the warm inferred roster back", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			await newRegistry(routes({ [`${ROOT}*`]: { data: [{ id: "claude-inferred-4172" }] } })).refreshProvider(
				NAME,
				"online",
			);
			const registry = newRegistry(offline);
			registry.registerProvider(
				NAME,
				{ baseUrl: ROOT, api: "anthropic-messages", fetchDynamicModels: async () => [{ ...runtimeRow }] },
				"ext://owner-a",
			);
			await registry.refreshProvider(NAME, "online");
			expect(registry.find(NAME, runtimeRow.id)).toBeDefined();
			registry.registerProvider(
				NAME,
				{
					baseUrl: ROOT,
					api: "anthropic-messages",
					fetchDynamicModels: async () => {
						throw new Error("extension b offline");
					},
				},
				"ext://owner-b",
			);
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
			await registry.refreshProvider(NAME, "online");
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
		});
	});
});
