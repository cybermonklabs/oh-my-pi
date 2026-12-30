/**
 * Every notice about a result of a lost report reaches the owner that holds the row, and no notice of another
 * manager, another child or another job is taken back with it. A former owner that reads its own copy after a
 * handoff takes nothing from the owner that has the row now.
 */

import { afterEach, expect, test, vi } from "bun:test";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { type AsyncJobResultRef, AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-owner-notice-rows" });
const owner = "ReportOwner";
const root = "RootOwner";
const sender = "Child";
const mailboxCap = 100;
const retentionMs = 24_037;
const viewer = { instanceId: "owner-conversation", holdsEntry: undefined };

function nextTurn(): Promise<void> {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	return turn.promise;
}

async function until(condition: () => boolean, message: string): Promise<void> {
	let finished = false;
	try {
		await withTimeout(
			(async () => {
				while (!finished && !condition()) await nextTurn();
			})(),
			10_000,
			message,
		);
	} finally {
		finished = true;
	}
}

function keptBy(name: string) {
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	const admit = vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("read it from the mailbox"));
	AgentRegistry.global().register({ id: name, kind: "main", displayName: name, status: "idle", session: live });
	return admit;
}

interface Notice {
	body: string;
	receipt: Promise<IrcDeliveryReceipt>;
}

function harness() {
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const bus = IrcBus.global();
	const set = globalThis.setTimeout;
	const clear = globalThis.clearTimeout;
	const windows: { timer: NodeJS.Timeout; fire: () => void }[] = [];
	const cleared = new Set<NodeJS.Timeout>();
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		handler: Parameters<typeof setTimeout>[0],
		delay?: number,
		...args: unknown[]
	) => {
		const timer = set(handler, delay, ...args);
		// Advance retention explicitly at the point each test specifies.
		if (delay === retentionMs && typeof handler === "function") {
			windows.push({
				timer,
				fire: () => {
					if (cleared.has(timer)) return;
					clear(timer);
					handler(...args);
				},
			});
		}
		return timer;
	}) as typeof setTimeout);
	vi.spyOn(globalThis, "clearTimeout").mockImplementation(((timer?: NodeJS.Timeout | string | number) => {
		const window = windows.find(window => window.timer === timer);
		if (window) cleared.add(window.timer);
		clear(timer as NodeJS.Timeout);
	}) as typeof clearTimeout);
	const notices: Notice[] = [];
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation((message, signal, fate) => {
		const receipt = send(message, signal, fate);
		notices.push({ body: message.body, receipt });
		return receipt;
	});
	return { manager, bus, windows, notices };
}

function row(manager: AsyncJobManager, id: string, ownerId = owner): AsyncJobResultRef {
	manager.publishCompleted(
		"task",
		"lost report",
		{ text: `payload-${id}` },
		{
			id,
			agentId: sender,
			ownerId,
			ownerConversation: viewer,
		},
	);
	const job = manager.getJob(id);
	if (!job?.registration) throw new Error(`no live registration for ${id}`);
	return { id, registration: job.registration };
}

function lose(manager: AsyncJobManager, ref: AsyncJobResultRef): void {
	const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
	if (!report.won) throw new Error(`report ${ref.id} took no claim: ${report.reason}`);
	report.settle(false);
}

function inspect(manager: AsyncJobManager, ref: AsyncJobResultRef): string | undefined {
	const result = manager.inspectResult(ref, viewer);
	return result.visible ? result.payload.text : result.reason;
}

async function receiptOf(notices: Notice[], index: number) {
	await until(() => notices.length > index, `notice ${index} did not send`);
	const receipt = await withTimeout(notices[index]!.receipt, 5_000, `notice ${index} did not finish`);
	await nextTurn();
	return receipt;
}

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

