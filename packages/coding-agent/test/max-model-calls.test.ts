import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, TERMINAL_TOOL_RESULT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { parseToolCallArguments } from "@oh-my-pi/pi-ai/utils/tool-call-arguments";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { runCli } from "@oh-my-pi/pi-coding-agent/cli";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { PRINT_MODE_MODEL_CALL_CAP_EXIT_CODE, runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { encodeRpcFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import {
	AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { guardStreamFn, MODEL_CALL_CAP_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgSessionMaxCost, cfgSessionMaxModelCalls } from "@oh-my-pi/pi-coding-agent/session/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const claude = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const gemini = getBundledModel("google", "gemini-1.5-flash")!;
const callTool = (id: string, name = "record", args: Record<string, unknown> = { value: "data" }): MockResponse => ({
	content: [{ type: "toolCall", name, id, arguments: args }],
	stopReason: "toolUse",
});
const answer: MockResponse = { content: ["Task complete."] };
const transient: MockResponse = { throw: "503 service unavailable: overloaded_error" };
const pause: MockResponse = { content: ["Checking the result."], stopDetails: { type: "pause_turn" } };

function createSession(
	responses: MockHandler[],
	settings: Settings,
	options: {
		model?: Model;
		judge?: Model;
		persistent?: boolean;
		waitForTool?: () => Promise<void>;
		jobs?: AsyncJobManager;
		extensionRunner?: (manager: SessionManager, registry: ModelRegistry) => ExtensionRunner;
	} = {},
) {
	const temp = TempDir.createSync("@omp-model-call-limit-");
	const auth = createInMemoryAuthStorage();
	const model = options.model ?? claude;
	auth.keys.setRuntime(model.provider, "test-key");
	const registry = new ModelRegistry(auth, path.join(temp.path(), "models.yml"));
	if (options.judge) {
		auth.keys.setRuntime(options.judge.provider, "test-key");
		settings.setModelRole("judge", `${options.judge.provider}/${options.judge.id}`);
		vi.spyOn(registry, "getAvailable").mockReturnValue([options.judge, model]);
	}
	const provider = createMockModel({ id: model.id, provider: model.provider, responses, handler: answer });
	const toolExecutions: string[] = [];
	const parameters = type({ value: "string" });
	const tool: AgentTool<typeof parameters> = {
		name: "record",
		label: "Record",
		description: "Record a value",
		parameters,
		async execute(id) {
			toolExecutions.push(id);
			await options.waitForTool?.();
			return { content: [{ type: "text", text: "Recorded." }] };
		},
	};
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [tool] },
		getApiKey: () => "test-key",
		convertToLlm,
		streamFn: guardStreamFn(provider.stream, () => session.costGate),
	});
	const sessionManager = options.persistent
		? SessionManager.create(temp.path(), path.join(temp.path(), "sessions"))
		: SessionManager.inMemory(temp.path());
	const session: AgentSession = new AgentSession({
		agent,
		settings,
		modelRegistry: registry,
		sessionManager,
		agentId: options.jobs ? "Main" : undefined,
		ownedAsyncJobManager: options.jobs,
		extensionRunner: options.extensionRunner?.(sessionManager, registry),
	});
	const events: AgentSessionEvent[] = [];
	const frames: RpcPromptResultFrame[] = [];
	const rpc = new RpcPromptResults(session, frame => frames.push(JSON.parse(encodeRpcFrame(frame))), undefined, {
		requestCapRefusal: () => session.requestCapRefusal,
	});
	session.subscribe(event => {
		events.push(event);
		rpc.observe(event);
	});
	return {
		session,
		provider,
		events,
		toolExecutions,
		frames,
		rpc,
		async prompt(id = "request") {
			const begin = frames.length;
			const ticket = rpc.begin(id);
			await session.prompt("Complete the task and report the result.");
			rpc.settle(ticket);
			await session.waitForIdle();
			const flush = Promise.withResolvers<void>();
			setImmediate(flush.resolve);
			await flush.promise;
			expect(frames.slice(begin).map(frame => frame.id)).toEqual([id]);
			return frames[begin];
		},
		async [Symbol.asyncDispose]() {
			try {
				await session.dispose();
			} finally {
				auth.close();
				temp.removeSync();
			}
		},
	};
}

function makeSettings(cap?: number, overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"session.maxModelCalls": cap,
		"compaction.enabled": false,
		"retry.enabled": true,
		"retry.baseDelayMs": 1,
		"retry.maxRetries": 1,
		"todo.enabled": false,
		"todo.reminders": false,
		...overrides,
	});
}

function expectRefusal(frame: RpcPromptResultFrame, events: AgentSessionEvent[], cap: number): void {
	expect(frame).toMatchObject({
		type: "prompt_result",
		agentInvoked: true,
		status: "error",
		error: { code: "model_call_cap", retryable: false, message: expect.stringContaining(`${cap} of its ${cap}`) },
	});
	const notices = events.filter(event => event.type === "notice" && event.source === MODEL_CALL_CAP_NOTICE_SOURCE);
	expect(notices).toEqual([expect.objectContaining({ level: "error", message: frame.error?.message })]);
}

