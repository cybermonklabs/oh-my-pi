/**
 * Subagent worker entry for the agents-bridge tests: the real link wiring of
 * `subagent-worker-entry` with the identity, agents and async job services, plus a
 * probe service that hands the test functions driving real `AgentSession`s
 * homed on this worker.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { MessagePort, parentPort } from "node:worker_threads";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AsyncJobManagerApi } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { InternalUrlRouter } from "../../src/internal-urls";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { IrcBridge, type IrcBridgeHost } from "../../src/session/irc-bridge";
import type { QueuedMessageTarget } from "../../src/session/agent-session-types";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import { PeerAgentSession } from "../../src/thread/peer-agent-session";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";
import type { ToolSession } from "../../src/tools";
import { WaitTool } from "../../src/tools/wait";
import { WriteTool } from "../../src/tools/write";

/** What a worker-side peer handle reports about a session homed elsewhere. */
export interface PeerReport {
	isPeer: boolean;
	key: string;
	isStreaming: boolean;
	messageCount: number;
	sessionFile: string | undefined;
	canonical: boolean;
	casBySession: boolean;
}

/** Operations the test drives on the worker. */
export interface AgentsProbe {
	threadId(): Promise<string>;
	/**
	 * Build a real session (mock model) and register it as `id` in the (remote) registry. With `sessionDir`, its
	 * transcript is a file in that directory; otherwise it is in memory.
	 */
	open(
		id: string,
		options: {
			sessionFile?: string;
			sessionDir?: string;
			gated?: boolean;
			parentId?: string;
			asyncJobManager?: AsyncJobManagerApi;
		},
	): Promise<string>;
	/**
	 * Start a switch of the local session of `id` to a new empty session file in `dir`, and resolve once it is open:
	 * held in its prompt refresh, before its commit, until {@link endHeldSwitch}.
	 */
	holdSwitch(id: string, dir: string): Promise<void>;
	/**
	 * End the switch {@link holdSwitch} holds: let it commit, or with `rollBack` fail it before its commit (a storage
	 * error), so the session keeps its conversation. Resolves with its outcome.
	 */
	endHeldSwitch(rollBack: boolean): Promise<string>;
	/** How many async-result messages of the local session of `id` carry `text`, as it holds them now. */
	noticesWith(id: string, text: string): Promise<number>;
	/**
	 * Hold the local session of `id`'s next async-result entry on `held` (a call to main): `before` it reaches the yield
	 * queue, or `after` the queue injected it, the session settled and its transcript file holds it. Resolves with that
	 * transcript file, flushed.
	 */
	interruptNoticeReceipt(id: string, when: "before" | "after", held: () => Promise<void>): Promise<string>;
	/** Run a prompt on the local session to completion. */
	prompt(id: string, text: string): Promise<void>;
	/** Let gated model calls answer. */
	openGate(): Promise<void>;
	/** Rewrite the second message's text through `replaceMessages`, keeping the first and last objects (as pruning does). */
	rewriteInterior(id: string, text: string): Promise<void>;
	/** Custom message types of the local session's transcript. */
	localCustomTypes(id: string): Promise<string[]>;
	/**
	 * Write `body` to `agent://<to>` as `from`, through the `write` tool (or with `direct`, handed to the router
	 * as is), from a tool session that gives the sending session's handle only with `handle` (the handle is
	 * optional on a tool session). With `origin`, a session homed on another thread, the tool session gives that
	 * session's peer handle instead, and `from` need not be open here.
	 */
	/**
	 * The text of a `wait` that `from`'s session, homed here, makes with its run started at `runStartedAt`; its tool
	 * session gives that session's handle. Throws unless that session is the conversation `asked`.
	 */
	waitAs(from: string, options: { asked: string; runStartedAt: number }): Promise<string>;
	writePeer(
		manager: AsyncJobManagerApi | undefined,
		from: string,
		to: string,
		body: string,
		options?: { handle?: boolean; origin?: AgentSessionHandle; direct?: boolean },
	): Promise<string | undefined>;
	/** What this worker's bus proxy answers for {@link IrcBus.sentRunsSince} (main answers it over the link). */
	sentRunsSince(from: string, to: string, sinceTs: number, sessionKey: string, toInstance?: string): Promise<number[]>;
	/**
	 * Register a notice sink for `ownerId` that names the conversation of its local session, if it has one here. With
	 * `beforeReceipt` (a call to main), each delivery waits for it before the sink takes the notice and returns.
	 */
	registerPeerNoticeSink(
		manager: AsyncJobManagerApi,
		ownerId: string,
		beforeReceipt?: () => Promise<void>,
	): Promise<void>;
	/** The instances those sinks read at each delivery, and the jobs they delivered. */
	peerNoticeSinkLog(): Promise<{ reads: Array<string | undefined>; deliveries: string[] }>;
	/**
	 * How many times a write by `from` to `target` (a file in a fresh directory, or an `agent://` URL) reads the
	 * identity of its caller's session `origin`, a handle homed on main: each read is a call to the main thread.
	 */
	identityReads(
		manager: AsyncJobManagerApi | undefined,
		from: string,
		target: string,
		origin: AgentSessionHandle,
	): Promise<number>;
	/** Keep the current ref object for `id`. */
	grab(id: string): Promise<number>;
	/** CAS `setStatus` with the grabbed ref, then with a fresh one. */
	cas(id: string, status: "idle" | "running"): Promise<{ grabbed: boolean; fresh: boolean; canonical: boolean }>;
	/** Read a session homed elsewhere through its peer handle. */
	peer(id: string): Promise<PeerReport>;
	/** Subscribe to events and run state of the session of `id` through its peer handle. */
	peerSubscribe(id: string): Promise<void>;
	/** Prompt the session of `id` through its peer handle (main routes it to the home thread). */
	peerPrompt(id: string, text: string): Promise<{ accepted: boolean }>;
	/** Event types and run states the peer subscriptions received. */
	peerSeen(): Promise<{ events: string[]; runStates: string[] }>;
	/** Adopt `id` with a reviver. The teardown gate can hold its release hook or revive. */
	adopt(id: string, options?: { holdRelease?: boolean; holdRevive?: boolean }): Promise<void>;
	/** Held disposes, release hooks and revives waiting for the teardown gate. */
	held(): Promise<number>;
	/** Number of held calls that received the lifecycle deadline signal. */
	abortsSeen(): Promise<number>;
	/** Hold the end of the real session disposal after the publisher has sent `closed`. */
	holdDispose(id: string): Promise<void>;
	releaseTeardown(): Promise<void>;
	/** Whether the local session of `key` was disposed. */
	disposed(key: string): Promise<boolean>;
	/** Whether the worker's lifecycle proxy manages the worker's registry proxy. */
	manages(): Promise<boolean>;
	/** Release, through this worker's lifecycle proxy, the agents under `ancestorId` as a helper session's end here does. */
	releaseUnder(ancestorId: string): Promise<void>;
	/** Whether, through this worker's lifecycle proxy, a release of `id` is in flight. */
	isReleasing(id: string): Promise<boolean>;
	/** Wait, through this worker's lifecycle proxy, until no release of `id` is in flight. */
	whenReleased(id: string): Promise<void>;
	/**
	 * Whether a message from `from`, delivered here to a running `to` that is not its parent, is one
	 * `to`'s run sees (from its descendant), not a peer's that waits for a turn of its own.
	 */
	inRunFrom(to: string, from: string): Promise<boolean>;
	/** Once the local session of `id` settled: its message count and the texts on its steering queue. */
	settled(id: string): Promise<{ messageCount: number; steering: string[] }>;
	/**
	 * Through the peer handle of `id` (homed elsewhere): queue `text` twice as next-run
	 * steers named `kept` and `taken back`, then take back `taken back` by name, twice.
	 * Reports what `onPromptQueued` delivered here for the first and both take-backs.
	 */
	peerQueueAndTakeBackNextRunSteer(
		id: string,
		text: string,
	): Promise<{ reported: unknown; removed: boolean; removedAgain: boolean }>;
	/** Names of the steers queued by {@link peerQueueAndTakeBackNextRunSteer} that a run took, in order. */
	peerTaken(): Promise<string[]>;
	/** Once the local session of `id` settled: the texts of the user messages in its transcript. */
	userTexts(id: string): Promise<string[]>;
	/**
	 * Mark the run of `id` ended in the registry, as its executor does when the
	 * run's drive ends, the moment the local session emits the steer `text`.
	 */
	endRunWhenSteerTaken(id: string, text: string): Promise<void>;
	/**
	 * The moment a steer queued on the local session of `id` returns, run the
	 * session on `text` to its end, before the steer's answer leaves this worker.
	 */
	promptWhenSteerQueued(id: string, text: string): Promise<void>;
	/**
	 * Hold the next model call of the local session of `id` before it starts, with
	 * the steers its run took already in its context, until {@link releaseModelCall}
	 * or the run's abort.
	 */
	holdNextModelCall(id: string): Promise<void>;
	/** Resolves once {@link holdNextModelCall} holds a model call. */
	modelCallHeld(): Promise<void>;
	/** Let the model call {@link holdNextModelCall} holds start. */
	releaseModelCall(): Promise<void>;
	/** Note the take-backs by name the local session of `id` receives from now on (see {@link takeBackReceived}). */
	watchTakeBacks(id: string): Promise<void>;
	/** Resolves once the session {@link watchTakeBacks} watches received a take-back by name. */
	takeBackReceived(): Promise<void>;
	/** Dispose the local session of `id`. */
	disposeLocal(id: string): Promise<void>;
}

