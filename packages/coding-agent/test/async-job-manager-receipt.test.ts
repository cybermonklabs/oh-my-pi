import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { AsyncJobError, AsyncJobManager, type AsyncJob, type AsyncJobManagerOptions } from "../src/async/job-manager";
import {
	auditResultCustody,
	type ClaimToken,
	formatResultCustodyExit,
	newResultIdentity,
	ResultCustody,
	type ResultCustodyState,
	type ResultId,
	type ResultIdentity,
	type ResultOwnerBinding,
} from "../src/async/result-custody";
import { AgentRegistry } from "../src/registry/agent-registry";
import { commitOffer, currentResult, resultOwner } from "./helpers/async-result-owner";

const ownerId = "ReceiptOwner";
const managers: AsyncJobManager[] = [];
let owner: ResultOwnerBinding;

beforeEach(() => {
	owner = resultOwner(ownerId);
});

function observe(
	manager: AsyncJobManager,
	receive: (id: string, text: string, job: AsyncJob) => void | Promise<void>,
	binding: ResultOwnerBinding = owner,
): () => void {
	return manager.registerDeliverySink(binding, async (id, text, job, receipt) => {
		await receive(id, text, job);
		return commitOffer(manager, receipt);
	});
}

function newManager(options: AsyncJobManagerOptions = {}): AsyncJobManager {
	const manager = new AsyncJobManager(options);
	managers.push(manager);
	return manager;
}

afterEach(async () => {
	try {
		await Promise.all(managers.splice(0).map(manager => manager.dispose({ timeoutMs: 0 })));
	} finally {
		vi.useRealTimers();
	}
});

function retryDeadline(manager: AsyncJobManager, owner = ownerId): number {
	const deadline = manager.getDeliveryState({ ownerId: owner }).nextRetryAt ?? 0;
	expect(deadline).toBeGreaterThan(Date.now());
	return deadline;
}

async function advanceTo(time: number): Promise<void> {
	vi.advanceTimersByTime(time - Date.now());
	await scheduler.yield();
}

