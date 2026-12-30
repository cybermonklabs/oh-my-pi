/**
 * The owner's last word about a job is true. A budget burst withdraws two promised results while the second
 * promise still waits in the owner's admission: the withdrawal names the second job only once that promise is with
 * the owner or nowhere, so the last thing the owner reads about it is the withdrawal. And a withdrawal said before a
 * later job of the owner's takes the lost job's id names the lost job by its registration, which the later job never
 * shares, so a copy the owner reads after the reuse never calls the live job gone.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus, type IrcBusApi } from "../../src/irc/bus";
import { UNTOLD_LOSSES_MESSAGE_TYPE } from "../../src/irc/owner-report";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const sessions = useRouteRows({ name: "wake-withdrawal-order-rows" });
const owner = "OrderOwner";
const filler = "OrderFiller";
const child = "OrderChild";
const conversation = { instanceId: "order-conversation" };
const viewer = { ...conversation, holdsEntry: undefined };
const cap = 100;

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** Owners whose sessions admit nothing (each message waits in the mailbox); `stall` may hold an admission first. */
function setup(stall?: (body: string) => Promise<void> | undefined) {
	const bus = IrcBus.global();
	const manager = new AsyncJobManager({ retentionMs: 50_000, retainedArtifactsCleanupGraceMs: 0 });
	const reports: string[] = [];
	const warnings: { to: string; content: unknown }[] = [];
	for (const to of [owner, filler, MAIN_AGENT_ID]) {
		const { live } = sessions.session({ model: sessions.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
			if (to === owner) await stall?.(message.body);
			throw new Error("the owner admits nothing");
		});
		const emit = live.emitIrcRelayObservation.bind(live);
		vi.spyOn(live, "emitIrcRelayObservation").mockImplementation(record => {
			if (record.customType === UNTOLD_LOSSES_MESSAGE_TYPE) warnings.push({ to, content: record.content });
			emit(record);
		});
		AgentRegistry.global().register({ id: to, kind: "main", displayName: to, status: "idle", session: live });
	}
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const result = await send(...args);
		if (result.kept && args[0].to === owner && args[0].from === child) reports.push(args[0].body);
		return result;
	});
	return { bus, manager, reports, warnings };
}

async function settleTurns(turns = 1): Promise<void> {
	for (let turn = 0; turn < turns; turn++) {
		const next = Promise.withResolvers<void>();
		setImmediate(next.resolve);
		await next.promise;
	}
}

async function until(predicate: () => boolean, label: string): Promise<void> {
	for (let turn = 0; turn < 100 && !predicate(); turn++) await settleTurns();
	if (!predicate()) throw new Error(label);
}

function result(manager: AsyncJobManager, id: string, ownerId = owner, agentId = child) {
	manager.publishCompleted(
		"task",
		"order result",
		{ text: `payload ${id}` },
		{ id, ownerId, agentId, ownerConversation: conversation },
	);
	const row = manager.getJob(id);
	if (!row?.registration) throw new Error(`setup: no registered result ${id}`);
	return { id, registration: row.registration };
}

function lose(manager: AsyncJobManager, id: string, ownerId = owner, agentId = child) {
	const ref = result(manager, id, ownerId, agentId);
	const claim = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
	if (!claim.won) throw new Error(`setup: no report claim for ${id}: ${claim.reason}`);
	claim.settle(false);
	return ref;
}

function fill(manager: AsyncJobManager, count: number, prefix: string) {
	for (let n = 0; n < count; n++) lose(manager, `${prefix}-${n}`, filler, "OrderOverflow");
}

function readAll(bus: IrcBusApi, id = owner): string[] {
	const messages: string[] = [];
	for (let message = bus.take(id); message; message = bus.take(id)) messages.push(message.body);
	return messages;
}

function mentionsLoss(body: string, id: string): boolean {
	return body.includes(id) && body.includes("no longer keep");
}

/**
 * Two of the owner's results lose their reports; the second job's promise is held in the owner's admission with
 * `holdSecond`. A budget burst withdraws both while it is held; then the admission ends.
 */