test.each([false, true])(
	"each manager's withdrawal survives at the mailbox cap (shared sender: %s)",
	async shared => {
		const { manager: first, bus, notices } = harness();
		const second = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
		keptBy(owner);
		keptBy(root);
		try {
			for (let i = 0; i < mailboxCap - 2; i++) {
				expect((await bus.send({ from: "Filler", to: owner, body: `filler ${i}`, wakeRelay: true })).kept).toBe(
					true,
				);
			}
			const produce = async (manager: AsyncJobManager, prefix: string, agentId: string) => {
				const id = `${prefix}-old`;
				manager.publishCompleted(
					"task",
					"lost report",
					{ text: `payload-${id}` },
					{
						id,
						agentId,
						ownerId: owner,
						ownerConversation: viewer,
					},
				);
				const ref = { id, registration: manager.getJob(id)!.registration };
				lose(manager, ref);
				for (let i = 1; i < mailboxCap; i++) lose(manager, row(manager, `${prefix}-${i}`, root));
				await until(
					() => notices.some(({ body }) => body.includes("no longer keep") && body.includes(id)),
					`no withdrawal for ${id}`,
				);
				const notice = notices.find(({ body }) => body.includes("no longer keep") && body.includes(id))!;
				expect((await withTimeout(notice.receipt, 5_000, "the withdrawal never finished")).kept).toBe(true);
				expect(inspect(manager, ref)).toBe("gone");
			};
			await produce(first, "manager-one", sender);
			expect(bus.unreadCount(owner)).toBe(mailboxCap - 1);
			await produce(second, "manager-two", shared ? sender : "OtherChild");
			const received: string[] = [];
			while (true) {
				const message = bus.take(owner);
				if (!message) break;
				if (message.body.includes("no longer keep")) received.push(message.body);
			}
			const named = ["manager-one-old", "manager-two-old"].filter(id => received.some(body => body.includes(id)));
			expect(named).toEqual(["manager-one-old", "manager-two-old"]);
		} finally {
			await first.dispose();
			await second.dispose();
		}
	},
	60_000,
);

test.each([false, true])(
	"the new owner's unread promise still protects its result (old owner reads: %s)",
	async oldReads => {
		const { manager, bus, windows, notices } = harness();
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		keptBy(owner).mockImplementation(async () => {
			started.resolve();
			await gate.promise;
			throw new Error("old recipient queues the notice");
		});
		keptBy(root);
		const sinks = [
			manager.registerDeliverySink(owner, () => undefined),
			manager.registerDeliverySink(root, () => undefined, { instanceId: () => viewer.instanceId }),
		];
		try {
			const id = manager.register(
				"message",
				"failed message",
				async () => {
					throw new Error("IG result");
				},
				{
					ownerId: owner,
					agentId: sender,
					queued: true,
					messageFailureOwners: [{ id: root, instanceId: viewer.instanceId }],
				},
			);
			expect(manager.watchJobs([id])).toBe(1);
			await manager.waitForAll();
			const job = manager.getJob(id)!;
			const ref = { id, registration: job.registration };
			expect(job.status).toBe("failed");
			manager.acknowledgeDeliveries([id]);
			expect(manager.unwatchJobs([id])).toBe(1);
			expect(windows).toHaveLength(1);
			lose(manager, ref);
			await withTimeout(started.promise, 5_000, "old promise never went into admission");
			manager.cancelAll({ ownerId: owner });
			expect(manager.getJob(id)?.ownerId).toBe(root);
			expect((await receiptOf(notices, 1)).kept).toBe(true);
			gate.resolve();
			expect((await receiptOf(notices, 0)).kept).toBe(true);
			const promiseText = `Job ${id} keeps its result`;
			if (oldReads) expect(bus.take(owner, sender)?.body).toContain(promiseText);
			expect(bus.unreadCount(root)).toBe(1);
			// Every window the row has been on runs out before the new owner reads: only the new owner's promise
			// holds the result through them.
			expect(windows.length).toBeGreaterThan(0);
			for (const window of windows.slice()) window.fire();
			expect(bus.take(root, sender)?.body).toContain(promiseText);
			const claim = manager.claimResult(ref, { route: "snapshot", ...viewer });
			expect(claim.won ? "owned payload" : claim.reason).toBe("owned payload");
		} finally {
			gate.resolve();
			for (const release of sinks) release();
			await manager.dispose();
		}
	},
	30_000,
);

