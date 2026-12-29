import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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
	async function targetSessionFile(name: string): Promise<string> {
		const manager = SessionManager.create(h.tempDir.path(), path.join(h.tempDir.path(), name));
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
		// Holds /new past the point where it clears the hidden queue, so the prompt still owns what it took.
		const refreshReached = Promise.withResolvers<void>();
		const releaseRefresh = Promise.withResolvers<void>();
		const refresh = AgentSession.prototype.refreshBaseSystemPrompt;
		const refreshSpy = spyOn(AgentSession.prototype, "refreshBaseSystemPrompt").mockImplementationOnce(
			async function (this: AgentSession, ...args: Parameters<AgentSession["refreshBaseSystemPrompt"]>) {
				refreshReached.resolve();
				await releaseRefresh.promise;
				return refresh.apply(this, args);
			},
		);
		let prompted: Promise<unknown> | undefined;
		let replaced: Promise<boolean> | undefined;
		try {
			prompted = session.prompt("CLIENT_PROMPT_THAT_LOSES_ITS_TRANSCRIPT");
			await maintenance.reached;
			// The prompt owns what the hidden queue held; /new replaces the transcript under it.
			replaced = session.newSession();
			await refreshReached.promise;
			maintenance.release();
			await prompted.catch(() => {});
			releaseRefresh.resolve();
			expect(await replaced).toBe(true);
		} finally {
			maintenance.release();
			maintenance.restore();
			releaseRefresh.resolve();
			refreshSpy.mockRestore();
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

	it("records emitted with no transcript listener are cancelled for the state the session is in", async () => {
		const { session, mock } = await createHarness();
		const target = await targetSessionFile("suppression-target");
		const gate = gateFirstModelCall(session);
		const failure = new Error("forced switchSession failure");
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const setSessionFile = spyOn(SessionManager.prototype, "setSessionFile").mockImplementationOnce(async () => {
			reached.resolve();
			await release.promise;
			throw failure;
		});
		let running: Promise<unknown> | undefined;
		let switched: Promise<boolean> | undefined;
		try {
			running = session.prompt("TURN_WHOSE_STEERS_ARE_SUPPRESSED");
			await gate.reached;
			expect(await session.sendCustomMessage(card("SUPPRESSED_IN_TRANSITION"), { deliverAs: "steer" })).toBe(false);
			expect(await session.sendCustomMessage(card("SUPPRESSED_AFTER_DISPOSE"), { deliverAs: "steer" })).toBe(false);
			const queued = [...session.agent.peekSteeringQueue()];
			const inTransition = queued.find(record => JSON.stringify(record).includes("SUPPRESSED_IN_TRANSITION"));
			const afterDispose = queued.find(record => JSON.stringify(record).includes("SUPPRESSED_AFTER_DISPOSE"));
			expect(inTransition).toBeDefined();
			expect(afterDispose).toBeDefined();

			switched = session.switchSession(target);
			gate.release();
			await reached.promise;
			// The switch has disconnected the agent while the queues it took are still live. The loop commits
			// its input through `Agent.onInputMessagesEmitted` (agent.ts calls `this.onInputMessagesEmitted?.()`
			// for every group it emits); called here, that boundary finds a session with no transcript listener.
			session.agent.onInputMessagesEmitted?.([inTransition!]);
			expect(cancellations()).toHaveLength(1);
			expect(cancellations()[0]).toMatchObject({
				sendId: holds()[0]!.sendId,
				why: "transcript-replaced",
				heldFor: "streaming",
				release: "running-turn",
			});

			// The same boundary, after the session is gone: the other reason the group has no listener.
			session.beginDispose();
			session.agent.onInputMessagesEmitted?.([afterDispose!]);
			expect(cancellations()).toHaveLength(2);
			expect(cancellations()[1]).toMatchObject({
				sendId: holds()[1]!.sendId,
				why: "disposed",
				heldFor: "streaming",
				release: "running-turn",
			});

			release.resolve();
			await expect(switched).rejects.toBe(failure);
		} finally {
			gate.release();
			gate.remove();
			release.resolve();
			setSessionFile.mockRestore();
			await running?.catch(() => {});
			await switched?.catch(() => {});
		}
		expect(requestsContaining(mock, "SUPPRESSED_IN_TRANSITION")).toBe(0);
		expect(requestsContaining(mock, "SUPPRESSED_AFTER_DISPOSE")).toBe(0);
	});
});
