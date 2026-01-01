/**
 * One owner of a kept owner report's result at every moment, and what the owner is told about it stays true for as
 * long as it can read it. A report that reached the owner ends its own custody, so the result it held goes with it
 * and the row's retained artifacts are cleaned up once. A retirement of the owner's registrations takes the result
 * a report still holds, and a later drop of that unread report restores nothing. A result a loss notice promised
 * the owner stays until a `wait` takes it, however many retention windows pass over the row meanwhile.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { IrcBus, type IrcBusApi } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { ToolSession } from "../../src/tools";
import { WaitTool } from "../../src/tools/wait";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-custody-ends" });
const payload = "WAKE-R18-RETENTION-RESULT";
const ownerId = "Owner";
afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

const cases = ["read-original", "deliver-after-expiry", "replace-and-read-promptly", "replace-and-read-after-expiry", "retire-before-expiry", "retire-after-expiry"] as const;

test.each([...cases])("kept owner report and its loss notice: %s", async mode => {
	const retentionMs = 17_031;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	const admissionEntered = Promise.withResolvers<void>();
	const finishAdmission = Promise.withResolvers<void>();
	const admission = vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("owner could not admit this message"));
	if (mode === "deliver-after-expiry") {
		admission.mockImplementation(async message => {
			expect(message.body).toContain(payload);
			admissionEntered.resolve();
			await finishAdmission.promise;
			return "injected";
		});
	}
	const didSettle = Promise.withResolvers<void>();
	const settle = manager.settleResultClaim.bind(manager);
	vi.spyOn(manager, "settleResultClaim").mockImplementation((ref, delivered) => {
		settle(ref, delivered);
		if (delivered) didSettle.resolve();
	});
	const originalBus = IrcBus.global();
	const replacement = new IrcBus(registry);
	const keptReport = Promise.withResolvers<IrcDeliveryReceipt>();
	const keptNotice = Promise.withResolvers<IrcDeliveryReceipt>();
	const capture = (bus: IrcBusApi, marker: string, witness: typeof keptReport) => {
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes(marker)) witness.resolve(receipt);
			return receipt;
		});
	};
	capture(originalBus, payload, keptReport);
	capture(replacement, "was lost before it was read", keptNotice);
	const timers: (() => void)[] = [];
	const actualTimer = globalThis.setTimeout;
	const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: Parameters<typeof setTimeout>[0], delay?: number, ...args: unknown[]) => {
		if (delay === retentionMs && typeof handler === "function") {
			timers.push(() => (handler as (...rest: unknown[]) => void)(...args));
		}
		return actualTimer(handler, delay, ...args);
	}) as typeof setTimeout);
	try {
		const id = manager.publishCompleted("task", "kept result", { text: payload }, {
			id: "held-report", agentId: "Child", ownerId, ownerInstanceId: "old-owner",
			ownerConversation: { instanceId: "old-owner" },
		});
		const job = manager.getJob(id)!;
		const registration = job.registration!;
		expect(registration).toBeTruthy();
		const cleanupRan = Promise.withResolvers<void>();
		const cleanup = vi.fn(async () => {
			cleanupRan.resolve();
		});
		job.retainedArtifactsCleanup = cleanup;
		const ref = { id, registration };
		const viewer = { instanceId: live.instanceId, holdsEntry: undefined };
		if (mode === "deliver-after-expiry") {
			await withTimeout(admissionEntered.promise, 5_000, "report never began admission");
			expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
			expect(timers).toHaveLength(1);
			timers[0]!();
			expect(manager.getJob(id)).toBeUndefined();
			expect(cleanup).not.toHaveBeenCalled();
			finishAdmission.resolve();
			expect((await withTimeout(keptReport.promise, 5_000, "report admission never completed")).outcome).toBe("injected");
			await withTimeout(didSettle.promise, 5_000, "main's send never settled the claim");
			expect(originalBus.unreadCount(ownerId)).toBe(0);
			await withTimeout(cleanupRan.promise, 5_000, "the delivered report never cleaned the result up");
			const result = manager.inspectResult(ref, viewer);
			expect({ result: result.visible ? result.payload.text : result.reason, cleanup: cleanup.mock.calls.length }).toEqual({ result: "gone", cleanup: 1 });
			return;
		}
		expect((await withTimeout(keptReport.promise, 5_000, "original report never entered the mailbox")).kept).toBe(true);

		expect(manager.isDeliveryPending(id)).toBe(false);
		expect(manager.resultClaimHolder(id, registration)).toBe("reporting");
		expect(originalBus.unreadCount(ownerId)).toBe(1);
		expect(timers).toHaveLength(1);
		if (mode === "retire-before-expiry") {
			const captured = manager.getOwnedRegistrations(ownerId);
			expect(captured).toEqual([ref]);
			manager.retireRegistrations(captured, ownerId, "owner changed sessions");
		} else {
			timers[0]!();
		}
		expect(manager.getJob(id)).toBeUndefined();
		const tool = new WaitTool({
			cwd: rows.dir, hasUI: false, taskDepth: 0, settings: Settings.isolated({ "launch.enabled": false }),
			getAgentId: () => ownerId, getAgentSession: () => live, getSessionFile: () => null,
			asyncJobManager: manager, agentRegistry: registry,
		} as unknown as ToolSession);
		const waited = async () => (await tool.execute("wake-r18-retention", {})).content
			.map(item => item.type === "text" ? item.text : "").join("\n");
		if (mode === "read-original") {
			expect(cleanup).not.toHaveBeenCalled();
			expect(await waited()).toContain(payload);
			expect(originalBus.unreadCount(ownerId)).toBe(0);
			expect(await waited()).not.toContain(payload);
			await Promise.resolve();
			expect(cleanup).toHaveBeenCalledTimes(1);
			return;
		}
		if (mode === "retire-after-expiry") {
			const captured = manager.getOwnedRegistrations(ownerId);
			manager.retireRegistrations(captured, ownerId, "owner changed sessions");
			console.log("registrations captured after report row eviction", JSON.stringify(captured));
		}
		if (mode === "retire-before-expiry" || mode === "retire-after-expiry") {
			// The retirement took the result from the report that held it, so it runs the cleanup, before the report
			// that still waits unread in the bus ends.
			await withTimeout(cleanupRan.promise, 5_000, "the retirement never cleaned the result up");
		}
		IrcBus.installGlobal(replacement);
		expect(originalBus.unreadCount(ownerId)).toBe(0);
		if (mode === "retire-before-expiry" || mode === "retire-after-expiry") {
			const result = manager.inspectResult(ref, viewer);
			expect({ restored: manager.getJob(id) !== undefined, result: result.visible ? result.payload.text : result.reason }).toEqual({ restored: false, result: "gone" });
			await Promise.resolve();
			expect(cleanup).toHaveBeenCalledTimes(1);
			return;
		}
		expect((await withTimeout(keptNotice.promise, 5_000, "loss notice never entered the new mailbox")).kept).toBe(true);
		expect(replacement.unreadCount(ownerId)).toBe(1);
		expect(manager.getJob(id)).toBe(job);
		expect(timers).toHaveLength(2);
		if (mode === "replace-and-read-after-expiry") {
			timers[1]!();
			expect(replacement.unreadCount(ownerId)).toBe(1);
		}
		const notice = await waited();
		const result = await waited();
		console.log("delivered notice", notice, "following wait", result);
		expect(notice).toContain(`Job ${id} keeps its result`);
		expect(result).toContain(payload);
		expect(await waited()).not.toContain(payload);
	} finally {
		finishAdmission.resolve();
		timerSpy.mockRestore();
		await manager.dispose();
	}
}, 30_000);
