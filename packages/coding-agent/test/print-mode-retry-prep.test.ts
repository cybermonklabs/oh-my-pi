/**
 * Print-mode dispatched builtins that schedule model turns:
 * - `/retry` gets promptTurn's pre-turn prep (MCP readiness binding and the strict
 *   `OMP_MCP_REQUIRE_READY` gate) BEFORE `session.retry()` schedules the continuation,
 *   and holds the dispatch open until the retried turn streams.
 * - `/stats` stays undispatched (its dashboard server cannot outlive a one-shot run).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { assistantText, type CapturedStdio, captureStdio, fakePrintSession } from "./helpers/ucodingagen17";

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
		retry: vi.fn(async () => {
			order.push("retry");
			return true;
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

	it("refuses a /retry under the strict gate before session.retry() schedules the continuation", async () => {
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
		expect(spies.retry).not.toHaveBeenCalled();
		expect(spies.prompt).not.toHaveBeenCalled();
	});

	it("holds the /retry dispatch open until the retried turn streams", async () => {
		const { session, spies, order } = createMockSession();
		expect(await runPrintMode(session, { mode: "text", messages: ["/retry", "next question"] })).toBe(0);
		expect(spies.retry).toHaveBeenCalledTimes(1);
		expect(order.indexOf("waitForIdle")).toBeGreaterThan(order.indexOf("retry"));
		expect(order.indexOf("waitForIdle")).toBeLessThan(order.indexOf("prompt:next question"));
	});

	// A `/retry` result is read from the session, as before the failed-prompt latch: a retry that leaves a copy of an
	// earlier reply, a retry that adds no reply (a replayed `yield`, a failure only the saved transcript held), and a
	// retry of a prompt that failed in this run.
	const earlier = () => assistantText("EARLIER ANSWER");
	const failure = () => assistantText("", { stopReason: "error", errorMessage: "named model failed" });
	it.each([
		{
			label: "leaves a copy of an earlier reply",
			live: [earlier(), failure()],
			initialMessage: undefined,
			retried: (messages: unknown[]) => {
				messages.pop();
				messages.push({ ...(messages.at(-1) as object) });
			},
			expected: "EARLIER ANSWER",
		},
		{
			label: "adds no reply",
			live: [earlier()],
			initialMessage: undefined,
			retried: () => {},
			expected: "EARLIER ANSWER",
		},
		{
			label: "answers a prompt that failed in this run",
			live: [],
			initialMessage: "hello",
			retried: (messages: unknown[]) => messages.push(assistantText("RETRIED ANSWER")),
			expected: "RETRIED ANSWER",
		},
	])("reads a /retry that $label from the session", async ({ live, initialMessage, retried, expected }) => {
		const session = fakePrintSession(
			{
				retry: vi.fn(async () => {
					retried(session.state.messages);
					return true;
				}),
			},
			failure(),
		);
		session.state.messages.push(...live);
		expect(await runPrintMode(session, { mode: "text", initialMessage, messages: ["/retry"] })).toBe(0);
		expect(stdio.out()).toContain(expected);
		expect(stdio.err()).not.toContain("Error:");
	});

	it("leaves /stats undispatched so its literal text reaches the model", async () => {
		const { session, spies } = createMockSession();
		expect(await runPrintMode(session, { mode: "text", messages: ["/stats"] })).toBe(0);
		expect(spies.prompt).toHaveBeenCalledTimes(1);
		expect(spies.prompt.mock.calls[0]?.[0]).toBe("/stats");
		expect(spies.retry).not.toHaveBeenCalled();
	});
});
