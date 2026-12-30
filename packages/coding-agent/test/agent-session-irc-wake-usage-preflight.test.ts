import { describe, expect, it, vi } from "bun:test";
import type { ModelUsageHealth } from "@oh-my-pi/pi-ai";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { account, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const FAIL_CLOSED = { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" };

function usageHealthReport(reserve: boolean): ModelUsageHealth {
	const state = reserve ? "reserve" : "healthy";
	return { state, accounts: [account(1, state, { remainingFraction: reserve ? 0.05 : 0.8 })] };
}

function ircMessage(id: string, body: string): IrcMessage {
	return { id, from: "Peer", to: "Main", body, ts: Date.now() };
}

describe("IRC wake usage preflight", () => {
	const h = useRetryFallbackHarness();

	it("checks the next IRC wake's first request afresh when the wake before it ended before the request its check was for", async () => {
		let reserve = false;
		const health = vi.spyOn(h.authStorage.health, "model").mockImplementation(async () => usageHealthReport(reserve));
		const { session, agent, requested } = h.fallback({ settings: FAIL_CLOSED });
		// Registered after the session's own hook, so it runs once the session's usage check of the steer passed: the
		// first time, it ends the run before the request that check was for.
		let endRun = true;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			if (!endRun) return;
			endRun = false;
			agent.replaceQueues([], []);
			throw new Error("run ended before its request");
		});
		agent.steer({ role: "user", content: [{ type: "text", text: "a steer the first wake checks" }], timestamp: 1 });

		await session.deliverIrcMessage(ircMessage("irc-ends-before-request", "ping"));
		await session.waitForIdle();
		expect({ ended: !endRun, checks: health.mock.calls.length, requested: [...requested] }).toEqual({
			ended: true,
			checks: 1,
			requested: [],
		});

		// The model now reads reserve under the fail-closed policy: the next wake's request must be checked, not sent on
		// the check of the run that ended.
		reserve = true;
		await session.deliverIrcMessage(ircMessage("irc-after-ended-wake", "ping again"));
		await session.waitForIdle();

		expect(health.mock.calls.length).toBe(2);
		expect(requested).toEqual([]);
	});
});
