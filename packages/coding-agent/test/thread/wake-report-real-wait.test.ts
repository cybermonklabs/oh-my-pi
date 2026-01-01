/**
 * A subagent worker's report for the owner's earlier conversation, kept unread by main's bus and then dropped when
 * the owner parks, with the worker alive and after it disconnected. The report is lost: within a second the owner is
 * told by a message, and a claim from the owner's current conversation, made the way `wait` claims, takes the one
 * result (no `moved`). The controls: a claim from the earlier conversation takes it, and the counter saw the report.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { IrcBus, type IrcSend } from "../../src/irc/bus";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { WaitTool } from "../../src/tools/wait";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentsServiceWorkers } from "../helpers/agents-service-workers";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-lost-told" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

type Check = "tool-current" | "tool-control-rebound";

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
		if (registration === undefined) throw new Error("fixture did not publish a registered job");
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
		const ref = { id, registration };
		const viewer = { instanceId: live.instanceId, holdsEntry: undefined };
		const inspect = manager.inspectResult(ref, viewer);
		expect(inspect.visible ? inspect.payload.text : inspect.reason).toBe("one kept result");
		if (check === "tool-control-rebound") {
			expect(manager.rebindOwnerConversation(ref, { ownerInstanceId: live.instanceId })).toBe(true);
			expect(manager.getJob(id)?.ownerInstanceId).toBe(live.instanceId);
		}
		const tool = new WaitTool({
			cwd: rows.dir,
			hasUI: false,
			taskDepth: 0,
			settings: Settings.isolated({ "launch.enabled": false }),
			getAgentId: () => ownerId,
			getAgentSession: () => live,
			getSessionFile: () => null,
			asyncJobManager: manager,
			agentRegistry: AgentRegistry.global(),
		} as unknown as ToolSession);
		const waitedText = async () => {
			const result = await tool.execute("lost-report-wait", {});
			return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		};
		let text = await waitedText();
		if (text.includes("was lost before it was read")) text = await waitedText();
		expect(text).toContain("one kept result");
		expect(await waitedText()).not.toContain("one kept result");
	} finally {
		await workers.stop();
	}
}

for (const fate of ["alive", "disconnected"] as const) {
	for (const check of ["tool-control-rebound", "tool-current"] as const) {
		test(`a dropped remote report, ${fate}: ${check}`, () => scenario(fate, check), 40_000);
	}
}
