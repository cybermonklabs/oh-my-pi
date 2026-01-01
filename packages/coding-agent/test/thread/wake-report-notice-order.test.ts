/**
 * No result of a lost report leaves this manager unread and unsaid. An owner at the budget keeps every result it
 * was promised or a withdrawal that names the ones it lost, in one notice of its own slot, so a full mailbox drops
 * neither. A promise a reader took is the reader's: the window the row was on is replaced by one that starts at
 * the read, and a copy of the same promise dropped afterwards takes nothing away. A withdrawal never arrives
 * before the promise it withdraws, a row handed on while its notice waits for admission reaches the owner that
 * has it, and a notice still waiting there keeps no evicted result alive.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-notice-order" });
const payload = "WAKE-R23-NOTICE-ORDER-RESULT";
const ownerId = "ReportOwner";
const rootOwner = "RootOwner";
/** `MAILBOX_CAP` in `src/irc/bus.ts`. */
const mailboxCap = 100;
/** `HELD_RESULT_BUDGET` in `src/async/job-manager.ts`: the cap less the slot kept for withdrawals. */
const budget = mailboxCap - 1;

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function nextTurn(actualTimer: typeof setTimeout): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	actualTimer(resolve, 0);
	return promise;
}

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

/** Lose the report of a fresh completed job, and answer with its reference. */
function loseReport(
	manager: AsyncJobManager,
	id: string,
	text: string,
	owner = ownerId,
): { id: string; registration: string | undefined } {
	const jobId = manager.publishCompleted(
		"task",
		"lost report",
		{ text },
		{
			id,
			agentId: "Child",
			ownerId: owner,
			ownerConversation: { instanceId: "owner-conversation" },
		},
	);
	const job = manager.getJob(jobId)!;
	const ref = { id: jobId, registration: job.registration };
	const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
	if (!report.won) throw new Error(`the report of ${id} took no claim: ${report.reason}`);
	report.settle(false);
	return ref;
}

test("an owner at the budget keeps every result it was promised or a withdrawal that names it", async () => {
	const retentionMs = 24_011;
	const notices = mailboxCap + 2;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const bus = IrcBus.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	// The owner admits nothing, so every notice waits in its mailbox.
	vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
	registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	let kept = 0;
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		if (args[0].body.includes("keeps its result") && receipt.kept) kept += 1;
		return receipt;
	});
	const { actualTimer } = captureRetentionWindows(retentionMs);
	try {
		const refs: { id: string; registration: string | undefined }[] = [];
		for (let n = 0; n < notices; n++) refs.push(loseReport(manager, `cost-${n}`, `${payload}-${n}`));
		await withTimeout(
			(async () => {
				while (kept < budget) await nextTurn(actualTimer);
			})(),
			30_000,
			"the owner's mailbox never took every promise it could",
		);
		await nextTurn(actualTimer);
		const viewer = { instanceId: "owner-conversation", holdsEntry: undefined };
		// Whatever the owner can read in its mailbox, and whatever it can still take from the manager.
		const unread: string[] = [];
		for (;;) {
			const message = bus.take(ownerId);
			if (!message) break;
			unread.push(message.body);
		}
		const withdrawals = unread.filter(body => body.includes("no longer keep"));
		const said = new Set<string>();
		for (const body of unread) {
			for (const ref of refs) if (new RegExp(`\\b${ref.id}\\b`).test(body)) said.add(ref.id);
		}
		const lost = refs.filter(ref => !manager.inspectResult(ref, viewer).visible && !said.has(ref.id));
		expect({
			lost: lost.map(ref => ref.id),
			withdrawals: withdrawals.length,
			kept: unread.length <= mailboxCap,
		}).toEqual({ lost: [], withdrawals: 1, kept: true });
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}, 120_000);

