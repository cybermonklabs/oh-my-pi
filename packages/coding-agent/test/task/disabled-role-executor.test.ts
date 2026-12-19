import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { ModelChangeEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { withoutAmbientCredentials } from "../helpers/ambient-credentials";

const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "disabled-role-task-"));
const sonnet = "anthropic/claude-sonnet-4-5";
const gpt = "openai/gpt-4o";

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

const cases = [
	{ name: "own-chain", chains: { review: [sonnet], default: [gpt] }, serves: true, key: "review" },
	{ name: "empty-chain", chains: { review: [], default: [sonnet] }, serves: false },
	{ name: "inherited", chains: { default: [sonnet] }, serves: true, key: "review" },
	{
		name: "disabled-first",
		chains: { review: ["litprov/lit-router", sonnet], default: [gpt] },
		serves: true,
		key: "review",
	},
	{
		name: "keyless-first",
		chains: { review: ["google/gemini-2.5-flash", sonnet], default: [gpt] },
		serves: true,
		key: "review",
	},
	{
		name: "model-key",
		chains: { review: [gpt], "litprov/lit-router": [sonnet] },
		serves: true,
		key: "litprov/lit-router",
	},
	{
		name: "exhausted",
		chains: { review: ["litprov/lit-router", "google/gemini-2.5-flash"], default: [gpt] },
		serves: false,
	},
] as const;

describe("real task executor with a disabled role", () => {
	for (const row of cases) {
		test(
			row.name,
			() =>
				withoutAmbientCredentials(async () => {
					const auth = createInMemoryAuthStorage();
					auth.keys.setRuntime("anthropic", "test-key");
					auth.keys.setRuntime("openai", "test-key");
					const settings = Settings.isolated({
						modelRoles: { review: "litprov/lit-router", default: gpt },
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
						apiKey: "test-key",
						baseUrl: "https://invalid.example/v1",
						models: [
							{
								id: "lit-router",
								name: "lit-router",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 8192,
							},
						],
					});
					const requests: string[] = [];
					const creations: Array<{ notice: string | undefined; fallbackOf: ModelChangeEntry | undefined }> = [];
					const realCreate = sdk.createAgentSession;
					vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
						const created = await realCreate(options);
						creations.push({
							notice: created.modelFallbackMessage,
							fallbackOf: created.session.sessionManager.getLastModelChange(),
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
							modelOverride: ["litprov/lit-router"],
							modelRole: "review",
							parentActiveModelPattern: gpt,
							settings,
							authStorage: auth,
							modelRegistry: registry,
							enableLsp: false,
							enableMCP: false,
							enableIrc: false,
							structured: false,
						});
						expect(requests.some(model => model.startsWith("litprov/"))).toBe(false);
						if (row.serves) {
							expect(requests).toEqual([sonnet]);
							expect(result.exitCode).toBe(0);
							expect(result.resolvedModelIsFallback).toBe(true);
							expect(creations[0]?.notice).toContain('provider "litprov" is disabled');
							expect(creations[0]?.notice).toContain(sonnet);
							expect(creations[0]?.fallbackOf?.fallbackOf?.chainKey).toBe(row.key);
						} else {
							expect(requests).toEqual([]);
							expect(result.exitCode).not.toBe(0);
						}
					} finally {
						auth.close();
					}
				}),
			60_000,
		);
	}
});
