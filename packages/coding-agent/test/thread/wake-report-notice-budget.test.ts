/**
 * What a lost report's notice promises, and what it costs, where the owner is slow. Reading the notice never takes
 * the result it names: the read gives the row a retention window of its own, whichever way the window the hold
 * passed over ended. The promises of one manager hold 99 results at once, the mailbox cap less the slot its withdrawals keep,
 * counted from the moment each is held,
 * so notices still waiting for a session to admit them cost the same as notices in a mailbox; over that, the result
 * held longest goes and its owner is told that it no longer waits. The notice goes to the owner of the row as it
 * stands when the notice is sent, so a row handed to another owner takes its notice with it.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-notice-budget" });
const payload = "WAKE-R22-NOTICE-BUDGET-RESULT";
const ownerId = "ReportOwner";
const rootOwner = "RootOwner";
/** `HELD_RESULT_BUDGET` in `src/async/job-manager.ts`: the mailbox cap less the slot kept for withdrawals. */
const budget = 99;

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** One turn of the event loop, on a timer the retention capture leaves alone. */
function nextTurn(actualTimer: typeof setTimeout): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	actualTimer(resolve, 0);
	return promise;
}

/** Capture every window of `retentionMs`, and run the rest of the suite's timers as they are. */
function captureRetentionWindows(retentionMs: number): { timers: (() => void)[]; actualTimer: typeof setTimeout } {
	const timers: (() => void)[] = [];
	const actualTimer = globalThis.setTimeout;
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		handler: Parameters<typeof setTimeout>[0],
		delay?: number,
		...args: unknown[]
	) => {
		if (delay === retentionMs && typeof handler === "function") {
			timers.push(() => (handler as (...rest: unknown[]) => void)(...args));
		}
		return actualTimer(handler, delay, ...args);
	}) as typeof setTimeout);
	return { timers, actualTimer };
}

test.each([{ when: "after" }, { when: "before" }])(
	"an owner that reads the notice takes the result it names (window $when the read)",
	async ({ when }) => {
		const retentionMs = 23_011;
		const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		// The owner admits nothing while the notice is sent, so its mailbox keeps the notice for its own read.
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		const kept = Promise.withResolvers<void>();
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes("keeps its result") && receipt.kept) kept.resolve();
			return receipt;
		});
		const { timers, actualTimer } = captureRetentionWindows(retentionMs);
		try {
			const id = manager.publishCompleted(
				"task",
				"lost report",
				{ text: payload },
				{
					id: "read-and-take",
					agentId: "Child",
					ownerId,
					ownerConversation: { instanceId: "owner-conversation" },
				},
			);
			const job = manager.getJob(id)!;
			const ref = { id, registration: job.registration };
			const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			if (!report.won) throw new Error(`the report took no claim: ${report.reason}`);
			report.settle(false);
			await withTimeout(kept.promise, 10_000, "the owner's mailbox never kept the notice");
			await nextTurn(actualTimer);
			// The row's own window runs out before the owner reads its notice, or after it.
			if (when === "before") {
				expect(timers).toHaveLength(1);
				timers[0]!();
			}
			const notice = await withTimeout(
				bus.wait(ownerId, { from: "Child" }, 10_000),
				10_000,
				"the owner never read its notice",
			);
			expect(notice?.body).toContain(`Job ${id} keeps its result`);
			await nextTurn(actualTimer);
			// The notice named this job, so the owner's claim takes it.
			const taken = manager.claimResult(ref, {
				route: "snapshot",
				instanceId: "owner-conversation",
				holdsEntry: undefined,
			});
			expect(taken.won ? taken.payload.text : taken.reason).toBe(payload);
		} finally {
			vi.restoreAllMocks();
			await manager.dispose();
		}
	},
	60_000,
);

