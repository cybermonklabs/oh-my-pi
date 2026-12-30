import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type ChoiceQuestion,
	clearCustomApis,
	type Model,
	type ModelSpec,
	registerCustomApi,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { generateSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const API = "pause-hold-test";
const PROVIDER = "llama.cpp";
const MODEL_SPEC = {
	id: "pause-hold-model",
	name: "Pause Hold Model",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 1024,
};
const MODEL = buildModel({
	...MODEL_SPEC,
	api: API,
	provider: PROVIDER,
	baseUrl: "http://127.0.0.1:8080/v1",
} as ModelSpec<Api>) as Model<Api>;
const MODEL_REF = `${PROVIDER}/${MODEL_SPEC.id}`;

let dispatches = 0;

/** Every provider request that reaches the custom API counts as one dispatch and answers with `text`. */
function countDispatches(text: string): void {
	registerCustomApi(API, () => {
		dispatches++;
		const message: AssistantMessage = createAssistantMessage(text);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
		return stream;
	});
}

/** Resolves when a held request parks on the gate, the one point where a request waits for resume. */
function observeGateWait(): { parked: Promise<void>; restore(): void } {
	const parked = Promise.withResolvers<void>();
	const originalWait = agentPauseGate.waitUntilResumed;
	agentPauseGate.waitUntilResumed = (signal?: AbortSignal) => {
		parked.resolve();
		return originalWait.call(agentPauseGate, signal);
	};
	return {
		parked: parked.promise,
		restore() {
			agentPauseGate.waitUntilResumed = originalWait;
		},
	};
}

/**
 * Engages /pause, starts `start`, and reports how many requests went out while paused and how many after resume.
 * Without the hold the request goes out and the run settles without parking, so the race never hangs.
 */
async function sentAcrossPause(start: () => Promise<unknown>): Promise<{ paused: number; resumed: number }> {
	const before = dispatches;
	const wait = observeGateWait();
	try {
		agentPauseGate.pause();
		const run = start().then(
			() => undefined,
			() => undefined,
		);
		await Promise.race([wait.parked, run]);
		const paused = dispatches - before;
		agentPauseGate.resume();
		await run;
		return { paused, resumed: dispatches - before };
	} finally {
		wait.restore();
	}
}

describe("/pause holds paid requests sent outside the agent loop", () => {
	const sessions: AgentSession[] = [];
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		dispatches = 0;
		// The gate is process-global: never leave it engaged for later tests.
		agentPauseGate.resume();
		vi.restoreAllMocks();
		clearCustomApis();
		for (const session of sessions.splice(0)) await session.dispose();
		for (const storage of authStorages.splice(0)) storage.close();
		for (const dir of tempDirs.splice(0)) dir.removeSync();
	});

	async function createSession(): Promise<AgentSession> {
		const tempDir = TempDir.createSync("@omp-pause-holds-side-requests-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		authStorage.keys.setRuntime(PROVIDER, "test-key");
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const usage = { ...createAssistantMessage("").usage, input: 1_000, output: 100, totalTokens: 1_100 };
		sessionManager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
		sessionManager.appendMessage({ ...createAssistantMessage("first answer"), usage });
		sessionManager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });
		sessionManager.appendMessage({ ...createAssistantMessage("second answer"), usage });
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
			model: MODEL,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		sessions.push(session);
		return session;
	}

	it("holds a session title request until resume", async () => {
		countDispatches("<title>Fix the login redirect</title>");
		const registry = {
			getAvailable: () => [MODEL],
			getApiKey: async () => "test-key",
			getApiKeyForProvider: async () => "test-key",
			authStorage: { rotateSessionCredential: async () => false },
			resolver: () => async () => "test-key",
		} as never;
		const counts = await sentAcrossPause(() =>
			generateSessionTitle(
				"Fix the login redirect loop in the auth middleware",
				registry,
				Settings.isolated({ modelRoles: { tiny: MODEL_REF } }),
			),
		);
		expect(counts.paused).toBe(0);
		expect(counts.resumed).toBeGreaterThan(0);
	});

	it("holds a /btw side turn until resume", async () => {
		countDispatches("A side answer.");
		const session = await createSession();
		const counts = await sentAcrossPause(() => session.runEphemeralTurn({ promptText: "What file is this in?" }));
		expect(counts.paused).toBe(0);
		expect(counts.resumed).toBe(1);
	});

	it("holds a compaction summary until resume", async () => {
		countDispatches("## Goal\nSummary of the session so far.");
		const session = await createSession();
		const counts = await sentAcrossPause(() => session.compact());
		expect(counts.paused).toBe(0);
		expect(counts.resumed).toBeGreaterThan(0);
	});

	it("holds a judge question until resume", async () => {
		countDispatches("level: low");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(PROVIDER, "test-key");
		const registry = new ModelRegistry(authStorage, "/nonexistent/pause-holds-judge-models.yml");
		vi.spyOn(registry, "getAvailable").mockReturnValue([MODEL]);
		const judge = new ChainJudge({
			settings: Settings.isolated({ modelRoles: { judge: MODEL_REF } }),
			registry,
			purpose: "pause-hold-test",
		});
		const tier: ChoiceQuestion<"low" | "high"> = {
			type: "choice",
			instructions: "Choose the reasoning tier.",
			criteria: { low: "simple", high: "complex" },
		};
		const counts = await sentAcrossPause(() =>
			judge.judge({ state: "rename one variable", questions: { level: tier } }),
		);
		expect(counts.paused).toBe(0);
		expect(counts.resumed).toBeGreaterThan(0);
	});

	it("drops a held side turn whose caller aborts, without sending it", async () => {
		countDispatches("Never sent.");
		const session = await createSession();
		const controller = new AbortController();
		const wait = observeGateWait();
		try {
			agentPauseGate.pause();
			const outcome = session.runEphemeralTurn({ promptText: "Cancel me", signal: controller.signal }).then(
				() => "resolved",
				() => "rejected",
			);
			await Promise.race([wait.parked, outcome]);
			controller.abort(new Error("caller gave up"));
			expect(await outcome).toBe("rejected");
			agentPauseGate.resume();
			expect(dispatches).toBe(0);
		} finally {
			wait.restore();
		}
	});
});
