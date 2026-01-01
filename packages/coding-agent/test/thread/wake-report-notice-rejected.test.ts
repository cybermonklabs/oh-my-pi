/**
 * A lost report's notice holds the result for the owner that can read it. A notice no mailbox kept and no session
 * took reaches nobody, and so does a kept copy a mailbox drops unread: both promise nothing, so the row keeps the
 * retention it had and its result goes when that window ends. The owner whose mailbox still holds the notice takes
 * its result after the same window.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-notice-rejected" });
const payload = "WAKE-R20-REJECTED-NOTICE-RESULT";
const ownerId = "ReportOwner";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

test.each([{ present: true }, { present: false }])(
	"a loss notice holds the result only while a mailbox holds it (owner present: $present)",
	async ({ present }) => {
		const retentionMs = 21_017;
		const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		const refused = Promise.withResolvers<string>();
		const kept = Promise.withResolvers<void>();
		if (present) {
			const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
			// The owner admits nothing, so its mailbox keeps the notice for a later read.
			vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
			registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		}
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes("keeps its result")) {
				if (receipt.kept) kept.resolve();
				else refused.resolve(receipt.error ?? "no error");
			}
			return receipt;
		});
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
			const id = manager.publishCompleted("task", "lost report", { text: payload }, {
				id: "rejected-notice",
				agentId: "Child",
				ownerId,
				ownerConversation: { instanceId: "owner-conversation" },
			});
			const job = manager.getJob(id)!;
			const ref = { id, registration: job.registration };
			const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			if (!report.won) throw new Error(`the report took no claim: ${report.reason}`);
			report.settle(false);
			if (present) {
				await withTimeout(kept.promise, 5_000, "the owner's mailbox never kept the notice");
				expect(bus.unreadCount(ownerId)).toBe(1);
			} else {
				// Nobody holds the owner's name, so the bus refuses the notice and no mailbox keeps a copy.
				expect(await withTimeout(refused.promise, 5_000, "the notice was never refused")).toContain(
					`Unknown agent "${ownerId}"`,
				);
				expect(bus.unreadCount(ownerId)).toBe(0);
			}
			expect(manager.getJob(id)).toBe(job);
			// The send's own fate reaches the manager one turn after the bus answered it.
			await new Promise(resolve => actualTimer(resolve, 0));
			expect(manager.getJob(id)).toBe(job);
			expect(timers).toHaveLength(1);
			timers[0]!();
			const viewer = { instanceId: "owner-conversation", holdsEntry: undefined };
			const result = manager.inspectResult(ref, viewer);
			expect({
				row: manager.getJob(id) !== undefined,
				result: result.visible ? result.payload.text : result.reason,
			}).toEqual(present ? { row: true, result: payload } : { row: false, result: "gone" });
		} finally {
			timerSpy.mockRestore();
			await manager.dispose();
		}
	},
	30_000,
);

test("a kept loss notice the mailbox drops unread holds the result no longer", async () => {
	const retentionMs = 21_019;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	// The owner admits nothing, so its mailbox keeps the notice; the bus it waits in is then replaced.
	vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
	registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	const first = IrcBus.global();
	const kept = Promise.withResolvers<void>();
	const send = first.send.bind(first);
	vi.spyOn(first, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		if (args[0].body.includes("keeps its result") && receipt.kept) kept.resolve();
		return receipt;
	});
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
		const id = manager.publishCompleted("task", "lost report", { text: payload }, {
			id: "dropped-notice",
			agentId: "Child",
			ownerId,
			ownerConversation: { instanceId: "owner-conversation" },
		});
		const job = manager.getJob(id)!;
		const ref = { id, registration: job.registration };
		const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
		if (!report.won) throw new Error(`the report took no claim: ${report.reason}`);
		report.settle(false);
		await withTimeout(kept.promise, 5_000, "the owner's mailbox never kept the notice");
		expect(first.unreadCount(ownerId)).toBe(1);
		// The notice goes unread with the bus that held it, so nothing promises the result any more.
		IrcBus.installGlobal(new IrcBus(registry));
		expect(first.unreadCount(ownerId)).toBe(0);
		await new Promise(resolve => actualTimer(resolve, 0));
		expect(manager.getJob(id)).toBe(job);
		expect(timers).toHaveLength(1);
		timers[0]!();
		const result = manager.inspectResult(ref, { instanceId: "owner-conversation", holdsEntry: undefined });
		expect({
			row: manager.getJob(id) !== undefined,
			result: result.visible ? result.payload.text : result.reason,
		}).toEqual({ row: false, result: "gone" });
	} finally {
		timerSpy.mockRestore();
		await manager.dispose();
	}
}, 30_000);
