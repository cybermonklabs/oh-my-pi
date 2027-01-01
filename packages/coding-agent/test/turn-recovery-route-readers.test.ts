/**
 * Contract: `TurnRecovery.routeReaders(requested)`, the routes the remote-compaction check asks for when compaction
 * selects a method, walks the routes again at every read, as deployed 0f5a4af0 did. Each row reads the ordered list,
 * changes one input of the walk, and reads the new list from the same recovery. The inputs come from many layers: the
 * requested model and its effort, the session's settings, the host's fallback switch, the journal role, a restored
 * pin, a spent quota, offline the serving provider, the usage order, the host's raw requested model, the catalog and
 * an endpoint's roster, the registry's own settings, configured auth (stored logins, runtime keys, alias environment
 * keys, pauses), the live dispatch policy, and process-wide selector rules and collapsed-variant aliases.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { Effort, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { opencodeGoUsageProvider } from "@oh-my-pi/pi-ai/usage/opencode-go";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { collapseVariants } from "@oh-my-pi/pi-catalog/compat/collapse";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgDisabledProviders, cfgModelProviderOrder } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentStorageApi } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { cfgRetryFallbackChains, cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import {
	TurnRecovery,
	type TurnRecoveryHost,
	type TurnRecoveryOptions,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SONNET, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

/** The environment keys of the bundled providers these rows give a runtime, stored or alias key to. */
const PROVIDER_ENV = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"INCEPTION_API_KEY",
	"OPENROUTER_API_KEY",
	"XAI_API_KEY",
	"XAI_OAUTH_TOKEN",
];

/** Each route as the walk spells it: `provider/id`, with `@upstream` when the model carries a pin. */
const routes = (models: readonly Model[]) => models.map(formatModelStringWithRouting);

const ALL = ["route-a/alpha", "route-b/beta", "route-c/gamma"];

