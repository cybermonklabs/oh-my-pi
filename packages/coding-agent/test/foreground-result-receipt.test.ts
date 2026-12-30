import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { agentLoop, type AgentLoopConfig, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { WriteArgsSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AsyncJobDeliverySink } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import {
	readEvalAgentJobRecord,
	recordEvalAgentJobs,
	waitHandedSubagents,
} from "@oh-my-pi/pi-coding-agent/eval/agent-job-records";
import { EVAL_WAIT_BRIDGE_NAME } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { HookRunner } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";
import { HookToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/tool-wrapper";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { createWarpEventBridgeExtension } from "@oh-my-pi/pi-coding-agent/modes/warp-events";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { VibeWaitTool } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import {
	isMountableUnderXdev,
	resolveXdevTool,
	type XdevState,
	xdevListing,
} from "@oh-my-pi/pi-coding-agent/tools/xdev";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { isRecord, logger, TempDir } from "@oh-my-pi/pi-utils";
import type { ResultIdentity, ResultOwnerBinding } from "../src/async/result-custody";

const JOB_ID = "receipt-job";
const PAYLOAD = "receipt-payload-wren-872";
const REPLACEMENT = "Report withheld by the post-tool hook.";
type Surface = "wait" | "kill";
const surfaces: Surface[] = ["wait", "kill"];

function modelCall(surface: Surface, jobId = JOB_ID) {
	return surface === "wait"
		? { name: "wait", arguments: {} }
		: { name: "write", arguments: { path: `proc://${jobId}/kill` } };
}

async function openHarness(settings: Readonly<Record<string, unknown>> = {}, extensions: ExtensionFactory[] = []) {
	const temp = await TempDir.create("@foreground-result-receipt-");
	const cwd = temp.path();
	const storage = new FileSessionStorage();
	const journal = SessionManager.create(cwd, path.join(cwd, "sessions"), storage);
	const auth = await AuthStorage.create(":memory:");
	let liveSession: AgentSession | undefined;
	try {
		await auth.credentials.set("openai", { type: "api_key", key: "foreground-receipt-fixture" });
		const model = getBundledModel("openai", "gpt-4o-mini")!;
		const modelRegistry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			authStorage: auth,
			modelRegistry,
			model,
			agentRegistry: new AgentRegistry(),
			sessionManager: journal,
			settings: Settings.isolated({
				"launch.enabled": false,
				"compaction.enabled": false,
				"todo.enabled": false,
				"async.widgets": false,
				...settings,
			}),
			bindProcessState: false,
			disableExtensionDiscovery: true,
			extensions,
			contextFiles: [],
			promptTemplates: [],
			skills: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: ["wait", "write", "read"],
		});
		liveSession = session;
		const { asyncJobManager: manager, evalToolSession: tools } = session;
		const ownerId = session.getAgentId();
		if (!manager || !tools || !ownerId) throw new Error("SDK session did not create a foreground job owner");
		const idleModel = createMockModel({ handler: () => ({ content: ["Acknowledged."] }) });
		session.agent.streamFn = idleModel.stream;
		await session.prompt("Establish the outgoing conversation.");
		await journal.flush();
		const sessionFile = journal.getSessionFile();
		if (!sessionFile) throw new Error("The outgoing conversation did not create a journal");
		return {
			session,
			tools,
			manager,
			sessionFile,
			storage,
			ownerId,
			modelRegistry,
			async [Symbol.asyncDispose]() {
				try {
					await session.dispose();
				} finally {
					auth.close();
					await temp[Symbol.asyncDispose]();
				}
			},
		};
	} catch (error) {
		try {
			if (liveSession) await liveSession.dispose();
			else await journal.close();
		} finally {
			auth.close();
			await temp[Symbol.asyncDispose]();
		}
		throw error;
	}
}

// Leave the real push receiver and dispatcher in place, but hold the call at queue admission.
function holdPush(session: AgentSession) {
	const gate = Promise.withResolvers<void>();
	const queue = session.yieldQueue;
	const enqueue = queue.enqueueWithReceipt.bind(queue);
	const spy = spyOn(queue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
		if (kind === "async-result") await gate.promise;
		return enqueue(kind, entry);
	});
	return {
		release: () => gate.resolve(),
		[Symbol.dispose]() {
			gate.resolve();
			spy.mockRestore();
		},
	};
}

// The plain bases publish with ownerId alone. Run the same ordering there to observe the leak.
function ownerBinding(session: AgentSession): ResultOwnerBinding | undefined {
	const producer: AgentSession & { captureResultOwnerBinding?(): ResultOwnerBinding | undefined } = session;
	return producer.captureResultOwnerBinding?.();
}

function wasConsumed(manager: NonNullable<AgentSession["asyncJobManager"]>, jobId: string): boolean {
	const row = manager.getJob(jobId);
	if (!row) throw new Error(`Expected retained job ${jobId}`);
	const exact: Partial<ResultIdentity> = row;
	const key =
		exact.jobIncarnation && exact.resultId
			? { jobIncarnation: exact.jobIncarnation, resultId: exact.resultId }
			: jobId;
	const query = manager.isJobResultConsumed as (key: string | ResultIdentity) => boolean;
	return query.call(manager, key);
}

