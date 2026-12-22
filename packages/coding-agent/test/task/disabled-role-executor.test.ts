import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveAgentModelSelection } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { withoutAmbientCredentials } from "../helpers/ambient-credentials";

const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "disabled-role-task-"));
const sonnet = "anthropic/claude-sonnet-4-5";
const gpt = "openai/gpt-4o";
const haiku = "anthropic/claude-haiku-4-5";
const LITPROV_KEY = "test-key";

beforeAll(() => {
	fs.mkdirSync(path.join(root, "work"), { recursive: true });
	setAgentDir(path.join(root, "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	AgentStorage.close();
});

/** What one spawn did: its exit, the requests of its one prompt, and how its session started. */
interface Outcome {
	ok: boolean;
	requests: string[];
	/** The served model is a fallback of the selector the spawn asked for, under this chain key. */
	fallbackKey: string | null;
	/** The session's notice names the disabled provider and the entry it served. */
	disabledNotice: boolean;
	thinking?: string;
	/** The session's notice, where the row asserts it: `null` for none. */
	notice?: string | null;
}

interface Row {
	name: string;
	/** The spawn's model, as a request names it: its patterns and role come from `resolveAgentModelSelection`. */
	source: string | string[];
	chains: Record<string, string[]>;
	/** A caller that passes only the expanded patterns and the role, not the request's entries. */
	roleOnly?: true;
	/** The parent's model, where the row needs it to differ from `modelRoles.default`; else `gpt`. */
	parent?: string;
	expected: Outcome;
}

/** The session started on `model`, as the fallback of the selector, under `key`'s chain, with the notice. */
const servedBy = (model: string, key: string, thinking?: string): Outcome => ({
	ok: true,
	requests: [model],
	fallbackKey: key,
	disabledNotice: true,
	...(thinking ? { thinking } : {}),
});
/** The session started on `model`, as the model the spawn asked for. */
const direct = (model: string): Outcome => ({ ok: true, requests: [model], fallbackKey: null, disabledNotice: false });
/** The session started on the parent's `model`, unmarked, with the notice that the role's provider is disabled. */
const onParent = (model: string): Outcome => ({
	...direct(model),
	notice: expect.stringMatching(new RegExp(`^Provider "litprov" is disabled\\. .* Using parent model ${model}$`)),
});

// `review` names only `litprov/lit-router`, on the disabled `litprov`; `plan` names Sonnet; `default` names GPT, also
// the parent's model unless a row sets another; anthropic and openai are keyed.
const rows: Row[] = [
	{
		name: "own-chain",
		source: "@review",
		chains: { review: [sonnet], default: [gpt] },
		expected: servedBy(sonnet, "review"),
	},
	// `review: []` is no chain, and `default`'s does not fill it: the role cannot serve, so the spawn runs on the parent's
	// model, as any role spawn that cannot start does, unmarked, with a notice that says so. The parent's model differs
	// from `modelRoles.default`, the head of the `default` chain, so the row tells the parent's model from that chain.
	{
		name: "empty-chain",
		source: "@review",
		chains: { review: [], default: [sonnet] },
		parent: haiku,
		expected: onParent(haiku),
	},
	{ name: "inherited", source: "@review", chains: { default: [sonnet] }, expected: servedBy(sonnet, "review") },
	{
		name: "disabled-first",
		source: "@review",
		chains: { review: ["litprov/lit-router", sonnet], default: [gpt] },
		expected: servedBy(sonnet, "review"),
	},
	{
		name: "keyless-first",
		source: "@review",
		chains: { review: ["google/gemini-2.5-flash", sonnet], default: [gpt] },
		expected: servedBy(sonnet, "review"),
	},
	{
		name: "model-key",
		source: "@review",
		chains: { review: [gpt], "litprov/lit-router": [sonnet] },
		expected: servedBy(sonnet, "litprov/lit-router"),
	},
	// No entry of `review` can serve, so the spawn takes the `default` chain, whose head is `modelRoles.default`: it starts
	// there, unmarked and with no notice. `default` names a second model because a chain of its head alone offers the
	// spawn none, and the parent's model differs from that head so the row tells the chain from the parent's model.
	{
		name: "exhausted",
		source: "@review",
		chains: { review: ["litprov/lit-router", "google/gemini-2.5-flash"], default: [sonnet] },
		parent: haiku,
		expected: { ...direct(gpt), notice: null },
	},
	// A list: the first entry that can serve does; the disabled role's chain applies only when none can.
	{ name: "list-direct-then-role", source: [gpt, "@review"], chains: { review: [sonnet] }, expected: direct(gpt) },
	{ name: "list-role-empty-then-direct", source: ["@review", gpt], chains: { review: [] }, expected: direct(gpt) },
	{ name: "list-role-no-chain-then-direct", source: ["@review", gpt], chains: {}, expected: direct(gpt) },
	{ name: "list-role-then-enabled-role", source: ["@review", "@plan"], chains: {}, expected: direct(sonnet) },
	{
		name: "list-role-chain-then-direct",
		source: ["@review", gpt],
		chains: { review: [sonnet] },
		expected: direct(gpt),
	},
	// The request's own thinking suffix holds on the chain's entry, under the role's key or the model's.
	{
		name: "suffix-role-chain",
		source: "@review:low",
		chains: { review: [sonnet] },
		expected: servedBy(sonnet, "review", "low"),
	},
	{
		name: "suffix-model-key",
		source: "@review:low",
		chains: { "litprov/lit-router": [sonnet] },
		expected: servedBy(sonnet, "litprov/lit-router", "low"),
	},
	{
		name: "suffix-role-chain-role-only",
		source: "@review:low",
		chains: { review: [sonnet] },
		roleOnly: true,
		expected: servedBy(sonnet, "review", "low"),
	},
];

describe("real task executor with a disabled role", () => {
	for (const row of rows) {
		test(
			row.name,
			() =>
				withoutAmbientCredentials(async () => {
					const auth = createInMemoryAuthStorage();
					auth.keys.setRuntime("anthropic", "test-key");
					auth.keys.setRuntime("openai", "test-key");
					const settings = Settings.isolated({
						modelRoles: { review: "litprov/lit-router", default: gpt, plan: sonnet },
						"retry.fallbackChains": row.chains,
						disabledProviders: ["litprov"],
						"task.agentIdleTtlMs": 0,
						"compaction.enabled": false,
						"todo.enabled": false,
						"todo.reminders": false,
						"advisor.enabled": false,
						"task.namedModelFallback": true,
					});
					const registry = new ModelRegistry(auth, path.join(root, "models.yml"), {
						settings,
						fetch: async () => new Response("", { status: 404 }),
						cacheDbPath: path.join(root, "models.db"),
					});
					registry.registerProvider("litprov", {
						api: "openai-completions",
						apiKey: LITPROV_KEY,
						baseUrl: "https://invalid.example/v1",
						models: [
							{
								id: "lit-router",
								name: "lit-router",
								reasoning: true,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 8192,
							},
						],
					});
					// As the task route builds a spawn: patterns, role and selection from one call.
					const selection = resolveAgentModelSelection({ requestModel: row.source, settings });
					const requests: string[] = [];
					const creations: Array<{ notice: string | undefined; chainKey: string | null; thinking: string }> = [];
					const realCreate = sdk.createAgentSession;
					vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
						const created = await realCreate(options);
						creations.push({
							notice: created.modelFallbackMessage,
							chainKey: created.session.sessionManager.getLastModelChange()?.fallbackOf?.chainKey ?? null,
							thinking: String(created.session.configuredThinkingLevel()),
						});
						const mock = createMockModel();
						created.session.agent.streamFn = (model, context, streamOptions) => {
							requests.push(`${model.provider}/${model.id}`);
							mock.push({ content: ["completed"] });
							return mock.stream(model, context, streamOptions);
						};
						return created;
					});
					try {
						const result = await runSubprocess({
							cwd: path.join(root, "work"),
							agent: {
								name: "ReviewProbe",
								description: "review probe",
								systemPrompt: "Reply completed",
								tools: ["read"],
								source: "bundled",
								model: ["@review"],
							},
							task: "Reply completed",
							index: 0,
							id: `ReviewProbe${row.name.replaceAll("-", "")}`,
							modelOverride: selection.patterns,
							modelRole: selection.role,
							modelSelection: row.roleOnly ? undefined : selection.selection,
							parentActiveModelPattern: row.parent ?? gpt,
							settings,
							authStorage: auth,
							modelRegistry: registry,
							enableLsp: false,
							enableMCP: false,
							enableIrc: false,
						});
						const notice = creations[0]?.notice ?? "";
						const outcome: Outcome = {
							ok: result.exitCode === 0,
							requests,
							fallbackKey: result.resolvedModelIsFallback === true ? (creations[0]?.chainKey ?? null) : null,
							disabledNotice:
								notice.includes('provider "litprov" is disabled') && notice.includes(requests[0] ?? "-"),
							...(row.expected.thinking ? { thinking: creations[0]?.thinking } : {}),
							...(row.expected.notice !== undefined ? { notice: creations[0]?.notice ?? null } : {}),
						};
						expect(outcome).toEqual(row.expected);
					} finally {
						auth.close();
					}
				}),
			60_000,
		);
	}
});
