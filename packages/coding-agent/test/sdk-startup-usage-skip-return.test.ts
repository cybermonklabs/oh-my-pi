/**
 * Contract: when startup passes over models of an explicit model list (their usage spent, or no
 * working credential) and starts on a later one, each model passed over takes its cooldown, as
 * after every fallback: until its accounts' soonest reset, or the cooldown a model with no
 * credential takes. The session's own model is the list's first: the first turn after a passed-over
 * model's cooldown returns to the earliest such model whose cooldown has ended, and on to the
 * first once its cooldown ends too. Before that, turns stay where they are. A resume without the
 * list starts on the list's first model, never on the fallback.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const FIRST = "runtime-provider/runtime-model";
const SECOND = "runtime-provider/runtime-fallback-model";
const THIRD = "runtime-provider/runtime-third-model";

function runtimeModel(id: string, name: string) {
	return {
		id,
		name,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
}

const providerExtension: ExtensionFactory = pi => {
	pi.registerProvider("runtime-provider", {
		baseUrl: "https://runtime.example.com/v1",
		apiKey: "RUNTIME_KEY",
		api: "openai-completions",
		models: [
			runtimeModel("runtime-model", "Runtime Model"),
			runtimeModel("runtime-fallback-model", "Runtime Fallback Model"),
			runtimeModel("runtime-third-model", "Runtime Third Model"),
		],
	});
};

const HEALTHY: ModelUsageHealth = {
	state: "healthy",
	accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy" }],
};

function spent(state: "depleted" | "reserve", resetsAt: number): ModelUsageHealth {
	return {
		state,
		accounts: [{ credentialId: 1, credentialType: "oauth", state, resetsAt, remainingFraction: 0.01 }],
	};
}

function selected(session: AgentSession): string {
	return `${session.model?.provider}/${session.model?.id}`;
}

/** Records each model request of `session`, every one answered. */
function recordRequests(session: AgentSession): string[] {
	const requests: string[] = [];
	const mock = createMockModel({ handler: { content: ["ok"] } });
	session.agent.streamFn = (model, context, streamOptions) => {
		requests.push(`${model.provider}/${model.id}`);
		return mock.stream(model, context, streamOptions);
	};
	return requests;
}

async function turn(session: AgentSession, text: string): Promise<void> {
	await session.prompt(text);
	await session.waitForIdle();
}