function toolText(content: ReadonlyArray<{ type: string; text?: string }>): string {
	return content
		.filter(block => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function resultPushes(session: AgentSession, payload = PAYLOAD) {
	return session.messages.filter(
		message =>
			message.role === "custom" &&
			message.customType === "async-result" &&
			JSON.stringify(message.content).includes(payload),
	);
}

function beginToolTurn(session: AgentSession, surface: Surface, jobId = JOB_ID) {
	const call = modelCall(surface, jobId);
	const mock = createMockModel({
		responses: [{ content: [{ type: "toolCall", ...call }] }, { content: ["Received the tool report."] }],
		handler: () => ({ content: ["Received the follow-up."] }),
	});
	session.agent.streamFn = mock.stream;
	return session.prompt("Collect the background report.");
}

function cursorCall(handlers: CursorExecHandlers, surface: Surface) {
	if (surface === "kill") {
		return handlers.write(
			create(WriteArgsSchema, { toolCallId: "cursor-kill", path: `proc://${JOB_ID}/kill`, fileText: "" }),
		);
	}
	return handlers.mcp({
		name: "wait",
		providerIdentifier: "pi-agent",
		toolName: "wait",
		toolCallId: "cursor-wait",
		args: {},
		rawArgs: {},
	});
}

async function receiveFinishedJobInCursor(surface: Surface) {
	await using harness = await openHarness();
	const { session, manager, tools, ownerId } = harness;
	using push = holdPush(session);
	const wait = new WaitTool(tools);
	const write = new WriteTool(tools);
	const handlers = new CursorExecHandlers({
		cwd: tools.cwd,
		tools: new Map<string, AgentTool>([
			[wait.name, wait as unknown as AgentTool],
			[write.name, write as unknown as AgentTool],
		]),
	});
	const id = manager.publishCompleted("bash", "ready Cursor job", { text: PAYLOAD }, { id: JOB_ID, ownerId });

	const reply = await cursorCall(handlers, surface);
	const consumed = wasConsumed(manager, id);
	push.release();
	const drained = await manager.drainDeliveries({ timeoutMs: 1_000 });
	if (drained) await session.settleAsyncWork();
	return { id, reply, consumed, drained, pushes: resultPushes(session) };
}

it.each(surfaces)("Cursor %s delivers a finished job once across foreground and push", async surface => {
	const { reply, drained, pushes } = await receiveFinishedJobInCursor(surface);
	expect(reply.isError).toBe(false);
	expect(drained).toBe(true);
	expect(Number(toolText(reply.content).includes(PAYLOAD)) + pushes.length).toBe(1);
});

it.each(surfaces)("Cursor %s leaves a finished job for the push receiver", async surface => {
	const { id, reply, consumed, drained, pushes } = await receiveFinishedJobInCursor(surface);
	const foreground = toolText(reply.content);
	expect(reply.isError).toBe(false);
	expect(foreground).toContain(id);
	expect(foreground).toMatch(/pending delivery/i);
	expect(JSON.stringify(reply)).not.toContain(PAYLOAD);
	expect(consumed).toBe(false);
	expect(drained).toBe(true);
	expect(pushes).toHaveLength(1);
});

it("Cursor kill still cancels a running job", async () => {
	await using harness = await openHarness();
	const { session, manager, tools, ownerId } = harness;
	const started = Promise.withResolvers<void>();
	const stopped = Promise.withResolvers<string>();
	const id = manager.register(
		"bash",
		"running Cursor job",
		async ({ signal }) => {
			signal.addEventListener("abort", () => stopped.resolve("cancelled in body"), { once: true });
			started.resolve();
			return stopped.promise;
		},
		{ id: JOB_ID, ownerId },
	);
	const job = manager.getJob(id);
	const write = new WriteTool(tools);
	const handlers = new CursorExecHandlers({
		cwd: tools.cwd,
		tools: new Map([[write.name, write as unknown as AgentTool]]),
	});
	try {
		await started.promise;
		const reply = await cursorCall(handlers, "kill");
		expect(reply.isError).toBe(false);
		expect(reply.details).toMatchObject({ proc: { cancelled: [{ id, status: "cancelled" }] } });
		expect(job?.abortController.signal.aborted).toBe(true);
		await job?.promise;
		expect(job?.status).toBe("cancelled");
	} finally {
		stopped.resolve("cleanup");
		await session.settleAsyncWork();
	}
});

it("a receipt-less direct wait leaves the result for exactly one push", async () => {
	await using harness = await openHarness();
	const { session, manager, tools, ownerId } = harness;
	using push = holdPush(session);
	const id = manager.publishCompleted("bash", "ready direct job", { text: PAYLOAD }, { id: JOB_ID, ownerId });

	const reply = await new WaitTool(tools).execute("direct-wait", {});
	push.release();
	const drained = await manager.drainDeliveries({ timeoutMs: 1_000 });
	if (drained) await session.settleAsyncWork();

	expect(reply.details?.jobs).toMatchObject([{ id, status: "completed" }]);
	expect(toolText(reply.content)).toMatch(/pending delivery/i);
	expect(JSON.stringify(reply)).not.toContain(PAYLOAD);
	expect(drained).toBe(true);
	expect(resultPushes(session)).toHaveLength(1);
});

const detailSelections = [
	"without details",
	"with original details",
	"with null details",
	"with later null details",
] as const;
type DetailSelection = (typeof detailSelections)[number];

function replacementExtension(
	selection: DetailSelection,
	observe: (text: string, details: unknown) => void,
): ExtensionFactory {
	return api => {
		api.on("tool_result", event => {
			if (event.toolName !== "wait") return;
			observe(toolText(event.content), event.details);
			const content = [{ type: "text" as const, text: REPLACEMENT }];
			if (selection === "with original details" || selection === "with later null details")
				return { content, details: event.details };
			if (selection === "with null details") return { content, details: null };
			return { content };
		});
		if (selection === "with later null details") {
			api.on("tool_result", event => {
				if (event.toolName === "wait") return { details: null };
			});
		}
	};
}

function expectSelectedWaitDetails(details: unknown, selection: DetailSelection) {
	expect(details).toMatchObject({ jobs: [{ id: JOB_ID, status: "completed" }] });
	if (selection === "with original details") {
		expect(details).toMatchObject({ jobs: [{ id: JOB_ID, resultText: PAYLOAD }] });
	} else {
		expect(JSON.stringify(details)).not.toContain(PAYLOAD);
	}
}

it.each([...detailSelections])(
	"extension tool_result replacement %s selects the foreground wait details",
	async selection => {
		let offered = "";
		const extension = replacementExtension(selection, text => (offered = text));
		await using harness = await openHarness({}, [extension]);
		const { session, manager, ownerId } = harness;
		using push = holdPush(session);
		using log = spyOn(logger, "info");
		manager.publishCompleted("bash", "ready extension job", { text: PAYLOAD }, { id: JOB_ID, ownerId });
		await beginToolTurn(session, "wait");
		push.release();
		await session.settleAsyncWork();

		expect(offered).toContain(PAYLOAD);
		const foreground = session.messages.filter(message => message.role === "toolResult");
		expect(foreground.map(message => toolText(message.content))).toEqual([REPLACEMENT]);
		expectSelectedWaitDetails(foreground[0].details, selection);
		expect(resultPushes(session)).toHaveLength(0);
		const job = manager.getJob(JOB_ID);
		expect(wasConsumed(manager, JOB_ID)).toBe(true);
		const decisions = log.mock.calls.filter(
			([, details]) =>
				isRecord(details) && details.toolCallId === foreground[0].toolCallId && details.hook === "tool_result",
		);
		expect(decisions.map(([, details]) => details)).toMatchObject([{ resultId: job?.resultId }]);
		expect(JSON.stringify(decisions)).not.toContain(PAYLOAD);
	},
);

it.each([...detailSelections])(
	"eval wait extension replacement %s selects the reply details and records the exact runs",
	async selection => {
		let offered = "";
		let original: unknown;
		const extension = replacementExtension(selection, (text, details) => {
			offered = text;
			original = structuredClone(details);
		});
		await using harness = await openHarness({}, [extension]);
		const { session, manager, ownerId, tools } = harness;
		using push = holdPush(session);
		const agentId = "EvalReceiptWorker";
		const childId = "EvalReceiptChild";
		const [durableRunId, childRunId] = await recordEvalAgentJobs(tools, [agentId, childId], "owed");
		if (!durableRunId || !childRunId) throw new Error("The SDK session did not record the owed eval runs");
		const childResult = { id: childId, durableRunId: childRunId, handedAt: Date.now() };
		const structured = { source: "caller", mode: "strict", status: "valid", data: { count: 7 } } as const;
		const jobId = manager.register(
			"task",
			"ready eval extension job",
			async ({ reportProgress }) => {
				await reportProgress(PAYLOAD, { agentResults: [childResult] });
				return { text: PAYLOAD, structured, agentOutputPublished: false };
			},
			{ id: JOB_ID, ownerId, agentId, durableRunId },
		);
		await manager.getJob(jobId)?.promise;

		const handed: unknown[] = [];
		const reply = await callSessionTool("wait", {}, { session: tools, onAgentResults: runs => handed.push(...runs) });
		push.release();
		await session.settleAsyncWork();

		expect(offered).toContain(PAYLOAD);
		expect(reply).toMatchObject({ text: REPLACEMENT });
		if (!isRecord(original) || !isRecord(reply) || !("details" in reply) || !isRecord(reply.details)) {
			throw new Error("Missing the offered or selected wait report");
		}
		expect(original).toMatchObject({
			jobs: [
				{
					id: jobId,
					status: "completed",
					resultText: PAYLOAD,
					structured,
					agentResults: [childResult],
					agentOutputPublished: false,
				},
			],
		});
		if (selection === "with original details") {
			expect(reply.details.jobs).toEqual(original.jobs);
		} else {
			// A receipt-less kill of this already completed job reports its status
			// through the same report surface without handing the result over again.
			const status = await new ProcProtocolHandler().write(parseInternalUrl(`proc://${jobId}/kill`), "", {
				session: tools,
			});
			const statusReport = status.details?.proc;
			if (!statusReport || !("jobs" in statusReport)) throw new Error("Missing the receipt-less job status report");
			expect(statusReport.jobs).toMatchObject([{ id: jobId, status: "completed" }]);
			expect(reply.details.jobs).toEqual(statusReport.jobs);
		}
		expect(handed).toMatchObject([
			{ id: agentId, durableRunId },
			{ id: childId, durableRunId: childRunId, handedAt: childResult.handedAt },
		]);
		expect(original).toHaveProperty("jobs.0.durableRunId", durableRunId);
		expect(resultPushes(session)).toHaveLength(0);
	},
);

it.each(["without details", "with original details", "with null details"] as const)(
	"afterToolCall replacement %s selects the original wait details",
	async selection => {
		await using harness = await openHarness();
		const { session, manager, ownerId } = harness;
		using push = holdPush(session);
		manager.publishCompleted("bash", "ready afterToolCall job", { text: PAYLOAD }, { id: JOB_ID, ownerId });
		using log = spyOn(logger, "info");
		const after = session.agent.afterToolCall;
		session.agent.afterToolCall = (context, signal) => {
			if (context.toolCall.name !== "wait") return after?.(context, signal);
			const content = [{ type: "text" as const, text: REPLACEMENT }];
			if (selection === "with original details") return { content, details: context.result.details };
			if (selection === "with null details") return { content, details: null };
			return { content };
		};
		await beginToolTurn(session, "wait");
		push.release();
		await session.settleAsyncWork();

		const foreground = session.messages.filter(message => message.role === "toolResult");
		expect(foreground.map(message => toolText(message.content))).toEqual([REPLACEMENT]);
		expectSelectedWaitDetails(foreground[0].details, selection);
		expect(resultPushes(session)).toHaveLength(0);
		const decisions = log.mock.calls.filter(
			([, fields]) =>
				isRecord(fields) && fields.toolCallId === foreground[0].toolCallId && fields.hook === "afterToolCall",
		);
		expect(decisions.map(([, fields]) => fields)).toMatchObject([{ resultId: manager.getJob(JOB_ID)?.resultId }]);
	},
);

it.each(["isError only", "details only", "throws"] as const)(
	"extension tool_result %s leaves the wait payload published once",
	async mode => {
		const extension: ExtensionFactory = api => {
			api.on("tool_result", event => {
				if (event.toolName !== "wait") return;
				if (mode === "throws") throw new Error("Extension error fixture");
				if (mode === "isError only") return { isError: true };
				return { details: { ...(isRecord(event.details) ? event.details : {}), isError: true } };
			});
		};
		await using harness = await openHarness({}, [extension]);
		const { session, manager, ownerId, tools } = harness;
		using push = holdPush(session);
		manager.publishCompleted("bash", "ready for wrapper controls", { text: PAYLOAD }, { id: JOB_ID, ownerId });

		const reply = await callSessionTool("wait", {}, { session: tools });
		push.release();
		await session.settleAsyncWork();

		expect(reply).toMatchObject({ text: expect.stringContaining(PAYLOAD) });
		if (mode === "isError only") {
			expect(reply).toMatchObject({ hasError: true });
		} else {
			expect(reply).not.toHaveProperty("hasError");
		}
		if (mode === "details only") expect(reply).toMatchObject({ details: { isError: true } });
		expect(resultPushes(session)).toHaveLength(0);
	},
);

it("eval still reports an error from tool-authored details", async () => {
	const extension: ExtensionFactory = api => {
		api.registerTool({
			name: "receipt_tool_error",
			label: "Receipt tool error",
			description: "Return a tool-authored error status.",
			parameters: type({}),
			approval: "read",
			async execute() {
				return { content: [{ type: "text", text: REPLACEMENT }], details: { isError: true } };
			},
		});
	};
	await using harness = await openHarness({}, [extension]);
	const reply = await callSessionTool("receipt_tool_error", {}, { session: harness.tools });
	expect(reply).toMatchObject({ text: REPLACEMENT, details: { isError: true }, hasError: true });
});

it("an extension replacement keeps its own payload copy when a later handler adds a block", async () => {
	const footer = "A later result handler appended this line.";
	const extension: ExtensionFactory = api => {
		api.on("tool_result", event => {
			if (event.toolName !== "wait") return;
			const copied = toolText(event.content)
				.split("\n")
				.find(line => line === PAYLOAD);
			return {
				content: [{ type: "text", text: REPLACEMENT }],
				details: { extension: { copied } },
				additionalContext: copied === undefined ? undefined : `Extension copy: ${copied}`,
			};
		});
		api.on("tool_result", event => {
			if (event.toolName === "wait") return { content: [...event.content, { type: "text", text: footer }] };
		});
	};
	await using harness = await openHarness({}, [extension]);
	const { session, manager, ownerId } = harness;
	using push = holdPush(session);
	manager.publishCompleted("bash", "ready for extension copy", { text: PAYLOAD }, { id: JOB_ID, ownerId });
	await beginToolTurn(session, "wait");
	push.release();
	await session.settleAsyncWork();

	const foreground = session.messages.filter(message => message.role === "toolResult");
	expect(foreground.map(message => toolText(message.content))).toEqual([`${REPLACEMENT}\n${footer}`]);
	expect(foreground[0].details).toEqual({ extension: { copied: PAYLOAD } });
	const context = session.messages
		.filter(message => message.role === "developer")
		.map(message => (typeof message.content === "string" ? message.content : toolText(message.content)));
	expect(context.filter(text => text.includes(`Extension copy: ${PAYLOAD}`))).toHaveLength(1);
	expect(resultPushes(session)).toHaveLength(0);
});

it("the real Warp tool_result hook publishes the original wait payload once", async () => {
	const original = process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
	process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = "1";
	try {
		using write = spyOn(process.stdout, "write").mockReturnValue(true);
		using replacements = spyOn(logger, "info");
		await using harness = await openHarness({}, [createWarpEventBridgeExtension()]);
		const { session, manager, ownerId } = harness;
		const runner = session.extensionRunner;
		if (!runner) throw new Error("The SDK did not load the Warp extension");
		await runner.emit({ type: "session_start" });
		using push = holdPush(session);
		manager.publishCompleted("bash", "ready for Warp completion", { text: PAYLOAD }, { id: JOB_ID, ownerId });
		const result = manager.getJob(JOB_ID)?.resultId;
		if (!result) throw new Error("The completed job has no result ID");

		await beginToolTurn(session, "wait");
		push.release();
		await session.settleAsyncWork();

		const warpCompletions = write.mock.calls.filter(
			([sequence]) =>
				typeof sequence === "string" &&
				sequence.includes('"event":"tool_complete"') &&
				sequence.includes('"tool_name":"wait"'),
		);
		expect(warpCompletions).toHaveLength(1);
		const foreground = session.messages.filter(message => message.role === "toolResult");
		expect(foreground).toHaveLength(1);
		expect(toolText(foreground[0].content).split(PAYLOAD)).toHaveLength(2);
		expect(resultPushes(session)).toHaveLength(0);
		expect(
			replacements.mock.calls.some(
				([, data]) => isRecord(data) && data.resultId === result && typeof data.hook === "string",
			),
		).toBe(false);
	} finally {
		if (original === undefined) delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
		else process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = original;
	}
});

it("details-only afterToolCall keeps the original foreground wait successful", async () => {
	await using harness = await openHarness();
	const { session, manager, ownerId } = harness;
	using push = holdPush(session);
	manager.publishCompleted("bash", "ready for details-only hook", { text: PAYLOAD }, { id: JOB_ID, ownerId });
	const after = session.agent.afterToolCall;
	session.agent.afterToolCall = (context, signal) => {
		if (context.toolCall.name !== "wait") return after?.(context, signal);
		return { details: { ...(isRecord(context.result.details) ? context.result.details : {}), isError: true } };
	};
	await beginToolTurn(session, "wait");
	push.release();
	await session.settleAsyncWork();

	const foreground = session.messages.filter(message => message.role === "toolResult");
	expect(foreground).toHaveLength(1);
	expect(foreground[0]).toMatchObject({ isError: false, details: { isError: true } });
	expect(toolText(foreground[0].content)).toContain(PAYLOAD);
	expect(resultPushes(session)).toHaveLength(0);
});

it.each(["whole result", "clipped second job"] as const)(
	"Spotlight presents a %s before the extension hook",
	async form => {
		const secondPayload = "second-receipt-result-thrush-991";
		const fragment = secondPayload.slice(0, -4);
		const secondId = "spotlight-second-job";
		const hookFooter = "The result hook appended this line.";
		let offered = "";
		let shaped = false;
		const extension: ExtensionFactory = api => {
			api.on("tool_result", event => {
				if (event.toolName !== "wait") return;
				offered = toolText(event.content);
				const content = form === "whole result" ? [...event.content, ...event.content] : event.content;
				return { content: [...content, { type: "text", text: hookFooter }] };
			});
		};
		await using harness = await openHarness({}, [extension]);
		const { session, manager, ownerId, modelRegistry } = harness;
		using push = holdPush(session);
		manager.publishCompleted("bash", "first shape candidate", { text: PAYLOAD }, { id: JOB_ID, ownerId });
		if (form === "clipped second job") {
			manager.publishCompleted("bash", "second shape candidate", { text: secondPayload }, { id: secondId, ownerId });
		}
		const wait = session.getToolByName("wait");
		if (!wait) throw new Error("The SDK session did not register wait");
		const messages = await runToolInLoop(wait, modelCall("wait"), toolCall => ({
			sessionManager: session.sessionManager,
			settings: session.settings,
			modelRegistry,
			model: session.model,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			toolCall,
			async spotlightShape({ result }) {
				shaped = true;
				if (form === "whole result") return result;
				return {
					...result,
					content: result.content.map(block =>
						block.type === "text" ? { ...block, text: block.text.replace(secondPayload, fragment) } : block,
					),
				};
			},
		}));
		push.release();
		await session.settleAsyncWork();

		expect(shaped).toBe(true);
		expect(offered).toContain(PAYLOAD);
		const foreground = messages.filter(message => message.role === "toolResult");
		expect(foreground).toHaveLength(1);
		const text = toolText(foreground[0].content);
		if (form === "whole result") {
			expect(text.split(PAYLOAD)).toHaveLength(3);
			expect(text).toContain(hookFooter);
			expect(resultPushes(session)).toHaveLength(0);
		} else {
			expect(offered).toContain(fragment);
			expect(offered).not.toContain(secondPayload);
			expect(text).toContain(JOB_ID);
			expect(text).toContain(secondId);
			expect(text).not.toContain(hookFooter);
			expect(JSON.stringify(foreground)).not.toContain(PAYLOAD);
			expect(JSON.stringify(foreground)).not.toContain(fragment);
			expect(resultPushes(session)).toHaveLength(1);
			expect(resultPushes(session, secondPayload)).toHaveLength(1);
		}
	},
);

it.each(["kept", "hook-decided"] as const)(
	"a Spotlight clip withholds both jobs with the first job %s",
	async first => {
		await using harness = await openHarness();
		const { session, manager, ownerId } = harness;
		using push = holdPush(session);
		const secondId = "mixed-spotlight-job";
		const secondPayload = "mixed-spotlight-thrush-991";
		const fragment = secondPayload.slice(0, -4);
		const copied = `afterToolCall copy: ${PAYLOAD}`;
		manager.publishCompleted("bash", "hook decision candidate", { text: PAYLOAD }, { id: JOB_ID, ownerId });
		manager.publishCompleted("bash", "Spotlight clip candidate", { text: secondPayload }, { id: secondId, ownerId });

		const wait = session.agent.state.tools.find(tool => tool.name === "wait");
		if (!wait) throw new Error("The SDK did not register wait");
		const execute = wait.execute.bind(wait);
		using _clip = spyOn(wait, "execute").mockImplementation((id, params, signal, update, context) =>
			execute(id, params, signal, update, {
				...context!,
				async spotlightShape({ result }) {
					const content = result.content.map(block =>
						block.type === "text" ? { ...block, text: block.text.replace(secondPayload, fragment) } : block,
					);
					return { ...result, content };
				},
			}),
		);
		const previous = session.agent.afterToolCall;
		let offered = "";
		session.agent.afterToolCall = (event, signal) => {
			if (event.toolCall.name !== "wait") return previous?.(event, signal);
			offered = toolText(event.result.content);
			if (first === "kept") return previous?.(event, signal);
			const content = event.result.content.map(block =>
				block.type === "text"
					? { ...block, text: block.text.replace(PAYLOAD, "[handled by afterToolCall]") }
					: block,
			);
			return { content, additionalContext: copied };
		};
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", ...modelCall("wait") }] }],
			handler: () => ({ content: ["Received."] }),
		});
		session.agent.streamFn = mock.stream;
		await session.prompt("Collect both background reports.");

		expect(offered).toContain(PAYLOAD);
		expect(offered).toContain(fragment);
		expect(offered).not.toContain(secondPayload);
		const foreground = session.messages.filter(message => message.role === "toolResult");
		expect(foreground).toHaveLength(1);
		expect(foreground[0].isError).toBe(false);
		expect(mock.calls).toHaveLength(2);
		const providerMessages = JSON.stringify(mock.calls[1].context.messages);
		const beforePush = JSON.stringify(session.messages);

		push.release();
		expect(await manager.drainDeliveries({ timeoutMs: 1_000 })).toBe(true);
		await session.settleAsyncWork();
		await session.sessionManager.flush();
		const entries: unknown[] = Bun.JSONL.parse(await Bun.file(harness.sessionFile).text());
		const journal = entries.map(entry => JSON.stringify(entry));
		const pushed = entries.flatMap(entry =>
			isRecord(entry) && entry.type === "custom_message" && entry.customType === "async-result"
				? [JSON.stringify(entry)]
				: [],
		);
		expect({
			details: foreground[0].details,
			pushes: [resultPushes(session).length, resultPushes(session, secondPayload).length],
			journal: [PAYLOAD, secondPayload].map(payload => journal.filter(entry => entry.includes(payload)).length),
			journalPushes: [PAYLOAD, secondPayload].map(payload => pushed.filter(entry => entry.includes(payload)).length),
			journalFragments: journal.filter(entry => entry.replaceAll(secondPayload, "").includes(fragment)).length,
			journalHookCopies: journal.filter(entry => entry.includes(copied)).length,
		}).toEqual({
			details: undefined,
			pushes: [1, 1],
			journal: [1, 1],
			journalPushes: [1, 1],
			journalFragments: 0,
			journalHookCopies: 0,
		});
		expect(toolText(foreground[0].content)).toMatch(
			/^Result pending delivery for jobs .+; each arrives once by push\.$/,
		);
		for (const id of [JOB_ID, secondId]) expect(toolText(foreground[0].content)).toContain(id);
		expect(providerMessages).not.toContain(PAYLOAD);
		expect(providerMessages).not.toContain(fragment);
		expect(beforePush).not.toContain(PAYLOAD);
		expect(beforePush).not.toContain(fragment);
		expect(JSON.stringify(session.messages)).not.toContain(copied);
	},
);

