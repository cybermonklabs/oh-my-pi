import { describe, expect, it, vi } from "bun:test";
import { serveAuthGatewayStdio } from "@oh-my-pi/pi-ai/auth-gateway";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { createSelectorRouter, selectorCandidates } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withoutAmbientCredentials } from "./helpers/ambient-credentials";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";

const fast = getBundledModel("google", "gemini-3.5-flash")!;
const mini = getBundledModel("openai", "gpt-4o-mini")!;
const vertex = getBundledModel("google-vertex", "gemini-3.5-flash")!;
const models = [fast, mini, vertex];
// Every model here has credentials, so no selector names another provider's copy the gateway refuses.
const registry = {
	getAll: () => models,
	getAvailable: () => models,
	find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
	hasProvider: (provider: string) => models.some(model => model.provider === provider),
	hasConfiguredAuth: () => true,
	hasConfiguredProviderNameAuth: () => true,
};
const key = (model: typeof fast) => `${model.provider}/${model.id}`;

describe("auth-gateway stdio model selectors", () => {
	it("skips comma entries that resolve to nothing and follows the chosen role's fallback chain", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": { smol: [key(vertex), key(fast)] } });
		settings.setModelRole("smol", key(fast));
		expect(selectorCandidates("@commit,@smol", settings, registry)).toEqual([fast, vertex]);
	});

	it("uses a role-keyed chain when the role has no configured primary", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": { smol: [key(vertex)] } });
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast, vertex]);
	});

	// A retry must never move to a model the user did not select: a role's
	// built-in priority list would retry on any logged-in provider.
	it("never falls back to a role's built-in priority models", () => {
		const settings = Settings.isolated({});
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast]);
		settings.setModelRole("smol", key(vertex));
		expect(selectorCandidates("@smol", settings, registry)).toEqual([vertex]);
	});

	it("uses the inherited default chain for a role without its own chain", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": { default: [key(vertex)] } });
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast, vertex]);
		settings.setModelRole("smol", key(fast));
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast, vertex]);
	});

	it("keeps an explicitly empty role chain from inheriting the default chain", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": { smol: [], default: [key(vertex)] } });
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast]);
	});

	it("keeps model-keyed chains ahead of configured role chains", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": { [key(fast)]: [key(vertex)] } });
		settings.setModelRole("smol", key(fast));
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast, vertex]);
		cfgRetryFallbackChains.set(settings, { smol: [key(mini)], [key(fast)]: [key(vertex)] });
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast, vertex]);
	});

	it("follows model-keyed chains even when the role primary comes from its defaults", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": { [key(fast)]: [key(vertex)] } });
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast, vertex]);
	});

	it("expands role fallbacks transitively without retrying a model in a cycle", () => {
		const settings = Settings.isolated({
			"retry.fallbackChains": {
				smol: [key(vertex)],
				[key(vertex)]: [key(mini), key(fast)],
				[key(mini)]: [key(vertex)],
			},
		});
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast, vertex, mini]);
	});

	it("does not add role defaults when model fallback is disabled", () => {
		const settings = Settings.isolated({ "retry.modelFallback": false });
		expect(selectorCandidates("@smol", settings, registry)).toEqual([fast]);
	});

	it("does not add role defaults to an explicit model selector", () => {
		expect(selectorCandidates(key(fast), Settings.isolated({}), registry)).toEqual([fast]);
	});

	it("follows a concrete model's own chain and stops at the first resolvable entry", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": { [key(mini)]: [key(vertex)] } });
		expect(selectorCandidates(`${key(mini)},${key(fast)}`, settings, registry)).toEqual([mini, vertex]);
	});

	it("offers nothing when no entry resolves", () => {
		expect(selectorCandidates("@commit", Settings.isolated({}), registry)).toEqual([]);
	});
});

