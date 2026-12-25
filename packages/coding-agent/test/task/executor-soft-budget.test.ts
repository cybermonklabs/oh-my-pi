import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	attachIrcWakeTurnMonitor,
	buildBudgetNotice,
	resolveSoftRequestBudget,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import * as resultSummaryModule from "@oh-my-pi/pi-coding-agent/task/result-summary";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import { cfgTaskAgentSoftRequestBudget } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { captureHistoryFailureSink, HISTORY_FAILURE_KINDS } from "../helpers/history-failure";
import { PROBE_TEST_TIMEOUT_MS, runProbe } from "../helpers/probe";
import { createSessionDefaults } from "../helpers/session-defaults";

/**
 * Contracts under test — the soft request budget must degrade gracefully
 * instead of killing scouts into an unreachable state:
 *
 * 1. Crossing 1.5x the budget stops the free-running turn and drives ONE
 *    forced final `yield`, so the run finishes as a normal completion with a
 *    partial report — not as an abort with no output.
 * 2. If the agent still refuses to yield (grace exhausted → hard abort), a
 *    kept-alive agent stays adopted (`idle`), so `irc` can message/resume it
 *    with the same RPC lifecycle/progress frames as the original run.
 * 3. Caller-signal aborts only stop the run: the agent stays resumable via
 *    `irc`.
 */

interface MockSessionHandle {
	session: AgentSession;
	prompts: Array<{ text: string; options?: PromptOptions }>;
	sentUserMessages: Array<{
		content: string | unknown[];
		options?: { deliverAs?: "steer" | "followUp" | "aside"; attribution?: "user" | "agent" };
	}>;
	abortCalls: () => number;
	disposeCalls: () => number;
	emit: (event: AgentSessionEvent) => void;
	pushMessage: (message: unknown) => void;
	wakeObserver: () =>
		| ((records: CustomMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined)
		| undefined;
}

function assistantText(text: string, stopReason: "stop" | "aborted" = "stop") {
	return { role: "assistant" as const, content: [{ type: "text" as const, text }], stopReason };
}

/**
 * The session manager the executor built for a mock session. A real
 * `AgentSession` closes the manager it was built with when it disposes, which
 * gives up that journal's ownership lease; the mock has to do the same or the
 * parked transcript stays claimed by this process.
 */
const mockOwnedManagers = new WeakMap<AgentSession, SessionManager>();

function createMockSession(
	onPrompt: (params: {
		promptIndex: number;
		emit: (event: AgentSessionEvent) => void;
		pushMessage: (message: unknown) => void;
	}) => void | Promise<void>,
	onAbort?: () => void | Promise<void>,
): MockSessionHandle {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const messages: unknown[] = [];
	const prompts: Array<{ text: string; options?: PromptOptions }> = [];
	const sentUserMessages: MockSessionHandle["sentUserMessages"] = [];
	let abortCount = 0;
	let disposeCount = 0;
	const disposers: Array<() => void> = [];
	let promptIndex = 0;
	let ircWakeTurnObserver:
		| ((records: CustomMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined)
		| undefined;

	const emit = (event: AgentSessionEvent) => {
		// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may change during dispatch
		for (const listener of [...listeners]) listener(event);
	};

	const session: Partial<AgentSession> = {
		...createSessionDefaults(),
		state: { messages: [] } as never,
		agent: { state: { systemPrompt: ["test"] } } as never,
		model: { api: "anthropic-messages" } as never,
		extensionRunner: undefined as never,
		sessionManager: { appendSessionInit: () => {} } as never,
		settings: Settings.isolated(),
		getActiveToolNames: () => ["read", "yield"],
		getEnabledToolNames: () => ["read", "yield"],
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async (text: string, options?: PromptOptions) => {
			promptIndex += 1;
			prompts.push({ text, options });
			await onPrompt({ promptIndex, emit, pushMessage: message => messages.push(message) });
			return true;
		},
		getLastAssistantMessage: () => messages[messages.length - 1] as never,
		sendUserMessage: async (content, options) => {
			sentUserMessages.push({ content, options });
		},
		setIrcWakeTurnObserver: observer => {
			ircWakeTurnObserver = observer;
		},
		trackIrcReply: () => {},
		isParentIrcSteer: () => false,
		deliverIrcMessage: async msg => {
			const record: CustomMessage = {
				role: "custom",
				customType: "irc:incoming",
				content: msg.body,
				display: true,
				details: { id: msg.id, from: msg.from, message: msg.body },
				attribution: "agent",
				timestamp: msg.ts,
			};
			const finishObservation = ircWakeTurnObserver?.([record]);
			const yieldMessage = {
				role: "assistant" as const,
				content: [
					{
						type: "toolCall" as const,
						id: "tool-irc-yield",
						name: "yield",
						arguments: { data: { report: "resumed findings" } },
					},
				],
				stopReason: "toolUse" as const,
			};
			messages.push(yieldMessage);
			emit({ type: "agent_start" } as AgentSessionEvent);
			emit({ type: "message_end", message: yieldMessage } as unknown as AgentSessionEvent);
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-irc-yield",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { report: "resumed findings" } },
				},
				isError: false,
			} as AgentSessionEvent);
			emit({ type: "agent_end", messages: [yieldMessage] } as unknown as AgentSessionEvent);
			await finishObservation?.();
			return "woken";
		},
		abort: async () => {
			abortCount += 1;
			await onAbort?.();
		},
		// As AgentSession's do: teardowns registered here run when the session is disposed.
		addDisposer: (dispose: () => void) => {
			disposers.push(dispose);
		},
		dispose: async () => {
			disposeCount += 1;
			for (const dispose of disposers.splice(0)) dispose();
			await mockOwnedManagers.get(session as AgentSession)?.close();
		},
	};

	return {
		session: session as AgentSession,
		prompts,
		sentUserMessages,
		abortCalls: () => abortCount,
		disposeCalls: () => disposeCount,
		emit,
		pushMessage: message => messages.push(message),
		wakeObserver: () => ircWakeTurnObserver,
	};
}

