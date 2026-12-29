/**
 * A subagent run that goes idle with neither an answer nor a reason.
 *
 * Seen in production on 2026-12-29 under a rate-limit burst: a 429 turn is
 * dropped from the live context by the retry machinery, the retry dead-ends
 * without delivering, and `prompt()` settles with no terminal error. The run's
 * last assistant message is then the earlier `toolUse` turn, which the error
 * check in `driveSessionToResult` does not match, so the run reports exit 0
 * with no text — which `finalizeSubprocessOutput` turns into
 * "SYSTEM WARNING: Subagent ended without a final message" and the parent reads
 * as a dead agent, though the agent is alive and answers the next message.
 *
 * The end state, not the 429, is what the executor can see and must handle: a
 * run that produced no answer and no reason gets bounded reminders, and a run
 * that is still empty after them is reported as empty and resumable, not as a
 * failure that killed the agent.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import type { AgentMessage, AgentRouteStop } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
	type PromptOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionTurnOwner, type TurnOwnership } from "@oh-my-pi/pi-coding-agent/session/turn-ownership";
import {
	attachIrcWakeTurnMonitor,
	buildWakeRelayBody,
	finalizeSubprocessOutput,
	runSubprocess,
	SUBAGENT_WARNING_EMPTY_MESSAGE,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createSessionDefaults } from "../helpers/session-defaults";

function assistantStop(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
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

/** The production shape: text plus a tool call, so the turn carries no answer. */
function workingTurn(): AssistantMessage {
	return {
		...assistantStop(""),
		content: [
			{ type: "text", text: "Reading the sessions directory." },
			{ type: "toolCall", id: `tool-${Math.random().toString(36).slice(2)}`, name: "read", arguments: {} },
		],
		stopReason: "toolUse",
	};
}
/** A turn the provider failed, as the session records it before any pruning. */
function errorTurn(message: string): AssistantMessage {
	return { ...assistantStop(""), content: [], stopReason: "error", errorMessage: message };
}

/** A turn an abort ended, which a reused session still holds from an earlier job. */
function abortedTurn(reason: string): AssistantMessage {
	return { ...assistantStop(""), content: [], stopReason: "aborted", errorMessage: reason };
}

/** The stop a route hook ends a run with when it let no request go out. */
function routeStopFixture(reason: string): AgentRouteStop {
	return { code: "model_cooldown", reason, retryable: true, route: "anthropic/claude-opus-5-5" };
}

/**
 * Turn ownership each fake issues, as `AgentSession` issues it: a row that opens a turn for
 * another run mints its owner through the same rule the session uses.
 */
const mockSessionTurns = new WeakMap<AgentSession, SessionTurnOwner>();

function createMockSession(
	onPrompt: (params: {
		text: string;
		options?: PromptOptions;
		promptIndex: number;
		emit: (event: AgentSessionEvent) => void;
		state: { messages: AssistantMessage[] };
	}) => void | Promise<void>,
): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const state = { messages: [] as AssistantMessage[] };
	let promptIndex = 0;
	// A prompt that went in while the session was streaming is admitted later: the session binds
	// its run as the owner then, at the start of the turn it finally gets.
	let pendingRunToken: object | undefined;
	const emit = (event: AgentSessionEvent) => {
		if (event.type === "agent_start" && pendingRunToken !== undefined && typed.isStreaming !== true) {
			turns.bind([], pendingRunToken);
			pendingRunToken = undefined;
		}
		for (const listener of listeners) listener(event);
	};
	// Read late: a row can give the fake an `isFinishingTurn` after it is built.
	const turns = new SessionTurnOwner(() => typed.isFinishingTurn?.() === true);
	const session = {
		...createSessionDefaults(turns),
		state,
		// Lets a test deliver a turn that did not come from a prompt of its own,
		// as a concurrent wake turn does.
		emit,
		getAgentId: () => undefined,
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		discoverStartupSkillPaths: async () => {},
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["read"],
		getEnabledToolNames: () => ["read"],
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async (text: string, options?: PromptOptions) => {
			// As the real session does once the prompt wins its turn: a prompt into a streaming
			// session loses the race and takes nothing.
			if (options?.runToken !== undefined) {
				if (typed.isStreaming === true) pendingRunToken = options.runToken;
				else turns.bind([], options.runToken);
			}
			promptIndex += 1;
			await onPrompt({ text, options, promptIndex, emit, state });
			return true;
		},
		getLastAssistantMessage: () => state.messages[state.messages.length - 1],
		hasPendingAsyncWork: () => false,
	};
	const typed = session as unknown as AgentSession;
	mockSessionTurns.set(typed, turns);
	return typed;
}

function mockCreateAgentSession(session: AgentSession) {
	return vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
		session,
		extensionsResult: {} as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	} as CreateAgentSessionResult);
}

const baseAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

const baseOptions = {
	cwd: "/tmp",
	agent: baseAgent,
	task: "do work",
	index: 0,
	id: "empty-final-1",
	settings: Settings.isolated(),
	modelRegistry: {
		refresh: async () => {},
	} as unknown as ModelRegistry,
	enableLsp: false,
	structured: false as const,
};

