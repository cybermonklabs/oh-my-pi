/**
 * A peer's wake turn relays the reply of a run it owns. The wake's monitor stays
 * subscribed through the post-turn settle, so a parent follow-up turn dispatched
 * during that settle reaches it too; the follow-up is a drive of its own, and
 * neither its answer nor its failure is the wake turn's.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentRouteStop } from "@oh-my-pi/pi-agent-core";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { callingConversation } from "@oh-my-pi/pi-coding-agent/irc/calling-conversation";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, refInstanceId } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, isRecord, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { useRouteRows } from "../helpers/model-route-rows";

/** Live wakers' sessions: a relay reaches one through its session's IRC bridge, not a bus wait. */
const wakers = useRouteRows({ name: "wake-relay-live-waker" });

const AGENT_ID = "Reporter";
const PARENT_ID = "Main";
const PEER_ID = "Peer";
const REPORT = "FULL_REPORT: findings one, two, three.";
const PEER_BODY = "Quick question?";
const PARENT_BODY = "Parent asks: anything else?";
const MOCK_API_SOURCE = "test/wake-relay-run-ownership";
const AGENT = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	tools: ["read", "write"],
	source: "bundled",
} as const;
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let manager: AsyncJobManager;

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wake-relay-run-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
	manager = new AsyncJobManager({ maxRunningJobs: 4 });
	AsyncJobManager.setInstance(manager);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	AsyncJobManager.setInstance(undefined);
	await manager.dispose({ timeoutMs: 1_000 });
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

/** Text of the newest non-assistant message the model sees. */
function latestInput(context: Context): string {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i];
		if (message.role === "assistant") continue;
		const content = message.content as unknown;
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content
				.map(part => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
				.join("");
		}
		return "";
	}
	return "";
}

/** Answers whatever the newest input asks: the peer's question, the parent's request, else the report. */
function answer(context: Context): MockResponse {
	const input = latestInput(context);
	if (input.includes(PEER_BODY)) return { content: ["PEER_REPLY"] };
	if (input.includes(PARENT_BODY)) return { content: ["PARENT_ANSWER"] };
	return { content: [REPORT] };
}

/** The peer's question, stamped as a real send from it is: with the session instance its record names. */
function peerMessage(): IrcSend {
	const fromInstance = refInstanceId(AgentRegistry.global().get(PEER_ID));
	return { from: PEER_ID, to: AGENT_ID, body: PEER_BODY, fromInstance };
}

/** Starts a plain (message-result) subagent run that stays alive for its wake turns. */
async function startRun(options: {
	/** The peer is a live session, so what the subagent sends it goes through that session's IRC bridge. */
	livePeer?: boolean;
	beforeResponse?: (request: number) => Promise<void> | void;
	respond?: (request: number, context: Context) => MockResponse;
}) {
	const cwd = path.join(root, "home", "work");
	const artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(artifactsDir, { recursive: true });
	await Bun.write(path.join(cwd, "notes.txt"), "notes\n");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let request = 0;
	const mock = createMockModel({
		handler: async context => {
			const n = ++request;
			await options.beforeResponse?.(n);
			return options.respond?.(n, context) ?? answer(context);
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	// A prompt refused in preflight: its credential lookup throws, so the drive never reaches
	// `agent.prompt` and claims no run of its own.
	let refuseCredentials = false;
	const catalogApiKey = modelRegistry.getApiKey.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getApiKey").mockImplementation((model, sessionId, apiKeyOptions) =>
		refuseCredentials
			? Promise.reject(new Error("credential store refused in this test"))
			: catalogApiKey(model, sessionId, apiKeyOptions),
	);
	const deliveries: string[] = [];
	const unregisterSink = manager.registerDeliverySink(PARENT_ID, (_jobId, text) => {
		deliveries.push(text);
	});
	// Without a live peer, the peer has no session: what the subagent sends it lands on this bus waiter.
	const peer = options.livePeer
		? wakers.session({
				model: wakers.sol,
				extra: { agentId: PEER_ID, agentKind: "sub" },
				answer: () => ({ content: ["received"] }),
			}).live
		: null;
	AgentRegistry.global().register({ id: PEER_ID, displayName: "peer", kind: "sub", session: peer });
	const peerInbox = peer ? undefined : IrcBus.global().wait(PEER_ID, { from: AGENT_ID }, 30_000);
	const run = runSubprocess({
		cwd,
		artifactsDir,
		agent: { ...AGENT, tools: [...AGENT.tools] },
		task: "report",
		index: 0,
		id: AGENT_ID,
		parentAgentId: PARENT_ID,
		asyncJobManager: manager,
		structured: false,
		modelOverride: "mock/mock-model",
		authStorage,
		modelRegistry,
		settings: Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		}),
		enableLsp: false,
		enableMCP: false,
		enableIrc: true,
	});
	const close = (): void => {
		unregisterSink();
		authStorage.close();
	};
	return {
		run,
		cwd,
		artifact: path.join(artifactsDir, `${AGENT_ID}.md`),
		artifactsDir,
		deliveries,
		peerInbox,
		peer,
		close,
		refuseCredentials: (refuse: boolean) => {
			refuseCredentials = refuse;
		},
		modelRegistry,
		/** How many requests reached the model so far. */
		requests: () => request,
	};
}

/**
 * Holds the wake turn's post-turn settle open: an owner-scoped job registered as the
 * wake turn's request goes out is still running when the turn ends, so the observation
 * waits for it in `settleAsyncWork` while its monitor stays subscribed. `turnEnded`
 * resolves on the wake run's `agent_end`, which is where that wait begins; `replied`
 * resolves when an assistant reply carrying `text` ends, which is the event a monitor
 * that owned the run would record. A follow-up turn dispatched into that settle does
 * not return until the settle ends, so a test waits for its reply, not for its drive.
 */
