/**
 * A withdrawal and a job id used again. The owner's withdrawal record keeps each result under its own registration:
 * reading a notice forgets what that notice named and nothing else, so a later registration under the same id that
 * went after it is still said. The notice never says that the job the owner can wait for now lost its result: an
 * earlier registration of that id is "an earlier job".
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-withdrawal-reuse-rows" });
const ownerId = "ReportOwner";
const fillerOwner = "FillerOwner";
const mailboxCap = 100;
const budget = mailboxCap - 1;
const viewer = { instanceId: "owner-conversation", holdsEntry: undefined };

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

/** Whether `body` says that the job under `id` now lost its result: it names `id` other than as an earlier job. */
function callsGone(body: string, id: string): boolean {
	return names(body.replaceAll(`not the job ${id} there is now`, "").replaceAll(`earlier job ${id}`, ""), id);
}

/** Whether `body` names an earlier registration of `id` as one. */
function namesEarlier(body: string, id: string): boolean {
	return body.includes(`earlier job ${id}`);
}

/**
 * Owners whose session admits nothing (each message waits in the mailbox); `stall` may hold one admission first.
 * Records what each mailbox kept.
 */
function owners(
	ids: string[],
	stall?: (body: string) => Promise<void> | undefined,
): { kept: { to: string; from: string; body: string }[] } {
	const registry = AgentRegistry.global();
	for (const id of ids) {
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
			const wait = stall?.(message.body);
			if (wait) await wait;
			throw new Error("the owner admits nothing");
		});
		registry.register({ id, kind: "main", displayName: id, status: "idle", session: live });
	}
	const kept: { to: string; from: string; body: string }[] = [];
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		if (receipt.kept) kept.push({ to: args[0].to, from: args[0].from, body: args[0].body });
		return receipt;
	});
	return { kept };
}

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

/**
 * The budget withdraws `jz-reused` (with `readFirst`, the owner reads that withdrawal). A later job of the owner's
 * takes the id, `jz-other` loses its report, a mailbox overflow drops what the owner has, and `jz-other`'s window
 * ends: the next withdrawal names `jz-other`, beside the earlier `jz-reused` where the owner never read it.
 */
async function reuseBeforeNextWithdrawal(readFirst: boolean) {
	const manager = new AsyncJobManager({ retentionMs: 45_000, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = owners([ownerId, fillerOwner]);
	const { timers, actualTimer } = captureRetentionWindows(45_000);
	const withdrawals = () =>
		kept.filter(k => k.to === ownerId && k.from === "Child" && k.body.includes("no longer keep"));
	try {
		const first = loseReport(manager, "jz-reused", "original result");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, first.id)),
			"setup: first promise was never kept",
		);
		for (let n = 0; n < budget; n++) loseReport(manager, `jz-reuse-fill-${n}`, "filler", fillerOwner, "Filler");
		await until(
			actualTimer,
			() => withdrawals().some(k => names(k.body, first.id)),
			"setup: first withdrawal was never kept",
		);
		if (
			readFirst &&
			!takeAll(ownerId, "Child").some(body => body.includes("no longer keep") && names(body, first.id))
		) {
			throw new Error("setup: control did not take the first withdrawal");
		}
		const id = manager.publishCompleted(
			"task",
			"later registration",
			{ text: "new result" },
			{ id: first.id, ownerId, agentId: "Child", ownerConversation: { instanceId: "owner-conversation" } },
		);
		const live = { id, registration: manager.getJob(id)?.registration };
		if (live.registration === first.registration) throw new Error("setup: published registration was not replaced");
		const before = timers.length;
		const other = loseReport(manager, "jz-other", "other result");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, other.id)),
			"setup: second promise was never kept",
		);
		await peerTraffic(1);
		for (const fire of timers.slice(before)) fire();
		await until(
			actualTimer,
			() => withdrawals().some(k => names(k.body, other.id)),
			"setup: next withdrawal was never kept",
		);
		for (let n = 0; n < 5; n++) await nextTurn(actualTimer);
		const unread = takeAll(ownerId, "Child").filter(body => body.includes("no longer keep"));
		return {
			original: resultState(manager, first),
			current: resultState(manager, live),
			otherNamed: unread.some(body => names(body, other.id)),
			callsLiveGone: unread.some(body => callsGone(body, live.id)),
			earlierNamed: unread.some(body => namesEarlier(body, first.id)),
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a withdrawal names an unread earlier registration apart from its readable successor", async () => {
	expect(await reuseBeforeNextWithdrawal(false)).toEqual({
		original: "gone",
		current: "readable",
		otherNamed: true,
		callsLiveGone: false,
		earlierNamed: true,
	});
}, 60_000);

