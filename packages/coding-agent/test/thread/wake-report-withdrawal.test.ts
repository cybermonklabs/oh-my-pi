/**
 * What an owner is told when results of lost reports leave this manager under the budget. One withdrawal notice of a
 * manager's holds every job it withdrew from that owner, from every child, it takes back only its own last notice,
 * it is said again where a mailbox dropped it unread, and what it named is forgotten once the owner reads it. A
 * promise a mailbox dropped unread ends the same way: the owner is told the result went.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-withdrawal-rows" });
const payload = "IG-ANTH-PROBE-RESULT";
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

/** Owners that admit nothing: every message to them waits in their mailbox. Records what each mailbox kept. */
function ownersThatAdmitNothing(ids: string[]): { kept: { to: string; from: string; body: string }[] } {
	const registry = AgentRegistry.global();
	for (const id of ids) {
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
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
/**
 * A notice from `goneFrom` that says job `gone-x` no longer keeps its result (its row went and a later job took its
 * id before the report was lost), then a budget withdrawal of a job of `Child` to the same owner.
 */
async function retractScenario(goneFrom: string): Promise<{ unread: string[] }> {
	const retentionMs = 24_041;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = ownersThatAdmitNothing([ownerId, fillerOwner, "OtherOwner"]);
	const { timers, actualTimer } = captureRetentionWindows(retentionMs);
	try {
		const before = timers.length;
		const goneId = manager.publishCompleted(
			"task",
			"lost report",
			{ text: `${payload}-gone` },
			{ id: "gone-x", agentId: goneFrom, ownerId, ownerConversation: { instanceId: "owner-conversation" } },
		);
		const gone = manager.getJob(goneId)!;
		const goneRef = { id: goneId, registration: gone.registration };
		const report = manager.claimResult(goneRef, { route: "report", instanceId: undefined, holdsEntry: undefined });
		if (!report.won) throw new Error(`the report of gone-x took no claim: ${report.reason}`);
		// Its retention window ends while the report is out, and a later job takes the id.
		timers[before]!();
		if (manager.getJob(goneId) !== undefined) throw new Error("setup: gone-x was not evicted");
		manager.publishCompleted(
			"task",
			"later job",
			{ text: "later" },
			{ id: goneId, agentId: "Later", ownerId: "OtherOwner" },
		);
		report.settle(false);
		await until(
			actualTimer,
			() =>
				kept.some(
					k =>
						k.to === ownerId &&
						k.body.includes(`Job ${goneId} (registration ${goneRef.registration}) no longer keeps its result`),
				),
			"setup: the owner's mailbox never kept the gone-x notice",
		);
		// The two oldest held results are the owner's; the budget withdraws one, then the other, so the second
		// withdrawal replaces the first while the other notice is still ahead of both in the mailbox.
		loseReport(manager, "held-y", `${payload}-y`);
		loseReport(manager, "held-z", `${payload}-z`);
		await until(
			actualTimer,
			() => kept.filter(k => k.to === ownerId && k.body.includes("keeps its result")).length >= 2,
			"setup: the two promises were never kept",
		);
		for (let n = 0; n < budget - 1; n++) {
			loseReport(manager, `fill-${n}`, `${payload}-f${n}`, fillerOwner, "Filler");
		}
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, "held-y") && k.body.includes("no longer keep")),
			"setup: the withdrawal of held-y was never kept",
		);
		loseReport(manager, `fill-${budget - 1}`, `${payload}-last`, fillerOwner, "Filler");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, "held-z") && k.body.includes("no longer keep")),
			"setup: the withdrawal of held-z was never kept",
		);
		await nextTurn(actualTimer);
		return { unread: takeAll(ownerId) };
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a withdrawal takes back no notice of a job it does not name", async () => {
	const { unread } = await retractScenario("Child");
	const withdrawals = unread.filter(body => names(body, "held-y") && body.includes("no longer keep"));
	expect({
		goneNamed: unread.some(body => names(body, "gone-x")),
		withdrawals: withdrawals.length,
		namesBoth: withdrawals.some(body => names(body, "held-z")),
	}).toEqual({ goneNamed: true, withdrawals: 1, namesBoth: true });
}, 120_000);

test("the same notice from another child stays where a withdrawal goes (control)", async () => {
	const { unread } = await retractScenario("OtherChild");
	const withdrawals = unread.filter(body => names(body, "held-y") && body.includes("no longer keep"));
	expect({
		goneNamed: unread.some(body => names(body, "gone-x")),
		withdrawals: withdrawals.length,
		namesBoth: withdrawals.some(body => names(body, "held-z")),
	}).toEqual({ goneNamed: true, withdrawals: 1, namesBoth: true });
}, 120_000);