function holdSettleOpenDuringWake(wakeRequest: number) {
	const job = Promise.withResolvers<void>();
	const turnEnded = Promise.withResolvers<void>();
	const replies = new Map<string, PromiseWithResolvers<void>>();
	const replied = (text: string): Promise<void> => {
		const pending = replies.get(text) ?? Promise.withResolvers<void>();
		replies.set(text, pending);
		return pending.promise;
	};
	return {
		release: () => job.resolve(),
		turnEnded: turnEnded.promise,
		replied,
		beforeResponse: (request: number) => {
			if (request !== wakeRequest) return;
			manager.register(
				"bash",
				"background build",
				async () => {
					await job.promise;
					return "build done";
				},
				{ ownerId: AGENT_ID, agentId: AGENT_ID },
			);
			const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
			session.subscribe(event => {
				if (event.type === "agent_end") {
					turnEnded.resolve();
					return;
				}
				if (event.type !== "message_end" || event.message?.role !== "assistant") return;
				const content = event.message.content;
				if (!Array.isArray(content)) return;
				const text = content
					.map(part => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
					.join("");
				for (const [marker, pending] of replies) if (text.includes(marker)) pending.resolve();
			});
		},
	};
}

function writeToPeer(content: string, progress = false): MockResponse {
	return {
		content: [
			{
				type: "toolCall",
				id: `send-${content}`,
				name: "write",
				arguments: { path: `agent://${PEER_ID}${progress ? "?progress" : ""}`, content },
			},
		],
	};
}

function waitForPeerRelay(signal: AbortSignal) {
	return IrcBus.global()
		.wait(PEER_ID, { from: AGENT_ID }, 30_000, signal)
		.catch((error: unknown) => {
			if (error === signal.reason) return null;
			throw error;
		});
}

function holdQueuedMessage() {
	const bus = IrcBus.global();
	const release = Promise.withResolvers<void>();
	const fallbackReserved = Promise.withResolvers<void>();
	const register = manager.register.bind(manager);
	vi.spyOn(manager, "register").mockImplementation((type, label, run, options) => {
		if (type !== "message") return register(type, label, run, options);
		const id = register(
			type,
			label,
			async context => {
				await release.promise;
				return run(context);
			},
			options,
		);
		// A watched job stays in the IRC queue without blocking the wake's async-work settle.
		manager.watchJobs([id]);
		return id;
	});
	const reserve = bus.trackQueuedSend.bind(bus);
	vi.spyOn(bus, "trackQueuedSend").mockImplementation((from, targets, settled, options) => {
		const sequence = reserve(from, targets, settled, options);
		if (options?.wakeRelay && from === AGENT_ID && targets.includes(PEER_ID)) fallbackReserved.resolve();
		return sequence;
	});
	return { release: () => release.resolve(), fallbackReserved: fallbackReserved.promise };
}

for (const { name, own, progress, reply } of [
	{
		name: "delivers PEER_REPLY after another drive's queued progress settles",
		own: false,
		progress: true,
		reply: "PEER_REPLY",
	},
	{
		name: "deduplicates the wake's own queued ordinary send after it settles",
		own: true,
		progress: false,
		reply: undefined,
	},
	{
		name: "deduplicates the wake's own queued progress send after it settles",
		own: true,
		progress: true,
		reply: undefined,
	},
]) {
	it(
		name,
		async () => {
			const settle = holdSettleOpenDuringWake(2);
			const child = await startRun({
				beforeResponse: settle.beforeResponse,
				respond: (request, context) => {
					if (request === (own ? 2 : 3)) return writeToPeer("QUEUED_MESSAGE", progress);
					if (request === 3 && own) return { content: ["PEER_REPLY"] };
					if (request === 4) return { content: ["PARENT_ANSWER"] };
					return answer(context);
				},
			});
			const queued = holdQueuedMessage();
			const relayWait = new AbortController();
			try {
				expect((await child.run).output).toBe(REPORT);
				const bus = IrcBus.global();
				expect((await bus.send(peerMessage())).outcome).toBe("woken");
				await settle.turnEnded;
				const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
				const answered = settle.replied("PARENT_ANSWER");
				const followUp = runSubagentFollowUpTurn({
					id: AGENT_ID,
					agent: { ...AGENT, tools: [...AGENT.tools] },
					message: PARENT_BODY,
					structured: false,
					artifactsDir: child.artifactsDir,
					storeMaskCwd: child.cwd,
				});
				await answered;
				settle.release();
				await queued.fallbackReserved;
				await session.agent.waitForIdle();
				expect(bus.sentSince(AGENT_ID, PEER_ID, 0)).toBe(false);
				const peerReply = waitForPeerRelay(relayWait.signal);
				queued.release();
				expect((await child.peerInbox)?.body).toBe("QUEUED_MESSAGE");
				await session.waitForIrcReplies();
				await followUp;
				relayWait.abort();
				expect((await peerReply)?.body).toBe(reply);
			} finally {
				queued.release();
				relayWait.abort();
				settle.release();
				child.close();
			}
		},
		30_000,
	);
}

it("does not tell a waker its failed wake left a message queued when another drive queued it", async () => {
	const settle = holdSettleOpenDuringWake(2);
	const child = await startRun({
		beforeResponse: settle.beforeResponse,
		respond: (request, context) => {
			if (request === 2) return { content: [], stopReason: "error", errorMessage: "503 upstream unavailable" };
			if (request === 3) return writeToPeer("QUEUED_MESSAGE");
			if (request === 4) return { content: ["PARENT_ANSWER"] };
			return answer(context);
		},
	});
	const queued = holdQueuedMessage();
	try {
		expect((await child.run).output).toBe(REPORT);
		const bus = IrcBus.global();
		// The peer's message names the conversation it came from, as a real send does.
		const fromInstance = refInstanceId(AgentRegistry.global().get(PEER_ID));
		expect((await bus.send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY, fromInstance })).outcome).toBe("woken");
		await settle.turnEnded;
		const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		const answered = settle.replied("PARENT_ANSWER");
		const followUp = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: { ...AGENT, tools: [...AGENT.tools] },
			message: PARENT_BODY,
			structured: false,
			artifactsDir: child.artifactsDir,
			storeMaskCwd: child.cwd,
		});
		await answered;
		// The follow-up's message to the peer is still in the queue when the failed wake's relay is written.
		expect(bus.pendingReplyDeliveries(AGENT_ID, PEER_ID, 0)).toHaveLength(1);
		settle.release();
		// A failed wake's relay goes out at once, ahead of the held message, and the queued message is not its own.
		const relay = await child.peerInbox;
		expect(relay?.wakeRelay).toBe(true);
		expect(relay?.body).toContain("503 upstream unavailable");
		expect(relay?.body).not.toContain("still queued");
		queued.release();
		await session.waitForIrcReplies();
		await followUp;
	} finally {
		queued.release();
		settle.release();
		child.close();
	}
}, 30_000);

