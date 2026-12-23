// A model-list request carries only the headers configured for the address it goes to, and a redirect to
// another origin drops the configured headers and every credential header.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import * as modelCache from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";

const ADDRESS_A = "https://list-a.example/v1";
const ADDRESS_B = "https://list-b.example/v1";
const KEY_FIELD = "api" + "Key";
const KEY_A = "key-list-a";
const KEY_B = "key-list-b";

interface Listed {
	url: string;
	host: string;
	key: string | null;
	tenant: string | null;
	oldOnly: string | null;
	extra?: string | null;
}

let dir: string;
let auth: AuthStorage;

beforeEach(async () => {
	dir = path.join(os.tmpdir(), `endpoint-list-headers-${Snowflake.next()}`);
	fs.mkdirSync(dir, { recursive: true });
	auth = await AuthStorage.create(":memory:");
});
afterEach(() => {
	auth.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

function writeModels(providers: Record<string, unknown>): string {
	const modelsPath = path.join(dir, "models.yml");
	fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
	return modelsPath;
}

/** Records every list request and answers each address with one model. */
function listHarness(extra?: (url: URL) => Response | undefined) {
	const lists: Listed[] = [];
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? input : new Request(String(input), init);
		const headers = new Headers(init?.headers ?? request.headers);
		const url = new URL(request.url);
		const answer = extra?.(url);
		if (answer) {
			if (url.pathname.endsWith("/models")) {
				const authorization = headers.get("authorization");
				lists.push({
					url: url.toString(),
					host: url.hostname,
					key: authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : authorization,
					tenant: headers.get("x-tenant"),
					oldOnly: headers.get("x-old-only"),
					extra: headers.get("x-extra"),
				});
			}
			return answer;
		}
		if (!url.pathname.endsWith("/models")) return new Response("not found", { status: 404 });
		const authorization = headers.get("authorization");
		lists.push({
			url: url.toString(),
			host: url.hostname,
			key: authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : authorization,
			tenant: headers.get("x-tenant"),
			oldOnly: headers.get("x-old-only"),
			extra: headers.get("x-extra"),
		});
		return Response.json({ object: "list", data: [{ id: "gpt-4o" }] });
	}) as FetchImpl;
	return {
		fetch,
		lists,
		at(host: string) {
			return lists.filter(entry => entry.host === host);
		},
	};
}

function registry(modelsPath: string, fetch: FetchImpl): ModelRegistry {
	return new ModelRegistry(auth, modelsPath, { fetch, cacheDbPath: path.join(dir, "models.db") });
}

interface Hop {
	host: string;
	path: string;
	authorization: string | null;
	apiKeyHeader: string | null;
	googKey: string | null;
	tenant: string | null;
	userAgent: string | null;
}

/**
 * A fetch that follows a redirect itself, as Bun's does, unless the caller asks for `redirect:
 * "manual"`: the next hop keeps every header but `authorization`, which is how Bun forwards
 * `x-api-key` and `x-goog-api-key` to another origin. `route` answers each hop.
 */
function followingFetch(route: (url: URL) => Response) {
	const hops: Hop[] = [];
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		let url = new URL(input instanceof Request ? input.url : String(input));
		let headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		for (let hop = 0; hop < 10; hop++) {
			hops.push({
				host: url.hostname,
				path: url.pathname,
				authorization: headers.get("authorization"),
				apiKeyHeader: headers.get("x-api-key"),
				googKey: headers.get("x-goog-api-key"),
				tenant: headers.get("x-tenant"),
				userAgent: headers.get("user-agent"),
			});
			const response = route(url);
			const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
			if (!location || init?.redirect === "manual") return response;
			const next = new URL(location, url);
			if (next.origin !== url.origin) {
				headers = new Headers(headers);
				headers.delete("authorization");
			}
			url = next;
		}
		throw new Error("too many redirects");
	}) as FetchImpl;
	return { fetch, hops };
}

const FROM = "https://boundary-first.example";
const TO = "https://boundary-second.example";

/** Redirects every request on the first origin to the same path on the second, which answers `body`. */
function redirectingRoute(body: (url: URL) => unknown) {
	return (url: URL): Response =>
		url.origin === FROM
			? new Response(null, { status: 307, headers: { location: `${TO}${url.pathname}${url.search}` } })
			: url.origin === TO
				? Response.json(body(url))
				: new Response("", { status: 404 });
}