/** A budget withdrawal of `held-y` to the owner, then `later` ordinary messages from a peer to the same owner. */
async function droppedWithdrawal(later: number): Promise<{ named: boolean; readable: boolean; dropWarned: boolean }> {
	const retentionMs = 24_043;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = ownersThatAdmitNothing([ownerId, fillerOwner]);
	const { actualTimer } = captureRetentionWindows(retentionMs);
	const warn = vi.spyOn(logger, "warn");
	try {
		const ref = loseReport(manager, "held-y", `${payload}-y`);
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, "held-y")),
			"setup: the held-y promise was never kept",
		);
		for (let n = 0; n < budget; n++) loseReport(manager, `fill-${n}`, `${payload}-f${n}`, fillerOwner, "Filler");
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, "held-y") && k.body.includes("no longer keep")),
			"setup: the withdrawal of held-y was never kept",
		);
		for (let n = 0; n < later; n++) {
			await IrcBus.global().send({ from: "Peer", to: ownerId, body: `peer message ${n}` });
		}
		for (let n = 0; n < 5; n++) await nextTurn(actualTimer);
		const unread = takeAll(ownerId);
		return {
			named: unread.some(body => names(body, "held-y") && body.includes("no longer keep")),
			readable: manager.inspectResult(ref, viewer).visible,
			dropWarned: warn.mock.calls.some(
				([message, meta]) =>
					String(message).startsWith("IrcBus: mailbox full") &&
					(meta as { droppedFrom?: string } | undefined)?.droppedFrom === "Child",
			),
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a withdrawal a full mailbox dropped is said again", async () => {
	const seen = await droppedWithdrawal(mailboxCap);
	expect({ namedOrReadable: seen.named || seen.readable }).toEqual({ namedOrReadable: true });
}, 120_000);

test("a withdrawal that fewer messages follow stays named (control)", async () => {
	const seen = await droppedWithdrawal(mailboxCap / 2);
	expect({ namedOrReadable: seen.named || seen.readable }).toEqual({ namedOrReadable: true });
}, 120_000);

/**
 * Two withdrawals to one owner: `first-x` of `Child`, read by the owner, then `second-y` of `ChildB`. With
 * `reuse`, a later live job of the owner takes the id `first-x` between them.
 */