test("a withdrawal the owner already read leaves the readable successor unnamed (control)", async () => {
	expect(await reuseBeforeNextWithdrawal(true)).toEqual({
		original: "gone",
		current: "readable",
		otherNamed: true,
		callsLiveGone: false,
		earlierNamed: false,
	});
}, 60_000);

/**
 * `first-x` of Child is withdrawn under the budget (W1). With `readFirst`, the owner reads Child's messages (W1
 * among them). The filler owner reads its promises, so their holds end. `second-y`, also Child's, loses its report,
 * a live job takes the id `first-x`, and the budget withdraws `second-y`.
 */
async function liveReuse(readFirst: boolean) {
	const retentionMs = 24_081;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = owners([ownerId, fillerOwner]);
	const { actualTimer } = captureRetentionWindows(retentionMs);
	try {
		loseReport(manager, "first-x", "JZ-X");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && k.body.includes("Job first-x keeps its result")),
			"setup: the first-x promise was never kept",
		);
		const withdrawals = (): string[] =>
			kept.filter(k => k.to === ownerId && k.body.includes("no longer keep")).map(k => k.body);
		for (let n = 0; n < budget; n++) loseReport(manager, `fill-${n}`, `JZ-F${n}`, fillerOwner, "Filler");
		await until(actualTimer, () => withdrawals().length >= 1, "setup: W1 was never kept");
		if (readFirst && !takeAll(ownerId, "Child").some(body => body.includes("no longer keep"))) {
			throw new Error("setup: W1 was not read");
		}
		const fillerRead = takeAll(fillerOwner).length;
		if (fillerRead < budget) throw new Error(`setup: the filler owner read only ${fillerRead} notices`);
		loseReport(manager, "second-y", "JZ-Y");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && k.body.includes("Job second-y keeps its result")),
			"setup: the second-y promise was never kept",
		);
		const liveId = manager.publishCompleted(
			"task",
			"a later live job under the same id",
			{ text: "JZ-LIVE" },
			{ id: "first-x", agentId: "Child", ownerId, ownerConversation: { instanceId: "owner-conversation" } },
		);
		const liveRef = { id: liveId, registration: manager.getJob(liveId)?.registration };
		for (let n = 0; n < budget; n++) loseReport(manager, `fill2-${n}`, `JZ-G${n}`, fillerOwner, "Filler");
		await until(
			actualTimer,
			() => withdrawals().some(body => names(body, "second-y")),
			"setup: the withdrawal of second-y was never kept",
		);
		for (let n = 0; n < 20; n++) await nextTurn(actualTimer);
		const last =
			takeAll(ownerId)
				.filter(body => body.includes("no longer keep"))
				.at(-1) ?? "";
		return {
			liveVisible: manager.inspectResult(liveRef, viewer).visible,
			lastNamesY: names(last, "second-y"),
			callsLiveGone: callsGone(last, "first-x"),
			earlierNamed: namesEarlier(last, "first-x"),
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a later withdrawal never calls a live job under a reused id gone while the earlier one is unread", async () => {
	expect(await liveReuse(false)).toEqual({
		liveVisible: true,
		lastNamesY: true,
		callsLiveGone: false,
		earlierNamed: true,
	});
}, 120_000);

test("a later withdrawal after the owner read the earlier one names only the new job (control)", async () => {
	expect(await liveReuse(true)).toEqual({
		liveVisible: true,
		lastNamesY: true,
		callsLiveGone: false,
		earlierNamed: false,
	});
}, 120_000);

/**
 * The first withdrawal of `jz-race-id` waits at the bus with its words fixed. Meanwhile a later job (under the same
 * id with `reuse`, else under its own) loses its report, a mailbox overflow drops its promise, and its window ends.
 * Then the first withdrawal goes, and the owner reads it at once.
 */
