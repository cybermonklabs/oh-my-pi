/**
 * What a lost report's notice costs its owner. The notice holds the job's result until the owner can act on it, so
 * the hold lasts exactly as long as the notice waits to be read: a reader takes it, nobody keeps it, or the mailbox
 * drops it unread. An owner that reads its notices therefore holds nothing, and one that reads none holds no more
 * results than its mailbox holds messages. A result two reports lost waits for the second notice when the first one
 * ends, and a notice whose fate arrives after the row's last retention window gets no further window.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-report-notice-cost" });
const payload = "WAKE-R21-NOTICE-COST-RESULT";
const ownerId = "ReportOwner";
/** `MAILBOX_CAP` in `src/irc/bus.ts`: what one owner's mailbox keeps. */
const mailboxCap = 100;

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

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

/** One turn of the event loop, on a timer the retention capture leaves alone. */
function nextTurn(actualTimer: typeof setTimeout): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	actualTimer(resolve, 0);
	return promise;
}

// The budget of held results is the mailbox cap, so the owner that reads none of its notices reaches it: the
// result held longest is released and its owner told, and that withdrawal takes the mailbox slot of the next
// notice, whose own result then goes with its window. Two results of 101, and the owner read neither promise.
test.each([
	{ mode: "waiter", held: 0, withdrawn: 0 },
	{ mode: "session", held: 0, withdrawn: 0 },
	{ mode: "unread", held: mailboxCap - 1, withdrawn: 1 },
])(
	"an owner holds one result per notice it has not read, and no more than its mailbox keeps ($mode)",
	async ({ mode, held, withdrawn }) => {
		const retentionMs = 22_013;
		const notices = mailboxCap + 1;
		const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		const admits = vi.spyOn(live, "deliverIrcMessage");
		// A session that admits the notice reads it there; one that admits nothing leaves it to a waiting read or
		// to the mailbox.
		if (mode === "session") admits.mockResolvedValue("injected");
		else admits.mockRejectedValue(new Error("the owner admits nothing"));
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		const sent: Promise<void>[] = [];
		const settledSends: (() => void)[] = [];
		const withdrawals: string[] = [];
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			if (args[0].body.includes("no longer keeps its result")) withdrawals.push(args[0].body);
			const receipt = await send(...args);
			if (args[0].body.includes("keeps its result")) settledSends.shift()?.();
			return receipt;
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
						id: `cost-${n}`,
						agentId: "Child",
						ownerId,
						ownerConversation: { instanceId: "owner-conversation" },
					},
				);
				const job = manager.getJob(id)!;
				const ref = { id, registration: job.registration };
				refs.push(ref);
				const answered = Promise.withResolvers<void>();
				sent.push(answered.promise);
				settledSends.push(() => answered.resolve());
				const reading = mode === "waiter" ? bus.wait(ownerId, { from: "Child" }, 10_000) : Promise.resolve(null);
				const report = manager.claimResult(ref, {
					route: "report",
					instanceId: undefined,
					holdsEntry: undefined,
				});
				if (!report.won) throw new Error(`the report took no claim: ${report.reason}`);
				report.settle(false);
				await withTimeout(answered.promise, 10_000, `notice ${n} never left the bus`);
				if (mode === "waiter") {
					const read = await withTimeout(reading, 10_000, `notice ${n} reached no waiting read`);
					expect(read?.body).toContain("keeps its result");
				}
			}
			// Each send's own fate reaches the manager a turn after the bus answered it.
			await withTimeout(Promise.all(sent), 10_000, "a notice never left the bus");
			await nextTurn(actualTimer);
			expect(bus.unreadCount(ownerId)).toBe(mode === "unread" ? mailboxCap : 0);
			// A notice a reader took gives its row a window that starts at the read, so a read row has two.
			expect(timers.length).toBe(mode === "unread" ? notices : notices * 2);
			for (const fire of timers) fire();
			const viewer = { instanceId: "owner-conversation", holdsEntry: undefined };
			const readable = refs.filter(ref => manager.inspectResult(ref, viewer).visible);
			expect({
				readable: readable.length,
				rows: refs.filter(ref => manager.getJob(ref.id)).length,
				withdrawn: withdrawals.length,
			}).toEqual({ readable: held, rows: held, withdrawn });
		} finally {
			vi.restoreAllMocks();
			await manager.dispose();
		}
	},
	60_000,
);