// ReadComposedIrcAstra's rows on the E9 head: what another drive queued is not the failed wake's, and the wake's
// own queued message, still queued when it failed, is.
for (const foreign of [false, true]) {
	it(`tells a waker its failed wake produced no answer when only another drive's progress is queued (foreign: ${foreign})`, async () => {
		const settle = holdSettleOpenDuringWake(2);
		const child = await startRun({
			beforeResponse: settle.beforeResponse,
			respond: (request, context) => {
				if (request === 2) return { content: [], stopReason: "error", errorMessage: "WAKE_FAILURE" };
				if (request === 3 && foreign) return writeToPeer("PARENT_PROGRESS", true);
				if (request === (foreign ? 4 : 3)) return { content: ["PARENT_ANSWER"] };
				return answer(context);
			},
		});
		const queued = holdQueuedMessage();
		try {
			expect((await child.run).output).toBe(REPORT);
			const bus = IrcBus.global();
			expect((await bus.send(peerMessage())).outcome).toBe("woken");
			await settle.turnEnded;
			const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
			const answered = settle.replied("PARENT_ANSWER");
			const followUp = runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: { ...AGENT, tools: [...AGENT.tools] },
				message: PARENT_BODY,
				structured: false,
				artifactsDir: child.artifactsDir,
				storeMaskCwd: child.cwd,
			});
			await answered;
			expect(bus.pendingReplyDeliveries(AGENT_ID, PEER_ID, 0)).toHaveLength(foreign ? 1 : 0);
			settle.release();
			const failure = (await child.peerInbox)?.body;
			const progress = foreign ? bus.wait(PEER_ID, { from: AGENT_ID }, 5_000) : undefined;
			queued.release();
			await followUp;
			await session.waitForIrcReplies();
			if (progress) expect((await progress)?.body).toBe("PARENT_PROGRESS");
			expect(failure).toContain("WAKE_FAILURE");
			expect(failure).toContain("No answer was produced.");
		} finally {
			queued.release();
			settle.release();
			child.close();
		}
	}, 30_000);
}

it("tells a waker its failed wake's own queued progress is still queued", async () => {
	const child = await startRun({
		respond: (request, context) => {
			if (request === 2) return writeToPeer("OWN_PROGRESS", true);
			if (request === 3) return { content: [], stopReason: "error", errorMessage: "WAKE_FAILURE" };
			return answer(context);
		},
	});
	const queued = holdQueuedMessage();
	try {
		expect((await child.run).output).toBe(REPORT);
		const bus = IrcBus.global();
		expect((await bus.send(peerMessage())).outcome).toBe("woken");
		const failure = (await child.peerInbox)?.body;
		const progress = bus.wait(PEER_ID, { from: AGENT_ID }, 5_000);
		queued.release();
		expect((await progress)?.body).toBe("OWN_PROGRESS");
		expect(failure).toContain("WAKE_FAILURE");
		expect(failure).toContain("A message from this turn is still queued");
	} finally {
		queued.release();
		child.close();
	}
}, 30_000);

// A run a later drive starts after the wake's observation closed is not the wake's: its progress to the peer does
// not stand for the wake's reply, which the wake's cancelled queued send never delivered.
for (const laterSends of [false, true]) {
	it(`relays the wake's own reply when its queued send is cancelled (later drive sends progress: ${laterSends})`, async () => {
		const sent = Promise.withResolvers<void>();
		const child = await startRun({
			beforeResponse: async request => {
				if (request !== 4) return;
				if (laterSends) {
					const registry = AgentRegistry.global();
					const session = localSession(registry.get(AGENT_ID)?.session);
					// The sender as a real `agent://` write reads it where the call starts: the later drive's run.
					const caller = callingConversation({ getAgentSession: () => session });
					const result = await executeSend(
						{
							registry,
							senderId: AGENT_ID,
							senderInstanceId: caller.instanceId,
							senderSession: caller.session,
							senderRun: caller.run,
						},
						{ to: PEER_ID, message: "later progress", progress: true },
					);
					if (result.isError) throw new Error(JSON.stringify(result.details));
				}
				sent.resolve();
			},
			respond: (request, context) =>
				request === 2 ? writeToPeer("CANCELLED") : request === 3 ? { content: ["FIRST REPLY"] } : answer(context),
		});
		const queued = holdQueuedMessage();
		const stop = new AbortController();
		try {
			expect((await child.run).output).toBe(REPORT);
			const bus = IrcBus.global();
			expect((await bus.send(peerMessage())).outcome).toBe("woken");
			await queued.fallbackReserved;
			const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
			const followUp = runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: { ...AGENT, tools: [...AGENT.tools] },
				message: PARENT_BODY,
				structured: false,
				artifactsDir: child.artifactsDir,
				storeMaskCwd: child.cwd,
			});
			await sent.promise;
			if (laterSends) {
				expect((await child.peerInbox)?.body).toBe("later progress");
				expect(bus.sentRunsSince(AGENT_ID, PEER_ID, 0, session.instanceKey)).toHaveLength(1);
			}
			const relay = laterSends ? waitForPeerRelay(stop.signal) : child.peerInbox;
			const messages = manager.getRunningJobs({ ownerId: AGENT_ID }).filter(job => job.type === "message");
			expect(messages).toHaveLength(1);
			expect(manager.cancel(messages[0]!.id, { ownerId: AGENT_ID })).toBe(true);
			queued.release();
			await followUp;
			await session.waitForIrcReplies();
			stop.abort();
			expect((await relay)?.body).toBe("FIRST REPLY");
		} finally {
			stop.abort();
			queued.release();
			child.close();
		}
	}, 30_000);
}