describe("subagent run that ends with no final message", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("reminds an unstructured run that went idle after a tool call, and returns the recovered answer", async () => {
		const report = "## Result\nThe scanner reads the roster from the ConfigMaps.";
		const prompts: string[] = [];
		const promptOptions: Array<PromptOptions | undefined> = [];
		const session = createMockSession(({ text, options, promptIndex, emit, state }) => {
			prompts.push(text);
			promptOptions.push(options);
			if (promptIndex === 1) {
				// The dropped-error end state: the run goes idle on a toolUse turn.
				const working = workingTurn();
				state.messages.push(working);
				emit({ type: "message_end", message: working });
				emit({ type: "agent_end", messages: [working] });
				return;
			}
			const final = assistantStop(report);
			state.messages.push(final);
			emit({ type: "message_end", message: final });
			emit({ type: "agent_end", messages: [final] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-recovered" });

		expect(prompts).toHaveLength(2);
		expect(promptOptions[1]?.attribution).toBe("agent");
		expect(promptOptions[1]?.synthetic).toBe(true);
		// The reminder keeps the run's tools: the silent turn's next step may be
		// the tool call it never made. Only a budget wrap-up disables them.
		expect(promptOptions[1]?.toolChoice).toBeUndefined();
		expect(prompts[1]).toContain("final message");
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
		expect(result.output).not.toContain("SYSTEM WARNING");
	});

	it("spends two reminders and no more, then reports the empty end as resumable rather than dead", async () => {
		const prompts: string[] = [];
		const promptOptions: Array<PromptOptions | undefined> = [];
		const session = createMockSession(({ text, options, emit, state }) => {
			prompts.push(text);
			promptOptions.push(options);
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working });
			emit({ type: "agent_end", messages: [working] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-exhausted" });
		const summary = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });

		expect(prompts).toHaveLength(3);
		// Neither reminder disables the tools: only a budget wrap-up does.
		expect(promptOptions.every(option => option?.toolChoice === undefined)).toBe(true);
		expect(result.exitCode).toBe(1);
		expect(result.endedEmpty).toBe(true);
		expect(result.stderr).toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
		expect(summary).toContain('status="no final message"');
		expect(summary).not.toContain('status="failed (exit 1)"');
		expect(summary).toContain("<no-final-message");
	});

	it("leaves a run that gave a final message untouched", async () => {
		const report = "## Summary\nAuth lives in `src/auth.ts:10-40`.";
		const prompts: string[] = [];
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			const working = workingTurn();
			const final = assistantStop(report);
			state.messages.push(working, final);
			emit({ type: "message_end", message: working });
			emit({ type: "message_end", message: final });
			emit({ type: "agent_end", messages: [working, final] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-control-answered" });
		const summary = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });

		expect(prompts).toHaveLength(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
		expect(result.endedEmpty).toBeUndefined();
		expect(summary).toContain('status="completed"');
		expect(summary).not.toContain("<no-final-message");
	});

	it("still reports a terminal provider error as a failure, with no reminder", async () => {
		const prompts: string[] = [];
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			const failed: AssistantMessage = {
				...assistantStop(""),
				stopReason: "error",
				errorMessage: "429 rate_limit_error",
			};
			state.messages.push(failed);
			emit({ type: "message_end", message: failed });
			emit({ type: "agent_end", messages: [failed] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-control-error" });
		const summary = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });

		expect(prompts).toHaveLength(1);
		expect(result.exitCode).toBe(1);
		expect(result.endedEmpty).toBeUndefined();
		expect(result.error).toContain("429 rate_limit_error");
		expect(summary).toContain('status="failed (exit 1)"');
	});

	it("still reports a cancelled run as cancelled, with no reminder", async () => {
		const prompts: string[] = [];
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			const aborted: AssistantMessage = {
				...assistantStop(""),
				stopReason: "aborted",
				errorMessage: "Request was aborted",
			};
			state.messages.push(aborted);
			emit({ type: "message_end", message: aborted });
			emit({ type: "agent_end", messages: [aborted] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-control-aborted" });

		expect(prompts).toHaveLength(1);
		expect(result.aborted).toBe(true);
		expect(result.endedEmpty).toBeUndefined();
		expect(result.abortReason).toBe("Request was aborted");
	});

	// Regression (INFRA-9191, found by review): the async quiescence barrier
	// re-enters the ladder after every settled owner job. A reminder budget held
	// per ladder entry started over each time, so a run that kept delivering jobs
	// was nudged without end.
	it("spends its reminder budget once, not again after an owner job settles", async () => {
		const prompts: string[] = [];
		let settles = 0;
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working });
			emit({ type: "agent_end", messages: [working] });
		});
		Object.assign(session, {
			// One owner job is still pending when the budget runs out; settling it
			// sends the drive around the barrier once more.
			hasPendingAsyncWork: () => prompts.length >= 3 && settles === 0,
			settleAsyncWork: async () => {
				settles += 1;
			},
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-async-reentry" });

		expect(settles).toBe(1);
		expect(prompts).toHaveLength(3);
		expect(result.endedEmpty).toBe(true);
	});

	it("reminds a run that wrote no assistant entry at all", async () => {
		// The second production shape: the run ends on its tool call and the
		// session holds no assistant message to read a stop reason from.
		const prompts: string[] = [];
		const session = createMockSession(({ text, emit }) => {
			prompts.push(text);
			emit({ type: "agent_end", messages: [] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-no-entry" });

		expect(prompts).toHaveLength(3);
		expect(result.endedEmpty).toBe(true);
		expect(result.exitCode).toBe(1);
	});

	it("stops reminding and reports the route's reason when no request left the box", async () => {
		const prompts: string[] = [];
		const reason =
			"The route is cooling; no request goes to anthropic/claude-opus-5-5 until 2026-12-29T13:07:14.234Z";
		let routeStop: AgentRouteStop | undefined;
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working });
			// The route hook let no request out: the run ends where its next
			// request would have gone, and the stop rides on that `agent_end`,
			// which is also where the session takes its own latch from.
			routeStop = routeStopFixture(reason);
			emit({ type: "agent_end", messages: [working], stop: routeStop } as AgentSessionEvent);
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => routeStop, configurable: true });
		// The stop still stands: no run has routed normally since it.
		Object.defineProperty(session, "routeStopped", { get: () => routeStop !== undefined, configurable: true });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-route-stop" });
		const summary = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });

		expect(prompts).toHaveLength(1);
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("The route is cooling");
		expect(result.endedEmpty).toBeUndefined();
		expect(summary).not.toContain("<no-final-message");
	});

	// Regression (INFRA-9191, found by review): what an unstructured run
	// delivered is the report IT produced. Reading the session's last stop
	// reason instead counts an empty stop — or an answer an earlier drive gave —
	// as this run's result, and the run's own reason for having none is dropped.
	it("reports the route's reason for a turn that stopped without saying anything", async () => {
		const prompts: string[] = [];
		const reason =
			"The route is cooling; no request goes to anthropic/claude-opus-5-5 until 2026-12-29T13:09:28.436Z";
		let routeStop: AgentRouteStop | undefined;
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			// A turn that stopped with no content at all: a `stop` the parent
			// cannot act on, which is not a delivery.
			const silent = assistantStop("");
			state.messages.push(silent);
			emit({ type: "message_end", message: silent });
			routeStop = routeStopFixture(reason);
			emit({ type: "agent_end", messages: [silent], stop: routeStop } as AgentSessionEvent);
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => routeStop, configurable: true });
		// The stop still stands: no run has routed normally since it.
		Object.defineProperty(session, "routeStopped", { get: () => routeStop !== undefined, configurable: true });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-silent-stop" });

		expect(prompts).toHaveLength(1);
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("The route is cooling");
		expect(result.endedEmpty).toBeUndefined();
	});

	it("reports a session that stayed busy instead of an agent that stayed silent", async () => {
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			if (promptIndex > 1) throw new AgentBusyError("a wake turn owns the session");
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working });
			emit({ type: "agent_end", messages: [working] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-busy" });

		// Every reminder attempt was refused, so none of them reached the model.
		expect(prompts.length).toBeGreaterThan(1);
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("another turn held the session");
		expect(result.endedEmpty).toBeUndefined();
	});

	// Regression (INFRA-9191, found by the second review round): the ladder stops
	// on a cancelled turn, and the drive's later work — an owner job's follow-up —
	// then replaces the aborted message. The run is still cancelled, and reporting
	// it as "no final message" hides the reason and advises a resume nobody asked
	// for. The control (`cancelled: false`) proves the same shape still reminds.
	it.each([false, true])("keeps a cancellation through a later owner-job turn (cancelled: %s)", async cancelled => {
		let emitLater: (() => void) | undefined;
		let settled = false;
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			const message: AssistantMessage =
				promptIndex === 1 && cancelled
					? { ...assistantStop(""), stopReason: "aborted", errorMessage: "provider cancelled the original turn" }
					: workingTurn();
			state.messages.push(message);
			emit({ type: "message_end", message });
			emit({ type: "agent_end", messages: [message] });
			emitLater = () => {
				const later = workingTurn();
				state.messages.push(later);
				emit({ type: "message_end", message: later });
				emit({ type: "agent_end", messages: [later] });
			};
		});
		Object.assign(session, {
			hasPendingAsyncWork: () => !settled,
			settleAsyncWork: async () => {
				settled = true;
				emitLater?.();
			},
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: `empty-final-cancel-${cancelled}` });

		expect(settled).toBe(true);
		if (cancelled) {
			expect(result.aborted).toBe(true);
			expect(result.abortReason).toBe("provider cancelled the original turn");
			expect(result.endedEmpty).toBeUndefined();
			expect(prompts).toHaveLength(1);
		} else {
			expect(result.aborted).toBe(false);
			expect(result.endedEmpty).toBe(true);
			expect(prompts).toHaveLength(3);
		}
	});

	// Regression (INFRA-9191, found by the second review round): a route stop is
	// only this run's reason while it stands. `lastRouteStop` stays readable after
	// a later run routed normally, so keying on it alone silenced the reminders
	// and returned an obsolete route reason for a run that had recovered.
	it.each([false, true])("reminds again once a later turn reaches the provider (blocked: %s)", async blocked => {
		let emitLater: (() => void) | undefined;
		let settled = 0;
		let routeStop: AgentRouteStop | undefined;
		let routeStopped = false;
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const working = workingTurn();
				state.messages.push(working);
				routeStopped = false;
				emit({ type: "message_end", message: working });
				emit({ type: "agent_end", messages: [working] });
				emitLater = () => {
					if (settled === 1 && blocked) {
						// The first owner-job continuation could not route: no request left the box.
						routeStop = routeStopFixture("first owner job continuation could not route");
						routeStopped = true;
						emit({ type: "agent_end", messages: [], stop: routeStop } as AgentSessionEvent);
						return;
					}
					const later = workingTurn();
					state.messages.push(later);
					// A run that reached the provider clears the stop.
					routeStopped = false;
					emit({ type: "message_end", message: later });
					emit({ type: "agent_end", messages: [later] });
				};
				return;
			}
			const answer = assistantStop("Recovered answer");
			state.messages.push(answer);
			routeStopped = false;
			emit({ type: "message_end", message: answer });
			emit({ type: "agent_end", messages: [answer] });
		});
		Object.assign(session, {
			hasPendingAsyncWork: () => settled < 2,
			settleAsyncWork: async () => {
				settled += 1;
				emitLater?.();
			},
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => routeStop, configurable: true });
		Object.defineProperty(session, "routeStopped", { get: () => routeStopped, configurable: true });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: `empty-final-route-recovered-${blocked}` });

		expect(settled).toBe(2);
		expect(result.error).toBeUndefined();
		expect(result.output).toBe("Recovered answer");
	});

	// Regression (INFRA-9191, found by the second review round): the budget can
	// cross on the turn a reminder started. The wrap-up is still owed, and the
	// reminder budget must not swallow it.
	it("forces a tool-free wrap-up when the second reminder crosses the budget", async () => {
		const choices: Array<PromptOptions["toolChoice"]> = [];
		const session = createMockSession(({ options, promptIndex, emit, state }) => {
			choices.push(options?.toolChoice);
			const message = promptIndex === 4 ? assistantStop("Budget report") : workingTurn();
			state.messages.push(message);
			emit({ type: "message_end", message });
			emit({ type: "agent_end", messages: [message] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: "empty-final-budget-mid-ladder",
			agent: { ...baseAgent, name: "scout" },
			settings: Settings.isolated({ "task.softRequestBudget": 2 }),
		});

		expect(choices).toEqual([undefined, undefined, undefined, "none"]);
		expect(result.output).toBe("Budget report");
	});

	// Regression (INFRA-9191, found by the second review round): the wait for a
	// busy session is a window. A budget stop latched inside it turns the pending
	// ordinary reminder into the forced wrap-up, which must be chosen again rather
	// than sent with the run's tools still enabled.
	it.each([false, true])("rechecks the reminder after a busy wait (budget crossed: %s)", async crossBudget => {
		const admitted: Array<PromptOptions["toolChoice"]> = [];
		let finishConcurrentTurn: (() => void) | undefined;
		const session = createMockSession(({ options, promptIndex, emit, state }) => {
			const send = (message: AssistantMessage) => {
				state.messages.push(message);
				emit({ type: "message_end", message });
				emit({ type: "agent_end", messages: [message] });
			};
			if (promptIndex === 2) {
				finishConcurrentTurn = () => {
					if (crossBudget) {
						send(workingTurn());
						send(workingTurn());
					}
				};
				throw new AgentBusyError();
			}
			admitted.push(options?.toolChoice);
			send(promptIndex === 1 ? workingTurn() : assistantStop("Budget race report"));
		});
		Object.assign(session, {
			waitForIdle: async () => {
				const finish = finishConcurrentTurn;
				finishConcurrentTurn = undefined;
				finish?.();
			},
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: `empty-final-busy-budget-${crossBudget}`,
			agent: { ...baseAgent, name: "scout" },
			settings: Settings.isolated({ "task.softRequestBudget": 2 }),
		});

		expect(result.output).toBe("Budget race report");
		expect(admitted).toEqual(crossBudget ? [undefined, "none"] : [undefined, undefined]);
	});

	it("backs off from a transient busy session and still asks once", async () => {
		let submitted = 0;
		let admitted = 0;
		const session = createMockSession(({ promptIndex, emit, state }) => {
			submitted += 1;
			if (promptIndex === 2) throw new AgentBusyError();
			admitted += 1;
			const message = promptIndex === 1 ? workingTurn() : assistantStop("Answer after a busy race");
			state.messages.push(message);
			emit({ type: "message_end", message });
			emit({ type: "agent_end", messages: [message] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-busy-recovered" });

		// Three submissions, two admitted: the refused one is not a spent reminder.
		expect([submitted, admitted]).toEqual([3, 2]);
		expect(result.output).toBe("Answer after a busy race");
		expect(result.endedEmpty).toBeUndefined();
	});

	// The attribution half of the route scoping: a stop a later run recovered from
	// must not be reported as this run's reason either.
	it("does not report a route stop a later turn recovered from", async () => {
		let emitLater: (() => void) | undefined;
		let settled = 0;
		let routeStop: AgentRouteStop | undefined;
		let routeStopped = false;
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const working = workingTurn();
				state.messages.push(working);
				emit({ type: "message_end", message: working });
				emit({ type: "agent_end", messages: [working] });
				emitLater = () => {
					if (settled === 1) {
						routeStop = routeStopFixture("the first continuation could not route");
						routeStopped = true;
						emit({ type: "agent_end", messages: [], stop: routeStop } as AgentSessionEvent);
						return;
					}
					const later = workingTurn();
					state.messages.push(later);
					routeStopped = false;
					emit({ type: "message_end", message: later });
					emit({ type: "agent_end", messages: [later] });
				};
				return;
			}
			// Every reminder is answered with another tool call: the run ends empty,
			// but not for the route's sake.
			const working = workingTurn();
			state.messages.push(working);
			routeStopped = false;
			emit({ type: "message_end", message: working });
			emit({ type: "agent_end", messages: [working] });
		});
		Object.assign(session, {
			hasPendingAsyncWork: () => settled < 2,
			settleAsyncWork: async () => {
				settled += 1;
				emitLater?.();
			},
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => routeStop, configurable: true });
		Object.defineProperty(session, "routeStopped", { get: () => routeStopped, configurable: true });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-route-recovered-empty" });

		// The run ends empty, as a silent agent does — not with the recovered route's reason.
		expect(result.error).not.toContain("could not route");
		expect(result.endedEmpty).toBe(true);
	});

	it("sends no reminder after the caller cancels during a busy wait", async () => {
		const caller = new AbortController();
		let submitted = 0;
		const session = createMockSession(({ promptIndex, emit, state }) => {
			submitted += 1;
			if (promptIndex >= 2) throw new AgentBusyError();
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working });
			emit({ type: "agent_end", messages: [working] });
		});
		Object.assign(session, {
			waitForIdle: async () => {
				// The caller cancels while the busy session is waited on.
				if (submitted >= 2) caller.abort("cancelled by caller");
			},
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-busy-cancelled", signal: caller.signal });

		// The refused reminder is the last dispatch: the cancellation ends the run
		// instead of a second attempt at the same reminder.
		expect(submitted).toBe(2);
		expect(result.aborted).toBe(true);
		expect(result.endedEmpty).toBeUndefined();
	});

	// Round-three review finding 3: the backoff is a window, and an answer can
	// land in it. The reminder chosen before the wait must not be sent after it,
	// because the prompt's own turn would then become the run's answer.
	it("drops a reminder when the run was answered during the busy wait", async () => {
		const report = "## Result\nThe roster comes from the ConfigMaps.";
		const prompts: string[] = [];
		let admitted = 0;
		let reportLanded = false;
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			if (promptIndex === 1) {
				const working = workingTurn();
				state.messages.push(working);
				emit({ type: "message_end", message: working } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
				return;
			}
			if (!reportLanded) throw new AgentBusyError("another turn holds the session");
			admitted += 1;
			const answer = assistantStop("a second answer nobody asked for");
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		Object.assign(session, {
			waitForIdle: async () => {
				// The turn that held the session delivers the run's report.
				if (prompts.length >= 2 && !reportLanded) {
					reportLanded = true;
					const answer = assistantStop(report);
					(session as unknown as { state: { messages: AssistantMessage[] } }).state.messages.push(answer);
					(session as unknown as { emit?: (event: AgentSessionEvent) => void }).emit?.({
						type: "message_end",
						message: answer,
					} as AgentSessionEvent);
				}
			},
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-answered-in-wait" });

		// The refused reminder is not re-sent: the run already has its answer.
		expect(admitted).toBe(0);
		expect(result.output).toContain("The roster comes from the ConfigMaps");
		expect(result.endedEmpty).toBeUndefined();
	});

	// Round-three review finding 4: a reminder that threw before it started a
	// turn asked the agent nothing. Two of those are not silence, and the reason
	// (a missing model, a refused credential) is what the parent needs.
	it("reports why the reminders could not be sent instead of calling the run silent", async () => {
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const working = workingTurn();
				state.messages.push(working);
				emit({ type: "message_end", message: working } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
				return;
			}
			throw new Error("no model is configured for this agent");
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-dispatch-failed" });

		expect(result.error).toContain("no model is configured");
		expect(result.endedEmpty).toBeUndefined();
		expect(result.exitCode).toBe(1);
	});

	// The control for the row above: a dispatch failure is this run's reason only
	// while the run has no answer. The reminder that lands wins.
	it("prefers a late answer to an earlier failed reminder dispatch", async () => {
		const report = "## Result\nSecond reminder went through.";
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const working = workingTurn();
				state.messages.push(working);
				emit({ type: "message_end", message: working } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
				return;
			}
			if (promptIndex === 2) throw new Error("the model registry was still refreshing");
			const answer = assistantStop(report);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "empty-final-dispatch-then-answer" });

		expect(result.output).toContain("Second reminder went through");
		expect(result.error).toBeUndefined();
	});
});

describe("empty-final reporting", () => {
	it("marks an unstructured run with no final message as ended empty", () => {
		const result = finalizeSubprocessOutput({
			rawOutput: "",
			exitCode: 0,
			stderr: "",
			doneAborted: false,
			signalAborted: false,
			yieldItems: undefined,
			outputSchema: undefined,
			structured: false,
		});

		expect(result.rawOutput).toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
		expect(result.exitCode).toBe(1);
		expect(result.endedEmpty).toBe(true);
	});

	it("does not mark a run that gave a final message", () => {
		const result = finalizeSubprocessOutput({
			rawOutput: "the answer",
			exitCode: 0,
			stderr: "",
			doneAborted: false,
			signalAborted: false,
			yieldItems: undefined,
			outputSchema: undefined,
			structured: false,
		});

		expect(result.endedEmpty).toBeUndefined();
		expect(result.exitCode).toBe(0);
	});

	it("tells a waker an empty wake turn left the agent live and resumable", () => {
		const body = buildWakeRelayBody({
			id: "WalkFix2",
			yielded: false,
			result: undefined,
			turnText: "",
			error: undefined,
			aborted: false,
			abortReason: undefined,
			finalizeError: undefined,
			alreadyMessaged: false,
		});

		expect(body).toContain("no reply");
		expect(body).toContain("write agent://WalkFix2");
		expect(body).toContain("history://WalkFix2");
		expect(body).not.toBe("Wake turn produced no output. See history://WalkFix2 for details.");
	});

	it("leaves a wake turn that answered untouched", () => {
		const body = buildWakeRelayBody({
			id: "WalkFix2",
			yielded: false,
			result: undefined,
			turnText: "commit 4 is pushed",
			error: undefined,
			aborted: false,
			abortReason: undefined,
			finalizeError: undefined,
			alreadyMessaged: false,
		});

		expect(body).toBe("commit 4 is pushed");
	});

	it("does not mark a cancelled run as ended empty", () => {
		// A cancelled run produced nothing for a reason of its own; "no final
		// message" would hide it and advise a resume the caller did not ask for.
		for (const cancellation of [{ doneAborted: true }, { signalAborted: true }]) {
			const result = finalizeSubprocessOutput({
				rawOutput: "",
				exitCode: 0,
				stderr: "",
				doneAborted: false,
				signalAborted: false,
				...cancellation,
				yieldItems: undefined,
				outputSchema: undefined,
				structured: false,
			});

			expect(result.endedEmpty).toBeUndefined();
		}
	});

	it("relays the route's reason to a waker instead of a no-reply notice", () => {
		const body = buildWakeRelayBody({
			id: "WalkFix2",
			yielded: false,
			result: undefined,
			turnText: "",
			error: undefined,
			aborted: false,
			abortReason: undefined,
			finalizeError: undefined,
			alreadyMessaged: false,
			routeStop: "The route is cooling; no request goes to anthropic/claude-opus-5-5 until 2026-12-29T13:07:14.234Z",
		});

		expect(body).toContain("The route is cooling");
		expect(body).not.toContain("write agent://WalkFix2");
	});

	it("tells a waker to dispatch again when the agent is no longer registered", () => {
		// A released agent answers `write agent://<id>` with "Unknown agent":
		// advising a resume there sends the waker into a dead end.
		const body = buildWakeRelayBody({
			id: "WalkFix2",
			yielded: false,
			result: undefined,
			turnText: "",
			error: undefined,
			aborted: false,
			abortReason: undefined,
			finalizeError: undefined,
			alreadyMessaged: false,
			reachability: () => "unreachable",
		});

		expect(body).toContain("can no longer be reached");
		expect(body).toContain("dispatched again");
		expect(body).not.toContain("write agent://WalkFix2");
	});

	// Round-three review finding 6: a parked agent with a transcript can still be
	// revived cold, and only an async probe knows. Saying it cannot be reached
	// sends the waker to re-dispatch work that one message would have resumed.
	it("gives a waker both doors when a parked agent's cold revival is unknown", () => {
		const body = buildWakeRelayBody({
			id: "WalkFix2",
			yielded: false,
			result: undefined,
			turnText: "",
			error: undefined,
			aborted: false,
			abortReason: undefined,
			finalizeError: undefined,
			alreadyMessaged: false,
			reachability: () => "unknown",
		});

		expect(body).toContain("write agent://WalkFix2");
		expect(body).toContain("dispatched again");
		expect(body).not.toContain("can no longer be reached");
	});

	it("tells a waker a parked agent with a reviver still holds its context", () => {
		const body = buildWakeRelayBody({
			id: "WalkFix2",
			yielded: false,
			result: undefined,
			turnText: "",
			error: undefined,
			aborted: false,
			abortReason: undefined,
			finalizeError: undefined,
			alreadyMessaged: false,
			reachability: () => "revivable",
		});

		expect(body).toContain("still holds its context");
		expect(body).toContain("write agent://WalkFix2");
	});
});

/**
 * The run's terminal reason belongs to the run, not to the session it borrowed.
 *
 * Both of tree C's session-side records are evidence with a shorter life than
 * the run that needs them: the route latch clears as soon as input queues
 * (`agent-session.ts:15210`), and the retained assistant failure clears on the
 * next `agent_start`. A run that ends blocked, and is then steered, must still
 * report what stopped it; a run that reuses a session must never report what
 * stopped the job before it.
 */
describe("run outcome owned by the run", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps the route stop this run ended on after queued input cleared the session latch", async () => {
		const prompts: string[] = [];
		const reason =
			"The route is cooling; no request goes to anthropic/claude-opus-5-5 until 2026-12-29T15:02:00.000Z";
		let routeStopped = false;
		let lastRouteStop: AgentRouteStop | undefined;
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			const stop = routeStopFixture(reason);
			routeStopped = true;
			lastRouteStop = stop;
			emit({ type: "agent_end", messages: [working], stop } as AgentSessionEvent);
			// A steer queues while the drive finalizes: the session clears the
			// latch for the router, before anything read it for this run.
			routeStopped = false;
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => lastRouteStop, configurable: true });
		Object.defineProperty(session, "routeStopped", { get: () => routeStopped, configurable: true });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "outcome-route-kept" });

		// No reminder: a route that let no request out answers no reminder either.
		expect(prompts).toHaveLength(1);
		expect(result.error).toContain("The route is cooling");
		expect(result.endedEmpty).toBeUndefined();
	});

	it("reports this run's route stop, not an abort an earlier job left on the session", async () => {
		const reason =
			"The route is cooling; no request goes to anthropic/claude-opus-5-5 until 2026-12-29T15:04:00.000Z";
		let lastRouteStop: AgentRouteStop | undefined;
		let routeStopped = false;
		const session = createMockSession(({ emit }) => {
			const stop = routeStopFixture(reason);
			routeStopped = true;
			lastRouteStop = stop;
			// The blocked run wrote no assistant message of its own: the session's
			// last assistant message is still the previous job's aborted turn.
			emit({ type: "agent_end", messages: [], stop } as AgentSessionEvent);
		});
		(session as unknown as { state: { messages: AssistantMessage[] } }).state.messages.push(
			abortedTurn("the previous job was cancelled"),
		);
		Object.defineProperty(session, "lastRouteStop", { get: () => lastRouteStop, configurable: true });
		Object.defineProperty(session, "routeStopped", { get: () => routeStopped, configurable: true });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "outcome-prior-abort" });

		expect(result.error).toContain("The route is cooling");
		expect(result.error ?? "").not.toContain("previous job");
		expect(result.aborted).toBeFalsy();
	});

	it("reports the provider's reason with no reminders when the retry was dropped", async () => {
		const prompts: string[] = [];
		const reason = "429 You exceeded your current quota for anthropic/claude-opus-5-5 (rate_limit_error)";
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			// The failed turn, as the provider produced it and before the retry
			// machinery takes it out of the live context.
			emit({ type: "message_end", message: errorTurn(reason) } as AgentSessionEvent);
			emit({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 1,
				errorMessage: reason,
			} as AgentSessionEvent);
			// The retry dead-ends: no replacement request is ever sent.
			emit({
				type: "auto_retry_end",
				success: false,
				attempt: 1,
				finalError: "Retry cancelled",
			} as AgentSessionEvent);
			// The failed turn was pruned, so the session's last assistant message
			// is the tool call from before it.
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "outcome-dropped-retry" });

		expect(prompts).toHaveLength(1);
		expect(result.error).toContain("429");
		expect(result.endedEmpty).toBeUndefined();
	});

	// The clearing rule, and the control for the three cases above: an attempt
	// that reached the provider makes the earlier failure this run's history,
	// not its outcome.
	it("does not report an error a later attempt recovered from", async () => {
		const report = "## Result\nThe retry went through and the scan finished.";
		const prompts: string[] = [];
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			if (prompts.length === 1) {
				const working = workingTurn();
				state.messages.push(working);
				emit({ type: "message_end", message: working } as AgentSessionEvent);
				emit({ type: "message_end", message: errorTurn("429 rate_limit_error") } as AgentSessionEvent);
				emit({
					type: "auto_retry_start",
					attempt: 1,
					maxAttempts: 3,
					delayMs: 1,
					errorMessage: "429 rate_limit_error",
				} as AgentSessionEvent);
				// The retry reaches the provider: a fresh turn lands.
				const retried = workingTurn();
				state.messages.push(retried);
				emit({ type: "message_end", message: retried } as AgentSessionEvent);
				emit({ type: "auto_retry_end", success: true, attempt: 1 } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [retried] } as AgentSessionEvent);
				return;
			}
			const answer = assistantStop(report);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "outcome-retry-recovered" });

		// The run was silent, not failed: it gets its reminder and answers.
		expect(prompts).toHaveLength(2);
		expect(result.output).toContain("the scan finished");
		expect(result.error).toBeUndefined();
	});

	// Round-three design, rank 3: a stop that lands while a retry is outstanding
	// ends a run whose provider error had not become terminal yet. The run was
	// cancelled; the 429 it was still recovering from is not its reason.
	it("reports the cancellation, not the error it was retrying, when a stop lands mid-retry", async () => {
		const session = createMockSession(({ emit, state }) => {
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "message_end", message: errorTurn("429 rate_limit_error") } as AgentSessionEvent);
			emit({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 1,
				errorMessage: "429 rate_limit_error",
			} as AgentSessionEvent);
			// The operator stops the run while the retry waits.
			emit({ type: "message_end", message: abortedTurn("stopped by the operator") } as AgentSessionEvent);
			emit({
				type: "auto_retry_end",
				success: false,
				attempt: 1,
				finalError: "Retry cancelled",
				// Recovery marks the end that wrote the record.
				turnStopped: true,
			} as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "outcome-stop-during-retry" });

		expect(result.aborted).toBe(true);
		expect(result.abortReason).toContain("stopped by the operator");
		expect(result.error ?? "").not.toContain("429");
	});

	// The rank table, both directions: a failure that actually reached the
	// provider outranks a reminder that never started a turn, and at equal rank
	// the later attempt's words are the ones the parent gets.
	it("prefers the provider's failure to an earlier reminder that never dispatched", async () => {
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const working = workingTurn();
				state.messages.push(working);
				emit({ type: "message_end", message: working } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
				return;
			}
			if (promptIndex === 2) throw new Error("the model registry was still refreshing");
			emit({ type: "message_end", message: errorTurn("429 rate_limit_error on the retry") } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "outcome-rank-provider-over-dispatch" });

		expect(result.error).toContain("429 rate_limit_error on the retry");
		expect(result.error ?? "").not.toContain("model registry");
	});

	it("reports the most recent provider failure when a run hits two", async () => {
		const session = createMockSession(({ emit, state }) => {
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "message_end", message: errorTurn("429 first attempt") } as AgentSessionEvent);
			emit({ type: "message_end", message: errorTurn("529 overloaded on the second attempt") } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "outcome-latest-provider" });

		expect(result.error).toContain("529 overloaded on the second attempt");
		expect(result.error ?? "").not.toContain("429 first attempt");
	});
});
/**
 * Review round one on the rebuilt design (Sol, 2026-12-29). Each case is a run
 * the reviewer reproduced, written against the shape the production code emits.
 */
