import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, TERMINAL_TOOL_RESULT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { parseToolCallArguments } from "@oh-my-pi/pi-ai/utils/tool-call-arguments";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { runCli } from "@oh-my-pi/pi-coding-agent/cli";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { runCommitAgentSession } from "@oh-my-pi/pi-coding-agent/commit/agentic/agent";
import * as commitTools from "@oh-my-pi/pi-coding-agent/commit/agentic/tools";
import { runCompressCommand } from "@oh-my-pi/pi-coding-agent/compress/index";
import * as compressSession from "@oh-my-pi/pi-coding-agent/compress/session";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as extensions from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { PRINT_MODE_MODEL_CALL_CAP_EXIT_CODE, runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { encodeRpcFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { RpcGoalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import {
	AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { MODEL_CALL_CAP_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { cfgSessionMaxModelCalls } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";
import { TempDir } from "@oh-my-pi/pi-utils";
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
		getApiKey?: Agent["getApiKey"];
		persisted?: boolean;
		onToolExecution?: (agent: Agent) => void;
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
			options.onToolExecution?.(agent);
			return { content: [{ type: "text", text: "Recorded." }] };
		},
	};
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [tool] },
		getApiKey: options.getApiKey ?? (() => "test-key"),
		convertToLlm,
		streamFn: provider.stream,
	});
	const session = new AgentSession({
		agent,
		settings,
		modelRegistry: registry,
		sessionManager: options.persisted
			? SessionManager.create(temp.path(), temp.path())
			: SessionManager.inMemory(temp.path()),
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
		auth,
		provider,
		events,
		toolExecutions,
		rpc,
		frames,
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

const goalContinuation = {
	customType: "goal-continuation",
	content: "Continue working toward the goal.",
	display: false,
};

it("starts a fresh count for a new caller prompt after a refusal", async () => {
	await using harness = createSession([pause, answer], makeSettings(1));
	const limited = await harness.prompt("limited");
	expect(await harness.session.promptCustomMessage(goalContinuation)).toBe(false);
	expect(harness.provider.calls).toHaveLength(1);
	expectRefusal(limited, harness.events, 1);
	const fresh = await harness.prompt("fresh");
	expect(harness.provider.calls).toHaveLength(2);
	expect(fresh).toMatchObject({ id: "fresh", status: "completed" });
	expect(fresh.error).toBeUndefined();
});

it("does not grant another call to a goal continuation when the caller used its only call", async () => {
	await using harness = createSession([answer], makeSettings(1));
	expect((await harness.prompt()).status).toBe("completed");
	await harness.session.promptCustomMessage(goalContinuation);
	await harness.session.waitForIdle();
	expect(harness.provider.calls).toHaveLength(1);
	expect(harness.session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("closes a refused retry and starts the next prompt with a full retry budget", async () => {
	const settings = makeSettings(1);
	await using harness = createSession([transient, transient, answer], settings);
	const capped = await harness.prompt("capped");
	expect(harness.events.filter(event => event.type === "auto_retry_end")).toEqual([
		expect.objectContaining({ success: false, attempt: 1, finalError: capped.error?.message }),
	]);

	cfgSessionMaxModelCalls.override(settings, 2);
	const fresh = await harness.prompt("fresh");
	expect(fresh.status).toBe("completed");
	expect(harness.provider.calls).toHaveLength(3);
	expect(harness.events.filter(event => event.type === "auto_retry_end")).toEqual([
		expect.objectContaining({ success: false, attempt: 1 }),
		expect.objectContaining({ success: true, attempt: 1 }),
	]);
});

for (const late of [false, true]) {
	it(`delivers queued RPC follow-ups once with fresh budgets${late ? " after image preparation spans the refusal" : ""}`, async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "cGljdHVyZQ==" }];
		const normalize = imageLoading.normalizeModelContextImages;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (attachments, options) => {
			if (!late || attachments !== images) return normalize(attachments, options);
			preparing.resolve();
			await prepared.promise;
			return attachments;
		});
		await using harness = createSession(
			[
				async () => {
					started.resolve();
					await release.promise;
					return callTool("allowed");
				},
				answer,
				...(late ? [] : [pause]),
				answer,
			],
			makeSettings(1),
		);
		const drops: string[] = [];
		harness.session.setPromptDropped(dropped => drops.push(dropped.text));
		const first = harness.rpc.begin("first");
		const running = harness.session.prompt("Start the task.");
		await started.promise;
		const queue = async (id: string, attachments?: ImageContent[]) => {
			const ticket = harness.rpc.begin(id);
			await harness.session.prompt(id, {
				images: attachments,
				streamingBehavior: "followUp",
				onPromptQueued: messages => harness.rpc.markQueued(ticket, messages),
			});
			harness.rpc.settle(ticket);
		};
		try {
			if (late) {
				const followUp = queue("follow-up-one", images);
				await preparing.promise;
				release.resolve();
				await running;
				expect(harness.session.modelCallCapReached).toBe(true);
				prepared.resolve();
				await followUp;
			} else {
				await queue("follow-up-one");
				await queue("follow-up-two");
			}
		} finally {
			release.resolve();
			prepared.resolve();
		}
		await running;
		harness.rpc.settle(first);
		await harness.session.waitForIdle();
		const flushed = Promise.withResolvers<void>();
		setImmediate(flushed.resolve);
		await flushed.promise;

		expect(drops).toEqual([]);
		expect(harness.session.queuedMessageCount).toBe(0);
		const byId = new Map(harness.frames.map(frame => [frame.id, frame]));
		expect(harness.frames).toHaveLength(late ? 2 : 3);
		expect(byId.get("first")).toMatchObject({ status: "error", error: { code: "model_call_cap" } });
		expect(byId.get("follow-up-one")).toMatchObject({ status: "completed" });
		if (!late)
			expect(byId.get("follow-up-two")).toMatchObject({ status: "error", error: { code: "model_call_cap" } });
		expect(harness.frames.at(-1)?.sessionSettled).toBe(true);
		const userMessages = harness.session.messages.filter(message => message.role === "user");
		expect(JSON.stringify(userMessages).match(/follow-up-one/g)).toHaveLength(1);
		expect(harness.provider.calls).toHaveLength(late ? 2 : 3);
		const firstDelivery = JSON.stringify(harness.provider.calls[1]?.context.messages);
		expect(firstDelivery).toContain("follow-up-one");
		expect(firstDelivery).not.toContain("follow-up-two");
		if (late) expect(firstDelivery).toContain(images[0].data);
		else expect(JSON.stringify(harness.provider.calls[2]?.context.messages)).toContain("follow-up-two");
		expect((await harness.prompt("fresh")).status).toBe("completed");
		expect(
			JSON.stringify(harness.session.messages.filter(message => message.role === "user")).match(/follow-up-one/g),
		).toHaveLength(1);
	});
}

it.each([
	{ name: "visible follow-up", deliverAs: "followUp", display: true },
	{ name: "hidden follow-up", deliverAs: "followUp", display: false },
	{ name: "visible aside", deliverAs: "aside", display: true },
] as const)(
	"records a queued extension card before reporting the model call refusal ($name)",
	async ({ deliverAs, display }) => {
		const card = { customType: "peer-card", content: "A peer note for the transcript.", display };
		await using harness = createSession([callTool("allowed")], makeSettings(1));
		harness.session.agent.setBeforeModelCall(async () => {
			// The model context and the preceding aside poll are already complete.
			if (harness.provider.calls.length === 1) await harness.session.sendCustomMessage(card, { deliverAs });
		});
		expectRefusal(await harness.prompt(), harness.events, 1);

		expect(harness.provider.calls).toHaveLength(1);
		expect(JSON.stringify(harness.provider.calls[0]?.context.messages)).not.toContain(card.content);
		expect(harness.session.queuedMessageCount).toBe(0);
		expect(
			harness.session.messages.filter(
				message => message.role === "custom" && message.customType === card.customType,
			),
		).toEqual([expect.objectContaining(card)]);
		expect(
			harness.session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "custom_message" && entry.customType === card.customType),
		).toEqual([expect.objectContaining(card)]);
		const cardEnd = harness.events.findIndex(
			event =>
				event.type === "message_end" &&
				event.message.role === "custom" &&
				event.message.customType === card.customType,
		);
		expect(cardEnd).toBeGreaterThan(-1);
		expect(cardEnd).toBeLessThan(harness.events.findIndex(event => event.type === "agent_end"));
	},
);