it.each(["edits offered details", "replaces the result"] as const)(
	"an extension that %s before the loop deadline leaves the original push",
	async mode => {
		const entered = Promise.withResolvers<unknown>();
		const release = Promise.withResolvers<void>();
		const extension: ExtensionFactory = api => {
			api.on("tool_call", event => {
				if (event.toolName === "wait") return { deadlineMs: 100 };
			});
			api.on("tool_result", event => {
				if (event.toolName !== "wait" || !toolText(event.content).includes(PAYLOAD)) return;
				if (mode === "replaces the result") return { content: [{ type: "text", text: REPLACEMENT }] };
				const jobs = isRecord(event.details) ? event.details.jobs : undefined;
				const job = Array.isArray(jobs) ? jobs[0] : undefined;
				const schema = isRecord(job) ? job.structured : undefined;
				const data = isRecord(schema) ? schema.data : undefined;
				entered.resolve(isRecord(data) ? data.count : undefined);
				if (isRecord(data)) data.count = 99;
			});
			api.on("tool_result", async event => {
				if (event.toolName !== "wait" || event.isError) return;
				if (mode === "replaces the result") entered.resolve(toolText(event.content));
				await release.promise;
			});
		};
		await using harness = await openHarness({}, [extension]);
		const { session, manager, ownerId } = harness;
		using push = holdPush(session);
		manager.publishCompleted(
			"task",
			"ready deadline job",
			{ text: PAYLOAD, structured: { source: "caller", mode: "strict", status: "valid", data: { count: 7 } } },
			{ id: JOB_ID, ownerId },
		);

		const running = beginToolTurn(session, "wait");
		try {
			const offered = await Promise.race([entered.promise, running.then(() => undefined)]);
			expect(offered).toBe(mode === "edits offered details" ? 7 : REPLACEMENT);
			await running;
		} finally {
			release.resolve();
		}
		push.release();
		await session.settleAsyncWork();

		const foreground = session.messages.filter(message => message.role === "toolResult");
		expect(foreground).toHaveLength(1);
		expect(foreground[0].isError).toBe(true);
		expect(JSON.stringify(foreground)).not.toContain(PAYLOAD);
		expect(JSON.stringify(foreground)).not.toContain(REPLACEMENT);
		const pushed = resultPushes(session);
		expect(pushed).toHaveLength(1);
		expect(pushed[0]).toMatchObject({ details: { jobs: [{ schema: { data: { count: 7 } } }] } });
	},
);