const paths: { name: string; response: MockResponse; model?: Model; continued?: boolean; toolError?: string }[] = [
	{ name: "session retry after a transient provider failure", response: transient, continued: true },
	{
		name: "unexpected-stop continuation",
		response: { content: [{ type: "thinking", thinking: "Still working." }], stopReason: "stop" },
		continued: true,
	},
	{ name: "tool call cut short by the output limit", response: { ...callTool("truncated"), stopReason: "length" } },
	{ name: "refused unknown tool call", response: callTool("unknown", "not_a_tool") },
	{
		name: "tool arguments that fail schema validation",
		response: callTool("missing-value", "record", {}),
		toolError: "Validation failed for tool",
	},
	{
		name: "tool arguments that are not JSON",
		response: callTool("bad-json", "record", parseToolCallArguments('{"value":"ok" nope}')),
		toolError: "Tool call arguments are not valid JSON",
	},
	{
		name: "malformed function-call continuation",
		response: {
			content: ["```call:default_api:record{value: unfinished}```"],
			stopReason: "error",
			errorMessage: "Generation failed with finish reason: MALFORMED_FUNCTION_CALL",
		},
		model: gemini,
		continued: true,
	},
	{ name: "pause_turn resample", response: pause },
];

for (const scenario of paths) {
	for (const cap of [1, 2]) {
		it(`stops ${scenario.name} at ${cap} model call${cap === 1 ? "" : "s"}`, async () => {
			const prefix = cap === 2 ? [callTool("allowed")] : [];
			await using harness = createSession([...prefix, scenario.response, answer], makeSettings(cap), {
				model: scenario.model,
			});
			const frame = await harness.prompt();
			expect(harness.provider.calls).toHaveLength(cap);
			expectRefusal(frame, harness.events, cap);
			expect(harness.events.filter(event => event.type === "agent_start")).toHaveLength(scenario.continued ? 2 : 1);
			expect(harness.toolExecutions).toEqual(cap === 2 ? ["allowed"] : []);
			if (scenario.toolError !== undefined) {
				const { toolError } = scenario;
				expect(
					harness.events.some(
						event =>
							event.type === "message_end" &&
							event.message.role === "toolResult" &&
							event.message.isError &&
							event.message.content.some(block => block.type === "text" && block.text.includes(toolError)),
					),
				).toBe(true);
			}
		});
	}
}

it("(a) keeps the spent call when preflight drops a new submission before it claims the agent", async () => {
	const settings = makeSettings(1, { "retry.enabled": false });
	await using harness = createSession([transient, answer], settings);
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");

	session.costGate.record(2);
	cfgSessionMaxCost.override(settings, 1);
	await expect(
		session.prompt("This submission should not reach the agent", { throwOnDrop: true }),
	).rejects.toBeInstanceOf(PromptDroppedError);
	expect(harness.events.filter(event => event.type === "agent_start")).toHaveLength(1);
	cfgSessionMaxCost.override(settings, undefined);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(b) ends a refused automatic retry as failed without starting another recovery", async () => {
	await using harness = createSession([transient, answer], makeSettings(1));
	const frame = await harness.prompt();
	expect(harness.provider.calls).toHaveLength(1);
	expectRefusal(frame, harness.events, 1);
	expect(harness.events.filter(event => event.type === "auto_retry_start")).toHaveLength(1);
	expect(harness.events.filter(event => event.type === "auto_retry_end")).toEqual([
		expect.objectContaining({ attempt: 1, success: false, finalError: frame.error?.message }),
	]);
	expect(harness.events.filter(event => event.type === "agent_start")).toHaveLength(2);
});

async function expectQueuedFollowUpRefusal(
	settings: Settings,
	code: "model_call_cap" | "cost_cap",
	attribution: "user" | "agent" = "user",
): Promise<void> {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await using harness = createSession(
		[
			async () => {
				started.resolve();
				await release.promise;
				return { ...callTool("first"), usage: { cost: { total: 1 } } };
			},
			answer,
		],
		settings,
	);
	const { session, provider, frames, rpc } = harness;
	const settled = Promise.withResolvers<void>();
	const watcher = new RpcSessionSettleWatcher(session, () => settled.resolve());
	const repeatedDrain = Promise.withResolvers<void>();
	let starts = 0;
	session.subscribe(event => {
		watcher.observe(event);
		// A single queued follow-up needs at most one drain run. Stop waiting
		// for idle if the same queued input starts a second drain.
		if (event.type === "agent_start" && ++starts === 3) repeatedDrain.resolve();
	});
	const firstTicket = rpc.begin("first");
	const first = session.prompt("Run a tool").then(() => rpc.settle(firstTicket));
	const followUpText = "Keep this follow-up in the transcript";
	await started.promise;
	try {
		const followUpTicket = rpc.begin("follow-up");
		expect(await session.prompt(followUpText, { streamingBehavior: "followUp", attribution })).toBe(true);
		rpc.settle(followUpTicket);
		expect(session.queuedMessageCount).toBe(1);
	} finally {
		release.resolve();
	}
	await withTimeout(first, 1000, "Original RPC prompt did not finish");
	await Promise.race([session.waitForIdle(), repeatedDrain.promise]);
	expect(session.queuedMessageCount).toBe(0);
	expect(session.buildDisplaySessionContext().messages).toContainEqual(
		expect.objectContaining({ role: "user", attribution, content: [{ type: "text", text: followUpText }] }),
	);
	expect(provider.calls).toHaveLength(1);
	expect(harness.toolExecutions).toEqual(["first"]);
	await withTimeout(settled.promise, 1000, "RPC session did not emit session_settled");
	expect(frames).toHaveLength(2);
	for (const id of ["first", "follow-up"]) {
		expect(frames.find(frame => frame.id === id)).toMatchObject({
			status: "error",
			agentInvoked: true,
			error: { code, retryable: false },
		});
	}
}