test.each([{ copies: 1 }, { copies: 2 }])(
	"a promise a reader took stands on its own window ($copies in the mailbox)",
	async ({ copies }) => {
		const retentionMs = 24_017;
		const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		let kept = 0;
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes("keeps its result") && receipt.kept) kept += 1;
			return receipt;
		});
		const { timers, actualTimer } = captureRetentionWindows(retentionMs);
		try {
			const id = "read-stands";
			const jobId = manager.publishCompleted(
				"task",
				"lost report",
				{ text: payload },
				{
					id,
					agentId: "Child",
					ownerId,
					ownerConversation: { instanceId: "owner-conversation" },
				},
			);
			const job = manager.getJob(jobId)!;
			const ref = { id: jobId, registration: job.registration };
			// One report lost, or two: the second promise is a copy of the first.
			for (let n = 0; n < copies; n++) {
				const report = manager.claimResult(ref, {
					route: "report",
					instanceId: undefined,
					holdsEntry: undefined,
				});
				if (!report.won) throw new Error(`report ${n} took no claim: ${report.reason}`);
				report.settle(false);
				await withTimeout(
					(async () => {
						while (kept < n + 1) await nextTurn(actualTimer);
					})(),
					10_000,
					`notice ${n} was never kept`,
				);
			}
			await nextTurn(actualTimer);
			expect(bus.unreadCount(ownerId)).toBe(copies);
			// The owner reads the first notice; the window the row was on then runs out, and the mailbox drops
			// the copy the owner has not read.
			const before = [...timers];
			const notice = await withTimeout(
				bus.wait(ownerId, { from: "Child" }, 10_000),
				10_000,
				"the owner never read its notice",
			);
			expect(notice?.body).toContain(`Job ${jobId} keeps its result`);
			await nextTurn(actualTimer);
			// Only the windows the row was on before the read: the read's own window is not one of them.
			for (const fire of before) fire();
			if (copies > 1) IrcBus.global().retract(ownerId, "Child", "keeps its result");
			await nextTurn(actualTimer);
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

test("a row handed on while its notice waits for admission reaches the owner that has it", async () => {
	const retentionMs = 24_019;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const bus = IrcBus.global();
	const admissions: (() => void)[] = [];
	for (const id of [ownerId, rootOwner]) {
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "deliverIrcMessage").mockImplementation(async () => {
			// Stall inside the admission, as a session that has not reached its next turn does.
			const { promise, resolve } = Promise.withResolvers<void>();
			admissions.push(resolve);
			await promise;
			throw new Error("the owner admits nothing after all");
		});
		registry.register({ id, kind: "main", displayName: id, status: "idle", session: live });
	}
	const addressed: string[] = [];
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		if (args[0].body.includes("keeps its result")) addressed.push(args[0].to);
		return await send(...args);
	});
	const { actualTimer } = captureRetentionWindows(retentionMs);
	const sinks = [ownerId, rootOwner].map(id => manager.registerDeliverySink(id, () => {}));
	try {
		const id = manager.register(
			"message",
			"a message of the owner's",
			async () => {
				throw new Error(payload);
			},
			{
				id: "handed-in-admission",
				agentId: "Child",
				ownerId,
				messageFailureOwners: [rootOwner],
				ownerConversation: { instanceId: "owner-conversation" },
			},
		);
		manager.watchJobs([id]);
		const job = manager.getJob(id)!;
		await withTimeout(
			job.promise.catch(() => undefined),
			10_000,
			"the message job never settled",
		);
		const ref = { id, registration: job.registration };
		const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
		if (!report.won) throw new Error(`the report took no claim: ${report.reason}`);
		report.settle(false);
		// The first notice is inside the old owner's admission when the row moves.
		await withTimeout(
			(async () => {
				while (admissions.length < 1) await nextTurn(actualTimer);
			})(),
			10_000,
			"the notice never reached an admission",
		);
		manager.cancelAll({ ownerId }, "the owner changed sessions");
		await withTimeout(
			(async () => {
				while (!addressed.includes(rootOwner)) await nextTurn(actualTimer);
			})(),
			10_000,
			"the owner that has the row was never told",
		);
		expect({ rowOwner: manager.getJob(id)?.ownerId, told: addressed.includes(rootOwner) }).toEqual({
			rowOwner: rootOwner,
			told: true,
		});
	} finally {
		for (const admit of admissions) admit();
		for (const release of sinks) release();
		vi.restoreAllMocks();
		await manager.dispose();
	}
}, 60_000);