describe("a run reads only its own turns", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// Finding 1: a parent's message wakes the agent while a drive is between
	// turns. Both runs are attached to the one session; the wake's answer is the
	// wake's, and a drive that said nothing itself has still said nothing.
	it("does not take a concurrent wake turn's answer as its own result", async () => {
		const wakeAnswer = "Parent, the roster comes from the experiment ConfigMaps.";
		const prompts: string[] = [];
		let observer:
			| ((records: AgentMessage[], turn?: TurnOwnership) => ((error?: unknown) => void | Promise<void>) | undefined)
			| undefined;
		const startWake = () => {
			const records = [
				{
					role: "custom",
					customType: "irc:incoming",
					content: "what did you find?",
					display: false,
					details: { id: "msg-overlap", from: "Parent", message: "what did you find?" },
					attribution: "agent",
					timestamp: Date.now(),
				} as unknown as AgentMessage,
			];
			// The session mints this turn's owner as it opens the observation.
			return observer?.(records, mockSessionTurns.get(session)?.observe(records));
		};
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
			if (promptIndex > 1) return;
			// The parent's message starts its own turn on this session.
			startWake();
			const answer = assistantStop(wakeAnswer);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		Object.assign(session, {
			setIrcWakeTurnObserver: (next: typeof observer) => {
				observer = next;
			},
			trackIrcReply: () => {},
		});
		attachIrcWakeTurnMonitor(session, { id: "wake-overlap", agent: baseAgent, storeMaskCwd: "/tmp" });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "wake-overlap" });

		expect(result.output ?? "").not.toContain("roster comes from");
		expect(result.endedEmpty).toBe(true);
	});

	// Finding 2: recovery ends a stopped retry with a record of its own and no
	// aborted `message_end`. Without reading that record the run reports the
	// error the retry was still recovering from as what ended it.
	it("reports the stop that ended a cancelled retry, not the error it was retrying", async () => {
		const session = createMockSession(({ emit, state }) => {
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "message_end", message: errorTurn("429 rate_limit_error") } as AgentSessionEvent);
			emit({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 1,
				errorMessage: "429 rate_limit_error",
			} as AgentSessionEvent);
			// The operator stops the backoff: recovery writes the stop record and
			// closes the saga. No aborted assistant event is ever emitted.
			state.messages.push(abortedTurn("Retry cancelled"));
			emit({
				type: "auto_retry_end",
				success: false,
				attempt: 1,
				finalError: "Retry cancelled",
				// Recovery marks the end that wrote the record.
				turnStopped: true,
			} as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "retry-stopped" });

		expect(result.aborted).toBe(true);
		expect(result.abortReason).toContain("Retry cancelled");
		expect(result.error ?? "").not.toContain("429");
	});

	// Finding 6: a newer attempt that reached the provider leaves the older
	// route stop behind, whatever that attempt then did — here it streamed text
	// and was cut off, which is the run's reason instead.
	it("drops a route stop once a later attempt reached the provider and was cut off", async () => {
		const routeReason = "The route is cooling; no request goes to anthropic/claude-opus-5-5 until 16:05Z";
		let routeStopped = false;
		let lastRouteStop: AgentRouteStop | undefined;
		const session = createMockSession(({ emit, state }) => {
			const stop = routeStopFixture(routeReason);
			routeStopped = true;
			lastRouteStop = stop;
			emit({ type: "agent_end", messages: [], stop } as AgentSessionEvent);
			// The next attempt gets through: it streams, then the operator cuts it off.
			const streamed: AssistantMessage = {
				...abortedTurn("the operator stopped this turn"),
				content: [{ type: "text", text: "Starting the sweep" }],
			};
			state.messages.push(streamed);
			emit({ type: "message_end", message: streamed } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [streamed] } as AgentSessionEvent);
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => lastRouteStop, configurable: true });
		Object.defineProperty(session, "routeStopped", { get: () => routeStopped, configurable: true });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "route-then-reached" });

		expect(result.aborted).toBe(true);
		expect(result.abortReason).toContain("the operator stopped this turn");
		expect(`${result.error ?? ""}${result.abortReason ?? ""}`).not.toContain("cooling");
	});

	// Finding 5: the reminder guard reads this run's own reason. A reused
	// session still holds the previous job's failed turn, which is no reason to
	// deny this run the reminder that would have recovered it.
	it("still reminds a silent run whose session holds an earlier job's failed turn", async () => {
		const report = "## Result\nThe scan finished.";
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			if (promptIndex === 1) {
				const working = workingTurn();
				emit({ type: "message_end", message: working } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
				return;
			}
			const answer = assistantStop(report);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		// The previous job's failure, still the session's last assistant message
		// when this run starts: this run has produced nothing of its own.
		(session as unknown as { state: { messages: AssistantMessage[] } }).state.messages.push(
			errorTurn("429 the previous job hit the cap"),
		);
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "stale-error-tail" });

		expect(prompts).toHaveLength(2);
		expect(result.output).toContain("The scan finished");
		expect(result.error ?? "").not.toContain("previous job");
	});

	// Finding 5, the structured arm: a run that cannot route is not asked again
	// for a final yield, in either mode.
	it("sends no wrap-up prompts to a structured run that could not route", async () => {
		const routeReason = "The route is cooling; no request goes to anthropic/claude-opus-5-5 until 16:09Z";
		const prompts: string[] = [];
		let routeStopped = false;
		let lastRouteStop: AgentRouteStop | undefined;
		const session = createMockSession(({ text, emit }) => {
			prompts.push(text);
			const stop = routeStopFixture(routeReason);
			routeStopped = true;
			lastRouteStop = stop;
			emit({ type: "agent_end", messages: [], stop } as AgentSessionEvent);
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => lastRouteStop, configurable: true });
		Object.defineProperty(session, "routeStopped", { get: () => routeStopped, configurable: true });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "structured-route", structured: true });

		expect(prompts).toHaveLength(1);
		expect(result.error).toContain("cooling");
	});

	// Finding 5, the dropped-prompt window: the wait before a retried dispatch
	// is as wide as the busy wait, and an answer can land inside it.
	it("drops a reminder the run answered while its dispatch was being retried", async () => {
		const report = "## Result\nThe answer landed while the reminder was waiting.";
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			if (promptIndex === 1) {
				const working = workingTurn();
				emit({ type: "message_end", message: working } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
				return;
			}
			if (promptIndex === 2) {
				// The reminder is dropped before dispatch; while it waits to be
				// retried, the turn that was already running answers.
				const answer = assistantStop(report);
				state.messages.push(answer);
				emit({ type: "message_end", message: answer } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
				throw new PromptDroppedError();
			}
			throw new Error("a reminder was dispatched after the run had answered");
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "dropped-then-answered" });

		expect(prompts).toHaveLength(2);
		expect(result.output).toContain("while the reminder was waiting");
		expect(result.error).toBeUndefined();
	});

	// Finding 4: the mode's acceptance rule is read first. A report the run
	// completed is its answer; a provider error on a later attempt does not
	// turn the delivered run into a failed one.
	it("returns a completed report rather than a provider error that followed it", async () => {
		const report = "## Result\nThe roster lists eleven experiments.";
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex > 1) return;
			const answer = assistantStop(report);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			// A later attempt of the same drive fails after the report landed.
			emit({ type: "message_end", message: errorTurn("429 rate_limit_error") } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "report-then-error" });

		expect(result.output).toContain("eleven experiments");
		expect(result.error).toBeUndefined();
		expect(result.exitCode).toBe(0);
	});

	// Finding 4, the other direction: prose a failed stream left behind is
	// salvage for the report, never an answer that hides the failure.
	it("does not read a failed stream's partial text as the run's answer", async () => {
		const partial: AssistantMessage = {
			...errorTurn("529 overloaded_error"),
			content: [{ type: "text", text: "Partial answer: the result is" }],
		};
		const prompts: string[] = [];
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			state.messages.push(partial);
			emit({ type: "message_end", message: partial } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [partial] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "partial-then-error" });

		expect(prompts).toHaveLength(1);
		expect(result.error).toContain("529 overloaded_error");
		expect(result.exitCode).toBe(1);
	});

	// Mutation control (survivor 1): a prompt that never started a turn is no
	// claim about the route, so a later turn that reaches the provider and says
	// nothing does not erase it. Every other guard accepts here: the run is
	// unanswered, uncancelled, and has no provider error of its own.
	it("keeps a failed dispatch as the reason when a later turn runs silently", async () => {
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit }) => {
			prompts.push(text);
			if (promptIndex === 1) {
				const working = workingTurn();
				emit({ type: "message_end", message: working } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
				return;
			}
			if (promptIndex === 2) throw new Error("the model registry was still refreshing");
			// The second reminder lands and the turn ends, silently, having
			// reached the provider.
			const silent = workingTurn();
			emit({ type: "message_end", message: silent } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [silent] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "dispatch-then-silence" });

		expect(prompts.length).toBeGreaterThanOrEqual(2);
		expect(result.error).toContain("model registry");
	});

	// Mutation control (survivor 2): the retry window closes with
	// `auto_retry_end`. A stop after it is a stop of a run whose provider error
	// had already become terminal, and the error is what the parent is told.
	it("keeps the provider's error when the run is stopped after its retry ended", async () => {
		const session = createMockSession(({ emit, state }) => {
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "message_end", message: errorTurn("429 rate_limit_error") } as AgentSessionEvent);
			emit({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 1,
				errorMessage: "429 rate_limit_error",
			} as AgentSessionEvent);
			// The retry saga closes without recovering: the error is terminal now.
			emit({
				type: "auto_retry_end",
				success: false,
				attempt: 1,
				finalError: "429 rate_limit_error",
			} as AgentSessionEvent);
			// Only then is the run stopped.
			emit({ type: "message_end", message: abortedTurn("stopped by the operator") } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "stop-after-retry-window" });

		expect(result.error).toContain("429 rate_limit_error");
		expect(result.abortReason ?? "").not.toContain("stopped by the operator");
	});
});
/**
 * Review round two (Sol, 2026-12-29): six runs the first set of answers still
 * got wrong, each reproduced here in the shape production emits.
 */