it("delivers PEER_REPLY after another drive sends progress to the same peer", async () => {
	const settle = holdSettleOpenDuringWake(2);
	const child = await startRun({
		beforeResponse: settle.beforeResponse,
		respond: (request, context) => {
			if (request === 3) return writeToPeer("PARENT_PROGRESS", true);
			if (request === 4) return { content: ["PARENT_ANSWER"] };
			return answer(context);
		},
	});
	const relayWait = new AbortController();
	try {
		expect((await child.run).output).toBe(REPORT);
		const bus = IrcBus.global();
		expect((await bus.send(peerMessage())).outcome).toBe("woken");
		await settle.turnEnded;
		const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		const answered = settle.replied("PARENT_ANSWER");
		const followUp = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: { ...AGENT, tools: [...AGENT.tools] },
			message: PARENT_BODY,
			structured: false,
			artifactsDir: child.artifactsDir,
			storeMaskCwd: child.cwd,
		});
		expect((await child.peerInbox)?.body).toBe("PARENT_PROGRESS");
		const peerReply = waitForPeerRelay(relayWait.signal);
		await answered;
		settle.release();
		await session.waitForIrcReplies();
		await followUp;
		relayWait.abort();
		expect((await peerReply)?.body).toBe("PEER_REPLY");
	} finally {
		relayWait.abort();
		settle.release();
		child.close();
	}
}, 30_000);

for (const progress of [false, true]) {
	const kind = progress ? "progress" : "ordinary";
	it(`deduplicates the wake's own ${kind} send after a later drive writes to the same peer`, async () => {
		const settle = holdSettleOpenDuringWake(2);
		const child = await startRun({
			beforeResponse: settle.beforeResponse,
			respond: (request, context) => {
				if (request === 2) return writeToPeer("WAKE_SENT", progress);
				if (request === 3) return { content: ["PEER_REPLY"] };
				if (request === 4) return writeToPeer("PARENT_SENT", progress);
				if (request === 5) return { content: ["PARENT_ANSWER"] };
				return answer(context);
			},
		});
		const relayWait = new AbortController();
		try {
			expect((await child.run).output).toBe(REPORT);
			const bus = IrcBus.global();
			expect((await bus.send(peerMessage())).outcome).toBe("woken");
			expect((await child.peerInbox)?.body).toBe("WAKE_SENT");
			await settle.turnEnded;
			const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
			const answered = settle.replied("PARENT_ANSWER");
			const parentMessage = bus.wait(PEER_ID, { from: AGENT_ID }, 30_000);
			const followUp = runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: { ...AGENT, tools: [...AGENT.tools] },
				message: PARENT_BODY,
				structured: false,
				artifactsDir: child.artifactsDir,
				storeMaskCwd: child.cwd,
			});
			expect((await parentMessage)?.body).toBe("PARENT_SENT");
			const peerReply = waitForPeerRelay(relayWait.signal);
			await answered;
			settle.release();
			await session.waitForIrcReplies();
			await followUp;
			relayWait.abort();
			expect((await peerReply)?.body).toBeUndefined();
		} finally {
			relayWait.abort();
			settle.release();
			child.close();
		}
	}, 30_000);
}

it("relays the wake turn's own reply to the peer, not the reply of a run after it", async () => {
	const settle = holdSettleOpenDuringWake(2);
	const child = await startRun({ beforeResponse: settle.beforeResponse });
	try {
		expect((await child.run).output).toBe(REPORT);
		const woken = await IrcBus.global().send(peerMessage());
		expect(woken.outcome).toBe("woken");
		// The wake turn's model turn has ended; its observation is now in settleAsyncWork.
		await settle.turnEnded;
		const answered = settle.replied("PARENT_ANSWER");
		const followUp = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: { ...AGENT, tools: [...AGENT.tools] },
			message: PARENT_BODY,
			structured: false,
			artifactsDir: child.artifactsDir,
			storeMaskCwd: child.cwd,
		});
		// The follow-up's drive waits out this settle, so its own reply is the signal.
		await answered;
		settle.release();
		const relayed = (await child.peerInbox)?.body ?? "";
		expect(relayed).toBe("PEER_REPLY");
		expect(relayed).not.toContain("PARENT_ANSWER");
		// The follow-up's own result is its drive's business: the released job's result lands
		// inside that drive, and the run it starts is the drive's own continuation.
		await followUp;
	} finally {
		settle.release();
		child.close();
	}
}, 30_000);

it("relays the wake turn's own reply to the peer when a run after it fails", async () => {
	const settle = holdSettleOpenDuringWake(2);
	const child = await startRun({
		beforeResponse: settle.beforeResponse,
		// The run the released job's result starts, after the follow-up, ends in a provider error.
		respond: (request, context) => {
			const input = latestInput(context);
			if (request === 1 || input.includes(PEER_BODY) || input.includes(PARENT_BODY)) return answer(context);
			return { content: [], stopReason: "error", errorMessage: "ROUTE_BLOCKED" };
		},
	});
	try {
		expect((await child.run).output).toBe(REPORT);
		const woken = await IrcBus.global().send(peerMessage());
		expect(woken.outcome).toBe("woken");
		await settle.turnEnded;
		const answered = settle.replied("PARENT_ANSWER");
		const followUp = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: { ...AGENT, tools: [...AGENT.tools] },
			message: PARENT_BODY,
			structured: false,
			artifactsDir: child.artifactsDir,
			storeMaskCwd: child.cwd,
		}).catch(() => undefined);
		await answered;
		settle.release();
		const relayed = (await child.peerInbox)?.body ?? "";
		expect(relayed).toBe("PEER_REPLY");
		expect(relayed).not.toContain("ROUTE_BLOCKED");
		expect(relayed).not.toContain("Wake turn failed");
		await followUp;
	} finally {
		settle.release();
		child.close();
	}
}, 30_000);

