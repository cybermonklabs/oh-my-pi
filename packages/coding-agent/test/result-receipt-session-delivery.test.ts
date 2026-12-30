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
			const registration = spyOn(f.jobs, "registerDeliverySink").mockImplementation((binding, sink, proof) =>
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
					proof,
				),
			);
			const allocate = store.allocateArtifactPath.bind(store);
			const format = spyOn(store, "allocateArtifactPath").mockImplementation(async kind => {
				const artifact = await allocate(kind);
				if (when === "during formatting" && kind === "async") {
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
			const job = f.jobs.getJob(published);
			if (!job) throw new Error("The completion row was not published");
			// The two plain-base controls watch by display ID. The same test watches the exact accepted result on the new code.
			const watched = job.resultId === undefined ? ([job.id] as unknown as [typeof job]) : [job];
			try {
				await entered.promise;
				if (effect === "dispose") session.beginDispose();
				if (effect === "watch") {
					expect(f.jobs.watchJobs(watched)).toBe(1);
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
					f.jobs.unwatchJobs(watched);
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

function installWakeFailure(
	session: AgentSession,
	error: unknown,
	onDiscard: (error: Error) => void,
	takeResult?: () => AgentMessage | null,
) {
	return spyOn(session.agent, "prompt").mockImplementationOnce(input => {
		if (!Array.isArray(input)) throw new Error("Expected IRC wake records");
		const [record] = input;
		if (!record) throw new Error("Expected the peer message in the wake");
		Object.defineProperty(record, ASIDE_MESSAGE_DISCARD, { value: onDiscard, configurable: true });
		if (takeResult) {
			const carried = takeResult();
			if (!carried) throw new Error("The wake must carry the real unsubmitted result");
			input.push(carried);
		}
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
				() => {
					carriedResult = session.yieldQueue.drainLazy()[0]?.() ?? null;
					return carriedResult;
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
