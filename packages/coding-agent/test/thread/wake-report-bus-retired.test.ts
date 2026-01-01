import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentsServiceWorkers } from "../helpers/agents-service-workers";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-bus-retired" });
const payload = "one copy through the old bus";
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

test.each(["replace-after-receipt", "replace-before-receipt"] as const)(
	"a replaced bus cannot orphan a report (%s)",
	async mode => {
		const workers = new AgentsServiceWorkers();
		const manager = workers.newManager();
		const ownerId = "Owner";
		const registry = AgentRegistry.global();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
			if (!message.body.includes(payload)) return "injected";
			entered.resolve();
			await finish.promise;
			throw new Error("the owner cannot accept the in-flight report");
		});
		const old = IrcBus.global();
		const replacement = new IrcBus(registry);
		const send = old.send.bind(old);
		const done = Promise.withResolvers<IrcDeliveryReceipt>();
		vi.spyOn(old, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes(payload)) done.resolve(receipt);
			return receipt;
		});
		try {
			const call = await workers.start();
			await call("plainRefusingSink", manager, ownerId, live.instanceId);
			const id = manager.publishCompleted(
				"task",
				"child result",
				{ text: payload },
				{
					id: "replaced-bus-job",
					agentId: "Child",
					ownerId,
					ownerInstanceId: "previous-instance",
					ownerConversation: { instanceId: "previous-instance" },
				},
			);
			const registration = manager.getJob(id)?.registration;
			expect(registration).toBeDefined();
			await withTimeout(entered.promise, 5_000, "the old bus never started admission");
			expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
			expect(old.unreadCount(ownerId)).toBe(0);
			if (mode === "replace-before-receipt") IrcBus.installGlobal(replacement);
			finish.resolve();
			const receipt = await withTimeout(done.promise, 5_000, "the old bus never completed admission");
			expect(receipt.outcome).toBe("failed");
			if (mode === "replace-after-receipt") {
				expect(receipt.kept).toBe(true);
				expect(old.unreadCount(ownerId)).toBe(1);
				IrcBus.installGlobal(replacement);
			}
			await call("noop");
			workers.exitLatest("the reporting worker exited after the receipt");
			expect(IrcBus.global()).toBe(replacement);
			expect(replacement.unreadCount(ownerId)).toBe(0);
			const claim = manager.claimResult(
				{ id, registration },
				{
					route: "snapshot",
					instanceId: live.instanceId,
					holdsEntry: undefined,
				},
			);
			expect({
				heldByOldBus: old.unreadCount(ownerId),
				result: claim.won ? claim.payload.text : claim.reason,
			}).toEqual({
				heldByOldBus: 0,
				result: payload,
			});
		} finally {
			finish.resolve();
			await workers.stop();
		}
	},
	40_000,
);
