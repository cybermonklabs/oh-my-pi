import { afterEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError, type AgentTelemetryConfig, type Tracer } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import type { ExtensionActions, LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
	type PromptOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type ExecutorOptions,
	finalizeSubprocessOutput,
	runSubagentFollowUpTurn,
	runSubprocess,
	SUBAGENT_WARNING_EMPTY_MESSAGE,
	SUBAGENT_WARNING_MISSING_YIELD,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

function createAssistantStopMessage(text: string): AssistantMessage {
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

/** Mock session; `extra` property descriptors (getters included) are copied onto it. */
function createMockSession(
	onPrompt: (params: {
		text: string;
		options?: PromptOptions;
		promptIndex: number;
		emit: (event: AgentSessionEvent) => void;
		state: { messages: AssistantMessage[] };
	}) => void | Promise<void>,
	extra: object = {},
): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const state = { messages: [] as AssistantMessage[] };
	let promptIndex = 0;

	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};

	const session = {
		...createSessionDefaults(),
		state,
		getAgentId: () => undefined,
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		discoverStartupSkillPaths: async () => {},
		sessionManager: {
			appendSessionInit: () => {},
		},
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
			await onPrompt({ text, options, promptIndex, emit, state });
			return true;
		},
		getLastAssistantMessage: () => state.messages[state.messages.length - 1],
		hasPendingAsyncWork: () => false,
	};

	Object.defineProperties(session, Object.getOwnPropertyDescriptors(extra));
	return session as unknown as AgentSession;
}

/** A final-message reminder asks for the message and keeps the run's tools: it pins no tool choice. */
const FINAL_MESSAGE_REMINDER = { asksForFinalMessage: true, synthetic: true, toolChoice: undefined };

function finalMessageReminderShape({ text, options }: { text: string; options?: PromptOptions }) {
	return {
		asksForFinalMessage: text.includes("Your final message is your result"),
		synthetic: options?.synthetic,
		toolChoice: options?.toolChoice,
	};
}

function createSessionResult(session: AgentSession): CreateAgentSessionResult {
	return {
		session,
		extensionsResult: {} as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	};
}

function mockCreateAgentSession(session: AgentSession) {
	return vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));
}

