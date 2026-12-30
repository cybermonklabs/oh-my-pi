import { afterEach, expect, test } from "bun:test";
import type { ResultOwnerBinding } from "../../src/async/result-custody";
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

test("a job published in a worker carries the launch binding its worker session reads", async () => {
	const manager = workers.newManager();
	const owner = resultOwner("Worker");
	const launch: ResultOwnerBinding = {
		...owner,
		witness: { kind: "entry", entryId: "worker-launch-entry" },
		attachmentId: "worker-launch-attachment",
	};
	const worker = await workers.start();
	// Control: a sink without a launch reader leaves the attachment's own binding on the job.
	await worker("sink", manager, owner, "hold");
	const plain = await worker("publishCompleted", manager, "wire-launch-control", "attach-time binding");
	expect(manager.getJob(String(plain))?.ownerBinding?.witness).toEqual(owner.witness);
	await worker("sink", manager, owner, "hold", launch);
	const launched = await worker("publishCompleted", manager, "wire-launch-binding", "launch-time binding");
	expect(manager.getJob(String(launched))?.ownerBinding).toEqual(launch);
});

test("a job registered in a worker carries the launch binding its worker session reads", async () => {
	const manager = workers.newManager();
	const owner = resultOwner("Worker");
	const launch: ResultOwnerBinding = {
		...owner,
		witness: { kind: "entry", entryId: "worker-register-entry" },
		attachmentId: "worker-register-attachment",
	};
	const worker = await workers.start();
	// Control: a sink without a launch reader leaves the attachment's own binding on the job.
	await worker("sink", manager, owner, "hold");
	const plain = String(await worker("register", manager, "Worker"));
	expect(manager.getJob(plain)?.ownerBinding?.witness).toEqual(owner.witness);
	await worker("sink", manager, owner, "hold", launch);
	const launched = String(await worker("register", manager, "Worker"));
	expect(manager.getJob(launched)?.ownerBinding).toEqual(launch);
	await worker("finish", plain, "plain done");
	await worker("finish", launched, "launched done");
});