async function twoWithdrawals(
	reuse: boolean,
	secondChild = "ChildB",
	readFirst = true,
): Promise<{ first: string; second: string; reusedVisible: boolean; unread: string[] }> {
	const retentionMs = 24_047;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = ownersThatAdmitNothing([ownerId, fillerOwner]);
	const { actualTimer } = captureRetentionWindows(retentionMs);
	try {
		loseReport(manager, "first-x", `${payload}-x`, ownerId, "Child");
		loseReport(manager, "second-y", `${payload}-y`, ownerId, secondChild);
		await until(
			actualTimer,
			() => kept.filter(k => k.to === ownerId && k.body.includes("keeps its result")).length >= 2,
			"setup: the two promises were never kept",
		);
		const withdrawals = (): string[] =>
			kept.filter(k => k.to === ownerId && k.body.includes("no longer keep")).map(k => k.body);
		for (let n = 0; n < budget - 1; n++) loseReport(manager, `fill-${n}`, `${payload}-f${n}`, fillerOwner, "Filler");
		await until(actualTimer, () => withdrawals().length >= 1, "setup: the first withdrawal was never kept");
		const first = withdrawals()[0]!;
		// The owner reads what Child sent it, the first withdrawal with it; ChildB's promise stays unread, so its
		// result stays held and the budget takes it next.
		if (readFirst) {
			const readFromChild = takeAll(ownerId, "Child");
			if (!readFromChild.some(body => body.includes("no longer keep"))) throw new Error("setup: W1 was not read");
		}
		let reusedRef: { id: string; registration: string | undefined } | undefined;
		if (reuse) {
			const id = manager.publishCompleted(
				"task",
				"a later job under the same id",
				{ text: `${payload}-reused` },
				{ id: "first-x", agentId: "Child", ownerId, ownerConversation: { instanceId: "owner-conversation" } },
			);
			reusedRef = { id, registration: manager.getJob(id)?.registration };
		}
		loseReport(manager, `fill-${budget - 1}`, `${payload}-last`, fillerOwner, "Filler");
		await until(actualTimer, () => withdrawals().length >= 2, "setup: the second withdrawal was never kept");
		await nextTurn(actualTimer);
		return {
			first,
			second: withdrawals()[1]!,
			reusedVisible: reusedRef ? manager.inspectResult(reusedRef, viewer).visible : false,
			unread: takeAll(ownerId),
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a later withdrawal names only what the owner has not read, under its own child's name", async () => {
	const { first, second } = await twoWithdrawals(false);
	expect({
		firstNamesX: names(first, "first-x") && first.includes("Child"),
		secondNamesY: names(second, "second-y"),
		secondNamesXAgain: names(second, "first-x"),
		secondFromChildB: second.includes("ChildB"),
	}).toEqual({ firstNamesX: true, secondNamesY: true, secondNamesXAgain: false, secondFromChildB: true });
}, 120_000);

/**
 * The owner reads a withdrawal of `first-x` from Child; later a promise of Child's for `second-y` is dropped unread
 * and its window ends, so the same record withdraws `second-y`. With `read` false the owner never reads the first.
 */
async function sameChildAfterRead(read: boolean): Promise<{ last: string }> {
	const retentionMs = 24_049;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const { kept } = ownersThatAdmitNothing([ownerId, fillerOwner]);
	const { timers, actualTimer } = captureRetentionWindows(retentionMs);
	try {
		loseReport(manager, "first-x", `${payload}-x`);
		await until(actualTimer, () => kept.some(k => k.to === ownerId && names(k.body, "first-x")), "setup: no promise");
		for (let n = 0; n < budget; n++) loseReport(manager, `fill-${n}`, `${payload}-f${n}`, fillerOwner, "Filler");
		const withdrawals = (): string[] =>
			kept.filter(k => k.to === ownerId && k.body.includes("no longer keep")).map(k => k.body);
		await until(actualTimer, () => withdrawals().length >= 1, "setup: the first withdrawal was never kept");
		if (read) {
			const fromChild = takeAll(ownerId, "Child");
			if (!fromChild.some(body => body.includes("no longer keep"))) throw new Error("setup: W1 was not read");
		}
		const before = timers.length;
		loseReport(manager, "second-y", `${payload}-y`);
		await until(
			actualTimer,
			() => kept.some(k => k.to === ownerId && names(k.body, "second-y") && k.body.includes("keeps its result")),
			"setup: the second promise was never kept",
		);
		// Ordinary traffic fills the mailbox and drops the second promise unread; then its window ends.
		for (let n = 0; n < mailboxCap; n++) await IrcBus.global().send({ from: "Peer", to: ownerId, body: `peer ${n}` });
		await nextTurn(actualTimer);
		for (const fire of timers.slice(before)) fire();
		await until(
			actualTimer,
			() => withdrawals().some(body => names(body, "second-y")),
			"setup: the second withdrawal was never kept",
		);
		return { last: withdrawals().at(-1)! };
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a later withdrawal of the same child names only what the owner has not read", async () => {
	const { last } = await sameChildAfterRead(true);
	expect({ namesY: names(last, "second-y"), namesXAgain: names(last, "first-x") }).toEqual({
		namesY: true,
		namesXAgain: false,
	});
}, 120_000);

test("a later withdrawal of the same child names what the owner has not read yet (control)", async () => {
	const { last } = await sameChildAfterRead(false);
	expect({ namesY: names(last, "second-y"), namesX: names(last, "first-x") }).toEqual({
		namesY: true,
		namesX: true,
	});
}, 120_000);

test("withdrawals of two children nobody read are one notice that names each job with its child", async () => {
	const { unread } = await twoWithdrawals(false, "ChildB", false);
	const withdrawals = unread.filter(body => body.includes("no longer keep"));
	expect({
		count: withdrawals.length,
		namesBoth: withdrawals.some(body => names(body, "first-x") && names(body, "second-y")),
		eachWithItsChild: withdrawals.some(
			body =>
				/first-x \(from Child; registration [^)]+\)/.test(body) &&
				/second-y \(from ChildB; registration [^)]+\)/.test(body),
		),
	}).toEqual({ count: 1, namesBoth: true, eachWithItsChild: true });
}, 120_000);

test("a later withdrawal never tells an owner a live job no longer keeps its result", async () => {
	const { second, reusedVisible } = await twoWithdrawals(true);
	expect({ reusedVisible, secondNamesLiveX: names(second, "first-x") }).toEqual({
		reusedVisible: true,
		secondNamesLiveX: false,
	});
}, 120_000);

