/**
 * Print-mode dispatched builtins that schedule model turns:
 * - `/retry` gets promptTurn's pre-turn prep (MCP readiness binding and the strict
 *   `OMP_MCP_REQUIRE_READY` gate) BEFORE `session.retryWithOutcome()` schedules the continuation,
 *   holds the dispatch open until the retried turn streams, and takes its result from the
 *   attempt `session.retryWithOutcome()` returns.
 * - `/stats` stays undispatched (its dashboard server cannot outlive a one-shot run).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { RetryEnd } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import {
	assistantText,
	type CapturedStdio,
	captureStdio,
	fakePrintSession,
	mockModelSession,
} from "./helpers/ucodingagen17";

const earlier = () => assistantText("EARLIER ANSWER");
const failure = (errorMessage = "named model failed") => assistantText("", { stopReason: "error", errorMessage });

/** A session recording the order of prompt/retry/refreshMCPTools/waitForIdle calls. */
function createMockSession() {
	const order: string[] = [];
	const record = (name: string) =>
		vi.fn(async () => {
			order.push(name);
		});
	const spies = {
		prompt: vi.fn(async (text: string) => {
			order.push(`prompt:${text}`);
		}),
		retryWithOutcome: vi.fn(async () => {
			order.push("retry");
			const reply = assistantText("retried");
			return { retried: failure(), ended: Promise.resolve<RetryEnd>({ kind: "reply", reply }) };
		}),
		refreshMCPTools: record("refreshMCPTools"),
		waitForIdle: record("waitForIdle"),
	};
	return { session: fakePrintSession(spies), spies, order };
}

