/**
 * A parent conversation waits (`wait`) on the job of a wake turn it asked for, and another conversation that takes
 * the parent's name asks the same turn before it settles. That asker's consumed steer rebinds the job to it, so the
 * turn's report is its task result: the first conversation's wait ends, says the job moved to another conversation
 * of its name, and takes nothing; the asker gets the report once, as its task result or, when it waits too, as its
 * wait's result. When no other conversation asks, the first wait takes the result, once. Each row runs with the job
 * manager in this thread and with main's manager reached as a subagent worker reaches it.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { WorkerThreadLink } from "@oh-my-pi/pi-coding-agent/thread/protocol";
import { type RpcFrame, RpcLink } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { asyncJobsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs";
import { RemoteAsyncJobManager } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-remote";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { JobManagerHostApi } from "../fixtures/remote-job-manager-host";
import { useRouteRows } from "../helpers/model-route-rows";
import { inspectedResult } from "../helpers/job-result";

const rows = useRouteRows({ name: "wake-wait-rebound" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-ASKING-CONVERSATION-5319";
const unconfirmed = "It is not a task result of this conversation.";
const movedLine = `\`${child}\` [task] moved to another conversation under your name`;

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

type ManagerKind = "local" | "remote";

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
	asyncJobsThreadService.installWorker?.(link as unknown as WorkerThreadLink);
	const manager = await withTimeout(link.call("manager"), 3_000, "The job manager worker did not answer");
	expect(manager).toBeInstanceOf(RemoteAsyncJobManager);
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
 * A parent conversation titled `title` that takes the owner's name from the conversation that held it: a main
 * session whose delivery sink takes its own instance only.
 */
async function parentSession(manager: AsyncJobManagerApi, title: string): Promise<AgentSession> {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	await live.sessionManager.setSessionName(title, "user");
	return live;
}

/** A tool call that holds until `go` resolves, and tells `ready` when it starts. */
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
 * A kept-alive child of `parent` whose first wake request holds in a tool call, then answers with the marker: a
 * steer sent while the call holds enters the turn after it.
 */
function heldChild(manager: AsyncJobManagerApi) {
	const held = holdStep();
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [held.step],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: (): MockResponse => {
			calls++;
			if (calls === 1) return { content: [{ type: "toolCall", name: held.step.name, arguments: {} }] };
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
	/** Every other record that holds the marker: a job result, or an unmarked message. */
	unmarked: number;
}

/** The records of `live`'s transcript that hold the marker. */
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

/** The sends of `from` to `to` as they enter the bus, each with the receipt the bus gave it. */
function sendsOf(from: string, to: string): Array<{ msg: IrcSend; receipt: Promise<IrcDeliveryReceipt> }> {
	const sends: Array<{ msg: IrcSend; receipt: Promise<IrcDeliveryReceipt> }> = [];
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation((msg, signal, onKept) => {
		const receipt = send(msg, signal, onKept);
		if (msg.from === from && msg.to === to) sends.push({ msg, receipt });
		return receipt;
	});
	return sends;
}

/** Wait until the child's turn, its relay, every job and every delivery to the owner's name have settled. */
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

/** What a tool call of `live`, a conversation under the owner's name, runs with; no service broker. */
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
		agentRegistry: AgentRegistry.global(),
	} as unknown as ToolSession;
}

/**
 * Who asks the wake turn again while the first conversation waits: `another` conversation that takes the owner's
 * name (in `another, waiting` it then calls `wait` too), or `the same` conversation that waits.
 */
type Asker = "another" | "another, waiting" | "the same";

it.each([
	["local", "another"],
	["local", "another, waiting"],
	["local", "the same"],
	["remote", "another"],
	["remote", "another, waiting"],
	["remote", "the same"],
] as const satisfies ReadonlyArray<readonly [ManagerKind, Asker]>)(
	"a wait takes a wake job's result only if the job is bound to its conversation when it settles: %s manager, %s conversation asks again",
	async (kind, asker) => {
		const { manager, end } = await jobManager(kind);
		const first = await parentSession(manager, "first owner");
		const { live, ready, go } = heldChild(manager);
		const toParent = sendsOf(child, parent);
		try {
			expect((await askFrom(first, "initial work")).outcome).toBe("woken");
			await withTimeout(ready.promise, 3_000, "the wake did not start");
			expect(manager.getJob(child)?.ownerInstanceId).toBe(first.instanceId);
			const firstWaiting = new WaitTool(ownerToolSession(first, manager)).execute("first-wait", {});
			// The control that the wait watches the job: the job's delivery waits for the wait.
			expect(manager.isDeliverySuppressed(child)).toBe(true);
			const second = asker === "the same" ? first : await parentSession(manager, "second owner");
			expect((await askFrom(second, "send me your report")).outcome).toBe("injected");
			// The job is still bound to the first conversation here: the second one's wait waits for the reply it asked.
			const secondWaiting =
				asker === "another, waiting"
					? new WaitTool(ownerToolSession(second, manager)).execute("second-wait", {})
					: undefined;
			go.resolve();
			const firstResult = await withTimeout(firstWaiting, 8_000, "the first wait did not return");
			const secondResult =
				secondWaiting && (await withTimeout(secondWaiting, 8_000, "the second wait did not return"));
			await settle(live, manager, first, second);
			const job = manager.getJob(child);
			expect(job?.ownerInstanceId).toBe(second.instanceId);
			expect(job?.status).toBe("completed");
			expect(inspectedResult(manager, job)?.text).toContain(marker);
			// No marked report to the owner's name: the report reached a conversation that asked.
			expect(toParent).toHaveLength(0);
			const firstText = firstResult.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			if (asker === "the same") {
				expect(firstText).toContain(marker);
				expect(firstText).not.toContain(movedLine);
			} else {
				expect(JSON.stringify(firstResult)).not.toContain(marker);
				expect(firstText).toContain(movedLine);
				expect(firstText).toContain(`session ${second.sessionManager.getSessionId()}, "second owner"`);
				expect(firstText).not.toContain("first owner");
				expect(JSON.stringify(secondResult ?? {})).not.toContain(movedLine);
				// Once: as the second wait's result or as a task result in the second transcript, never both.
				const atSecond = seenBy(second);
				const tookIt = Number(JSON.stringify(secondResult ?? {}).includes(marker));
				expect({ marked: atSecond.marked, once: atSecond.unmarked + tookIt }).toEqual({ marked: [], once: 1 });
			}
			// The first conversation gets no result into its transcript: its wait took it, or it moved.
			expect(seenBy(first)).toEqual({ marked: [], unmarked: 0 });
		} finally {
			go.resolve();
			await end();
		}
	},
);