describe("round two: ownership, precedence and eligibility", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** A mock session whose wake observer can be started by the test. */
	function wakeableSession(session: AgentSession, id: string, streamingAtWake: boolean) {
		let observer:
			| ((records: AgentMessage[], turn?: TurnOwnership) => ((error?: unknown) => void | Promise<void>) | undefined)
			| undefined;
		let streaming = false;
		Object.assign(session, {
			setIrcWakeTurnObserver: (next: typeof observer) => {
				observer = next;
			},
			trackIrcReply: () => {},
		});
		Object.defineProperty(session, "isStreaming", { get: () => streaming, configurable: true });
		attachIrcWakeTurnMonitor(session, { id, agent: baseAgent, storeMaskCwd: "/tmp" });
		return {
			startWake: () => {
				// The session has already counted this turn as in flight by the time
				// it calls the observer.
				streaming = streamingAtWake;
				const records = [
					{
						role: "custom",
						customType: "irc:incoming",
						content: "what did you find?",
						display: false,
						details: { id: `msg-${id}`, from: "Parent", message: "what did you find?" },
						attribution: "agent",
						timestamp: Date.now(),
					} as unknown as AgentMessage,
				];
				// The session mints this turn's owner as it opens the observation.
				observer?.(records, mockSessionTurns.get(session)?.observe(records));
				streaming = false;
			},
			setStreaming: (value: boolean) => {
				streaming = value;
			},
		};
	}

	// Finding 1: the session counts the wake turn as in flight before it calls
	// the observer, so a wake that reads `isStreaming` would never take its own
	// turn — and the drive would keep reading it.
	it("gives a wake turn to its own monitor even though the session is already streaming", async () => {
		const wakeAnswer = "Parent, the roster comes from the experiment ConfigMaps.";
		const prompts: string[] = [];
		const wake: { startWake?: () => void } = {};
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
			if (promptIndex > 1) return;
			wake.startWake?.();
			const answer = assistantStop(wakeAnswer);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		Object.assign(wake, wakeableSession(session, "wake-streaming", true));
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "wake-streaming" });

		expect(result.output ?? "").not.toContain("roster comes from");
		expect(result.endedEmpty).toBe(true);
	});

	// Finding 1: a route stop is a reason, so it is owned like an answer. A wake
	// turn that could not route says nothing about the drive that was idle.
	it("does not take a route stop from a turn another run started", async () => {
		const prompts: string[] = [];
		const wake: { startWake?: () => void } = {};
		let lastRouteStop: AgentRouteStop | undefined;
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
			if (promptIndex > 1) return;
			wake.startWake?.();
			const stop = routeStopFixture("The route is cooling; no request goes out until 16:40Z");
			lastRouteStop = stop;
			emit({ type: "agent_end", messages: [], stop } as AgentSessionEvent);
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => lastRouteStop, configurable: true });
		Object.assign(wake, wakeableSession(session, "wake-route", false));
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "wake-route" });

		expect(result.error ?? "").not.toContain("cooling");
		expect(result.endedEmpty).toBe(true);
	});

	// Finding 1: a prompt into a streaming session loses the race, so it must not
	// take the running turn — whose answer belongs to whoever started it.
	it("leaves a running turn with the run that started it when a later prompt loses the race", async () => {
		const wakeAnswer = "Peer, the roster comes from the ConfigMaps.";
		const wake: { startWake?: () => void; setStreaming?: (value: boolean) => void } = {};
		const session = createMockSession(({ emit, state, promptIndex }) => {
			if (promptIndex === 1) {
				// The wake turn that was already running finishes while this drive
				// waits for the session it did not win. Recovery reopens that turn
				// for another attempt, which starts where this drive's prompt is
				// still queued — a start this run did not ask for.
				emit({ type: "agent_start" } as AgentSessionEvent);
				const answer = assistantStop(wakeAnswer);
				state.messages.push(answer);
				emit({ type: "message_end", message: answer } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
				wake.setStreaming?.(false);
				return;
			}
			const working = workingTurn();
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
		});
		Object.assign(wake, wakeableSession(session, "wake-race", true));
		// The wake takes the session before the drive starts, and its turn is still
		// streaming when the drive's prompt goes in.
		wake.startWake?.();
		wake.setStreaming?.(true);
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "wake-race" });

		expect(result.output ?? "").not.toContain("roster comes from");
		expect(result.endedEmpty).toBe(true);
	});

	// Finding 2: supersession ends a retry with the same words and writes no
	// record. A reused session that already holds an earlier job's stopped turn
	// must not lend it to this run.
	it("keeps the provider's error when a superseded retry meets an earlier job's stop record", async () => {
		const session = createMockSession(({ emit, state }) => {
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "message_end", message: errorTurn("429 rate_limit_error") } as AgentSessionEvent);
			// Recovery prunes the failed turn, so the visible tail is the stopped
			// turn the previous job left behind.
			state.messages.push(abortedTurn("Retry cancelled"));
			emit({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 1,
				errorMessage: "429 rate_limit_error",
			} as AgentSessionEvent);
			// A newer prompt supersedes the retry: same end, same words, no record.
			emit({
				type: "auto_retry_end",
				success: false,
				attempt: 1,
				finalError: "Retry cancelled",
			} as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "superseded-retry" });

		expect(result.error).toContain("429 rate_limit_error");
		expect(result.abortReason ?? "").not.toContain("Retry cancelled");
	});

	// Finding 4: an accepted report is the result. A stop that lands after it
	// does not turn a delivered run into a cancelled one.
	it("returns the report of a run that answered and was only then stopped", async () => {
		const report = "## Result\nThe roster lists eleven experiments.";
		const session = createMockSession(({ emit, state }) => {
			const answer = assistantStop(report);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			// The wrap-up turn the stop cut off, which is the session's tail.
			const stopped = abortedTurn("stopped by the operator");
			state.messages.push(stopped);
			emit({ type: "message_end", message: stopped } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "answered-then-stopped" });

		expect(result.output).toContain("eleven experiments");
		expect(result.aborted).toBeFalsy();
		expect(result.exitCode).toBe(0);
	});

	// Finding 4: prose from a failed stream is salvage even when the failure is
	// later retired. A run that never completed a report ended empty, and the
	// parent is told so instead of being handed half a sentence as the answer.
	it("reports an empty end rather than publishing a failed stream's half sentence", async () => {
		const partial: AssistantMessage = {
			...errorTurn("529 overloaded_error"),
			content: [{ type: "text", text: "Partial answer: the result is" }],
		};
		// A turn that was billed but said nothing: it reached the provider, which
		// retires the failure, and leaves the partial prose as the latest text.
		const billedSilence = (): AssistantMessage => ({
			...assistantStop(""),
			usage: {
				input: 12,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				state.messages.push(partial);
				emit({ type: "message_end", message: partial } as AgentSessionEvent);
				const silent = billedSilence();
				state.messages.push(silent);
				emit({ type: "message_end", message: silent } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [silent] } as AgentSessionEvent);
				return;
			}
			const silent = billedSilence();
			state.messages.push(silent);
			emit({ type: "message_end", message: silent } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [silent] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "partial-never-completed" });

		expect(result.endedEmpty).toBe(true);
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain(SUBAGENT_WARNING_EMPTY_MESSAGE);
	});

	// Finding 5: a structured reminder is not a budget wrap-up, so it answers to
	// the same eligibility as any other. A run that acquired a terminal failure
	// while the session was busy is not asked again.
	it("drops a structured reminder for a run that failed while the session was busy", async () => {
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit }) => {
			prompts.push(text);
			if (promptIndex === 1) {
				const working = workingTurn();
				emit({ type: "message_end", message: working } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
				return;
			}
			if (promptIndex === 2) throw new AgentBusyError("another turn holds the session");
			throw new Error("a reminder was dispatched after the run had failed");
		});
		let idleWaits = 0;
		Object.assign(session, {
			waitForIdle: async () => {
				idleWaits += 1;
				// The turn that held the session fails while the reminder waits.
				if (idleWaits === 2) {
					(session as unknown as { emit: (event: AgentSessionEvent) => void }).emit({
						type: "message_end",
						message: errorTurn("429 rate_limit_error during the busy wait"),
					} as AgentSessionEvent);
				}
			},
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "structured-busy-failure", structured: true });

		expect(prompts).toHaveLength(2);
		expect(result.error).toContain("429 rate_limit_error during the busy wait");
	});

	// Finding 5: the barrier reads this run's own failure too. An earlier job's
	// error on a reused session must not end this run with its owner work still
	// in flight.
	it("settles owner work even when the session holds an earlier job's failed turn", async () => {
		let pendingWork = true;
		let settles = 0;
		const session = createMockSession(({ promptIndex, emit }) => {
			const working = workingTurn();
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
			if (promptIndex >= 3) pendingWork = false;
		});
		(session as unknown as { state: { messages: AssistantMessage[] } }).state.messages.push(
			errorTurn("429 the previous job hit the cap"),
		);
		Object.assign(session, {
			hasPendingAsyncWork: () => pendingWork,
			settleAsyncWork: async () => {
				settles += 1;
				pendingWork = false;
			},
			getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "barrier-stale-error" });

		expect(settles).toBeGreaterThanOrEqual(1);
		expect(result.error ?? "").not.toContain("previous job");
	});

	// Finding 6: the pre-model gate ends a turn that never left the box with one
	// empty text block. That is not contact with the provider, and it does not
	// retire the route stop that is the run's reason.
	it("keeps a route stop when the next turn never left the box", async () => {
		const routeReason = "The route is cooling; no request goes to anthropic/claude-opus-5-5 until 16:45Z";
		let lastRouteStop: AgentRouteStop | undefined;
		const session = createMockSession(({ emit }) => {
			const stop = routeStopFixture(routeReason);
			lastRouteStop = stop;
			emit({ type: "agent_end", messages: [], stop } as AgentSessionEvent);
			// The gate's own shape: aborted, one empty text block, no usage.
			const gated: AssistantMessage = {
				...abortedTurn("Request was aborted"),
				content: [{ type: "text", text: "" }],
			};
			emit({ type: "message_end", message: gated } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [] } as AgentSessionEvent);
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => lastRouteStop, configurable: true });
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "gate-after-route" });

		expect(result.error).toContain("cooling");
	});

	// Review round three (Sol, 2026-12-29). A wake joins a turn that is already
	// running — the session delivers its message into that turn rather than
	// starting one — and `restoreInterruptedTurn` returns as its turn starts, not
	// when it ends. The run that asked for the turn keeps it until it ends.
	it("keeps a turn the run is waiting on when a wake joins it mid-turn", async () => {
		const restored = "I finished the read: the roster is in the experiment ConfigMaps.";
		const wake: { startWake?: () => void } = {};
		const session = createMockSession(({ emit, state, promptIndex }) => {
			if (promptIndex > 1) return;
			// The parent's message arrives while this run's turn is still running.
			wake.startWake?.();
			const answer = assistantStop(restored);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		Object.assign(wake, wakeableSession(session, "wake-joins", true));
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "wake-joins" });

		expect(result.output ?? "").toContain("experiment ConfigMaps");
		expect(result.endedEmpty ?? false).toBe(false);
	});

	// Oracle review (2026-12-29), finding 1: the turn an automatic retry sends
	// continues the turn this run asked for. Between the failed turn's end and
	// the retry's start the event stream says nothing about who it belongs to,
	// so a wake that attaches in the backoff would take it — and the run that
	// asked for it would end with nothing.
	it("keeps the turn its retry continues when a wake attaches in the backoff", async () => {
		const reason = "503 upstream_error from anthropic/claude-opus-5-5";
		const recovered = "The retry went through: the roster lists eleven experiments.";
		const wake: { startWake?: () => void } = {};
		let finishingTurn = false;
		const session = createMockSession(({ emit, state, promptIndex }) => {
			if (promptIndex > 1) return;
			emit({ type: "message_end", message: errorTurn(reason) } as AgentSessionEvent);
			// The session has scheduled the retry: it is finishing this turn.
			finishingTurn = true;
			emit({ type: "agent_end", messages: [] } as AgentSessionEvent);
			// The parent's message arrives during the backoff, before the retry's
			// request goes out.
			wake.startWake?.();
			emit({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 1,
				errorMessage: reason,
			} as AgentSessionEvent);
			const answer = assistantStop(recovered);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "auto_retry_end", success: true, attempt: 1 } as AgentSessionEvent);
			finishingTurn = false;
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		Object.assign(session, { isFinishingTurn: () => finishingTurn });
		Object.assign(wake, wakeableSession(session, "retry-backoff-wake", true));
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "retry-backoff-wake" });

		expect(result.output ?? "").toContain("eleven experiments");
		expect(result.endedEmpty ?? false).toBe(false);
		expect(result.exitCode).toBe(0);
	});

	// Review round three, finding 6: a request the transport sent and the caller
	// stopped before a word came back ends exactly like a turn the local gate
	// ended before the call — empty content, no usage. The transport's dispatch
	// mark is the only thing that tells them apart, so the route stop it would
	// otherwise keep is retired.
	it("retires a route stop once a request the transport sent was stopped before output", async () => {
		const routeReason = "The route is cooling; no request goes to anthropic/claude-opus-5-5 until 16:45Z";
		let lastRouteStop: AgentRouteStop | undefined;
		const dispatched = new WeakSet<object>();
		const session = createMockSession(({ emit }) => {
			const stop = routeStopFixture(routeReason);
			lastRouteStop = stop;
			emit({ type: "agent_end", messages: [], stop } as AgentSessionEvent);
			// The next attempt left the box and was stopped before it wrote a word.
			const cutOff: AssistantMessage = {
				...abortedTurn("Request was aborted"),
				content: [],
			};
			dispatched.add(cutOff);
			emit({ type: "message_end", message: cutOff } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [] } as AgentSessionEvent);
		});
		Object.defineProperty(session, "lastRouteStop", { get: () => lastRouteStop, configurable: true });
		Object.assign(session, {
			replyWasDispatched: (message: object) => dispatched.has(message),
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "dispatch-after-route" });

		expect(result.error ?? "").not.toContain("cooling");
		expect(result.abortReason ?? "").toContain("aborted");
	});

	// Oracle review (2026-12-29): the stop that lands after an accepted report can
	// leave partial prose of its own. The report is still the answer; the half
	// sentence the stopped turn wrote is salvage.
	it("returns the report of a run stopped after it answered, not the stopped turn's partial text", async () => {
		const report = "## Result\nThe roster lists eleven experiments.";
		const session = createMockSession(({ emit, state }) => {
			const answer = assistantStop(report);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			// The wrap-up turn the stop cut off, with the words it had got to.
			const stopped: AssistantMessage = {
				...abortedTurn("stopped by the operator"),
				content: [{ type: "text", text: "Partial answer: the roster" }],
			};
			state.messages.push(stopped);
			emit({ type: "message_end", message: stopped } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "answered-then-stopped-partial" });

		expect(result.output ?? "").toContain("eleven experiments");
		expect(result.output ?? "").not.toContain("Partial answer");
		expect(result.aborted).toBeFalsy();
		expect(result.exitCode).toBe(0);
	});

	// Review round three, finding 4: an unstructured run's answer is its final
	// message. A caller's stop that lands after it does not turn the run that
	// answered into a cancelled one, and the parent is owed that answer.
	it("returns the answer of an unstructured run the caller stopped after it answered", async () => {
		const caller = new AbortController();
		const report = "## Result\nThe scan forwards a stall after three alarm hours.";
		const session = createMockSession(({ emit, state }) => {
			const answer = assistantStop(report);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		Object.assign(session, {
			waitForIdle: async () => {
				// The caller stops the run once the report is in.
				caller.abort("cancelled by caller");
			},
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: "answered-then-cancelled",
			signal: caller.signal,
		});

		expect(result.output ?? "").toContain("three alarm hours");
		expect(result.aborted).toBeFalsy();
		expect(result.exitCode).toBe(0);
	});

	// Review round three, finding 5: a structured run whose turn was stopped is
	// as done asking as an unstructured one. Only the budget wrap-up asks past a
	// reason of the run's own, because the parent asked for the result now.
	it("sends no wrap-up reminder to a structured run whose retry was stopped", async () => {
		let prompts = 0;
		const session = createMockSession(({ emit, state }) => {
			prompts += 1;
			const working = workingTurn();
			state.messages.push(working);
			emit({ type: "message_end", message: working } as AgentSessionEvent);
			emit({ type: "message_end", message: errorTurn("429 rate_limit_error") } as AgentSessionEvent);
			emit({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 1,
				errorMessage: "429 rate_limit_error",
			} as AgentSessionEvent);
			// The operator stops the backoff: recovery writes the stop record.
			state.messages.push(abortedTurn("Retry cancelled"));
			emit({
				type: "auto_retry_end",
				success: false,
				attempt: 1,
				finalError: "Retry cancelled",
				// Recovery marks the end that wrote the record.
				turnStopped: true,
			} as AgentSessionEvent);
			emit({ type: "agent_end", messages: [working] } as AgentSessionEvent);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "structured-stopped", structured: true });

		expect(prompts).toBe(1);
		expect(result.abortReason ?? result.error ?? "").toContain("Retry cancelled");
	});

	// Review round three: a session can report itself busy when a prompt goes in
	// and admit that prompt a moment later. The turn it then runs is this run's,
	// even though an earlier wake still holds the session's claim.
	it("reads the turn its own prompt started after the session looked busy", async () => {
		const wakeAnswer = "Parent, the roster comes from the experiment ConfigMaps.";
		const driveAnswer = "Main, the scan forwards a stall after three alarm hours.";
		const wake: { startWake?: () => void; setStreaming?: (value: boolean) => void } = {};
		const session = createMockSession(({ emit, state, promptIndex }) => {
			if (promptIndex > 1) return;
			// The wake turn that was running when this prompt went in ends first.
			const wakeTurn = assistantStop(wakeAnswer);
			state.messages.push(wakeTurn);
			emit({ type: "message_end", message: wakeTurn } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [wakeTurn] } as AgentSessionEvent);
			wake.setStreaming?.(false);
			// Then the session admits this run's prompt and runs its turn.
			emit({ type: "agent_start" } as AgentSessionEvent);
			const answer = assistantStop(driveAnswer);
			state.messages.push(answer);
			emit({ type: "message_end", message: answer } as AgentSessionEvent);
			emit({ type: "agent_end", messages: [answer] } as AgentSessionEvent);
		});
		Object.assign(wake, wakeableSession(session, "wake-busy-admit", true));
		wake.startWake?.();
		wake.setStreaming?.(true);
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "wake-busy-admit" });

		expect(result.output ?? "").toContain("three alarm hours");
		expect(result.output ?? "").not.toContain("roster comes from");
	});
});

