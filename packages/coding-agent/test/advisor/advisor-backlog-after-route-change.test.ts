/**
 * The advisor drops a batch after three failed requests, and the turns it
 * carried leave the backlog with it, waking whoever waits for the advisor to
 * catch up. The drop after the host routed the batch around a failed model is
 * the same drop.
 */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type AdvisorAgent, AdvisorRuntime } from "../../src/advisor";

/** Poll until the drain loop reaches the asserted state (a failing advisor releases its waiters at once). */
async function settleUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Advisor did not settle within ${timeoutMs}ms`);
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

const primaryTurn = (): AgentMessage[] => [
	{ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: 1 } as AgentMessage,
];

/**
 * An advisor agent whose every request fails. From request `hang.from` on, the
 * request never settles instead, so the batch stays in flight.
 */
function failingAgent(hang?: { from: number; until: Promise<void> }): {
	agent: AdvisorAgent;
	requests: () => number;
} {
	let requests = 0;
	const state: { messages: AgentMessage[]; error?: string } = { messages: [] };
	const agent: AdvisorAgent = {
		prompt: async () => {
			requests++;
			if (hang && requests >= hang.from) {
				await hang.until;
				return;
			}
			state.error = "Rate limit reached for this model";
			state.messages.push({
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: state.error,
				timestamp: requests + 1,
			} as unknown as AgentMessage);
		},
		abort: () => {},
		reset: () => {},
		rollbackTo: count => {
			state.messages.length = count;
			state.error = undefined;
		},
		state,
	};
	return { agent, requests: () => requests };
}

describe("the advisor's backlog after a batch is dropped", () => {
	it("wakes a waiter when it drops a batch the host routed to another model three times", async () => {
		const { agent, requests } = failingAgent();
		const messages = primaryTurn();
		const runtime = new AdvisorRuntime(
			agent,
			{
				snapshotMessages: () => messages,
				// Every failure moves the batch to another route, as a fallback chain does.
				onTurnError: () => "switched",
			},
			0,
		);

		runtime.onTurnEnd(messages);
		// A waiter already waiting when the drop happens, as the headless drain is:
		// the drop must settle it, not leave it to its deadline.
		const caughtUp = runtime.waitForCatchup(5_000, 1, undefined, { waitThroughRecovery: true });
		await settleUntil(() => requests() >= 3);

		expect(await caughtUp).toBe(true);
		expect(runtime.backlog).toBe(0);
		runtime.dispose();
	}, 10_000);

	// Control: only the drop takes the turns out. A subtraction on every failed
	// request would reach 0 here, because the same turn would be counted twice.
	it("keeps the turn of a batch still running after two failed requests", async () => {
		const hang = { from: 3, until: Promise.withResolvers<void>() };
		const { agent, requests } = failingAgent({ from: hang.from, until: hang.until.promise });
		const messages = primaryTurn();
		const runtime = new AdvisorRuntime(agent, { snapshotMessages: () => messages, onTurnError: () => "switched" }, 0);

		runtime.onTurnEnd(messages);
		await settleUntil(() => requests() === 3);

		expect(runtime.backlog).toBe(1);
		expect(await runtime.waitForCatchup(20, 1)).toBe(false);
		hang.until.resolve();
		runtime.dispose();
	}, 10_000);

	// The host's failure notice can reset the runtime and queue a turn of its
	// own while the drop runs. That turn belongs to the new epoch, so the
	// dropped batch must not take it out of the backlog.
	it("leaves a turn queued by a reset during the drop in the backlog", async () => {
		const hang = { from: 4, until: Promise.withResolvers<void>() };
		const { agent, requests } = failingAgent({ from: hang.from, until: hang.until.promise });
		const messages = primaryTurn();
		let notices = 0;
		const runtime: AdvisorRuntime = new AdvisorRuntime(
			agent,
			{
				snapshotMessages: () => messages,
				onTurnError: () => "switched",
				notifyFailure: () => {
					if (++notices > 1) return;
					runtime.reset("test-reset");
					runtime.onTurnEnd(messages);
				},
			},
			0,
		);

		runtime.onTurnEnd(messages);
		await settleUntil(() => requests() >= hang.from);

		// The turn the reset queued is still running, so it is still owed.
		expect(runtime.backlog).toBe(1);
		expect(await runtime.waitForCatchup(20, 1)).toBe(false);
		hang.until.resolve();
		runtime.dispose();
	}, 10_000);

	// Control: a batch the advisor is still working on keeps its turn.
	it("keeps the turns of a batch that is still running", async () => {
		const hang = { from: 1, until: Promise.withResolvers<void>() };
		const { agent, requests } = failingAgent({ from: hang.from, until: hang.until.promise });
		const messages = primaryTurn();
		const runtime = new AdvisorRuntime(agent, { snapshotMessages: () => messages, onTurnError: () => "switched" }, 0);

		runtime.onTurnEnd(messages);
		await settleUntil(() => requests() === 1);

		expect(runtime.backlog).toBe(1);
		expect(await runtime.waitForCatchup(20, 1)).toBe(false);
		hang.until.resolve();
		runtime.dispose();
	}, 10_000);
});