describe("TurnRecovery.routeReaders walks the routes at every read", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];
	const savedEnv = new Map<string, string | undefined>();

	beforeEach(() => {
		for (const name of PROVIDER_ENV) {
			savedEnv.set(name, process.env[name]);
			delete process.env[name];
		}
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		savedEnv.clear();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
	});

	async function setup(
		overrides: Record<string, unknown> = {},
		options: {
			requested?: readonly [string, string];
			/** The role the journal says the session's model was chosen as; a row changes it. */
			role?: string;
			/** The registry's own settings, when another object than the session's (an ACP session's clone). */
			registrySettings?: Settings;
			/** The registry's fetch, for a row whose provider lists its models at an endpoint. */
			fetch?: FetchImpl;
			recovery?: Omit<TurnRecoveryOptions, "deferFallbackChainValidation">;
		} = {},
	) {
		const tempDir = TempDir.createSync("@route-readers-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta", "route-c/gamma"] },
			...overrides,
		});
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			settings: options.registrySettings ?? settings,
			fetch: options.fetch,
		});
		for (const [provider, models] of [
			["route-a", ["alpha"]],
			["route-b", ["beta", "shared"]],
			["route-c", ["gamma", "shared"]],
		] as const) {
			registry.registerProvider(provider, {
				api: "openai-completions",
				baseUrl: `https://${provider}.example.invalid/v1`,
				apiKey: `key-${provider}`,
				models: models.map(id => ({ ...definition, id })),
			});
		}
		registry.getAll();
		const router = new ModelRouter({ registry, settings });
		const [provider, id] = options.requested ?? ["route-a", "alpha"];
		/** The session's requested model; a row replaces it. */
		let requested = registry.find(provider, id) as Model;
		/** Whether the host has the raw requested model, or only the argument the serving model stands in for. */
		let requestedPresent = true;
		let thinking: string | undefined;
		let role = options.role;
		let fallbackDisabled = false;
		/** Providers the session's dispatch policy refuses; a row changes it. */
		const blocked = new Set<string>();
		/** The model that serves, when another than the requested one; a row changes it. */
		let serving: Model | undefined;
		const host = {
			model: () => serving ?? requested,
			requestedModel: () => (requestedPresent ? requested : undefined),
			thinkingLevelCeiling: () => undefined,
			thinkingLevel: () => undefined,
			requestedThinkingLevel: () => thinking,
			modelFallbackDisabled: () => fallbackDisabled,
			assertDispatchModel: (model: Model) => {
				if (blocked.has(model.provider)) throw new Error(`dispatch refuses ${model.provider}`);
			},
			sessionManager: { getSessionId: () => "route-readers", getLastModelChangeRole: () => role },
			settings,
			modelRegistry: registry,
			modelRouter: () => router,
			contextFitsModel: () => true,
			getContextUsage: () => undefined,
			configWarnings: [],
		} as unknown as TurnRecoveryHost;
		const recovery = new TurnRecovery(host, { ...options.recovery, deferFallbackChainValidation: true });
		return {
			settings,
			registry,
			authStorage,
			recovery,
			requested,
			blocked,
			readers: () => routes(recovery.routeReaders(requested)),
			setRequested: (model: Model) => {
				requested = model;
			},
			setRequestedPresent: (present: boolean) => {
				requestedPresent = present;
			},
			setThinking: (level: string | undefined) => {
				thinking = level;
			},
			setRole: (next: string | undefined) => {
				role = next;
			},
			setFallbackDisabled: (disabled: boolean) => {
				fallbackDisabled = disabled;
			},
			setServing: (model: Model | undefined) => {
				serving = model;
			},
		};
	}

	test("control: reads with no input change answer the same list, each from a walk of its own", async () => {
		const { recovery, requested } = await setup();
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		const first = recovery.routeReaders(requested);
		const walks = walk.mock.calls.length;
		expect(walks).toBeGreaterThan(0);
		const second = recovery.routeReaders(requested);
		expect(routes(second)).toEqual(routes(first));
		expect(routes(first)).toEqual(ALL);
		expect(second).not.toBe(first);
		expect(walk.mock.calls.length).toBe(walks * 2);
	});

	test("a requested model replaced by one at the same route with another API is the first route at the next read", async () => {
		// A metadata refresh or a temporary model switch can bring another object for the same route.
		const { recovery, requested, setRequested } = await setup();
		const before = recovery.routeReaders(requested);
		expect(routes(before)).toEqual(ALL);
		expect(before[0]).toBe(requested);
		const responses: Model = { ...requested, api: "openai-responses" };
		setRequested(responses);
		const after = recovery.routeReaders(responses);
		expect(routes(after)).toEqual(ALL);
		expect(after[0]).toBe(responses);
		expect(after.map(model => model.api)).toEqual(["openai-responses", "openai-completions", "openai-completions"]);
	});

	test("a requested effort that moves to another chain key changes the next read", async () => {
		const { readers, setThinking } = await setup({
			"retry.fallbackChains": { "route-a/alpha:high": ["route-b/beta"], "route-a/alpha:low": ["route-c/gamma"] },
		});
		setThinking("high");
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		setThinking("low");
		expect(readers()).toEqual(["route-a/alpha", "route-c/gamma"]);
	});

	test("with retry.modelFallback off, a Fireworks Fast model reads its Standard model; turning it on adds its chain", async () => {
		const { settings, readers } = await setup(
			{ "retry.modelFallback": false, "retry.fallbackChains": { "fireworks/glm-5.3-fast": ["route-b/beta"] } },
			{ requested: ["fireworks", "glm-5.3-fast"] },
		);
		expect(readers()).toEqual(["fireworks/glm-5.3-fast", "fireworks/glm-5.3"]);
		cfgRetryModelFallback.override(settings, true);
		expect(readers()).toEqual(["fireworks/glm-5.3-fast", "fireworks/glm-5.3", "route-b/beta"]);
	});

	test("control: under an exclusive role a Fireworks Fast model reads no Standard model, with fallback off or on", async () => {
		const { settings, readers } = await setup(
			{
				"retry.modelFallback": false,
				modelRoles: { smol: "fireworks/glm-5.3-fast" },
				"retry.fallbackChains": { smol: ["route-b/beta"] },
			},
			{ requested: ["fireworks", "glm-5.3-fast"], recovery: { exclusiveRetryFallbackRole: "smol" } },
		);
		expect(readers()).toEqual(["fireworks/glm-5.3-fast"]);
		cfgRetryModelFallback.override(settings, true);
		expect(readers()).toEqual(["fireworks/glm-5.3-fast", "route-b/beta"]);
	});

	test("a change of the chain order changes the next read", async () => {
		const { settings, readers } = await setup();
		expect(readers()).toEqual(ALL);
		cfgRetryFallbackChains.override(settings, { "route-a/alpha": ["route-c/gamma", "route-b/beta"] });
		expect(readers()).toEqual(["route-a/alpha", "route-c/gamma", "route-b/beta"]);
	});

	test("a change of the role assignment that owns the chain changes the next read", async () => {
		const { settings, readers } = await setup({
			modelRoles: { smol: "route-a/alpha" },
			"retry.fallbackChains": { smol: ["route-c/gamma"] },
		});
		expect(readers()).toEqual(["route-a/alpha", "route-c/gamma"]);
		settings.setModelRole("smol", "route-b/beta");
		expect(readers()).toEqual(["route-a/alpha"]);
	});

	test("a role with no chain of its own walks the default chain; a chain of its own changes the next read", async () => {
		const { settings, readers } = await setup({
			modelRoles: { smol: "route-a/alpha" },
			"retry.fallbackChains": { default: ["route-c/gamma"] },
		});
		expect(readers()).toEqual(["route-a/alpha", "route-c/gamma"]);
		// An empty chain of its own disables the role's fallbacks.
		cfgRetryFallbackChains.override(settings, { default: ["route-c/gamma"], smol: [] });
		expect(readers()).toEqual(["route-a/alpha"]);
	});

	test("a change of modelProviderOrder that moves the role's bare model id changes the next read", async () => {
		const { settings, readers } = await setup(
			{
				modelRoles: { smol: "shared" },
				modelProviderOrder: ["route-b"],
				"retry.fallbackChains": { smol: ["route-a/alpha"] },
			},
			{ requested: ["route-b", "shared"], role: "smol" },
		);
		expect(readers()).toEqual(["route-b/shared", "route-a/alpha"]);
		cfgModelProviderOrder.override(settings, ["route-c"]);
		expect(readers()).toEqual(["route-b/shared"]);
	});

	test("a provider the session's settings disable leaves the next read", async () => {
		const { settings, readers } = await setup();
		expect(readers()).toEqual(ALL);
		cfgDisabledProviders.override(settings, ["route-b"]);
		expect(readers()).toEqual(["route-a/alpha", "route-c/gamma"]);
	});

	test("the host's fallback switch changes the next read; switched off, a read walks nothing", async () => {
		const { registry, readers, setFallbackDisabled } = await setup();
		const lookups = [
			vi.spyOn(registry, "find"),
			vi.spyOn(registry, "getAvailable"),
			vi.spyOn(registry, "hasConfiguredAuth"),
		];
		setFallbackDisabled(true);
		expect(readers()).toEqual(["route-a/alpha"]);
		expect(lookups.map(lookup => lookup.mock.calls.length)).toEqual([0, 0, 0]);
		setFallbackDisabled(false);
		expect(readers()).toEqual(ALL);
	});

	test("control: an empty chain map reads the requested model alone and walks nothing", async () => {
		const { registry, readers } = await setup({ "retry.fallbackChains": {} });
		const lookups = [
			vi.spyOn(registry, "find"),
			vi.spyOn(registry, "getAvailable"),
			vi.spyOn(registry, "hasConfiguredAuth"),
		];
		expect(readers()).toEqual(["route-a/alpha"]);
		expect(lookups.map(lookup => lookup.mock.calls.length)).toEqual([0, 0, 0]);
	});

	test("a change of the journal role changes the next read", async () => {
		const { readers, setRole } = await setup(
			{
				modelRoles: { smol: "route-a/alpha", slow: "route-a/alpha" },
				"retry.fallbackChains": { smol: ["route-b/beta"], slow: ["route-c/gamma"] },
			},
			{ role: "smol" },
		);
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		setRole("slow");
		expect(readers()).toEqual(["route-a/alpha", "route-c/gamma"]);
	});

	test("clearing a startup pin restored from a missing primary changes the next read", async () => {
		// The pinned role's chain joins the requested model's at the root; another requested model clears the pin.
		const { recovery, readers } = await setup(
			{
				modelRoles: { smol: "route-b/shared" },
				"retry.fallbackChains": { "route-a/alpha": ["route-b/beta"], smol: ["route-c/gamma"] },
			},
			{
				recovery: {
					initialRetryFallback: {
						role: "smol",
						originalSelector: "gone-provider/gone-model",
						originalThinkingLevel: undefined,
					},
				},
			},
		);
		expect(readers()).toEqual(["route-a/alpha", "route-b/shared", "route-c/gamma", "route-b/beta"]);
		recovery.onRequestedModelChanged(false);
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
	});

	test("offline, a change of the serving model's provider changes the next read", async () => {
		// Offline, the walk keeps only the chain entries of the serving model's provider.
		const { registry, setServing, readers } = await setup(
			{ "models.offline": true, "retry.fallbackChains": { "route-b/shared": ["route-b/beta"] } },
			{ requested: ["route-b", "shared"] },
		);
		setServing(registry.find("route-c", "gamma") as Model);
		expect(readers()).toEqual(["route-b/shared"]);
		setServing(undefined);
		expect(readers()).toEqual(["route-b/shared", "route-b/beta"]);
	});

	test("control: online, a change of the serving model alone leaves the next read equal", async () => {
		const { registry, setServing, readers } = await setup(
			{ "retry.fallbackChains": { "route-b/shared": ["route-b/beta", "route-c/gamma"] } },
			{ requested: ["route-b", "shared"] },
		);
		const before = readers();
		expect(before).toEqual(["route-b/shared", "route-b/beta", "route-c/gamma"]);
		setServing(registry.find("route-c", "gamma") as Model);
		expect(readers()).toEqual(before);
	});

	test("a usage order that moves the session role's bare model id changes the next read", async () => {
		const { settings, readers } = await setup(
			{ modelRoles: { smol: "shared" }, "retry.fallbackChains": { smol: ["route-a/alpha"] } },
			{ requested: ["route-b", "shared"], role: "smol" },
		);
		const order = ["route-b/shared"];
		vi.spyOn(settings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => order.slice(),
		} as unknown as AgentStorageApi);
		expect(readers()).toEqual(["route-b/shared", "route-a/alpha"]);
		// Control: a new usage array with the same entries answers the same list.
		expect(readers()).toEqual(["route-b/shared", "route-a/alpha"]);
		order.splice(0, 1, "route-c/shared");
		expect(readers()).toEqual(["route-b/shared"]);
	});

	test("the host's raw requested model, absent and then present, changes the next read", async () => {
		// The session's own role, written as a bare name, reads as the requested model only when the host has it.
		const { readers, setRequestedPresent } = await setup(
			{ modelRoles: { smol: "alpha" }, "retry.fallbackChains": { smol: ["route-b/beta"] } },
			{ role: "smol" },
		);
		setRequestedPresent(false);
		expect(readers()).toEqual(["route-a/alpha"]);
		setRequestedPresent(true);
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
	});

	test("a registry row replaced by a new registration is the object of the next read", async () => {
		// As a discovery landing replaces a row: the same route, a new record.
		const { registry, recovery, requested } = await setup();
		const before = recovery.routeReaders(requested);
		expect(routes(before)).toEqual(ALL);
		expect(before[1]?.contextWindow).toBe(8192);
		registry.registerProvider("route-b", {
			api: "openai-completions",
			baseUrl: "https://route-b.example.invalid/v1",
			apiKey: "key-route-b",
			models: [
				{ ...definition, id: "beta", contextWindow: 16384 },
				{ ...definition, id: "shared" },
			],
		});
		const after = recovery.routeReaders(requested);
		expect(routes(after)).toEqual(ALL);
		expect(after[1]?.contextWindow).toBe(16384);
	});

	test("a provider registered with only a model fetcher, which changes how a wildcard key parses, changes the next read", async () => {
		// `route-a/vendor/*` names route-a's `vendor/` ids until the registry knows a provider `route-a/vendor`.
		const { registry, setRequested, readers } = await setup({
			"retry.fallbackChains": { "route-a/vendor/*": ["route-b/beta"] },
		});
		registry.registerProvider("route-a", {
			api: "openai-completions",
			baseUrl: "https://route-a.example.invalid/v1",
			apiKey: "key-route-a",
			models: [{ ...definition, id: "vendor/alpha" }],
		});
		const requested = registry.find("route-a", "vendor/alpha");
		expect(requested).toBeDefined();
		setRequested(requested as Model);
		expect(readers()).toEqual(["route-a/vendor/alpha", "route-b/beta"]);
		const catalog = registry.getAll("all");
		const available = registry.availableCatalogRevision;
		expect(available).toBeDefined();
		expect(registry.hasProvider("route-a/vendor")).toBe(false);
		registry.registerProvider("route-a/vendor", { api: "openai-completions", fetchDynamicModels: async () => [] });
		// Neither the catalog nor any provider's availability changes.
		expect(registry.getAll("all")).toBe(catalog);
		expect(registry.availableCatalogRevision).toBe(available);
		expect(registry.hasProvider("route-a/vendor")).toBe(true);
		expect(readers()).toEqual(["route-a/vendor/alpha"]);
	});

	test("a model fetcher registered for a redirected provider, which unhides a pinned entry, changes the next read", async () => {
		// At a redirected endpoint the catalog keeps the rows the endpoint did not list and the available models hide
		// them; the upstream pin resolves only against the available models. A provider with its own fetcher takes no
		// roster from its endpoint.
		const gateway = "https://roster-gateway.example.invalid/v1";
		const source = "ext://route-readers-roster";
		const { registry, readers } = await setup(
			{ "retry.fallbackChains": { "route-a/alpha": ["openrouter/z-ai/glm-4.7@cerebras"] } },
			{
				fetch: async input =>
					String(input).startsWith(`${gateway}/models`)
						? Response.json({ data: [{ id: "openai/gpt-5" }] })
						: new Response("", { status: 404 }),
			},
		);
		try {
			registry.registerProvider(
				"openrouter",
				{ api: "openai-completions", baseUrl: gateway, apiKey: "key-openrouter" },
				source,
			);
			await registry.refreshProvider("openrouter", "online");
			expect(registry.followsEndpointList("openrouter")).toBe(true);
			expect(readers()).toEqual(["route-a/alpha"]);
			const catalog = registry.getAll("all");
			const available = registry.availableCatalogRevision;
			expect(available).toBeDefined();
			registry.registerProvider(
				"openrouter",
				{ api: "openai-completions", fetchDynamicModels: async () => [] },
				source,
			);
			expect(registry.followsEndpointList("openrouter")).toBe(false);
			// Neither the catalog nor any provider's availability changes.
			expect(registry.getAll("all")).toBe(catalog);
			expect(registry.availableCatalogRevision).toBe(available);
			expect(readers()).toEqual(["route-a/alpha", "openrouter/z-ai/glm-4.7@cerebras"]);
		} finally {
			registry.dispose();
		}
	});

	test("a provider the registry's own settings stop disabling changes the next read", async () => {
		// An ACP session's settings are a clone beside the shared registry. With only XAI_API_KEY, xai-oauth has no
		// available model, but its configured-auth check counts that alias key once the registry's lookup finds it.
		process.env.XAI_API_KEY = "xai-alias-key";
		const registrySettings = Settings.isolated({ disabledProviders: ["xai-oauth"] });
		const { settings, registry, readers } = await setup(
			{ "retry.fallbackChains": { "route-a/alpha": ["xai-oauth/grok-build", "route-b/beta"] } },
			{ registrySettings },
		);
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		expect(registry.find("xai-oauth", "grok-build")).toBeUndefined();
		const catalog = registry.getAll("all");
		const available = registry.availableCatalogRevision;
		expect(available).toBeDefined();
		const revision = settings.revision;
		cfgDisabledProviders.override(registrySettings, []);
		// Neither the session's settings, the catalog nor any provider's availability changes.
		expect(settings.revision).toBe(revision);
		expect(registry.getAll("all")).toBe(catalog);
		expect(registry.availableCatalogRevision).toBe(available);
		expect(registry.find("xai-oauth", "grok-build")).toBeDefined();
		expect(readers()).toEqual(["route-a/alpha", "xai-oauth/grok-build", "route-b/beta"]);
	});

	test("a runtime API key added and removed for a pinned entry that resolves only through the available models changes the next read", async () => {
		// The upstream pin resolves only against the available models; with no OpenRouter key nothing is checked.
		const { authStorage, readers } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["openrouter/z-ai/glm-4.7@cerebras"] },
		});
		expect(readers()).toEqual(["route-a/alpha"]);
		const generation = authStorage.credentials.generation;
		authStorage.keys.setRuntime("openrouter", "openrouter-runtime-key");
		expect(readers()).toEqual(["route-a/alpha", "openrouter/z-ai/glm-4.7@cerebras"]);
		authStorage.keys.removeRuntime("openrouter");
		expect(readers()).toEqual(["route-a/alpha"]);
		expect(authStorage.credentials.generation).toBe(generation);
	});

	test("a stored login added and removed for a fallback's provider changes the next read", async () => {
		const { authStorage, readers } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["anthropic/claude-opus-5-5", "route-b/beta"] },
		});
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		const generation = authStorage.credentials.generation;
		await authStorage.credentials.set("anthropic", { type: "api_key", key: "anthropic-stored-key" });
		expect(authStorage.credentials.generation).not.toBe(generation);
		expect(readers()).toEqual(["route-a/alpha", "anthropic/claude-opus-5-5", "route-b/beta"]);
		await authStorage.credentials.remove("anthropic");
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
	});

	// A runtime API key (`--api-key`, bound to the shared auth storage at an ACP `session/new`) writes no stored login.
	test("a runtime API key added and removed for a fallback's provider changes the next read", async () => {
		const { authStorage, readers } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["anthropic/claude-opus-5-5", "route-b/beta"] },
		});
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		const generation = authStorage.credentials.generation;
		authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
		expect(readers()).toEqual(["route-a/alpha", "anthropic/claude-opus-5-5", "route-b/beta"]);
		authStorage.keys.removeRuntime("anthropic");
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		expect(authStorage.credentials.generation).toBe(generation);
	});

	test("an alias environment key added and removed for a fallback's provider changes the next read", async () => {
		// xai-oauth's configured-auth check counts XAI_API_KEY, which writes no stored login.
		const { authStorage, readers } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["xai-oauth/grok-build", "route-b/beta"] },
		});
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		const generation = authStorage.credentials.generation;
		process.env.XAI_API_KEY = "xai-alias-key";
		expect(readers()).toEqual(["route-a/alpha", "xai-oauth/grok-build", "route-b/beta"]);
		delete process.env.XAI_API_KEY;
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		expect(authStorage.credentials.generation).toBe(generation);
	});

	test("a paused provider turned back on, and paused again, changes the next read", async () => {
		// Inception's auth rule pauses it (the Mercury API shut down); its runtime key counts only while it is on.
		const { authStorage, readers } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["inception/mercury-2", "route-b/beta"] },
		});
		authStorage.keys.setRuntime("inception", "inception-runtime-key");
		try {
			expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
			setUnpausedProviders(["inception"]);
			expect(readers()).toEqual(["route-a/alpha", "inception/mercury-2", "route-b/beta"]);
			setUnpausedProviders([]);
			expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		} finally {
			setUnpausedProviders([]);
		}
	});

	test("a dispatch grant for a route with a chain of its own brings the route and its chain at the next read", async () => {
		// A revived subagent's guard reads its parent's live grant.
		const { blocked, readers } = await setup({
			"retry.fallbackChains": {
				"route-a/alpha": ["route-b/beta", "route-c/gamma"],
				"route-b/beta": ["route-c/shared"],
			},
		});
		blocked.add("route-b");
		expect(readers()).toEqual(["route-a/alpha", "route-c/gamma"]);
		blocked.clear();
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma", "route-c/shared"]);
	});

	test("a selector rule that changes how an entry resolves changes the next read", async () => {
		const { registry, readers } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta"] },
		});
		registry.registerProvider("route-b", {
			api: "openai-completions",
			baseUrl: "https://route-b.example.invalid/v2",
			apiKey: "key-route-b",
			models: [{ ...definition, id: "beta@pin" }],
		});
		expect(readers()).toEqual(["route-a/alpha"]);
		try {
			// A process-wide rule: neither the settings nor the catalog changes.
			setRuntimeProviderRule("route-b", { "selector-revision-suffix": "@pin" });
			expect(readers()).toEqual(["route-a/alpha", "route-b/beta@pin"]);
		} finally {
			setRuntimeProviderRule("route-b", undefined);
		}
	});

	// The alias is process-wide and cannot be removed; it names only this file's fixture provider and ids.
	test("a collapsed-variant alias learned by another catalog changes the next read", async () => {
		const { registry, readers } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/wire-beta"] },
		});
		expect(readers()).toEqual(["route-a/alpha"]);
		const catalog = registry.getAll("all");
		const beta = registry.find("route-b", "beta") as Model;
		collapseVariants([
			{
				...beta,
				requestModelId: "wire-beta",
				thinking: { mode: "effort", efforts: [Effort.High], effortRouting: { [Effort.High]: "wire-beta" } },
			},
		]);
		expect(registry.getAll("all")).toBe(catalog);
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
	});
});

