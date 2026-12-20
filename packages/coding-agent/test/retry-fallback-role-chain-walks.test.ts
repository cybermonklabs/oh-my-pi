import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntries } from "@oh-my-pi/pi-catalog/compat/providers";
import type { Model } from "@oh-my-pi/pi-ai";
import { getEnvApiKeyName, listProvidersWithEnvKey } from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	expandDefaultRetryFallbackChains,
	findRetryFallbackCandidates,
	resolveRetryFallbackChainKey,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { bundled, FLASH, MINI, scriptedAgent, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

/**
 * Every environment variable that omp's provider and auth tables name a credential under, hidden while the file runs,
 * so only the keys these cases plant exist: an ambient `OPENAI_API_KEY` would key a provider a case keeps keyless.
 */
const providerCredentialEnv = new Set<string>([
	...Object.values(providerEntries()).flatMap(entry => [
		...(entry.envVars ?? []),
		...(entry.discovery?.envVars ?? []),
	]),
	...authProviders().flatMap(policy => [
		...(policy.env && "vars" in policy.env ? policy.env.vars : []),
		...(policy.oauthTokenEnv ?? []),
	]),
	...listProvidersWithEnvKey().flatMap(provider => getEnvApiKeyName(provider) ?? []),
]);

const sonnet = "anthropic/claude-sonnet-4-5";
const gpt4o = "openai/gpt-4o";
const alt = "altprov/alt-model";
const dupSonnet = "dupprov/claude-sonnet-4-5";
const ALTPROV_KEY = "ALT_KEY";
const DUPPROV_KEY = "DUP_KEY";
const MYROUTER_KEY = "MYROUTER_KEY";
const modelDef = (id: string) => ({
	id,
	name: id,
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
});
const api = "openai-completions" as const;
const baseUrl = "https://invalid.example/v1";
/** Keyed; holds the model the roles below name. */
const altprov = { baseUrl, apiKey: ALTPROV_KEY, api, models: [modelDef("alt-model")] };
/** Keyless, so a role naming its model is unavailable at startup and the role's chain serves instead. */
const litprov = { baseUrl, api, models: [modelDef("lit-router")] };
/** Keyed, with Sonnet's id: another provider's model spelled like a role value that names no provider. */
const dupprov = { baseUrl, apiKey: DUPPROV_KEY, api, models: [modelDef("claude-sonnet-4-5")] };
/** Keyed router whose flat ids are spelled like other providers' `provider/id`. */
const myrouter = (...ids: string[]) => ({ baseUrl, apiKey: MYROUTER_KEY, api, models: ids.map(modelDef) });
const tempDir = TempDir.createSync("pi-retry-role-chain-walks-");
const hiddenEnv = new Map<string, string>();

beforeAll(() => {
	for (const name of providerCredentialEnv) {
		const value = process.env[name] ?? Bun.env[name];
		if (value === undefined) continue;
		hiddenEnv.set(name, value);
		delete process.env[name];
		delete Bun.env[name];
	}
});

afterAll(() => {
	for (const [name, value] of hiddenEnv) {
		process.env[name] = value;
		Bun.env[name] = value;
	}
	tempDir.removeSync();
});

afterEach(() => {
	vi.restoreAllMocks();
});

type WalkContext = { auth: ReturnType<typeof createInMemoryAuthStorage>; depleted: Set<string>; settings: Settings };

/**
 * A real launch and session: `roles` and `chains` as `modelRoles` and `retry.fallbackChains`, `--model <model>` (none:
 * the `default` role), the `keys` providers keyed (anthropic and openai unless given), and `altprov`, `litprov` and
 * `providers` from models.yml. The revert policy is `never`, so a hop stays, unless `revertPolicy` says otherwise.
 * Each prompt runs over a mocked transport, a day after the one before: `respond` answers per model, prompt and attempt
 * (its call count within that prompt), and `between` runs before each later prompt. The model the session started on,
 * the requests of each prompt, the model after each, and any prompt error.
 */
async function walk(setup: {
	roles: Record<string, string>;
	chains: Record<string, string[]>;
	model?: string;
	keys?: string[];
	providers?: Record<string, unknown>;
	revertPolicy?: "never" | "cooldown-expiry";
	usage?: boolean;
	prompts?: number;
	respond: (model: string, prompt: number, attempt: number) => "ok" | "429";
	between?: (ctx: WalkContext) => void;
}) {
	const auth = createInMemoryAuthStorage();
	for (const provider of setup.keys ?? ["anthropic", "openai"]) auth.keys.setRuntime(provider, "test-key");
	const name = `walk-${Snowflake.next()}`;
	const dir = tempDir.join(name);
	await fs.mkdir(dir, { recursive: true });
	const modelsPath = tempDir.join(name, "models.yml");
	await Bun.write(modelsPath, Bun.YAML.stringify({ providers: { altprov, litprov, ...setup.providers } }));
	const settings = Settings.isolated({
		modelRoles: setup.roles,
		"retry.fallbackChains": setup.chains,
		"retry.enabled": true,
		"retry.maxRetries": 1,
		"retry.baseDelayMs": 1,
		"retry.rateLimitWalksChain": true,
		"retry.fallbackRevertPolicy": setup.revertPolicy ?? "never",
		...(setup.usage ? { "retry.usageAwareFallback": true } : {}),
	});
	const registry = new ModelRegistry(auth, modelsPath, {
		settings,
		fetch: async () => new Response("", { status: 404 }),
	});
	const depleted = new Set<string>();
	try {
		const argv = setup.model === undefined ? [] : ["--model", setup.model];
		const options = await buildSessionOptions(parseArgs(argv), [], SessionManager.inMemory(), registry, settings);
		vi.spyOn(auth.health, "model").mockImplementation(async usageProvider => {
			const state = depleted.has(usageProvider) ? ("depleted" as const) : ("healthy" as const);
			return { state, accounts: [{ credentialId: 1, credentialType: "oauth" as const, state }] };
		});
		const { session } = await createAgentSession({
			...options,
			settings,
			cwd: dir,
			agentDir: dir,
			authStorage: auth,
			modelRegistry: registry,
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			enableMCP: false,
			enableLsp: false,
		});
		try {
			const startModel = session.model ? `${session.model.provider}/${session.model.id}` : null;
			let now = Date.now();
			vi.spyOn(Date, "now").mockImplementation(() => now);
			mockSchedulerWaitWithClock();
			const perPrompt: string[][] = [];
			const modelAfter: (string | null)[] = [];
			const errors: string[] = [];
			const mock = createMockModel();
			let promptIndex = 0;
			session.agent.streamFn = (model, context, streamOptions) => {
				const id = `${model.provider}/${model.id}`;
				const current = perPrompt.at(-1);
				current?.push(id);
				const attempt = current?.filter(request => request === id).length ?? 1;
				const answer = setup.respond(id, promptIndex, attempt);
				mock.push(answer === "429" ? { throw: "429 rate_limit_error: rate limit exceeded" } : { content: ["ok"] });
				return mock.stream(model, context, streamOptions);
			};
			for (let index = 0; index < (setup.prompts ?? 2); index += 1) {
				promptIndex = index;
				if (index > 0) {
					setup.between?.({ auth, depleted, settings });
					now += 24 * 60 * 60 * 1000;
				}
				perPrompt.push([]);
				try {
					await session.prompt(`hi ${index}`);
					await session.waitForIdle();
				} catch (thrown) {
					errors.push(`p${index}: ${(thrown instanceof Error ? thrown.message : String(thrown)).split("\n")[0]}`);
				}
				modelAfter.push(session.model ? `${session.model.provider}/${session.model.id}` : null);
			}
			return { startModel, perPrompt, modelAfter, ...(errors.length > 0 ? { errors } : {}) };
		} finally {
			await session.dispose();
		}
	} finally {
		vi.restoreAllMocks();
		auth.close();
	}
}

/** 429 on each named model's first attempt of the first prompt; every other request answers. */
const failsOnce =
	(...targets: string[]) =>
	(model: string, prompt: number, attempt: number): "ok" | "429" =>
		prompt === 0 && targets.includes(model) && attempt === 1 ? "429" : "ok";

const fakeModel = (provider: string, id: string, name = id) =>
	({
		provider,
		id,
		name,
		api,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	}) as unknown as Model;
const catalog = [
	fakeModel("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
	fakeModel("dupprov", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
	fakeModel("openai", "gpt-4o", "GPT-4o"),
	fakeModel("myrouter", "openai/gpt-4o", "GPT-4o"),
	fakeModel("altprov", "alt-model"),
];

/**
 * The chain key a failure of `current` reads with no live-role hint, as when the role's key is gone, and that key's
 * candidates. The context is the session walk's: it resolves a model pattern against the whole catalog, as the
 * session does with credentials ignored; the real launches below go through the session's own resolution.
 */
function chainKeyOf(roles: Record<string, string>, chains: Record<string, string[]>, current: string) {
	const model = catalog.find(candidate => `${candidate.provider}/${candidate.id}` === current);
	if (!model) throw new Error(`no catalog model ${current}`);
	const context = {
		chains: expandDefaultRetryFallbackChains(chains, Object.keys(roles)),
		getModelRole: (role: string) => roles[role],
		modelLookup: {
			find: (provider: string, id: string) =>
				catalog.find(candidate => candidate.provider === provider && candidate.id === id),
			hasProvider: (provider: string) => catalog.some(candidate => candidate.provider === provider),
		},
		resolveModelPattern: (pattern: string) => parseModelPattern(pattern, catalog).model,
	};
	const key = resolveRetryFallbackChainKey(context, current, model);
	return {
		key: key ?? null,
		candidates: key ? findRetryFallbackCandidates(context, key, current, model).map(selector => selector.raw) : null,
	};
}

// A role's chain follows the model the role selected, whether or not the role's configured value names that model's
// provider. Before, a value with no provider (`review: alt-model`) left the role with no chain at runtime: a 429 found
// no next entry, a missing credential ended the prompt, and the usage walk kept a depleted model. A value that names
// its provider already walked, and still does.
describe("a role whose configured value names no provider keeps its chain", () => {
	const spellings = [
		{ name: "names its provider (control)", review: alt },
		{ name: "names no provider", review: "alt-model" },
	];

	// The error walk: the role's model answers 429, so the chain's first entry serves the retry.
	test.each(spellings)("an error walk, review $name", async ({ review }) => {
		expect(
			await walk({
				roles: { review },
				chains: { review: [sonnet, gpt4o] },
				model: "review",
				prompts: 1,
				respond: failsOnce(alt),
			}),
		).toEqual({ startModel: alt, perPrompt: [[alt, sonnet]], modelAfter: [sonnet] });
	});

	// The missing-credential walk: the role's provider loses its key before the second prompt, so the role is found by
	// the model its value resolves to, effort suffix or not. The role's model is Sonnet here, whose key the session
	// holds: `altprov`'s comes from models.yml, which a session cannot withdraw.
	test.each([
		{ name: "names its provider (control)", review: sonnet },
		{ name: "names no provider", review: "claude-sonnet-4-5" },
		{ name: "names its provider, with an effort (control)", review: `${sonnet}:low` },
		{ name: "names no provider, with an effort", review: "claude-sonnet-4-5:low" },
	])("a missing-credential walk, review $name", async ({ review }) => {
		expect(
			await walk({
				roles: { review },
				chains: { review: [alt] },
				model: "review",
				respond: () => "ok",
				between: ({ auth }) => auth.keys.removeRuntime("anthropic"),
			}),
		).toEqual({ startModel: sonnet, perPrompt: [[sonnet], [alt]], modelAfter: [sonnet, alt] });
	});

	// The usage walk: the role's model is depleted at the second prompt's start.
	test.each(spellings)("a usage walk, review $name", async ({ review }) => {
		expect(
			await walk({
				roles: { review },
				chains: { review: [sonnet] },
				model: "review",
				usage: true,
				respond: () => "ok",
				between: ({ depleted }) => depleted.add("altprov"),
			}),
		).toEqual({ startModel: alt, perPrompt: [[alt], [sonnet]], modelAfter: [alt, sonnet] });
	});

	// A role whose model is unavailable (`litprov` has no credential) starts on its chain's first entry, as before.
	// That entry's 429 now reaches the next entry: the chain the startup served still applies, under either revert
	// policy.
	for (const revertPolicy of ["never", "cooldown-expiry"] as const) {
		test.each([
			{ name: "names its provider (control)", review: "litprov/lit-router" },
			{ name: "names no provider", review: "lit-router" },
		])(
			`an error walk after an unavailable role started on its chain, revert policy ${revertPolicy}, review $name`,
			async ({ review }) => {
				expect(
					await walk({
						roles: { review },
						chains: { review: [sonnet, gpt4o] },
						model: "review",
						revertPolicy,
						prompts: 1,
						respond: failsOnce(sonnet),
					}),
				).toEqual({ startModel: sonnet, perPrompt: [[sonnet, gpt4o]], modelAfter: [gpt4o] });
			},
		);
	}

	// Control: an ordinary session with no `--model`, whose `default` value names no provider, walks as it did before.
	test("an error walk on the default role, which names no provider (control)", async () => {
		expect(
			await walk({
				roles: { default: "claude-sonnet-4-5" },
				chains: { default: [gpt4o] },
				prompts: 1,
				respond: failsOnce(sonnet),
			}),
		).toEqual({ startModel: sonnet, perPrompt: [[sonnet, gpt4o]], modelAfter: [gpt4o] });
	});

	// The chain key itself, with no live-role hint: a role whose value names its own model without a provider owns it.
	test("the chain key of a role whose value names its own model without a provider", () => {
		expect(
			chainKeyOf({ default: gpt4o, review: "claude-sonnet-4-5" }, { default: [alt], review: [gpt4o] }, sonnet),
		).toEqual({ key: "review", candidates: [gpt4o] });
	});
});

// The role found by a value with no provider never outranks a role whose value parses: such a role owns only the
// model its value resolves to, by provider and id, and only after every role whose value names the live model with
// its provider. A value that names a provider is never read without one. Each case keeps the key or walk it has on
// main.
describe("a role whose value names its provider keeps its precedence", () => {
	test.each<{
		name: string;
		roles: Record<string, string>;
		chains: Record<string, string[]>;
		current: string;
		expected: { key: string; candidates: string[] };
	}>([
		{
			name: "qualified roles only, the live model a router's flat id spelled like review's value",
			roles: { default: sonnet, review: gpt4o },
			chains: { default: [alt] },
			current: "myrouter/openai/gpt-4o",
			expected: { key: "default", candidates: [sonnet, alt] },
		},
		{
			name: "qualified roles only, default spelled like the router's flat id that review names exactly",
			roles: { default: gpt4o, review: "myrouter/openai/gpt-4o" },
			chains: { default: [alt], review: [sonnet] },
			current: "myrouter/openai/gpt-4o",
			expected: { key: "review", candidates: [sonnet] },
		},
		{
			name: "default names no provider, review names the live model on another provider exactly",
			roles: { default: "claude-sonnet-4-5", review: dupSonnet },
			chains: { default: [gpt4o], review: [alt] },
			current: dupSonnet,
			expected: { key: "review", candidates: [alt] },
		},
		{
			name: "default names its provider, review names the live model on another provider exactly (control)",
			roles: { default: sonnet, review: dupSonnet },
			chains: { default: [gpt4o], review: [alt] },
			current: dupSonnet,
			expected: { key: "review", candidates: [alt] },
		},
		{
			name: "review names no provider, the live model is another provider's with the same id",
			roles: { default: gpt4o, review: "claude-sonnet-4-5" },
			chains: { default: [alt], review: [gpt4o] },
			current: dupSonnet,
			expected: { key: "default", candidates: [gpt4o, alt] },
		},
		{
			name: "review names its provider, the live model is another provider's with the same id (control)",
			roles: { default: gpt4o, review: sonnet },
			chains: { default: [alt], review: [gpt4o] },
			current: dupSonnet,
			expected: { key: "default", candidates: [gpt4o, alt] },
		},
	])("the chain key: $name", ({ roles, chains, current, expected }) => {
		expect(chainKeyOf(roles, chains, current)).toEqual(expected);
	});

	// Qualified roles only: a `default` hop lands on a router's flat id spelled like review's value, whose 429 does
	// not move the walk into review's chain.
	test("a hop onto a router's flat id spelled like a qualified role's value", async () => {
		expect(
			await walk({
				roles: { default: sonnet, review: gpt4o },
				chains: { default: ["myrouter/openai/gpt-4o"], review: [alt] },
				providers: { myrouter: myrouter("openai/gpt-4o") },
				prompts: 1,
				respond: failsOnce(sonnet, "myrouter/openai/gpt-4o"),
			}),
		).toEqual({
			startModel: sonnet,
			perPrompt: [[sonnet, "myrouter/openai/gpt-4o"]],
			modelAfter: ["myrouter/openai/gpt-4o"],
		});
	});

	// A `default` session hops onto `dupprov`'s model with Sonnet's id. Review's value resolves to Anthropic's Sonnet,
	// so review does not own that model, whichever way its value is spelled.
	test.each([
		{ name: "names no provider", review: "claude-sonnet-4-5" },
		{ name: "names its provider (control)", review: sonnet },
	])("a hop onto another provider's model with review's id, review $name", async ({ review }) => {
		expect(
			await walk({
				roles: { default: gpt4o, review },
				chains: { default: [dupSonnet], review: [alt] },
				providers: { dupprov },
				prompts: 1,
				respond: failsOnce(gpt4o, dupSonnet),
			}),
		).toEqual({ startModel: gpt4o, perPrompt: [[gpt4o, dupSonnet]], modelAfter: [dupSonnet] });
	});

	// `default` names Sonnet without a provider and `review` with one; Anthropic's key goes. Review owns Sonnet, so its
	// chain serves, not `default`'s empty one.
	test("a missing-credential walk where review names the shared model with its provider", async () => {
		expect(
			await walk({
				roles: { default: "claude-sonnet-4-5", review: sonnet },
				chains: { default: [], review: [alt] },
				respond: () => "ok",
				between: ({ auth }) => auth.keys.removeRuntime("anthropic"),
			}),
		).toEqual({ startModel: sonnet, perPrompt: [[sonnet], [alt]], modelAfter: [sonnet, alt] });
	});

	// The same with a session launched as `review`, whose `default` is edited to the spelling with no provider.
	test("a missing-credential walk after default is edited to the shared model without a provider", async () => {
		expect(
			await walk({
				roles: { default: sonnet, review: sonnet },
				chains: { default: [gpt4o], review: [alt] },
				model: "review",
				respond: () => "ok",
				between: ({ auth, settings }) => {
					settings.overrideModelRoles({ default: "claude-sonnet-4-5" });
					auth.keys.removeRuntime("anthropic");
				},
			}),
		).toEqual({ startModel: sonnet, perPrompt: [[sonnet], [alt]], modelAfter: [sonnet, alt] });
	});

	// A session on a router's flat id `altprov/alt-model`, where `review` names `altprov/alt-model` with its provider:
	// review does not own the router's model, so its 429 retries the same model.
	test("a 429 on a router's flat id spelled like a qualified role's value", async () => {
		const flat = `myrouter/${alt}`;
		expect(
			await walk({
				roles: { review: alt, default: sonnet },
				chains: { review: [gpt4o], default: [sonnet] },
				model: flat,
				providers: { myrouter: myrouter(alt) },
				revertPolicy: "cooldown-expiry",
				respond: (model, prompt) => (prompt === 1 && model === flat ? "429" : "ok"),
				between: ({ settings }) => settings.overrideModelRoles({ default: sonnet }),
			}),
		).toEqual({ startModel: flat, perPrompt: [[flat], [flat, flat]], modelAfter: [flat, flat] });
	});
});

// A role whose value names no provider and whose model is unavailable starts on its chain. Under the default revert
// policy that startup record cannot be restored, and it no longer outranks the live model's own chain: Sonnet's
// explicit chain serves Sonnet's 429, as it does on main.
describe("an unrestorable startup fallback stays behind the live model's own chain", () => {
	for (const [name, role, model] of [
		["launched as review", "review", "review"],
		["launched as default", "default", "default"],
		["the default role, no --model", "default", undefined],
	] as const) {
		test(`a 429 on the startup entry, ${name}`, async () => {
			expect(
				await walk({
					roles: { [role]: "lit-router" },
					chains: { [role]: [sonnet, gpt4o], [sonnet]: [alt] },
					model,
					revertPolicy: "cooldown-expiry",
					prompts: 1,
					respond: requested => (requested === sonnet ? "429" : "ok"),
				}),
			).toEqual({ startModel: sonnet, perPrompt: [[sonnet, alt]], modelAfter: [alt] });
		});
	}

	// The hop replaces the startup record, so Sonnet is restored once its cooldown has passed, as on main.
	test("the startup entry is restored after its cooldown", async () => {
		expect(
			await walk({
				roles: { default: "lit-router" },
				chains: { default: [sonnet, gpt4o], [sonnet]: [alt] },
				revertPolicy: "cooldown-expiry",
				prompts: 3,
				respond: failsOnce(sonnet),
			}),
		).toEqual({
			startModel: sonnet,
			perPrompt: [[sonnet, alt], [sonnet], [sonnet]],
			modelAfter: [alt, sonnet, sonnet],
		});
	});
});

// An advisor walks its own chain as before: a value with no provider gives the advisor no chain, so its quota error
// retries the same model.
describe("an advisor's chain", () => {
	const h = useRetryFallbackHarness();
	const quota =
		"Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 1s.";

	test.each<{ name: string; advisor: string; requested: string[] }>([
		{ name: "names no provider", advisor: "claude-sonnet-4-5", requested: [sonnet, sonnet] },
		{ name: "names its provider (control)", advisor: sonnet, requested: [sonnet, FLASH] },
	])("an advisor whose value $name", async ({ advisor: value, requested }) => {
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const advisor = scriptedAgent(bundled(MINI), { [sonnet]: [{ throw: quota }] });
		const { session } = h.fallback({
			model: MINI,
			chains: { advisor: [FLASH], default: [gpt4o] },
			settings: { "advisor.syncBacklog": "1" },
			roles: { default: MINI, advisor: value },
			session: { advisorStreamFn: advisor.agent.streamFn },
		});
		session.setAdvisorEnabled(true);
		const settled = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "advisor_yielded" || (event.type === "notice" && event.source === "advisor")) {
				settled.resolve();
			}
		});
		await turn(session, "Complete one primary turn");
		await settled.promise;
		expect(advisor.requested).toEqual(requested);
	});
});