it("sends no automatic reply to a peer message that names no sender instance", async () => {
	// An unstamped send (an older worker's, or any origin the bus cannot prove) does not say which conversation of
	// the peer's name asked. If this regresses, the bus or the relay guesses that conversation from whoever holds the
	// name, and the wake turn's answer reaches a conversation that never asked.
	const settle = holdSettleOpenDuringWake(2);
	const child = await startRun({ beforeResponse: settle.beforeResponse });
	try {
		expect((await child.run).output).toBe(REPORT);
		const answered = settle.replied("PEER_REPLY");
		const unstamped = await IrcBus.global().send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY });
		expect(unstamped.outcome).toBe("woken");
		// The wake turn answers; only its automatic reply is withheld.
		await answered;
		await settle.turnEnded;
		settle.release();
		await localSession(AgentRegistry.global().get(AGENT_ID)?.session).waitForIrcReplies();
		const inbox = child.peerInbox;
		if (!inbox) throw new Error("Expected the run to watch the peer's inbox");
		const nothing = Promise.withResolvers<string>();
		setImmediate(() => nothing.resolve("nothing"));
		const received = await Promise.race([inbox.then(message => message?.body ?? "nothing"), nothing.promise]);
		expect(received).toBe("nothing");
	} finally {
		settle.release();
		child.close();
	}
}, 30_000);

/** Text of the failed reply the drive before the wake ends with; the wake turn must not relay it as its own. */
const TEXT_BEFORE_WAKE = "TEXT of the failed reply the drive before the wake ended with";

it("relays no text and no failure of the turn before it when the wake turn's own run sends no request", async () => {
	// The parent's follow-up ends in a provider error, so the session's newest run reply is that drive's failure.
	const child = await startRun({
		respond: (_request, context) =>
			latestInput(context).includes(PARENT_BODY)
				? { content: [TEXT_BEFORE_WAKE], stopReason: "error", errorMessage: "ROUTE_BLOCKED" }
				: answer(context),
	});
	try {
		expect((await child.run).output).toBe(REPORT);
		await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: { ...AGENT, tools: [...AGENT.tools] },
			message: PARENT_BODY,
			structured: false,
			artifactsDir: child.artifactsDir,
			storeMaskCwd: child.cwd,
		}).catch(() => undefined);
		// What the session's reader of its runs answers when the wake begins: the failure of the drive before it.
		// Without this, a relay that read the session would have nothing earlier to relay, and the row could not fail.
		const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		expect(session.getLastAssistantMessage({ runsOnly: true })?.errorMessage).toBe("ROUTE_BLOCKED");
		// The drive before the wake failed at the provider, not at its route: no route stop is left for a relay to name.
		expect(session.lastRouteStop).toBeUndefined();
		// The only route now cools past the wait bound, so the wake turn's run ends before its first request.
		child.modelRegistry.suppressSelector("mock/mock-model", Date.now() + 60 * 60_000, "usage: the test's hour");
		const requests = child.requests();
		expect((await IrcBus.global().send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY })).outcome).toBe("woken");
		const relayed = (await child.peerInbox)?.body ?? "";
		expect(child.requests()).toBe(requests);
		expect(relayed).not.toContain("ROUTE_BLOCKED");
		expect(relayed).not.toContain(TEXT_BEFORE_WAKE);
		// The relay is the wake turn's own outcome, not an answer: whatever stop it names, it is no stop of the drive
		// before it.
		expect(relayed).toStartWith("Wake turn ");
		expect(relayed).not.toContain("PEER_REPLY");
	} finally {
		child.close();
	}
}, 30_000);

/** Text of the failed reply the drive before the wake ends with; the wake turn must not relay it as its own. */
const TEXT_BEFORE_WAKE = "TEXT of the failed reply the drive before the wake ended with";