async function childMessageScenario(text: string): Promise<{ unread: string[] }> {
	const retentionMs = 24_059;
	const budget = mailboxCap - 1;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const registry = AgentRegistry.global();
	for (const id of [ownerId, "FillerOwner"]) {
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
		registry.register({ id, kind: "main", displayName: id, status: "idle", session: live });
	}
	const bus = IrcBus.global();
	const kept: { to: string; body: string }[] = [];
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		if (receipt.kept) kept.push({ to: args[0].to, body: args[0].body });
		return receipt;
	});
	const actualTimer = globalThis.setTimeout;
	const lose = (id: string, owner: string, agentId: string): void => {
		const jobId = manager.publishCompleted(
			"task",
			"lost report",
			{ text: `IG-ANTH-${id}` },
			{ id, agentId, ownerId: owner, ownerConversation: { instanceId: "owner-conversation" } },
		);
		const ref = { id: jobId, registration: manager.getJob(jobId)?.registration };
		const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
		if (!report.won) throw new Error(`the report of ${id} took no claim: ${report.reason}`);
		report.settle(false);
	};
	const until = async (done: () => boolean, what: string): Promise<void> => {
		await withTimeout(
			(async () => {
				while (!done()) await nextTurn(actualTimer);
			})(),
			30_000,
			what,
		);
	};
	try {
		// The child tells its owner something in its own words; the owner has not read it yet.
		const receipt = await bus.send({ from: "Child", to: ownerId, body: text });
		if (!receipt.kept) throw new Error("setup: the child's message was not kept");
		lose("held-y", ownerId, "Child");
		await until(() => kept.some(k => k.to === ownerId && k.body.includes("held-y")), "setup: no promise kept");
		for (let n = 0; n < budget; n++) lose(`fill-${n}`, "FillerOwner", "Filler");
		await until(
			() => kept.some(k => k.to === ownerId && k.body.includes("held-y") && k.body.includes("no longer keep")),
			"setup: the withdrawal of held-y was never kept",
		);
		await nextTurn(actualTimer);
		const unread: string[] = [];
		for (;;) {
			const message = bus.take(ownerId);
			if (!message) break;
			unread.push(message.body);
		}
		return { unread };
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

test("a withdrawal takes back no message of the child's own words", async () => {
	const text = "Done with the index rebuild. I no longer keep a lock on it, so you can start the next step.";
	const { unread } = await childMessageScenario(text);
	expect({ childMessageUnread: unread.includes(text) }).toEqual({ childMessageUnread: true });
}, 120_000);

test("a message of the child's own words without those words stays (control)", async () => {
	const text = "Done with the index rebuild. The lock on it is released, so you can start the next step.";
	const { unread } = await childMessageScenario(text);
	expect({ childMessageUnread: unread.includes(text) }).toEqual({ childMessageUnread: true });
}, 120_000);

test("a promise a full mailbox dropped unread ends in a withdrawal that names it", async () => {
	const retentionMs = 24_053;
	const manager = new AsyncJobManager({ retentionMs, retainedArtifactsCleanupGraceMs: 0 });
	const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
	vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
	AgentRegistry.global().register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
	const bus = IrcBus.global();
	const kept: string[] = [];
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		if (receipt.kept && args[0].from === "Child") kept.push(args[0].body);
		return receipt;
	});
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
	try {
		const id = manager.publishCompleted(
			"task",
			"lost report",
			{ text: "IG-ANTH-UNSAID-RESULT" },
			{ id: "unsaid-z", agentId: "Child", ownerId, ownerConversation: { instanceId: "owner-conversation" } },
		);
		const ref = { id, registration: manager.getJob(id)?.registration };
		const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
		if (!report.won) throw new Error(`the report took no claim: ${report.reason}`);
		report.settle(false);
		await withTimeout(
			(async () => {
				while (!kept.some(body => body.includes(`Job ${id} keeps its result`))) await nextTurn(actualTimer);
			})(),
			10_000,
			"setup: the promise was never kept",
		);
		// Ordinary traffic fills the mailbox and drops the promise unread.
		for (let n = 0; n < mailboxCap; n++) await bus.send({ from: "Peer", to: ownerId, body: `peer message ${n}` });
		await nextTurn(actualTimer);
		if (timers.length !== 1) throw new Error(`setup: expected one retention window, saw ${timers.length}`);
		const rowBeforeWindow = manager.getJob(id) !== undefined;
		timers[0]!();
		for (let n = 0; n < 5; n++) await nextTurn(actualTimer);
		const unread: string[] = [];
		for (;;) {
			const message = bus.take(ownerId);
			if (!message) break;
			unread.push(message.body);
		}
		const result = manager.inspectResult(ref, { instanceId: "owner-conversation", holdsEntry: undefined });
		expect({
			rowBeforeWindow,
			result: result.visible ? "readable" : result.reason,
			withdrawalNamesIt: unread.some(body =>
				body.includes(`Job ${id} (registration ${ref.registration}) no longer keeps its result`),
			),
		}).toEqual({ rowBeforeWindow: true, result: "gone", withdrawalNamesIt: true });
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}, 60_000);