/**
 * Review round two of the fresh count (Sol, 2026-12-29), finding 3: a stop that arrives after the
 * run already ended on a provider failure does not rename that failure, on any path that reads it.
 */
describe("a stop after the run's terminal failure", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// A kept-alive spawn whose turn the provider failed is reachable afterwards: the parent's next
	// message resumes it. A caller's stop landing after that failure must not send the session through
	// the abort teardown, which leaves the registry calling the agent `aborted` while the result says
	// the run failed and was not cancelled. The `false` arm is the control: the same failure, no stop.
	it.each([false, true])(
		"keeps a kept-alive spawn reachable when the caller stops it after a terminal failure (caller stops: %s)",
		async stops => {
			const id = stops ? "spawn-failed-then-stopped" : "spawn-failed";
			const caller = new AbortController();
			const failure = "401 Unauthorized from the initial spawn";
			const session = createMockSession(({ emit, state }) => {
				const failed = errorTurn(failure);
				state.messages.push(failed);
				emit({ type: "message_end", message: failed } as AgentSessionEvent);
				emit({ type: "agent_end", messages: [failed] } as AgentSessionEvent);
				if (stops) caller.abort("Operator stopped the run after the failure");
			});
			// A kept-alive spawn registers its agent as the session is created.
			mockCreateAgentSession(session).mockImplementation(async () => {
				AgentRegistry.global().register({ id, displayName: id, kind: "sub", status: "running", session });
				return {
					session,
					extensionsResult: {} as unknown as LoadExtensionsResult,
					setToolUIContext: () => {},
					eventBus: new EventBus(),
				} as CreateAgentSessionResult;
			});

			const result = await runSubprocess({ ...baseOptions, id, keepAlive: true, signal: caller.signal });

			expect(caller.signal.aborted).toBe(stops);
			expect(result.error ?? "").toContain(failure);
			expect(result.aborted ?? false).toBe(false);
			expect(AgentRegistry.global().get(id)?.status).toBe("idle");
			expect(AgentLifecycleManager.global().messageReachability(id)).toBe("live");
		},
	);
});