describe("runSubprocess yield reminders", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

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
		id: "subagent-1",
		settings: Settings.isolated(),
		modelRegistry: {
			refresh: async () => {},
		} as unknown as import("@oh-my-pi/pi-coding-agent/config/model-registry").ModelRegistry,
		enableLsp: false,
	};

	it("waits for session_start extension user messages before prompting the subagent", async () => {
		let extensionSendUserMessage: ExtensionActions["sendUserMessage"] | undefined;
		let messageInFlight = false;
		let sendStarted = false;

		const session = createMockSession(({ emit }) => {
			if (messageInFlight) {
				throw new AgentBusyError();
			}
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-extension-session-start",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
		});
		const mutableSession = session as unknown as {
			extensionRunner: NonNullable<AgentSession["extensionRunner"]>;
			sendUserMessage: AgentSession["sendUserMessage"];
		};
		mutableSession.sendUserMessage = async () => {
			sendStarted = true;
			messageInFlight = true;
			await Bun.sleep(20);
			messageInFlight = false;
		};
		mutableSession.extensionRunner = {
			initialize: (actions: ExtensionActions) => {
				extensionSendUserMessage = actions.sendUserMessage;
			},
			onError: () => {},
			emit: async (event: { type: string }) => {
				if (event.type === "session_start") {
					extensionSendUserMessage?.("hello from session_start", { deliverAs: "followUp" });
				}
				return undefined;
			},
			sends: new ExtensionSendQueue(),
		} as unknown as NonNullable<AgentSession["extensionRunner"]>;

		mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: "subagent-session-start-extension",
		});

		expect(sendStarted).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.error).toBeUndefined();
	});

	it("waits for session_start extension sendUserInput before prompting the subagent", async () => {
		let extensionSendUserInput: ExtensionActions["sendUserInput"] | undefined;
		let inputInFlight = false;
		let inputStarted = false;

		const session = createMockSession(async ({ text, emit }) => {
			if (text === "hello from session_start") {
				inputStarted = true;
				inputInFlight = true;
				// Like the sendUserMessage case above: the input must still be in flight when the
				// executor would prompt its task, a moment the test cannot observe.
				await Bun.sleep(20);
				inputInFlight = false;
				return;
			}
			if (inputInFlight) {
				throw new AgentBusyError();
			}
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-extension-session-start-input",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
		});
		const mutableSession = session as unknown as {
			extensionRunner: NonNullable<AgentSession["extensionRunner"]>;
		};
		mutableSession.extensionRunner = {
			sends: new ExtensionSendQueue(),
			initialize: (actions: ExtensionActions) => {
				extensionSendUserInput = actions.sendUserInput;
			},
			onError: () => {},
			// sendUserInput asks the runner for `input` handlers before it dispatches the text.
			hasHandlers: () => false,
			emit: async (event: { type: string }) => {
				if (event.type === "session_start") {
					void extensionSendUserInput?.("hello from session_start", { deliverAs: "followUp" });
				}
				return undefined;
			},
		} as unknown as NonNullable<AgentSession["extensionRunner"]>;

		mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: "subagent-session-start-extension-input",
		});

		expect(inputStarted).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.error).toBeUndefined();
	});

	it("skips modelRegistry.refresh when reusing the parent registry", async () => {
		const session = createMockSession(({ emit }) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-skip-refresh",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
		});
		const createAgentSessionSpy = mockCreateAgentSession(session);
		const modelRegistry = {
			refresh: async () => {},
		} as unknown as import("@oh-my-pi/pi-coding-agent/config/model-registry").ModelRegistry;
		const refreshSpy = vi.spyOn(modelRegistry, "refresh");

		await runSubprocess({ ...baseOptions, id: "subagent-skip-refresh", modelRegistry });

		expect(refreshSpy).not.toHaveBeenCalled();
		expect(createAgentSessionSpy).toHaveBeenCalledTimes(1);
	});

	it("appends the per-spawn subagent prompt after the default blocks so the static prefix stays shared", async () => {
		let userPrompt = "";
		const session = createMockSession(({ text, emit }) => {
			userPrompt = text;
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-context-system",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
		});
		const createAgentSessionSpy = mockCreateAgentSession(session);

		await runSubprocess({
			...baseOptions,
			id: "subagent-context-system",
			task: "Your assignment is below.\nBe thorough and complete fully before yielding.\n\nDo the task.",
		});

		const systemPromptBuilder = createAgentSessionSpy.mock.calls[0]?.[0]?.systemPrompt;
		expect(systemPromptBuilder).toBeFunction();
		if (typeof systemPromptBuilder !== "function") throw new Error("Expected system prompt builder");
		const systemPrompt = systemPromptBuilder(["system", "<project-context>\ncwd\n</project-context>"]);

		expect(systemPrompt).toHaveLength(3);
		expect(systemPrompt?.[0]).toBe("system");
		expect(systemPrompt?.[1]).toBe("<project-context>\ncwd\n</project-context>");
		expect(systemPrompt?.[2]).toContain(baseAgent.systemPrompt);
		// The parent-conversation CONTEXT section is gone: subagents get their
		// background inside the assignment (or a local:// file), never a dump.
		expect(systemPrompt?.[2]).not.toMatch(/CONTEXT\n=+/);
		expect(userPrompt).not.toMatch(/CONTEXT\n=+/);
	});
	it("resets yield state after an intervening wake wins the follow-up prompt race", async () => {
		let prompts = 0;
		let wakeEmitted = false;
		let emitWake: ((event: AgentSessionEvent) => void) | undefined;
		const yieldTool = new YieldTool({
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			getLastAssistantText: () => undefined,
		});
		const session = createMockSession(({ emit }) => {
			emitWake ??= emit;
			prompts++;
			// An IRC wake owns the session when the follow-up first dispatches.
			if (prompts === 1) throw new AgentBusyError("wake turn is running");
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-batch",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { batch: true } },
				},
				isError: false,
			});
		});
		Object.assign(session, {
			getToolByName: (name: string) => (name === "yield" ? yieldTool : undefined),
			setWorkPoolYieldItems: async () => {},
			waitForIdle: async () => {
				// The wake turn yields while the batch backs off. The batch monitor
				// must be detached, so this yield neither marks the batch yielded
				// nor leaks wake output into the batch result.
				if (!wakeEmitted) {
					wakeEmitted = true;
					emitWake?.({
						type: "tool_execution_end",
						toolCallId: "tool-wake",
						toolName: "yield",
						result: {
							content: [{ type: "text", text: "Wake done." }],
							details: { status: "success", data: { intruder: true } },
						},
						isError: false,
					});
					await yieldTool.execute("wake-section", { type: ["findings"], data: "wake section" });
				}
			},
		});
		AgentRegistry.global().register({
			id: "subagent-race",
			displayName: "subagent-race",
			kind: "sub",
			status: "idle",
			session,
		});
		try {
			const result = await runSubagentFollowUpTurn({
				...baseOptions,
				id: "subagent-race",
				message: "batch work",
				storeMaskCwd: "/tmp",
			});
			expect(prompts).toBe(2);
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain('"batch": true');
			expect(result.output).not.toContain("intruder");
			await expect(yieldTool.execute("empty-after-race", { type: "result" })).rejects.toThrow(
				/no text \(thinking only\)/,
			);
		} finally {
			AgentRegistry.global().unregister("subagent-race");
		}
	});
	it("waits out a running turn before installing the pooled contract", async () => {
		const calls: string[] = [];
		let streaming = true;
		const session = createMockSession(({ emit }) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-batch",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { batch: true } },
				},
				isError: false,
			});
		});
		const mutable = session as unknown as {
			isStreaming: boolean;
			setWorkPoolYieldItems: (items: unknown[]) => Promise<void>;
			waitForIdle: () => Promise<void>;
		};
		Object.defineProperty(mutable, "isStreaming", { get: () => streaming, configurable: true });
		mutable.setWorkPoolYieldItems = async () => {
			calls.push("setYield");
		};
		mutable.waitForIdle = async () => {
			calls.push("waitForIdle");
			streaming = false;
		};
		AgentRegistry.global().register({
			id: "subagent-prewait",
			displayName: "subagent-prewait",
			kind: "sub",
			status: "idle",
			session,
		});
		try {
			// Installing pooled items under the running ordinary wake would reject
			// its in-flight calls, so the follow-up must observe idle first.
			const result = await runSubagentFollowUpTurn({
				...baseOptions,
				id: "subagent-prewait",
				message: "batch work",
				storeMaskCwd: "/tmp",
			});
			expect(calls.slice(0, 2)).toEqual(["waitForIdle", "setYield"]);
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain('"batch": true');
		} finally {
			AgentRegistry.global().unregister("subagent-prewait");
		}
	});
	it("fails the follow-up instead of installing under a wedged turn", async () => {
		const calls: string[] = [];
		const session = createMockSession(() => {});
		const mutable = session as unknown as {
			isStreaming: boolean;
			setWorkPoolYieldItems: (items: unknown[]) => Promise<void>;
			waitForIdle: () => Promise<void>;
		};
		Object.defineProperty(mutable, "isStreaming", { value: true, configurable: true });
		mutable.setWorkPoolYieldItems = async () => {
			calls.push("setYield");
		};
		mutable.waitForIdle = async () => {
			calls.push("waitForIdle");
		};
		AgentRegistry.global().register({
			id: "subagent-wedged",
			displayName: "subagent-wedged",
			kind: "sub",
			status: "idle",
			session,
		});
		try {
			// Three waits still streaming: installing now would corrupt the active
			// turn, and waiting forever would hang the pool, so fail instead.
			await expect(
				runSubagentFollowUpTurn({
					...baseOptions,
					id: "subagent-wedged",
					message: "batch work",
					storeMaskCwd: "/tmp",
				}),
			).rejects.toThrow("stayed busy through 3 ownership waits");
			expect(calls).toEqual(["waitForIdle", "waitForIdle", "waitForIdle"]);
			expect(calls).not.toContain("setYield");
		} finally {
			AgentRegistry.global().unregister("subagent-wedged");
		}
	});
	it("drives the reacquired session when parking replaces the worker mid-install", async () => {
		const calls: string[] = [];
		const stale = createMockSession(() => {});
		const revived = createMockSession(({ emit }) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-revive",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { revived: true } },
				},
				isError: false,
			});
		});
		// Mock sessions lack the real yield-contract method; attach a tracker.
		const staleMutable = stale as unknown as {
			setWorkPoolYieldItems: (items: unknown[]) => Promise<void>;
		};
		staleMutable.setWorkPoolYieldItems = async () => {
			calls.push("setYield:stale");
		};
		const revivedMutable = revived as unknown as {
			setWorkPoolYieldItems: (items: unknown[]) => Promise<void>;
		};
		revivedMutable.setWorkPoolYieldItems = async () => {
			calls.push("setYield:revived");
		};
		// The idle TTL fires during the install rebuild: the follow-up must drive
		// the revived replacement (reinstalling its empty contract) instead of
		// the detached corpse.
		const ensureLive = vi
			.spyOn(AgentLifecycleManager.global(), "ensureLive")
			.mockResolvedValueOnce(stale)
			.mockResolvedValue(revived);
		try {
			const result = await runSubagentFollowUpTurn({
				...baseOptions,
				id: "subagent-revive",
				message: "batch work",
				storeMaskCwd: "/tmp",
			});
			expect(ensureLive).toHaveBeenCalledTimes(3);
			expect(calls).toEqual(["setYield:stale", "setYield:revived"]);
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain('"revived": true');
		} finally {
			AgentRegistry.global().unregister("subagent-revive");
		}
	});
	it("fails fast when parking replaces the worker on every install", async () => {
		const sessions = [
			createMockSession(() => {}),
			createMockSession(() => {}),
			createMockSession(() => {}),
			createMockSession(() => {}),
		];
		for (const session of sessions) {
			const mutable: { setWorkPoolYieldItems: (items: unknown[]) => Promise<void> } = session as unknown as {
				setWorkPoolYieldItems: (items: unknown[]) => Promise<void>;
			};
			mutable.setWorkPoolYieldItems = async () => {};
		}
		// A park slipping into every rebuild window replaces the worker each
		// round trip: fail after three instead of chasing replacements forever.
		const ensureLive = vi
			.spyOn(AgentLifecycleManager.global(), "ensureLive")
			.mockResolvedValueOnce(sessions[0]!)
			.mockResolvedValueOnce(sessions[1]!)
			.mockResolvedValueOnce(sessions[2]!)
			.mockResolvedValue(sessions[3]!);
		try {
			await expect(
				runSubagentFollowUpTurn({
					...baseOptions,
					id: "subagent-churn",
					message: "batch work",
					storeMaskCwd: "/tmp",
				}),
			).rejects.toThrow("was replaced during every install attempt");
			expect(ensureLive).toHaveBeenCalledTimes(4);
		} finally {
			AgentRegistry.global().unregister("subagent-churn");
		}
	});
	it("waits out a wake running on the replacement worker before reinstalling", async () => {
		const calls: string[] = [];
		let revivedStreaming = true;
		const stale = createMockSession(() => {});
		const revived = createMockSession(({ emit }) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-revive-wake",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { revived: true } },
				},
				isError: false,
			});
		});
		// Mock sessions lack the real session surface; attach trackers.
		const staleMutable = stale as unknown as {
			setWorkPoolYieldItems: (items: unknown[]) => Promise<void>;
		};
		staleMutable.setWorkPoolYieldItems = async () => {
			calls.push("setYield:stale");
		};
		const revivedMutable = revived as unknown as {
			isStreaming: boolean;
			setWorkPoolYieldItems: (items: unknown[]) => Promise<void>;
			waitForIdle: () => Promise<void>;
		};
		Object.defineProperty(revivedMutable, "isStreaming", { get: () => revivedStreaming, configurable: true });
		revivedMutable.setWorkPoolYieldItems = async () => {
			calls.push("setYield:revived");
		};
		revivedMutable.waitForIdle = async () => {
			calls.push("waitForIdle:revived");
			revivedStreaming = false;
		};
		// Parking swaps the worker mid-install while an IRC delivery revives the
		// replacement straight into an ordinary wake: the follow-up must wait out
		// that wake before installing the keyed contract, not reject its yield.
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValueOnce(stale).mockResolvedValue(revived);
		try {
			const result = await runSubagentFollowUpTurn({
				...baseOptions,
				id: "subagent-revive-wake",
				message: "batch work",
				storeMaskCwd: "/tmp",
			});
			expect(calls).toEqual(["setYield:stale", "waitForIdle:revived", "setYield:revived"]);
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain('"revived": true');
		} finally {
			AgentRegistry.global().unregister("subagent-revive-wake");
		}
	});
	it("sends reminder prompt when subagent stops without yield", async () => {
		const prompts: string[] = [];
		const promptOptions: Array<PromptOptions | undefined> = [];
		const session = createMockSession(({ text, options, promptIndex, emit, state }) => {
			prompts.push(text);
			promptOptions.push(options);
			if (promptIndex === 1) {
				const assistant = createAssistantStopMessage("did some work");
				state.messages.push(assistant);
				emit({ type: "message_end", message: assistant });
				return;
			}
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-1",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { done: true } },
				},
				isError: false,
			});
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess(baseOptions);
		expect(prompts.length).toBe(2);
		expect(promptOptions).toHaveLength(2);
		expect(promptOptions[0]?.attribution).toBe("agent");
		expect(promptOptions[1]?.attribution).toBe("agent");
		expect(result.output).toContain('"done": true');
		expect(result.output.includes("SYSTEM WARNING")).toBe(false);
	});
	it("H1 preserves a structured report when reminder replies only refer to it", async () => {
		const report = "## Review\n\nThe attestation gate has no blocking findings.";
		const reminderReply = "See the summary above.";
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			const assistant = createAssistantStopMessage(promptIndex === 1 ? report : reminderReply);
			state.messages.push(assistant);
			emit({ type: "message_end", message: assistant });
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-h1" });
		const expected = `${SUBAGENT_WARNING_MISSING_YIELD}\n\n${report}${reminderReply.repeat(3)}`;
		const summary = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });

		expect(prompts).toHaveLength(4);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(expected);
		expect(result.stderr).toBe(SUBAGENT_WARNING_MISSING_YIELD);
		expect(summary).toContain('status="completed"');
		expect(summary).toContain(`<output>\n${expected}\n</output>`);
	});

	it("H2 warns when a structured child only says it is writing the report", async () => {
		const status = "Everything verified; writing the report now.";
		const reminderReply = "See the summary above.";
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			const assistant = createAssistantStopMessage(promptIndex === 1 ? status : reminderReply);
			state.messages.push(assistant);
			emit({ type: "message_end", message: assistant });
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-h2" });
		const expected = `${SUBAGENT_WARNING_MISSING_YIELD}\n\n${status}${reminderReply.repeat(3)}`;

		expect(prompts).toHaveLength(4);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(expected);
		expect(result.stderr).toBe(SUBAGENT_WARNING_MISSING_YIELD);
	});
	it.each([
		["line cap", "finding\n".repeat(5001)],
		["byte cap", "x".repeat(500_001)],
	])("keeps the missing-yield warning in a %s result", async (_kind, report) => {
		const session = createMockSession(({ promptIndex, emit, state }) => {
			const assistant = createAssistantStopMessage(promptIndex === 1 ? report : "See the summary above.");
			state.messages.push(assistant);
			emit({ type: "message_end", message: assistant });
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: `subagent-${_kind}` });
		const summary = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });

		expect(result.exitCode).toBe(0);
		expect(result.truncated).toBe(true);
		expect(result.output.startsWith(SUBAGENT_WARNING_MISSING_YIELD)).toBe(true);
		expect(summary).toContain(SUBAGENT_WARNING_MISSING_YIELD);
	});

	it("returns the final message verbatim, with no yield tool or reminders, when unstructured", async () => {
		const report = "## Summary\nAuth lives in `src/auth.ts:10-40`.";
		const prompts: string[] = [];
		const session = createMockSession(({ text, emit, state }) => {
			prompts.push(text);
			const working: AssistantMessage = {
				...createAssistantStopMessage(""),
				content: [
					{ type: "text", text: "Looking at auth first." },
					{ type: "toolCall", id: "tool-read", name: "read", arguments: { path: "src/auth.ts" } },
				],
				stopReason: "toolUse",
			};
			const final = createAssistantStopMessage(report);
			state.messages.push(working, final);
			emit({ type: "message_end", message: working });
			emit({ type: "message_end", message: final });
			emit({ type: "agent_end", messages: [working, final] });
		});
		const createAgentSessionSpy = mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: "subagent-prose",
			agent: { ...baseAgent, tools: ["read", "yield"] },
			structured: false,
		});

		const sessionOptions = createAgentSessionSpy.mock.calls[0]?.[0];
		expect(sessionOptions?.requireYieldTool).toBe(false);
		expect(sessionOptions?.toolNames).toEqual(["read"]);
		const systemPromptBuilder = sessionOptions?.systemPrompt;
		if (typeof systemPromptBuilder !== "function") throw new Error("Expected system prompt builder");
		expect(systemPromptBuilder(["system"])?.at(-1)).toContain("your final message is your result");
		expect(prompts).toHaveLength(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
	});

	it("returns only the text after Cursor's last server-resolved tool call", async () => {
		const report = "## Result\nThe auth lookup is complete.";
		const session = createMockSession(({ emit, state }) => {
			const edit = {
				type: "toolCall" as const,
				id: "tool-edit",
				name: "edit",
				arguments: { path: "src/auth.ts" },
				[kCursorExecResolved]: true as const,
			};
			const read = {
				type: "toolCall" as const,
				id: "tool-read",
				name: "read",
				arguments: { path: "src/auth.ts" },
				[kCursorExecResolved]: true as const,
			};
			const final: AssistantMessage = {
				...createAssistantStopMessage(""),
				api: "cursor-agent",
				provider: "cursor",
				content: [{ type: "text", text: "Checking auth." }, edit, read, { type: "text", text: report }],
			};
			state.messages.push(final);
			emit({ type: "message_end", message: final });
			emit({ type: "agent_end", messages: [final] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-cursor-final", structured: false });

		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
	});

	it("reminds, then rejects prose after a locally runnable tool call in a stop turn", async () => {
		const sent: Array<{ text: string; options?: PromptOptions }> = [];
		const session = createMockSession(({ text, options, emit, state }) => {
			sent.push({ text, options });
			const unfinished = createAssistantStopMessage("");
			unfinished.content = [
				{ type: "toolCall", id: "tool-read", name: "read", arguments: { path: "src/auth.ts" } },
				{ type: "text", text: "The auth lookup is complete." },
			];
			state.messages.push(unfinished);
			emit({ type: "message_end", message: unfinished });
			emit({ type: "agent_end", messages: [unfinished] });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-local-tool-prose", structured: false });

		// Asked twice for the final message it owes before the empty end is reported. Each reminder
		// keeps the run's tools: it pins no tool choice.
		expect(sent.slice(1).map(finalMessageReminderShape)).toEqual([FINAL_MESSAGE_REMINDER, FINAL_MESSAGE_REMINDER]);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
	});

	it("reminds, then fails an unstructured run that ends without a final message", async () => {
		const sent: Array<{ text: string; options?: PromptOptions }> = [];
		const session = createMockSession(({ text, options, emit, state }) => {
			sent.push({ text, options });
			const empty = createAssistantStopMessage("");
			state.messages.push(empty);
			emit({ type: "message_end", message: empty });
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-prose-empty", structured: false });

		// Asked twice for the final message it owes before the empty end is reported.
		expect(sent.slice(1).map(finalMessageReminderShape)).toEqual([FINAL_MESSAGE_REMINDER, FINAL_MESSAGE_REMINDER]);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
	});

	it("keeps null yield warning when subagent submits success without data", async () => {
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const assistant = createAssistantStopMessage("partial output");
				state.messages.push(assistant);
				emit({ type: "message_end", message: assistant });
				return;
			}
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-2",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success" },
				},
				isError: false,
			});
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-2" });
		expect(result.output).toContain("SYSTEM WARNING: Subagent called yield with null data.");
	});

	it("finalizes from the reporting turn when the data-less yield lands in its own turn", async () => {
		// The idle reminder instructs a complete subagent to finalize with
		// `type: string` "from last assistant turn". Models comply across two
		// turns: prose report first, then a text-less turn carrying only the bare
		// `yield`. Sampling the salvage text once at end-of-run saw that empty
		// finalize turn, so `useLastTurn` resolved to nothing and the parent got
		// "null data" stapled onto accumulated narration instead of the report
		// (muse-spark-1.3 on the `lumbridge-fixups` subagent).
		const report = "All four tasks done on content/lumbridge-pass; PR #139 updated in place.";
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const assistant = createAssistantStopMessage(report);
				state.messages.push(assistant);
				emit({ type: "message_end", message: assistant });
				return;
			}
			const finalize: AssistantMessage = {
				...createAssistantStopMessage(""),
				content: [{ type: "toolCall", id: "tool-finalize", name: "yield", arguments: { type: "result" } }],
				stopReason: "toolUse",
			};
			state.messages.push(finalize);
			emit({ type: "message_end", message: finalize });
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-finalize",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", type: "result", useLastTurn: true },
				},
				isError: false,
			});
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-last-turn-finalize" });
		expect(result.output).toBe(report);
		expect(result.output).not.toContain("SYSTEM WARNING");
	});
	it.each(["yielded", "unstructured"])(
		"does not infer missing-yield provenance from a warning-looking %s report",
		async kind => {
			const report = `${SUBAGENT_WARNING_MISSING_YIELD}\n\n${"x".repeat(500_001)}`;
			const session = createMockSession(({ promptIndex, emit, state }) => {
				if (kind === "unstructured" || promptIndex === 1) {
					const assistant = createAssistantStopMessage(report);
					state.messages.push(assistant);
					emit({ type: "message_end", message: assistant });
					return;
				}
				const finalize: AssistantMessage = {
					...createAssistantStopMessage(""),
					content: [{ type: "toolCall", id: "tool-finalize", name: "yield", arguments: { type: "result" } }],
					stopReason: "toolUse",
				};
				state.messages.push(finalize);
				emit({ type: "message_end", message: finalize });
				emit({
					type: "tool_execution_end",
					toolCallId: "tool-finalize",
					toolName: "yield",
					result: {
						content: [{ type: "text", text: "Result submitted." }],
						details: { status: "success", type: "result", useLastTurn: true },
					},
					isError: false,
				});
			});

			mockCreateAgentSession(session);

			const result = await runSubprocess({
				...baseOptions,
				id: `warning-looking-${kind}`,
				...(kind === "unstructured" ? { structured: false } : {}),
			});

			expect(result.exitCode).toBe(0);
			expect(result.stderr).toBe("");
			expect(result.truncated).toBe(true);
			expect(result.missingYield).toBeUndefined();
			expect(result.output.startsWith(SUBAGENT_WARNING_MISSING_YIELD)).toBe(false);
		},
	);

	it("never harvests mid-work narration as the final result", async () => {
		// Counterpart to the test above: the report turn is the one that started
		// no further work. A turn that narrated and then called a tool is mid-run
		// chatter, so a later data-less finalize must NOT harvest it — handing the
		// parent a stale fragment as the subagent's answer is worse than saying
		// the report is missing.
		const narration = "Checking the failing test first.";
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const working: AssistantMessage = {
					...createAssistantStopMessage(""),
					content: [
						{ type: "text", text: narration },
						{ type: "toolCall", id: "tool-bash", name: "bash", arguments: { command: "bun test" } },
					],
					stopReason: "toolUse",
				};
				state.messages.push(working);
				emit({ type: "message_end", message: working });
				return;
			}
			const finalize: AssistantMessage = {
				...createAssistantStopMessage(""),
				content: [{ type: "toolCall", id: "tool-bare", name: "yield", arguments: { type: "result" } }],
				stopReason: "toolUse",
			};
			state.messages.push(finalize);
			emit({ type: "message_end", message: finalize });
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-bare",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", type: "result", useLastTurn: true },
				},
				isError: false,
			});
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-no-stale-harvest" });
		expect(result.output).toContain("SYSTEM WARNING: Subagent called yield with null data.");
		expect(result.output).not.toBe(narration);
	});

	it("invalidates an earlier report turn once the subagent resumes work", async () => {
		// The reminder's option 1 is "resume work", so a prose-only idle turn is
		// routinely followed by more tool calls. Skipping the capture on those
		// turns is not enough — the earlier prose must be invalidated, or a
		// text-less finalize many turns later harvests a report written before
		// all that work and passes it off as the completed result (PR #11746
		// review).
		const staleReport = "Everything is done; nothing left to change.";
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const reporting = createAssistantStopMessage(staleReport);
				state.messages.push(reporting);
				emit({ type: "message_end", message: reporting });
				return;
			}
			if (promptIndex === 2) {
				const resumed: AssistantMessage = {
					...createAssistantStopMessage(""),
					content: [
						{ type: "text", text: "Actually one more fix." },
						{ type: "toolCall", id: "tool-resume", name: "bash", arguments: { command: "bun test" } },
					],
					stopReason: "toolUse",
				};
				state.messages.push(resumed);
				emit({ type: "message_end", message: resumed });
				return;
			}
			const finalize: AssistantMessage = {
				...createAssistantStopMessage(""),
				content: [{ type: "toolCall", id: "tool-late", name: "yield", arguments: { type: "result" } }],
				stopReason: "toolUse",
			};
			state.messages.push(finalize);
			emit({ type: "message_end", message: finalize });
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-late",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", type: "result", useLastTurn: true },
				},
				isError: false,
			});
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-resumed-work" });
		expect(result.output).toContain("SYSTEM WARNING: Subagent called yield with null data.");
		expect(result.output).not.toBe(staleReport);
	});

	it("retries when yield tool returns an error before succeeding", async () => {
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			if (promptIndex === 1) {
				const assistant = createAssistantStopMessage("attempted yield");
				state.messages.push(assistant);
				emit({ type: "message_end", message: assistant });
				emit({
					type: "tool_execution_end",
					toolCallId: "tool-error",
					toolName: "yield",
					result: {
						content: [{ type: "text", text: "Output does not match schema" }],
						details: { status: "error", error: "Output does not match schema" },
					},
					isError: true,
				});
				return;
			}
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-success",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-err-then-success" });
		expect(prompts).toHaveLength(2);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"ok": true');
	});

	it("fails instead of waiting forever when yield submit errors repeat", async () => {
		const promptReleased = Promise.withResolvers<void>();
		let yieldAttempts = 0;
		let abortCalls = 0;
		const session = createMockSession(async ({ emit, state }) => {
			for (let attempt = 1; attempt <= 6; attempt++) {
				const assistant = createAssistantStopMessage(`malformed yield attempt ${attempt}`);
				state.messages.push(assistant);
				emit({ type: "message_end", message: assistant });
				emit({
					type: "tool_execution_end",
					toolCallId: `tool-malformed-${attempt}`,
					toolName: "yield",
					result: {
						content: [{ type: "text", text: "result must be an object containing either data or error" }],
						details: { status: "error", error: "result must be an object containing either data or error" },
					},
					isError: true,
				});
				yieldAttempts = attempt;
			}
			await promptReleased.promise;
		});
		const abortableSession = session as unknown as { abort: () => Promise<void> };
		abortableSession.abort = async () => {
			abortCalls += 1;
			promptReleased.resolve();
		};

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-repeated-malformed-yield" });
		expect(result.exitCode).toBe(1);
		expect(result.aborted).toBe(false);
		expect(result.stderr).toContain("Subagent submitted invalid yield results 6 times");
		expect(result.stderr).toContain("stopping to avoid an infinite submit loop");
		expect(result.stderr).toContain("result must be an object containing either data or error");
		expect(result.error).toBe(result.stderr);
		expect(yieldAttempts).toBe(6);
		expect(abortCalls).toBe(1);
	});

	it("ignores malformed yield siblings after a valid yield", async () => {
		const promptReleased = Promise.withResolvers<void>();
		let abortCalls = 0;
		const session = createMockSession(async ({ emit }) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-valid",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
			for (let attempt = 1; attempt <= 6; attempt++) {
				emit({
					type: "tool_execution_end",
					toolCallId: `tool-malformed-sibling-${attempt}`,
					toolName: "yield",
					result: {
						content: [{ type: "text", text: "result must be an object containing either data or error" }],
						details: { status: "error", error: "result must be an object containing either data or error" },
					},
					isError: true,
				});
			}
			await promptReleased.promise;
		});
		const abortableSession = session as unknown as { abort: () => Promise<void> };
		abortableSession.abort = async () => {
			abortCalls += 1;
			promptReleased.resolve();
		};

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-valid-yield-with-bad-siblings" });
		expect(result.exitCode).toBe(0);
		expect(result.aborted).toBe(false);
		expect(result.output).toContain('"ok": true');
		expect(result.stderr).toBe("");
		expect(result.error).toBeUndefined();
		expect(abortCalls).toBe(1);
	});

	it("fails when malformed yields repeat after an incremental yield section", async () => {
		const promptReleased = Promise.withResolvers<void>();
		let abortCalls = 0;
		const session = createMockSession(async ({ emit, state }) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-incremental",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Section recorded." }],
					details: { status: "success", data: { note: "partial" }, type: ["section"] },
				},
				isError: false,
			});
			for (let attempt = 1; attempt <= 6; attempt++) {
				const assistant = createAssistantStopMessage(`malformed terminal yield attempt ${attempt}`);
				state.messages.push(assistant);
				emit({ type: "message_end", message: assistant });
				emit({
					type: "tool_execution_end",
					toolCallId: `tool-malformed-after-incremental-${attempt}`,
					toolName: "yield",
					result: {
						content: [{ type: "text", text: "result must be an object containing either data or error" }],
						details: { status: "error", error: "result must be an object containing either data or error" },
					},
					isError: true,
				});
			}
			await promptReleased.promise;
		});
		const abortableSession = session as unknown as { abort: () => Promise<void> };
		abortableSession.abort = async () => {
			abortCalls += 1;
			promptReleased.resolve();
		};

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-incremental-then-malformed-yield" });
		expect(result.exitCode).toBe(1);
		expect(result.aborted).toBe(false);
		expect(result.stderr).toContain("Subagent submitted invalid yield results 6 times");
		expect(abortCalls).toBe(1);
	});
	it("waits for yield-triggered abort cleanup before resolving the subagent", async () => {
		const promptCleanup = Promise.withResolvers<void>();
		const abortCleanup = Promise.withResolvers<void>();
		const validYieldEmitted = Promise.withResolvers<void>();
		let abortCalls = 0;
		const session = createMockSession(async ({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const assistant = createAssistantStopMessage("malformed yield attempt");
				state.messages.push(assistant);
				emit({ type: "message_end", message: assistant });
				emit({
					type: "tool_execution_end",
					toolCallId: "tool-malformed",
					toolName: "yield",
					result: {
						content: [{ type: "text", text: "result must be an object containing either data or error" }],
						details: { status: "error", error: "result must be an object containing either data or error" },
					},
					isError: true,
				});
				return;
			}

			emit({
				type: "tool_execution_end",
				toolCallId: "tool-success-after-malformed",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
			validYieldEmitted.resolve();
			await promptCleanup.promise;
		});
		(session as unknown as { abort: () => Promise<void> }).abort = async () => {
			abortCalls += 1;
			promptCleanup.resolve();
			await abortCleanup.promise;
		};

		mockCreateAgentSession(session);

		let settled = false;
		const resultPromise = runSubprocess({ ...baseOptions, id: "subagent-yield-abort-cleanup" }).finally(() => {
			settled = true;
		});

		await validYieldEmitted.promise;
		await Bun.sleep(20);
		expect(abortCalls).toBe(1);
		expect(settled).toBe(false);

		abortCleanup.resolve();
		const result = await resultPromise;
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"ok": true');
	});

	it("keeps a real run failure from being masked by a successful yield", () => {
		const result = finalizeSubprocessOutput({
			rawOutput: "partial output",
			exitCode: 1,
			stderr: "Provider returned error finish_reason",
			doneAborted: false,
			signalAborted: false,
			yieldItems: [{ status: "success", data: { ok: true } }],
			outputSchema: undefined,
		});

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe("Provider returned error finish_reason");
		expect(result.rawOutput).toContain('"ok": true');
	});

	it("lets a valid yield clear internal termination without stderr", () => {
		const result = finalizeSubprocessOutput({
			rawOutput: "",
			exitCode: 1,
			stderr: "",
			doneAborted: true,
			signalAborted: false,
			yieldItems: [{ status: "success", data: { ok: true } }],
			outputSchema: undefined,
		});

		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.rawOutput).toContain('"ok": true');
	});
	it("uses provided thinking level when model override has no explicit suffix", async () => {
		vi.clearAllMocks();
		const session = createMockSession(({ emit }) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-thinking-fallback",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
		});

		const createAgentSessionSpy = mockCreateAgentSession(session);

		// Dispatch checks the requested model's key before it hands the model to
		// the session, as every ModelRegistry can; this one's key works.
		const modelRegistry = {
			refresh: async () => {},
			getAvailable: () => [{ provider: "openai", id: "gpt-4o", name: "GPT-4o" }],
			getApiKey: async () => "test-key",
		} as unknown as import("@oh-my-pi/pi-coding-agent/config/model-registry").ModelRegistry;

		await runSubprocess({
			...baseOptions,
			id: "subagent-thinking-fallback",
			modelOverride: "openai/gpt-4o",
			thinkingLevel: Effort.High,
			modelRegistry,
		});

		expect(createAgentSessionSpy).toHaveBeenCalledTimes(1);
		expect(createAgentSessionSpy.mock.calls[0]?.[0]?.thinkingLevel).toBe(Effort.High);
	});
	it("fails after 3 reminders when yield is never called for a structured task", async () => {
		const prompts: string[] = [];
		const session = createMockSession(({ text, promptIndex, emit, state }) => {
			prompts.push(text);
			const assistant = createAssistantStopMessage(promptIndex === 1 ? "did work" : "still no yield");
			state.messages.push(assistant);
			emit({ type: "message_end", message: assistant });
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: "subagent-3",
			outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		});
		expect(prompts).toHaveLength(4);
		expect(result.exitCode).toBe(1);
		expect(result.aborted).toBe(false);
		expect(result.stderr).toBe(SUBAGENT_WARNING_MISSING_YIELD);
		expect(result.abortReason).toBeUndefined();
	});

	it("surfaces abort reason when yield reports aborted status", async () => {
		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				const assistant = createAssistantStopMessage("cannot proceed");
				state.messages.push(assistant);
				emit({ type: "message_end", message: assistant });
			}
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-abort",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Task aborted: blocked by permissions" }],
					details: { status: "aborted", error: "blocked by permissions" },
				},
				isError: false,
			});
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-aborted-yield" });
		expect(result.aborted).toBe(true);
		expect(result.abortReason).toBe("blocked by permissions");
	});

	it("marks pre-aborted subprocess with a concrete reason", async () => {
		const abortController = new AbortController();
		abortController.abort("caller cancelled task");

		const result = await runSubprocess({
			...baseOptions,
			id: "subagent-cancelled-before-start",
			signal: abortController.signal,
		});

		expect(result.aborted).toBe(true);
		expect(result.abortReason).toBe("Cancelled before start");
		expect(result.stderr).toBe("Cancelled before start");
	});

	it("attributes a failed assistant turn with its resolved provider and model", async () => {
		const session = createMockSession(({ emit, state }) => {
			const failed: AssistantMessage = {
				...createAssistantStopMessage(""),
				stopReason: "error",
				errorMessage: "Connect error invalid_argument: Error",
			};
			state.messages.push(failed);
			emit({ type: "message_end", message: failed });
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-provider-error" });

		expect(result.exitCode).toBe(1);
		expect(result.error).toBe("[openai/mock] Connect error invalid_argument: Error");
		expect(result.stderr).toBe("[openai/mock] Connect error invalid_argument: Error");
	});

	it("reports a failed turn's shown text, with its endpoint and request-dump path", async () => {
		const session = createMockSession(({ emit, state }) => {
			const failed: AssistantMessage = {
				...createAssistantStopMessage(""),
				stopReason: "error",
				errorMessage: "HTTP 400\nbad parameter",
				errorDisplayMessage:
					"HTTP 400 from http://localhost:11434/api/chat\nbad parameter\nraw-http-request=/tmp/omp/1.json",
			};
			state.messages.push(failed);
			emit({ type: "message_end", message: failed });
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-provider-error-display" });

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("http://localhost:11434/api/chat");
		expect(result.error).toContain("raw-http-request=/tmp/omp/1.json");
	});

	it("surfaces the assistant abort message instead of 'Cancelled by caller' on an internal turn abort", async () => {
		// No caller signal and no runtime limit: the subagent's own turn ended with
		// stopReason "aborted" (e.g. a merged request-signal abort). abortReason is
		// undefined, so the executor must report the assistant's real errorMessage,
		// not the generic caller-cancellation fallback. This is also what the eval
		// agent() bridge re-raises, so a blank/misleading reason here surfaces as an
		// opaque "bridge call '__agent__' failed".
		const session = createMockSession(({ emit, state }) => {
			const aborted: AssistantMessage = {
				...createAssistantStopMessage(""),
				stopReason: "aborted",
				errorMessage: "Request was aborted",
			};
			state.messages.push(aborted);
			emit({ type: "message_end", message: aborted });
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({ ...baseOptions, id: "subagent-internal-abort" });

		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		expect(result.abortReason).toBe("Request was aborted");
		expect(result.abortReason).not.toBe("Cancelled by caller");
		expect(result.error).toBeUndefined();
		expect(result.stderr).toBe("");
	});
	it("uses modelRegistry.authStorage when only options.modelRegistry is provided", async () => {
		const session = createMockSession(({ emit }) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-registry-only",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
		});
		const createAgentSessionSpy = mockCreateAgentSession(session);
		const fakeAuthStorage = { sentinel: "registry-storage" } as unknown as AuthStorage;
		const modelRegistry = {
			authStorage: fakeAuthStorage,
			refresh: async () => {},
		} as unknown as import("@oh-my-pi/pi-coding-agent/config/model-registry").ModelRegistry;

		await runSubprocess({ ...baseOptions, id: "subagent-registry-only", modelRegistry });

		expect(createAgentSessionSpy).toHaveBeenCalledTimes(1);
		expect(createAgentSessionSpy.mock.calls[0]?.[0]?.authStorage).toBe(fakeAuthStorage);
	});

	it("rejects when options.authStorage and options.modelRegistry.authStorage are different instances", async () => {
		// Mismatch fails via runSubprocess's standard catch path (exitCode=1 + stderr), not a thrown promise.
		const createAgentSessionSpy = vi.spyOn(sdkModule, "createAgentSession");
		const registryStorage = { sentinel: "registry" } as unknown as AuthStorage;
		const otherStorage = { sentinel: "other" } as unknown as AuthStorage;
		const modelRegistry = {
			authStorage: registryStorage,
			refresh: async () => {},
		} as unknown as import("@oh-my-pi/pi-coding-agent/config/model-registry").ModelRegistry;

		const result = await runSubprocess({
			...baseOptions,
			id: "subagent-mismatch",
			authStorage: otherStorage,
			modelRegistry,
		});

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toMatch(/options\.authStorage.*modelRegistry\.authStorage/);
		expect(createAgentSessionSpy).not.toHaveBeenCalled();
	});

	it("logs reminder-loop aborts at debug, not error (issue #1623)", async () => {
		// Repro: user ^C or compaction aborts pending operations while the
		// yield-reminder loop is awaiting session.prompt. awaitAbortable rejects
		// with ToolAbortError, which previously surfaced as logger.error and
		// polluted operator dashboards.
		const abortController = new AbortController();
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

		const session = createMockSession(({ promptIndex, emit, state }) => {
			if (promptIndex === 1) {
				// Initial prompt: stop without yielding so the reminder loop kicks in.
				const assistant = createAssistantStopMessage("no yield yet");
				state.messages.push(assistant);
				emit({ type: "message_end", message: assistant });
				return;
			}
			// Reminder prompt: abort the run while it is in flight. The follow-up
			// awaitAbortable(session.waitForIdle()) then throws ToolAbortError into
			// the catch we are guarding.
			abortController.abort();
		});

		mockCreateAgentSession(session);

		const result = await runSubprocess({
			...baseOptions,
			id: "subagent-abort-during-reminder",
			signal: abortController.signal,
		});

		expect(result.aborted).toBe(true);
		expect(errorSpy).not.toHaveBeenCalledWith("Subagent prompt failed", expect.anything());
		expect(debugSpy).toHaveBeenCalledWith("Subagent prompt aborted");
	});
});

describe("runSubprocess telemetry propagation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const baseAgent: AgentDefinition = {
		name: "reviewer",
		description: "code review specialist",
		systemPrompt: "you are a reviewer",
		source: "bundled",
	};

	const baseOptions = {
		cwd: "/tmp",
		agent: baseAgent,
		task: "do work",
		index: 0,
		id: "subagent-telemetry",
		settings: Settings.isolated(),
		modelRegistry: {
			refresh: async () => {},
		} as unknown as import("@oh-my-pi/pi-coding-agent/config/model-registry").ModelRegistry,
		enableLsp: false,
	};

	function buildSession() {
		return createMockSession(({ emit }) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-telemetry",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
		});
	}

	it("derives subagent telemetry from parent: keeps tracer/hooks, swaps agent identity, clears conversationId", async () => {
		const createAgentSessionSpy = mockCreateAgentSession(buildSession());
		const onSpanStart = () => {};
		const onSpanEnd = () => {};
		const costEstimator = () => undefined;
		const tracer = { startSpan: () => undefined } as unknown as Tracer;
		const parentTelemetry: AgentTelemetryConfig = {
			tracer,
			captureMessageContent: true,
			attributes: { "deployment.id": "prod" },
			agent: { id: "0-Main", name: "main", description: "primary agent" },
			conversationId: "parent-conversation",
			onSpanStart,
			onSpanEnd,
			costEstimator,
		};

		await runSubprocess({ ...baseOptions, id: "subagent-telemetry-derive", parentTelemetry });

		expect(createAgentSessionSpy).toHaveBeenCalledTimes(1);
		const forwarded = createAgentSessionSpy.mock.calls[0]?.[0]?.telemetry;
		expect(forwarded).toBeDefined();
		if (!forwarded) throw new Error("expected telemetry on createAgentSession call");
		expect(forwarded.tracer).toBe(tracer);
		expect(forwarded.captureMessageContent).toBe(true);
		expect(forwarded.attributes).toEqual({ "deployment.id": "prod" });
		expect(forwarded.onSpanStart).toBe(onSpanStart);
		expect(forwarded.onSpanEnd).toBe(onSpanEnd);
		expect(forwarded.costEstimator).toBe(costEstimator);
		expect(forwarded.agent).toEqual({
			id: "subagent-telemetry-derive",
			name: baseAgent.name,
			description: baseAgent.description,
		});
		// Child loop falls back to its own session id for gen_ai.conversation.id.
		expect(forwarded.conversationId).toBeUndefined();
	});

	it("forwards no telemetry when the parent has none", async () => {
		const createAgentSessionSpy = mockCreateAgentSession(buildSession());

		await runSubprocess({ ...baseOptions, id: "subagent-telemetry-none" });

		expect(createAgentSessionSpy).toHaveBeenCalledTimes(1);
		expect(createAgentSessionSpy.mock.calls[0]?.[0]?.telemetry).toBeUndefined();
	});
});

