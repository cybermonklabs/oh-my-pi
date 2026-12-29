import { describe, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { card, requestsContaining, settle, useExtensionSendHarness } from "./extension-send-holds-harness";

/**
 * The waits an extension send makes once its record is stranded and a wake turn carries it: the
 * compaction the wake parks on, the gates that re-queue it (a mode exit, the assignment prompt,
 * input admitted during the compaction, an abort), and the takes that end one wait before the next
 * begins — a take is what makes the next park a new episode, and what leaves a cancellation with
 * no wait to name.
 */
describe("extension send wake holds", () => {
	const harnessState = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = harnessState;

	/** `reason/release` of each hold record, in order. */
	function episodes(): string[] {
		return holds().map(record => `${String(record.reason)}/${String(record.release)}`);
	}

	/** The distinct send ids the hold records name: one row, one send. */
	function sendIds(): string[] {
		return [...new Set(holds().map(record => String(record.sendId)))];
	}

	/** The one send id every hold record names, or a throw naming the ids found. */
	function singleSendId(): string {
		const ids = sendIds();
		if (ids.length !== 1) throw new Error(`expected one send id, found ${ids.join(", ")}`);
		return ids[0]!;
	}

	async function until(predicate: () => boolean, label: string): Promise<void> {
		for (let i = 0; i < 400; i++) {
			if (predicate()) return;
			await setImmediate();
		}
		throw new Error(`timed out waiting for ${label}`);
	}

	interface HeldCompactions {
		/** Lets the next `waitForContextReplacement()` calls park; earlier callers see no compaction. */
		arm(): void;
		/** Settles once the nth armed caller has parked. */
		reached(index: number): Promise<void>;
		release(index: number): void;
		fail(index: number, error: Error): void;
		releaseAll(): void;
		restore(): void;
	}

	/**
	 * Holds the first `count` armed `waitForContextReplacement()` calls, the window a wake parks in
	 * while a compaction replaces history. Unarmed, and after those calls, it answers "none running"
	 * as the real one does, so only the caller under test parks.
	 */
	function holdWakeCompactions(count: number): HeldCompactions {
		const gates = Array.from({ length: count }, () => ({
			reached: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		}));
		// A gate failed while nothing awaits it is still a handled rejection.
		for (const gate of gates) void gate.release.promise.catch(() => {});
		let armed = false;
		let used = 0;
		const spy = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() => {
			if (!armed || used >= gates.length) return undefined;
			const gate = gates[used++]!;
			gate.reached.resolve();
			return gate.release.promise;
		});
		return {
			arm: () => {
				armed = true;
			},
			reached: index => gates[index]!.reached.promise,
			release: index => gates[index]!.release.resolve(),
			fail: (index, error) => gates[index]!.release.reject(error),
			releaseAll: () => {
				for (const gate of gates) gate.release.resolve();
			},
			restore: () => spy.mockRestore(),
		};
	}

	/**
	 * A session whose `session_stop` sends one `triggerTurn` aside: the run strands it, and the
	 * resume after that run gives it a wake turn. The compaction hold is armed once the send is
	 * queued, so the wake's own `waitForContextReplacement()` is the one that parks.
	 */
	async function strandedAsideWake(marker: string, compaction?: HeldCompactions) {
		let sent = false;
		const harness = await createHarness({
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await harness.session.sendCustomMessage(card(marker), { deliverAs: "aside", triggerTurn: true });
				compaction?.arm();
			},
		});
		return harness;
	}

	/**
	 * A session that has not been given its assignment yet, which the shared harness cannot build:
	 * `awaitingAssignment` is a constructor option, and only the prompt that carries the assignment
	 * clears it. Everything else matches `createHarness`; the caller disposes it.
	 */

	it("a wake released from a compaction while a mode exit holds the drain waits for that drain", async () => {
		const compaction = holdWakeCompactions(1);
		const { session, mock } = await strandedAsideWake("MODE_EXIT_WAKE_CARD", compaction);
		try {
			await session.prompt("FIRST_TURN");
			await compaction.reached(0);
			expect(episodes()).toEqual(["streaming/turn-step-boundary", "context-replacement/context-replacement"]);

			await session.runModeExitTeardown(async () => {
				compaction.release(0);
				await until(() => holds().length >= 3, "the wake to re-queue behind the mode exit");
			});
			await settle(session);
		} finally {
			compaction.releaseAll();
			compaction.restore();
		}
		expect(episodes()).toEqual([
			"streaming/turn-step-boundary",
			"context-replacement/context-replacement",
			"mode-exit/mode-exit-drain",
		]);
		expect(sendIds()).toHaveLength(1);
		expect(requestsContaining(mock, "MODE_EXIT_WAKE_CARD")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("a wake that meets a second compaction waits on it as a fresh episode, not the one it left", async () => {
		const compaction = holdWakeCompactions(2);
		const { session, mock } = await strandedAsideWake("TWO_COMPACTIONS_CARD", compaction);
		try {
			await session.prompt("FIRST_TURN");
			await compaction.reached(0);
			compaction.release(0);
			await compaction.reached(1);
			expect(episodes()).toEqual([
				"streaming/turn-step-boundary",
				"context-replacement/context-replacement",
				"context-replacement/context-replacement",
			]);
			compaction.release(1);
			await settle(session);
		} finally {
			compaction.releaseAll();
			compaction.restore();
		}
		expect(episodes()).toEqual([
			"streaming/turn-step-boundary",
			"context-replacement/context-replacement",
			"context-replacement/context-replacement",
		]);
		expect(sendIds()).toHaveLength(1);
		expect(requestsContaining(mock, "TWO_COMPACTIONS_CARD")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("a compaction that fails under a parked wake cancels the send it held, naming that wait", async () => {
		const compaction = holdWakeCompactions(1);
		const { session, mock } = await strandedAsideWake("FAILED_COMPACTION_CARD", compaction);
		try {
			await session.prompt("FIRST_TURN");
			await compaction.reached(0);
			compaction.fail(0, new Error("compaction failed"));
			await until(() => cancellations().length > 0, "the cancellation of the parked wake");
			await settle(session);
		} finally {
			compaction.releaseAll();
			compaction.restore();
		}
		expect(episodes()).toEqual(["streaming/turn-step-boundary", "context-replacement/context-replacement"]);
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId: singleSendId(),
			why: "send-failed",
			heldFor: "context-replacement",
			release: "context-replacement",
		});
		expect(requestsContaining(mock, "FAILED_COMPACTION_CARD")).toBe(0);
	});

	it("input admitted during the compaction goes first: the wake waits for the next prompt, which takes it", async () => {
		const compaction = holdWakeCompactions(1);
		const { session, mock } = await strandedAsideWake("ADMITTED_FIRST_CARD", compaction);
		const loaderReached = Promise.withResolvers<void>();
		const releaseLoader = Promise.withResolvers<void>();
		let prompted: Promise<unknown> | undefined;
		try {
			await session.prompt("FIRST_TURN");
			await compaction.reached(0);
			// An admitted submission that has not dispatched yet: the prompt waits out its extension load.
			session.setDeferredExtensionLoader(async () => {
				loaderReached.resolve();
				await releaseLoader.promise;
			});
			prompted = session.prompt("ADMITTED_PROMPT");
			await loaderReached.promise;
			expect(session.hasAdmittedSubmission).toBe(true);

			compaction.release(0);
			await until(() => holds().length >= 3, "the wake to queue behind the admitted submission");
			expect(episodes()).toEqual([
				"streaming/turn-step-boundary",
				"context-replacement/context-replacement",
				"admitted-submission/next-prompt",
			]);
			releaseLoader.resolve();
			await prompted;
			await settle(session);
		} finally {
			releaseLoader.resolve();
			compaction.releaseAll();
			compaction.restore();
			await prompted?.catch(() => {});
		}
		expect(episodes()).toEqual([
			"streaming/turn-step-boundary",
			"context-replacement/context-replacement",
			"admitted-submission/next-prompt",
		]);
		expect(sendIds()).toHaveLength(1);
		expect(requestsContaining(mock, "ADMITTED_FIRST_CARD")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("an abort during the compaction sends the wake back to the stranded-aside path, which delivers it", async () => {
		const compaction = holdWakeCompactions(1);
		const { session, mock } = await strandedAsideWake("ABORTED_WAKE_CARD", compaction);
		try {
			await session.prompt("FIRST_TURN");
			await compaction.reached(0);
			await session.abort();
			compaction.release(0);
			await settle(session);
		} finally {
			compaction.releaseAll();
			compaction.restore();
		}
		expect(episodes()).toEqual([
			"streaming/turn-step-boundary",
			"context-replacement/context-replacement",
			"streaming/turn-step-boundary",
		]);
		expect(sendIds()).toHaveLength(1);
		expect(requestsContaining(mock, "ABORTED_WAKE_CARD")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("a wake that took its records out of the queue names no wait when a disposal cancels them", async () => {
		const { session, mock } = await strandedAsideWake("DISPOSED_WAKE_CARD");
		const yieldReached = Promise.withResolvers<void>();
		const releaseYield = Promise.withResolvers<void>();
		// The wake's first await, after the resume drained its records out of the aside queue.
		const yieldWait = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			yieldReached.resolve();
			return releaseYield.promise;
		});
		let disposing: Promise<void> | undefined;
		try {
			await session.prompt("FIRST_TURN");
			await yieldReached.promise;
			expect(episodes()).toEqual(["streaming/turn-step-boundary"]);

			session.beginDispose();
			disposing = session.dispose();
			releaseYield.resolve();
			await disposing;
		} finally {
			releaseYield.resolve();
			yieldWait.mockRestore();
			await disposing?.catch(() => {});
		}
		expect(episodes()).toEqual(["streaming/turn-step-boundary"]);
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ sendId: singleSendId(), why: "disposed" });
		// The wake owns them: they are in no queue, so the cancellation names no wait.
		expect(cancelled[0]).not.toHaveProperty("heldFor");
		expect(requestsContaining(mock, "DISPOSED_WAKE_CARD")).toBe(0);
	});

	it("a wake before the assignment prompt waits for that prompt, which folds it in ahead of the assignment", async () => {
		const { session, mock } = await createHarness({ awaitingAssignment: true });
		const preflightReached = Promise.withResolvers<void>();
		const releasePreflight = Promise.withResolvers<void>();
		// Holds the setup prompt inside its turn preparation: it is in flight (so the aside queues
		// behind it) and has not yet taken the assignment, which is what clears the flag.
		const preflight = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async () => {
			preflightReached.resolve();
			await releasePreflight.promise;
			return false;
		});
		let prompted: Promise<unknown> | undefined;
		let sent: Promise<boolean> | undefined;
		try {
			prompted = session.prompt("SETUP_PROMPT");
			await preflightReached.promise;
			sent = session.sendCustomMessage(card("AWAITING_ASSIGNMENT_CARD"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await until(() => holds().length >= 1, "the aside to queue behind the prompt in flight");
			expect(episodes()).toEqual(["streaming/turn-step-boundary"]);

			// The setup prompt ends with no turn, so the assignment is still unprompted.
			await session.abort();
			releasePreflight.resolve();
			expect(await sent).toBe(false);
			await prompted;
			preflight.mockRestore();
			// Both resumes after the abort — its own drain, and the prompt's unwind — take the record
			// out of the queue and find the same gate, so each wait is logged as its own episode.
			await until(() => holds().length >= 3, "the wake to queue for the assignment prompt");
			expect(episodes()).toEqual([
				"streaming/turn-step-boundary",
				"awaiting-assignment/next-prompt",
				"awaiting-assignment/next-prompt",
			]);

			await session.prompt("ASSIGNMENT_PROMPT");
			await settle(session);
		} finally {
			releasePreflight.resolve();
			preflight.mockRestore();
			await prompted?.catch(() => {});
			await sent?.catch(() => {});
			await session.dispose();
		}
		expect(episodes()).toEqual([
			"streaming/turn-step-boundary",
			"awaiting-assignment/next-prompt",
			"awaiting-assignment/next-prompt",
		]);
		expect(sendIds()).toHaveLength(1);
		expect(requestsContaining(mock, "AWAITING_ASSIGNMENT_CARD")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("a run's aside poll owns what it drained: a transition cancels it with no wait named", async () => {
		const { session, mock } = await createHarness();
		let sent: Promise<boolean> | undefined;
		let paused = false;
		// The aside is queued while this call streams, so the turn's stop-boundary poll drains it;
		// the gate then parks the loop between that drain and the step that would commit it.
		mock.push(async () => {
			sent = session.sendCustomMessage(card("POLLED_CARD"), { deliverAs: "aside", triggerTurn: true });
			await sent;
			paused = agentPauseGate.pause();
			return { content: ["Streamed."] };
		});
		let replaced: Promise<boolean> | undefined;
		let turn: Promise<unknown> | undefined;
		try {
			turn = session.prompt("FIRST_TURN");
			await until(() => session.agent.isPaused, "the run to park holding the drained aside");
			expect(paused).toBe(true);
			expect(episodes()).toEqual(["streaming/turn-step-boundary"]);

			// The transition disconnects the agent before it aborts, so the step that resumes commits
			// its input into a transcript no listener takes.
			replaced = session.newSession();
			await replaced;
			agentPauseGate.resume();
			await turn;
			await settle(session);
		} finally {
			agentPauseGate.resume();
			await turn?.catch(() => {});
			await replaced?.catch(() => {});
			await sent?.catch(() => {});
		}
		expect(episodes()).toEqual(["streaming/turn-step-boundary"]);
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ sendId: singleSendId(), why: "transcript-replaced" });
		// The run took it as this step's input: it waits for nothing, so no wait is named.
		expect(cancelled[0]).not.toHaveProperty("heldFor");
		expect(requestsContaining(mock, "POLLED_CARD")).toBe(0);
	});
});