test("a withdrawal never arrives before the promise it withdraws", async () => {
	const retentionMs = 24_023;
	const notices = mailboxCap + 2;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const bus = IrcBus.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	const stalled: (() => void)[] = [];
	// Only the promises stall inside admission; a withdrawal is admitted at once.
	vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
		if (message.body.includes("no longer keep")) throw new Error("the owner admits no withdrawal");
		const { promise, resolve } = Promise.withResolvers<void>();
		stalled.push(resolve);
		await promise;
		throw new Error("the owner admits nothing after all");
	});
	registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	const order: string[] = [];
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		const body = args[0].body;
		if (/\bstall-0\b/.test(body)) order.push(body.includes("no longer keep") ? "withdrawal" : "promise");
		return receipt;
	});
	const { actualTimer } = captureRetentionWindows(retentionMs);
	// What the owner can read, in the order it reads it: a withdrawal of a promise it never saw would be the
	// first word it has of that job. The owner reads as the notices arrive, so the mailbox never fills here.
	const read: string[] = [];
	const drain = (): void => {
		for (;;) {
			const message = bus.take(ownerId);
			if (!message) break;
			if (/\bstall-0\b/.test(message.body)) {
				read.push(message.body.includes("no longer keep") ? "withdrawal" : "promise");
			}
		}
	};
	try {
		// The first loss alone, held inside the owner's admission: the withdrawal that takes its result later
		// finds its promise in flight, not waiting to be sent.
		loseReport(manager, "stall-0", `${payload}-0`);
		await withTimeout(
			(async () => {
				while (stalled.length < 1) await nextTurn(actualTimer);
			})(),
			30_000,
			"the first promise never reached the owner's admission",
		);
		for (let n = 1; n < notices; n++) loseReport(manager, `stall-${n}`, `${payload}-${n}`);
		await withTimeout(
			(async () => {
				while (stalled.length < budget) await nextTurn(actualTimer);
			})(),
			30_000,
			"the promises never reached the owner's admission",
		);
		// The budget took the oldest result while its own promise was still inside the admission.
		const withdrawnInFlight = order.includes("withdrawal");
		// Read as they arrive: a hundred promises landing at once would cost the mailbox its oldest, which is
		// what the budget row measures; this row measures the order.
		for (const resume of stalled) {
			resume();
			drain();
			await nextTurn(actualTimer);
		}
		await withTimeout(
			(async () => {
				while (!read.includes("withdrawal")) {
					drain();
					await nextTurn(actualTimer);
				}
			})(),
			30_000,
			"the owner was never told the oldest result went",
		);
		await nextTurn(actualTimer);
		drain();
		expect({
			read,
			withdrawnInFlight,
			promiseFirst: read.indexOf("promise") < read.indexOf("withdrawal"),
		}).toEqual({ read: ["promise", "withdrawal"], withdrawnInFlight: false, promiseFirst: true });
	} finally {
		for (const resume of stalled) resume();
		vi.restoreAllMocks();
		await manager.dispose();
	}
}, 120_000);

test("a notice waiting for admission keeps no evicted result alive", async () => {
	const retentionMs = 24_029;
	const notices = mailboxCap + 2;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	const stalled: (() => void)[] = [];
	vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
		if (message.body.includes("no longer keep")) throw new Error("the owner admits no withdrawal");
		const { promise, resolve } = Promise.withResolvers<void>();
		stalled.push(resolve);
		await promise;
		throw new Error("the owner admits nothing after all");
	});
	registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	const { actualTimer } = captureRetentionWindows(retentionMs);
	try {
		let evicted: WeakRef<object> | undefined;
		let live1: WeakRef<object> | undefined;
		for (let n = 0; n < notices; n++) {
			loseReport(manager, `weak-${n}`, `${payload}-${n}`);
			const row = manager.getJob(`weak-${n}`);
			if (n === 0 && row) evicted = new WeakRef(row);
			if (n === notices - 1 && row) live1 = new WeakRef(row);
		}
		await withTimeout(
			(async () => {
				while (stalled.length < budget) await nextTurn(actualTimer);
			})(),
			30_000,
			"the promises never reached the owner's admission",
		);
		// The oldest result left the manager under the budget; its notice is still inside the admission.
		expect(manager.getJob("weak-0")).toBeUndefined();
		for (let round = 0; round < 12; round++) {
			Bun.gc(true);
			await nextTurn(actualTimer);
		}
		expect({ evicted: evicted?.deref() !== undefined, live: live1?.deref() !== undefined }).toEqual({
			evicted: false,
			live: true,
		});
	} finally {
		for (const resume of stalled) resume();
		vi.restoreAllMocks();
		await manager.dispose();
	}
}, 120_000);

test("a foreground-backed row stays out of the job list until it is promoted", async () => {
	const retentionMs = 24_031;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const bus = IrcBus.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
	registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	const addressed: string[] = [];
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		if (args[0].body.includes("keeps its result")) addressed.push(args[0].to);
		return await send(...args);
	});
	const { actualTimer } = captureRetentionWindows(retentionMs);
	try {
		const id = manager.register("task", "a foreground job", async () => payload, {
			id: "foreground-row",
			agentId: "Child",
			ownerId,
			foreground: true,
			ownerConversation: { instanceId: "owner-conversation" },
		});
		const job = manager.getJob(id)!;
		await withTimeout(job.promise, 10_000, "the foreground job never settled");
		const hidden = manager.getAllJobs().some(row => row.id === id);
		const ref = { id, registration: job.registration };
		const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
		if (!report.won) throw new Error(`the report took no claim: ${report.reason}`);
		report.settle(false);
		await withTimeout(
			(async () => {
				while (addressed.length === 0) await nextTurn(actualTimer);
			})(),
			10_000,
			"the owner was never told",
		);
		// Promoted, the same row is in the list: the list hides a foreground row, it does not lose it.
		manager.backgroundJob(id);
		expect({
			hidden,
			listedAfterPromotion: manager.getAllJobs().some(row => row.id === id),
			told: addressed,
		}).toEqual({ hidden: false, listedAfterPromotion: true, told: [ownerId] });
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}, 60_000);