async function burstBeforePromise(holdSecond: boolean) {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const { bus, manager, reports, warnings } = setup(body => {
		if (!holdSecond || !body.includes("Job order-second keeps its result")) return undefined;
		entered.resolve();
		return gate.promise;
	});
	try {
		const first = lose(manager, "order-first");
		await until(() => reports.some(body => body.includes("Job order-first keeps")), "setup: first promise");
		const second = lose(manager, "order-second");
		if (holdSecond) {
			await withTimeout(entered.promise, 5_000, "setup: the second promise never entered the admission");
		} else {
			await until(() => reports.some(body => body.includes("Job order-second keeps")), "setup: second promise");
		}
		fill(manager, cap - 1, "order-fill");
		await until(() => reports.some(body => mentionsLoss(body, first.id)), "setup: the first withdrawal");
		const early = readAll(bus);
		gate.resolve();
		if (holdSecond) {
			await until(() => reports.some(body => body.includes("Job order-second keeps")), "setup: held promise");
		}
		await settleTurns(10);
		const seen = [...early, ...readAll(bus)].filter(body => body.includes(second.id));
		return {
			secondGone: !manager.inspectResult(second, viewer).visible,
			lastIsWithdrawal: mentionsLoss(seen.at(-1) ?? "", second.id),
			warnings: warnings.length,
		};
	} finally {
		gate.resolve();
		await manager.dispose();
	}
}

test("a budget burst never names a loss before its promise is with the owner (stalled admission)", async () => {
	expect(await burstBeforePromise(true)).toEqual({ secondGone: true, lastIsWithdrawal: true, warnings: 0 });
});

test("a budget burst names both losses after promises the owner already has (control)", async () => {
	expect(await burstBeforePromise(false)).toEqual({ secondGone: true, lastIsWithdrawal: true, warnings: 0 });
});

/**
 * A result's first promise is dropped unread (a full mailbox), so its eviction owes the owner a withdrawal; a
 * second loss of the same result sends a second promise, held in the owner's admission with `holdSecond`. A budget
 * burst then withdraws the result: one withdrawal, after the second promise, and none said again by the eviction
 * that follows with nothing to wait for.
 */
async function burstAfterUnreadPromise(holdSecond: boolean) {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const promise = "Job order-unread keeps its result";
	let promises = 0;
	const { bus, manager, reports, warnings } = setup(body => {
		if (!body.includes(promise) || ++promises < 2 || !holdSecond) return undefined;
		entered.resolve();
		return gate.promise;
	});
	try {
		const ref = lose(manager, "order-unread");
		await until(() => reports.some(body => body.includes(promise)), "setup: first promise");
		for (let n = 0; n < cap; n++) await bus.send({ from: filler, to: owner, body: `filler ${n}` });
		expect(readAll(bus).some(body => body.includes(promise))).toBe(false);
		const claim = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
		if (!claim.won) throw new Error(`setup: no second report claim: ${claim.reason}`);
		claim.settle(false);
		if (holdSecond) {
			await withTimeout(entered.promise, 5_000, "setup: the second promise never entered the admission");
		} else {
			await until(() => reports.filter(body => body.includes(promise)).length === 2, "setup: second promise");
		}
		fill(manager, cap - 1, "order-unread-fill");
		await settleTurns(10);
		const early = readAll(bus);
		gate.resolve();
		if (holdSecond) {
			await until(() => reports.filter(body => body.includes(promise)).length === 2, "setup: held promise");
		}
		await settleTurns(10);
		const seen = [...early, ...readAll(bus)].filter(body => body.includes(ref.id));
		return {
			gone: !manager.inspectResult(ref, viewer).visible,
			lastIsWithdrawal: mentionsLoss(seen.at(-1) ?? "", ref.id),
			withdrawals: seen.filter(body => mentionsLoss(body, ref.id)).length,
			warnings: warnings.length,
		};
	} finally {
		gate.resolve();
		await manager.dispose();
	}
}

// If this regresses, the eviction after the budget's withdrawal says the withdrawal again with nothing to wait for:
// it replaces the entry that waits for the held promise, so the owner reads the withdrawal before that promise.
test("a budget burst after an unread promise was dropped names the loss only after the held promise", async () => {
	expect(await burstAfterUnreadPromise(true)).toEqual({
		gone: true,
		lastIsWithdrawal: true,
		withdrawals: 1,
		warnings: 0,
	});
});

test("a budget burst after an unread promise was dropped names the loss after a promise the owner has (control)", async () => {
	expect(await burstAfterUnreadPromise(false)).toEqual({
		gone: true,
		lastIsWithdrawal: true,
		withdrawals: 1,
		warnings: 0,
	});
});

