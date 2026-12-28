/**
 * A job result the owner gets by a marked owner report (`sendUnconfirmedOwnerReport`) reaches the owner once: the
 * delivered report consumes the job's result, so a later `wait` does not return it, and a kill snapshot says it was
 * reported by message instead of handing it over again. When the conversation that holds the owner's name as the
 * report lands is the one that asked (its `/new` rolled back), the report says it is that conversation's report;
 * it never says that conversation no longer holds the name, and it does not carry the mark of another
 * conversation's report.
 *
 * The fixtures are wake-owner-report-resend.test.ts's: a real parent AgentSession under the owner's name, a real
 * kept-alive child with the real wake-turn monitor, the real IRC bus. Each row holds the owner's `/new` at its
 * flush, where the session refuses every IRC message, lets the report land there, then lets the `/new` commit or
 * roll back. One row per sender of the marked report that has a job: the job manager's refused and dead-lettered
 * results and a worker's delivery sink; and the wake monitor's end-of-turn report of a turn that settled during a
 * `/new` that rolled back.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { executeCancel } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { conversationOf, type OwnerConversation } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { toJobWire } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs";
import type {
	AsyncJobManagerProtocol,
	WireDeliverySink,
} from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-protocol";
import { RemoteAsyncJobManager } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-remote";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "executor-irc-wake-recovery" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-OWNER-ONCE-6631";
const unconfirmed = "It is not a task result of this conversation.";
const refusal = "is no longer the agent session this message was addressed to";
const reportedLine = "Delivery: already reported to you by IRC message; not repeated here.";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function parentSession(manager: AsyncJobManager): AgentSession {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	return live;
}

const called = (name: string, args: Record<string, unknown> = {}) => ({
	content: [{ type: "toolCall" as const, name, arguments: args }],
});

/** A kept-alive child of `parent`: its wake holds in a tool call until `go`, then yields the marker. */
function yieldingChild(manager: AsyncJobManager, spawner: OwnerConversation | undefined) {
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
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [step, new YieldTool({} as never)],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: (): MockResponse => {
			const call = ++calls;
			if (call === 1) return called(step.name);
			if (call === 2) return called("yield", { data: { result: marker } });
			return { content: ["stop"] };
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
	return { live, ready, go };
}

interface Seen {
	/** Reports marked as another conversation's: a message that says it is no task result here. */
	marked: number;
	/** The first paragraph of each report that says it is this conversation's own, sent as a message. */
	asked: string[];
	/** Every other message that holds the marker: a task result, or an unmarked message. */
	other: number;
}

function seenBy(live: AgentSession): Seen {
	const seen: Seen = { marked: 0, asked: [], other: 0 };
	for (const message of live.agent.state.messages) {
		if (!JSON.stringify(message).includes(marker)) continue;
		const details =
			message.role === "custom" && message.details && typeof message.details === "object"
				? message.details
				: undefined;
		const body = details ? Reflect.get(details, "message") : undefined;
		const relay = details !== undefined && Reflect.get(details, "wakeRelay") === true;
		if (relay && typeof body === "string" && body.includes(unconfirmed)) seen.marked++;
		else if (relay && typeof body === "string" && body.startsWith(`Report from ${child} for this conversation`)) {
			seen.asked.push(body.split("\n\n")[0]!);
		} else seen.other++;
	}
	return seen;
}

/** The first paragraph of the report the asking conversation `asked` gets, as this file expects it. */
function askedReport(asked: OwnerConversation): string {
	const named = asked.sessionId
		? `session ${asked.sessionId}${asked.title ? ` ("${asked.title}")` : ""}`
		: `instance ${asked.instanceId}`;
	return (
		`Report from ${child} for this conversation (${named}), sent as a message because it could not be delivered ` +
		"here as a task result."
	);
}

/**
 * The child's sends to the parent as they enter the bus, with their receipts once they have them; `receipt(n)`
 * settles with the receipt of the n-th send (from 0), whenever that send comes.
 */
function sendsToParent() {
	const sends: Array<{ msg: IrcSend; receipt?: IrcDeliveryReceipt }> = [];
	const receipts: Array<PromiseWithResolvers<IrcDeliveryReceipt>> = [];
	const settled = (n: number) => (receipts[n] ??= Promise.withResolvers<IrcDeliveryReceipt>());
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (msg, signal) => {
		if (msg.from !== child || msg.to !== parent) return send(msg, signal);
		const entry: { msg: IrcSend; receipt?: IrcDeliveryReceipt } = { msg };
		const n = sends.push(entry) - 1;
		entry.receipt = await send(msg, signal);
		settled(n).resolve(entry.receipt);
		return entry.receipt;
	});
	return {
		sends,
		receipt: (n: number, what: string) => withTimeout(settled(n).promise, 5_000, what),
	};
}

/** A `/new` held at its flush ({@link heldNew}). */
interface HeldNew {
	/** Lets the `/new` go on; settles with true once it committed, else with its error's text. */
	release(): Promise<boolean | string>;
	/** Lets the `/new` go on without waiting for it. */
	abandon(): void;
}

