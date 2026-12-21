import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
	type PromptOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { type AgentDefinition, TASK_SUBAGENT_EVENT_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { drive } from "../helpers/fake-clock";
import { createSessionDefaults } from "../helpers/session-defaults";

/**
 * Contracts under test — a subagent that answers with nothing but incremental
 * `yield` sections must still be bounded:
 *
 * 1. Incremental yields are budget-bound. Every turn that carries a `yield`
 *    tool call latches the pending-commit flag, so a run whose turns are all
 *    yield turns must not slip past the soft budget stop and its hard-abort
 *    grace window.
 * 2. A forced final yield terminates the run. Once the reminder ladder pins
 *    the model to `yield` (`toolChoice`), an incremental section is the report
 *    it is going to produce: accept it instead of re-prompting forever, since
 *    an incremental yield satisfies the pin without ending the run.
 */

/** Emit budget: a guard must stop the run well before this many yield turns. */
const YIELD_TURN_CAP = 200;

interface MockSessionHandle {
	session: AgentSession;
	prompts: Array<{ text: string; options?: PromptOptions }>;
	abortCalls: () => number;
	/** Owner async work the quiescence barrier sees; the test flips it. */
	asyncPending: { value: boolean };
}

function createMockSession(
	onPrompt: (params: {
		promptIndex: number;
		emit: (event: AgentSessionEvent) => void;
		pushMessage: (message: unknown) => void;
	}) => "dropped" | void | Promise<"dropped" | void>,
): MockSessionHandle {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const messages: unknown[] = [];
	const prompts: Array<{ text: string; options?: PromptOptions }> = [];
	let abortCount = 0;
	let promptIndex = 0;
	const asyncPending = { value: false };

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
			const outcome = await onPrompt({ promptIndex, emit, pushMessage: message => messages.push(message) });
			// Mirrors AgentSession.prompt(): a dropped prompt resolves `true` unless the caller opted into rejection.
			if (outcome === "dropped" && options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		},
		getLastAssistantMessage: () => messages[messages.length - 1] as never,
		sendUserMessage: async () => {},
		hasPendingAsyncWork: () => asyncPending.value,
		getAsyncJobSnapshot: () => ({
			running: asyncPending.value
				? [{ id: "bg_1", label: "pytest", type: "bash" as const, status: "running" as const, startTime: 0 }]
				: [],
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		}),
		settleAsyncWork: async () => {
			asyncPending.value = false;
		},
		abort: async () => {
			abortCount += 1;
		},
	};

	return {
		session: session as AgentSession,
		prompts,
		abortCalls: () => abortCount,
		asyncPending,
	};
}

/**
 * Session creation standing in for the SDK's: a fresh spawn's session registers its id (which the run reserved first)
 * running, with `session` attached, as the SDK does.
 */
function mockCreateAgentSession(session: AgentSession) {
	return vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		const id = options?.agentId;
		if (options?.expectedAgentRef === null && id !== undefined) {
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				session,
				sessionFile: null,
				status: "running",
			});
		}
		return {
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		} satisfies CreateAgentSessionResult;
	});
}