describe("async job result custody", () => {
	const retryProbe = new URL("./fixtures/async-job-receipt-hostile-retry.ts", import.meta.url).pathname;

	test.each(["message getter", "revoked proxy"] as const)(
		"keeps ordinary backoff when delivery throws a hostile %s",
		async kind => {
			const child = Bun.spawn([process.execPath, retryProbe, kind], {
				env: { ...process.env, PI_TEST_RUNTIME: "1" },
				stdout: "pipe",
				stderr: "pipe",
			});
			try {
				const [code, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				expect(code, stderr).toBe(0);
				expect(JSON.parse(stdout)).toEqual({
					unhandled: 0,
					hadBackoff: true,
					premature: [],
					received: ["result after hostile delivery failure"],
				});
			} finally {
				if (child.exitCode === null) child.kill();
			}
		},
	);

	test("a synchronous run failure reaches its owner with its job metadata", async () => {
		const received: unknown[] = [];
		const unowned: string[] = [];
		const manager = newManager({
			onJobComplete: (_id, text, _job, receipt) => {
				unowned.push(text);
				return commitOffer(manager, receipt);
			},
		});
		observe(manager, (id, text, job) => {
			received.push({ id, text, owner: job?.ownerId, label: job?.label, status: job?.status });
		});
		const id = manager.register(
			"task",
			"synchronous producer",
			() => {
				throw new Error("failed before returning a promise");
			},
			{ ownerId },
		);
		await manager.waitForAll();
		await manager.drainDeliveries();
		expect({ received, unowned }).toEqual({
			received: [
				{
					id,
					text: expect.stringContaining("failed before returning a promise"),
					owner: ownerId,
					label: "synchronous producer",
					status: "failed",
				},
			],
			unowned: [],
		});
	});

	test.each([
		["null-prototype value", () => Object.create(null) as object],
		[
			"revoked proxy",
			() => {
				const { proxy, revoke } = Proxy.revocable({}, {});
				revoke();
				return proxy;
			},
		],
	] as const)("a %s thrown by a producer reaches the original owner as a failed result", async (_kind, thrown) => {
		const received: unknown[] = [];
		const manager = newManager();
		observe(manager, (id, text, job) => {
			received.push({ id, text, status: job?.status });
		});
		const id = manager.register(
			"task",
			"hostile producer",
			async () => {
				throw thrown();
			},
			{ ownerId },
		);
		const run = await manager.waitForAll().then(
			() => "settled",
			() => "rejected outside the manager",
		);
		await manager.drainDeliveries();
		expect({ run, received }).toEqual({
			run: "settled",
			received: [{ id, text: "[unprintable thrown value]", status: "failed" }],
		});
	});

	test("control: a structured job failure retains its parsed output", async () => {
		const received: unknown[] = [];
		const manager = newManager();
		observe(manager, (_id, text, job) => {
			received.push({ text, status: job?.status, data: job?.structured?.data });
		});
		manager.register(
			"task",
			"invalid structured output",
			async () => {
				throw new AsyncJobError("missing title", {
					source: "caller",
					mode: "strict",
					status: "invalid",
					data: { count: 3 },
				});
			},
			{ ownerId },
		);
		await manager.waitForAll();
		await manager.drainDeliveries();
		expect(received).toEqual([
			{ text: expect.stringContaining("missing title"), status: "failed", data: { count: 3 } },
		]);
	});

	test("a throwing structured getter leaves the original failure deliverable", async () => {
		const manager = newManager();
		const received: unknown[] = [];
		observe(manager, (id, text, job) => {
			received.push({ id, text, owner: job.ownerId, status: job.status, structured: job.structured });
		});
		const failure = new AsyncJobError("invalid output for the original run");
		let reads = 0;
		Object.defineProperty(failure, "structured", {
			get() {
				reads++;
				throw new Error("structured getter refused access");
			},
		});
		const id = manager.register(
			"task",
			"unreadable structured result",
			async () => {
				throw failure;
			},
			{ ownerId },
		);
		await manager.waitForAll();
		await manager.drainDeliveries();
		expect(reads).toBe(1);
		expect(currentResult(manager, id).structured).toBeUndefined();
		expect(received).toEqual([
			{
				id,
				text: expect.stringContaining("invalid output for the original run"),
				owner: ownerId,
				status: "failed",
				structured: undefined,
			},
		]);
	});

	test.each(["decline first", "unwatch first"] as const)("recovers a temporarily watched offer (%s)", async order => {
		const entered = Promise.withResolvers<void>();
		const decline = Promise.withResolvers<void>();
		const received: string[] = [];
		let attempts = 0;
		const manager = newManager();
		manager.registerDeliverySink(owner, async (_id, text, _job, receipt) => {
			if (++attempts === 1) {
				entered.resolve();
				await decline.promise;
				return { kind: "declined", reason: "temporary watch" };
			}
			received.push(text);
			return commitOffer(manager, receipt);
		});
		const id = manager.publishCompleted("task", "watched", { text: "untaken result" }, { ownerId });
		const identity = currentResult(manager, id);
		try {
			await entered.promise;
			manager.watchJobs([identity]);
			if (order === "unwatch first") manager.unwatchJobs([identity]);
			decline.resolve();
			await scheduler.yield();
			if (order === "decline first") {
				expect(received).toEqual([]);
				manager.unwatchJobs([identity]);
			}
			await manager.drainDeliveries({ timeoutMs: 1_000 });
			expect(received).toEqual(["untaken result"]);
		} finally {
			decline.resolve();
		}
	});

	test("the accepted text survives retention eviction until the last watcher leaves", async () => {
		vi.useFakeTimers();
		const received: string[] = [];
		const manager = newManager({ retentionMs: 25 });
		observe(manager, (_id, text) => {
			received.push(text);
		});
		const id = manager.register("task", "expires while watched", async () => "accepted while watched", { ownerId });
		const identity = currentResult(manager, id);
		manager.watchJobs([identity]);
		manager.watchJobs([identity]);
		await manager.waitForAll();
		await advanceTo(Date.now() + 25);
		expect(manager.getJob(id)).toBeUndefined();
		expect(received).toEqual([]);
		manager.unwatchJobs([identity]);
		await scheduler.yield();
		expect(received).toEqual([]);
		manager.unwatchJobs([identity]);
		await scheduler.yield();
		expect(received).toEqual(["accepted while watched"]);
	});

	test.each(["old finishes after replacement", "new finishes after old reattaches"] as const)(
		"uses launch authority when %s",
		async order => {
			const manager = newManager();
			const old: string[] = [];
			const fresh: string[] = [];
			const finish = Promise.withResolvers<string>();
			const freshOwner = resultOwner(ownerId);
			const detachOld = observe(manager, (_id, text) => {
				old.push(text);
			});
			try {
				if (order === "old finishes after replacement")
					manager.register("task", "old job", () => finish.promise, { ownerId });
				const detachFresh = observe(
					manager,
					(_id, text) => {
						fresh.push(text);
					},
					freshOwner,
				);
				detachOld();
				if (order === "new finishes after old reattaches") {
					manager.register("task", "new job", () => finish.promise, { ownerId });
					detachFresh();
					observe(manager, (_id, text) => {
						old.push(text);
					});
				}
				finish.resolve("captured destination only");
				await manager.waitForAll();
				await scheduler.yield();
				const beforeReturn = { old: [...old], fresh: [...fresh] };
				if (order === "old finishes after replacement") {
					detachFresh();
					observe(manager, (_id, text) => {
						old.push(text);
					});
				} else {
					observe(
						manager,
						(_id, text) => {
							fresh.push(text);
						},
						freshOwner,
					);
				}
				await scheduler.yield();
				expect({ beforeReturn, old, fresh }).toEqual({
					beforeReturn: { old: [], fresh: [] },
					old: order === "old finishes after replacement" ? ["captured destination only"] : [],
					fresh: order === "new finishes after old reattaches" ? ["captured destination only"] : [],
				});
			} finally {
				finish.resolve("fixture released");
			}
		},
	);

	test("generation replacement preserves a result accepted reentrantly by a registered listener", async () => {
		const registry = new AgentRegistry();
		const input = { id: ownerId, displayName: ownerId, kind: "sub", session: null } as const;
		const original = registry.register(input);
		const manager = newManager();
		const finishOld = Promise.withResolvers<string>();
		const allowReplacementDelivery = Promise.withResolvers<void>();
		const replacementDeliveries: string[] = [];
		const originalOwner = resultOwner(original.id, owner.owner.rootToken, original.generation);
		observe(manager, () => {}, originalOwner);
		manager.register("task", "old generation", () => finishOld.promise, { ownerId });
		const unsubscribe = registry.onChange(event => {
			if (event.type !== "registered" || event.ref.id !== original.id) return;
			const replacementOwner = resultOwner(event.ref.id, owner.owner.rootToken, event.ref.generation);
			observe(
				manager,
				async (_id, text) => {
					await allowReplacementDelivery.promise;
					replacementDeliveries.push(text);
				},
				replacementOwner,
			);
			manager.publishCompleted("task", "new generation", { text: "published inside registration" }, { ownerId });
		});
		try {
			registry.register(input);
			manager.retireResultOwner(originalOwner.owner);
			finishOld.resolve("result of retired generation");
			await manager.waitForAll();
			allowReplacementDelivery.resolve();
			await scheduler.yield();
			expect(replacementDeliveries).toEqual(["published inside registration"]);
		} finally {
			unsubscribe();
			allowReplacementDelivery.resolve();
			finishOld.resolve("fixture released");
		}
	});

	test("a retry after display-id reuse delivers A's metadata without consuming B", async () => {
		vi.useFakeTimers();
		const finishB = Promise.withResolvers<void>();
		const manager = newManager({ retentionMs: 25 });
		const received: unknown[] = [];
		let first = true;
		observe(manager, async (_id, text, job) => {
			if (text === "value A" && first) {
				first = false;
				throw new Error("delay A until its display id has been reused");
			}
			if (text === "value B") await finishB.promise;
			received.push({ text, label: job?.label, agent: job?.agentId, data: job?.structured?.data });
		});
		const outputA = {
			text: "value A",
			structured: { source: "caller", mode: "permissive", status: "valid", data: { revision: "A" } },
		} as const;
		const outputB = {
			text: "value B",
			structured: { source: "caller", mode: "permissive", status: "valid", data: { revision: "B" } },
		} as const;
		try {
			const id = manager.publishCompleted("task", "report A", outputA, {
				id: "reuse",
				ownerId,
				agentId: "producer-A",
			});
			await scheduler.yield();
			const deadline = retryDeadline(manager);
			await advanceTo(deadline - 1);
			expect(manager.getJob(id)).toBeUndefined();
			expect(manager.publishCompleted("task", "report B", outputB, { id, ownerId, agentId: "producer-B" })).toBe(id);
			const identityB = currentResult(manager, id);
			await advanceTo(deadline);
			expect({ received, bConsumed: manager.isJobResultConsumed(identityB) }).toEqual({
				received: [{ text: "value A", label: "report A", agent: "producer-A", data: { revision: "A" } }],
				bConsumed: false,
			});
			finishB.resolve();
			await scheduler.yield();
			expect(received).toHaveLength(2);
		} finally {
			finishB.resolve();
		}
	});

	test("retry after eviction uses the accepted snapshot and safely omits hostile live references", async () => {
		vi.useFakeTimers();
		let getterReads = 0;
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		const map = new Map([["live", "map"]]);
		const nested = { count: 7 };
		const cycle: { next?: unknown } = {};
		cycle.next = cycle;
		const data = { nested, map, cycle, proxy };
		Object.defineProperties(data, {
			hidden: { value: "must stay private", enumerable: false },
			throwing: {
				get: () => {
					getterReads++;
					throw new Error("do not invoke getter");
				},
				enumerable: true,
			},
		});
		const manager = newManager({ retentionMs: 25 });
		const received: unknown[] = [];
		let attempts = 0;
		observe(manager, (_id, text, job) => {
			if (++attempts === 1) throw new Error("retry after the producer changes its object");
			const seen = job.structured?.data as Partial<typeof data> | undefined;
			let serializable: boolean;
			try {
				JSON.stringify(seen);
				serializable = true;
			} catch {
				serializable = false;
			}
			received.push({
				text,
				count: seen?.nested?.count,
				serializable,
				retainedSource: seen === data,
				retainedUnsupported: seen?.map === map || seen?.cycle === cycle || seen?.proxy === proxy,
				hasPrivateProperty: seen !== undefined && Object.hasOwn(seen, "hidden"),
			});
		});
		const id = manager.publishCompleted(
			"task",
			"structured report",
			{
				text: "structured result",
				structured: { source: "caller", mode: "permissive", status: "valid", data },
			},
			{ ownerId },
		);
		await scheduler.yield();
		const deadline = retryDeadline(manager);
		nested.count = 99;
		await advanceTo(deadline - 1);
		expect(manager.getJob(id)).toBeUndefined();
		await advanceTo(deadline);
		expect({ received, getterReads }).toEqual({
			received: [
				{
					text: "structured result",
					count: 7,
					serializable: true,
					retainedSource: false,
					retainedUnsupported: false,
					hasPrivateProperty: false,
				},
			],
			getterReads: 0,
		});
	});

	test("control: replacing an attachment keeps ordinary retry backoff", async () => {
		vi.useFakeTimers();
		const manager = newManager();
		const received: string[] = [];
		const detach = manager.registerDeliverySink(owner, () => {
			throw new Error("retryable delivery failure");
		});
		manager.publishCompleted("task", "ordinary retry", { text: "retry payload" }, { ownerId });
		await scheduler.yield();
		const deadline = retryDeadline(manager);
		detach();
		observe(manager, (_id, text) => {
			received.push(text);
		});
		await advanceTo(deadline - 1);
		expect(received).toEqual([]);
		await advanceTo(deadline);
		expect(received).toEqual(["retry payload"]);
	});

	test("a declined offer cannot requeue again in the same tick", async () => {
		vi.useFakeTimers();
		const manager = newManager();
		const entered = Promise.withResolvers<void>();
		const decline = Promise.withResolvers<void>();
		let attempts = 0;
		manager.registerDeliverySink(owner, async (_id, _text, _job, receipt) => {
			if (++attempts !== 1) return commitOffer(manager, receipt);
			entered.resolve();
			await decline.promise;
			return { kind: "declined", reason: "next timer turn" };
		});
		manager.publishCompleted("task", "one tick", { text: "next scheduler turn" }, { ownerId });
		try {
			await entered.promise;
			decline.resolve();
			await scheduler.yield();
			expect(attempts).toBe(1);
			await advanceTo(Date.now() + 1);
			expect(attempts).toBe(2);
		} finally {
			decline.resolve();
		}
	});

	test.each(["scheduled", "held"] as const)(
		"a disposed manager preserves its %s result for a new manager",
		async state => {
			vi.useFakeTimers();
			const manager = newManager();
			if (state === "scheduled")
				manager.registerDeliverySink(owner, () => {
					throw new Error("retry after disposal");
				});
			manager.publishCompleted(
				"task",
				"before disposal",
				{ text: "still owed to original owner" },
				{ ownerBinding: owner },
			);
			await scheduler.yield();
			const deadline = state === "scheduled" ? retryDeadline(manager) : Date.now();
			await manager.dispose({ timeoutMs: 0 });

			const received: string[] = [];
			const resumed = newManager();
			observe(resumed, (_id, text) => {
				received.push(text);
			});
			await advanceTo(deadline + 1);
			expect(received).toEqual(["still owed to original owner"]);
		},
	);

	test.each(["disposed", "replaced"] as const)(
		"an outstanding offer cannot be published late by its %s attachment",
		async change => {
			vi.useFakeTimers();
			const manager = newManager({ retentionMs: 25 });
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const old: string[] = [];
			const successor: string[] = [];
			const detach = manager.registerDeliverySink(owner, async (_id, text, _job, receipt) => {
				entered.resolve();
				await release.promise;
				const claim = manager.adoptDelivery(receipt, "late receiver");
				if (claim && manager.confirm(claim)) old.push(text);
				return claim ? { kind: "adopted" } : { kind: "declined", reason: "attachment revoked" };
			});
			const id = manager.publishCompleted("task", "pending offer", { text: "single handover" }, { ownerId });
			try {
				await entered.promise;
				await advanceTo(Date.now() + 25);
				expect(manager.getJob(id)).toBeUndefined();
				detach();
				if (change === "disposed") await manager.dispose({ timeoutMs: 0 });
				const resumed = change === "disposed" ? newManager() : manager;
				observe(resumed, (_id, text) => {
					successor.push(text);
				});
				release.resolve();
				await scheduler.yield();
				await advanceTo(Date.now() + 1);
				expect({ old, successor }).toEqual({ old: [], successor: ["single handover"] });
			} finally {
				release.resolve();
			}
		},
	);

	test("a preparation failure after disposal keeps an expired offered result recoverable", async () => {
		vi.useFakeTimers();
		const manager = newManager({ retentionMs: 25 });
		const entered = Promise.withResolvers<void>();
		const reject = Promise.withResolvers<void>();
		const detach = manager.registerDeliverySink(owner, async () => {
			entered.resolve();
			await reject.promise;
			return { kind: "declined", reason: "preparation stopped" };
		});
		const id = manager.publishCompleted(
			"task",
			"preparing to deliver",
			{ text: "retry the prepared payload" },
			{ ownerId },
		);
		try {
			await entered.promise;
			await advanceTo(Date.now() + 25);
			expect(manager.getJob(id)).toBeUndefined();
			detach();
			await manager.dispose({ timeoutMs: 0 });
			const resumed = newManager();
			const received: string[] = [];
			observe(resumed, (_id, text) => {
				received.push(text);
			});
			reject.reject(new Error("ordinary preparation failure"));
			await scheduler.yield();
			await advanceTo(Date.now() + 1);
			expect(received).toEqual(["retry the prepared payload"]);
		} finally {
			reject.resolve();
		}
	});

	test("disposal does not replay an adopted result until its receiver discards it", async () => {
		vi.useFakeTimers();
		const manager = newManager();
		const queued = Promise.withResolvers<void>();
		const discard = Promise.withResolvers<void>();
		const received: string[] = [];
		let claim: ClaimToken | undefined;
		manager.registerDeliverySink(owner, async (_id, _text, _job, receipt) => {
			claim = manager.adoptDelivery(receipt, "queued delivery");
			queued.resolve();
			await discard.promise;
			return { kind: "adopted" };
		});
		manager.publishCompleted("task", "already queued by the receiver", { text: "replay after discard" }, { ownerId });
		try {
			await queued.promise;
			await manager.dispose({ timeoutMs: 0 });
			const resumed = newManager();
			await scheduler.yield();
			observe(resumed, (_id, text) => {
				received.push(text);
			});
			expect(received).toEqual([]);
			expect(claim && manager.abandon(claim)).toBe(true);
			discard.resolve();
			await advanceTo(Date.now() + 1);
			expect(received).toEqual(["replay after discard"]);
		} finally {
			discard.resolve();
		}
	});

	test("control: replacing a manager does not replay a result already delivered", async () => {
		const manager = newManager();
		const received: string[] = [];
		observe(manager, (_id, text) => {
			received.push(text);
		});
		manager.publishCompleted("task", "finished delivery", { text: "delivered once" }, { ownerId });
		await manager.drainDeliveries();
		await manager.dispose({ timeoutMs: 0 });
		const resumed = newManager();
		observe(resumed, (_id, text) => {
			received.push(text);
		});
		await scheduler.yield();
		expect(received).toEqual(["delivered once"]);
	});

	test("an explicit late publication cannot use a reopened attachment that lacks the launch witness", async () => {
		const manager = newManager();
		const binding: ResultOwnerBinding = {
			owner: {
				...owner.owner,
				conversation: {
					kind: "persistent",
					journalPath: "/fixture.jsonl",
					sessionId: "journal-A",
					resetEntryId: null,
				},
			},
			witness: { kind: "entry", entryId: "launch" },
		};
		const closeOriginal = manager.registerDeliverySink(
			binding,
			() => {
				throw new Error("producer had not finished");
			},
			{ entryIds: ["launch"], header: true },
		);
		const captured = manager.getResultOwnerBinding(ownerId);
		if (!captured) throw new Error("No launch binding");
		closeOriginal();

		const wrong: string[] = [];
		const detachWrong = manager.registerDeliverySink(
			binding,
			(_id, text, _job, receipt) => {
				wrong.push(text);
				return commitOffer(manager, receipt);
			},
			{ entryIds: ["sibling"], header: true },
		);
		const id = manager.publishCompleted(
			"task",
			"late completion",
			{ text: "original launch result" },
			{ ownerBinding: captured },
		);
		const job = currentResult(manager, id);
		await scheduler.yield();
		expect(wrong).toEqual([]);
		expect(manager.getResultCustodyState(job)?.kind).toBe("held");
		detachWrong();

		const received: string[] = [];
		manager.registerDeliverySink(
			binding,
			(_id, text, _job, receipt) => {
				received.push(text);
				return commitOffer(manager, receipt);
			},
			{ entryIds: ["launch"], header: true },
		);
		expect(await manager.drainDeliveries({ timeoutMs: 1_000 })).toBe(true);
		expect(received).toEqual(["original launch result"]);
	});

	test("a batch with one revoked claim keeps the other result available", async () => {
		const manager = newManager();
		const a = owner;
		const b = resultOwner("SecondOwner");
		const waitForever = () => Promise.withResolvers<never>().promise;
		manager.registerDeliverySink(a, waitForever);
		manager.registerDeliverySink(b, waitForever);
		const first = currentResult(
			manager,
			manager.publishCompleted("task", "first", { text: "one" }, { ownerBinding: a }),
		);
		const second = currentResult(
			manager,
			manager.publishCompleted("task", "second", { text: "two" }, { ownerBinding: b }),
		);
		const mismatched = { resultId: first.resultId, jobIncarnation: second.jobIncarnation };
		expect(manager.claim(mismatched, "wrong incarnation", a.owner)).toBeUndefined();
		const claimA = manager.claim(first, "batched foreground", a.owner)?.token;
		const claimB = manager.claim(second, "batched foreground", b.owner)?.token;
		if (!claimA || !claimB) throw new Error("Expected both foreground claims");

		const release = manager.freezeResultOwner(b.owner);
		try {
			expect(manager.confirmClaims([claimA, claimB])).toBe(false);
			expect(manager.confirm(claimA)).toBe(true);
			expect(manager.isJobResultConsumed(second)).toBe(false);
		} finally {
			release();
		}
		expect(manager.claim(second, "replacement receiver", b.owner)).toBeDefined();
	});

	test("eval marker authorization rejects a different run and agent even after row eviction", async () => {
		const manager = newManager();
		manager.registerDeliverySink(owner, () => Promise.withResolvers<never>().promise);
		const id = manager.publishCompleted(
			"task",
			"turn A",
			{ text: "run A" },
			{
				ownerBinding: owner,
				agentId: "child-A",
				durableRunId: "owed-A",
			},
		);
		const job = currentResult(manager, id);
		const claim = manager.claim(job, "eval handover", owner.owner)?.token;
		if (!claim) throw new Error("No eval claim");
		expect(manager.evictCompletedJobs({ identity: job })).toBe(1);
		expect(manager.matchesEvalClaim(claim, "child-A", "owed-B")).toBe(false);
		expect(manager.matchesEvalClaim(claim, "child-B", "owed-A")).toBe(false);
		expect(manager.matchesEvalClaim(claim, "child-A", "owed-A")).toBe(true);
		expect(manager.markResultMarkerWriterFenced(claim)).toBe(false);
		expect(manager.hasPendingDeliveries({ owner: owner.owner })).toBe(true);
		expect(manager.markClaimSubmitted(claim, "marker-A")).toBe(true);
		expect(await manager.drainDeliveries({ filter: { owner: owner.owner }, timeoutMs: 0 })).toBe(true);
		expect(manager.getResultCustodyState(job)?.kind).toBe("adopted");
		await manager.dispose();
		const reopened = newManager();
		expect(reopened.getPendingResultMarkers(owner.owner)).toEqual([
			{ claim, markerEntryId: "marker-A", writerFenced: false },
		]);
		expect(reopened.markResultMarkerWriterFenced({ ...claim, attemptId: "different-attempt" })).toBe(false);
		expect(reopened.markResultMarkerWriterFenced(claim)).toBe(true);
		expect(reopened.getPendingResultMarkers(owner.owner)).toEqual([
			{ claim, markerEntryId: "marker-A", writerFenced: true },
		]);
		expect(reopened.confirm(claim)).toBe(false);
		expect(reopened.abandon(claim)).toBe(false);
		expect(reopened.confirmClaims([claim], "marker-A")).toBe(true);
	});

	test("closing the isolated warm-up holder ends only its own result", async () => {
		const manager = newManager();
		const warm = newManager({ resultScope: "worker-warm-up" });
		const globalId = manager.publishCompleted("task", "session", { text: "global result" }, { ownerBinding: owner });
		const warmId = warm.publishCompleted("task", "warm-up", { text: "warm-up result" }, { ownerBinding: owner });
		const globalJob = currentResult(manager, globalId);
		const warmJob = currentResult(warm, warmId);
		await warm.dispose();
		expect(warm.getResultCustodyState(warmJob)).toEqual({ kind: "ended", reason: "scope-closed" });
		expect(manager.getResultCustodyState(globalJob)?.kind).toBe("held");
		const received: string[] = [];
		observe(manager, (_id, text) => {
			received.push(text);
		});
		expect(await manager.drainDeliveries({ timeoutMs: 1_000 })).toBe(true);
		expect(received).toEqual(["global result"]);
	});

	test("overflow removes the oldest eligible record and keeps the adopted result", async () => {
		const holder = new ResultCustody({ resultBytes: 512, count: 2, bytes: 1024 });
		const adopted = newResultIdentity();
		const oldest = newResultIdentity();
		const latest = newResultIdentity();
		const text = "🧭".repeat(180);
		const payload = { type: "task", status: "completed", startTime: 0, endTime: 1, label: "fixture", text } as const;
		const firstOffer = Promise.withResolvers<ClaimToken>();
		const detach = holder.attach("fixture", owner, (_record, receipt) => {
			const claim = holder.adopt(receipt, "held in the receiver");
			if (!claim) throw new Error("No adopted offer");
			firstOffer.resolve(claim);
			return { kind: "adopted" };
		});
		holder.accept("fixture", adopted, "adopted", ownerId, owner, { ...payload, text: "adopted payload" }, false);
		const claim = await firstOffer.promise;
		detach();
		holder.accept("fixture", oldest, "old", ownerId, owner, payload, false);
		holder.accept("fixture", latest, "new", ownerId, owner, payload, false);
		expect(holder.state(oldest)).toEqual({ kind: "ended", reason: "over-cap" });
		expect(holder.isCurrentClaim(claim)).toBe(true);

		const granted = Promise.withResolvers<ClaimToken>();
		let delivered: Uint8Array | undefined;
		const detachReplacement = holder.attach("fixture", owner, (record, receipt) => {
			const push = holder.adopt(receipt, "held in the receiver");
			if (!push) throw new Error("No adopted offer");
			delivered = record.payload;
			granted.resolve(push);
			return { kind: "adopted" };
		});
		try {
			const push = await granted.promise;
			expect(push.resultId).toBe(latest.resultId);
			expect(delivered?.byteLength).toBeLessThanOrEqual(512);
			const { text: previewText, lostBytes, ...retained } = JSON.parse(new TextDecoder().decode(delivered));
			const [prefix, notice] = previewText.split("\n");
			expect(prefix).toMatch(/^🧭+$/u);
			const omittedBytes =
				Buffer.byteLength(JSON.stringify(payload)) -
				Buffer.byteLength(JSON.stringify({ ...retained, text: prefix }));
			expect(omittedBytes).toBeGreaterThan(200);
			expect(lostBytes).toBe(omittedBytes);
			expect(notice).toMatch(/\btruncated\b/i);
			expect(notice.match(/\d+/g)).toContain(String(omittedBytes));
			expect(holder.confirm(claim)).toBe(true);
			expect(holder.confirm(push)).toBe(true);
			expect(holder.audit()).toEqual([]);
		} finally {
			detachReplacement();
			await holder.close();
		}
	});

	test("census catches a missing scheduled index and a duplicate membership in the same partition", () => {
		const missing = newResultIdentity().resultId;
		const duplicate = newResultIdentity().resultId;
		const accepted = new Set([missing, duplicate]);
		const records = new Map<ResultId, { state: ResultCustodyState }>([
			[missing, { state: { kind: "scheduled" } }],
			[duplicate, { state: { kind: "held" } }],
		]);
		const membership = new Map<ResultCustodyState["kind"], Set<ResultId>>([
			["scheduled", new Set([missing])],
			["held", new Set([duplicate])],
		]);
		expect(auditResultCustody(accepted, records, membership)).toHaveLength(0);
		membership.set("scheduled", new Set([duplicate]));
		const findings = auditResultCustody(accepted, records, membership);
		expect(findings.some(finding => finding.includes(missing))).toBe(true);
		expect(findings.some(finding => finding.includes(duplicate))).toBe(true);
		expect(auditResultCustody(new Set(), new Map(), new Map())).not.toHaveLength(0);
	});

	test("exit accounting separates an accepted held result from a submitted marker", () => {
		const manager = newManager();
		const id = manager.publishCompleted("task", "held at exit", { text: "owed" }, { ownerBinding: owner });
		const job = currentResult(manager, id);
		const state = manager.getResultCustodyState(job);
		if (state?.kind !== "held") throw new Error("Expected a real held record");
		const identity = newResultIdentity();
		const destination = owner.owner.conversation;
		const claim = {
			...identity,
			attachmentId: "exit-attachment",
			attemptId: "exit-attempt",
			receiver: "marker",
			destination,
		};
		expect(
			formatResultCustodyExit([
				{ resultId: job.resultId, state },
				{ resultId: identity.resultId, state: { kind: "adopted", claim, markerEntryId: "pending-marker" } },
			]),
		).toEqual({
			heldAtExit: [job.resultId],
			unresolvedAtExit: [{ resultId: identity.resultId, destination, markerEntryId: "pending-marker" }],
		});
	});

	test.each(["natural", "native"] as const)("reports the held global result once at %s process exit", async exit => {
		const probe = new URL("./fixtures/async-job-receipt-exit.ts", import.meta.url).pathname;
		const child = Bun.spawn([process.execPath, probe, exit], {
			env: { ...process.env, PI_TEST_RUNTIME: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			const [code, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(code, stderr).toBe(0);
			const [started, ...reports] = stdout
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			expect(started.resultId).not.toBe(started.warmResultId);
			expect(reports).toEqual([
				{ message: "Async results held-at-exit", context: { resultIds: [started.resultId] } },
			]);
		} finally {
			if (child.exitCode === null) child.kill();
		}
	});

	test("delivery queries reject a display ID without reading a missing record", () => {
		const manager = newManager();
		const legacy = "stale-display-id" as unknown as ResultIdentity;
		expect(manager.getResultCustodyState(legacy)).toBeUndefined();
		expect(manager.isDeliverySuperseded(legacy)).toBe(false);
		expect(manager.unwatchJobs([legacy])).toBe(0);
	});

	test("a verified reopen sees its pending delivery under its current owner", async () => {
		const original = newManager();
		const conversation = {
			kind: "persistent",
			journalPath: "/fixture/reopened-pending.jsonl",
			sessionId: "original-journal",
			resetEntryId: null,
		} as const;
		const launch: ResultOwnerBinding = {
			owner: { ...owner.owner, conversation },
			witness: { kind: "entry", entryId: "launch" },
		};
		const id = original.publishCompleted(
			"task",
			"before reopen",
			{ text: "owed to the same journal" },
			{ ownerBinding: launch },
		);
		await original.dispose();

		const reopened = newManager();
		const current = { ...launch, owner: { ...launch.owner, rootToken: crypto.randomUUID(), generation: 2 } };
		const offered = Promise.withResolvers<void>();
		const accept = Promise.withResolvers<void>();
		const received: string[] = [];
		let settlements = 0;
		reopened.onDeliverySettled(() => {
			settlements++;
		});
		reopened.registerDeliverySink(
			current,
			async (_id, text, _job, receipt) => {
				offered.resolve();
				await accept.promise;
				const outcome = commitOffer(reopened, receipt);
				if (outcome.kind === "adopted") received.push(text);
				return outcome;
			},
			{ entryIds: ["launch"], header: true },
		);
		try {
			expect(reopened.getDeliveryState({ owner: current.owner }).pendingJobIds).toEqual([id]);
			expect(original.hasPendingDeliveries({ owner: launch.owner })).toBe(false);
			await offered.promise;
			expect(reopened.getDeliveryState({ owner: current.owner }).delivering).toBe(true);
			accept.resolve();
			expect(await reopened.drainDeliveries({ filter: { owner: current.owner }, timeoutMs: 1_000 })).toBe(true);
			expect(received).toEqual(["owed to the same journal"]);
			expect(settlements).toBe(1);
		} finally {
			accept.resolve();
		}
	});
});
