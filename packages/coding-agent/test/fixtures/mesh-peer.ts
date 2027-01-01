/**
 * One omp instance of a two-instance mesh test: joins the agent mesh of the daemon that `OMP_DAEMON_DIR` names and
 * runs agents on the real bus, bridge and wake-turn monitor, as the parent test asks over stdin.
 *
 * stdin: one JSON request per line, `{ n, op, ... }`; stdout: one JSON line per request, `{ n, ok, ... }`, after a
 * first `{ up: <pid> }` line.
 */
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import type { IrcMessage } from "../../src/irc/irc-types";
import { agentMesh, bindAgentMesh } from "../../src/irc/mesh";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "../../src/session/agent-session";
import type { IdleRecord } from "../../src/session/agent-session-types";
import { IrcBridge, type IrcBridgeHost, noticeLeftConversation } from "../../src/session/irc-bridge";
import type { CustomMessage } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { attachIrcWakeTurnMonitor } from "../../src/task/executor";
import type { AgentDefinition } from "../../src/task/types";
import { createSessionDefaults } from "../helpers/session-defaults";

type Observer = (records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

const wakeAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const registry = AgentRegistry.global();
const bus = IrcBus.global();

/** What each agent of this instance took, by id, across every agent that held the id. */
const taken = new Map<string, { from: string; body: string; replyTo?: string; wakeRelay?: boolean }[]>();
/** Every send an agent of this instance made; a message that arrives over the mesh lands as a local-only send, not counted. */
const sends: { from: string; to: string; body: string }[] = [];
/** The outcome of each of {@link sends}, as its receipt settles. */
const receipts: { to: string; body: string; outcome: string }[] = [];
const idle = new Map<
	string,
	{ runHeld(): void; settled(): Promise<void>; held(): CustomMessage[]; withdraw(): void }
>();

/** The id each message of this instance carried over the mesh (its id here, which an answer names), in order. */
const meshIds: (string | undefined)[] = [];
let meshWatched = false;

/** Record the id of each message this instance's mesh sends. */
function watchMesh(): void {
	const mesh = agentMesh();
	if (!mesh || meshWatched) return;
	meshWatched = true;
	const meshSend = mesh.send.bind(mesh);
	mesh.send = ((...args: unknown[]) => {
		meshIds.push((args[4] as { messageId?: string } | undefined)?.messageId);
		return (meshSend as (...a: unknown[]) => ReturnType<typeof meshSend>)(...args);
	}) as typeof mesh.send;
}

const send = bus.send.bind(bus);
bus.send = (msg => {
	if (msg.localOnly) return send(msg);
	sends.push({ from: msg.from, to: msg.to, body: msg.body });
	const receipt = send(msg);
	void receipt.then(({ outcome }) => receipts.push({ to: msg.to, body: msg.body, outcome }));
	return receipt;
}) as typeof bus.send;

function take(id: string, msg: Pick<IrcMessage, "from" | "body" | "replyTo" | "wakeRelay">): void {
	const list = taken.get(id) ?? [];
	list.push({
		from: msg.from,
		body: msg.body,
		...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
		...(msg.wakeRelay ? { wakeRelay: true } : {}),
	});
	taken.set(id, list);
}

/** An agent that takes every message it gets and never answers. */
function recorder(id: string): number | undefined {
	const session = {
		isStreaming: true,
		deliverIrcMessage: async (msg: IrcMessage) => {
			take(id, msg);
			return "injected";
		},
		emitIrcRelayObservation: () => {},
	} as unknown as AgentSession;
	const ref = registry.register({ id, displayName: "task", kind: "sub", session, status: "running" });
	return (ref as { address?: number }).address;
}

/** An idle subagent wired as in irc.test.ts: the real bridge and wake-turn monitor; every turn ends "Not for me.". */
function idleAgent(id: string, hold: boolean): void {
	let observer: Observer | undefined;
	const turns: Promise<void>[] = [];
	const relays: Promise<void>[] = [];
	const held: AgentMessage[][] = [];
	const run = (records: AgentMessage[]) => {
		const finish = observer?.(records);
		turns.push(Promise.resolve(finish?.()));
	};
	const bridge = new IrcBridge({
		isDisposed: () => false,
		isStreaming: () => false,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		deliveryAddress: () => undefined,
		wakeForIrc: (records: AgentMessage[]) => {
			for (const record of records) {
				const details = (record as CustomMessage).details as Record<string, unknown>;
				take(id, {
					from: String(details.from),
					body: String(details.message),
					replyTo: details.replyTo as string | undefined,
					wakeRelay: details.wakeRelay as boolean | undefined,
				});
			}
			if (hold) held.push(records);
			else run(records);
		},
		recordIdle: ({ make, save }: IdleRecord) => {
			make?.();
			save?.();
		},
	} as unknown as IrcBridgeHost);
	const session = {
		...createSessionDefaults(),
		subscribe: (_listener: (event: AgentSessionEvent) => void) => () => {},
		setIrcWakeTurnObserver: (next: Observer | undefined) => {
			observer = next;
		},
		trackIrcReply: (pending: Promise<void>) => {
			relays.push(pending);
		},
		isIrcRecordWithdrawn: () => false,
		getLastAssistantMessage: () => ({
			role: "assistant",
			content: [{ type: "text", text: "Not for me." }],
			stopReason: "stop",
		}),
		deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg),
	} as unknown as AgentSession;
	registry.register({ id, displayName: "task", kind: "sub", status: "idle", session });
	attachIrcWakeTurnMonitor(session, { id, agent: wakeAgent });
	idle.set(id, {
		runHeld: () => {
			for (const records of held.splice(0)) run(records);
		},
		settled: async () => {
			await Promise.all(turns);
			await Promise.all(relays);
		},
		held: () => held.flat() as CustomMessage[],
		// The agent started a new conversation before it read the held messages: their senders get a notice.
		withdraw: () => noticeLeftConversation(held.splice(0).flat(), id),
	});
}