describe("runSubprocess without a yield tool, after a turn with no final message", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	type PromptCtx = Parameters<Parameters<typeof createMockSession>[0]>[0];

	const report = "## Result\nThe scanner reads the roster from the ConfigMaps.";
	const refusal = { spent: 1, cap: 1, message: "Cost cap reached" };
	let toolCallSeq = 0;

	/** A turn that ends on a tool call: its prose is narration, not a report. */
	function working(): AssistantMessage {
		return {
			...createAssistantStopMessage(""),
			content: [
				{ type: "text", text: "Reading the sessions directory." },
				{ type: "toolCall", id: `tool-${++toolCallSeq}`, name: "read", arguments: {} },
			],
			stopReason: "toolUse",
		};
	}

	/** Records `turns` as one loop of the run. */
	function loop({ emit, state }: PromptCtx, ...turns: AssistantMessage[]): void {
		for (const turn of turns) {
			state.messages.push(turn);
			emit({ type: "message_end", message: turn });
		}
		emit({ type: "agent_end", messages: turns });
	}

	/** The session's retry gave up on the last turn: the empty-stop retry cap dropped it. */
	function recoveryGivesUp({ emit }: PromptCtx): void {
		emit({
			type: "auto_retry_end",
			success: false,
			attempt: 3,
			finalError: "Assistant returned empty stop after retry cap",
		} as AgentSessionEvent);
	}

	/**
	 * Runs an unstructured subagent on a mock session whose prompts `onPrompt` answers. `prompts` lists
	 * what the run was sent, read from each prompt's options: "task", "reminder" for a final-message
	 * reminder (synthetic, with the run's tools), "wrap-up" for the tool-less budget wrap-up.
	 */
	async function runUnstructured(
		onPrompt: (ctx: PromptCtx) => void,
		extra: object = {},
		overrides: Partial<ExecutorOptions> = {},
	) {
		const prompts: string[] = [];
		const session = createMockSession(ctx => {
			const { options } = ctx;
			prompts.push(!options?.synthetic ? "task" : options.toolChoice === "none" ? "wrap-up" : "reminder");
			onPrompt(ctx);
		}, extra);
		mockCreateAgentSession(session);
		const result = await runSubprocess({
			cwd: "/tmp",
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "do work",
			index: 0,
			id: "subagent-empty-final",
			settings: Settings.isolated(),
			modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
			enableLsp: false,
			structured: false,
			...overrides,
		});
		return {
			prompts,
			exitCode: result.exitCode,
			aborted: result.aborted,
			output: result.output,
			stderr: result.stderr,
		};
	}

	const budget = (requests: number) => ({ settings: Settings.isolated({ "task.softRequestBudget": requests }) });

	it("returns the answer a run gives once reminded after going idle on a tool call", async () => {
		const sent: Array<{ text: string; options?: PromptOptions }> = [];
		const observed = await runUnstructured(ctx => {
			sent.push({ text: ctx.text, options: ctx.options });
			loop(ctx, ctx.promptIndex === 1 ? working() : createAssistantStopMessage(report));
		});
		expect(observed).toEqual({
			prompts: ["task", "reminder"],
			exitCode: 0,
			aborted: false,
			output: report,
			stderr: "",
		});
		// The reminder is the agent's own synthetic turn.
		expect(sent[1]?.options?.attribution).toBe("agent");
	});

	it("asks a run that stays silent twice, numbering each reminder, then reports the empty end", async () => {
		const texts: string[] = [];
		const observed = await runUnstructured(ctx => {
			texts.push(ctx.text);
			loop(ctx, working());
		});
		expect(observed).toMatchObject({
			prompts: ["task", "reminder", "reminder"],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
		expect(texts.slice(1).map(text => /Reminder (\d) of (\d)\./.exec(text)?.slice(1))).toEqual([
			["1", "2"],
			["2", "2"],
		]);
	});

	it("asks a run whose session holds no assistant turn at all", async () => {
		// No assistant message to read a stop reason from: no reason of its own, so it is asked.
		const observed = await runUnstructured(({ emit }) => emit({ type: "agent_end", messages: [] }));
		expect(observed).toMatchObject({
			prompts: ["task", "reminder", "reminder"],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	});

	it("asks a run whose session holds the tool result, and reports the empty end if it stays silent", async () => {
		const observed = await runUnstructured(ctx => {
			if (ctx.promptIndex > 1) return;
			// The 429 shape: the tool ran and its result is in the session; the turn after it was removed.
			const work = working();
			const call = work.content[1] as { id: string; name: string };
			ctx.state.messages.push(work);
			ctx.emit({ type: "message_end", message: work });
			const toolResult = {
				role: "toolResult" as const,
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text" as const, text: "file contents" }],
				isError: false,
				timestamp: Date.now(),
			};
			ctx.emit({ type: "message_end", message: toolResult });
			ctx.emit({ type: "agent_end", messages: [work, toolResult] });
		});
		expect(observed).toMatchObject({
			prompts: ["task", "reminder", "reminder"],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	});

	it("waits for owner work still pending instead of asking, and returns the answer its result brings", async () => {
		let pending = true;
		let first: PromptCtx | undefined;
		// A background job holds the run open; its delivered result wakes a loop that answers.
		const observed = await runUnstructured(
			ctx => {
				first = ctx;
				loop(ctx, working());
			},
			{
				hasPendingAsyncWork: () => pending,
				settleAsyncWork: async () => {
					if (!pending || !first) return;
					loop(first, createAssistantStopMessage(report));
					pending = false;
				},
			},
		);
		expect(observed).toEqual({ prompts: ["task"], exitCode: 0, aborted: false, output: report, stderr: "" });
	});

	it("asks two times over the whole run, not again after owner work settles", async () => {
		let prompted = 0;
		let settles = 0;
		// One owner job is still pending when the reminders run out; settling it sends the drive around
		// the barrier, and so into the reminders, once more.
		const observed = await runUnstructured(
			ctx => {
				prompted = ctx.promptIndex;
				loop(ctx, working());
			},
			{
				hasPendingAsyncWork: () => prompted >= 3 && settles === 0,
				settleAsyncWork: async () => {
					settles += 1;
				},
			},
		);
		expect({ settles, ...observed }).toMatchObject({
			settles: 1,
			prompts: ["task", "reminder", "reminder"],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	});

	it.each([
		["a provider error", "error"],
		["a stop", "aborted"],
	] as const)("does not ask a run whose last turn ended in %s", async (_name, stopReason) => {
		const observed = await runUnstructured(ctx =>
			loop(ctx, working(), {
				...createAssistantStopMessage(""),
				stopReason,
				errorMessage: stopReason === "error" ? "429 Too Many Requests: rate limit reached" : "Request was aborted",
			}),
		);
		expect({ prompts: observed.prompts, exitCode: observed.exitCode }).toEqual({ prompts: ["task"], exitCode: 1 });
		expect(observed.stderr).not.toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
	});

	it("stops asking once the caller stops the run during a reminder", async () => {
		const controller = new AbortController();
		const observed = await runUnstructured(
			ctx => {
				loop(ctx, working());
				// The caller stops the run while the first reminder's turn is open; that turn still ended
				// on a tool call, so only the stop says not to ask again.
				if (ctx.promptIndex === 2) controller.abort("Operator stopped the run");
			},
			{},
			{ signal: controller.signal },
		);
		expect({ prompts: observed.prompts, exitCode: observed.exitCode }).toEqual({
			prompts: ["task", "reminder"],
			exitCode: 1,
		});
	});

	it("sends no reminder after the session's retry gave up on the last turn", async () => {
		// Another prompt would start the empty-stop retry cycle again.
		const observed = await runUnstructured(ctx => {
			loop(ctx, working());
			recoveryGivesUp(ctx);
		});
		expect({ prompts: observed.prompts, exitCode: observed.exitCode }).toEqual({ prompts: ["task"], exitCode: 1 });
	});

	it("asks a run again once a later run of its own went idle after the retry gave up on an earlier one", async () => {
		let pending = true;
		let first: PromptCtx | undefined;
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex > 1) return loop(ctx, createAssistantStopMessage(report));
				first = ctx;
				loop(ctx, working());
				recoveryGivesUp(ctx);
			},
			{
				hasPendingAsyncWork: () => pending,
				settleAsyncWork: async () => {
					if (!pending || !first) return;
					pending = false;
					// A background job's result wakes the session: a new run, which goes idle on a tool call.
					first.emit({ type: "agent_start" } as AgentSessionEvent);
					loop(first, working());
				},
			},
		);
		expect(observed).toEqual({
			prompts: ["task", "reminder"],
			exitCode: 0,
			aborted: false,
			output: report,
			stderr: "",
		});
	});

	it("sends no reminder after the shared cost cap refused the next request", async () => {
		let refused = false;
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex > 1) throw new PromptDroppedError(refusal);
				loop(ctx, working());
				refused = true;
			},
			{
				get costCapRefusal() {
					return refused ? refusal : undefined;
				},
			},
		);
		expect(observed).toMatchObject({ prompts: ["task"], exitCode: 1, stderr: refusal.message });
	});

	it("reports the cost cap when it refuses the budget wrap-up of a run that answered, as without the reminders", async () => {
		let refused = false;
		const observed = await runUnstructured(
			ctx => {
				// The answer is the run's third request, which trips budget 2; the cap refuses the wrap-up.
				if (ctx.promptIndex === 1) return loop(ctx, working(), working(), createAssistantStopMessage(report));
				refused = true;
				throw new PromptDroppedError(refusal);
			},
			{
				get costCapRefusal() {
					return refused ? refusal : undefined;
				},
			},
			budget(2),
		);
		expect(observed).toMatchObject({ prompts: ["task", "wrap-up"], exitCode: 1, stderr: refusal.message });
	});

	it("reports the cost cap, not an empty result, when the cap refused the next request after an empty reply", async () => {
		let refused = false;
		const observed = await runUnstructured(
			ctx => {
				loop(ctx, createAssistantStopMessage(""));
				refused = true;
			},
			{
				get costCapRefusal() {
					return refused ? refusal : undefined;
				},
			},
		);
		expect(observed).toMatchObject({ prompts: ["task"], exitCode: 1, stderr: refusal.message });
	});

	it("does not call a reminder the session drops on every attempt a yield reminder", async () => {
		const observed = await runUnstructured(ctx => {
			if (ctx.promptIndex > 1) throw new PromptDroppedError();
			loop(ctx, working());
		});
		// The first line names the prompt; the stack trace below it is not part of the check.
		expect({
			prompts: observed.prompts.length,
			exitCode: observed.exitCode,
			error: observed.stderr.split("\n")[0],
		}).toEqual({
			prompts: 5,
			exitCode: 1,
			error: "Error: reminder dropped before provider dispatch after 4 attempts",
		});
	});

	it("does not call a budget wrap-up the session drops on every attempt a yield reminder", async () => {
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) return loop(ctx, working());
				if (ctx.promptIndex === 2) return loop(ctx, working(), working());
				throw new PromptDroppedError();
			},
			{},
			budget(2),
		);
		expect({
			prompts: observed.prompts,
			exitCode: observed.exitCode,
			error: observed.stderr.split("\n")[0],
		}).toEqual({
			prompts: ["task", "reminder", "wrap-up", "wrap-up", "wrap-up", "wrap-up"],
			exitCode: 1,
			error: "Error: reminder dropped before provider dispatch after 4 attempts",
		});
	});

	it("keeps a budget stop's abort for a run whose last turn failed after some text", async () => {
		// The failed turn's text is not a final message: the run gave no result, so the budget stop that
		// came during it is why the run ended.
		const observed = await runUnstructured(
			ctx =>
				loop(ctx, working(), working(), {
					...createAssistantStopMessage("Half of the answer"),
					stopReason: "error",
					errorMessage: "terminated",
				}),
			{},
			budget(2),
		);
		expect({ prompts: observed.prompts, exitCode: observed.exitCode, aborted: observed.aborted }).toEqual({
			prompts: ["task"],
			exitCode: 1,
			aborted: true,
		});
	});

	it("gives a run whose reminder crosses the request budget the forced wrap-up, not another reminder", async () => {
		// Budget 2 stops the run at its third request, which the reminder's loop makes.
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) loop(ctx, working());
				else if (ctx.promptIndex === 2) loop(ctx, working(), working());
				else loop(ctx, createAssistantStopMessage(report));
			},
			{},
			budget(2),
		);
		expect(observed).toEqual({
			prompts: ["task", "reminder", "wrap-up"],
			exitCode: 0,
			aborted: false,
			output: report,
			stderr: "",
		});
	});

	it.each([1, 4])(
		"sends the wrap-up at once when a budget stop drops a reminder on dispatch attempt %i",
		async attempt => {
			const observed = await runUnstructured(
				ctx => {
					if (ctx.promptIndex === 1) return loop(ctx, working());
					if (ctx.promptIndex > attempt + 1) return loop(ctx, createAssistantStopMessage(report));
					// The attempt loses to a wake that runs two requests and trips the budget; the budget
					// stop's abort makes the session drop the reminder.
					if (ctx.promptIndex === attempt + 1) loop(ctx, working(), working());
					throw new PromptDroppedError();
				},
				{},
				budget(2),
			);
			expect(observed).toEqual({
				prompts: ["task", ...Array.from({ length: attempt }, () => "reminder"), "wrap-up"],
				exitCode: 0,
				aborted: false,
				output: report,
				stderr: "",
			});
		},
	);

	it.each(["a Stop", "exhausted recovery", "the cost cap"] as const)(
		"sends no budget wrap-up after %s ended the run during the reminder that tripped the budget",
		async end => {
			let stopped = false;
			let refused = false;
			const observed = await runUnstructured(
				ctx => {
					if (ctx.promptIndex === 1) return loop(ctx, working());
					if (ctx.promptIndex > 2) {
						if (refused) throw new PromptDroppedError(refusal);
						return loop(ctx, createAssistantStopMessage(report));
					}
					// The reminder's loop runs two requests, which trip the budget, and ends for another reason.
					loop(ctx, working(), working());
					if (end === "the cost cap") refused = true;
					if (end === "exhausted recovery") recoveryGivesUp(ctx);
					if (end === "a Stop") {
						// The Stop also drops the reminder's resend.
						stopped = true;
						throw new PromptDroppedError();
					}
				},
				{
					get explicitlyStopped() {
						return stopped;
					},
					get costCapRefusal() {
						return refused ? refusal : undefined;
					},
				},
				budget(2),
			);
			expect({ prompts: observed.prompts, exitCode: observed.exitCode }).toEqual({
				prompts: ["task", "reminder"],
				exitCode: 1,
			});
			// The refusal stays the run's result, as when the refused wrap-up was dispatched.
			if (end === "the cost cap") expect(observed.stderr).toBe(refusal.message);
		},
	);

	it("keeps the cost cap's refusal as the result when a Stop and the cap drop the same reminder during a budget stop", async () => {
		let stopped = false;
		let refused = false;
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) return loop(ctx, working());
				if (ctx.promptIndex > 2) return loop(ctx, createAssistantStopMessage(report));
				// A wake runs two requests and trips the budget; a Stop and the cap's refusal drop the reminder.
				loop(ctx, working(), working());
				stopped = true;
				refused = true;
				throw new PromptDroppedError(refusal);
			},
			{
				get explicitlyStopped() {
					return stopped;
				},
				get costCapRefusal() {
					return refused ? refusal : undefined;
				},
			},
			budget(2),
		);
		// The dispatcher reads the refusal before `abandon`: the refusal is the result, not the budget stop.
		expect(observed).toMatchObject({
			prompts: ["task", "reminder"],
			exitCode: 1,
			aborted: false,
			stderr: refusal.message,
		});
	});

	it("sends no budget wrap-up after a Stop that lands while the budget stop's abort settles", async () => {
		let stopped = false;
		let abortPending = false;
		const budgetAbort = Promise.withResolvers<void>();
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) loop(ctx, working());
				else if (ctx.promptIndex === 2) loop(ctx, working(), working());
				else loop(ctx, createAssistantStopMessage(report));
			},
			{
				// The first read after the budget stop's session abort started settles it with a Stop, so
				// only a read after the wait for that abort sees the Stop.
				get explicitlyStopped() {
					const seen = stopped;
					if (abortPending) {
						abortPending = false;
						stopped = true;
						budgetAbort.resolve();
					}
					return seen;
				},
				abort: () => {
					if (stopped) return Promise.resolve();
					abortPending = true;
					return budgetAbort.promise;
				},
			},
			budget(2),
		);
		expect({ prompts: observed.prompts, exitCode: observed.exitCode }).toEqual({
			prompts: ["task", "reminder"],
			exitCode: 1,
		});
	});

	it("does not send again a budget wrap-up that a Stop dropped before dispatch", async () => {
		let stopped = false;
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) return loop(ctx, working());
				if (ctx.promptIndex === 2) return loop(ctx, working(), working());
				if (ctx.promptIndex > 3) return loop(ctx, createAssistantStopMessage(report));
				// The Stop lands while the wrap-up is still being dispatched, so the session drops it.
				stopped = true;
				throw new PromptDroppedError();
			},
			{
				get explicitlyStopped() {
					return stopped;
				},
			},
			budget(2),
		);
		expect({ prompts: observed.prompts, exitCode: observed.exitCode }).toEqual({
			prompts: ["task", "reminder", "wrap-up"],
			exitCode: 1,
		});
	});

	it.each([1, 4])("does not send again a reminder that a Stop dropped on dispatch attempt %i", async attempt => {
		let stopped = false;
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) return loop(ctx, working());
				// The Stop lands while the reminder is still being dispatched, so the session drops it.
				if (ctx.promptIndex === attempt + 1) stopped = true;
				throw new PromptDroppedError();
			},
			{
				get explicitlyStopped() {
					return stopped;
				},
			},
		);
		expect(observed).toMatchObject({
			prompts: ["task", ...Array.from({ length: attempt }, () => "reminder")],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	});

	it("does not send again a dropped reminder when a Stop lands while the session settles", async () => {
		let stopped = false;
		let dropped = false;
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) return loop(ctx, working());
				dropped = true;
				throw new PromptDroppedError();
			},
			{
				get explicitlyStopped() {
					return stopped;
				},
				waitForIdle: async () => {
					if (dropped) stopped = true;
				},
			},
		);
		expect(observed).toMatchObject({
			prompts: ["task", "reminder"],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	});

	it("gives up a dropped reminder when a Stop lands while the session stays busy, not reporting the idle timeout", async () => {
		// Waits out the dispatcher's real five-second idle deadline (an AbortSignal.timeout, which fake
		// timers do not drive).
		let stopped = false;
		let busy = false;
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) return loop(ctx, working());
				// A wake wins the reminder's dispatch and keeps the session busy; a Stop lands meanwhile.
				busy = true;
				throw new PromptDroppedError();
			},
			{
				get explicitlyStopped() {
					return stopped;
				},
				waitForIdle: () => {
					if (!busy) return Promise.resolve();
					busy = false;
					stopped = true;
					return Promise.withResolvers<void>().promise;
				},
			},
		);
		expect(observed).toMatchObject({
			prompts: ["task", "reminder"],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	}, 15_000);
});
