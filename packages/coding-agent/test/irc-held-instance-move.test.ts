/**
 * A finished subagent that a peer messages twice while every route cools past `retry.maxDelayMs`: the first message
 * wakes a turn that ends on the `model_cooldown` route stop and sends nothing, and the second reaches it while that
 * turn runs. The session hands both back to the IRC bus with the stop's end, so it owes them no turn
 * (`ircWakesPending`) and the lifecycle can park it during the cooldown; the bus delivers them again once the route
 * can serve, and one request answers each.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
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

/** The input a request answers: its messages after the conversation's last answer. */
function newInput(request: RouteRequest): unknown[] {
	const messages = request.context.messages;
	return messages.slice(messages.findLastIndex(message => message.role === "assistant") + 1);
}

/** How many requests answer `text`: carry it in the input they answer. */
const answers = (requests: readonly RouteRequest[], text: string): number =>
	requests.filter(request => mentions(newInput(request), text) > 0).length;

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
			second = live.deliverIrcMessage({
				id: "m2",
				from: PEER_ID,
				to: AGENT_ID,
				body: SECOND,
				ts: Date.now(),
				toInstance: live.instanceId,
				fromInstance: "original-sender-instance",
			});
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

	it("goes back to the bus, so the subagent owes it no turn, and gets one answer once the cooldown ends", async () => {
		// If this regresses, the session keeps the message queued behind the stop with nothing to wake it when the
		// cooldown ends: it owes a turn for good, and the lifecycle's idle timer never parks it.
		const { live, requests, cooldownEnd } = await strandSecondMessage();

		expect(live.ircWakesPending).toBe(false);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);

		// The bus's timer at the stop's end: a cleared cooldown alone does not send the message again.
		rows.registry.clearSuppressedSelectors();
		clockAt(cooldownEnd + 1);
		bus.deliverHeld(AGENT_ID);
		await waitFor(
			"the answer after the cooldown",
			() => !bus.hasPendingDeliveries(AGENT_ID) && requests.some(request => requestText(request).includes(SECOND)),
		);
		await live.waitForIdle();

		// The bus delivers the waking message and the queued one again, and one request answers each. The model reads
		// each once; the transcript keeps the hand-back's record and the delivery's.
		expect([answers(requests, FIRST), answers(requests, SECOND)]).toEqual([1, 1]);
		expect(requests.every(request => mentions(newInput(request), SECOND) <= 1)).toBe(true);
		expect(mentions(requests.at(-1)!.context.messages, FIRST)).toBe(1);
		expect(mentions(requests.at(-1)!.context.messages, SECOND)).toBe(1);
		expect(mentions(live.agent.state.messages, SECOND)).toBe(2);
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

		// The later message's turn found the route, and the held ones followed it. The model reads each once; the
		// transcript keeps the hand-back's record and the delivery's.
		expect(requestText(requests[0]).includes(THIRD)).toBe(true);
		expect(requestText(requests[0]).includes(SECOND)).toBe(false);
		expect([answers(requests, FIRST), answers(requests, SECOND), answers(requests, THIRD)]).toEqual([1, 1, 1]);
		const transcript = live.agent.state.messages;
		expect(mentions(transcript, SECOND)).toBe(2);
		expect(mentions(transcript, THIRD)).toBe(1);
		const delivery = (text: string): number =>
			transcript.findLastIndex(message => JSON.stringify(message).includes(text));
		expect(delivery(THIRD)).toBeLessThan(delivery(SECOND));
		expect(mentions(requests.at(-1)!.context.messages, SECOND)).toBe(1);
	});

	it("does not replay a held message into a replacement transcript under the same registered ID", async () => {
		const { live, cooldownEnd } = await strandSecondMessage();
		const registry = AgentRegistry.global();
		const replacement = rows.session({
			model: rows.sol,
			answer: () => OK,
			extra: { agentId: AGENT_ID, agentKind: "sub" },
		});
		expect(live.instanceId).toBeString();
		expect(replacement.live.instanceId).not.toBe(live.instanceId);
		expect(registry.attachSession(AGENT_ID, replacement.live, "/different/journal.jsonl", live)).toBe(true);
		// A normal send stamped for the outgoing conversation must fail on this same replacement.
		const stale = await bus.send({
			from: PEER_ID,
			to: AGENT_ID,
			toInstance: live.instanceId,
			body: "must be refused",
		});
		expect(stale.outcome).toBe("failed");
		const delivered = vi.spyOn(replacement.live, "deliverIrcMessage");
		// The bus's timer at the stop's end, with the route serving again: what it held is the old conversation's.
		rows.registry.clearSuppressedSelectors();
		clockAt(cooldownEnd + 1);
		bus.deliverHeld(AGENT_ID);
		await waitFor("the held message's disposition", () => !bus.hasPendingDeliveries(AGENT_ID));
		await replacement.live.waitForIdle();
		expect(delivered).not.toHaveBeenCalled();
		expect(replacement.requests.map(requestText).map(text => text.includes(SECOND))).toEqual([]);
	});
});