function mockCreateAgentSession(session: AgentSession) {
	return vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		if (options?.sessionManager) mockOwnedManagers.set(session, options.sessionManager);
		// As createAgentSession does: the session works on the session manager and settings it was given (its
		// disposal writes the agent's revive inputs through them), and the agent's registry record takes the
		// session, the file that manager opened (the file a warm revive of the parked agent reopens) and the
		// running status: a fresh spawn registers its id, which the run reserved first; a revive attaches the
		// session to the parked ref it was handed.
		const sessionManager = options?.sessionManager;
		if (sessionManager) Object.assign(session, { sessionManager });
		if (options?.settings) Object.assign(session, { settings: options.settings });
		const id = options?.agentId;
		if (id !== undefined && sessionManager) {
			const registry = AgentRegistry.global();
			const sessionFile = sessionManager.getSessionFile() ?? null;
			if (options?.expectedAgentRef === null) {
				registry.register({ id, displayName: id, kind: "sub", session, sessionFile, status: "running" });
			} else if (registry.attachSession(id, session, sessionFile)) {
				registry.setStatus(id, "running");
			}
		}
		return {
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		} satisfies CreateAgentSessionResult;
	});
}
// Use a bundled scout so these runSubprocess tests exercise the built-in
// ceiling together with a lower task.softRequestBudget setting.
const baseAgent: AgentDefinition = {
	name: "scout",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

describe("runSubprocess soft request budget", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		IrcBus.resetGlobalForTests();
		tempDir = TempDir.createSync("@pi-soft-budget-");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		IrcBus.resetGlobalForTests();
		tempDir[Symbol.dispose]();
	});

	function baseOptions(id: string, eventBus?: EventBus, subagentEventBus?: EventBus) {
		return {
			cwd: "/tmp",
			agent: baseAgent,
			task: "inventory the api surface",
			index: 0,
			id,
			settings: Settings.isolated({ "task.softRequestBudget": 2 }),
			// Holds no catalog: a park asks it for the model its session ran on, which no test here registers.
			modelRegistry: { refresh: async () => {}, find: () => undefined } as unknown as ModelRegistry,
			enableLsp: false,
			artifactsDir: tempDir.path(),
			eventBus,
			subagentEventBus: subagentEventBus ?? eventBus,
		};
	}

	function registerRunning(id: string, session: AgentSession, sessionFile: string | null = null) {
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session,
			sessionFile,
			status: "running",
		});
	}

	it("a budget stop drives one forced final yield and finishes as a normal completion", async () => {
		const id = "BudgetScout";
		let abortCallsAtReminder: number | undefined;
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex === 1) {
				// Free-running exploration: budget 2 → stop threshold 3.
				for (let i = 1; i <= 3; i++) {
					const message = assistantText(`exploring ${i}`, i === 3 ? "aborted" : "stop");
					pushMessage(message);
					emit({ type: "message_end", message } as unknown as AgentSessionEvent);
				}
				return;
			}
			// The forced wrap-up reminder: answer it with a terminal yield.
			abortCallsAtReminder = handle.abortCalls();
			const yieldMessage = {
				role: "assistant" as const,
				content: [
					{
						type: "toolCall" as const,
						id: "tool-forced-yield",
						name: "yield",
						arguments: { data: { report: "partial findings" } },
					},
				],
				stopReason: "toolUse" as const,
			};
			pushMessage(yieldMessage);
			emit({ type: "message_end", message: yieldMessage } as unknown as AgentSessionEvent);
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-forced-yield",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { report: "partial findings" } },
				},
				isError: false,
			} as AgentSessionEvent);
		});
		const createAgentSessionSpy = mockCreateAgentSession(handle.session);
		const parentSessionFile = `${tempDir.path()}/parent.jsonl`;

		const result = await runSubprocess({ ...baseOptions(id), sessionFile: parentSessionFile });

		// The budget stop aborted the free-running turn exactly once before the
		// wrap-up reminder; the second abort (after the terminal yield) is the
		// normal post-yield terminate.
		expect(abortCallsAtReminder).toBe(1);
		// The budget stop forces a synthetic terminal yield.
		expect(handle.prompts).toHaveLength(2);
		expect(handle.prompts[1]?.options?.synthetic).toBe(true);
		expect(handle.prompts[1]?.options?.toolChoice).toEqual({ type: "tool", name: "yield" });
		expect(handle.sentUserMessages).toContainEqual({
			content: buildBudgetNotice(2, 2),
			options: { deliverAs: "steer", attribution: "agent" },
		});
		const createOptions = createAgentSessionSpy.mock.calls[0]?.[0];
		expect(createOptions?.sessionManager?.getHeader()?.parentSession).toBe(parentSessionFile);
		// The forced yield finalizes as a normal completion, not an abort.
		expect(result.aborted).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(result.abortReason).toBeUndefined();
		expect(JSON.parse(result.output)).toEqual({ report: "partial findings" });
		// A "completed" result must still say it crossed budget and how to
		// resume: the parent otherwise has no signal to continue this agent
		// instead of spawning a successor that rereads its handoff.
		expect(result.budgetCrossed).toBe(true);
		expect(result.softRequestBudget).toBe(2);
		// The agent stays a live, adopted peer.
		expect(AgentRegistry.global().get(id)?.status).toBe("idle");
		expect(AgentLifecycleManager.global().has(id)).toBe(true);
		expect(handle.disposeCalls()).toBe(0);
		const summary = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
		expect(summary).toContain("crossed its soft request budget");
		expect(summary).toContain(`write agent://${id}`);
	});

	it("a budget hard-abort keeps the kept-alive agent adopted and messageable via irc", async () => {
		const id = "StubbornScout";
		const eventBus = new EventBus();
		const frames: RpcSubagentFrame[] = [];
		let resolveFollowUpTerminal: (() => void) | undefined;
		const waitForFollowUpTerminal = (): Promise<void> => {
			const deferred = Promise.withResolvers<void>();
			resolveFollowUpTerminal = deferred.resolve;
			return deferred.promise;
		};
		const rpcRegistry = new RpcSubagentRegistry(eventBus, frame => {
			frames.push(frame);
			if (frame.type !== "subagent_lifecycle" || frame.payload.status === "started") return;
			const resolve = resolveFollowUpTerminal;
			resolveFollowUpTerminal = undefined;
			resolve?.();
		});
		rpcRegistry.setSubscriptionLevel("progress");
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex !== 1) return;
			// Configuration alone must not show an advisor to remote observers.
			expect(
				frames.some(frame => frame.type === "subagent_progress" && frame.payload.progress.advisor === true),
			).toBe(false);
			// Model discovery can attach the runtime after the monitor subscribes.
			advisorActive.mockReturnValue(true);
			// Never yields: budget 2 → stop at 3, grace exhausted at 3 + 5 = 8.
			for (let i = 1; i <= 8; i++) {
				const message = assistantText(`burning request ${i}`);
				pushMessage(message);
				emit({ type: "message_end", message } as unknown as AgentSessionEvent);
				if (i === 1) {
					const advisedProgress = frames.find(
						frame => frame.type === "subagent_progress" && frame.payload.progress.advisor === true,
					);
					expect(advisedProgress).toMatchObject({ payload: { progress: { requests: 0 } } });
					// Losing the runtime later must not erase this run's advised history.
					advisorActive.mockReturnValue(false);
				}
			}
		});
		const advisorActive = vi.spyOn(handle.session, "isAdvisorActive");
		mockCreateAgentSession(handle.session);

		const result = await runSubprocess({
			...baseOptions(id, eventBus),
			agent: { ...baseAgent, advisor: true },
		});

		expect(result.aborted).toBe(true);
		expect(result.abortReason).toMatch(/Soft request budget exceeded/);
		expect(result.advisor).toBe(true);
		// Resumable stop, not a terminal kill: the ref stays adopted and live.
		expect(AgentRegistry.global().get(id)?.status).toBe("idle");
		expect(AgentLifecycleManager.global().has(id)).toBe(true);
		expect(handle.disposeCalls()).toBe(0);

		const expectRpcTurn = (advised: boolean): void => {
			expect(frames[0]).toMatchObject({
				type: "subagent_lifecycle",
				payload: { id, status: "started" },
			});
			const firstProgress = frames.find(frame => frame.type === "subagent_progress");
			expect(firstProgress).toBeDefined();
			expect(firstProgress?.payload.progress.advisor === true).toBe(advised);
			if (advised) {
				// The badge must appear before the awakened agent emits its first request.
				expect(firstProgress?.payload.progress.requests).toBe(0);
			}
			expect(frames.at(-1)).toMatchObject({
				type: "subagent_lifecycle",
				payload: { id, status: "completed" },
			});
		};

		frames.length = 0;
		advisorActive.mockReturnValue(true);
		const idleTerminal = waitForFollowUpTerminal();
		const idleReceipt = await new IrcBus().send({ from: "Main", to: id, body: "resume your inventory" });
		expect(idleReceipt.outcome).toBe("woken");
		await idleTerminal;
		expectRpcTurn(true);

		await AgentLifecycleManager.global().park(id);
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");
		const parked = await SessionManager.open(`${tempDir.path()}/${id}.jsonl`);
		parked.appendMessage({
			role: "user",
			content: "inventory the api surface",
			timestamp: Date.now(),
		});
		await parked.flush();
		await parked.close();
		frames.length = 0;
		// Parking can rebuild an unadvised session; don't retain the prior turn's marker.
		advisorActive.mockReturnValue(false);
		const revivedTerminal = waitForFollowUpTerminal();
		const revivedReceipt = await new IrcBus().send({ from: "Main", to: id, body: "resume after parking" });
		expect(revivedReceipt.outcome).toBe("revived");
		await revivedTerminal;
		expectRpcTurn(false);
		rpcRegistry.dispose();
	});

	it("fails an irc wake when the parked transcript has no message history", async () => {
		const id = "BlankScout";
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex !== 1) return;
			// Never yields: budget 2 → stop at 3, grace exhausted at 8.
			for (let i = 1; i <= 8; i++) {
				const message = assistantText(`burning request ${i}`);
				pushMessage(message);
				emit({ type: "message_end", message } as unknown as AgentSessionEvent);
			}
		});
		mockCreateAgentSession(handle.session);

		const result = await runSubprocess(baseOptions(id));
		expect(result.aborted).toBe(true);
		await AgentLifecycleManager.global().park(id);
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");

		const receipt = await new IrcBus().send({ from: "Main", to: id, body: "resume your inventory" });
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain(`Cannot revive subagent "${id}"`);
		expect(receipt.error).toContain("no message history");
		expect(AgentRegistry.global().get(id)?.session ?? null).toBeNull();
	});

	it("a shutdown racing a budget hard-abort follows the shutdown release path", async () => {
		// Regression: a process shutdown that lands right after the soft-budget
		// grace hard-aborts must supersede the budget reason, so the subagent is
		// released (disposed + unregistered, restorable as parked) instead of
		// being left adopted and alive past AgentLifecycleManager.dispose().
		const id = "RacedScout";
		const rootSessionFile = `${tempDir.path()}/main.jsonl`;
		const workerSessionFile = `${tempDir.path()}/main/${id}.jsonl`;
		await Bun.write(rootSessionFile, "");
		await Bun.write(
			workerSessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-08-13T17:14:48.000Z", cwd: "/tmp" }),
				JSON.stringify({
					type: "session_init",
					id: "si",
					parentId: null,
					timestamp: "2026-08-13T17:14:48.000Z",
					systemPrompt: "system",
					task: "work",
					tools: ["read"],
				}),
			].join("\n"),
		);
		const controller = new AbortController();
		// abort #1 = budget soft-stop (abortSent still false); abort #2 =
		// budget hard-abort's abortActiveSession (abortReason already "budget").
		// Fire the shutdown only on #2 so it must supersede the budget reason.
		let abortInvocations = 0;
		const handle = createMockSession(
			({ promptIndex, emit, pushMessage }) => {
				if (promptIndex !== 1) return;
				// Never yields: budget 2 → stop at 3, grace exhausted at 8.
				for (let i = 1; i <= 8; i++) {
					const message = assistantText(`burning request ${i}`);
					pushMessage(message);
					emit({ type: "message_end", message } as unknown as AgentSessionEvent);
				}
			},
			() => {
				abortInvocations += 1;
				if (abortInvocations >= 2 && !controller.signal.aborted) {
					controller.abort(ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
				}
			},
		);
		mockCreateAgentSession(handle.session);

		const result = await runSubprocess({
			...baseOptions(id),
			artifactsDir: path.join(tempDir.path(), "main"),
			signal: controller.signal,
		});

		expect(result.aborted).toBe(true);
		expect(AgentRegistry.global().get(id)).toBeUndefined();
		expect(handle.disposeCalls()).toBeGreaterThanOrEqual(1);
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		const restored = new AgentRegistry();
		await registerPersistedSubagents(restored, rootSessionFile);
		expect(restored.get(id)?.status).toBe("parked");
	});

	it("manager shutdown restores a running kept-alive agent as parked without a tombstone", async () => {
		const id = "ShutdownScout";
		const rootSessionFile = `${tempDir.path()}/main.jsonl`;
		const workerSessionFile = `${tempDir.path()}/main/${id}.jsonl`;
		await Bun.write(rootSessionFile, "");
		await Bun.write(
			workerSessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-08-13T17:14:48.000Z", cwd: "/tmp" }),
				JSON.stringify({
					type: "session_init",
					id: "si",
					parentId: null,
					timestamp: "2026-08-13T17:14:48.000Z",
					systemPrompt: "system",
					task: "work",
					tools: ["read"],
				}),
			].join("\n"),
		);
		const promptStarted = Promise.withResolvers<void>();
		const promptStopped = Promise.withResolvers<void>();
		const handle = createMockSession(
			async ({ promptIndex }) => {
				if (promptIndex !== 1) return;
				promptStarted.resolve();
				await promptStopped.promise;
			},
			() => promptStopped.resolve(),
		);
		mockCreateAgentSession(handle.session);
		const manager = new AsyncJobManager({ maxRunningJobs: 1 });
		AsyncJobManager.setInstance(manager);
		manager.register(
			"task",
			"shutdown regression",
			async ({ signal }) => {
				const result = await runSubprocess({
					...baseOptions(id),
					artifactsDir: path.join(tempDir.path(), "main"),
					signal,
				});
				return result.output;
			},
			{ ownerId: "Main", agentId: id },
		);

		await promptStarted.promise;
		await manager.dispose({ timeoutMs: 1_000 });
		AsyncJobManager.setInstance(undefined);

		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		expect(AgentRegistry.global().get(id)).toBeUndefined();
		const restoredRegistry = new AgentRegistry();
		await registerPersistedSubagents(restoredRegistry, rootSessionFile);
		expect(restoredRegistry.get(id)?.status).toBe("parked");
	});

	it("a nested spawn reaches the root RPC surface through the inherited observability bus", async () => {
		const id = "WiringScout";
		// Separate session and observability buses, the way the CLI wires them.
		const sessionBus = new EventBus();
		const treeBus = new EventBus();
		const frames: RpcSubagentFrame[] = [];
		let resolveTerminalLatch: (() => void) | undefined;
		const waitForTerminal = (): Promise<void> => {
			const deferred = Promise.withResolvers<void>();
			resolveTerminalLatch = deferred.resolve;
			return deferred.promise;
		};
		const rpcRegistry = new RpcSubagentRegistry(treeBus, frame => {
			frames.push(frame);
			if (frame.type !== "subagent_lifecycle" || frame.payload.status === "started") return;
			resolveTerminalLatch?.();
			resolveTerminalLatch = undefined;
		});
		rpcRegistry.setSubscriptionLevel("events");
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex !== 1) return;
			// The depth-2 executor publishes on the bus its spawner handed down —
			// captured from the real spawn options, not the test's own bus.
			capturedOptions?.subagentEventBus?.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: `${id}.Grandkid`,
				agent: "task",
				agentSource: "bundled",
				status: "started",
				parentToolCallId: "call-grandkid",
				index: 2,
			});
			const message = assistantText("settling");
			pushMessage(message);
			emit({ type: "message_end", message } as unknown as AgentSessionEvent);
		});
		let capturedOptions: { subagentEventBus?: EventBus } | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			// Session creation registers the id, as the SDK does once the run reserved it.
			registerRunning(id, handle.session);
			return {
				session: handle.session,
				extensionsResult: {} as unknown as LoadExtensionsResult,
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			} satisfies CreateAgentSessionResult;
		});

		const terminal = waitForTerminal();
		await runSubprocess(baseOptions(id, sessionBus, treeBus));
		await terminal;

		// The spawn wiring inherited the tree bus into the nested session.
		expect(capturedOptions?.subagentEventBus).toBe(treeBus);
		// The root RPC surface observed the depth-1 run…
		expect(frames.some(frame => frame.type === "subagent_lifecycle" && frame.payload.id === id)).toBe(true);
		// …and the depth-2 frame published on the inherited bus.
		expect(frames.some(frame => frame.type === "subagent_lifecycle" && frame.payload.id === `${id}.Grandkid`)).toBe(
			true,
		);
	});

	it("an aliased observability bus does not duplicate lifecycle frames", async () => {
		const id = "AliasScout";
		// An SDK caller wiring the same EventBus into both slots must not see
		// every frame twice — the executor skips the aliased re-emit.
		const sharedBus = new EventBus();
		const settled: string[] = [];
		const terminal = Promise.withResolvers<void>();
		sharedBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => {
			const payload = frame as { id?: string; status?: string };
			if (payload.id !== id) return;
			if (payload.status === "started") return;
			settled.push(payload.status ?? "");
			terminal.resolve();
		});
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex !== 1) return;
			const message = assistantText("settling");
			pushMessage(message);
			emit({ type: "message_end", message } as unknown as AgentSessionEvent);
		});
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			// Session creation registers the id, as the SDK does once the run reserved it.
			registerRunning(id, handle.session);
			return {
				session: handle.session,
				extensionsResult: {} as unknown as LoadExtensionsResult,
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			} satisfies CreateAgentSessionResult;
		});

		await runSubprocess(baseOptions(id, sharedBus, sharedBus));
		await terminal.promise;

		expect(settled).toEqual(["completed"]);
	});

	it("a caller-signal abort keeps the kept-alive agent resumable via irc", async () => {
		const id = "CancelledScout";
		const controller = new AbortController();
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex !== 1) return;
			const message = assistantText("working");
			pushMessage(message);
			emit({ type: "message_end", message } as unknown as AgentSessionEvent);
			controller.abort();
		});
		mockCreateAgentSession(handle.session);

		const result = await runSubprocess({ ...baseOptions(id), signal: controller.signal });

		expect(result.aborted).toBe(true);
		expect(AgentRegistry.global().get(id)?.status).toBe("idle");
		expect(AgentLifecycleManager.global().has(id)).toBe(true);
		expect(handle.disposeCalls()).toBe(0);

		const receipt = await new IrcBus().send({ from: "Main", to: id, body: "resume" });
		expect(receipt.outcome).toBe("woken");
	});

	it("attachIrcWakeTurnMonitor steers at budget and aborts wake turn at 1.5x budget", async () => {
		const id = "WakeBudgetScout";
		const eventBus = new EventBus();
		const lifecycleFrames: Array<{ status?: string }> = [];
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => {
			lifecycleFrames.push(frame as { status?: string });
		});

		const handle = createMockSession(() => {});
		AgentRegistry.global().register({
			id: "PeerAgent",
			displayName: "PeerAgent",
			kind: "sub",
			session: null,
			status: "idle",
		});
		registerRunning(id, handle.session);
		attachIrcWakeTurnMonitor(handle.session, {
			id,
			agent: baseAgent,
			softRequestBudget: 2,
			softRequestBudgetNotice: true,
			eventBus,
			storeMaskCwd: "/tmp",
		});

		const observer = handle.wakeObserver();
		expect(observer).toBeDefined();

		const record: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content: "wake up and work",
			display: true,
			details: { id: "msg-1", from: "PeerAgent", message: "wake up and work" },
			attribution: "agent",
			timestamp: Date.now(),
		};

		const finishTurn = observer!([record]);
		expect(finishTurn).toBeDefined();

		// Request 1: should not steer or abort
		const msg1 = assistantText("first request");
		handle.pushMessage(msg1);
		handle.emit({ type: "message_end", message: msg1 } as unknown as AgentSessionEvent);
		expect(handle.sentUserMessages).toHaveLength(0);
		expect(handle.abortCalls()).toBe(0);

		// Request 2 (budget = 2 reached): should steer with budget notice
		const msg2 = assistantText("second request");
		handle.pushMessage(msg2);
		handle.emit({ type: "message_end", message: msg2 } as unknown as AgentSessionEvent);
		await Promise.resolve();
		expect(handle.sentUserMessages).toContainEqual({
			content: buildBudgetNotice(2, 2),
			options: { deliverAs: "steer", attribution: "agent" },
		});
		expect(handle.abortCalls()).toBe(0);

		// Request 3 (stop threshold = 2 * 1.5 = 3 reached): should abort turn
		const msg3 = assistantText("third request");
		handle.pushMessage(msg3);
		handle.emit({ type: "message_end", message: msg3 } as unknown as AgentSessionEvent);
		expect(handle.abortCalls()).toBe(1);

		// Finish turn
		const relay = IrcBus.global().wait("PeerAgent", { from: id }, 1000);
		await finishTurn!(undefined);

		// Verify relay message sent to peer on IrcBus carries soft request budget abort reason
		const relayMsg = await relay;
		expect(relayMsg).toBeDefined();
		expect(relayMsg?.body).toMatch(/Soft request budget exceeded \(3 requests; budget 2\)/);

		// Verify lifecycle ended as aborted
		const lastFrame = lifecycleFrames.at(-1);
		expect(lastFrame?.status).toBe("aborted");
	});

	// If this regresses, a wake turn that yielded and then ended on a history failure settles as completed, or the
	// registry takes its failed yield as the agent's accepted result: the failure is dropped because the turn had
	// already yielded.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)("fails a yielded wake turn that ended on %s", async (_name, Failure) => {
		const id = `WakeGuard${Failure.name}`;
		const eventBus = new EventBus();
		const lifecycleFrames: Array<{ status?: string }> = [];
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => {
			lifecycleFrames.push(frame as { status?: string });
		});
		const handle = createMockSession(() => {});
		AgentRegistry.global().register({
			id: "PeerAgent",
			displayName: "PeerAgent",
			kind: "sub",
			session: null,
			status: "idle",
		});
		registerRunning(id, handle.session);
		attachIrcWakeTurnMonitor(handle.session, { id, agent: baseAgent, eventBus, storeMaskCwd: "/tmp" });
		const finishTurn = handle.wakeObserver()?.([
			{
				role: "custom",
				customType: "irc:incoming",
				content: "summarize",
				display: true,
				details: { id: "msg-guard", from: "PeerAgent", message: "summarize" },
				attribution: "agent",
				timestamp: Date.now(),
			},
		]);
		if (!finishTurn) throw new Error("Expected the wake observer to watch the turn");
		const yieldMessage = {
			role: "assistant" as const,
			content: [
				{
					type: "toolCall" as const,
					id: "tool-wake-yield",
					name: "yield",
					arguments: { data: { report: "done" } },
				},
			],
			stopReason: "toolUse" as const,
		};
		handle.pushMessage(yieldMessage);
		handle.emit({ type: "message_end", message: yieldMessage } as unknown as AgentSessionEvent);
		handle.emit({
			type: "tool_execution_end",
			toolCallId: "tool-wake-yield",
			toolName: "yield",
			result: {
				content: [{ type: "text", text: "Result submitted." }],
				details: { status: "success", data: { report: "done" } },
			},
			isError: false,
		} as AgentSessionEvent);

		await finishTurn(new Failure("finish the wake turn"));

		expect(lifecycleFrames.at(-1)?.status).toBe("failed");
		expect(AgentRegistry.global().get(id)?.lifecycle?.acceptedAt).toBeUndefined();
	});

	/** A wake turn of a fresh agent `id`, woken by `record`, that ends on `failure`; answers the sink's reports. */
	async function failWakeTurn(id: string, record: CustomMessage, failure: Error, beforeEnd?: () => void) {
		const handle = createMockSession(() => {});
		AgentRegistry.global().register({
			id: "PeerAgent",
			displayName: "PeerAgent",
			kind: "sub",
			session: null,
			status: "idle",
		});
		registerRunning(id, handle.session);
		attachIrcWakeTurnMonitor(handle.session, {
			id,
			agent: baseAgent,
			eventBus: new EventBus(),
			storeMaskCwd: "/tmp",
		});
		const finishTurn = handle.wakeObserver()?.([record]);
		if (!finishTurn) throw new Error("Expected the wake observer to watch the turn");
		beforeEnd?.();
		const sink = captureHistoryFailureSink();
		try {
			await finishTurn(failure);
			return sink.reports;
		} finally {
			sink.restore();
		}
	}

	// If this regresses, a wake turn no route reports (no wake job, no message result, no waker to relay to) counts its
	// history failure as reported when the turn folds it into its result, and the failure reaches nobody.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)("sends %s of a wake turn with nothing to deliver to the process sink", async (_name, Failure) => {
		const failure = new Failure("finish the wake turn");
		const reports = await failWakeTurn(
			`WakeOrphan${Failure.name}`,
			{
				role: "custom",
				customType: "irc:incoming",
				content: "everyone: status?",
				display: true,
				details: { id: "msg-broadcast", from: "PeerAgent", message: "everyone: status?", broadcast: true },
				attribution: "agent",
				timestamp: Date.now(),
			},
			failure,
		);

		expect(reports).toEqual([{ work: "Subagent wake turn", error: failure }]);
	});

	// If this regresses, a wake turn whose relay told the waker of the failure reports it to the sink as well.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)("reports %s of a wake turn only through the relay that reached its waker", async (_name, Failure) => {
		const id = `WakeRelayed${Failure.name}`;
		const failure = new Failure("finish the wake turn");
		let relayed: Promise<{ body: string } | null> | undefined;
		const reports = await failWakeTurn(
			id,
			{
				role: "custom",
				customType: "irc:incoming",
				content: "summarize",
				display: true,
				details: { id: "msg-direct", from: "PeerAgent", message: "summarize" },
				attribution: "agent",
				timestamp: Date.now(),
			},
			failure,
			() => {
				relayed = IrcBus.global().wait("PeerAgent", { from: id }, 1000);
			},
		);

		expect((await relayed)?.body).toContain(failure.message);
		expect(reports).toEqual([]);
	});

	/**
	 * Drives a user-prompted wake turn of `id`, owned by `OwnerAgent`, that yields and then ends on `failure`, with
	 * `asyncJobManager` as its session's job manager, and answers the process sink's reports once the job manager has
	 * settled every delivery.
	 */
	async function failYieldedWakeTurn(
		id: string,
		asyncJobManager: unknown,
		failure: Error,
	): Promise<{ reports: Array<{ work: string; error: unknown }>; thrown: unknown }> {
		const handle = createMockSession(() => {});
		Object.assign(handle.session, { asyncJobManager });
		AgentRegistry.global().register({
			id: "OwnerAgent",
			displayName: "OwnerAgent",
			kind: "sub",
			session: null,
			status: "idle",
		});
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session: handle.session,
			sessionFile: null,
			status: "running",
			parentId: "OwnerAgent",
		});
		attachIrcWakeTurnMonitor(handle.session, {
			id,
			agent: baseAgent,
			eventBus: new EventBus(),
			storeMaskCwd: "/tmp",
			structured: false,
			artifactsDir: tempDir.path(),
		});
		const finishTurn = handle.wakeObserver()?.([
			{
				role: "user",
				content: "status?",
				attribution: "user",
				timestamp: Date.now(),
			} as unknown as CustomMessage,
		]);
		if (!finishTurn) throw new Error("Expected the wake observer to watch the turn");
		const yieldMessage = {
			role: "assistant" as const,
			content: [{ type: "toolCall" as const, id: "tool-wake-yield", name: "yield", arguments: { data: "status" } }],
			stopReason: "toolUse" as const,
		};
		handle.pushMessage(yieldMessage);
		handle.emit({ type: "message_end", message: yieldMessage } as unknown as AgentSessionEvent);
		handle.emit({
			type: "tool_execution_end",
			toolCallId: "tool-wake-yield",
			toolName: "yield",
			result: {
				content: [{ type: "text", text: "Result submitted." }],
				details: { status: "success", data: "status" },
			},
			isError: false,
		} as AgentSessionEvent);
		const sink = captureHistoryFailureSink();
		try {
			const thrown = await Promise.resolve(finishTurn(failure)).then(
				() => undefined,
				(error: unknown) => error,
			);
			// A finish that threw leaves its wake job running until the manager is disposed.
			if (asyncJobManager instanceof AsyncJobManager && thrown === undefined) {
				await asyncJobManager.waitForAll();
				await asyncJobManager.drainDeliveries({ timeoutMs: 5_000 });
			}
			await new Promise<void>(resolve => setImmediate(resolve));
			return { reports: sink.reports, thrown };
		} finally {
			sink.restore();
		}
	}

	// If this regresses, a wake turn whose message result the job manager dead-letters counts the failure that result
	// carries as delivered once it was published.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)(
		"sends %s of a wake turn whose published result is dead-lettered to the process sink",
		async (_name, Failure) => {
			const id = `WakeDeadLetter${Failure.name}`;
			const failure = new Failure("finish the wake turn");
			const publishCompleted = vi.fn(() => id);
			const awaitDelivery = vi.fn(async () => false);
			const { reports, thrown } = await failYieldedWakeTurn(id, { publishCompleted, awaitDelivery }, failure);
			expect(thrown).toBeUndefined();
			expect(publishCompleted).toHaveBeenCalledTimes(1);
			expect(awaitDelivery).toHaveBeenCalledWith(id);
			expect(reports).toEqual([{ work: "Subagent wake turn", error: failure }]);
		},
	);

	// If this regresses, a registered wake job whose owner has no delivery sink counts the failure its outcome carries
	// as delivered, though the job manager dead-letters the outcome.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)(
		"sends %s of a wake job whose owner has no delivery sink to the process sink",
		async (_name, Failure) => {
			const id = `WakeJobNoSink${Failure.name}`;
			const failure = new Failure("finish the wake turn");
			const manager = new AsyncJobManager({});
			try {
				const { reports, thrown } = await failYieldedWakeTurn(id, manager, failure);
				expect(thrown).toBeUndefined();
				expect(manager.getJob(id)?.status).toBe("failed");
				expect(reports).toEqual([{ work: "Subagent wake turn", error: failure }]);
			} finally {
				await manager.dispose({ timeoutMs: 0 });
			}
		},
	);

	// If this regresses, a wake job's outcome counts as delivered because its owner had a sink when the job settled,
	// though the sink was gone at the attempt that resolved it, which dead-letters the outcome.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)(
		"sends %s of a wake job whose owner's sink is gone at delivery to the process sink",
		async (_name, Failure) => {
			const id = `WakeJobSinkGone${Failure.name}`;
			const failure = new Failure("finish the wake turn");
			const manager = new AsyncJobManager({});
			const unregister = manager.registerDeliverySink("OwnerAgent", () => {
				unregister();
				throw new Error("the owner is parking");
			});
			try {
				const { reports, thrown } = await failYieldedWakeTurn(id, manager, failure);
				expect(thrown).toBeUndefined();
				expect(reports).toEqual([{ work: "Subagent wake turn", error: failure }]);
			} finally {
				await manager.dispose({ timeoutMs: 0 });
			}
		},
	);

	// If this regresses, a wake job whose owner's sink took the outcome sends the failure the outcome carries to the
	// process sink as well.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)("reports %s of a wake job only through the owner's sink that took it", async (_name, Failure) => {
		const id = `WakeJobDelivered${Failure.name}`;
		const failure = new Failure("finish the wake turn");
		const manager = new AsyncJobManager({});
		const received: string[] = [];
		manager.registerDeliverySink("OwnerAgent", jobId => {
			received.push(jobId);
		});
		try {
			const { reports, thrown } = await failYieldedWakeTurn(id, manager, failure);
			expect(thrown).toBeUndefined();
			expect(received).toEqual([id]);
			expect(reports).toEqual([]);
		} finally {
			await manager.dispose({ timeoutMs: 0 });
		}
	});

	// If this regresses, a wake turn whose delivery receipt is lost with the worker link leaves the failure its result
	// carries waiting for a delivery answer that never comes, which every ledger flush skips, and the dropped receipt
	// is an unhandled rejection. The turn runs in a probe process: the runner would fail on that rejection first.
	it.each(HISTORY_FAILURE_KINDS)(
		"sends a %s of a wake turn whose delivery receipt rejects to the process sink",
		async kind => {
			expect(await runProbe("wake-receipt-rejection-probe.ts", kind)).toEqual({
				receipts: 1,
				reports: [{ work: "Subagent wake turn", failure: true }],
				unhandled: [],
			});
		},
		PROBE_TEST_TIMEOUT_MS,
	);

	// If this regresses, a wake turn that relays its output to a peer that woke it leaves its delivery receipt
	// unobserved while the relay is on its way, and for good once the relay delivered the outcome: a receipt lost with
	// the worker link meanwhile is an unhandled rejection. The relay delivered the outcome, so nothing reaches the sink.
	it.each(HISTORY_FAILURE_KINDS)(
		"leaves no rejection unhandled when a %s wake turn's delivery receipt rejects while it relays its output",
		async kind => {
			expect(await runProbe("wake-receipt-rejection-probe.ts", kind, "relaying")).toEqual({
				receipts: 1,
				reports: [],
				unhandled: [],
			});
		},
		PROBE_TEST_TIMEOUT_MS,
	);

	// If this regresses, a wake job registered under a suffixed id (an earlier job's row still holds the agent's id)
	// takes the earlier job's delivery answer for its own, and the failure its outcome carries counts as delivered
	// though the job manager dead-letters that outcome.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)("settles %s of a wake job under a suffixed id on that job's own delivery", async (_name, Failure) => {
		const id = `WakeJobSuffixed${Failure.name}`;
		const failure = new Failure("finish the wake turn");
		const manager = new AsyncJobManager({});
		const unregister = manager.registerDeliverySink("OwnerAgent", () => {});
		try {
			manager.publishCompleted(
				"task",
				id,
				{ text: "an earlier turn's result" },
				{ id, agentId: id, ownerId: "OwnerAgent" },
			);
			expect(await manager.awaitDelivery(id)).toBe(true);
			unregister();
			const { reports, thrown } = await failYieldedWakeTurn(id, manager, failure);
			expect(thrown).toBeUndefined();
			expect(manager.getJob(`${id}-2`)?.status).toBe("failed");
			expect(reports).toEqual([{ work: "Subagent wake turn", error: failure }]);
		} finally {
			await manager.dispose({ timeoutMs: 0 });
		}
	});

	// If this regresses, a wake turn's finish that throws before it settles the failures its result carries leaves them
	// waiting for a delivery that never comes, which every ledger flush skips, the close's included.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)(
		"sends %s of a wake turn whose finish throws before it settles to the process sink",
		async (_name, Failure) => {
			const id = `WakeFinishThrows${Failure.name}`;
			const failure = new Failure("finish the wake turn");
			const manager = new AsyncJobManager({});
			manager.registerDeliverySink("OwnerAgent", () => {});
			const summaryFailure = new Error("the summary could not be formatted");
			vi.spyOn(resultSummaryModule, "formatTaskResultSummary").mockImplementation(() => {
				throw summaryFailure;
			});
			try {
				const { reports, thrown } = await failYieldedWakeTurn(id, manager, failure);
				expect(thrown).toBe(summaryFailure);
				expect(reports).toEqual([{ work: "Subagent wake turn", error: failure }]);
			} finally {
				vi.restoreAllMocks();
				await manager.dispose({ timeoutMs: 0 });
			}
		},
	);
});