it("counts requests already dispatched when the limit is enabled during a run", async () => {
	const settings = makeSettings();
	await using harness = createSession(
		[
			() => {
				cfgSessionMaxModelCalls.override(settings, 1);
				return callTool("allowed");
			},
			answer,
		],
		settings,
	);
	expect((await harness.prompt()).status).toBe("completed");
	expect(harness.provider.calls).toHaveLength(2);
	expect(await harness.session.promptCustomMessage(goalContinuation)).toBe(true);
	await harness.session.waitForIdle();
	expect(harness.provider.calls).toHaveLength(2);
	expect(harness.session.requestCapRefusal).toMatchObject({
		code: "model_call_cap",
		message: expect.stringContaining("used 2 of its 1"),
	});
});

it("keeps the cap when the host adds and removes its own dispatch observer", async () => {
	await using harness = createSession([pause, pause, answer], makeSettings(1));
	let dispatched = 0;
	const remove = harness.session.agent.addModelDispatchObserver(() => dispatched++);
	expectRefusal(await harness.prompt("observed"), harness.events, 1);
	remove();
	expect(dispatched).toBe(1);
	const frame = await harness.prompt("unobserved");
	expect(frame.error?.code).toBe("model_call_cap");
	expect(harness.provider.calls).toHaveLength(2);
	expect(dispatched).toBe(1);
});

