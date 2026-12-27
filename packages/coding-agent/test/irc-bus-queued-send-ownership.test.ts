/**
 * What a queued reply answers: the run that queued it, and the recipient conversation it was addressed to
 * (`IrcBus.pendingReplyRunsSince`), read the way a wake turn's relay reads a sent one. A reply counts as pending
 * or as sent, never as both.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createSessionDefaults } from "./helpers/session-defaults";

const SENDER = "Peer";
const RECIPIENT = "Worker";
const RUN = { sessionKey: "peer-session", run: 1 };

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

/** Registers `RECIPIENT` as a live agent of conversation `instanceId`, replacing whoever held the name. */
function hold(instanceId: string): void {
	AgentRegistry.global().register({
		id: RECIPIENT,
		displayName: RECIPIENT,
		kind: "sub",
		status: "idle",
		session: {
			...createSessionDefaults(),
			instanceId,
			deliverIrcMessage: async () => "injected" as const,
		} as unknown as AgentSession,
	});
}

it("counts a queued reply for the conversation it was addressed to, not a later holder of the name", async () => {
	// If this regresses, a wake turn whose own run queued a reply to the parent conversation it was answering
	// reads a reply addressed to the parent's replacement as that conversation's answer, and a report-less wake
	// completes the job of a conversation it never answered.
	const bus = IrcBus.global();
	hold("conversation-A");
	const settled = Promise.withResolvers<void>();
	bus.trackQueuedSend(SENDER, [RECIPIENT], settled.promise, { run: RUN });
	// The name moves to another conversation while the reply is still in the queue.
	hold("conversation-B");
	try {
		expect({
			addressed: bus.pendingReplyRunsSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-A"),
			replacement: bus.pendingReplyRunsSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-B"),
			byName: bus.pendingReplyRunsSince(SENDER, RECIPIENT, 0, RUN.sessionKey),
			otherSession: bus.pendingReplyRunsSince(SENDER, RECIPIENT, 0, "another-session", "conversation-A"),
		}).toEqual({
			addressed: [RUN.run],
			replacement: [],
			byName: [RUN.run],
			otherSession: [],
		});
	} finally {
		settled.resolve();
	}
});

it("counts a reply as pending or as sent, never as both", async () => {
	// If this regresses, one reserved leg answers both `pendingReplyRunsSince` and `sentRunsSince` between its
	// receipt and its job settling, so a wake turn's relay reads one reply as two.
	const bus = IrcBus.global();
	hold("conversation-A");
	const release = bus.holdSentMarks(SENDER);
	const settled = Promise.withResolvers<void>();
	const sequence = bus.trackQueuedSend(SENDER, [RECIPIENT], settled.promise, { run: RUN });
	try {
		const queuedOnly = {
			pending: bus.pendingReplyRunsSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-A"),
			sent: bus.sentRunsSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-A"),
		};
		const receipt = await bus.send({ from: SENDER, to: RECIPIENT, body: "the reply", sequence, run: RUN });
		expect(receipt.outcome).not.toBe("failed");
		// The job that owns the reservation has not settled: the leg is still in the queue table.
		expect({
			queuedOnly,
			// After the receipt, and before the reservation closes.
			pending: bus.pendingReplyRunsSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-A"),
			sent: bus.sentRunsSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-A"),
		}).toEqual({
			queuedOnly: { pending: [RUN.run], sent: [] },
			pending: [],
			sent: [RUN.run],
		});
	} finally {
		settled.resolve();
		release();
	}
});