describe("resolveSoftRequestBudget", () => {
	it("lets a configured budget lower a bundled agent's ceiling", () => {
		expect(resolveSoftRequestBudget("scout", 20)).toBe(20);
		expect(resolveSoftRequestBudget("sonic", 20)).toBe(20);
	});

	it("keeps the bundled ceiling when the configured budget is higher", () => {
		expect(resolveSoftRequestBudget("scout", 200)).toBe(100);
		expect(resolveSoftRequestBudget("sonic", 200)).toBe(100);
	});

	it("uses the configured budget for agents without a bundled entry", () => {
		expect(resolveSoftRequestBudget("task", 20)).toBe(20);
	});

	it("keeps 0 disabled and normalizes negative or fractional budgets", () => {
		expect(resolveSoftRequestBudget("scout", 0)).toBe(0);
		expect(resolveSoftRequestBudget("scout", -5)).toBe(0);
		expect(resolveSoftRequestBudget("scout", 20.9)).toBe(20);
	});

	it("lets an agent's own entry replace the configured budget and the bundled ceiling", () => {
		expect(resolveSoftRequestBudget("lead", 200, { lead: 400 })).toBe(400);
		expect(resolveSoftRequestBudget("scout", 200, { scout: 150 })).toBe(150);
		expect(resolveSoftRequestBudget("task", 200, { task: 50 })).toBe(50);
	});

	it("keeps agents without an entry on the configured budget and bundled ceilings", () => {
		const agentBudgets = { lead: 400 };
		expect(resolveSoftRequestBudget("task", 200, agentBudgets)).toBe(200);
		expect(resolveSoftRequestBudget("scout", 200, agentBudgets)).toBe(100);
		expect(resolveSoftRequestBudget("sonic", 200, agentBudgets)).toBe(100);
	});

	it("disables only the named agent's guard with an entry of 0", () => {
		expect(resolveSoftRequestBudget("lead", 200, { lead: 0 })).toBe(0);
		expect(resolveSoftRequestBudget("task", 200, { lead: 0 })).toBe(200);
	});

	it("applies an agent's entry when the configured budget disables the guard", () => {
		expect(resolveSoftRequestBudget("lead", 0, { lead: 400 })).toBe(400);
		expect(resolveSoftRequestBudget("task", 0, { lead: 400 })).toBe(0);
	});
});

