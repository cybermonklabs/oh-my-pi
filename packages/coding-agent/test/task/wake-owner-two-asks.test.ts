/**
 * A conversation that asked a wake turn for its report in two of its turns, then moved its leaf back. The report binds
 * to the newest ask still on that conversation's branch: a leaf move back past the second turn only keeps the first
 * turn's ask, and the report is that conversation's task result, once. Only when none of its asks is on the branch
 * does the conversation count as moved back past the asking turn: the report then goes by one marked message that says
 * so, and is no task result.
 *
 * The first ask wakes the child, whose first step holds; the second, sent in the conversation's next turn, joins the
 * child's turn as a steer, which rebinds the job to it. Each row moves the leaf while the child's second step holds.
 * The owner's session is homed on this thread, or on another: the registry's handle of a session homed on another
 * thread reads its branch only by a call to that thread (`readHoldsEntry`; it has no `holdsEntry`), which this file
 * stands in for with a handle of the real session that hides `holdsEntry`.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager, sinkTakesJob } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-owner-two-asks" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-A-CONVERSATION-THAT-ASKED-TWICE-2203";
const unconfirmed = "It is not a task result of this conversation.";
const firstPrompt = "First question of the asking conversation";
const secondPrompt = "Second question of the asking conversation";
const laterPrompt = "A different topic on another branch";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** Where the owner's session is homed, as the child's thread sees it. */
type Home = "this thread" | "another thread";

const HOMES: Home[] = ["this thread", "another thread"];

/**
 * The registry's handle of `live` as a thread other than its home sees it: it reads the branch by a call to the home
 * thread (`readHoldsEntry`), never at once (`holdsEntry` is absent). Every other member is the session's own.
 */
