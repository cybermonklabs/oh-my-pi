import {
	type AsyncJob,
	type AsyncJobDeliverySink,
	AsyncJobManager,
	type AsyncJobManagerApi,
	type AsyncJobManagerOptions,
} from "../../src/async/job-manager";
import type { AttemptReceipt, ResultDeliveryOutcome, ResultOwnerBinding } from "../../src/async/result-custody";

export function resultOwner(
	agentId: string,
	memoryId: string = crypto.randomUUID(),
	generation = 1,
): ResultOwnerBinding {
	return {
		owner: {
			rootToken: memoryId,
			agentId,
			generation,
			conversation: { kind: "memory", memoryId, resetEntryId: null },
		},
		witness: { kind: "live" },
	};
}

export function commitOffer(manager: AsyncJobManagerApi, receipt: AttemptReceipt): ResultDeliveryOutcome {
	const claim = manager.adoptDelivery(receipt, "fixture receiver");
	return claim && manager.confirm(claim) ? { kind: "adopted" } : { kind: "declined", reason: "offer already revoked" };
}

export function currentResult(manager: AsyncJobManagerApi, id: string): AsyncJob {
	const job = manager.getJob(id);
	if (!job) throw new Error(`No job row for ${id}`);
	return job;
}

/** Attach a receiver that holds the offer until a fixture explicitly settles it. */
export function attachTestResultOwner(
	manager: AsyncJobManagerApi,
	agentId: string,
	sink: AsyncJobDeliverySink = () => new Promise<never>(() => {}),
): ResultOwnerBinding {
	const binding = manager.getResultOwnerBinding(agentId) ?? resultOwner(agentId);
	manager.registerDeliverySink(binding, sink);
	return binding;
}

export function testJobManager(agentId = "Main", sink?: AsyncJobDeliverySink): AsyncJobManager {
	const manager = new AsyncJobManager({});
	attachTestResultOwner(manager, agentId, sink);
	return manager;
}

export function testUnownedJobManager(options: Omit<AsyncJobManagerOptions, "onJobComplete"> = {}): AsyncJobManager {
	const manager: AsyncJobManager = new AsyncJobManager({
		...options,
		onJobComplete: (_id, _text, _job, receipt) => commitOffer(manager, receipt),
	});
	return manager;
}
