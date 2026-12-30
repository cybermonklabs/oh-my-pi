import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentsServiceWorkers } from "../helpers/agents-service-workers";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-retention" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

test.each(["drop-before-expiry", "drop-after-expiry"] as const)(
	"a dropped report stays recoverable (%s)",
	async mode => {
		const workers = new AgentsServiceWorkers();
		const retentionMs = 17_017;
		const manager = new AsyncJobManager({ retentionMs });
		const ownerId = "Owner";
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		AgentRegistry.global().register({
			id: ownerId,
			kind: "main",
			displayName: ownerId,
			status: "idle",
			session: live,
		});
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("keep the report unread"));
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const kept = Promise.withResolvers<boolean>();
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes("payload kept in IRC")) kept.resolve(receipt.kept === true);
			return receipt;
		});
		try {
			const call = await workers.start();
			await call("plainRefusingSink", manager, ownerId, live.instanceId);
			const settled = Promise.withResolvers<void>();
			const off = manager.onDeliverySettled(() => settled.resolve());
			const realTimer = globalThis.setTimeout;
			let expire: (() => void) | undefined;
			const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
				handler: Parameters<typeof setTimeout>[0],
				delay?: number,
				...args: unknown[]
			) => {
				if (delay === retentionMs && typeof handler === "function") {
					expire = () => (handler as (...rest: unknown[]) => void)(...args);
				}
				return realTimer(handler, delay, ...args);
			}) as unknown as typeof globalThis.setTimeout);
			const id = manager.publishCompleted(
				"task",
				"child result",
				{ text: "payload kept in IRC" },
				{
					id: "retained-report",
					agentId: "Child",
					ownerId,
					ownerInstanceId: "previous-instance",
					ownerConversation: { instanceId: "previous-instance" },
				},
			);
			timer.mockRestore();
			const registration = manager.getJob(id)?.registration;
			expect(registration).toBeDefined();
			expect(await withTimeout(kept.promise, 5_000, "the report was not kept")).toBe(true);
			await withTimeout(settled.promise, 5_000, "the notice did not settle");
			off();
			expect(manager.isDeliveryPending(id)).toBe(false);
			expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
			if (mode === "drop-after-expiry") {
				if (!expire) throw new Error("the retention timer was never armed");
				expire();
				expect(manager.getJob(id)).toBeUndefined();
			}
			expect(bus.unreadCount(ownerId)).toBe(1);
			AgentRegistry.global().setStatus(ownerId, "parked");
			expect(bus.unreadCount(ownerId)).toBe(0);
			const claim = manager.claimResult(
				{ id, registration },
				{
					route: "snapshot",
					instanceId: live.instanceId,
					holdsEntry: undefined,
				},
			);
			expect(claim.won ? claim.payload.text : claim.reason).toBe("payload kept in IRC");
		} finally {
			await workers.stop();
			await manager.dispose();
		}
	},
	40_000,
);
