/**
 * A kept owner report through the bus it waits in: the row's result survives each loss and report again, and the
 * receipt of a waiter that gave up says whether a mailbox kept the message, so a retired bus never reports a copy
 * it dropped as one a later read can take.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { AsyncJobManager, reportUndeliveredOwnerResult } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-bus-receipt" });
const ownerId = "Owner";
const payload = "WAKE-R18-REPEATED-RESULT";
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

test("the same job survives loss after two successive full retention refreshes", async () => {
	const retentionMs = 17_032;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	let noticed = Promise.withResolvers<string>();
	vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
		if (message.body.includes(payload)) throw new Error("keep one unread report");
		if (message.body.includes("was lost before it was read")) noticed.resolve(message.body);
		return "injected";
	});
	const observeReport = (bus: IrcBus) => {
		const sent = Promise.withResolvers<IrcDeliveryReceipt>();
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes(payload)) sent.resolve(receipt);
			return receipt;
		});
		return sent.promise;
	};
	let bus = new IrcBus(registry);
	IrcBus.installGlobal(bus);
	let report = observeReport(bus);
	const timers: (() => void)[] = [];
	const actualTimer = globalThis.setTimeout;
	const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		handler: Parameters<typeof setTimeout>[0],
		delay?: number,
		...args: unknown[]
	) => {
		if (delay === retentionMs && typeof handler === "function") {
			timers.push(() => (handler as (...rest: unknown[]) => void)(...args));
		}
		return actualTimer(handler, delay, ...args);
	}) as typeof setTimeout);
	try {
		const id = manager.publishCompleted(
			"task",
			"kept result",
			{ text: payload },
			{
				id: "repeated-report",
				agentId: "Child",
				ownerId,
				ownerInstanceId: "old-owner",
				ownerConversation: { instanceId: "old-owner" },
			},
		);
		const job = manager.getJob(id)!;
		const ref = { id, registration: job.registration };
		for (let cycle = 0; cycle < 3; cycle++) {
			expect((await withTimeout(report, 5_000, "report did not enter the mailbox")).kept).toBe(true);
			expect(bus.unreadCount(ownerId)).toBe(1);
			expect(manager.resultClaimHolder(id, ref.registration)).toBe("reporting");
			// Each loss after the first arms two windows: the one the restored row stands on, and the one the
			// owner's read of its promise replaces it with. The row stands on the newest of them.
			expect(timers).toHaveLength(cycle * 2 + 1);
			if (cycle > 0) {
				// The window the read replaced takes nothing, so the row is still here to be evicted by its own.
				timers[timers.length - 2]!();
				expect(manager.getJob(id)).toBe(job);
			}
			timers[timers.length - 1]!();
			expect(manager.getJob(id)).toBeUndefined();
			const previous = bus;
			bus = new IrcBus(registry);
			IrcBus.installGlobal(bus);
			expect(previous.unreadCount(ownerId)).toBe(0);
			expect(await withTimeout(noticed.promise, 5_000, "loss did not reach the owner")).toContain(
				`Job ${id} keeps its result`,
			);
			expect(manager.getJob(id)).toBe(job);
			expect(manager.resultClaimHolder(id, ref.registration)).toBeUndefined();
			if (cycle < 2) {
				noticed = Promise.withResolvers<string>();
				report = observeReport(bus);
				reportUndeliveredOwnerResult(job, manager);
			}
		}
		const claim = manager.claimResult(ref, { route: "snapshot", instanceId: live.instanceId, holdsEntry: undefined });
		expect(claim.won ? claim.payload.text : claim.reason).toBe(payload);
		expect(
			manager.claimResult(ref, { route: "snapshot", instanceId: live.instanceId, holdsEntry: undefined }).won,
		).toBe(false);
	} finally {
		timerSpy.mockRestore();
		await manager.dispose();
	}
}, 30_000);

test.each([false, true])(
	"an aborted waiter’s receipt describes whether the report was kept (retired: %s)",
	async retired => {
		const registry = AgentRegistry.global();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		const bus = new IrcBus(registry);
		IrcBus.installGlobal(bus);
		const abort = new AbortController();
		const entered = Promise.withResolvers<void>();
		const admission = Promise.withResolvers<"injected">();
		const waiter = bus
			.wait(
				ownerId,
				{
					admit: () => {
						entered.resolve();
						return admission.promise;
					},
				},
				0,
				abort.signal,
			)
			.catch(() => null);
		const delivered = bus.send({ from: "Child", to: ownerId, body: payload });
		try {
			await withTimeout(entered.promise, 5_000, "send did not reach the waiter");
			abort.abort();
			await waiter;
			if (retired) IrcBus.installGlobal(new IrcBus(registry));
			admission.resolve("injected");
			const receipt = await withTimeout(delivered, 5_000, "send did not resolve");
			expect(receipt.outcome).toBe("failed");
			expect(receipt.kept === true).toBe(!retired);
			expect(bus.unreadCount(ownerId)).toBe(retired ? 0 : 1);
			expect(receipt.error?.includes("it was kept for a later read")).toBe(!retired);
		} finally {
			abort.abort();
			admission.resolve("injected");
		}
	},
	15_000,
);