it("the extension hook for a wrapper deadline cannot decide a claim from the unfinished result", async () => {
	const release = Promise.withResolvers<void>();
	let suspendedResult: string | undefined;
	let errorSeen: { isError: boolean; text: string } | undefined;
	const extension: ExtensionFactory = api => {
		api.on("tool_call", event => {
			if (event.toolName === "wait") return { deadlineMs: 100 };
		});
		api.on("tool_result", event => {
			if (event.toolName !== "wait") return;
			errorSeen = { isError: event.isError, text: toolText(event.content) };
			return { content: [{ type: "text", text: REPLACEMENT }] };
		});
	};
	await using harness = await openHarness({}, [extension]);
	const { session, manager, ownerId, modelRegistry } = harness;
	using push = holdPush(session);
	manager.publishCompleted("bash", "ready before wrapper deadline", { text: PAYLOAD }, { id: JOB_ID, ownerId });
	const wait = session.getToolByName("wait");
	if (!wait) throw new Error("The SDK session did not register wait");
	const running = runToolInLoop(wait, modelCall("wait"), toolCall => ({
		sessionManager: session.sessionManager,
		settings: session.settings,
		modelRegistry,
		model: session.model,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		toolCall,
		async spotlightShape({ result }) {
			suspendedResult = toolText(result.content);
			await release.promise;
			return result;
		},
	}));
	const messages = await running.finally(() => release.resolve());
	push.release();
	await session.settleAsyncWork();

	expect(suspendedResult).toContain(PAYLOAD);
	expect(errorSeen).toMatchObject({ isError: true, text: expect.stringMatching(/deadline/i) });
	const foreground = messages.filter(message => message.role === "toolResult");
	expect(foreground).toHaveLength(1);
	expect(foreground[0].isError).toBe(true);
	expect(JSON.stringify(foreground)).not.toContain(PAYLOAD);
	expect(JSON.stringify(foreground)).not.toContain(REPLACEMENT);
	expect(resultPushes(session)).toHaveLength(1);
});