test.each([
	{
		provider: "anthropic",
		header: "apiKeyHeader" as const,
		body: () => ({ data: [{ id: "claude-review-boundary", type: "model" }], has_more: false }),
	},
	{
		provider: "google",
		header: "googKey" as const,
		body: () => ({
			models: [{ name: "models/gemini-review-boundary", supportedGenerationMethods: ["generateContent"] }],
		}),
	},
])(
	"B2b-redirect-key: $provider's key header stays on its own origin when its list is redirected, with no header configured",
	async ({ provider, header, body }) => {
		const wire = followingFetch(redirectingRoute(body));
		const models = registry(writeModels({ [provider]: { baseUrl: `${FROM}/v1`, [KEY_FIELD]: KEY_A } }), wire.fetch);
		await models.refreshProvider(provider, "online");
		const first = wire.hops.filter(hop => `https://${hop.host}` === FROM);
		const second = wire.hops.filter(hop => `https://${hop.host}` === TO);
		// Controls: the list asked the first origin with the key, and the redirect reached the second.
		expect(first.length).toBeGreaterThan(0);
		expect(first[0]?.[header]).toBe(KEY_A);
		expect(second.length).toBeGreaterThan(0);
		for (const hop of second) expect(hop[header]).toBeNull();
	},
);

test.each([
	{
		api: "openai-completions",
		headers: { "X-Tenant": "tenant-a" },
		keyHeader: "authorization" as const,
		key: `Bearer ${KEY_A}`,
		body: () => ({ object: "list", data: [{ id: "gpt-review-boundary" }] }),
	},
	{
		api: "google-generative-ai",
		// A configured key header does not replace the entry's key.
		headers: { "X-Tenant": "tenant-a", "X-Goog-Api-Key": "configured-not-a-secret" },
		keyHeader: "googKey" as const,
		key: KEY_A,
		body: () => ({
			models: [{ name: "models/gemini-review-boundary", supportedGenerationMethods: ["generateContent"] }],
		}),
	},
])(
	"B2b-redirect-vendor-entry: a models.yml $api vendor entry's list carries its headers to its own origin and none to another",
	async ({ api, headers, keyHeader, key, body }) => {
		const wire = followingFetch(redirectingRoute(body));
		const models = registry(
			writeModels({ "route-review": { api, baseUrl: `${FROM}/v1`, [KEY_FIELD]: KEY_A, headers } }),
			wire.fetch,
		);
		await models.refreshProvider("route-review", "online");
		const first = wire.hops.filter(hop => `https://${hop.host}` === FROM);
		const second = wire.hops.filter(hop => `https://${hop.host}` === TO);
		expect(first[0]?.tenant).toBe("tenant-a");
		expect(first[0]?.[keyHeader]).toBe(key);
		expect(second.length).toBeGreaterThan(0);
		for (const hop of second) {
			expect(hop.tenant).toBeNull();
			expect(hop.authorization).toBeNull();
			expect(hop.googKey).toBeNull();
		}
	},
);

test("B2b-redirect-user-agent: a vendor entry's configured User-Agent stays on its own origin", async () => {
	const wire = followingFetch(redirectingRoute(() => ({ object: "list", data: [{ id: "gpt-review-boundary" }] })));
	const models = registry(
		writeModels({
			"route-review": {
				api: "openai-completions",
				baseUrl: `${FROM}/v1`,
				[KEY_FIELD]: KEY_A,
				headers: { "User-Agent": "tenant-agent/1" },
			},
		}),
		wire.fetch,
	);
	await models.refreshProvider("route-review", "online");
	const first = wire.hops.filter(hop => `https://${hop.host}` === FROM);
	const second = wire.hops.filter(hop => `https://${hop.host}` === TO);
	// Control: the first origin got the configured value.
	expect(first[0]?.userAgent).toBe("tenant-agent/1");
	expect(second.length).toBeGreaterThan(0);
	for (const hop of second) expect(hop.userAgent).not.toBe("tenant-agent/1");
});

