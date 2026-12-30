/**
 * An unstructured subagent run whose rate-limited (429) turn the session's retry removed ends idle on
 * a tool call, with "Retry cancelled" as the retry's end, whoever cancelled the retry. After an
 * explicit stop (a focused Stop, `abortRetry()`) or the parent's abort the run ends as it did before
 * the final-message reminder existed: no reminder, no further provider request. After an abort with
 * no interrupt reason (a budget stop's, compaction's) the run is asked for its final message and
 * answers. The session reports the explicit stop (`explicitlyStopped`) until its next run starts.
 * A run whose retry gave up on empty replies is not asked either.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockModelOptions, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";

const MOCK_API_SOURCE = "executor-empty-final-retry-stop-test";
const SESSION_ID = "empty-final-retry-stop-session";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const TASK = "Call the tool and tell me the result.";
const ANSWER = "The tool returned its result.";
/** The backoff the 429 asks for: long enough that every stop lands inside it. */
const BACKOFF_MS = 20_000;

let savedEnv: Record<string, string | undefined> = {};
let root: TempDir;
const cleanups: Array<() => unknown> = [];

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = TempDir.createSync("@pi-empty-final-retry-stop-");
	const home = root.join("home");
	await fs.mkdir(path.join(home, "work"), { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	registerMockApi(MOCK_API_SOURCE);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	root.removeSync();
});

type MockResponses = MockModelOptions["responses"];

/** A real session over a scripted provider; `responses` answer its requests in order. */
async function openSession(responses: MockResponses) {
	const authStorage = await AuthStorage.create(root.join("auth.db"), { usageProviderResolver: () => undefined });
	cleanups.push(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"));
	await authStorage.credentials.set("anthropic", [{ type: "api_key", key: "sk-test-anthropic" }]);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled anthropic model missing");
	const mock = createMockModel({ id: model.id, provider: model.provider, responses });
	const agent = new Agent({
		getApiKey: async () => "test-key",
		sessionId: SESSION_ID,
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: (_requestModel, context, options) => streamSimple(mock.model, context, options),
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": true,
		"retry.baseDelayMs": BACKOFF_MS,
		"retry.maxDelayMs": 2 * BACKOFF_MS,
		"retry.maxRetries": 1,
		"retry.modelFallback": false,
	});
	settings.setModelRole("default", `${model.provider}/${model.id}`);
	const sessionManager = SessionManager.create(root.join("home", "work"), root.join("sessions"));
	const session = new AgentSession({ agent, sessionManager, settings, modelRegistry, providerSessionId: SESSION_ID });
	cleanups.push(() => session.dispose());
	vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
		session,
		extensionsResult: {} as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	} as CreateAgentSessionResult);
	return { session, agent, settings, modelRegistry, mock };
}

/**
 * A session whose second request returns 429 after the first one's tool call, and whose retry would
 * answer. `removed` resolves as the retry removes the 429 turn, before its backoff ends.
 */
async function openRetrySession() {
	const opened = await openSession([
		{ content: [{ type: "toolCall", name: "read_test", arguments: {} }] },
		{ throw: `429 rate_limit_error: Too Many Requests. retry-after-ms=${BACKOFF_MS}` },
		{ content: [ANSWER] },
	]);
	const { session, agent } = opened;
	const removed = Promise.withResolvers<void>();
	const replaceMessages = agent.replaceMessages.bind(agent);
	vi.spyOn(agent, "replaceMessages").mockImplementation(messages => {
		replaceMessages(messages);
		if (session.isRetrying && session.getLastAssistantMessage()?.stopReason === "toolUse") removed.resolve();
	});
	return { ...opened, removed: removed.promise };
}

/**
 * Drives `session` as a subagent run without a `yield` tool. `prompts` lists what the run was sent: the
 * text of each prompt the executor gave it, "reminder" for a reminder (a synthetic prompt).
 */
function drive(
	{ session, settings, modelRegistry }: { session: AgentSession; settings: Settings; modelRegistry: ModelRegistry },
	id: string,
	signal?: AbortSignal,
) {
	const prompt = vi.spyOn(session, "prompt");
	const retryEnds: Array<string | undefined> = [];
	const unsubscribe = session.subscribe(event => {
		if (event.type === "auto_retry_end") retryEnds.push(event.finalError);
	});
	const completed = runSubprocess({
		id,
		cwd: root.join("home", "work"),
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		task: TASK,
		index: 0,
		settings,
		modelRegistry,
		enableLsp: false,
		structured: false,
		signal,
	}).finally(unsubscribe);
	const prompts = () => prompt.mock.calls.map(([text, options]) => (options?.synthetic ? "reminder" : text));
	return { completed, prompts, retryEnds };
}

