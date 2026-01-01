/**
 * Each fate of a subagent worker's owner report settles its claim on main, also when the worker is gone: the worker
 * disconnects after it claimed the result and before main's bus received the send (lost: handed back), after main's
 * bus kept the copy and the owner then parks (lost) or reads it (reported), and after main's bus was replaced (the
 * replaced bus drops what it kept: lost). The worker alive and parking owner is the control.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { RpcFrame } from "../../src/thread/rpc";
import { AgentsServiceWorkers } from "../helpers/agents-service-workers";
import { useRouteRows } from "../helpers/model-route-rows";
import { ResultFrames } from "../helpers/runtime-service-workers";

const rows = useRouteRows({ name: "wake-report-fates" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** Holds the worker's call of main's bus `send` until the case lets it through. */
class HeldReportSend extends ResultFrames {
	readonly arrived = Promise.withResolvers<() => void>();

	override inbound(frame: RpcFrame, deliver: () => void): void {
		if (frame.t === "call" && frame.m === "\u0000obj" && frame.a[1] === "send") {
			this.arrived.resolve(deliver);
			return;
		}
		super.inbound(frame, deliver);
	}
}

test.each([
	"park-alive",
	"park-disconnected",
	"read-disconnected",
	"disconnect-before-handoff",
	"replace-then-park",
] as const)(
	"an owner can recover a worker report only when no delivered copy exists (%s)",
	async mode => {
		const workers = new AgentsServiceWorkers();
		const frames = new HeldReportSend();
		const manager = workers.newManager();
		const ownerId = "Owner";
		const oldInstance = "previous-instance";
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		const registry = AgentRegistry.global();
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("owner admission failed"));
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const received = Promise.withResolvers<boolean>();
		const observed = vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			received.resolve(receipt.kept === true);
			return receipt;
		});
		try {
			const worker = await workers.start({ frames });
			await worker("plainRefusingSink", manager, ownerId, live.instanceId);
			const id = manager.publishCompleted(
				"task",
				"child result",
				{ text: "one kept result" },
				{
					id: "report-job",
					agentId: "Child",
					ownerId,
					ownerInstanceId: oldInstance,
					ownerConversation: { instanceId: oldInstance },
				},
			);
			const registration = manager.getJob(id)?.registration;
			expect(registration).toBeDefined();
			const handOff = await withTimeout(frames.arrived.promise, 5_000, "worker never offered its report to the bus");
			expect(observed).toHaveBeenCalledTimes(0);
			expect(bus.unreadCount(ownerId)).toBe(0);
			expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
			if (mode !== "disconnect-before-handoff") {
				handOff();
				expect(await withTimeout(received.promise, 5_000, "the bus never returned its receipt")).toBe(true);
				await worker("noop");
				expect(bus.unreadCount(ownerId)).toBe(1);
			}
			if (mode !== "park-alive") {
				workers.exitLatest("reporting worker disconnected");
				workers.latest?.terminate();
			}
			if (mode === "replace-then-park") IrcBus.installGlobal(new IrcBus(registry));
			if (mode === "read-disconnected") {
				expect(bus.take(ownerId)?.body).toContain("one kept result");
				expect(bus.take(ownerId)).toBeUndefined();
			} else {
				registry.setStatus(ownerId, "parked");
			}
			expect(IrcBus.global().unreadCount(ownerId)).toBe(0);
			if (mode === "disconnect-before-handoff") expect(observed).toHaveBeenCalledTimes(0);
			const claim = manager.claimResult(
				{ id, registration },
				{ route: "snapshot", instanceId: oldInstance, holdsEntry: undefined },
			);
			expect(claim.won ? claim.payload.text : claim.reason).toBe(
				mode === "read-disconnected" ? "reported" : "one kept result",
			);
		} finally {
			bus.forgetAgent(ownerId);
			await workers.stop();
		}
	},
	40_000,
);