describe("task.agentSoftRequestBudget", () => {
	it("rejects entries that are not non-negative integer request counts", () => {
		for (const budget of [-1, 1.5, "400", [400]]) {
			expect(() => Settings.isolated({ "task.agentSoftRequestBudget": { lead: budget } })).toThrow(
				"Invalid task.agentSoftRequestBudget.lead",
			);
		}
		expect(() => Settings.isolated({ "task.agentSoftRequestBudget": [400] })).toThrow(
			"Invalid task.agentSoftRequestBudget:",
		);
	});

	it("lets a higher settings layer clear a lower layer's entry with null", async () => {
		using tempDir = TempDir.createSync("@pi-agent-budget-");
		const agentDir = path.join(tempDir.path(), "agent");
		const overlay = path.join(tempDir.path(), "overlay.yml");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({ task: { agentSoftRequestBudget: { scout: 150, lead: 400 } } }),
		);
		await Bun.write(overlay, JSON.stringify({ task: { agentSoftRequestBudget: { scout: null } } }));

		// Ambient overlays would join the layers under test.
		const previousConfigFiles = process.env.PI_CONFIG_FILES;
		delete process.env.PI_CONFIG_FILES;
		try {
			const settings = await Settings.loadReadOnly({ agentDir, cwd: tempDir.path(), configFiles: [overlay] });
			const agentBudgets = cfgTaskAgentSoftRequestBudget.get(settings);
			expect(resolveSoftRequestBudget("scout", 200, agentBudgets)).toBe(100);
			expect(resolveSoftRequestBudget("lead", 200, agentBudgets)).toBe(400);
		} finally {
			if (previousConfigFiles === undefined) delete process.env.PI_CONFIG_FILES;
			else process.env.PI_CONFIG_FILES = previousConfigFiles;
		}
	});
});