it("(c) drains and refuses a queued RPC follow-up, then settles the session", async () => {
	await expectQueuedFollowUpRefusal(makeSettings(1), "model_call_cap");
});

it("drains and refuses a queued RPC follow-up while an owned job is still running", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const finishTool = Promise.withResolvers<void>();
	const finishJob = Promise.withResolvers<string>();
	const jobs = new AsyncJobManager({});
	await using harness = createSession([callTool("first"), answer], makeSettings(1), {
		jobs,
		waitForTool: () => {
			toolStarted.resolve();
			return finishTool.promise;
		},
	});
	const { session, provider, frames, rpc, events } = harness;
	const jobId = jobs.register("bash", "Held background job", () => finishJob.promise, { ownerId: "Main" });
	const repeatedDrain = Promise.withResolvers<void>();
	let starts = 0;
	session.subscribe(event => {
		if (event.type === "agent_start" && ++starts === 3) repeatedDrain.resolve();
	});
	const firstTicket = rpc.begin("first");
	const first = session.prompt("Run a tool").then(() => rpc.settle(firstTicket));
	const followUp = "Keep this follow-up in the transcript";
	try {
		try {
			await withTimeout(toolStarted.promise, 1000, "Tool did not start");
			const ticket = rpc.begin("follow-up");
			expect(await session.prompt(followUp, { streamingBehavior: "followUp" })).toBe(true);
			rpc.settle(ticket);
			expect(session.queuedMessageCount).toBe(1);
		} finally {
			finishTool.resolve();
		}
		await withTimeout(first, 1000, "Original RPC prompt did not finish");
		await withTimeout(Promise.race([session.waitForIdle(), repeatedDrain.promise]), 1000, "Follow-up did not drain");
		expect(starts).toBe(2);
		expect(session.queuedMessageCount).toBe(0);
		expect(session.buildDisplaySessionContext().messages).toContainEqual(
			expect.objectContaining({ role: "user", content: [{ type: "text", text: followUp }] }),
		);
		expect(events.find(event => event.type === "agent_end")).toMatchObject({
			isTerminal: false,
			awaitingAsyncWork: true,
		});
		const flush = Promise.withResolvers<void>();
		setImmediate(flush.resolve);
		await flush.promise;
		expect(frames.filter(frame => frame.id === "follow-up")).toEqual([
			expect.objectContaining({
				status: "error",
				agentInvoked: true,
				sessionSettled: false,
				error: expect.objectContaining({ code: "model_call_cap", retryable: false }),
			}),
		]);
		expect(jobs.getJob(jobId)?.status).toBe("running");
		expect(provider.calls).toHaveLength(1);
	} finally {
		jobs.acknowledgeDeliveries([jobId]);
		finishJob.resolve("Background result");
	}
});

it("drains and refuses a queued RPC follow-up after the cost cap stops a tool round", async () => {
	await expectQueuedFollowUpRefusal(makeSettings(undefined, { "session.maxCost": 1 }), "cost_cap");
});

it("drains and refuses a queued agent-authored follow-up after the model call cap stops a tool round", async () => {
	await expectQueuedFollowUpRefusal(makeSettings(1), "model_call_cap", "agent");
});

it("leaves a queued follow-up behind the model's answer when neither cap is set", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const finishTool = Promise.withResolvers<void>();
	await using harness = createSession([callTool("yield"), answer, answer], makeSettings(), {
		waitForTool: () => {
			toolStarted.resolve();
			return finishTool.promise;
		},
	});
	const { session, provider } = harness;
	// End the loop after the tool result (as a terminal yield does) so that
	// the follow-up is still queued when the session schedules its drain.
	session.agent.subscribe(event => {
		if (event.type === "tool_execution_end") session.agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
	});
	const prompting = session.prompt("Run a tool");
	const followUpText = "Do this after the answer";
	await toolStarted.promise;
	try {
		await session.prompt(followUpText, { streamingBehavior: "followUp" });
		expect(session.queuedMessageCount).toBe(1);
	} finally {
		finishTool.resolve();
	}
	await prompting;
	await session.waitForIdle();
	expect(session.queuedMessageCount).toBe(0);
	expect(provider.calls).toHaveLength(3);
	expect(JSON.stringify(provider.calls[1]?.context.messages)).not.toContain(followUpText);
	expect(JSON.stringify(provider.calls[2]?.context.messages)).toContain(followUpText);
});

it("(d) uses the live run's remaining call for a follow-up and refuses the next call", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await using harness = createSession(
		[
			async () => {
				started.resolve();
				await release.promise;
				return answer;
			},
			pause,
			answer,
		],
		makeSettings(2),
	);
	const result = harness.prompt();
	const followUpText = "Check the answer";
	await started.promise;
	try {
		expect(await harness.session.prompt(followUpText, { streamingBehavior: "followUp" })).toBe(true);
	} finally {
		release.resolve();
	}
	expectRefusal(await result, harness.events, 2);
	expect(harness.provider.calls).toHaveLength(2);
	expect(harness.events.filter(event => event.type === "agent_start")).toHaveLength(1);
	expect(JSON.stringify(harness.provider.calls[1]?.context.messages)).toContain(followUpText);
});

