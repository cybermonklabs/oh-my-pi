/**
 * A notice of a lost report holds the name of its row, never the row: an admission that keeps a notice waiting
 * keeps no evicted result alive. The row that stands is the control, and the case where the notice is taken back
 * before any admission shows what the measurement can and cannot see.
 */

import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-reachability-rows" });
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

// The job's own notice is inside the admission when the budget evicts it. Lost in one synchronous batch instead,
// the budget takes the job before its notice is sent, the notice is cancelled, and no admission holds anything.
test.each([true])(
	"an evicted job whose own notice is inside the owner's admission is not kept alive by it (wait for admission: %s)",
	async waitForAdmission => {
		const retentionMs = 24_029;
		const notices = mailboxCap + 2;
		const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
		const registry = AgentRegistry.global();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		const firstAdmission = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let firstPending = false;
		let admissions = 0;
		vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
			if (message.body.includes("no longer keep")) throw new Error("the owner admits no withdrawal");
			admissions++;
			const first = message.body.includes("Job weak-0 keeps its result:");
			if (first) {
				firstPending = true;
				firstAdmission.resolve();
			}
			await resume.promise;
			if (first) firstPending = false;
			throw new Error("the owner admits nothing after all");
		});
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		const { actualTimer } = captureRetentionWindows(retentionMs);
		try {
			let evicted: WeakRef<object> | undefined;
			let retained: WeakRef<object> | undefined;
			const publish = (n: number) => {
				loseReport(manager, `weak-${n}`, `${payload}-${n}`);
				const row = manager.getJob(`weak-${n}`);
				if (n === 0 && row) evicted = new WeakRef(row);
				if (n === notices - 1 && row) retained = new WeakRef(row);
			};
			publish(0);
			if (waitForAdmission) await withTimeout(firstAdmission.promise, 5_000, "the exact promise never started");
			for (let n = 1; n < notices; n++) publish(n);
			await withTimeout(
				(async () => {
					while (admissions < budget) await nextTurn(actualTimer);
				})(),
				5_000,
				"no promise admissions",
			);
			expect(evicted).toBeDefined();
			expect(retained).toBeDefined();
			expect(manager.getJob("weak-0")).toBeUndefined();
			for (let round = 0; round < 12; round++) {
				Bun.gc(true);
				await nextTurn(actualTimer);
			}
			const observed = {
				firstPending,
				evicted: evicted!.deref() !== undefined,
				retained: retained!.deref() !== undefined,
			};
			expect(observed).toEqual({ firstPending: true, evicted: false, retained: true });
		} finally {
			resume.resolve();
			await nextTurn(actualTimer);
			vi.restoreAllMocks();
			await manager.dispose();
		}
	},
	30_000,
);

async function until(actualTimer: typeof setTimeout, done: () => boolean, what: string): Promise<void> {
	await withTimeout(
		(async () => {
			while (!done()) await nextTurn(actualTimer);
		})(),
		30_000,
		what,
	);
}

function names(body: string, id: string): boolean {
	return new RegExp(`\\b${id}\\b`).test(body);
}

/** Reachability scenario. `firstAlone`: the oldest loss reaches the owner's admission before the rest are lost. */
async function reachability(firstAlone: boolean): Promise<{
	weak0Admitted: boolean;
	evictedAlive: boolean;
	liveAlive: boolean;
	evictedGone: boolean;
}> {
	const retentionMs = 24_037;
	const notices = mailboxCap + 2;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	const stalled: (() => void)[] = [];
	const admitted: string[] = [];
	vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
		if (message.body.includes("no longer keep")) throw new Error("the owner admits no withdrawal");
		admitted.push(message.body);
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
		const lose = (n: number): void => {
			loseReport(manager, `weak-${n}`, `${payload}-${n}`);
			const row = manager.getJob(`weak-${n}`);
			if (n === 0 && row) evicted = new WeakRef(row);
			if (n === notices - 1 && row) live1 = new WeakRef(row);
		};
		let first = 0;
		if (firstAlone) {
			lose(0);
			first = 1;
			await until(actualTimer, () => stalled.length >= 1, "the first notice never reached the admission");
		}
		for (let n = first; n < notices; n++) lose(n);
		// Every notice that went out: the held results, and the first one when it went out alone.
		await until(
			actualTimer,
			() => stalled.length >= budget + (firstAlone ? 1 : 0),
			"the promises never reached the owner's admission",
		);
		const evictedGone = manager.getJob("weak-0") === undefined;
		for (let round = 0; round < 12; round++) {
			Bun.gc(true);
			await nextTurn(actualTimer);
		}
		return {
			weak0Admitted: admitted.some(body => names(body, "weak-0")),
			evictedAlive: evicted?.deref() !== undefined,
			liveAlive: live1?.deref() !== undefined,
			evictedGone,
		};
	} finally {
		for (const resume of stalled) resume();
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a notice inside the owner's admission keeps no evicted result alive, and the row that stands is kept", async () => {
	const seen = await reachability(true);
	expect(seen).toEqual({ weak0Admitted: true, evictedAlive: false, liveAlive: true, evictedGone: true });
}, 120_000);
