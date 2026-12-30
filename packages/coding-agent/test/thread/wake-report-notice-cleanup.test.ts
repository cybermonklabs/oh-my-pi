/**
 * A subagent worker's report for the owner's earlier conversation, kept unread by main's bus and then dropped when
 * the owner parks, with the worker alive and after it disconnected. The report is lost: within a second the owner is
 * told by a message, and a claim from the owner's current conversation, made the way `wait` claims, takes the one
 * result (no `moved`). The controls: a claim from the earlier conversation takes it, and the counter saw the report.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../../src/irc/bus";
import type { AsyncJobManager } from "../../src/async/job-manager";
import { PeerCleanups } from "../../src/thread/services/support";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentsServiceWorkers } from "../helpers/agents-service-workers";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-lost-told" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

const ownerId = "Owner";
const marker = "known worker report payload";
const publish = (manager: AsyncJobManager, id: string) =>
	manager.publishCompleted(
		"task",
		"worker result",
		{ text: marker },
		{
			id,
			agentId: "Child",
			ownerId,
			ownerInstanceId: "previous-instance",
			ownerConversation: { instanceId: "previous-instance" },
		},
	);

test.each(["accepts-notice", "refuses-first-notice"] as const)(
	"the owner receives the lost-report notice (%s)",
	async mode => {
		const workers = new AgentsServiceWorkers();
		const manager = workers.newManager();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		const registry = AgentRegistry.global();
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		const accepted = Promise.withResolvers<string>();
		let noticeAttempts = 0;
		vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
			if (message.body.includes(marker)) throw new Error("the original report stays in the mailbox");
			noticeAttempts++;
			if (mode === "refuses-first-notice" && noticeAttempts === 1) return "refused";
			accepted.resolve(message.body);
			return "injected";
		});
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const held = Promise.withResolvers<boolean>();
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes(marker)) held.resolve(receipt.kept === true);
			return receipt;
		});
		try {
			const call = await workers.start();
			await call("plainRefusingSink", manager, ownerId, live.instanceId);
			const id = publish(manager, "notice-retry-job");
			expect(await withTimeout(held.promise, 5_000, "original report did not enter the mailbox")).toBe(true);
			expect(bus.unreadCount(ownerId)).toBe(1);
			IrcBus.installGlobal(new IrcBus(registry));
			expect(bus.unreadCount(ownerId)).toBe(0);
			const body = await withTimeout(accepted.promise, 1_000, "no notice admitted").catch(() => {
				throw new Error(`no notice admitted after ${noticeAttempts} attempts`);
			});
			expect(body).toContain(`Job ${id} keeps its result`);
			expect(body).not.toContain(marker);
		} finally {
			await workers.stop();
		}
	},
	40_000,
);

test("settling each report frees its worker-exit cleanup while the worker stays alive", async () => {
	const workers = new AgentsServiceWorkers();
	const manager = workers.newManager();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	AgentRegistry.global().register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	vi.spyOn(live, "deliverIrcMessage").mockResolvedValue("injected");
	const track = PeerCleanups.prototype.track;
	const active = new Set<() => void>();
	vi.spyOn(PeerCleanups.prototype, "track").mockImplementation(function (this: PeerCleanups, id, off) {
		active.add(off);
		return track.call(this, id, () => {
			active.delete(off);
			off();
		});
	});
	try {
		const call = await workers.start();
		await call("plainRefusingSink", manager, ownerId, live.instanceId);
		const baseline = active.size;
		expect(baseline).toBeGreaterThan(0);
		const reported = Promise.withResolvers<void>();
		let count = 0;
		const settle = manager.settleResultClaim.bind(manager);
		vi.spyOn(manager, "settleResultClaim").mockImplementation((ref, delivered) => {
			settle(ref, delivered);
			if (delivered && ++count === 3) reported.resolve();
		});
		const jobs = [publish(manager, "cleanup-a"), publish(manager, "cleanup-b"), publish(manager, "cleanup-c")];
		await withTimeout(reported.promise, 5_000, "three reports did not settle");
		await call("noop");
		const retained = active.size - baseline;
		for (const id of jobs) expect(manager.resultClaimHolder(id)).toBe("reported");
		workers.exitLatest("cleanup control");
		expect(active.size).toBe(0);
		expect(retained).toBe(0);
	} finally {
		await workers.stop();
	}
}, 40_000);
