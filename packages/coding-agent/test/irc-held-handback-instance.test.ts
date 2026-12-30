/**
 * Each IRC message carries the session instance it came from (`fromInstance`), and the bridge keeps it in the record
 * so a wake relay answers that conversation only. A message a route-stopped subagent hands back to the bus, and the
 * bus delivers again, keeps it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { clockAt, lastRouteStopOf, OK, requestText, SOL_ROUTE, useRouteRows } from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "irc-held-handback-instance" });

const AGENT_ID = "CooledSub";
const PEER_ID = "Peer";
const FIRST = "FIRST-PEER-QUESTION";
const SECOND = "SECOND-PEER-QUESTION";
const INSTANCE = "peer-instance-A";

async function waitFor(what: string, done: () => boolean): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`${what} did not happen within 10 s`);
		await Bun.sleep(5);
	}
}

describe("a handed-back message keeps the instance it came from", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(() => {
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("keeps fromInstance through the hand-back and the redelivery", async () => {
		const bus = IrcBus.global() as IrcBus;
		const { live, requests } = rows.session({
			model: rows.sol,
			settings: { "retry.maxDelayMs": 50 },
			answer: () => OK,
			extra: { agentId: AGENT_ID, agentKind: "sub" },
		});
		const registry = AgentRegistry.global();
		registry.register({ id: "Main", displayName: "main", kind: "main", session: null, status: "parked" });
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "parked",
		});
		registry.register({ id: AGENT_ID, displayName: "sub", kind: "sub", parentId: "Main", session: live });
		registry.setStatus(AGENT_ID, "idle");
		const cooldownEnd = Date.now() + 60 * 60_000;
		rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd, "error: 429 rate limited");
		let second: Promise<unknown> | undefined;
		const unsubscribe = live.agent.subscribe(event => {
			if (event.type !== "agent_start" || second) return;
			second = live.deliverIrcMessage({
				id: "m2",
				from: PEER_ID,
				to: AGENT_ID,
				body: SECOND,
				ts: Date.now(),
				fromInstance: INSTANCE,
			} as Parameters<typeof live.deliverIrcMessage>[0]);
		});
		try {
			await live.deliverIrcMessage({
				id: "m1",
				from: PEER_ID,
				to: AGENT_ID,
				body: FIRST,
				ts: Date.now(),
				fromInstance: INSTANCE,
			} as Parameters<typeof live.deliverIrcMessage>[0]);
			await waitFor("the wake turn's route stop", () => lastRouteStopOf(live) !== undefined);
		} finally {
			unsubscribe();
		}
		expect(await second).toBe("injected");
		await live.waitForIdle();
		await waitFor("the hand-back", () => bus.hasPendingDeliveries(AGENT_ID));
		rows.registry.clearSuppressedSelectors();
		clockAt(cooldownEnd + 1);
		bus.deliverHeld(AGENT_ID);
		await waitFor(
			"the answer after the cooldown",
			() => !bus.hasPendingDeliveries(AGENT_ID) && requests.some(request => requestText(request).includes(SECOND)),
		);
		await live.waitForIdle();
		const record = (body: string) =>
			live.agent.state.messages.find(
				message =>
					message.role === "custom" &&
					message.customType === "irc:incoming" &&
					(message.details as { message?: string } | undefined)?.message === body,
			) as { details?: { fromInstance?: string } } | undefined;
		// Control: the message delivered directly keeps it.
		expect(record(FIRST)?.details?.fromInstance).toBe(INSTANCE);
		expect(record(SECOND)?.details?.fromInstance).toBe(INSTANCE);
	});
});
