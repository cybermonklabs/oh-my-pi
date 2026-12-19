import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, resolvePrewalkTarget } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

/**
 * Built-in `anthropic`, `openai` and `google` pointed at a LiteLLM gateway offer what the gateway
 * lists for them, and nothing else. The fixtures are the gateway's real answers, captured
 * 2026-12-19T02:30:15Z with the request shape omp sends: `anthropic-version.json` is
 * `GET /v1/models` with `anthropic-version` (the gateway answers in Anthropic's list shape),
 * `bearer.json` the same with a bearer key (OpenAI's shape). `model-info.json` is
 * `GET /v1/model/info` of the same minute, cut to each listed id's LiteLLM provider and mode: it
 * says which vendor serves each id. The gateway lists every model it serves, under a vendor's own
 * namespace (`anthropic/…`, `openai/…`, `google/…`, Google's Vertex AI `vertex_ai/…`), bare, or
 * under an account namespace (`pbc/…`).
 *
 * Every row here configures one of those three providers at an address that is not its vendor's.
 * What any other provider does, and what these three do at their own endpoints, is
 * `registry-differential.test.ts`'s subject.
 */
const FIXTURES = path.join(import.meta.dir, "fixtures", "gateway-models");
const ANTHROPIC_SHAPE = fs.readFileSync(path.join(FIXTURES, "anthropic-version.json"), "utf8");
const BEARER_SHAPE = fs.readFileSync(path.join(FIXTURES, "bearer.json"), "utf8");
const listedIn = (shape: string): ReadonlySet<string> => {
	const list: { data: { id: string }[] } = JSON.parse(shape);
	return new Set(list.data.map(entry => entry.id));
};
const LISTED = listedIn(BEARER_SHAPE);
const LISTED_ANTHROPIC_SHAPE = listedIn(ANTHROPIC_SHAPE);
const modelInfo: { data: { id: string; provider: string | null; mode: string | null }[] } = JSON.parse(
	fs.readFileSync(path.join(FIXTURES, "model-info.json"), "utf8"),
);
const MODEL_INFO = new Map<string, { provider: string | null; mode: string | null }[]>();
for (const row of modelInfo.data) {
	MODEL_INFO.set(row.id, [...(MODEL_INFO.get(row.id) ?? []), { provider: row.provider, mode: row.mode }]);
}
const GW = "https://gw.example";
const CATALOG = "https://catalog.stencil.so/models.json.zstd";
const KEY_FIELD = "api" + "Key";
const ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"];

/**
 * Families whose one live Chat Completions turn at the gateway (2026-12-19) came back HTTP 200 with
 * no answer: the content was LiteLLM's placeholder `"None"`, where a Gemini control answered `OK`.
 * `medlm-large`: LiteLLM call 679539ad-d149-4163-b363-9d382a7bcde9;
 * `deep-research-pro-preview-12-2025`: call 3268c5a7-7da8-4d6d-99c2-763a1e285ccf.
 */
const NO_ANSWER = /^(?:vertex_ai\/)?(?:medlm-|deep-research-)/;
/** The LiteLLM provider that serves each built-in's models; Google's has `vertex_ai-…` variants. */
const VENDOR: Readonly<Record<string, string>> = { anthropic: "anthropic", openai: "openai", google: "vertex_ai" };
const servedBy = (deployment: { provider: string | null }, vendor: string) =>
	deployment.provider === vendor || deployment.provider?.startsWith(`${vendor}-`) === true;
const namespaceOf = (id: string) => {
	const slash = id.indexOf("/");
	return slash > 0 ? id.slice(0, slash) : undefined;
};

/**
 * What a built-in provider at the gateway offers, by the gateway's own account of each id: every
 * listed id one of the vendor's deployments serves, bare or under a namespace whose every listed id
 * the vendor serves, minus a model no turn can use: a `realtime` one, or one of the families whose
 * live turn at the gateway returned no answer (`NO_ANSWER`). An account namespace such as
 * `pbc/` holds ids other deployments serve, so it goes to its own configured entry. A listing under
 * the provider's own prefix is offered under its bare id.
 */
const expectedOffer = (provider: string, listed: ReadonlySet<string>): ReadonlySet<string> => {
	const vendor = VENDOR[provider];
	const vendorNamespace = (namespace: string) =>
		[...listed]
			.filter(id => namespaceOf(id) === namespace)
			.every(id => (MODEL_INFO.get(id) ?? []).every(deployment => servedBy(deployment, vendor)));
	const expected = new Set<string>();
	for (const id of listed) {
		const deployments = MODEL_INFO.get(id) ?? [];
		if (!deployments.some(deployment => servedBy(deployment, vendor))) continue;
		if (deployments.every(deployment => deployment.mode === "realtime")) continue;
		if (NO_ANSWER.test(id)) continue;
		const namespace = namespaceOf(id);
		if (namespace !== undefined && !vendorNamespace(namespace)) continue;
		expected.add(namespace === provider ? id.slice(provider.length + 1) : id);
	}
	return expected;
};

interface Offered {
	id: string;
	wire: string;
	api: string;
	baseUrl: string;
	kind: string;
}

