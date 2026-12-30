import { scheduler } from "node:timers/promises";
import { AsyncJobManager } from "../../src/async/job-manager";
import { commitOffer, resultOwner } from "../helpers/async-result-owner";

function deliveryError(kind: string | undefined): unknown {
	if (kind === "message getter") {
		const error = new Error();
		Object.defineProperty(error, "message", {
			get: () => {
				throw new Error("hostile error message");
			},
		});
		return error;
	}
	if (kind === "revoked proxy") {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		return proxy;
	}
	throw new Error("Unknown retry probe input");
}

// The base throws out of the fire-and-forget delivery loop. Count that escape in
// this process so the test runner can still assert the missing retry on the base.
let unhandled = 0;
process.on("unhandledRejection", () => {
	unhandled++;
});
const manager = new AsyncJobManager({});
const ownerId = "RetryOwner";
const owner = resultOwner(ownerId);
const thrown = deliveryError(process.argv[2]);
const detach = manager.registerDeliverySink(owner, () => {
	throw thrown;
});
manager.publishCompleted("task", "retryable result", { text: "result after hostile delivery failure" }, { ownerId });
await scheduler.yield();
const remaining = manager.getDeliveryState({ ownerId }).nextRetryAt;
const hadBackoff = remaining !== undefined && remaining > Date.now();

detach();
const received: string[] = [];
const premature: string[] = [];
manager.registerDeliverySink(owner, (_id, text, _job, receipt) => {
	if (remaining !== undefined && Date.now() < remaining) premature.push(text);
	received.push(text);
	return commitOffer(manager, receipt);
});
await manager.drainDeliveries({ timeoutMs: 2_000 });
await scheduler.yield();
await manager.dispose({ timeoutMs: 0 });
process.stdout.write(JSON.stringify({ unhandled, hadBackoff, premature, received }));
