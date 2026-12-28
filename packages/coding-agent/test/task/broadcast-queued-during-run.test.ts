/**
 * A message that reaches a subagent while its run streams waits in the session's IRC queue for the run's next step
 * boundary. When the run ends before one reads it, because its parent killed the run with `proc://<id>/kill` or because
 * the model call it arrived in was the run's last, the record is stranded (INFRA-10195).
 *
 * A stranded broadcast leg goes into the conversation without a turn: a broadcast starts no agent, also not one that
 * finished or was killed. The subagent's next turn reads it. A direct message from a peer stranded the same way keeps
 * its turn; that row shows these rows see the turn a stranded record starts. A direct message sent after the end still
 * resumes the subagent.
 */
import { expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentRegistry, type AgentStatus, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";
import { HELD, openReviveEnv, type RecordedRequest, taskSpawn, userTexts } from "./revive-harness";

const ID = "Stranded";
const PEER_ID = "Peer";
const BODY = "Everyone: post one status line.";
const AFTER_END = "Stranded: post one status line.";
/**
 * How long a stranded record may take to start the turn it starts. A turn that never starts sends no event to await,
 * so the rows that expect none wait this long; the direct-message rows show such a turn comes well within it.
 */
const WAKE_BOUND_MS = 3_000;
/** The run's only model call answers with its result after this long, so the message lands while it streams. */
const LAST_CALL_MS = 1_500;

type End = "kill" | "finish";
type Sent = "broadcast" | "direct";

interface Observed {
	/** The send's receipt for the subagent. */
	receipt: IrcDeliveryReceipt["outcome"] | "none";
	/** The record waited in the session's IRC queue while the run streamed. */
	queuedInRun: boolean;
	/** The subagent's registry status right after the run ended. */
	statusAfterEnd: AgentStatus | "unregistered";
	/** It entered `running` after the run ended. */
	startedAfterEnd: boolean;
	/** Model requests after the run ended that carry the message. */
	requestsAfterEnd: number;
	/** The message is in the subagent's conversation once it is idle again. */
	inConversation: boolean;
}

function mentions(request: RecordedRequest, body: string): boolean {
	return userTexts(request).some(text => text.includes(body));
}

/** Polls `done` until it holds or `boundMs` passes: a turn that never starts has no signal of its own to await. */
async function until(done: () => boolean, boundMs: number): Promise<boolean> {
	const deadline = Date.now() + boundMs;
	while (!done()) {
		if (Date.now() >= deadline) return false;
		await Bun.sleep(25);
	}
	return true;
}

it.each([
	{ end: "kill", sent: "broadcast", started: false, requests: 0 },
	{ end: "kill", sent: "direct", started: true, requests: 1 },
	{ end: "finish", sent: "broadcast", started: false, requests: 0 },
	{ end: "finish", sent: "direct", started: true, requests: 1 },
] satisfies Array<{ end: End; sent: Sent; started: boolean; requests: number }>)(
	"a $sent message queued in a subagent's run, then a $end: started after the end $started",
	async ({ end, sent, started, requests }) => {
		const env = await openReviveEnv();
		const jobs = new AsyncJobManager({});
		const registry = AgentRegistry.global();
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", status: "running", session: null });
			// The direct message comes from a peer that is not the subagent's parent, so it waits in the same queue
			// as a broadcast leg; the parent's own message would be a steer instead.
			if (sent === "direct") registry.register({ id: PEER_ID, displayName: "peer", kind: "sub", session: null });
			const parent: ToolSession = {
				cwd: env.cwd,
				hasUI: false,
				settings: Settings.isolated({ "launch.enabled": false }),
				getSessionFile: () => null,
				getSessionId: () => "root-session",
				getSessionSpawns: () => "*",
				getAgentId: () => MAIN_AGENT_ID,
				asyncJobManager: jobs,
				agentRegistry: registry,
				agentLifecycle: () => env.lifecycle,
			};
			// A request that carries the message or the later direct message is answered at once. Of the others, the
			// run's first one is held until the kill, or answers with the run's result after a while.
			let first = true;
			env.respond = request => {
				if (mentions(request, BODY) || mentions(request, AFTER_END)) return undefined;
				if (end === "kill") return HELD;
				if (!first) return undefined;
				first = false;
				return {
					delayMs: LAST_CALL_MS,
					content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }],
				};
			};
			const runStarted = env.nextRequest();
			jobs.register(
				"task",
				ID,
				async ({ signal }) => {
					await runSubprocess({ ...taskSpawn(env, root.toolSession, ID), signal }).catch(() => {});
					return "ended";
				},
				{ id: ID, ownerId: MAIN_AGENT_ID },
			);
			await withTimeout(runStarted, 5_000, "The subagent's run never called the model");
			const session = localSession(registry.get(ID)?.session);
			expect(registry.get(ID)?.status).toBe("running");

			let receipt: Observed["receipt"] = "none";
			if (sent === "broadcast") {
				const result = await executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: "all", message: BODY });
				receipt = result.details?.receipts?.find(leg => leg.to === ID)?.outcome ?? "none";
			} else {
				receipt = (await IrcBus.global().send({ from: PEER_ID, to: ID, body: BODY })).outcome;
			}
			const queuedInRun = session.hasQueuedIrcFrom(sent === "broadcast" ? MAIN_AGENT_ID : PEER_ID);

			let ended = false;
			let startedAfterEnd = false;
			const unsubscribe = registry.onChange(event => {
				if (ended && event.ref.id === ID && event.type === "status_changed" && event.ref.status === "running") {
					startedAfterEnd = true;
				}
			});
			let endedAt = 0;
			let statusAfterEnd: Observed["statusAfterEnd"] = "unregistered";
			try {
				if (end === "kill") {
					const write = new WriteTool(parent);
					const killed = await write.execute("kill-running", { path: `proc://${ID}/kill` });
					expect(killed.details?.proc).toMatchObject({ cancelled: [{ id: ID, status: "cancelled" }] });
				}
				await withTimeout(jobs.waitForAll(), 10_000, "The subagent's job never settled");
				ended = true;
				endedAt = env.requests.length;
				statusAfterEnd = registry.get(ID)?.status ?? "unregistered";
				await until(() => env.requests.slice(endedAt).some(request => mentions(request, BODY)), WAKE_BOUND_MS);
				await session.agent.waitForIdle();
			} finally {
				unsubscribe();
			}
			const observed: Observed = {
				receipt,
				queuedInRun,
				statusAfterEnd,
				startedAfterEnd,
				requestsAfterEnd: env.requests.slice(endedAt).filter(request => mentions(request, BODY)).length,
				inConversation: session.agent.state.messages.some(
					message =>
						message.role === "custom" &&
						message.customType === "irc:incoming" &&
						JSON.stringify(message.details).includes(BODY),
				),
			};
			expect(observed).toEqual({
				receipt: "injected",
				queuedInRun: true,
				statusAfterEnd: "idle",
				startedAfterEnd: started,
				requestsAfterEnd: requests,
				inConversation: true,
			});

			// A direct message after the end resumes the subagent, and the turn it starts reads what the run left.
			const woke = env.nextRequest();
			const direct = await executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: ID, message: AFTER_END });
			expect(direct.details?.receipts).toEqual([{ to: ID, outcome: "woken" }]);
			const request = await withTimeout(woke, WAKE_BOUND_MS, "The direct message started no turn");
			expect(mentions(request, AFTER_END)).toBe(true);
			expect(mentions(request, BODY)).toBe(true);
			await session.agent.waitForIdle();
		} finally {
			await jobs.dispose();
			await env.close();
		}
	},
	45_000,
);