/**
 * Two of the owner's results lose their reports; the second promise is held in the owner's admission while a budget
 * burst withdraws both, so the first withdrawal is said alone and waits unread. When the admission ends the second
 * loss is said too: its notice replaces the first, taking it back from the mailbox. With `retractThrows` that
 * take-back throws once.
 */
async function replaceAfterFailedRetract(retractThrows: boolean) {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const { bus, manager, reports, warnings } = setup(body => {
		if (!body.includes("Job order-retract-second keeps its result")) return undefined;
		entered.resolve();
		return gate.promise;
	});
	let retracts = 0;
	const retract = bus.retract.bind(bus);
	vi.spyOn(bus, "retract").mockImplementation((...args) => {
		retracts++;
		if (retractThrows && retracts === 1) throw new Error("the mailbox refused the take-back");
		return retract(...args);
	});
	try {
		const first = lose(manager, "order-retract-first");
		await until(() => reports.some(body => body.includes(`Job ${first.id} keeps`)), "setup: first promise");
		const second = lose(manager, "order-retract-second");
		await withTimeout(entered.promise, 5_000, "setup: the second promise never entered the admission");
		fill(manager, cap - 1, "order-retract-fill");
		await until(() => reports.some(body => mentionsLoss(body, first.id)), "setup: the first withdrawal");
		gate.resolve();
		await until(() => reports.some(body => body.includes(`Job ${second.id} keeps`)), "setup: held promise");
		await settleTurns(10);
		const seen = readAll(bus).filter(body => body.includes(second.id));
		return {
			retracted: retracts > 0,
			secondGone: !manager.inspectResult(second, viewer).visible,
			lastIsWithdrawal: mentionsLoss(seen.at(-1) ?? "", second.id),
			warnings: warnings.length,
		};
	} finally {
		gate.resolve();
		await manager.dispose();
	}
}

test("a withdrawal whose take-back of the notice before it throws is still sent", async () => {
	expect(await replaceAfterFailedRetract(true)).toEqual({
		retracted: true,
		secondGone: true,
		lastIsWithdrawal: true,
		warnings: 0,
	});
});

test("a withdrawal replaces the notice before it (control)", async () => {
	expect(await replaceAfterFailedRetract(false)).toEqual({
		retracted: true,
		secondGone: true,
		lastIsWithdrawal: true,
		warnings: 0,
	});
});

/**
 * The owner's withdrawal of `order-old-id` waits unread; then a job is published under the same id (`reuse`) or
 * under its own, and the owner reads its mailbox at once.
 */
async function readAfterPublish(reuse: boolean) {
	const { bus, manager, reports } = setup();
	try {
		const earlier = lose(manager, "order-old-id");
		await until(() => reports.some(body => body.includes("Job order-old-id keeps")), "setup: the promise");
		fill(manager, cap - 1, "order-id-fill");
		await until(() => reports.some(body => mentionsLoss(body, earlier.id)), "setup: the withdrawal");
		const live = result(manager, reuse ? earlier.id : "order-new-id");
		const notices = readAll(bus).filter(body => mentionsLoss(body, earlier.id));
		return {
			oldGone: !manager.inspectResult(earlier, viewer).visible,
			liveReadable: manager.inspectResult(live, viewer).visible,
			notices: notices.length,
			callsLiveGone: notices.some(body => body.includes(`Job ${live.id} no longer keeps its result`)),
			identifiesEarlier: notices.some(
				body =>
					body.includes(`registration ${earlier.registration}`) ||
					body.includes(`earlier job ${earlier.id} (not the job ${earlier.id} there is now)`),
			),
		};
	} finally {
		await manager.dispose();
	}
}

test("a withdrawal read after its job's id was taken again identifies the lost job", async () => {
	expect(await readAfterPublish(true)).toEqual({
		oldGone: true,
		liveReadable: true,
		notices: 1,
		callsLiveGone: false,
		identifiesEarlier: true,
	});
});

test("a withdrawal read after a job under another id was published names the lost job (control)", async () => {
	// No later job holds the id: any naming of it is true, so the identity is not asked here.
	const { identifiesEarlier: _, ...seen } = await readAfterPublish(false);
	expect(seen).toEqual({ oldGone: true, liveReadable: true, notices: 1, callsLiveGone: false });
});
