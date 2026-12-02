/**
 * Contract: when startup passes over the first model of an explicit `A,B` model list for its
 * usage and starts on B, A takes its cooldown until its accounts' soonest reset, as after every
 * fallback, and the first prompt after that cooldown returns to A. Before it ends, prompts stay
 * on B.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const FIRST = "runtime-provider/runtime-model";
const SECOND = "runtime-provider/runtime-fallback-model";

const providerExtension: ExtensionFactory = pi => {
	pi.registerProvider("runtime-provider", {
		baseUrl: "https://runtime.example.com/v1",
		apiKey: "RUNTIME_KEY",
		api: "openai-completions",
		models: [
			{
				id: "runtime-model",
				name: "Runtime Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
			{
				id: "runtime-fallback-model",
				name: "Runtime Fallback Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		],
	});
};

describe("startup on an explicit model list whose first model has no usage left", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-sdk-startup-usage-skip-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		resetSettingsForTest();
		AgentStorage.close();
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	test.each([
		{ state: "depleted", policy: "confirm" },
		{ state: "reserve", policy: "auto" },
	] as const)("cools a $state first entry until its reset and returns to it after that", async ({ state, policy }) => {
		const resetsAt = Date.now() + 60_000;
		vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, healthOptions) =>
			healthOptions.modelId === "runtime-model" && Date.now() < resetsAt
				? {
						state,
						accounts: [{ credentialId: 1, credentialType: "oauth", state, resetsAt, remainingFraction: 0.01 }],
					}
				: { state: "healthy", accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy" }] },
		);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": policy,
		});

		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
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
			modelPattern: `${FIRST},${SECOND}`,
			hasUI: false,
		});
		try {
			expect(`${session.model?.provider}/${session.model?.id}`).toBe(SECOND);
			expect(modelFallbackMessage).toContain(`${FIRST} -> ${SECOND}`);
			expect(modelRegistry.selectorSuppressedUntil(FIRST)).toBe(resetsAt);

			const requests: string[] = [];
			const mock = createMockModel({ handler: { content: ["ok"] } });
			session.agent.streamFn = (model, context, streamOptions) => {
				requests.push(`${model.provider}/${model.id}`);
				return mock.stream(model, context, streamOptions);
			};

			await session.prompt("Inside the first model's cooldown");
			await session.waitForIdle();
			expect(requests).toEqual([SECOND]);

			vi.spyOn(Date, "now").mockReturnValue(resetsAt + 1);
			await session.prompt("After the first model's cooldown");
			await session.waitForIdle();
			expect(requests).toEqual([SECOND, FIRST]);
			expect(`${session.model?.provider}/${session.model?.id}`).toBe(FIRST);
		} finally {
			await session.dispose();
		}
	});
});
