import { describe, expect, it, spyOn } from "bun:test";
import { AgentBusyError, type AgentMessage, ASIDE_MESSAGE_DISCARD } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import {
	diskResultCount,
	journalPath,
	queueCompletedResult,
	resultCount,
	resultSessionFixture,
	seedJournal,
} from "./helpers/result-receipt-session";
import { userMsg } from "./utilities";

const RESULT = "UNSUBMITTED_BACKGROUND_PAYLOAD";

describe("in-flight completions across the former silent sink returns", () => {
	for (const { when, effect } of [
		{ when: "before the sink", effect: "dispose" },
		{ when: "before the sink", effect: "watch" },
		{ when: "during formatting", effect: "dispose" },
		{ when: "during formatting", effect: "new" },
		{ when: "during formatting", effect: "watch" },
		{ when: "before the sink", effect: "new" },
	] as const) {
		it(`preserves custody after ${effect} ${when}`, async () => {
			await using f = await resultSessionFixture();
			const store = f.persistent();
			await seedJournal(store);
			const source = journalPath(store);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const returned = Promise.withResolvers<void>();
			const registerSink = f.jobs.registerDeliverySink.bind(f.jobs);
			let firstAttempt = true;
			const registration = spyOn(f.jobs, "registerDeliverySink").mockImplementation((binding, sink, ...rest) =>
				registerSink(
					binding,
					async (...args) => {
						if (!firstAttempt) return sink(...args);
						firstAttempt = false;
						if (when === "before the sink") {
							entered.resolve();
							await release.promise;
						}
						try {
							return await sink(...args);
						} finally {
							returned.resolve();
						}
					},
					...rest,
				),
			);
			const allocate = store.allocateArtifactPath.bind(store);
			// The spill of the over-long result is the only artifact this session allocates.
			const format = spyOn(store, "allocateArtifactPath").mockImplementation(async () => {
				const artifact = await allocate();
				if (when === "during formatting") {
					entered.resolve();
					await release.promise;
				}
				return artifact;
			});
			const session = f.attach(store);
			const jobId = "gated-delivery";
			const text = `${RESULT}\n${"x".repeat(13_000)}`;
			const published = f.jobs.publishCompleted(
				"task",
				"result under test",
				{ text },
				{ id: jobId, ownerId: f.ownerId },
			);
			if (!f.jobs.getJob(published)) throw new Error("The completion row was not published");
			try {
				await entered.promise;
				if (effect === "dispose") session.beginDispose();
				if (effect === "watch") {
					expect(f.jobs.watchJobs([jobId])).toBe(1);
					expect(resultCount(store, RESULT)).toBe(0);
				}
				if (effect === "new") {
					expect(await session.newSession()).toBe(true);
					await seedJournal(store);
					expect(
						f.jobs.publishCompleted(
							"task",
							"replacement result",
							{ text: "REPLACEMENT_RESULT" },
							{
								id: jobId,
								ownerId: f.ownerId,
							},
						),
					).toBe(jobId);
				}
				release.resolve();
				await returned.promise;
				if (effect === "watch") {
					expect(resultCount(store, RESULT)).toBe(0);
					f.jobs.evictCompletedJobs({ ownerId: f.ownerId });
					expect(f.jobs.getJob(jobId)).toBeUndefined();
					f.jobs.unwatchJobs([jobId]);
					await f.pump(session);
				} else {
					if (effect === "new") {
						await f.pump(session);
						expect(resultCount(store, RESULT)).toBe(0);
						expect(resultCount(store, "REPLACEMENT_RESULT")).toBe(1);
					}
					await session.dispose();
					const reopened = await SessionManager.open(source, f.temp.path(), undefined, {
						suppressBreadcrumb: true,
					});
					await f.pump(f.attach(reopened));
				}
				expect(await diskResultCount(source, f.temp.path(), RESULT)).toBe(1);
			} finally {
				release.resolve();
				format.mockRestore();
				registration.mockRestore();
			}
		});
	}

	it("preserves custody when a wait starts after the result is queued and ends without taking it", async () => {
		await using f = await resultSessionFixture();
		const store = f.persistent();
		await seedJournal(store);
		const source = journalPath(store);
		const session = f.attach(store);
		const { job, release } = await queueCompletedResult(f, session, RESULT);
		// The wait makes the queued offer stale: the flush hands it back to custody instead of writing it.
		expect(f.jobs.watchJobs([job.id])).toBe(1);
		release();
		await session.yieldQueue.flush("idle");
		await session.waitForIdle();
		expect(resultCount(store, RESULT)).toBe(0);
		f.jobs.evictCompletedJobs({ ownerId: f.ownerId });
		expect(f.jobs.getJob(job.id)).toBeUndefined();
		// The wait ends without taking the result: the result still reaches its conversation, once.
		f.jobs.unwatchJobs([job.id]);
		await f.pump(session);
		expect(await diskResultCount(source, f.temp.path(), RESULT)).toBe(1);
	});
});

