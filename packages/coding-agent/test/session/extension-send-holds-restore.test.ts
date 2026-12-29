import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	card,
	gateFirstModelCall,
	requestsContaining,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

describe("extension send restores and withdrawals", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;
	const pooled = [{ id: "pool#1", index: 1 }];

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
			await session.setWorkPoolYieldItems(pooled);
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

		await session.setWorkPoolYieldItems([]);
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		expect(holds().findLast(record => record.sendId === pooledHold!.sendId)).toMatchObject({
			reason: "acp-client-owns-turns",
			release: "next-client-prompt",
		});
		await session.prompt("ACP_CLIENT_INPUT");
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
		await session.setWorkPoolYieldItems(pooled);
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

	for (const { acp, reason, release } of [
		{ acp: false, reason: "awaiting-prompt", release: "next-prompt" },
		{ acp: true, reason: "acp-client-owns-turns", release: "next-client-prompt" },
	]) {
		it(`releases an aborted scheduled continuation at ${release}`, async () => {
			const { session, mock } = await createHarness({ acp });
			const gate = gateFirstModelCall(session);
			const first = session.prompt("INITIAL_PROMPT");
			try {
				await gate.reached;
				expect(
					await session.sendCustomMessage(card("SCHEDULED_CARD"), { triggerTurn: true, deliverAs: "nextTurn" }),
				).toBe(false);
				expect(holds()).toHaveLength(1);
				expect(holds()[0]).toMatchObject({ reason: "streaming", release: "scheduled-continuation" });
				const aborting = session.abort();
				gate.release();
				await aborting;
			} finally {
				gate.release();
				gate.remove();
				await first.catch(() => {});
			}
			await settle(session);
			expect(requestsContaining(mock, "SCHEDULED_CARD")).toBe(0);
			const episodes = holds();
			expect(episodes).toHaveLength(2);
			expect(episodes[1]).toMatchObject({ sendId: episodes[0]!.sendId, reason, release, restored: true });
			expect(episodes[1]!.releasedBy).toStartWith(acp ? "the ACP client's next prompt" : "the next prompt");

			const beforePrompt = mock.calls.length;
			await session.prompt("REPLACEMENT_PROMPT");
			await settle(session);
			expect(mock.calls).toHaveLength(beforePrompt + 1);
			expect(JSON.stringify(mock.calls[beforePrompt]!.context.messages)).toContain("SCHEDULED_CARD");
			expect(requestsContaining(mock, "SCHEDULED_CARD")).toBe(1);
			expect(cancellations()).toEqual([]);
		});
	}

	for (const queue of ["pending queue", "unclaimed prompt take", "entire unclaimed prompt take"]) {
		it(`cancels an extension stop continuation removed from the ${queue}`, async () => {
			const { session, mock } = await createHarness({ acp: true });
			expect(
				await session.sendCustomMessage(
					{ ...card("FILTERED_CARD"), customType: "session-stop-continuation" },
					{ triggerTurn: true },
				),
			).toBe(false);
			const keepsCard = queue !== "entire unclaimed prompt take";
			if (keepsCard) expect(await session.sendCustomMessage(card("KEPT_CARD"), { triggerTurn: true })).toBe(false);
			const keepsAdvice = queue === "unclaimed prompt take";
			if (keepsAdvice) {
				await session.sendCustomMessage(
					{ ...card("PRESERVED_ADVICE"), customType: "advisor" },
					{ triggerTurn: true },
				);
			}
			const episodes = holds();
			expect(episodes).toHaveLength(keepsAdvice ? 3 : keepsCard ? 2 : 1);
			for (const episode of episodes) {
				expect(episode).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt" });
			}

			if (queue !== "pending queue") {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const maintenance = spyOn(
					SessionMaintenance.prototype,
					"runPrePromptCompactionIfNeeded",
				).mockImplementationOnce(async () => {
					entered.resolve();
					await release.promise;
				});
				const aborted = session.prompt("ABORTED_PROMPT");
				try {
					await entered.promise;
					await session.abort();
					expect(cancellations()).toEqual([]);
					await session.abort();
				} finally {
					release.resolve();
					maintenance.mockRestore();
					await aborted.catch(() => {});
				}
			} else await session.abort();
			await settle(session);
			expect(mock.calls).toHaveLength(0);
			expect(cancellations()).toHaveLength(1);
			expect(cancellations()[0]).toMatchObject({ sendId: episodes[0]!.sendId, why: "withdrawn" });
			if (queue === "pending queue") {
				expect(cancellations()[0]).toMatchObject({
					heldFor: "acp-client-owns-turns",
					release: "next-client-prompt",
				});
			} else {
				expect(cancellations()[0]).not.toHaveProperty("heldFor");
				if (keepsCard) {
					expect(holds().at(-1)).toMatchObject({
						sendId: episodes[1]!.sendId,
						release: "next-client-prompt",
						restored: true,
					});
				}
				if (keepsAdvice) {
					expect(holds().filter(record => record.sendId === episodes[2]!.sendId)).toHaveLength(1);
					expect(JSON.stringify(session.sessionManager.getEntries())).toContain("PRESERVED_ADVICE");
				}
			}

			await session.prompt("REPLACEMENT_PROMPT");
			await settle(session);
			expect(mock.calls).toHaveLength(1);
			expect(requestsContaining(mock, "FILTERED_CARD")).toBe(0);
			expect(requestsContaining(mock, "KEPT_CARD")).toBe(keepsCard ? 1 : 0);
			expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("FILTERED_CARD");
		});
	}

	it("uses the current prompt owner when a hidden take returns to a switch rollback", async () => {
		const { session, mock } = await createHarness({ acp: true });
		await session.sendCustomMessage(card("ROLLBACK_HIDDEN_CARD"), { triggerTurn: true });
		const [original] = holds();
		expect(original).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt" });
		const maintenanceReached = Promise.withResolvers<void>();
		const releaseMaintenance = Promise.withResolvers<void>();
		const maintenance = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
			async () => {
				maintenanceReached.resolve();
				await releaseMaintenance.promise;
			},
		);
		const switchReached = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		const switchError = new Error("forced switch rollback with a hidden take");
		const switchFile = spyOn(SessionManager.prototype, "setSessionFile").mockImplementationOnce(async () => {
			switchReached.resolve();
			await releaseSwitch.promise;
			throw switchError;
		});
		const prompting = session.prompt("PROMPT_THAT_TOOK_THE_HIDDEN_CARD");
		let switching: Promise<boolean> | undefined;
		try {
			await maintenanceReached.promise;
			switching = session.switchSession(path.join(h.tempDir.path(), "rollback-target.jsonl"));
			await switchReached.promise;
			session.setClientBridge(undefined);
			releaseMaintenance.resolve();
			await prompting.catch(() => {});
			releaseSwitch.resolve();
			await expect(switching).rejects.toBe(switchError);
		} finally {
			releaseMaintenance.resolve();
			releaseSwitch.resolve();
			maintenance.mockRestore();
			switchFile.mockRestore();
			await prompting.catch(() => {});
			await switching?.catch(() => {});
		}
		await settle(session);
		expect(mock.calls).toHaveLength(0);
		expect(holds()).toHaveLength(2);
		expect(holds().at(-1)).toMatchObject({
			sendId: original!.sendId,
			reason: "awaiting-prompt",
			release: "next-prompt",
			restored: true,
		});
		await session.prompt("PROMPT_AFTER_ROLLBACK");
		await settle(session);
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "ROLLBACK_HIDDEN_CARD")).toBe(1);
		expect(cancellations()).toEqual([]);
	});

	it("cancels a queued stop continuation and lets a busy retry deliver the one it already took", async () => {
		const { session, mock } = await createHarness({ acp: true });
		await session.sendCustomMessage(
			{ ...card("RETRY_STOP_CARD"), customType: "session-stop-continuation" },
			{ triggerTurn: true },
		);
		const waiting = Promise.withResolvers<void>();
		const releaseRetry = Promise.withResolvers<void>();
		const promptSpy = spyOn(session.agent, "prompt").mockRejectedValueOnce(new AgentBusyError());
		const idleSpy = spyOn(session.agent, "waitForIdle").mockImplementationOnce(async () => {
			waiting.resolve();
			await releaseRetry.promise;
		});
		const retry = session.prompt("PROMPT_WITH_BUSY_RETRY");
		try {
			await waiting.promise;
			// It is still in prompt setup, so this new next-turn send goes into the hidden queue.
			await session.sendCustomMessage(
				{ ...card("QUEUED_STOP_CARD"), customType: "session-stop-continuation" },
				{ deliverAs: "nextTurn" },
			);
			const episodes = holds();
			expect(episodes).toHaveLength(2);
			await session.abort();
			expect(cancellations().map(record => [record.sendId, record.why])).toEqual([
				[episodes[1]!.sendId, "withdrawn"],
			]);
			expect(mock.calls).toHaveLength(0);
			releaseRetry.resolve();
			await retry;
		} finally {
			releaseRetry.resolve();
			promptSpy.mockRestore();
			idleSpy.mockRestore();
			await retry.catch(() => {});
		}
		await settle(session);
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "RETRY_STOP_CARD")).toBe(1);
		expect(requestsContaining(mock, "QUEUED_STOP_CARD")).toBe(0);
		expect(cancellations()).toHaveLength(1);
	});
});