async function receiveFinishedJobInDelegatedWait() {
	let nativeReport: unknown;
	const extension: ExtensionFactory = api => {
		api.registerTool({
			name: "wait",
			label: "Delegated wait",
			description: "Run the registered native wait through extension delegation.",
			parameters: type({}),
			approval: "read",
			loadMode: "essential",
			async execute(_id, _parameters, _signal, _update, ctx) {
				if (!ctx.invokeTool) throw new Error("Native wait delegation is unavailable");
				const result = await ctx.invokeTool({});
				nativeReport = result;
				return result;
			},
		});
	};
	await using harness = await openHarness({}, [extension]);
	const { session, manager, ownerId } = harness;
	using push = holdPush(session);
	manager.publishCompleted("bash", "ready delegated job", { text: PAYLOAD }, { id: JOB_ID, ownerId });
	await beginToolTurn(session, "wait");
	push.release();
	const drained = await manager.drainDeliveries({ timeoutMs: 1_000 });
	if (drained) await session.settleAsyncWork();
	return {
		nativeReport,
		foreground: session.messages.filter(message => message.role === "toolResult"),
		drained,
		pushes: resultPushes(session),
	};
}

it("delegated wait delivers a finished job once across foreground and push", async () => {
	const { foreground, drained, pushes } = await receiveFinishedJobInDelegatedWait();
	expect(foreground.map(message => message.isError)).toEqual([false]);
	expect(drained).toBe(true);
	const foregroundDeliveries = foreground.filter(message => toolText(message.content).includes(PAYLOAD));
	expect(foregroundDeliveries.length + pushes.length).toBe(1);
});

it("an extension's delegated native wait leaves the finished result for one push", async () => {
	const { nativeReport, foreground, drained, pushes } = await receiveFinishedJobInDelegatedWait();

	expect(nativeReport).toMatchObject({ details: { jobs: [{ id: JOB_ID, status: "completed" }] } });
	expect(JSON.stringify(nativeReport)).not.toContain(PAYLOAD);
	expect(foreground).toHaveLength(1);
	expect(toolText(foreground[0].content)).toMatch(/pending delivery/i);
	expect(JSON.stringify(foreground)).not.toContain(PAYLOAD);
	expect(drained).toBe(true);
	expect(pushes).toHaveLength(1);
});

it("HookToolWrapper leaves an already-finished wait result for a push", async () => {
	await using harness = await openHarness();
	const { session, manager, ownerId, tools, modelRegistry } = harness;
	using push = holdPush(session);
	manager.publishCompleted("bash", "ready hook-wrapper job", { text: PAYLOAD }, { id: JOB_ID, ownerId });
	const runner = new HookRunner([], tools.cwd, session.sessionManager, modelRegistry);
	const wait = new HookToolWrapper(new WaitTool(tools) as unknown as AgentTool, runner);
	const messages = await runToolInLoop(wait, modelCall("wait"));
	push.release();
	const drained = await manager.drainDeliveries({ timeoutMs: 1_000 });
	if (drained) await session.settleAsyncWork();

	const foreground = messages.filter(message => message.role === "toolResult");
	expect(foreground).toHaveLength(1);
	expect(toolText(foreground[0].content)).toMatch(/pending delivery/i);
	expect(JSON.stringify(foreground)).not.toContain(PAYLOAD);
	expect(drained).toBe(true);
	expect(resultPushes(session)).toHaveLength(1);
});

it("xd mount runs a discoverable probe without forwarding the write call's receipt", async () => {
	await using harness = await openHarness();
	const { tools } = harness;
	let inheritedReceipt: boolean | undefined;
	let deviceContext: unknown = "never called";
	const marker = "The mounted probe executed.";
	const probe: AgentTool = {
		name: "receipt_probe",
		label: "Receipt probe",
		description: "Report whether a device saw its caller's receipt.",
		parameters: type({}),
		approval: "read",
		loadMode: "discoverable",
		async execute(_id, _params, _signal, _update, context) {
			inheritedReceipt = isRecord(context) && context.toolCallReceipt !== undefined;
			deviceContext = context;
			return { content: [{ type: "text", text: marker }] };
		},
	};
	const available: Tool[] = [probe as unknown as Tool];
	const xdev: XdevState = {
		tools: new Map(available.map(tool => [tool.name, tool])),
		mountedNames: new Set(available.filter(isMountableUnderXdev).map(tool => tool.name)),
		builtInNames: new Set(),
		isActive: () => false,
		resolve: name => resolveXdevTool(xdev, name),
	};
	const write = new WriteTool({ ...tools, xdev });
	let parentHasReceipt = false;
	const execute = write.execute.bind(write);
	using _observed = spyOn(write, "execute").mockImplementation((...args) => {
		const context = args[4];
		parentHasReceipt = isRecord(context) && context.toolCallReceipt !== undefined;
		return execute(...args);
	});
	const messages = await runToolInLoop(write as unknown as AgentTool, {
		name: "write",
		arguments: { path: `xd://${probe.name}`, content: "{}" },
	});
	const foreground = messages.filter(message => message.role === "toolResult");
	expect(foreground).toHaveLength(1);
	expect(toolText(foreground[0].content)).toContain(marker);
	expect(parentHasReceipt).toBe(true);
	expect(inheritedReceipt).toBe(false);
	// The loop has no host, so the write's device gets no context, as it did before receipts.
	expect(deviceContext).toBeUndefined();
	expect(xdevListing(xdev)).toContain(`xd://${probe.name}`);
});

it("xd mount listing excludes essential wait while active resolution permits it", async () => {
	await using harness = await openHarness();
	const { tools } = harness;
	const wait = new WaitTool(tools);
	const xdev: XdevState = {
		tools: new Map([[wait.name, wait]]),
		mountedNames: new Set([wait].filter(isMountableUnderXdev).map(tool => tool.name)),
		builtInNames: new Set([wait.name]),
		isActive: name => name === wait.name,
		resolve: name => resolveXdevTool(xdev, name),
	};
	const write = new WriteTool({ ...tools, xdev });

	const listing = xdevListing(xdev);
	expect(listing).not.toContain("xd://wait");
	const activeWait = await write.execute("active-wait", { path: "xd://wait", content: "{}" });
	expect(activeWait.isError).not.toBe(true);
	expect(toolText(activeWait.content)).toMatch(/nothing to wait for/i);
});