test("control: a LiteLLM gateway list redirected to another origin carries no credential", async () => {
	// A control, green before the boundary too: the gateway's list request sends no configured header,
	// and fetch drops `authorization` across origins. The boundary still guards it.
	const wire = followingFetch(redirectingRoute(() => ({ data: [{ id: "openai/gpt-4o-mini", mode: "chat" }] })));
	const models = registry(
		writeModels({
			openai: { baseUrl: `${FROM}/v1`, [KEY_FIELD]: KEY_A, gateway: "litellm", headers: { "X-Tenant": "tenant-a" } },
		}),
		wire.fetch,
	);
	await models.refreshProvider("openai", "online");
	const second = wire.hops.filter(hop => `https://${hop.host}` === TO);
	expect(wire.hops.some(hop => `https://${hop.host}` === FROM)).toBe(true);
	expect(second.length).toBeGreaterThan(0);
	for (const hop of second) {
		expect(hop.authorization).toBeNull();
		expect(hop.apiKeyHeader).toBeNull();
		expect(hop.tenant).toBeNull();
	}
});

test("vendor entry moved by a registration: no list request takes the new key to the old address", async () => {
	const OLD = "https://old-route.example/v1";
	const NEW = "https://new-route.example/v1";
	const wire = listHarness();
	const models = registry(
		writeModels({ "route-review": { api: "openai-completions", baseUrl: OLD, [KEY_FIELD]: KEY_A } }),
		wire.fetch,
	);
	await models.refreshProvider("route-review", "online");
	// Control: before the registration the entry lists its own address with its own key.
	expect(wire.at("old-route.example").map(entry => entry.key)).toEqual([KEY_A]);
	models.registerProvider("route-review", { baseUrl: NEW, apiKey: KEY_B }, "ext://route-review");
	await models.refreshProvider("route-review", "online");
	expect(wire.at("old-route.example").filter(entry => entry.key === KEY_B)).toEqual([]);
});

test("vendor entry under a runtime key: an empty list replaces none of the rows the configured key listed", async () => {
	const GATEWAY = "https://claude-team.example";
	let rows: Array<{ id: string; type: string }> = [{ id: "claude-sonnet-4-5", type: "model" }];
	const fetch: FetchImpl = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin !== GATEWAY || !url.pathname.endsWith("/models")) return new Response("", { status: 404 });
		return Response.json({ data: rows, has_more: false });
	}) as FetchImpl;
	const models = registry(
		writeModels({ "claude-team": { api: "anthropic-messages", baseUrl: GATEWAY, [KEY_FIELD]: KEY_A } }),
		fetch,
	);
	await models.refreshProvider("claude-team", "online");
	const offered = () =>
		models
			.getAvailable()
			.filter(model => model.provider === "claude-team")
			.map(model => model.id);
	// Control: the configured key's list landed.
	expect(offered()).toEqual(["claude-sonnet-4-5"]);
	auth.keys.setRuntime("claude-team", "key-runtime");
	rows = [];
	await models.refreshProvider("claude-team", "online");
	expect(offered()).toEqual(["claude-sonnet-4-5"]);
});

test("google scoped to another API: a native row the relay lists keeps Google's own address", async () => {
	const RELAY = "https://relay.example/v1";
	const VENDOR = "https://generativelanguage.googleapis.com/v1beta";
	// Not bundled, so only the relay's list can offer it.
	const listed = {
		models: [{ name: "models/gemini-review-native", supportedGenerationMethods: ["generateContent"] }],
	};
	// Only the relay lists: a native list asked of Google instead offers nothing.
	const fetch: FetchImpl = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin === new URL(RELAY).origin && url.pathname.endsWith("/models")) return Response.json(listed);
		return new Response("", { status: 404 });
	}) as FetchImpl;
	const models = registry(
		writeModels({ google: { api: "openai-completions", baseUrl: RELAY, [KEY_FIELD]: KEY_A } }),
		fetch,
	);
	await models.refreshProvider("google", "online");
	const row = models.find("google", "gemini-review-native");
	// Control: the relay's list landed, as a native Gemini row.
	expect(row?.api).toBe("google-generative-ai");
	// The scope sends only `openai-completions` to the relay: a native request goes to Google.
	expect(row?.baseUrl).toBe(VENDOR);
});

