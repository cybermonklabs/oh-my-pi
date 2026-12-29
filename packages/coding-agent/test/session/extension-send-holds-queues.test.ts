import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	card,
	gateFirstModelCall,
	requestsContaining,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

/**
 * The queues an extension send waits in, and what each of them does with the send when the transcript it was
 * admitted to goes away: the hidden next-turn queue (taken by a prompt, put back by an abort, held by a switch's
 * rollback snapshot), the IRC aside and deferred-wake queues, and the agent's steering and follow-up queues.
 */
describe("extension send queues", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations } = h;

	/** A session file on disk for `switchSession` to move to. */
	async function targetSessionFile(name: string, model?: string): Promise<string> {
		const manager = SessionManager.create(h.tempDir.path(), path.join(h.tempDir.path(), name));
		if (model) manager.appendModelChange(model);
		manager.appendMessage({ role: "user", content: "target transcript", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a target session file");
		await manager.close();
		return file;
	}

	/** Holds the next prompt in its pre-prompt maintenance: it owns the hidden queue it took, before any request. */
	function pausePrePromptMaintenance() {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const spy = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
			async () => {
				reached.resolve();
				await release.promise;
			},
		);
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	/** The hold records of one send, in order. */
	function holdsOf(sendId: unknown) {
		return holds().filter(record => record.sendId === sendId);
	}

	it("a /new that commits while a client prompt holds the hidden queue cancels what it took, with no wait behind it", async () => {
		const { session, mock } = await createHarness({ acp: true, persisted: true });
		expect(await session.sendCustomMessage(card("TAKEN_THEN_REPLACED"), { triggerTurn: true })).toBe(false);
		await settle(session);
		const transcript = session.sessionManager.getSessionId();
		const sendId = holds()[0]!.sendId;
		expect(holds()).toHaveLength(1);

		const maintenance = pausePrePromptMaintenance();
		let prompted: Promise<unknown> | undefined;
		let replaced: Promise<boolean> | undefined;
		try {
			prompted = session.prompt("CLIENT_PROMPT_THAT_LOSES_ITS_TRANSCRIPT");
			await maintenance.reached;
			// The prompt owns what the hidden queue held; /new replaces the transcript under it.
			replaced = session.newSession();
			expect(await replaced).toBe(true);
			maintenance.release();
			await prompted.catch(() => {});
		} finally {
			maintenance.release();
			maintenance.restore();
			await prompted?.catch(() => {});
			await replaced?.catch(() => {});
		}
		await settle(session);

		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ sendId, why: "transcript-replaced", transcript });
		// The prompt had taken it out of the queue: its wait was over before the transcript went.
		expect(cancelled[0]).not.toHaveProperty("heldFor");
		expect(holdsOf(sendId)).toHaveLength(1);

		await session.prompt("CLIENT_PROMPT_AFTER_NEW");
		await settle(session);
		expect(requestsContaining(mock, "TAKEN_THEN_REPLACED")).toBe(0);
	});

	it("a session switch that rolls back leaves the hidden queue's send waiting for the next client prompt", async () => {
		const { session, mock } = await createHarness({ acp: true, persisted: true });
		const target = await targetSessionFile("rollback-target");
		expect(await session.sendCustomMessage(card("ROLLED_BACK_HIDDEN"), { triggerTurn: true })).toBe(false);
		await settle(session);
		const sendId = holds()[0]!.sendId;
		expect(holdsOf(sendId)).toHaveLength(1);

		const failure = new Error("forced switchSession failure");
		const setSessionFile = spyOn(SessionManager.prototype, "setSessionFile").mockImplementationOnce(async () => {
			throw failure;
		});
		try {
			await expect(session.switchSession(target)).rejects.toBe(failure);
		} finally {
			setSessionFile.mockRestore();
		}
		await settle(session);
		// The switch did not happen: the queue the rollback put back still owes the send its delivery.
		expect(cancellations()).toHaveLength(0);
		expect(holdsOf(sendId)).toHaveLength(1);

		await session.prompt("CLIENT_PROMPT_AFTER_ROLLBACK");
		await settle(session);
		expect(requestsContaining(mock, "ROLLED_BACK_HIDDEN")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	for (const rollback of [false, true]) {
		it(`keeps a send admitted before file installation with the ${rollback ? "restored" : "outgoing"} transcript`, async () => {
			const { session } = await createHarness({ persisted: true });
			const outgoing = session.sessionId;
			const target = await targetSessionFile(`provisional-owner-${rollback}`);
			const marker = "SEND_BEFORE_TARGET_FILE_INSTALL";
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const failure = new Error("switch failed before file installation");
			const configure = SessionManager.prototype.setSessionFile;
			const mock = spyOn(SessionManager.prototype, "setSessionFile").mockImplementationOnce(async function (
				this: SessionManager,
				...args: Parameters<typeof configure>
			) {
				reached.resolve();
				await release.promise;
				if (rollback) throw failure;
				return configure.apply(this, args);
			});
			const switched = session.switchSession(target);
			void switched.catch(() => {});
			let sending: Promise<boolean> | undefined;
			try {
				await reached.promise;
				expect(session.sessionId).toBe(outgoing);
				sending = session.sendCustomMessage(card(marker));
				await setImmediate();
				release.resolve();
				if (rollback) await expect(switched).rejects.toBe(failure);
				else await expect(switched).resolves.toBe(true);
				expect(await sending).toBe(false);
			} finally {
				release.resolve();
				mock.mockRestore();
				await switched.catch(() => {});
				await sending?.catch(() => {});
			}
			await settle(session);
			const result = JSON.stringify(session.sessionManager.getEntries());
			if (rollback) {
				expect(result).toContain(marker);
				expect(cancellations()).toEqual([]);
			} else {
				expect(result).not.toContain(marker);
				expect(cancellations()).toEqual([
					expect.objectContaining({ why: "transcript-replaced", transcript: outgoing }),
				]);
			}
		});
	}

	it("keeps a hidden send live when the model-fallback callback rolls back the switch", async () => {
		const { session, mock } = await createHarness({ acp: true, persisted: true });
		const target = await targetSessionFile("fallback-rollback", "missing-provider/missing-model");
		const marker = "RESTORED_AFTER_FALLBACK_CALLBACK";
		const failure = new Error("fallback callback failed");
		expect(await session.sendCustomMessage(card(marker), { triggerTurn: true })).toBe(false);
		const previousId = session.sessionId;
		await expect(
			session.switchSession(target, {
				onModelFallback: () => {
					throw failure;
				},
			}),
		).rejects.toBe(failure);
		expect(session.sessionId).toBe(previousId);
		await session.prompt("CLIENT_PROMPT_AFTER_FALLBACK_ROLLBACK");
		await settle(session);
		expect(requestsContaining(mock, marker)).toBe(1);
		expect(cancellations()).toEqual([]);
	});

	it("a session switch that commits cancels the hidden-queue send of the transcript it left", async () => {
		const { session, mock } = await createHarness({ acp: true, persisted: true });
		const target = await targetSessionFile("commit-target");
		expect(await session.sendCustomMessage(card("LEFT_WITH_TRANSCRIPT"), { triggerTurn: true })).toBe(false);
		await settle(session);
		const transcript = session.sessionManager.getSessionId();
		const sendId = holds()[0]!.sendId;

		expect(await session.switchSession(target)).toBe(true);
		await settle(session);

		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId,
			why: "transcript-replaced",
			heldFor: "acp-client-owns-turns",
			release: "next-client-prompt",
			transcript,
		});

		await session.prompt("CLIENT_PROMPT_IN_TARGET");
		await settle(session);
		expect(requestsContaining(mock, "LEFT_WITH_TRANSCRIPT")).toBe(0);
	});

	it("a /new cancels the extension aside the IRC queue holds for the running turn", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		let running: Promise<unknown> | undefined;
		let replaced: Promise<boolean> | undefined;
		try {
			running = session.prompt("TURN_LOSING_ITS_TRANSCRIPT");
			await gate.reached;
			expect(await session.sendCustomMessage(card("STREAMING_ASIDE"), { deliverAs: "aside" })).toBe(false);
			expect(holds().at(-1)).toMatchObject({ reason: "streaming", release: "turn-step-boundary" });
			replaced = session.newSession();
			await setImmediate();
			gate.release();
			expect(await replaced).toBe(true);
		} finally {
			gate.release();
			gate.remove();
			await running?.catch(() => {});
			await replaced?.catch(() => {});
		}
		await settle(session);

		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId: holds()[0]!.sendId,
			why: "transcript-replaced",
			heldFor: "streaming",
			release: "turn-step-boundary",
		});
		expect(requestsContaining(mock, "STREAMING_ASIDE")).toBe(0);
	});

	it("a /new cancels the extension steer the agent queue holds for the running turn", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		let running: Promise<unknown> | undefined;
		let replaced: Promise<boolean> | undefined;
		try {
			running = session.prompt("TURN_WHOSE_STEER_IS_REPLACED");
			await gate.reached;
			expect(await session.sendCustomMessage(card("STREAMING_STEER"), { deliverAs: "steer" })).toBe(false);
			expect(holds().at(-1)).toMatchObject({ reason: "streaming", release: "running-turn" });
			replaced = session.newSession();
			await setImmediate();
			gate.release();
			expect(await replaced).toBe(true);
		} finally {
			gate.release();
			gate.remove();
			await running?.catch(() => {});
			await replaced?.catch(() => {});
		}
		await settle(session);

		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId: holds()[0]!.sendId,
			why: "transcript-replaced",
			heldFor: "streaming",
			release: "running-turn",
		});
		expect(requestsContaining(mock, "STREAMING_STEER")).toBe(0);
	});

	it("a session switch that rolls back under a client prompt's take puts what it took back, and the next prompt delivers it", async () => {
		const { session, mock } = await createHarness({ acp: true, persisted: true });
		const target = await targetSessionFile("rollback-take-target");
		expect(await session.sendCustomMessage(card("TAKEN_THEN_ROLLED_BACK"), { triggerTurn: true })).toBe(false);
		await settle(session);
		const sendId = holds()[0]!.sendId;

		const maintenance = pausePrePromptMaintenance();
		const failure = new Error("forced switchSession failure");
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const setSessionFile = spyOn(SessionManager.prototype, "setSessionFile").mockImplementationOnce(async () => {
			reached.resolve();
			await release.promise;
			throw failure;
		});
		let prompted: Promise<unknown> | undefined;
		let switched: Promise<boolean> | undefined;
		try {
			prompted = session.prompt("CLIENT_PROMPT_DURING_THE_SWITCH");
			await maintenance.reached;
			switched = session.switchSession(target);
			// The switch has cleared the hidden queue for a rollback; the prompt still owns what it took.
			await reached.promise;
			maintenance.release();
			await prompted.catch(() => {});
			for (let i = 0; i < 5; i++) await setImmediate();
			release.resolve();
			await expect(switched).rejects.toBe(failure);
		} finally {
			maintenance.release();
			maintenance.restore();
			release.resolve();
			setSessionFile.mockRestore();
			await prompted?.catch(() => {});
			await switched?.catch(() => {});
		}
		await settle(session);

		// Back in the rollback snapshot the switch restores: the same wait again, as a new episode.
		const episodes = holdsOf(sendId);
		expect(episodes).toHaveLength(2);
		expect(episodes[1]).toMatchObject({
			reason: "acp-client-owns-turns",
			release: "next-client-prompt",
			restored: true,
		});
		expect(cancellations()).toHaveLength(0);

		await session.prompt("CLIENT_PROMPT_AFTER_ROLLBACK");
		await settle(session);
		expect(requestsContaining(mock, "TAKEN_THEN_ROLLED_BACK")).toBe(1);
		expect(cancellations()).toHaveLength(0);
	});

	it("an abort preserves the advice a client prompt took instead of putting it back in the queue", async () => {
		const { session } = await createHarness({ acp: true });
		// An extension card the session reads as advice: the abort preserves it, it does not return to the queue.
		expect(
			await session.sendCustomMessage(
				{ customType: "advisor", content: "ADVICE_FROM_EXTENSION", display: false, attribution: "agent" },
				{ triggerTurn: true },
			),
		).toBe(false);
		await settle(session);
		const sendId = holds()[0]!.sendId;
		expect(holdsOf(sendId)).toHaveLength(1);

		const maintenance = pausePrePromptMaintenance();
		let aborted: Promise<unknown> | undefined;
		try {
			aborted = session.prompt("ABORTED_CLIENT_PROMPT");
			await maintenance.reached;
			// The abort marks the take the prompt still holds: its advice is preserved when that take ends unsent.
			await session.abort();
			maintenance.release();
			await aborted.catch(() => {});
			await settle(session);
		} finally {
			maintenance.release();
			maintenance.restore();
			await aborted?.catch(() => {});
		}

		// Preserved as advice, so no queue put it back: one episode, and no second wait to release.
		expect(holdsOf(sendId)).toHaveLength(1);
		expect(cancellations()).toHaveLength(0);
		expect(JSON.stringify(session.sessionManager.getEntries())).toContain("ADVICE_FROM_EXTENSION");
	});

	it("a disposal cancels the wake the pooled contract still parks, as disposed", async () => {
		let sent = false;
		const harness = await createHarness({
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await harness.session.sendCustomMessage(card("POOLED_WAKE_AT_DISPOSE"), {
					deliverAs: "aside",
					triggerTurn: true,
				});
			},
		});
		const { session, mock } = harness;
		const yieldReached = Promise.withResolvers<void>();
		const releaseYield = Promise.withResolvers<void>();
		const yieldWait = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			yieldReached.resolve();
			return releaseYield.promise;
		});
		try {
			const turn = session.prompt("TURN_THAT_STRANDS_ITS_ASIDE");
			await yieldReached.promise;
			await turn;
			// A pooled contract takes the worker before the wake decides: the wake parks behind it.
			void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			releaseYield.resolve();
			await setImmediate();
			await settle(session);
		} finally {
			releaseYield.resolve();
			yieldWait.mockRestore();
		}
		const sendId = holds().at(-1)!.sendId;
		expect(holds().at(-1)).toMatchObject({ reason: "pooled-contract", release: "pooled-contract-clear" });
		expect(cancellations()).toHaveLength(0);

		await session.dispose();
		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId,
			why: "disposed",
			heldFor: "pooled-contract",
			release: "pooled-contract-clear",
		});
		expect(requestsContaining(mock, "POOLED_WAKE_AT_DISPOSE")).toBe(0);
	});

	it("a disposal cancels the extension steer the agent queue still holds, as disposed", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		let running: Promise<unknown> | undefined;
		try {
			running = session.prompt("TURN_WHOSE_STEER_IS_DISPOSED");
			await gate.reached;
			expect(await session.sendCustomMessage(card("STEER_AT_DISPOSE"), { deliverAs: "steer" })).toBe(false);
			expect(holds().at(-1)).toMatchObject({ reason: "streaming", release: "running-turn" });
			// The run is still gated: the drain gives up on it, and the disposal takes the queue as it stands.
			await session.dispose({ drainTimeoutMs: 50 });
		} finally {
			gate.release();
			gate.remove();
			await running?.catch(() => {});
		}

		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({
			sendId: holds()[0]!.sendId,
			why: "disposed",
			heldFor: "streaming",
			release: "running-turn",
		});
		expect(requestsContaining(mock, "STEER_AT_DISPOSE")).toBe(0);
	});

	it("a wake turn that fails before it records its aside cancels the send as a failure", async () => {
		let sent = false;
		const harness = await createHarness({
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await harness.session
					.sendCustomMessage(card("FAILED_WAKE_CARD"), { deliverAs: "aside", triggerTurn: true })
					.catch(() => {});
			},
		});
		const { session, mock } = harness;
		const failure = new Error("forced wake turn failure");
		// `prompt` is overloaded; the wake turn's call carries the records, so match on what it is given.
		const prompt = Agent.prototype.prompt as (this: Agent, ...args: unknown[]) => Promise<void>;
		const promptSpy = spyOn(session.agent, "prompt").mockImplementation(async function (
			this: Agent,
			...args: unknown[]
		) {
			if (JSON.stringify(args[0]).includes("FAILED_WAKE_CARD")) throw failure;
			return prompt.apply(this, args);
		} as Agent["prompt"]);
		try {
			await session.prompt("TURN_WHOSE_WAKE_FAILS");
			await settle(session);
		} finally {
			promptSpy.mockRestore();
		}

		const cancelled = cancellations();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ sendId: holds()[0]!.sendId, why: "send-failed" });
		expect(requestsContaining(mock, "FAILED_WAKE_CARD")).toBe(0);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("FAILED_WAKE_CARD");
	});

	it("cancels a steer after a rolled-back switch restores its queue and the session disposes", async () => {
		const { session, mock } = await createHarness({ acp: true });
		const target = await targetSessionFile("rollback-steer");
		const gate = gateFirstModelCall(session);
		const failure = new Error("forced switchSession failure");
		const setSessionFile = spyOn(SessionManager.prototype, "setSessionFile").mockRejectedValueOnce(failure);
		let running: Promise<unknown> | undefined;
		try {
			running = session.prompt("TURN_WITH_A_STEER_TO_RESTORE");
			await gate.reached;
			expect(await session.sendCustomMessage(card("RESTORED_STEER"), { deliverAs: "steer" })).toBe(false);
			const switched = session.switchSession(target);
			gate.release();
			await expect(switched).rejects.toBe(failure);
			expect(cancellations()).toHaveLength(0);
			await session.dispose();
		} finally {
			gate.release();
			gate.remove();
			setSessionFile.mockRestore();
			await running?.catch(() => {});
		}
		expect(cancellations()).toEqual([
			expect.objectContaining({
				sendId: holds()[0]!.sendId,
				why: "disposed",
				heldFor: "streaming",
				release: "running-turn",
			}),
		]);
		expect(requestsContaining(mock, "RESTORED_STEER")).toBe(0);
	});

	for (const { acp, reason, release } of [
		{ acp: false, reason: "awaiting-prompt", release: "next-prompt" },
		{ acp: true, reason: "acp-client-owns-turns", release: "next-client-prompt" },
	]) {
		it(`releases an aborted scheduled continuation at ${release}`, async () => {
			const { session, mock } = await createHarness({ acp });
			const gate = gateFirstModelCall(session);
			const first = session.prompt("INITIAL_PROMPT");
			try {
				await gate.reached;
				expect(
					await session.sendCustomMessage(card("SCHEDULED_CARD"), { triggerTurn: true, deliverAs: "nextTurn" }),
				).toBe(false);
				expect(holds()).toHaveLength(1);
				expect(holds()[0]).toMatchObject({ reason: "streaming", release: "scheduled-continuation" });
				const aborting = session.abort();
				gate.release();
				await aborting;
			} finally {
				gate.release();
				gate.remove();
				await first.catch(() => {});
			}
			await settle(session);
			expect(requestsContaining(mock, "SCHEDULED_CARD")).toBe(0);
			const episodes = holds();
			expect(episodes).toHaveLength(2);
			expect(episodes[1]).toMatchObject({ sendId: episodes[0]!.sendId, reason, release, restored: true });
			expect(episodes[1]!.releasedBy).toStartWith(acp ? "the ACP client's next prompt" : "the next prompt");

			const beforePrompt = mock.calls.length;
			await session.prompt("REPLACEMENT_PROMPT");
			await settle(session);
			expect(mock.calls).toHaveLength(beforePrompt + 1);
			expect(JSON.stringify(mock.calls[beforePrompt]!.context.messages)).toContain("SCHEDULED_CARD");
			expect(requestsContaining(mock, "SCHEDULED_CARD")).toBe(1);
			expect(cancellations()).toEqual([]);
		});
	}

	for (const queue of ["pending queue", "unclaimed prompt take", "entire unclaimed prompt take"]) {
		it(`cancels an extension stop continuation removed from the ${queue}`, async () => {
			const { session, mock } = await createHarness({ acp: true });
			expect(
				await session.sendCustomMessage(
					{ ...card("FILTERED_CARD"), customType: "session-stop-continuation" },
					{ triggerTurn: true },
				),
			).toBe(false);
			const keepsCard = queue !== "entire unclaimed prompt take";
			if (keepsCard) expect(await session.sendCustomMessage(card("KEPT_CARD"), { triggerTurn: true })).toBe(false);
			const keepsAdvice = queue === "unclaimed prompt take";
			if (keepsAdvice) {
				await session.sendCustomMessage(
					{ ...card("PRESERVED_ADVICE"), customType: "advisor" },
					{ triggerTurn: true },
				);
			}
			const episodes = holds();
			expect(episodes).toHaveLength(keepsAdvice ? 3 : keepsCard ? 2 : 1);
			for (const episode of episodes) {
				expect(episode).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt" });
			}

			if (queue !== "pending queue") {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const maintenance = spyOn(
					SessionMaintenance.prototype,
					"runPrePromptCompactionIfNeeded",
				).mockImplementationOnce(async () => {
					entered.resolve();
					await release.promise;
				});
				const aborted = session.prompt("ABORTED_PROMPT");
				try {
					await entered.promise;
					await session.abort();
					expect(cancellations()).toEqual([]);
					await session.abort();
				} finally {
					release.resolve();
					maintenance.mockRestore();
					await aborted.catch(() => {});
				}
			} else await session.abort();
			await settle(session);
			expect(mock.calls).toHaveLength(0);
			expect(cancellations()).toHaveLength(1);
			expect(cancellations()[0]).toMatchObject({ sendId: episodes[0]!.sendId, why: "withdrawn" });
			if (queue === "pending queue") {
				expect(cancellations()[0]).toMatchObject({
					heldFor: "acp-client-owns-turns",
					release: "next-client-prompt",
				});
			} else {
				expect(cancellations()[0]).not.toHaveProperty("heldFor");
				if (keepsCard) {
					expect(holds().at(-1)).toMatchObject({
						sendId: episodes[1]!.sendId,
						release: "next-client-prompt",
						restored: true,
					});
				}
				if (keepsAdvice) {
					expect(holds().filter(record => record.sendId === episodes[2]!.sendId)).toHaveLength(1);
					expect(JSON.stringify(session.sessionManager.getEntries())).toContain("PRESERVED_ADVICE");
				}
			}

			await session.prompt("REPLACEMENT_PROMPT");
			await settle(session);
			expect(mock.calls).toHaveLength(1);
			expect(requestsContaining(mock, "FILTERED_CARD")).toBe(0);
			expect(requestsContaining(mock, "KEPT_CARD")).toBe(keepsCard ? 1 : 0);
			expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("FILTERED_CARD");
		});
	}

	function expectWithdrawals(...sendIds: unknown[]) {
		expect(cancellations()).toEqual(
			sendIds.map(sendId => {
				const hold = holds().find(record => record.sendId === sendId)!;
				return expect.objectContaining({
					sendId,
					session: hold.session,
					transcript: hold.transcript,
					sessionGeneration: hold.sessionGeneration,
					why: "withdrawn",
					heldFor: "streaming",
					release: "running-turn",
				});
			}),
		);
	}

	it("dropQueuedMessages cancels only the extension records it removes", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		const running = session.prompt("DROP_START");
		let sendId: unknown;
		try {
			await gate.reached;
			await session.sendCustomMessage(card("DROP_TARGET"), { deliverAs: "followUp" });
			await session.sendCustomMessage(card("DROP_SURVIVOR"), { deliverAs: "followUp" });
			expect(holds()).toHaveLength(2);
			sendId = holds()[0]!.sendId;
			const [target, survivor] = session.agent.peekFollowUpQueue();
			expect(target).toMatchObject({ content: "DROP_TARGET" });
			session.dropQueuedMessages([target!]);
			session.dropQueuedMessages([target!]);
			expect(session.agent.peekFollowUpQueue()).toEqual([survivor]);
		} finally {
			gate.release();
			gate.remove();
			await running;
		}
		await settle(session);
		expect(requestsContaining(mock, "DROP_TARGET")).toBe(0);
		expect(requestsContaining(mock, "DROP_SURVIVOR")).toBe(1);
		expectWithdrawals(sendId);
	});

	it.each(["takeQueuedMessage", "removeQueuedMessage", "popLastQueuedMessage", "withdrawQueuedMessage"] as const)(
		"%s cancels a user-attributed extension record and its hidden extension companion",
		async method => {
			const { session, mock } = await createHarness();
			const gate = gateFirstModelCall(session);
			const running = session.prompt("EDITOR_START");
			let draft: string | undefined;
			try {
				await gate.reached;
				await session.sendCustomMessage(
					{ ...card("EDITOR_NOTICE"), customType: "session-agent-notice" },
					{ deliverAs: "followUp" },
				);
				await session.sendCustomMessage(
					{ ...card("EDITOR_TARGET"), display: true, attribution: "user" },
					{
						deliverAs: "followUp",
					},
				);
				await session.sendCustomMessage(card("EDITOR_SURVIVOR"), { deliverAs: "followUp" });
				expect(holds()).toHaveLength(3);
				switch (method) {
					case "takeQueuedMessage":
						draft = session.takeQueuedMessage("EDITOR_TARGET", "followUp")?.text;
						expect(draft).toBe("EDITOR_TARGET");
						break;
					case "removeQueuedMessage":
						expect(session.removeQueuedMessage("EDITOR_TARGET", "followUp")).toBe(true);
						break;
					case "popLastQueuedMessage":
						draft = session.popLastQueuedMessage()?.text;
						expect(draft).toBe("EDITOR_TARGET");
						break;
					case "withdrawQueuedMessage": {
						expect(session.promoteQueuedMessage("EDITOR_TARGET")).toBe(true);
						expect(cancellations()).toEqual([]);
						const target = session.agent.peekSteeringQueue().at(-1)!;
						expect(target).toMatchObject({ content: "EDITOR_TARGET" });
						expect(session.withdrawQueuedMessage(target)).toBe(true);
						expect(session.withdrawQueuedMessage(target)).toBe(false);
						break;
					}
				}
				expect(session.takeQueuedMessage("EDITOR_TARGET", "followUp")).toBeUndefined();
			} finally {
				gate.release();
				gate.remove();
				await running;
			}
			await settle(session);
			expect(requestsContaining(mock, "EDITOR_NOTICE")).toBe(0);
			expect(requestsContaining(mock, "EDITOR_TARGET")).toBe(0);
			expect(requestsContaining(mock, "EDITOR_SURVIVOR")).toBe(1);
			if (draft !== undefined) {
				await session.prompt(draft);
				await settle(session);
				expect(requestsContaining(mock, "EDITOR_TARGET")).toBe(1);
				expect(requestsContaining(mock, "EDITOR_NOTICE")).toBe(0);
				expect(holds()).toHaveLength(3);
			}
			expectWithdrawals(holds()[0]!.sendId, holds()[1]!.sendId);
		},
	);

	it("withdrawQueuedMessage cancels a held extension companion during switch rollback", async () => {
		const { session, mock } = await createHarness({ persisted: true, acp: true });
		const targetFile = await targetSessionFile("held-withdrawal");
		const gate = gateFirstModelCall(session);
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const failure = new Error("switch rollback");
		const switchFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
			held.resolve();
			await release.promise;
			throw failure;
		});
		const running = session.prompt("HELD_START");
		let switching: Promise<boolean> | undefined;
		try {
			await gate.reached;
			await session.sendCustomMessage(
				{ ...card("HELD_NOTICE"), customType: "session-agent-notice" },
				{ deliverAs: "steer" },
			);
			const [companion] = session.agent.peekSteeringQueue();
			await session.steer("HELD_TARGET");
			const target = session.agent.peekSteeringQueue().at(-1)!;
			switching = session.switchSession(targetFile);
			void switching.catch(() => {});
			gate.release();
			await held.promise;
			expect(session.heldQueuedMessages.has(companion!)).toBe(true);
			expect(session.withdrawQueuedMessage(target)).toBe(true);
			expect(session.heldQueuedMessages.has(companion!)).toBe(false);
			release.resolve();
			await expect(switching).rejects.toBe(failure);
		} finally {
			gate.release();
			gate.remove();
			release.resolve();
			await switching?.catch(() => {});
			switchFile.mockRestore();
			await running;
		}
		await session.prompt("HELD_REPLACEMENT");
		await settle(session);
		expect(requestsContaining(mock, "HELD_NOTICE")).toBe(0);
		expect(requestsContaining(mock, "HELD_TARGET")).toBe(0);
		expectWithdrawals(holds()[0]!.sendId);
	});

	it("a record-only row flushes to the outgoing transcript while /new disconnects", async () => {
		const { session } = await createHarness({ persisted: true });
		await session.prompt("SEED_PERSISTED_TRANSCRIPT");
		const marker = "FLUSH_EXCLUDED_DURING_SWITCH";
		const gate = gateFirstModelCall(session);
		const running = session.prompt("STREAM_BEFORE_EXCLUDED_FLUSH");
		let replacing: Promise<boolean> | undefined;
		try {
			await gate.reached;
			expect(await session.sendCustomMessage({ ...card(marker), excludeFromContext: true })).toBe(false);
			const priorFile = session.sessionManager.getSessionFile();
			expect(priorFile).toBeDefined();
			replacing = session.newSession();
			gate.release();
			expect(await replacing).toBe(true);
			await running.catch(() => {});
			await session.dispose();
			expect(await Bun.file(priorFile!).text()).toContain(marker);
		} finally {
			gate.release();
			gate.remove();
			await running.catch(() => {});
			await replacing?.catch(() => {});
		}
		expect(holds()).toHaveLength(1);
		expect(cancellations()).toEqual([]);
	});
});