it("relays its own run's route stop, and no text, failure or stop of another drive, when the wake turn's own run sends no request", async () => {
	// The parent's first follow-up ends in a provider error, so the session's newest run reply is that drive's failure.
	// Every later run meets the only route cooling past the wait bound and sends no request.
	const child = await startRun({
		respond: (_request, context) =>
			latestInput(context).includes(PARENT_BODY)
				? { content: [TEXT_BEFORE_WAKE], stopReason: "error", errorMessage: "ROUTE_BLOCKED" }
				: answer(context),
	});
	const job = Promise.withResolvers<void>();
	let unsubscribe: (() => void) | undefined;
	try {
		expect((await child.run).output).toBe(REPORT);
		const followUp = () =>
			runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: { ...AGENT, tools: [...AGENT.tools] },
				message: PARENT_BODY,
				structured: false,
				artifactsDir: child.artifactsDir,
				storeMaskCwd: child.cwd,
			}).catch(() => undefined);
		await followUp();
		// What the session's reader of its runs answers when the wake begins: the failure of the drive before it.
		// Without this, a relay that read the session would have nothing earlier to relay, and the row could not fail.
		const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		expect(session.getLastAssistantMessage({ runsOnly: true })?.errorMessage).toBe("ROUTE_BLOCKED");
		expect(session.lastRouteStop).toBeUndefined();
		// Each run that meets the cooling route ends on a stop of its own: its `agent_end` carries it, in run order.
		const stops: AgentRouteStop[] = [];
		const stopWaiters: Array<() => void> = [];
		unsubscribe = session.agent.subscribe(event => {
			if (event.type !== "agent_end" || !event.stop) return;
			stops.push(event.stop);
			for (const resume of stopWaiters.splice(0)) resume();
		});
		const nthStop = async (n: number): Promise<AgentRouteStop> => {
			while (stops.length < n) {
				const next = Promise.withResolvers<void>();
				stopWaiters.push(next.resolve);
				await next.promise;
			}
			return stops[n - 1]!;
		};
		const hour = 60 * 60_000;
		// A drive before the wake meets the cooling route: its stop is left on the session. It adds no reply, so the
		// session's newest run reply is still the failure before it. (Of two cooldowns, the later deadline stands, so
		// each cooling below gets its own cause.)
		child.modelRegistry.suppressSelector("mock/mock-model", Date.now() + hour, "usage: the earlier drive's hour");
		await followUp();
		const earlier = await nthStop(1);
		expect(session.lastRouteStop?.reason).toBe(earlier.reason);
		expect(session.getLastAssistantMessage({ runsOnly: true })?.errorMessage).toBe("ROUTE_BLOCKED");
		// A job of the agent's own holds the wake turn's settle open (`settleAsyncWork`) after its run ends.
		manager.register(
			"bash",
			"background build",
			async () => {
				await job.promise;
				return "build done";
			},
			{ ownerId: AGENT_ID, agentId: AGENT_ID },
		);
		// The wake turn's run meets the route cooling for another cause: the stop it ends on is its own.
		child.modelRegistry.suppressSelector("mock/mock-model", Date.now() + 2 * hour, "usage: the wake turn's hours");
		const requests = child.requests();
		expect((await IrcBus.global().send(peerMessage())).outcome).toBe("woken");
		const own = await nthStop(2);
		// During the settle, the parent's next follow-up takes the session and its run ends on a stop of its own: the
		// stop the session holds when the wake turn's relay is written.
		child.modelRegistry.suppressSelector("mock/mock-model", Date.now() + 3 * hour, "usage: the later drive's hours");
		const later = followUp();
		const another = await nthStop(3);
		expect(session.lastRouteStop?.reason).toBe(another.reason);
		job.resolve();
		const relayed = (await child.peerInbox)?.body ?? "";
		await later;
		expect(child.requests()).toBe(requests);
		// Each stop names its own run's cooldown.
		expect(own.code).toBe("model_cooldown");
		expect(own.reason).toContain("the wake turn's hours");
		expect(earlier.reason).toContain("the earlier drive's hour");
		expect(another.reason).toContain("the later drive's hours");
		// The relay is the wake turn's own outcome: not the failure of the drive before it, nor its text.
		expect(relayed).not.toContain("ROUTE_BLOCKED");
		expect(relayed).not.toContain(TEXT_BEFORE_WAKE);
		// A turn whose run stopped before its first request says why: the stop its own run ended with names the route
		// and its deadline, so the peer knows what to wait for.
		expect(relayed).toContain(own.reason);
		// No stop another drive left on the session is the wake turn's: neither the one before the wake nor the one
		// the session holds as the relay is written.
		expect(relayed).not.toContain(earlier.reason);
		expect(relayed).not.toContain(another.reason);
		// The stop's reason is a sentence of its own: the relay closes it with no second period.
		expect(own.reason).toEndWith(".");
		expect(relayed).not.toContain(`${own.reason}.`);
	} finally {
		unsubscribe?.();
		job.resolve();
		child.close();
	}
}, 30_000);

it("sends a waker a typed notice of the route stop its wake turn ended on, and never the result of the run before the wake", async () => {
	const child = await startRun({});
	let unsubscribe: (() => void) | undefined;
	try {
		// The finished run's result is the session's last reply when the wake begins: the text a fallback to that
		// reply would hand the waker. Without it, the row could not tell a relay that reads it.
		expect((await child.run).output).toBe(REPORT);
		const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		expect(JSON.stringify(session.getLastAssistantMessage({ runsOnly: true })?.content)).toContain(REPORT);
		const stops: AgentRouteStop[] = [];
		unsubscribe = session.agent.subscribe(event => {
			if (event.type === "agent_end" && event.stop) stops.push(event.stop);
		});
		const sends = vi.spyOn(IrcBus.global(), "send");
		// The only route cools past the wait bound: the wake turn's run ends on that stop and sends no request.
		child.modelRegistry.suppressSelector("mock/mock-model", Date.now() + 60 * 60_000, "usage: the wake turn's hour");
		const requests = child.requests();
		expect((await IrcBus.global().send(peerMessage())).outcome).toBe("woken");
		const relay = await child.peerInbox;
		await session.waitForIdle();
		await session.waitForIrcReplies();
		// The waking message as the subagent took it: the id a reply to it names.
		const waking = session.agent.state.messages.find(
			message => message.role === "custom" && isRecord(message.details) && message.details.from === PEER_ID,
		);
		const wakingId = waking?.role === "custom" && isRecord(waking.details) ? waking.details.id : undefined;
		expect(typeof wakingId).toBe("string");
		// Precondition: the wake turn's own run met the cooling route and sent no request.
		expect(child.requests()).toBe(requests);
		const own = stops.at(-1);
		expect(own?.code).toBe("model_cooldown");
		expect(own?.reason).toContain("the wake turn's hour");
		// The waker gets one relay, answering its message: a notice that names the stop in a field of its own.
		const toPeer = sends.mock.calls.map(([message]) => message).filter(message => message.from === AGENT_ID);
		expect(toPeer.map(message => message.to)).toEqual([PEER_ID]);
		expect(relay?.wakeRelay).toBe(true);
		expect(relay?.replyTo).toBe(wakingId as string);
		expect(relay?.routeStop).toBe(own?.reason);
		// No message to the waker carries the result of the run before the wake.
		for (const message of toPeer) expect(message.body).not.toContain(REPORT);
	} finally {
		unsubscribe?.();
		child.close();
	}
}, 30_000);

/** The wake turn's own async-result continuation answers with this when its held job lands. */
const ASYNC_REPLY = "WAKE_ASYNC_REPLY";

/** Answers the peer and the parent as `answer` does; every other turn is the wake's continuation. */
function answerWithContinuation(request: number, context: Context): MockResponse {
	const input = latestInput(context);
	if (request === 1 || input.includes(PEER_BODY) || input.includes(PARENT_BODY)) return answer(context);
	return { content: [ASYNC_REPLY] };
}

it("relays the wake turn's own later continuation when no other drive took the session", async () => {
	const settle = holdSettleOpenDuringWake(2);
	const child = await startRun({ beforeResponse: settle.beforeResponse, respond: answerWithContinuation });
	try {
		expect((await child.run).output).toBe(REPORT);
		expect((await IrcBus.global().send(peerMessage())).outcome).toBe("woken");
		await settle.turnEnded;
		settle.release();
		expect((await child.peerInbox)?.body).toBe(ASYNC_REPLY);
	} finally {
		settle.release();
		child.close();
	}
}, 30_000);