/** Test-only boot globals of the probe service. */
export interface AgentsProbeGlobals {
	ready(probe: AgentsProbe): void;
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

const sessions = new Map<string, AgentSession>();
const byKey = new Map<string, AgentSession>();
const grabbed = new Map<string, AgentRef>();
const peerSeen: { events: string[]; runStates: string[] } = { events: [], runStates: [] };
/** Names of the peer steers a run took (see `peerQueueAndTakeBackNextRunSteer`). */
const peerTaken: string[] = [];
let threadName = "";
let gate = Promise.withResolvers<void>();
let gateOpen = false;
const teardownGate = Promise.withResolvers<void>();
let heldTeardowns = 0;
let abortsSeen = 0;
/** The model call {@link AgentsProbe.holdNextModelCall} holds: reached, and let go. */
let modelCallHold = { held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
/** Settled by the first take-back by name after {@link AgentsProbe.watchTakeBacks}. */
const takeBack = Promise.withResolvers<void>();

async function heldUntilReleased(wait?: AbortSignal): Promise<void> {
	const onAbort = (): void => {
		abortsSeen++;
	};
	if (wait?.aborted) onAbort();
	else wait?.addEventListener("abort", onAbort, { once: true });
	heldTeardowns++;
	try {
		await teardownGate.promise;
	} finally {
		wait?.removeEventListener("abort", onAbort);
		heldTeardowns--;
	}
}

async function makeSession(
	id: string,
	gated: boolean,
	parentAgentId?: string,
	asyncJobManager?: AsyncJobManagerApi,
	sessionDir?: string,
): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({
		handler: async () => {
			if (gated && !gateOpen) await gate.promise;
			return { content: ["Done"] };
		},
	});
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const session = new AgentSession({
		agent,
		sessionManager: sessionDir ? SessionManager.create(sessionDir, sessionDir) : SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: id,
		...(parentAgentId !== undefined ? { parentAgentId } : {}),
		// A subagent's session registers its own notice sink with the job manager, naming its conversation.
		...(asyncJobManager ? { asyncJobManager, agentKind: "sub" as const } : {}),
	});
	sessions.set(id, session);
	byKey.set(session.instanceKey, session);
	return session;
}

function local(id: string): AgentSession {
	const session = sessions.get(id);
	if (!session) throw new Error(`no local session ${id}`);
	return session;
}

/** The text of a user message, or undefined for any other message. */
function userText(message: AgentMessage): string | undefined {
	if (message.role !== "user") return undefined;
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** What the notice sinks of {@link AgentsProbe.registerPeerNoticeSink} saw. */
const sinkLog: { reads: Array<string | undefined>; deliveries: string[] } = { reads: [], deliveries: [] };

/** The switch {@link AgentsProbe.holdSwitch} holds: its release (true to roll it back) and its outcome. */
let heldSwitch: { release: PromiseWithResolvers<boolean>; outcome: Promise<string> } | undefined;

const probe: AgentsProbe = {
	threadId: async () => threadName,
	open: async (id, options) => {
		const session = await makeSession(
			id,
			options.gated === true,
			options.parentId,
			options.asyncJobManager,
			options.sessionDir,
		);
		const registry = AgentRegistry.global();
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId: options.parentId,
			session,
			sessionFile: options.sessionFile ?? null,
			status: "idle",
		});
		registry.syncSessionStatus(id, session);
		return session.instanceKey;
	},
	prompt: async (id, text) => {
		await local(id).prompt(text);
	},
	holdSwitch: async (id, dir) => {
		const session = local(id);
		const switching = Promise.withResolvers<void>();
		const release = Promise.withResolvers<boolean>();
		const refresh = session.refreshBaseSystemPrompt.bind(session);
		Object.defineProperty(session, "refreshBaseSystemPrompt", {
			configurable: true,
			value: async (...args: Parameters<typeof refresh>) => {
				Reflect.deleteProperty(session, "refreshBaseSystemPrompt");
				switching.resolve();
				if (!(await release.promise)) return await refresh(...args);
				// The switch's next storage read fails: it rolls back before its commit.
				Object.defineProperty(session.sessionManager, "getStorage", {
					configurable: true,
					value: () => {
						Reflect.deleteProperty(session.sessionManager, "getStorage");
						throw new Error("worker probe: reject the staged switch");
					},
				});
			},
		});
		const outcome = session.switchSession(SessionManager.createEmptySessionFile(dir)).then(
			committed => `committed: ${committed}`,
			(error: unknown) => `error: ${error instanceof Error ? error.message : String(error)}`,
		);
		heldSwitch = { release, outcome };
		await switching.promise;
	},
	endHeldSwitch: async rollBack => {
		if (!heldSwitch) throw new Error("no switch is held");
		const { release, outcome } = heldSwitch;
		heldSwitch = undefined;
		release.resolve(rollBack);
		return await outcome;
	},
	noticesWith: async (id, text) =>
		local(id).messages.filter(
			message =>
				message.role === "custom" &&
				message.customType === "async-result" &&
				JSON.stringify(message).includes(text),
		).length,
	interruptNoticeReceipt: async (id, when, held) => {
		const session = local(id);
		await session.sessionManager.flush();
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("expected a saved worker transcript");
		const queue = session.yieldQueue;
		const enqueue = queue.enqueueWithReceipt.bind(queue);
		Object.defineProperty(queue, "enqueueWithReceipt", {
			configurable: true,
			value: async <P>(kind: string, entry: P): Promise<void> => {
				if (kind !== "async-result") return await enqueue(kind, entry);
				Reflect.deleteProperty(queue, "enqueueWithReceipt");
				if (when === "before") await held();
				await enqueue(kind, entry);
				if (when === "after") {
					await session.waitForIdle();
					const saved = session.messages.some(
						message => message.role === "custom" && message.customType === "async-result",
					);
					if (!saved) throw new Error("the worker holds no async-result message after its receipt");
					await session.sessionManager.flush();
					await held();
				}
			},
		});
		return file;
	},
	rewriteInterior: async (id, text) => {
		const session = local(id);
		const messages = [...session.messages];
		const interior = messages[1];
		if (messages.length < 3 || interior?.role !== "assistant") throw new Error("need [user, assistant, …] history");
		messages[1] = { ...interior, content: [{ type: "text", text }] };
		session.agent.replaceMessages(messages);
	},
	openGate: async () => {
		gateOpen = true;
		gate.resolve();
		gate = Promise.withResolvers<void>();
	},
	localCustomTypes: async id =>
		local(id).messages.flatMap(message => (message.role === "custom" ? [message.customType] : [])),
	waitAs: async (from, options) => {
		const session = local(from);
		if (session.instanceId !== options.asked) throw new Error(`${from} is not the conversation that asked`);
		Object.defineProperty(session, "runStartedAt", { configurable: true, get: () => options.runStartedAt });
		const tools: ToolSession = {
			cwd: session.sessionManager.getCwd(),
			hasUI: false,
			settings: Settings.isolated({ "launch.enabled": false }),
			taskDepth: 1,
			agentRegistry: AgentRegistry.global(),
			getAgentId: () => from,
			getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => null,
			getAgentSession: () => session,
		};
		const result = await new WaitTool(tools).execute("worker-wait", {});
		return result.content.find(part => part.type === "text")?.text ?? "";
	},
	writePeer: async (manager, from, to, body, options) => {
		const origin = options?.origin;
		if (origin && !(origin instanceof PeerAgentSession)) throw new Error("origin must arrive as a peer handle");
		const session = origin ? undefined : local(from);
		const handle = origin ?? (options?.handle ? session : undefined);
		const tools: ToolSession = {
			cwd: session?.sessionManager.getCwd() ?? process.cwd(),
			hasUI: false,
			settings: session?.settings ?? Settings.isolated(),
			taskDepth: 1,
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => from,
			getSessionFile: () => session?.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => null,
			...(handle ? { getAgentSession: () => handle } : {}),
		};
		if (options?.direct) {
			const result = await InternalUrlRouter.instance().write(`agent://${to}`, body, { session: tools });
			return result?.details?.message?.jobId;
		}
		const result = await new WriteTool(tools).execute(`peer-${to}`, { path: `agent://${to}`, content: body });
		return result.details?.message?.jobId;
	},
	sentRunsSince: async (from, to, sinceTs, sessionKey, toInstance) =>
		IrcBus.global().sentRunsSince(from, to, sinceTs, sessionKey, toInstance),
	registerPeerNoticeSink: async (manager, ownerId, beforeReceipt) => {
		const session = sessions.get(ownerId);
		manager.registerDeliverySink(
			ownerId,
			async jobId => {
				if (beforeReceipt) await beforeReceipt();
				sinkLog.deliveries.push(jobId);
			},
			session
				? {
						instanceId: () => {
							sinkLog.reads.push(session.instanceId);
							return session.instanceId;
						},
					}
				: undefined,
		);
	},
	peerNoticeSinkLog: async () => sinkLog,
	identityReads: async (manager, from, target, origin) => {
		if (!(origin instanceof PeerAgentSession)) throw new Error("origin must arrive as a peer handle");
		const read = origin.readFields.bind(origin);
		let reads = 0;
		Object.defineProperty(origin, "readFields", {
			configurable: true,
			value: (fields: Parameters<typeof read>[0]) => {
				reads += 1;
				return read(fields);
			},
		});
		try {
			const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-identity-reads-"));
			const tools: ToolSession = {
				cwd,
				hasUI: false,
				settings: Settings.isolated(),
				taskDepth: 1,
				agentRegistry: AgentRegistry.global(),
				asyncJobManager: manager,
				getAgentId: () => from,
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getAgentSession: () => origin,
			};
			await new WriteTool(tools).execute("identity-reads", { path: target, content: "body" });
		} finally {
			Reflect.deleteProperty(origin, "readFields");
		}
		return reads;
	},
	grab: async id => {
		const ref = AgentRegistry.global().get(id);
		if (!ref) throw new Error(`no ref ${id}`);
		grabbed.set(id, ref);
		return ref.generation;
	},
	cas: async (id, status) => {
		const registry = AgentRegistry.global();
		const old = grabbed.get(id);
		if (!old) throw new Error(`nothing grabbed for ${id}`);
		const grabbedOk = registry.setStatus(id, status, old);
		const fresh = registry.get(id);
		const freshOk = fresh ? registry.setStatus(id, status, fresh) : false;
		return { grabbed: grabbedOk, fresh: freshOk, canonical: fresh === registry.get(id) };
	},
	peer: async id => {
		const registry = AgentRegistry.global();
		const session = registry.get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		return {
			isPeer: session instanceof PeerAgentSession,
			key: session.instanceKey,
			isStreaming: session.isStreaming,
			messageCount: session.messages.length,
			sessionFile: session.sessionFile,
			canonical: session === registry.get(id)?.session,
			casBySession: registry.setStatus(id, "idle", session),
		};
	},
	peerSubscribe: async id => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		session.subscribe(event => peerSeen.events.push(event.type));
		session.subscribeRunState(state => peerSeen.runStates.push(state));
	},
	peerPrompt: async (id, text) => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		return { accepted: await session.prompt(text) };
	},
	peerSeen: async () => ({ events: [...peerSeen.events], runStates: [...peerSeen.runStates] }),
	adopt: async (id, options) => {
		const registry = AgentRegistry.global();
		const ref = registry.get(id);
		if (!ref) throw new Error(`no ref ${id}`);
		AgentLifecycleManager.global().adopt(
			id,
			{
				idleTtlMs: 0,
				revive: async (_expected: AgentRef, wait?: AbortSignal) => {
					if (options?.holdRevive) await heldUntilReleased(wait);
					return makeSession(id, false);
				},
				onRelease: options?.holdRelease ? heldUntilReleased : undefined,
			},
			ref,
		);
	},
	held: async () => heldTeardowns,
	abortsSeen: async () => abortsSeen,
	holdDispose: async id => {
		const manager = local(id).sessionManager;
		const close = manager.close.bind(manager);
		manager.close = async () => {
			await heldUntilReleased();
			await close();
		};
	},
	releaseTeardown: async () => teardownGate.resolve(),
	disposed: async key => {
		const session = byKey.get(key);
		if (!session) throw new Error(`no session ${key}`);
		return session.isDisposed;
	},
	manages: async () => AgentLifecycleManager.global().manages(AgentRegistry.global()),
	releaseUnder: async ancestorId => AgentLifecycleManager.global().releaseUnder(ancestorId, { ownedJobsEnd: "stop" }),
	isReleasing: async id => AgentLifecycleManager.global().isReleasing(id),
	whenReleased: async id => AgentLifecycleManager.global().whenReleased(id),
	inRunFrom: async (to, from) => {
		const host = {
			isDisposed: () => false,
			isStreaming: () => true,
			planModeEnabled: () => false,
			emitSessionEvent: async () => {},
			wakeForIrc: () => {},
		} as unknown as IrcBridgeHost;
		const bridge = new IrcBridge(host);
		await bridge.deliver({ id: "probe", from, to, body: "question?", ts: 1 });
		return bridge.drainPending({ keepPeerMessages: true }).length === 1;
	},
	settled: async id => {
		const session = local(id);
		await session.waitForIdle();
		return {
			messageCount: session.messages.length,
			steering: session.agent
				.peekSteeringQueue()
				.flatMap(message =>
					message.role === "user" && Array.isArray(message.content)
						? message.content.flatMap(part => (part.type === "text" ? [part.text] : []))
						: [],
				),
		};
	},
	peerQueueAndTakeBackNextRunSteer: async (id, text) => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		const reported = Promise.withResolvers<unknown>();
		for (const queueId of ["kept", "taken back"]) {
			await session.steer(text, undefined, {
				holdUntilNextRun: true,
				queueId,
				onTaken: () => peerTaken.push(queueId),
				onPromptQueued: messages => reported.resolve(messages.at(-1)),
			});
		}
		return {
			reported: await reported.promise,
			removed: await session.removeQueuedMessage({ queueId: "taken back" }, "steering"),
			removedAgain: await session.removeQueuedMessage({ queueId: "taken back" }, "steering"),
		};
	},
	peerTaken: async () => [...peerTaken],
	userTexts: async id => {
		const session = local(id);
		await session.waitForIdle();
		return session.messages.flatMap(message => {
			const text = userText(message);
			return text === undefined ? [] : [text];
		});
	},
	endRunWhenSteerTaken: async (id, text) => {
		const session = local(id);
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "message_end" || userText(event.message) !== text) return;
			unsubscribe();
			AgentRegistry.global().markRunEnded(id, session);
		});
	},
	promptWhenSteerQueued: async (id, text) => {
		const session = local(id);
		const steer = session.steer.bind(session);
		session.steer = async (...args) => {
			await steer(...args);
			await session.prompt(text);
		};
	},
	holdNextModelCall: async id => {
		const hold = { held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		modelCallHold = hold;
		const remove = local(id).agent.addBeforeModelCallHook(async signal => {
			remove();
			hold.held.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await Promise.race([hold.release.promise, aborted.promise]);
		});
	},
	modelCallHeld: () => modelCallHold.held.promise,
	releaseModelCall: async () => modelCallHold.release.resolve(),
	watchTakeBacks: async id => {
		const session = local(id);
		const removeQueuedMessage = session.removeQueuedMessage.bind(session);
		session.removeQueuedMessage = ((target: QueuedMessageTarget, queue: "steering" | "followUp") => {
			if (typeof target !== "string") takeBack.resolve();
			return removeQueuedMessage(target, queue);
		}) as AgentSession["removeQueuedMessage"];
	},
	takeBackReceived: () => takeBack.promise,
	disposeLocal: async id => {
		await local(id).dispose();
	},
};