it("gives a new RPC goal its own budget but charges later goal turns to that same budget", async () => {
	await using harness = createSession(
		[pause, callTool("goal-progress"), answer],
		makeSettings(1, { "goal.enabled": true, "goal.continuationModes": ["rpc"] }),
		{ onToolExecution: agent => agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON) },
	);
	expectRefusal(await harness.prompt("earlier-prompt"), harness.events, 1);
	// The lightweight harness installs `record` directly on the core Agent.
	vi.spyOn(harness.session, "setActiveToolsByName").mockResolvedValue(undefined);
	const refused = Promise.withResolvers<void>();
	const controller = new RpcGoalController(harness.session);
	const unsubscribe = harness.session.subscribe(event => {
		controller.observe(event);
		if (event.type === "notice" && event.source === MODEL_CALL_CAP_NOTICE_SOURCE) refused.resolve();
	});
	try {
		await controller.handle({ op: "create", objective: "Complete the new goal" });
		await refused.promise;
		await harness.session.waitForIdle();
		expect(harness.provider.calls).toHaveLength(2);
		expect(JSON.stringify(harness.provider.calls[1]?.context.messages)).toContain("Complete the new goal");
		expect(harness.toolExecutions).toEqual(["goal-progress"]);
		expect(harness.events.filter(event => event.type === "agent_start")).toHaveLength(3);
		expect(harness.session.requestCapRefusal?.code).toBe("model_call_cap");
	} finally {
		unsubscribe();
	}
});

