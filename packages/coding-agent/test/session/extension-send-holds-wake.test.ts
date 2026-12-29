import { describe, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Agent, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import {
	card,
	gateFirstModelCall,
	requestsContaining,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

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

	for (const pooled of [false, true]) {
		it(`accounts for an extension wake when a ${pooled ? "pooled" : "normal"} prompt closes the idle window`, async () => {
			const marker = "WAKE_IN_IDLE_WINDOW";
			const { session, mock } = await strandedAsideWake(marker);
			await session.prompt("OPEN_IDLE_WINDOW");
			await until(() => holds().at(-1)?.release === "idle-delivery-window", "a wake to park in the idle window");
			const pool = pooled ? session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]) : undefined;
			await session.prompt("PROMPT_DURING_IDLE_WINDOW");
			await pool;
			expect(episodes()).toEqual([
				"streaming/turn-step-boundary",
				"streaming/idle-delivery-window",
				pooled ? "pooled-contract/pooled-contract-clear" : "admitted-submission/next-prompt",
			]);
			expect(requestsContaining(mock, marker)).toBe(pooled ? 0 : 1);
			if (pooled) await session.setWorkPoolYieldItems([]);
			await settle(session);
			expect(requestsContaining(mock, marker)).toBe(1);
			expect(cancellations()).toEqual([]);
		});
	}

	it("an editor-restoring abort reparks its taken extension send behind a successor run", async () => {
		const { session, mock } = await createHarness();
		const marker = "INTERRUPTED_EXTENSION_STEER";
		const first = gateFirstModelCall(session);
		const abortReached = Promise.withResolvers<void>();
		const releaseAbort = Promise.withResolvers<void>();
		const unwind = spyOn(session.goalRuntime, "onTaskAborted").mockImplementationOnce(async () => {
			abortReached.resolve();
			await releaseAbort.promise;
		});
		const running = session.prompt("OUTGOING_TURN");
		let aborting: Promise<void> | undefined;
		let successor: Promise<void> | undefined;
		let cleanupNext: (() => void) | undefined;
		try {
			await first.reached;
			await session.sendCustomMessage({ ...card(marker), display: true }, { deliverAs: "steer" });
			session.clearQueue({ forInterrupt: true });
			aborting = session.abort();
			first.release();
			await abortReached.promise;
			expect(session.agent.peekSteeringQueue()).toEqual([]);
			expect(episodes()).toEqual(["streaming/running-turn"]);
			const next = gateFirstModelCall(session);
			cleanupNext = () => {
				next.release();
				next.remove();
			};
			successor = session.agent.prompt("SUCCESSOR_TURN");
			await next.reached;
			releaseAbort.resolve();
			await aborting;
			expect(episodes()).toEqual(["streaming/running-turn", "streaming/running-turn"]);
			expect(sendIds()).toHaveLength(1);
			next.release();
			await successor;
			await settle(session);
		} finally {
			first.release();
			first.remove();
			cleanupNext?.();
			releaseAbort.resolve();
			unwind.mockRestore();
			await Promise.allSettled([running, aborting, successor]);
		}
		expect(cancellations()).toEqual([]);
		expect(requestsContaining(mock, marker)).toBe(1);
	});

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
			expect(episodes()).toEqual([
				"streaming/turn-step-boundary",
				"streaming/idle-delivery-window",
				"context-replacement/context-replacement",
			]);

			await session.withQueueDrainPaused(async () => {
				compaction.release(0);
				await until(
					() => holds().at(-1)?.release === "mode-exit-drain",
					"the wake to re-queue behind the mode exit",
				);
			});
			await settle(session);
		} finally {
			compaction.releaseAll();
			compaction.restore();
		}
		expect(episodes()).toEqual([
			"streaming/turn-step-boundary",
			"streaming/idle-delivery-window",
			"context-replacement/context-replacement",
			"mode-exit/mode-exit-drain",
			"streaming/idle-delivery-window",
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
				"streaming/idle-delivery-window",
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
			"streaming/idle-delivery-window",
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
		expect(episodes()).toEqual([
			"streaming/turn-step-boundary",
			"streaming/idle-delivery-window",
			"context-replacement/context-replacement",
		]);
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

	it("a stranded wake leaves the compaction wait before its transcript is replaced", async () => {
		const compaction = holdWakeCompactions(1);
		const marker = "COMPACTION_RELEASE_DURING_NEW";
		const { session, mock } = await strandedAsideWake(marker, compaction);
		const original = SessionManager.prototype.newSession;
		const installed = Promise.withResolvers<void>();
		const releaseInstall = Promise.withResolvers<void>();
		const install = spyOn(SessionManager.prototype, "newSession").mockImplementationOnce(async function (
			this: SessionManager,
			...args: Parameters<typeof original>
		) {
			const result = await original.apply(this, args);
			installed.resolve();
			await releaseInstall.promise;
			return result;
		});
		let replacing: Promise<boolean> | undefined;
		try {
			await session.prompt("STRAND_WAKE_BEFORE_NEW");
			await compaction.reached(0);
			expect(episodes().at(-1)).toBe("context-replacement/context-replacement");
			replacing = session.newSession();
			await installed.promise;
			compaction.release(0);
			await until(() => holds().length === 4, "the wake to park again during /new");
			expect(episodes().at(-1)).toBe("session-transition/session-transition");
			releaseInstall.resolve();
			expect(await replacing).toBe(true);
			await settle(session);
		} finally {
			releaseInstall.resolve();
			compaction.releaseAll();
			compaction.restore();
			install.mockRestore();
			await replacing?.catch(() => {});
		}
		expect(cancellations()).toEqual([
			expect.objectContaining({ sendId: singleSendId(), why: "transcript-replaced" }),
		]);
		expect(cancellations()[0]).not.toHaveProperty("heldFor");
		expect(requestsContaining(mock, marker)).toBe(0);
	});

	it("a stranded wake leaves the compaction wait before seeing that disposal began", async () => {
		const compaction = holdWakeCompactions(1);
		const marker = "COMPACTION_RELEASE_DURING_DISPOSE";
		const { session, mock } = await strandedAsideWake(marker, compaction);
		try {
			await session.prompt("STRAND_WAKE_BEFORE_DISPOSE");
			await compaction.reached(0);
			expect(episodes().at(-1)).toBe("context-replacement/context-replacement");
			session.beginDispose();
			compaction.release(0);
			await until(() => !session.ircWakesPending, "the compaction wake to leave its wait");
			await settle(session);
		} finally {
			compaction.releaseAll();
			compaction.restore();
		}
		expect(cancellations()).toEqual([expect.objectContaining({ sendId: singleSendId(), why: "disposed" })]);
		expect(cancellations()[0]).not.toHaveProperty("heldFor");
		expect(requestsContaining(mock, marker)).toBe(0);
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
			await until(() => holds().length >= 4, "the wake to queue behind the admitted submission");
			expect(episodes()).toEqual([
				"streaming/turn-step-boundary",
				"streaming/idle-delivery-window",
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
			"streaming/idle-delivery-window",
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
			"streaming/idle-delivery-window",
			"context-replacement/context-replacement",
			"streaming/turn-step-boundary",
			"streaming/idle-delivery-window",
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
			expect(episodes()).toEqual(["streaming/turn-step-boundary", "streaming/idle-delivery-window"]);

			session.beginDispose();
			disposing = session.dispose();
			releaseYield.resolve();
			await disposing;
		} finally {
			releaseYield.resolve();
			yieldWait.mockRestore();
			await disposing?.catch(() => {});
		}
		expect(episodes()).toEqual(["streaming/turn-step-boundary", "streaming/idle-delivery-window"]);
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
			await until(() => holds().length >= 2, "the wake to queue for the assignment prompt");
			expect(episodes()).toEqual(["streaming/turn-step-boundary", "awaiting-assignment/next-prompt"]);

			await session.prompt("ASSIGNMENT_PROMPT");
			await settle(session);
		} finally {
			releasePreflight.resolve();
			preflight.mockRestore();
			await prompted?.catch(() => {});
			await sent?.catch(() => {});
			await session.dispose();
		}
		expect(episodes()).toEqual(["streaming/turn-step-boundary", "awaiting-assignment/next-prompt"]);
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

	for (const disposed of [false, true]) {
		it(`${disposed ? "cancels" : "restores"} a polled aside when a later thunk throws${disposed ? " during disposal" : ""}`, async () => {
			const marker = "ASIDE_NOT_COMMITTED";
			const setProvider = Agent.prototype.setAsideMessageProvider;
			let armed = false;
			const providerSpy = spyOn(Agent.prototype, "setAsideMessageProvider").mockImplementation(function (
				this: Agent,
				provider: Parameters<typeof setProvider>[0],
			) {
				setProvider.call(
					this,
					provider &&
						(async boundary => {
							const asides = await provider(boundary);
							if (!armed) return asides;
							armed = false;
							return [
								...asides,
								() => {
									if (disposed) session.beginDispose();
									throw new Error("aside provider failed after polling");
								},
							];
						}),
				);
			});
			const { session, mock } = await createHarness();
			const gate = gateFirstModelCall(session);
			const running = session.prompt("POLL_THEN_FAIL");
			try {
				await gate.reached;
				expect(await session.sendCustomMessage(card(marker), { deliverAs: "aside" })).toBe(false);
				armed = true;
				gate.release();
				await running.catch(() => {});
				await settle(session);
			} finally {
				gate.release();
				gate.remove();
				providerSpy.mockRestore();
				await running.catch(() => {});
			}
			expect(armed).toBe(false);
			expect(requestsContaining(mock, marker)).toBe(disposed ? 0 : 1);
			if (disposed) {
				expect(cancellations()).toEqual([expect.objectContaining({ sendId: singleSendId(), why: "disposed" })]);
				expect(cancellations()[0]).not.toHaveProperty("heldFor");
			} else {
				expect(holds()).toContainEqual(
					expect.objectContaining({ sendId: singleSendId(), release: "turn-step-boundary", restored: true }),
				);
				expect(cancellations()).toEqual([]);
			}
		});
	}

	it("keeps a committed aside delivered when its transcript append fails", async () => {
		const { session, mock } = await createHarness();
		const marker = "COMMITTED_ASIDE_APPEND_FAILURE";
		const append = SessionManager.prototype.appendCustomMessageEntry;
		let failed = false;
		const spy = spyOn(SessionManager.prototype, "appendCustomMessageEntry").mockImplementation(function (
			this: SessionManager,
			...args: Parameters<typeof append>
		) {
			if (args[1] === marker) {
				failed = true;
				throw new Error("failed to write a committed aside");
			}
			return append.apply(this, args);
		});
		const gate = gateFirstModelCall(session);
		const running = session.prompt("COMMIT_THE_ASIDE");
		try {
			await gate.reached;
			expect(await session.sendCustomMessage(card(marker), { deliverAs: "aside" })).toBe(false);
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			spy.mockRestore();
			await running.catch(() => {});
		}
		expect(failed).toBe(true);
		expect(requestsContaining(mock, marker)).toBe(1);
		expect(cancellations()).toEqual([]);
	});

	it("cancels an interrupt fold whose outgoing transcript listener has already detached", async () => {
		const { session, mock } = await createHarness({ persisted: true });
		const marker = "INTERRUPT_FOLD_AFTER_DISCONNECT";
		const transcript = session.sessionManager.getSessionId();
		const gate = gateFirstModelCall(session);
		const running = session.prompt("OUTGOING_TURN_FOR_FOLD");
		let replacing: Promise<boolean> | undefined;
		try {
			await gate.reached;
			await session.sendCustomMessage({ ...card(marker), display: true }, { deliverAs: "steer" });
			session.clearQueue({ forInterrupt: true });
			replacing = session.newSession();
			gate.release();
			expect(await replacing).toBe(true);
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			await Promise.allSettled([running, replacing]);
		}
		expect(cancellations()).toEqual([
			expect.objectContaining({ sendId: singleSendId(), why: "transcript-replaced", transcript }),
		]);
		expect(cancellations()[0]).not.toHaveProperty("heldFor");
		expect(requestsContaining(mock, marker)).toBe(0);
	});

	it("cancels a follow-up a separate wake still holds when disposal begins", async () => {
		const { session, mock } = await createHarness();
		const marker = "FOLLOWUP_HELD_BY_WAKE";
		const first = gateFirstModelCall(session);
		const running = session.prompt("INTERRUPT_BEFORE_FOLLOWUP");
		let aborting: Promise<void> | undefined;
		try {
			await first.reached;
			await session.sendCustomMessage(card(marker), { deliverAs: "followUp" });
			aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
			first.release();
			await aborting;
		} finally {
			first.release();
			first.remove();
			await Promise.allSettled([running, aborting]);
		}
		const [followUp] = session.agent.peekFollowUpQueue();
		expect(followUp).toMatchObject({ content: marker });
		const wake = gateFirstModelCall(session);
		try {
			await session.deliverIrcMessage({
				id: "hold-followup",
				from: "other-agent",
				to: "worker",
				body: "Peer wake while follow-up is blocked",
				ts: Date.now(),
			});
			await wake.reached;
			expect(session.heldQueuedMessages.has(followUp!)).toBe(true);
			session.beginDispose();
			wake.release();
			await settle(session);
		} finally {
			wake.release();
			wake.remove();
		}
		expect(cancellations()).toEqual([expect.objectContaining({ sendId: singleSendId(), why: "disposed" })]);
		expect(requestsContaining(mock, marker)).toBe(0);
	});

	for (const commitWhileClosing of [false, true]) {
		it(`cancels the polled aside ${commitWhileClosing ? "if it commits after disconnect" : "at a disposal drain deadline"}`, async () => {
			const marker = "ASIDE_POLLED_BEFORE_DISPOSAL_DEADLINE";
			const polled = Promise.withResolvers<void>();
			const releasePoll = Promise.withResolvers<void>();
			const setProvider = Agent.prototype.setAsideMessageProvider;
			const providerSpy = spyOn(Agent.prototype, "setAsideMessageProvider").mockImplementationOnce(function (
				this: Agent,
				provider: Parameters<typeof setProvider>[0],
			) {
				setProvider.call(
					this,
					provider &&
						(async boundary => {
							const records = await provider(boundary);
							if (boundary === "stop" && records.length > 0) {
								polled.resolve();
								await releasePoll.promise;
							}
							return records;
						}),
				);
			});
			const { session, mock } = await createHarness().finally(() => providerSpy.mockRestore());
			const closing = Promise.withResolvers<void>();
			const releaseClose = Promise.withResolvers<void>();
			const close = session.sessionManager.close.bind(session.sessionManager);
			const closeSpy = spyOn(session.sessionManager, "close").mockImplementationOnce(async () => {
				closing.resolve();
				if (commitWhileClosing) await releaseClose.promise;
				await close();
			});
			const gate = gateFirstModelCall(session);
			const running = session.prompt("POLL_ASIDE_BEFORE_DISPOSAL_DEADLINE");
			let disposing: Promise<void> | undefined;
			try {
				await gate.reached;
				await session.sendCustomMessage(card(marker), { deliverAs: "aside" });
				gate.release();
				await polled.promise;
				disposing = session.dispose({ drainTimeoutMs: 20 });
				if (commitWhileClosing) {
					await closing.promise;
					releasePoll.resolve();
					await running;
				} else {
					await disposing;
				}
				expect(cancellations()).toEqual([expect.objectContaining({ sendId: singleSendId(), why: "disposed" })]);
				expect(cancellations()[0]).not.toHaveProperty("heldFor");
				expect(requestsContaining(mock, marker)).toBe(0);
			} finally {
				gate.release();
				gate.remove();
				releasePoll.resolve();
				releaseClose.resolve();
				closeSpy.mockRestore();
				await Promise.allSettled([running, disposing]);
			}
		});
	}
});
