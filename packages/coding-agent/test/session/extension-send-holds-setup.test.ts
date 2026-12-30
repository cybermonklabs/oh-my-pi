import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgRetryUsageAwareFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import {
	card,
	gateFirstModelCall,
	requestsContaining,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

/**
 * The setup waits of one extension send (`sendCustomMessage`): the startup extension load, the image normalization
 * of its record, and the usage check before the turn it asks for. Each wait that can block is a hold the log shows,
 * taken when the wait ends; a send whose setup fails is cancelled, not left held. A send that crosses a transcript
 * replacement during such a wait goes with the transcript it was admitted to: neither a queue, a turn nor an append
 * of the replacement takes it.
 */
describe("extension send setup waits", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;

	/** What {@link gateFirstModelCall} returns: a turn held at its first model call. */
	interface HeldModelCall {
		reached: Promise<void>;
		release: () => void;
		remove: () => void;
	}

	/** A card with an image, whose normalization a test can hold. */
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

	/** Holds the fixture image's normalization, which then returns its images or throws `failure`. */
	function holdImageNormalization(failure?: Error) {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const original = imageLoading.normalizeModelContextImages;
		const spy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (images, ...args) => {
			if (!held || !images?.some(image => image.data === "iVBORw0KGgo=")) return original(images, ...args);
			held = false;
			reached.resolve();
			await release.promise;
			if (failure) throw failure;
			return images;
		});
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/**
	 * Turns usage-aware fallback on for `session`, so its usage check before a turn can wait (a quota lookup, a
	 * fallback confirmation), and holds the first such check, which then passes or throws `failure`.
	 */
	function holdUsageCheck(session: AgentSession, failure?: Error) {
		cfgRetryUsageAwareFallback.override(session.settings, true);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const spy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
			reached.resolve();
			await release.promise;
			if (failure) throw failure;
			return false;
		});
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/** Holds the next switch in `setSessionFile`, after it changed the generation, then fails it: a rollback. */
	function holdFailingSwitch(target: AgentSession) {
		const reached = Promise.withResolvers<void>();
		const fail = Promise.withResolvers<void>();
		const spy = spyOn(target.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
			reached.resolve();
			await fail.promise;
			throw new Error("forced switch failure");
		});
		return { reached: reached.promise, fail: () => fail.resolve(), restore: () => spy.mockRestore() };
	}

	/** The entries of the session's current transcript, as text. */
	function transcript(session: AgentSession): string {
		return JSON.stringify(session.sessionManager.getEntries());
	}

	// ── Finding 1: a send admitted to a transcript a /new replaced reaches nothing of the replacement ──────────────

	it("an ACP send whose images normalize across a /new is cancelled with its transcript, not queued for the replacement's client prompt", async () => {
		const { session, mock } = await createHarness({ acp: true, persisted: true });
		const outgoing = session.sessionManager.getSessionId();
		const outgoingFile = session.sessionManager.getSessionFile();
		const normalize = holdImageNormalization();
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("ACP_OUTGOING_SEND"), { triggerTurn: true });
			await normalize.reached;
			expect(await session.newSession()).toBe(true);
			expect(session.sessionManager.getSessionId()).not.toBe(outgoing);
			normalize.release();
			expect(await sent).toBe(false);
		} finally {
			normalize.release();
			normalize.restore();
			await sent?.catch(() => {});
		}
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			why: "transcript-replaced",
			transcript: outgoing,
			transcriptFile: outgoingFile,
		});
		// The normalization wait ended before the check after it read the generation.
		expect(cancelled[0]).not.toHaveProperty("heldFor");

		await session.prompt("CLIENT_PROMPT_IN_REPLACEMENT");
		await settle(session);
		expect(requestsContaining(mock, "CLIENT_PROMPT_IN_REPLACEMENT")).toBe(1);
		expect(requestsContaining(mock, "ACP_OUTGOING_SEND")).toBe(0);
		expect(transcript(session)).not.toContain("ACP_OUTGOING_SEND");
		expect(holds().map(record => `${record.reason}/${record.release}`)).toEqual([
			"image-normalization/image-normalization",
		]);
		expect(holds()[0]).toMatchObject({ sendId: cancelled[0]!.sendId, transcript: outgoing });
	});

	it("a plain append whose images normalize across a /new is cancelled with its transcript, not appended to the replacement", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const outgoing = session.sessionManager.getSessionId();
		const normalize = holdImageNormalization();
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("OUTGOING_PLAIN_APPEND"));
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
		expect(cancellations()).toHaveLength(1);
		expect(cancellations()[0]).toMatchObject({ why: "transcript-replaced", transcript: outgoing });
		expect(transcript(session)).not.toContain("OUTGOING_PLAIN_APPEND");
		await session.prompt("PROMPT_IN_REPLACEMENT");
		await settle(session);
		expect(requestsContaining(mock, "OUTGOING_PLAIN_APPEND")).toBe(0);
	});

	it("a steer whose images normalize across a /new is cancelled with its transcript, not queued into the replacement's running turn", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const outgoing = session.sessionManager.getSessionId();
		const normalize = holdImageNormalization();
		let sent: Promise<boolean> | undefined;
		let running: Promise<unknown> | undefined;
		let gate: HeldModelCall | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("OUTGOING_STEER"), { deliverAs: "steer" });
			await normalize.reached;
			expect(await session.newSession()).toBe(true);
			// A turn of the replacement transcript streams when the send resumes.
			gate = gateFirstModelCall(session);
			running = session.prompt("TURN_IN_REPLACEMENT");
			await gate.reached;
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
		expect(cancellations()).toHaveLength(1);
		expect(cancellations()[0]).toMatchObject({ why: "transcript-replaced", transcript: outgoing });
		expect(requestsContaining(mock, "TURN_IN_REPLACEMENT")).toBeGreaterThan(0);
		expect(requestsContaining(mock, "OUTGOING_STEER")).toBe(0);
		expect(transcript(session)).not.toContain("OUTGOING_STEER");
	});

	it("a plain append is held while its images normalize across a switch that rolls back, and lands in its own transcript", async () => {
		const { session } = await createHarness({ persisted: true });
		const own = session.sessionManager.getSessionId();
		const normalize = holdImageNormalization();
		const failing = holdFailingSwitch(session);
		let sent: Promise<boolean> | undefined;
		let switched: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("APPEND_ACROSS_ROLLBACK"));
			await normalize.reached;
			expect(holds()).toHaveLength(1);
			expect(holds()[0]).toMatchObject({ reason: "image-normalization", release: "image-normalization" });
			switched = session.switchSession(path.join(h.tempDir.path(), "switch-target.jsonl"));
			await failing.reached;
			// The switch changed the generation and may still undo that: the send waits for it to decide.
			normalize.release();
			await setImmediate();
			expect(holds()).toHaveLength(2);
			expect(holds()[1]).toMatchObject({
				sendId: holds()[0]!.sendId,
				transcript: own,
				reason: "session-transition",
				release: "session-transition",
			});
			expect(transcript(session)).not.toContain("APPEND_ACROSS_ROLLBACK");
			failing.fail();
			await expect(switched).rejects.toThrow("forced switch failure");
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			normalize.release();
			normalize.restore();
			failing.fail();
			failing.restore();
			await switched?.catch(() => {});
			await sent?.catch(() => {});
		}
		expect(session.sessionManager.getSessionId()).toBe(own);
		expect(cancellations()).toHaveLength(0);
		expect(transcript(session)).toContain("APPEND_ACROSS_ROLLBACK");
		expect(holds()).toHaveLength(2);
	});

	/** A session whose run, as it settles, sends an aside with `triggerTurn`: a stranded wake, whose preparation fails. */
	async function strandedWakeWithFailingPreparation() {
		let sent = false;
		const harness = await createHarness({
			persisted: true,
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await harness.session.sendCustomMessage(card("STRANDED_WAKE"), { triggerTurn: true, deliverAs: "aside" });
			},
		});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let armed = true;
		const original = ExtensionRunner.prototype.emitBeforeAgentStart;
		const prepare = spyOn(ExtensionRunner.prototype, "emitBeforeAgentStart").mockImplementation(async function (
			this: ExtensionRunner,
			...args: Parameters<typeof original>
		) {
			// Upstream prepares an agent-authored extension wake with empty prompt text.
			if (!armed || args[0] !== "") return original.apply(this, args);
			armed = false;
			entered.resolve();
			await release.promise;
			throw new Error("wake preparation fault");
		});
		return {
			...harness,
			entered: entered.promise,
			release: () => release.resolve(),
			restore: () => prepare.mockRestore(),
		};
	}

	it("a stranded extension wake whose preparation fails after a /new is cancelled with its transcript, not folded into the replacement", async () => {
		const wake = await strandedWakeWithFailingPreparation();
		const { session, mock } = wake;
		const outgoing = session.sessionManager.getSessionId();
		try {
			await session.prompt("FIRST");
			await wake.entered;
			expect(await session.newSession()).toBe(true);
		} finally {
			wake.release();
			await settle(session);
			wake.restore();
		}
		expect(transcript(session)).not.toContain("STRANDED_WAKE");
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ why: "transcript-replaced", transcript: outgoing });
		await session.prompt("AFTER_NEW");
		await settle(session);
		expect(requestsContaining(mock, "AFTER_NEW")).toBe(1);
		expect(requestsContaining(mock, "STRANDED_WAKE")).toBe(0);
	});

	it("ends a failing wake's transition hold before cancelling it after replacement", async () => {
		const wake = await strandedWakeWithFailingPreparation();
		const { session } = wake;
		const transcriptId = session.sessionId;
		const installing = Promise.withResolvers<void>();
		const releaseInstall = Promise.withResolvers<void>();
		const install = session.sessionManager.newSession.bind(session.sessionManager);
		const spy = spyOn(session.sessionManager, "newSession").mockImplementationOnce(async (...args) => {
			installing.resolve();
			await releaseInstall.promise;
			return install(...args);
		});
		let replacing: Promise<boolean> | undefined;
		try {
			await session.prompt("STRAND_BEFORE_REPLACEMENT");
			await wake.entered;
			replacing = session.newSession();
			await installing.promise;
			wake.release();
			for (let i = 0; i < 500 && holds().at(-1)?.release !== "session-transition"; i++) await setImmediate();
			expect(holds().at(-1)).toMatchObject({ transcript: transcriptId, release: "session-transition" });
			releaseInstall.resolve();
			expect(await replacing).toBe(true);
			await settle(session);
		} finally {
			wake.release();
			releaseInstall.resolve();
			spy.mockRestore();
			wake.restore();
			await replacing?.catch(() => {});
		}
		expect(cancellations()).toEqual([
			expect.objectContaining({ sendId: holds()[0]!.sendId, transcript: transcriptId, why: "transcript-replaced" }),
		]);
		expect(cancellations()[0]).not.toHaveProperty("heldFor");
		expect(transcript(session)).not.toContain("STRANDED_WAKE");
	});

	it("control: a stranded extension wake whose preparation fails with no transition keeps its place in the transcript", async () => {
		const wake = await strandedWakeWithFailingPreparation();
		const { session, mock } = wake;
		try {
			await session.prompt("FIRST");
			await wake.entered;
		} finally {
			wake.release();
			await settle(session);
			wake.restore();
		}
		expect(transcript(session)).toContain("STRANDED_WAKE");
		expect(cancellations()).toHaveLength(0);
		expect(requestsContaining(mock, "STRANDED_WAKE")).toBe(0);
	});

	it("a stranded extension wake whose preparation fails during a switch that rolls back keeps its place in the transcript", async () => {
		const wake = await strandedWakeWithFailingPreparation();
		const { session } = wake;
		const own = session.sessionManager.getSessionId();
		const failing = holdFailingSwitch(session);
		let switched: Promise<boolean> | undefined;
		try {
			await session.prompt("FIRST");
			await wake.entered;
			switched = session.switchSession(path.join(h.tempDir.path(), "switch-target.jsonl"));
			await failing.reached;
			// The preparation fails while the switch may still undo its generation change.
			wake.release();
			await setImmediate();
			expect(holds().at(-1)).toMatchObject({
				sendId: holds()[0]!.sendId,
				transcript: own,
				reason: "session-transition",
				release: "session-transition",
			});
			expect(transcript(session)).not.toContain("STRANDED_WAKE");
			failing.fail();
			await expect(switched).rejects.toThrow("forced switch failure");
			await settle(session);
		} finally {
			wake.release();
			failing.fail();
			failing.restore();
			await switched?.catch(() => {});
			await settle(session);
			wake.restore();
		}
		expect(session.sessionManager.getSessionId()).toBe(own);
		expect(cancellations()).toHaveLength(0);
		expect(transcript(session)).toContain("STRANDED_WAKE");
	});

	// ── Finding 7: every setup wait that can block is a hold, and a failed setup cancels the send ──────────────────

	it("a send whose deferred extension load throws is cancelled send-failed, with the startup wait it was in", async () => {
		const { session } = await createHarness();
		const failure = new Error("sync loader fault");
		session.setDeferredExtensionLoader(() => {
			throw failure;
		});
		await expect(session.sendCustomMessage(card("STARTUP_FAILURE"))).rejects.toBe(failure);
		expect(holds()).toHaveLength(1);
		expect(holds()[0]).toMatchObject({ reason: "startup-extension-load", release: "startup-extension-load" });
		// Cancelled at once, not left to a disposal that skips startup waits.
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId: holds()[0]!.sendId,
			why: "send-failed",
			heldFor: "startup-extension-load",
			release: "startup-extension-load",
		});
		h.afterDispose.push(() => expect(cancellations()).toHaveLength(1));
	});

	it("a send is held while its images normalize, and the turn after the wait delivers it", async () => {
		const { session, mock } = await createHarness();
		const normalize = holdImageNormalization();
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("NORMALIZING_SEND"), { triggerTurn: true });
			await normalize.reached;
			expect(holds()).toHaveLength(1);
			expect(holds()[0]).toMatchObject({
				reason: "image-normalization",
				release: "image-normalization",
				releasedBy: expect.any(String),
				transcript: session.sessionManager.getSessionId(),
			});
			expect(cancellations()).toHaveLength(0);
			expect(requestsContaining(mock, "NORMALIZING_SEND")).toBe(0);
			normalize.release();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			normalize.release();
			normalize.restore();
			await sent?.catch(() => {});
		}
		expect(requestsContaining(mock, "NORMALIZING_SEND")).toBe(1);
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("a send whose image normalization throws is cancelled send-failed, with no wait behind it", async () => {
		const { session } = await createHarness();
		const failure = new Error("normalization fault");
		const normalize = holdImageNormalization(failure);
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("NORMALIZATION_FAILURE"));
			await normalize.reached;
			expect(holds()).toHaveLength(1);
			normalize.release();
			await expect(sent).rejects.toBe(failure);
		} finally {
			normalize.release();
			normalize.restore();
			await sent?.catch(() => {});
		}
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ sendId: holds()[0]!.sendId, why: "send-failed" });
		expect(cancelled[0]).not.toHaveProperty("heldFor");
		expect(transcript(session)).not.toContain("NORMALIZATION_FAILURE");
		h.afterDispose.push(() => expect(cancellations()).toHaveLength(1));
	});

	it("a disposal while a send's images normalize leaves the send to its dispatch, which cancels it as disposed", async () => {
		const { session } = await createHarness();
		const normalize = holdImageNormalization();
		const transcriptId = session.sessionManager.getSessionId();
		const append = spyOn(session.sessionManager, "appendCustomMessageEntry");
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("NORMALIZING_AT_DISPOSE"));
			await normalize.reached;
			expect(holds()).toHaveLength(1);
			await session.dispose();
			// The disposal fires no release of this wait: the normalization still ends, and the dispatch decides.
			expect(cancellations()).toHaveLength(0);
			normalize.release();
			expect(await sent).toBe(false);
			// Upstream rejects a resumed send once disposal has disconnected the agent.
			expect(JSON.stringify(append.mock.calls)).not.toContain("NORMALIZING_AT_DISPOSE");
			expect(transcript(session)).not.toContain("NORMALIZING_AT_DISPOSE");
			expect(JSON.stringify(session.agent.state.messages)).not.toContain("NORMALIZING_AT_DISPOSE");
		} finally {
			normalize.release();
			normalize.restore();
			append.mockRestore();
			await sent?.catch(() => {});
		}
		expect(cancellations()).toMatchObject([
			{ sendId: holds()[0]!.sendId, why: "disposed", transcript: transcriptId },
		]);
		expect(cancellations()[0]).not.toHaveProperty("heldFor");
		expect(holds()).toHaveLength(1);
	});

	it("an extension welcome turn is held while its usage check waits, and its turn delivers it", async () => {
		const { session, mock } = await createHarness();
		const check = holdUsageCheck(session);
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("WELCOME_TURN"), { triggerTurn: true });
			await check.reached;
			expect(holds()).toHaveLength(1);
			expect(holds()[0]).toMatchObject({
				reason: "usage-preflight",
				release: "usage-preflight",
				releasedBy: expect.any(String),
				transcript: session.sessionManager.getSessionId(),
			});
			expect(cancellations()).toHaveLength(0);
			expect(requestsContaining(mock, "WELCOME_TURN")).toBe(0);
			check.release();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			check.release();
			check.restore();
			await sent?.catch(() => {});
		}
		expect(requestsContaining(mock, "WELCOME_TURN")).toBe(1);
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
	});

	for (const [ending, failure] of [
		["passes", undefined],
		["throws", new Error("usage check fault")],
	] as const) {
		it(`a turn whose usage check spans a /new and ${ending} is cancelled with its transcript, with no wait behind it`, async () => {
			const { session, mock } = await createHarness({ persisted: true });
			const outgoing = session.sessionManager.getSessionId();
			const check = holdUsageCheck(session, failure);
			let sent: Promise<boolean> | undefined;
			try {
				sent = session.sendCustomMessage(card("CHECK_ACROSS_NEW"), { triggerTurn: true });
				await check.reached;
				expect(holds()).toHaveLength(1);
				expect(await session.newSession()).toBe(true);
				check.release();
				expect(await sent).toBe(false);
				await settle(session);
			} finally {
				check.release();
				check.restore();
				await sent?.catch(() => {});
			}
			const cancelled = cancellations();
			expect(cancelled).toHaveLength(1);
			expect(cancelled[0]).toMatchObject({
				sendId: holds()[0]!.sendId,
				why: "transcript-replaced",
				transcript: outgoing,
			});
			expect(cancelled[0]).not.toHaveProperty("heldFor");
			expect(transcript(session)).not.toContain("CHECK_ACROSS_NEW");
			expect(requestsContaining(mock, "CHECK_ACROSS_NEW")).toBe(0);
		});
	}

	it("a disposal while a send's usage check waits leaves the send to its dispatch, which cancels it as disposed", async () => {
		const { session, mock } = await createHarness();
		const transcriptId = session.sessionManager.getSessionId();
		const check = holdUsageCheck(session);
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("CHECKING_AT_DISPOSE"), { triggerTurn: true });
			await check.reached;
			expect(holds()).toHaveLength(1);
			await session.dispose();
			// The disposal fires no release of this wait: the check still ends, and the dispatch decides.
			expect(cancellations()).toHaveLength(0);
			check.release();
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			check.release();
			check.restore();
			await sent?.catch(() => {});
		}
		// Upstream's dispatch cannot start a turn or write a record after the agent disconnects.
		expect(requestsContaining(mock, "CHECKING_AT_DISPOSE")).toBe(0);
		expect(transcript(session)).not.toContain("CHECKING_AT_DISPOSE");
		expect(cancellations()).toMatchObject([
			{ sendId: holds()[0]!.sendId, why: "disposed", transcript: transcriptId },
		]);
		expect(cancellations()[0]).not.toHaveProperty("heldFor");
		expect(holds()).toHaveLength(1);
	});

	it("control: a text-only turn with usage-aware fallback off has no setup hold", async () => {
		const { session, mock } = await createHarness();
		expect(cfgRetryUsageAwareFallback.get(session.settings)).toBe(false);
		expect(await session.sendCustomMessage(card("TEXT_ONLY_TURN"), { triggerTurn: true })).toBe(true);
		await settle(session);
		expect(requestsContaining(mock, "TEXT_ONLY_TURN")).toBe(1);
		expect(holds()).toHaveLength(0);
		expect(cancellations()).toHaveLength(0);
	});
});
