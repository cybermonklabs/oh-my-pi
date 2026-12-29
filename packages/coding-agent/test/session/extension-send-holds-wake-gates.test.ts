import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import {
	card,
	type Fields,
	type Harness,
	requestsContaining,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

/**
 * The gates an extension send meets on the two paths that give a message a turn of its own: the IRC wake
 * (`#runIrcWake`), which a stranded `triggerTurn` aside reaches through the stranded-aside resume, and the
 * agent-initiated prompt (`#promptAgentInitiatedMessage`), which an idle `triggerTurn` send reaches directly.
 *
 * Each row drives one gate, reads the whole hold log of the send (every episode, in order, so a park the gate
 * skips or repeats is visible) or the cancellation it logs, and then the delivery the release makes.
 */
describe("extension send wake gates", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;

	/** Every hold episode of the one send that waited, in log order, as `reason/release`. */
	function episodesOfOnlySend(): string[] {
		const held = holds();
		expect(new Set(held.map(record => record.sendId)).size).toBe(1);
		return held.map(record => episode(record));
	}

	function episode(record: Fields): string {
		return `${String(record.reason)}/${String(record.release)}${record.restored ? "+restored" : ""}`;
	}

	/** Waits for the log to show `count` hold episodes; a gate that never parks fails the row here. */
	async function waitForHolds(count: number): Promise<void> {
		for (let i = 0; i < 500 && holds().length < count; i++) await setImmediate();
		expect(holds()).toHaveLength(count);
	}

	/** A session whose extension sends `marker` as a `triggerTurn` aside at the first `session_stop`: the run it
	 *  is sent from has made its last aside poll, so the resume after that run wakes a turn for it. */
	async function strandedAsideHarness(marker: string, options?: { acp?: boolean }): Promise<Harness> {
		let sent = false;
		const harness = await createHarness({
			...options,
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await harness.session.sendCustomMessage(card(marker), { deliverAs: "aside", triggerTurn: true });
			},
		});
		return harness;
	}

	/** Holds the wake's work-pool yield wait, the first await of `#runIrcWake`'s turn setup. */
	function holdWorkPoolYieldWait(target: AgentSession) {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const spy = spyOn(target, "whenWorkPoolYieldSettled").mockImplementation(() => {
			if (!held) return Promise.resolve();
			held = false;
			reached.resolve();
			return release.promise;
		});
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/** Holds the first wake preparation's `before_agent_start`, and fails it with `fail` when given. */
	function holdWakePreparation(options?: { fail?: Error }) {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const spy = spyOn(ExtensionRunner.prototype, "emitBeforeAgentStart").mockImplementation(
			async (_prompt, _images, _systemPrompt, reason) => {
				if (!held || reason !== "wake") return undefined;
				held = false;
				reached.resolve();
				await release.promise;
				if (options?.fail) throw options.fail;
				return undefined;
			},
		);
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/** Starts a competing run from the first wake preparation, as a scheduled continuation can. */
	function raceRunIntoWakePreparation(target: AgentSession, prompt: string) {
		const started = { raced: false };
		const spy = spyOn(ExtensionRunner.prototype, "emitBeforeAgentStart").mockImplementation(
			async (_prompt, _images, _systemPrompt, reason) => {
				if (reason === "wake" && !started.raced) {
					started.raced = true;
					void target.agent.prompt(prompt).catch(() => {});
				}
				return undefined;
			},
		);
		return { started, restore: () => spy.mockRestore() };
	}

	/** Holds the model call of the request that carries `text`, so its run keeps the agent. */
	function gateModelCallFor(target: AgentSession, text: string) {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let gated = false;
		const remove = target.agent.addBeforeModelCallHook(async (_signal, context) => {
			if (gated || !JSON.stringify(context.messages).includes(text)) return;
			gated = true;
			reached.resolve();
			await release.promise;
		});
		return { reached: reached.promise, release: () => release.resolve(), remove };
	}

	/** Holds the usage preflight of an agent-initiated turn, as a quota-health lookup does. */
	function holdUsagePreflight() {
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

	/** A switch that disconnects the agent, pauses before it snapshots the queues, then fails and rolls back. */
	function pausedFailingSwitch(target: AgentSession) {
		const paused = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		target.setSessionBeforeSwitchReconciler(async () => {
			paused.resolve();
			await release.promise;
		});
		const spy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			throw new Error("forced switch failure");
		});
		return {
			paused: paused.promise,
			release: () => release.resolve(),
			restore: () => {
				spy.mockRestore();
				target.setSessionBeforeSwitchReconciler(null);
			},
		};
	}

	it("parks a wake that meets a transition while a pooled contract stands, and wakes it when the contract clears", async () => {
		const { session, mock } = await strandedAsideHarness("POOLED_TRANSITION_WAKE");
		const yieldWait = holdWorkPoolYieldWait(session);
		const transition = pausedFailingSwitch(session);
		let switched: Promise<boolean> | undefined;
		try {
			await session.prompt("FIRST_TURN");
			await yieldWait.reached;

			// A pooled turn takes the worker, and the switch disconnects the agent before its own reset.
			void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			switched = session.switchSession(path.join(h.tempDir.path(), "target.jsonl"));
			await transition.paused;

			yieldWait.release();
			await setImmediate();
			transition.release();
			await expect(switched).rejects.toThrow("forced switch failure");
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
			transition.release();
			transition.restore();
			await switched?.catch(() => {});
		}

		// Rollback put the deferred wake back behind the live pool contract.
		expect(episodesOfOnlySend()).toEqual([
			"streaming/turn-step-boundary",
			"session-transition/session-transition",
			"pooled-contract/pooled-contract-clear+restored",
		]);
		expect(holds().at(-1)!.releasedBy).toBe("the pooled yield contract clearing, which resumes the parked wakes");
		expect(session.ircWakesPending).toBe(true);
		expect(requestsContaining(mock, "POOLED_TRANSITION_WAKE")).toBe(0);

		// Clear the pool while a second switch holds the deferred wake in its snapshot.
		// Rollback must let it wake without logging another wait for pool clear.
		const failure = new Error("forced switch failure after pool clear");
		const switchFile = spyOn(SessionManager.prototype, "setSessionFile").mockImplementationOnce(async () => {
			await session.setWorkPoolYieldItems([]);
			throw failure;
		});
		try {
			await expect(session.switchSession(path.join(h.tempDir.path(), "second-target.jsonl"))).rejects.toBe(failure);
		} finally {
			switchFile.mockRestore();
		}
		await settle(session);
		expect(requestsContaining(mock, "POOLED_TRANSITION_WAKE")).toBe(1);
		expect(holds()).toHaveLength(3);
		expect(cancellations()).toHaveLength(0);
	});

	it("holds a turn-requesting aside from a rolled-back switch until the pool clears", async () => {
		const { session, mock } = await createHarness();
		await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
		const entered = Promise.withResolvers<void>();
		const releaseNormalization = Promise.withResolvers<void>();
		const original = imageLoading.normalizeModelContextImages;
		let waiting = 0;
		const normalize = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(
			async (images, ...args) => {
				if (!images?.length || waiting === 2) return original(images, ...args);
				if (++waiting === 2) entered.resolve();
				await releaseNormalization.promise;
				return images.map(image => ({ ...image }));
			},
		);
		const transition = pausedFailingSwitch(session);
		const wake = "TRANSITION_ASIDE_WAKE";
		const ordinary = "TRANSITION_ASIDE_ORDINARY";
		const sending = [wake, ordinary].map(marker =>
			session.sendCustomMessage(
				{
					...card(""),
					content: [
						{ type: "text", text: marker },
						{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
					],
				},
				{ deliverAs: "aside", triggerTurn: marker === wake },
			),
		);
		let switched: Promise<boolean> | undefined;
		try {
			await entered.promise;
			switched = session.switchSession(path.join(h.tempDir.path(), "target.jsonl"));
			await transition.paused;
			releaseNormalization.resolve();
			await Promise.all(sending);
			// Both sends first wait out their image normalization (a setup wait), then the transition.
			expect(holds().map(episode)).toEqual([
				"image-normalization/image-normalization",
				"image-normalization/image-normalization",
				"session-transition/session-transition",
				"session-transition/session-transition",
			]);
			transition.release();
			await expect(switched).rejects.toThrow("forced switch failure");
			await settle(session);
		} finally {
			releaseNormalization.resolve();
			transition.release();
			transition.restore();
			normalize.mockRestore();
			await Promise.allSettled(sending);
			await switched?.catch(() => {});
		}

		expect(holds().map(episode)).toEqual([
			"image-normalization/image-normalization",
			"image-normalization/image-normalization",
			"session-transition/session-transition",
			"session-transition/session-transition",
			"pooled-contract/pooled-contract-clear+restored",
		]);
		const wakeHold = holds().at(-1)!;
		expect(wakeHold.releasedBy).toBe("the pooled yield contract clearing, which resumes the parked wakes");
		expect(mock.calls).toHaveLength(0);
		await session.prompt("POOLED_TURN_AFTER_ROLLBACK");
		await settle(session);
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, ordinary)).toBe(1);
		expect(requestsContaining(mock, wake)).toBe(0);

		await session.setWorkPoolYieldItems([]);
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain(wake);
		expect(requestsContaining(mock, wake)).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("keeps one pooled hold for a deferred wake across a rolled-back switch", async () => {
		const marker = "POOL_HOLD_ACROSS_ROLLBACK";
		const { session, mock } = await strandedAsideHarness(marker);
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await session.prompt("FIRST_TURN");
			await yieldWait.reached;
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			yieldWait.release();
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}
		const beforeRollback = episodesOfOnlySend();
		expect(beforeRollback).toEqual(["streaming/turn-step-boundary", "pooled-contract/pooled-contract-clear"]);

		const failure = new Error("forced switch failure");
		const switchFile = spyOn(SessionManager.prototype, "setSessionFile").mockRejectedValueOnce(failure);
		try {
			await expect(session.switchSession(path.join(h.tempDir.path(), "target.jsonl"))).rejects.toBe(failure);
		} finally {
			switchFile.mockRestore();
		}
		await settle(session);
		expect(episodesOfOnlySend()).toEqual(beforeRollback);
		expect(requestsContaining(mock, marker)).toBe(0);
		await session.setWorkPoolYieldItems([]);
		await settle(session);
		expect(requestsContaining(mock, marker)).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("parks a wake that meets a transition with no pooled contract, and a rolled-back switch gives it its turn", async () => {
		const { session, mock } = await strandedAsideHarness("ROLLED_BACK_WAKE");
		const yieldWait = holdWorkPoolYieldWait(session);
		const transition = pausedFailingSwitch(session);
		let switched: Promise<boolean> | undefined;
		try {
			await session.prompt("FIRST_TURN");
			await yieldWait.reached;

			switched = session.switchSession(path.join(h.tempDir.path(), "target.jsonl"));
			await transition.paused;

			yieldWait.release();
			await setImmediate();
			transition.release();
			await expect(switched).rejects.toThrow("forced switch failure");
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
			transition.release();
			transition.restore();
			await switched?.catch(() => {});
		}

		expect(episodesOfOnlySend()).toEqual(["streaming/turn-step-boundary", "session-transition/session-transition"]);
		// The rollback restored the queue the wake left it in: it took its turn with no further prompt.
		expect(requestsContaining(mock, "ROLLED_BACK_WAKE")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("parks a wake behind a run that started during its preparation", async () => {
		const { session, mock } = await strandedAsideHarness("WAKE_BEHIND_NEW_RUN");
		const race = raceRunIntoWakePreparation(session, "COMPETING_RUN");
		const gate = gateModelCallFor(session, "COMPETING_RUN");
		try {
			await session.prompt("FIRST_TURN");
			await gate.reached;
			await waitForHolds(2);

			// The run owns the turn, so the wake's records go to it as asides instead of losing the race.
			expect(race.started.raced).toBe(true);
			expect(episodesOfOnlySend()).toEqual(["streaming/turn-step-boundary", "streaming/turn-step-boundary"]);

			gate.release();
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			race.restore();
		}

		expect(requestsContaining(mock, "WAKE_BEHIND_NEW_RUN")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("sends a wake whose ACP client prompt ended during its wait to that client's next prompt", async () => {
		const { session, mock } = await strandedAsideHarness("ACP_WAKE_CARD", { acp: true });
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			// The wake starts while the client prompt still owns the session, and waits for the yield contract.
			const clientTurn = session.prompt("CLIENT_PROMPT");
			await yieldWait.reached;
			await clientTurn;

			yieldWait.release();
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		// With that prompt gone the client owns the turn lifecycle again: no turn here, the records wait for it.
		expect(mock.calls).toHaveLength(1);
		expect(episodesOfOnlySend()).toEqual([
			"streaming/turn-step-boundary",
			"acp-client-owns-turns/next-client-prompt",
		]);

		await session.prompt("SECOND_CLIENT_PROMPT");
		await settle(session);
		expect(requestsContaining(mock, "ACP_WAKE_CARD")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("re-queues a wake whose preparation an interrupt supersedes, and gives it the turn it asked for", async () => {
		const { session, mock } = await strandedAsideHarness("WAKE_AFTER_ESC");
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await session.prompt("FIRST_TURN");
			await yieldWait.reached;

			// The Esc supersedes what the wake prepared, so its records take the stranded-aside path.
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			yieldWait.release();
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(episodesOfOnlySend()).toEqual(["streaming/turn-step-boundary", "streaming/turn-step-boundary"]);
		expect(requestsContaining(mock, "WAKE_AFTER_ESC")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("parks a wake that lost the prompt race behind the turn that won it", async () => {
		const { session, mock } = await strandedAsideHarness("WAKE_LOST_RACE");
		let raced = false;
		// The turn observer is an outside callback: a run it starts claims the agent before the wake prompts.
		session.setIrcWakeTurnObserver(records => {
			if (!raced && JSON.stringify(records).includes("WAKE_LOST_RACE")) {
				raced = true;
				void session.agent.prompt("COMPETING_RUN").catch(() => {});
			}
			return () => {};
		});
		const gate = gateModelCallFor(session, "COMPETING_RUN");
		try {
			await session.prompt("FIRST_TURN");
			await gate.reached;
			await waitForHolds(2);

			expect(raced).toBe(true);
			expect(episodesOfOnlySend()).toEqual(["streaming/turn-step-boundary", "streaming/turn-step-boundary"]);

			gate.release();
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			session.setIrcWakeTurnObserver(undefined);
		}

		expect(requestsContaining(mock, "WAKE_LOST_RACE")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("parks a wake that lost the prompt race to a pooled contract until that contract clears", async () => {
		const { session, mock } = await strandedAsideHarness("POOLED_LOST_RACE");
		let raced = false;
		session.setIrcWakeTurnObserver(records => {
			if (!raced && JSON.stringify(records).includes("POOLED_LOST_RACE")) {
				raced = true;
				// The contract is installed in the same window the race is lost in.
				void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
				void session.agent.prompt("COMPETING_RUN").catch(() => {});
			}
			return () => {};
		});
		const gate = gateModelCallFor(session, "COMPETING_RUN");
		try {
			await session.prompt("FIRST_TURN");
			await gate.reached;
			await waitForHolds(2);

			expect(raced).toBe(true);
			expect(episodesOfOnlySend()).toEqual([
				"streaming/turn-step-boundary",
				"pooled-contract/pooled-contract-clear",
			]);

			gate.release();
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			session.setIrcWakeTurnObserver(undefined);
		}

		// A pooled turn must not flush the records: only the contract clearing gives them their wake.
		expect(requestsContaining(mock, "POOLED_LOST_RACE")).toBe(0);
		await session.setWorkPoolYieldItems([]);
		await settle(session);
		expect(requestsContaining(mock, "POOLED_LOST_RACE")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("hands a send to a run that started during the preparation of the turn it asked for", async () => {
		const { session, mock } = await createHarness({ onSessionStop: async () => {} });
		const race = raceRunIntoWakePreparation(session, "COMPETING_RUN");
		const gate = gateModelCallFor(session, "COMPETING_RUN");
		try {
			expect(await session.sendCustomMessage(card("SEND_BEHIND_NEW_RUN"), { triggerTurn: true })).toBe(false);

			expect(race.started.raced).toBe(true);
			expect(episodesOfOnlySend()).toEqual(["streaming/turn-step-boundary"]);

			gate.release();
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			race.restore();
		}

		expect(requestsContaining(mock, "SEND_BEHIND_NEW_RUN")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("cancels a send whose usage preflight a new session refuses, against the transcript it was admitted to", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const preflight = holdUsagePreflight();
		const transcript = session.sessionManager.getSessionId();
		const transcriptFile = session.sessionManager.getSessionFile();
		expect(transcriptFile).toEqual(expect.any(String));
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("PREFLIGHT_REPLACED"), { triggerTurn: true });
			await preflight.reached;

			// The new session aborts the preflight and replaces the transcript the send was admitted to.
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
		expect(cancelled[0]).toMatchObject({ why: "transcript-replaced", transcript, transcriptFile });
		// Refused before any queue took it: no wait to name.
		expect(cancelled[0]).not.toHaveProperty("heldFor");
		expect(holds()).toHaveLength(0);

		await session.prompt("PROMPT_AFTER_NEW");
		await settle(session);
		expect(requestsContaining(mock, "PREFLIGHT_REPLACED")).toBe(0);
	});

	it("cancels a send whose prepared turn a new session supersedes, against the transcript it was admitted to", async () => {
		const { session, mock } = await createHarness({ persisted: true, onSessionStop: async () => {} });
		const preparation = holdWakePreparation();
		const transcript = session.sessionManager.getSessionId();
		const transcriptFile = session.sessionManager.getSessionFile();
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("PREPARED_REPLACED"), { triggerTurn: true });
			await preparation.reached;

			expect(await session.newSession()).toBe(true);
			preparation.release();
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			preparation.release();
			preparation.restore();
			await sent?.catch(() => {});
		}

		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ why: "transcript-replaced", transcript, transcriptFile });
		expect(cancelled[0]).not.toHaveProperty("heldFor");
		expect(holds()).toHaveLength(0);

		await session.prompt("PROMPT_AFTER_NEW");
		await settle(session);
		expect(requestsContaining(mock, "PREPARED_REPLACED")).toBe(0);
	});

	it("cancels a send whose preparation fails after a new session, as replaced rather than as a failure", async () => {
		const { session, mock } = await createHarness({ persisted: true, onSessionStop: async () => {} });
		const failure = new Error("before_agent_start failed");
		const preparation = holdWakePreparation({ fail: failure });
		const transcript = session.sessionManager.getSessionId();
		const transcriptFile = session.sessionManager.getSessionFile();
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("PREPARATION_FAILED_REPLACED"), { triggerTurn: true });
			await preparation.reached;

			expect(await session.newSession()).toBe(true);
			preparation.release();
			await expect(sent).rejects.toBe(failure);
			await settle(session);
		} finally {
			preparation.release();
			preparation.restore();
			await sent?.catch(() => {});
		}

		// The failure's own cancellation ("send-failed") is skipped: the transition already cancelled it.
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ why: "transcript-replaced", transcript, transcriptFile });
		expect(cancelled[0]).not.toHaveProperty("heldFor");
		expect(holds()).toHaveLength(0);

		await session.prompt("PROMPT_AFTER_NEW");
		await settle(session);
		expect(requestsContaining(mock, "PREPARATION_FAILED_REPLACED")).toBe(0);
	});
});
