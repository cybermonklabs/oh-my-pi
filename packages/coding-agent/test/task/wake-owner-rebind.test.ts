/**
 * The two-asker decision of a wake turn's owner rule: when two conversations of the owner asked for a turn's report,
 * it goes to the one that holds the owner's name as the turn settles. A later asker's consumed steer rebinds a job
 * bound to an earlier asker, or to none, to itself, where the job manager keeps the job: in this thread, or on main
 * for a subagent worker's manager, its queued deliveries included. The rebound job never goes to a conversation that
 * did not ask, and the conversation it was bound to before does not take it.
 *
 * When no record holds the owner's name, the bus refuses the marked report (`Unknown agent`), and the result stays
 * readable: a later conversation under the owner's name reads the job at `proc://<child>`, and the child's
 * transcript keeps it at `history://<child>`.
 *
 * The same holds for a result whose report was lost: the notice tells the owner that a `wait` takes it, and a `wait`
 * takes it on a worker's manager as on a local one.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	type AsyncJobDeliverySink,
	AsyncJobManager,
	type AsyncJobManagerApi,
	NO_OWNER_CONVERSATION,
} from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { WorkerThreadLink } from "@oh-my-pi/pi-coding-agent/thread/protocol";
import { IRC_BUS_KIND, type IrcBusProtocol } from "@oh-my-pi/pi-coding-agent/thread/services/agents-protocol";
import { type RpcFrame, RpcLink, type RpcServe } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { asyncJobsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs";
import { RemoteAsyncJobManager } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-remote";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { JobManagerHostApi } from "../fixtures/remote-job-manager-host";
import { useRouteRows } from "../helpers/model-route-rows";
import { inspectedResult } from "../helpers/job-result";

const rows = useRouteRows({ name: "wake-owner-rebind" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-ASKING-CONVERSATION-7641";
const unconfirmed = "It is not a task result of this conversation.";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

type ManagerKind = "local" | "remote";

/**
 * This thread's bus, served to the thread that holds the job manager as main serves it to a worker. Main holds both
 * in a running agent, so what the manager sends — the notice of a lost report — goes out where the owner's name is
 * registered; here the manager is in the host worker, and reaches this bus over the link.
 */
function serveTestBus(): RpcServe<IrcBus, IrcBusProtocol> {
	return {
		send: (bus, msg, signal, onKept) => bus.send(msg, signal, onKept),
		retract: (bus, agentId, from, bodyIncludes) => bus.retract(agentId, from, bodyIncludes),
		sentSince: (bus, from, to, sinceTs, toInstance) => bus.sentSince(from, to, sinceTs, toInstance),
		sentRunsSince: (bus, from, to, sinceTs, sessionKey, toInstance) =>
			bus.sentRunsSince(from, to, sinceTs, sessionKey, toInstance),
		unansweredSends: (bus, from, sinceTs, fromInstance) => bus.unansweredSends(from, sinceTs, fromInstance),
		trackQueuedSend: (bus, from, targets, settled, options) => bus.trackQueuedSend(from, targets, settled, options),
		pendingReplyDeliveries: (bus, from, to, sinceTs) => bus.pendingReplyDeliveries(from, to, sinceTs),
		repliesSince: (bus, from, to, sinceTs, sessionKey, toInstance) =>
			bus.repliesSince(from, to, sinceTs, sessionKey, toInstance),
		onQueuedSendSettled: (bus, to, listener) => bus.onQueuedSendSettled(to, listener),
		wait: (bus, agentId, filter, timeoutMs, signal, options) => bus.wait(agentId, filter, timeoutMs, signal, options),
		take: (bus, agentId, from, instanceId) => bus.take(agentId, from, instanceId),
		unreadCount: (bus, agentId) => bus.unreadCount(agentId),
		recordReply: (bus, from, to, toInstance) => bus.recordReply(from, to, toInstance),
		forgetAgent: (bus, agentId) => bus.forgetAgent(agentId),
		holdSentMarks: (bus, agentId) => bus.holdSentMarks(agentId),
		answered: (bus, from, message) => bus.answered(from, message),
		holdUndelivered: (bus, to, messages, stop) => bus.holdUndelivered(to, messages, stop),
		deliverHeld: (bus, to) => bus.deliverHeld(to),
		heldEpoch: bus => bus.heldEpoch(),
	};
}

