/**
 * A job id is free again once its row is gone, so a later job takes it, and a hold on a result belongs to the
 * registration that produced it, never to the id. Retiring an older conversation takes the result its own report
 * still holds, and leaves the result a later job under the same id promised its own owner.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-id-reuse" });
const olderPayload = "WAKE-R20-OLDER-RESULT";
const newerPayload = "WAKE-R20-NEWER-RESULT";
const olderOwner = "OlderOwner";
const newerOwner = "NewerOwner";
const sharedId = "shared-row";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

test.each([sharedId, "later-row"])(
	"retiring an older owner leaves a newer result its own: %s",
	async newerId => {
		const retentionMs = 19_011;
		const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
		const registry = AgentRegistry.global();
		const older = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) }).live;
		const newer = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) }).live;
		registry.register({ id: olderOwner, kind: "main", displayName: olderOwner, status: "idle", session: older });
		registry.register({ id: newerOwner, kind: "main", displayName: newerOwner, status: "idle", session: newer });
		// Neither owner admits anything, so the older report and the newer notice both wait unread in their mailboxes.
		vi.spyOn(older, "deliverIrcMessage").mockRejectedValue(new Error("the older owner admits nothing"));
		vi.spyOn(newer, "deliverIrcMessage").mockRejectedValue(new Error("the newer owner admits nothing"));
		const told = Promise.withResolvers<string>();
		const keptOlder = Promise.withResolvers<void>();
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes(olderPayload) && receipt.kept) keptOlder.resolve();
			if (args[0].body.includes("keeps its result") && receipt.kept) told.resolve(args[0].body);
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
			const olderJobId = manager.publishCompleted(
				"task",
				"older result",
				{ text: olderPayload },
				{
					id: sharedId,
					agentId: "OlderChild",
					ownerId: olderOwner,
					ownerInstanceId: older.instanceId,
					ownerConversation: { instanceId: older.instanceId },
				},
			);
			expect(olderJobId).toBe(sharedId);
			const olderJob = manager.getJob(olderJobId)!;
			const olderRef = { id: olderJobId, registration: olderJob.registration! };
			const olderCleanup = Promise.withResolvers<void>();
			const cleanup = vi.fn(async () => {
				olderCleanup.resolve();
			});
			olderJob.retainedArtifactsCleanup = cleanup;
			await withTimeout(keptOlder.promise, 5_000, "the older report never entered the mailbox");
			expect(manager.resultClaimHolder(olderJobId, olderJob.registration)).toBe("reporting");
			// The older row expires while its report still holds the result, which frees its id for a later job.
			expect(timers).toHaveLength(1);
			timers[0]!();
			expect(manager.getJob(olderJobId)).toBeUndefined();

			// The later job's own report is lost, and the notice waiting in its owner's mailbox promises the result.
			const newerJobId = manager.publishCompleted(
				"task",
				"newer result",
				{ text: newerPayload },
				{
					id: newerId,
					agentId: "NewerChild",
					ownerId: newerOwner,
					ownerConversation: { instanceId: newer.instanceId },
				},
			);
			expect(newerJobId).toBe(newerId);
			const newerJob = manager.getJob(newerJobId)!;
			const newerRef = { id: newerJobId, registration: newerJob.registration! };
			expect(newerRef.registration).not.toBe(olderRef.registration);
			const report = manager.claimResult(newerRef, {
				route: "report",
				instanceId: undefined,
				holdsEntry: undefined,
			});
			if (!report.won) throw new Error(`the later report took no claim: ${report.reason}`);
			report.settle(false);
			expect(await withTimeout(told.promise, 5_000, "the later owner was not told")).toContain(
				`Job ${newerJobId} keeps its result`,
			);

			// The older conversation is retired: it owns the result its own report holds, and that result alone.
			const retired = manager.getOwnedRegistrations(olderOwner);
			expect(retired).toEqual([olderRef]);
			manager.retireRegistrations(retired, olderOwner, "the older owner changed sessions");
			await withTimeout(olderCleanup.promise, 5_000, "the retirement never cleaned the older result up");
			expect(cleanup).toHaveBeenCalledTimes(1);
			expect(manager.inspectResult(olderRef, { instanceId: older.instanceId, holdsEntry: undefined }).visible).toBe(
				false,
			);

			// The later result stays for the owner whose unread notice promised it, through its own retention window.
			expect(timers).toHaveLength(2);
			timers[1]!();
			const taken = manager.claimResult(newerRef, {
				route: "snapshot",
				instanceId: newer.instanceId,
				holdsEntry: undefined,
			});
			expect(taken.won ? taken.payload.text : taken.reason).toBe(newerPayload);
		} finally {
			timerSpy.mockRestore();
			await manager.dispose();
		}
	},
	30_000,
);
