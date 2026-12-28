/**
 * A finished subagent that a peer messages twice while every route cools past `retry.maxDelayMs`: the first message
 * wakes a turn that ends on the `model_cooldown` route stop and sends nothing, and the second reaches it while that
 * turn runs. The session hands the second back to the IRC bus with the stop's end, so it owes it no turn
 * (`ircWakesPending`) and the lifecycle can park it during the cooldown; the bus delivers it again once the route can
 * serve, and one turn answers it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	clockAt,
	lastRouteStopOf,
	OK,
	type RouteRequest,
	requestText,
	SOL_ROUTE,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "stranded-irc-cooldown-handback" });

const AGENT_ID = "CooledSub";
const PEER_ID = "Peer";
const FIRST = "FIRST-PEER-QUESTION";
const SECOND = "SECOND-PEER-QUESTION";
const THIRD = "THIRD-PEER-QUESTION";
/** Past `retry.maxDelayMs` (50 ms here): a run that meets it ends on the route stop and sends nothing. */
const COOLDOWN_MS = 60 * 60_000;

/** How many of `messages` carry `text`. */
const mentions = (messages: readonly unknown[], text: string): number =>
	messages.filter(message => JSON.stringify(message).includes(text)).length;

async function waitFor(what: string, done: () => boolean): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`${what} did not happen within 10 s`);
		await Bun.sleep(5);
	}
}

describe("a finished subagent's peer message that a cooling wake turn left queued", () => {
	let bus: IrcBus;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		bus = IrcBus.global() as IrcBus;
	});

	afterEach(() => {
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/**
	 * The subagent, idle and registered under its parent, its route cooling; the peer's two messages at once, so the
	 * second reaches it while the wake turn the first started runs; returns once that turn ended on its route stop.
	 */
	async function strandSecondMessage(): Promise<{
		live: AgentSession;
		requests: RouteRequest[];
		cooldownEnd: number;
	}> {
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
		const cooldownEnd = Date.now() + COOLDOWN_MS;
		rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd, "error: 429 rate limited");

		// The second message reaches the subagent while the wake turn the first started runs: the agent emits its
		// start to listeners while it streams, so the bridge queues the message as an interrupt.
		let second: Promise<unknown> | undefined;
		const unsubscribe = live.agent.subscribe(event => {
			if (event.type !== "agent_start" || second) return;
			second = live.deliverIrcMessage({ id: "m2", from: PEER_ID, to: AGENT_ID, body: SECOND, ts: Date.now() });
		});
		try {
			expect(
				await live.deliverIrcMessage({ id: "m1", from: PEER_ID, to: AGENT_ID, body: FIRST, ts: Date.now() }),
			).toBe("woken");
			await waitFor("the wake turn's route stop", () => lastRouteStopOf(live) !== undefined);
		} finally {
			unsubscribe();
		}
		expect(await second).toBe("injected");
		await live.waitForIdle();
		expect(lastRouteStopOf(live)?.code).toBe("model_cooldown");
		expect(requests).toEqual([]);
		await waitFor("the hand-back of the queued message to the bus", () => bus.hasPendingDeliveries(AGENT_ID));
		return { live, requests, cooldownEnd };
	}

	it("goes back to the bus, so the subagent owes it no turn, and gets one answer once the cooldown is cleared", async () => {
		// If this regresses, the session keeps the message queued behind the stop with nothing to wake it when the
		// cooldown ends: it owes a turn for good, and the lifecycle's idle timer never parks it.
		const { live, requests } = await strandSecondMessage();

		expect(live.ircWakesPending).toBe(false);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);

		rows.registry.clearSuppressedSelectors();
		await waitFor(
			"the answer after the cooldown",
			() => !bus.hasPendingDeliveries(AGENT_ID) && requests.some(request => requestText(request).includes(SECOND)),
		);
		await live.waitForIdle();

		// One turn answers it, and it is in the conversation once.
		expect(requests).toHaveLength(1);
		expect(mentions(requests[0]!.context.messages, SECOND)).toBe(1);
		expect(mentions(live.agent.state.messages, SECOND)).toBe(1);
		expect(live.ircWakesPending).toBe(false);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
	});

	it("is answered after a later message whose turn finds the route again before the bus's deadline", async () => {
		const { live, requests, cooldownEnd } = await strandSecondMessage();
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);

		// The route's cooldown ends by the clock; the bus's own timer, on real time, has not fired.
		clockAt(cooldownEnd + 1);
		await live.deliverIrcMessage({ id: "m3", from: PEER_ID, to: AGENT_ID, body: THIRD, ts: Date.now() });
		await waitFor(
			"the held message's answer",
			() => !bus.hasPendingDeliveries(AGENT_ID) && requests.some(request => requestText(request).includes(SECOND)),
		);
		await live.waitForIdle();

		// The later message's turn found the route, and the held one followed it, each in the conversation once.
		expect(requestText(requests[0]).includes(THIRD)).toBe(true);
		expect(requestText(requests[0]).includes(SECOND)).toBe(false);
		const transcript = live.agent.state.messages;
		expect(mentions(transcript, SECOND)).toBe(1);
		expect(mentions(transcript, THIRD)).toBe(1);
		const at = (text: string): number => transcript.findIndex(message => JSON.stringify(message).includes(text));
		expect(at(THIRD)).toBeLessThan(at(SECOND));
		expect(mentions(requests.at(-1)!.context.messages, SECOND)).toBe(1);
	});
});