it("(e) resets on new, committed switch, and clear, but keeps the count on forks, branches, reload, and rollback", async () => {
	const runtime = new ExtensionRuntime();
	const cancelFork = vi.fn(() => ({ cancel: true }));
	const extension = await loadExtensionFromFactory(
		api => {
			api.on("session_before_switch", event => (event.reason === "fork" ? cancelFork() : undefined));
		},
		process.cwd(),
		new EventBus(),
		runtime,
		"cancel-fork",
	);
	await using harness = createSession([answer], makeSettings(1), {
		persistent: true,
		extensionRunner: (manager, registry) =>
			new ExtensionRunner([extension], runtime, manager.getCwd(), manager, registry),
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).status).toBe("completed");
	await session.sessionManager.flush();
	const original = session.sessionFile!;

	// A continuation probes the count without resetting it like a new prompt would.
	const continueAfter = async (boundary: string, expectedCalls: number) => {
		session.agent.steer({ role: "user", content: boundary, timestamp: Date.now() });
		await session.agent.continue();
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(expectedCalls);
	};

	await session.reload();
	expect(session.sessionFile).toBe(original);
	await continueAfter("Unchanged reload", 1);

	using targetCwd = TempDir.createSync("@omp-model-call-switch-");
	const other = SessionManager.create(targetCwd.path(), targetCwd.path());
	await other.ensureOnDisk();
	const target = other.getSessionFile()!;
	await other.close();
	const rejectCwdChange = vi.fn(async () => false);
	expect(await session.switchSession(target, { onCwdChange: rejectCwdChange })).toBe(false);
	expect(rejectCwdChange).toHaveBeenCalled();
	expect(session.sessionFile).toBe(original);
	await continueAfter("Rolled-back switch", 1);

	expect(await session.fork()).toBe(false);
	expect(cancelFork).toHaveBeenCalledTimes(1);
	expect(session.sessionFile).toBe(original);
	await continueAfter("Cancelled fork", 1);

	expect(await session.newSession()).toBe(true);
	await continueAfter("New session", 2);

	expect(await session.switchSession(original)).toBe(true);
	expect(session.sessionFile).toBe(original);
	await continueAfter("Committed switch", 3);

	expect(await session.resetSessionContext()).toBeDefined();
	await continueAfter("Cleared context", 4);

	for (const kind of ["whole fork", "entry fork", "branch", "/btw branch"] as const) {
		await using forked = createSession([transient, pause, answer], makeSettings(1, { "retry.enabled": false }), {
			persistent: true,
		});
		const current = forked.session;
		expect((await forked.prompt()).error?.message).toContain("overloaded_error");
		await current.sessionManager.flush();
		const source = current.sessionFile;
		expect(source).toBeDefined();
		expect(forked.provider.calls).toHaveLength(1);

		if (kind === "whole fork") {
			expect(await current.fork()).toBe(true);
		} else if (kind === "entry fork") {
			const failed = current.sessionManager
				.getBranch()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!failed) throw new Error("Expected a failed assistant message to fork at");
			expect(await current.fork(failed.id)).toBe(true);
		} else if (kind === "branch") {
			// Branching starts before the selected user message, leaving the failed turn for /retry.
			const draft = current.sessionManager.appendMessage({
				role: "user",
				content: "Revise this prompt",
				timestamp: Date.now(),
			});
			expect((await current.branch(draft)).cancelled).toBe(false);
		} else {
			const leaf = current.sessionManager.getLeafId();
			if (!leaf) throw new Error("Expected a leaf to branch /btw from");
			// Give the SDK branch a retryable tail so /retry reaches the model call gate.
			const interruptedReply = { ...createAssistantMessage("Partial reply."), stopReason: "aborted" } as const;
			const result = await current.branchFromBtw(
				"Check the result.",
				interruptedReply,
				leaf,
				current.sessionManager.getSessionId(),
			);
			expect(result.cancelled).toBe(false);
		}
		expect(current.sessionFile).toBeDefined();
		expect(current.sessionFile).not.toBe(source);
		expect(await current.retry()).toBe(true);
		await current.waitForIdle();
		expect(forked.provider.calls, kind).toHaveLength(1);
		expect(current.requestCapRefusal?.code).toBe("model_call_cap");

		const eventsBeforeNextPrompt = forked.events.length;
		expectRefusal(await forked.prompt("next"), forked.events.slice(eventsBeforeNextPrompt), 1);
		expect(forked.provider.calls, kind).toHaveLength(2);
	}
});