test("google scoped to its native API: a judge the relay lists keeps the judge's own address", async () => {
	const RELAY = "https://relay.example/v1beta";
	const judge = getBundledModel("google", "gemini-decision-1");
	expect(judge?.api).not.toBe("google-generative-ai");
	const listed = {
		models: [
			{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
			{ name: "models/gemini-decision-1", supportedGenerationMethods: [] },
		],
	};
	const fetch: FetchImpl = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin === new URL(RELAY).origin && url.pathname.endsWith("/models")) return Response.json(listed);
		return new Response("", { status: 404 });
	}) as FetchImpl;
	const models = registry(
		writeModels({ google: { api: "google-generative-ai", baseUrl: RELAY, [KEY_FIELD]: KEY_A } }),
		fetch,
	);
	await models.refreshProvider("google", "online");
	// Control: the native row the scope sends to the relay is the relay's.
	expect(models.find("google", "gemini-2.5-pro")?.baseUrl).toBe(RELAY);
	// The judge's API is not in the scope: it keeps its own root.
	expect(models.find("google", "gemini-decision-1")?.baseUrl).toBe(judge?.baseUrl);
});

/** A vendor-protocol entry's list: answers `rows(key)` for the request's bearer, and records each key asked. */
function keyedList(rows: (key: string | null) => Array<{ id: string }>) {
	const keys: Array<string | null> = [];
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (!url.pathname.endsWith("/models")) return new Response("", { status: 404 });
		const authorization = new Headers(init?.headers).get("authorization");
		const key = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : authorization;
		keys.push(key);
		return Response.json({ object: "list", data: rows(key) });
	}) as FetchImpl;
	return { fetch, keys };
}

const offeredBy = (models: ModelRegistry, provider: string) =>
	models
		.getAvailable()
		.filter(model => model.provider === provider)
		.map(model => model.id)
		.sort();

test("vendor entry with a key-only registration: it lists its own address with that key, and keeps its models", async () => {
	const wire = keyedList(key => [{ id: key === KEY_B ? "gpt-review-key-b" : "gpt-review-key-a" }]);
	const models = registry(
		writeModels({ "route-review": { api: "openai-completions", baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } }),
		wire.fetch,
	);
	await models.refreshProvider("route-review", "online");
	expect(offeredBy(models, "route-review")).toEqual(["gpt-review-key-a"]);
	models.registerProvider("route-review", { apiKey: KEY_B }, "ext://key-only");
	await models.refreshProvider("route-review", "online");
	expect(wire.keys.at(-1)).toBe(KEY_B);
	expect(offeredBy(models, "route-review")).toEqual(["gpt-review-key-b"]);
});

test("vendor entry under a runtime key: a nonempty list adds its rows beside the configured key's", async () => {
	const wire = keyedList(key => [{ id: key === "key-runtime" ? "gpt-review-runtime-only" : "gpt-review-configured" }]);
	const models = registry(
		writeModels({ "route-review": { api: "openai-completions", baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } }),
		wire.fetch,
	);
	await models.refreshProvider("route-review", "online");
	expect(offeredBy(models, "route-review")).toEqual(["gpt-review-configured"]);
	auth.keys.setRuntime("route-review", "key-runtime");
	await models.refreshProvider("route-review", "online");
	// Control: the runtime key's list was asked.
	expect(wire.keys.at(-1)).toBe("key-runtime");
	expect(offeredBy(models, "route-review")).toEqual(["gpt-review-configured", "gpt-review-runtime-only"]);
});

test("vendor entry under a runtime key: a fresh row the configured key stored does not stand in for asking", async () => {
	const wire = keyedList(key => [{ id: key === "key-runtime" ? "gpt-review-runtime-only" : "gpt-review-configured" }]);
	const modelsPath = writeModels({
		"route-review": { api: "openai-completions", baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A },
	});
	await registry(modelsPath, wire.fetch).refreshProvider("route-review", "online");
	auth.keys.setRuntime("route-review", "key-runtime");
	const restarted = registry(modelsPath, wire.fetch);
	await restarted.refreshProvider("route-review", "online-if-uncached");
	expect(wire.keys).toEqual([KEY_A, "key-runtime"]);
	expect(offeredBy(restarted, "route-review")).toContain("gpt-review-runtime-only");
});