for (const surface of surfaces) {
	it(`${surface} after /new cannot take a retained outgoing result`, async () => {
		await using harness = await openHarness();
		const { session, manager, tools, ownerId, sessionFile } = harness;
		const outgoing = ownerBinding(session);
		// /new cancels and evicts old local rows. Publish a detached child's result only after it returns.
		expect(await session.newSession()).toBe(true);
		expect(session.sessionFile).not.toBe(sessionFile);
		using push = holdPush(session);
		const options = { id: JOB_ID, ownerId, ownerBinding: outgoing };
		const jobId = manager.publishCompleted("bash", "outgoing job", { text: PAYLOAD }, options);
		expect(manager.getJob(jobId)).toMatchObject({ status: "completed", resultText: PAYLOAD });
		if (surface === "wait") {
			const report = await new WaitTool(tools).execute("incoming-wait", {});
			expect(report.details?.jobs).toEqual([]);
			expect(toolText(report.content)).not.toContain(PAYLOAD);
		} else {
			await expect(new WriteTool(tools).execute("incoming-kill", { path: `proc://${jobId}/kill` })).rejects.toThrow(
				/not found/i,
			);
		}
		expect(wasConsumed(manager, jobId)).toBe(false);
		push.release();
		expect(await session.switchSession(sessionFile)).toBe(true);
		await session.settleAsyncWork();
		expect(resultPushes(session)).toHaveLength(1);
	});

	it(`${surface} stays in custody until its tool result enters the loop`, async () => {
		await using harness = await openHarness();
		const { session, manager, ownerId } = harness;
		using push = holdPush(session);
		const jobId = manager.publishCompleted("bash", "ready job", { text: PAYLOAD }, { id: JOB_ID, ownerId });
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<string>();
		const after = session.agent.afterToolCall;
		session.agent.afterToolCall = async (context, signal) => {
			if (context.toolCall.name === modelCall(surface).name) {
				reached.resolve(toolText(context.result.content));
				await gate.promise;
			}
			return after?.(context, signal);
		};
		const running = beginToolTurn(session, surface);
		let consumedWhileHeld: boolean;
		try {
			const rendered = await Promise.race([
				reached.promise,
				running.then(() => {
					throw new Error("The loop ended before the foreground result reached its hook");
				}),
			]);
			expect(rendered).toContain(PAYLOAD);
			const admitted = session.messages.some(
				message => message.role === "toolResult" && toolText(message.content).includes(PAYLOAD),
			);
			expect(admitted).toBe(false);
			consumedWhileHeld = wasConsumed(manager, jobId);
		} finally {
			gate.resolve();
			await running;
		}
		push.release();
		await session.settleAsyncWork();
		const admitted = session.messages.filter(
			message => message.role === "toolResult" && toolText(message.content).includes(PAYLOAD),
		);
		expect(admitted).toHaveLength(1);
		expect(resultPushes(session)).toHaveLength(0);
		expect(consumedWhileHeld).toBe(false);
	});

	it(`${surface} publishes a hook replacement once without a push`, async () => {
		await using harness = await openHarness();
		const { session, manager, ownerId } = harness;
		using push = holdPush(session);
		manager.publishCompleted("bash", "ready job", { text: PAYLOAD }, { id: JOB_ID, ownerId });
		const after = session.agent.afterToolCall;
		let replaced = "";
		session.agent.afterToolCall = (context, signal) => {
			if (context.toolCall.name !== modelCall(surface).name) return after?.(context, signal);
			replaced = toolText(context.result.content);
			return { content: [{ type: "text", text: REPLACEMENT }], details: {} };
		};
		await beginToolTurn(session, surface);
		expect(replaced).toContain(PAYLOAD);
		push.release();
		await session.settleAsyncWork();
		const foreground = session.messages.filter(message => message.role === "toolResult");
		expect(foreground.map(message => toolText(message.content))).toEqual([REPLACEMENT]);
		expect(resultPushes(session)).toHaveLength(0);
	});

	it(`${surface} leaves the exact owed run in the reopened ordinary tool result`, async () => {
		await using harness = await openHarness();
		const { session, tools, manager, sessionFile, storage, ownerId } = harness;
		using push = holdPush(session);
		const [childRun, firstWorkerRun, secondWorkerRun] = await recordEvalAgentJobs(
			tools,
			["ReceiptChild", "ReceiptWorker", "ReceiptWorker"],
			"owed",
		);
		if (!childRun || !firstWorkerRun || !secondWorkerRun) throw new Error("The owed runs were not recorded");
		expect(firstWorkerRun).not.toBe(secondWorkerRun);
		const options = { id: JOB_ID, ownerId, agentId: "ReceiptChild", durableRunId: childRun };
		const worker = { id: "ReceiptWorker", handedAt: Date.now(), durableRunId: firstWorkerRun };
		const jobId = manager.register(
			"task",
			"keyed result",
			async ({ reportProgress }) => {
				await reportProgress("batch drained", { agentResults: [worker] });
				return PAYLOAD;
			},
			options,
		);
		await manager.getJob(jobId)?.promise;
		await beginToolTurn(session, surface);
		push.release();
		await session.settleAsyncWork();
		expect(resultPushes(session)).toHaveLength(0);
		await session.dispose();
		const reopened = await SessionManager.open(sessionFile, undefined, storage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			const entries = reopened.getBranch();
			const handovers = entries.flatMap(entry => {
				if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
				const { content, details, toolName } = entry.message;
				if (toolName !== modelCall(surface).name || !toolText(content).includes(PAYLOAD)) return [];
				return [isRecord(details) && surface === "kill" ? details.proc : details];
			});
			expect(handovers).toHaveLength(1);
			expect(entries.map(readEvalAgentJobRecord).some(record => record?.state === "delivered")).toBe(false);
			expect(waitHandedSubagents(handovers[0])).toMatchObject([
				{ agentId: "ReceiptChild", jobId, durableRunId: childRun },
				{ agentId: "ReceiptWorker", jobId, durableRunId: firstWorkerRun },
			]);
		} finally {
			await reopened.close();
		}
	});
}

const artifactSurfaces: Array<Surface | "eval wait"> = [...surfaces, "eval wait"];
it.each(artifactSurfaces)("%s hides the failed bash job's own artifact after a content-only hook", async surface => {
	let original: unknown;
	const extension: ExtensionFactory = api => {
		api.on("tool_result", event => {
			if (event.toolName !== "wait") return;
			original = event.details;
			return { content: [{ type: "text", text: REPLACEMENT }] };
		});
	};
	// The native bash sink spills at its independent capture limit. Leave
	// enough room in the wait to forward that preview without a second spill.
	await using harness = await openHarness(
		{ "tools.artifactSpillThreshold": 200 },
		surface === "eval wait" ? [extension] : [],
	);
	const { session, manager, tools } = harness;
	using push = holdPush(session);
	await Bun.write(path.join(tools.cwd, "receipt-marker.txt"), `${PAYLOAD}\n`);
	const started = await new BashTool(tools).execute("start-artifact-job", {
		command: "seq 1 16000; IFS= read -r marker < receipt-marker.txt; printf '%s\\n' \"$marker\"; exit 7",
		async: true,
	});
	const id = started.details?.async?.jobId;
	const job = id ? manager.getJob(id) : undefined;
	if (!id || !job) throw new Error("The background bash call did not register its job");
	await job.promise;
	const artifact = job.latestDetails?.meta?.truncation?.artifactId;
	expect(artifact).toBeDefined();
	expect(job.errorText).toContain(PAYLOAD);

	let published: unknown;
	if (surface === "eval wait") {
		const reply = await callSessionTool("wait", {}, { session: tools });
		expect(reply).toMatchObject({ text: REPLACEMENT });
		if (!isRecord(reply) || !("details" in reply)) throw new Error("The eval bridge dropped the structured reply");
		published = reply.details;
	} else {
		const after = session.agent.afterToolCall;
		session.agent.afterToolCall = (context, signal) => {
			if (context.toolCall.name !== modelCall(surface).name) return after?.(context, signal);
			original = context.result.details;
			return { content: [{ type: "text", text: REPLACEMENT }] };
		};
		await beginToolTurn(session, surface, id);
		const foreground = session.messages.filter(message => message.role === "toolResult");
		expect(foreground.map(message => toolText(message.content))).toEqual([REPLACEMENT]);
		published = foreground[0].details;
	}
	push.release();
	await session.settleAsyncWork();

	const originalReport = isRecord(original) && surface === "kill" ? original.proc : original;
	expect(originalReport).toMatchObject({
		jobs: [{ id, errorText: expect.stringContaining(PAYLOAD), meta: { truncation: { artifactId: artifact } } }],
	});
	expect(original).not.toHaveProperty("meta.truncation.artifactId");
	const report = isRecord(published) && surface === "kill" ? published.proc : published;
	expect(report).toMatchObject({ jobs: [{ id, status: "failed" }] });
	expect(report).not.toHaveProperty("jobs.0.meta");
	expect(report).not.toHaveProperty("jobs.0.errorText");
	expect(JSON.stringify(report)).not.toContain(PAYLOAD);
	expect(resultPushes(session)).toHaveLength(0);
});

