/**
 * A session's refusal while a transition changes its conversation (`transitionRefusalReason`, the reason
 * `AgentSession.deliverIrcMessage` and `AgentSession.holdIrcMessages` give) is one that the senders that send again
 * after a refused change read as such (`isInstanceChangedRefusal`: the owner report, its lost-report notice and the
 * wake relay), on the live path and on the held path (the bus holds earlier messages for the name after a route
 * stop, and a send is written to the transcript as held). A refusal for another reason is not. The builder and the
 * recogniser share their text, so a change to one that the other does not follow fails here.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { IrcBus, isInstanceChangedRefusal, transitionRefusalReason } from "../src/irc/bus";
import { AgentRegistry } from "../src/registry/agent-registry";
import type { AgentSession } from "../src/session/agent-session";
import type { IrcHoldOutcome, IrcSessionDelivery } from "../src/session/session-instance";
import { createSessionDefaults } from "./helpers/session-defaults";

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** The receipt of a send to `Owner`, whose session answers every delivery with `delivery`. */
async function receiptFor(delivery: IrcSessionDelivery) {
	const session = {
		...createSessionDefaults(),
		instanceId: "owner-instance",
		isStreaming: true,
		runStartedAt: 0,
		hasQueuedIrcFrom: () => false,
		deliverIrcMessage: async (_msg: IrcMessage) => delivery,
	} as unknown as AgentSession;
	AgentRegistry.global().register({ id: "Owner", displayName: "Owner", kind: "main", session, status: "running" });
	return IrcBus.global().send({ from: "Reporter", to: "Owner", body: "a report" });
}

it.each(["a /new", "a /clear", "a branch", "a /btw promotion", "a switch to another session"])(
	"reads the refusal of a session that runs %s as one a send again can get past",
	async transition => {
		const receipt = await receiptFor({ refused: transitionRefusalReason(transition) });
		// Plain reads only: bun's toMatchObject puts its asymmetric matchers into the object it reads.
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain(transitionRefusalReason(transition));
		expect(isInstanceChangedRefusal(receipt)).toBe(true);
	},
);

it("reads a refusal for a missing reset boundary as one a send again cannot get past", async () => {
	const receipt = await receiptFor({
		refused:
			"its last /clear could not write its reset boundary to the transcript, so it accepts no peer message until it leaves that conversation (/new, /resume) or a later /clear writes its boundary. Nothing was delivered; send it again then.",
	});
	expect(receipt.outcome).toBe("failed");
	expect(isInstanceChangedRefusal(receipt)).toBe(false);
});

it("reads the refusal of a session that is not the instance addressed as one a send again can get past", async () => {
	const receipt = await receiptFor("refused");
	expect(receipt.outcome).toBe("failed");
	expect(isInstanceChangedRefusal(receipt)).toBe(true);
});

it("reads a delivered message as no refusal", async () => {
	expect(isInstanceChangedRefusal(await receiptFor("injected"))).toBe(false);
});

/**
 * The receipt of a send to `Owner`, idle, while the bus holds an earlier message for it: the send goes to the
 * session's held write, which answers `hold`.
 */
async function heldReceiptFor(hold: IrcHoldOutcome) {
	const session = {
		...createSessionDefaults(),
		instanceId: "owner-instance",
		isStreaming: false,
		runStartedAt: 0,
		sessionManager: { getSessionId: () => "owner-conversation" },
		hasQueuedIrcFrom: () => false,
		deliverIrcMessage: async (_msg: IrcMessage) => "injected" as const,
		holdIrcMessages: async () => hold,
	} as unknown as AgentSession;
	AgentRegistry.global().register({ id: "Owner", displayName: "Owner", kind: "main", session, status: "idle" });
	IrcBus.global().holdUndelivered(
		"Owner",
		[{ id: "earlier", from: "Planter", to: "Owner", body: "an earlier message", ts: Date.now() }],
		{ retryAtMs: Date.now() + 60_000, reason: "model cooling (test)", conversation: "owner-conversation" },
	);
	return IrcBus.global().send({ from: "Reporter", to: "Owner", body: "a report", wakeRelay: true });
}

it.each(["a /new", "a /clear", "a branch", "a /btw promotion", "a switch to another session"])(
	"reads a held write's refusal by a session that runs %s as one a send again can get past",
	async transition => {
		const receipt = await heldReceiptFor({ failed: transitionRefusalReason(transition) });
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain(transitionRefusalReason(transition));
		expect(isInstanceChangedRefusal(receipt)).toBe(true);
	},
);

it("reads a held write's refusal for a missing reset boundary as one a send again cannot get past", async () => {
	const receipt = await heldReceiptFor({
		failed:
			"its last /clear could not write its reset boundary to the transcript, so it accepts no peer message until it leaves that conversation (/new, /resume) or a later /clear writes its boundary. Nothing was delivered; send it again then.",
	});
	expect(receipt.outcome).toBe("failed");
	expect(isInstanceChangedRefusal(receipt)).toBe(false);
});

it("reads a held write the session kept as no refusal", async () => {
	const receipt = await heldReceiptFor("held");
	expect(receipt.outcome).toBe("held");
	expect(isInstanceChangedRefusal(receipt)).toBe(false);
});