test("vendor entry under a runtime key: a restart keeps the configured key's cached rows beside the runtime key's list", async () => {
	const wire = keyedList(key => [{ id: key === "key-runtime" ? "gpt-review-runtime-only" : "gpt-review-configured" }]);
	const modelsPath = writeModels({
		"route-review": { api: "openai-completions", baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A },
	});
	await registry(modelsPath, wire.fetch).refreshProvider("route-review", "online");
	auth.keys.setRuntime("route-review", "key-runtime");
	const restarted = registry(modelsPath, wire.fetch);
	// Control: this row comes from the cache, so the last assertion checks the cached layer.
	expect(offeredBy(restarted, "route-review")).toEqual(["gpt-review-configured"]);
	await restarted.refreshProvider("route-review", "online-if-uncached");
	// Control: the runtime key's list was asked, so the last assertion checks what its landing left.
	expect(wire.keys.at(-1)).toBe("key-runtime");
	expect(offeredBy(restarted, "route-review")).toEqual(["gpt-review-configured", "gpt-review-runtime-only"]);
});

test("built-in at another endpoint under a runtime key: a fresh row the configured key stored does not stand in for asking", async () => {
	const wire = keyedList(key => [{ id: key === "key-runtime" ? "gpt-review-runtime-only" : "gpt-4o" }]);
	const modelsPath = writeModels({ openai: { baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } });
	await registry(modelsPath, wire.fetch).refreshProvider("openai", "online");
	auth.keys.setRuntime("openai", "key-runtime");
	const restarted = registry(modelsPath, wire.fetch);
	await restarted.refreshProvider("openai", "online-if-uncached");
	expect(wire.keys).toEqual([KEY_A, "key-runtime"]);
	expect(restarted.find("openai", "gpt-review-runtime-only")).toBeDefined();
});

test("built-in at another endpoint under a runtime key: a restart keeps the configured key's cached rows beside the runtime key's list", async () => {
	const wire = keyedList(key => [{ id: key === "key-runtime" ? "gpt-team-b" : "gpt-team-a" }]);
	const modelsPath = writeModels({ openai: { baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } });
	await registry(modelsPath, wire.fetch).refreshProvider("openai", "online");
	auth.keys.setRuntime("openai", "key-runtime");
	const restarted = registry(modelsPath, wire.fetch);
	// Control: this row comes from the cache, so the last assertion checks the cached layer.
	expect(offeredBy(restarted, "openai")).toContain("gpt-team-a");
	await restarted.refreshProvider("openai", "online-if-uncached");
	// Control: the runtime key's list was asked, so the last assertion checks what its landing left.
	expect(wire.keys.at(-1)).toBe("key-runtime");
	expect(offeredBy(restarted, "openai")).toEqual(expect.arrayContaining(["gpt-team-a", "gpt-team-b"]));
});

test("an extension row with no root of its own takes the registration's address", async () => {
	const EXT = "https://extension-route.example/v1";
	const row = (id: string) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	});
	const models = registry(writeModels({}), (async () => new Response("", { status: 404 })) as FetchImpl);
	models.registerProvider(
		"ext-route",
		{
			baseUrl: EXT,
			apiKey: KEY_A,
			api: "openai-completions",
			models: [row("ext-static")],
			fetchDynamicModels: async () => [row("ext-listed")],
		},
		"ext://route",
	);
	await models.refreshProvider("ext-route", "online");
	// Control: the static row keeps the registration's address.
	expect(models.find("ext-route", "ext-static")?.baseUrl).toBe(EXT);
	expect(models.find("ext-route", "ext-listed")?.baseUrl).toBe(EXT);
});

test("Ollama behind a Basic-auth proxy: the configured Authorization header reaches the list", async () => {
	const OLLAMA = "https://ollama-proxy.example";
	const BASIC = `Basic ${btoa("user:pass")}`;
	const seen: Array<string | null> = [];
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		seen.push(new Headers(init?.headers).get("authorization"));
		if (url.pathname.endsWith("/api/tags")) return Response.json({ models: [{ name: "llama-review:latest" }] });
		if (url.pathname.endsWith("/api/show")) return Response.json({ capabilities: ["completion"] });
		return new Response("", { status: 404 });
	}) as FetchImpl;
	const models = registry(
		writeModels({
			"ollama-proxy": {
				baseUrl: `${OLLAMA}/v1`,
				api: "openai-completions",
				[KEY_FIELD]: KEY_A,
				headers: { Authorization: BASIC },
				discovery: { type: "ollama" },
			},
		}),
		fetch,
	);
	await models.refreshProvider("ollama-proxy", "online");
	expect(seen.length).toBeGreaterThan(0);
	for (const authorization of seen) expect(authorization).toBe(BASIC);
});