it("does not send the commit agent's proposal reminders past its assignment limit", async () => {
	const settings = makeSettings(1);
	await using harness = createSession([answer, answer], settings);
	const { session } = harness;
	vi.spyOn(sdk, "createAgentSession").mockResolvedValue({ session } as sdk.CreateAgentSessionResult);
	vi.spyOn(commitTools, "createCommitTools").mockReturnValue([]);
	vi.spyOn(process.stdout, "write").mockReturnValue(true);
	await runCommitAgentSession({
		cwd: session.sessionManager.getCwd(),
		model: claude,
		settings,
		modelRegistry: session.modelRegistry,
		authStorage: harness.auth,
		changelogTargets: [],
		requireChangelog: false,
	});
	expect(harness.provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("does not send a compressor's draft review past its assignment limit", async () => {
	await using harness = createSession([answer, answer], makeSettings(1));
	const { session } = harness;
	const cwd = session.sessionManager.getCwd();
	const source = path.join(cwd, "source.md");
	await Bun.write(source, "Retain the defaults in the source document.");
	vi.spyOn(compressSession, "createCompressSession").mockImplementation(async ({ protocol }) => {
		protocol.submit("Retain the defaults.", []);
		return { session, model: claude.id };
	});
	const result = await runCompressCommand({ files: [source] });
	expect(result.files[0]?.status).toBe("unapproved");
	expect(harness.provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("does not charge a request aborted while obtaining the stream credential", async () => {
	const credentialRequested = Promise.withResolvers<void>();
	const credential = Promise.withResolvers<string>();
	let resolvingFirst = true;
	await using harness = createSession([answer], makeSettings(1), {
		getApiKey: () => {
			if (!resolvingFirst) return "test-key";
			resolvingFirst = false;
			credentialRequested.resolve();
			return credential.promise;
		},
	});
	const running = harness.prompt();
	await credentialRequested.promise;
	harness.session.agent.abort(USER_INTERRUPT_LABEL);
	credential.resolve("test-key");
	expect((await running).status).toBe("aborted");
	expect(harness.provider.calls).toHaveLength(0);
	expect(await harness.session.retry()).toBe(true);
	await harness.session.waitForIdle();
	expect(harness.provider.calls).toHaveLength(1);
	expect(harness.session.requestCapRefusal).toBeUndefined();
});

it("preserves the previous count when a replacement prompt drops in setup", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }));
	expect((await harness.prompt("previous")).error?.message).toContain("overloaded_error");
	let aborting: Promise<void> | undefined;
	await expect(
		harness.session.prompt("Dropped replacement", {
			throwOnDrop: true,
			onPromptAdmitted: () => {
				aborting = harness.session.abort({ reason: USER_INTERRUPT_LABEL });
			},
		}),
	).rejects.toBeInstanceOf(PromptDroppedError);
	await aborting;
	expect(await harness.session.retry()).toBe(true);
	await harness.session.waitForIdle();
	expect(harness.provider.calls).toHaveLength(1);
	expect(harness.session.requestCapRefusal?.code).toBe("model_call_cap");
});

for (const transition of ["new session", "switching sessions"] as const) {
	it(`does not carry the previous call limit into ${transition}`, async () => {
		await using harness = createSession([pause, answer], makeSettings(1), { persisted: true });
		expectRefusal(await harness.prompt("capped"), harness.events, 1);
		if (transition === "new session") {
			expect(await harness.session.newSession()).toBe(true);
		} else {
			const cwd = harness.session.sessionManager.getCwd();
			const target = SessionManager.create(cwd, cwd);
			target.appendMessage({ role: "user", content: "Earlier assignment", timestamp: Date.now() });
			target.appendMessage({ ...createAssistantMessage("Earlier answer"), model: claude.id });
			await target.flush();
			const targetFile = target.getSessionFile();
			await target.close();
			if (!targetFile) throw new Error("Expected the target session to persist");
			expect(await harness.session.switchSession(targetFile)).toBe(true);
		}
		expect(await harness.session.promptCustomMessage(goalContinuation)).toBe(true);
		await harness.session.waitForIdle();
		expect(harness.provider.calls).toHaveLength(2);
	});
}

it("preserves the count when reloading the unchanged session file", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persisted: true,
	});
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	const file = harness.session.sessionFile;
	expect(file).toBeDefined();
	await harness.session.reload();
	expect(harness.session.sessionFile).toBe(file);
	expect(await harness.session.retry()).toBe(true);
	await harness.session.waitForIdle();
	expect(harness.provider.calls).toHaveLength(1);
	expect(harness.session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("keeps the count and refusal when a switch fails after loading the target", async () => {
	await using harness = createSession([pause, answer], makeSettings(1), { persisted: true });
	const { session } = harness;
	expectRefusal(await harness.prompt(), harness.events, 1);
	const file = session.sessionFile;
	const cwd = session.sessionManager.getCwd();
	const target = SessionManager.create(cwd, cwd);
	target.appendMessage({ role: "user", content: "Another session", timestamp: Date.now() });
	target.appendMessage({ ...createAssistantMessage("Another answer"), model: claude.id });
	await target.flush();
	const targetFile = target.getSessionFile();
	await target.close();
	if (!targetFile) throw new Error("Expected the target session to persist");
	const failure = new Error("Could not reset transcript memory");
	vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(failure);
	await expect(session.switchSession(targetFile)).rejects.toBe(failure);
	expect(session.sessionFile).toBe(file);
	expect(await session.promptCustomMessage(goalContinuation)).toBe(false);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
	expect(harness.provider.calls).toHaveLength(1);
});

it("clears a refused budget when the conversation is discarded in place", async () => {
	await using harness = createSession([pause, answer], makeSettings(1));
	expectRefusal(await harness.prompt(), harness.events, 1);
	expect(await harness.session.resetSessionContext()).toBeDefined();
	expect(await harness.session.promptCustomMessage(goalContinuation)).toBe(true);
	await harness.session.waitForIdle();
	expect(harness.provider.calls).toHaveLength(2);
});

it("keeps the cap active while a shutdown hook waits", async () => {
	const started = Promise.withResolvers<void>();
	const allowTool = Promise.withResolvers<void>();
	const shutdownStarted = Promise.withResolvers<void>();
	const allowShutdown = Promise.withResolvers<void>();
	vi.spyOn(extensions, "emitSessionShutdownEvent").mockImplementation(async () => {
		shutdownStarted.resolve();
		await allowShutdown.promise;
		return true;
	});
	await using harness = createSession(
		[
			async () => {
				started.resolve();
				await allowTool.promise;
				return callTool("during-shutdown");
			},
			answer,
		],
		makeSettings(1),
	);
	const prompting = harness.session.prompt("Start a tool");
	await started.promise;
	const disposing = harness.session.dispose();
	await shutdownStarted.promise;
	try {
		allowTool.resolve();
		await harness.session.agent.waitForIdle();
		expect(harness.toolExecutions).toEqual(["during-shutdown"]);
		expect(harness.provider.calls).toHaveLength(1);
		expect(harness.session.requestCapRefusal?.code).toBe("model_call_cap");
	} finally {
		allowShutdown.resolve();
		await disposing;
		await prompting;
	}
});

it("preserves the count for a manual retry of the same prompt", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }));
	const first = await harness.prompt();
	expect(first.error?.message).toContain("overloaded_error");
	expect(await harness.session.retry()).toBe(true);
	await harness.session.waitForIdle();
	expect(harness.provider.calls).toHaveLength(1);
	expect(harness.session.requestCapRefusal?.code).toBe("model_call_cap");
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
