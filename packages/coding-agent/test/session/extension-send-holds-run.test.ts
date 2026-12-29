import { describe, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ExtensionSendHolds } from "@oh-my-pi/pi-coding-agent/session/extension-send-holds";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTracker } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import { card, type Fields, gateFirstModelCall, settle, useExtensionSendHarness } from "./extension-send-holds-harness";

/**
 * The run that delivers an extension send, from the aside poll that takes it to the transcript append that records
 * it. An aside poll takes a send out of its queue before the loop commits it as input, and a loop that ends in
 * between (here, a dequeue hook or a later aside thunk that throws) must give it back, or have it cancelled. A fold
 * without a turn delivers a send only by its transcript append: a failed append cancels it, and the record leaves
 * the agent's context with it.
 */
describe("extension sends a run takes", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;

	/** The hold records of one send, as `reason/release`, with `+restored` on a restored episode. */
	function episodesOf(sendId: unknown): string[] {
		return holds()
			.filter(record => record.sendId === sendId)
			.map(record => `${record.reason}/${record.release}${record.restored ? "+restored" : ""}`);
	}

	function cancellationsOf(sendId: unknown): Fields[] {
		return cancellations().filter(record => record.sendId === sendId);
	}

	/** For each model request in order, how many of its messages carry `marker`: delivered once means 0s, then 1s. */
	function copiesPerRequest(mock: MockModel, marker: string): number[] {
		return mock.calls.map(
			call => call.context.messages.filter(message => JSON.stringify(message).includes(marker)).length,
		);
	}

	function transcriptCopies(session: AgentSession, marker: string): number {
		return session.sessionManager.getEntries().filter(entry => JSON.stringify(entry).includes(marker)).length;
	}

	/** The entries of a session file on disk that carry `marker`. */
	async function fileCopies(file: string, marker: string): Promise<number> {
		const text = await Bun.file(file).text();
		return text.split("\n").filter(line => line.includes(marker)).length;
	}

	/**
	 * Holds the transcript writer on an earlier message, so a fold's append queues behind it until `free()`.
	 * The earlier message is not an extension send.
	 */
	async function busyTranscriptWriter(session: AgentSession) {
		const busy = Promise.withResolvers<void>();
		const free = Promise.withResolvers<void>();
		const withHistory = SessionManager.prototype.withHistory;
		const spy = spyOn(SessionManager.prototype, "withHistory").mockImplementationOnce(async function (
			this: SessionManager,
			...args: Parameters<typeof withHistory>
		) {
			busy.resolve();
			await free.promise;
			return withHistory.apply(this, args) as never;
		});
		session.agent.emitExternalEvent({
			type: "message_end",
			message: { role: "developer", content: [{ type: "text", text: "EARLIER_NOTE" }], timestamp: Date.now() },
		});
		await busy.promise;
		return {
			free: () => free.resolve(),
			restore: () => {
				free.resolve();
				spy.mockRestore();
			},
		};
	}

	/** The send id of the aside held for the running turn's step boundary (each row sends one such aside). */
	function asideSendId(): unknown {
		const id = holds().find(record => record.release === "turn-step-boundary")?.sendId;
		expect(id).toBeDefined();
		return id;
	}

	/**
	 * Fails the agent's first queued-message dequeue after an aside poll took `marker`: the loop holds the aside and has
	 * not committed it. With `hold`, that dequeue waits for `fail()` first.
	 */
	function failDequeueAfterPoll(session: AgentSession, marker: string, options?: { hold?: boolean }) {
		const drain = IrcBridge.prototype.drainPending;
		let taken = false;
		let failed = false;
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const drainSpy = spyOn(IrcBridge.prototype, "drainPending").mockImplementation(function (
			this: IrcBridge,
			...args: Parameters<IrcBridge["drainPending"]>
		) {
			const records = drain.apply(this, args);
			if (records.some(record => JSON.stringify(record).includes(marker))) taken = true;
			return records;
		});
		const remove = session.agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (!taken || failed) return;
			failed = true;
			reached.resolve();
			if (options?.hold) await release.promise;
			// The marker stays out of the error text: the failed turn's error message is part of later requests.
			throw new Error("the dequeue after the aside poll failed");
		});
		return {
			reached: reached.promise,
			fail: () => release.resolve(),
			failed: () => failed,
			restore: () => {
				remove();
				drainSpy.mockRestore();
			},
		};
	}

	/** A streaming turn the test holds at its first model call, with an aside and a follow-up queued behind it. */
	async function asideAndFollowUpBehindTurn(session: AgentSession, aside: string, followUp: string) {
		const gate = gateFirstModelCall(session);
		const running = session.prompt("OPENING_TURN").catch(() => {});
		await gate.reached;
		await session.sendCustomMessage(card(aside), { deliverAs: "aside" });
		await session.sendCustomMessage(card(followUp), { deliverAs: "followUp" });
		return { gate, running };
	}

	describe("an aside a run polled and did not commit", () => {
		it("goes back to the aside queue as a new episode when a dequeue hook throws after the poll, and is delivered once", async () => {
			const { session, mock } = await createHarness();
			const failing = failDequeueAfterPoll(session, "TAKEN_ASIDE");
			try {
				const { gate, running } = await asideAndFollowUpBehindTurn(session, "TAKEN_ASIDE", "OTHER_FOLLOWUP");
				gate.release();
				gate.remove();
				await running;
			} finally {
				failing.restore();
			}
			await settle(session);
			expect(failing.failed()).toBe(true);
			const asideId = asideSendId();
			// The take ended the first episode; the run's end put it back, which is a new one.
			expect(episodesOf(asideId)).toEqual(["streaming/turn-step-boundary", "streaming/turn-step-boundary+restored"]);
			// The follow-up drain after the failed run takes the follow-up first, and its step boundary the aside.
			expect(copiesPerRequest(mock, "TAKEN_ASIDE")).toEqual([0, 0, 1]);
			expect(JSON.stringify(mock.calls[2]!.context.messages.at(-1))).toContain("TAKEN_ASIDE");
			await session.prompt("ASIDE_REPLACEMENT");
			await settle(session);
			expect(copiesPerRequest(mock, "TAKEN_ASIDE")).toEqual([0, 0, 1, 1]);
			expect(transcriptCopies(session, "TAKEN_ASIDE")).toBe(1);
			expect(cancellationsOf(asideId)).toEqual([]);
			// Delivered, so the disposal has nothing of it to cancel.
			h.afterDispose.push(() => expect(cancellationsOf(asideId)).toEqual([]));
		});

		/**
		 * Runs one turn whose step-boundary aside poll takes the aside `marker`, then fails: the poll's last thunk (the
		 * mid-run nudge) throws after the loop resolved the aside, so the loop ends before it commits it. Nothing else is
		 * queued behind the turn.
		 */
		async function failRunAfterAsidePoll(session: AgentSession, marker: string): Promise<{ thrown: boolean }> {
			const drain = IrcBridge.prototype.drainPending;
			let armed = false;
			const drainSpy = spyOn(IrcBridge.prototype, "drainPending").mockImplementation(function (
				this: IrcBridge,
				...args: Parameters<IrcBridge["drainPending"]>
			) {
				const records = drain.apply(this, args);
				if (records.some(record => JSON.stringify(record).includes(marker))) armed = true;
				return records;
			});
			let thrown = false;
			const nudge = spyOn(TodoTracker.prototype, "takeMidRunNudge").mockImplementation(() => {
				if (!armed || thrown) return null;
				thrown = true;
				throw new Error("the mid-run nudge after the aside poll failed");
			});
			const gate = gateFirstModelCall(session);
			try {
				const running = session.prompt("OPENING_TURN").catch(() => {});
				await gate.reached;
				await session.sendCustomMessage(card(marker), { deliverAs: "aside" });
				gate.release();
				gate.remove();
				await running;
			} finally {
				gate.release();
				gate.remove();
				drainSpy.mockRestore();
				nudge.mockRestore();
			}
			await settle(session);
			return { thrown };
		}

		it("with nothing else queued, is woken by the stranded-aside resume after its run fails in a later aside thunk", async () => {
			const { session, mock } = await createHarness();
			expect(await failRunAfterAsidePoll(session, "STRANDED_ASIDE")).toEqual({ thrown: true });
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual(["streaming/turn-step-boundary", "streaming/turn-step-boundary+restored"]);
			// The resume after the failed run finds it back in the queue and wakes a turn for it.
			expect(copiesPerRequest(mock, "STRANDED_ASIDE")).toEqual([0, 1]);
			expect(JSON.stringify(mock.calls[1]!.context.messages.at(-1))).toContain("STRANDED_ASIDE");
			expect(transcriptCopies(session, "STRANDED_ASIDE")).toBe(1);
			expect(cancellationsOf(asideId)).toEqual([]);
			h.afterDispose.push(() => expect(cancellationsOf(asideId)).toEqual([]));
		});

		it("in an ACP session, waits for the client's next prompt once put back, which delivers it once", async () => {
			const { session, mock } = await createHarness({ acp: true });
			expect(await failRunAfterAsidePoll(session, "ACP_TAKEN_ASIDE")).toEqual({ thrown: true });
			const asideId = asideSendId();
			// Back in the aside queue; the resume, which may not start a turn here, parks it on the client.
			expect(episodesOf(asideId)).toEqual([
				"streaming/turn-step-boundary",
				"streaming/turn-step-boundary+restored",
				"acp-client-owns-turns/next-client-prompt",
			]);
			expect(copiesPerRequest(mock, "ACP_TAKEN_ASIDE")).toEqual([0]);
			await session.prompt("NEXT_CLIENT_PROMPT");
			await settle(session);
			expect(copiesPerRequest(mock, "ACP_TAKEN_ASIDE")).toEqual([0, 1]);
			expect(transcriptCopies(session, "ACP_TAKEN_ASIDE")).toBe(1);
			h.afterDispose.push(() => expect(cancellationsOf(asideId)).toEqual([]));
		});

		it("in an ACP session, is recorded by a disposal where it waits for the client's next prompt, and not cancelled", async () => {
			const { session, mock } = await createHarness({ acp: true, persisted: true });
			expect(await failRunAfterAsidePoll(session, "ACP_DISPOSED_ASIDE")).toEqual({ thrown: true });
			const asideId = asideSendId();
			expect(episodesOf(asideId).at(-1)).toBe("acp-client-owns-turns/next-client-prompt");
			expect(cancellationsOf(asideId)).toEqual([]);
			// Disposal folds every aside still queued into the transcript (beginDispose): that append delivers it.
			const file = session.sessionManager.getSessionFile();
			expect(file).toBeDefined();
			await session.dispose();
			// A disposed session drops its in-memory transcript: the file is what it recorded.
			expect(await fileCopies(file!, "ACP_DISPOSED_ASIDE")).toBe(1);
			expect(cancellationsOf(asideId)).toEqual([]);
			expect(copiesPerRequest(mock, "ACP_DISPOSED_ASIDE")).toEqual([0]);
		});

		it("in an ACP session, is cancelled as disposed when the disposal seals the transcript before its fold's append", async () => {
			const { session, mock } = await createHarness({ acp: true, persisted: true });
			expect(await failRunAfterAsidePoll(session, "ACP_SEALED_ASIDE")).toEqual({ thrown: true });
			const asideId = asideSendId();
			expect(episodesOf(asideId).at(-1)).toBe("acp-client-owns-turns/next-client-prompt");
			const file = session.sessionManager.getSessionFile();
			const writer = await busyTranscriptWriter(session);
			try {
				// The writer holds the disposal fold's append past the drain deadline (the product's own timer), so
				// the disposal seals the transcript first; the append runs only once the writer is freed.
				await session.dispose({ drainTimeoutMs: 20 });
				writer.free();
				await session.settleInFlightMessagePersistence();
			} finally {
				writer.restore();
			}
			expect(await fileCopies(file!, "ACP_SEALED_ASIDE")).toBe(0);
			// The fold took it out of its wait, so the cancellation names none.
			const cancelled = cancellationsOf(asideId);
			expect(cancelled).toEqual([expect.objectContaining({ why: "disposed" })]);
			expect(cancelled[0]).not.toHaveProperty("heldFor");
			expect(copiesPerRequest(mock, "ACP_SEALED_ASIDE")).toEqual([0]);
		});

		it("is cancelled as disposed when a disposal ends its run before the commit, with no episode reopened", async () => {
			const { session, mock } = await createHarness();
			const failing = failDequeueAfterPoll(session, "DISPOSED_ASIDE", { hold: true });
			try {
				const { gate, running } = await asideAndFollowUpBehindTurn(session, "DISPOSED_ASIDE", "DISPOSAL_FOLLOWUP");
				gate.release();
				gate.remove();
				// The poll took the aside; the dequeue after it waits.
				await failing.reached;
				const disposing = session.dispose();
				failing.fail();
				await disposing;
				await running;
			} finally {
				failing.restore();
			}
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual(["streaming/turn-step-boundary"]);
			// Taken out of its queue by the poll: cancelled in no wait.
			const cancelled = cancellationsOf(asideId);
			expect(cancelled).toEqual([expect.objectContaining({ why: "disposed" })]);
			expect(cancelled[0]).not.toHaveProperty("heldFor");
			expect(copiesPerRequest(mock, "DISPOSED_ASIDE").every(copies => copies === 0)).toBe(true);
		});

		it("is cancelled with the outgoing transcript when a /new aborts its run before the commit", async () => {
			const { session, mock } = await createHarness({ persisted: true });
			const outgoing = session.sessionManager.getSessionId();
			const failing = failDequeueAfterPoll(session, "REPLACED_ASIDE", { hold: true });
			const aborted = Promise.withResolvers<void>();
			const abort = session.agent.abort.bind(session.agent);
			const abortSpy = spyOn(session.agent, "abort").mockImplementation((...args: Parameters<typeof abort>) => {
				aborted.resolve();
				return abort(...args);
			});
			let replaced: Promise<boolean> | undefined;
			try {
				const { gate, running } = await asideAndFollowUpBehindTurn(session, "REPLACED_ASIDE", "REPLACED_FOLLOWUP");
				gate.release();
				gate.remove();
				await failing.reached;
				// The /new aborts the run that holds the aside, and waits for it to end before it clears the queues.
				replaced = session.newSession();
				await aborted.promise;
				failing.fail();
				expect(await replaced).toBe(true);
				await running;
			} finally {
				failing.restore();
				abortSpy.mockRestore();
			}
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual(["streaming/turn-step-boundary", "streaming/turn-step-boundary+restored"]);
			expect(cancellationsOf(asideId)).toEqual([
				expect.objectContaining({
					why: "transcript-replaced",
					transcript: outgoing,
					heldFor: "streaming",
					release: "turn-step-boundary",
				}),
			]);
			await session.prompt("AFTER_NEW");
			await settle(session);
			expect(copiesPerRequest(mock, "REPLACED_ASIDE").every(copies => copies === 0)).toBe(true);
			expect(transcriptCopies(session, "REPLACED_ASIDE")).toBe(0);
		});

		it("guard: an aside its run commits is not put back when that run ends", async () => {
			const { session, mock } = await createHarness();
			const gate = gateFirstModelCall(session);
			const running = session.prompt("COMMITTED_TURN");
			await gate.reached;
			await session.sendCustomMessage(card("COMMITTED_ASIDE"), { deliverAs: "aside" });
			gate.release();
			gate.remove();
			await running;
			await settle(session);
			await session.prompt("AFTER_COMMIT");
			await settle(session);
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual(["streaming/turn-step-boundary"]);
			expect(copiesPerRequest(mock, "COMMITTED_ASIDE")).toEqual([0, 1, 1]);
			expect(cancellationsOf(asideId)).toEqual([]);
		});

		it("is not put back when its run records it without a request, while its append waits behind a busy writer", async () => {
			const { session, mock } = await createHarness();
			const marker = "RECORDED_ASIDE";
			let stopped = false;
			// The request that carries the aside stops before it is sent: the run records its input without one.
			const removeHook = session.agent.addBeforeModelCallHook((_signal, context) => {
				if (stopped || !JSON.stringify(context.messages).includes(marker)) return;
				stopped = true;
				throw new Error("the request after the aside poll failed");
			});
			const gate = gateFirstModelCall(session);
			let writer: Awaited<ReturnType<typeof busyTranscriptWriter>> | undefined;
			try {
				const running = session.prompt("OPENING_TURN").catch(() => {});
				await gate.reached;
				await session.sendCustomMessage(card(marker), { deliverAs: "aside" });
				// The aside's append queues behind this one, so the run is idle before its append decides it.
				writer = await busyTranscriptWriter(session);
				gate.release();
				gate.remove();
				// The run ends at the stopped request; the prompt itself still waits for the writer, freed below.
				await session.agent.waitForIdle();
				await setImmediate();
				expect(stopped).toBe(true);
				writer.free();
				await running;
				await settle(session);
			} finally {
				gate.release();
				gate.remove();
				writer?.restore();
				removeHook();
			}
			const asideId = asideSendId();
			// Its append delivered it: no second episode, no copy put back for another turn.
			expect(episodesOf(asideId)).toEqual(["streaming/turn-step-boundary"]);
			expect(transcriptCopies(session, marker)).toBe(1);
			expect(cancellationsOf(asideId)).toEqual([]);
			await session.prompt("PROMPT_AFTER_RECORDING");
			await settle(session);
			expect(copiesPerRequest(mock, marker).at(-1)).toBe(1);
			expect(
				copiesPerRequest(mock, marker)
					.slice(0, -1)
					.every(copies => copies === 0),
			).toBe(true);
		});
	});

	describe("a fold without a turn", () => {
		/** Makes the next `before_agent_start` reject, so a `triggerTurn` send folds into the transcript with no turn. */
		function foldNextTriggerTurn() {
			const failure = new Error("force the record-only fold");
			const spy = spyOn(ExtensionRunner.prototype, "emitBeforeAgentStart").mockRejectedValueOnce(failure);
			return { failure, restore: () => spy.mockRestore() };
		}

		/** Makes `appendCustomMessageEntry` throw for `marker`, counting the failures. */
		function failAppendOf(marker: string) {
			const append = SessionManager.prototype.appendCustomMessageEntry;
			let failures = 0;
			const spy = spyOn(SessionManager.prototype, "appendCustomMessageEntry").mockImplementation(function (
				this: SessionManager,
				...args: Parameters<typeof append>
			) {
				if (args[1] === marker) {
					failures++;
					throw new Error(`the append of ${marker} failed`);
				}
				return append.apply(this, args);
			});
			return { failures: () => failures, restore: () => spy.mockRestore() };
		}

		it("whose transcript append fails is cancelled send-failed, and its record leaves the agent's context", async () => {
			const { session, mock } = await createHarness({ persisted: true, onSessionStop: async () => {} });
			const fold = foldNextTriggerTurn();
			const append = failAppendOf("FOLD_APPEND_FAILED");
			try {
				await expect(session.sendCustomMessage(card("FOLD_APPEND_FAILED"), { triggerTurn: true })).rejects.toBe(
					fold.failure,
				);
				await setImmediate();
				await settle(session);
			} finally {
				fold.restore();
				append.restore();
			}
			expect(append.failures()).toBe(1);
			expect(cancellations()).toEqual([expect.objectContaining({ why: "send-failed" })]);
			expect(transcriptCopies(session, "FOLD_APPEND_FAILED")).toBe(0);
			expect(JSON.stringify(session.agent.state.messages)).not.toContain("FOLD_APPEND_FAILED");
			// What the transcript does not hold, no later request sends.
			await session.prompt("AFTER_FAILED_APPEND");
			await settle(session);
			expect(copiesPerRequest(mock, "FOLD_APPEND_FAILED")).toEqual([0]);
			const sendId = cancellations()[0]!.sendId;
			h.afterDispose.push(() => expect(cancellationsOf(sendId)).toHaveLength(1));
		});

		it("settles its send only after the transcript append, not when the fold emits it", async () => {
			const { session } = await createHarness({ persisted: true, onSessionStop: async () => {} });
			const order: string[] = [];
			const carries = (subjects: unknown): boolean =>
				(Array.isArray(subjects) ? subjects : [subjects]).some(subject =>
					JSON.stringify(subject)?.includes("FOLD_OK"),
				);
			const settleOriginal = ExtensionSendHolds.prototype.settle;
			const settleSpy = spyOn(ExtensionSendHolds.prototype, "settle").mockImplementation(function (
				this: ExtensionSendHolds,
				...args: Parameters<ExtensionSendHolds["settle"]>
			) {
				if (carries(args[0])) order.push("settle");
				return settleOriginal.apply(this, args);
			});
			const appendOriginal = SessionManager.prototype.appendCustomMessageEntry;
			const appendSpy = spyOn(SessionManager.prototype, "appendCustomMessageEntry").mockImplementation(function (
				this: SessionManager,
				...args: Parameters<typeof appendOriginal>
			) {
				if (args[1] === "FOLD_OK") order.push("append");
				return appendOriginal.apply(this, args);
			});
			const fold = foldNextTriggerTurn();
			try {
				await expect(session.sendCustomMessage(card("FOLD_OK"), { triggerTurn: true })).rejects.toBe(fold.failure);
				await setImmediate();
				await settle(session);
			} finally {
				fold.restore();
				settleSpy.mockRestore();
				appendSpy.mockRestore();
			}
			expect(order).toEqual(["append", "settle"]);
			expect(transcriptCopies(session, "FOLD_OK")).toBe(1);
			expect(cancellations()).toEqual([]);
		});

		it("whose queued append an abort overtakes is cancelled send-failed, and leaves the agent's context", async () => {
			const { session, mock } = await createHarness({ persisted: true, onSessionStop: async () => {} });
			const writer = await busyTranscriptWriter(session);
			const fold = foldNextTriggerTurn();
			try {
				await expect(session.sendCustomMessage(card("FOLD_OVERTAKEN"), { triggerTurn: true })).rejects.toBe(
					fold.failure,
				);
				// The abort supersedes the prompt generation the fold's append was queued for.
				await session.abort();
				writer.free();
				await session.settleInFlightMessagePersistence();
				await settle(session);
			} finally {
				writer.restore();
				fold.restore();
			}
			expect(cancellations()).toEqual([expect.objectContaining({ why: "send-failed" })]);
			expect(transcriptCopies(session, "FOLD_OVERTAKEN")).toBe(0);
			await session.prompt("AFTER_OVERTAKEN");
			await settle(session);
			expect(copiesPerRequest(mock, "FOLD_OVERTAKEN")).toEqual([0]);
		});

		it("guard: whose append waits behind a busy writer is delivered there, though the send that folded it failed first", async () => {
			const { session, mock } = await createHarness({ persisted: true, onSessionStop: async () => {} });
			const writer = await busyTranscriptWriter(session);
			const fold = foldNextTriggerTurn();
			try {
				// The dispatch fails while the fold's append still waits: the append, not the failure, decides.
				await expect(session.sendCustomMessage(card("FOLD_WAITED"), { triggerTurn: true })).rejects.toBe(
					fold.failure,
				);
				expect(cancellations()).toEqual([]);
				writer.free();
				await session.settleInFlightMessagePersistence();
				await settle(session);
			} finally {
				writer.restore();
				fold.restore();
			}
			expect(transcriptCopies(session, "FOLD_WAITED")).toBe(1);
			expect(cancellations()).toEqual([]);
			await session.prompt("AFTER_WAITED");
			await settle(session);
			expect(copiesPerRequest(mock, "FOLD_WAITED")).toEqual([1]);
			// Delivered: disposal has nothing of it to cancel.
			h.afterDispose.push(() => expect(cancellations()).toEqual([]));
		});

		it("guard: a send a run took as input stays delivered, and in context, when its append fails", async () => {
			const { session, mock } = await createHarness({ persisted: true });
			const append = failAppendOf("RUN_INPUT_APPEND_FAILED");
			try {
				await session.sendCustomMessage(card("RUN_INPUT_APPEND_FAILED"), { triggerTurn: true });
				await settle(session);
			} finally {
				append.restore();
			}
			expect(append.failures()).toBe(1);
			expect(copiesPerRequest(mock, "RUN_INPUT_APPEND_FAILED")).toEqual([1]);
			await session.prompt("AFTER_RUN_INPUT");
			await settle(session);
			// The run delivered it at its commit: the failed append withdraws nothing.
			expect(copiesPerRequest(mock, "RUN_INPUT_APPEND_FAILED")).toEqual([1, 1]);
			expect(cancellations()).toEqual([]);
		});
	});

	describe("ExtensionSendHolds.outstanding", () => {
		it("keeps, in order, the subjects whose sends are neither delivered nor cancelled", () => {
			const api = new ExtensionSendHolds(() => ({
				instanceKey: "session-1",
				transcriptId: "transcript-1",
				transcriptFile: undefined,
				sessionGeneration: 0,
			}));
			const recordOf = (): AgentMessage => {
				const send = api.receive();
				api.admit(send);
				const record = { role: "custom", customType: "ext-card", content: send.id } as unknown as AgentMessage;
				api.bind(send, record);
				return record;
			};
			const first = recordOf();
			const delivered = recordOf();
			const cancelled = recordOf();
			const last = recordOf();
			const foreign = { role: "custom", customType: "irc:incoming", content: "peer" } as unknown as AgentMessage;
			api.settle(delivered);
			api.cancel(cancelled, "withdrawn");
			expect(api.outstanding([first, delivered, foreign, cancelled, last])).toEqual([first, last]);
			expect(api.outstanding([])).toEqual([]);
			expect(cancellations()).toHaveLength(1);
		});
	});
});