describe("print-mode dispatched builtins", () => {
	let stdio: CapturedStdio;
	beforeEach(() => {
		stdio = captureStdio();
	});
	afterEach(() => {
		delete process.env.OMP_MCP_REQUIRE_READY;
		vi.restoreAllMocks();
	});

	it("refuses a /retry under the strict gate before session.retryWithOutcome() schedules the continuation", async () => {
		process.env.OMP_MCP_REQUIRE_READY = "1";
		const { session, spies } = createMockSession();
		const mcpManager = {
			waitForStartup: async () => ({ pending: [], failed: [{ name: "srv", error: "boom" }] }),
			getTools: () => [],
		} as unknown as MCPManager;

		expect(await runPrintMode(session, { mode: "text", messages: ["/retry"], mcpManager })).toBe(1);
		expect(stdio.err()).toContain("MCP servers not ready: srv");
		// Readiness ran, but the continuation was never scheduled.
		expect(spies.refreshMCPTools).toHaveBeenCalledTimes(1);
		expect(spies.retryWithOutcome).not.toHaveBeenCalled();
		expect(spies.prompt).not.toHaveBeenCalled();
	});

	it("holds the /retry dispatch open until the retried turn streams", async () => {
		const { session, spies, order } = createMockSession();
		expect(await runPrintMode(session, { mode: "text", messages: ["/retry", "next question"] })).toBe(0);
		expect(spies.retryWithOutcome).toHaveBeenCalledTimes(1);
		expect(order.indexOf("waitForIdle")).toBeGreaterThan(order.indexOf("retry"));
		expect(order.indexOf("waitForIdle")).toBeLessThan(order.indexOf("prompt:next question"));
	});

	// A `/retry`'s result is its attempt's own end, never a reply found in the session.
	const served = failure();
	it.each([
		{
			// Removing a failed turn that an earlier reply carried leaves a copy of that reply, which the attempt never
			// settled.
			label: "settles no reply and leaves a copy of an earlier reply",
			live: [earlier(), served],
			initialMessage: undefined,
			retried: served,
			rewrite: (messages: AgentMessage[]) => {
				messages.pop();
				messages.push({ ...(messages.at(-1) as AgentMessage) });
			},
			end: { kind: "none" } as RetryEnd,
			code: 1,
			out: undefined,
			err: "named model failed",
		},
		{
			label: "serves a failure only the saved transcript holds and settles no reply",
			live: [earlier()],
			initialMessage: undefined,
			retried: failure("saved transcript provider error"),
			rewrite: () => {},
			end: { kind: "none" } as RetryEnd,
			code: 1,
			out: undefined,
			err: "saved transcript provider error",
		},
		{
			label: "is cut by --max-time before the model replies",
			live: [earlier(), served],
			initialMessage: undefined,
			retried: served,
			rewrite: (messages: AgentMessage[]) => {
				messages.pop();
			},
			end: { kind: "none" } as RetryEnd,
			code: 1,
			out: undefined,
			err: "named model failed",
		},
		{
			label: "answers a prompt that failed in this run",
			live: [],
			initialMessage: "hello",
			retried: served,
			rewrite: (messages: AgentMessage[]) => {
				messages.push(assistantText("RETRIED ANSWER"));
			},
			end: { kind: "reply", reply: assistantText("RETRIED ANSWER") } as RetryEnd,
			code: 0,
			out: "RETRIED ANSWER",
			err: undefined,
		},
	])(
		"takes the result of a /retry that $label from its attempt",
		async ({ live, initialMessage, retried, rewrite, end, code, out, err }) => {
			const session = fakePrintSession(
				{
					retryWithOutcome: vi.fn(async () => {
						rewrite(session.state.messages);
						return { retried, ended: Promise.resolve(end) };
					}),
				},
				failure(),
			);
			session.state.messages.push(...live);
			expect(
				await runPrintMode(session, { mode: "text", initialMessage, messages: ["/retry"], holdsOneModel: true }),
			).toBe(code);
			if (out) expect(stdio.out()).toContain(out);
			else expect(stdio.out()).not.toContain("EARLIER ANSWER");
			if (err) expect(stdio.err()).toContain(err);
			else expect(stdio.err()).not.toContain("Error:");
		},
	);

	it("keeps a failed retry reply the result when a turn the retry did not ask for answers after it", async () => {
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const emit = (event: unknown): void => {
			for (const listener of listeners) listener(event as AgentSessionEvent);
		};
		const retriedFailure = failure("retried model failed");
		const hookAnswer = assistantText("HOOK TURN ANSWER");
		const session = fakePrintSession({
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => {};
			},
			retryWithOutcome: vi.fn(async () => {
				const servedAgain = session.state.messages.pop();
				// The attempt fails again, then a `session_stop` continuation's turn answers the hook.
				emit({ type: "message_end", message: retriedFailure });
				emit({
					type: "message_start",
					message: {
						role: "custom",
						customType: "session-stop-continuation",
						content: "Try again.",
						timestamp: 1,
					},
				});
				emit({ type: "message_end", message: hookAnswer });
				session.state.messages.push(retriedFailure, hookAnswer);
				return { retried: servedAgain, ended: Promise.resolve<RetryEnd>({ kind: "reply", reply: hookAnswer }) };
			}),
		});
		session.state.messages.push(failure());
		expect(await runPrintMode(session, { mode: "text", messages: ["/retry"], holdsOneModel: true })).toBe(1);
		expect(stdio.out()).not.toContain("HOOK TURN ANSWER");
		expect(stdio.err()).toContain("retried model failed");
	});

	it("leaves the retried failure the result, not an earlier answer, when --max-time cuts the retry before a reply", async () => {
		const model = createMockModel({ responses: [{ content: ["TOO LATE"] }] });
		await using fixture = await mockModelSession(model, {
			settings: { "compaction.enabled": false, "retry.enabled": false },
			deadline: Date.now() - 1,
		});
		fixture.session.agent.replaceMessages([
			{ role: "user", content: "first", timestamp: 1 },
			earlier(),
			{ role: "user", content: "second", timestamp: 2 },
			failure(),
		]);
		expect(await runPrintMode(fixture.session, { mode: "text", messages: ["/retry"], holdsOneModel: true })).toBe(1);
		expect(model.calls).toHaveLength(0);
		expect(stdio.out()).not.toContain("EARLIER ANSWER");
		expect(stdio.err()).toContain("named model failed");
	});

	it("leaves /stats undispatched so its literal text reaches the model", async () => {
		const { session, spies } = createMockSession();
		expect(await runPrintMode(session, { mode: "text", messages: ["/stats"] })).toBe(0);
		expect(spies.prompt).toHaveBeenCalledTimes(1);
		expect(spies.prompt.mock.calls[0]?.[0]).toBe("/stats");
		expect(spies.retryWithOutcome).not.toHaveBeenCalled();
	});
});
