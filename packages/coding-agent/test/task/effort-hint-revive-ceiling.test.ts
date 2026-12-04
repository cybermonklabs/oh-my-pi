/**
 * An effort-hint subagent spawned under `task.maxEffort` keeps that ceiling on a later effort change,
 * before and after a revive from its stored session.
 */
import { expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const MOCK_API_SOURCE = "test/effort-hint-revive-ceiling";
const OVERLOADED = "overloaded_error: provider returned error 503";
const workspace = useMockWorkspace("@omp-effort-ceiling-revive-", MOCK_API_SOURCE, { headless: true });
const lowToHigh = { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } as const;

/**
 * Spawns `id` with the effort hint `hi` under `task.maxEffort=low` on `mock/mock-model` and keeps it alive.
 * After `fail()` the primary fails every request with a retryable error; `mock/mock-alt` always answers.
 */
async function spawnHinted(id: string, overrides: Record<string, unknown> = {}) {
	const cwd = workspace.join("home", "work");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let failing = false;
	const primary = Object.assign(
		createMockModel({
			id: "mock-model",
			reasoning: true,
			handler: () => (failing ? { throw: OVERLOADED } : { content: ["done"] }),
		}),
		{ thinking: lowToHigh },
	);
	const alt = Object.assign(
		createMockModel({ id: "mock-alt", reasoning: true, handler: { content: ["recovered"] } }),
		{ thinking: lowToHigh },
	);
	const mocks = [primary, alt];
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation(
		(provider, modelId) => mocks.find(m => m.provider === provider && m.id === modelId) ?? find(provider, modelId),
	);
	const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
	vi.spyOn(modelRegistry, "hasProvider").mockImplementation(
		provider => mocks.some(m => m.provider === provider) || hasProvider(provider),
	);
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...available(kind)]);
	vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
	const settings = quietWorkerSettings({
		"task.maxEffort": "low",
		"async.enabled": false,
		modelRoles: { default: "mock/mock-model" },
		...overrides,
	});
	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir: workspace.join("artifacts"),
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report done",
			index: 0,
			id,
			modelOverride: "mock/mock-model",
			effort: "hi",
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode, JSON.stringify(result)).toBe(0);
	} catch (error) {
		authStorage.close();
		throw error;
	}
	const ref = AgentRegistry.global().get(id);
	if (!ref?.session || !ref.sessionFile) throw new Error("Expected a kept-alive subagent with a stored session");
	const sessionFile = ref.sessionFile;
	return {
		alt,
		live: localSession(ref.session),
		sessionFile,
		fail: () => {
			failing = true;
		},
		/** Parks `id`, then revives it as a restarted process does: from its stored session, not the in-memory reviver. */
		async reviveFromStoredSession(): Promise<AgentSession> {
			await AgentLifecycleManager.global().park(id);
			const parked = AgentRegistry.global().get(id);
			if (parked?.status !== "parked") throw new Error(`Expected ${id} parked, got ${parked?.status}`);
			const owner = {
				sessionManager: {
					getCwd: () => cwd,
					getArtifactManager: () => undefined,
					getSessionId: () => "live-session",
				},
				effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
			} as unknown as AgentSession;
			const reviver = await createPersistedSubagentReviverFactory({
				session: owner,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
			})(parked);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			return localSession(await reviver(parked));
		},
		close: () => authStorage.close(),
	};
}

it("stores the effort hint clamped to task.maxEffort at the spawn", async () => {
	const run = await spawnHinted("Hinted");
	try {
		expect(run.live.configuredThinkingLevel()).toBe(Effort.Low);
		await AgentLifecycleManager.global().park("Hinted");
		const stored = await SessionManager.peekSessionInit(run.sessionFile);
		expect(stored?.init?.resolvedModel).toBe("mock/mock-model:low");
	} finally {
		run.close();
	}
}, 30_000);

it("holds a live effort change to task.maxEffort after a revive from the stored session", async () => {
	const run = await spawnHinted("Hinted");
	let revived: AgentSession | undefined;
	try {
		revived = await run.reviveFromStoredSession();
		expect(revived.configuredThinkingLevel()).toBe(Effort.Low);

		// What `agent://Hinted/effort` calls on the target session.
		const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });

		expect(applied.effort).toBe(Effort.Low);
		expect(revived.configuredThinkingLevel()).toBe(Effort.Low);
	} finally {
		await revived?.dispose();
		run.close();
	}
}, 30_000);

it("holds a live effort change to task.maxEffort before any revive", async () => {
	const run = await spawnHinted("Hinted");
	try {
		const applied = await run.live.applyAgentModelChange({ effort: ThinkingLevel.High });

		expect(applied.effort).toBe(Effort.Low);
		expect(run.live.configuredThinkingLevel()).toBe(Effort.Low);
	} finally {
		run.close();
	}
}, 30_000);

it.each(["before any revive", "after a revive from the stored session"])(
	"holds a retry fallback's explicit level to task.maxEffort (%s)",
	async when => {
		const run = await spawnHinted("Hinted", {
			"retry.enabled": true,
			"retry.baseDelayMs": 1,
			"retry.maxRetries": 1,
			"retry.fallbackChains": { default: ["mock/mock-alt:high"] },
		});
		let revived: AgentSession | undefined;
		try {
			if (when !== "before any revive") revived = await run.reviveFromStoredSession();
			const session = revived ?? run.live;
			run.fail();

			await session.prompt("Continue");
			await session.waitForIdle();

			expect(session.model?.id).toBe("mock-alt");
			expect(run.alt.calls.at(-1)?.options?.reasoning).toBe(Effort.Low);
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		} finally {
			await revived?.dispose();
			run.close();
		}
	},
	30_000,
);