it("keeps the wake turn's own later continuation when a prompt is refused before it claims a run", async () => {
	const settle = holdSettleOpenDuringWake(2);
	const child = await startRun({ beforeResponse: settle.beforeResponse, respond: answerWithContinuation });
	try {
		expect((await child.run).output).toBe(REPORT);
		expect((await IrcBus.global().send(peerMessage())).outcome).toBe("woken");
		await settle.turnEnded;
		// The follow-up is refused in preflight: it never claims a run, so it takes nothing from the
		// wake turn - the turn's own continuation below is still the turn's.
		child.refuseCredentials(true);
		const refused = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: { ...AGENT, tools: [...AGENT.tools] },
			message: PARENT_BODY,
			structured: false,
			artifactsDir: child.artifactsDir,
			storeMaskCwd: child.cwd,
		}).then(
			result => result.output,
			(error: unknown) => `threw: ${error instanceof Error ? error.message : String(error)}`,
		);
		// The refused drive never answers; if it did, this row is not measuring a refusal.
		expect(refused).not.toBe("PARENT_ANSWER");
		child.refuseCredentials(false);
		settle.release();
		expect((await child.peerInbox)?.body).toBe(ASYNC_REPLY);
	} finally {
		settle.release();
		child.close();
	}
}, 30_000);

it("relays no reply of a drive that takes the session during the settle when the wake turn's own run sends no request", async () => {
	const child = await startRun({});
	// Holds the wake turn's post-turn settle open: an owner-scoped job that is still running when the turn ends.
	const job = Promise.withResolvers<void>();
	try {
		expect((await child.run).output).toBe(REPORT);
		const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		manager.register(
			"bash",
			"background build",
			async () => {
				await job.promise;
				return "build done";
			},
			{ ownerId: AGENT_ID, agentId: AGENT_ID },
		);
		const turnEnded = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "agent_end") turnEnded.resolve();
			if (event.type !== "message_end" || event.message?.role !== "assistant") return;
			const content = event.message.content;
			if (!Array.isArray(content)) return;
			const text = content
				.map(part => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
				.join("");
			if (text.includes("PARENT_ANSWER")) answered.resolve();
		});
		// The only route cools past the wait bound, so the wake turn's run ends before its first request.
		child.modelRegistry.suppressSelector("mock/mock-model", Date.now() + 60 * 60_000, "usage: the test's hour");
		const requests = child.requests();
		expect((await IrcBus.global().send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY })).outcome).toBe("woken");
		await turnEnded.promise;
		expect(child.requests()).toBe(requests);
		// The wake turn's observation now waits on the job. The route is back and the parent's follow-up takes the
		// session: its run answers, and the job's result lands in that run, which answers again. Either reply can be
		// the session's newest run reply when the wake turn ends, and neither is the wake turn's.
		child.modelRegistry.clearSuppressedSelectors();
		const followUp = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: { ...AGENT, tools: [...AGENT.tools] },
			message: PARENT_BODY,
			structured: false,
			artifactsDir: child.artifactsDir,
			storeMaskCwd: child.cwd,
		}).catch(() => undefined);
		await answered.promise;
		job.resolve();
		const relayed = (await child.peerInbox)?.body ?? "";
		expect(relayed).not.toContain("PARENT_ANSWER");
		expect(relayed).not.toContain(REPORT);
		expect(relayed).not.toContain("PEER_REPLY");
		// The relay is the wake turn's own outcome: its run produced no reply.
		expect(relayed).toStartWith("Wake turn ");
		await followUp;
	} finally {
		job.resolve();
		child.close();
	}
}, 30_000);

it.each(["ends normally", "is aborted by a manual compaction"] as const)(
	"relays no reply of a drive that takes the session during the settle and %s, when the wake turn's own run sends no request",
	async ending => {
		const child = await startRun({});
		const job = Promise.withResolvers<void>();
		const settling = Promise.withResolvers<void>();
		const foreignStarted = Promise.withResolvers<void>();
		const compactCancel = new AbortController();
		let unsubscribe = () => {};
		try {
			expect((await child.run).output).toBe(REPORT);
			const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
			const marker = "FOREIGN_PARENT_TEXT_MUST_STAY_PRIVATE";
			manager.register(
				"bash",
				"hold wake settle",
				// A silent result: the job's end starts no turn of its own on the session.
				async () => {
					await job.promise;
					return { text: "done", silent: true };
				},
				{ ownerId: AGENT_ID, agentId: AGENT_ID },
			);
			const waitForOwnerJobs = manager.waitForOwnerJobs.bind(manager);
			vi.spyOn(manager, "waitForOwnerJobs").mockImplementation((owner, options) => {
				if (owner === AGENT_ID) settling.resolve();
				return waitForOwnerJobs(owner, options);
			});
			// The only route cools past the wait bound, so the wake turn's run ends before its first request.
			child.modelRegistry.suppressSelector("mock/mock-model", Date.now() + 60 * 60_000, "usage: the test's hour");
			const requests = child.requests();
			expect((await IrcBus.global().send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY })).outcome).toBe("woken");
			await settling.promise;
			expect(child.requests()).toBe(requests);
			child.modelRegistry.clearSuppressedSelectors();
			unsubscribe = session.agent.subscribe(event => {
				if (event.type === "message_start" && event.message.role === "assistant") foreignStarted.resolve();
			});
			const seenAtSession: string[] = [];
			session.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "assistant") {
					seenAtSession.push(event.message.stopReason);
				}
			});
			// The parent's follow-up drive takes the session while the wake turn settles. Its reply streams private text;
			// a manual compaction aborts it, and the compaction's own cancel follows, so the reply ends while the
			// compaction holds the session's events.
			session.agent.streamFn = (model, _context, options) => {
				const stream = new AssistantMessageEventStream();
				const partial = {
					...createAssistantMessage(marker),
					api: model.api,
					provider: model.provider,
					model: model.id,
					timestamp: Date.now(),
				};
				if (ending === "is aborted by a manual compaction") {
					options?.signal?.addEventListener(
						"abort",
						() => {
							stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } });
							compactCancel.abort("cancel after interrupting the drive's run");
						},
						{ once: true },
					);
				}
				queueMicrotask(() => {
					stream.push({ type: "start", partial });
					if (ending === "ends normally") stream.push({ type: "done", reason: "stop", message: partial });
				});
				return stream;
			};
			const followUp = runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: { ...AGENT, tools: [...AGENT.tools] },
				message: PARENT_BODY,
				structured: false,
				artifactsDir: child.artifactsDir,
				storeMaskCwd: child.cwd,
			}).catch(() => undefined);
			await foreignStarted.promise;
			if (ending === "is aborted by a manual compaction") {
				await expect(
					session.compact(undefined, { signal: compactCancel.signal, suppressContinuation: true }),
				).rejects.toThrow(/cancel/i);
			}
			await session.waitForIdle();
			// The drive's reply is the session's newest run reply when the wake turn ends. With the compaction, the
			// session's subscribers never saw it end.
			expect(session.getLastAssistantMessage({ runsOnly: true })?.content).toContainEqual({
				type: "text",
				text: marker,
			});
			expect(seenAtSession).toEqual(ending === "ends normally" ? ["stop"] : []);
			job.resolve();
			const relayed = (await child.peerInbox)?.body ?? "";
			// The relay is the wake turn's own outcome: its run produced no reply.
			expect(relayed).toStartWith("Wake turn ");
			expect(relayed).not.toContain(marker);
			await followUp;
		} finally {
			unsubscribe();
			job.resolve();
			child.close();
		}
	},
	30_000,
);