async function readOldAfterNewLoss(reuse: boolean) {
	const manager = new AsyncJobManager({ retentionMs: 45_000, retainedArtifactsCleanupGraceMs: 0 });
	const { timers, actualTimer } = captureRetentionWindows(45_000);
	const firstId = "jz-race-id";
	const secondId = reuse ? firstId : "jz-race-distinct";
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const readOld = Promise.withResolvers<string | undefined>();
	for (const id of [ownerId, fillerOwner]) {
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
		AgentRegistry.global().register({ id, kind: "main", displayName: id, status: "idle", session: live });
	}
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	const kept: string[] = [];
	let gated = false;
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const target = args[0].to === ownerId && args[0].from === "Child";
		const waitHere =
			target &&
			!gated &&
			new RegExp(`Job ${firstId} \\(registration [^)]+\\) no longer keeps its result`).test(args[0].body);
		if (waitHere) {
			gated = true;
			entered.resolve();
			await gate.promise;
		}
		const receipt = await send(...args);
		if (target && receipt.kept) kept.push(args[0].body);
		if (waitHere) readOld.resolve(bus.take(ownerId, "Child")?.body);
		return receipt;
	});
	try {
		const first = loseReport(manager, firstId, "first registration");
		await until(
			actualTimer,
			() => kept.some(body => body.includes(`Job ${firstId} keeps its result`)),
			"setup: first promise was never kept",
		);
		for (let n = 0; n < budget; n++) loseReport(manager, `jz-race-fill-${n}`, "filler", fillerOwner, "Filler");
		await withTimeout(entered.promise, 5_000, "setup: the first withdrawal never reached send");
		const before = timers.length;
		const second = loseReport(manager, secondId, "second registration");
		if (second.registration === first.registration) throw new Error("setup: the second job lacks a new registration");
		await until(
			actualTimer,
			() => kept.filter(body => body.includes("keeps its result") && !body.includes("no longer")).length === 2,
			"setup: second promise was never kept",
		);
		await peerTraffic(1);
		for (const fire of timers.slice(before)) fire();
		const laterRow = resultState(manager, second);
		gate.resolve();
		const firstRead = await withTimeout(
			readOld.promise,
			5_000,
			"setup: the owner failed to take the first withdrawal",
		);
		if (!firstRead?.includes(`Job ${firstId} (registration ${first.registration}) no longer keeps its result`)) {
			throw new Error(`setup: the owner took ${firstRead}`);
		}
		for (let n = 0; n < 10; n++) await nextTurn(actualTimer);
		const unread = takeAll(ownerId, "Child");
		return {
			laterRow,
			laterWithdrawal: unread.some(body => body.includes("no longer keep") && names(body, secondId)),
		};
	} finally {
		gate.resolve();
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("reading one registration's withdrawal leaves a later unread loss of the same id to be said", async () => {
	expect(await readOldAfterNewLoss(true)).toEqual({ laterRow: "gone", laterWithdrawal: true });
}, 60_000);

test("reading the first withdrawal leaves a later loss under its own id to be said (control)", async () => {
	expect(await readOldAfterNewLoss(false)).toEqual({ laterRow: "gone", laterWithdrawal: true });
}, 60_000);

/**
 * `reuse-x` (first registration) is withdrawn under the budget and its withdrawal waits unread. The fillers are read,
 * so their holds end. A second job (`secondId`) loses its report; its promise stalls in the owner's admission; the
 * budget withdraws it. The owner reads Child's messages (the first withdrawal among them), then the admission ends.
 */
async function reuseScenario(secondId: string) {
	const retentionMs = 24_073;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	let stallArmed = false;
	let stallStarted = false;
	const resume = Promise.withResolvers<void>();
	const { kept } = owners([ownerId, fillerOwner], body => {
		if (!stallArmed || !body.includes(`Job ${secondId} keeps its result`)) return undefined;
		stallArmed = false;
		stallStarted = true;
		return resume.promise;
	});
	const { actualTimer } = captureRetentionWindows(retentionMs);
	try {
		const first = loseReport(manager, "reuse-x", "JZ-X1");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && k.body.includes("Job reuse-x keeps its result")),
			"setup: the first promise of reuse-x was never kept",
		);
		for (let n = 0; n < budget; n++) loseReport(manager, `fill-${n}`, `JZ-F${n}`, fillerOwner, "Filler");
		await until(
			actualTimer,
			() =>
				kept.some(
					k =>
						k.to === ownerId &&
						k.body.includes(`Job reuse-x (registration ${first.registration}) no longer keeps its result`),
				),
			"setup: the withdrawal of reuse-x was never kept",
		);
		if (manager.getJob("reuse-x") !== undefined) throw new Error("setup: reuse-x (first) was not evicted");
		// The filler owner reads its promises: their holds end, so the next held result is the oldest.
		const fillerRead = takeAll(fillerOwner).length;
		if (fillerRead < budget) throw new Error(`setup: the filler owner read only ${fillerRead} notices`);
		stallArmed = true;
		const second = loseReport(manager, secondId, "JZ-X2");
		await until(actualTimer, () => stallStarted, "setup: the second promise never reached the admission");
		for (let n = 0; n < budget; n++) loseReport(manager, `fill2-${n}`, `JZ-G${n}`, fillerOwner, "Filler");
		await nextTurn(actualTimer);
		const secondEvicted = manager.getJob(secondId) === undefined;
		// The owner reads what Child sent it so far: the first promise and the first withdrawal.
		// It names the first registration by its registration, or as the earlier job once a later reuse-x stands.
		const readFirstWithdrawal = takeAll(ownerId, "Child").some(
			body =>
				body.includes("no longer keep") &&
				(body.includes(`registration ${first.registration}`) ||
					body.includes("earlier job reuse-x (not the job reuse-x there is now)")),
		);
		resume.resolve();
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && k.body.includes(`Job ${secondId} keeps its result`)),
			"setup: the second promise was never kept",
		);
		for (let n = 0; n < 20; n++) await nextTurn(actualTimer);
		const later = takeAll(ownerId);
		return {
			secondEvicted,
			readFirstWithdrawal,
			toldOrReadable:
				later.some(body => body.includes("no longer keep") && names(body, secondId)) ||
				manager.inspectResult(second, viewer).visible,
		};
	} finally {
		resume.resolve();
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a read of an earlier withdrawal of reuse-x leaves the later reuse-x's withdrawal to be said", async () => {
	expect(await reuseScenario("reuse-x")).toEqual({
		secondEvicted: true,
		readFirstWithdrawal: true,
		toldOrReadable: true,
	});
}, 120_000);

