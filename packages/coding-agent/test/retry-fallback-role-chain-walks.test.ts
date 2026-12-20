import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntries } from "@oh-my-pi/pi-catalog/compat/providers";
import { getEnvApiKeyName, listProvidersWithEnvKey } from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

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
const ALTPROV_KEY = "ALT_KEY";
const NEXTPROV_KEY = "NEXT_KEY";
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
/** Keyed, and lacking the `missing-model` id a chain entry below names. */
const nextprov = { baseUrl, apiKey: NEXTPROV_KEY, api, models: [modelDef("present-model")] };
/** Keyed, and holding both chain-entry spellings as flat ids of its own. */
const myrouter = {
	baseUrl,
	apiKey: MYROUTER_KEY,
	api,
	models: [modelDef("nextprov/missing-model"), modelDef("unreg/flat-model")],
};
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

/**
 * A real launch and session: `review = <review>` (with `--model review`) or `default = <defaultRole>` (with no
 * `--model`), `chain` as that role's `retry.fallbackChains` key, anthropic and openai keyed, and `altprov`, `litprov`,
 * `nextprov` and `myrouter` from models.yml. `retry.fallbackRevertPolicy` is `never`, so a hop stays, unless
 * `keepRevertPolicy`, which leaves omp's own policy in place. Each prompt runs
 * over a mocked transport, a day after the one before: `respond` answers per model, prompt and attempt (its call count
 * within that prompt), and `between` runs before each later prompt. The model the session started on, the requests of
 * each prompt, the model after each, and any prompt error.
 */
