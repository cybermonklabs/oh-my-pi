import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { card, requestsContaining, settle, useExtensionSendHarness } from "./extension-send-holds-harness";

describe("extension send restores", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;

	it("uses the current prompt owner when a hidden take returns to a switch rollback", async () => {
		const { session, mock } = await createHarness({ acp: true, persisted: true });
		const marker = "ROLLBACK_HIDDEN_CARD";
		expect(await session.sendCustomMessage(card(marker), { triggerTurn: true })).toBe(false);
		expect(holds()).toHaveLength(1);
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
		const failure = new Error("forced switch rollback with a hidden take");
		const switchFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
			switchReached.resolve();
			await releaseSwitch.promise;
			throw failure;
		});
		const prompting = session.prompt("PROMPT_THAT_TOOK_THE_HIDDEN_CARD");
		let switching: Promise<boolean> | undefined;
		try {
			await Promise.race([
				maintenanceReached.promise,
				prompting.then(() => {
					throw new Error("Prompt finished before taking the hidden queue");
				}),
			]);
			switching = session.switchSession(path.join(h.tempDir.path(), "hidden-take-rollback.jsonl"));
			await Promise.race([
				switchReached.promise,
				switching.then(() => {
					throw new Error("Switch finished before installing its target");
				}),
			]);
			// Let the taken card return to the still-open rollback snapshot after ACP disconnects.
			session.setClientBridge(undefined);
			releaseMaintenance.resolve();
			await prompting.catch(() => {});
			releaseSwitch.resolve();
			await expect(switching).rejects.toBe(failure);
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
		expect(holds()[1]).toMatchObject({
			sendId: original!.sendId,
			reason: "awaiting-prompt",
			release: "next-prompt",
			restored: true,
		});

		await session.prompt("PROMPT_AFTER_ROLLBACK");
		await settle(session);
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, marker)).toBe(1);
		expect(cancellations()).toEqual([]);
	});

	it("cancels a queued stop continuation and lets a busy retry deliver the one it already took", async () => {
		const { session, mock } = await createHarness({ acp: true });
		expect(
			await session.sendCustomMessage(
				{ ...card("RETRY_STOP_CARD"), customType: "session-stop-continuation" },
				{ triggerTurn: true },
			),
		).toBe(false);
		const waiting = Promise.withResolvers<void>();
		const releaseRetry = Promise.withResolvers<void>();
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		let lostClaim = false;
		const promptSpy = spyOn(session.agent, "prompt").mockImplementationOnce(() => {
			lostClaim = true;
			return Promise.reject(new AgentBusyError());
		});
		const idleSpy = spyOn(session.agent, "waitForIdle").mockImplementation(() => {
			if (!lostClaim) return waitForIdle();
			// Only pause the retry's idle wait. The abort's own idle wait must still run.
			lostClaim = false;
			waiting.resolve();
			return releaseRetry.promise;
		});
		const retry = session.prompt("PROMPT_WITH_BUSY_RETRY");
		try {
			await Promise.race([
				waiting.promise,
				retry.then(() => {
					throw new Error("Prompt finished before waiting to retry its busy agent claim");
				}),
			]);
			expect(
				await session.sendCustomMessage(
					{ ...card("QUEUED_STOP_CARD"), customType: "session-stop-continuation" },
					{ deliverAs: "nextTurn" },
				),
			).toBe(false);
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