describe("startup on an explicit model list whose first models cannot serve", () => {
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

	function sessionOptions(
		settings: Settings,
		overrides: Partial<CreateAgentSessionOptions> = {},
	): CreateAgentSessionOptions {
		return {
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
			hasUI: false,
			...overrides,
		};
	}

	/** Usage-aware settings, and usage reads that report each model spent until its reset in `resets`. */
	function usageSpentUntil(resets: Record<string, number>, state: "depleted" | "reserve" = "depleted"): void {
		vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, healthOptions) => {
			const resetsAt = healthOptions.modelId === undefined ? undefined : resets[healthOptions.modelId];
			return resetsAt !== undefined && Date.now() < resetsAt ? spent(state, resetsAt) : HEALTHY;
		});
	}

	function usageAwareSettings(policy: "confirm" | "auto"): Settings {
		return Settings.isolated({
			"compaction.enabled": false,
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": policy,
		});
	}

	test.each([
		{ state: "depleted", policy: "confirm" },
		{ state: "reserve", policy: "auto" },
	] as const)("cools a $state first entry until its reset and returns to it after that", async ({ state, policy }) => {
		const resetsAt = Date.now() + 60_000;
		usageSpentUntil({ "runtime-model": resetsAt }, state);

		const { session, modelFallbackMessage } = await createAgentSession(
			sessionOptions(usageAwareSettings(policy), { modelPattern: `${FIRST},${SECOND}` }),
		);
		try {
			expect(selected(session)).toBe(SECOND);
			expect(modelFallbackMessage).toContain(`${FIRST} -> ${SECOND}`);
			expect(modelRegistry.selectorSuppressedUntil(FIRST)).toBe(resetsAt);

			const requests = recordRequests(session);
			await turn(session, "Inside the first model's cooldown");
			expect(requests).toEqual([SECOND]);

			vi.spyOn(Date, "now").mockReturnValue(resetsAt + 1);
			await turn(session, "After the first model's cooldown");
			expect(requests).toEqual([SECOND, FIRST]);
			expect(selected(session)).toBe(FIRST);
		} finally {
			await session.dispose();
		}
	});

	test("round 3, finding 4 (an explicit list remembers only its first skipped model): returns to the passed-over model whose cooldown ends first, then on to the list's first", async () => {
		const now = Date.now();
		const firstResetsAt = now + 120_000;
		const secondResetsAt = now + 60_000;
		usageSpentUntil({ "runtime-model": firstResetsAt, "runtime-fallback-model": secondResetsAt });

		const { session } = await createAgentSession(
			sessionOptions(usageAwareSettings("confirm"), { modelPattern: `${FIRST},${SECOND},${THIRD}` }),
		);
		try {
			expect(selected(session)).toBe(THIRD);
			expect(modelRegistry.selectorSuppressedUntil(FIRST)).toBe(firstResetsAt);
			expect(modelRegistry.selectorSuppressedUntil(SECOND)).toBe(secondResetsAt);

			const requests = recordRequests(session);
			await turn(session, "Inside both cooldowns");
			expect(requests).toEqual([THIRD]);

			// The second model's usage reset first: the next turn goes there, the first still cooling.
			vi.spyOn(Date, "now").mockReturnValue(secondResetsAt + 1);
			await turn(session, "After the second model's cooldown");
			expect(requests).toEqual([THIRD, SECOND]);
			expect(selected(session)).toBe(SECOND);

			vi.spyOn(Date, "now").mockReturnValue(firstResetsAt + 1);
			await turn(session, "After the first model's cooldown");
			expect(requests).toEqual([THIRD, SECOND, FIRST]);
			expect(selected(session)).toBe(FIRST);
		} finally {
			await session.dispose();
		}
	});

	test("round 3, finding 4 (the transcript saves the fallback as the default): a resume without the list starts on the list's first model, not on the fallback", async () => {
		const now = Date.now();
		usageSpentUntil({ "runtime-model": now + 120_000, "runtime-fallback-model": now + 60_000 });

		const { session } = await createAgentSession(
			sessionOptions(usageAwareSettings("confirm"), { modelPattern: `${FIRST},${SECOND},${THIRD}` }),
		);
		// The transcript's model changes, as a later process reads them from the session file.
		const transcript = SessionManager.inMemory();
		try {
			expect(selected(session)).toBe(THIRD);
			for (const entry of session.sessionManager.getEntries()) {
				if (entry.type === "model_change") {
					transcript.appendModelChange(entry.model, entry.role, entry.resolvedModelIsFallback);
				}
			}
		} finally {
			await session.dispose();
		}

		const { session: resumed } = await createAgentSession(
			sessionOptions(Settings.isolated({ "compaction.enabled": false }), { sessionManager: transcript }),
		);
		try {
			expect(selected(resumed)).toBe(FIRST);
		} finally {
			await resumed.dispose();
		}
	});

	test("round 3, finding 3 (a model skipped at startup for a missing credential is never returned to): cools a named model passed over for a missing credential and returns to it once its key is back and its cooldown has ended", async () => {
		const keyed = new Set(["runtime-fallback-model"]);
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async requested =>
			requested.provider === "runtime-provider" && keyed.has(requested.id) ? "test-key" : undefined,
		);

		// A subagent held to its named models (`task.namedModelFallback` off).
		const { session } = await createAgentSession(
			sessionOptions(Settings.isolated({ "compaction.enabled": false }), {
				modelPattern: [FIRST, SECOND],
				modelPatternFallbackRole: "subagent:held",
				modelPatternDefaultFallbackChain: [],
				exclusiveRetryFallbackRole: "subagent:held",
			}),
		);
		try {
			expect(selected(session)).toBe(SECOND);
			const cooldownEnd = modelRegistry.selectorSuppressedUntil(FIRST);
			expect(cooldownEnd).toBeGreaterThan(Date.now());

			const requests = recordRequests(session);
			// Its key is back, but its cooldown has not ended: the turn stays on the fallback.
			keyed.add("runtime-model");
			await turn(session, "Inside the first model's cooldown");
			expect(requests).toEqual([SECOND]);

			vi.spyOn(Date, "now").mockReturnValue((cooldownEnd ?? 0) + 1);
			await turn(session, "After the first model's cooldown");
			expect(requests).toEqual([SECOND, FIRST]);
			expect(selected(session)).toBe(FIRST);
		} finally {
			await session.dispose();
		}
	});
});
