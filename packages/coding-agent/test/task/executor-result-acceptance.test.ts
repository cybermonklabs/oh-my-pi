/**
 * Acceptance-boundary contract (#11079): a subagent whose terminal `yield` was
 * accepted must leave `running` and carry its run lifecycle milestones without
 * any parent message or extra poll — on the initial run, on a follow-up turn,
 * and on an autonomous IRC wake turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { type CursorExecResolvedCarrier, kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentBusyError, type AgentMessage, type AgentRouteStop } from "@oh-my-pi/pi-agent-core";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionTurnOwner, type TurnOwnership } from "@oh-my-pi/pi-coding-agent/session/turn-ownership";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import {
	attachIrcWakeTurnMonitor,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const AGENT_ID = "accepted-result";

const baseAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

function assistantStopMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

interface SessionHarness {
	session: AgentSession;
	/** Resolves when the executor has dispatched the session's prompt. */
	promptEntered: Promise<void>;
	/** Emit a successful terminal `yield` tool result through the session event stream. */
	emitTerminalYield: (data: unknown) => void;
	/** End an assistant message carrying `text` and no tool calls. */
	emitAssistantText: (text: string) => void;
	/** End an assistant message carrying `content`, tool calls included. */
	emitAssistantContent: (content: AssistantMessage["content"]) => void;
	/** End an assistant message the caller built: a failed or cut-short turn. */
	emitAssistantFailure: (message: AssistantMessage) => void;
	/** End the agent loop with every assistant message emitted so far, with the route stop it ended on. */
	emitAgentEnd: (stop?: AgentRouteStop) => void;
	/** Finish a `toolName` call whose result is `text`. */
	emitToolResult: (toolName: string, text: string) => void;
	/** Consume a queued parent IRC steer in the running turn, as the agent loop does. */
	emitParentSteer: (text: string) => void;
	/** The observer factory installed by {@link attachIrcWakeTurnMonitor}, if any. */
	wakeObserver: () =>
		| ((records: AgentMessage[], turn?: TurnOwnership) => ((error?: unknown) => void | Promise<void>) | undefined)
		| undefined;
	/** Ownership the fake issues, so a row can open a turn for another run. */
	turns: SessionTurnOwner;
}

/**
 * Minimal session that satisfies the executor's run surface. `prompt` submits a
 * terminal `yield` (so `runSubprocess` / `runSubagentFollowUpTurn` settle), and
 * `subscribeRunState` never fires — the run-state mirror omits `idle`, which is
 * exactly the leak the acceptance boundary must cover.
 */
function createHarness(options?: { hangPrompt?: boolean; asyncJobManager?: AsyncJobManager }): SessionHarness {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const messages: AssistantMessage[] = [];
	const promptEntered = Promise.withResolvers<void>();
	const hangingPrompt = Promise.withResolvers<void>();
	let yieldSeq = 0;
	let toolSeq = 0;
	let wakeObserver:
		| ((records: AgentMessage[], turn?: TurnOwnership) => ((error?: unknown) => void | Promise<void>) | undefined)
		| undefined;
	// Ownership as the real session issues it, so a row about one run reading another run's turn
	// exercises the rule rather than a stand-in for it.
	const turns = new SessionTurnOwner(() => false);
	const parentSteers = new WeakSet<AgentMessage>();
	// Teardowns the executor registers, run at dispose as AgentSession runs its own.
	const disposers: Array<() => void> = [];
	const emit = (event: AgentSessionEvent) => {
		// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may change during dispatch
		for (const listener of [...listeners]) listener(event);
	};
	const emitAssistantContent = (content: AssistantMessage["content"]) => {
		const message = assistantStopMessage(content);
		messages.push(message);
		emit({ type: "message_end", message } as AgentSessionEvent);
	};
	const emitAssistantText = (text: string) => emitAssistantContent([{ type: "text", text }]);
	const emitAssistantFailure = (message: AssistantMessage) => {
		emit({ type: "message_end", message } as AgentSessionEvent);
	};
	const emitAgentEnd = (stop?: AgentRouteStop) =>
		emit({ type: "agent_end", messages: [...messages], ...(stop ? { stop } : {}) } as AgentSessionEvent);
	const emitToolResult = (toolName: string, text: string) => {
		toolSeq += 1;
		emit({
			type: "tool_execution_end",
			toolCallId: `${toolName}-${toolSeq}`,
			toolName,
			result: { content: [{ type: "text", text }] },
		} as AgentSessionEvent);
	};
	const emitParentSteer = (text: string) => {
		const message = { role: "user", content: text, attribution: "agent", timestamp: Date.now(), steering: true };
		parentSteers.add(message as unknown as AgentMessage);
		emit({ type: "message_end", message } as unknown as AgentSessionEvent);
	};
	const emitTerminalYield = (data: unknown) => {
		yieldSeq += 1;
		emit({
			type: "tool_execution_end",
			toolCallId: `yield-${yieldSeq}`,
			toolName: "yield",
			result: {
				content: [{ type: "text", text: "Result submitted." }],
				details: { status: "success", data },
			},
		} as AgentSessionEvent);
	};
	const session = {
		applyPendingPrompt: async (_reason: string) => {},
		state: { messages },
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		settings: Settings.isolated(),
		getActiveToolNames: () => ["read", "yield"],
		getEnabledToolNames: () => ["read", "yield"],
		getMountedXdevToolNames: () => [],
		getToolByName: () => undefined,
		setActiveToolsByName: async () => {},
		setWorkPoolYieldItems: () => {},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async (text: string, promptOptions?: PromptOptions) => {
			// The real session binds the prompt's run as the owner of the turn it wins
			// ({@link AgentSession.bindTurnOwner}); the fake does the same so a run here reads
			// only its own turns.
			if (promptOptions?.runToken !== undefined) turns.bind([], promptOptions.runToken);
			promptEntered.resolve();
			if (options?.hangPrompt) {
				await hangingPrompt.promise;
				return true;
			}
			emitAssistantText("submitting");
			emitTerminalYield({ report: text });
			return true;
		},
		waitForIdle: async () => {},
		isAdvisorActive: () => false,
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		getLastAssistantMessage: () => messages[messages.length - 1],
		hasPendingAsyncWork: () => false,
		getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
		settleAsyncWork: async () => {},
		abort: async () => {},
		addDisposer: (dispose: () => void) => {
			disposers.push(dispose);
		},
		dispose: async () => {
			for (const dispose of disposers.splice(0)) dispose();
		},
		setIrcWakeTurnObserver: (
			observer:
				| ((
						records: AgentMessage[],
						turn?: TurnOwnership,
				  ) => ((error?: unknown) => void | Promise<void>) | undefined)
				| undefined,
		) => {
			wakeObserver = observer;
		},
		liveTurnOwner: () => turns.live(),
		ownsTurn: (token: object) => turns.owns(token),
		holdTurnContinuations: (token: object, awaitingTurn?: () => boolean) =>
			turns.holdContinuations(token, awaitingTurn),
		bindTurnOwner: (records: AgentMessage[], token?: object) => turns.bind(records, token),
		trackIrcReply: () => {},
		holdIrcWakes: () => () => {},
		subscribeRunState: () => () => {},
		isParentIrcSteer: (message: AgentMessage) => parentSteers.has(message),
		asyncJobManager: options?.asyncJobManager,
	};
	return {
		session: session as unknown as AgentSession,
		promptEntered: promptEntered.promise,
		emitTerminalYield,
		emitAssistantText,
		emitAssistantContent,
		emitAssistantFailure,
		emitAgentEnd,
		emitToolResult,
		emitParentSteer,
		wakeObserver: () => wakeObserver,
		turns,
	};
}