test("a read of an earlier withdrawal leaves a later job of its own id to be said (control)", async () => {
	expect(await reuseScenario("other-y")).toEqual({
		secondEvicted: true,
		readFirstWithdrawal: true,
		toldOrReadable: true,
	});
}, 120_000);

/**
 * `first-x` is withdrawn by the budget, and nothing else of the owner's is. With `reuseBeforeSay`, a later live job
 * of the owner's takes the id in the same tick, before the withdrawal is said; else the withdrawal is said and kept
 * first, then the live job takes the id. The owner reads its mailbox some turns later.
 */
async function staleSingle(reuseBeforeSay: boolean) {
	const manager = new AsyncJobManager({ retentionMs: 45_000, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = owners([ownerId, fillerOwner]);
	const actualTimer = globalThis.setTimeout;
	const withdrawals = () => kept.filter(k => k.to === ownerId && k.body.includes("no longer keep"));
	try {
		loseReport(manager, "first-x", "JZ-X");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && k.body.includes("Job first-x keeps its result")),
			"setup: the first-x promise was never kept",
		);
		for (let n = 0; n < budget; n++) loseReport(manager, `fill-${n}`, `F${n}`, fillerOwner, "Filler");
		if (manager.getJob("first-x") !== undefined) throw new Error("setup: first-x was not evicted");
		let liveRef: { id: string; registration: string | undefined } | undefined;
		const publishLive = () => {
			const liveId = manager.publishCompleted(
				"task",
				"a later live job under the same id",
				{ text: "LIVE" },
				{ id: "first-x", agentId: "Child", ownerId, ownerConversation: { instanceId: "owner-conversation" } },
			);
			liveRef = { id: liveId, registration: manager.getJob(liveId)?.registration };
		};
		if (reuseBeforeSay) publishLive();
		await until(actualTimer, () => withdrawals().length >= 1, "setup: the withdrawal was never kept");
		if (!reuseBeforeSay) publishLive();
		for (let n = 0; n < 20; n++) await nextTurn(actualTimer);
		const last =
			takeAll(ownerId)
				.filter(body => body.includes("no longer keep"))
				.at(-1) ?? "";
		return {
			liveVisible: liveRef ? manager.inspectResult(liveRef, viewer).visible : false,
			callsLiveGone: callsGone(last, "first-x"),
			earlierNamed: namesEarlier(last, "first-x"),
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a withdrawal said before a live job takes its id is said again as the earlier job's", async () => {
	expect(await staleSingle(false)).toEqual({ liveVisible: true, callsLiveGone: false, earlierNamed: true });
}, 60_000);

test("a withdrawal said after a live job took its id names the earlier job (control)", async () => {
	expect(await staleSingle(true)).toEqual({ liveVisible: true, callsLiveGone: false, earlierNamed: true });
}, 60_000);
