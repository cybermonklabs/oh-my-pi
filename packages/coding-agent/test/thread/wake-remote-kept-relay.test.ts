/**
 * A report a worker sends for a job's result holds the result's claim while main's bus keeps its copy unread. When
 * the bus drops that copy (the owner parked before reading it), the claim settles on main, where the copy was: it
 * is handed back, and the owner's next claim takes the result. It does so with the worker alive and after the worker
 * is gone, whose thread cannot settle anything any more. The worker's bus sends through main's bus as the agents
 * service's does, passing the kept copy's fate along.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";
import { RuntimeWorkers } from "../helpers/runtime-service-workers";

const rows = useRouteRows({ name: "wake-remote-kept-relay" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

test.each(["alive", "disconnected"] as const)(
	"a dropped remote report hands the claim back on main (%s)",
	async fate => {
		const workers = new RuntimeWorkers();
		const manager = workers.newManager();
		const ownerId = "Owner";
		const ownerBeforeMove = "previous-instance";
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		AgentRegistry.global().register({
			id: ownerId,
			kind: "main",
			displayName: ownerId,
			status: "idle",
			session: live,
		});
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
			await call("refusingSink", manager, ownerId, live.instanceId, ((message, signal, onKept) =>
				bus.send(
					message,
					signal,
					onKept &&
						(read => {
							Promise.resolve(onKept(read)).catch(() => undefined);
						}),
				)) satisfies typeof bus.send);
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
			expect(await withTimeout(kept.promise, 5_000, "the worker sent no owner report")).toBe(true);
			expect(bus.unreadCount(ownerId)).toBe(1);
			expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
			await call("noop");
			if (fate === "disconnected") workers.exitLatest("the reporting worker disconnected");
			// The owner parks before its next read: the bus forgets it and drops the unread copy.
			AgentRegistry.global().setStatus(ownerId, "parked");
			expect(bus.unreadCount(ownerId)).toBe(0);
			// A live worker may still settle through its own thread; after it is gone only main can.
			if (fate === "alive")
				expect(await withTimeout(settled.promise, 5_000, "the dropped report never settled")).toBe(false);
			expect(manager.resultClaimHolder(id, registration)).toBeUndefined();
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