/**
 * Holds the next flush of `owner`'s session manager, the one `/new` makes inside its instance change, and starts the
 * `/new`: one that fails at the new file (`rollBack`) puts the conversation that asked back.
 */
async function heldNew(owner: AgentSession, rollBack: boolean): Promise<HeldNew> {
	const reached = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const flush = owner.sessionManager.flush.bind(owner.sessionManager);
	let armed = true;
	vi.spyOn(owner.sessionManager, "flush").mockImplementation(async () => {
		if (armed) {
			armed = false;
			reached.resolve();
			await go.promise;
		}
		return flush();
	});
	if (rollBack) vi.spyOn(owner.sessionManager, "newSession").mockRejectedValueOnce(new Error("disk failed"));
	const ended = owner.newSession().catch((error: unknown) => String(error));
	await withTimeout(reached.promise, 3_000, "the /new did not reach its flush");
	return {
		release: async () => {
			go.resolve();
			return ended;
		},
		abandon: () => go.resolve(),
	};
}

/** The tools of the owner's conversation `main` over `manager`, as its `wait` and its kills read them. */
function ownerTools(main: AgentSession, manager: AsyncJobManager): ToolSession {
	return {
		getAgentSession: () => main,
		getAgentId: () => parent,
		asyncJobManager: manager,
		agentRegistry: AgentRegistry.global(),
		settings: Settings.isolated({ "launch.enabled": false }),
	} as unknown as ToolSession;
}

const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
	result.content.map(block => block.text ?? "").join("\n");

/** What the owner's `wait`, then a kill of the child's job, return after the report: whether they hand it over. */
async function laterReads(main: AgentSession, manager: AsyncJobManager) {
	const tools = ownerTools(main, manager);
	const waited = textOf(await new WaitTool(tools).execute("wait", {}));
	const killed = textOf(await executeCancel(tools, manager, parent, [child]));
	return {
		waitReturnsIt: waited.includes(marker),
		killReturnsIt: killed.includes(marker),
		killDelivery: killed.split("\n").find(line => line.startsWith("Delivery:")) ?? null,
	};
}

/**
 * A worker's job manager over `manager`, as a worker session reaches main's: its delivery sink is the wrapper a
 * worker registers, called by `manager` with the row in wire form, and its other calls are answered by `manager`.
 * `viaWorker` counts the deliveries `manager` handed to the worker's sink.
 */
function workerOver(manager: AsyncJobManager) {
	const state = { viaWorker: 0 };
	const served: Record<string, (...args: never[]) => unknown> = {
		registerDeliverySink: (ownerId: string, sink: WireDeliverySink) => {
			const unregister = manager.registerDeliverySink(ownerId, (jobId, text, job) => {
				state.viaWorker++;
				return sink(jobId, text, job ? toJobWire(job) : undefined);
			});
			return async () => unregister();
		},
		getJob: (id: string) => {
			const job = manager.getJob(id);
			return job ? toJobWire(job) : undefined;
		},
		isJobResultConsumed: (id: string) => manager.isJobResultConsumed(id),
		consumeReportedResult: (ref: { id: string; registration: string }) => manager.consumeReportedResult(ref),
	};
	const remote = {
		callSync: (method: string, ...args: never[]) => {
			const serve = served[method];
			if (!serve) throw new Error(`unexpected call ${method}`);
			return serve(...args);
		},
	} as unknown as RemoteObject<AsyncJobManagerProtocol>;
	return { worker: new RemoteAsyncJobManager(remote), state };
}

