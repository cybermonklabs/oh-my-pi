import { afterEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError, type AgentTelemetryConfig, type Tracer } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionActions, LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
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
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

interface PromptCtx {
	text: string;
	options?: PromptOptions;
	promptIndex: number;
	emit: (event: AgentSessionEvent) => void;
	state: { messages: AssistantMessage[] };
}

const YIELD_ERROR = "result must be an object containing either data or error";
let toolCallSeq = 0;

function assistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

function yieldEnd(details: Record<string, unknown>, isError = false): AgentSessionEvent {
	const text = isError ? String(details.error) : "Result submitted.";
	return {
		type: "tool_execution_end",
		toolCallId: `tool-${++toolCallSeq}`,
		toolName: "yield",
		result: { content: [{ type: "text", text }], details },
		isError,
	};
}

const yieldOk = (data: unknown = { ok: true }) => yieldEnd({ status: "success", data });
const yieldMalformed = () => yieldEnd({ status: "error", error: YIELD_ERROR }, true);

/** Records an assistant turn the way the agent loop does: into state, then as message_end. */
function stop({ state, emit }: PromptCtx, message: string | AssistantMessage): void {
	const msg = typeof message === "string" ? assistant(message) : message;
	state.messages.push(msg);
	emit({ type: "message_end", message: msg });
}

/** Mock session; `extra` property descriptors (getters included) are copied onto it. */
function createMockSession(onPrompt: (ctx: PromptCtx) => void | Promise<void>, extra: object = {}): AgentSession {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const state = { messages: [] as AssistantMessage[] };
	let promptIndex = 0;
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	const session = {
		...createSessionDefaults(),
		state,
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {}, getSessionId: () => "subagent-session" },
		getActiveToolNames: () => ["read", "yield"],
		getEnabledToolNames: () => ["read", "yield"],
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		prompt: async (text: string, options?: PromptOptions) => {
			await onPrompt({ text, options, promptIndex: ++promptIndex, emit, state });
			return true;
		},
		getLastAssistantMessage: () => state.messages.at(-1),
	};
	Object.defineProperties(session, Object.getOwnPropertyDescriptors(extra));
	return session as unknown as AgentSession;
}

const yieldingSession = (data?: unknown, extra?: object) => createMockSession(({ emit }) => emit(yieldOk(data)), extra);

const modelRegistry = (extra: object = {}) => ({ refresh: async () => {}, ...extra }) as unknown as ModelRegistry;

const baseAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const baseOptions = {
	cwd: "/tmp",
	agent: baseAgent,
	task: "do work",
	index: 0,
	id: "subagent-1",
	settings: Settings.isolated(),
	modelRegistry: modelRegistry(),
	enableLsp: false,
};
/** Runs `session` as a fresh subagent; `opts` is what createAgentSession received. */
async function run(session: AgentSession | undefined, overrides: Partial<ExecutorOptions> = {}) {
	const spy = vi.spyOn(sdkModule, "createAgentSession");
	if (session) {
		spy.mockResolvedValue({
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		});
	}
	const result = await runSubprocess({ ...baseOptions, ...overrides });
	return { result, opts: spy.mock.calls[0]?.[0], calls: spy.mock.calls.length };
}
/** Drives a pooled follow-up turn for `id`, registering `session` for the duration. */
async function followUp(id: string, session?: AgentSession, extra: object = {}) {
	if (session) AgentRegistry.global().register({ id, displayName: id, kind: "sub", status: "idle", session });
	try {
		return await runSubagentFollowUpTurn({ ...baseOptions, id, message: "batch work", ...extra });
	} finally {
		AgentRegistry.global().unregister(id);
	}
}

function systemPromptOf(opts: { systemPrompt?: unknown } | undefined, base: string[]): string[] {
	const builder = opts?.systemPrompt;
	if (typeof builder !== "function") throw new Error("Expected system prompt builder");
	return builder(base);
}

