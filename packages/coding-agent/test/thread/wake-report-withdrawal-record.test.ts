/**
 * The one withdrawal notice a manager keeps for each owner. It names every result the manager withdrew from that
 * owner, from every child, and replaces only itself: taking it back for the next one is no mailbox drop. A mailbox
 * that drops it has it again, up to three times; after that the person sees a warning that names each job, and the
 * next delivery that reaches the owner has the notice again. The notice of a result that went with its row before
 * its report was lost is one of these.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { type RowSession, useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-withdrawal-record-rows" });
const ownerId = "ReportOwner";
const fillerOwner = "FillerOwner";
const mailboxCap = 100;
const budget = mailboxCap - 1;
const viewer = { instanceId: "owner-conversation", holdsEntry: undefined };
const reachedNoOwner = "A withdrawal of lost results reached no owner";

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

function loseReport(
	manager: AsyncJobManager,
	id: string,
	text: string,
	owner = ownerId,
	agentId = "Child",
): { id: string; registration: string | undefined } {
	const jobId = manager.publishCompleted(
		"task",
		"lost report",
		{ text },
		{ id, agentId, ownerId: owner, ownerConversation: { instanceId: "owner-conversation" } },
	);
	const job = manager.getJob(jobId)!;
	const ref = { id: jobId, registration: job.registration };
	const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
	if (!report.won) throw new Error(`the report of ${id} took no claim: ${report.reason}`);
	report.settle(false);
	return ref;
}

async function until(actualTimer: typeof setTimeout, done: () => boolean, what: string): Promise<void> {
	await withTimeout(
		(async () => {
			while (!done()) await nextTurn(actualTimer);
		})(),
		30_000,
		what,
	);
}

function takeAll(owner: string, from?: string): string[] {
	const bodies: string[] = [];
	for (;;) {
		const message = IrcBus.global().take(owner, from);
		if (!message) break;
		bodies.push(message.body);
	}
	return bodies;
}

function names(body: string, id: string): boolean {
	return new RegExp(`\\b${id}\\b`).test(body);
}

/** Owners that admit nothing: every message to them waits in their mailbox. Records what each mailbox kept. */
function ownersThatAdmitNothing(ids: string[]): {
	kept: { to: string; from: string; body: string }[];
	sessions: Map<string, RowSession["live"]>;
} {
	const registry = AgentRegistry.global();
	const sessions = new Map<string, RowSession["live"]>();
	for (const id of ids) {
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
		registry.register({ id, kind: "main", displayName: id, status: "idle", session: live });
		sessions.set(id, live);
	}
	const kept: { to: string; from: string; body: string }[] = [];
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		if (receipt.kept) kept.push({ to: args[0].to, from: args[0].from, body: args[0].body });
		return receipt;
	});
	return { kept, sessions };
}

/** `mailboxCap` ordinary messages from a peer: the owner's mailbox drops everything older. */
async function peerTraffic(sequence: number): Promise<void> {
	for (let n = 0; n < mailboxCap; n++) {
		const receipt = await IrcBus.global().send({ from: "Peer", to: ownerId, body: `traffic ${sequence} ${n}` });
		if (!receipt.kept) throw new Error(`setup: traffic ${sequence} ${n} was not kept in the recipient's mailbox`);
	}
}

function resultState(manager: AsyncJobManager, ref: { id: string; registration: string | undefined }): string {
	const inspected = manager.inspectResult(ref, viewer);
	return inspected.visible ? "readable" : inspected.reason;
}

/** How many times the manager logged that a withdrawal reached no owner, as `error` (a spy on `logger.error`) saw. */
function reachedNoOwnerErrors(error: { mock: { calls: readonly (readonly unknown[])[] } }): number {
	return error.mock.calls.filter(([text]) => String(text).startsWith(reachedNoOwner)).length;
}

/**
 * The budget withdraws `first-rec` (and, with `addSecond`, then `second-rec` of the same child, which replaces the
 * first notice); then `drops` mailbox overflows each drop the notice the owner has, with time between them for the
 * notice to go again.
 */
