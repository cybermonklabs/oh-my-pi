import { describe, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	card,
	gateFirstModelCall,
	holdContextReplacement,
	requestsContaining,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

/**
 * Every wait an extension send (`sendCustomMessage`) makes logs one record per hold episode: its send
 * id, the session and transcript it was admitted to, why it waits, and the event that releases it.
 * Four waits keep their send for a real consumer; the fifth, a parked wake that meets an ACP
 * client's deferral, would strand it, so it goes to the client's next prompt instead. A send no path
 * will deliver logs its cancellation.
 */
describe("extension send holds", () => {
	const { createHarness, holds, cancellations } = useExtensionSendHarness();

	/**
	 * The other half of the guarantee: a send no path will deliver logs its cancellation, with the wait it was in,
	 * and a send that was delivered is never cancelled afterwards.
	 */
	describe("cancellations", () => {
		it("an interrupt that clears the queue withdraws a hidden extension steer it holds", async () => {
			const { session, mock } = await createHarness();
			const gate = gateFirstModelCall(session);
			let running: Promise<unknown> | undefined;
			try {
				running = session.prompt("INTERRUPT_TURN");
				await gate.reached;
				expect(await session.sendCustomMessage(card("WITHDRAWN_STEER"), { deliverAs: "steer" })).toBe(false);
				expect(holds().at(-1)).toMatchObject({ reason: "streaming", release: "running-turn" });
				session.clearQueue({ forInterrupt: true });
			} finally {
				gate.release();
				gate.remove();
				await running?.catch(() => {});
			}
			await settle(session);
			const cancelled = cancellations();
			expect(cancelled).toHaveLength(1);
			expect(cancelled[0]).toMatchObject({
				sendId: holds().at(-1)!.sendId,
				why: "withdrawn",
				heldFor: "streaming",
				release: "running-turn",
				session: session.instanceKey,
			});
			expect(requestsContaining(mock, "WITHDRAWN_STEER")).toBe(0);
		});

		it("a disposal cancels the send parked for a client prompt that will never come", async () => {
			const { session } = await createHarness({ acp: true });
			expect(await session.sendCustomMessage(card("DISPOSED_HOLD"), { triggerTurn: true })).toBe(false);
			await settle(session);
			expect(holds()).toHaveLength(1);
			expect(cancellations()).toHaveLength(0);

			await session.dispose();
			const cancelled = cancellations();
			expect(cancelled).toHaveLength(1);
			expect(cancelled[0]).toMatchObject({
				sendId: holds()[0]!.sendId,
				why: "disposed",
				heldFor: "acp-client-owns-turns",
				release: "next-client-prompt",
			});
		});

		it("a send that asks for a turn after disposal is refused and cancelled at its entry", async () => {
			const { session } = await createHarness();
			await session.dispose();
			expect(await session.sendCustomMessage(card("AFTER_DISPOSE"), { triggerTurn: true })).toBe(false);
			expect(holds()).toHaveLength(0);
			const cancelled = cancellations();
			expect(cancelled).toHaveLength(1);
			expect(cancelled[0]).toMatchObject({ why: "disposed", session: session.instanceKey });
			// Refused before admission: no hold, and nothing to release it from.
			expect(cancelled[0]).not.toHaveProperty("heldFor");
		});

		it("a /new cancels the send the hidden queue held for the outgoing transcript", async () => {
			const { session, mock } = await createHarness({ acp: true, persisted: true });
			expect(await session.sendCustomMessage(card("REPLACED_HIDDEN"), { triggerTurn: true })).toBe(false);
			await settle(session);
			const transcript = session.sessionManager.getSessionId();
			expect(holds()).toHaveLength(1);

			expect(await session.newSession()).toBe(true);
			await settle(session);
			const cancelled = cancellations();
			expect(cancelled).toHaveLength(1);
			expect(cancelled[0]).toMatchObject({
				sendId: holds()[0]!.sendId,
				why: "transcript-replaced",
				heldFor: "acp-client-owns-turns",
				transcript,
			});
			await session.prompt("PROMPT_AFTER_NEW");
			await settle(session);
			expect(requestsContaining(mock, "REPLACED_HIDDEN")).toBe(0);
		});

		it("a send whose transcript append throws is cancelled as a failure, with no hold behind it", async () => {
			const { session } = await createHarness();
			const failure = new Error("append failed");
			const append = spyOn(SessionManager.prototype, "appendCustomMessageEntry").mockImplementationOnce(() => {
				throw failure;
			});
			try {
				await expect(session.sendCustomMessage(card("FAILED_APPEND"))).rejects.toBe(failure);
			} finally {
				append.mockRestore();
			}
			expect(holds()).toHaveLength(0);
			const cancelled = cancellations();
			expect(cancelled).toHaveLength(1);
			expect(cancelled[0]).toMatchObject({ why: "send-failed", transcript: session.sessionManager.getSessionId() });
		});

		it("a turn that fails after committing its input leaves the send it delivered alone", async () => {
			let sent = false;
			const harness = await createHarness({
				onSessionStop: async () => {
					if (sent) return;
					sent = true;
					await harness.session
						.sendCustomMessage(card("DELIVERED_THEN_FAILED"), { deliverAs: "aside", triggerTurn: true })
						.catch(() => {});
				},
			});
			const { session, mock } = harness;
			const failure = new Error("wake turn failed");
			await session.prompt("FIRST_TURN");
			// The wake turn the stranded aside starts fails after the loop commits its input.
			let failed = false;
			const remove = session.agent.addBeforeModelCallHook(async () => {
				if (failed || mock.calls.length === 0) return;
				failed = true;
				throw failure;
			});
			try {
				await settle(session);
			} finally {
				remove();
			}
			expect(failed).toBe(true);
			// The input reached the transcript: the record is delivered, so nothing cancels it afterwards.
			expect(JSON.stringify(session.sessionManager.getEntries())).toContain("DELIVERED_THEN_FAILED");
			expect(cancellations()).toHaveLength(0);
			await session.dispose();
			expect(cancellations()).toHaveLength(0);
		});
	});

	it("idle triggerTurn in an ACP session: one hold for the next client prompt, no idle request, delivered by that prompt", async () => {
		const { session, mock } = await createHarness({ acp: true });

		expect(await session.sendCustomMessage(card("IDLE_ACP_TRIGGER"), { triggerTurn: true })).toBe(false);
		await settle(session);

		expect(mock.calls).toHaveLength(0);
		const held = holds();
		expect(held).toHaveLength(1);
		expect(held[0]).toMatchObject({
			reason: "acp-client-owns-turns",
			release: "next-client-prompt",
			session: session.instanceKey,
			transcript: session.sessionManager.getSessionId(),
		});
		expect(held[0]!.sendId).toEqual(expect.any(String));

		await session.prompt("CLIENT_PROMPT");
		await settle(session);
		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("IDLE_ACP_TRIGGER");
		expect(requestsContaining(mock, "IDLE_ACP_TRIGGER")).toBe(1);
		// The delivery settles the hold: no second episode, no cancellation.
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("streaming nextTurn with triggerTurn: one hold for the scheduled continuation, which consumes it", async () => {
		const { session, mock } = await createHarness();
		const streamReached = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		let gated = false;
		const removeGate = session.agent.addBeforeModelCallHook(async () => {
			if (gated) return;
			gated = true;
			streamReached.resolve();
			await releaseStream.promise;
		});
		try {
			const running = session.prompt("FIRST_TURN");
			await streamReached.promise;
			expect(session.isStreaming).toBe(true);

			expect(
				await session.sendCustomMessage(card("STREAMING_NEXT_TURN"), { deliverAs: "nextTurn", triggerTurn: true }),
			).toBe(false);
			const held = holds();
			expect(held).toHaveLength(1);
			expect(held[0]).toMatchObject({
				reason: "streaming",
				release: "scheduled-continuation",
				transcript: session.sessionManager.getSessionId(),
			});

			releaseStream.resolve();
			await running;
			await settle(session);
		} finally {
			releaseStream.resolve();
			removeGate();
		}

		// The first request went out before the send; the continuation it scheduled carries it, once.
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).not.toContain("STREAMING_NEXT_TURN");
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("STREAMING_NEXT_TURN");
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("a hidden aside a client prompt took and an abort restored: two episodes under one send id, one delivery", async () => {
		const { session, mock } = await createHarness({ acp: true });
		expect(await session.sendCustomMessage(card("HIDDEN_ASIDE"), { deliverAs: "aside" })).toBe(false);
		expect(holds()).toHaveLength(1);
		let clientTurnActive = true;
		session.setClientBridge({
			capabilities: {},
			get deferAgentInitiatedTurns() {
				return !clientTurnActive;
			},
		});

		// The client prompt takes the hidden queue, then waits in pre-prompt maintenance, before any request.
		const maintenanceReached = Promise.withResolvers<void>();
		const releaseMaintenance = Promise.withResolvers<void>();
		const maintenance = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
			async () => {
				maintenanceReached.resolve();
				await releaseMaintenance.promise;
			},
		);
		try {
			const aborted = session.prompt("ABORTED_CLIENT_PROMPT");
			await maintenanceReached.promise;
			const abort = session.abort();
			releaseMaintenance.resolve();
			await abort;
			await aborted.catch(() => {});
			await settle(session);
		} finally {
			clientTurnActive = false;
			releaseMaintenance.resolve();
			maintenance.mockRestore();
		}
		expect(mock.calls).toHaveLength(0);

		const held = holds();
		expect(held).toHaveLength(2);
		expect(held[1]!.sendId).toBe(held[0]!.sendId);
		expect(held[0]).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt" });
		expect(held[1]).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt", restored: true });

		await session.prompt("REPLACEMENT_CLIENT_PROMPT");
		await settle(session);
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "HIDDEN_ASIDE")).toBe(1);
		expect(holds()).toHaveLength(2);
		expect(cancellations()).toHaveLength(0);
	});

	it("the same payload sent to two compacting sessions: distinct send ids, each held against its own transcript", async () => {
		const first = await createHarness();
		const second = await createHarness();
		const shared = card("SHARED_PAYLOAD");
		const compaction = holdContextReplacement(2);
		try {
			const sends = [
				first.session.sendCustomMessage(shared, { triggerTurn: true }),
				second.session.sendCustomMessage(shared, { triggerTurn: true }),
			];
			await setImmediate();
			const held = holds();
			expect(held).toHaveLength(2);
			expect(held.map(record => record.reason)).toEqual(["context-replacement", "context-replacement"]);
			expect(held.map(record => record.release)).toEqual(["context-replacement", "context-replacement"]);
			expect(held[0]!.sendId).not.toBe(held[1]!.sendId);
			expect(held.map(record => record.transcript)).toEqual([
				first.session.sessionManager.getSessionId(),
				second.session.sessionManager.getSessionId(),
			]);
			expect(held.map(record => record.session)).toEqual([first.session.instanceKey, second.session.instanceKey]);

			compaction.release();
			expect(await Promise.all(sends)).toEqual([true, true]);
			await settle(first.session);
			await settle(second.session);
		} finally {
			compaction.release();
			compaction.restore();
		}
		expect(requestsContaining(first.mock, "SHARED_PAYLOAD")).toBe(1);
		expect(requestsContaining(second.mock, "SHARED_PAYLOAD")).toBe(1);
		expect(holds()).toHaveLength(2);
	});

	it("compaction released after /new installs its file and before the generation bump: a transition hold and a cancellation on the old transcript", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		await session.prompt("OLD_TRANSCRIPT_TURN");
		await settle(session);
		const oldTranscript = session.sessionManager.getSessionId();
		const oldFile = session.sessionManager.getSessionFile();
		expect(oldFile).toEqual(expect.any(String));

		const compaction = holdContextReplacement(1);
		const installed = Promise.withResolvers<void>();
		const releaseInstall = Promise.withResolvers<void>();
		const original = SessionManager.prototype.newSession;
		const install = spyOn(SessionManager.prototype, "newSession").mockImplementationOnce(async function (
			this: SessionManager,
			...args: Parameters<SessionManager["newSession"]>
		) {
			const result = await original.apply(this, args);
			installed.resolve();
			await releaseInstall.promise;
			return result;
		});
		let sent: Promise<boolean> | undefined;
		let replaced: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("OUTGOING_SEND"), { triggerTurn: true });
			await setImmediate();
			expect(holds().map(record => record.reason)).toEqual(["context-replacement"]);

			replaced = session.newSession();
			await installed.promise;
			// The replacement transcript is installed; the generation has not moved yet.
			expect(session.sessionManager.getSessionId()).not.toBe(oldTranscript);
			expect(session.isSessionTransitioning).toBe(true);
			compaction.release();
			for (let i = 0; i < 5; i++) await setImmediate();

			const held = holds();
			expect(held).toHaveLength(2);
			expect(held[1]).toMatchObject({
				sendId: held[0]!.sendId,
				reason: "session-transition",
				release: "session-transition",
				transcript: oldTranscript,
				transcriptFile: oldFile,
			});

			releaseInstall.resolve();
			expect(await replaced).toBe(true);
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			compaction.release();
			compaction.restore();
			releaseInstall.resolve();
			install.mockRestore();
			await replaced?.catch(() => {});
			await sent?.catch(() => {});
		}

		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId: holds()[0]!.sendId,
			why: "transcript-replaced",
			transcript: oldTranscript,
			transcriptFile: oldFile,
		});
		// Nothing of the old send reaches the replacement transcript.
		expect(requestsContaining(mock, "OUTGOING_SEND")).toBe(0);
		await session.prompt("NEW_TRANSCRIPT_TURN");
		await settle(session);
		expect(requestsContaining(mock, "OUTGOING_SEND")).toBe(0);
	});

	it("a wake parked behind a pooled contract in an ACP session is delivered by the first client prompt after the contract clears", async () => {
		let sent = false;
		const harness = await createHarness({
			acp: true,
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await harness.session.sendCustomMessage(card("PARKED_WAKE_CARD"), {
					deliverAs: "aside",
					triggerTurn: true,
				});
			},
		});
		const { session, mock } = harness;
		const yieldReached = Promise.withResolvers<void>();
		const releaseYield = Promise.withResolvers<void>();
		const yieldWait = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			yieldReached.resolve();
			return releaseYield.promise;
		});
		try {
			// The client prompt's run strands the aside after its last aside poll; its wake starts
			// while the client prompt still owns the session, then waits for the yield contract.
			const clientTurn = session.prompt("CLIENT_PROMPT");
			await yieldReached.promise;
			await clientTurn;
			// A pooled contract takes the worker before the wake decides: the wake parks.
			void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			releaseYield.resolve();
			await setImmediate();
			await settle(session);
		} finally {
			releaseYield.resolve();
			yieldWait.mockRestore();
		}
		expect(mock.calls).toHaveLength(1);
		const heldWhilePooled = holds().at(-1);

		// A prompt while the contract stands is a pooled turn: it must not take the parked wake.
		await session.prompt("POOLED_CLIENT_PROMPT");
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "PARKED_WAKE_CARD")).toBe(0);

		// The contract clears with no client prompt in flight: the ACP client owns turns again.
		await session.setWorkPoolYieldItems([]);
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		const heldAfterClear = holds().at(-1);

		await session.prompt("FIRST_CLIENT_PROMPT_AFTER_CLEAR");
		await settle(session);
		expect(mock.calls).toHaveLength(3);
		expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("PARKED_WAKE_CARD");
		expect(requestsContaining(mock, "PARKED_WAKE_CARD")).toBe(1);
		expect(session.ircWakesPending).toBe(false);
		// The send's holds: parked behind the contract, then moved to the client's next prompt.
		expect(heldWhilePooled).toMatchObject({ reason: "pooled-contract", release: "pooled-contract-clear" });
		expect(heldAfterClear).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt" });
		expect(new Set(holds().map(record => record.sendId)).size).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("includes the pooled wake in the first client prompt even while the pool clear is finishing", async () => {
		let sent = false;
		const marker = "WAKE_DURING_POOL_CLEAR";
		const { session, mock } = await createHarness({
			acp: true,
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await session.sendCustomMessage(card(marker), { deliverAs: "aside", triggerTurn: true });
			},
		});
		const wakeReached = Promise.withResolvers<void>();
		const releaseWake = Promise.withResolvers<void>();
		const wake = spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(async () => {
			wakeReached.resolve();
			await releaseWake.promise;
		});
		const first = session.prompt("CLIENT_BEFORE_CONCURRENT_CLEAR");
		try {
			await wakeReached.promise;
			await first;
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			releaseWake.resolve();
			await settle(session);
		} finally {
			releaseWake.resolve();
			wake.mockRestore();
			await first.catch(() => {});
		}
		expect(holds().at(-1)).toMatchObject({ release: "pooled-contract-clear" });
		const refreshReached = Promise.withResolvers<void>();
		const releaseRefresh = Promise.withResolvers<void>();
		const refresh = spyOn(session, "proposeHeadRefresh").mockImplementationOnce(async () => {
			refreshReached.resolve();
			await releaseRefresh.promise;
		});
		const clearing = session.setWorkPoolYieldItems([]);
		try {
			await refreshReached.promise;
			await session.prompt("CLIENT_DURING_CONTRACT_CLEAR");
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain(marker);
		} finally {
			releaseRefresh.resolve();
			refresh.mockRestore();
			await clearing;
		}
		expect(cancellations()).toEqual([]);
	});

	it("keeps pooled IRC wakes deferred and in order while only ACP input can start a turn", async () => {
		const extensionMarkers = ["POOLED_EXTENSION_WAKE", "LATER_EXTENSION_ASIDE"];
		let stopCount = 0;
		const { session, mock } = await createHarness({
			acp: true,
			onSessionStop: async () => {
				const marker = extensionMarkers[stopCount++];
				if (marker) await session.sendCustomMessage(card(marker), { deliverAs: "aside", triggerTurn: true });
			},
		});
		const reached = Promise.withResolvers<void>();
		const releaseWake = Promise.withResolvers<void>();
		const yieldWait = spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(async () => {
			reached.resolve();
			await releaseWake.promise;
		});
		const first = session.prompt("CLIENT_BEFORE_POOL");
		try {
			await reached.promise;
			await first;
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			releaseWake.resolve();
			await settle(session);
		} finally {
			releaseWake.resolve();
			yieldWait.mockRestore();
			await first.catch(() => {});
		}
		const pooledHold = holds().at(-1);
		expect(pooledHold).toMatchObject({ reason: "pooled-contract", release: "pooled-contract-clear" });
		const ircMarkers = ["POOLED_IRC_FIRST", "POOLED_IRC_SECOND"];
		for (const body of ircMarkers) {
			expect(
				await session.deliverIrcMessage({ id: body, from: "other-agent", to: "worker", body, ts: Date.now() }),
			).toBe("woken");
			await settle(session);
		}
		expect(session.ircWakesPending).toBe(true);
		await session.prompt("POOLED_CLIENT_INPUT");
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		for (const marker of [...ircMarkers, ...extensionMarkers]) expect(requestsContaining(mock, marker)).toBe(0);

		// ACP marks a client turn live before session prompt setup. Let the pool clear settle
		// during that gap, while the live bridge no longer reports deferral.
		let prompting = true;
		session.setClientBridge({
			capabilities: {},
			get deferAgentInitiatedTurns() {
				return !prompting;
			},
		});
		const preparing = Promise.withResolvers<void>();
		const releasePreparation = Promise.withResolvers<void>();
		const prepare = spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementationOnce(
			async () => {
				preparing.resolve();
				await releasePreparation.promise;
				return undefined;
			},
		);
		const prompt = session.prompt("ACP_CLIENT_INPUT");
		try {
			await preparing.promise;
			await session.setWorkPoolYieldItems([]);
		} finally {
			releasePreparation.resolve();
			prepare.mockRestore();
			await prompt.finally(() => {
				prompting = false;
			});
		}
		expect(holds().findLast(record => record.sendId === pooledHold!.sendId)).toMatchObject({
			reason: "acp-client-owns-turns",
			release: "next-client-prompt",
		});
		await settle(session);
		expect(mock.calls).toHaveLength(3);
		const clientInput = JSON.stringify(mock.calls[2]!.context.messages);
		expect(clientInput).toContain("ACP_CLIENT_INPUT");
		for (const marker of ircMarkers) expect(clientInput).not.toContain(marker);
		for (const marker of extensionMarkers) expect(clientInput).toContain(marker);
		expect(clientInput.indexOf(extensionMarkers[0]!)).toBeLessThan(clientInput.indexOf(extensionMarkers[1]!));
		expect(session.ircWakesPending).toBe(true);

		// Let the next pool clear start the ordinary wake that ACP deferred.
		session.setClientBridge(undefined);
		await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
		await session.setWorkPoolYieldItems([]);
		await settle(session);
		expect(mock.calls).toHaveLength(4);
		const wakeInput = JSON.stringify(mock.calls[3]!.context.messages);
		for (const marker of ircMarkers) expect(wakeInput).toContain(marker);
		expect(wakeInput.indexOf(ircMarkers[0]!)).toBeLessThan(wakeInput.indexOf(ircMarkers[1]!));
		expect(session.ircWakesPending).toBe(false);
		expect(new Set(holds().map(record => record.sendId)).size).toBe(2);
		expect(cancellations()).toEqual([]);
	});
});