function homedElsewhere(live: AgentSession): AgentSession {
	return new Proxy(live, {
		get(target, key) {
			if (key === "holdsEntry") return undefined;
			if (key === "readHoldsEntry") return async (entryId: string) => target.holdsEntry(entryId);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** A parent conversation under the owner's name: a main session whose delivery sink takes its own conversation only. */
async function parentSession(manager: AsyncJobManager, home: Home): Promise<AgentSession> {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({
		id: parent,
		kind: "main",
		displayName: parent,
		status: "idle",
		session: home === "this thread" ? live : homedElsewhere(live),
	});
	await live.sessionManager.setSessionName("asking owner", "user");
	return live;
}

function holdStep(name: string) {
	const ready = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const step: AgentTool = {
		name,
		label: "hold",
		description: "hold until released",
		parameters: type({}),
		execute: async () => {
			ready.resolve();
			await go.promise;
			return { content: [{ type: "text", text: "done" }] };
		},
	};
	return { ready, go, step };
}

const called = (name: string) => ({ content: [{ type: "toolCall" as const, name, arguments: {} }] });

/** A kept-alive child of `parent` whose wake runs two held tool calls, one after the other, then answers with the marker. */
function twiceHeldChild(manager: AsyncJobManager) {
	const one = holdStep("hold_one");
	const two = holdStep("hold_two");
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [one.step, two.step],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: (): MockResponse => {
			const call = ++calls;
			if (call === 1) return called(one.step.name);
			if (call === 2) return called(two.step.name);
			return { content: [marker] };
		},
	});
	AgentRegistry.global().register({
		id: child,
		displayName: child,
		kind: "sub",
		parentId: parent,
		session: live,
		status: "idle",
	});
	attachIrcWakeTurnMonitor(live, {
		id: child,
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		structured: false,
		storeMaskCwd: rows.dir,
	});
	return { live, one, two };
}

interface Seen {
	/** Records that hold the marker as a marked report: a direct IRC message that says it is no task result here. */
	marked: number;
	/** Every other message that holds the marker: a job result, or an unmarked message. */
	unmarked: number;
}

function seenBy(live: AgentSession): Seen {
	const seen: Seen = { marked: 0, unmarked: 0 };
	for (const message of live.agent.state.messages) {
		if (!JSON.stringify(message).includes(marker)) continue;
		const details =
			message.role === "custom" && message.details && typeof message.details === "object"
				? message.details
				: undefined;
		const body = details ? Reflect.get(details, "message") : undefined;
		if (typeof body === "string" && Reflect.get(details!, "wakeRelay") === true && body.includes(unconfirmed)) {
			seen.marked++;
		} else {
			seen.unmarked++;
		}
	}
	return seen;
}

/** A send of the child to the parent, with the receipt the bus gave it. */
interface ReportSend {
	msg: IrcSend;
	receipt: Promise<IrcDeliveryReceipt>;
}

/** The sends of the child to the parent that carry the marker. */
function reportsToParent(): ReportSend[] {
	const sends: ReportSend[] = [];
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation((msg, signal, onKept) => {
		const receipt = send(msg, signal, onKept);
		if (msg.from === child && msg.to === parent && msg.body.includes(marker)) sends.push({ msg, receipt });
		return receipt;
	});
	return sends;
}

/** The child's turn, its relay, the job and its delivery, then each marked report and the parent's turn it starts. */
async function settle(
	live: AgentSession,
	manager: AsyncJobManager,
	main: AgentSession,
	reports: readonly ReportSend[],
): Promise<void> {
	await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
	await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
	await manager.waitForAll();
	await manager.drainDeliveries({ filter: { ownerId: parent } });
	await Promise.all(reports.map(report => report.receipt));
	await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
}

async function promptAndSettle(main: AgentSession, text: string): Promise<void> {
	await main.prompt(text);
	await withTimeout(main.waitForIdle(), 5_000, "the parent's turn did not finish");
}

/** The id of the user entry `text` started its turn with. */
function promptEntry(main: AgentSession, text: string): string {
	const entry = main.getUserMessagesForBranching().find(message => message.text === text);
	if (!entry) throw new Error(`Expected the prompt "${text}"`);
	return entry.entryId;
}

/** A stamped message from the asking conversation to the child, made where its leaf is now. */
async function askFrom(main: AgentSession, body: string): Promise<{ entryId: string; outcome: string }> {
	const asking = sessionNameOf(main);
	if (asking?.entryId === undefined) throw new Error("the asking conversation named no entry");
	const receipt = await IrcBus.global().send({
		from: parent,
		to: child,
		body,
		fromInstance: main.instanceId,
		fromSession: asking,
	});
	return { entryId: asking.entryId, outcome: receipt.outcome };
}

type Move = "does not move" | "moves back past the second turn" | "moves back past both turns";

interface Observed {
	/** The ask the job was bound to before the leaf moved ("first", "second", else the entry it names). */
	boundBefore: string | undefined;
	/** Whether the conversation's branch holds each ask once the leaf moved. */
	held: { first: boolean; second: boolean };
	/** The ask the job is bound to once its result was delivered. */
	boundAtEnd: string | undefined;
	/** The marked reports the child sent the parent. */
	reports: string[];
	seen: Seen;
}

/** The conversation asks in two turns, the child takes both, the conversation's leaf makes `move`, the turn settles. */
async function askTwiceThen(home: Home, move: Move): Promise<Observed> {
	const manager = new AsyncJobManager({});
	const main = await parentSession(manager, home);
	await promptAndSettle(main, firstPrompt);
	const reports = reportsToParent();
	const { live, one, two } = twiceHeldChild(manager);
	try {
		const first = await askFrom(main, "work for the first question");
		expect(first.outcome).toBe("woken");
		await withTimeout(one.ready.promise, 3_000, "the first ask did not wake the child");
		await promptAndSettle(main, secondPrompt);
		const second = await askFrom(main, "and a detail for the second question");
		expect(second.outcome).toBe("injected");
		one.go.resolve();
		await withTimeout(two.ready.promise, 3_000, "the child did not reach its second step");
		const askAt = (entryId: string | undefined): string | undefined =>
			entryId === first.entryId ? "first" : entryId === second.entryId ? "second" : entryId;
		const boundBefore = askAt(manager.getJob(child)?.ownerConversation?.entryId);
		if (move !== "does not move") {
			const before = move === "moves back past both turns" ? firstPrompt : secondPrompt;
			expect((await main.navigateTree(promptEntry(main, before), { origin: "outside" })).cancelled).toBe(false);
			await promptAndSettle(main, laterPrompt);
		}
		const held = { first: main.holdsEntry(first.entryId), second: main.holdsEntry(second.entryId) };
		two.go.resolve();
		await settle(live, manager, main, reports);
		return {
			boundBefore,
			held,
			boundAtEnd: askAt(manager.getJob(child)?.ownerConversation?.entryId),
			reports: reports.map(report => report.msg.body),
			seen: seenBy(main),
		};
	} finally {
		one.go.resolve();
		two.go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}

it.each(HOMES)(
	"a conversation that asked in two turns and moved back past the second only gets the report as its task result, once (owner on %s)",
	async home => {
		expect(await askTwiceThen(home, "moves back past the second turn")).toEqual({
			boundBefore: "second",
			held: { first: true, second: false },
			// The first turn's ask is still on the branch: the report binds to it, and is the conversation's own.
			boundAtEnd: "first",
			reports: [],
			seen: { marked: 0, unmarked: 1 },
		});
	},
	20_000,
);

it.each(HOMES)(
	"a conversation that asked in two turns and moved back past both gets one marked report that says so, no task result (owner on %s)",
	async home => {
		const observed = await askTwiceThen(home, "moves back past both turns");
		expect(observed.held).toEqual({ first: false, second: false });
		expect(observed.reports).toHaveLength(1);
		expect(observed.reports[0]).toContain(unconfirmed);
		expect(observed.reports[0]).toContain("moved back past");
		expect(observed.seen).toEqual({ marked: 1, unmarked: 0 });
	},
	20_000,
);

it.each(HOMES)(
	"a conversation that asked in two turns and did not move gets the report as its task result, once (owner on %s)",
	async home => {
		expect(await askTwiceThen(home, "does not move")).toEqual({
			boundBefore: "second",
			held: { first: true, second: true },
			boundAtEnd: "second",
			reports: [],
			seen: { marked: 0, unmarked: 1 },
		});
	},
	20_000,
);

/** What a tool call of `main` reads internal URLs with; no service broker, so `proc://` lists jobs and agents only. */
function toolSessionOf(main: AgentSession, manager: AsyncJobManager): ToolSession {
	return {
		cwd: rows.dir,
		hasUI: false,
		taskDepth: 0,
		settings: Settings.isolated({ "launch.enabled": false }),
		getAgentId: () => parent,
		getAgentSession: () => main,
		getSessionFile: () => null,
		asyncJobManager: manager,
	} as unknown as ToolSession;
}

/** Moves `main`'s leaf back to before the turn `prompt` started, and starts a turn on the new branch. */
async function moveBackPast(main: AgentSession, prompt: string): Promise<void> {
	expect((await main.navigateTree(promptEntry(main, prompt), { origin: "outside" })).cancelled).toBe(false);
	await promptAndSettle(main, laterPrompt);
}

/**
 * The job of a turn the conversation asked in two of its turns carries every entry it asked at
 * (`OwnerConversation.askedAt`), so a check made after the turn settled sees each ask, not only the newest: a delivery
 * sink (`sinkTakesJob`), and the conversation's `proc://` read. A leaf move back past the second turn only keeps the
 * result that conversation's; the control moves back past both, and then it is not.
 */
it("keeps a settled report the asking conversation's while its branch holds any of its asks, not only the newest", async () => {
	const manager = new AsyncJobManager({});
	const main = await parentSession(manager, "this thread");
	await promptAndSettle(main, firstPrompt);
	const reports = reportsToParent();
	const { live, one, two } = twiceHeldChild(manager);
	try {
		const first = await askFrom(main, "work for the first question");
		expect(first.outcome).toBe("woken");
		await withTimeout(one.ready.promise, 3_000, "the first ask did not wake the child");
		await promptAndSettle(main, secondPrompt);
		const second = await askFrom(main, "and a detail for the second question");
		expect(second.outcome).toBe("injected");
		one.go.resolve();
		await withTimeout(two.ready.promise, 3_000, "the child did not reach its second step");
		two.go.resolve();
		await settle(live, manager, main, reports);
		expect(seenBy(main)).toEqual({ marked: 0, unmarked: 1 });

		const session = toolSessionOf(main, manager);
		const sink = { instanceId: () => main.instanceId, holdsEntry: (entryId: string) => main.holdsEntry(entryId) };
		const reads = async () => ({
			held: { first: main.holdsEntry(first.entryId), second: main.holdsEntry(second.entryId) },
			sinkTakes: sinkTakesJob(manager.getJob(child), sink),
			procShows: (await InternalUrlRouter.instance().resolve(`proc://${child}`, { session })).content.includes(
				marker,
			),
		});
		await moveBackPast(main, secondPrompt);
		expect(await reads()).toEqual({ held: { first: true, second: false }, sinkTakes: true, procShows: true });
		// Control: back past both turns no ask is on the branch, and the result is no longer this conversation's.
		await moveBackPast(main, firstPrompt);
		expect(await reads()).toEqual({ held: { first: false, second: false }, sinkTakes: false, procShows: false });
		expect(reports).toEqual([]);
		// The binding names the newest ask the branch held when the turn settled, and every ask the conversation made.
		expect(manager.getJob(child)?.ownerConversation).toMatchObject({
			entryId: second.entryId,
			askedAt: [first.entryId, second.entryId],
		});
	} finally {
		one.go.resolve();
		two.go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);

/**
 * An ask made before its conversation's first entry (`beforeFirstEntry`, which `sessionNameOf` stamps on a send from a
 * session with no entry yet) is on every branch of its conversation: after two later asks with entries, a leaf move
 * back past both leaves the job that conversation's, and the report is its task result, once. The binding then names
 * no entry (neither `entryId` nor `askedAt`).
 */
it("keeps an instance-stamped ask without an entry after both later named asks leave the branch", async () => {
	const manager = new AsyncJobManager({});
	const main = await parentSession(manager, "this thread");
	const original = main.instanceId;
	const reports = reportsToParent();
	const { live, one, two } = twiceHeldChild(manager);
	const acceptedEntries = new Set<string>();
	live.subscribe(event => {
		if (event.type !== "message_end" || !live.isParentIrcSteer(event.message)) return;
		const entryId = live.parentIrcSteerSession(event.message)?.entryId;
		if (entryId) acceptedEntries.add(entryId);
	});
	try {
		// A session with no entry yet names itself so: no entry, and marked as before its first entry.
		const { live: fresh } = rows.session({ model: rows.sol, answer: () => ({ content: ["fresh"] }) });
		const freshName = sessionNameOf(fresh);
		expect(freshName?.entryId).toBeUndefined();
		expect(freshName?.beforeFirstEntry).toBe(true);
		// The conversation's first ask names its instance and session, made before its first entry.
		const entryless = await IrcBus.global().send({
			from: parent,
			to: child,
			fromInstance: original,
			fromSession: { sessionId: main.sessionManager.getSessionId(), beforeFirstEntry: true },
			body: "first, from the conversation without a leaf",
		});
		expect(entryless.outcome).toBe("woken");
		await withTimeout(one.ready.promise, 3_000, "the entryless ask did not start the real child");
		expect(manager.getJob(child)?.ownerConversation?.instanceId).toBe(original);
		expect(manager.getJob(child)?.ownerConversation?.entryId).toBeUndefined();
		await promptAndSettle(main, firstPrompt);
		const first = await askFrom(main, "an ask with the first leaf");
		expect(first.outcome).toBe("injected");
		one.go.resolve();
		await withTimeout(two.ready.promise, 3_000, "the real child never reached the next step");
		expect(acceptedEntries.has(first.entryId)).toBe(true);
		await promptAndSettle(main, secondPrompt);
		const second = await askFrom(main, "an ask with the second leaf");
		expect(second.outcome).toBe("injected");
		expect(first.entryId).not.toBe(second.entryId);
		expect((await main.navigateTree(promptEntry(main, firstPrompt), { origin: "outside" })).cancelled).toBe(false);
		await promptAndSettle(main, laterPrompt);
		expect(main.instanceId).toBe(original);
		expect(main.holdsEntry(first.entryId)).toBe(false);
		expect(main.holdsEntry(second.entryId)).toBe(false);
		two.go.resolve();
		await settle(live, manager, main, reports);
		expect(acceptedEntries).toEqual(new Set([first.entryId, second.entryId]));
		const binding = manager.getJob(child)?.ownerConversation;
		const state = {
			seen: seenBy(main),
			bindingNamesAnEntry: binding?.entryId !== undefined || binding?.askedAt !== undefined,
		};
		console.log(`entryless ask: ${JSON.stringify({ ...state, binding, holder: manager.resultClaimHolder(child) })}`);
		expect(state).toEqual({ seen: { marked: 0, unmarked: 1 }, bindingNamesAnEntry: false });
	} finally {
		one.go.resolve();
		two.go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);

/**
 * An ask can name its conversation and no entry for a reason other than being sent before the conversation's first
 * entry: the asking session's leaf was not read (`sessionNameOf` of a handle that cannot read it) or not confirmed
 * (`conversationOf` read the session changing). Such an ask does not say where it was made, so it exempts no other ask
 * from the entry check: after it and two named asks, a leaf move back past where all three were made leaves the job
 * the conversation's no longer, and the report is one marked message, no task result. The binding names the named
 * asks.
 */
it("an ask whose entry was not read keeps the named asks' entry check", async () => {
	const manager = new AsyncJobManager({});
	const main = await parentSession(manager, "this thread");
	const original = main.instanceId;
	await promptAndSettle(main, firstPrompt);
	const reports = reportsToParent();
	const { live, one, two } = twiceHeldChild(manager);
	try {
		// After the conversation's first turn, an ask that names the session and no entry: its leaf was not read.
		const unread = await IrcBus.global().send({
			from: parent,
			to: child,
			fromInstance: original,
			fromSession: { sessionId: main.sessionManager.getSessionId() },
			body: "first, from the conversation whose leaf was not read",
		});
		expect(unread.outcome).toBe("woken");
		await withTimeout(one.ready.promise, 3_000, "the ask without an entry did not start the real child");
		const first = await askFrom(main, "an ask with the first turn's leaf");
		expect(first.outcome).toBe("injected");
		one.go.resolve();
		await withTimeout(two.ready.promise, 3_000, "the real child never reached the next step");
		await promptAndSettle(main, secondPrompt);
		const second = await askFrom(main, "an ask with the second leaf");
		expect(second.outcome).toBe("injected");
		expect((await main.navigateTree(promptEntry(main, firstPrompt), { origin: "outside" })).cancelled).toBe(false);
		await promptAndSettle(main, laterPrompt);
		expect(main.instanceId).toBe(original);
		expect(main.holdsEntry(first.entryId)).toBe(false);
		expect(main.holdsEntry(second.entryId)).toBe(false);
		two.go.resolve();
		await settle(live, manager, main, reports);
		const binding = manager.getJob(child)?.ownerConversation;
		const state = {
			seen: seenBy(main),
			bindingNamesAnEntry: binding?.entryId !== undefined || binding?.askedAt !== undefined,
		};
		console.log(`unread entry: ${JSON.stringify({ ...state, binding, holder: manager.resultClaimHolder(child) })}`);
		expect(state).toEqual({ seen: { marked: 1, unmarked: 0 }, bindingNamesAnEntry: true });
	} finally {
		one.go.resolve();
		two.go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);

/**
 * Two asks of one conversation that the child takes in one batched wake (the relay answers that conversation once):
 * one whose entry was not read and one made at a named entry, in either order. The binding keeps both, so it names the
 * named ask's entry: a leaf move back past it leaves the job the conversation's no longer, and the report is one
 * marked message, no task result.
 */
it.each(["unread first", "named first"] as const)(
	"a batched owner wake still checks the named ask (%s)",
	async order => {
		const manager = new AsyncJobManager({});
		const main = await parentSession(manager, "this thread");
		const original = main.instanceId;
		await promptAndSettle(main, firstPrompt);
		await promptAndSettle(main, secondPrompt);
		const reports = reportsToParent();
		const { live, one, two } = twiceHeldChild(manager);
		await live.setWorkPoolYieldItems([{ id: "reader-queued-item", index: 0 }]);
		const firstParked = Promise.withResolvers<void>();
		const secondParked = Promise.withResolvers<void>();
		let parked = 0;
		const queue = IrcBridge.prototype.queueDeferredWake;
		vi.spyOn(IrcBridge.prototype, "queueDeferredWake").mockImplementation(function (this: IrcBridge, records) {
			queue.call(this, records);
			if (++parked === 1) firstParked.resolve();
			if (parked === 2) secondParked.resolve();
		});
		const unreadBody = "coalesced ask whose entry was unread";
		const namedBody = "coalesced ask with a named entry";
		const unread = () =>
			IrcBus.global().send({
				from: parent,
				to: child,
				fromInstance: original,
				fromSession: { sessionId: main.sessionManager.getSessionId() },
				body: unreadBody,
			});
		const named = () => askFrom(main, namedBody);
		try {
			if (order === "unread first") expect((await unread()).outcome).toBe("woken");
			if (order === "unread first") await withTimeout(firstParked.promise, 3_000, "first wake was not parked");
			const bound = await named();
			if (order === "named first") await withTimeout(firstParked.promise, 3_000, "first wake was not parked");
			expect(bound.outcome).toBe("woken");
			if (order === "named first") expect((await unread()).outcome).toBe("woken");
			expect(live.hasQueuedIrcFrom(parent)).toBe(true);
			await withTimeout(secondParked.promise, 3_000, "second wake was not parked");
			await live.setWorkPoolYieldItems([]);
			await withTimeout(one.ready.promise, 3_000, "the batched wake did not start");
			const messages = live.agent.state.messages.filter(
				record => record.role === "custom" && record.customType === "irc:incoming",
			);
			expect(messages.map(record => Reflect.get(Reflect.get(record, "details") as object, "message"))).toEqual(
				order === "unread first" ? [unreadBody, namedBody] : [namedBody, unreadBody],
			);
			one.go.resolve();
			await withTimeout(two.ready.promise, 3_000, "the batched wake did not reach its second tool");
			expect((await main.navigateTree(promptEntry(main, firstPrompt), { origin: "outside" })).cancelled).toBe(false);
			await promptAndSettle(main, laterPrompt);
			expect(main.instanceId).toBe(original);
			expect(main.holdsEntry(bound.entryId)).toBe(false);
			two.go.resolve();
			await settle(live, manager, main, reports);
			const binding = manager.getJob(child)?.ownerConversation;
			const state = { seen: seenBy(main), bindingNamesTheAsk: binding?.entryId === bound.entryId };
			console.log(JSON.stringify({ order, state, binding }));
			expect(state).toEqual({ seen: { marked: 1, unmarked: 0 }, bindingNamesTheAsk: true });
		} finally {
			one.go.resolve();
			two.go.resolve();
			await live.setWorkPoolYieldItems([]);
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);