/**
 * Main's job manager in a worker (`test/fixtures/remote-job-manager-host.ts`), reached from this thread as a
 * subagent worker reaches it: a `RemoteAsyncJobManager` over `callSync`. The worker stops after the row's sessions
 * are disposed.
 */
async function remoteJobManager(): Promise<AsyncJobManagerApi> {
	const worker = new Worker(new URL("../fixtures/remote-job-manager-host.ts", import.meta.url).href, {
		type: "module",
	});
	const channel = new MessageChannel();
	rows.onCleanup(() => {
		channel.port1.close();
		worker.terminate();
	});
	const counter = new SharedArrayBuffer(4);
	const ready = Promise.withResolvers<void>();
	const onReady = (event: MessageEvent): void => {
		if (!event.data?.ready) return;
		worker.removeEventListener("message", onReady);
		ready.resolve();
	};
	worker.addEventListener("message", onReady);
	worker.postMessage({ channel: channel.port2, counter }, [channel.port2]);
	await withTimeout(ready.promise, 10_000, "The job manager worker did not start");
	const link = new RpcLink<Record<string, never>, JobManagerHostApi>(
		{
			send: frame => worker.postMessage(frame),
			listen: handler => {
				const listener = (event: MessageEvent<RpcFrame>): void => handler(event.data);
				worker.addEventListener("message", listener);
				return () => worker.removeEventListener("message", listener);
			},
		},
		{ name: "remote-job-manager-client", sync: { port: channel.port1, counter: new Int32Array(counter) } },
	);
	link.exportClass<IrcBus, IrcBusProtocol>(
		IRC_BUS_KIND,
		(value): value is IrcBus => value instanceof IrcBus,
		serveTestBus(),
	);
	asyncJobsThreadService.installWorker?.(link as unknown as WorkerThreadLink);
	const manager = await withTimeout(link.call("manager"), 3_000, "The job manager worker did not answer");
	expect(manager).toBeInstanceOf(RemoteAsyncJobManager);
	await withTimeout(link.call("useBus", IrcBus.global()), 3_000, "The job manager worker took no bus");
	return manager;
}

/** A job manager of `kind`, and its end: a local one is disposed, a remote one ends with its worker. */
async function jobManager(kind: ManagerKind): Promise<{ manager: AsyncJobManagerApi; end: () => Promise<void> }> {
	if (kind === "remote") return { manager: await remoteJobManager(), end: async () => {} };
	const manager = new AsyncJobManager({});
	const end = async (): Promise<void> => {
		await manager.dispose({ timeoutMs: 1_000 });
	};
	return { manager, end };
}

/**
 * A parent conversation that takes the owner's name from the conversation that held it: a main session whose
 * delivery sink takes its own instance only.
 */
function nameHolder(manager: AsyncJobManagerApi): AgentSession {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	return live;
}