it.each([
	["refused by the owner's sink", "commits"],
	["refused by the owner's sink", "rolls back"],
	["dead-lettered with no sink", "commits"],
	["dead-lettered with no sink", "rolls back"],
] as const)(
	"gives the owner a bound job result the job manager %s during its /new once, when the /new %s",
	async (path, ending) => {
		const manager = new AsyncJobManager({});
		const main = parentSession(manager);
		const asked = conversationOf(main)!;
		// The dead letter: a manager where no sink takes deliveries for the owner's name; the owner reads it.
		const publisher = path === "refused by the owner's sink" ? manager : new AsyncJobManager({});
		const toParent = sendsToParent();
		const transition = await heldNew(main, ending === "rolls back");
		try {
			expect(main.instanceId).not.toBe(asked.instanceId);
			publisher.publishCompleted(
				"task",
				child,
				{ text: marker },
				{ id: child, agentId: child, ownerId: parent, ownerInstanceId: asked.instanceId, ownerConversation: asked },
			);
			const first = await toParent.receipt(0, "the job manager sent no report");
			expect(first.error ?? "").toContain(refusal);
			const ended = await transition.release();
			expect(ended === true ? "commits" : String(ended)).toBe(
				ending === "commits" ? "commits" : "Error: disk failed",
			);
			const second = await toParent.receipt(1, "the refused report was not sent again once the /new ended");
			expect(["injected", "woken"]).toContain(second.outcome);
			await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
			const state = {
				conversation: main.instanceId === asked.instanceId ? "asked" : "new",
				seen: seenBy(main),
				sends: toParent.sends.length,
				...(await laterReads(main, publisher)),
			};
			console.log(`once ${path} / ${ending}: ${JSON.stringify(state)}`);
			expect(state).toEqual({
				conversation: ending === "commits" ? "new" : "asked",
				seen:
					ending === "commits"
						? { marked: 1, asked: [], other: 0 }
						: { marked: 0, asked: [askedReport(asked)], other: 0 },
				sends: 2,
				waitReturnsIt: false,
				killReturnsIt: false,
				// The owner's own manager drops the row at the /new's commit, with every settled job of the conversation
				// the /new leaves; any other row says where its result went.
				killDelivery: ending === "commits" && publisher === manager ? null : reportedLine,
			});
		} finally {
			transition.abandon();
			await manager.dispose({ timeoutMs: 1_000 });
			if (publisher !== manager) await publisher.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);

it.each(["commits", "rolls back"] as const)(
	"gives the owner a result a worker's delivery sink refuses during its /new once, when the /new %s",
	async ending => {
		const manager = new AsyncJobManager({});
		const main = parentSession(manager);
		const asked = conversationOf(main)!;
		// The owner's sink is the worker's now: main hands the owner's deliveries to the worker's wrapper.
		const { worker, state: through } = workerOver(manager);
		const delivered: string[] = [];
		worker.registerDeliverySink(parent, (_jobId, text) => void delivered.push(text), {
			instanceId: () => main.instanceId,
		});
		const toParent = sendsToParent();
		const transition = await heldNew(main, ending === "rolls back");
		try {
			expect(main.instanceId).not.toBe(asked.instanceId);
			manager.publishCompleted(
				"task",
				child,
				{ text: marker },
				{ id: child, agentId: child, ownerId: parent, ownerInstanceId: asked.instanceId, ownerConversation: asked },
			);
			const first = await toParent.receipt(0, "the worker's sink sent no report");
			expect(first.error ?? "").toContain(refusal);
			const ended = await transition.release();
			expect(ended === true ? "commits" : String(ended)).toBe(
				ending === "commits" ? "commits" : "Error: disk failed",
			);
			const second = await toParent.receipt(1, "the refused report was not sent again once the /new ended");
			expect(["injected", "woken"]).toContain(second.outcome);
			await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
			const state = {
				viaWorker: through.viaWorker,
				delivered,
				conversation: main.instanceId === asked.instanceId ? "asked" : "new",
				seen: seenBy(main),
				sends: toParent.sends.length,
				...(await laterReads(main, manager)),
			};
			console.log(`once worker sink / ${ending}: ${JSON.stringify(state)}`);
			expect(state).toEqual({
				viaWorker: 1,
				delivered: [],
				conversation: ending === "commits" ? "new" : "asked",
				seen:
					ending === "commits"
						? { marked: 1, asked: [], other: 0 }
						: { marked: 0, asked: [askedReport(asked)], other: 0 },
				sends: 2,
				waitReturnsIt: false,
				killReturnsIt: false,
				killDelivery: ending === "commits" ? null : reportedLine,
			});
		} finally {
			transition.abandon();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);

it("reports a wake turn that settled during the owner's /new to the conversation that asked, once, when the /new rolls back", async () => {
	const manager = new AsyncJobManager({});
	const main = parentSession(manager);
	const asked = conversationOf(main)!;
	const { live, ready, go } = yieldingChild(manager, asked);
	const toParent = sendsToParent();
	let transition: HeldNew | undefined;
	try {
		const woke = await IrcBus.global().send({
			from: parent,
			to: child,
			body: "progress for everyone",
			broadcast: true,
			fromInstance: main.instanceId,
		});
		expect(woke.outcome).toBe("woken");
		await withTimeout(ready.promise, 3_000, "the broadcast did not wake the child");
		transition = await heldNew(main, true);
		expect(main.instanceId).not.toBe(asked.instanceId);
		// The turn settles while the /new still runs: the owner's session refuses its report.
		go.resolve();
		const first = await toParent.receipt(0, "the child sent no report");
		expect(first.error ?? "").toContain(refusal);
		expect(String(await transition.release())).toBe("Error: disk failed");
		const second = await toParent.receipt(1, "the refused report was not sent again once the /new rolled back");
		expect(["injected", "woken"]).toContain(second.outcome);
		await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
		await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
		await manager.waitForAll();
		await manager.drainDeliveries({ filter: { ownerId: parent } });
		await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
		const waited = textOf(await new WaitTool(ownerTools(main, manager)).execute("wait", {}));
		const state = {
			conversation: main.instanceId === asked.instanceId ? "asked" : "new",
			seen: seenBy(main),
			sends: toParent.sends.length,
			waitReturnsIt: waited.includes(marker),
		};
		console.log(
			`once wake turn / rolls back: ${JSON.stringify({ ...state, job: manager.getJob(child)?.status ?? null })}`,
		);
		expect(state).toEqual({
			conversation: "asked",
			seen: { marked: 0, asked: [askedReport(asked)], other: 0 },
			sends: 2,
			waitReturnsIt: false,
		});
	} finally {
		transition?.abandon();
		go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);