test("vendor entry moved during its auth preflight: no list request takes the new key to the old address", async () => {
	const OLD = "https://old-route.example/v1";
	const NEW = "https://new-route.example/v1";
	const wire = listHarness();
	const models = registry(
		writeModels({ "route-review": { api: "openai-completions", baseUrl: OLD, [KEY_FIELD]: KEY_A } }),
		wire.fetch,
	);
	// Hold the preflight's key read, and move the entry while it waits.
	const peeking = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	const peek = auth.keys.peek.bind(auth.keys);
	auth.keys.peek = (async (...args: Parameters<typeof peek>) => {
		peeking.resolve();
		await held.promise;
		return peek(...args);
	}) as typeof peek;
	const refresh = models.refreshProvider("route-review", "online");
	await peeking.promise;
	models.registerProvider("route-review", { baseUrl: NEW, apiKey: KEY_B }, "ext://route-review");
	held.resolve();
	await refresh;
	expect(wire.at("old-route.example").filter(entry => entry.key === KEY_B)).toEqual([]);
});

test("vendor entry with a key-only registration during its cache read: a restart on the configured key reads none of the new key's list", async () => {
	const wire = keyedList(key => [{ id: key === KEY_B ? "gpt-review-key-b" : "gpt-review-key-a" }]);
	const modelsPath = writeModels({
		"route-review": { api: "openai-completions", baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A },
	});
	const models = registry(modelsPath, wire.fetch);
	// The registration lands while the pass reads its cache row, after the pass named that row.
	const read = modelCache.readModelCacheSteps;
	let registered = false;
	function* registeringRead(providerId: string, ttlMs: number, now: () => number, dbPath?: string) {
		if (!registered && providerId.startsWith("route-review:")) {
			registered = true;
			models.registerProvider("route-review", { apiKey: KEY_B }, "ext://key-only");
		}
		return yield* read(providerId, ttlMs, now, dbPath);
	}
	const reads = spyOn(modelCache, "readModelCacheSteps").mockImplementation(registeringRead as typeof read);
	try {
		await models.refreshProvider("route-review", "online");
	} finally {
		reads.mockRestore();
	}
	// Control: the registration ran inside that pass's cache read, the window under test.
	expect(registered).toBe(true);
	const restarted = registry(modelsPath, wire.fetch);
	await restarted.refreshProvider("route-review", "online-if-uncached");
	expect(wire.keys.at(-1)).toBe(KEY_A);
	expect(offeredBy(restarted, "route-review")).toEqual(["gpt-review-key-a"]);
});

test("google with a scope change: a restart reads no Google row the earlier scope stored", async () => {
	const RELAY = "https://relay.example/v1beta";
	const judge = getBundledModel("google", "gemini-decision-1");
	const listed = {
		models: [
			{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
			{ name: "models/gemini-decision-1", supportedGenerationMethods: [] },
		],
	};
	const fetch: FetchImpl = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin === new URL(RELAY).origin && url.pathname.endsWith("/models")) return Response.json(listed);
		return new Response("", { status: 404 });
	}) as FetchImpl;
	// Unscoped, the relay serves the judge too.
	const unscoped = registry(writeModels({ google: { baseUrl: RELAY, [KEY_FIELD]: KEY_A } }), fetch);
	await unscoped.refreshProvider("google", "online");
	expect(unscoped.find("google", "gemini-decision-1")?.baseUrl).toBe(RELAY);
	// Scoped to the native API, the judge's API is no longer sent to the relay.
	const restarted = registry(
		writeModels({ google: { api: "google-generative-ai", baseUrl: RELAY, [KEY_FIELD]: KEY_A } }),
		fetch,
	);
	await restarted.refreshProvider("google", "offline");
	expect(restarted.find("google", "gemini-decision-1")?.baseUrl).toBe(judge?.baseUrl);
});

