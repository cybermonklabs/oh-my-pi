import { afterEach, expect, test } from "bun:test";
import type { ResultIdentity } from "../../src/async/result-custody";
import type { RpcFrame } from "../../src/thread/rpc";
import { currentResult, resultOwner } from "../helpers/async-result-owner";
import { ResultFrames, RuntimeWorkers } from "../helpers/runtime-service-workers";

const workers = new RuntimeWorkers();

afterEach(() => workers.stop());

test("an in-flight worker offer survives link loss after its job row is evicted", async () => {
	const manager = workers.newManager();
	const owner = resultOwner("Worker");
	const sinkReplied = Promise.withResolvers<void>();
	let dropSinkReply = false;
	const frames = new (class extends ResultFrames {
		override inbound(frame: RpcFrame, deliver: () => void): void {
			if (dropSinkReply && frame.t === "ok" && (frame.v as { kind?: string } | null)?.kind === "declined") {
				dropSinkReply = false;
				sinkReplied.resolve();
				return;
			}
			super.inbound(frame, deliver);
		}
	})();
	const first = await workers.start({ frames });
	await first("sink", manager, owner, "decline");
	const id = "wire-no-acceptance";
	dropSinkReply = true;
	manager.publishCompleted(
		"task",
		"finish on main",
		{ text: "unaccepted worker payload" },
		{ id, ownerBinding: owner },
	);
	const identity = currentResult(manager, id);
	await sinkReplied.promise;
	const offered = await first("deliveries");
	expect(manager.getResultCustodyState(identity)?.kind).toBe("offered");
	expect(manager.evictCompletedJobs({ ownerId: "Worker" })).toBe(1);
	expect(manager.getJob(id)).toBeUndefined();
	workers.exitLatest("worker exited before the sink reply reached main");

	const resumed = await workers.start();
	await resumed("sink", manager, owner);
	expect(await manager.drainDeliveries({ timeoutMs: 1_000 })).toBe(true);
	const fresh = await resumed("publishCompleted", manager, "wire-resume-control", "fresh worker payload");
	expect(await manager.drainDeliveries({ timeoutMs: 1_000 })).toBe(true);
	expect({ offered, recovered: await resumed("deliveries") }).toEqual({
		offered: [{ jobId: id, text: "unaccepted worker payload", status: "completed", isRow: true }],
		recovered: [
			{ jobId: id, text: "unaccepted worker payload", status: "completed", isRow: true },
			{ jobId: fresh, text: "fresh worker payload", status: "completed", isRow: true },
		],
	});
}, 7_500); // Worst of 9 runs 2.40 s (cluster census at 15 parallel chunks): 3 times that, rounded up.

test("a worker settling its claim to A cannot consume B under the reused display id", async () => {
	const manager = workers.newManager();
	const owner = resultOwner("Worker");
	const id = "wire-reuse";
	let replacement: { removed: number; id: string; identity: ResultIdentity } | undefined;
	const frames = new (class extends ResultFrames {
		override inbound(frame: RpcFrame, deliver: () => void): void {
			if (frame.t === "sync" && frame.m === "\u0000obj" && frame.a[1] === "confirmClaims" && !replacement) {
				const removed = manager.evictCompletedJobs({ owner: owner.owner });
				const replacementId = manager.publishCompleted(
					"task",
					"result B",
					{ text: "new payload B" },
					{ id, ownerBinding: owner },
				);
				const identity = currentResult(manager, replacementId);
				manager.watchJobs([identity]);
				replacement = { removed, id: replacementId, identity };
			}
			super.inbound(frame, deliver);
		}
	})();
	const probe = await workers.start({ frames });
	await probe("sink", manager, owner);
	expect(
		manager.publishCompleted("task", "result A", { text: "original payload A" }, { id, ownerBinding: owner }),
	).toBe(id);
	const firstJob = currentResult(manager, id);
	manager.watchJobs([firstJob]);
	const reply = await probe("claimResult", manager, owner, id);
	expect(reply).toEqual({ resultId: firstJob.resultId, text: "original payload A", accepted: true });
	if (!replacement) throw new Error("Worker never tried to settle the exact claim");
	expect(replacement.removed).toBe(1);
	expect(replacement.id).toBe(id);
	expect(manager.isJobResultConsumed(firstJob)).toBe(true);
	expect(manager.isJobResultConsumed(replacement.identity)).toBe(false);
	manager.unwatchJobs([replacement.identity]);
	expect(await manager.drainDeliveries({ timeoutMs: 1_000 })).toBe(true);
	expect(await probe("deliveries")).toEqual([{ jobId: id, text: "new payload B", status: "completed", isRow: true }]);
});