/** Pool-contract trackers: `isStreaming` stays true until `waitForIdle` runs `streamingUntilWait` times. */
function poolTrackers(calls: string[], tag: string, streamingWaits = 0) {
	let waits = 0;
	return {
		get isStreaming() {
			return waits < streamingWaits;
		},
		setWorkPoolYieldItems: async () => {
			calls.push(`setYield${tag}`);
		},
		waitForIdle: async () => {
			waits++;
			calls.push(`waitForIdle${tag}`);
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("runSubprocess", () => {
	it("waits for session_start extension user messages before prompting the subagent", async () => {
		let sendUserMessage: ExtensionActions["sendUserMessage"] | undefined;
		let messageInFlight = false;
		let sendStarted = false;
		const session = createMockSession(
			({ emit }) => {
				if (messageInFlight) throw new AgentBusyError();
				emit(yieldOk());
			},
			{
				sendUserMessage: async () => {
					sendStarted = true;
					messageInFlight = true;
					await Bun.sleep(20);
					messageInFlight = false;
				},
				extensionRunner: {
					initialize: (actions: ExtensionActions) => {
						sendUserMessage = actions.sendUserMessage;
					},
					onError: () => {},
					emit: async (event: { type: string }) => {
						if (event.type === "session_start") sendUserMessage?.("hello", { deliverAs: "followUp" });
					},
				},
			},
		);

		const { result } = await run(session);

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
			emit(yieldOk());
		});
		const mutableSession = session as unknown as {
			extensionRunner: NonNullable<AgentSession["extensionRunner"]>;
		};
		mutableSession.extensionRunner = {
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

		const { result } = await run(session, { id: "subagent-session-start-extension-input" });

		expect(inputStarted).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.error).toBeUndefined();
	});

	it("appends the per-spawn subagent prompt after the default blocks so the static prefix stays shared", async () => {
		let userPrompt = "";
		const session = createMockSession(({ text, emit }) => {
			userPrompt = text;
			emit(yieldOk());
		});
		const { opts } = await run(session);

		const systemPrompt = systemPromptOf(opts, ["system", "<project-context>\ncwd\n</project-context>"]);
		expect(systemPrompt.slice(0, 2)).toEqual(["system", "<project-context>\ncwd\n</project-context>"]);
		expect(systemPrompt).toHaveLength(3);
		expect(systemPrompt[2]).toContain(baseAgent.systemPrompt);
		// Subagents get their background inside the assignment, never a parent-conversation CONTEXT dump.
		expect(systemPrompt[2]).not.toMatch(/CONTEXT\n=+/);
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
			outputSchema: {},
		});
		const session = createMockSession(
			({ emit }) => {
				emitWake ??= emit;
				// An IRC wake owns the session when the follow-up first dispatches.
				if (++prompts === 1) throw new AgentBusyError("wake turn is running");
				emit(yieldOk({ batch: true }));
			},
			{
				getToolByName: (name: string) => (name === "yield" ? yieldTool : undefined),
				setWorkPoolYieldItems: async () => {},
				waitForIdle: async () => {
					// The wake turn yields while the batch backs off. The batch monitor must be detached,
					// so this yield neither marks the batch yielded nor leaks wake output into its result.
					if (wakeEmitted) return;
					wakeEmitted = true;
					emitWake?.(yieldOk({ intruder: true }));
					await yieldTool.execute("wake-section", { type: ["findings"], data: "wake section" });
				},
			},
		);

		const result = await followUp("subagent-race", session, { outputSchema: {} });

		expect(prompts).toBe(2);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"batch": true');
		expect(result.output).not.toContain("intruder");
		await expect(yieldTool.execute("empty-after-race", { type: "result" })).rejects.toThrow(/and there are none/);
	});

	it("waits out a running turn before installing the pooled contract", async () => {
		// Installing pooled items under the running wake would reject its in-flight calls.
		const calls: string[] = [];
		const session = yieldingSession({ batch: true }, poolTrackers(calls, "", 1));
		const result = await followUp("subagent-prewait", session);
		expect(calls.slice(0, 2)).toEqual(["waitForIdle", "setYield"]);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"batch": true');
	});

	it("fails the follow-up instead of installing under a wedged turn", async () => {
		// Installing would corrupt the active turn and waiting forever would hang the pool.
		const calls: string[] = [];
		const session = createMockSession(() => {}, poolTrackers(calls, "", Infinity));
		await expect(followUp("subagent-wedged", session)).rejects.toThrow("stayed busy through 3 ownership waits");
		expect(calls).toEqual(["waitForIdle", "waitForIdle", "waitForIdle"]);
	});

	it.each([
		// The idle TTL fires during the install rebuild: drive the revived replacement, not the corpse.
		[
			"drives the reacquired session when parking replaces the worker mid-install",
			0,
			["setYield:stale", "setYield:revived"],
		],
		// An IRC delivery revives the replacement straight into a wake: wait it out before installing.
		[
			"waits out a wake running on the replacement worker before reinstalling",
			1,
			["setYield:stale", "waitForIdle:revived", "setYield:revived"],
		],
	])("%s", async (_name, revivedStreamingWaits, expectedCalls) => {
		const calls: string[] = [];
		const stale = createMockSession(() => {}, poolTrackers(calls, ":stale"));
		const revived = yieldingSession({ revived: true }, poolTrackers(calls, ":revived", revivedStreamingWaits));
		const ensureLive = vi
			.spyOn(AgentLifecycleManager.global(), "ensureLive")
			.mockResolvedValueOnce(stale)
			.mockResolvedValue(revived);

		const result = await followUp("subagent-revive", undefined);

		expect(ensureLive).toHaveBeenCalledTimes(3);
		expect(calls).toEqual(expectedCalls);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"revived": true');
	});

	it("fails fast when parking replaces the worker on every install", async () => {
		const ensureLive = vi.spyOn(AgentLifecycleManager.global(), "ensureLive");
		for (let i = 0; i < 4; i++) {
			ensureLive.mockResolvedValueOnce(createMockSession(() => {}, { setWorkPoolYieldItems: async () => {} }));
		}
		await expect(followUp("subagent-churn", undefined)).rejects.toThrow("was replaced during every install attempt");
		expect(ensureLive).toHaveBeenCalledTimes(4);
	});

	it("returns the final message verbatim, with no yield tool or reminders, when unstructured", async () => {
		const report = "## Summary\nAuth lives in `src/auth.ts:10-40`.";
		let prompts = 0;
		const session = createMockSession(ctx => {
			prompts++;
			const working = assistant("Looking at auth first.", { stopReason: "toolUse" });
			working.content.push({ type: "toolCall", id: "tool-read", name: "read", arguments: { path: "src/auth.ts" } });
			const final = assistant(report);
			stop(ctx, working);
			stop(ctx, final);
			ctx.emit({ type: "agent_end", messages: [working, final] });
		});

		const { result, opts } = await run(session, { agent: { ...baseAgent, tools: ["read", "yield"] } });

		expect(opts?.requireYieldTool).toBe(false);
		expect(opts?.toolNames).toEqual(["read"]);
		expect(systemPromptOf(opts, ["system"]).at(-1)).toContain("your final message is your result");
		expect(prompts).toBe(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
	});

	it("returns only the text after Cursor's last server-resolved tool call", async () => {
		const report = "## Result\nThe auth lookup is complete.";
		const session = createMockSession(ctx => {
			const final = assistant("Checking auth.", { api: "cursor-agent", provider: "cursor" });
			for (const name of ["edit", "read"]) {
				const call = { type: "toolCall" as const, id: name, name, arguments: {}, [kCursorExecResolved]: true };
				final.content.push(call);
			}
			final.content.push({ type: "text", text: report });
			stop(ctx, final);
			ctx.emit({ type: "agent_end", messages: [final] });
		});
		const { result } = await run(session);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
	});

	it("collects each stopped loop's output once across pauses and the run end", async () => {
		const session = createMockSession(ctx => {
			if (ctx.promptIndex > 1) return;
			for (const [text, yielded] of [
				["First.", false],
				["Second.", true],
			] as const) {
				const msg = assistant(text);
				ctx.emit({ type: "agent_start" } as AgentSessionEvent);
				stop(ctx, msg);
				ctx.emit({ type: "agent_pause", messages: [msg], yielded, awaiting: yielded });
			}
			// Nothing woke the paused run: it ends with the paused loop's messages again.
			ctx.emit({ type: "agent_end", messages: [ctx.state.messages[1]] });
		});
		const { result } = await run(session, { outputSchema: {} });
		// Accumulated loop output is only the fallback of a yield-bound run, under the missing-yield warning.
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe(SUBAGENT_WARNING_MISSING_YIELD);
		expect(result.output).toBe(`${SUBAGENT_WARNING_MISSING_YIELD}\n\nFirst.Second.`);
	});

	it.each([
		["prose follows a locally runnable tool call in the stop turn", true],
		["the run ends without a final message", false],
	])("reminds, then fails an unstructured run when %s", async (_name, withToolCall) => {
		const sent: Array<{ text: string; options?: PromptOptions; forced: boolean }> = [];
		const session: AgentSession = createMockSession(ctx => {
			sent.push({ text: ctx.text, options: ctx.options, forced: session.forcedFinalYield === true });
			const msg = assistant("");
			if (withToolCall) {
				msg.content.push(
					{ type: "toolCall", id: "tool-read", name: "read", arguments: { path: "src/auth.ts" } },
					{ type: "text", text: "The auth lookup is complete." },
				);
			}
			stop(ctx, msg);
			ctx.emit({ type: "agent_end", messages: [msg] });
		});
		const { result } = await run(session);
		// Asked twice for the final message it owes before the empty end is reported. Each reminder
		// keeps the run's tools: it pins no tool choice and is not the forced final turn.
		expect(
			sent.slice(1).map(({ text, options, forced }) => ({
				asksForFinalMessage: text.includes("Your final message is your result"),
				synthetic: options?.synthetic,
				toolChoice: options?.toolChoice,
				forced,
			})),
		).toEqual(
			Array.from({ length: 2 }, () => ({
				asksForFinalMessage: true,
				synthetic: true,
				toolChoice: undefined,
				forced: false,
			})),
		);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
	});

	it.each([
		["sends a reminder when the subagent stops without yield", undefined, yieldOk({ done: true }), '"done": true'],
		[
			"retries when the yield tool errors before succeeding",
			yieldEnd({ status: "error", error: "Output does not match schema" }, true),
			yieldOk(),
			'"ok": true',
		],
		[
			"keeps the null-data warning when yield succeeds without data",
			undefined,
			yieldEnd({ status: "success" }),
			"SYSTEM WARNING: Subagent called yield with null data.",
		],
	])("%s", async (_name, firstYield, secondYield, expected) => {
		const attributions: Array<PromptOptions["attribution"]> = [];
		const session = createMockSession(ctx => {
			attributions.push(ctx.options?.attribution);
			if (ctx.promptIndex > 1) return ctx.emit(secondYield);
			stop(ctx, "did some work");
			if (firstYield) ctx.emit(firstYield);
		});
		const { result } = await run(session, { outputSchema: {} });
		expect(attributions).toEqual(["agent", "agent"]);
		expect(result.output).toContain(expected);
		expect(result.output.includes("SYSTEM WARNING")).toBe(expected.startsWith("SYSTEM WARNING"));
	});

	it.each([
		["fails instead of waiting forever when yield submit errors repeat", undefined, false],
		["ignores malformed yield siblings after a valid yield", yieldOk(), true],
		[
			"fails when malformed yields repeat after an incremental yield section",
			yieldEnd({ status: "success", data: { note: "partial" }, type: ["section"] }),
			false,
		],
	])("%s", async (_name, leading, validYield) => {
		const released = Promise.withResolvers<void>();
		let aborts = 0;
		const abort = async () => {
			aborts++;
			released.resolve();
		};
		const session = createMockSession(
			async ctx => {
				if (leading) ctx.emit(leading);
				for (let attempt = 1; attempt <= 6; attempt++) {
					stop(ctx, `malformed yield attempt ${attempt}`);
					ctx.emit(yieldMalformed());
				}
				await released.promise;
			},
			{ abort },
		);
		const { result } = await run(session);

		expect(result.aborted).toBe(false);
		expect(aborts).toBe(1);
		if (validYield) {
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain('"ok": true');
			expect(result.stderr).toBe("");
			expect(result.error).toBeUndefined();
		} else {
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("Subagent submitted invalid yield results 6 times");
			expect(result.stderr).toContain("stopping to avoid an infinite submit loop");
			expect(result.stderr).toContain(YIELD_ERROR);
			expect(result.error).toBe(result.stderr);
		}
	});

	it("waits for yield-triggered abort cleanup before resolving the subagent", async () => {
		const promptCleanup = Promise.withResolvers<void>();
		const abortCleanup = Promise.withResolvers<void>();
		const validYieldEmitted = Promise.withResolvers<void>();
		let aborts = 0;
		const abort = async () => {
			aborts++;
			promptCleanup.resolve();
			await abortCleanup.promise;
		};
		const session = createMockSession(
			async ctx => {
				if (ctx.promptIndex === 1) {
					stop(ctx, "malformed yield attempt");
					return ctx.emit(yieldMalformed());
				}
				ctx.emit(yieldOk());
				validYieldEmitted.resolve();
				await promptCleanup.promise;
			},
			{ abort },
		);
		let settled = false;
		const resultPromise = run(session, { outputSchema: {} }).finally(() => {
			settled = true;
		});

		await validYieldEmitted.promise;
		// A whole second run, started later, settles first only because this one waits for its abort cleanup.
		await run(yieldingSession(), { id: "subagent-2" });
		expect(aborts).toBe(1);
		expect(settled).toBe(false);

		abortCleanup.resolve();
		const { result } = await resultPromise;
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"ok": true');
	});

	it.each([
		// A real run failure is not masked by a successful yield.
		[{ rawOutput: "partial output", stderr: "Provider returned error finish_reason", doneAborted: false }, 1],
		// A valid yield clears internal termination without stderr.
		[{ rawOutput: "", stderr: "", doneAborted: true }, 0],
	])("finalizes yield over run status %o", (input, exitCode) => {
		const result = finalizeSubprocessOutput({
			...input,
			exitCode: 1,
			signalAborted: false,
			yieldItems: [{ status: "success", data: { ok: true } }],
			outputSchema: undefined,
		});
		expect(result.exitCode).toBe(exitCode);
		expect(result.stderr).toBe(input.stderr);
		expect(result.rawOutput).toContain('"ok": true');
	});

	it("uses provided thinking level when model override has no explicit suffix", async () => {
		const { opts } = await run(yieldingSession(), {
			modelOverride: "openai/gpt-4o",
			thinkingLevel: Effort.High,
			modelRegistry: modelRegistry({ getAvailable: () => [{ provider: "openai", id: "gpt-4o", name: "GPT-4o" }] }),
		});
		expect(opts?.thinkingLevel).toBe(Effort.High);
	});

	it("fails after 3 reminders when yield is never called for a structured task", async () => {
		let prompts = 0;
		const texts: string[] = [];
		const session = createMockSession(ctx => {
			prompts++;
			texts.push(ctx.text);
			stop(ctx, "still no yield");
		});
		const { result } = await run(session, {
			outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		});
		expect(prompts).toBe(4);
		expect(result).toMatchObject({ exitCode: 1, aborted: false, stderr: SUBAGENT_WARNING_MISSING_YIELD });
		expect(result.abortReason).toBeUndefined();
		for (const reminder of [texts[1], texts[2]]) {
			expect(reminder).toContain("**Resume work**");
			expect(reminder).not.toMatch(/last reminder/i);
		}
		expect(texts[3]).toMatch(/last reminder/i);
		expect(texts[3]).not.toContain("**Resume work**");
	});

	it("asks a workpool worker for keyed items, never the unkeyed whole-result yield", async () => {
		const texts: string[] = [];
		const session = createMockSession(
			ctx => {
				texts.push(ctx.text);
				stop(ctx, "still no yield");
			},
			{ getWorkPoolYieldItems: () => [{ id: "batch#1", index: 1 }] },
		);
		await run(session, { outputSchema: { type: "object" } });
		for (const reminder of texts.slice(1)) {
			expect(reminder).toContain("numbered `key`");
			expect(reminder).not.toContain("**Yield the result**");
			expect(reminder).not.toContain("**Yield success**");
			expect(reminder).not.toContain("incremental section");
		}
		expect(texts[1]).toContain("**Yield an item**");
		expect(texts[3]).toMatch(/last reminder/i);
		expect(texts[3]).toMatch(/only one more `yield`/i);
		expect(texts[3]).not.toContain("every remaining");
		expect(texts[3]).not.toContain("per item not yet submitted");
	});

	it("surfaces abort reason when yield reports aborted status", async () => {
		const session = createMockSession(ctx => {
			if (ctx.promptIndex === 1) stop(ctx, "cannot proceed");
			ctx.emit(yieldEnd({ status: "aborted", error: "blocked by permissions" }));
		});
		const { result } = await run(session);
		expect(result).toMatchObject({ aborted: true, abortReason: "blocked by permissions" });
	});

	it("marks pre-aborted subprocess with a concrete reason", async () => {
		const { result } = await run(undefined, { signal: AbortSignal.abort("caller cancelled task") });
		const reason = "Cancelled before start";
		expect(result).toMatchObject({ aborted: true, abortReason: reason, stderr: reason });
	});

	it.each([
		// A failed turn is attributed with its resolved provider and model.
		[
			"error",
			"Connect error invalid_argument: Error",
			{ aborted: false, error: "[openai/mock] Connect error invalid_argument: Error" },
		],
		// An internal turn abort (no caller signal or runtime limit) reports the assistant's errorMessage, not
		// "Cancelled by caller": the eval agent() bridge re-raises it, so a generic reason surfaces opaquely.
		["aborted", "Request was aborted", { aborted: true, abortReason: "Request was aborted", stderr: "" }],
	] as const)("surfaces a %s assistant turn's errorMessage", async (stopReason, errorMessage, expected) => {
		const session = createMockSession(ctx => stop(ctx, assistant("", { stopReason, errorMessage })));
		const { result } = await run(session);
		expect(result).toMatchObject({ exitCode: 1, ...expected });
		expect(result.stderr).toBe("error" in expected ? expected.error : "");
		if (expected.aborted) expect(result.error).toBeUndefined();
	});

	// A provider may end a turn aborted without an errorMessage; nobody cancelled, so the caller is not blamed.
	it.each([
		["missing", undefined, undefined],
		["blank", "   ", undefined],
		["missing, with a live caller signal", undefined, new AbortController().signal],
	] as const)(
		"reports an internal abort with a %s errorMessage as having no cause",
		async (_, errorMessage, signal) => {
			const session = createMockSession(ctx => stop(ctx, assistant("", { stopReason: "aborted", errorMessage })));
			const { result } = await run(session, signal ? { signal } : {});
			expect(result).toMatchObject({ exitCode: 1, aborted: true, abortReason: "Aborted with no reported cause" });
		},
	);

	it("reuses the parent registry and its authStorage without refreshing; forwards no absent telemetry", async () => {
		const authStorage = { sentinel: "registry-storage" } as unknown as AuthStorage;
		const registry = modelRegistry({ authStorage });
		const refreshSpy = vi.spyOn(registry, "refresh");
		const { opts, calls } = await run(yieldingSession(), { modelRegistry: registry });
		expect(refreshSpy).not.toHaveBeenCalled();
		expect(calls).toBe(1);
		expect(opts?.authStorage).toBe(authStorage);
		expect(opts?.telemetry).toBeUndefined();
	});

	it("rejects when options.authStorage and options.modelRegistry.authStorage are different instances", async () => {
		// Mismatch fails via runSubprocess's standard catch path (exitCode=1 + stderr), not a thrown promise.
		const { result, calls } = await run(undefined, {
			authStorage: { sentinel: "other" } as unknown as AuthStorage,
			modelRegistry: modelRegistry({ authStorage: { sentinel: "registry" } }),
		});
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toMatch(/options\.authStorage.*modelRegistry\.authStorage/);
		expect(calls).toBe(0);
	});

	it("logs reminder-loop aborts at debug, not error (issue #1623)", async () => {
		// ^C or compaction aborts while the reminder loop awaits session.prompt; the resulting
		// ToolAbortError used to surface as logger.error.
		const abortController = new AbortController();
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const session = createMockSession(ctx => {
			if (ctx.promptIndex === 1) stop(ctx, "no yield yet");
			else abortController.abort();
		});

		const { result } = await run(session, { signal: abortController.signal, outputSchema: {} });

		expect(result.aborted).toBe(true);
		expect(errorSpy).not.toHaveBeenCalledWith("Subagent prompt failed", expect.anything());
		expect(debugSpy).toHaveBeenCalledWith("Subagent prompt aborted");
	});

	it("derives subagent telemetry from parent: keeps tracer/hooks, swaps agent identity, clears conversationId", async () => {
		const parentTelemetry: AgentTelemetryConfig = {
			tracer: { startSpan: () => undefined } as unknown as Tracer,
			captureMessageContent: true,
			attributes: { "deployment.id": "prod" },
			agent: { id: "0-Main", name: "main", description: "primary agent" },
			conversationId: "parent-conversation",
			onSpanStart: () => {},
			onSpanEnd: () => {},
			costEstimator: () => undefined,
		};

		const { opts } = await run(yieldingSession(), { id: "subagent-telemetry-derive", parentTelemetry });

		// Child loop falls back to its own session id for gen_ai.conversation.id; the
		// trace-wide Judgment session stays the parent's conversation.
		expect(opts?.telemetry).toEqual({
			...parentTelemetry,
			agent: { id: "subagent-telemetry-derive", name: baseAgent.name, description: baseAgent.description },
			conversationId: undefined,
			sessionId: "parent-conversation",
		});
		expect(opts?.telemetry?.tracer).toBe(parentTelemetry.tracer);
	});
});

