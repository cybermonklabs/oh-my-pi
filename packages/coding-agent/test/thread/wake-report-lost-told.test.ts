/**
 * A subagent worker's report for the owner's earlier conversation, kept unread by main's bus and then dropped when
 * the owner parks, with the worker alive and after it disconnected. The report is lost: within a second the owner is
 * told by a message, and a claim from the owner's current conversation, made the way `wait` claims, takes the one
 * result (no `moved`). The controls: a claim from the earlier conversation takes it, and the counter saw the report.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { IrcBus, type IrcSend } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentsServiceWorkers } from "../helpers/agents-service-workers";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-lost-told" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

type Check = "control-old-conversation" | "control-counter" | "owner-next-wait" | "owner-told";

async function scenario(fate: "alive" | "disconnected", check: Check): Promise<void> {
	const workers = new AgentsServiceWorkers();
	const manager = workers.newManager();
	const ownerId = "Owner";
	const ownerBeforeMove = "previous-instance";
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	AgentRegistry.global().register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("owner admission failed"));
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	const sends: IrcSend[] = [];
	const kept = Promise.withResolvers<boolean>();
	/** The first send to the owner after the drop, once {@link dropped} is set. */
	const told = Promise.withResolvers<IrcSend>();
	let dropped = false;
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		sends.push(args[0]);
		if (dropped && args[0].to === ownerId) told.resolve(args[0]);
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
		expect(await withTimeout(kept.promise, 5_000, "the worker sent no owner report")).toBe(true);
		expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
		await call("noop");
		if (fate === "disconnected") workers.exitLatest("the reporting worker disconnected");
		const sentBeforeDrop = sends.length;
		dropped = true;
		AgentRegistry.global().setStatus(ownerId, "parked");
		expect(bus.unreadCount(ownerId)).toBe(0);
		if (fate === "alive") {
			expect(await withTimeout(settled.promise, 5_000, "the dropped report never settled")).toBe(false);
		}
		expect(manager.resultClaimHolder(id, registration)).toBeUndefined();
		const viewer = check === "control-old-conversation" ? ownerBeforeMove : live.instanceId;
		const claimed = manager.claimResult(
			{ id, registration },
			{ route: "snapshot", instanceId: viewer, holdsEntry: undefined },
		);
		const result = claimed.won ? claimed.payload.text : claimed.reason;
		if (check === "control-old-conversation") expect(result).toBe("one kept result");
		if (check === "control-counter") {
			expect(sends.slice(0, sentBeforeDrop).some(message => message.to === ownerId)).toBe(true);
		}
		if (check === "owner-next-wait") expect(result).toBe("one kept result");
		if (check === "owner-told") {
			const notice = await withTimeout(told.promise, 1_000, "the owner was not told within 1 s of the drop");
			expect(notice.body).toContain(`Job ${id} keeps its result`);
			expect(notice.body).not.toContain("one kept result");
		}
	} finally {
		await workers.stop();
	}
}

for (const fate of ["alive", "disconnected"] as const) {
	for (const check of ["control-old-conversation", "control-counter", "owner-next-wait", "owner-told"] as const) {
		test(`a dropped remote report, ${fate}: ${check}`, () => scenario(fate, check), 40_000);
	}
}