async function until(probe: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!probe()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(20);
	}
}

async function handle(request: Record<string, unknown>): Promise<Record<string, unknown>> {
	const id = request.id as string;
	switch (request.op) {
		case "await-peer":
			await until(() => agentMesh()?.peer(request.pid as number) !== undefined, `peer ${request.pid}`);
			watchMesh();
			return {};
		case "recorder":
			return { address: recorder(id) };
		case "replace":
			registry.unregister(id);
			return { address: recorder(id) };
		case "idle":
			idleAgent(id, request.hold === true);
			return {};
		case "run-held": {
			const agent = idle.get(id)!;
			agent.runHeld();
			await agent.settled();
			return {};
		}
		case "withdraw":
			idle.get(id)!.withdraw();
			return {};
		case "await-taken":
			await until(() => (taken.get(id)?.length ?? 0) >= (request.count as number), `${request.count} for ${id}`);
			return { taken: taken.get(id) };
		case "await-receipt": {
			const prefix = request.body as string;
			await until(() => receipts.some(receipt => receipt.body.startsWith(prefix)), `a receipt for «${prefix}»`);
			return { receipt: receipts.find(receipt => receipt.body.startsWith(prefix)) };
		}
		case "send":
			return {
				receipt: await bus.send({
					from: request.from as string,
					to: request.to as string,
					body: request.body as string,
					...(request.wakeRelay === true ? { wakeRelay: true } : {}),
					...(typeof request.replyTo === "string" ? { replyTo: request.replyTo } : {}),
					...(request.remoteOnly === true ? { remoteOnly: true } : {}),
					...(typeof request.toAddress === "number" ? { toAddress: request.toAddress } : {}),
					...(typeof request.toInstance === "string" ? { toInstance: request.toInstance } : {}),
				}),
			};
		case "state":
			return { taken: Object.fromEntries(taken), sends, meshIds };
		default:
			throw new Error(`unknown op ${String(request.op)}`);
	}
}

const projectDir = path.join(os.tmpdir(), `omp-mesh-peer-${process.pid}`);
const main = {
	sessionManager: SessionManager.inMemory(projectDir),
	registerSessionChangeCallback: () => () => {},
} as unknown as AgentSession;
bindAgentMesh(projectDir, Settings.isolated({ "task.crossInstance": true }), main);
process.stdout.write(`${JSON.stringify({ up: process.pid })}\n`);

let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
	buffer += new TextDecoder().decode(chunk);
	for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
		const line = buffer.slice(0, end);
		buffer = buffer.slice(end + 1);
		if (!line.trim()) continue;
		const request = JSON.parse(line) as Record<string, unknown>;
		void handle(request).then(
			result => process.stdout.write(`${JSON.stringify({ n: request.n, ok: true, ...result })}\n`),
			error => process.stdout.write(`${JSON.stringify({ n: request.n, ok: false, error: String(error) })}\n`),
		);
	}
}
