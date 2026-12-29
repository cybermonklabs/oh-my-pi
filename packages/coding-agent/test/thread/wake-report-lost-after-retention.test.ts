/**
 * Reader probe (round 17, c2). A report kept unread in the owner's mailbox outlives its job row's retention, and is
 * then dropped (the owner parks). Probe: the drop still logs the lost-report warning and the owner is told within
 * 1 s (round 17 change 1: "Restore a log warning for a dropped unread report"; "a lost report reaches the owner as
 * a message within a bound"). Control: the same drop before retention ends logs and tells (the builder's rows).
 * The report here is sent by main (no delivery sink: dead-letter), which takes the same `ReportCustody` path.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus, type IrcSend } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "zz-r17-lost-after-retention" });
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

type Check = "warned" | "told" | "row-state";

async function scenario(retentionMs: number | undefined, waitBeforeDropMs: number, check: Check): Promise<void> {
	const manager = new AsyncJobManager(retentionMs === undefined ? {} : { retentionMs });
	const ownerId = "Owner";
	const ownerBeforeMove = "previous-instance";
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	AgentRegistry.global().register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("owner admission failed"));
	const warn = vi.spyOn(logger, "warn");
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	const kept = Promise.withResolvers<boolean>();
	const told = Promise.withResolvers<IrcSend>();
	let dropped = false;
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		if (dropped && args[0].to === ownerId) told.resolve(args[0]);
		const receipt = await send(...args);
		if (!dropped) kept.resolve(receipt.kept === true);
		return receipt;
	});
	try {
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
		expect(await withTimeout(kept.promise, 5_000, "no owner report was kept")).toBe(true);
		expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
		await Bun.sleep(waitBeforeDropMs);
		const rowBeforeDrop = manager.getJob(id) !== undefined;
		dropped = true;
		AgentRegistry.global().setStatus(ownerId, "parked");
		expect(bus.unreadCount(ownerId)).toBe(0);
		await Bun.sleep(100);
		const lostWarnings = warn.mock.calls.filter(([message]) =>
			String(message).startsWith("Unconfirmed owner report"),
		);
		const claim = manager.claimResult(
			{ id, registration },
			{ route: "snapshot", instanceId: live.instanceId, holdsEntry: undefined },
		);
		const outcome = claim.won ? claim.payload.text : claim.reason;
		console.log(
			`PROBE retention=${retentionMs ?? "default"} rowBeforeDrop=${rowBeforeDrop} warnings=${JSON.stringify(
				lostWarnings.map(([m]) => m),
			)} currentConversationClaim=${outcome}`,
		);
		if (check === "row-state") expect(rowBeforeDrop).toBe(retentionMs === undefined);
		if (check === "warned") expect(lostWarnings.length).toBeGreaterThan(0);
		if (check === "told") {
			const notice = await withTimeout(told.promise, 1_000, "the owner was not told within 1 s of the drop");
			expect(notice.body).toContain(`Job ${id}`);
		}
	} finally {
		await manager.dispose?.();
	}
}

for (const check of ["row-state", "warned", "told"] as const) {
	test(
		`control: a kept report dropped before retention ends (${check})`,
		() => scenario(undefined, 200, check),
		30_000,
	);
	test(
		`probe: a kept report dropped after its row's retention ended (${check})`,
		() => scenario(1_000, 1_800, check),
		30_000,
	);
}