it("(e) refuses a retry in the restored file after a nested fork and switch rollback", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile;
	expect(source).toBeDefined();
	expect(provider.calls).toHaveLength(1);

	using targetCwd = TempDir.createSync("@omp-model-call-rollback-");
	const target = SessionManager.create(targetCwd.path(), targetCwd.path());
	await target.ensureOnDisk();
	const targetFile = target.getSessionFile()!;
	await target.close();
	const onCwdChange = vi.fn(async () => {
		expect(session.sessionFile).toBe(targetFile);
		expect(await session.fork()).toBe(true);
		expect(session.sessionFile).toBeDefined();
		expect(session.sessionFile).not.toBe(targetFile);
		return false;
	});

	expect(await session.switchSession(targetFile, { onCwdChange })).toBe(false);
	expect(onCwdChange).toHaveBeenCalledTimes(1);
	expect(session.sessionFile).toBe(source);
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e1) refuses a retry after a nested /clear and switch rollback", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile;
	expect(source).toBeDefined();
	expect(provider.calls).toHaveLength(1);

	using targetCwd = TempDir.createSync("@omp-model-call-clear-rollback-");
	const target = SessionManager.create(targetCwd.path(), targetCwd.path());
	await target.ensureOnDisk();
	const targetFile = target.getSessionFile()!;
	await target.close();
	const onCwdChange = vi.fn(async () => {
		expect(session.sessionFile).toBe(targetFile);
		expect(await session.resetSessionContext()).toBeDefined();
		return false;
	});

	expect(await session.switchSession(targetFile, { onCwdChange })).toBe(false);
	expect(onCwdChange).toHaveBeenCalledTimes(1);
	expect(session.sessionFile).toBe(source);
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e1) refuses a retry in the rollback reconciler after a nested /clear", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;
	expect(provider.calls).toHaveLength(1);

	using targetCwd = TempDir.createSync("@omp-model-call-clear-rollback-");
	const target = SessionManager.create(targetCwd.path(), targetCwd.path());
	await target.ensureOnDisk();
	const targetFile = target.getSessionFile()!;
	await target.close();
	const onCwdChange = vi.fn(async () => {
		expect(session.sessionFile).toBe(targetFile);
		expect(await session.resetSessionContext()).toBeDefined();
		return false;
	});
	const reconcile = vi.fn(async () => {
		expect(session.sessionFile).toBe(source);
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(1);
		expect(session.requestCapRefusal?.code).toBe("model_call_cap");
	});

	session.setSessionSwitchReconciler(reconcile);
	expect(await session.switchSession(targetFile, { onCwdChange })).toBe(false);
	expect(onCwdChange).toHaveBeenCalledTimes(1);
	expect(reconcile).toHaveBeenCalledTimes(1);
	await reconcile.mock.results[0].value;
});

async function createOtherSessionFile(session: AgentSession): Promise<string> {
	const manager = session.sessionManager;
	const other = SessionManager.create(manager.getCwd(), manager.getSessionDir());
	await other.ensureOnDisk();
	const file = other.getSessionFile()!;
	await other.close();
	return file;
}

