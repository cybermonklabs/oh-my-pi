import { describe, expect, it, spyOn } from "bun:test";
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

function gateSecondModelCall(session: AgentSession) {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	const remove = session.agent.addBeforeModelCallHook(async () => {
		if (++calls !== 2) return;
		reached.resolve();
		await release.promise;
	});
	return { reached: reached.promise, release: () => release.resolve(), remove };
}

describe("extension send withdrawal", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;

	function expectWithdrawals(...sendIds: unknown[]) {
		expect(cancellations()).toEqual(
			sendIds.map(sendId => {
				const hold = holds().find(record => record.sendId === sendId)!;
				return expect.objectContaining({
					sendId,
					session: hold.session,
					transcript: hold.transcript,
					sessionGeneration: hold.sessionGeneration,
					why: "withdrawn",
					heldFor: "streaming",
					release: "running-turn",
				});
			}),
		);
	}

	it("dropQueuedMessages cancels only the extension records it removes", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		const running = session.prompt("DROP_START");
		let sendId: unknown;
		try {
			await gate.reached;
			await session.sendCustomMessage(card("DROP_TARGET"), { deliverAs: "followUp" });
			await session.sendCustomMessage(card("DROP_SURVIVOR"), { deliverAs: "followUp" });
			expect(holds()).toHaveLength(2);
			sendId = holds()[0]!.sendId;
			const [target, survivor] = session.agent.peekFollowUpQueue();
			expect(target).toMatchObject({ content: "DROP_TARGET" });
			session.dropQueuedMessages([target!]);
			session.dropQueuedMessages([target!]);
			expect(session.agent.peekFollowUpQueue()).toEqual([survivor]);
		} finally {
			gate.release();
			gate.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "DROP_TARGET")).toBe(0);
		expect(requestsContaining(mock, "DROP_SURVIVOR")).toBe(1);
		expectWithdrawals(sendId);
	});

	it.each(["takeQueuedMessage", "removeQueuedMessage", "popLastQueuedMessage", "withdrawQueuedMessage"] as const)(
		"%s cancels a user-attributed extension record and its hidden extension companion",
		async method => {
			const { session, mock } = await createHarness();
			const gate = gateFirstModelCall(session);
			const running = session.prompt("EDITOR_START");
			let draft: string | undefined;
			try {
				await gate.reached;
				await session.sendCustomMessage(notice("EDITOR_NOTICE"), { deliverAs: "followUp" });
				await session.sendCustomMessage(
					{ ...card("EDITOR_TARGET"), display: true, attribution: "user" },
					{
						deliverAs: "followUp",
					},
				);
				await session.sendCustomMessage(card("EDITOR_SURVIVOR"), { deliverAs: "followUp" });
				expect(holds()).toHaveLength(3);
				switch (method) {
					case "takeQueuedMessage":
						draft = session.takeQueuedMessage("EDITOR_TARGET", "followUp")?.text;
						expect(draft).toBe("EDITOR_TARGET");
						break;
					case "removeQueuedMessage":
						expect(session.removeQueuedMessage("EDITOR_TARGET", "followUp")).toBe(true);
						break;
					case "popLastQueuedMessage":
						draft = session.popLastQueuedMessage()?.text;
						expect(draft).toBe("EDITOR_TARGET");
						break;
					case "withdrawQueuedMessage": {
						expect(session.promoteQueuedMessage("EDITOR_TARGET")).toBe(true);
						expect(cancellations()).toEqual([]);
						const target = session.agent.peekSteeringQueue().at(-1)!;
						expect(target).toMatchObject({ content: "EDITOR_TARGET" });
						expect(session.withdrawQueuedMessage(target)).toBe(true);
						expect(session.withdrawQueuedMessage(target)).toBe(false);
						break;
					}
				}
				expect(session.takeQueuedMessage("EDITOR_TARGET", "followUp")).toBeUndefined();
			} finally {
				gate.release();
				gate.remove();
				await running;
			}
			await settle(session);
			expect(requestsContaining(mock, "EDITOR_NOTICE")).toBe(0);
			expect(requestsContaining(mock, "EDITOR_TARGET")).toBe(0);
			expect(requestsContaining(mock, "EDITOR_SURVIVOR")).toBe(1);
			if (draft !== undefined) {
				await session.prompt(draft);
				await settle(session);
				expect(requestsContaining(mock, "EDITOR_TARGET")).toBe(1);
				expect(requestsContaining(mock, "EDITOR_NOTICE")).toBe(0);
				expect(holds()).toHaveLength(3);
			}
			expectWithdrawals(holds()[0]!.sendId, holds()[1]!.sendId);
		},
	);

	it("named removal cancels the extension companion of the named steer", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		const running = session.prompt("NAMED_START");
		try {
			await gate.reached;
			await session.sendCustomMessage(notice("NAMED_NOTICE"), { deliverAs: "steer" });
			await session.steer("NAMED_TARGET", undefined, { queueId: "target" });
			await session.sendCustomMessage(card("NAMED_SURVIVOR"), { deliverAs: "steer" });
			expect(holds()).toHaveLength(2);
			expect(session.removeQueuedMessage({ queueId: "missing" }, "steering")).toBe(false);
			expect(session.removeQueuedMessage({ queueId: "target" }, "steering")).toBe(true);
			expect(session.removeQueuedMessage({ queueId: "target" }, "steering")).toBe(false);
		} finally {
			gate.release();
			gate.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "NAMED_NOTICE")).toBe(0);
		expect(requestsContaining(mock, "NAMED_TARGET")).toBe(0);
		expect(requestsContaining(mock, "NAMED_SURVIVOR")).toBe(1);
		expectWithdrawals(holds()[0]!.sendId);
	});

	it.each(["named removal", "identity withdrawal"] as const)(
		"%s cancels a held extension companion before a switch rollback can restore it",
		async method => {
			const { session, mock } = await createHarness({ persisted: true });
			const gate = gateFirstModelCall(session);
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const switchFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
				held.resolve();
				await release.promise;
				throw new Error("switch rollback");
			});
			const running = session.prompt("HELD_START");
			let switching: Promise<boolean> | undefined;
			try {
				await gate.reached;
				await session.sendCustomMessage(notice("HELD_NOTICE"), { deliverAs: "steer" });
				const [companion] = session.agent.peekSteeringQueue();
				await session.steer("HELD_TARGET", undefined, { queueId: "target" });
				const target = session.agent.peekSteeringQueue().at(-1)!;
				await session.steer("HELD_SURVIVOR", undefined, { queueId: "survivor" });
				switching = session.switchSession(h.tempDir.join("target.jsonl"));
				gate.release();
				await held.promise;
				expect(holds()).toHaveLength(1);
				expect(session.agent.peekSteeringQueue()).toHaveLength(0);
				expect(session.heldQueuedMessages.has(companion!)).toBe(true);
				const removed =
					method === "named removal"
						? session.removeQueuedMessage({ queueId: "target" }, "steering")
						: session.withdrawQueuedMessage(target);
				expect(removed).toBe(true);
				expect(session.heldQueuedMessages.has(companion!)).toBe(false);
				release.resolve();
				await expect(switching).rejects.toThrow("switch rollback");
			} finally {
				gate.release();
				gate.remove();
				release.resolve();
				await switching?.catch(() => {});
				switchFile.mockRestore();
				await running;
			}
			await session.prompt("HELD_REPLACEMENT");
			await settle(session);
			expect(requestsContaining(mock, "HELD_NOTICE")).toBe(0);
			expect(requestsContaining(mock, "HELD_TARGET")).toBe(0);
			expect(requestsContaining(mock, "HELD_SURVIVOR")).toBeGreaterThan(0);
			expectWithdrawals(holds()[0]!.sendId);
		},
	);

	it("withdrawQueued cancels the extension companion removed with a tagged prompt", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		const running = session.prompt("TAG_START");
		try {
			await gate.reached;
			await session.sendCustomMessage(notice("TAG_NOTICE"), { deliverAs: "followUp" });
			const [companion] = session.agent.peekFollowUpQueue();
			await session.prompt("TAG_TARGET", { tag: "target", streamingBehavior: "followUp" });
			await session.sendCustomMessage(card("TAG_SURVIVOR"), { deliverAs: "followUp" });
			expect(holds()).toHaveLength(2);
			expect(session.withdrawQueued(["target"])).toEqual({
				withdrawn: [expect.objectContaining({ tag: "target", state: "queued", companions: [companion] })],
				taken: [],
			});
		} finally {
			gate.release();
			gate.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "TAG_NOTICE")).toBe(0);
		expect(requestsContaining(mock, "TAG_TARGET")).toBe(0);
		expect(requestsContaining(mock, "TAG_SURVIVOR")).toBe(1);
		expectWithdrawals(holds()[0]!.sendId);
	});

	it("withdrawQueued cancels a dequeued extension companion once the run gives it up", async () => {
		const { session, mock } = await createHarness();
		const first = gateFirstModelCall(session);
		const taken = Promise.withResolvers<void>();
		const releaseTaken = Promise.withResolvers<void>();
		let calls = 0;
		const removeHook = session.agent.addBeforeModelCallHook(async () => {
			if (++calls !== 2) return;
			taken.resolve();
			await releaseTaken.promise;
		});
		const running = session.prompt("DEQUEUED_START");
		let aborting: Promise<void> | undefined;
		try {
			await first.reached;
			await session.sendCustomMessage(notice("DEQUEUED_NOTICE"), { deliverAs: "followUp" });
			const [companion] = session.agent.peekFollowUpQueue();
			await session.prompt("DEQUEUED_TARGET", { tag: "target", streamingBehavior: "followUp" });
			first.release();
			await taken.promise;
			expect(holds()).toHaveLength(1);
			expect(session.agent.peekFollowUpQueue()).toHaveLength(0);
			expect(session.agent.peekUndeliveredQueuedMessages()).toContain(companion);
			expect(session.withdrawQueued(["target"])).toEqual({ withdrawn: [], taken: ["target"] });
			expect(cancellations()).toEqual([]);
			expect(session.withdrawQueued(["target"], { forInterrupt: true })).toEqual({
				withdrawn: [expect.objectContaining({ tag: "target", state: "dequeued", companions: [companion] })],
				taken: [],
			});
			aborting = session.abort();
		} finally {
			first.release();
			first.remove();
			releaseTaken.resolve();
			removeHook();
			await aborting;
			await running;
		}
		await session.prompt("DEQUEUED_REPLACEMENT");
		await settle(session);
		expect(requestsContaining(mock, "DEQUEUED_REPLACEMENT")).toBe(1);
		expect(requestsContaining(mock, "DEQUEUED_NOTICE")).toBe(0);
		expect(requestsContaining(mock, "DEQUEUED_TARGET")).toBe(0);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("DEQUEUED_NOTICE");
		expectWithdrawals(holds()[0]!.sendId);
	});

	it("withdrawing a held follow-up leaves a held extension steer in its own queue", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const gate = gateFirstModelCall(session);
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const switchFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
			held.resolve();
			await release.promise;
			throw new Error("switch rollback");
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
			expect(holds()).toHaveLength(1);
			switching = session.switchSession(h.tempDir.join("target.jsonl"));
			gate.release();
			await held.promise;
			expect(session.heldQueuedMessages.has(steer!)).toBe(true);
			expect(session.heldQueuedMessages.has(followUp!)).toBe(true);
			expect(session.withdrawQueuedMessage(followUp!)).toBe(true);
			release.resolve();
			await expect(switching).rejects.toThrow("switch rollback");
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

	it("dropQueuedMessages leaves an already dequeued extension follow-up uncancelled", async () => {
		const { session, mock } = await createHarness();
		const first = gateFirstModelCall(session);
		const second = gateSecondModelCall(session);
		const running = session.prompt("TAKEN_START");
		try {
			await first.reached;
			await session.sendCustomMessage(card("TAKEN_FOLLOWUP"), { deliverAs: "followUp" });
			const [record] = session.agent.peekFollowUpQueue();
			expect(holds()).toHaveLength(1);
			first.release();
			await second.reached;
			expect(session.agent.peekFollowUpQueue()).toHaveLength(0);
			expect(session.agent.peekUndeliveredQueuedMessages()).toContain(record);
			session.dropQueuedMessages([record!]);
			expect(cancellations()).toEqual([]);
		} finally {
			first.release();
			first.remove();
			second.release();
			second.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "TAKEN_FOLLOWUP")).toBe(1);
		expect(cancellations()).toEqual([]);
	});

	it("withdrawQueued cancels a queued extension aside companion", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		const running = session.prompt("ASIDE_START");
		try {
			await gate.reached;
			await session.sendCustomMessage(notice("ASIDE_NOTICE"), { deliverAs: "aside" });
			await session.prompt("ASIDE_TARGET", { tag: "target", streamingBehavior: "aside" });
			expect(holds()).toHaveLength(1);
			expect(session.withdrawQueued(["target"])).toEqual({
				withdrawn: [
					expect.objectContaining({
						queue: "aside",
						state: "queued",
						companions: [expect.objectContaining({ content: "ASIDE_NOTICE" })],
					}),
				],
				taken: [],
			});
		} finally {
			gate.release();
			gate.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "ASIDE_NOTICE")).toBe(0);
		expect(requestsContaining(mock, "ASIDE_TARGET")).toBe(0);
		expect(cancellations()).toEqual([
			expect.objectContaining({
				sendId: holds()[0]!.sendId,
				why: "withdrawn",
				heldFor: "streaming",
				release: "turn-step-boundary",
			}),
		]);
	});

	it.each(["withdrawn for interrupt", "kept by the run"] as const)(
		"withdrawQueued handles a drained extension aside companion %s",
		async outcome => {
			const { session, mock } = await createHarness();
			const first = gateFirstModelCall(session);
			const second = gateSecondModelCall(session);
			const running = session.prompt("DRAINED_START");
			let aborting: Promise<void> | undefined;
			try {
				await first.reached;
				await session.sendCustomMessage(notice("DRAINED_NOTICE"), { deliverAs: "aside" });
				await session.prompt("DRAINED_TARGET", { tag: "target", streamingBehavior: "aside" });
				expect(holds()).toHaveLength(1);
				first.release();
				await second.reached;
				expect(session.withdrawQueued(["target"])).toEqual({ withdrawn: [], taken: ["target"] });
				expect(cancellations()).toEqual([]);
				if (outcome === "withdrawn for interrupt") {
					expect(session.withdrawQueued(["target"], { forInterrupt: true })).toEqual({
						withdrawn: [
							expect.objectContaining({
								queue: "aside",
								state: "drained",
								companions: [expect.objectContaining({ content: "DRAINED_NOTICE" })],
							}),
						],
						taken: [],
					});
					aborting = session.abort();
				}
			} finally {
				first.release();
				first.remove();
				second.release();
				second.remove();
				await aborting;
				await running;
			}
			await settle(session);
			if (outcome === "kept by the run") {
				expect(requestsContaining(mock, "DRAINED_NOTICE")).toBe(1);
				expect(requestsContaining(mock, "DRAINED_TARGET")).toBe(1);
				expect(cancellations()).toEqual([]);
			} else {
				await session.prompt("DRAINED_REPLACEMENT");
				await settle(session);
				expect(requestsContaining(mock, "DRAINED_REPLACEMENT")).toBe(1);
				expect(requestsContaining(mock, "DRAINED_NOTICE")).toBe(0);
				expect(requestsContaining(mock, "DRAINED_TARGET")).toBe(0);
				expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("DRAINED_NOTICE");
				expect(cancellations()).toEqual([
					expect.objectContaining({ sendId: holds()[0]!.sendId, why: "withdrawn" }),
				]);
			}
		},
	);

	it.each(["put back", "delivered"] as const)(
		"named removal waits for an in-flight steer whose extension companion is %s",
		async outcome => {
			const { session, mock } = await createHarness();
			const first = gateFirstModelCall(session);
			const second = gateSecondModelCall(session);
			const running = session.prompt("IN_FLIGHT_START");
			let removal: boolean | Promise<boolean> | undefined;
			let aborting: Promise<void> | undefined;
			let taken = 0;
			try {
				await first.reached;
				await session.sendCustomMessage(notice("IN_FLIGHT_NOTICE"), { deliverAs: "steer" });
				await session.steer("IN_FLIGHT_TARGET", undefined, {
					queueId: "in-flight",
					onTaken: () => {
						taken++;
					},
				});
				const [companion, steer] = session.agent.peekSteeringQueue();
				expect(holds()).toHaveLength(1);
				first.release();
				await second.reached;
				expect(session.agent.peekSteeringQueue()).toHaveLength(0);
				expect(session.agent.peekUndeliveredQueuedMessages()).toEqual([companion, steer]);
				removal = session.removeQueuedMessage({ queueId: "in-flight" }, "steering");
				expect(removal).toBeInstanceOf(Promise);
				expect(taken).toBe(0);
				expect(cancellations()).toEqual([]);
				if (outcome === "put back") aborting = session.abort();
			} finally {
				first.release();
				first.remove();
				second.release();
				second.remove();
				await aborting;
				await running;
			}
			if (outcome === "delivered") {
				expect(await removal).toBe(false);
				await settle(session);
				expect(taken).toBe(1);
				expect(requestsContaining(mock, "IN_FLIGHT_NOTICE")).toBe(1);
				expect(requestsContaining(mock, "IN_FLIGHT_TARGET")).toBe(1);
				expect(cancellations()).toEqual([]);
			} else {
				expect(await removal).toBe(true);
				await session.prompt("IN_FLIGHT_REPLACEMENT");
				await settle(session);
				expect(taken).toBe(0);
				expect(requestsContaining(mock, "IN_FLIGHT_REPLACEMENT")).toBe(1);
				expect(requestsContaining(mock, "IN_FLIGHT_NOTICE")).toBe(0);
				expect(requestsContaining(mock, "IN_FLIGHT_TARGET")).toBe(0);
				expectWithdrawals(holds()[0]!.sendId);
			}
		},
	);
});