it("tells a waker its failed wake's queued state could not be checked when the reply read is unavailable", async () => {
	const settle = holdSettleOpenDuringWake(2);
	const child = await startRun({
		beforeResponse: settle.beforeResponse,
		respond: (request, context) => {
			if (request === 2) return { content: [], stopReason: "error", errorMessage: "503 upstream unavailable" };
			if (request === 3) return writeToPeer("QUEUED_MESSAGE");
			if (request === 4) return { content: ["PARENT_ANSWER"] };
			return answer(context);
		},
	});
	const queued = holdQueuedMessage();
	try {
		expect((await child.run).output).toBe(REPORT);
		const bus = IrcBus.global();
		const fromInstance = refInstanceId(AgentRegistry.global().get(PEER_ID));
		expect((await bus.send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY, fromInstance })).outcome).toBe("woken");
		await settle.turnEnded;
		const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		const answered = settle.replied("PARENT_ANSWER");
		const followUp = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: { ...AGENT, tools: [...AGENT.tools] },
			message: PARENT_BODY,
			structured: false,
			artifactsDir: child.artifactsDir,
			storeMaskCwd: child.cwd,
		});
		await answered;
		// Another drive's message to the peer is still in the queue when the failed wake's relay is written.
		expect(bus.pendingReplyDeliveries(AGENT_ID, PEER_ID, 0)).toHaveLength(1);
		// A main thread older than the worker serves no one-step reply read.
		const unavailable = vi.spyOn(bus, "repliesSince").mockImplementation(() => {
			throw new Error("Remote object 1 has no method repliesSince");
		});
		settle.release();
		// The relay still goes out, and it neither claims the queued message nor denies one: it says it could
		// not check.
		const relay = await child.peerInbox;
		expect(unavailable).toHaveBeenCalled();
		expect(relay?.wakeRelay).toBe(true);
		expect(relay?.body).toContain("503 upstream unavailable");
		expect(relay?.body).not.toContain("A message from this turn is still queued.");
		expect(relay?.body).toContain("Whether a message from this turn is still queued could not be checked.");
		unavailable.mockRestore();
		queued.release();
		await session.waitForIrcReplies();
		await followUp;
	} finally {
		queued.release();
		settle.release();
		child.close();
	}
}, 30_000);

it("keeps a relay's route stop typed in a live waker's transcript, through the waker's own IRC bridge", async () => {
	const child = await startRun({ livePeer: true });
	try {
		expect((await child.run).output).toBe(REPORT);
		const session = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		const peer = child.peer;
		if (!peer) throw new Error("the row needs a live waker");
		const sends = vi.spyOn(IrcBus.global(), "send");
		// The only route cools past the wait bound: the wake turn's run ends on that stop and sends no request.
		child.modelRegistry.suppressSelector("mock/mock-model", Date.now() + 60 * 60_000, "usage: the live waker's hour");
		const woken = await IrcBus.global().send({
			from: PEER_ID,
			to: AGENT_ID,
			body: PEER_BODY,
			fromInstance: peer.instanceId,
		});
		expect(woken.outcome).toBe("woken");
		await session.waitForIdle();
		await session.waitForIrcReplies();
		await peer.waitForIdle();
		// One relay went out, the stop typed apart from its body.
		const relays = sends.mock.calls.map(([message]) => message).filter(message => message.from === AGENT_ID);
		expect(relays).toHaveLength(1);
		const stop = relays[0]?.routeStop;
		expect(stop).toContain("the live waker's hour");
		// The waker's session took it through its bridge: the record is in the waker's transcript, in memory and
		// stored, with the stop in its metadata.
		const record = peer.agent.state.messages.find(
			message => message.role === "custom" && isRecord(message.details) && message.details.from === AGENT_ID,
		);
		const details = record?.role === "custom" && isRecord(record.details) ? record.details : undefined;
		expect(details).toMatchObject({ wakeRelay: true, routeStop: stop });
		const stored = peer.sessionManager
			.getEntries()
			.find(
				entry =>
					entry.type === "custom_message" &&
					entry.customType === "irc:incoming" &&
					isRecord(entry.details) &&
					entry.details.from === AGENT_ID,
			);
		expect(stored?.type === "custom_message" ? stored.details : undefined).toMatchObject({ routeStop: stop });
		// The prose still names the stop, to the model and in the card, and never the run before the wake.
		expect(String(details?.message)).toContain(stop as string);
		expect(String(details?.message)).not.toContain(REPORT);
		expect(JSON.stringify(record?.role === "custom" ? record.content : undefined)).toContain("the live waker's hour");
	} finally {
		child.close();
	}
}, 30_000);
