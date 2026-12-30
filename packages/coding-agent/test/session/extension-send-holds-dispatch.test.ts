import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import {
	card,
	gateFirstModelCall,
	holdContextReplacement,
	requestsContaining,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

/**
 * The dispatch of one extension send (`sendCustomMessage` and the dispatch under it): where the send is
 * admitted to a transcript, every wait it makes between that admission and its delivery, and the exits
 * that cancel it. Each row reads the hold and cancellation records of one such path: the wait's gate and
 * release, whether a cancellation carries the wait it ended, and where the message was delivered.
 */
describe("extension send dispatch", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;

	/** What {@link gateFirstModelCall} returns: a turn held at its first model call. */
	interface HeldModelCall {
		reached: Promise<void>;
		release: () => void;
		remove: () => void;
	}

	/** A card whose image normalization a test holds, to outlast the session state it was sent in. */
	function imageCard(content: string) {
		return {
			customType: "ext-card",
			content: [
				{ type: "text" as const, text: content },
				{ type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" },
			],
			display: false,
			attribution: "agent" as const,
		};
	}

	/** Holds the first image normalization, the dispatch's await between its admission and its branch. */
	function holdImageNormalization() {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const spy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length || !held) return images;
			held = false;
			reached.resolve();
			await release.promise;
			return images;
		});
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/** Holds the next transition in `SessionManager.flush()`: after it disconnects the agent, before its bump. */
	function holdSessionTransition(target: AgentSession) {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const spy = spyOn(target.sessionManager, "flush").mockImplementation(async () => {
			if (!held) return;
			held = false;
			reached.resolve();
			await release.promise;
		});
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/** Holds the first turn preparation's usage preflight: the window before a turn is dispatched. */
	function holdTurnPreflight() {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const spy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async () => {
			if (!held) return false;
			held = false;
			reached.resolve();
			await release.promise;
			return false;
		});
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/** Holds the first `release` a dispatch claims, so the send's own exit throws after its branch ran. */
	function failAfterDispatch(failure: Error) {
		let armed = false;
		const spy = spyOn(SessionMaintenance.prototype, "claimPendingResume").mockImplementation(() =>
			armed
				? () => {
						armed = false;
						throw failure;
					}
				: undefined,
		);
		return {
			arm: () => {
				armed = true;
			},
			restore: () => spy.mockRestore(),
		};
	}

	it("a send admitted after the startup load names the transcript that load ended in", async () => {
		const { session, mock } = await createHarness({ acp: true, persisted: true });
		const loadStarted = Promise.withResolvers<void>();
		const releaseLoad = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loadStarted.resolve();
			await releaseLoad.promise;
		});
		const arrivedAt = session.sessionManager.getSessionId();
		const arrivedFile = session.sessionManager.getSessionFile();
		expect(arrivedFile).toEqual(expect.any(String));
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("ADMITTED_AFTER_LOAD"), { triggerTurn: true });
			await loadStarted.promise;
			// The send waits before any admission: that wait is logged against the session it arrived at.
			expect(holds()).toHaveLength(1);
			expect(holds()[0]).toMatchObject({
				reason: "startup-extension-load",
				release: "startup-extension-load",
				transcript: arrivedAt,
				transcriptFile: arrivedFile,
			});

			expect(await session.newSession()).toBe(true);
			releaseLoad.resolve();
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			releaseLoad.resolve();
			await sent?.catch(() => {});
		}

		const admittedTo = session.sessionManager.getSessionId();
		const admittedFile = session.sessionManager.getSessionFile();
		expect(admittedTo).not.toBe(arrivedAt);
		const held = holds();
		expect(held).toHaveLength(2);
		// The wait after the load names the transcript the load ended in, which the send was admitted to.
		expect(held[1]).toMatchObject({
			sendId: held[0]!.sendId,
			reason: "acp-client-owns-turns",
			release: "next-client-prompt",
			transcript: admittedTo,
			transcriptFile: admittedFile,
		});
		expect(held[1]!.sessionGeneration).not.toBe(held[0]!.sessionGeneration);
		expect(cancellations()).toHaveLength(0);

		await session.prompt("CLIENT_PROMPT_AFTER_NEW");
		await settle(session);
		expect(requestsContaining(mock, "ADMITTED_AFTER_LOAD")).toBe(1);
	});

	it("a send whose append fails after the startup load is cancelled with no wait behind it", async () => {
		const { session } = await createHarness();
		const loadStarted = Promise.withResolvers<void>();
		const releaseLoad = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loadStarted.resolve();
			await releaseLoad.promise;
		});
		const failure = new Error("append failed after the load");
		const append = spyOn(SessionManager.prototype, "appendCustomMessageEntry").mockImplementationOnce(() => {
			throw failure;
		});
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("FAILED_AFTER_LOAD"));
			await loadStarted.promise;
			expect(holds()).toHaveLength(1);
			releaseLoad.resolve();
			await expect(sent).rejects.toBe(failure);
		} finally {
			releaseLoad.resolve();
			append.mockRestore();
			await sent?.catch(() => {});
		}
		// The startup wait ended when the load did: the failure after it cancels a send in no wait at all.
		expect(holds()).toHaveLength(1);
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ sendId: holds()[0]!.sendId, why: "send-failed" });
		expect(cancelled[0]).not.toHaveProperty("heldFor");
	});

	for (const gate of ["session-transition", "startup-extension-load"] as const) {
		it(`releases ${gate} before maintenance admission can fail`, async () => {
			const { session } = await createHarness();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const wait = async () => {
				entered.resolve();
				await release.promise;
			};
			const reloading = gate === "session-transition" ? session.reloadAll(wait) : undefined;
			if (!reloading) session.setDeferredExtensionLoader(wait);
			else await entered.promise;
			const failure = new Error("failed immediately on entering dispatch");
			const claim = spyOn(SessionMaintenance.prototype, "claimPendingResume").mockImplementationOnce(() => {
				throw failure;
			});
			const sending = session.sendCustomMessage(card("FAILED_AT_MAINTENANCE_ADMISSION"));
			try {
				await entered.promise;
				expect(holds()).toEqual([expect.objectContaining({ reason: gate, release: gate })]);
				release.resolve();
				await expect(sending).rejects.toBe(failure);
				expect(cancellations()).toEqual([
					expect.objectContaining({ sendId: holds()[0]!.sendId, why: "send-failed" }),
				]);
				expect(cancellations()[0]).not.toHaveProperty("heldFor");
			} finally {
				release.resolve();
				claim.mockRestore();
				await sending.catch(() => {});
				await reloading?.catch(() => {});
			}
		});
	}

	it("a disposal that lands while a send waits out a history replacement cancels it with no wait behind it", async () => {
		const { session } = await createHarness();
		const compaction = holdContextReplacement(1);
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("DISPOSED_IN_REPLACEMENT"), { triggerTurn: true });
			await setImmediate();
			expect(holds()).toHaveLength(1);
			expect(holds()[0]).toMatchObject({ reason: "context-replacement", release: "context-replacement" });

			// Disposal begins, and the replacement releases before the disposal's own cancellation sweep.
			session.beginDispose();
			compaction.release();
			expect(await sent).toBe(false);
			await session.dispose();
		} finally {
			compaction.release();
			compaction.restore();
			await sent?.catch(() => {});
		}
		// The replacement released before the disposal finished: the send left that wait and the
		// disposal check below it, not the wait, is what cancels it.
		expect(holds()).toHaveLength(1);
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ sendId: holds()[0]!.sendId, why: "disposed" });
		expect(cancelled[0]).not.toHaveProperty("heldFor");
	});

	it("a /new that commits while a send waits out its transition cancels it with no wait behind it", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const outgoing = session.sessionManager.getSessionId();
		const outgoingFile = session.sessionManager.getSessionFile();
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
			sent = session.sendCustomMessage(card("WAITED_OUT_TRANSITION"), { triggerTurn: true });
			await setImmediate();
			replaced = session.newSession();
			await installed.promise;
			compaction.release();
			for (let i = 0; i < 5; i++) await setImmediate();
			expect(holds().map(record => record.reason)).toEqual(["context-replacement", "session-transition"]);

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
		// The transition wait ended before the generation check read it: the cancellation carries no wait.
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId: holds()[0]!.sendId,
			why: "transcript-replaced",
			transcript: outgoing,
			transcriptFile: outgoingFile,
		});
		expect(cancelled[0]).not.toHaveProperty("heldFor");
		expect(requestsContaining(mock, "WAITED_OUT_TRANSITION")).toBe(0);
	});

	for (const [name, deliverAs, marker] of [
		["a plain idle append", undefined, "FAILED_AFTER_PLAIN_APPEND"],
		["an idle nextTurn append", "nextTurn", "FAILED_AFTER_NEXT_TURN_APPEND"],
	] as const) {
		it(`a failure after ${name} leaves the send it delivered alone`, async () => {
			const { session } = await createHarness();
			const failure = new Error("exit failed after the append");
			const exit = failAfterDispatch(failure);
			try {
				exit.arm();
				await expect(session.sendCustomMessage(card(marker), { deliverAs })).rejects.toBe(failure);
			} finally {
				exit.restore();
			}
			// The append delivered it before the failure: a delivered send is never cancelled.
			expect(JSON.stringify(session.sessionManager.getEntries())).toContain(marker);
			expect(holds()).toHaveLength(0);
			expect(cancellations()).toHaveLength(0);
		});
	}

	it("a failure after a queue took the send leaves its wait standing", async () => {
		const { session, mock } = await createHarness();
		const failure = new Error("exit failed after the queue took it");
		const exit = failAfterDispatch(failure);
		const streamReached = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		let gated = false;
		const removeGate = session.agent.addBeforeModelCallHook(async () => {
			if (gated) return;
			gated = true;
			streamReached.resolve();
			await releaseStream.promise;
		});
		let running: Promise<unknown> | undefined;
		try {
			running = session.prompt("TURN_THAT_TAKES_THE_STEER");
			await streamReached.promise;
			exit.arm();
			await expect(session.sendCustomMessage(card("QUEUED_THEN_FAILED"), { deliverAs: "steer" })).rejects.toBe(
				failure,
			);
			// The queue took the record, so the wait it parked on is the one that still delivers it.
			expect(holds()).toHaveLength(1);
			expect(holds()[0]).toMatchObject({ reason: "streaming", release: "running-turn" });
			expect(cancellations()).toHaveLength(0);
			releaseStream.resolve();
			await running;
			await settle(session);
		} finally {
			releaseStream.resolve();
			removeGate();
			exit.restore();
			await running?.catch(() => {});
		}
		expect(requestsContaining(mock, "QUEUED_THEN_FAILED")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("a streaming nextTurn without a turn request waits for the next prompt, which delivers it", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		let running: Promise<unknown> | undefined;
		try {
			running = session.prompt("TURN_BEFORE_NEXT_TURN_SEND");
			await gate.reached;
			expect(await session.sendCustomMessage(card("STREAMING_NEXT_TURN"), { deliverAs: "nextTurn" })).toBe(false);
			expect(holds()).toHaveLength(1);
			expect(holds()[0]).toMatchObject({ reason: "streaming", release: "next-prompt" });
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			await running?.catch(() => {});
		}
		// The turn it was sent during takes no hidden next-turn message; the next prompt does.
		expect(requestsContaining(mock, "STREAMING_NEXT_TURN")).toBe(0);
		await session.prompt("PROMPT_THAT_TAKES_IT");
		await settle(session);
		expect(requestsContaining(mock, "STREAMING_NEXT_TURN")).toBe(1);
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("an idle nextTurn with a turn request in an ACP session waits for the client's next prompt", async () => {
		const { session, mock } = await createHarness({ acp: true });
		expect(
			await session.sendCustomMessage(card("ACP_IDLE_NEXT_TURN"), { deliverAs: "nextTurn", triggerTurn: true }),
		).toBe(false);
		await settle(session);
		// The client owns turns: the request starts none here.
		expect(mock.calls).toHaveLength(0);
		expect(holds()).toHaveLength(1);
		expect(holds()[0]).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt" });

		await session.prompt("CLIENT_PROMPT_TAKES_IT");
		await settle(session);
		expect(requestsContaining(mock, "ACP_IDLE_NEXT_TURN")).toBe(1);
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("the second of two asides sent at once waits for the turn the first one started", async () => {
		const { session, mock } = await createHarness();
		const sends = await Promise.all([
			session.sendCustomMessage(card("FIRST_CONCURRENT_ASIDE"), { deliverAs: "aside", triggerTurn: true }),
			session.sendCustomMessage(card("SECOND_CONCURRENT_ASIDE"), { deliverAs: "aside", triggerTurn: true }),
		]);
		expect(sends[1]).toBe(false);
		// The first send's turn claimed the session between the second's two checks: it queues behind it.
		const held = holds();
		expect(held).toHaveLength(1);
		expect(held[0]).toMatchObject({ reason: "streaming", release: "turn-step-boundary" });
		await settle(session);
		expect(requestsContaining(mock, "SECOND_CONCURRENT_ASIDE")).toBeGreaterThan(0);
		expect(cancellations()).toHaveLength(0);
	});

	it("refuses a new aside as soon as disposal begins", async () => {
		const { session, mock } = await createHarness();
		session.beginDispose();
		expect(await session.sendCustomMessage(card("ASIDE_DURING_DISPOSAL"), { deliverAs: "aside" })).toBe(false);
		expect(cancellations()).toEqual([expect.objectContaining({ why: "disposed" })]);
		expect(holds()).toEqual([]);
		expect(mock.calls).toHaveLength(0);
	});

	it("cancels an image send that resumes after the client session disposes", async () => {
		const { session, mock } = await createHarness({ acp: true });
		const normalize = holdImageNormalization();
		const marker = "IMAGE_AFTER_DISPOSE";
		const sent = session.sendCustomMessage(imageCard(marker), { triggerTurn: true });
		try {
			await normalize.reached;
			await session.dispose();
			normalize.release();
			expect(await sent).toBe(false);
		} finally {
			normalize.release();
			normalize.restore();
			await sent.catch(() => {});
		}
		expect(holds().map(record => record.release)).toEqual(["image-normalization"]);
		expect(cancellations()).toEqual([expect.objectContaining({ sendId: holds()[0]!.sendId, why: "disposed" })]);
		expect(requestsContaining(mock, marker)).toBe(0);
	});

	it("keeps a send admitted after /new installed its file on the new transcript", async () => {
		const { session } = await createHarness({ persisted: true });
		const installed = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const install = SessionManager.prototype.newSession;
		const spy = spyOn(SessionManager.prototype, "newSession").mockImplementationOnce(async function (
			this: SessionManager,
			...args: Parameters<typeof install>
		) {
			await install.apply(this, args);
			installed.resolve();
			await release.promise;
		});
		const marker = "SEND_TO_NEWLY_INSTALLED_TRANSCRIPT";
		const replacing = session.newSession();
		let sent: Promise<boolean> | undefined;
		try {
			await installed.promise;
			const transcript = session.sessionId;
			sent = session.sendCustomMessage(card(marker));
			await setImmediate();
			release.resolve();
			expect(await replacing).toBe(true);
			expect(await sent).toBe(false);
			expect(session.sessionId).toBe(transcript);
		} finally {
			release.resolve();
			spy.mockRestore();
			await replacing.catch(() => {});
			await sent?.catch(() => {});
		}
		expect(JSON.stringify(session.sessionManager.getEntries())).toContain(marker);
		expect(cancellations()).toEqual([]);
	});

	it("rejects a late append when only the underlying transcript identity changed", async () => {
		const { session } = await createHarness({ persisted: true });
		const manager = session.sessionManager;
		const outgoing = manager.getSessionId();
		const normalize = holdImageNormalization();
		const marker = "IMAGE_FROM_OLD_MANAGER_TRANSCRIPT";
		const sending = session.sendCustomMessage(imageCard(marker));
		try {
			await normalize.reached;
			expect(holds()).toEqual([expect.objectContaining({ transcript: outgoing, release: "image-normalization" })]);
			// Change the manager's transcript without touching AgentSession's generation.
			await manager.newSession();
			expect(manager.getSessionId()).not.toBe(outgoing);
			normalize.release();
			expect(await sending).toBe(false);
		} finally {
			normalize.release();
			normalize.restore();
			await sending.catch(() => {});
		}
		expect(cancellations()).toEqual([
			expect.objectContaining({ sendId: holds()[0]!.sendId, why: "transcript-replaced", transcript: outgoing }),
		]);
		expect(JSON.stringify(manager.getEntries())).not.toContain(marker);
	});

	it("cancels an aside when disposal wins before its generation check can finish", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const normalize = holdImageNormalization();
		const switchReached = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		const switchFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
			switchReached.resolve();
			await releaseSwitch.promise;
			throw new Error("rollback after disposal");
		});
		const transcript = session.sessionId;
		const marker = "DISPOSE_DURING_GENERATION_CHECK";
		const sending = session.sendCustomMessage(imageCard(marker), { deliverAs: "aside" });
		let switching: Promise<boolean> | undefined;
		try {
			await normalize.reached;
			switching = session.switchSession(path.join(h.tempDir.path(), "dispose-during-generation.jsonl"));
			await switchReached.promise;
			normalize.release();
			await setImmediate();
			expect(holds().map(hold => hold.release)).toEqual(["image-normalization"]);
			await session.dispose();
			expect(cancellations()).toEqual([]);
			releaseSwitch.resolve();
			await expect(switching).rejects.toThrow("rollback after disposal");
			expect(await sending).toBe(false);
		} finally {
			normalize.release();
			normalize.restore();
			releaseSwitch.resolve();
			switchFile.mockRestore();
			await Promise.allSettled([switching, sending]);
		}
		expect(cancellations()).toEqual([
			expect.objectContaining({ sendId: holds()[0]!.sendId, transcript, why: "disposed" }),
		]);
		expect(cancellations()[0]).not.toHaveProperty("heldFor");
		expect(requestsContaining(mock, marker)).toBe(0);
	});

	it("an idle aside whose images normalize across a /new is cancelled with the transcript it was sent to", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const outgoing = session.sessionManager.getSessionId();
		const outgoingFile = session.sessionManager.getSessionFile();
		const normalize = holdImageNormalization();
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("IDLE_ASIDE_REPLACED"), { deliverAs: "aside", triggerTurn: true });
			await normalize.reached;
			expect(await session.newSession()).toBe(true);
			normalize.release();
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			normalize.release();
			normalize.restore();
			await sent?.catch(() => {});
		}
		expect(holds().map(record => record.release)).toEqual(["image-normalization"]);
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			why: "transcript-replaced",
			transcript: outgoing,
			transcriptFile: outgoingFile,
		});
		expect(cancelled[0]).not.toHaveProperty("heldFor");
		expect(requestsContaining(mock, "IDLE_ASIDE_REPLACED")).toBe(0);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("IDLE_ASIDE_REPLACED");
	});

	it("an aside whose images normalize across a /new is cancelled although the replacement session streams", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const outgoing = session.sessionManager.getSessionId();
		const normalize = holdImageNormalization();
		let sent: Promise<boolean> | undefined;
		let running: Promise<unknown> | undefined;
		let gate: HeldModelCall | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("STREAMING_ASIDE_REPLACED"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await normalize.reached;
			expect(await session.newSession()).toBe(true);
			// A turn of the replacement session is streaming when the send resumes.
			gate = gateFirstModelCall(session);
			running = session.prompt("TURN_IN_REPLACEMENT_SESSION");
			await gate.reached;
			expect(session.isStreaming).toBe(true);
			normalize.release();
			expect(await sent).toBe(false);
			gate.release();
			await running;
			await settle(session);
		} finally {
			normalize.release();
			normalize.restore();
			gate?.release();
			gate?.remove();
			await running?.catch(() => {});
			await sent?.catch(() => {});
		}
		expect(holds().map(record => record.release)).toEqual(["image-normalization"]);
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ why: "transcript-replaced", transcript: outgoing });
		// The running turn of the new transcript does not take a record of the one it replaced.
		expect(requestsContaining(mock, "STREAMING_ASIDE_REPLACED")).toBe(0);
	});

	it("an aside that meets a transition mid-flight waits for it, and its commit cancels the send", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const outgoing = session.sessionManager.getSessionId();
		const outgoingFile = session.sessionManager.getSessionFile();
		const normalize = holdImageNormalization();
		const transition = holdSessionTransition(session);
		let sent: Promise<boolean> | undefined;
		let started: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("ASIDE_IN_TRANSITION"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await normalize.reached;
			started = session.newSession();
			// The transition has disconnected the agent and has not bumped the generation yet.
			await transition.reached;
			normalize.release();
			await setImmediate();
			const episodes = holds();
			expect(episodes.map(record => record.release)).toEqual(["image-normalization", "session-transition"]);
			const held = episodes.slice(1);
			expect(held[0]).toMatchObject({
				reason: "session-transition",
				release: "session-transition",
				transcript: outgoing,
				transcriptFile: outgoingFile,
			});

			transition.release();
			expect(await started).toBe(true);
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			normalize.release();
			normalize.restore();
			transition.release();
			transition.restore();
			await started?.catch(() => {});
			await sent?.catch(() => {});
		}
		// The transition committed: it owns the record it was handed, and the send ends with it.
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId: holds()[0]!.sendId,
			why: "transcript-replaced",
			heldFor: "session-transition",
			release: "session-transition",
		});
		expect(requestsContaining(mock, "ASIDE_IN_TRANSITION")).toBe(0);
	});

	it("an ACP aside whose client prompt ends during its generation wait goes to the client's next prompt", async () => {
		const { session, mock } = await createHarness({ acp: true });
		const normalize = holdImageNormalization();
		const switchPaused = Promise.withResolvers<void>();
		const failSwitch = Promise.withResolvers<void>();
		const setSessionFile = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			switchPaused.resolve();
			await failSwitch.promise;
			throw new Error("forced switch failure");
		});
		const keyRequested = Promise.withResolvers<void>();
		const key = Promise.withResolvers<string | undefined>();
		const keyLookup = spyOn(ModelRegistry.prototype, "getApiKey").mockImplementationOnce(async () => {
			keyRequested.resolve();
			return key.promise;
		});
		let sent: Promise<boolean> | undefined;
		let switched: Promise<boolean> | undefined;
		let refused: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("ACP_LATE_ASIDE"), { deliverAs: "aside", triggerTurn: true });
			await normalize.reached;
			// The switch changes the generation, then fails and restores it; a client prompt's setup
			// holds the session meanwhile, and ends before the send's generation wait does.
			switched = session.switchSession(path.join(h.tempDir.path(), "switch-target.jsonl"));
			await switchPaused.promise;
			refused = session.prompt("CLIENT_SETUP");
			await keyRequested.promise;
			expect(session.isStreaming).toBe(true);

			normalize.release();
			await setImmediate();
			key.resolve(undefined);
			await expect(refused).rejects.toThrow();
			failSwitch.resolve();
			await expect(switched).rejects.toThrow("forced switch failure");
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			normalize.release();
			normalize.restore();
			key.resolve(undefined);
			failSwitch.resolve();
			keyLookup.mockRestore();
			setSessionFile.mockRestore();
			await switched?.catch(() => {});
			await refused?.catch(() => {});
			await sent?.catch(() => {});
		}
		expect(mock.calls).toHaveLength(0);
		expect(holds().at(-1)).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt" });
		expect(cancellations()).toHaveLength(0);

		await session.prompt("CLIENT_TURN_AFTER_ROLLBACK");
		await settle(session);
		expect(requestsContaining(mock, "ACP_LATE_ASIDE")).toBe(1);
	});

	it("an aside whose prompt went unclaimed while a run started waits for that turn's step boundary", async () => {
		const { session, mock } = await createHarness();
		const preflight = holdTurnPreflight();
		let sent: Promise<boolean> | undefined;
		let running: Promise<unknown> | undefined;
		let gate: HeldModelCall | undefined;
		try {
			sent = session.sendCustomMessage(card("UNCLAIMED_THEN_QUEUED"), { deliverAs: "aside", triggerTurn: true });
			await preflight.reached;
			// The interrupt ends the aside's own turn setup; a prompt then starts a run of its own.
			await session.abort();
			gate = gateFirstModelCall(session);
			running = session.prompt("RUN_DURING_THE_PREPARATION");
			await gate.reached;
			expect(session.agent.state.isStreaming).toBe(true);

			preflight.release();
			expect(await sent).toBe(false);
			const held = holds();
			expect(held).toHaveLength(1);
			expect(held[0]).toMatchObject({ reason: "streaming", release: "turn-step-boundary" });
			gate.release();
			await running;
			await settle(session);
		} finally {
			preflight.release();
			preflight.restore();
			gate?.release();
			gate?.remove();
			await running?.catch(() => {});
			await sent?.catch(() => {});
		}
		expect(requestsContaining(mock, "UNCLAIMED_THEN_QUEUED")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("an aside whose prompt went unclaimed after a /new is cancelled with the transcript it was sent to", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const outgoing = session.sessionManager.getSessionId();
		const preflight = holdTurnPreflight();
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("UNCLAIMED_AFTER_NEW"), { deliverAs: "aside", triggerTurn: true });
			await preflight.reached;
			expect(await session.newSession()).toBe(true);
			preflight.release();
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			preflight.release();
			preflight.restore();
			await sent?.catch(() => {});
		}
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ why: "transcript-replaced", transcript: outgoing });
		// Not folded into the replacement transcript, and no turn of its own there.
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("UNCLAIMED_AFTER_NEW");
		expect(requestsContaining(mock, "UNCLAIMED_AFTER_NEW")).toBe(0);
	});
});