/** A {@link nameHolder} titled `title`, which a marked report names. */
async function parentSession(manager: AsyncJobManagerApi, title: string): Promise<AgentSession> {
	const live = nameHolder(manager);
	await live.sessionManager.setSessionName(title, "user");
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

/**
 * A kept-alive child of `parent` whose first wake request holds in a tool call, then answers with the marker. `reply`
 * runs as each later request is made: after the steers the held call let in have entered the turn.
 */
function heldChild(manager: AsyncJobManagerApi, options: { reply?: (call: number) => void } = {}) {
	const held = holdStep();
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [held.step],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: (): MockResponse => {
			const call = ++calls;
			if (call === 1) return { content: [{ type: "toolCall", name: held.step.name, arguments: {} }] };
			options.reply?.(call);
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

/** The sends of one agent to another as they enter the bus, each with the receipt the bus gave it. */
type SendCapture = Array<{ msg: IrcSend; receipt: Promise<IrcDeliveryReceipt> }> & {
	/**
	 * The send at `n` once it entered the bus. The notice of a lost report is queued by the claim's settlement,
	 * which crosses the worker link for a remote manager, so it enters after the report's own receipt.
	 */
	nth(n: number, what: string): Promise<{ msg: IrcSend; receipt: Promise<IrcDeliveryReceipt> }>;
};

/** The sends of `from` to `to` as they enter the bus, each with the receipt the bus gave it. */
function sendsOf(from: string, to: string): SendCapture {
	const arrivals: Array<PromiseWithResolvers<void>> = [];
	const arrived = (n: number): PromiseWithResolvers<void> => (arrivals[n] ??= Promise.withResolvers<void>());
	const sends = [] as unknown as SendCapture;
	sends.nth = (n, what) =>
		withTimeout(
			arrived(n).promise.then(() => sends[n]!),
			5_000,
			what,
		);
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation((msg, signal, onKept) => {
		const receipt = send(msg, signal, onKept);
		if (msg.from === from && msg.to === to) {
			arrived(sends.push({ msg, receipt }) - 1).resolve();
		}
		return receipt;
	});
	return sends;
}

async function settle(live: AgentSession, manager: AsyncJobManagerApi, ...owners: AgentSession[]): Promise<void> {
	await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
	await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
	await manager.waitForAll();
	await manager.drainDeliveries({ filter: { ownerId: parent } });
	for (const owner of owners) await withTimeout(owner.waitForIdle(), 5_000, "a parent did not finish");
}

/** A wake from `asker`, stamped with its conversation as its send captures it. */
function askFrom(asker: AgentSession, body: string) {
	return IrcBus.global().send({
		from: parent,
		to: child,
		body,
		fromInstance: asker.instanceId,
		fromSession: sessionNameOf(asker),
	});
}

/**
 * The reader's round-5 repro: the first conversation's stamped wake bound the job (or no record held the owner's
 * name, and the job is bound to none); a second conversation takes the name and asks, and its steer is consumed.
 * The report goes to the second, as its task result, never as a marked report to the name.
 */
it.each([
	["local", "asker"],
	["local", "none"],
	["remote", "asker"],
	["remote", "none"],
] as const)("the asker holding the owner's name takes the wake job: %s manager, bound to %s", async (kind, bound) => {
	const { manager, end } = await jobManager(kind);
	const first = await parentSession(manager, "first owner");
	const { live, ready, go } = heldChild(manager);
	const toParent = sendsOf(child, parent);
	try {
		if (bound === "none") expect(AgentRegistry.global().unregister(parent)).toBe(true);
		expect((await askFrom(first, "initial work")).outcome).toBe("woken");
		await withTimeout(ready.promise, 3_000, "the wake did not start");
		const boundTo = bound === "asker" ? first.instanceId : NO_OWNER_CONVERSATION;
		expect(manager.getJob(child)?.ownerInstanceId).toBe(boundTo);
		const second = await parentSession(manager, "second owner");
		expect((await askFrom(second, "send me your report")).outcome).toBe("injected");
		go.resolve();
		await settle(live, manager, first, second);
		const job = manager.getJob(child);
		expect(job?.ownerInstanceId).toBe(second.instanceId);
		expect(job?.status).toBe("completed");
		expect(inspectedResult(manager, job)?.text).toContain(marker);
		expect(seenBy(second)).toEqual({ marked: [], unmarked: 1 });
		expect(seenBy(first)).toEqual({ marked: [], unmarked: 0 });
		expect(toParent).toHaveLength(0);
	} finally {
		go.resolve();
		await end();
	}
});

/**
 * After the second conversation's steer rebound the job, a third that never asked takes the owner's name before the
 * turn settles: the job stays the second's, the third's sink refuses it, and the name gets one marked report naming
 * the second conversation, never the first one the job was bound to before.
 */
it.each(["local", "remote"] as const)(
	"a rebound wake job goes to no conversation that did not ask: %s manager",
	async kind => {
		const { manager, end } = await jobManager(kind);
		const first = await parentSession(manager, "first owner");
		// The third conversation takes the name as the child's last request is made: after the steer entered the
		// turn, before the turn settles.
		const third = Promise.withResolvers<AgentSession>();
		const { live, ready, go } = heldChild(manager, {
			reply: call => {
				if (call === 2) third.resolve(nameHolder(manager));
			},
		});
		const toParent = sendsOf(child, parent);
		try {
			expect((await askFrom(first, "initial work")).outcome).toBe("woken");
			await withTimeout(ready.promise, 3_000, "the wake did not start");
			const second = await parentSession(manager, "second owner");
			expect((await askFrom(second, "send me your report")).outcome).toBe("injected");
			go.resolve();
			await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
			const after = await withTimeout(third.promise, 1_000, "No third conversation took the owner's name");
			await settle(live, manager, first, second, after);
			const job = manager.getJob(child);
			expect(job?.ownerInstanceId).toBe(second.instanceId);
			expect(job?.status).toBe("completed");
			const atThird = seenBy(after);
			expect(atThird.unmarked).toBe(0);
			expect(atThird.marked).toHaveLength(1);
			expect(atThird.marked[0]).toContain(`session ${second.sessionManager.getSessionId()} ("second owner")`);
			expect(atThird.marked[0]).not.toContain("first owner");
			expect(seenBy(first)).toEqual({ marked: [], unmarked: 0 });
			expect(seenBy(second)).toEqual({ marked: [], unmarked: 0 });
			expect(toParent).toHaveLength(1);
			expect(toParent[0]!.msg.toInstance).toBeUndefined();
		} finally {
			go.resolve();
			await end();
		}
	},
);

/**
 * A job whose delivery already waits for a retry, bound to the first conversation, is rebound to the second: the
 * retry goes to the second's sink, and the first's sink, still registered under the owner's name, refuses it and
 * the name gets the marked report naming the second.
 */
it.each([
	["local", "new"],
	["local", "old"],
	["remote", "new"],
	["remote", "old"],
] as const)("a rebind moves a queued delivery to the asking conversation: %s manager, %s sink", async (kind, sink) => {
	const { manager, end } = await jobManager(kind);
	const toParent = sendsOf(child, parent);
	const result = Promise.withResolvers<string>();
	const attempts: string[] = [];
	const sinkOf =
		(name: string): AsyncJobDeliverySink =>
		(_jobId, text) => {
			attempts.push(`${name}: ${text}`);
			if (attempts.length > 1) return;
			// The first conversation's sink takes the first attempt and fails: the delivery waits for a retry.
			throw new Error("the first conversation's sink failed");
		};
	try {
		manager.registerDeliverySink(parent, sinkOf("first"), { instanceId: () => "first-conversation" });
		const jobId = manager.register("task", child, async () => ({ text: await result.promise }), {
			id: child,
			agentId: child,
			ownerId: parent,
			ownerInstanceId: "first-conversation",
			ownerConversation: { instanceId: "first-conversation", sessionId: "first-session", title: "first owner" },
		});
		const registration = manager.getJob(jobId)?.registration;
		expect(registration).toBeString();
		const settled = Promise.withResolvers<void>();
		const stopListening = manager.onDeliverySettled(() => settled.resolve());
		result.resolve(marker);
		await withTimeout(settled.promise, 5_000, "the first attempt did not settle");
		stopListening();
		expect(attempts).toEqual([`first: ${marker}`]);
		// The control: the delivery waits in the queue, bound to the first conversation.
		expect(manager.getDeliveryState({ ownerId: parent }).queued).toBe(1);
		expect(
			manager.rebindOwnerConversation(
				{ id: jobId, registration: registration! },
				{
					ownerInstanceId: "second-conversation",
					ownerConversation: {
						instanceId: "second-conversation",
						sessionId: "second-session",
						title: "second owner",
					},
				},
			),
		).toBe(true);
		expect(manager.getJob(jobId)?.ownerInstanceId).toBe("second-conversation");
		if (sink === "new") {
			manager.registerDeliverySink(parent, sinkOf("second"), { instanceId: () => "second-conversation" });
		}
		expect(await manager.drainDeliveries({ timeoutMs: 10_000, filter: { ownerId: parent } })).toBe(true);
		await Promise.all(toParent.map(send => send.receipt));
		if (sink === "new") {
			expect(attempts).toEqual([`first: ${marker}`, `second: ${marker}`]);
			expect(toParent).toHaveLength(0);
		} else {
			expect(attempts).toEqual([`first: ${marker}`]);
			// The report reached no one and is sent no more, so the report is lost: the owner gets it, and then the
			// notice that names the job keeping the result and carries none of it. The notice follows the claim's
			// settlement, which crosses the worker link for a remote manager.
			await toParent.nth(1, "the owner was not told the report was lost");
			expect(toParent).toHaveLength(2);
			expect(toParent[0]!.msg.body).toContain(`session second-session ("second owner")`);
			expect(toParent[0]!.msg.body).toContain(unconfirmed);
			expect(toParent[0]!.msg.body).toContain(marker);
			expect(toParent[1]!.msg.body).toContain(`Job ${jobId} keeps its result`);
			expect(toParent[1]!.msg.body).not.toContain(marker);
		}
	} finally {
		result.resolve(marker);
		await end();
	}
});

/**
 * What a tool call of a conversation under the owner's name reads internal URLs with; no service broker, so
 * `proc://` lists jobs and agents only.
 */
function ownerToolSession(live: AgentSession, manager: AsyncJobManagerApi): ToolSession {
	return {
		cwd: rows.dir,
		hasUI: false,
		taskDepth: 0,
		settings: Settings.isolated({ "launch.enabled": false }),
		getAgentId: () => parent,
		getAgentSession: () => live,
		getSessionFile: () => null,
		asyncJobManager: manager,
	} as unknown as ToolSession;
}

/**
 * No record holds the owner's name: the job is bound to none, the asking conversation's sink refuses it, and the
 * marked report to the name fails at once (`Unknown agent`). That is no drop: the job row keeps the result, and a
 * later conversation under the owner's name reads at `proc://<child>` the job's status and where its full result
 * stays readable, `agent://<child>` and `history://<child>`, never the result itself: `proc://` gives a result body
 * only to the asking instance with its asking turn on its branch. `body` runs with that later conversation's read.
 */
async function refusedReportReadLater(
	body: (read: { later: AgentSession; session: ToolSession; content: string }) => Promise<void>,
): Promise<void> {
	const manager = new AsyncJobManager({});
	const first = await parentSession(manager, "first owner");
	const { live, ready, go } = heldChild(manager);
	const toParent = sendsOf(child, parent);
	try {
		expect(AgentRegistry.global().unregister(parent)).toBe(true);
		expect((await askFrom(first, "initial work")).outcome).toBe("woken");
		await withTimeout(ready.promise, 3_000, "the wake did not start");
		expect(manager.getJob(child)?.ownerInstanceId).toBe(NO_OWNER_CONVERSATION);
		go.resolve();
		await settle(live, manager, first);
		// The report failed for good, so the owner is told of the loss; that notice reaches no one either, since
		// the owner's name is gone, and the row keeps the result for whoever takes the name next.
		await toParent.nth(1, "the owner was not told the report was lost");
		expect(toParent).toHaveLength(2);
		const refused = await toParent[0]!.receipt;
		expect(refused.outcome).toBe("failed");
		expect(refused.error).toContain(`Unknown agent "${parent}"`);
		expect(toParent[1]!.msg.body).toContain(`Job ${child} keeps its result`);
		expect((await toParent[1]!.receipt).outcome).toBe("failed");
		expect(seenBy(first)).toEqual({ marked: [], unmarked: 0 });
		const job = manager.getJob(child);
		expect(job?.status).toBe("completed");
		expect(inspectedResult(manager, job)?.text).toContain(marker);
		// The report that failed for good handed the result's claim back: nobody holds it.
		expect(manager.resultClaimHolder(child)).toBeUndefined();

		const later = await parentSession(manager, "later owner");
		const session = ownerToolSession(later, manager);
		const read = await InternalUrlRouter.instance().resolve(`proc://${child}`, { session });
		await body({ later, session, content: read.content });
		// Reading delivers nothing: the later conversation got no result and no report, and nobody took the claim.
		expect(seenBy(later)).toEqual({ marked: [], unmarked: 0 });
		expect(manager.resultClaimHolder(child)).toBeUndefined();
	} finally {
		go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}

it("shows a later conversation of the owner the result of a report that failed for good (INFRA-3570)", async () => {
	await refusedReportReadLater(async ({ session, content }) => {
		expect(content).toContain(`${child} [task] — completed`);
		// The report was lost, so its result is open to any conversation of the owner's name, as the lost-report
		// notice says: this conversation reads it, and `proc://` keeps the claim where it was.
		expect(content).toContain(marker);
		expect(content).not.toContain("This conversation sees its status only.");
		// No promise the result goes anywhere: its report failed for good.
		expect(content).not.toContain("Its result goes to that conversation");
		await expect(InternalUrlRouter.instance().resolve("proc://NoSuchJob", { session })).rejects.toThrow(
			"Background job or service not found",
		);
	});
});

it("resolves each address of a result whose report failed for good to that result", async () => {
	await refusedReportReadLater(async ({ session, content }) => {
		const router = InternalUrlRouter.instance();
		// Whatever `proc://` names of them, both addresses of the agent hold the result.
		const named = content.match(/\b(?:agent|history):\/\/[\w-]+/g) ?? [];
		expect(named.every(address => address.endsWith(`//${child}`))).toBe(true);
		for (const address of [`agent://${child}`, `history://${child}`]) {
			const resolved = await router.resolve(address, { session });
			expect({ address, holdsResult: resolved.content.includes(marker) }).toEqual({ address, holdsResult: true });
		}
		// Controls: an address of no agent resolves to nothing.
		await expect(router.resolve("history://NoSuchAgent")).rejects.toThrow("Unknown agent");
		await expect(router.resolve("agent://NoSuchAgent", { session })).rejects.toThrow();
	});
});

// A notice that the result is kept must be actionable by the conversation it reaches, on either manager: a
// worker-backed `wait` reads the lost report's result as a local one does, whether or not the owner still holds
// the asking entry the report was bound to.
it.each([
	{ kind: "local", holdsAsk: false },
	{ kind: "remote", holdsAsk: true },
	{ kind: "remote", holdsAsk: false },
] as const)(
	"a lost-report notice is actionable after a leaf move ($kind, holds ask: $holdsAsk)",
	async ({ kind, holdsAsk }) => {
		const { manager, end } = await jobManager(kind);
		const ownerId = "MovedOwner";
		const lostAsk = "asking-entry-left-by-owner";
		const payload = "WAKE-R18-REMOTE-LEAF-RESULT";
		const registry = AgentRegistry.global();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "holdsEntry").mockImplementation(entry => entry !== lostAsk || holdsAsk);
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		const told = Promise.withResolvers<string>();
		vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
			if (message.body.includes("was lost before it was read")) told.resolve(message.body);
			return "injected";
		});
		try {
			// An unbound delivery dead-letters without starting an automatic report. The report's stored ask still
			// goes through both the manager's wire serialization and the caller's local leaf check.
			const jobId = manager.publishCompleted(
				"task",
				"lost report",
				{ text: payload },
				{
					id: "lost-remote-ask",
					ownerId,
					agentId: "Child",
					ownerConversation: { instanceId: live.instanceId, entryId: lostAsk },
				},
			);
			const job = manager.getJob(jobId)!;
			const ref = { id: jobId, registration: job.registration };
			expect(job.ownerConversation?.entryId).toBe(lostAsk);
			const claim = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			if (!claim.won) throw new Error(`could not start report: ${claim.reason}`);
			claim.settle(false);
			expect(await withTimeout(told.promise, 5_000, "the manager did not send the loss notice")).toContain(
				`Job ${jobId} keeps its result`,
			);
			expect(manager.resultClaimHolder(jobId, job.registration)).toBeUndefined();
			const tool = new WaitTool({
				cwd: rows.dir,
				hasUI: false,
				taskDepth: 0,
				settings: Settings.isolated({ "launch.enabled": false }),
				getAgentId: () => ownerId,
				getAgentSession: () => live,
				getSessionFile: () => null,
				asyncJobManager: manager,
				agentRegistry: registry,
			} as unknown as ToolSession);
			const viewer = { instanceId: live.instanceId, holdsEntry: live.holdsEntry.bind(live) };
			const result = await tool.execute("wake-r18-leaf", {});
			const text = result.content.map(item => (item.type === "text" ? item.text : "")).join("\n");
			const open = manager.resultIsOpenTo(ref, viewer);
			console.log(`wake leaf ${kind}, holds asking entry ${holdsAsk}, can read ${open}:`, text);
			expect(text).toContain(payload);
		} finally {
			await end();
		}
	},
	30_000,
);

// A job id is free again once its row is gone, and a later job takes it. The asking entry that authorizes a read
// belongs to the registration whose result it is: the branch that still holds the older job's ask reads the older
// result, and the branch that holds only the later job's ask does not, on a worker's manager as on a local one.
it.each([
	{ kind: "local", branch: "older" },
	{ kind: "local", branch: "later" },
	{ kind: "remote", branch: "older" },
	{ kind: "remote", branch: "later" },
] as const)(
	"a reused job id moves no read authorization ($kind, branch holds the $branch ask)",
	async ({ kind, branch }) => {
		const { manager, end } = await jobManager(kind);
		const ownerId = "ReusedIdOwner";
		const olderAsk = "ask-of-the-older-job";
		const laterAsk = "ask-of-the-later-job";
		const payload = "WAKE-R20-OLDER-REUSED-RESULT";
		const registry = AgentRegistry.global();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		const holds = branch === "older" ? olderAsk : laterAsk;
		vi.spyOn(live, "holdsEntry").mockImplementation(entry => entry === holds);
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		// The owner admits nothing, so its mailbox keeps the older report and that report holds the older result.
		vi.spyOn(live, "deliverIrcMessage").mockRejectedValue(new Error("the owner admits nothing"));
		const kept = Promise.withResolvers<void>();
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		vi.spyOn(bus, "send").mockImplementation(async (...args) => {
			const receipt = await send(...args);
			if (args[0].body.includes(payload) && receipt.kept) kept.resolve();
			return receipt;
		});
		try {
			const olderId = manager.publishCompleted(
				"task",
				"older result",
				{ text: payload },
				{
					id: "reused-row",
					ownerId,
					agentId: "OlderChild",
					ownerInstanceId: live.instanceId,
					ownerConversation: { instanceId: live.instanceId, entryId: olderAsk },
				},
			);
			const olderJob = manager.getJob(olderId)!;
			const olderRef = { id: olderId, registration: olderJob.registration };
			await withTimeout(kept.promise, 5_000, "the older report never entered the mailbox");
			// The older row goes while its report still holds its result, which frees the id for a later job.
			expect(manager.evictCompletedJobs({ ownerId })).toBe(1);
			expect(manager.getJob(olderId)).toBeUndefined();
			const laterId = manager.publishCompleted(
				"task",
				"later result",
				{ text: "WAKE-R20-LATER-RESULT" },
				{
					id: olderId,
					ownerId,
					agentId: "LaterChild",
					ownerInstanceId: live.instanceId,
					ownerConversation: { instanceId: live.instanceId, entryId: laterAsk },
				},
			);
			expect(laterId).toBe(olderId);
			expect(manager.getJob(laterId)?.registration).not.toBe(olderRef.registration);
			const viewer = { instanceId: live.instanceId, holdsEntry: live.holdsEntry.bind(live) };
			const open = manager.resultIsOpenTo(olderRef, viewer);
			const seen = manager.inspectResult(olderRef, viewer);
			console.log(`reused id on the ${kind} manager, branch holds the ${branch} ask, can read ${open}`);
			expect({ open, result: seen.visible ? seen.payload.text : seen.reason }).toEqual(
				branch === "older" ? { open: true, result: payload } : { open: false, result: "left" },
			);
		} finally {
			await end();
		}
	},
	30_000,
);

// The control of the row above: with no reuse at all, a worker's manager reads the live original row through the
// same check, and refuses a branch that holds another job's ask. A fix that answered for the wrong registration,
// or for none, shows here as well as in the reused-id row.
it.each([
	{ branch: "own", open: true },
	{ branch: "other", open: false },
] as const)(
	"a worker reads a live original row's result for the branch that holds its own ask (branch holds the $branch ask)",
	async ({ branch, open: expected }) => {
		const { manager, end } = await jobManager("remote");
		const ownerId = "LiveRowOwner";
		const ownAsk = "ask-of-the-live-job";
		const otherAsk = "ask-of-another-job";
		const payload = "WAKE-R21-LIVE-ROW-RESULT";
		const registry = AgentRegistry.global();
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		vi.spyOn(live, "holdsEntry").mockImplementation(entry => entry === (branch === "own" ? ownAsk : otherAsk));
		registry.register({ id: ownerId, kind: "main", displayName: ownerId, status: "idle", session: live });
		try {
			const jobId = manager.publishCompleted(
				"task",
				"live result",
				{ text: payload },
				{
					id: "live-row",
					ownerId,
					agentId: "Child",
					ownerInstanceId: live.instanceId,
					ownerConversation: { instanceId: live.instanceId, entryId: ownAsk },
				},
			);
			const job = manager.getJob(jobId)!;
			const ref = { id: jobId, registration: job.registration };
			const viewer = { instanceId: live.instanceId, holdsEntry: live.holdsEntry.bind(live) };
			const open = manager.resultIsOpenTo(ref, viewer);
			const seen = manager.inspectResult(ref, viewer);
			console.log(`live original row on the remote manager, branch holds the ${branch} ask, can read ${open}`);
			expect({ open, result: seen.visible ? seen.payload.text : seen.reason }).toEqual(
				expected ? { open: true, result: payload } : { open: false, result: "left" },
			);
		} finally {
			await end();
		}
	},
	30_000,
);
