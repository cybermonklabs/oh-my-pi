import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ExtensionSendHolds as HoldOwner } from "@oh-my-pi/pi-coding-agent/session/extension-send-holds";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	card,
	gateFirstModelCall,
	type HarnessOptions,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

/** A poll owns an aside until the loop commits or discards it. A fold without a turn owes a transcript append. */
describe("extension sends a run takes", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;

	const stepBoundary = "streaming/turn-step-boundary";
	const restoredBoundary = "streaming/turn-step-boundary+restored";
	const clientPrompt = "acp-client-owns-turns/next-client-prompt";

	function episodesOf(sendId: unknown): string[] {
		return holds()
			.filter(record => record.sendId === sendId)
			.map(record => `${String(record.reason)}/${String(record.release)}${record.restored ? "+restored" : ""}`);
	}

	function cancellationsOf(sendId: unknown) {
		return cancellations().filter(record => record.sendId === sendId);
	}

	function asideSendId(): unknown {
		const id = holds().find(record => record.release === "turn-step-boundary")?.sendId;
		expect(id).toBeDefined();
		return id;
	}

	function copiesPerRequest(mock: MockModel, marker: string): number[] {
		return mock.calls.map(
			call => call.context.messages.filter(message => JSON.stringify(message).includes(marker)).length,
		);
	}

	function transcriptCopies(session: AgentSession, marker: string): number {
		return session.sessionManager.getEntries().filter(entry => JSON.stringify(entry).includes(marker)).length;
	}

	async function fileCopies(file: string, marker: string): Promise<number> {
		return (await Bun.file(file).text()).split("\n").filter(line => line.includes(marker)).length;
	}

	interface AsideRunOptions extends HarnessOptions {
		fault?: "dequeue" | "thunk";
		followUp?: string;
		beforeDequeueFailure?: (session: AgentSession, signal?: AbortSignal) => void | Promise<void>;
	}

	/** Observe the real poll's lazy entries and fail after they resolve or during the ensuing follow-up dequeue. */
	async function runWithAsides(markers: readonly string[], options: AsideRunOptions = {}) {
		const polled: string[] = [];
		const errors: string[] = [];
		const failure = new Error(
			options.fault === "dequeue" ? "dequeue failed after the aside poll" : "later aside thunk failed",
		);
		let failed = false;
		let clientDefers = false;
		const fail = () => {
			clientDefers = true;
			failed = true;
			throw failure;
		};
		const setProvider = Agent.prototype.setAsideMessageProvider;
		const providerSpy = spyOn(Agent.prototype, "setAsideMessageProvider").mockImplementationOnce(function (
			this: Agent,
			provider: Parameters<typeof setProvider>[0],
		) {
			setProvider.call(
				this,
				provider &&
					(async boundary => {
						const entries = await provider(boundary);
						if (boundary !== "stop" || failed) return entries;
						return [
							...entries.map(entry => () => {
								const message = typeof entry === "function" ? entry() : entry;
								if (
									message?.role === "custom" &&
									typeof message.content === "string" &&
									markers.includes(message.content)
								) {
									polled.push(message.content);
								}
								return message;
							}),
							() => {
								if (options.fault === "thunk" && polled.length > 0) fail();
								return null;
							},
						];
					}),
			);
		});
		const { session, mock } = await createHarness(options).finally(() => providerSpy.mockRestore());
		if (options.acp) {
			session.setClientBridge({
				capabilities: {},
				get deferAgentInitiatedTurns() {
					return clientDefers;
				},
			});
		}
		const removeDequeue = session.agent.addBeforeQueuedMessageDequeueHook(async signal => {
			if (options.fault !== "dequeue" || polled.length === 0 || failed) return;
			await options.beforeDequeueFailure?.(session, signal);
			fail();
		});
		const unsubscribe = session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && event.message.errorMessage) {
				errors.push(event.message.errorMessage);
			}
		});
		const gate = gateFirstModelCall(session);
		const running = session.prompt("OPENING_TURN");
		void running.catch(() => {});
		try {
			await gate.reached;
			const queued = await Promise.all(
				markers.map(marker => session.sendCustomMessage(card(marker), { deliverAs: "aside" })),
			);
			expect(queued).toEqual(markers.map(() => false));
			if (options.followUp) await session.sendCustomMessage(card(options.followUp), { deliverAs: "followUp" });
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			removeDequeue();
			unsubscribe();
			await running.catch(() => {});
		}
		expect(polled).toEqual([...markers]);
		return { session, mock, failed, errors, failure };
	}

	/** Hold the message persistence tail inside its real asynchronous refusal-report write. */
	async function busyTranscriptWriter(session: AgentSession) {
		const artifactsDir = session.sessionManager.getArtifactsDir();
		expect(artifactsDir).not.toBeNull();
		const busy = Promise.withResolvers<void>();
		const free = Promise.withResolvers<void>();
		const mkdir = fs.promises.mkdir;
		// The gate forwards the original arguments and preserves mkdir's overloads.
		const gatedMkdir = ((...args: Parameters<typeof mkdir>) => {
			if (args[0] !== artifactsDir) return mkdir(...args);
			busy.resolve();
			return free.promise.then(() => mkdir(...args));
		}) as typeof mkdir;
		const spy = spyOn(fs.promises, "mkdir").mockImplementation(gatedMkdir);
		try {
			const model = session.agent.requireModel();
			session.agent.emitExternalEvent({
				type: "message_end",
				message: {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error",
					stopDetails: { type: "refusal" },
					errorMessage: "Earlier provider refusal",
					timestamp: Date.now(),
				},
			});
			const entered = await Promise.race([
				busy.promise.then(() => true),
				session.settleInFlightMessagePersistence().then(() => false),
			]);
			if (!entered) throw new Error("the earlier message did not reach the transcript writer");
		} finally {
			spy.mockRestore();
		}
		return () => free.resolve();
	}

	describe("an aside a run polled and did not commit", () => {
		it("goes back to the aside queue as a new episode when a dequeue hook throws after the poll, and is delivered once", async () => {
			const marker = "TAKEN_ASIDE";
			const { session, mock, failed, errors, failure } = await runWithAsides([marker], {
				fault: "dequeue",
				followUp: "OTHER_FOLLOWUP",
			});
			expect(failed).toBe(true);
			expect(errors.some(error => error.includes(failure.message))).toBe(true);
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual([stepBoundary, restoredBoundary]);
			expect(copiesPerRequest(mock, marker)).toEqual([0, 0, 1]);
			expect(JSON.stringify(mock.calls[2]!.context.messages.at(-1))).toContain(marker);
			await session.prompt("ASIDE_REPLACEMENT");
			await settle(session);
			expect(copiesPerRequest(mock, marker)).toEqual([0, 0, 1, 1]);
			expect(transcriptCopies(session, marker)).toBe(1);
			expect(cancellationsOf(asideId)).toEqual([]);
			h.afterDispose.push(() => expect(cancellationsOf(asideId)).toEqual([]));
		});

		it("with nothing else queued, is woken by the stranded-aside resume after its run fails in a later aside thunk", async () => {
			const marker = "STRANDED_ASIDE";
			const { session, mock, failed, errors, failure } = await runWithAsides([marker], { fault: "thunk" });
			expect(failed).toBe(true);
			expect(errors.some(error => error.includes(failure.message))).toBe(true);
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual([stepBoundary, restoredBoundary, "streaming/idle-delivery-window"]);
			expect(copiesPerRequest(mock, marker)).toEqual([0, 1]);
			expect(JSON.stringify(mock.calls[1]!.context.messages.at(-1))).toContain(marker);
			expect(transcriptCopies(session, marker)).toBe(1);
			expect(cancellationsOf(asideId)).toEqual([]);
			h.afterDispose.push(() => expect(cancellationsOf(asideId)).toEqual([]));
		});

		it("restores parallel asides in poll order ahead of an aside that arrived during the failed dequeue", async () => {
			const markers = ["ORDERED_ASIDE_A", "ORDERED_ASIDE_B", "ORDERED_ASIDE_C"];
			const { session, mock, failed } = await runWithAsides(markers.slice(0, 2), {
				fault: "dequeue",
				followUp: "ORDERED_FOLLOWUP",
				beforeDequeueFailure: async session => {
					expect(await session.sendCustomMessage(card(markers[2]!), { deliverAs: "aside" })).toBe(false);
				},
			});
			expect(failed).toBe(true);
			const ids = holds()
				.filter(record => record.release === "turn-step-boundary" && !record.restored)
				.map(record => record.sendId);
			expect(ids).toHaveLength(3);
			expect(ids.every(id => typeof id === "string")).toBe(true);
			expect(new Set(ids).size).toBe(3);
			expect(
				holds()
					.filter(record => record.restored)
					.map(record => record.sendId),
			).toEqual(ids.slice(0, 2));
			const seen = mock.calls.map(call =>
				call.context.messages.flatMap(message =>
					markers.filter(marker => JSON.stringify(message).includes(marker)),
				),
			);
			expect(seen).toEqual([[], [], markers]);
			for (const marker of markers) expect(transcriptCopies(session, marker)).toBe(1);
			expect(cancellations()).toEqual([]);
		});

		it("in an ACP session, waits for the client's next prompt once put back, which delivers it once", async () => {
			const marker = "ACP_TAKEN_ASIDE";
			const { session, mock, failed } = await runWithAsides([marker], { acp: true, fault: "thunk" });
			expect(failed).toBe(true);
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual([
				stepBoundary,
				restoredBoundary,
				"streaming/idle-delivery-window",
				clientPrompt,
			]);
			expect(copiesPerRequest(mock, marker)).toEqual([0]);
			await session.prompt("NEXT_CLIENT_PROMPT");
			await settle(session);
			await session.settleInFlightMessagePersistence();
			expect(copiesPerRequest(mock, marker)).toEqual([0, 1]);
			expect(transcriptCopies(session, marker)).toBe(1);
			h.afterDispose.push(() => expect(cancellationsOf(asideId)).toEqual([]));
		});

		it("in an ACP session, is recorded by a disposal where it waits for the client's next prompt, and not cancelled", async () => {
			const marker = "ACP_DISPOSED_ASIDE";
			const { session, mock, failed } = await runWithAsides([marker], {
				acp: true,
				persisted: true,
				fault: "thunk",
			});
			expect(failed).toBe(true);
			const asideId = asideSendId();
			expect(episodesOf(asideId).at(-1)).toBe(clientPrompt);
			expect(cancellationsOf(asideId)).toEqual([]);
			const file = session.sessionManager.getSessionFile();
			expect(file).toBeDefined();
			await session.dispose();
			expect(await fileCopies(file!, marker)).toBe(1);
			expect(cancellationsOf(asideId)).toEqual([]);
			expect(copiesPerRequest(mock, marker)).toEqual([0]);
		});

		it("in an ACP session, is cancelled as disposed when the disposal seals the transcript before its fold's append", async () => {
			const marker = "ACP_SEALED_ASIDE";
			const { session, mock, failed } = await runWithAsides([marker], {
				acp: true,
				persisted: true,
				fault: "thunk",
			});
			expect(failed).toBe(true);
			const asideId = asideSendId();
			expect(episodesOf(asideId).at(-1)).toBe(clientPrompt);
			const file = session.sessionManager.getSessionFile();
			expect(file).toBeDefined();
			const freeWriter = await busyTranscriptWriter(session);
			try {
				await session.dispose({ drainTimeoutMs: 20 });
				expect(cancellationsOf(asideId)).toEqual([expect.objectContaining({ why: "disposed" })]);
			} finally {
				freeWriter();
				await settle(session);
			}
			expect(await fileCopies(file!, marker)).toBe(0);
			const cancelled = cancellationsOf(asideId);
			expect(cancelled).toEqual([expect.objectContaining({ why: "disposed" })]);
			expect(cancelled[0]).not.toHaveProperty("heldFor");
			expect(copiesPerRequest(mock, marker)).toEqual([0]);
		});

		it("is cancelled as disposed when a disposal ends its run before the commit, with no episode reopened", async () => {
			const marker = "DISPOSED_ASIDE";
			let disposing: Promise<void> | undefined;
			const { mock, failed } = await runWithAsides([marker], {
				fault: "dequeue",
				followUp: "DISPOSAL_FOLLOWUP",
				beforeDequeueFailure: session => {
					disposing = session.dispose();
				},
			});
			await disposing;
			expect(failed).toBe(true);
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual([stepBoundary]);
			const cancelled = cancellationsOf(asideId);
			expect(cancelled).toEqual([expect.objectContaining({ why: "disposed" })]);
			expect(cancelled[0]).not.toHaveProperty("heldFor");
			expect(copiesPerRequest(mock, marker)).toEqual([0]);
		});

		it("is cancelled with the outgoing transcript when a /new aborts its run before the commit", async () => {
			const marker = "REPLACED_ASIDE";
			let outgoing: string | undefined;
			let replaced: Promise<boolean> | undefined;
			const { session, mock, failed } = await runWithAsides([marker], {
				fault: "dequeue",
				followUp: "REPLACED_FOLLOWUP",
				persisted: true,
				beforeDequeueFailure: async (session, signal) => {
					if (!signal) throw new Error("the follow-up dequeue has no abort signal");
					const aborted = Promise.withResolvers<void>();
					signal.addEventListener("abort", () => aborted.resolve(), { once: true });
					outgoing = session.sessionManager.getSessionId();
					replaced = session.newSession();
					await Promise.race([aborted.promise, replaced]);
					expect(signal.aborted).toBe(true);
				},
			});
			expect(await replaced).toBe(true);
			expect(failed).toBe(true);
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual([stepBoundary, restoredBoundary]);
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
			expect(copiesPerRequest(mock, marker)).toEqual([0, 0]);
			expect(transcriptCopies(session, marker)).toBe(0);
		});

		it("guard: an aside its run commits is not put back when that run ends", async () => {
			const marker = "COMMITTED_ASIDE";
			const { session, mock } = await runWithAsides([marker]);
			await session.prompt("AFTER_COMMIT");
			await settle(session);
			const asideId = asideSendId();
			expect(episodesOf(asideId)).toEqual([stepBoundary]);
			expect(copiesPerRequest(mock, marker)).toEqual([0, 1, 1]);
			expect(transcriptCopies(session, marker)).toBe(1);
			expect(cancellationsOf(asideId)).toEqual([]);
		});

		it("settles an aside at the run commit before the next model hook", async () => {
			// The hold API is absent on pristine upstream, which can still run the other ownership rows.
			const { ExtensionSendHolds } = await import("@oh-my-pi/pi-coding-agent/session/extension-send-holds");
			const { session, mock } = await createHarness();
			const marker = "ASIDE_RECEIPT_BEFORE_MODEL";
			const bind = ExtensionSendHolds.prototype.bind;
			let wasDelivered: (() => boolean) | undefined;
			const spy = spyOn(ExtensionSendHolds.prototype, "bind").mockImplementation(function (
				this: HoldOwner,
				...args: Parameters<typeof bind>
			) {
				bind.apply(this, args);
				if (JSON.stringify(args[1]).includes(marker)) wasDelivered = () => args[0].delivered === true;
			});
			let atSecondCall: boolean | undefined;
			const first = gateFirstModelCall(session);
			const observe = session.agent.addBeforeModelCallHook(() => {
				if (mock.calls.length === 1) atSecondCall = wasDelivered?.();
			});
			const running = session.prompt("FIRST_BEFORE_ASIDE_RECEIPT");
			try {
				await first.reached;
				await session.sendCustomMessage(card(marker), { deliverAs: "aside" });
				first.release();
				await running;
			} finally {
				first.release();
				first.remove();
				observe();
				spy.mockRestore();
				await running.catch(() => {});
			}
			expect(atSecondCall).toBe(true);
			expect(copiesPerRequest(mock, marker)).toEqual([0, 1]);
		});
	});

	describe("a fold without a turn", () => {
		function foldNextTriggerTurn() {
			const failure = new Error("force the record-only fold");
			const spy = spyOn(ExtensionRunner.prototype, "emitBeforeAgentStart").mockRejectedValueOnce(failure);
			return { failure, restore: () => spy.mockRestore() };
		}

		function failAppendOf(marker: string, effect: "throw" | "no write" = "throw") {
			const append = SessionManager.prototype.appendCustomMessageEntry;
			let failures = 0;
			const spy = spyOn(SessionManager.prototype, "appendCustomMessageEntry").mockImplementation(function (
				this: SessionManager,
				...args: Parameters<typeof append>
			) {
				if (args[1] !== marker) return append.apply(this, args);
				failures++;
				if (effect === "throw") throw new Error("the transcript append failed");
				return "unrecorded-test-entry";
			});
			return { failures: () => failures, restore: () => spy.mockRestore() };
		}

		for (const [title, effect] of [
			["whose transcript append fails is cancelled send-failed, and its record leaves the agent's context", "throw"],
			[
				"whose transcript append returns an id without writing is cancelled send-failed and removed from context",
				"no write",
			],
		] as const) {
			it(title, async () => {
				const marker = "FOLD_APPEND_FAILED";
				const { session, mock } = await createHarness({ persisted: true, onSessionStop: async () => {} });
				const fold = foldNextTriggerTurn();
				const append = failAppendOf(marker, effect);
				try {
					await expect(session.sendCustomMessage(card(marker), { triggerTurn: true })).rejects.toBe(fold.failure);
					await settle(session);
				} finally {
					fold.restore();
					append.restore();
				}
				expect(append.failures()).toBe(1);
				expect(cancellations()).toEqual([expect.objectContaining({ why: "send-failed" })]);
				expect(transcriptCopies(session, marker)).toBe(0);
				expect(JSON.stringify(session.agent.state.messages)).not.toContain(marker);
				await session.prompt("AFTER_FAILED_APPEND");
				await settle(session);
				expect(copiesPerRequest(mock, marker)).toEqual([0]);
				const sendId = cancellations()[0]!.sendId;
				h.afterDispose.push(() => expect(cancellationsOf(sendId)).toHaveLength(1));
			});
		}

		it("settles its send only after the transcript append, not when the fold emits it", async () => {
			// Pristine upstream lacks instrumentation. Its other run rows still exercise real delivery.
			const { ExtensionSendHolds } = await import("@oh-my-pi/pi-coding-agent/session/extension-send-holds");
			const marker = "FOLD_OK";
			const { session } = await createHarness({ persisted: true, onSessionStop: async () => {} });
			const order: string[] = [];
			const sent = new Set<unknown>();
			const bindOriginal = ExtensionSendHolds.prototype.bind;
			const bindSpy = spyOn(ExtensionSendHolds.prototype, "bind").mockImplementation(function (
				this: HoldOwner,
				...args: Parameters<typeof bindOriginal>
			) {
				if (JSON.stringify(args[1]).includes(marker)) {
					sent.add(args[0]);
					sent.add(args[1]);
				}
				return bindOriginal.apply(this, args);
			});
			const settleOriginal = ExtensionSendHolds.prototype.settle;
			const settleSpy = spyOn(ExtensionSendHolds.prototype, "settle").mockImplementation(function (
				this: HoldOwner,
				...args: Parameters<typeof settleOriginal>
			) {
				const subjects = Array.isArray(args[0]) ? args[0] : [args[0]];
				if (subjects.some(subject => sent.has(subject))) order.push("settle");
				return settleOriginal.apply(this, args);
			});
			const appendOriginal = SessionManager.prototype.appendCustomMessageEntry;
			const appendSpy = spyOn(SessionManager.prototype, "appendCustomMessageEntry").mockImplementation(function (
				this: SessionManager,
				...args: Parameters<typeof appendOriginal>
			) {
				const entry = appendOriginal.apply(this, args);
				if (args[1] === marker) order.push("append");
				return entry;
			});
			const fold = foldNextTriggerTurn();
			try {
				await expect(session.sendCustomMessage(card(marker), { triggerTurn: true })).rejects.toBe(fold.failure);
				await settle(session);
			} finally {
				fold.restore();
				bindSpy.mockRestore();
				settleSpy.mockRestore();
				appendSpy.mockRestore();
			}
			expect(order).toEqual(["append", "settle"]);
			expect(transcriptCopies(session, marker)).toBe(1);
			expect(cancellations()).toEqual([]);
		});

		for (const aborts of [true, false]) {
			it(
				aborts
					? "whose queued append an abort overtakes is cancelled send-failed, and leaves the agent's context"
					: "guard: whose append waits behind a busy writer is delivered there, though the send that folded it failed first",
				async () => {
					const marker = aborts ? "FOLD_OVERTAKEN" : "FOLD_WAITED";
					const { session, mock } = await createHarness({ persisted: true, onSessionStop: async () => {} });
					const freeWriter = await busyTranscriptWriter(session);
					const fold = foldNextTriggerTurn();
					const emitted = Promise.withResolvers<void>();
					const unsubscribe = session.agent.subscribe(event => {
						if (
							event.type === "message_end" &&
							event.message.role === "custom" &&
							event.message.content === marker
						) {
							emitted.resolve();
						}
					});
					let sendError: unknown;
					const sent = session.sendCustomMessage(card(marker), { triggerTurn: true }).catch(error => {
						sendError = error;
					});
					try {
						const first = await Promise.race([emitted.promise.then(() => "fold"), sent.then(() => "send")]);
						expect(first).toBe("fold");
						await setImmediate();
						expect(sendError).toBe(fold.failure);
						expect(cancellations()).toEqual([]);
						expect(transcriptCopies(session, marker)).toBe(0);
						if (aborts) await session.abort();
					} finally {
						freeWriter();
						unsubscribe();
						await sent;
						await settle(session);
						fold.restore();
					}
					expect(transcriptCopies(session, marker)).toBe(aborts ? 0 : 1);
					if (aborts) {
						expect(cancellations()).toEqual([expect.objectContaining({ why: "send-failed" })]);
						expect(JSON.stringify(session.agent.state.messages)).not.toContain(marker);
					} else {
						expect(cancellations()).toEqual([]);
						h.afterDispose.push(() => expect(cancellations()).toEqual([]));
					}
					await session.prompt("AFTER_BUSY_WRITER");
					await settle(session);
					expect(copiesPerRequest(mock, marker)).toEqual([aborts ? 0 : 1]);
				},
			);
		}

		it("guard: a send a run took as input stays delivered, and in context, when its append fails", async () => {
			const marker = "RUN_INPUT_APPEND_FAILED";
			const { session, mock } = await createHarness({ persisted: true });
			const append = failAppendOf(marker);
			try {
				await session.sendCustomMessage(card(marker), { triggerTurn: true });
				await settle(session);
			} finally {
				append.restore();
			}
			expect(append.failures()).toBe(1);
			expect(copiesPerRequest(mock, marker)).toEqual([1]);
			await session.prompt("AFTER_RUN_INPUT");
			await settle(session);
			expect(copiesPerRequest(mock, marker)).toEqual([1, 1]);
			expect(cancellations()).toEqual([]);
		});

		it("preserves an earlier pending fold when an abort cannot start the following fold", async () => {
			const { ExtensionSendHolds } = await import("@oh-my-pi/pi-coding-agent/session/extension-send-holds");
			const { session } = await createHarness({ persisted: true });
			const first = "ABORT_FOLD_OWNED_BY_WRITER";
			const second = "ABORT_FOLD_NEVER_EMITTED";
			const finishing = Promise.withResolvers<void>();
			const releaseAbort = Promise.withResolvers<void>();
			const unwind = spyOn(session.goalRuntime, "onTaskAborted").mockImplementationOnce(async () => {
				finishing.resolve();
				await releaseAbort.promise;
			});
			const failure = new Error("the next abort fold failed before passing to the writer");
			const take = ExtensionSendHolds.prototype.take;
			let folding = false;
			const intake = spyOn(ExtensionSendHolds.prototype, "take").mockImplementation(function (
				this: HoldOwner,
				...args: Parameters<typeof take>
			) {
				if (folding && args[0] && "id" in args[0] && args[0].id === holds()[1]?.sendId) throw failure;
				take.apply(this, args);
			});
			const gate = gateFirstModelCall(session);
			const running = session.prompt("START_ABORT_FOLDS");
			let aborting: Promise<void> | undefined;
			let freeWriter: (() => void) | undefined;
			try {
				await gate.reached;
				for (const marker of [first, second]) {
					await session.sendCustomMessage({ ...card(marker), display: true }, { deliverAs: "steer" });
				}
				const [firstHold, secondHold] = holds();
				expect(firstHold).toBeDefined();
				expect(secondHold).toBeDefined();
				session.clearQueue({ forInterrupt: true });
				aborting = session.abort();
				void aborting.catch(() => {});
				gate.release();
				await finishing.promise;
				freeWriter = await busyTranscriptWriter(session);
				folding = true;
				releaseAbort.resolve();
				await expect(aborting).rejects.toBe(failure);
				expect(cancellations()).toEqual([
					expect.objectContaining({ sendId: secondHold!.sendId, why: "send-failed" }),
				]);
				expect(transcriptCopies(session, first)).toBe(0);
				freeWriter();
				await settle(session);
				await session.settleInFlightMessagePersistence();
				expect(transcriptCopies(session, first)).toBe(1);
				expect(transcriptCopies(session, second)).toBe(0);
				expect(cancellationsOf(firstHold!.sendId)).toEqual([]);
			} finally {
				releaseAbort.resolve();
				gate.release();
				gate.remove();
				freeWriter?.();
				unwind.mockRestore();
				intake.mockRestore();
				await Promise.allSettled([running, aborting]);
			}
		});
	});

	describe("ExtensionSendHolds.outstanding", () => {
		it("keeps, in order, the subjects whose sends are neither delivered nor cancelled", async () => {
			// Load the new API here so pristine upstream can still run the behavior tests above.
			const { ExtensionSendHolds } = await import("@oh-my-pi/pi-coding-agent/session/extension-send-holds");
			const api = new ExtensionSendHolds(() => ({
				instanceKey: "session-1",
				transcriptId: "transcript-1",
				transcriptFile: undefined,
				sessionGeneration: 0,
			}));
			const recordOf = (): AgentMessage => {
				const send = api.receive();
				api.admit(send);
				const record: AgentMessage = { role: "custom", ...card(send.id), timestamp: Date.now() };
				api.bind(send, record);
				return record;
			};
			const first = recordOf();
			const delivered = recordOf();
			const cancelled = recordOf();
			const last = recordOf();
			const foreign: AgentMessage = {
				role: "custom",
				...card("peer"),
				customType: "irc:incoming",
				timestamp: Date.now(),
			};
			api.settle(delivered);
			api.cancel(cancelled, "withdrawn");
			expect(api.outstanding([first, delivered, foreign, cancelled, last])).toEqual([first, last]);
			expect(api.outstanding([])).toEqual([]);
			expect(cancellations()).toHaveLength(1);
		});
	});
});
