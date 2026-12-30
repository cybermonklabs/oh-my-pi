import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	card,
	gateFirstModelCall,
	requestsContaining,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

function notice(marker: string) {
	return { ...card(marker), customType: "session-agent-notice" };
}

function gateModelCallWith(session: AgentSession, marker: string) {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const remove = session.agent.addBeforeModelCallHook(async (_signal, context) => {
		if (!JSON.stringify(context.messages).includes(marker)) return;
		reached.resolve();
		await release.promise;
	});
	return { reached: reached.promise, release: () => release.resolve(), remove };
}

describe("extension send withdrawal", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;

	function expectWithdrawal() {
		const [hold] = holds();
		expect(hold).toMatchObject({ reason: "streaming", release: "running-turn" });
		expect(cancellations()).toEqual([
			expect.objectContaining({
				sendId: hold!.sendId,
				session: hold!.session,
				transcript: hold!.transcript,
				sessionGeneration: hold!.sessionGeneration,
				why: "withdrawn",
				heldFor: "streaming",
				release: "running-turn",
			}),
		]);
	}

	it("withdrawing a held follow-up leaves a held extension steer in its own queue", async () => {
		const { session, mock } = await createHarness({ persisted: true, acp: true });
		const gate = gateFirstModelCall(session);
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const failure = new Error("switch rollback");
		const switchFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
			held.resolve();
			await release.promise;
			throw failure;
		});
		const running = session.prompt("CROSS_QUEUE_START");
		let switching: Promise<boolean> | undefined;
		try {
			await gate.reached;
			await session.sendCustomMessage(notice("CROSS_QUEUE_STEER"), { deliverAs: "steer" });
			await session.followUp("CROSS_QUEUE_FOLLOWUP");
			const [steer] = session.agent.peekSteeringQueue();
			const [followUp] = session.agent.peekFollowUpQueue();
			expect(steer).toMatchObject({ content: "CROSS_QUEUE_STEER" });
			expect(followUp).toBeDefined();
			expect(holds()).toHaveLength(1);
			switching = session.switchSession(path.join(h.tempDir.path(), "cross-queue-target.jsonl"));
			gate.release();
			await Promise.race([
				held.promise,
				switching.then(() => {
					throw new Error("Switch finished before it held the queues");
				}),
			]);
			expect(session.agent.peekSteeringQueue()).toEqual([]);
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect(session.heldQueuedMessages.has(steer!)).toBe(true);
			expect(session.heldQueuedMessages.has(followUp!)).toBe(true);
			expect(session.withdrawQueuedMessage(followUp!)).toBe(true);
			expect(session.heldQueuedMessages.has(followUp!)).toBe(false);
			release.resolve();
			await expect(switching).rejects.toBe(failure);
		} finally {
			gate.release();
			gate.remove();
			release.resolve();
			await switching?.catch(() => {});
			switchFile.mockRestore();
			await running;
		}
		await session.prompt("CROSS_QUEUE_REPLACEMENT");
		await settle(session);
		expect(requestsContaining(mock, "CROSS_QUEUE_FOLLOWUP")).toBe(0);
		expect(requestsContaining(mock, "CROSS_QUEUE_STEER")).toBe(1);
		expect(cancellations()).toEqual([]);
	});

	it("named removal cancels the extension companion of the named steer", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		const running = session.prompt("NAMED_START");
		try {
			await gate.reached;
			await session.sendCustomMessage(notice("NAMED_NOTICE"), { deliverAs: "steer" });
			await session.prompt("NAMED_TARGET", { typedText: "NAMED_TYPED_TARGET", streamingBehavior: "steer" });
			await session.sendCustomMessage(card("NAMED_SURVIVOR"), { deliverAs: "steer" });
			expect(holds()).toHaveLength(2);
			expect(session.removeQueuedMessage("NAMED_MISSING", "steering")).toBe(false);
			expect(cancellations()).toEqual([]);
			expect(session.removeQueuedMessage("NAMED_TYPED_TARGET", "steering")).toBe(true);
			expect(session.removeQueuedMessage("NAMED_TYPED_TARGET", "steering")).toBe(false);
		} finally {
			gate.release();
			gate.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "NAMED_NOTICE")).toBe(0);
		expect(requestsContaining(mock, "NAMED_TARGET")).toBe(0);
		expect(requestsContaining(mock, "NAMED_SURVIVOR")).toBe(1);
		expectWithdrawal();
	});

	it("identity withdrawal cancels the extension companion of a queued user follow-up", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		const running = session.prompt("QUEUED_FOLLOWUP_START");
		try {
			await gate.reached;
			await session.sendCustomMessage(notice("QUEUED_FOLLOWUP_NOTICE"), { deliverAs: "followUp" });
			await session.prompt("QUEUED_FOLLOWUP_TARGET", { streamingBehavior: "followUp" });
			await session.sendCustomMessage(card("QUEUED_FOLLOWUP_SURVIVOR"), { deliverAs: "followUp" });
			expect(holds()).toHaveLength(2);
			const [companion, target, survivor] = session.agent.peekFollowUpQueue();
			expect(companion).toMatchObject({ content: "QUEUED_FOLLOWUP_NOTICE" });
			expect(target).toMatchObject({ role: "user", content: [{ type: "text", text: "QUEUED_FOLLOWUP_TARGET" }] });
			expect(session.withdrawQueuedMessage(target!)).toBe(true);
			expect(session.agent.peekFollowUpQueue()).toEqual([survivor]);
		} finally {
			gate.release();
			gate.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "QUEUED_FOLLOWUP_NOTICE")).toBe(0);
		expect(requestsContaining(mock, "QUEUED_FOLLOWUP_TARGET")).toBe(0);
		expect(requestsContaining(mock, "QUEUED_FOLLOWUP_SURVIVOR")).toBe(1);
		expectWithdrawal();
	});

	it("dropQueuedMessages leaves an already dequeued extension follow-up uncancelled", async () => {
		const { session, mock } = await createHarness();
		const first = gateFirstModelCall(session);
		const next = gateModelCallWith(session, "TAKEN_FOLLOWUP");
		const running = session.prompt("TAKEN_START");
		try {
			await first.reached;
			await session.sendCustomMessage(card("TAKEN_FOLLOWUP"), { deliverAs: "followUp" });
			const [record] = session.agent.peekFollowUpQueue();
			expect(record).toMatchObject({ content: "TAKEN_FOLLOWUP" });
			expect(holds()).toHaveLength(1);
			first.release();
			await Promise.race([
				next.reached,
				running.then(() => {
					throw new Error("Run finished before preparing the follow-up request");
				}),
			]);
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect(session.agent.peekUndeliveredQueuedMessages()).toContain(record);
			session.dropQueuedMessages([record!]);
			expect(cancellations()).toEqual([]);
		} finally {
			first.release();
			first.remove();
			next.release();
			next.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "TAKEN_FOLLOWUP")).toBe(1);
		expect(cancellations()).toEqual([]);
	});

	it("interrupt withdrawal removes a dequeued follow-up and cancels its extension companion", async () => {
		const { session, mock } = await createHarness();
		const first = gateFirstModelCall(session);
		const next = gateModelCallWith(session, "DEQUEUED_TARGET");
		const running = session.prompt("DEQUEUED_START");
		let aborting: Promise<void> | undefined;
		try {
			await first.reached;
			await session.sendCustomMessage(notice("DEQUEUED_NOTICE"), { deliverAs: "followUp" });
			await session.prompt("DEQUEUED_TARGET", { streamingBehavior: "followUp" });
			const [companion, target] = session.agent.peekFollowUpQueue();
			expect(companion).toMatchObject({ content: "DEQUEUED_NOTICE" });
			expect(target).toBeDefined();
			expect(holds()).toHaveLength(1);
			first.release();
			await Promise.race([
				next.reached,
				running.then(() => {
					throw new Error("Run finished before preparing the dequeued follow-up");
				}),
			]);
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect(session.agent.peekUndeliveredQueuedMessages()).toEqual([companion, target]);
			expect(session.withdrawQueuedMessage(target!)).toBe(false);
			expect(cancellations()).toEqual([]);
			const restored = session.clearQueue({ forInterrupt: true });
			expect(restored.steering).toEqual([]);
			expect(restored.followUp.map(message => message.text)).toEqual(["DEQUEUED_TARGET"]);
			aborting = session.abort();
		} finally {
			first.release();
			first.remove();
			next.release();
			next.remove();
			await aborting;
			await running;
		}
		await session.prompt("DEQUEUED_REPLACEMENT");
		await settle(session);
		expect(requestsContaining(mock, "DEQUEUED_REPLACEMENT")).toBe(1);
		expect(requestsContaining(mock, "DEQUEUED_NOTICE")).toBe(0);
		expect(requestsContaining(mock, "DEQUEUED_TARGET")).toBe(0);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("DEQUEUED_NOTICE");
		expectWithdrawal();
	});

	it("clearing editable queues leaves an aside the run already polled available to the model", async () => {
		const { session, mock } = await createHarness();
		const first = gateFirstModelCall(session);
		const next = gateModelCallWith(session, "DRAINED_TARGET");
		const running = session.prompt("DRAINED_START");
		try {
			await first.reached;
			await session.sendCustomMessage(notice("DRAINED_NOTICE"), { deliverAs: "aside" });
			await session.prompt("DRAINED_TARGET", { streamingBehavior: "aside" });
			expect(holds()).toEqual([expect.objectContaining({ reason: "streaming", release: "turn-step-boundary" })]);
			expect(session.agent.hasQueuedAsides?.()).toBe(true);
			first.release();
			await Promise.race([
				next.reached,
				running.then(() => {
					throw new Error("Run finished before preparing the polled asides");
				}),
			]);
			expect(session.agent.hasQueuedAsides?.()).toBe(false);
			expect(session.clearQueue()).toEqual({ steering: [], followUp: [] });
			expect(cancellations()).toEqual([]);
		} finally {
			first.release();
			first.remove();
			next.release();
			next.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "DRAINED_NOTICE")).toBe(1);
		expect(requestsContaining(mock, "DRAINED_TARGET")).toBe(1);
		await session.dispose();
		expect(cancellations()).toEqual([]);
	});

	it.each(["put back", "delivered"] as const)(
		"named removal leaves an in-flight steer alone until it is %s",
		async outcome => {
			const { session, mock } = await createHarness({ acp: true });
			const first = gateFirstModelCall(session);
			const next = gateModelCallWith(session, "IN_FLIGHT_TARGET");
			const running = session.prompt("IN_FLIGHT_START");
			let aborting: Promise<void> | undefined;
			try {
				await first.reached;
				await session.sendCustomMessage(notice("IN_FLIGHT_NOTICE"), { deliverAs: "steer" });
				await session.steer("IN_FLIGHT_TARGET");
				const [companion, target] = session.agent.peekSteeringQueue();
				expect(companion).toMatchObject({ content: "IN_FLIGHT_NOTICE" });
				expect(target).toBeDefined();
				expect(holds()).toHaveLength(1);
				first.release();
				await Promise.race([
					next.reached,
					running.then(() => {
						throw new Error("Run finished before preparing the steer");
					}),
				]);
				expect(session.agent.peekSteeringQueue()).toEqual([]);
				expect(session.agent.peekUndeliveredQueuedMessages()).toEqual([companion, target]);
				expect(session.removeQueuedMessage("IN_FLIGHT_TARGET", "steering")).toBe(false);
				expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("IN_FLIGHT_TARGET");
				expect(cancellations()).toEqual([]);
				if (outcome === "put back") aborting = session.abort();
			} finally {
				first.release();
				first.remove();
				next.release();
				next.remove();
				await aborting;
				await running;
			}
			await settle(session);
			if (outcome === "delivered") {
				expect(session.removeQueuedMessage("IN_FLIGHT_TARGET", "steering")).toBe(false);
				expect(requestsContaining(mock, "IN_FLIGHT_NOTICE")).toBe(1);
				expect(requestsContaining(mock, "IN_FLIGHT_TARGET")).toBe(1);
				expect(JSON.stringify(session.sessionManager.getEntries())).toContain("IN_FLIGHT_TARGET");
				expect(cancellations()).toEqual([]);
			} else {
				expect(session.removeQueuedMessage("IN_FLIGHT_TARGET", "steering")).toBe(true);
				await session.prompt("IN_FLIGHT_REPLACEMENT");
				await settle(session);
				expect(requestsContaining(mock, "IN_FLIGHT_REPLACEMENT")).toBe(1);
				expect(requestsContaining(mock, "IN_FLIGHT_NOTICE")).toBe(0);
				expect(requestsContaining(mock, "IN_FLIGHT_TARGET")).toBe(0);
				expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("IN_FLIGHT_TARGET");
				expectWithdrawal();
			}
		},
	);
});