it("(e1) refuses a retry after nested switches and a before-switch veto", async () => {
	const runtime = new ExtensionRuntime();
	const veto = vi.fn(async (): Promise<{ cancel: boolean }> => {
		expect(await harness.session.switchSession(other)).toBe(true);
		expect(harness.session.sessionFile).toBe(other);
		expect(await harness.session.switchSession(source)).toBe(true);
		return { cancel: true };
	});
	const extension = await loadExtensionFromFactory(
		api => {
			api.on("session_before_switch", event => (event.targetSessionFile === target ? veto() : undefined));
		},
		process.cwd(),
		new EventBus(),
		runtime,
		"veto-switch",
	);
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
		extensionRunner: (manager, registry) =>
			new ExtensionRunner([extension], runtime, manager.getCwd(), manager, registry),
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;
	const other = await createOtherSessionFile(session);
	const target = path.join(path.dirname(source), "vetoed.jsonl");
	expect(provider.calls).toHaveLength(1);

	expect(await session.switchSession(target)).toBe(false);
	expect(veto).toHaveBeenCalledTimes(1);
	expect(session.sessionFile).toBe(source);
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e1) refuses a retry after nested switches in the rollback reconciler", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;
	const other = await createOtherSessionFile(session);
	const target = path.join(path.dirname(source), "malformed.jsonl");
	await Bun.write(target, "{broken header\n");
	expect(provider.calls).toHaveLength(1);

	const reconcile = vi.fn(async () => {
		session.setSessionSwitchReconciler(null);
		expect(await session.switchSession(other)).toBe(true);
		expect(session.sessionFile).toBe(other);
		expect(await session.switchSession(source)).toBe(true);
	});
	session.setSessionSwitchReconciler(reconcile);
	await expect(session.switchSession(target)).rejects.toThrow("session header is missing or malformed");
	expect(reconcile).toHaveBeenCalledTimes(1);
	await expect(reconcile.mock.results[0].value).resolves.toBeUndefined();
	expect(session.sessionFile).toBe(source);
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e1) refuses a retry after a new prompt claims the agent in the rollback reconciler", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;
	const failedTurn = session.sessionManager.getLeafId()!;
	const target = path.join(path.dirname(source), "malformed.jsonl");
	await Bun.write(target, "{broken header\n");
	expect(provider.calls).toHaveLength(1);

	// The new prompt resets the count when it claims the agent. Stop it before
	// the model call cap's gate so it does not spend a call of its own.
	const stopBeforeModelCall = vi.fn(() => ({ stop: true as const, reason: "Stop before counting a call" }));
	const reconcile = vi.fn(async () => {
		session.agent.setBeforeModelCall(stopBeforeModelCall);
		try {
			expect(await session.prompt("Handle a separate request.")).toBe(true);
			await session.waitForIdle();
		} finally {
			session.agent.setBeforeModelCall(undefined);
		}
	});
	session.setSessionSwitchReconciler(reconcile);
	await expect(session.switchSession(target)).rejects.toThrow("session header is missing or malformed");
	expect(reconcile).toHaveBeenCalledTimes(1);
	await expect(reconcile.mock.results[0].value).resolves.toBeUndefined();
	expect(stopBeforeModelCall).toHaveBeenCalledTimes(1);
	expect(provider.calls).toHaveLength(1);

	expect(session.sessionFile).toBe(source);
	expect((await session.navigateTree(failedTurn)).cancelled).toBe(false);
	expect(session.sessionManager.getLeafId()).toBe(failedTurn);
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e2) keeps a source-file call spent while a malformed switch target is waiting to be read", async () => {
	await using harness = createSession([transient, answer, answer], makeSettings(2, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	const source = session.sessionFile;
	expect(source).toBeDefined();
	expect(provider.calls).toHaveLength(1);

	using targetDir = TempDir.createSync("@omp-model-call-malformed-switch-");
	const target = path.join(targetDir.path(), "malformed.jsonl");
	await Bun.write(target, "{broken header\n");
	const manager = session.sessionManager;
	const setSessionFile = manager.setSessionFile.bind(manager);
	const readStarted = Promise.withResolvers<void>();
	const finishRead = Promise.withResolvers<void>();
	vi.spyOn(manager, "setSessionFile").mockImplementationOnce(async file => {
		readStarted.resolve();
		await finishRead.promise;
		await setSessionFile(file);
	});

	const switching = session.switchSession(target);
	try {
		await withTimeout(readStarted.promise, 1000, "Switch did not reach the target file read");
		expect(session.sessionFile).toBe(source);
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(2);
	} finally {
		finishRead.resolve();
		await expect(switching).rejects.toThrow("session header is missing or malformed");
	}

	expect(session.sessionFile).toBe(source);
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(2);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e2) refuses a retry of the restored prompt after another prompt runs during the switch", async () => {
	await using harness = createSession([transient, transient, answer], makeSettings(2, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;
	expect(provider.calls).toHaveLength(1);
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(session.getLastAssistantMessage()?.errorMessage).toContain("overloaded_error");
	expect(provider.calls).toHaveLength(2);

	using targetCwd = TempDir.createSync("@omp-model-call-prompt-rollback-");
	const target = SessionManager.create(targetCwd.path(), targetCwd.path());
	await target.ensureOnDisk();
	const targetFile = target.getSessionFile()!;
	await target.close();
	const secondPrompt = "Handle a separate request.";
	const onCwdChange = async () => {
		expect(session.sessionFile).toBe(targetFile);
		expect(await session.prompt(secondPrompt)).toBe(true);
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(3);
		expect(JSON.stringify(provider.calls[2]?.context.messages)).toContain(secondPrompt);
		return false;
	};
	expect(await session.switchSession(targetFile, { onCwdChange })).toBe(false);

	expect(session.sessionFile).toBe(source);
	expect(session.getLastAssistantMessage()?.errorMessage).toContain("overloaded_error");
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(3);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e) drains a queued follow-up once when a whole fork overlaps a cost-cap refusal", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const finishTool = Promise.withResolvers<void>();
	const finishFork = Promise.withResolvers<void>();
	await using harness = createSession(
		[{ ...callTool("before-cost-cap"), usage: { cost: { total: 1 } } }, answer],
		makeSettings(undefined, { "session.maxCost": 1 }),
		{
			persistent: true,
			waitForTool: () => {
				toolStarted.resolve();
				return finishTool.promise;
			},
		},
	);
	const { session, provider } = harness;
	await session.sessionManager.ensureOnDisk();
	const source = session.sessionFile;
	const runSettled = Promise.withResolvers<void>();
	const unsubscribe = session.subscribeRunState(state => {
		if (state === "idle") runSettled.resolve();
	});
	// Keep the submission open after the core run ends so the session drains
	// the follow-up only after the fork adopts its new file.
	const promptAgent = session.agent.prompt;
	vi.spyOn(session.agent, "prompt").mockImplementationOnce(async (...args) => {
		await Reflect.apply(promptAgent, session.agent, args);
		await finishFork.promise;
	});
	const repeatedDrain = Promise.withResolvers<void>();
	let starts = 0;
	session.subscribe(event => {
		if (event.type === "agent_start" && ++starts === 3) repeatedDrain.resolve();
	});

	const followUpText = "Keep this follow-up after the fork";
	const prompting = session.prompt("Run a tool");
	try {
		await withTimeout(toolStarted.promise, 1000, "Prompt did not start a tool");
		expect(await session.prompt(followUpText, { streamingBehavior: "followUp" })).toBe(true);
		finishTool.resolve();
		await withTimeout(runSettled.promise, 1000, "Cost-cap run did not settle");
		expect(session.costCapRefusal).toMatchObject({ cap: 1, spent: 1 });
		expect(session.queuedMessageCount).toBe(1);
		expect(await session.fork()).toBe(true);
		expect(session.sessionFile).toBeDefined();
		expect(session.sessionFile).not.toBe(source);
	} finally {
		finishTool.resolve();
		unsubscribe();
		finishFork.resolve();
		await prompting;
	}

	await Promise.race([session.waitForIdle(), repeatedDrain.promise]);
	expect(starts).toBe(2);
	expect(session.queuedMessageCount).toBe(0);
	expect(session.buildDisplaySessionContext().messages).toContainEqual(
		expect.objectContaining({ role: "user", content: [{ type: "text", text: followUpText }] }),
	);
	expect(provider.calls).toHaveLength(1);
});