describe("session async-result adoption", () => {
	it("retries after a stop-boundary follow-up failure leaves an adopted aside unsettled", async () => {
		await using f = await resultSessionFixture();
		const store = f.persistent();
		await seedJournal(store);
		const session = f.attach(store);
		let adoptedAtStop = false;
		const reachedFollowUp = Promise.withResolvers<void>();
		const rejectFollowUp = Promise.withResolvers<void>();
		const producer = f.producer(RESULT);
		const queue = session.yieldQueue;
		const drain = queue.drainLazy.bind(queue);
		const observeDrain = spyOn(queue, "drainLazy").mockImplementation(() =>
			drain().map(take => () => {
				const message = take();
				if (message?.role === "custom" && message.customType === "async-result") adoptedAtStop = true;
				return message;
			}),
		);
		let first = true;
		let enteredFollowUp = false;
		const removeDequeueHook = session.agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (!adoptedAtStop || enteredFollowUp) return;
			enteredFollowUp = true;
			reachedFollowUp.resolve();
			await rejectFollowUp.promise;
			throw new Error("follow-up admission failed after aside adoption");
		});
		session.agent.setOnBeforeYield(async () => {
			if (!first) return;
			first = false;
			await producer.complete();
			expect(queue.has("async-result")).toBe(true);
			session.agent.followUp(userMsg("the follow-up whose admission fails"));
		});
		const run = session.prompt("Finish the foreground turn");
		const runEnded = run.then(
			() => {},
			() => {},
		);
		try {
			await Promise.race([reachedFollowUp.promise, runEnded]);
			expect(adoptedAtStop).toBe(true);
			expect(enteredFollowUp).toBe(true);
			expect(queue.has("async-result")).toBe(false);
			expect(resultCount(store, RESULT)).toBe(0);
		} finally {
			rejectFollowUp.resolve();
			await runEnded;
			removeDequeueHook();
			observeDrain.mockRestore();
			session.agent.setOnBeforeYield(undefined);
		}
		await session.agent.waitForIdle();
		expect(session.agent.state.isStreaming).toBe(false);
		await f.pump(session);
		expect(await diskResultCount(journalPath(store), f.temp.path(), RESULT)).toBe(1);
	});

	it("refuses late adoption after beginDispose and recovers the result only in the reopened journal", async () => {
		await using f = await resultSessionFixture();
		const store = f.persistent();
		await seedJournal(store);
		const file = journalPath(store);
		const session = f.attach(store);
		const queued = await queueCompletedResult(f, session, RESULT);
		const [take] = session.yieldQueue.drainLazy();
		if (!take) throw new Error("The real delivery queue did not clear the pending offer");
		try {
			session.beginDispose();
			expect(take()).toBeNull();
		} finally {
			queued.release();
			await session.dispose();
		}
		const reopened = await SessionManager.open(file, f.temp.path(), undefined, { suppressBreadcrumb: true });
		await f.pump(f.attach(reopened));
		expect(resultCount(reopened, RESULT)).toBe(1);
	});

	it("retains a queued result when beginDispose clears the session yield queue", async () => {
		await using f = await resultSessionFixture();
		const store = f.persistent();
		await seedJournal(store);
		const file = journalPath(store);
		const session = f.attach(store);
		const queued = await queueCompletedResult(f, session, RESULT);
		try {
			session.beginDispose();
			expect(session.yieldQueue.has("async-result")).toBe(false);
		} finally {
			queued.release();
			await session.dispose();
		}
		const reopened = await SessionManager.open(file, f.temp.path(), undefined, { suppressBreadcrumb: true });
		await f.pump(f.attach(reopened));
		expect(resultCount(reopened, RESULT)).toBe(1);
	});
});

