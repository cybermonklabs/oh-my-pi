/**
 * A leaf move of the owner conversation and the owner rule of a wake turn. A conversation asks for a report where its
 * leaf is: by spawning the child, or by a message that woke it. A leaf move to before the prompt that started that
 * turn removes the asker, though the session keeps its conversation instance: the report goes to the owner's name by
 * one IRC message, marked and naming the session, and never into the prompt sent after the move as a task result. A
 * leaf move that keeps that prompt on the branch keeps the asker, and the report is the conversation's task result.
 *
 * Each row moves the leaf while the child's turn holds in a tool call. A spawning conversation's unasked yield is
 * bound after the move; an asking message binds its job before the move, so the delivery decides.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { conversationOf, type OwnerConversation, sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-owner-leaf-move" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-ASKING-CONVERSATION-7641";
const unconfirmed = "It is not a task result of this conversation.";
const firstPrompt = "First question of the asking conversation";
const secondPrompt = "Second question of the asking conversation";
const laterPrompt = "A different topic on another branch";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** A parent conversation under the owner's name: a main session whose delivery sink takes its own conversation only. */
async function parentSession(manager: AsyncJobManager): Promise<AgentSession> {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	await live.sessionManager.setSessionName("asking owner", "user");
	return live;
}

function holdStep() {
	const ready = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const step: AgentTool = {
		name: "hold_step",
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

const called = (name: string, args: Record<string, unknown> = {}) => ({
	content: [{ type: "toolCall" as const, name, arguments: args }],
});

/**
 * A kept-alive child of `parent` whose first wake request holds in a tool call. With a `spawner` (the conversation
 * that spawned it) it then yields the marker unasked; without one it answers with the marker.
 */
function heldChild(manager: AsyncJobManager, spawner?: OwnerConversation) {
	const held = holdStep();
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: spawner ? [held.step, new YieldTool({} as never)] : [held.step],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: (): MockResponse => {
			const call = ++calls;
			if (call === 1) return called(held.step.name);
			if (spawner && call === 2) return called("yield", { data: { result: marker } });
			return { content: [spawner ? "stop" : marker] };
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
		...(spawner ? { spawner } : {}),
	});
	return { live, ...held };
}

interface Seen {
	/** Records that hold the marker as a marked report: a direct IRC message that says it is no task result here. */
	marked: string[];
	/** Every other message that holds the marker: a job result, or an unmarked message. */
	unmarked: number;
}

function seenBy(live: AgentSession): Seen {
	const seen: Seen = { marked: [], unmarked: 0 };
	for (const message of live.agent.state.messages) {
		const text = JSON.stringify(message);
		if (!text.includes(marker)) continue;
		const details =
			message.role === "custom" && message.details && typeof message.details === "object"
				? message.details
				: undefined;
		const body = details ? Reflect.get(details, "message") : undefined;
		if (typeof body === "string" && Reflect.get(details!, "wakeRelay") === true && body.includes(unconfirmed)) {
			seen.marked.push(body);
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

type Ask = "spawned" | "asked";

/**
 * The asking conversation's request, made where its leaf is now: a spawn (the child yields unasked, woken by a
 * progress note, which asks nothing), or a stamped message from the owner that wakes the child.
 */
async function ask(manager: AsyncJobManager, main: AgentSession, how: Ask) {
	const held = heldChild(manager, how === "spawned" ? conversationOf(main) : undefined);
	const sent = await IrcBus.global().send(
		how === "spawned"
			? { from: parent, to: child, body: "progress for everyone", progress: true, fromInstance: main.instanceId }
			: {
					from: parent,
					to: child,
					body: "work for the first question",
					fromInstance: main.instanceId,
					fromSession: sessionNameOf(main),
				},
	);
	expect(sent.outcome).toBe("woken");
	await withTimeout(held.ready.promise, 3_000, "the message did not wake the child");
	return held;
}

it.each(["spawned", "asked"] as const)(
	"a leaf move to before the asking prompt removes the asker: one marked report, no task result (%s)",
	async how => {
		const manager = new AsyncJobManager({});
		const main = await parentSession(manager);
		await promptAndSettle(main, firstPrompt);
		const sessionId = main.sessionManager.getSessionId();
		const instance = main.instanceId;
		const reports = reportsToParent();
		const { live, go } = await ask(manager, main, how);
		try {
			const moved = await main.navigateTree(promptEntry(main, firstPrompt), { origin: "outside" });
			expect(moved.cancelled).toBe(false);
			// The leaf move keeps the conversation instance: the asker goes because its prompt left the branch.
			expect(main.instanceId).toBe(instance);
			expect(main.sessionManager.getSessionId()).toBe(sessionId);
			await promptAndSettle(main, laterPrompt);
			expect(JSON.stringify(main.agent.state.messages)).not.toContain(firstPrompt);
			go.resolve();
			await settle(live, manager, main, reports);
			expect(reports).toHaveLength(1);
			expect(reports[0]!.msg.body).toContain(unconfirmed);
			expect(reports[0]!.msg.body).toContain(`session ${sessionId}`);
			// Words true for the reader: this conversation still holds the name, and moved back past the asking turn.
			expect(reports[0]!.msg.body).toContain("moved back past");
			expect(reports[0]!.msg.body).not.toContain("no longer holds your name");
			expect(reports[0]!.msg.body).not.toContain("for this conversation (");
			const atMain = seenBy(main);
			expect(atMain.unmarked).toBe(0);
			expect(atMain.marked).toHaveLength(1);
			// A spawn's yield after the move binds no job; a job the message bound before it keeps the result.
			if (how === "spawned") expect(manager.getJob(child)).toBeUndefined();
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
);

it.each(["spawned", "asked"] as const)(
	"a leaf move that keeps the asking prompt on the branch keeps the asker: the task result once (%s)",
	async how => {
		const manager = new AsyncJobManager({});
		const main = await parentSession(manager);
		await promptAndSettle(main, firstPrompt);
		const instance = main.instanceId;
		const reports = reportsToParent();
		const { live, go } = await ask(manager, main, how);
		try {
			await promptAndSettle(main, secondPrompt);
			const moved = await main.navigateTree(promptEntry(main, secondPrompt), { origin: "outside" });
			expect(moved.cancelled).toBe(false);
			expect(main.instanceId).toBe(instance);
			await promptAndSettle(main, laterPrompt);
			const context = JSON.stringify(main.agent.state.messages);
			expect(context).toContain(firstPrompt);
			expect(context).not.toContain(secondPrompt);
			go.resolve();
			await settle(live, manager, main, reports);
			expect(reports).toHaveLength(0);
			expect(seenBy(main)).toEqual({ marked: [], unmarked: 1 });
			expect(manager.getJob(child)?.ownerInstanceId).toBe(instance);
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
);

it("gives a bare wait in the branch a leaf move took past the asking prompt nothing of the report, which arrives marked", async () => {
	const manager = new AsyncJobManager({});
	const main = await parentSession(manager);
	const reports = reportsToParent();
	await promptAndSettle(main, firstPrompt);
	const { live, go } = await ask(manager, main, "asked");
	// The owner's IRC admission holds the report while the wait reads the job.
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const admit = main.deliverIrcMessage.bind(main);
	vi.spyOn(main, "deliverIrcMessage").mockImplementation(async message => {
		if (message.wakeRelay && message.body.includes(marker)) {
			entered.resolve();
			await release.promise;
		}
		return admit(message);
	});
	try {
		const original = main.instanceId;
		const moved = await main.navigateTree(promptEntry(main, firstPrompt), { origin: "outside" });
		expect(moved.cancelled).toBe(false);
		await promptAndSettle(main, laterPrompt);
		expect(main.instanceId).toBe(original);
		expect(JSON.stringify(main.agent.state.messages)).not.toContain(firstPrompt);
		go.resolve();
		await withTimeout(entered.promise, 5_000, "the real wake report never reached IRC admission");
		const tools = {
			getAgentSession: () => main,
			getAgentId: () => parent,
			asyncJobManager: manager,
			agentRegistry: AgentRegistry.global(),
			settings: Settings.isolated({ "launch.enabled": false }),
		} as unknown as ToolSession;
		const waited = await new WaitTool(tools).execute("wait", {});
		release.resolve();
		await settle(live, manager, main, reports);
		const { marked, unmarked } = seenBy(main);
		expect({
			waitHasReport: JSON.stringify(waited.content).includes(marker),
			marked: marked.length,
			unmarked,
		}).toEqual({ waitHasReport: false, marked: 1, unmarked: 0 });
	} finally {
		release.resolve();
		go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);
