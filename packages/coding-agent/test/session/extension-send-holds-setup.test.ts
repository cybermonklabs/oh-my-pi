import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import * as memoryBackendResolve from "@oh-my-pi/pi-coding-agent/memory-backend/resolve";
import { offBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/off-backend";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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

	/** Holds the first image normalization, which then returns its images or throws `failure`. */
	function holdImageNormalization(failure?: Error) {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const spy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length || !held) return images;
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
		let held = true;
		const spy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async () => {
			if (!held) return false;
			held = false;
			reached.resolve();
			await release.promise;
			if (failure) throw failure;
			return false;
		});
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/** Holds the next switch in `setSessionFile`, after it changed the generation, then fails it: a rollback. */
	function holdFailingSwitch() {
		const reached = Promise.withResolvers<void>();
		const fail = Promise.withResolvers<void>();
		const spy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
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
		const failing = holdFailingSwitch();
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
			for (let i = 0; i < 5; i++) await setImmediate();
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
		expect(holds()).toHaveLength(1);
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
		const prepare = spyOn(ExtensionRunner.prototype, "emitBeforeAgentStart").mockImplementation(
			async (_prompt, _images, _systemPrompt, reason) => {
				if (reason !== "wake") return undefined;
				entered.resolve();
				await release.promise;
				throw new Error("wake preparation fault");
			},
		);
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

	it("control: an IRC wake whose preparation fails keeps its record in the transcript, as before", async () => {
		// A session with an extension, so a wake's preparation runs its handlers.
		const { session, mock } = await createHarness({ persisted: true, onSessionStop: async () => {} });
		const prepare = spyOn(ExtensionRunner.prototype, "emitBeforeAgentStart").mockImplementation(
			async (_prompt, _images, _systemPrompt, reason) => {
				if (reason === "wake") throw new Error("wake preparation fault");
				return undefined;
			},
		);
		try {
			expect(
				await session.deliverIrcMessage({
					id: "irc-1",
					from: "other-agent",
					to: "worker",
					body: "IRC_WAKE_RECORD",
					ts: Date.now(),
				}),
			).toBe("woken");
			await settle(session);
		} finally {
			prepare.mockRestore();
		}
		// Not an extension send: the generation check of the fallback skips it, and it folds as it always did.
		expect(transcript(session)).toContain("IRC_WAKE_RECORD");
		expect(requestsContaining(mock, "IRC_WAKE_RECORD")).toBe(0);
		expect(cancellations()).toHaveLength(0);
	});

	it("a stranded extension wake whose preparation fails during a switch that rolls back keeps its place in the transcript", async () => {
		const wake = await strandedWakeWithFailingPreparation();
		const { session } = wake;
		const own = session.sessionManager.getSessionId();
		const failing = holdFailingSwitch();
		let switched: Promise<boolean> | undefined;
		try {
			await session.prompt("FIRST");
			await wake.entered;
			switched = session.switchSession(path.join(h.tempDir.path(), "switch-target.jsonl"));
			await failing.reached;
			// The preparation fails while the switch may still undo its generation change.
			wake.release();
			for (let i = 0; i < 5; i++) await setImmediate();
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
		// A disposed session's transcript reads empty: record what the dispatch tries to append instead.
		const appended: unknown[] = [];
		const originalAppend = SessionManager.prototype.appendCustomMessageEntry;
		const append = spyOn(SessionManager.prototype, "appendCustomMessageEntry").mockImplementation(function (
			this: SessionManager,
			...args: Parameters<SessionManager["appendCustomMessageEntry"]>
		) {
			appended.push(args[1]);
			return originalAppend.apply(this, args);
		});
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
		} finally {
			normalize.release();
			normalize.restore();
			append.mockRestore();
			await sent?.catch(() => {});
		}
		// The dispatch tried its append, but the sealed transcript recorded nothing: the send was not delivered.
		expect(JSON.stringify(appended)).toContain("NORMALIZING_AT_DISPOSE");
		expect(cancellations()).toMatchObject([{ why: "disposed" }]);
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
				await sent.catch(() => {});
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

	it("a disposal while a send's usage check waits leaves the send to its dispatch, whose turn delivers it", async () => {
		const { session, mock } = await createHarness();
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
			await sent.catch(() => {});
			await settle(session);
		} finally {
			check.release();
			check.restore();
			await sent?.catch(() => {});
		}
		// The send asked for its turn before the disposal began, so it still gets it.
		expect(requestsContaining(mock, "CHECKING_AT_DISPOSE")).toBe(1);
		expect(cancellations()).toHaveLength(0);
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

	it("an ACP turn whose images finish normalizing after the disposal is cancelled as disposed, not parked for a client prompt", async () => {
		const { session, mock } = await createHarness({ acp: true });
		const normalize = holdImageNormalization();
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("ACP_NORMALIZING_AT_DISPOSE"), { triggerTurn: true });
			await normalize.reached;
			await session.dispose();
			expect(cancellations()).toHaveLength(0);
			normalize.release();
			expect(await sent).toBe(false);
			await setImmediate();
		} finally {
			normalize.release();
			normalize.restore();
			await sent?.catch(() => {});
		}
		// A disposed session takes no client prompt: the hold the dispatch would open for one has no consumer.
		expect(holds().map(hold => `${hold.reason}/${hold.release}`)).toEqual([
			"image-normalization/image-normalization",
		]);
		expect(cancellations()).toMatchObject([{ why: "disposed", transcript: holds()[0]!.transcript }]);
		expect(requestsContaining(mock, "ACP_NORMALIZING_AT_DISPOSE")).toBe(0);
	});

	it("control: a turn whose images finish normalizing after the disposal still gets the turn it asked for", async () => {
		const { session, mock } = await createHarness();
		const normalize = holdImageNormalization();
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(imageCard("TURN_NORMALIZING_AT_DISPOSE"), { triggerTurn: true });
			await normalize.reached;
			await session.dispose();
			normalize.release();
			await sent.catch(() => {});
			await settle(session);
		} finally {
			normalize.release();
			normalize.restore();
			await sent?.catch(() => {});
		}
		// The send asked for its turn before the disposal began, so it still gets it, as after a usage check.
		expect(requestsContaining(mock, "TURN_NORMALIZING_AT_DISPOSE")).toBe(1);
		expect(cancellations()).toHaveLength(0);
		expect(holds().map(hold => hold.release)).toEqual(["image-normalization"]);
	});

	it("a turn is held while a before_agent_start handler prepares it, and the turn after the wait delivers it", async () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let gated = false;
		const { session, mock } = await createHarness({
			onBeforeAgentStart: async () => {
				if (gated) return;
				gated = true;
				reached.resolve();
				await release.promise;
			},
		});
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("PREPARING_TURN"), { triggerTurn: true });
			await reached.promise;
			expect(holds()).toMatchObject([
				{
					reason: "turn-preparation",
					release: "turn-preparation",
					releasedBy: expect.any(String),
					transcript: session.sessionManager.getSessionId(),
				},
			]);
			expect(cancellations()).toHaveLength(0);
			expect(requestsContaining(mock, "PREPARING_TURN")).toBe(0);
			release.resolve();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			release.resolve();
			await sent?.catch(() => {});
		}
		expect(requestsContaining(mock, "PREPARING_TURN")).toBe(1);
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("a disposal while a turn's preparation waits leaves the send to its dispatch, whose turn delivers it", async () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let gated = false;
		const { session, mock } = await createHarness({
			onBeforeAgentStart: async () => {
				if (gated) return;
				gated = true;
				reached.resolve();
				await release.promise;
			},
		});
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("PREPARING_AT_DISPOSE"), { triggerTurn: true });
			await reached.promise;
			await session.dispose();
			// The disposal fires no release of this wait: the preparation still ends, and the dispatch decides.
			expect(cancellations()).toHaveLength(0);
			release.resolve();
			await sent.catch(() => {});
			await settle(session);
		} finally {
			release.resolve();
			await sent?.catch(() => {});
		}
		// The send asked for its turn before the disposal began, so it still gets it, on a preparation made again on the
		// disposing session: the first wait ended, and the second is a new one.
		expect(requestsContaining(mock, "PREPARING_AT_DISPOSE")).toBe(1);
		expect(cancellations()).toHaveLength(0);
		expect(holds().map(hold => `${hold.reason}/${hold.release}`)).toEqual([
			"turn-preparation/turn-preparation",
			"turn-preparation/turn-preparation",
		]);
	});

	it("a turn whose preparation throws ends its hold, and its send stays in the transcript", async () => {
		// A session with a before_agent_start handler, so the preparation can wait; the runner call itself then fails.
		const { session, mock } = await createHarness({ onBeforeAgentStart: async () => {} });
		const prepare = spyOn(ExtensionRunner.prototype, "emitBeforeAgentStart").mockImplementation(async () => {
			throw new Error("turn preparation fault");
		});
		try {
			await expect(session.sendCustomMessage(card("PREPARATION_FAULT"), { triggerTurn: true })).rejects.toThrow(
				"turn preparation fault",
			);
			await settle(session);
		} finally {
			prepare.mockRestore();
		}
		expect(holds()).toMatchObject([{ reason: "turn-preparation", release: "turn-preparation" }]);
		// The failed preparation folds the send: its append delivers it, so nothing cancels it, now or at disposal.
		expect(transcript(session)).toContain("PREPARATION_FAULT");
		expect(requestsContaining(mock, "PREPARATION_FAULT")).toBe(0);
		expect(cancellations()).toHaveLength(0);
		h.afterDispose.push(() => expect(cancellations()).toHaveLength(0));
	});

	it("a turn is held while it waits for the MCP discovery in flight, and the turn after the wait delivers it", async () => {
		const { session, mock } = await createHarness();
		const discovery = Promise.withResolvers<void>();
		session.setPendingMCPDiscovery(discovery.promise);
		const sent = session.sendCustomMessage(card("WAITING_FOR_MCP"), { triggerTurn: true });
		try {
			await setImmediate();
			expect(holds()).toMatchObject([{ reason: "turn-preparation", release: "turn-preparation" }]);
			expect(requestsContaining(mock, "WAITING_FOR_MCP")).toBe(0);
			discovery.resolve();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			discovery.resolve();
			await sent.catch(() => {});
		}
		expect(requestsContaining(mock, "WAITING_FOR_MCP")).toBe(1);
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
	});

	/** A memory backend whose recall before a user-authored turn waits until released. */
	function holdMemoryRecall(session: AgentSession) {
		cfgMemoryBackend.override(session.settings, "hindsight");
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const spy = spyOn(memoryBackendResolve, "resolveMemoryBackend").mockImplementation(async () => ({
			...offBackend,
			beforeAgentStartPrompt: async () => {
				reached.resolve();
				await release.promise;
				return undefined;
			},
		}));
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/** A card the user authored: its turn gets a prompt's preparation, memory recall included. */
	function userCard(content: string) {
		return { customType: "ext-card", content, display: true, attribution: "user" as const };
	}

	it("a user-authored turn is held while its memory recall waits, and the turn after the wait delivers it", async () => {
		const { session, mock } = await createHarness();
		const recall = holdMemoryRecall(session);
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(userCard("WAITING_FOR_RECALL"), { triggerTurn: true });
			await recall.reached;
			expect(holds()).toMatchObject([{ reason: "turn-preparation", release: "turn-preparation" }]);
			expect(requestsContaining(mock, "WAITING_FOR_RECALL")).toBe(0);
			recall.release();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			recall.release();
			recall.restore();
			await sent?.catch(() => {});
		}
		expect(requestsContaining(mock, "WAITING_FOR_RECALL")).toBe(1);
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("control: an agent-attributed turn with a memory backend on gets no recall, and no setup hold", async () => {
		const { session, mock } = await createHarness();
		const recall = holdMemoryRecall(session);
		try {
			expect(await session.sendCustomMessage(card("AGENT_TURN_NO_RECALL"), { triggerTurn: true })).toBe(true);
			await settle(session);
		} finally {
			recall.release();
			recall.restore();
		}
		expect(requestsContaining(mock, "AGENT_TURN_NO_RECALL")).toBe(1);
		expect(holds()).toHaveLength(0);
	});
});