describe("TurnRecovery.routeReaders on the recovery a session exercised", () => {
	const h = useRetryFallbackHarness();
	const FLASH = "opencode-go/deepseek-v4-flash";
	const PRO = "opencode-go/deepseek-v4-pro";

	test("a spent quota makes the walk wrap to the chain entries before the requested model", async () => {
		// The default chain starts at its own primary, Sonnet; the requested model comes after it.
		vi.spyOn(opencodeGoUsageProvider, "fetchUsage").mockResolvedValue(null);
		h.authStorage.keys.setRuntime("opencode-go", "opencode-go-test-key");
		/** The session's own recovery, and the list its first walk built, before the quota was spent. */
		const first: { recovery?: TurnRecovery; routes?: string[] } = {};
		const build = TurnRecovery.prototype.routeCandidates;
		vi.spyOn(TurnRecovery.prototype, "routeCandidates").mockImplementation(function (
			this: TurnRecovery,
			requested: Model,
		) {
			const candidates = build.call(this, requested);
			if (!first.recovery) {
				first.recovery = this;
				first.routes = routes(candidates.map(candidate => candidate.model));
			}
			return candidates;
		});
		try {
			const run = h.fallback({
				model: FLASH,
				roles: { default: SONNET },
				chains: [FLASH, PRO],
				settings: { "retry.maxDelayMs": 300_000, "retry.maxRetries": 3, "retry.modelFallback": true },
				respond: {
					[FLASH]: { throw: "429 Weekly usage limit reached. type=GoUsageLimitError retry-after-ms=197039000" },
				},
			});
			await turn(run.session, "Go");
			// The quota spends Go's priced models, so the walk went on to Sonnet before the requested model.
			expect(run.requested).toEqual([FLASH, SONNET]);
			expect(first.routes).toEqual([FLASH, PRO]);
			const recovery = first.recovery as TurnRecovery;
			expect(routes(recovery.routeReaders(run.model))).toEqual([FLASH, PRO, SONNET]);
		} finally {
			h.authStorage.keys.removeRuntime("opencode-go");
		}
	});
});