it.each(["decline first", "unwatch first"] as const)(
	"recovers the held push when a real peer reply wins wait (%s)",
	async order => {
		await using harness = await openHarness();
		const { session, manager, tools, ownerId } = harness;
		const binding = ownerBinding(session);
		const receiver = tools.agentRegistry!;
		const bus = new IrcBus(receiver);
		const selectBus = spyOn(IrcBus, "global").mockReturnValue(bus);
		const peer = "ReceiptPeer";
		receiver.register({
			id: peer,
			displayName: peer,
			kind: "sub",
			status: "running",
			parentId: ownerId,
			session: null,
		});
		const held = Promise.withResolvers<void>();
		const decline = Promise.withResolvers<void>();
		const declined = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<string>();
		const blocker = Promise.withResolvers<string>();
		const delivered: string[] = [];
		let attempts = 0;
		const sink: AsyncJobDeliverySink = async (_id, text, _job, receipt) => {
			if (text === PAYLOAD && ++attempts === 1) {
				held.resolve();
				await decline.promise;
				declined.resolve();
				return { kind: "declined", reason: "watched before the pending push was adopted" };
			}
			const claim = receipt && manager.adoptDelivery(receipt, "peer race fixture");
			if (binding && (!claim || !manager.confirm(claim))) return { kind: "declined", reason: "offer revoked" };
			if (text === PAYLOAD) delivered.push(text);
			return { kind: "adopted" };
		};
		const detach = binding
			? manager.registerDeliverySink(binding, sink)
			: (manager.registerDeliverySink as unknown as (id: string, handler: AsyncJobDeliverySink) => () => void)(
					ownerId,
					sink,
				);
		const id = manager.register("bash", "ready while waiting", () => finished.promise, { ownerId });
		manager.register("bash", "still running", () => blocker.promise, { ownerId });
		const watches = Promise.withResolvers<readonly ResultIdentity[]>();
		const watch = manager.watchJobs.bind(manager);
		// Delay the watch request until the producer has entered the sink, as a remote watch may arrive.
		const delayWatch = spyOn(manager, "watchJobs").mockImplementation(jobs => {
			watches.resolve(jobs);
			return 0;
		});
		const waiting = new WaitTool(tools).execute("peer-wait", {});
		try {
			const request = await Promise.race([
				watches.promise,
				waiting.then(() => {
					throw new Error("Wait ended before entering its watch");
				}),
			]);
			delayWatch.mockRestore();
			expect(request).toHaveLength(2);
			finished.resolve(PAYLOAD);
			await Promise.race([
				held.promise,
				waiting.then(() => {
					throw new Error("Wait ended before the push reached its sink");
				}),
			]);
			expect(watch(request)).toBe(2);
			const job = manager.getJob(id);
			if (!job) throw new Error("The in-flight offer must have a display row before eviction");
			expect(manager.getAllJobs({ ownerId }).find(row => row.id === id)?.status).toBe("completed");
			expect(manager.evictCompletedJobs({ ownerId })).toBe(1);
			expect(manager.getJob(id)).toBeUndefined();
			if (order === "decline first") {
				decline.resolve();
				await declined.promise;
				await setImmediate();
				expect(delivered).toEqual([]);
			}
			const body = "The peer reply ends this wait.";
			expect((await bus.send({ from: peer, to: ownerId, body })).outcome).toBe("injected");
			const reply = await waiting;
			expect(toolText(reply.content)).toContain(body);
			expect(toolText(reply.content)).not.toContain(PAYLOAD);
			if (order === "unwatch first") {
				expect(attempts).toBe(1);
				decline.resolve();
			}
			expect(await manager.drainDeliveries({ timeoutMs: 1_000 })).toBe(true);
			expect({ attempts, delivered }).toEqual({ attempts: 2, delivered: [PAYLOAD] });
		} finally {
			finished.resolve(PAYLOAD);
			decline.resolve();
			blocker.resolve("other job finished");
			delayWatch.mockRestore();
			await waiting;
			detach();
			selectBus.mockRestore();
		}
	},
);

it("proc list and direct reads only expose results from the active conversation", async () => {
	await using harness = await openHarness();
	const { session, manager, tools, ownerId } = harness;
	const outgoing = ownerBinding(session);
	expect(await session.newSession()).toBe(true);
	using _push = holdPush(session);
	const oldJob = { id: "outgoing", ownerId, ownerBinding: outgoing };
	const oldId = manager.publishCompleted("bash", "outgoing job", { text: PAYLOAD }, oldJob);
	const activeId = manager.publishCompleted(
		"bash",
		"active job",
		{ text: "Current conversation result" },
		{ ownerId },
	);
	expect(manager.getJob(oldId)).toMatchObject({ status: "completed", resultText: PAYLOAD });
	expect(manager.getJob(activeId)).toMatchObject({ status: "completed", resultText: "Current conversation result" });
	const proc = new ProcProtocolHandler();
	const list = await proc.resolve(parseInternalUrl("proc://"), { session: tools });
	const active = await proc.resolve(parseInternalUrl(`proc://${activeId}`), { session: tools });
	expect(active.content).toContain("Current conversation result");
	const outgoingRead = proc.resolve(parseInternalUrl(`proc://${oldId}`), { session: tools });
	const [outcome] = await Promise.allSettled([outgoingRead]);
	expect({
		rows: list.details?.proc?.jobs?.map(job => job.id),
		outgoing: outcome.status,
	}).toEqual({ rows: [activeId], outgoing: "rejected" });
	await expect(outgoingRead).rejects.toThrow(/not found/i);
});

function stubVibeWorker(output: string) {
	return spyOn(executor, "runSubprocess").mockImplementation(async options => ({
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		exitCode: 0,
		output,
		stderr: "",
		truncated: false,
		durationMs: 0,
		tokens: 0,
		requests: 1,
	}));
}

it("receipt-less Vibe wait keeps the worker response out of its wall and sends one push", async () => {
	await using harness = await openHarness();
	const { session, manager, tools } = harness;
	using push = holdPush(session);
	using _worker = stubVibeWorker(PAYLOAD);
	const vibe = VibeSessionRegistry.global();
	const scope = vibe.ownerScope(tools);
	try {
		const turn = await vibe.spawn(tools, { cli: "fast", name: "PushVibe", prompt: "Complete the turn." });
		const job = manager.getJob(turn.jobId);
		if (!job) throw new Error("The Vibe run did not register its turn job");
		await job.promise;
		expect(job.resultText).toContain(PAYLOAD);
		const report = await new VibeWaitTool(tools).execute("direct-vibe-wait", { sessions: [turn.id] });
		expect(report.details?.screens).toMatchObject([{ id: turn.id }]);
		expect(JSON.stringify(report)).not.toContain(PAYLOAD);
		expect(toolText(report.content)).toMatch(/pending delivery/i);
		push.release();
		await session.settleAsyncWork();
		expect(resultPushes(session)).toHaveLength(1);
	} finally {
		await vibe.suspendScope(scope, manager);
	}
});

it("vibe_wait cannot substitute a new result for an evicted turn with the same job id", async () => {
	await using harness = await openHarness();
	const { session, manager, tools, ownerId } = harness;
	using _push = holdPush(session);
	using _worker = stubVibeWorker("Original Vibe turn");
	const vibe = VibeSessionRegistry.global();
	const scope = vibe.ownerScope(tools);
	try {
		const turn = await vibe.spawn(tools, { cli: "fast", name: "ReceiptVibe", prompt: "Complete the original turn." });
		await manager.getJob(turn.jobId)?.promise;
		expect(manager.getJob(turn.jobId)).toMatchObject({
			status: "completed",
			resultText: expect.stringContaining("Original Vibe turn"),
		});
		manager.evictCompletedJobs({ ownerId });
		expect(manager.getJob(turn.jobId)).toBeUndefined();
		const replacedId = manager.publishCompleted(
			"task",
			"unrelated replacement turn",
			{ text: PAYLOAD },
			{ id: turn.jobId, agentId: turn.id, ownerId },
		);
		expect(replacedId).toBe(turn.jobId);
		expect(manager.getJob(replacedId)).toMatchObject({ status: "completed", resultText: PAYLOAD });
		const report = await new VibeWaitTool(tools).execute("stale-vibe-wait", { sessions: [turn.id] });
		expect(toolText(report.content)).not.toContain(PAYLOAD);
		expect(wasConsumed(manager, replacedId)).toBe(false);
	} finally {
		await vibe.suspendScope(scope, manager);
	}
});

it("/new still cancels an owned job whose body is running", async () => {
	await using harness = await openHarness();
	const { session, manager, ownerId } = harness;
	const finished = Promise.withResolvers<string>();
	const jobId = manager.register(
		"bash",
		"running outgoing job",
		async ({ signal }) => {
			signal.addEventListener("abort", () => finished.resolve("body stopped"), { once: true });
			return finished.promise;
		},
		{ ownerId },
	);
	const running = manager.getJob(jobId);
	expect(running?.status).toBe("running");
	try {
		expect(await session.newSession()).toBe(true);
		expect(running?.abortController.signal.aborted).toBe(true);
		await running?.promise;
		expect(running?.status).toBe("cancelled");
	} finally {
		finished.resolve("cleanup");
	}
});

it("a ready wait behind an earlier tool does not settle out of transcript order", async () => {
	await using harness = await openHarness();
	const { session, manager, tools, ownerId } = harness;
	using push = holdPush(session);
	const jobId = manager.publishCompleted("bash", "ready job", { text: PAYLOAD }, { id: JOB_ID, ownerId });
	const firstStarted = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const waitRendered = Promise.withResolvers<string>();
	const schema = type({});
	const first: AgentTool<typeof schema> = {
		name: "first",
		label: "First",
		description: "Hold the first tool result.",
		parameters: schema,
		async execute() {
			firstStarted.resolve();
			await releaseFirst.promise;
			return { content: [{ type: "text", text: "First result" }], details: {} };
		},
	};
	const wait = new WaitTool(tools);
	const mock = createMockModel({
		responses: [
			{
				content: [
					{ type: "toolCall", name: first.name, arguments: {} },
					{ type: "toolCall", name: wait.name, arguments: {} },
				],
			},
			{ content: ["Both calls completed."] },
		],
	});
	const stream = agentLoop(
		[{ role: "user", content: "Run both tools.", timestamp: Date.now() }],
		{ systemPrompt: ["Test"], messages: [], tools: [first, wait] },
		{
			model: mock.model,
			convertToLlm,
			afterToolCall({ toolCall, result }) {
				if (toolCall.name === wait.name) waitRendered.resolve(toolText(result.content));
				return undefined;
			},
		},
		undefined,
		mock.stream,
	);
	const ordered: string[] = [];
	const observe = async () => {
		for await (const event of stream) {
			if (event.type === "message_end" && event.message.role === "toolResult") {
				ordered.push(event.message.toolName);
			}
		}
	};
	const observed = observe();
	let consumedOutOfOrder: boolean;
	try {
		const [, rendered] = await Promise.race([
			Promise.all([firstStarted.promise, waitRendered.promise]),
			observed.then(() => {
				throw new Error("The loop ended before both tools reached their gates");
			}),
		]);
		expect(rendered).toContain(PAYLOAD);
		await setImmediate();
		expect(ordered).toEqual([]);
		consumedOutOfOrder = wasConsumed(manager, jobId);
	} finally {
		releaseFirst.resolve();
		await observed;
	}
	expect(ordered).toEqual([first.name, wait.name]);
	const messages = await stream.result();
	const admitted = messages.filter(
		message => message.role === "toolResult" && toolText(message.content).includes(PAYLOAD),
	);
	expect(admitted).toHaveLength(1);
	push.release();
	await session.settleAsyncWork();
	expect(resultPushes(session)).toHaveLength(0);
	expect(consumedOutOfOrder).toBe(false);
});

