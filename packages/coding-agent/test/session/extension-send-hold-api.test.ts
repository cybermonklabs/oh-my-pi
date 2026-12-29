import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import {
	EXTENSION_SEND_CANCEL_LOG,
	EXTENSION_SEND_HOLD_LOG,
	EXTENSION_SEND_HOLD_RELEASES,
	type ExtensionSend,
	ExtensionSendHolds,
} from "@oh-my-pi/pi-coding-agent/session/extension-send-holds";
import { logger } from "@oh-my-pi/pi-utils";

/**
 * The bookkeeping {@link ExtensionSendHolds} owes its callers, driven directly: one record per hold episode, a take
 * that ends an episode, a restore that opens a new one, and a send that is delivered or cancelled exactly once.
 * The session rows in `extension-send-holds.test.ts` drive the same API through `sendCustomMessage`.
 */
describe("extension send hold API", () => {
	let debug: Mock<typeof logger.debug>;
	let generation: number;
	let holds: ExtensionSendHolds;

	beforeEach(() => {
		debug = spyOn(logger, "debug");
		generation = 7;
		holds = new ExtensionSendHolds(() => ({
			instanceKey: "session-1",
			transcriptId: "transcript-1",
			transcriptFile: "/sessions/transcript-1.jsonl",
			sessionGeneration: generation,
		}));
	});

	afterEach(() => debug.mockRestore());

	type Fields = Record<string, unknown>;

	function records(message: string): Fields[] {
		return debug.mock.calls.filter(call => call[0] === message).map(call => (call[1] ?? {}) as Fields);
	}

	const held = (): Fields[] => records(EXTENSION_SEND_HOLD_LOG);
	const cancelled = (): Fields[] => records(EXTENSION_SEND_CANCEL_LOG);

	/** A send admitted to the current snapshot, with one record bound to it. */
	function admitted(): { send: ExtensionSend; record: object } {
		const send = holds.receive();
		holds.admit(send);
		const record = { role: "custom", customType: "ext-card" };
		holds.bind(send, record);
		return { send, record };
	}

	it("allocates one id per receive and finds a send by its send or its record", () => {
		const first = holds.receive();
		const second = holds.receive();
		expect(first.id).not.toBe(second.id);
		const record = {};
		holds.bind(first, record);
		expect(holds.of(first)).toBe(first);
		expect(holds.of(record)).toBe(first);
		expect(holds.of({})).toBeUndefined();
		expect(holds.of(undefined)).toBeUndefined();
	});

	it("logs the admission snapshot, not the session the send waits in", () => {
		const { send } = admitted();
		generation = 9;
		holds.park(send, "streaming", "turn-step-boundary");
		expect(held()).toEqual([
			{
				sendId: send.id,
				session: "session-1",
				transcript: "transcript-1",
				transcriptFile: "/sessions/transcript-1.jsonl",
				sessionGeneration: 7,
				reason: "streaming",
				release: "turn-step-boundary",
				releasedBy: EXTENSION_SEND_HOLD_RELEASES["turn-step-boundary"],
			},
		]);
	});

	it("logs a send parked before its admission against the session that received it", () => {
		const send = holds.receive();
		holds.park(send, "startup-extension-load", "startup-extension-load");
		expect(held()).toHaveLength(1);
		expect(held()[0]).toMatchObject({ transcript: "transcript-1", sessionGeneration: 7 });
	});

	it("reuses the episode a recheck finds, and opens a new one for another gate", () => {
		const { send } = admitted();
		holds.park(send, "streaming", "turn-step-boundary");
		holds.park(send, "streaming", "turn-step-boundary");
		expect(held()).toHaveLength(1);
		holds.park(send, "acp-client-owns-turns", "next-client-prompt");
		expect(held()).toHaveLength(2);
		expect(held()[1]).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt" });
	});

	it("opens a new episode when a take is restored, under the same reason, marked restored", () => {
		const { send, record } = admitted();
		holds.park(record, "streaming", "running-turn");
		holds.take(record);
		expect(held()).toHaveLength(1);
		holds.restore(record);
		expect(held()).toHaveLength(2);
		expect(held()[1]).toMatchObject({ reason: "streaming", release: "running-turn", restored: true });
		expect(held()[1]!.sendId).toBe(send.id);
	});

	it("a park after a take is a new episode, as a restore is", () => {
		const { record } = admitted();
		holds.park(record, "streaming", "running-turn");
		holds.take(record);
		holds.park(record, "streaming", "running-turn");
		expect(held()).toHaveLength(2);
	});

	it("restores nothing for a send that was never parked", () => {
		const { record } = admitted();
		holds.restore(record);
		expect(held()).toHaveLength(0);
	});

	it("a delivered send is out of the API: no later park, restore or cancellation touches it", () => {
		const { send, record } = admitted();
		holds.park(record, "streaming", "running-turn");
		holds.settle(record);
		expect(send.delivered).toBe(true);
		holds.park(record, "streaming", "running-turn");
		holds.restore(record);
		holds.cancel(record, "withdrawn");
		holds.cancelHeld("disposed");
		expect(held()).toHaveLength(1);
		expect(cancelled()).toHaveLength(0);
	});

	it("a cancelled send is out of the API: no later park or second cancellation", () => {
		const { record } = admitted();
		holds.park(record, "streaming", "running-turn");
		holds.cancel(record, "withdrawn");
		holds.cancel(record, "disposed");
		holds.park(record, "streaming", "running-turn");
		holds.cancelHeld("disposed");
		expect(cancelled()).toHaveLength(1);
		expect(cancelled()[0]).toMatchObject({
			why: "withdrawn",
			heldFor: "streaming",
			release: "running-turn",
			transcript: "transcript-1",
		});
		expect(held()).toHaveLength(1);
	});

	it("names no gate when a send cancelled in no queue is logged", () => {
		const { record } = admitted();
		holds.cancel(record, "send-failed");
		expect(cancelled()).toEqual([
			{
				sendId: holds.of(record)!.id,
				session: "session-1",
				transcript: "transcript-1",
				transcriptFile: "/sessions/transcript-1.jsonl",
				sessionGeneration: 7,
				why: "send-failed",
			},
		]);
	});

	it("cancelHeld cancels what is parked, and nothing a take or a delivery already ended", () => {
		const parked = admitted();
		const taken = admitted();
		const delivered = admitted();
		const untouched = admitted();
		holds.park(parked.record, "streaming", "running-turn");
		holds.park(taken.record, "streaming", "running-turn");
		holds.take(taken.record);
		holds.park(delivered.record, "streaming", "running-turn");
		holds.settle(delivered.record);
		holds.cancelHeld("disposed");
		expect(cancelled().map(record => record.sendId)).toEqual([parked.send.id]);
		expect(taken.send.cancelled).toBeUndefined();
		expect(untouched.send.cancelled).toBeUndefined();
	});

	it("cancelHeld leaves a send still waiting for the startup extension load to its own dispatch", () => {
		const startup = holds.receive();
		holds.park(startup, "startup-extension-load", "startup-extension-load");
		const other = admitted();
		holds.park(other.record, "streaming", "running-turn");
		holds.cancelHeld("disposed");
		expect(cancelled().map(record => record.sendId)).toEqual([other.send.id]);
		// The load still finishes; the dispatch after it delivers or cancels the send.
		holds.take(startup);
		holds.admit(startup);
		holds.settle(startup);
		expect(startup.delivered).toBe(true);
	});

	it("after cancelHeld, a send that would wait for a prompt is cancelled for the same reason, with no hold", () => {
		holds.cancelHeld("disposed");
		const client = admitted();
		holds.park(client.record, "acp-client-owns-turns", "next-client-prompt");
		const user = admitted();
		holds.park(user.record, "streaming", "next-prompt");
		const restored = admitted();
		holds.restore(restored.record, { reason: "awaiting-prompt", release: "next-prompt" });
		expect(held()).toHaveLength(0);
		expect(cancelled().map(record => [record.sendId, record.why])).toEqual([
			[client.send.id, "disposed"],
			[user.send.id, "disposed"],
		]);
		expect(client.send.cancelled).toBe("disposed");
		expect(user.send.cancelled).toBe("disposed");
		// A restore needs an earlier wait: a send never parked has none to go back to.
		expect(restored.send.cancelled).toBeUndefined();
	});

	it("after cancelHeld, a wait a run in progress or the send's own dispatch can end still parks", () => {
		holds.cancelHeld("disposed");
		const aside = admitted();
		holds.park(aside.record, "streaming", "turn-step-boundary");
		const preparing = admitted();
		holds.park(preparing.record, "turn-preparation", "turn-preparation");
		expect(held().map(record => record.release)).toEqual(["turn-step-boundary", "turn-preparation"]);
		expect(cancelled()).toHaveLength(0);
	});

	it("before cancelHeld, a wait for a prompt parks", () => {
		const client = admitted();
		holds.park(client.record, "acp-client-owns-turns", "next-client-prompt");
		expect(held()).toMatchObject([{ release: "next-client-prompt" }]);
		expect(cancelled()).toHaveLength(0);
	});

	it("takes and parks a mixed batch, skipping records no extension send built", () => {
		const first = admitted();
		const second = admitted();
		const foreign = { role: "custom", customType: "irc:incoming" };
		holds.park([first.record, foreign, second.record], "pooled-contract", "pooled-contract-clear");
		expect(held().map(record => record.sendId)).toEqual([first.send.id, second.send.id]);
		holds.take([first.record, foreign, second.record]);
		holds.cancelHeld("disposed");
		expect(cancelled()).toHaveLength(0);
	});

	it("every release the table names has a sentence, and a park logs that sentence", () => {
		const names = Object.keys(EXTENSION_SEND_HOLD_RELEASES) as (keyof typeof EXTENSION_SEND_HOLD_RELEASES)[];
		expect(names.length).toBeGreaterThan(0);
		for (const release of names) {
			expect(EXTENSION_SEND_HOLD_RELEASES[release].length).toBeGreaterThan(20);
			const send = holds.receive();
			holds.park(send, "streaming", release);
			expect(held().at(-1)).toMatchObject({ release, releasedBy: EXTENSION_SEND_HOLD_RELEASES[release] });
		}
	});
});