test("built-in at another endpoint under a runtime key: its list removes none of the rows the configured key listed", async () => {
	const wire = keyedList(key => [{ id: key === "key-runtime" ? "gpt-team-b" : "gpt-team-a" }]);
	const models = registry(writeModels({ openai: { baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } }), wire.fetch);
	await models.refreshProvider("openai", "online");
	// Control: the configured key's list landed.
	expect(offeredBy(models, "openai")).toContain("gpt-team-a");
	auth.keys.setRuntime("openai", "key-runtime");
	await models.refreshProvider("openai", "online");
	expect(wire.keys.at(-1)).toBe("key-runtime");
	expect(offeredBy(models, "openai")).toEqual(expect.arrayContaining(["gpt-team-a", "gpt-team-b"]));
});

test("vendor entry under a runtime key: a failed refresh replays none of the configured key's rows", async () => {
	let up = true;
	const keys: Array<string | null> = [];
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (!url.pathname.endsWith("/models")) return new Response("", { status: 404 });
		const authorization = new Headers(init?.headers).get("authorization");
		const key = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : authorization;
		keys.push(key);
		if (key === "key-runtime" && !up) return new Response("", { status: 503 });
		const contextLength = key === "key-runtime" ? 200_000 : 100_000;
		return Response.json({ object: "list", data: [{ id: "gpt-review-shared", context_length: contextLength }] });
	}) as FetchImpl;
	const models = registry(
		writeModels({ "route-review": { api: "openai-completions", baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } }),
		fetch,
	);
	const window = () => models.find("route-review", "gpt-review-shared")?.contextWindow;
	await models.refreshProvider("route-review", "online");
	expect(window()).toBe(100_000);
	auth.keys.setRuntime("route-review", "key-runtime");
	await models.refreshProvider("route-review", "online");
	// Control: the runtime key's list landed over the configured key's row.
	expect(window()).toBe(200_000);
	up = false;
	await models.refreshProvider("route-review", "online");
	expect(keys.at(-1)).toBe("key-runtime");
	expect(window()).toBe(200_000);
});

test("built-in at another endpoint under a runtime key: a failed refresh removes none of the rows that key's list added", async () => {
	let up = true;
	const keys: Array<string | null> = [];
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (!url.pathname.endsWith("/models")) return new Response("", { status: 404 });
		const authorization = new Headers(init?.headers).get("authorization");
		const key = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : authorization;
		keys.push(key);
		if (!up) return new Response("", { status: 503 });
		return Response.json({ object: "list", data: [{ id: key === "key-runtime" ? "gpt-team-b" : "gpt-team-a" }] });
	}) as FetchImpl;
	const models = registry(writeModels({ openai: { baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } }), fetch);
	auth.keys.setRuntime("openai", "key-runtime");
	await models.refreshProvider("openai", "online");
	// Control: the row the failed refresh must keep is offered before it.
	expect(offeredBy(models, "openai")).toContain("gpt-team-b");
	up = false;
	await models.refreshProvider("openai", "online");
	// Control: the failed list was the runtime key's, the path under test.
	expect(keys.at(-1)).toBe("key-runtime");
	expect(offeredBy(models, "openai")).toContain("gpt-team-b");
});

test("built-in at another endpoint under a runtime key: a failed refresh keeps that key's description of a catalog model", async () => {
	let up = true;
	const keys: Array<string | null> = [];
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (!url.pathname.endsWith("/models")) return new Response("", { status: 404 });
		const authorization = new Headers(init?.headers).get("authorization");
		const key = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : authorization;
		keys.push(key);
		if (!up) return new Response("", { status: 503 });
		return Response.json({ object: "list", data: [{ id: "gpt-4o", context_length: 200_000 }] });
	}) as FetchImpl;
	const models = registry(writeModels({ openai: { baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } }), fetch);
	// Control: the catalog gives another window, so the last assertion tells the two descriptions apart.
	expect(getBundledModel("openai", "gpt-4o")?.contextWindow).not.toBe(200_000);
	auth.keys.setRuntime("openai", "key-runtime");
	await models.refreshProvider("openai", "online");
	// Control: the runtime key's description is the one offered before the failure.
	expect(models.find("openai", "gpt-4o")?.contextWindow).toBe(200_000);
	up = false;
	await models.refreshProvider("openai", "online");
	// Control: the failed list was the runtime key's, the path under test.
	expect(keys.at(-1)).toBe("key-runtime");
	expect(models.find("openai", "gpt-4o")?.contextWindow).toBe(200_000);
});