/** The wake turn takes the queued idle deliveries itself; `onInput` sees what it carried. */
function installWakeFailure(
	session: AgentSession,
	error: unknown,
	onDiscard: (error: Error) => void,
	onInput?: (input: AgentMessage[]) => void,
) {
	return spyOn(session.agent, "prompt").mockImplementationOnce(input => {
		if (!Array.isArray(input)) throw new Error("Expected IRC wake records");
		const [record] = input;
		if (!record) throw new Error("Expected the peer message in the wake");
		Object.defineProperty(record, ASIDE_MESSAGE_DISCARD, { value: onDiscard, configurable: true });
		onInput?.([...input]);
		throw error;
	});
}

function peerMessage(to: string) {
	return { id: "peer-wake", from: "Peer", to, body: "PEER_WAKE_PAYLOAD", ts: 1 };
}

describe("IRC wake failure settlement", () => {
	for (const label of ["object with no prototype", "revoked proxy"] as const) {
		it(`diagnoses a ${label} and discards the actual wake receipt`, async () => {
			await using f = await resultSessionFixture();
			const session = f.attach(SessionManager.inMemory(f.temp.path()));
			const queued = await queueCompletedResult(f, session, RESULT);
			const revoked = Proxy.revocable({}, {});
			revoked.revoke();
			const thrown = label === "revoked proxy" ? revoked.proxy : Object.create(null);
			let discardError: unknown;
			let carriedResult: AgentMessage | null = null;
			const warning = spyOn(logger, "warn");
			const prompt = installWakeFailure(
				session,
				thrown,
				error => {
					discardError = error;
				},
				input => {
					carriedResult =
						input.find(message => message.role === "custom" && message.customType === "async-result") ?? null;
				},
			);
			try {
				expect(await session.deliverIrcMessage(peerMessage(f.ownerId))).toBe("woken");
				await session.waitForIdle();
				expect(carriedResult).toMatchObject({
					role: "custom",
					customType: "async-result",
					content: expect.stringContaining(RESULT),
				});
				expect(discardError).toBeInstanceOf(Error);
				expect(warning.mock.calls).toContainEqual([
					expect.stringMatching(/IRC wake turn failed/i),
					expect.objectContaining({ error: expect.stringMatching(/\S/) }),
				]);
				expect(JSON.stringify(session.messages)).not.toContain("PEER_WAKE_PAYLOAD");
				queued.release();
				await f.pump(session);
				expect(resultCount(session.sessionManager, RESULT)).toBe(1);
			} finally {
				queued.release();
				prompt.mockRestore();
				warning.mockRestore();
			}
		});
	}

	it("control: a busy wake defers the peer message to the next turn without discarding it", async () => {
		await using f = await resultSessionFixture();
		const session = f.attach(SessionManager.inMemory(f.temp.path()));
		const discarded: Error[] = [];
		const prompt = installWakeFailure(session, new AgentBusyError(), error => discarded.push(error));
		try {
			await session.deliverIrcMessage(peerMessage(f.ownerId));
			await session.waitForIdle();
			await session.prompt("Read pending peer messages.");
			await session.waitForIdle();
			expect(discarded).toEqual([]);
			expect(
				session.messages.filter((message: AgentMessage) => JSON.stringify(message).includes("PEER_WAKE_PAYLOAD")),
			).toHaveLength(1);
		} finally {
			prompt.mockRestore();
		}
	});
});
