/**
 * A subagent worker's owner report whose worker disconnects while main's bus is still in the owner's admission: main
 * settles the claim from the admission's outcome, since no worker hears the receipt. Accepted: reported. Refused:
 * lost, so the result goes back to the row. The worker that stays connected is the control.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentsServiceWorkers } from "../helpers/agents-service-workers";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-inflight" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

test.each(["accepted-connected", "accepted-disconnected", "refused-disconnected"] as const)(
	"a report's main-thread admission decides its claim after its worker disconnects (%s)",
	async fate => {
		const workers = new AgentsServiceWorkers();
		const manager = workers.newManager();
		const ownerId = "Owner";
		const oldInstance = "previous-instance";
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		const owner = { id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live } as const;
		AgentRegistry.global().register(owner);
		const admit = live.deliverIrcMessage.bind(live);
		const began = Promise.withResolvers<string>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
			began.resolve(message.body);
			await finish.promise;
			return fate === "refused-disconnected" ? "refused" : await admit(message);
		});
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const settled = Promise.withResolvers<IrcDeliveryReceipt>();
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			settled.resolve(receipt);
			return receipt;
		});
		const claimSettled = Promise.withResolvers<boolean>();
		const settle = manager.settleResultClaim.bind(manager);
		vi.spyOn(manager, "settleResultClaim").mockImplementation((ref, delivered) => {
			settle(ref, delivered);
			claimSettled.resolve(delivered);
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
			expect(registration).toBeDefined();
			expect(await withTimeout(began.promise, 5_000, "the report never reached the owner's admission")).toContain(
				"in-flight worker result",
			);
			expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
			if (fate !== "accepted-connected") {
				workers.exitLatest("reporting worker disconnected during the owner's admission");
				workers.latest?.terminate();
			}
			finish.resolve();
			const receipt = await withTimeout(settled.promise, 5_000, "main's bus never finished the admission");
			if (fate === "refused-disconnected") expect(receipt.outcome).toBe("failed");
			else expect(receipt.outcome).not.toBe("failed");
			expect(receipt.kept).toBeUndefined();
			expect(bus.unreadCount(ownerId)).toBe(0);
			if (fate === "accepted-connected") {
				const message = "the live worker never settled its report";
				expect(await withTimeout(claimSettled.promise, 5_000, message)).toBe(true);
			}
			const claim = manager.claimResult(
				{ id, registration },
				{ route: "snapshot", instanceId: oldInstance, holdsEntry: undefined },
			);
			expect(claim.won ? claim.payload.text : claim.reason).toBe(
				fate === "refused-disconnected" ? "in-flight worker result" : "reported",
			);
		} finally {
			finish.resolve();
			await workers.stop();
		}
	},
	40_000,
);
