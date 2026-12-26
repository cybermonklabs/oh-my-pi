import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { DispatchHold, Message } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const BOUND_MS = 10_000;
const MOCK_API_SOURCE = "test/retry-receipt-identity";
const SECRET = "fixture-reference-7f1d82";
const PUBLIC_REFERENCE = "public-reference-35da90";
const SERVER_ERROR = "503 service unavailable: overloaded_error";
const OLDER_PROMPT = "Run A, which answers on its first request.";
const NEWER_PROMPT = "Run B, which needs one retry.";
const ANSWER = "Run B's recovered answer.";

type RetryEnd = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

beforeEach(async () => {
	tempDir = TempDir.createSync("pi-retry-receipt-identity-");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
});

afterEach(() => {
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	authStorage.close();
	tempDir.removeSync();
});

function lastUserText(messages: readonly Message[]): string | undefined {
	const message = messages.findLast(message => message.role === "user");
	if (!message) return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	return content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

async function runEchoSubagent(reference: string) {
	const cwd = tempDir.path();
	await fs.mkdir(path.join(cwd, ".omp"));
	await fs.writeFile(path.join(cwd, ".omp", "secrets.yml"), `- type: plain\n  content: ${SECRET}\n`);
	const mock = createMockModel({
		id: "receipt-echo",
		provider: "openai",
		handler: context => {
			const providerReference = lastUserText(context.messages)?.match(/Reference \[([^\]]+)\]/)?.[1];
			return { content: [`Confirmed reference: ${providerReference}.`] };
		},
	});
	const modelId = "openai/receipt-echo";
	authStorage.keys.setRuntime("openai", "test-key");
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock]);
	registerMockApi(MOCK_API_SOURCE);
	const result = await withTimeout(
		runSubprocess({
			cwd,
			artifactsDir: cwd,
			agent: { name: "task", description: "test", systemPrompt: "Test", tools: ["read"], source: "bundled" },
			task: `Reference [${reference}]. Confirm the reference.`,
			index: 0,
			id: "ReceiptEcho",
			modelOverride: modelId,
			structured: false,
			keepAlive: false,
			authStorage,
			modelRegistry,
			signal: AbortSignal.timeout(BOUND_MS),
			settings: Settings.isolated({
				"async.enabled": false,
				"compaction.enabled": false,
				"todo.enabled": false,
				"advisor.enabled": false,
				"secrets.enabled": true,
				modelRoles: { default: modelId },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		}),
		BOUND_MS,
		"The echo subagent did not settle",
	);
	expect(mock.calls).toHaveLength(1);
	const providerReference = lastUserText(mock.calls[0]!.context.messages)?.match(/Reference \[([^\]]+)\]/)?.[1];
	return { providerReference, exitCode: result.exitCode, output: result.output, stderr: result.stderr };
}

it("H2 control: the executor returns a plain echo from the subagent", async () => {
	expect(await runEchoSubagent(PUBLIC_REFERENCE)).toEqual({
		providerReference: PUBLIC_REFERENCE,
		exitCode: 0,
		output: `Confirmed reference: ${PUBLIC_REFERENCE}.`,
		stderr: "",
	});
});

it("H2: the executor returns the subagent's answer after display deobfuscation", async () => {
	const { providerReference, ...result } = await runEchoSubagent(SECRET);
	expect(providerReference).toMatch(/^\$\$.+\$\$$/);
	expect(providerReference).not.toContain(SECRET);
	expect(result).toEqual({ exitCode: 0, output: `Confirmed reference: ${SECRET}.`, stderr: "" });
});

function heldEnd() {
	return {
		entered: Promise.withResolvers<void>(),
		release: Promise.withResolvers<void>(),
		published: Promise.withResolvers<void>(),
	};
}

