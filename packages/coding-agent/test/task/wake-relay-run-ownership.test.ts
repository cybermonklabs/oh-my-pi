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
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";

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

/** Starts a plain (message-result) subagent run that stays alive for its wake turns. */
async function startRun(options: {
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
	// The peer has no session: what the subagent sends it lands on this bus waiter.
	AgentRegistry.global().register({ id: PEER_ID, displayName: "peer", kind: "sub", session: null });
	const peerInbox = IrcBus.global().wait(PEER_ID, { from: AGENT_ID }, 30_000);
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
				expect((await bus.send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY })).outcome).toBe("woken");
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
		expect((await bus.send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY })).outcome).toBe("woken");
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
			expect((await bus.send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY })).outcome).toBe("woken");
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
		const woken = await IrcBus.global().send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY });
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
		const woken = await IrcBus.global().send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY });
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
		expect((await IrcBus.global().send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY })).outcome).toBe("woken");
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
		expect((await IrcBus.global().send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY })).outcome).toBe("woken");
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