describe("runSubprocess without a yield tool, after a turn with no final message", () => {
	const report = "## Result\nThe scanner reads the roster from the ConfigMaps.";

	/** A turn that ends on a tool call: its prose is narration, not a report. */
	function working(): AssistantMessage {
		const msg = assistant("Reading the sessions directory.", { stopReason: "toolUse" });
		msg.content.push({ type: "toolCall", id: `tool-${++toolCallSeq}`, name: "read", arguments: {} });
		return msg;
	}

	/** Records `turns` as one loop of the run. */
	function loop(ctx: PromptCtx, ...turns: AssistantMessage[]): void {
		for (const turn of turns) stop(ctx, turn);
		ctx.emit({ type: "agent_end", messages: turns });
	}

	/**
	 * Runs an unstructured subagent on a mock session whose prompts `onPrompt` answers. `prompts` lists
	 * what the run was sent: a prompt's text, "reminder" for a final-message reminder, "wrap-up" for the
	 * tool-less budget wrap-up (sent as the forced final turn).
	 */
	async function runUnstructured(
		onPrompt: (ctx: PromptCtx) => void,
		extra: object = {},
		overrides: Partial<ExecutorOptions> = {},
	) {
		const prompts: string[] = [];
		const session: AgentSession = createMockSession(ctx => {
			const forced = session.forcedFinalYield === true;
			const kind =
				ctx.options?.toolChoice === "none" && forced ? "wrap-up" : ctx.options?.synthetic ? "reminder" : ctx.text;
			prompts.push(kind);
			onPrompt(ctx);
		}, extra);
		const { result } = await run(session, overrides);
		return { prompts, exitCode: result.exitCode, output: result.output, stderr: result.stderr };
	}

	const budget = (requests: number) => ({ settings: Settings.isolated({ "task.softRequestBudget": requests }) });

	it("returns the answer a run gives once reminded after going idle on a tool call", async () => {
		const observed = await runUnstructured(ctx => loop(ctx, ctx.promptIndex === 1 ? working() : assistant(report)));
		expect(observed).toEqual({ prompts: ["do work", "reminder"], exitCode: 0, output: report, stderr: "" });
	});

	it("asks a run whose session holds the tool result, and reports the unanswered result if it stays silent", async () => {
		const observed = await runUnstructured(ctx => {
			if (ctx.promptIndex > 1) return;
			// The 429 shape: the tool ran and its result is in the session; the turn after it was removed.
			const work = working();
			const call = work.content[1] as { id: string; name: string };
			stop(ctx, work);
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
			prompts: ["do work", "reminder", "reminder"],
			exitCode: 1,
			stderr: "Subagent ended after a tool result without answering or yielding",
		});
	});

	it("asks two times over the whole run when each reminder starts a background job that wakes it", async () => {
		let runActive = false;
		let wake: PromptCtx | undefined;
		const observed = await runUnstructured(
			ctx => {
				loop(ctx, working());
				// Each reminder's turn starts a job; its result wakes another silent loop, and the
				// executor enters the reminder ladder again once the run ends. Capped so a ladder
				// that restarts its count ends too.
				wake = ctx;
				if (ctx.promptIndex > 1 && ctx.promptIndex < 8) runActive = true;
			},
			{
				get isRunActive() {
					return runActive;
				},
				waitForRunEnd: async () => {
					if (!runActive || !wake) return;
					loop(wake, working());
					runActive = false;
				},
			},
		);
		expect(observed).toMatchObject({
			prompts: ["do work", "reminder", "reminder"],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	});

	it("stops asking once the caller stops the run during a reminder", async () => {
		const controller = new AbortController();
		const observed = await runUnstructured(
			ctx => {
				loop(ctx, working());
				// The caller stops the run while the first reminder's turn is open; that turn still
				// ended on a tool call, so only the stop says not to ask again.
				if (ctx.promptIndex === 2) controller.abort();
			},
			{},
			{ signal: controller.signal },
		);
		expect(observed.prompts).toEqual(["do work", "reminder"]);
	});

	it.each([1, 4])(
		"sends the wrap-up at once when a budget stop drops a reminder on dispatch attempt %i",
		async attempt => {
			const observed = await runUnstructured(
				ctx => {
					if (ctx.promptIndex === 1) return loop(ctx, working());
					if (ctx.promptIndex > attempt + 1) return loop(ctx, assistant(report));
					// The last attempt loses to a wake that runs two requests and trips the budget; the
					// budget stop's abort makes the session drop the reminder.
					if (ctx.promptIndex === attempt + 1) loop(ctx, working(), working());
					throw new PromptDroppedError();
				},
				{},
				budget(2),
			);
			expect(observed).toEqual({
				prompts: ["do work", ...Array.from({ length: attempt }, () => "reminder"), "wrap-up"],
				exitCode: 0,
				output: report,
				stderr: "",
			});
		},
	);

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
			prompts: ["do work", ...Array.from({ length: attempt }, () => "reminder")],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	});

	it.each(["a Stop", "exhausted recovery", "the cost cap"] as const)(
		"sends no budget wrap-up after %s ended the run during the reminder that tripped the budget",
		async end => {
			const refusal = { spent: 1, cap: 1, message: "Cost cap reached" };
			let stopped = false;
			let refused = false;
			const observed = await runUnstructured(
				ctx => {
					if (ctx.promptIndex === 1) return loop(ctx, working());
					if (ctx.promptIndex > 2) {
						if (refused) throw new PromptDroppedError(refusal);
						return loop(ctx, assistant(report));
					}
					// The reminder's loop runs two requests, which trip the budget, and ends for another reason.
					loop(ctx, working(), working());
					if (end === "the cost cap") refused = true;
					if (end === "exhausted recovery") {
						ctx.emit({
							type: "auto_retry_end",
							success: false,
							attempt: 3,
							finalError: "Assistant returned empty stop after retry cap",
						});
					}
					if (end === "a Stop") {
						// The Stop drops the reminder's resend (Sol's probe shape).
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
				prompts: ["do work", "reminder"],
				exitCode: 1,
			});
		},
	);

	it("sends no budget wrap-up after a Stop that lands while the budget stop's abort settles", async () => {
		let stopped = false;
		let abortPending = false;
		const budgetAbort = Promise.withResolvers<void>();
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) loop(ctx, working());
				else if (ctx.promptIndex === 2) loop(ctx, working(), working());
				else loop(ctx, assistant(report));
			},
			{
				// The ladder reads the stop before it waits for the budget stop's session abort; a Stop
				// lands as that abort settles, so only a read after the wait sees it.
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
			prompts: ["do work", "reminder"],
			exitCode: 1,
		});
	});

	it("does not send again a budget wrap-up that a Stop dropped before dispatch", async () => {
		let stopped = false;
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) return loop(ctx, working());
				if (ctx.promptIndex === 2) return loop(ctx, working(), working());
				if (ctx.promptIndex > 3) return loop(ctx, assistant(report));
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
			prompts: ["do work", "reminder", "wrap-up"],
			exitCode: 1,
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
			prompts: ["do work", "reminder"],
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
			prompts: ["do work", "reminder"],
			exitCode: 1,
			stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
		});
	}, 15_000);

	it("gives a run whose reminder crosses the request budget the forced wrap-up, not another reminder", async () => {
		// Budget 2 stops the run at its third request, which the reminder's loop makes.
		const observed = await runUnstructured(
			ctx => {
				if (ctx.promptIndex === 1) loop(ctx, working());
				else if (ctx.promptIndex === 2) loop(ctx, working(), working());
				else loop(ctx, assistant(report));
			},
			{},
			budget(2),
		);
		expect(observed).toEqual({
			prompts: ["do work", "reminder", "wrap-up"],
			exitCode: 0,
			output: report,
			stderr: "",
		});
	});

	it("sends no reminder after the shared cost cap refused the next request", async () => {
		const refusal = { spent: 1, cap: 1, message: "Cost cap reached" };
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
		expect(observed).toMatchObject({ prompts: ["do work"], exitCode: 1, stderr: refusal.message });
	});

	it("reports the cost cap, not an empty result, when the cap refused the next request after an empty reply", async () => {
		const refusal = { spent: 1, cap: 1, message: "Cost cap reached" };
		let refused = false;
		const observed = await runUnstructured(
			ctx => {
				loop(ctx, assistant(""));
				refused = true;
			},
			{
				get costCapRefusal() {
					return refused ? refusal : undefined;
				},
			},
		);
		expect(observed).toMatchObject({ prompts: ["do work"], exitCode: 1, stderr: refusal.message });
	});

	it("reports the cost cap when it refuses the budget wrap-up of a run that answered, as without the reminders", async () => {
		const refusal = { spent: 1, cap: 1, message: "Cost cap reached" };
		let refused = false;
		const observed = await runUnstructured(
			ctx => {
				// The answer is the run's third request, which trips budget 2; the cap refuses the wrap-up.
				if (ctx.promptIndex === 1) return loop(ctx, working(), working(), assistant(report));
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
		expect(observed).toMatchObject({ prompts: ["do work", "wrap-up"], exitCode: 1, stderr: refusal.message });
	});

	it("does not call a reminder the session drops on every attempt a yield reminder", async () => {
		const observed = await runUnstructured(ctx => {
			if (ctx.promptIndex > 1) throw new PromptDroppedError();
			loop(ctx, working());
		});
		// The first line names the prompt; the stack trace below it names yield-driver.ts either way.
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

	it("waits for a run that is still open instead of asking it, and returns the answer it then gives", async () => {
		let runActive = true;
		let first: PromptCtx | undefined;
		// A background job holds the run open; its result wakes a loop that answers.
		const observed = await runUnstructured(
			ctx => {
				first = ctx;
				loop(ctx, working());
			},
			{
				get isRunActive() {
					return runActive;
				},
				waitForRunEnd: async () => {
					if (!runActive || !first) return;
					loop(first, assistant(report));
					runActive = false;
				},
			},
		);
		expect(observed).toEqual({ prompts: ["do work"], exitCode: 0, output: report, stderr: "" });
	});

	it.each([
		["a provider error", "error"],
		["a stop", "aborted"],
	] as const)("does not ask a run whose last turn ended in %s", async (_name, stopReason) => {
		const observed = await runUnstructured(ctx =>
			loop(
				ctx,
				working(),
				assistant("", {
					stopReason,
					errorMessage:
						stopReason === "error" ? "429 Too Many Requests: rate limit reached" : "Request was aborted",
				}),
			),
		);
		expect({ prompts: observed.prompts, exitCode: observed.exitCode }).toEqual({ prompts: ["do work"], exitCode: 1 });
		expect(observed.stderr).not.toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
	});

	describe("in a stepped run", () => {
		const earlier = "Step one is done. None of step two is.";
		const last = "Step two is done.";

		/**
		 * Runs `steps`; `replies[i]` is the text of the (i + 1)th prompt's turn, "" for none. With
		 * `todoClosing`, a todo reminder follows the first turn and is answered with that prose.
		 */
		function runSteps(
			id: string,
			replies: string[],
			{ todoClosing, steps = ["one", "two"] }: { todoClosing?: string; steps?: string[] } = {},
		) {
			return runUnstructured(
				ctx => {
					// A real session announces each prompt before its turn; that ends a todo reminder's reply.
					ctx.emit({
						type: "message_end",
						message: { role: "user", content: [{ type: "text", text: "prompt" }], timestamp: Date.now() },
					} as AgentSessionEvent);
					loop(ctx, assistant(replies[ctx.promptIndex - 1] ?? ""));
					if (ctx.promptIndex === 1 && todoClosing !== undefined) {
						ctx.emit({ type: "todo_reminder" } as AgentSessionEvent);
						loop(ctx, assistant(todoClosing));
					}
				},
				{ sessionManager: { appendSessionInit: () => {}, appendCustomEntry: () => {} } },
				{ id, steps },
			);
		}

		it("returns the last step's answer when it gives one", async () => {
			expect(await runSteps("empty-final-steps-control", [earlier, last])).toEqual({
				prompts: ["do work", "two"],
				exitCode: 0,
				output: last,
				stderr: "",
			});
		});

		it("asks a silent last step for its own final message instead of returning the earlier step's", async () => {
			expect(await runSteps("empty-final-steps-reminded", [earlier, "", last])).toEqual({
				prompts: ["do work", "two", "reminder"],
				exitCode: 0,
				output: last,
				stderr: "",
			});
		});

		it("asks a last step that stays silent twice, then reports the empty end, not the earlier step's report", async () => {
			expect(await runSteps("empty-final-steps-silent", [earlier, "", "", ""])).toEqual({
				prompts: ["do work", "two", "reminder", "reminder"],
				exitCode: 1,
				output: SUBAGENT_WARNING_EMPTY_MESSAGE,
				stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
			});
		});

		it("gives each step its own two reminders", async () => {
			expect(await runSteps("empty-final-steps-own-count", ["", earlier, "", "", ""])).toEqual({
				prompts: ["do work", "reminder", "two", "reminder", "reminder"],
				exitCode: 1,
				output: SUBAGENT_WARNING_EMPTY_MESSAGE,
				stderr: SUBAGENT_WARNING_EMPTY_MESSAGE,
			});
		});

		it("asks a silent last step again after an earlier step used both reminders", async () => {
			expect(await runSteps("empty-final-steps-after-both", ["", "", earlier, "", last])).toEqual({
				prompts: ["do work", "reminder", "reminder", "two", "reminder"],
				exitCode: 0,
				output: last,
				stderr: "",
			});
		});

		it("does not carry the earlier step's todo-reminder closing into a silent last step", async () => {
			expect(
				await runSteps("empty-final-steps-todo-closing", [earlier, "", last], {
					todoClosing: "The list matches it.",
				}),
			).toEqual({ prompts: ["do work", "two", "reminder"], exitCode: 0, output: last, stderr: "" });
		});

		it.each([true, false])(
			"sends the last step only after the middle step gives its own final message (middle step answers: %s)",
			async answered => {
				const replies = [
					"First step answered.",
					"",
					"",
					answered ? "Middle step answered." : "",
					"Last step answered.",
				];
				expect(
					await runSteps(`empty-final-steps-middle-${answered}`, replies, { steps: ["one", "middle", "last"] }),
				).toMatchObject(
					answered
						? {
								prompts: ["do work", "middle", "reminder", "reminder", "last"],
								exitCode: 0,
								output: "Last step answered.",
							}
						: {
								prompts: ["do work", "middle", "reminder", "reminder"],
								exitCode: 1,
								output: SUBAGENT_WARNING_EMPTY_MESSAGE,
							},
				);
			},
		);

		it("does not send the next step after a Stop that came once a step answered", async () => {
			let stopped = false;
			const observed = await runUnstructured(
				ctx => {
					loop(ctx, assistant(earlier));
					stopped = true;
				},
				{
					get explicitlyStopped() {
						return stopped;
					},
					sessionManager: { appendSessionInit: () => {}, appendCustomEntry: () => {} },
				},
				{ id: "empty-final-steps-stopped", steps: ["one", "two"] },
			);
			expect({ prompts: observed.prompts, output: observed.output }).toEqual({
				prompts: ["do work"],
				output: earlier,
			});
		});

		it("does not send the next step after a step whose reply failed partway through its text", async () => {
			const observed = await runUnstructured(
				ctx => loop(ctx, assistant(earlier, { stopReason: "error", errorMessage: "stream reset by the provider" })),
				{ sessionManager: { appendSessionInit: () => {}, appendCustomEntry: () => {} } },
				{ id: "empty-final-steps-failed-reply", steps: ["one", "two"] },
			);
			expect({ prompts: observed.prompts, exitCode: observed.exitCode }).toEqual({
				prompts: ["do work"],
				exitCode: 1,
			});
		});
	});
});