function isProbeGlobals(value: unknown): value is AgentsProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "agents-probe",
	boot(globals) {
		if (!isProbeGlobals(globals)) throw new Error("probe globals missing");
		globals.ready(probe);
	},
};

const services: readonly ThreadService[] = [
	identityThreadService,
	agentsThreadService,
	asyncJobsThreadService,
	probeService,
];

function isInit(value: unknown): value is SubagentWorkerInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "subagent-worker-init" &&
		isThreadId(Reflect.get(value, "threadId")) &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

let frameHandler: ((frame: RpcFrame) => void) | undefined;

port.on("message", (message: unknown) => {
	if (!frameHandler) {
		if (!isInit(message)) return;
		threadName = message.threadId;
		setCurrentThreadId(message.threadId);
		const link: WorkerThreadLink = new RpcLink(
			{
				send: frame => port.postMessage(frame),
				listen: handler => {
					frameHandler = handler;
					return () => {
						frameHandler = undefined;
					};
				},
			},
			{
				name: `${message.threadId}↔main`,
				sync: { port: message.replyPort, counter: new Int32Array(message.counter) },
			},
		);
		for (const service of services) service.installWorker?.(link);
		link.handle("boot", async globals => {
			for (const service of services) await service.boot?.(globals[service.name], link);
		});
		link.handle("ping", nonce => nonce);
		const ready: SubagentWorkerReady = { type: "subagent-worker-ready" };
		port.postMessage(ready);
		return;
	}
	if (isFrame(message)) frameHandler(message);
});