describe("a built-in provider at a gateway offers what the gateway lists", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;
	let saved: [string, string | undefined][];

	beforeEach(async () => {
		resetSettingsForTest();
		saved = ENV.map(name => [name, Bun.env[name]]);
		for (const name of ENV) delete Bun.env[name];
		tempDir = path.join(os.tmpdir(), `r2-gateway-list-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(path.join(tempDir, "agent.db"), {
			configValueResolver: resolveConfigValue,
		});
	});

	afterEach(() => {
		resetSettingsForTest();
		for (const [name, value] of saved) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	const write = (providers: Record<string, unknown>) =>
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));

	/**
	 * The gateway: each list request is answered by `answer`, or by default in the shape its headers
	 * ask for, as the real gateway answers: Anthropic's shape for `anthropic-version`, else OpenAI's
	 * (also for Gemini's native request, which the gateway does not serve).
	 */
	const gateway = (answer?: (request: { url: string; headers: Headers; n: number }) => Response | string) => {
		const lists: { url: string; headers: Headers }[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			const headers = new Headers(init?.headers);
			if (url.startsWith(GW) && new URL(url).pathname.endsWith("/models")) {
				lists.push({ url, headers });
				const answered =
					answer?.({ url, headers, n: lists.length }) ??
					(headers.has("anthropic-version") ? ANTHROPIC_SHAPE : BEARER_SHAPE);
				return typeof answered === "string"
					? new Response(answered, { headers: { "content-type": "application/json" } })
					: answered;
			}
			return new Response("", { status: 404 });
		};
		return { fetch, lists };
	};

	const offline: FetchImpl = async input => {
		throw new Error(`Unexpected fetch: ${String(input)}`);
	};

	const offered = (registry: ModelRegistry, provider: string): Offered[] =>
		registry.getAvailableForProviders(new Set([provider]), "all").map(model => ({
			id: model.id,
			wire: model.requestModelId ?? model.id,
			api: model.api,
			baseUrl: model.baseUrl,
			kind: model.kind ?? "chat",
		}));
	const offeredIds = (registry: ModelRegistry, provider: string) =>
		offered(registry, provider)
			.map(row => row.id)
			.sort();
	const restart = (fetch: FetchImpl = offline) => new ModelRegistry(authStorage, modelsJsonPath, { fetch });

	/**
	 * R2 for one provider: the offer is exactly {@link expectedOffer}, both ways, so an extra id fails
	 * as a missing one does, and every row is sent under an id the gateway lists. `exceptions` names
	 * the known differences, id by id.
	 */
	const r2 = (
		rows: Offered[],
		provider: string,
		listed: ReadonlySet<string>,
		exceptions: { offeredNotExpected?: string[]; expectedNotOffered?: string[] } = {},
	) => {
		const expected = expectedOffer(provider, listed);
		const ids = new Set(rows.map(row => row.id));
		return {
			actual: {
				unlistedWire: rows
					.filter(row => !listed.has(row.wire))
					.map(row => row.id)
					.sort(),
				offeredNotExpected: [...ids].filter(id => !expected.has(id)).sort(),
				expectedNotOffered: [...expected].filter(id => !ids.has(id)).sort(),
			},
			expected: {
				unlistedWire: [],
				offeredNotExpected: [...(exceptions.offeredNotExpected ?? [])].sort(),
				expectedNotOffered: [...(exceptions.expectedNotOffered ?? [])].sort(),
			},
		};
	};

	test("built-in anthropic offers exactly the gateway's anthropic models, asked as Anthropic's list API asks", async () => {
		write({ anthropic: { baseUrl: GW, [KEY_FIELD]: "gw-key" } });
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("anthropic", "online");
		const rows = offered(registry, "anthropic");
		const check = r2(rows, "anthropic", LISTED_ANTHROPIC_SHAPE);
		expect({
			asked: net.lists.map(list => [list.url, list.headers.get("anthropic-version"), list.headers.get("x-api-key")]),
			...check.actual,
			apis: [...new Set(rows.map(row => row.api))],
		}).toEqual({
			asked: [[`${GW}/v1/models`, "2023-06-01", "gw-key"]],
			...check.expected,
			apis: ["anthropic-messages"],
		});
	});

	// A control: the anthropic row above keeps `pbc/` out of the built-in; its own entry keeps listing it.
	test("an account namespace configured as its own entry lists its rows there", async () => {
		write({
			anthropic: { baseUrl: GW, [KEY_FIELD]: "gw-key" },
			pbc: { baseUrl: GW, [KEY_FIELD]: "gw-key", api: "anthropic-messages" },
		});
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("anthropic", "online");
		await registry.refreshProvider("pbc", "online");
		const accountIds = [...LISTED_ANTHROPIC_SHAPE].filter(id => id.startsWith("pbc/")).sort();
		const pbc = new Set(offeredIds(registry, "pbc"));
		expect({
			accountIdsListed: accountIds.length > 0,
			missingFromEntry: accountIds.filter(id => !pbc.has(id)),
		}).toEqual({ accountIdsListed: true, missingFromEntry: [] });
	});

	test("built-in anthropic offers `anthropic/` ids and bare `claude-` ids only: a bare id of no known family stays out", async () => {
		write({ anthropic: { baseUrl: GW, [KEY_FIELD]: "gw-key" } });
		const net = gateway(() =>
			Response.json({
				data: [
					{ type: "model", id: "claude-review-listed", display_name: "Claude Review Listed" },
					{ type: "model", id: "review-foreign-model", display_name: "Foreign", owned_by: "another-provider" },
				],
				has_more: false,
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("anthropic", "online");
		expect({ asked: net.lists.length, offered: offeredIds(registry, "anthropic") }).toEqual({
			asked: 1,
			offered: ["claude-review-listed"],
		});
	});

	test("built-in openai offers exactly the gateway's openai models, gpt-6.3-astra included with no declaration", async () => {
		write({ openai: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key" } });
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("openai", "online");
		const rows = offered(registry, "openai");
		// `openai/chat-latest` is offered too: the gateway serves it over the Responses API (one live
		// `POST /v1/responses` on 2026-12-19 answered HTTP 200, status `completed`). The catalog's
		// Decisions judge for gpt-6-luna is offered as at 7cdd7604, sent as the listed `gpt-6-luna`.
		const check = r2(rows, "openai", LISTED, { offeredNotExpected: ["gpt-6-luna-decisions"] });
		expect({
			asked: net.lists.map(list => [list.url, list.headers.get("authorization")]),
			...check.actual,
			astra: rows.filter(row => row.id === "gpt-6.3-astra").map(row => row.wire),
		}).toEqual({
			asked: [[`${GW}/v1/models`, "Bearer gw-key"]],
			...check.expected,
			astra: ["openai/gpt-6.3-astra"],
		});
	});

	test("built-in openai at a gateway offers the listed chat-latest, which the shared Responses names leave out", async () => {
		write({ openai: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key" } });
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("openai", "online");
		const rows = offered(registry, "openai").filter(row => row.id === "chat-latest");
		expect({
			listed: LISTED.has("openai/chat-latest"),
			offered: rows.map(row => `${row.id} ${row.wire} ${row.api}`),
		}).toEqual({ listed: true, offered: ["chat-latest openai/chat-latest openai-responses"] });
	});

	test("built-in openai keeps a listed embedding or speech model out of its chat offer", async () => {
		// The capture lists no OpenAI embedding or speech model, so the row adds two to it.
		const capture = JSON.parse(BEARER_SHAPE) as { data: Record<string, unknown>[]; object: string };
		const nonChat = ["openai/text-embedding-3-small", "openai/tts-1"];
		const withNonChat = JSON.stringify({
			...capture,
			data: [...capture.data, ...nonChat.map(id => ({ id, object: "model", owned_by: "openai" }))],
		});
		write({ openai: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key" } });
		const net = gateway(() => withNonChat);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("openai", "online");
		const rows = offered(registry, "openai");
		expect({
			listed: net.lists.length,
			nonChatOffered: rows.filter(row => nonChat.includes(row.wire) && row.kind === "chat").map(row => row.wire),
		}).toEqual({ listed: 1, nonChatOffered: [] });
	});

	test("built-in openai keeps the listed realtime model out of its offer; its gpt-6 chat models stay", async () => {
		write({ openai: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key" } });
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("openai", "online");
		const ids = new Set(offeredIds(registry, "openai"));
		const chat = [...LISTED]
			.map(id => (id.startsWith("openai/") ? id.slice("openai/".length) : id))
			.filter(id => id.startsWith("gpt-6"));
		expect({
			realtimeListed: LISTED.has("openai/gpt-live-1.1"),
			realtimeOffered: ids.has("gpt-live-1.1"),
			chatListed: chat.length > 0,
			chatNotOffered: chat.filter(id => !ids.has(id)),
		}).toEqual({ realtimeListed: true, realtimeOffered: false, chatListed: true, chatNotOffered: [] });
	});

	/** Gemini 4 Neon and Argon as the fleet declares them: `api` and its own `baseUrl` per model. */
	const fleetModel = (id: string, name: string, cost: number[], input: string[], compat: Record<string, unknown>) => ({
		id,
		name,
		api: "openai-completions",
		baseUrl: `${GW}/v1`,
		reasoning: true,
		input,
		contextWindow: 1048576,
		maxTokens: 65536,
		cost: { input: cost[0], output: cost[1], cacheRead: cost[2], cacheWrite: 0 },
		compat: { reasoningEffortMap: { xhigh: "high", max: "high" }, ...compat },
	});
	/**
	 * The fleet's google entries, copied whole: the box's `~/.omp/agent/models.yml` and Legion's
	 * `legion/providerblock.go` (agent-infra 97fd562f). The addresses are this test's gateway, and a
	 * key or a header that is a `!command` there is a literal here.
	 */
	const FLEET_GOOGLE: Record<string, Record<string, unknown>> = {
		"the box's models.yml": {
			baseUrl: `${GW}/v1`,
			[KEY_FIELD]: "gw-key",
			models: [
				fleetModel("gemini-4-neon", "Gemini 4 Neon", [3, 15, 0.15], ["text", "image"], {}),
				fleetModel("gemini-4-argon", "Gemini 4 Argon", [4, 20, 0.2], ["text", "image"], {}),
			],
		},
		"Legion's provider block": {
			baseUrl: `${GW}/v1`,
			[KEY_FIELD]: "gw-key",
			headers: { "x-litellm-tags": "gw-tags" },
			compat: { streamFirstEventTimeoutMs: 90000, streamIdleTimeoutMs: 20000 },
			models: [
				fleetModel("gemini-4-neon", "Gemini 4 Neon", [3, 15, 0.15], ["text"], { streamIdleTimeoutMs: 300000 }),
				fleetModel("gemini-4-argon", "Gemini 4 Argon", [4, 20, 0.2], ["text"], {}),
			],
		},
	};
	for (const [shape, google] of Object.entries(FLEET_GOOGLE)) {
		test(`built-in google configured as in ${shape} lists the gateway's Chat Completions list and offers its models, in the running process and after a restart`, async () => {
			write({ google });
			const net = gateway();
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
			await registry.refreshProvider("google", "online");
			const rows = offered(registry, "google");
			expect({
				asked: net.lists.map(list => [
					list.url,
					list.headers.get("authorization"),
					list.headers.has("x-goog-api-key"),
				]),
				declared: rows
					.filter(row => row.id === "gemini-4-neon" || row.id === "gemini-4-argon")
					.map(row => `${row.id} ${row.api} ${row.baseUrl}`)
					.sort(),
				afterRestart: offeredIds(restart(), "google"),
			}).toEqual({
				asked: [[`${GW}/v1/models`, "Bearer gw-key", false]],
				declared: [`gemini-4-argon openai-completions ${GW}/v1`, `gemini-4-neon openai-completions ${GW}/v1`],
				afterRestart: rows.map(row => row.id).sort(),
			});
		});
	}

	// Every way the fleet and models.yml say the gateway's `/v1` serves Google over Chat Completions.
	const CHAT_COMPLETIONS_GOOGLE: Record<string, Record<string, unknown>> = {
		"its models declare it": {
			baseUrl: `${GW}/v1`,
			[KEY_FIELD]: "gw-key",
			models: [
				{ id: "gemini-4-neon", api: "openai-completions", name: "Gemini 4 Neon" },
				{ id: "gemini-4-argon", api: "openai-completions", name: "Gemini 4 Argon" },
			],
		},
		"the provider declares it": { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key", api: "openai-completions" },
		...FLEET_GOOGLE,
	};
	for (const [shape, google] of Object.entries(CHAT_COMPLETIONS_GOOGLE)) {
		test(`built-in google where ${shape} offers exactly Google's models from the gateway's list, as Chat Completions`, async () => {
			write({ google });
			const net = gateway();
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
			await registry.refreshProvider("google", "online");
			const rows = offered(registry, "google");
			const check = r2(rows, "google", LISTED);
			expect({
				asked: net.lists.map(list => [
					list.url,
					list.headers.get("authorization"),
					list.headers.has("x-goog-api-key"),
				]),
				...check.actual,
				transports: [...new Set(rows.map(row => `${row.api} ${row.baseUrl}`))],
				nativeCatalogRowOffered: rows.some(row => row.id === "gemini-1.5-pro"),
			}).toEqual({
				asked: [[`${GW}/v1/models`, "Bearer gw-key", false]],
				...check.expected,
				transports: [`openai-completions ${GW}/v1`],
				nativeCatalogRowOffered: false,
			});
		});
	}

	// A control: with no Chat Completions declaration the native list request stands, as at 7cdd7604.
	test("built-in google with no Chat Completions declaration keeps Google's native list request", async () => {
		write({ google: { baseUrl: `${GW}/v1beta`, [KEY_FIELD]: "gw-key" } });
		const net = gateway(() => JSON.stringify({ models: [] }));
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("google", "online");
		expect(
			net.lists.map(list => [
				new URL(list.url).pathname,
				list.headers.get("x-goog-api-key"),
				list.headers.has("authorization"),
			]),
		).toEqual([["/v1beta/models", "gw-key", false]]);
	});

	test("switching built-in google from its native list to Chat Completions at the same address and key lists again, past a fresh native cache", async () => {
		write({ google: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key" } });
		const net = gateway(({ headers }) =>
			headers.has("x-goog-api-key")
				? Response.json({
						models: [
							{
								name: "models/gemini-review-native",
								displayName: "Native",
								supportedGenerationMethods: ["generateContent"],
								inputTokenLimit: 1_000_000,
								outputTokenLimit: 65_536,
							},
						],
					})
				: Response.json({ data: [{ id: "gemini-review-compatible", object: "model" }], object: "list" }),
		);
		const native = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await native.refreshProvider("google", "online");
		const nativeOffer = offeredIds(native, "google");
		write({ google: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key", api: "openai-completions" } });
		const compatible = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await compatible.refreshProvider("google", "online-if-uncached");
		expect({
			nativeOffer,
			asked: net.lists.map(list => (list.headers.has("x-goog-api-key") ? "native" : "bearer")),
			offer: offered(compatible, "google").map(row => `${row.id} ${row.api}`),
		}).toEqual({
			nativeOffer: ["gemini-review-native"],
			asked: ["native", "bearer"],
			offer: ["gemini-review-compatible openai-completions"],
		});
	});

	test("built-in google listing as Chat Completions at a root other than /v1 asks that root's /models", async () => {
		write({ google: { baseUrl: `${GW}/compat/v3`, [KEY_FIELD]: "gw-key", api: "openai-completions" } });
		const net = gateway(({ url }) =>
			new URL(url).pathname === "/compat/v3/models"
				? Response.json({ data: [{ id: "gemini-4-neon", object: "model" }], object: "list" })
				: new Response("", { status: 404 }),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("google", "online");
		expect({
			asked: net.lists.map(list => new URL(list.url).pathname),
			offer: offered(registry, "google").map(row => `${row.id} ${row.api} ${row.baseUrl}`),
		}).toEqual({
			asked: ["/compat/v3/models"],
			offer: [`gemini-4-neon openai-completions ${GW}/compat/v3`],
		});
	});

	test("built-in google leaves out the MedLM and Deep Research families, whose turns at the gateway return no answer", async () => {
		write({ google: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key", api: "openai-completions" } });
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("google", "online");
		const ids = offeredIds(registry, "google");
		expect({
			familiesListed: [...LISTED].filter(id => NO_ANSWER.test(id)).length > 0,
			offered: ids.filter(id => NO_ANSWER.test(id)),
			geminiStays: ids.includes("gemini-4-neon"),
		}).toEqual({ familiesListed: true, offered: [], geminiStays: true });
	});

	test("built-in google listing as Chat Completions leaves out a listed embedding model, which that endpoint is not declared to serve", async () => {
		write({ google: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key", api: "openai-completions" } });
		const net = gateway(() =>
			Response.json({
				data: [
					{ id: "gemini-4-neon", object: "model" },
					{ id: "gemini-embedding-review", object: "model", output_modalities: ["embeddings"] },
				],
				object: "list",
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("google", "online");
		expect(offered(registry, "google").map(row => `${row.id} ${row.api}`)).toEqual([
			"gemini-4-neon openai-completions",
		]);
	});

	test("a declaration of a listed model sets its metadata, and the row keeps the listed wire id", async () => {
		write({
			openai: {
				baseUrl: `${GW}/v1`,
				[KEY_FIELD]: "gw-key",
				models: [{ id: "gpt-6.3-astra", api: "openai-responses", name: "GPT-6.3 Astra", contextWindow: 777_000 }],
			},
		});
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("openai", "online");
		const astra = registry
			.getAvailableForProviders(new Set(["openai"]), "all")
			.filter(model => model.id === "gpt-6.3-astra");
		expect(
			astra.map(model => ({
				name: model.name,
				contextWindow: model.contextWindow,
				wire: model.requestModelId ?? model.id,
			})),
		).toEqual([{ name: "GPT-6.3 Astra", contextWindow: 777_000, wire: "openai/gpt-6.3-astra" }]);
	});

	test("a declaration cannot add a model the gateway does not list; an exact selector still resolves it", async () => {
		write({
			openai: {
				baseUrl: `${GW}/v1`,
				[KEY_FIELD]: "gw-key",
				models: [{ id: "gpt-declared-only-4172", api: "openai-responses", name: "Declared only" }],
			},
		});
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("openai", "online");
		expect({
			offered: offered(registry, "openai").some(row => row.id === "gpt-declared-only-4172"),
			exact: registry.find("openai", "gpt-declared-only-4172")?.name ?? null,
		}).toEqual({ offered: false, exact: "Declared only" });
	});

	test("a declaration spelled as the gateway lists it, under the provider's own prefix, stays offered under both spellings", async () => {
		write({
			openai: {
				baseUrl: `${GW}/v1`,
				[KEY_FIELD]: "gw-key",
				models: [{ id: "openai/gpt-zz-prefixed", api: "openai-responses", name: "Prefixed" }],
			},
		});
		const net = gateway(() =>
			Response.json({
				object: "list",
				data: [
					{ id: "openai/gpt-zz-prefixed", object: "model" },
					{ id: "gpt-6.1-sol", object: "model" },
				],
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("openai", "online");
		expect(offeredIds(registry, "openai").filter(id => id.includes("zz"))).toEqual([
			"gpt-zz-prefixed",
			"openai/gpt-zz-prefixed",
		]);
	});

	test("built-in anthropic keeps an `anthropic/` row whose name is outside the claude- family, and still leaves a foreign bare id out", async () => {
		write({ anthropic: { baseUrl: GW, [KEY_FIELD]: "gw-key" } });
		const net = gateway(() =>
			Response.json({
				data: [
					{ type: "model", id: "anthropic/review-custom-alias", display_name: "Custom alias" },
					{ type: "model", id: "claude-review-control", display_name: "Control" },
					{ type: "model", id: "review-foreign-alias", display_name: "Foreign" },
				],
				has_more: false,
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("anthropic", "online");
		expect(
			offered(registry, "anthropic")
				.map(row => `${row.id} ${row.wire}`)
				.sort(),
		).toEqual(["claude-review-control claude-review-control", "review-custom-alias anthropic/review-custom-alias"]);
	});

	/**
	 * A models.yml declaration of an id the gateway lists is offered, whatever spelling it is listed
	 * under and whatever namespace or family it is in: the declaration says the provider serves it,
	 * as at 7cdd7604. Each case lists the declared id beside one the provider owns.
	 */
	const DECLARED_LISTED: Record<
		string,
		{ provider: string; entry: Record<string, unknown>; declared: string; listed: string[]; offered: string }
	> = {
		"openai, declared as the gateway spells it (`openai/…`), outside the Responses names": {
			provider: "openai",
			entry: { baseUrl: `${GW}/v1`, api: "openai-responses" },
			declared: "openai/review-custom-alias",
			listed: ["openai/review-custom-alias", "gpt-review-control"],
			offered: "openai/review-custom-alias",
		},
		"anthropic, declared under an account's namespace (`pbc/…`)": {
			provider: "anthropic",
			entry: { baseUrl: GW, api: "anthropic-messages" },
			declared: "pbc/claude-custom-1",
			listed: ["pbc/claude-custom-1", "claude-review-control"],
			offered: "pbc/claude-custom-1",
		},
		"anthropic, declared bare outside the claude- family": {
			provider: "anthropic",
			entry: { baseUrl: GW, api: "anthropic-messages" },
			declared: "deepseek-r1",
			listed: ["deepseek-r1", "claude-review-control"],
			offered: "deepseek-r1",
		},
		"google listing as Chat Completions, declared in the MedLM family": {
			provider: "google",
			entry: { baseUrl: `${GW}/v1`, api: "openai-completions" },
			declared: "medlm-large",
			listed: ["medlm-large", "gemini-4-neon"],
			offered: "medlm-large",
		},
	};
	for (const [shape, { provider, entry, declared, listed, offered: id }] of Object.entries(DECLARED_LISTED)) {
		test(`a declared id the gateway lists stays offered: ${shape}`, async () => {
			write({
				[provider]: {
					...entry,
					[KEY_FIELD]: "gw-key",
					models: [{ id: declared, api: entry.api, name: "Declared and listed" }],
				},
			});
			const net = gateway(({ headers }) =>
				headers.has("anthropic-version")
					? Response.json({
							data: listed.map(listedId => ({ type: "model", id: listedId, display_name: listedId })),
							has_more: false,
						})
					: Response.json({ object: "list", data: listed.map(listedId => ({ id: listedId, object: "model" })) }),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
			await registry.refreshProvider(provider, "online");
			const ids = offeredIds(registry, provider);
			expect({
				asked: net.lists.length,
				declaredOffered: ids.includes(id),
				controlOffered: ids.includes(listed[1]),
				exact: registry.find(provider, declared)?.name ?? null,
			}).toEqual({ asked: 1, declaredOffered: true, controlOffered: true, exact: "Declared and listed" });
		});
	}

	/** Inserts the `model_cache` rows of `fixture`, which 7cdd7604's code wrote, into this row's `models.db`. */
	const seedCacheRows = (fixture: string) => {
		const seeded: { rows: Record<string, string | number>[] } = JSON.parse(
			fs.readFileSync(path.join(FIXTURES, fixture), "utf8"),
		);
		const dbPath = path.join(tempDir, "models.db");
		// A read creates the cache's tables; the rows then go in as 7cdd7604 wrote them.
		readModelCache("schema", 0, Date.now, dbPath);
		const db = new Database(dbPath);
		try {
			for (const row of seeded.rows) {
				const columns = Object.keys(row);
				db.query(
					`INSERT INTO model_cache (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				).run(...columns.map(column => row[column]));
			}
		} finally {
			db.close();
		}
	};

	/**
	 * `cache-7cdd7604.json` holds the rows 7cdd7604's code cached for built-in anthropic and openai at
	 * this gateway and key, written under that build's rules: its openai rows include the realtime
	 * `gpt-live-1.1`, which no chat turn can use.
	 */
	test("a gateway list 7cdd7604's code cached is offered after the upgrade while the gateway answers 503, without the realtime gpt-live-1.1", async () => {
		write({
			anthropic: { baseUrl: GW, [KEY_FIELD]: "gw-key" },
			openai: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key" },
		});
		seedCacheRows("cache-7cdd7604.json");
		const offers = (target: ModelRegistry) => ({
			anthropic: offeredIds(target, "anthropic"),
			openai: offeredIds(target, "openai"),
		});
		const down = gateway(() => new Response("upstream unavailable", { status: 503 }));
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: down.fetch });
		const atStart = offers(registry);
		await registry.refreshProvider("anthropic", "online");
		await registry.refreshProvider("openai", "online");
		const cached = {
			anthropic: ["claude-review-cached", "claude-review-prefixed", "claude-sonnet-4-5"],
			openai: ["gpt-5", "gpt-review-cached"],
		};
		expect({ asked: down.lists.length, atStart, afterFailure: offers(registry) }).toEqual({
			asked: 2,
			atStart: cached,
			afterFailure: cached,
		});
	});

	/**
	 * `cache-anthropic-7cdd7604.json` holds the row 7cdd7604's code cached for built-in anthropic at
	 * this gateway and key when the gateway listed `claude-review-cache-transfer` and a foreign bare
	 * `review-foreign-cache-transfer`; 7cdd7604 offers both from it.
	 */
	test("an anthropic gateway list 7cdd7604's code cached is read under anthropic's gateway rules after the upgrade, at startup and while the gateway answers 503", async () => {
		write({ anthropic: { baseUrl: GW, [KEY_FIELD]: "gw-key" } });
		seedCacheRows("cache-anthropic-7cdd7604.json");
		const down = gateway(() => new Response("upstream unavailable", { status: 503 }));
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: down.fetch });
		const atStart = offeredIds(registry, "anthropic");
		await registry.refreshProvider("anthropic", "online");
		expect({ asked: down.lists.length, atStart, afterFailure: offeredIds(registry, "anthropic") }).toEqual({
			asked: 1,
			atStart: ["claude-review-cache-transfer"],
			afterFailure: ["claude-review-cache-transfer"],
		});
	});

	/**
	 * A declaration of an id the gateway lists both bare and under the provider's own name. Discovery
	 * keeps one row for the two spellings; the declaration is offered all the same, as at 7cdd7604.
	 * The openai `review-dup-alias` case is outside openai's names, so only the declaration keeps it.
	 */
	const DECLARED_BOTH_SPELLINGS: Record<
		string,
		{ provider: string; entry: Record<string, unknown>; declared: string; bare: string; control: string }
	> = {
		openai: {
			provider: "openai",
			entry: { baseUrl: `${GW}/v1`, api: "openai-responses" },
			declared: "openai/gpt-review-duplicate",
			bare: "gpt-review-duplicate",
			control: "gpt-review-control",
		},
		"openai, outside the Responses names": {
			provider: "openai",
			entry: { baseUrl: `${GW}/v1`, api: "openai-responses" },
			declared: "openai/review-dup-alias",
			bare: "review-dup-alias",
			control: "gpt-review-control",
		},
		anthropic: {
			provider: "anthropic",
			entry: { baseUrl: GW, api: "anthropic-messages" },
			declared: "anthropic/claude-review-duplicate",
			bare: "claude-review-duplicate",
			control: "claude-review-control",
		},
		"google listing as Chat Completions": {
			provider: "google",
			entry: { baseUrl: `${GW}/v1`, api: "openai-completions" },
			declared: "google/gemini-review-duplicate",
			bare: "gemini-review-duplicate",
			control: "gemini-review-control",
		},
	};
	for (const [shape, { provider, entry, declared, bare, control }] of Object.entries(DECLARED_BOTH_SPELLINGS)) {
		test(`a declared id the gateway lists under both spellings stays offered: ${shape}`, async () => {
			write({
				[provider]: {
					...entry,
					[KEY_FIELD]: "gw-key",
					models: [{ id: declared, api: entry.api, name: "Declared under both spellings" }],
				},
			});
			const listed = [declared, bare, control];
			const net = gateway(({ headers }) =>
				headers.has("anthropic-version")
					? Response.json({
							data: listed.map(listedId => ({ type: "model", id: listedId, display_name: listedId })),
							has_more: false,
						})
					: Response.json({ object: "list", data: listed.map(listedId => ({ id: listedId, object: "model" })) }),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
			await registry.refreshProvider(provider, "online");
			const ids = offeredIds(registry, provider);
			expect({
				asked: net.lists.length,
				declaredOffered: ids.includes(declared),
				controlOffered: ids.includes(control),
				exact: registry.find(provider, declared)?.name ?? null,
			}).toEqual({ asked: 1, declaredOffered: true, controlOffered: true, exact: "Declared under both spellings" });
		});
	}

	test("google listing as Chat Completions offers a declared id the gateway lists as an embedding model", async () => {
		write({
			google: {
				baseUrl: `${GW}/v1`,
				[KEY_FIELD]: "gw-key",
				api: "openai-completions",
				models: [{ id: "gemini-embedding-review", api: "openai-completions", name: "Declared embedding" }],
			},
		});
		const net = gateway(() =>
			Response.json({
				object: "list",
				data: [
					{ id: "gemini-embedding-review", object: "model", output_modalities: ["embeddings"] },
					{ id: "gemini-review-control", object: "model" },
				],
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("google", "online");
		const ids = offeredIds(registry, "google");
		expect({
			declaredOffered: ids.includes("gemini-embedding-review"),
			controlOffered: ids.includes("gemini-review-control"),
			exact: registry.find("google", "gemini-embedding-review")?.name ?? null,
		}).toEqual({ declaredOffered: true, controlOffered: true, exact: "Declared embedding" });
	});

	/**
	 * Rows the list marks as embedding models, under namespaces that are not openai's, keep
	 * 7cdd7604's rule for openai at a gateway: only openai's names for chat models change there.
	 * The expected value is 7cdd7604's own output.
	 */
	test("built-in openai at a gateway keeps 7cdd7604's rule for listed embedding rows under other namespaces", async () => {
		write({ openai: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key" } });
		const embeddings = { output_modalities: ["embeddings"] };
		const net = gateway(() =>
			Response.json({
				object: "list",
				data: [
					{ id: "gpt-6.1-sol", object: "model" },
					...[
						"vertex_ai/text-embedding-005",
						"openai/text-embedding-3-small",
						"review-embed-unknown",
						"together/review-embed-unknown",
						"review-embed-solo",
						"pbc/review-embed-acct",
						"gemini-embedding-001",
					].map(id => ({ id, object: "model", ...embeddings })),
				],
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("openai", "online");
		const rows = offered(registry, "openai")
			.filter(row => row.id.includes("embed") || row.id === "gpt-6.1-sol")
			.map(row => `${row.id} ${row.wire} ${row.kind}`)
			.sort();
		// `gemini-embedding-001` is in another vendor's family, so 7cdd7604 leaves it out too.
		expect(rows).toEqual([
			"gpt-6.1-sol gpt-6.1-sol chat",
			"pbc/review-embed-acct pbc/review-embed-acct embedding",
			"review-embed-solo review-embed-solo embedding",
			"review-embed-unknown review-embed-unknown embedding",
			"text-embedding-3-small openai/text-embedding-3-small embedding",
			"together/review-embed-unknown together/review-embed-unknown embedding",
			"vertex_ai/text-embedding-005 vertex_ai/text-embedding-005 embedding",
		]);
	});

	test("a declared model sent to another address by its own baseUrl stays offered, whatever the gateway lists", async () => {
		write({
			anthropic: {
				baseUrl: GW,
				[KEY_FIELD]: "gw-key",
				models: [{ id: "claude-elsewhere-1", api: "anthropic-messages", baseUrl: "https://other.example" }],
			},
		});
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("anthropic", "online");
		expect({
			asked: net.lists.length,
			offered: offered(registry, "anthropic")
				.filter(row => row.id === "claude-elsewhere-1")
				.map(row => row.baseUrl),
		}).toEqual({ asked: 1, offered: ["https://other.example"] });
	});

	test("a model removed from the gateway's list leaves the offered list though models.yml declares it; an exact selector still resolves it", async () => {
		write({
			openai: {
				baseUrl: `${GW}/v1`,
				[KEY_FIELD]: "gw-key",
				models: [{ id: "gpt-6.2-sol", api: "openai-responses", name: "GPT-6.2 Sol" }],
			},
		});
		let removed = false;
		const fullList = JSON.parse(BEARER_SHAPE) as { data: { id: string }[]; object: string };
		const withoutSol = JSON.stringify({
			...fullList,
			data: fullList.data.filter(entry => entry.id !== "gpt-6.2-sol" && entry.id !== "openai/gpt-6.2-sol"),
		});
		const net = gateway(() => (removed ? withoutSol : BEARER_SHAPE));
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		await registry.refreshProvider("openai", "online");
		const before = offered(registry, "openai").some(row => row.id === "gpt-6.2-sol");
		removed = true;
		await registry.refreshProvider("openai", "online");
		expect({
			before,
			after: offered(registry, "openai").some(row => row.id === "gpt-6.2-sol"),
			exact: registry.find("openai", "gpt-6.2-sol")?.name ?? null,
			asked: net.lists.length,
		}).toEqual({ before: true, after: false, exact: "GPT-6.2 Sol", asked: 2 });
	});

	/**
	 * Resumes a session whose saved model is `saved`, with built-in openai at the gateway and a cold
	 * cache, where a resume that cannot restore its saved model raises (`SessionModelRestoreError`)
	 * rather than taking another model.
	 */
	const resumeAtGateway = async (saved: string) => {
		write({ openai: { baseUrl: `${GW}/v1`, [KEY_FIELD]: "gw-key" } });
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		const sessionFile = path.join(tempDir, "resume.jsonl");
		const timestamp = "2026-12-19T00:00:00.000Z";
		const entries = [
			{ type: "session", version: 3, id: "resume-at-gateway", timestamp, cwd: tempDir },
			{ type: "model_change", id: "resume-model", parentId: null, timestamp, model: saved, role: "default" },
		];
		fs.writeFileSync(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		const sessionManager = await SessionManager.open(sessionFile, path.join(tempDir, "sessions"));
		try {
			const { session } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry: registry,
				sessionManager,
				settings: Settings.isolated(),
				hasUI: true,
				allowSessionModelFallback: false,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});
			const resumed = session.model && `${session.model.provider}/${session.model.id}`;
			await session.dispose();
			return { asked: net.lists.length, resumed, error: undefined };
		} catch (error) {
			await sessionManager.close();
			return {
				asked: net.lists.length,
				resumed: undefined,
				error: error instanceof Error ? error.name : String(error),
			};
		}
	};

	// `gpt-6.2-sol` is no catalog or seed model: only the gateway's list names it.
	test("a cold resume of a model the gateway lists for built-in openai resumes on that model", async () => {
		const { resumed, error } = await resumeAtGateway("openai/gpt-6.2-sol");
		expect({ resumed, error }).toEqual({ resumed: "openai/gpt-6.2-sol", error: undefined });
	});

	test("a cold resume of a model the gateway lists for built-in openai asks the gateway for its list once", async () => {
		expect((await resumeAtGateway("openai/gpt-6.2-sol")).asked).toBe(1);
	});

	// A control: the list is asked for, and a model it does not name still cannot be resumed.
	test("a cold resume of a model the gateway does not list for built-in openai still raises", async () => {
		const { resumed, error } = await resumeAtGateway("openai/gpt-review-unlisted");
		expect({ resumed, error }).toEqual({ resumed: undefined, error: "SessionModelRestoreError" });
	});

	/**
	 * A control on the cold-resume lookup: a prewalk pattern an extension may still register keeps
	 * waiting for extensions, and sends no list request at startup, as at 7cdd7604.
	 */
	test("a prewalk pattern for a built-in at a gateway is still deferred, and asks the gateway for nothing", async () => {
		write({ anthropic: { baseUrl: GW, [KEY_FIELD]: "gw-key" } });
		const net = gateway();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		const selection = await resolvePrewalkTarget(
			["anthropic/claude-zz-ext-only"],
			"anthropic/claude-zz-ext-only",
			registry,
			{} as never,
			new Set(),
			{ deferUnregistered: true },
		);
		expect({ deferred: selection.deferred === true, warnings: selection.warnings, asked: net.lists.length }).toEqual({
			deferred: true,
			warnings: [],
			asked: 0,
		});
	});
});