const baseAgent: AgentDefinition = {
	name: "scout",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

/** Both history-guard failures a catch on a guarded read's path must pass on. */
const GUARD_FAILURES = [
	["a fence met outside its counted guard", SessionHistoryNotLoadedError],
	["an ended history guard", HistoryGuardRevokedError],
] as const;

describe("runSubprocess incremental yield loops", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		tempDir = TempDir.createSync("@pi-yield-loop-");
		// Drop recovery backs off on timers; `drive` advances the fake clock.
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		tempDir[Symbol.dispose]();
	});

	function baseOptions(id: string, softRequestBudget: number) {
		return {
			cwd: "/tmp",
			agent: baseAgent,
			task: "inventory the api surface",
			index: 0,
			id,
			settings: Settings.isolated({ "task.softRequestBudget": softRequestBudget }),
			modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
			enableLsp: false,
			artifactsDir: tempDir.path(),
		};
	}

	/** One assistant turn whose only content is a terminal `yield`. */
	function emitTerminalYieldTurn(
		label: string,
		emit: (event: AgentSessionEvent) => void,
		pushMessage: (message: unknown) => void,
	) {
		const toolCallId = `tool-final-${label}`;
		const message = {
			role: "assistant" as const,
			content: [
				{ type: "toolCall" as const, id: toolCallId, name: "yield", arguments: { data: { report: label } } },
			],
			stopReason: "toolUse" as const,
		};
		pushMessage(message);
		emit({ type: "message_end", message } as unknown as AgentSessionEvent);
		emit({
			type: "tool_execution_end",
			toolCallId,
			toolName: "yield",
			result: {
				content: [{ type: "text", text: "Result submitted." }],
				details: { status: "success", data: { report: label } },
			},
			isError: false,
		} as AgentSessionEvent);
	}

	/** One assistant turn whose only content is an incremental `yield` section. */
	function emitIncrementalYieldTurn(
		index: number,
		emit: (event: AgentSessionEvent) => void,
		pushMessage: (message: unknown) => void,
	) {
		const toolCallId = `tool-yield-${index}`;
		const message = {
			role: "assistant" as const,
			content: [
				{
					type: "toolCall" as const,
					id: toolCallId,
					name: "yield",
					arguments: { type: ["progress"], result: { data: { section: `cleanup-${index}` } } },
				},
			],
			stopReason: "toolUse" as const,
		};
		pushMessage(message);
		emit({ type: "message_end", message } as unknown as AgentSessionEvent);
		emit({
			type: "tool_execution_start",
			toolCallId,
			toolName: "yield",
			args: { type: ["progress"] },
		} as unknown as AgentSessionEvent);
		emit({
			type: "tool_execution_end",
			toolCallId,
			toolName: "yield",
			result: {
				content: [{ type: "text", text: "Section submitted." }],
				details: { status: "success", data: { section: `cleanup-${index}` }, type: ["progress"] },
			},
			isError: false,
		} as AgentSessionEvent);
	}

	/** `count` text-only assistant turns, each counted as one request against the soft budget. */
	function emitWorkingTurns(
		count: number,
		emit: (event: AgentSessionEvent) => void,
		pushMessage: (message: unknown) => void,
	) {
		for (let i = 0; i < count; i++) {
			const message = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: `working ${i}` }],
				stopReason: "stop" as const,
			};
			pushMessage(message);
			emit({ type: "message_end", message } as AgentSessionEvent);
		}
	}

	// If this regresses, a history failure that rejects the prompt a budget stop paused is taken for the stop's own
	// abort, and the run goes on to a forced final yield that reports success.
	it.each(GUARD_FAILURES)("reports %s instead of recovering a budget-stopped prompt", async (_name, Failure) => {
		const failure = new Failure("dispatch the task");
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex > 1) return emitTerminalYieldTurn("INCORRECT SUCCESS", emit, pushMessage);
			emitWorkingTurns(3, emit, pushMessage);
			throw failure;
		});
		mockCreateAgentSession(handle.session);
		const result = await drive(runSubprocess(baseOptions("GuardBudget", 2)));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(failure.message);
		expect(result.aborted).toBe(false);
		expect(handle.prompts).toHaveLength(1);
	});

	// If this regresses, a history failure that follows the terminal yield's abort loses its race to that abort, and the
	// yield goes to the parent as a success.
	it.each(GUARD_FAILURES)("reports %s after a terminal yield has already aborted the turn", async (_name, Failure) => {
		const failure = new Failure("finish the yielded task");
		const handle = createMockSession(async ({ emit, pushMessage }) => {
			// The turn is under way when it yields, as a real one is: the drive waits on it by then.
			await Promise.resolve();
			emitTerminalYieldTurn("SALVAGE", emit, pushMessage);
			throw failure;
		});
		mockCreateAgentSession(handle.session);
		const result = await drive(runSubprocess(baseOptions("GuardYield", 0)));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(failure.message);
		expect(result.aborted).toBe(false);
		expect(result.output).toContain("SALVAGE");
	});

	// If this regresses, an aborting `yield` turns the history failure that followed it into a cancelled run.
	it.each(GUARD_FAILURES)("fails the run on %s after an aborting yield", async (_name, Failure) => {
		const failure = new Failure("finish the aborted yield");
		const handle = createMockSession(async ({ emit }) => {
			await Promise.resolve();
			emit({
				type: "tool_execution_end",
				toolCallId: "aborted-yield",
				toolName: "yield",
				result: { content: [], details: { status: "aborted", error: "blocked" } },
				isError: false,
			} as AgentSessionEvent);
			throw failure;
		});
		mockCreateAgentSession(handle.session);
		const result = await drive(runSubprocess(baseOptions("GuardAbortedYield", 0)));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(failure.message);
		expect(result.aborted).toBe(false);
	});

	// If this regresses, a history failure of a yield reminder is logged and the ladder sends the next reminder.
	it.each(GUARD_FAILURES)("reports %s from a yield reminder without retrying it", async (_name, Failure) => {
		const failure = new Failure("dispatch the reminder");
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex === 2) throw failure;
			if (promptIndex > 2) emitTerminalYieldTurn("INCORRECT SUCCESS", emit, pushMessage);
		});
		mockCreateAgentSession(handle.session);
		const result = await drive(runSubprocess(baseOptions("GuardReminder", 0)));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(failure.message);
		expect(handle.prompts).toHaveLength(2);
	});

	// If this regresses, a history failure of the async-pending notice is logged and the parked yield is delivered
	// once the jobs settle.
	it.each(GUARD_FAILURES)(
		"reports %s from the async-pending notice despite a parked yield",
		async (_name, Failure) => {
			const failure = new Failure("dispatch the pending notice");
			const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
				if (promptIndex > 1) throw failure;
				emitTerminalYieldTurn("PARKED", emit, pushMessage);
			});
			handle.asyncPending.value = true;
			mockCreateAgentSession(handle.session);
			const result = await drive(runSubprocess(baseOptions("GuardPending", 0)));
			expect(result.exitCode).toBe(1);
			expect(result.error).toContain(failure.message);
			expect(handle.prompts).toHaveLength(2);
		},
	);

	// If this regresses, a cancellation already pending hides the autoload's history failure: the run reads as
	// cancelled and its error is dropped.
	it.each(GUARD_FAILURES)("reports %s from skill autoload while a cancellation is pending", async (_name, Failure) => {
		const failure = new Failure("autoload the task skill");
		const controller = new AbortController();
		const filePath = tempDir.join("SKILL.md");
		await Bun.write(filePath, "Review the supplied code.");
		const skill = {
			name: "review",
			description: "Review",
			filePath,
			baseDir: tempDir.path(),
			source: "project" as const,
		};
		const handle = createMockSession(() => {});
		Object.assign(handle.session, { skills: [skill] });
		handle.session.sendCustomMessage = async () => {
			controller.abort();
			throw failure;
		};
		mockCreateAgentSession(handle.session);
		const result = await drive(
			runSubprocess({ ...baseOptions("GuardAutoload", 0), signal: controller.signal, autoloadSkills: [skill] }),
		);
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(failure.message);
		expect(result.aborted).toBe(false);
		expect(handle.prompts).toHaveLength(0);
	});

	// If this regresses, a history failure of the session's abort after a terminal yield is logged at debug level and
	// the parent receives the yield as a success.
	it.each(GUARD_FAILURES)("reports %s from the run's abort instead of accepting the yield", async (_name, Failure) => {
		const failure = new Failure("persist aborted tool results");
		const eventBus = new EventBus();
		const notices: unknown[] = [];
		eventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, frame => {
			if (isRecord(frame) && isRecord(frame.event) && frame.event.type === "notice") notices.push(frame.event);
		});
		const handle = createMockSession(({ emit, pushMessage }) => emitTerminalYieldTurn("SALVAGE", emit, pushMessage));
		handle.session.abort = async () => {
			throw failure;
		};
		mockCreateAgentSession(handle.session);
		const result = await drive(runSubprocess({ ...baseOptions("GuardAbort", 0), eventBus }));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(failure.message);
		expect(result.aborted).toBe(false);
		expect(result.output).toContain("SALVAGE");
		expect(notices).toEqual([
			expect.objectContaining({ level: "error", message: expect.stringContaining(failure.message) }),
		]);
	});

	// If this regresses, the session abort that pauses a budget-stopped or async-parked turn logs its history failure
	// at debug level and the run finishes as a success.
	it.each(
		(["budget stop", "yield turn-stop"] as const).flatMap(stop =>
			GUARD_FAILURES.map(([name, Failure]) => ({ stop, name, Failure, budget: stop === "budget stop" ? 2 : 0 })),
		),
	)("reports $name from the $stop's session abort", async ({ stop, Failure, budget }) => {
		const failure = new Failure("persist the paused turn");
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (stop === "yield turn-stop") {
				handle.asyncPending.value = true;
				emitTerminalYieldTurn("PARKED", emit, pushMessage);
			} else if (promptIndex === 1) emitWorkingTurns(3, emit, pushMessage);
			else emitTerminalYieldTurn("INCORRECT SUCCESS", emit, pushMessage);
		});
		handle.session.abort = async () => {
			throw failure;
		};
		mockCreateAgentSession(handle.session);
		const result = await drive(runSubprocess(baseOptions("GuardStop", budget)));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(failure.message);
		expect(result.aborted).toBe(false);
	});

	// If this regresses, the detached budget notice logs its history failure as a warning and the run goes on.
	it.each(GUARD_FAILURES)("reports %s from the detached budget notice", async (_name, Failure) => {
		const failure = new Failure("steer the task");
		const handle = createMockSession(async ({ promptIndex, emit, pushMessage }) => {
			if (promptIndex > 1) return emitTerminalYieldTurn("INCORRECT SUCCESS", emit, pushMessage);
			emitWorkingTurns(2, emit, pushMessage);
			for (let i = 0; i < 12; i++) await Promise.resolve();
		});
		handle.session.sendUserMessage = async () => {
			throw failure;
		};
		mockCreateAgentSession(handle.session);
		const result = await drive(runSubprocess(baseOptions("GuardSteer", 2)));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(failure.message);
		expect(result.aborted).toBe(false);
	});

	it("retries a dropped assignment before sending any yield reminder", async () => {
		const id = "DroppedScout";
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex === 1) return "dropped";
			emitTerminalYieldTurn("DELIVERED", emit, pushMessage);
		});
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts.map(({ text }) => text)).toEqual([
			"inventory the api surface",
			"inventory the api surface",
		]);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("DELIVERED");
	});

	it("fails after four dropped assignments without sending a yield reminder", async () => {
		const id = "LostScout";
		const handle = createMockSession(() => "dropped");
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts.map(({ text }) => text)).toEqual(Array(4).fill("inventory the api surface"));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("initial prompt dropped before provider dispatch after 4 attempts");
	});

	it("delivers an assignment on the fourth attempt", async () => {
		const id = "RecoveredScout";
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex < 4) return "dropped";
			emitTerminalYieldTurn("RECOVERED", emit, pushMessage);
		});
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts.map(({ text }) => text)).toEqual(Array(4).fill("inventory the api surface"));
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("RECOVERED");
	});

	it("retries a dropped yield reminder without consuming another reminder", async () => {
		const id = "ReminderScout";
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex === 2) return "dropped";
			if (promptIndex === 1) {
				const message = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "Working" }],
					stopReason: "stop" as const,
				};
				pushMessage(message);
				emit({ type: "message_end", message } as AgentSessionEvent);
				return;
			}
			emitTerminalYieldTurn("REMINDER", emit, pushMessage);
		});
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts[1]?.text).toBe(handle.prompts[2]?.text);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("REMINDER");
	});

	it("fails when every attempt to send a yield reminder is dropped", async () => {
		const id = "LostReminderScout";
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex > 1) return "dropped";
			const message = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "Working" }],
				stopReason: "stop" as const,
			};
			pushMessage(message);
			emit({ type: "message_end", message } as AgentSessionEvent);
		});
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts).toHaveLength(5);
		expect(handle.prompts.slice(1).map(({ text }) => text)).toEqual(Array(4).fill(handle.prompts[1]?.text));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("yield reminder dropped before provider dispatch after 4 attempts");
	});

	it("keeps a section from another turn incremental while a dropped final reminder retries", async () => {
		const id = "ForcedDropScout";
		let droppedFinal:
			| { emit: (event: AgentSessionEvent) => void; pushMessage: (message: unknown) => void }
			| undefined;
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex <= 3) {
				const message = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: `working ${promptIndex}` }],
					stopReason: "stop" as const,
				};
				pushMessage(message);
				emit({ type: "message_end", message } as AgentSessionEvent);
				return;
			}
			if (promptIndex === 4) {
				droppedFinal = { emit, pushMessage };
				return "dropped";
			}
			emitTerminalYieldTurn("FINAL", emit, pushMessage);
		});
		handle.session.waitForIdle = async () => {
			if (!droppedFinal) return;
			// A concurrent wake turn submits a section while the dropped final
			// reminder waits to retry; the forced-final pin was never delivered.
			emitIncrementalYieldTurn(1, droppedFinal.emit, droppedFinal.pushMessage);
			droppedFinal = undefined;
		};
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts).toHaveLength(5);
		expect(handle.prompts[4]?.text).toBe(handle.prompts[3]?.text);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("FINAL");
	});

	it("keeps a run of incremental-yield-only turns inside the soft budget", async () => {
		const id = "YieldLoopScout";
		// Budget 2 → stop at 3 requests, hard abort at 3 + BUDGET_STOP_GRACE_REQUESTS.
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex !== 1) return;
			for (let i = 1; i <= YIELD_TURN_CAP; i++) {
				// A real agent loop keeps taking turns until the monitor aborts
				// the session; the second abort is the budget hard-abort (the
				// first is the soft stop, which does not end the run).
				if (handle.abortCalls() >= 2) break;
				emitIncrementalYieldTurn(i, emit, pushMessage);
			}
		});
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 2)));

		expect(result.requests).toBeLessThan(YIELD_TURN_CAP);
		expect(result.aborted).toBe(true);
		expect(result.abortReason).toMatch(/budget/i);
	});

	it("ends the run when the forced final yield comes back incremental", async () => {
		const id = "PinnedScout";
		// Budget disabled: only the forced-yield ladder can bound this run.
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex <= 3) {
				// Text-only turns walk the reminder ladder to its final retry,
				// which pins `toolChoice` to `yield`.
				const message = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: `awaiting bg_${promptIndex}` }],
					stopReason: "stop" as const,
				};
				pushMessage(message);
				emit({ type: "message_end", message } as unknown as AgentSessionEvent);
				return;
			}
			for (let i = 1; i <= YIELD_TURN_CAP; i++) {
				if (handle.abortCalls() >= 1) break;
				emitIncrementalYieldTurn(i, emit, pushMessage);
			}
		});
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		// The final reminder pins the model to `yield`.
		expect(handle.prompts).toHaveLength(4);
		expect(handle.prompts[3]?.options?.toolChoice).toEqual({ type: "tool", name: "yield" });
		// The pinned yield ends the run with the section it submitted.
		expect(result.requests).toBeLessThan(YIELD_TURN_CAP);
		expect(result.aborted).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output)).toMatchObject({ progress: { section: "cleanup-1" } });
	});

	it("does not finalize a section submitted after the forced yield parked", async () => {
		const id = "ParkedScout";
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex <= 3) {
				const message = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: `awaiting bg_1 (${promptIndex})` }],
					stopReason: "stop" as const,
				};
				pushMessage(message);
				emit({ type: "message_end", message } as unknown as AgentSessionEvent);
				return;
			}
			if (promptIndex === 4) {
				// Owner work starts on the forced final reminder. Its terminal
				// yield parks behind the quiescence barrier.
				handle.asyncPending.value = true;
				emitTerminalYieldTurn("PARKED", emit, pushMessage);
				return;
			}
			if (promptIndex === 5) return "dropped";
			if (promptIndex === 6) {
				// The retried notice can make progress without satisfying the
				// terminal yield parked behind the quiescence barrier.
				handle.asyncPending.value = false;
				emitIncrementalYieldTurn(1, emit, pushMessage);
				return;
			}
			emitTerminalYieldTurn("FRESH", emit, pushMessage);
		});
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		// The notice turn's section did not end the run: the ladder ran again
		// and the run completed on the fresh terminal yield.
		expect(handle.prompts[4]?.text).toBe(handle.prompts[5]?.text);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("FRESH");
	});

	it("fails when every async-pending notice dispatch is dropped", async () => {
		const id = "LostNoticeScout";
		const handle = createMockSession(({ promptIndex, emit, pushMessage }) => {
			if (promptIndex > 1) return "dropped";
			emitTerminalYieldTurn("PARKED", emit, pushMessage);
		});
		handle.asyncPending.value = true;
		mockCreateAgentSession(handle.session);

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts).toHaveLength(5);
		expect(handle.prompts.slice(1).map(({ text }) => text)).toEqual(Array(4).fill(handle.prompts[1]?.text));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("async-pending notice dropped before provider dispatch after 4 attempts");
	});
});