it("(f) starts a fresh count for a new prompt after a refusal", async () => {
	await using harness = createSession([pause, answer], makeSettings(1));
	const limited = await harness.prompt("limited");
	expectRefusal(limited, harness.events, 1);
	const fresh = await harness.prompt("fresh");
	expect(harness.provider.calls).toHaveLength(2);
	expect(fresh).toMatchObject({ id: "fresh", status: "completed" });
	expect(fresh.error).toBeUndefined();
});

it("(g) sends no request when a tool finishes during disposal before the agent aborts", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const finishTool = Promise.withResolvers<void>();
	await using harness = createSession([callTool("during-disposal"), answer], makeSettings(1), {
		waitForTool: () => {
			toolStarted.resolve();
			return finishTool.promise;
		},
	});
	const result = harness.prompt();
	await toolStarted.promise;
	// The host starts disposal before awaiting its own teardown and calling dispose().
	harness.session.beginDispose();
	finishTool.resolve();
	await result;
	await harness.session.dispose();
	expect(harness.provider.calls).toHaveLength(1);
});

it("(h) applies a limit set mid-run to the next run unless a gate is already active", async () => {
	for (const hasCostGate of [false, true]) {
		const settings = makeSettings(undefined, {
			"retry.enabled": false,
			"session.maxCost": hasCostGate ? 100 : undefined,
		});
		const toolStarted = Promise.withResolvers<void>();
		const finishTool = Promise.withResolvers<void>();
		await using harness = createSession([callTool("first"), callTool("second"), transient, pause, pause], settings, {
			waitForTool: () => {
				toolStarted.resolve();
				return finishTool.promise;
			},
		});
		const { session, provider, events } = harness;
		const prompting = harness.prompt();
		try {
			await withTimeout(toolStarted.promise, 1000, "First tool did not start");
			expect(provider.calls).toHaveLength(1);
			cfgSessionMaxModelCalls.override(settings, 1);
		} finally {
			finishTool.resolve();
		}

		const frame = await prompting;
		expect(harness.toolExecutions).toEqual(["first", "second"]);
		if (hasCostGate) {
			// The first call after registration spends the allowance; the next one is refused.
			expect(provider.calls).toHaveLength(2);
			expectRefusal(frame, events, 1);
			expect(events.filter(event => event.type === "agent_start")).toHaveLength(1);
			continue;
		}

		expect(provider.calls).toHaveLength(3);
		expect(frame.error?.message).toContain("overloaded_error");
		expect(events.filter(event => event.type === "agent_start")).toHaveLength(1);
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(4);
		expect(session.requestCapRefusal?.code).toBe("model_call_cap");

		const eventsBeforeNextPrompt = events.length;
		expectRefusal(await harness.prompt("next"), events.slice(eventsBeforeNextPrompt), 1);
		expect(provider.calls).toHaveLength(5);
	}
});

it("preserves the count when the caller steers a live run", async () => {
	const started = Promise.withResolvers<void>();
	const steered = Promise.withResolvers<void>();
	await using harness = createSession(
		[
			async () => {
				started.resolve();
				await steered.promise;
				return callTool("allowed");
			},
			pause,
			answer,
		],
		makeSettings(2),
	);
	const result = harness.prompt();
	await started.promise;
	try {
		await harness.session.prompt("Steer this run", { streamingBehavior: "steer" });
	} finally {
		steered.resolve();
	}
	const frame = await result;
	expect(harness.provider.calls).toHaveLength(2);
	expect(JSON.stringify(harness.provider.calls[1]?.context.messages)).toContain("Steer this run");
	expectRefusal(frame, harness.events, 2);
});

it("sends the continued calls normally when the limit is unset or removed", async () => {
	const settings = makeSettings();
	await using harness = createSession([transient, answer, pause, pause, answer], settings);
	expect((await harness.prompt("unset")).status).toBe("completed");
	expect(harness.provider.calls).toHaveLength(2);
	cfgSessionMaxModelCalls.override(settings, 1);
	expectRefusal(await harness.prompt("set"), harness.events, 1);
	expect(harness.provider.calls).toHaveLength(3);
	cfgSessionMaxModelCalls.override(settings, undefined);
	expect((await harness.prompt("removed")).status).toBe("completed");
	expect(harness.provider.calls).toHaveLength(5);
});

it("leaves an abort before the next dispatch retryable without registering a gate when unset", async () => {
	// Agent records the pre-dispatch abort whether or not a gate exists.
	// Check registration at its public boundary as well as the retry outcome.
	const registerGate = vi.spyOn(Agent.prototype, "addBeforeModelCall");
	await using harness = createSession([callTool("allowed"), answer], makeSettings());
	const beforeDispatch = Promise.withResolvers<void>();
	let preparedCalls = 0;
	harness.session.agent.addBeforeModelCallHook(async signal => {
		if (++preparedCalls !== 2) return;
		if (!signal) throw new Error("Expected a model-call preparation signal");
		const interrupted = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => interrupted.resolve(), { once: true });
		beforeDispatch.resolve();
		await interrupted.promise;
	});

	const prompting = harness.prompt();
	await beforeDispatch.promise;
	await harness.session.abort();
	expect((await prompting).status).toBe("aborted");
	expect(harness.provider.calls).toHaveLength(1);
	expect(await harness.session.retry()).toBe(true);
	await harness.session.waitForIdle();
	expect(harness.provider.calls).toHaveLength(2);
	expect(registerGate).not.toHaveBeenCalled();
});