/** Drives an {@link openRetrySession} session, and returns once the retry removed the 429 turn. */
async function start(id: string, signal?: AbortSignal) {
	const opened = await openRetrySession();
	const { session, mock, removed } = opened;
	const { completed, prompts, retryEnds } = drive(opened, id, signal);
	await Promise.race([
		removed,
		completed.then(result => {
			throw new Error(`The drive ended before the retry removed the 429 turn: ${JSON.stringify(result)}`);
		}),
	]);
	// The order the rows rely on: the 429 turn is gone and the backoff is running.
	expect({ last: session.getLastAssistantMessage()?.stopReason, retrying: session.isRetrying }).toEqual({
		last: "toolUse",
		retrying: true,
	});
	const observe = async () => {
		const result = await completed;
		return {
			retryEnds,
			prompts: prompts(),
			providerRequests: mock.calls.length,
			exitCode: result.exitCode,
			output: result.output,
		};
	};
	return { session, observe };
}

describe("a subagent run without a yield tool whose 429 turn the retry removed", () => {
	it.each(["focused Stop", "abortRetry"] as const)(
		"ends the run on an explicit stop during the backoff, with no reminder and no further request (%s)",
		async stop => {
			const run = await start(`empty-final-retry-stop-${stop === "abortRetry" ? "cancel" : "stop"}`);
			if (stop === "focused Stop") await run.session.abort({ reason: USER_INTERRUPT_LABEL });
			else run.session.abortRetry();

			// As before the final-message reminder: the assignment's two requests (its tool call and the
			// 429), then the run ends unanswered.
			expect(await run.observe()).toMatchObject({
				retryEnds: ["Retry cancelled"],
				prompts: [TASK],
				providerRequests: 2,
				exitCode: 1,
			});
		},
		30_000,
	);

	it("ends the run when the parent stops it during the backoff, with no reminder and no further request", async () => {
		const parent = new AbortController();
		const run = await start("empty-final-retry-stop-parent", parent.signal);
		parent.abort();

		expect(await run.observe()).toMatchObject({ prompts: [TASK], providerRequests: 2, exitCode: 1 });
	}, 30_000);

	it.each([
		["an abort with no reason (a budget stop's)", {}],
		["compaction's abort", { goalReason: "internal", preserveCompaction: true }],
	] as const)(
		"asks a run whose retry %s cancelled during the backoff for its final message, and returns the answer",
		async (_name, abortOptions) => {
			const run = await start("empty-final-retry-internal-abort");
			// Neither is an explicit stop: the session's own machinery cancelled the retry. (Compaction
			// cancels a pending retry only through this abort; a continuation it merely skips leaves the
			// retry open, with no "Retry cancelled" end.)
			await run.session.abort(abortOptions);

			expect(await run.observe()).toEqual({
				retryEnds: ["Retry cancelled"],
				prompts: [TASK, "reminder"],
				providerRequests: 3,
				exitCode: 0,
				output: ANSWER,
			});
			expect(run.session.explicitlyStopped).toBe(false);
		},
		30_000,
	);
});

describe("a subagent run without a yield tool whose session's retry gave up on empty replies", () => {
	it("ends with no reminder and no further request", async () => {
		// The tool call, then empty replies: the session retries an empty stop three times, then drops
		// the last one and ends the retry unsuccessfully. A reminder would start that cycle again.
		const opened = await openSession([
			{ content: [{ type: "toolCall", name: "read_test", arguments: {} }] },
			...Array.from({ length: 12 }, () => ({ content: [] })),
		]);
		const { completed, prompts } = drive(opened, "empty-final-empty-stop-cap");
		const result = await completed;

		// As before the final-message reminder: the tool call, the empty reply and its three retries.
		expect({ prompts: prompts(), providerRequests: opened.mock.calls.length, exitCode: result.exitCode }).toEqual({
			prompts: [TASK],
			providerRequests: 5,
			exitCode: 1,
		});
	}, 30_000);
});

describe("AgentSession.explicitlyStopped", () => {
	it("holds an explicit stop during a retry's backoff until the session's next run starts", async () => {
		const { session, removed } = await openRetrySession();
		const first = session.prompt(TASK).catch(() => undefined);
		await removed;
		const beforeStop = session.explicitlyStopped;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await first;
		const afterStop = session.explicitlyStopped;
		await session.prompt("Go on.");

		expect({
			beforeStop,
			afterStop,
			afterNextRun: session.explicitlyStopped,
			answer: session
				.getLastAssistantMessage()
				?.content.flatMap(block => (block.type === "text" ? [block.text] : [])),
		}).toEqual({ beforeStop: false, afterStop: true, afterNextRun: false, answer: [ANSWER] });
	}, 30_000);

	it("is not set by an abortRetry with no retry pending, nor by an abort with no reason", async () => {
		const { session } = await openSession([{ content: [ANSWER] }]);
		await session.prompt("Answer.");
		session.abortRetry();
		const afterIdleCancel = session.explicitlyStopped;
		await session.abort();
		const afterPlainAbort = session.explicitlyStopped;
		await session.abort({ reason: USER_INTERRUPT_LABEL });

		expect({ afterIdleCancel, afterPlainAbort, afterInterrupt: session.explicitlyStopped }).toEqual({
			afterIdleCancel: false,
			afterPlainAbort: false,
			afterInterrupt: true,
		});
	}, 30_000);
});
