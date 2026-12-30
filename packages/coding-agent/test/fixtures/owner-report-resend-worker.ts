/**
 * Subagent worker entry for the owner-report rows across threads: the real link wiring of `subagent-worker-entry`
 * with the identity, agents and async job services, plus a probe service that holds a `/new` of a real
 * `AgentSession` homed here, prompts it and moves its leaf back, sends a marked owner report from here, and reads an
 * owner conversation from here.
 */
import { MessagePort, parentPort } from "node:worker_threads";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { conversationOf, type OwnerConversation, sendUnconfirmedOwnerReport } from "../../src/irc/owner-report";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import type { IrcSessionDelivery } from "../../src/session/session-instance";
import { SessionManager } from "../../src/session/session-manager";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";

/** Operations the test drives on the worker. */
export interface ResendProbe {
	/** Build a real session (mock model) homed here and register it as `id` in main's registry. */
	open(id: string): Promise<void>;
	/** Resolves with the first refusal the session `id` gave an IRC message, as it gave it. */
	refused(id: string): Promise<IrcSessionDelivery>;
	/** Start a `/new` of the session `id` and hold it at its flush, inside its instance change; resolves once held. */
	holdNew(id: string): Promise<void>;
	/** Let the held `/new` of `id` go on; resolves with what it returned. */
	releaseNew(id: string): Promise<boolean>;
	/**
	 * Send a marked owner report from this thread, for the owner conversation `conversation` when given; resolves once
	 * its sends are over.
	 */
	report(from: string, to: string, body: string, conversation?: OwnerConversation): Promise<void>;
	/** Prompt the session `id` with `text`; resolves once the turn it started ended. */
	prompt(id: string, text: string): Promise<void>;
	/**
	 * Move the leaf of the session `id` back to before its prompt `text` (`navigateTree` onto that prompt); resolves
	 * with whether the move was cancelled.
	 */
	moveBefore(id: string, text: string): Promise<boolean>;
	/** Once the session `id` is idle: the bodies of the IRC relay messages it holds that carry `marker`. */
	reportBodies(id: string, marker: string): Promise<string[]>;
	/**
	 * Once the session `id` is idle: how many of its messages hold `marker` as a marked owner report, and how many
	 * hold it otherwise.
	 */
	seen(id: string, marker: string, mark: string): Promise<{ marked: number; unmarked: number }>;
	/** Dispose the session `id`. */
	disposeLocal(id: string): Promise<void>;
	/** The owner conversation `conversationOf` reads now, here, from this thread's registry handle of `id`. */
	conversationOf(id: string): Promise<OwnerConversation | undefined>;
	/** The owner conversation `conversationOf` reads now from the session `id` homed here: where it would ask. */
	localConversation(id: string): Promise<OwnerConversation | undefined>;
}

/** Test-only boot globals of the probe service. */
export interface ResendProbeGlobals {
	ready(probe: ResendProbe): void;
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

interface Local {
	session: AgentSession;
	refused: PromiseWithResolvers<IrcSessionDelivery>;
	held?: { go: PromiseWithResolvers<void>; newing: Promise<boolean> };
}

const sessions = new Map<string, Local>();

function local(id: string): Local {
	const entry = sessions.get(id);
	if (!entry) throw new Error(`no local session ${id}`);
	return entry;
}

const probe: ResendProbe = {
	open: async id => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("bundled model missing");
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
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
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			agentId: id,
		});
		const entry: Local = { session, refused: Promise.withResolvers<IrcSessionDelivery>() };
		// The deliveries main routes here go through the session's own method: watch its refusals.
		const deliver = session.deliverIrcMessage.bind(session);
		session.deliverIrcMessage = async msg => {
			const delivery = await deliver(msg);
			// Each refusal, plain or with the reason the session gives ({ refused }): the row reads which it was.
			if (delivery !== "injected" && delivery !== "woken") entry.refused.resolve(delivery);
			return delivery;
		};
		sessions.set(id, entry);
		const registry = AgentRegistry.global();
		registry.register({ id, displayName: id, kind: "sub", session, sessionFile: null, status: "idle" });
		registry.syncSessionStatus(id, session);
	},
	refused: id => local(id).refused.promise,
	holdNew: async id => {
		const entry = local(id);
		const manager = entry.session.sessionManager;
		const flush = manager.flush.bind(manager);
		const reached = Promise.withResolvers<void>();
		const go = Promise.withResolvers<void>();
		let armed = true;
		manager.flush = async () => {
			if (armed) {
				armed = false;
				reached.resolve();
				await go.promise;
			}
			return flush();
		};
		entry.held = { go, newing: entry.session.newSession() };
		await reached.promise;
	},
	releaseNew: async id => {
		const held = local(id).held;
		if (!held) throw new Error(`no held /new of ${id}`);
		held.go.resolve();
		return held.newing;
	},
	report: (from, to, body, conversation) =>
		sendUnconfirmedOwnerReport(from, to, body, conversation ? { conversation } : {}),
	prompt: async (id, text) => {
		const { session } = local(id);
		await session.prompt(text);
		await session.waitForIdle();
	},
	moveBefore: async (id, text) => {
		const { session } = local(id);
		const entry = session.getUserMessagesForBranching().find(message => message.text === text);
		if (!entry) throw new Error(`no prompt "${text}" in ${id}`);
		return (await session.navigateTree(entry.entryId, { origin: "outside" })).cancelled;
	},
	reportBodies: async (id, marker) => {
		const { session } = local(id);
		await session.waitForIdle();
		const bodies: string[] = [];
		for (const message of session.agent.state.messages) {
			if (message.role !== "custom" || !message.details || typeof message.details !== "object") continue;
			const body = Reflect.get(message.details, "message");
			if (Reflect.get(message.details, "wakeRelay") !== true || typeof body !== "string") continue;
			if (body.includes(marker)) bodies.push(body);
		}
		return bodies;
	},
	seen: async (id, marker, mark) => {
		const { session } = local(id);
		await session.waitForIdle();
		const seen = { marked: 0, unmarked: 0 };
		for (const message of session.agent.state.messages) {
			if (!JSON.stringify(message).includes(marker)) continue;
			const details =
				message.role === "custom" && message.details && typeof message.details === "object"
					? message.details
					: undefined;
			const body = details ? Reflect.get(details, "message") : undefined;
			if (typeof body === "string" && Reflect.get(details!, "wakeRelay") === true && body.includes(mark)) {
				seen.marked++;
			} else {
				seen.unmarked++;
			}
		}
		return seen;
	},
	disposeLocal: async id => {
		const entry = local(id);
		entry.held?.go.resolve();
		await entry.held?.newing.catch(() => false);
		await entry.session.dispose();
	},
	conversationOf: async id => conversationOf(AgentRegistry.global().get(id)?.session),
	localConversation: async id => conversationOf(local(id).session),
};

function isProbeGlobals(value: unknown): value is ResendProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "resend-probe",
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
				// A sync call to main after the row ended fails within this bound instead of the default 120 s.
				syncTimeoutMs: 10_000,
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
