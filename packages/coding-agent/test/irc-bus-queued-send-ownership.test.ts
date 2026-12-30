/**
 * What a queued reply answers: the run that queued it, and the recipient conversation its sender addressed it to
 * (`IrcBus.repliesSince`), read in one step with what that run sent. A reply counts as queued or as sent, never as
 * both, and a leg still being probed as an alias holds up ordering only while it is in flight.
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

it("counts a queued reply for the conversation its sender addressed it to, not a later holder of the name", async () => {
	// If this regresses, a wake turn whose own run queued a reply to the parent conversation it was answering
	// reads a reply addressed to the parent's replacement as that conversation's answer, and a report-less wake
	// completes the job of a conversation it never answered.
	const bus = IrcBus.global();
	hold("conversation-A");
	const settled = Promise.withResolvers<void>();
	bus.trackQueuedSend(SENDER, [RECIPIENT], settled.promise, {
		run: RUN,
		toInstances: { [RECIPIENT]: "conversation-A" },
	});
	// A leg its sender could not address answers nobody, whoever holds the name later.
	bus.trackQueuedSend(SENDER, ["Nobody"], settled.promise, { run: { ...RUN, run: 2 } });
	// The name moves to another conversation while the reply is still in the queue.
	hold("conversation-B");
	try {
		expect({
			addressed: bus.repliesSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-A").queued,
			replacement: bus.repliesSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-B").queued,
			byName: bus.repliesSince(SENDER, RECIPIENT, 0, RUN.sessionKey).queued,
			otherSession: bus.repliesSince(SENDER, RECIPIENT, 0, "another-session", "conversation-A").queued,
			unaddressed: bus.repliesSince(SENDER, "Nobody", 0, RUN.sessionKey).queued,
		}).toEqual({
			addressed: [RUN.run],
			replacement: [],
			byName: [RUN.run],
			otherSession: [],
			unaddressed: [],
		});
	} finally {
		settled.resolve();
	}
});

it("takes a leg's address only from the send's own entry for that name, not from an inherited property", () => {
	// If this regresses, a send to an agent named like an object property ("constructor", "toString") whose
	// address the sender never captured reads the inherited value as its address, and that leg counts as a reply
	// queued for the recipient although it answers nobody.
	const bus = IrcBus.global();
	const settled = Promise.withResolvers<void>();
	try {
		for (const [index, target] of ["constructor", "toString", "hasOwnProperty", "__proto__"].entries()) {
			const run = { ...RUN, run: index + 1 };
			bus.trackQueuedSend(SENDER, [target], settled.promise, { run, toInstances: {} });
			expect(bus.repliesSince(SENDER, target, 0, RUN.sessionKey).queued).toEqual([]);
			// The control: the same leg with an address of its own counts for that address.
			bus.trackQueuedSend(SENDER, [target], settled.promise, { run, toInstances: { [target]: "addressed" } });
			expect(bus.repliesSince(SENDER, target, 0, RUN.sessionKey, "addressed").queued).toEqual([run.run]);
		}
	} finally {
		settled.resolve();
	}
});

it("ends the ordering wait of a leg whose alias never resolved when that leg ends", async () => {
	// If this regresses, a peer relay waits behind a settled leg for an alias probe that may never answer.
	const bus = IrcBus.global();
	hold("conversation-A");
	AgentRegistry.global().register({
		id: RECIPIENT,
		displayName: RECIPIENT,
		kind: "sub",
		status: "idle",
		sessionFile: "/tmp/root/Alias.jsonl",
		session: { ...createSessionDefaults(), instanceId: "conversation-A" } as unknown as AgentSession,
	});
	const settled = Promise.withResolvers<void>();
	const probing = Promise.withResolvers<void>();
	// The probe of this leg's name never answers: only the leg's own end can end the wait.
	bus.trackQueuedSend(SENDER, ["Alias"], settled.promise, {
		run: RUN,
		sessionFileHint: "/tmp/root/Sender.jsonl",
		lookupRoot: () => {
			probing.resolve();
			return new Promise<string>(() => {});
		},
	});
	const waits = bus.pendingReplyDeliveries(SENDER, RECIPIENT, 0);
	expect(waits).toHaveLength(1);
	await probing.promise;
	// A leg still in flight, with its recipient unknown, holds ordering and answers nobody.
	expect(bus.repliesSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-A").queued).toEqual([]);
	settled.resolve();
	// The wait must end with the leg; if it waits for the probe, this await never returns and the row times out.
	await waits[0];
	expect(bus.pendingReplyDeliveries(SENDER, RECIPIENT, 0)).toHaveLength(0);
});

it("counts a reply as pending or as sent, never as both", async () => {
	// If this regresses, one reserved leg answers both halves of `repliesSince` between its receipt and its job
	// settling, so a wake turn's relay reads one reply as two.
	const bus = IrcBus.global();
	hold("conversation-A");
	const release = bus.holdSentMarks(SENDER);
	const settled = Promise.withResolvers<void>();
	const sequence = bus.trackQueuedSend(SENDER, [RECIPIENT], settled.promise, {
		run: RUN,
		toInstances: { [RECIPIENT]: "conversation-A" },
	});
	try {
		const queuedOnly = bus.repliesSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-A");
		const receipt = await bus.send({
			from: SENDER,
			to: RECIPIENT,
			body: "the reply",
			sequence,
			run: RUN,
			toInstance: "conversation-A",
		});
		expect(receipt.outcome).not.toBe("failed");
		// The job that owns the reservation has not settled: the leg is still in the queue table.
		expect({
			queuedOnly,
			// After the receipt, and before the reservation closes.
			delivered: bus.repliesSince(SENDER, RECIPIENT, 0, RUN.sessionKey, "conversation-A"),
		}).toEqual({
			queuedOnly: { queued: [RUN.run], sent: [] },
			delivered: { queued: [], sent: [RUN.run] },
		});
	} finally {
		settled.resolve();
		release();
	}
});