function registerRunning(session: AgentSession) {
	return AgentRegistry.global().register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind: "sub",
		session,
		status: "running",
	});
}

/**
 * Session creation standing in for the SDK's: it registers the agent's ref, as the SDK does once the run reserved the
 * id, and attaches `session`. Returns a reader of that ref.
 */
function createRegisteredSession(session: AgentSession): () => AgentRef {
	let ref: AgentRef | undefined;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
		ref = registerRunning(session);
		return {
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		} as CreateAgentSessionResult;
	});
	return () => {
		if (!ref) throw new Error("The run created no session.");
		return ref;
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

describe("runSubprocess result acceptance", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AsyncJobManager.resetForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	it("terminalizes the ref and stamps the run lifecycle when the yield is accepted", async () => {
		const harness = createHarness();
		const registered = createRegisteredSession(harness.session);

		const result = await runSubprocess({
			cwd: "/tmp",
			agent: baseAgent,
			task: "do the work",
			index: 0,
			id: AGENT_ID,
		});

		expect(result.exitCode).toBe(0);
		const settled = AgentRegistry.global().get(AGENT_ID);
		expect(settled?.status).not.toBe("running");
		expect(settled?.lifecycle?.responseAt).toBeNumber();
		expect(settled?.lifecycle?.acceptedAt).toBeNumber();
		expect(settled?.lifecycle?.terminalAt).toBeNumber();
		expect(AgentRegistry.global().staleAcceptedRuns()).toEqual([]);
		// Launch milestone is the registration timestamp the acceptance must not move.
		expect(settled?.createdAt).toBe(registered().createdAt);
	});

	it("settles the owning task job when Agent Hub tombstones a running subagent", async () => {
		const harness = createHarness({ hangPrompt: true });
		const registered = createRegisteredSession(harness.session);
		const delivered = Promise.withResolvers<{ id: string; text: string }>();
		const manager = new AsyncJobManager({
			onJobComplete: (id, text) => delivered.resolve({ id, text }),
		});
		const jobId = manager.register("task", AGENT_ID, async ({ signal }) => {
			const result = await runSubprocess({
				cwd: "/tmp",
				agent: baseAgent,
				task: "do the work",
				index: 0,
				id: AGENT_ID,
				signal,
			});
			if (result.exitCode !== 0) throw new Error(result.abortReason ?? result.error ?? "Task failed");
			return result.output;
		});

		try {
			await harness.promptEntered;
			await harness.session.abort();
			await AgentLifecycleManager.global().release(AGENT_ID, registered(), { tombstone: true });

			const job = manager.getJob(jobId);
			expect(job).toBeDefined();
			await flushMicrotasks();
			const settlement = job!.status === "running" ? ("still-running" as const) : ("settled" as const);
			if (settlement === "still-running") manager.cancel(jobId);
			await job!.promise;

			expect(settlement).toBe("settled");
			expect(job!.status).toBe("failed");
			expect(await delivered.promise).toMatchObject({ id: jobId });
		} finally {
			manager.cancel(jobId);
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	it("terminalizes an existing ref on a follow-up turn whose run-state mirror omits idle", async () => {
		const harness = createHarness();
		registerRunning(harness.session);

		const result = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: baseAgent,
			message: "continue",
			storeMaskCwd: "/tmp",
		});

		expect(result.exitCode).toBe(0);
		const settled = AgentRegistry.global().get(AGENT_ID);
		expect(settled?.status).not.toBe("running");
		expect(settled?.lifecycle?.responseAt).toBeNumber();
		expect(settled?.lifecycle?.acceptedAt).toBeNumber();
		expect(settled?.lifecycle?.terminalAt).toBeNumber();
	});

	it("terminalizes the ref when an autonomous wake turn's yield is accepted", async () => {
		const harness = createHarness();
		registerRunning(harness.session);
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		expect(observer).toBeDefined();

		const finish = observer?.([
			{
				role: "custom",
				customType: "irc:incoming",
				content: "wake",
				display: false,
				attribution: "user",
				timestamp: Date.now(),
			} as unknown as AgentMessage,
		]);
		expect(finish).toBeDefined();
		harness.emitTerminalYield({ report: "answered while woken" });
		await finish?.(undefined);

		const settled = AgentRegistry.global().get(AGENT_ID);
		expect(settled?.status).not.toBe("running");
		expect(settled?.lifecycle?.responseAt).toBeNumber();
		expect(settled?.lifecycle?.acceptedAt).toBeNumber();
		expect(settled?.lifecycle?.terminalAt).toBeNumber();
	});

	it("delivers every yield of a woken agent to its parent as a job completion", async () => {
		const manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink("Parent", (_jobId, text) => {
			delivered.push(text);
		});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");

		try {
			for (const report of ["followup-done", "broadcast-ok"]) {
				const finish = observer([
					{
						role: "custom",
						customType: "irc:incoming",
						content: "follow up",
						display: false,
						details: { id: `msg-${report}`, from: "Parent", message: "follow up" },
						attribution: "agent",
						timestamp: Date.now(),
					} as unknown as AgentMessage,
				]);
				harness.emitTerminalYield({ report });
				// Pending from acceptance until finalization: the parent's `wait` can block on it.
				expect(manager.getRunningJobs({ ownerId: "Parent" }).map(job => job.agentId)).toEqual([AGENT_ID]);
				await finish?.(undefined);
				await manager.waitForAll();
				await manager.drainDeliveries({ timeoutMs: 1000 });
			}

			expect(delivered).toHaveLength(2);
			expect(delivered[0]).toContain("followup-done");
			expect(delivered[1]).toContain("broadcast-ok");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	it("reads the latest message-result completion after an IRC wake instead of the first result", async () => {
		const tempDir = TempDir.createSync("@omp-latest-agent-result-");
		const artifactsDir = tempDir.path();
		const harness = createHarness();
		harness.session.sessionManager.getArtifactsDir = () => artifactsDir;
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: false,
			artifactsDir,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const reader = new ReadTool({
			cwd: artifactsDir,
			hasUI: false,
			getArtifactsDir: () => artifactsDir,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		});

		try {
			// A completed first run left a structured payload on disk.
			await Bun.write(path.join(artifactsDir, `${AGENT_ID}.md`), '{"reports":[{"verdict":"round-1"}]}');
			await Bun.write(path.join(artifactsDir, `${AGENT_ID}.json`), '{"reports":[{"verdict":"round-1"}]}');
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "review the revised patch",
					display: false,
					details: { id: "msg-revised", from: "Parent", message: "review the revised patch" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			harness.emitAssistantText('{"reports":[{"verdict":"round-2"}]}');
			await finish?.(undefined);
			AgentRegistry.global().setStatus(AGENT_ID, "idle");

			const resolved = await InternalUrlRouter.instance().resolve(`agent://${AGENT_ID}`);
			expect(resolved.content).toBe('{"reports":[{"verdict":"round-2"}]}');
			const read = await reader.execute("latest-result", { path: `agent://${AGENT_ID}` });
			expect(read.content).toEqual(
				expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("round-2") })]),
			);
			expect(JSON.stringify(read.content)).not.toContain("round-1");
			// The previous structured sidecar must not shadow the new message result.
			const extracted = await InternalUrlRouter.instance().resolve(`agent://${AGENT_ID}/reports/0/verdict`);
			expect(extracted.content).toBe("round-2");
		} finally {
			InternalUrlRouter.resetForTests();
			resetRegisteredArtifactDirsForTests();
			tempDir.removeSync();
		}
	});

	it("preserves the accepted message result and sidecar when a peer wakes the agent", async () => {
		const tempDir = TempDir.createSync("@omp-peer-agent-result-");
		const artifactsDir = tempDir.path();
		const harness = createHarness();
		harness.session.sessionManager.getArtifactsDir = () => artifactsDir;
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: false,
			artifactsDir,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const accepted = '{"report":"accepted verdict"}';

		try {
			await Bun.write(path.join(artifactsDir, `${AGENT_ID}.md`), accepted);
			await Bun.write(path.join(artifactsDir, `${AGENT_ID}.json`), accepted);
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "is line 42 fine?",
					display: false,
					details: { id: "msg-peer", from: "OtherAgent", message: "is line 42 fine?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			harness.emitAssistantText("line 42 is fine");
			await finish?.(undefined);
			expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.md`)).text()).toBe(accepted);
			expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.json`)).text()).toBe(accepted);
		} finally {
			tempDir.removeSync();
		}
	});

	it("delivers a user-resumed message result when all execution slots are occupied", async () => {
		const tempDir = TempDir.createSync("@omp-user-resumed-result-");
		const artifactsDir = tempDir.path();
		const manager = new AsyncJobManager({ maxRunningJobs: 1 });
		const blocker = Promise.withResolvers<string>();
		manager.register("bash", "busy", () => blocker.promise, { ownerId: "Other" });
		expect(manager.atCapacity).toBe(true);
		const delivered: string[] = [];
		manager.registerDeliverySink("Parent", (_jobId, text) => {
			delivered.push(text);
		});
		const harness = createHarness({ asyncJobManager: manager });
		harness.session.sessionManager.getArtifactsDir = () => artifactsDir;
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: false,
			artifactsDir,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");

		try {
			// The initial run died on a provider error before reporting.
			await Bun.write(path.join(artifactsDir, `${AGENT_ID}.md`), "");
			const finish = observer([
				{
					role: "user",
					content: "credits are back, finish the report",
					attribution: "user",
					timestamp: Date.now(),
				},
			]);
			harness.emitAssistantText("## Report\nroot cause found");
			await finish?.(undefined);
			expect(manager.atCapacity).toBe(true);
			await manager.drainDeliveries({ timeoutMs: 1000 });
			AgentRegistry.global().setStatus(AGENT_ID, "idle");

			const resolved = await InternalUrlRouter.instance().resolve(`agent://${AGENT_ID}`);
			expect(resolved.content).toBe("## Report\nroot cause found");
			expect(delivered).toHaveLength(1);
			expect(delivered[0]).toContain("root cause found");
		} finally {
			InternalUrlRouter.resetForTests();
			blocker.resolve("finished");
			resetRegisteredArtifactDirsForTests();
			await manager.waitForAll();
			await manager.dispose({ timeoutMs: 1000 });
			tempDir.removeSync();
		}
	});

	it("keeps the accepted artifact and sidecar when the parent cancels its wake job before finalization", async () => {
		const tempDir = TempDir.createSync("@omp-cancelled-wake-result-");
		const artifactsDir = tempDir.path();
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		harness.session.sessionManager.getArtifactsDir = () => artifactsDir;
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: false,
			artifactsDir,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const accepted = '{"report":"accepted verdict"}';

		try {
			await Bun.write(path.join(artifactsDir, `${AGENT_ID}.md`), accepted);
			await Bun.write(path.join(artifactsDir, `${AGENT_ID}.json`), accepted);
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "recheck",
					display: false,
					details: { id: "msg-owner", from: "Parent", message: "recheck" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			harness.emitAssistantText("cancelled answer");
			expect(manager.cancel(AGENT_ID)).toBe(true);
			await finish?.(undefined);
			expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.md`)).text()).toBe(accepted);
			expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.json`)).text()).toBe(accepted);
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
			tempDir.removeSync();
		}
	});

	it("gives a turn the owner woke a job whose widget reads the turn's tool calls and whose progress wait reads", async () => {
		const tempDir = TempDir.createSync("@omp-wake-job-widget-");
		const artifactsDir = tempDir.path();
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		harness.session.sessionManager.getArtifactsDir = () => artifactsDir;
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: false,
			artifactsDir,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "label every bash output",
					display: false,
					details: { id: "msg-owner", from: "Parent", message: "label every bash output" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			harness.emitToolResult("bash", "BENCH tok_s_stream=171");
			const inputs = manager.getJob(AGENT_ID)?.widgetInputs;
			const [tools] = inputs?.sources() ?? [];
			expect(tools?.id).toBe("tools");
			expect(tools?.read(0).text).toContain("» bash\nBENCH tok_s_stream=171");
			expect(inputs?.brief()).toMatchObject({ kind: "task", task: "label every bash output" });

			harness.emitAssistantText("labelled");
			await finish?.(undefined);
			const details = manager.getJob(AGENT_ID)?.latestDetails;
			expect(details?.progress).toMatchObject([{ id: AGENT_ID }]);
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
			tempDir.removeSync();
		}
	});

	it("keeps the accepted artifact and sidecar when an unstructured follow-up starts aborted", async () => {
		const tempDir = TempDir.createSync("@omp-aborted-agent-result-");
		const artifactsDir = tempDir.path();
		const harness = createHarness();
		registerRunning(harness.session);
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			harness.emitAssistantText("cancelled replacement");
			return true;
		});
		const accepted = '{"report":"accepted verdict"}';

		try {
			await Bun.write(path.join(artifactsDir, `${AGENT_ID}.md`), accepted);
			await Bun.write(path.join(artifactsDir, `${AGENT_ID}.json`), accepted);
			const result = await runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: baseAgent,
				message: "continue",
				structured: false,
				artifactsDir,
				signal: AbortSignal.abort("cancelled"),
				storeMaskCwd: "/tmp",
			});
			expect(result.aborted).toBe(true);
			expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.md`)).text()).toBe(accepted);
			expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.json`)).text()).toBe(accepted);
		} finally {
			tempDir.removeSync();
		}
	});

	it.each([true, false])(
		"reports an IRC-only wake accurately to the parent (already messaged: %s)",
		async alreadyMessaged => {
			const manager = new AsyncJobManager({});
			const harness = createHarness({ asyncJobManager: manager });
			const registry = AgentRegistry.global();
			registry.register({
				id: "Parent",
				displayName: "Parent",
				kind: "main",
				session: createHarness().session,
				status: "running",
			});
			registry.register({
				id: AGENT_ID,
				displayName: AGENT_ID,
				kind: "sub",
				parentId: "Parent",
				session: harness.session,
				status: "idle",
			});
			attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
			const observer = harness.wakeObserver();
			if (!observer) throw new Error("wake-turn observer was not registered");
			const parent = {
				cwd: "/tmp",
				settings: Settings.isolated({ "launch.enabled": false }),
				agentRegistry: registry,
				asyncJobManager: manager,
				getAgentId: () => "Parent",
			} as unknown as ToolSession;

			try {
				const finish = observer([
					{
						role: "custom",
						customType: "irc:incoming",
						content: "report your findings",
						display: false,
						details: { id: "msg-report", from: "Parent", message: "report your findings" },
						attribution: "agent",
						timestamp: Date.now(),
					} as unknown as AgentMessage,
				]);
				if (alreadyMessaged) {
					const bus = IrcBus.global();
					const reply = bus.wait("Parent", { from: AGENT_ID }, 1000);
					const receipt = await bus.send({ from: AGENT_ID, to: "Parent", body: "Found the cause." });
					expect(receipt.outcome).not.toBe("failed");
					expect((await reply)?.body).toBe("Found the cause.");
				}
				const waiting = new WaitTool(parent).execute("parent-wait", {});
				// No yield or assistant prose: only the optional IRC message above.
				await finish?.(undefined);
				const result = await waiting;
				const job = result.details?.jobs?.[0];
				expect(job?.status).toBe("failed");
			} finally {
				await manager.dispose({ timeoutMs: 1000 });
			}
		},
	);

	it("blocks the parent's wait on a turn its message woke and returns the turn's answer once", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: false,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "fix the mask path too",
					display: false,
					details: { id: "msg-mask", from: "Parent", message: "fix the mask path too" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const waiting = new WaitTool(parent).execute("parent-wait", {});
			// A conversational answer: the turn ends without a yield.
			harness.emitAssistantText("mask path fixed too");
			await finish?.(undefined);

			const result = await waiting;
			expect(result.details?.jobs?.[0]).toMatchObject({
				id: AGENT_ID,
				status: "completed",
				resultText: "mask path fixed too",
			});
			// The job carries the answer; a relay message would deliver it twice.
			expect(IrcBus.global().take("Parent")).toBeUndefined();
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	it("owes the parent no reply once the wake job its message started has delivered the turn's answer", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		// The parent's message reaches the idle child through the real bus and bridge, as a live send would.
		let finish: ((error?: unknown) => void | Promise<void>) | undefined;
		const bridge = new IrcBridge({
			isDisposed: () => false,
			isStreaming: () => false,
			planModeEnabled: () => false,
			emitSessionEvent: async () => {},
			wakeForIrc: (records: AgentMessage[]) => {
				finish = observer(records);
			},
		} as unknown as IrcBridgeHost);
		Object.assign(harness.session, { deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg) });
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;

		try {
			const receipt = await IrcBus.global().send({ from: "Parent", to: AGENT_ID, body: "fix the mask path too" });
			expect(receipt.outcome).toBe("woken");
			const waiting = new WaitTool(parent).execute("parent-wait", {});
			harness.emitAssistantText("mask path fixed too");
			await finish?.(undefined);
			expect((await waiting).details?.jobs?.[0]).toMatchObject({
				id: AGENT_ID,
				status: "completed",
				resultText: expect.stringContaining(
					"SYSTEM WARNING: Structured subagent replied without calling yield.\n\nmask path fixed too",
				),
			});

			// The job carried the answer: the child is not silent, and nothing is owed.
			const again = await new WaitTool(parent).execute("parent-wait-again", {});
			expect(again.content[0]).toMatchObject({
				text: expect.stringContaining("no agent you messaged this run owes a reply"),
			});
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	/**
	 * Wake an idle agent from a peer, play `turn`, and return the relay body the peer receives.
	 * `beforeFinish` runs after the turn and before the observer finishes, where the agent's
	 * registry state can still change under the relay.
	 */
	async function peerWakeRelay(
		turn: (harness: SessionHarness) => void,
		options?: { beforeFinish?: () => void | Promise<void>; session?: (harness: SessionHarness) => void },
	): Promise<string | undefined> {
		const harness = createHarness();
		const registry = AgentRegistry.global();
		registry.register({
			id: "OtherAgent",
			displayName: "OtherAgent",
			kind: "sub",
			session: createHarness().session,
			status: "running",
		});
		registry.register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		options?.session?.(harness);
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");

		const finish = observer([
			{
				role: "custom",
				customType: "irc:incoming",
				content: "is line 42 fine?",
				display: false,
				details: { id: "msg-peer", from: "OtherAgent", message: "is line 42 fine?" },
				attribution: "agent",
				timestamp: Date.now(),
			} as unknown as AgentMessage,
		]);
		const relay = IrcBus.global().wait("OtherAgent", { from: AGENT_ID }, 1000);
		turn(harness);
		harness.emitAgentEnd();
		await options?.beforeFinish?.();
		await finish?.(undefined);
		return (await relay)?.body;
	}

	it("relays only a woken agent's final report, not the narration before its tool calls", async () => {
		const body = await peerWakeRelay(harness => {
			harness.emitAssistantContent([
				{ type: "text", text: "Checking." },
				{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/a.ts" } },
			]);
			harness.emitAssistantText("Answer.");
		});
		expect(body).toBe("Answer.");
	});

	it("does not relay narration that preceded a woken agent's last Cursor-resolved call", async () => {
		const body = await peerWakeRelay(harness => {
			const resolvedCall: ToolCall & CursorExecResolvedCarrier = {
				type: "toolCall",
				id: "exec-1",
				name: "bash",
				arguments: { command: "bun test" },
			};
			resolvedCall[kCursorExecResolved] = true;
			harness.emitAssistantContent([{ type: "text", text: "Running the tests." }, resolvedCall]);
		});
		expect(body).not.toContain("Running the tests.");
		expect(body).toContain("ended with no reply");
	});

	// Regression (INFRA-9191, found by review): the relay used to advise the waker
	// to `write agent://<id>` whatever the agent's state. A released agent answers
	// that with "Unknown agent", and the release can land between the turn's end
	// and the reply, so the check belongs to the reply, not to the turn.
	it("tells a peer to dispatch the work again when the woken agent can no longer be reached", async () => {
		const body = await peerWakeRelay(
			harness => {
				harness.emitAssistantContent([
					{ type: "toolCall", id: "read-2", name: "read", arguments: { path: "src/b.ts" } },
				]);
			},
			{
				beforeFinish: () => {
					AgentRegistry.global().unregister(AGENT_ID);
				},
			},
		);
		expect(body).toContain("ended with no reply");
		expect(body).toContain("can no longer be reached");
		expect(body).not.toContain(`write agent://${AGENT_ID}`);
	});

	it("tells a peer a live woken agent still holds its context", async () => {
		const body = await peerWakeRelay(harness => {
			harness.emitAssistantContent([
				{ type: "toolCall", id: "read-3", name: "read", arguments: { path: "src/c.ts" } },
			]);
		});
		expect(body).toContain("ended with no reply");
		expect(body).toContain(`write agent://${AGENT_ID}`);
	});

	// Regression (INFRA-9191, found by review): a wake turn whose route let no
	// request out produced nothing for a reason the waker needs. It used to read
	// as an agent that ran and chose to say nothing, with resume advice attached.
	it("relays the route's reason when a woken agent's turn could not route", async () => {
		let routeStop: AgentRouteStop | undefined;
		const reason = "No admissible route for the wake turn";
		const body = await peerWakeRelay(
			harness => {
				// The run ends where its next request would have gone: the stop
				// rides on `agent_end`, which is also where the session takes its
				// own latch from.
				routeStop = { code: "no_route", reason, retryable: false, route: "anthropic/claude-opus-5-5" };
				harness.emitAgentEnd(routeStop);
			},
			{
				session: harness => {
					Object.defineProperty(harness.session, "lastRouteStop", {
						get: () => routeStop,
						configurable: true,
					});
					Object.defineProperty(harness.session, "routeStopped", {
						get: () => routeStop !== undefined,
						configurable: true,
					});
				},
			},
		);
		expect(body).toContain(reason);
		expect(body).not.toContain(`write agent://${AGENT_ID}`);
	});

	it("marks a parent-owned structured wake that replies without yield", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: true,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;
		const warning = "SYSTEM WARNING: Structured subagent replied without calling yield.";

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "report your findings",
					display: false,
					details: { id: "msg-report", from: "Parent", message: "report your findings" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const waiting = new WaitTool(parent).execute("parent-wait", {});
			harness.emitAssistantText("Everything verified; writing the report now.");
			await finish?.(undefined);

			const job = (await waiting).details?.jobs?.[0];
			expect(job?.status).toBe("completed");
			expect(job?.resultText).toContain(warning);
			expect(job?.resultText).toContain("Everything verified; writing the report now.");
			expect(job?.resultText).not.toContain("after 3 reminders");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	// Regression (INFRA-9191, found by review): a parent-owned wake whose route
	// let no request out used to reach the parent as a completed job (unstructured)
	// or as a failure with no cause (structured). No request was made, so the job
	// fails and names the route in both modes.
	it.each([false, true])("fails a parent-owned wake that could not route (structured: %s)", async structured => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		let routeStop: AgentRouteStop | undefined;
		Object.defineProperty(harness.session, "lastRouteStop", { get: () => routeStop, configurable: true });
		Object.defineProperty(harness.session, "routeStopped", {
			get: () => routeStop !== undefined,
			configurable: true,
		});
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, structured, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;
		const reason = "No admissible route at the review marker";

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "report your findings",
					display: false,
					details: { id: "msg-route", from: "Parent", message: "report your findings" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const waiting = new WaitTool(parent).execute("parent-wait-route", {});
			routeStop = { code: "no_route", reason, retryable: false, route: "anthropic/claude-opus-5-5" };
			harness.emitAgentEnd(routeStop);
			await finish?.(undefined);

			const job = (await waiting).details?.jobs?.[0];
			expect(job?.status).toBe("failed");
			expect(JSON.stringify(job)).toContain(reason);
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	// Regression (INFRA-9191, round-three design): the wake's reason belongs to
	// the wake. Tree C read the session's route latch, which an explicit steer or
	// follow-up clears the moment it queues — before the relay and the parent's
	// job were built from it.
	it("fails a parent-owned wake whose route stop the session latch no longer holds", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		let routeStopped = false;
		let lastRouteStop: AgentRouteStop | undefined;
		Object.defineProperty(harness.session, "lastRouteStop", { get: () => lastRouteStop, configurable: true });
		Object.defineProperty(harness.session, "routeStopped", { get: () => routeStopped, configurable: true });
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;
		const reason =
			"The route is cooling; no request goes to anthropic/claude-opus-5-5 until 2026-12-29T16:00:00.000Z";

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "report your findings",
					display: false,
					details: { id: "msg-latch", from: "Parent", message: "report your findings" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const waiting = new WaitTool(parent).execute("parent-wait-latch", {});
			const stop: AgentRouteStop = {
				code: "model_cooldown",
				reason,
				retryable: true,
				route: "anthropic/claude-opus-5-5",
			};
			lastRouteStop = stop;
			routeStopped = true;
			harness.emitAgentEnd(stop);
			// Input queues while the turn finalizes: the session clears the latch
			// for the router, and the wake's own reason must survive it.
			routeStopped = false;
			await finish?.(undefined);

			const job = (await waiting).details?.jobs?.[0];
			expect(job?.status).toBe("failed");
			expect(JSON.stringify(job)).toContain("The route is cooling");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	// Regression (INFRA-9191, round-three review, finding 4): a wake that answered
	// its waker in prose has delivered its answer. A stop that lands after it ends
	// the waiting, not the work, and the waker is owed the answer rather than a
	// cancellation notice.
	it("relays the answer of a wake turn whose job was cancelled after it answered", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		AgentRegistry.global().register({
			id: "Peer",
			displayName: "Peer",
			kind: "sub",
			session: null,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "status?",
					display: false,
					details: { id: "msg-owner-answered", from: "Parent", message: "status?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
				{
					role: "custom",
					customType: "irc:incoming",
					content: "any news?",
					display: false,
					details: { id: "msg-peer-answered", from: "Peer", message: "any news?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const relayed = IrcBus.global().wait("Peer", { from: AGENT_ID }, 5000);
			// The turn answers, and only then is its job cancelled.
			harness.emitAssistantText("The roster lists eleven experiments.");
			// The job is cancelled and the turn then fails: neither undoes the
			// answer the waker was already given.
			expect(manager.cancel(AGENT_ID)).toBe(true);
			await finish?.(new Error("the stream failed after the answer"));

			const message = await relayed;
			expect(message?.body).toContain("eleven experiments");
			expect(message?.body.toLowerCase()).not.toContain("cancel");
			expect(message?.body).not.toContain("stream failed");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	// Regression (INFRA-9191, round-two review, finding 3): a cancelled wake job
	// aborts the turn before it writes anything, so there is no aborted record to
	// read. The waker must be told the turn was stopped, not that the agent was
	// asked and said nothing.
	it("tells a peer waker that a cancelled wake job stopped the turn", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		AgentRegistry.global().register({
			id: "Peer",
			displayName: "Peer",
			kind: "sub",
			session: null,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "status?",
					display: false,
					details: { id: "msg-owner-cancel", from: "Parent", message: "status?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
				{
					role: "custom",
					customType: "irc:incoming",
					content: "any news?",
					display: false,
					details: { id: "msg-peer-cancel", from: "Peer", message: "any news?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const relayed = IrcBus.global().wait("Peer", { from: AGENT_ID }, 5000);
			// The parent cancels its wake job: the turn is aborted before it writes
			// an assistant message of any kind.
			expect(manager.cancel(AGENT_ID)).toBe(true);
			await finish?.(undefined);

			const message = await relayed;
			expect(message).not.toBeNull();
			expect(message?.body.toLowerCase()).not.toContain("ended with no reply");
			expect(message?.body.toLowerCase()).toContain("cancel");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	// Regression (INFRA-9191, round-one review of the rebuild, finding 3): a wake
	// is cancelled by a stop of its own turn, never by an aborted turn an earlier
	// job left as the session's last assistant message.
	it("does not report a wake as cancelled for an abort an earlier job left behind", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		// The previous job's cancelled turn, still the session's tail.
		(harness.session as unknown as { state: { messages: AssistantMessage[] } }).state.messages.push({
			...assistantStopMessage([]),
			stopReason: "aborted",
			errorMessage: "Cancelled by caller",
		} as AssistantMessage);
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "status?",
					display: false,
					details: { id: "msg-stale-tail", from: "Parent", message: "status?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const waiting = new WaitTool(parent).execute("parent-wait-stale-tail", {});
			// This wake turn says nothing of its own and is never stopped.
			harness.emitAgentEnd();
			await finish?.(undefined);

			const job = (await waiting).details?.jobs?.[0];
			expect(JSON.stringify(job)).not.toContain("Cancelled by caller");
			expect(JSON.stringify(job)).toContain(AGENT_ID);
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	// Regression (INFRA-9191, round-one review of the rebuild, finding 4): the
	// partial prose a failed provider stream leaves behind is salvage, not the
	// answer the waker is told it got.
	it("relays a failed stream's reason rather than the partial text it left", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "what did you find?",
					display: false,
					details: { id: "msg-partial", from: "Parent", message: "what did you find?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const waiting = new WaitTool(parent).execute("parent-wait-partial", {});
			const failed = {
				...assistantStopMessage([{ type: "text", text: "Partial answer: the result is" }]),
				stopReason: "error",
				errorMessage: "529 overloaded_error",
			} as AssistantMessage;
			(harness.session as unknown as { state: { messages: AssistantMessage[] } }).state.messages.push(failed);
			harness.emitAssistantFailure(failed);
			harness.emitAgentEnd();
			await finish?.(undefined);

			const job = (await waiting).details?.jobs?.[0];
			expect(job?.status).toBe("failed");
			expect(JSON.stringify(job)).toContain("529 overloaded_error");
			expect(job?.resultText ?? "").not.toContain("Partial answer");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	// Regression (INFRA-9191, round-three review finding 5): an answer outranks a
	// failure. A wake that reported and only then met a blocked route delivered
	// its report; reporting the route instead told the parent "No answer was
	// produced" about a turn that produced one.
	it("delivers an unstructured wake's report even when a later attempt could not route", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		let routeStopped = false;
		let lastRouteStop: AgentRouteStop | undefined;
		Object.defineProperty(harness.session, "lastRouteStop", { get: () => lastRouteStop, configurable: true });
		Object.defineProperty(harness.session, "routeStopped", { get: () => routeStopped, configurable: true });
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: baseAgent, storeMaskCwd: "/tmp" });
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "what did you find?",
					display: false,
					details: { id: "msg-report", from: "Parent", message: "what did you find?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const waiting = new WaitTool(parent).execute("parent-wait-report", {});
			harness.emitAssistantText("The stall scanner reads its roster from the ConfigMaps.");
			const stop: AgentRouteStop = {
				code: "model_cooldown",
				reason: "The route is cooling; no request goes to anthropic/claude-opus-5-5 until 2026-12-29T16:05:00.000Z",
				retryable: true,
				route: "anthropic/claude-opus-5-5",
			};
			lastRouteStop = stop;
			routeStopped = true;
			harness.emitAgentEnd(stop);
			await finish?.(undefined);

			const job = (await waiting).details?.jobs?.[0];
			expect(job?.status).toBe("completed");
			expect(job?.resultText).toContain("reads its roster from the ConfigMaps");
			expect(JSON.stringify(job)).not.toContain("cooling");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	// Regression (INFRA-9191, found by review): the wait for a busy session is a
	// window the caller can cancel in. A reminder chosen before it must not be
	// dispatched after it: the run is over, and the prompt would start a turn
	// nobody is waiting for.
	it("stops dispatching a reminder when the caller cancels during the busy wait", async () => {
		const harness = createHarness();
		const id = "busy-abort-wake";
		const controller = new AbortController();
		let prompts = 0;
		let busyHookCalls = 0;
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", session: harness.session, status: "idle" });
		Object.assign(harness.session, {
			prompt: async () => {
				prompts += 1;
				if (prompts === 2) throw new AgentBusyError();
				if (prompts === 1) {
					harness.emitAssistantContent([{ type: "toolCall", id: "tool-1", name: "read", arguments: {} }]);
				} else {
					harness.emitAssistantText("retry answered");
				}
				return true;
			},
			// Called while the follow-up backs off from the busy session.
			setWorkPoolYieldItems: () => {
				if (prompts === 2 && ++busyHookCalls === 2) controller.abort("cancelled by caller");
			},
		});

		const result = await runSubagentFollowUpTurn({
			id,
			agent: baseAgent,
			message: "give me the table",
			structured: false,
			storeMaskCwd: "/tmp",
			signal: controller.signal,
		});

		expect(prompts).toBe(2);
		expect(result.aborted).toBe(true);
	});

	it.each(["", " \n "])("fails an empty structured owner wake (%p)", async reply => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: true,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "report your findings",
					display: false,
					details: { id: "msg-empty", from: "Parent", message: "report your findings" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const waiting = new WaitTool(parent).execute("parent-wait", {});
			harness.emitAssistantText(reply);
			await finish?.(undefined);

			const job = (await waiting).details?.jobs?.[0];
			expect(job?.status).toBe("failed");
			expect(job?.resultText).toBeUndefined();
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	it.each([
		["Everything verified; writing the report now.", "completed"],
		["", "failed"],
		[" \n ", "failed"],
	] as const)("marks a structured wake that a parent steer joins mid-turn (%p)", async (reply, status) => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		const registry = AgentRegistry.global();
		registry.register({
			id: "OtherAgent",
			displayName: "OtherAgent",
			kind: "sub",
			session: createHarness().session,
			status: "running",
		});
		registry.register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: true,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: registry,
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;

		try {
			// A peer starts the turn; the parent's queued request enters it afterwards.
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "is line 42 fine?",
					display: false,
					details: { id: "msg-peer", from: "OtherAgent", message: "is line 42 fine?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			harness.emitParentSteer("report your findings");
			const waiting = new WaitTool(parent).execute("parent-wait", {});
			harness.emitAssistantText(reply);
			await finish?.(undefined);

			const job = (await waiting).details?.jobs?.[0];
			expect(job?.status).toBe(status);
			if (status === "completed") {
				expect(job?.resultText).toContain('missing-yield="wake"');
				expect(job?.resultText).toContain("SYSTEM WARNING: Structured subagent replied without calling yield.");
				expect(job?.resultText).toContain(reply);
			}
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	it("delivers only a parent-owned structured wake's final report, with its warning", async () => {
		const manager = new AsyncJobManager({});
		const harness = createHarness({ asyncJobManager: manager });
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Parent",
			session: harness.session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(harness.session, {
			id: AGENT_ID,
			agent: baseAgent,
			structured: true,
			storeMaskCwd: "/tmp",
		});
		const observer = harness.wakeObserver();
		if (!observer) throw new Error("wake-turn observer was not registered");
		const parent = {
			cwd: "/tmp",
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Parent",
		} as unknown as ToolSession;

		try {
			const finish = observer([
				{
					role: "custom",
					customType: "irc:incoming",
					content: "report your findings",
					display: false,
					details: { id: "msg-narration", from: "Parent", message: "report your findings" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			]);
			const waiting = new WaitTool(parent).execute("parent-wait", {});
			harness.emitAssistantContent([
				{ type: "text", text: "Checking." },
				{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/a.ts" } },
			]);
			harness.emitAssistantText("Answer.");
			harness.emitAgentEnd();
			await finish?.(undefined);

			const job = (await waiting).details?.jobs?.[0];
			expect(job?.status).toBe("completed");
			expect(job?.resultText).toContain('missing-yield="wake"');
			expect(job?.resultText).toContain(
				"SYSTEM WARNING: Structured subagent replied without calling yield.\n\nAnswer.",
			);
			expect(job?.resultText).not.toContain("Checking.");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});
});