test("built-in at another endpoint under a runtime key: a list that leaves out a catalog model keeps the configured key's description of it", async () => {
	const keys: Array<string | null> = [];
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (!url.pathname.endsWith("/models")) return new Response("", { status: 404 });
		const authorization = new Headers(init?.headers).get("authorization");
		const key = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : authorization;
		keys.push(key);
		const data = key === "key-runtime" ? [{ id: "gpt-team-b" }] : [{ id: "gpt-4o", context_length: 200_000 }];
		return Response.json({ object: "list", data });
	}) as FetchImpl;
	const models = registry(writeModels({ openai: { baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } }), fetch);
	// Control: the catalog gives another window, so the last assertion tells the two descriptions apart.
	expect(getBundledModel("openai", "gpt-4o")?.contextWindow).not.toBe(200_000);
	await models.refreshProvider("openai", "online");
	// Control: the configured key's description is the one offered before the runtime key's list.
	expect(models.find("openai", "gpt-4o")?.contextWindow).toBe(200_000);
	auth.keys.setRuntime("openai", "key-runtime");
	await models.refreshProvider("openai", "online");
	// Controls: the runtime key's list was asked, and its row landed.
	expect(keys.at(-1)).toBe("key-runtime");
	expect(offeredBy(models, "openai")).toContain("gpt-team-b");
	expect(models.find("openai", "gpt-4o")?.contextWindow).toBe(200_000);
});

test("vendor entry with a header-only registration: a reload that moves the entry sends none of its headers to the new address", async () => {
	const wire = listHarness();
	const models = registry(
		writeModels({ "route-review": { api: "openai-completions", baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } }),
		wire.fetch,
	);
	// The registration names no address, so its header is bound to none.
	models.registerProvider("route-review", { headers: { "X-Old-Only": "old-secret" } }, "ext://header-only");
	writeModels({ "route-review": { api: "openai-completions", baseUrl: ADDRESS_B, [KEY_FIELD]: KEY_A } });
	await models.refresh("offline");
	await models.refreshProvider("route-review", "online");
	const onB = wire.at("list-b.example");
	// Control: the moved entry lists its new address.
	expect(onB.length).toBeGreaterThan(0);
	for (const listed of onB) expect(listed.oldOnly).toBeNull();
});

test("vendor entry: a runtime key removed during the auth preflight stores nothing under the runtime-key name", async () => {
	const wire = keyedList(() => [{ id: "gpt-review-shared" }]);
	const models = registry(
		writeModels({ "route-review": { api: "openai-completions", baseUrl: ADDRESS_A, [KEY_FIELD]: KEY_A } }),
		wire.fetch,
	);
	await models.refreshProvider("route-review", "online");
	// The pass starts under a runtime key, which goes while its preflight's key read waits.
	auth.keys.setRuntime("route-review", "key-runtime");
	const peeking = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	const peek = auth.keys.peek.bind(auth.keys);
	auth.keys.peek = (async (...args: Parameters<typeof peek>) => {
		peeking.resolve();
		await held.promise;
		return peek(...args);
	}) as typeof peek;
	const refresh = models.refreshProvider("route-review", "online");
	await peeking.promise;
	auth.keys.removeRuntime("route-review");
	held.resolve();
	await refresh;
	// Control: that pass asked its endpoint with the configured key.
	expect(wire.keys.at(-1)).toBe(KEY_A);
	const db = new Database(path.join(dir, "models.db"), { readonly: true });
	try {
		const names = db
			.query<{ provider_id: string }, []>("SELECT provider_id FROM model_cache")
			.all()
			.map(row => row.provider_id);
		// Control: the configured key's row is stored, so the scan sees the entry's rows.
		expect(names.some(name => name.startsWith("route-review"))).toBe(true);
		expect(names.filter(name => name.endsWith(":runtime-key"))).toEqual([]);
	} finally {
		db.close();
	}
});
