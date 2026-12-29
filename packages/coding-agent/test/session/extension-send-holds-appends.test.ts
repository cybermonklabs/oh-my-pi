import { describe, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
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
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (images?.length) {
				normalizing.resolve();
				await releaseNormalization.promise;
			}
			return images;
		});
		const replacing = session.newSession({ drop: true });
		let sending: Promise<boolean> | undefined;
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
			const hold = holds().at(-1);
			expect(hold).toMatchObject({ transcript: outgoing, release: "image-normalization" });
			releaseDrop.resolve();
			await installed.promise;
			expect(manager.getSessionId()).not.toBe(outgoing);
			releaseNormalization.resolve();
			expect(await sending).toBe(false);
			expect(JSON.stringify(manager.getEntries())).not.toContain("OUTGOING_DELETE_APPEND");
			expect(cancellations()).toMatchObject([
				{ sendId: hold!.sendId, why: "transcript-replaced", transcript: outgoing },
			]);
			expect(await session.sendCustomMessage(card("CURRENT_DELETE_APPEND"))).toBe(false);
			expect(JSON.stringify(manager.getEntries())).toContain("CURRENT_DELETE_APPEND");
			releaseInstall.resolve();
			expect(await replacing).toBe(true);
		} finally {
			releaseDrop.resolve();
			releaseInstall.resolve();
			releaseNormalization.resolve();
			await sending?.catch(() => {});
			await replacing.catch(() => {});
			dropSpy.mockRestore();
			installSpy.mockRestore();
			normalizeSpy.mockRestore();
		}
		expect(mock.calls).toHaveLength(1);
	});

	it("gives an ACP client its pooled wake after the pooled run stops on routing", async () => {
		const marker = "EXTENSION_WAKE_AFTER_ROUTE_STOP";
		let sent = false;
		const { session, mock } = await createHarness({
			acp: true,
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await session.sendCustomMessage(card(marker), { deliverAs: "aside", triggerTurn: true });
			},
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const yieldWait = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			reached.resolve();
			return release.promise;
		});
		const clientTurn = session.prompt("CLIENT_BEFORE_POOL");
		try {
			await reached.promise;
			await clientTurn;
			void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			release.resolve();
			await setImmediate();
			await settle(session);
		} finally {
			release.resolve();
			yieldWait.mockRestore();
			await clientTurn.catch(() => {});
		}
		const parked = holds().at(-1);
		expect(parked).toMatchObject({ reason: "pooled-contract", release: "pooled-contract-clear" });
		session.agent.setRouteHook(async () => ({
			blocked: {
				code: "no_route",
				reason: "No route can serve the pool",
				retryable: false,
				route: "openai/gpt-test",
			},
		}));
		try {
			await session.prompt("ROUTE_STOPPED_POOL_PROMPT");
			await settle(session);
			expect(mock.calls).toHaveLength(1);
			await session.setWorkPoolYieldItems([]);
			await settle(session);
			expect(mock.calls).toHaveLength(1);
		} finally {
			session.agent.setRouteHook(undefined);
		}
		await session.prompt("FIRST_ELIGIBLE_CLIENT_PROMPT");
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain(marker);
		expect(requestsContaining(mock, marker)).toBe(1);
		expect(holds().at(-1)).toMatchObject({ sendId: parked!.sendId, release: "next-client-prompt" });
		expect(cancellations()).toEqual([]);
	});

	it("cancels a reserved record-only send that the transcript skips", async () => {
		const { session, mock } = await createHarness();
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const marker = "REJECTED_VIBE_CONTEXT_SEND";
		const transcript = session.sessionManager.getSessionId();
		// On this line plan context is durable. Vibe context is the reserved type the fold must skip.
		expect(
			await session.sendCustomMessage(
				{ ...card("DURABLE_PLAN_CONTEXT"), customType: PLAN_MODE_CONTEXT_MESSAGE_TYPE },
				{ deliverAs: "aside" },
			),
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
		expect(entries).toContain("DURABLE_PLAN_CONTEXT");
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
		session.sessionManager.seal();
		const marker = "EXTENSION_APPEND_AFTER_EXCLUSIVE_STOP";
		expect(await session.sendCustomMessage(card(marker))).toBe(false);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(marker);
		expect(cancellations()).toMatchObject([{ why: "send-failed", transcript }]);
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

	it("keeps a pooled wake parked while the run that stopped on routing holds, then the next prompt delivers it", async () => {
		const marker = "EXTENSION_WAKE_AFTER_ROUTE_STOP_NO_ACP";
		let sent = false;
		const { session, mock } = await createHarness({
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await session.sendCustomMessage(card(marker), { deliverAs: "aside", triggerTurn: true });
			},
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const yieldWait = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			reached.resolve();
			return release.promise;
		});
		const firstTurn = session.prompt("PROMPT_BEFORE_POOL");
		try {
			await reached.promise;
			await firstTurn;
			void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			release.resolve();
			await setImmediate();
			await settle(session);
		} finally {
			release.resolve();
			yieldWait.mockRestore();
			await firstTurn.catch(() => {});
		}
		const parked = holds().at(-1);
		expect(parked).toMatchObject({ reason: "pooled-contract", release: "pooled-contract-clear" });
		let routeChecks = 0;
		session.agent.setRouteHook(async () => {
			routeChecks++;
			return {
				blocked: {
					code: "no_route",
					reason: "No route can serve the pool",
					retryable: false,
					route: "openai/gpt-test",
				},
			};
		});
		try {
			await session.prompt("ROUTE_STOPPED_PROMPT").catch(() => {});
			await settle(session);
			const checksAtStop = routeChecks;
			expect(checksAtStop).toBeGreaterThan(0);
			// The pool clears while the route stop holds: the wake it releases starts no turn.
			await session.setWorkPoolYieldItems([]);
			await settle(session);
			expect(routeChecks).toBe(checksAtStop);
			expect(mock.calls).toHaveLength(1);
		} finally {
			session.agent.setRouteHook(undefined);
		}
		await session.prompt("PROMPT_AFTER_ROUTE_STOP");
		await settle(session);
		expect(requestsContaining(mock, marker)).toBe(1);
		expect(cancellations()).toEqual([]);
	});

	/**
	 * A turn whose pre-model hook throws records its input without a request (the agent loop's record-only emission).
	 * Its append, not the emission, decides the send: `fail` makes that append throw once.
	 */
	async function recordOnlyTurn(marker: string, fail: boolean) {
		const harness = await createHarness();
		const { session } = harness;
		const removeHook = session.agent.addBeforeModelCallHook(() => {
			throw new Error("pre-model hook failed");
		});
		const manager = session.sessionManager;
		const append = manager.appendCustomMessageEntry.bind(manager);
		let failures = fail ? 1 : 0;
		const appendSpy = spyOn(manager, "appendCustomMessageEntry").mockImplementation((...args) => {
			if (failures > 0 && JSON.stringify(args).includes(marker)) {
				failures--;
				throw new Error("transcript append failed");
			}
			return append(...args);
		});
		try {
			await session.sendCustomMessage(card(marker), { triggerTurn: true }).catch(() => {});
			await settle(session);
		} finally {
			appendSpy.mockRestore();
			removeHook();
		}
		return { ...harness, appendCalls: appendSpy.mock.calls.length, failuresLeft: failures };
	}

	it("withdraws a send a record-only turn emitted when its append fails", async () => {
		const marker = "RECORD_ONLY_APPEND_FAILED";
		const { session, mock, failuresLeft } = await recordOnlyTurn(marker, true);
		const transcript = session.sessionManager.getSessionId();
		// The append ran and failed: the send reached neither the model nor the transcript.
		expect(failuresLeft).toBe(0);
		expect(requestsContaining(mock, marker)).toBe(0);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(marker);
		expect(cancellations()).toMatchObject([{ why: "send-failed", transcript }]);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(marker);
	});

	it("control: a send a record-only turn emitted is delivered by the append that records it", async () => {
		const marker = "RECORD_ONLY_APPEND_RECORDED";
		const { session, mock } = await recordOnlyTurn(marker, false);
		expect(requestsContaining(mock, marker)).toBe(0);
		expect(JSON.stringify(session.sessionManager.getEntries())).toContain(marker);
		expect(cancellations()).toEqual([]);
	});
});