it("names a disabled role and the entry serving its stdio request on stderr, without changing JSON output", () =>
	withoutAmbientCredentials(async () => {
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const body = (await request.json()) as { model: string };
				requests.push(body.model);
				const events = [
					{ type: "message_start", message: { id: "msg_review", usage: { input_tokens: 1, output_tokens: 0 } } },
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: "end_turn" },
						usage: { input_tokens: 1, output_tokens: 1 },
					},
					{ type: "message_stop" },
				];
				return new Response(
					events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			},
		});
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		auth.keys.setRuntime("litprov", "test-key");
		const settings = Settings.isolated({
			modelRoles: { review: "litprov/lit-router" },
			"retry.fallbackChains": { review: ["anthropic/claude-sonnet-4-5"] },
			disabledProviders: ["litprov"],
		});
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-disabled-role-"));
		const models = new ModelRegistry(auth, path.join(dir, "models.yml"), { settings });
		const model = {
			id: "lit-router",
			name: "lit-router",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		};
		const PROVIDER_KEY = "test-key";
		models.registerProvider("litprov", {
			api: "anthropic-messages",
			apiKey: PROVIDER_KEY,
			baseUrl: server.url.origin,
			models: [model],
		});
		models.registerProvider("anthropic", {
			api: "anthropic-messages",
			apiKey: PROVIDER_KEY,
			baseUrl: server.url.origin,
			models: [{ ...model, id: "claude-sonnet-4-5", name: "sonnet" }],
		});
		const stderr: string[] = [];
		const spy = vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderr.push(String(chunk));
			return true;
		});
		const router = createSelectorRouter(auth, settings, models);
		try {
			const protocol: string[] = [];
			await serveAuthGatewayStdio({
				input: new Response(
					`${JSON.stringify({
						id: "review",
						path: "/v1/messages",
						body: {
							model: "@review",
							max_tokens: 64,
							stream: false,
							messages: [{ role: "user", content: "hi" }],
						},
					})}\n`,
				).body!,
				write: line => {
					protocol.push(line);
				},
				route: router.route,
				version: "test",
			});
			expect(requests).toEqual(["claude-sonnet-4-5"]);
			expect(protocol).toHaveLength(2);
			expect(protocol.map(line => JSON.parse(line))).toHaveLength(2);
			expect(protocol[1]).toContain('"status":200');
			expect(stderr.join("")).toContain('provider "litprov" is disabled');
			expect(stderr.join("")).toContain('entry "anthropic/claude-sonnet-4-5"');
		} finally {
			spy.mockRestore();
			router.close();
			server.stop(true);
			auth.close();
		}
	}));

// A selector whose only match is another provider's copy without credentials runs on its own chain, as a session
// starts on it: `openai` is keyed and lists its other models, and only the unkeyed kilo copy matches the selector.
describe("auth-gateway stdio, a selector whose only match is refused", () => {
	const flat = getBundledModels("kilo").find(
		model => model.id.startsWith("openai/") && !getBundledModel("openai", model.id.slice(7) as never),
	);
	if (!flat) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
	const entry = getBundledModels("openai").find(model => model.id.startsWith("gpt-") && !/[:@]/.test(model.id))!;
	const candidatesWith = (chain: string[]) =>
		withoutAmbientCredentials(() => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-gateway-refused-"));
			const authStorage = createInMemoryAuthStorage();
			try {
				authStorage.keys.setRuntime("openai", "openai-key");
				const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
					fetch: async () => new Response("", { status: 404 }),
				});
				const settings = Settings.isolated({ "retry.fallbackChains": { [flat.id]: chain } });
				return selectorCandidates(flat.id, settings, modelRegistry).map(key);
			} finally {
				authStorage.close();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

	it("runs on the selector's chain entry", async () => {
		expect(await candidatesWith([key(entry)])).toEqual([key(entry)]);
	});

	it("offers nothing where the chain is empty", async () => {
		expect(await candidatesWith([])).toEqual([]);
	});
});

// `/v1/models` lists what the gateway routes: with the router's settings disabling anthropic (keyed, as openai is),
// no anthropic model; the control, with nothing disabled, lists anthropic's models.
describe("auth-gateway stdio, the model listing", () => {
	const listed = (disabledProviders: string[]) =>
		withoutAmbientCredentials(async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-gateway-listing-"));
			const authStorage = createInMemoryAuthStorage();
			const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
				fetch: async () => new Response("", { status: 404 }),
			});
			const router = createSelectorRouter(authStorage, Settings.isolated({ disabledProviders }), modelRegistry);
			try {
				authStorage.keys.setRuntime("anthropic", "anthropic-key");
				authStorage.keys.setRuntime("openai", "openai-key");
				const response = await router.route(new Request("http://127.0.0.1/v1/models"));
				const body = (await response.json()) as { data: Array<{ id: string }> };
				const providers = body.data.map(row => row.id.split("/")[0]);
				return {
					status: response.status,
					anthropic: providers.filter(provider => provider === "anthropic").length,
					openai: providers.filter(provider => provider === "openai").length,
				};
			} finally {
				router.close();
				authStorage.close();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

	it("lists no model on a provider the router's settings disable", async () => {
		const listing = await listed(["anthropic"]);
		expect({ status: listing.status, anthropic: listing.anthropic }).toEqual({ status: 200, anthropic: 0 });
		expect(listing.openai).toBeGreaterThan(0);
	});

	it("lists the provider's models where nothing is disabled", async () => {
		const listing = await listed([]);
		expect(listing.status).toBe(200);
		expect(listing.anthropic).toBeGreaterThan(0);
		expect(listing.openai).toBeGreaterThan(0);
	});
});
