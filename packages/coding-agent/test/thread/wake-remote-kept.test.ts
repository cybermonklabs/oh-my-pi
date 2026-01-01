/**
 * A subagent worker's owner report on the real worker bus: the worker's `RemoteIrcBus.send` carries main's custody of
 * the report's claim to main's `serveBus`, main's bus keeps the copy unread, and the owner then parks. The kept copy
 * holds the claim while it is kept, with the worker alive and after it disconnected; the drop then hands the claim
 * back on main, and a claim from the owner's earlier conversation takes the one result.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentsServiceWorkers } from "../helpers/agents-service-workers";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-remote-kept" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

test.each(["alive", "disconnected"] as const)(
	"an unread remote report hands the claim back (%s)",
	async fate => {
		const workers = new AgentsServiceWorkers();
		const manager = workers.newManager();
		const ownerId = "Owner";
		const ownerBeforeMove = "previous-instance";
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		const owner = { id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live } as const;
		AgentRegistry.global().register(owner);
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("owner admission failed"));
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const kept = Promise.withResolvers<boolean>();
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			kept.resolve(receipt.kept === true);
			return receipt;
		});
		const settled = Promise.withResolvers<boolean>();
		const settle = manager.settleResultClaim.bind(manager);
		vi.spyOn(manager, "settleResultClaim").mockImplementation((ref, delivered) => {
			settle(ref, delivered);
			settled.resolve(delivered);
		});
		try {
			const call = await workers.start();
			await call("plainRefusingSink", manager, ownerId, live.instanceId);
			const id = manager.publishCompleted(
				"task",
				"child result",
				{ text: "one kept result" },
				{
					id: "report-job",
					agentId: "Child",
					ownerId,
					ownerInstanceId: ownerBeforeMove,
					ownerConversation: { instanceId: ownerBeforeMove },
				},
			);
			const registration = manager.getJob(id)?.registration;
			expect(registration).toBeDefined();
			expect(await withTimeout(kept.promise, 5_000, "the worker did not send an owner report")).toBe(true);
			expect(bus.unreadCount(ownerId)).toBe(1);
			expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
			await call("noop");
			if (fate === "disconnected") workers.exitLatest("reporting worker disconnected");
			// The kept copy is the report's: with its sender gone it still holds the claim.
			expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
			AgentRegistry.global().setStatus(ownerId, "parked");
			expect(bus.unreadCount(ownerId)).toBe(0);
			if (fate === "alive") {
				const message = "the live sender did not settle the dropped report";
				expect(await withTimeout(settled.promise, 5_000, message)).toBe(false);
			}
			const claimed = manager.claimResult(
				{ id, registration },
				{ route: "snapshot", instanceId: ownerBeforeMove, holdsEntry: undefined },
			);
			expect(claimed.won ? claimed.payload.text : claimed.reason).toBe("one kept result");
		} finally {
			await workers.stop();
		}
	},
	40_000,
);