async function walk(setup: {
	review?: string;
	defaultRole?: string;
	chain: string[];
	prompts?: number;
	respond: (model: string, prompt: number, attempt: number) => "ok" | "429";
	keepRevertPolicy?: boolean;
	usage?: boolean;
	between?: (ctx: { auth: ReturnType<typeof createInMemoryAuthStorage>; depleted: Set<string> }) => void;
}) {
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	auth.keys.setRuntime("openai", "test-key");
	const name = `walk-${Snowflake.next()}`;
	const dir = tempDir.join(name);
	await fs.mkdir(dir, { recursive: true });
	const modelsPath = tempDir.join(name, "models.yml");
	await Bun.write(modelsPath, Bun.YAML.stringify({ providers: { altprov, litprov, nextprov, myrouter } }));
	const roleName = setup.review === undefined ? "default" : "review";
	const settings = Settings.isolated({
		modelRoles: { [roleName]: setup.review ?? setup.defaultRole ?? "claude-sonnet-4-5" },
		"retry.fallbackChains": { [roleName]: setup.chain },
		"retry.enabled": true,
		"retry.maxRetries": 1,
		"retry.baseDelayMs": 1,
		"retry.rateLimitWalksChain": true,
		...(setup.keepRevertPolicy ? {} : { "retry.fallbackRevertPolicy": "never" }),
		...(setup.usage ? { "retry.usageAwareFallback": true } : {}),
	});
	const registry = new ModelRegistry(auth, modelsPath, {
		settings,
		fetch: async () => new Response("", { status: 404 }),
	});
	const depleted = new Set<string>();
	try {
		const argv = setup.review === undefined ? [] : ["--model", "review"];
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
					setup.between?.({ auth, depleted });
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

/** 429 on the named model's first attempt of the first prompt; every other request answers. */
const failsOnce =
	(target: string) =>
	(model: string, prompt: number, attempt: number): "ok" | "429" =>
		prompt === 0 && model === target && attempt === 1 ? "429" : "ok";

// A role's chain follows the model the role selected, whether or not the role's configured value names that model's
// provider. Before, a value with no provider (`review: alt-model`, a display name, a list) left the role with no chain
// at runtime: a 429 found no next entry, a missing credential ended the prompt, and the usage walk kept a depleted
// model. A value that names its provider already walked, and still does.
describe("a role whose configured value names no provider keeps its chain", () => {
	const spellings = [
		{ name: "names its provider (control)", review: alt },
		{ name: "names no provider", review: "alt-model" },
	];

	// The error walk: the role's model answers 429, so the chain's first entry serves the retry.
	test.each(spellings)("an error walk, review $name", async ({ review }) => {
		expect(await walk({ review, chain: [sonnet, gpt4o], prompts: 1, respond: failsOnce(alt) })).toEqual({
			startModel: alt,
			perPrompt: [[alt, sonnet]],
			modelAfter: [sonnet],
		});
	});

	// The missing-credential walk: the role's provider loses its key before the second prompt. The role's model is
	// Sonnet here, whose key the session holds: `altprov`'s comes from models.yml, which a session cannot withdraw.
	test.each([
		{ name: "names its provider (control)", review: sonnet },
		{ name: "names no provider", review: "claude-sonnet-4-5" },
	])("a missing-credential walk, review $name", async ({ review }) => {
		expect(
			await walk({
				review,
				chain: [alt],
				respond: () => "ok",
				between: ({ auth }) => auth.keys.removeRuntime("anthropic"),
			}),
		).toEqual({ startModel: sonnet, perPrompt: [[sonnet], [alt]], modelAfter: [sonnet, alt] });
	});

	// The usage walk: the role's model is depleted at the second prompt's start.
	test.each(spellings)("a usage walk, review $name", async ({ review }) => {
		expect(
			await walk({
				review,
				chain: [sonnet],
				respond: () => "ok",
				usage: true,
				between: ({ depleted }) => depleted.add("altprov"),
			}),
		).toEqual({ startModel: alt, perPrompt: [[alt], [sonnet]], modelAfter: [alt, sonnet] });
	});

	// A role whose model is unavailable (`litprov` has no credential) starts on its chain's first entry, as before.
	// That entry's 429 now reaches the next entry: the chain the startup served still applies.
	test.each([
		{ name: "names its provider (control)", review: "litprov/lit-router" },
		{ name: "names no provider", review: "lit-router" },
	])("an error walk after an unavailable role started on its chain, review $name", async ({ review }) => {
		expect(await walk({ review, chain: [sonnet, gpt4o], prompts: 1, respond: failsOnce(sonnet) })).toEqual({
			startModel: sonnet,
			perPrompt: [[sonnet, gpt4o]],
			modelAfter: [gpt4o],
		});
	});

	// The same, with omp's own revert policy, which drops the startup fallback's record at the first turn: the role
	// must then be found again from the model it started on, which a value with no provider could not do.
	test.each([
		{ name: "names its provider (control)", review: "litprov/lit-router" },
		{ name: "names no provider", review: "lit-router" },
	])(
		"an error walk after an unavailable role started on its chain, under omp's revert policy, review $name",
		async ({ review }) => {
			expect(
				await walk({
					review,
					chain: [sonnet, gpt4o],
					prompts: 1,
					respond: failsOnce(sonnet),
					keepRevertPolicy: true,
				}),
			).toEqual({ startModel: sonnet, perPrompt: [[sonnet, gpt4o]], modelAfter: [gpt4o] });
		},
	);

	// Control: an ordinary session with no `--model`, whose `default` value names no provider, walks as it did before.
	test("an error walk on the default role, which names no provider (control)", async () => {
		expect(
			await walk({ defaultRole: "claude-sonnet-4-5", chain: [gpt4o], prompts: 1, respond: failsOnce(sonnet) }),
		).toEqual({ startModel: sonnet, perPrompt: [[sonnet, gpt4o]], modelAfter: [gpt4o] });
	});
});

// A chain entry names one provider's model. Before, the walk matched the entry against the whole catalog, so another
// provider's flat id spelled the same way (`myrouter`'s `nextprov/missing-model`) stood in for an id the entry's own
// provider lacks, and the walk stopped there instead of moving to the next entry.
describe("a chain entry whose provider the registry knows resolves within that provider", () => {
	// The error walk: `nextprov` has no `missing-model`, so GPT-4o serves the retry.
	test("an error walk skips an entry its own provider lacks", async () => {
		expect(
			await walk({
				review: alt,
				chain: ["nextprov/missing-model", gpt4o],
				prompts: 1,
				respond: failsOnce(alt),
			}),
		).toEqual({ startModel: alt, perPrompt: [[alt, gpt4o]], modelAfter: [gpt4o] });
	});

	// The missing-credential walk reads the same entries. The role's model is Sonnet, whose key the session holds.
	test("a missing-credential walk skips an entry its own provider lacks", async () => {
		expect(
			await walk({
				review: sonnet,
				chain: ["nextprov/missing-model", gpt4o],
				respond: () => "ok",
				between: ({ auth }) => auth.keys.removeRuntime("anthropic"),
			}),
		).toEqual({ startModel: sonnet, perPrompt: [[sonnet], [gpt4o]], modelAfter: [sonnet, gpt4o] });
	});

	// Control: an entry its own provider does have serves it.
	test("an entry its own provider has still serves (control)", async () => {
		expect(
			await walk({
				review: alt,
				chain: ["nextprov/present-model", gpt4o],
				prompts: 1,
				respond: failsOnce(alt),
			}),
		).toEqual({
			startModel: alt,
			perPrompt: [[alt, "nextprov/present-model"]],
			modelAfter: ["nextprov/present-model"],
		});
	});

	// Control: an entry naming a provider the registry does not know resolves across the catalog, as before, so
	// `myrouter`'s flat id `unreg/flat-model` serves it.
	test("an entry naming an unknown provider still matches a flat id (control)", async () => {
		expect(
			await walk({ review: alt, chain: ["unreg/flat-model", gpt4o], prompts: 1, respond: failsOnce(alt) }),
		).toEqual({
			startModel: alt,
			perPrompt: [[alt, "myrouter/unreg/flat-model"]],
			modelAfter: ["myrouter/unreg/flat-model"],
		});
	});
});