test.each([false, true])(
	"a budget withdrawal preserves an earlier id-reuse warning (shared sender: %s)",
	async shared => {
		const { manager, bus, windows, notices } = harness();
		keptBy(owner);
		keptBy(root);
		try {
			for (let i = 0; i < mailboxCap - 2; i++) {
				expect((await bus.send({ from: "Filler", to: owner, body: `filler ${i}`, wakeRelay: true })).kept).toBe(
					true,
				);
			}
			const id = "reused-job";
			manager.publishCompleted(
				"task",
				"first registration",
				{ text: "old payload" },
				{
					id,
					agentId: shared ? sender : "OtherChild",
					ownerId: owner,
					ownerConversation: viewer,
				},
			);
			const old = { id, registration: manager.getJob(id)!.registration };
			const report = manager.claimResult(old, { route: "report", instanceId: undefined, holdsEntry: undefined });
			if (!report.won) throw new Error(`the old report could not claim its result: ${report.reason}`);
			expect(windows).toHaveLength(1);
			windows[0]!.fire();
			expect(manager.getJob(id)).toBeUndefined();
			const newRef = row(manager, id, root);
			expect(newRef.registration).not.toBe(old.registration);
			report.settle(false);
			const oldNoticeText = `Job reused-job (registration ${old.registration}) no longer keeps its result`;
			const oldWarning = () => notices.find(({ body }) => body.includes(oldNoticeText));
			await until(() => oldWarning() !== undefined, "no warning for the old registration");
			expect((await withTimeout(oldWarning()!.receipt, 5_000, "the warning never finished")).kept).toBe(true);
			expect(inspect(manager, old)).toBe("gone");
			expect(bus.unreadCount(owner)).toBe(mailboxCap - 1);

			const limit = row(manager, "budget-job", owner);
			lose(manager, limit);
			for (let i = 1; i < mailboxCap; i++) lose(manager, row(manager, `filler-job-${i}`, root));
			// The owner's one withdrawal notice names the budget's job, beside the warning it replaces.
			const budgetNotices = () =>
				notices.filter(({ body }) => /\bbudget-job\b/.test(body) && body.includes("no longer keep"));
			await until(() => budgetNotices().length > 0, "no budget withdrawal");
			const budgetNotice = budgetNotices().at(-1)!;
			expect((await withTimeout(budgetNotice.receipt, 5_000, "the withdrawal never finished")).kept).toBe(true);
			expect(inspect(manager, limit)).toBe("gone");
			const received: string[] = [];
			while (true) {
				const message = bus.take(owner);
				if (!message) break;
				if (message.body.includes("no longer keep")) received.push(message.body);
			}
			const named = [id, limit.id].filter(jobId => received.some(body => body.includes(jobId)));
			expect(named).toEqual([id, limit.id]);
		} finally {
			await manager.dispose();
		}
	},
	60_000,
);

test.each([false, true])(
	"after two handoffs the owner that has the row keeps its hold when the middle owner reads its copy (middle reads: %s)",
	async middleReads => {
		const { manager, bus, windows, notices } = harness();
		const third = "ThirdOwner";
		keptBy(owner);
		keptBy(root);
		keptBy(third);
		const sinks = [
			manager.registerDeliverySink(owner, () => undefined),
			manager.registerDeliverySink(root, () => undefined, { instanceId: () => viewer.instanceId }),
			manager.registerDeliverySink(third, () => undefined, { instanceId: () => viewer.instanceId }),
		];
		try {
			const id = manager.register(
				"message",
				"failed message",
				async () => {
					throw new Error("JZ result");
				},
				{
					ownerId: owner,
					agentId: sender,
					queued: true,
					messageFailureOwners: [
						{ id: root, instanceId: viewer.instanceId },
						{ id: third, instanceId: viewer.instanceId },
					],
				},
			);
			expect(manager.watchJobs([id])).toBe(1);
			await manager.waitForAll();
			const job = manager.getJob(id)!;
			const ref = { id, registration: job.registration };
			expect(job.status).toBe("failed");
			manager.acknowledgeDeliveries([id]);
			expect(manager.unwatchJobs([id])).toBe(1);
			lose(manager, ref);
			expect((await receiptOf(notices, 0)).kept).toBe(true);
			manager.cancelAll({ ownerId: owner });
			expect(manager.getJob(id)?.ownerId).toBe(root);
			expect((await receiptOf(notices, 1)).kept).toBe(true);
			manager.cancelAll({ ownerId: root });
			expect(manager.getJob(id)?.ownerId).toBe(third);
			expect((await receiptOf(notices, 2)).kept).toBe(true);
			const promiseText = `Job ${id} keeps its result`;
			if (middleReads) expect(bus.take(root, sender)?.body).toContain(promiseText);
			await nextTurn();
			// Every window the row has been on runs out before the owner that has it reads.
			for (const window of windows.slice()) window.fire();
			await nextTurn();
			const rowAfterWindows = manager.getJob(id) !== undefined;
			expect(bus.take(third, sender)?.body).toContain(promiseText);
			const claim = manager.claimResult(ref, { route: "snapshot", ...viewer });
			expect({ rowAfterWindows, claim: claim.won ? "owned payload" : claim.reason }).toEqual({
				rowAfterWindows: true,
				claim: "owned payload",
			});
		} finally {
			for (const release of sinks) release();
			await manager.dispose();
		}
	},
	30_000,
);