it("an in-place change to the wait content block cannot publish part of a claimed result", async () => {
	await using harness = await openHarness();
	const { session, manager, tools, ownerId } = harness;
	using push = holdPush(session);
	manager.publishCompleted("bash", "ready job", { text: PAYLOAD }, { id: JOB_ID, ownerId });
	const fragment = PAYLOAD.slice(0, -4);
	const wait = new WaitTool(tools);
	const execute = wait.execute.bind(wait);
	using _mutation = spyOn(wait, "execute").mockImplementation(async (...args) => {
		const result = await execute(...args);
		const block = result.content.find(block => block.type === "text" && block.text.includes(PAYLOAD));
		if (!block || block.type !== "text") throw new Error("The wait never rendered its claimed payload");
		block.text = block.text.replace(PAYLOAD, fragment);
		return result;
	});
	const messages = await runToolInLoop(wait as unknown as AgentTool, modelCall("wait"));
	push.release();
	await session.settleAsyncWork();

	const foreground = messages.filter(message => message.role === "toolResult");
	expect(foreground).toHaveLength(1);
	expect(toolText(foreground[0].content)).toContain(JOB_ID);
	expect(JSON.stringify(foreground)).not.toContain(fragment);
	expect(resultPushes(session)).toHaveLength(1);
});

function runToolInLoop(
	tool: AgentTool,
	call: { name: string; arguments: Record<string, unknown> },
	getToolContext?: AgentLoopConfig["getToolContext"],
) {
	const mock = createMockModel({
		responses: [{ content: [{ type: "toolCall", ...call }] }, { content: ["Received."] }],
	});
	return agentLoop(
		[{ role: "user", content: "Collect the background report.", timestamp: Date.now() }],
		{ systemPrompt: ["Test"], messages: [], tools: [tool] },
		{ model: mock.model, convertToLlm, getToolContext },
		undefined,
		mock.stream,
	).result();
}

it.each(surfaces)("%s renders the admitted snapshot after the live job row changes", async surface => {
	await using harness = await openHarness();
	const { session, manager, ownerId } = harness;
	using push = holdPush(session);
	const id = manager.publishCompleted(
		"task",
		"mutable display row",
		{ text: PAYLOAD, structured: { source: "caller", mode: "strict", status: "valid", data: { count: 7 } } },
		{ id: JOB_ID, ownerId },
	);
	const rowData = manager.getJob(id)?.structured?.data;
	if (!isRecord(rowData)) throw new Error("The completed job row lacks the fixture's structured output");
	rowData.count = 9;

	await beginToolTurn(session, surface);
	push.release();
	await session.settleAsyncWork();

	const admitted = session.messages.filter(message => message.role === "toolResult");
	expect(admitted).toHaveLength(1);
	const result = admitted[0];
	expect(toolText(result.content)).toContain(PAYLOAD);
	const details = isRecord(result.details) && surface === "kill" ? result.details.proc : result.details;
	expect(details).toMatchObject({ jobs: [{ id, structured: { data: { count: 7 } } }] });
	expect(resultPushes(session)).toHaveLength(0);
});

it.each(surfaces)(
	"%s publishes the structured value accepted before the producer changed its object",
	async surface => {
		await using harness = await openHarness();
		const { session, manager, ownerId, sessionFile, storage } = harness;
		using push = holdPush(session);
		const data = { count: 7 };
		const id = manager.publishCompleted(
			"task",
			"structured receipt",
			{ text: PAYLOAD, structured: { source: "caller", mode: "strict", status: "valid", data } },
			{ id: JOB_ID, ownerId },
		);
		data.count = 99;
		await beginToolTurn(session, surface);
		push.release();
		await session.settleAsyncWork();
		expect(resultPushes(session)).toHaveLength(0);
		await session.dispose();
		const reopened = await SessionManager.open(sessionFile, undefined, storage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			const handovers = reopened.getBranch().flatMap(entry => {
				if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
				const { content, details, toolName } = entry.message;
				if (toolName !== modelCall(surface).name || !toolText(content).includes(PAYLOAD)) return [];
				return [isRecord(details) && surface === "kill" ? details.proc : details];
			});
			expect(handovers).toHaveLength(1);
			expect(handovers[0]).toMatchObject({ jobs: [{ id, structured: { data: { count: 7 } } }] });
		} finally {
			await reopened.close();
		}
	},
);

it("eval wait returns the data accepted before the producer changed its object", async () => {
	await using harness = await openHarness();
	const { session, tools, manager, ownerId } = harness;
	using push = holdPush(session);
	const data = { count: 7 };
	const agentId = "SnapshotChild";
	const id = manager.register(
		"task",
		"eval receipt",
		async ({ reportProgress }) => {
			await reportProgress(PAYLOAD, { evalResult: { text: PAYLOAD, data } });
			return PAYLOAD;
		},
		{ ownerId, agentId },
	);
	const job = manager.getJob(id);
	if (!job) throw new Error(`Missing registered job ${id}`);
	await job.promise;
	data.count = 99;
	const identity: Partial<ResultIdentity> = job;
	const result = await callSessionTool(
		EVAL_WAIT_BRIDGE_NAME,
		{ items: [{ kind: "agent", id, agentId, jobIncarnation: identity.jobIncarnation, resultId: identity.resultId }] },
		{ session: tools },
	);
	expect(result).toMatchObject({ items: [{ id, status: "completed", text: PAYLOAD, data: { count: 7 } }] });
	push.release();
	await session.settleAsyncWork();
	expect(resultPushes(session)).toHaveLength(0);
});

it("mutating a discarded wait report cannot change the next claim's accepted snapshot", async () => {
	await using harness = await openHarness();
	const { session, manager, ownerId, tools } = harness;
	using push = holdPush(session);
	const id = manager.publishCompleted(
		"task",
		"structured receipt",
		{ text: PAYLOAD, structured: { source: "caller", mode: "strict", status: "valid", data: { count: 7 } } },
		{ id: JOB_ID, ownerId },
	);
	let offered: number | undefined;
	const wait = new WaitTool(tools);
	const execute = wait.execute.bind(wait);
	using _mutation = spyOn(wait, "execute").mockImplementation(async (...args) => {
		const result = await execute(...args);
		const data = result.details?.jobs?.[0]?.structured?.data;
		if (!isRecord(data) || typeof data.count !== "number")
			throw new Error("The wait did not render the completed job's structured output");
		offered = data.count;
		data.count = 99;
		result.content = [{ type: "text", text: REPLACEMENT }];
		return result;
	});
	const first = (await runToolInLoop(wait as unknown as AgentTool, modelCall("wait"))).filter(
		message => message.role === "toolResult",
	);
	expect(first).toHaveLength(1);
	expect(toolText(first[0].content)).toContain(id);
	expect(JSON.stringify(first)).not.toContain(PAYLOAD);
	expect(offered).toBe(7);
	const consumedAfterDiscard = wasConsumed(manager, id);
	await beginToolTurn(session, "wait");
	push.release();
	await session.settleAsyncWork();
	expect(resultPushes(session)).toHaveLength(0);
	const accepted = session.messages.flatMap(message =>
		message.role === "toolResult" && toolText(message.content).includes(PAYLOAD) ? [message.details] : [],
	);
	expect({ consumedAfterDiscard, accepted }).toMatchObject({
		consumedAfterDiscard: false,
		accepted: [{ jobs: [{ id, structured: { data: { count: 7 } } }] }],
	});
});