test("notices waiting for a session to admit them cost the same as notices in a mailbox", async () => {
	const retentionMs = 23_017;
	const notices = budget + 1;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	// Every admission stalls at its boundary, so no notice is read and none is kept: the manager holds the
	// results alone.
	const admissions: (() => void)[] = [];
	vi.spyOn(live, "deliverIrcMessage").mockImplementation(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		admissions.push(resolve);
		await promise;
		return "injected";
	});
	registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	const bus = IrcBus.global();
	const withdrawn: string[] = [];
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		if (args[0].body.includes("no longer keeps its result")) withdrawn.push(args[0].body);
		return await send(...args);
	});
	const { timers, actualTimer } = captureRetentionWindows(retentionMs);
	try {
		const refs: { id: string; registration: string | undefined }[] = [];
		for (let n = 0; n < notices; n++) {
			const id = manager.publishCompleted(
				"task",
				"lost report",
				{ text: `${payload}-${n}` },
				{
					id: `stalled-${n}`,
					agentId: "Child",
					ownerId,
					ownerConversation: { instanceId: "owner-conversation" },
				},
			);
			const job = manager.getJob(id)!;
			refs.push({ id, registration: job.registration });
			const report = manager.claimResult(
				{ id, registration: job.registration },
				{ route: "report", instanceId: undefined, holdsEntry: undefined },
			);
			if (!report.won) throw new Error(`report ${n} took no claim: ${report.reason}`);
			report.settle(false);
		}
		await withTimeout(
			(async () => {
				while (admissions.length < notices) await nextTurn(actualTimer);
			})(),
			20_000,
			"not every notice reached the owner's admission",
		);
		expect(bus.unreadCount(ownerId)).toBe(0);
		for (const fire of timers) fire();
		const viewer = { instanceId: "owner-conversation", holdsEntry: undefined };
		const readable = refs.filter(ref => manager.inspectResult(ref, viewer).visible);
		// The result held longest went when the budget was reached, and its owner was told so.
		expect({
			readable: readable.length,
			first: manager.getJob(refs[0]!.id) !== undefined,
			withdrawn: withdrawn.length,
			named: withdrawn.some(body => new RegExp(`\\b${refs[0]!.id}\\b`).test(body)),
		}).toEqual({ readable: budget, first: false, withdrawn: 1, named: true });
	} finally {
		for (const admit of admissions) admit();
		vi.restoreAllMocks();
		await manager.dispose();
	}
}, 120_000);

test.each([{ transfer: "before" }, { transfer: "after" }, { transfer: "none" }])(
	"a lost report's notice goes to the owner of the row when it is sent (transfer $transfer the loss)",
	async ({ transfer }) => {
		const retentionMs = 23_019;
		const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		for (const id of [ownerId, rootOwner]) {
			const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
			vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("this owner admits nothing"));
			registry.register({ id, kind: "main", displayName: id, status: "idle", session: live });
		}
		const addressed = Promise.withResolvers<string>();
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			if (args[0].body.includes("keeps its result")) addressed.resolve(args[0].to);
			return await send(...args);
		});
		const { actualTimer } = captureRetentionWindows(retentionMs);
		// A message job whose owner has a failure fallback: cancelling the owner's jobs hands the row to it.
		// The fallback is recorded with the conversation its sink delivers into, as a session's sink names one.
		const sinks = [
			manager.registerDeliverySink(ownerId, () => {}),
			manager.registerDeliverySink(rootOwner, () => {}, { instanceId: () => "root-conversation" }),
		];
		try {
			// A message that failed keeps its result for its owner, and its owner has a fallback: cancelling the
			// owner's jobs hands the row to that fallback.
			const id = manager.register(
				"message",
				"a message of the owner's",
				async () => {
					throw new Error(payload);
				},
				{
					id: "handed-row",
					agentId: "Child",
					ownerId,
					messageFailureOwners: [{ id: rootOwner, instanceId: "root-conversation" }],
					ownerConversation: { instanceId: "owner-conversation" },
				},
			);
			// Watched, so ordinary delivery holds off and the report is the route that takes the result.
			manager.watchJobs([id]);
			const job = manager.getJob(id)!;
			await withTimeout(
				job.promise.catch(() => undefined),
				10_000,
				"the message job never settled",
			);
			expect(job.status).toBe("failed");
			const ref = { id, registration: job.registration };
			if (transfer === "before") manager.cancelAll({ ownerId }, "the owner changed sessions");
			const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			if (!report.won) throw new Error(`the report took no claim: ${report.reason}`);
			report.settle(false);
			if (transfer === "after") manager.cancelAll({ ownerId }, "the owner changed sessions");
			const to = await withTimeout(addressed.promise, 10_000, "the notice went to nobody");
			await nextTurn(actualTimer);
			expect({ to, rowOwner: manager.getJob(id)?.ownerId }).toEqual(
				transfer === "none" ? { to: ownerId, rowOwner: ownerId } : { to: rootOwner, rowOwner: rootOwner },
			);
		} finally {
			for (const release of sinks) release();
			vi.restoreAllMocks();
			await manager.dispose();
		}
	},
	60_000,
);
