/**
 * Reader probe (round 17, c2). A subagent worker's report whose owner parks during its admission: the admission
 * throws, the bus forgot the owner meanwhile, so it keeps no copy (failed, not kept). Nothing sends the report again.
 * With the worker gone first, the c2 custody calls this report lost: the owner is told, and its current conversation
 * takes the result (control). With the worker still connected, the same receipt reaches the worker, which gives up.
 * Probe: the owner's current conversation still takes the result, and the owner is told (round 17 change 1).
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { IrcBus, type IrcSend } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentsServiceWorkers } from "../helpers/agents-service-workers";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "zz-r17-failed-alive" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

type Check = "current-conversation" | "told";

for (const fate of ["connected", "disconnected"] as const) {
	for (const check of ["current-conversation", "told"] as const satisfies readonly Check[]) {
		test(`owner forgotten during the report's admission, worker ${fate}: ${check}`, async () => {
			const workers = new AgentsServiceWorkers();
			const manager = workers.newManager();
			const ownerId = "Owner";
			const oldInstance = "previous-instance";
			const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
			AgentRegistry.global().register({
				id: ownerId,
				kind: "main",
				displayName: ownerId,
				status: "idle",
				session: live,
			});
			const began = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			vi.spyOn(live, "deliverIrcMessage").mockImplementation(async () => {
				began.resolve();
				await finish.promise;
				// The owner parks while it admits the report: the bus forgets it, then the admission fails.
				AgentRegistry.global().setStatus(ownerId, "parked");
				throw new Error("owner disposed while parking");
			});
			const bus = IrcBus.global();
			const send = bus.send.bind(bus);
			const first = Promise.withResolvers<IrcDeliveryReceipt>();
			const told = Promise.withResolvers<IrcSend>();
			// Every send to the owner is read by its body: the notice names the job and keeps no result. (A flag set
			// after the report's receipt missed the notice, which the custody queues before that receipt returns.)
			let reportDone = false;
			vi.spyOn(bus, "send").mockImplementation(async (...args) => {
				if (args[0].to === ownerId && args[0].body.includes("keeps its result")) told.resolve(args[0]);
				const notice = args[0].body.includes("keeps its result");
				const receipt = await send(...args);
				if (!reportDone && !notice) {
					reportDone = true;
					first.resolve(receipt);
				}
				return receipt;
			});
			const settled = Promise.withResolvers<boolean>();
			const settle = manager.settleResultClaim.bind(manager);
			vi.spyOn(manager, "settleResultClaim").mockImplementation((ref, delivered) => {
				settle(ref, delivered);
				settled.resolve(delivered);
			});
			try {
				const worker = await workers.start();
				await worker("plainRefusingSink", manager, ownerId, live.instanceId);
				const id = manager.publishCompleted(
					"task",
					"child result",
					{ text: "in-flight worker result" },
					{
						id: "in-flight-job",
						agentId: "Child",
						ownerId,
						ownerInstanceId: oldInstance,
						ownerConversation: { instanceId: oldInstance },
					},
				);
				const registration = manager.getJob(id)?.registration;
				await withTimeout(began.promise, 5_000, "the report never reached the owner's admission");
				expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
				if (fate === "disconnected") {
					workers.exitLatest("reporting worker disconnected during the owner's admission");
					workers.latest?.terminate();
				}
				finish.resolve();
				const receipt = await withTimeout(first.promise, 5_000, "main's bus never finished the admission");
				expect(receipt.outcome).toBe("failed");
				expect(receipt.kept).toBeUndefined();
				expect(await withTimeout(settled.promise, 5_000, "the report's claim never settled")).toBe(false);
				// The owner comes back (revived) under a new conversation and waits for its job.
				AgentRegistry.global().setStatus(ownerId, "idle");
				const claim = manager.claimResult(
					{ id, registration },
					{ route: "snapshot", instanceId: live.instanceId, holdsEntry: undefined },
				);
				const outcome = claim.won ? claim.payload.text : claim.reason;
				console.log(`PROBE fate=${fate} receipt=${JSON.stringify(receipt)} currentConversationClaim=${outcome}`);
				if (check === "current-conversation") expect(outcome).toBe("in-flight worker result");
				if (check === "told") {
					const notice = await withTimeout(told.promise, 1_500, "the owner was not told within 1.5 s");
					expect(notice.body).toContain(`Job ${id}`);
				}
			} finally {
				finish.resolve();
				await workers.stop();
			}
		}, 40_000);
	}
}