async function replacementThenDrop(addSecond: boolean, drops = 1) {
	const manager = new AsyncJobManager({ retentionMs: 45_000, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = ownersThatAdmitNothing([ownerId, fillerOwner]);
	const error = vi.spyOn(logger, "error");
	const actualTimer = globalThis.setTimeout;
	const withdrawals = () =>
		kept.filter(k => k.to === ownerId && k.from === "Child" && k.body.includes("no longer keep"));
	try {
		const first = loseReport(manager, "first-rec", "first");
		const second = addSecond ? loseReport(manager, "second-rec", "second") : undefined;
		await until(
			actualTimer,
			() => kept.filter(k => k.to === ownerId && k.from === "Child").length === (addSecond ? 2 : 1),
			"setup: original promises were never kept",
		);
		for (let n = 0; n < budget - Number(addSecond); n++) {
			loseReport(manager, `rec-fill-${n}`, "filler", fillerOwner, "Filler");
		}
		await until(
			actualTimer,
			() => withdrawals().some(k => names(k.body, first.id)),
			"setup: first withdrawal was never kept",
		);
		if (second) {
			loseReport(manager, "rec-final-fill", "filler", fillerOwner, "Filler");
			await until(
				actualTimer,
				() => withdrawals().some(k => names(k.body, second.id)),
				"setup: replacement withdrawal was never kept",
			);
		}
		for (let n = 0; n < 5; n++) await nextTurn(actualTimer);
		const beforeTraffic = withdrawals().length;
		const errorsBeforeTraffic = reachedNoOwnerErrors(error);
		for (let drop = 1; drop <= drops; drop++) {
			await peerTraffic(drop);
			for (let n = 0; n < 5; n++) await nextTurn(actualTimer);
		}
		const unread = takeAll(ownerId, "Child");
		const isNamed = (id: string) => unread.some(body => body.includes("no longer keep") && names(body, id));
		return {
			beforeTraffic,
			errorsBeforeTraffic,
			firstState: resultState(manager, first),
			firstNamed: isNamed(first.id),
			secondState: second ? resultState(manager, second) : null,
			secondNamed: second ? isNamed(second.id) : null,
			sendsAfterTraffic: withdrawals().length,
			errorsAfterTraffic: reachedNoOwnerErrors(error),
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("replacing an unread withdrawal keeps every resend for a real mailbox drop", async () => {
	expect(await replacementThenDrop(true)).toEqual({
		beforeTraffic: 2,
		errorsBeforeTraffic: 0,
		firstState: "gone",
		firstNamed: true,
		secondState: "gone",
		secondNamed: true,
		sendsAfterTraffic: 3,
		errorsAfterTraffic: 0,
	});
}, 60_000);

test("a single withdrawal is said again after one real mailbox drop (control)", async () => {
	expect(await replacementThenDrop(false)).toEqual({
		beforeTraffic: 1,
		errorsBeforeTraffic: 0,
		firstState: "gone",
		firstNamed: true,
		secondState: null,
		secondNamed: null,
		sendsAfterTraffic: 2,
		errorsAfterTraffic: 0,
	});
}, 60_000);

test("replacing an unread withdrawal leaves all three resends for three real mailbox drops", async () => {
	expect(await replacementThenDrop(true, 3)).toEqual({
		beforeTraffic: 2,
		errorsBeforeTraffic: 0,
		firstState: "gone",
		firstNamed: true,
		secondState: "gone",
		secondNamed: true,
		sendsAfterTraffic: 5,
		errorsAfterTraffic: 0,
	});
}, 60_000);

test("a single withdrawal is said again after each of three real mailbox drops (control)", async () => {
	expect(await replacementThenDrop(false, 3)).toEqual({
		beforeTraffic: 1,
		errorsBeforeTraffic: 0,
		firstState: "gone",
		firstNamed: true,
		secondState: null,
		secondNamed: null,
		sendsAfterTraffic: 4,
		errorsAfterTraffic: 0,
	});
}, 60_000);

/**
 * `held-y` and `held-z` go to the owner under the budget, one after the other: both of `Child`, or `held-z` of
 * `OtherChild` (`sameChild` false). Then `flood` ordinary messages reach the owner.
 */
async function twoWithdrawals(sameChild: boolean, flood: number) {
	const retentionMs = 24_071;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = ownersThatAdmitNothing([ownerId, fillerOwner]);
	const { actualTimer } = captureRetentionWindows(retentionMs);
	const error = vi.spyOn(logger, "error");
	try {
		const y = loseReport(manager, "held-y", "JZ-Y");
		const z = loseReport(manager, "held-z", "JZ-Z", ownerId, sameChild ? "Child" : "OtherChild");
		await until(
			actualTimer,
			() => kept.filter(k => k.to === ownerId && k.body.includes("keeps its result")).length >= 2,
			"setup: the two promises were never kept",
		);
		for (let n = 0; n < budget - 1; n++) loseReport(manager, `fill-${n}`, `JZ-F${n}`, fillerOwner, "Filler");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, "held-y") && k.body.includes("no longer keep")),
			"setup: the withdrawal of held-y was never kept",
		);
		loseReport(manager, `fill-${budget - 1}`, "JZ-LAST", fillerOwner, "Filler");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, "held-z") && k.body.includes("no longer keep")),
			"setup: the withdrawal of held-z was never kept",
		);
		for (let n = 0; n < 20; n++) await nextTurn(actualTimer);
		const errorsBeforeFlood = reachedNoOwnerErrors(error);
		for (let n = 0; n < flood; n++) {
			await IrcBus.global().send({ from: "Peer", to: ownerId, body: `peer message ${n}` });
		}
		for (let n = 0; n < 20; n++) await nextTurn(actualTimer);
		const withdrawals = takeAll(ownerId).filter(body => body.includes("no longer keep"));
		return {
			y: withdrawals.some(body => names(body, "held-y")) || manager.inspectResult(y, viewer).visible,
			z: withdrawals.some(body => names(body, "held-z")) || manager.inspectResult(z, viewer).visible,
			errorsBeforeFlood,
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("two withdrawals of one child, then a full mailbox: both jobs are still named or readable", async () => {
	expect(await twoWithdrawals(true, mailboxCap)).toEqual({ y: true, z: true, errorsBeforeFlood: 0 });
}, 120_000);

test("withdrawals of two children, then a full mailbox: both jobs are still named or readable (control)", async () => {
	expect(await twoWithdrawals(false, mailboxCap)).toEqual({ y: true, z: true, errorsBeforeFlood: 0 });
}, 120_000);

test("a second withdrawal of one child logs no undelivered withdrawal while nothing was dropped", async () => {
	expect(await twoWithdrawals(true, 0)).toEqual({ y: true, z: true, errorsBeforeFlood: 0 });
}, 120_000);

test("withdrawals of two children log no undelivered withdrawal while nothing was dropped (control)", async () => {
	expect(await twoWithdrawals(false, 0)).toEqual({ y: true, z: true, errorsBeforeFlood: 0 });
}, 120_000);

/**
 * The budget withdraws `jz-exhausted`, and `drops` mailbox overflows follow, each after the notice that the one
 * before it left in the mailbox. Then a result of another job of the owner's reaches it through its delivery sink.
 */
async function exhaustThenReach(drops: number) {
	const manager = new AsyncJobManager({ retentionMs: 45_000, retainedArtifactsCleanupGraceMs: 0 });
	const { kept, sessions } = ownersThatAdmitNothing([ownerId, fillerOwner]);
	const shown = vi.spyOn(sessions.get(ownerId)!, "emitIrcRelayObservation");
	const error = vi.spyOn(logger, "error");
	const actualTimer = globalThis.setTimeout;
	const count = () =>
		kept.filter(k => k.to === ownerId && names(k.body, "jz-exhausted") && k.body.includes("no longer keep")).length;
	try {
		const ref = loseReport(manager, "jz-exhausted", "result to withdraw");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, ref.id)),
			"setup: original promise was never kept",
		);
		for (let n = 0; n < budget; n++) loseReport(manager, `jz-exhaust-fill-${n}`, "filler", fillerOwner, "Filler");
		await until(actualTimer, () => count() === 1, "setup: initial withdrawal was never kept");
		for (let drop = 1; drop <= drops; drop++) {
			await peerTraffic(drop);
			if (drop < 4)
				await until(actualTimer, () => count() === drop + 1, `setup: resend ${drop} never entered mailbox`);
		}
		for (let n = 0; n < 5; n++) await nextTurn(actualTimer);
		const warnedNamesIt = shown.mock.calls.some(([record]) => {
			const text = typeof record.content === "string" ? record.content : JSON.stringify(record.content);
			return record.display === true && names(text, "jz-exhausted") && text.includes("no longer keep");
		});
		const errors = reachedNoOwnerErrors(error);
		const reached = Promise.withResolvers<void>();
		const release = manager.registerDeliverySink(ownerId, jobId => {
			if (jobId === "jz-later") reached.resolve();
		});
		try {
			manager.publishCompleted(
				"task",
				"a later job",
				{ text: "later result" },
				{ id: "jz-later", agentId: "Other", ownerId },
			);
			await withTimeout(reached.promise, 10_000, "setup: the later result never reached the owner's sink");
			for (let n = 0; n < 10; n++) await nextTurn(actualTimer);
		} finally {
			release();
		}
		const unread = takeAll(ownerId);
		return {
			sent: count(),
			result: resultState(manager, ref),
			warnedNamesIt,
			errors,
			ownerTold: unread.some(body => body.includes("no longer keep") && names(body, ref.id)),
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("after every resend is dropped the person is warned and the next delivery that reaches the owner tells it", async () => {
	expect(await exhaustThenReach(4)).toEqual({
		sent: 5,
		result: "gone",
		warnedNamesIt: true,
		errors: 1,
		ownerTold: true,
	});
}, 60_000);

test("the third resend the mailbox keeps is the owner's word, with no warning (control)", async () => {
	expect(await exhaustThenReach(3)).toEqual({
		sent: 4,
		result: "gone",
		warnedNamesIt: false,
		errors: 0,
		ownerTold: true,
	});
}, 60_000);

/** `mailboxCap * 2 + 5` lost results of one owner at once, from as many children or from one. */
async function oneManagerBurst(distinctChildren: boolean): Promise<string[]> {
	const manager = new AsyncJobManager({ retentionMs: 45_000, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = ownersThatAdmitNothing([ownerId]);
	const actualTimer = globalThis.setTimeout;
	try {
		const count = mailboxCap * 2 + 5;
		const refs = Array.from({ length: count }, (_, n) =>
			loseReport(manager, `jz-burst-${n}`, "burst result", ownerId, distinctChildren ? `Child-${n}` : "Child"),
		);
		const withdrawals = () => kept.filter(k => k.to === ownerId && k.body.includes("no longer keep"));
		await until(
			actualTimer,
			() => [refs[0]!, refs[count - budget - 1]!].every(ref => withdrawals().some(k => names(k.body, ref.id))),
			"setup: both ends of the withdrawn range never entered the mailbox",
		);
		for (let n = 0; n < 10; n++) await nextTurn(actualTimer);
		const unread = takeAll(ownerId);
		const visible = new Set(refs.filter(ref => manager.inspectResult(ref, viewer).visible).map(ref => ref.id));
		const named = new Set(
			refs
				.filter(ref => unread.some(body => body.includes("no longer keep") && names(body, ref.id)))
				.map(ref => ref.id),
		);
		return refs.filter(ref => !visible.has(ref.id) && !named.has(ref.id)).map(ref => ref.id);
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("one manager's losses from many children leave each result readable or named", async () => {
	expect(await oneManagerBurst(true)).toEqual([]);
}, 60_000);

test("one manager's losses from one child leave each result readable or named (control)", async () => {
	expect(await oneManagerBurst(false)).toEqual([]);
}, 60_000);

/**
 * A row's retention ends while its report is out, a job of another owner takes its id, and then the report is lost:
 * the owner is told the result went with the row. `later` ordinary messages follow that notice.
 */
async function standaloneWarning(later: number) {
	const retentionMs = 45_000;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = ownersThatAdmitNothing([ownerId, fillerOwner]);
	const { timers, actualTimer } = captureRetentionWindows(retentionMs);
	try {
		const id = manager.publishCompleted(
			"task",
			"lost report",
			{ text: "old result" },
			{ id: "jz-standalone", agentId: "Child", ownerId, ownerConversation: { instanceId: "owner-conversation" } },
		);
		const old = { id, registration: manager.getJob(id)?.registration };
		const report = manager.claimResult(old, { route: "report", instanceId: undefined, holdsEntry: undefined });
		if (!report.won) throw new Error(`setup: report claim was refused: ${report.reason}`);
		if (timers.length !== 1) throw new Error(`setup: expected one retention window, saw ${timers.length}`);
		timers[0]!();
		if (manager.getJob(id)) throw new Error("setup: old row did not expire with its report still pending");
		manager.publishCompleted(
			"task",
			"new registration",
			{ text: "different result" },
			{ id, agentId: "NewChild", ownerId: fillerOwner },
		);
		report.settle(false);
		const lostText = `Job ${id} (registration ${old.registration}) no longer keeps its result`;
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && k.body.includes(lostText)),
			"setup: the standalone warning never entered the owner's mailbox",
		);
		for (let n = 0; n < later; n++) {
			const receipt = await IrcBus.global().send({ from: "Peer", to: ownerId, body: `later message ${n}` });
			if (!receipt.kept) throw new Error(`setup: traffic ${n} was not kept`);
		}
		for (let n = 0; n < 5; n++) await nextTurn(actualTimer);
		return {
			namesLostJob: takeAll(ownerId).some(body => body.includes(lostText)),
			oldResult: resultState(manager, old),
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("the notice of a result that went with its row survives a first mailbox overflow", async () => {
	expect(await standaloneWarning(mailboxCap)).toEqual({ namesLostJob: true, oldResult: "gone" });
}, 60_000);

test("the notice of a result that went with its row stays when later traffic fits (control)", async () => {
	expect(await standaloneWarning(mailboxCap / 2)).toEqual({ namesLostJob: true, oldResult: "gone" });
}, 60_000);