it("does not charge the auto-thinking judge's request to the main loop", async () => {
	const judge = getBundledModel("anthropic", "claude-sonnet-4-6")!;
	const settings = makeSettings(2);
	await using harness = createSession([callTool("allowed"), pause], settings, { judge });
	const judgeRequest = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("medium"));
	harness.session.setThinkingLevel(AUTO_THINKING);
	const frame = await harness.prompt();
	expect(judgeRequest).toHaveBeenCalledTimes(1);
	expect(judgeRequest.mock.calls[0]?.[0].id).toBe(judge.id);
	expect(harness.provider.calls).toHaveLength(2);
	expectRefusal(frame, harness.events, 2);
});

it("does not charge a pre-prompt compaction request to the main loop", async () => {
	const settings = makeSettings(2, {
		"compaction.enabled": true,
		"compaction.methodOrder": ["soft"],
		"compaction.keepRecentTokens": 1,
	});
	const compactor = createMockModel({ handler: { content: ["Preserved context from earlier requests."] } });
	vi.spyOn(ai, "completeSimple").mockImplementation((model, context, options) =>
		compactor.stream(model, context, options).result(),
	);
	await using harness = createSession([callTool("allowed"), pause], settings);
	const old = createAssistantMessage("An answer worth preserving. ".repeat(100));
	const overflow = {
		...createAssistantMessage(""),
		model: claude.id,
		stopReason: "error",
		errorMessage: "prompt is too long",
	} as const;
	for (const message of [
		{ role: "user", content: "Earlier question", timestamp: Date.now() } as const,
		old,
		{ role: "user", content: "Previous question", timestamp: Date.now() } as const,
		overflow,
	]) {
		harness.session.sessionManager.appendMessage(message);
		harness.session.agent.appendMessage(message);
	}
	const frame = await harness.prompt();
	// Soft compaction generates both a history summary and a short summary.
	expect(compactor.calls).toHaveLength(2);
	expect(JSON.stringify(harness.provider.calls[0]?.context.messages)).toContain(
		"Preserved context from earlier requests",
	);
	expect(harness.provider.calls).toHaveLength(2);
	expectRefusal(frame, harness.events, 2);
});

it("rejects invalid configured and CLI limits with a usage error", async () => {
	for (const value of [0, -1, 1.5, "x"]) {
		expect(() => makeSettings(undefined, { "session.maxModelCalls": value })).toThrow(
			"Invalid session.maxModelCalls",
		);
		expect(() => parseArgs(["--max-model-calls", String(value)])).toThrow("Invalid --max-model-calls value");
	}
	expect(parseArgs(["--max-model-calls"]).invalidFlagValues).toEqual([
		"--max-model-calls requires a positive integer.",
	]);
	const previousExitCode = process.exitCode;
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		await runCli(["--max-model-calls", "1.5", "--print", "hello"]);
		expect(process.exitCode).toBe(2);
		expect(stderr.mock.calls.flat().join("")).toContain("Invalid --max-model-calls value");
	} finally {
		process.exitCode = previousExitCode ?? 0;
	}
});

it("uses the CLI model call limit instead of the configured setting", async () => {
	using temp = TempDir.createSync("@omp-model-call-flag-");
	const auth = createInMemoryAuthStorage();
	const settings = makeSettings(3, { "marketplace.autoUpdate": "off" });
	const argv = ["--max-model-calls", "1", "--print", "hello"];
	const parsed = parseArgs(argv);
	parsed.noExtensions = true;
	parsed.noSkills = true;
	parsed.noRules = true;
	parsed.noTools = true;
	parsed.noLsp = true;
	parsed.sessionDir = temp.path();
	const stop = new Error("captured settings");
	try {
		await expect(
			runRootCommand(parsed, argv, {
				discoverAuthStorage: async () => auth,
				settings,
				createAgentSession: async options => {
					expect(options?.settings && cfgSessionMaxModelCalls.get(options.settings)).toBe(1);
					throw stop;
				},
			}),
		).rejects.toBe(stop);
	} finally {
		auth.close();
	}
});

for (const mode of ["text", "json"] as const) {
	it(`print mode reports the refusal on the ${mode === "text" ? "stderr" : "JSON event"} channel and exits 4`, async () => {
		await using harness = createSession([pause, answer], makeSettings(1));
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
			const callback = args.at(-1);
			if (typeof callback === "function") (callback as (error?: Error | null) => void)(null);
			return true;
		});
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		let status: number;
		let stdoutText: string;
		let stderrText: string;
		try {
			status = await runPrintMode(harness.session, { mode, initialMessage: "Work on the task" });
			stdoutText = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
			stderrText = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
		} finally {
			stdout.mockRestore();
			stderr.mockRestore();
		}
		expect(harness.provider.calls).toHaveLength(1);
		expect(status).toBe(PRINT_MODE_MODEL_CALL_CAP_EXIT_CODE);
		if (mode === "text") {
			expect(stderrText).toMatch(/^Model call limit reached:/m);
			expect(stderrText.match(/Model call limit reached/g)).toHaveLength(1);
		} else {
			expect(stderrText).not.toContain("Model call limit reached");
			expect(stdoutText.match(/"source":"model-call-cap"/g)).toHaveLength(1);
		}
		expect(stdoutText).not.toContain("Task complete.");
	});
}

afterEach(() => {
	vi.restoreAllMocks();
	clearOmpExtensionCliRoots();
});