test("a result two notices promise waits for the last of them", async () => {
	const retentionMs = 22_017;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const bus = IrcBus.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	// The owner admits nothing, so its mailbox keeps both notices until the cap drops them, oldest first.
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
	const fill = async (count: number): Promise<void> => {
		for (let n = 0; n < count; n++) {
			await bus.send({ from: "Filler", to: ownerId, body: `filler ${n}`, wakeRelay: true });
		}
	};
	try {
		const id = manager.publishCompleted(
			"task",
			"lost report",
			{ text: payload },
			{
				id: "two-notices",
				agentId: "Child",
				ownerId,
				ownerConversation: { instanceId: "owner-conversation" },
			},
		);
		const job = manager.getJob(id)!;
		const ref = { id, registration: job.registration };
		const viewer = { instanceId: "owner-conversation", holdsEntry: undefined };
		// Two reports of the same result are lost, so two notices promise it.
		for (const attempt of [1, 2]) {
			const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			if (!report.won) throw new Error(`report ${attempt} took no claim: ${report.reason}`);
			report.settle(false);
			await withTimeout(
				(async () => {
					while (kept < attempt) await nextTurn(actualTimer);
				})(),
				10_000,
				`notice ${attempt} was never kept`,
			);
		}
		await nextTurn(actualTimer);
		expect(bus.unreadCount(ownerId)).toBe(2);
		// The mailbox fills to its cap and drops the first notice alone.
		await fill(mailboxCap - 1);
		expect(bus.unreadCount(ownerId)).toBe(mailboxCap);
		const rowBeforeWindows = manager.getJob(id) !== undefined;
		const windows = timers.length;
		for (const fire of timers) fire();
		const afterFirst = manager.inspectResult(ref, viewer);
		const rowAfterFirst = manager.getJob(id) !== undefined;
		// One more message drops the second notice too, and nothing promises the result any more.
		await fill(1);
		const afterSecond = manager.inspectResult(ref, viewer);
		expect({
			windows,
			rowBeforeWindows,
			afterFirst: afterFirst.visible ? afterFirst.payload.text : afterFirst.reason,
			rowAfterFirst,
			afterSecond: afterSecond.visible ? afterSecond.payload.text : afterSecond.reason,
			rowAfterSecond: manager.getJob(id) !== undefined,
		}).toEqual({
			windows: 1,
			rowBeforeWindows: true,
			afterFirst: payload,
			rowAfterFirst: true,
			afterSecond: "gone",
			rowAfterSecond: false,
		});
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}, 60_000);

test("a notice whose fate arrives after the last window gets no window of its own", async () => {
	const retentionMs = 22_019;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const bus = IrcBus.global();
	const refused = Promise.withResolvers<string>();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		if (args[0].body.includes("keeps its result") && !receipt.kept) {
			refused.resolve(receipt.error ?? "no error");
		}
		return receipt;
	});
	const { timers, actualTimer } = captureRetentionWindows(retentionMs);
	try {
		const id = manager.publishCompleted(
			"task",
			"lost report",
			{ text: payload },
			{
				id: "late-fate",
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
		// The row's window runs out while the notice is still on its way: nobody holds the owner's name, so the
		// bus refuses it and no mailbox keeps a copy.
		expect(timers).toHaveLength(1);
		timers[0]!();
		expect(await withTimeout(refused.promise, 5_000, "the notice was never refused")).toContain(
			`Unknown agent "${ownerId}"`,
		);
		await nextTurn(actualTimer);
		const result = manager.inspectResult(ref, { instanceId: "owner-conversation", holdsEntry: undefined });
		expect({
			row: manager.getJob(id) !== undefined,
			result: result.visible ? result.payload.text : result.reason,
			windows: timers.length,
		}).toEqual({ row: false, result: "gone", windows: 1 });
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}, 30_000);
