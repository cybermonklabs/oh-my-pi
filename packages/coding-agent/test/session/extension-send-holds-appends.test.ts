import { describe, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { VIBE_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { card, requestsContaining, settle, useExtensionSendHarness } from "./extension-send-holds-harness";

describe("extension send appends the transcript replaces, skips or seals", () => {
	const { createHarness, holds, cancellations } = useExtensionSendHarness();

	it("cancels an append admitted during /delete when normalization ends after the replacement is installed", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		await session.prompt("FIRST_TRANSCRIPT");
		await settle(session);
		const manager = session.sessionManager;
		const outgoing = manager.getSessionId();
		const outgoingFile = manager.getSessionFile();
		const dropping = Promise.withResolvers<void>();
		const releaseDrop = Promise.withResolvers<void>();
		const installed = Promise.withResolvers<void>();
		const releaseInstall = Promise.withResolvers<void>();
		const normalizing = Promise.withResolvers<void>();
		const releaseNormalization = Promise.withResolvers<void>();
		const drop = manager.dropSession.bind(manager);
		const install = manager.newSession.bind(manager);
		const dropSpy = spyOn(manager, "dropSession").mockImplementationOnce(async file => {
			dropping.resolve();
			await releaseDrop.promise;
			return drop(file);
		});
		const installSpy = spyOn(manager, "newSession").mockImplementationOnce(async (...args) => {
			const result = await install(...args);
			installed.resolve();
			await releaseInstall.promise;
			return result;
		});
		let armed = true;
		const normalize = imageLoading.normalizeModelContextImages;
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(
			async (images, ...args) => {
				if (!armed || !images?.some(image => image.data === "iVBORw0KGgo=")) return normalize(images, ...args);
				armed = false;
				normalizing.resolve();
				await releaseNormalization.promise;
				return images;
			},
		);
		const replacing = session.newSession({ drop: true });
		let sending: Promise<boolean> | undefined;
		let current: Promise<boolean> | undefined;
		try {
			await dropping.promise;
			expect(manager.getSessionId()).toBe(outgoing);
			sending = session.sendCustomMessage({
				...card(""),
				content: [
					{ type: "text", text: "OUTGOING_DELETE_APPEND" },
					{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
				],
			});
			await normalizing.promise;
			const hold = holds().at(-1)!;
			expect(hold).toMatchObject({
				transcript: outgoing,
				transcriptFile: outgoingFile,
				reason: "image-normalization",
				release: "image-normalization",
				sessionGeneration: expect.any(Number),
			});
			releaseDrop.resolve();
			await installed.promise;
			const replacement = manager.getSessionId();
			const replacementFile = manager.getSessionFile();
			expect(replacement).not.toBe(outgoing);
			releaseNormalization.resolve();
			// Upstream waits for the transition to finish before either send can append.
			await setImmediate();
			expect(holds().at(-1)).toMatchObject({
				sendId: hold.sendId,
				transcript: outgoing,
				reason: "session-transition",
				release: "session-transition",
			});
			current = session.sendCustomMessage(card("CURRENT_DELETE_APPEND"));
			await setImmediate();
			const currentHold = holds().at(-1)!;
			expect(currentHold).toMatchObject({
				transcript: replacement,
				transcriptFile: replacementFile,
				reason: "session-transition",
				release: "session-transition",
				sessionGeneration: expect.any(Number),
			});
			expect(currentHold.sessionGeneration).not.toBe(hold.sessionGeneration);
			expect(currentHold.sendId).not.toBe(hold.sendId);
			expect(JSON.stringify(manager.getEntries())).not.toContain("CURRENT_DELETE_APPEND");
			releaseInstall.resolve();
			expect(await replacing).toBe(true);
			expect(await sending).toBe(false);
			expect(JSON.stringify(manager.getEntries())).not.toContain("OUTGOING_DELETE_APPEND");
			expect(cancellations()).toMatchObject([
				{ sendId: hold.sendId, why: "transcript-replaced", transcript: outgoing, transcriptFile: outgoingFile },
			]);
			expect(cancellations()[0]).not.toHaveProperty("heldFor");
			expect(await current).toBe(false);
			expect(JSON.stringify(manager.getEntries())).toContain("CURRENT_DELETE_APPEND");
		} finally {
			releaseDrop.resolve();
			releaseInstall.resolve();
			releaseNormalization.resolve();
			await sending?.catch(() => {});
			await current?.catch(() => {});
			await replacing.catch(() => {});
			dropSpy.mockRestore();
			installSpy.mockRestore();
			normalizeSpy.mockRestore();
		}
		expect(mock.calls).toHaveLength(1);
	});

	it("gives an ACP client its pooled wake after the pooled run stops before the model call", async () => {
		const marker = "EXTENSION_WAKE_AFTER_ROUTE_STOP";
		let sent = false;
		const { session, mock } = await createHarness({
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await session.sendCustomMessage(card(marker), { deliverAs: "aside", triggerTurn: true });
			},
		});
		let deferAgentInitiatedTurns = false;
		session.setClientBridge({
			capabilities: {},
			get deferAgentInitiatedTurns() {
				return deferAgentInitiatedTurns;
			},
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const yieldWait = spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(() => {
			reached.resolve();
			return release.promise;
		});
		const clientTurn = session.prompt("CLIENT_BEFORE_POOL");
		try {
			await reached.promise;
			await clientTurn;
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			release.resolve();
			await settle(session);
		} finally {
			release.resolve();
			yieldWait.mockRestore();
			await clientTurn.catch(() => {});
		}
		const parked = holds().at(-1);
		expect(parked).toMatchObject({ reason: "pooled-contract", release: "pooled-contract-clear" });
		deferAgentInitiatedTurns = true;
		// Tree C stops through its route hook. Upstream can stop at the pre-model gate.
		const stoppedInputs: string[] = [];
		const removeStop = session.agent.addBeforeModelCall(context => {
			stoppedInputs.push(JSON.stringify(context.messages));
			return { stop: true, reason: "No route can serve the pool" };
		});
		try {
			await session.prompt("ROUTE_STOPPED_POOL_PROMPT");
			await settle(session);
			expect(stoppedInputs).toHaveLength(1);
			expect(stoppedInputs[0]).toContain("ROUTE_STOPPED_POOL_PROMPT");
			expect(stoppedInputs[0]).not.toContain(marker);
			expect(holds().at(-1)).toEqual(parked);
			expect(mock.calls).toHaveLength(1);
			// The bridge still owns deferred wakes while its live deferral getter is false.
			// A queued follow-up must not keep the pool's wake in the IRC queue.
			deferAgentInitiatedTurns = false;
			session.agent.followUp({ role: "user", content: "QUEUED_AT_POOL_CLEAR", timestamp: Date.now() });
			await session.setWorkPoolYieldItems([]);
			expect(holds().at(-1)).toMatchObject({ sendId: parked!.sendId, release: "next-client-prompt" });
			session.agent.clearAllQueues();
			deferAgentInitiatedTurns = true;
			await settle(session);
			expect(stoppedInputs).toHaveLength(1);
			expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(marker);
			expect(mock.calls).toHaveLength(1);
		} finally {
			removeStop();
		}
		await session.prompt("FIRST_ELIGIBLE_CLIENT_PROMPT");
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain(marker);
		expect(requestsContaining(mock, marker)).toBe(1);
		expect(holds().at(-1)).toMatchObject({
			sendId: parked!.sendId,
			reason: "acp-client-owns-turns",
			release: "next-client-prompt",
		});
		expect(cancellations()).toEqual([]);
	});

	it("cancels a reserved record-only send that the transcript skips", async () => {
		const { session, mock } = await createHarness();
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const marker = "REJECTED_VIBE_CONTEXT_SEND";
		const transcript = session.sessionManager.getSessionId();
		// Upstream skips both reserved mode contexts at fold time. Keep a durable record-only control.
		const durable = "DURABLE_RECORD_ONLY_ASIDE";
		expect(
			await session.sendCustomMessage({ ...card(durable), excludeFromContext: true }, { deliverAs: "aside" }),
		).toBe(false);
		expect(
			await session.sendCustomMessage(
				{ ...card(marker), customType: VIBE_MODE_CONTEXT_MESSAGE_TYPE },
				{ deliverAs: "aside" },
			),
		).toBe(false);
		expect(await session.sendCustomMessage(card("ORDINARY_PLAN_ASIDE"), { deliverAs: "aside" })).toBe(false);
		await settle(session);
		const entries = JSON.stringify(session.sessionManager.getEntries());
		expect(entries).toContain(durable);
		expect(entries).toContain("ORDINARY_PLAN_ASIDE");
		expect(entries).not.toContain(marker);
		expect(mock.calls).toHaveLength(0);
		expect(cancellations()).toMatchObject([{ why: "send-failed", transcript }]);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(marker);
	});

	it("cancels an idle append when disposal has sealed the manager", async () => {
		const { session } = await createHarness();
		const transcript = session.sessionManager.getSessionId();
		await session.dispose();
		const marker = "EXTENSION_APPEND_AFTER_TERMINAL_SEAL";
		expect(await session.sendCustomMessage(card(marker))).toBe(false);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(marker);
		expect(cancellations()).toMatchObject([{ why: "disposed", transcript }]);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(marker);
	});

	// An exclusive stop (another writer took the file) seals the transcript of a session that stays live: the same
	// `seal()` a disposal calls, without the disposal.
	it("cancels an idle append as send-failed when an exclusive stop sealed the transcript of a live session", async () => {
		const { session } = await createHarness();
		const transcript = session.sessionManager.getSessionId();
		const recorded = "EXTENSION_APPEND_BEFORE_EXCLUSIVE_STOP";
		expect(await session.sendCustomMessage(card(recorded))).toBe(false);
		expect(session.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom_message", content: recorded }),
		);
		expect(JSON.stringify(session.agent.state.messages)).toContain(recorded);
		expect(cancellations()).toEqual([]);
		session.sessionManager.seal();
		const marker = "EXTENSION_APPEND_AFTER_EXCLUSIVE_STOP";
		expect(await session.sendCustomMessage(card(marker))).toBe(false);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(marker);
		expect(cancellations()).toMatchObject([{ why: "send-failed", transcript }]);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(marker);
	});

	it("cancels an idle append as disposed when disposal begins on an already sealed manager", async () => {
		const { session } = await createHarness();
		const { sessionManager } = session;
		const transcript = sessionManager.getSessionId();
		const marker = "APPEND_DURING_DISPOSAL_OF_SEALED_SESSION";
		sessionManager.seal();
		session.beginDispose();
		const append = spyOn(sessionManager, "appendCustomMessageEntry");
		try {
			expect(await session.sendCustomMessage(card(marker))).toBe(false);
			expect(append).toHaveBeenCalledTimes(1);
		} finally {
			append.mockRestore();
		}
		expect(cancellations()).toMatchObject([{ why: "disposed", transcript }]);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(marker);
	});

	it("withdraws a fold whose append a sealed transcript did not record, in a live session", async () => {
		const { session, mock } = await createHarness();
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const transcript = session.sessionManager.getSessionId();
		session.sessionManager.seal();
		const marker = "FOLD_AFTER_EXCLUSIVE_STOP";
		// Plan mode folds an aside that asks for no turn: its append decides the send.
		expect(await session.sendCustomMessage(card(marker), { deliverAs: "aside" })).toBe(false);
		await settle(session);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(marker);
		expect(cancellations()).toMatchObject([{ why: "send-failed", transcript }]);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(marker);
		expect(mock.calls).toHaveLength(0);
	});
});