async function runRetry(overlap: boolean) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled Anthropic model");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({
		responses: [{ content: ["Run A's answer."] }, { throw: SERVER_ERROR }, { content: [ANSWER] }],
		handler: { content: ["Unexpected extra request."] },
	});
	const agent = new Agent({
		getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: (requestModel, context, options) => {
			(options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
			return mock.stream(requestModel, context, options);
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions")),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 25,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
			"features.unexpectedStopDetection": "none",
		}),
		modelRegistry,
	});
	const older = heldEnd();
	const newer = heldEnd();
	const ends = [older, newer];
	let endCount = 0;
	const onAgentEnd = GoalRuntime.prototype.onAgentEnd;
	vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async function (
		this: GoalRuntime,
		...args: Parameters<GoalRuntime["onAgentEnd"]>
	) {
		const end = ends[endCount++];
		if (end) {
			end.entered.resolve();
			await end.release.promise;
		}
		return onAgentEnd.apply(this, args);
	});
	const retryStarts: number[] = [];
	const retryEnds: Array<Pick<RetryEnd, "success" | "attempt" | "finalError">> = [];
	let publishedEnds = 0;
	let newerRunError: string | undefined;
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_end") {
			const end = ends[publishedEnds++];
			if (end === newer) {
				const message = event.messages.findLast(message => message.role === "assistant");
				newerRunError = message?.errorMessage;
			}
			end?.published.resolve();
		}
		if (event.type === "auto_retry_start") retryStarts.push(event.attempt);
		if (event.type === "auto_retry_end") {
			retryEnds.push({ success: event.success, attempt: event.attempt, finalError: event.finalError });
		}
	});
	const releaseRetryTimer = Promise.withResolvers<void>();
	let continuationWaits = 0;
	const wait = scheduler.wait.bind(scheduler);
	vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
		if (delay === 1 && retryStarts.length > 0) {
			continuationWaits++;
			await releaseRetryTimer.promise;
		}
		await wait(delay, options);
	});

	try {
		await withTimeout(agent.prompt(OLDER_PROMPT), BOUND_MS, "Run A did not finish streaming");
		await withTimeout(older.entered.promise, BOUND_MS, "Run A did not reach end maintenance");
		if (!overlap) {
			older.release.resolve();
			await withTimeout(older.published.promise, BOUND_MS, "Run A did not publish its end");
		}
		await withTimeout(agent.prompt(NEWER_PROMPT), BOUND_MS, "Run B did not finish streaming");
		await withTimeout(newer.entered.promise, BOUND_MS, "Run B's 503 did not reach end maintenance");
		expect(mock.calls.map(call => lastUserText(call.context.messages))).toEqual([OLDER_PROMPT, NEWER_PROMPT]);
		// Finish both run ends before a scheduled retry can replace B's failure with a fresh reply.
		older.release.resolve();
		await withTimeout(older.published.promise, BOUND_MS, "Run A did not publish its end");
		newer.release.resolve();
		await withTimeout(newer.published.promise, BOUND_MS, "Run B did not publish its end");
		releaseRetryTimer.resolve();
		await withTimeout(session.waitForIdle(), BOUND_MS, "Run B's retry did not settle");
		return {
			newerRequests: mock.calls.filter(call => lastUserText(call.context.messages) === NEWER_PROMPT).length,
			continuationWaits,
			retryStarts,
			retryEnds,
			budgetExhausted: newerRunError?.includes("Retry budget exhausted") ?? false,
			answer: session.getLastAssistantMessage()?.content,
		};
	} finally {
		older.release.resolve();
		newer.release.resolve();
		releaseRetryTimer.resolve();
		unsubscribe();
		await withTimeout(session.dispose(), BOUND_MS, "The retry session did not dispose");
	}
}

const recoveredWithOneRetry = {
	newerRequests: 2,
	continuationWaits: 1,
	retryStarts: [1],
	retryEnds: [{ success: true, attempt: 1, finalError: undefined }],
	budgetExhausted: false,
	answer: [{ type: "text" as const, text: ANSWER }],
};

it("H4 control: one 503 gets one retry when run ends finish in order", async () => {
	expect(await runRetry(false)).toEqual(recoveredWithOneRetry);
});

it("H4: an older overlapping run end leaves the newer 503 a retry", async () => {
	expect(await runRetry(true)).toEqual(recoveredWithOneRetry);
});
