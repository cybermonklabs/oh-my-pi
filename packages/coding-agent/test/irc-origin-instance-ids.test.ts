/**
 * IRC delivery by session instance: a send records the sender's and the recipient's session-instance ids where
 * it starts, and only the endpoint that still has the recipient's id admits the body. These tests drive real
 * `AgentSession`s through the queued send, the bus, the lifecycle, the wait tool and the wake-turn relay, and
 * swap, renew, park, kill or replace the recipient between the send's start and its admission.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, TOOL_INTERRUPT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { buildJobResult } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AsyncJobManager, DELIVERY_REFUSED } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { sendCleanseFollowUp } from "@oh-my-pi/pi-coding-agent/cleanse/agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { enqueueSend, resolvedRecipient } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	kCapturedInstance,
	MAIN_AGENT_ID,
	refInstanceId,
} from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { AgentSession, SessionTransitionReentryError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { IrcSessionDelivery } from "@oh-my-pi/pi-coding-agent/session/session-instance";
import * as sessionStorage from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { RemoteAgentLifecycle, RemoteIrcBus } from "@oh-my-pi/pi-coding-agent/thread/services/agents-remote";
import type { ThreadService } from "@oh-my-pi/pi-coding-agent/thread/services";
import { agentsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import { asyncJobsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs";
import { identityThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/identity";
import { SESSION_STATE_READERS } from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { SubagentWorker } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { AgentsProbe, AgentsProbeGlobals } from "./fixtures/agents-bridge-worker";
import { inspectedResult } from "./helpers/job-result";
import { createSessionDefaults } from "./helpers/session-defaults";

type IrcWakeObserver = (records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

const REFUSED = "no longer the agent session";

let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let registry: AgentRegistryApi;
const sessions: AgentSession[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(async () => {
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
});

afterAll(() => {
	authStorage.close();
});

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registry = AgentRegistry.global();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const session of sessions.splice(0)) await session.dispose();
	IrcBus.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/**
 * A real session (mock model) for agent `id`; `instanceId` stands for a revive's carried-over id. Fileless
 * unless given a `sessionManager`. The model answers "Done", after any scripted `responses`. `parentAgentId` is
 * the agent that spawned it.
 */
function realSession(
	id: string,
	instanceId?: string,
	sessionManager = SessionManager.inMemory(),
	asyncJobManager?: AsyncJobManager,
	responses?: MockResponse[],
	parentAgentId?: string,
): AgentSession {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }), ...(responses ? { responses } : {}) });
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry,
		...(asyncJobManager ? { asyncJobManager } : {}),
		agentId: id,
		...(instanceId !== undefined ? { instanceId } : {}),
		...(parentAgentId !== undefined ? { parentAgentId } : {}),
	});
	sessions.push(session);
	return session;
}

/** Bodies of the IRC messages `session` admits from now on, into `into`. */
function admitted(session: AgentSession, into: string[] = []): string[] {
	cleanups.push(
		session.subscribe(event => {
			if (event.type !== "irc_message") return;
			const body = (event.message.details as { message?: unknown } | undefined)?.message;
			if (typeof body === "string") into.push(body);
		}),
	);
	return into;
}

function register(id: string, session: AgentSession | null, extra: Record<string, unknown> = {}) {
	return registry.register({ id, displayName: id, kind: "sub", session, status: "idle", ...extra });
}

/**
 * A job manager for `sender`'s writes, the notices it pushes to `sender`, and a gate every message job waits
 * at before its body runs (the window between a send's start and its delivery).
 */
function queue(sender: string) {
	const manager = new AsyncJobManager({ maxRunningJobs: 8 });
	cleanups.push(() => manager.dispose());
	const notices: string[] = [];
	// As a session's own sink does (`AgentSession` registers it with its instance), the sink names the conversation
	// it delivers into: the one registered under the sender's name.
	manager.registerDeliverySink(
		sender,
		(_jobId, text) => {
			notices.push(text);
		},
		{ instanceId: () => refInstanceId(registry.get(sender)) },
	);
	const gate = Promise.withResolvers<void>();
	const registerJob = manager.register.bind(manager);
	vi.spyOn(manager, "register").mockImplementation((type, label, run, options) =>
		registerJob(
			type,
			label,
			type === "message"
				? async context => {
						await gate.promise;
						return run(context);
					}
				: run,
			options,
		),
	);
	const settle = async () => {
		gate.resolve();
		await manager.waitForAll();
		await manager.drainDeliveries();
	};
	return { manager, notices, settle };
}

/**
 * A queued `agent://<to>` write from `sender`, whose own session is `self` (on transcript `sessionFile`), as
 * the `agent://` protocol makes it: one lookup of the name, kept as the address. Returns the job id.
 */
function write(
	sender: string,
	self: AgentSession,
	manager: AsyncJobManager,
	to: string,
	body: string,
	sessionFile: string | null = null,
) {
	const resolved = to === "all" ? null : (resolvedRecipient(registry.get(to)) ?? null);
	const result = enqueueSend(
		manager,
		{ registry, senderId: sender, senderInstanceId: self.instanceId, sessionFileHint: sessionFile },
		{ to, message: body, ...(to === "all" ? {} : { resolved }) },
	);
	const jobId = result.details?.jobId;
	if (!jobId) throw new Error(`The write to ${to} must queue a job`);
	return jobId;
}

/** The sender, registered as the main agent with a real session. */
function sender(id = "Planner"): AgentSession {
	const session = realSession(id);
	registry.register({ id, displayName: id, kind: "main", session, status: "idle" });
	return session;
}

/** Whether `promise` is still pending once already-queued work has run. */
async function stillPending(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	const mark = () => {
		settled = true;
	};
	void promise.then(mark, mark);
	const checked = Promise.withResolvers<void>();
	setImmediate(checked.resolve);
	await checked.promise;
	return !settled;
}

/** The wake-turn relays sent through the bus from now on, with their receipts. */
function relayReceipts(): Array<{ message: IrcSend; receipt: IrcDeliveryReceipt }> {
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	const relays: Array<{ message: IrcSend; receipt: IrcDeliveryReceipt }> = [];
	vi.spyOn(bus, "send").mockImplementation(async (message, signal, onKept) => {
		const receipt = await send(message, signal, onKept);
		if (message.wakeRelay) relays.push({ message, receipt });
		return receipt;
	});
	return relays;
}

const wakeAgent = { name: "task", description: "test", systemPrompt: "test", source: "bundled" as const };

/**
 * An idle subagent wired like a real one: deliveries go through the real IrcBridge, a wake runs the executor's
 * wake-turn monitor, and every turn ends with the stop text "the answer" once `hold` settles. With `deferWake`,
 * a delivered wake waits for {@link wakeDeferred}.
 */
function idleSubagent(
	id: string,
	opts: {
		parentId?: string;
		jobManager?: AsyncJobManager;
		hold?: Promise<void>;
		deferWake?: boolean;
		instanceId?: string;
	} = {},
) {
	let observer: IrcWakeObserver | undefined;
	const turns: Promise<void>[] = [];
	const relays: Promise<void>[] = [];
	const deferred: AgentMessage[][] = [];
	const wake = (records: AgentMessage[]): void => {
		const finish = observer?.(records);
		turns.push((opts.hold ?? Promise.resolve()).then(() => finish?.()));
	};
	const bridge = new IrcBridge({
		isDisposed: () => false,
		isStreaming: () => false,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: (records: AgentMessage[]) => (opts.deferWake ? deferred.push(records) : wake(records)),
	} as unknown as IrcBridgeHost);
	const session = {
		...createSessionDefaults(),
		instanceId: opts.instanceId ?? `idle-${id}`,
		// The session-object key a send of its runs carries (`IrcSend.run.sessionKey`), which the relay reads by.
		instanceKey: `key-${id}`,
		subscribe: () => () => {},
		setIrcWakeTurnObserver: (next: IrcWakeObserver | undefined) => {
			observer = next;
		},
		trackIrcReply: (pending: Promise<void>) => {
			relays.push(pending);
		},
		getLastAssistantMessage: () => ({
			role: "assistant",
			content: [{ type: "text", text: "the answer" }],
			stopReason: "stop",
		}),
		parentIrcSteerInstance: () => undefined,
		deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg),
		asyncJobManager: opts.jobManager,
	} as unknown as AgentSession;
	registry.register({ id, displayName: "task", kind: "sub", status: "idle", session, parentId: opts.parentId });
	attachIrcWakeTurnMonitor(session, { id, agent: wakeAgent, storeMaskCwd: "/tmp" });
	return {
		instanceKey: `key-${id}`,
		wake,
		wakeDeferred: () => {
			for (const records of deferred.splice(0)) wake(records);
		},
		settled: async () => {
			await Promise.all(turns);
			await Promise.all(relays);
			await opts.jobManager?.waitForAll();
			await opts.jobManager?.drainDeliveries({ timeoutMs: 1000 });
		},
	};
}

/** An IRC message to `Worker` addressed to session instance `toInstance`. */
function messageTo(body: string, toInstance: string): IrcMessage {
	return { id: body, from: "Planner", to: "Worker", body, ts: 1, toInstance };
}

describe("a write reaches only the session instance it was addressed to", () => {
	it.each([
		["another tree's agent, both fileless", null, null, true],
		["another tree's agent on its own transcript", "/tmp/a/Worker.jsonl", "/tmp/b/Worker.jsonl", true],
		["a new agent on the same transcript", "/tmp/a/Worker.jsonl", "/tmp/a/Worker.jsonl", true],
		["nobody, both fileless (control)", null, null, false],
		["nobody, on a transcript (control)", "/tmp/a/Worker.jsonl", "/tmp/b/Worker.jsonl", false],
	] as const)("when %s takes the name before admission", async (_label, fileA, fileB, swap) => {
		// If this regresses, the queued write is delivered by name, so the agent holding the name when the job
		// runs gets the body: one of another tree that took it, or a new session on the same transcript.
		const planner = sender();
		const { manager, notices, settle } = queue("Planner");
		const a = realSession("Worker");
		const b = realSession("Worker");
		const toA = admitted(a);
		const toB = admitted(b);
		register("Worker", a, { sessionFile: fileA });
		const jobId = write("Planner", planner, manager, "Worker", "for A");
		if (swap) register("Worker", b, { sessionFile: fileB });
		await settle();
		expect({ toA, toB, status: manager.getJob(jobId)?.status }).toEqual(
			swap ? { toA: [], toB: [], status: "failed" } : { toA: ["for A"], toB: [], status: "completed" },
		);
		// The sender is told: the queue's failure notice names the refusal.
		if (swap) expect(notices.join("\n")).toContain(REFUSED);
		else expect(notices).toEqual([]);
	});

	it.each([false, true])(
		"revives only the parked record the write was addressed to (another tree's record takes the name: %p)",
		async swap => {
			// If this regresses, the lifecycle revives whichever parked record holds the name when the job runs,
			// and its agent gets the body.
			const planner = sender();
			const { manager, notices, settle } = queue("Planner");
			const lifecycle = AgentLifecycleManager.global();
			const revivals: string[] = [];
			const bodies: Record<"A" | "B", string[]> = { A: [], B: [] };
			const parkRecord = (label: "A" | "B", file: string) => {
				const ref = register("Worker", null, { sessionFile: file, status: "parked" });
				lifecycle.adopt(
					"Worker",
					{
						idleTtlMs: 0,
						revive: async expected => {
							revivals.push(label);
							const revived = realSession("Worker", expected.instanceId);
							admitted(revived, bodies[label]);
							return revived;
						},
					},
					ref,
				);
			};
			parkRecord("A", "/tmp/a/Worker.jsonl");
			const jobId = write("Planner", planner, manager, "Worker", "for A");
			if (swap) parkRecord("B", "/tmp/b/Worker.jsonl");
			await settle();
			expect({ revivals, bodies, status: manager.getJob(jobId)?.status }).toEqual(
				swap
					? { revivals: [], bodies: { A: [], B: [] }, status: "failed" }
					: { revivals: ["A"], bodies: { A: ["for A"], B: [] }, status: "completed" },
			);
			if (swap) expect(notices.join("\n")).toContain(REFUSED);
		},
	);

	it("delivers a write addressed before a park to the same instance revived, in order with a later write", async () => {
		// If this regresses, a park does not keep the parked conversation's id on the record (or a revive does not
		// carry it over), and a message addressed to the conversation that parked is refused after its revive.
		const planner = sender();
		const { manager, settle } = queue("Planner");
		const lifecycle = AgentLifecycleManager.global();
		const a = realSession("Worker");
		const ref = register("Worker", a);
		let revived: AgentSession | undefined;
		const bodies: string[] = [];
		lifecycle.adopt(
			"Worker",
			{
				idleTtlMs: 0,
				revive: async expected => {
					revived = realSession("Worker", expected.instanceId);
					admitted(revived, bodies);
					return revived;
				},
			},
			ref,
		);
		// The conversation the writes address is the one after a `/new`, not the one the record was minted with.
		await a.newSession();
		const first = write("Planner", planner, manager, "Worker", "first");
		await lifecycle.park("Worker");
		expect(registry.get("Worker")).toMatchObject({ status: "parked", session: null, instanceId: a.instanceId });
		const second = write("Planner", planner, manager, "Worker", "second");
		await settle();
		expect({
			bodies,
			first: manager.getJob(first)?.status,
			second: manager.getJob(second)?.status,
			revived: revived?.instanceId,
		}).toEqual({ bodies: ["first", "second"], first: "completed", second: "completed", revived: a.instanceId });
	});

	it("refuses a write addressed before a kill, and revives the killed record for one sent after it", async () => {
		// If this regresses, a kill leaves the endpoint addressable: the write addressed to the live agent before
		// the kill revives the killed record and lands in it; or a reopen loses the record's id and refuses the
		// write that was addressed to the killed record.
		const planner = sender();
		const { manager, notices, settle } = queue("Planner");
		const lifecycle = AgentLifecycleManager.global();
		let revivals = 0;
		const bodies: string[] = [];
		lifecycle.setPersistedSubagentReviverFactory(
			async ref =>
				ref.sessionFile
					? async expected => {
							revivals++;
							const revived = realSession("Worker", expected.instanceId);
							admitted(revived, bodies);
							return revived;
						}
					: undefined,
			() => 0,
		);
		const a = realSession("Worker");
		const ref = register("Worker", a, { sessionFile: "/tmp/killed/Worker.jsonl" });
		const before = write("Planner", planner, manager, "Worker", "addressed before the kill");
		// The kill, as a release with a tombstone makes it: the session leaves, the record becomes the tombstone.
		expect(registry.detachSession("Worker", ref)).toBe(true);
		expect(registry.setStatus("Worker", "aborted", ref)).toBe(true);
		await settle();
		expect({ revivals, bodies, status: manager.getJob(before)?.status }).toEqual({
			revivals: 0,
			bodies: [],
			status: "failed",
		});
		expect(notices.join("\n")).toContain(REFUSED);
	});
});

describe("a mailbox and a wait hand a message only to the instance it was addressed to", () => {
	it("keeps a failed hand-off's message for its instance when a newer session holds the name", async () => {
		// If this regresses, the newer holder's wait drains the mailbox by name and its session receives a
		// message addressed to the session it replaced.
		const a = realSession("Worker");
		register("Worker", a);
		await a.dispose();
		const bus = IrcBus.global();
		const failed = await bus.send({ from: "Planner", to: "Worker", body: "for A" });
		expect(failed.outcome).toBe("failed");
		const b = realSession("Worker");
		const toB = admitted(b);
		register("Worker", b);
		const drain = new WaitTool({
			cwd: process.cwd(),
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: registry,
			asyncJobManager: new AsyncJobManager({}),
			getAgentId: () => "Worker",
			getAgentSession: () => b,
		} as unknown as ToolSession);
		await drain.execute("drain", {});
		expect(toB).toEqual([]);
		expect(bus.take("Worker", undefined, b.instanceId)).toBeUndefined();
		expect(bus.take("Worker", undefined, a.instanceId)?.body).toBe("for A");
	});

	it("leaves an older session's wait alone and gives the message to the session that holds the name", async () => {
		// If this regresses, a wait the replaced session left registered under the name consumes a message
		// addressed to its successor.
		const a = realSession("Worker");
		register("Worker", a);
		const abort = new AbortController();
		const waiting = IrcBus.global().wait("Worker", { instanceId: a.instanceId }, 0, abort.signal);
		cleanups.push(async () => {
			abort.abort();
			await waiting.catch(() => {});
		});
		const b = realSession("Worker");
		const toB = admitted(b);
		register("Worker", b);
		const receipt = await IrcBus.global().send({ from: "Planner", to: "Worker", body: "for B" });
		expect(["injected", "woken"]).toContain(receipt.outcome);
		expect(toB).toEqual(["for B"]);
		expect(await stillPending(waiting)).toBe(true);
	});

	/** A live parent that keeps its child's jobless wait blocking. */
	function liveParent() {
		const parent = {
			isStreaming: true,
			hasPendingWake: true,
			runStartedAt: 0,
			deliverIrcMessage: async () => "injected" as const,
			hasIrcInterrupts: () => false,
			waitForIrcReplies: async () => {},
			hasQueuedIrcFrom: () => false,
			subscribeRunState: () => () => {},
		};
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: parent as unknown as AgentSession,
			status: "running",
		});
	}

	it.each([false, true])(
		"reports a waited message delivered only while the waiting session still runs that conversation (/new in between: %p)",
		async renew => {
			// If this regresses, the bus reports a message delivered the moment a wait takes it, and a waiting
			// session that started a new conversation before taking it is told the message arrived when it never did.
			liveParent();
			const reader = realSession("Child");
			registry.register({
				id: "Child",
				displayName: "Child",
				kind: "sub",
				parentId: "Main",
				session: reader,
				status: "running",
			});
			// The wait blocks on an answer the child is owed, which is what the send below is.
			await IrcBus.global().send({
				from: "Child",
				to: "Main",
				body: "question",
				fromInstance: reader.instanceId,
			});
			const abort = new AbortController();
			const waiting = new WaitTool({
				cwd: process.cwd(),
				settings: Settings.isolated({ "launch.enabled": false }),
				agentRegistry: registry,
				asyncJobManager: new AsyncJobManager({}),
				getAgentId: () => "Child",
				getAgentSession: () => reader,
			} as unknown as ToolSession).execute("wait", {}, abort.signal);
			cleanups.push(async () => {
				abort.abort(TOOL_INTERRUPT_ABORT_REASON);
				await waiting.catch(() => {});
			});
			expect(await stillPending(waiting)).toBe(true);
			// The reader starts a new conversation between the send being addressed and the wait taking it.
			const addressedTo = reader.instanceId;
			if (renew) await reader.newSession();
			const receipt = await IrcBus.global().send({
				from: "Planner",
				to: "Child",
				body: "answer",
				toInstance: addressedTo,
			});
			if (renew) {
				expect(receipt.outcome).toBe("failed");
				expect(receipt.error).toContain(REFUSED);
				expect(await stillPending(waiting)).toBe(true);
			} else {
				expect(["injected", "woken"]).toContain(receipt.outcome);
				expect((await waiting).details).toMatchObject({ op: "wait" });
			}
		},
	);
});

describe("a session that starts another conversation", () => {
	it.each([false, true])(
		"admits no message while /new can still commit or roll back (rolled back: %p)",
		async rollBack => {
			// If this regresses, a message that reaches the session while `/new` runs is queued into the conversation
			// being dropped, or under an id the session then gives up.
			const session = realSession("Worker");
			const bodies = admitted(session);
			register("Worker", session);
			const original = session.instanceId;
			const during: Array<Promise<IrcSessionDelivery>> = [];
			// The session announces the id the transition starts as soon as it takes it.
			let fired = false;
			cleanups.push(
				session.subscribeIrcWakeHolds(() => {
					// Once: a delivery the session admitted notifies these listeners again.
					if (fired || session.instanceId === original) return;
					fired = true;
					during.push(session.deliverIrcMessage(messageTo("to the new id", session.instanceId)));
					during.push(session.deliverIrcMessage(messageTo("to the old id", original)));
				}),
			);
			// realSession made the manager here and does not return it. The cast reaches its writers.
			if (rollBack)
				vi.spyOn(session.sessionManager as SessionManager, "newSession").mockRejectedValueOnce(
					new Error("disk full"),
				);
			await session.newSession().catch(() => undefined);
			expect(await Promise.all(during)).toEqual(["refused", "refused"]);
			expect(session.instanceId === original).toBe(rollBack);
			expect(["injected", "woken"]).toContain(
				await session.deliverIrcMessage(messageTo("after", session.instanceId)),
			);
			expect(bodies).toEqual(["after"]);
		},
	);
});

describe("each conversation a session starts is a new instance", () => {
	it.each(["/new", "a context reset", "a switch to another file"] as const)(
		"refuses a message addressed to the conversation the session left by %s",
		async transition => {
			// If this regresses, the conversation the session starts keeps the id of the one it left, and a message
			// addressed to that one lands in it.
			using tempDir = TempDir.createSync("@omp-instance-transition-");
			const session = realSession("Worker", undefined, SessionManager.create(tempDir.path(), tempDir.path()));
			try {
				const bodies = admitted(session);
				register("Worker", session);
				const before = session.instanceId;
				const otherFile = SessionManager.createEmptySessionFile(tempDir.path());
				if (transition === "/new") await session.newSession();
				else if (transition === "a context reset") await session.resetSessionContext();
				else expect(await session.switchSession(otherFile)).toBe(true);
				expect(session.instanceId).not.toBe(before);
				expect(await session.deliverIrcMessage(messageTo("for the old one", before))).toBe("refused");
				expect(["injected", "woken"]).toContain(
					await session.deliverIrcMessage(messageTo("for this one", session.instanceId)),
				);
				expect(bodies).toEqual(["for this one"]);
			} finally {
				// Before its directory goes.
				await session.dispose();
			}
		},
	);
});

describe("a transition admits no message from its start", () => {
	it.each(["/new", "a switch to another file"] as const)(
		"refuses messages that arrive while %s aborts the running turn",
		async transition => {
			// If this regresses, the session admits messages during the abort and flushes that come before the id
			// change, and they go into the conversation the transition then drops.
			const tmp = TempDir.createSync("@omp-instance-abort-");
			const session = realSession("Worker", undefined, SessionManager.create(tmp.path(), tmp.path()));
			try {
				register("Worker", session);
				const original = session.instanceId;
				const during: Array<Promise<IrcSessionDelivery>> = [];
				const abort = session.abort.bind(session);
				vi.spyOn(session, "abort").mockImplementationOnce(async (...args) => {
					during.push(session.deliverIrcMessage(messageTo("to the old id", original)));
					during.push(session.deliverIrcMessage(messageTo("to the current id", session.instanceId)));
					return abort(...args);
				});
				if (transition === "/new") await session.newSession();
				else expect(await session.switchSession(SessionManager.createEmptySessionFile(tmp.path()))).toBe(true);
				expect(await Promise.all(during)).toEqual(["refused", "refused"]);
			} finally {
				await session.dispose();
				tmp.removeSync();
			}
		},
	);

	it("puts the old id back when a switch to another file rolls back", async () => {
		// If this regresses, a switch that fails keeps the id of the conversation it never reached, and the session
		// refuses messages addressed to the conversation it still runs.
		const tmp = TempDir.createSync("@omp-instance-switch-back-");
		const sessionManager = SessionManager.create(tmp.path(), tmp.path());
		const session = realSession("Worker", undefined, sessionManager);
		try {
			register("Worker", session);
			const original = session.instanceId;
			vi.spyOn(sessionManager, "setSessionFile").mockRejectedValueOnce(new Error("disk full"));
			await session.switchSession(SessionManager.createEmptySessionFile(tmp.path())).catch(() => undefined);
			expect(session.instanceId).toBe(original);
			expect(["injected", "woken"]).toContain(await session.deliverIrcMessage(messageTo("still here", original)));
		} finally {
			await session.dispose();
			tmp.removeSync();
		}
	});
});

describe("conversation identity when a switch's hook asks for a /new and the switch rolls back", () => {
	it.each([false, true])(
		"refuses mail addressed to the conversation before the new one (overlap: %p)",
		async overlap => {
			// If this regresses, the outer switch's rollback puts the original id back while a nested /new is still
			// open, the nested commit keeps whatever id is current, and the new conversation gets the original id: mail
			// addressed to the original conversation lands in the new one. (Reviewer probe shape.) One session
			// transition owns its session until it settles, so the /new the switch's hook asks for is refused at once
			// (SessionTransitionReentryError): no instance change of it is ever open beside the switch's, the switch
			// rolls back alone to the original id, and the /new that runs after it gets an id of its own.
			using home = TempDir.createSync("@omp-overlap-home-");
			using targetDir = TempDir.createSync("@omp-overlap-target-");
			const session = realSession("Worker", undefined, SessionManager.create(home.path(), home.path()));
			const target = SessionManager.createEmptySessionFile(targetDir.path());
			register("Worker", session);
			const original = session.instanceId;
			const originalSessionId = session.sessionManager.getSessionId();
			const bodies = admitted(session);
			let nested: unknown;
			try {
				const outer = await session.switchSession(target, {
					onCwdChange: async () => {
						if (overlap) nested = await session.newSession().then(String, (error: unknown) => error);
						return false;
					},
				});
				expect(outer).toBe(false);
				if (overlap) expect(nested).toBeInstanceOf(SessionTransitionReentryError);
				// The switch rolled back to the conversation it started from, under that conversation's id.
				expect(session.instanceId).toBe(original);
				expect(await session.newSession()).toBe(true);
				await session.waitForSessionTransition();
				expect(session.sessionManager.getSessionId()).not.toBe(originalSessionId);
				const receipt = await IrcBus.global().send({
					from: "Planner",
					to: "Worker",
					body: "for the original conversation",
					toInstance: original,
				});
				expect({ reused: session.instanceId === original, outcome: receipt.outcome, bodies }).toEqual({
					reused: false,
					outcome: "failed",
					bodies: [],
				});
				// The conversation that survived receives what is addressed to it.
				const current = await IrcBus.global().send({
					from: "Planner",
					to: "Worker",
					body: "for the new conversation",
					toInstance: session.instanceId,
				});
				expect(["injected", "woken"]).toContain(current.outcome);
				expect(bodies).toEqual(["for the new conversation"]);
			} finally {
				await session.dispose();
			}
		},
		30_000,
	);
});

describe("a wake-turn relay answers only the session instance whose message woke the turn", () => {
	it.each([false, true])("after the waker's /new (renewed: %p)", async renew => {
		// If this regresses, the relay goes to whatever conversation the waker's session runs when the woken
		// turn ends, and the answer to the old conversation lands in the new one.
		const hold = Promise.withResolvers<void>();
		const planner = realSession("Planner");
		const toPlanner = admitted(planner);
		register("Planner", planner);
		const peer = idleSubagent("Peer", { hold: hold.promise });
		const relays = relayReceipts();
		expect(
			(
				await IrcBus.global().send({
					from: "Planner",
					to: "Peer",
					body: "status?",
					fromInstance: planner.instanceId,
				})
			).outcome,
		).toBe("woken");
		if (renew) await planner.newSession();
		hold.resolve();
		await peer.settled();
		expect({ toPlanner, outcomes: relays.map(relay => relay.receipt.outcome) }).toEqual(
			renew ? { toPlanner: [], outcomes: ["failed"] } : { toPlanner: ["the answer"], outcomes: ["woken"] },
		);
	});

	const turnSends: Array<[string, Array<"asking" | "renewed">]> = [
		["the asking conversation", ["asking"]],
		["only the conversation the waker started by /new", ["renewed"]],
		["the asking conversation, then the one the waker started by /new", ["asking", "renewed"]],
	];
	it.each(turnSends)("is owed unless the turn messaged the asker (it messaged %s)", async (_label, sends) => {
		// If this regresses, the relay counts a message the turn sent to the waker's NAME as the answer: a message
		// to the conversation the waker started by /new hides that the asking one was never answered (the
		// instance term of `sentRunsSince`, or the relay passing no instance). Or the run's marks share one key per
		// name, so its later message to the new conversation overwrites the one that did answer the asking
		// conversation, and that one is answered twice. The turn messages the waker by name, as a write does: the
		// bus addresses each message to the conversation the name holds then.
		const hold = Promise.withResolvers<void>();
		const planner = realSession("Planner");
		const toPlanner = admitted(planner);
		register("Planner", planner);
		const asking = planner.instanceId;
		const peer = idleSubagent("Peer", { hold: hold.promise });
		const relays = relayReceipts();
		const bus = IrcBus.global();
		expect(
			(
				await bus.send({
					from: "Planner",
					to: "Peer",
					body: "status?",
					fromInstance: planner.instanceId,
				})
			).outcome,
		).toBe("woken");
		const run = { sessionKey: peer.instanceKey, run: 1 };
		for (const send of sends) {
			if (send === "renewed") await planner.newSession();
			const receipt = await bus.send({ from: "Peer", to: "Planner", body: `to ${send}`, run });
			expect(receipt.outcome).not.toBe("failed");
		}
		hold.resolve();
		await peer.settled();
		const owed = !sends.includes("asking");
		expect({
			toPlanner,
			relays: relays.map(({ message, receipt }) => [message.toInstance, receipt.outcome]),
		}).toEqual({
			toPlanner: sends.map(send => `to ${send}`),
			// Owed to the asking conversation, which the waker has left: it refuses the relay.
			relays: owed ? [[asking, "failed"]] : [],
		});
	});

	it("sends no answer for a waking record that names no sender instance, and answers one that does", async () => {
		// If this regresses, a record without the sender's instance is answered by name, which can reach any later
		// holder of that name.
		const asker = realSession("Asker");
		register("Asker", asker);
		const peer = idleSubagent("Peer");
		const relays = relayReceipts();
		const record = (id: string, extra: Record<string, unknown>): CustomMessage => ({
			role: "custom",
			customType: "irc:incoming",
			content: "status?",
			display: true,
			details: { id, from: "Asker", message: "status?", ...extra },
			attribution: "agent",
			timestamp: Date.now(),
		});
		peer.wake([record("unbound", {})]);
		await peer.settled();
		expect(relays).toEqual([]);
		peer.wake([record("bound", { fromInstance: asker.instanceId })]);
		await peer.settled();
		expect(relays.map(({ message }) => [message.to, message.replyTo, message.toInstance])).toEqual([
			["Asker", "bound", asker.instanceId],
		]);
	});

	it.each([false, true])(
		"gives the owner's wake job only to the conversation whose message woke the turn (/new first: %p)",
		async renew => {
			// If this regresses, the owner's job is registered by its name and delivers the answer into the
			// conversation the owner started after its message woke the child.
			const main = realSession("Main");
			registry.register({ id: "Main", displayName: "Main", kind: "main", session: main, status: "idle" });
			const jobManager = new AsyncJobManager({});
			cleanups.push(() => jobManager.dispose());
			const delivered: string[] = [];
			jobManager.registerDeliverySink(
				"Main",
				(_jobId, text) => {
					delivered.push(text);
				},
				{ instanceId: () => main.instanceId },
			);
			const child = idleSubagent("Child", { parentId: "Main", jobManager, deferWake: true });
			// A real send stamps the conversation it came from; a send with no stamp has an unknown asker.
			const sent = await IrcBus.global().send({
				from: "Main",
				to: "Child",
				body: "work",
				fromInstance: main.instanceId,
			});
			expect(sent.outcome).toBe("woken");
			if (renew) await main.newSession();
			child.wakeDeferred();
			await child.settled();
			const jobs = jobManager.getAllJobs({ ownerId: "Main" }).filter(job => job.type === "task");
			expect({ jobs: jobs.length, delivered: delivered.length }).toEqual(
				renew ? { jobs: 0, delivered: 0 } : { jobs: 1, delivered: 1 },
			);
		},
	);

	it("gives the wake job to the parent's current conversation when a batch also holds an older one's message", async () => {
		// If this regresses, the first parent record in the batch decides: the older conversation's, so no job is
		// registered and the answer goes as a relay the older conversation refuses.
		const jobManager = new AsyncJobManager({});
		cleanups.push(() => jobManager.dispose());
		const delivered: string[] = [];
		const main = realSession("Main");
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: main, status: "idle" });
		jobManager.registerDeliverySink(
			"Main",
			(_jobId, text) => {
				delivered.push(text);
			},
			{ instanceId: () => main.instanceId },
		);
		const child = idleSubagent("Child", { parentId: "Main", jobManager });
		const record = (id: string, fromInstance: string): CustomMessage => ({
			role: "custom",
			customType: "irc:incoming",
			content: "work",
			display: true,
			details: { id, from: "Main", message: "work", fromInstance },
			attribution: "agent",
			timestamp: Date.now(),
		});
		child.wake([record("older", "a-conversation-main-left"), record("current", main.instanceId)]);
		await child.settled();
		const jobs = jobManager.getAllJobs({ ownerId: "Main" }).filter(job => job.type === "task");
		expect({ jobs: jobs.length, bound: jobs[0]?.ownerInstanceId, delivered: delivered.length }).toEqual({
			jobs: 1,
			bound: main.instanceId,
			delivered: 1,
		});
	});
});

describe("a killed record of another session tree", () => {
	it.each([false, true])(
		"is no address for a write: nothing is reopened or delivered (own tree: %p)",
		async ownTree => {
			// If this regresses, a killed (tombstoned) record whose transcript lies outside the sender's tree is
			// addressed like a live holder, and the write reopens and revives that other tree's agent.
			const tmp = TempDir.createSync("@omp-killed-foreign-");
			cleanups.push(() => tmp.removeSync());
			const rootFile = path.join(tmp.path(), "A.jsonl");
			const file = path.join(tmp.path(), ownTree ? "A" : "B", "Worker.jsonl");
			const planner = sender();
			const { manager, settle } = queue("Planner");
			const lifecycle = AgentLifecycleManager.global();
			const bodies: string[] = [];
			let revivals = 0;
			lifecycle.setPersistedSubagentReviverFactory(
				async () => async expected => {
					revivals++;
					const revived = realSession("Worker", expected.instanceId);
					admitted(revived, bodies);
					return revived;
				},
				() => 0,
			);
			register("Worker", null, { sessionFile: file, status: "aborted" });
			vi.spyOn(persistedAgents, "ensurePersistedRoster").mockResolvedValue(rootFile);
			vi.spyOn(persistedAgents, "resolveRosterRoot").mockResolvedValue(rootFile);
			const jobId = write("Planner", planner, manager, "Worker", "for a killed agent", rootFile);
			await settle();
			expect({ revivals, bodies, status: manager.getJob(jobId)?.status }).toEqual(
				ownTree
					? { revivals: 1, bodies: ["for a killed agent"], status: "completed" }
					: { revivals: 0, bodies: [], status: "failed" },
			);
		},
	);
});

describe("the address a send takes at its one lookup", () => {
	it("is the instance a cross-thread copy of the record carried, never its session handle read later", () => {
		// If this regresses, the instance of a worker's copy of a record is read from its session handle, which on a
		// worker is another call to the session's thread, after the lookup that returned the copy.
		const copy = {
			id: "Worker",
			status: "idle",
			session: { instanceId: "read-later" },
			instanceId: "kept",
		} as unknown as AgentRef;
		Object.defineProperty(copy, kCapturedInstance, { value: "captured-with-the-lookup" });
		expect(refInstanceId(copy)).toBe("captured-with-the-lookup");
	});

	it("does not follow the record object once the lookup returned it", async () => {
		// If this regresses, the address is read from the record object when the send is addressed, and a later
		// refresh of that object (a worker's copy is refreshed in place by any later lookup) picks the newer holder.
		const planner = sender();
		const { manager, settle } = queue("Planner");
		const a = realSession("Worker");
		const b = realSession("Worker");
		const toA = admitted(a);
		const toB = admitted(b);
		const ref = register("Worker", a);
		const resolved = resolvedRecipient(ref);
		// The same object now describes the newer holder, as a refreshed copy would.
		ref.session = b;
		const result = enqueueSend(
			manager,
			{ registry, senderId: "Planner", senderInstanceId: planner.instanceId },
			{ to: "Worker", message: "for A", resolved: resolved ?? null },
		);
		const jobId = result.details?.jobId;
		if (!jobId) throw new Error("The send must queue a job");
		await settle();
		expect({ toA, toB, status: manager.getJob(jobId)?.status }).toEqual({ toA: [], toB: [], status: "failed" });
	});

	it("refuses a write whose name had no holder when sent once an agent takes it meanwhile", async () => {
		// If this regresses, the message job looks the name up again and delivers to whoever registered it after
		// the send, though no discovery of the sender's own tree found it.
		const planner = sender();
		const { manager, notices, settle } = queue("Planner");
		const b = realSession("Worker");
		const toB = admitted(b);
		const jobId = write("Planner", planner, manager, "Worker", "for nobody yet");
		register("Worker", b);
		await settle();
		expect({ toB, status: manager.getJob(jobId)?.status }).toEqual({ toB: [], status: "failed" });
		expect(notices.join("\n")).toContain("is not running");
	});
});

describe("answer bookkeeping counts an answer only toward the instance that asked", () => {
	it.each([false, true])(
		"a job result for another conversation of the asker leaves the ask owed (same: %p)",
		async same => {
			// If this regresses, a job result bound to one conversation of a name marks the question another conversation
			// of that name asked as answered, and its reply wait stops waiting for the answer it is owed.
			const bus = IrcBus.global();
			const scout = realSession("Scout");
			registry.register({ id: "Scout", displayName: "Scout", kind: "sub", session: scout, status: "running" });
			await bus.send({ from: "Planner", to: "Scout", body: "which file?", fromInstance: "planner-B" });
			const manager = new AsyncJobManager({});
			cleanups.push(() => manager.dispose());
			manager.publishCompleted(
				"task",
				"Scout",
				{ text: "src/a.ts" },
				{ agentId: "Scout", ownerId: "Planner", ownerInstanceId: same ? "planner-B" : "planner-A" },
			);
			expect(bus.unansweredSends("Planner", 0).map(row => row.to)).toEqual(same ? [] : ["Scout"]);
		},
	);

	it("keeps a run's send to each recipient instance, so a later one does not hide the earlier", async () => {
		// If this regresses, the retained marks of a sending run are keyed by the recipient's NAME, so one run's
		// send to a replacement overwrites its send to the instance before it: the wake relay then reads "nothing
		// was sent" for the conversation it did answer, and answers it twice.
		const bus = IrcBus.global();
		const run = { sessionKey: "peer-session", run: 1 };
		register("Peer", realSession("Peer"));
		cleanups.push(bus.holdSentMarks("Peer"));
		const send = (body: string, toInstance: string) =>
			bus.send({ from: "Peer", to: "Worker", body, run, toInstance });
		const first = realSession("Worker");
		register("Worker", first);
		const toFirst = await send("for the first", first.instanceId);
		// The name moves to another conversation, and the same run sends again.
		const second = realSession("Worker");
		register("Worker", second);
		const toSecond = await send("for the second", second.instanceId);
		expect([toFirst.outcome, toSecond.outcome].filter(outcome => outcome === "failed")).toEqual([]);
		expect({
			first: bus.sentRunsSince("Peer", "Worker", 0, run.sessionKey, first.instanceId),
			second: bus.sentRunsSince("Peer", "Worker", 0, run.sessionKey, second.instanceId),
			// By name the run counts once.
			byName: bus.sentRunsSince("Peer", "Worker", 0, run.sessionKey),
		}).toEqual({ first: [run.run], second: [run.run], byName: [run.run] });
	});

	it("keeps an answer to the asking conversation after the name's next holder is messaged", async () => {
		// If this regresses, the answer tables keep one latest mark per recipient NAME: a message the answerer then
		// sends the conversation that took the asker's name overwrites its answer to the one that asked. That one's
		// reply wait reads its question as unanswered, and `sentSince` for its instance reads false.
		const bus = IrcBus.global();
		register("Scout", realSession("Scout"));
		const asking = realSession("Planner");
		register("Planner", asking);
		const sent = [
			await bus.send({ from: "Planner", to: "Scout", body: "which file?" }),
			await bus.send({ from: "Scout", to: "Planner", body: "src/a.ts" }),
		];
		expect(bus.unansweredSends("Planner", 0)).toEqual([]);
		// Another conversation takes the name, and the answerer messages it.
		const next = realSession("Planner");
		register("Planner", next);
		sent.push(await bus.send({ from: "Scout", to: "Planner", body: "and you?" }));
		expect(sent.map(receipt => receipt.outcome).filter(outcome => outcome === "failed")).toEqual([]);
		expect({
			unanswered: bus.unansweredSends("Planner", 0).map(row => row.to),
			toAsking: bus.sentSince("Scout", "Planner", 0, asking.instanceId),
			toNext: bus.sentSince("Scout", "Planner", 0, next.instanceId),
			// The call an older worker makes, by name: the latest send, as before.
			byName: bus.sentSince("Scout", "Planner", 0),
		}).toEqual({ unanswered: [], toAsking: true, toNext: true, byName: true });
	});

	it("reads no send as no send at every cutoff, also for an instance that was sent nothing", async () => {
		// If this regresses, `sentSince` compares a missing mark as timestamp -1, so a cutoff at or below -1 reads a
		// send that never happened: with nothing sent at all, or for an instance when only another one was sent to.
		const bus = IrcBus.global();
		const cutoffs = [0, -1, Number.NEGATIVE_INFINITY];
		const nothingSent = cutoffs.map(ts => bus.sentSince("Scout", "Planner", ts));
		register("Scout", realSession("Scout"));
		const other = realSession("Planner");
		register("Planner", other);
		expect((await bus.send({ from: "Scout", to: "Planner", body: "for the other" })).outcome).not.toBe("failed");
		expect({
			nothingSent,
			notSentTo: cutoffs.map(ts => bus.sentSince("Scout", "Planner", ts, "planner-A")),
			sentTo: cutoffs.map(ts => bus.sentSince("Scout", "Planner", ts, other.instanceId)),
		}).toEqual({ nothingSent: [false, false, false], notSentTo: [false, false, false], sentTo: [true, true, true] });
	});

	it("owes the conversation that took the asker's name none of the replies promised to the one before", async () => {
		// If this regresses, a reply wait picks questions by the caller's name and its run's start only, so a
		// conversation that took the name, its run starting in the millisecond of the question the one before it
		// asked, waits for the reply Scout promised that one.
		const bus = IrcBus.global();
		register("Scout", realSession("Scout"));
		const asking = realSession("Planner");
		register("Planner", asking);
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const sent = [
			await bus.send({ from: "Planner", to: "Scout", body: "which file?", fromInstance: asking.instanceId }),
			await bus.send({ from: "Scout", to: "Planner", body: "on it", progress: true }),
		];
		manager.publishCompleted(
			"task",
			"Scout",
			{ text: "src/a.ts" },
			{ agentId: "Scout", ownerId: "Planner", ownerInstanceId: asking.instanceId },
		);
		const owedToAsking = bus.unansweredSends("Planner", 0, asking.instanceId);
		// Another conversation takes the name; its run starts when the question was sent, and Scout sends it progress.
		const next = {
			...createSessionDefaults(),
			instanceId: "planner-next",
			runStartedAt: owedToAsking[0]?.sentAt,
			isStreaming: false,
			hasQueuedIrcFrom: () => false,
			deliverIrcMessage: async () => "injected",
		} as unknown as AgentSession;
		register("Planner", next);
		sent.push(await bus.send({ from: "Scout", to: "Planner", body: "still on it", progress: true }));
		expect(sent.map(receipt => receipt.outcome).filter(outcome => outcome === "failed")).toEqual([]);
		const wait = new WaitTool({
			cwd: process.cwd(),
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: registry,
			asyncJobManager: manager,
			getAgentId: () => "Planner",
			getAgentSession: () => next,
		} as unknown as ToolSession);
		const abort = new AbortController();
		cleanups.push(() => abort.abort());
		const waiting = wait.execute("wait", {}, abort.signal);
		// Owed nothing, the wait answers at once; a wait for another conversation's reply blocks.
		const blocked = await stillPending(waiting);
		const text = blocked ? "" : (await waiting).content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect({
			owedToAsking: owedToAsking.map(({ to, promised }) => ({ to, promised })),
			owedToNext: bus.unansweredSends("Planner", 0, next.instanceId),
			blocked,
			text,
		}).toEqual({
			owedToAsking: [{ to: "Scout", promised: true }],
			owedToNext: [],
			blocked: false,
			text: expect.stringContaining("no agent you messaged this run owes a reply"),
		});
	});

	it("keeps a conversation's question when the one before it, still running, asks the same agent later", async () => {
		// If this regresses, the questions are kept one per name pair: the question the conversation before asks
		// later overwrites this one's, and this conversation's reply wait, which leaves the other's question out,
		// finds none and stops waiting for the answer Scout promised it.
		const bus = IrcBus.global();
		register("Scout", deliverySession("scout", []), { status: "running" });
		const a = plannerSession("planner-A");
		const b = plannerSession("planner-B");
		register("Planner", b, { kind: "main", status: "running" });
		const sent = [
			await bus.send({ from: "Planner", to: "Scout", body: "from B", fromInstance: b.instanceId }),
			// A held the name before B, still runs, and asks the same agent later.
			await bus.send({ from: "Planner", to: "Scout", body: "from A", fromInstance: a.instanceId }),
			// Scout promises the name's holder, B, an answer.
			await bus.send({ from: "Scout", to: "Planner", body: "soon for B", progress: true }),
		];
		expect(sent.map(receipt => receipt.outcome).filter(outcome => outcome === "failed")).toEqual([]);
		const abort = new AbortController();
		cleanups.push(() => abort.abort());
		const waiting = plannerWait(b).execute("wait", {}, abort.signal);
		expect({
			b: owedRows(b.instanceId),
			a: owedRows(a.instanceId),
			// An older worker's call, by name: the latest question of the pair.
			byName: owedRows(undefined),
			bWaits: await stillPending(waiting),
		}).toEqual({ b: [["Scout", true]], a: [["Scout", false]], byName: [["Scout", false]], bWaits: true });
	});

	it("fills a reserved send's asker from the one its reservation carries, never from the name's holder", async () => {
		// If this regresses, a reserved send that names no asker (an older worker's) takes it from whoever holds the
		// sender's name, at the reservation or as the send enters the bus: a conversation that took the name before
		// the reservation is recorded as asking, inherits the question, and the conversation that asked loses it.
		const bus = IrcBus.global();
		const toScout: IrcMessage[] = [];
		register("Scout", deliverySession("scout", toScout), { status: "running" });
		const a = plannerSession("planner-A");
		// Another conversation took the name before the reservation: the asker is the one the caller read.
		const b = plannerSession("planner-B");
		register("Planner", b, { kind: "main", status: "running" });
		const settled = Promise.withResolvers<void>();
		cleanups.push(() => settled.resolve());
		const sequence = bus.trackQueuedSend("Planner", ["Scout"], settled.promise, { fromInstance: a.instanceId });
		const receipt = await bus.send({ from: "Planner", to: "Scout", body: "from A", sequence });
		expect({
			outcome: receipt.outcome,
			asker: toScout.map(msg => msg.fromInstance),
			a: owedRows(a.instanceId),
			b: owedRows(b.instanceId),
		}).toEqual({ outcome: "injected", asker: [a.instanceId], a: [["Scout", false]], b: [] });
	});

	it("sends a reserved send whose reservation carries no asker as unknown, whoever holds the name", async () => {
		// If this regresses, a reservation that carries no asker (its caller could read none) takes the conversation
		// holding the sender's name, at the reservation or as the send enters the bus: that conversation is recorded
		// as asking, though nothing shows it asked, and the woken agent's automatic answer is delivered to it.
		const bus = IrcBus.global();
		const toScout: IrcMessage[] = [];
		register("Scout", deliverySession("scout", toScout), { status: "running" });
		const a = plannerSession("planner-A");
		register("Planner", a, { kind: "main", status: "running" });
		const settled = Promise.withResolvers<void>();
		cleanups.push(() => settled.resolve());
		const sequence = bus.trackQueuedSend("Planner", ["Scout"], settled.promise);
		const b = plannerSession("planner-B");
		register("Planner", b, { kind: "main", status: "running" });
		const receipt = await bus.send({ from: "Planner", to: "Scout", body: "from someone", sequence });
		expect({
			outcome: receipt.outcome,
			asker: toScout.map(msg => msg.fromInstance),
			// Unknown: the question counts for every conversation of the name.
			a: owedRows(a.instanceId),
			b: owedRows(b.instanceId),
		}).toEqual({ outcome: "injected", asker: [undefined], a: [["Scout", false]], b: [["Scout", false]] });
	});

	it("makes the conversation holding Main owe nothing for cleanse's follow-up, which is no conversation", async () => {
		// If this regresses, the cleanse runtime's follow-up to its worker reaches the bus as `Main` naming no asker,
		// and the bus fills the asker with the conversation that holds `Main`: that conversation is then owed the
		// worker's reply, and its `wait` waits for the answer to a question it never asked.
		const bus = IrcBus.global();
		const toWorker: IrcMessage[] = [];
		register("CleanseA1", deliverySession("cleanse-worker", toWorker), { status: "running" });
		const main = plannerSession("main-conversation");
		register(MAIN_AGENT_ID, main, { kind: "main", status: "running" });
		const receipt = await sendCleanseFollowUp("CleanseA1", [
			{ checker: "tsc", file: "src/a.ts", line: 3, severity: "error", message: "late diagnostic" },
		]);
		expect({
			outcome: receipt.outcome,
			asker: toWorker.map(msg => msg.fromInstance),
			owedToMain: bus.unansweredSends(MAIN_AGENT_ID, 0, main.instanceId),
			owedByName: bus.unansweredSends(MAIN_AGENT_ID, 0),
		}).toEqual({ outcome: "injected", asker: [undefined], owedToMain: [], owedByName: [] });
	});
});

describe("an asker is recorded only from evidence captured where the send starts", () => {
	it("sends an agent:// write without its session handle as an unknown sender, which nobody answers automatically", async () => {
		// If this regresses, a write whose tool session gives no session handle (the handle is optional) takes its
		// asker from whatever holds the sender's name: a conversation that took the name before that read is recorded
		// as asking, and the woken agent's automatic answer is delivered to that conversation. Unknown, the question
		// counts for every conversation of the name, and nobody gets an automatic answer.
		const bus = IrcBus.global();
		const planner = sender();
		const toPlanner = admitted(planner);
		const next = realSession("Planner");
		const toNext = admitted(next);
		const scout = idleSubagent("Scout");
		const relays = relayReceipts();
		const writing = InternalUrlRouter.instance().write("agent://Scout", "status?", { session: plannerTools() });
		// Another conversation takes the name before the write's continuation.
		register("Planner", next, { kind: "main" });
		expect((await writing)?.isError).not.toBe(true);
		await scout.settled();
		expect({
			toPlanner,
			toNext,
			relays: relays.length,
			owed: [planner, next].map(conversation =>
				bus.unansweredSends("Planner", 0, conversation.instanceId).map(row => row.to),
			),
		}).toEqual({ toPlanner: [], toNext: [], relays: 0, owed: [["Scout"], ["Scout"]] });
	});

	it("records no asker for an unstamped send that enters the bus unreserved, and relays it to nobody", async () => {
		// If this regresses, the bus stamps an unstamped, unreserved send (a carrier worker's inline send over RPC)
		// with whoever holds the sender's name when it enters the bus: a conversation that took the name after the
		// worker sent is recorded as asking, and the woken agent's automatic answer is delivered to it. Unknown, the
		// question counts for every caller by name.
		const bus = IrcBus.global();
		const planner = sender();
		const next = realSession("Planner");
		const toNext = admitted(next);
		const scout = idleSubagent("Scout");
		const relays = relayReceipts();
		// The worker sent while `planner` held the name; the send enters the bus after `next` took it.
		register("Planner", next, { kind: "main" });
		expect((await bus.send({ from: "Planner", to: "Scout", body: "status?" })).outcome).toBe("woken");
		await scout.settled();
		expect({
			toNext,
			relays: relays.length,
			owed: [planner, next].map(conversation =>
				bus.unansweredSends("Planner", 0, conversation.instanceId).map(row => row.to),
			),
		}).toEqual({ toNext: [], relays: 0, owed: [["Scout"], ["Scout"]] });
	});
});

/** A tool session of the main agent `Planner`: with `self`, it gives that session's handle (the handle is optional). */
function plannerTools(self?: AgentSession, asyncJobManager?: AsyncJobManager): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated({ "launch.enabled": false }),
		agentRegistry: registry,
		getAgentId: () => "Planner",
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		...(self ? { getAgentSession: () => self } : {}),
		...(asyncJobManager ? { asyncJobManager } : {}),
	} as unknown as ToolSession;
}

/**
 * From now on: the sends from `from` as they reach the bus (`onSend` runs then, before the bus takes each), the
 * first one's receipt, and every wake-turn relay with its receipt.
 */
function busTraffic(from: string, onSend?: () => void) {
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	const sent: IrcSend[] = [];
	const relays: Array<{ message: IrcSend; receipt: IrcDeliveryReceipt }> = [];
	const first = Promise.withResolvers<IrcDeliveryReceipt>();
	vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
		const own = message.from === from && !message.wakeRelay;
		if (own) {
			sent.push({ ...message });
			onSend?.();
		}
		const receipt = await send(message, signal);
		if (own) first.resolve(receipt);
		if (message.wakeRelay) relays.push({ message, receipt });
		return receipt;
	});
	return { sent, relays, delivered: first.promise };
}

/** A subagent worker running the agents-bridge fixture, terminated by the case's cleanups. */
async function startBridgeWorker(): Promise<AgentsProbe> {
	const probe = Promise.withResolvers<AgentsProbe>();
	const probeService: ThreadService = {
		name: "agents-probe",
		globals: (): AgentsProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("./fixtures/agents-bridge-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, asyncJobsThreadService, probeService],
		initTimeoutMs: 20_000,
	});
	cleanups.push(() => worker.terminate("test end"));
	await worker.ready;
	return await probe.promise;
}

describe("a message is from the conversation that made the call, read where the call starts", () => {
	for (const queued of [false, true]) {
		for (const handle of [true, false]) {
			it(`${queued ? "a queued" : "an inline"} write ${handle ? "with" : "without"} its session handle: the progress callback hands the name to another conversation`, async () => {
				// If this regresses, the sender is read after the `write` tool's progress callback (which runs before the
				// tool hands the message to `agent://`), from whatever holds the sender's name then: the conversation that
				// took the name in the callback is recorded as asking, and the woken agent's automatic answer is delivered
				// to it. Without a handle the caller is unknown: nobody gets an automatic answer, and the question counts
				// for every conversation of the name.
				const bus = IrcBus.global();
				const planner = sender();
				const toPlanner = admitted(planner);
				const next = realSession("Planner");
				const toNext = admitted(next);
				const scout = idleSubagent("Scout", { deferWake: true });
				const { sent, relays } = busTraffic("Planner");
				const jobs = queued ? queue("Planner") : undefined;
				const tool = new WriteTool(plannerTools(handle ? planner : undefined, jobs?.manager));
				let updates = 0;
				const written = await tool.execute(
					"write",
					{ path: "agent://Scout", content: "status?" },
					undefined,
					() => {
						updates++;
						register("Planner", next, { kind: "main" });
					},
				);
				expect(written.isError).not.toBe(true);
				await jobs?.settle();
				scout.wakeDeferred();
				await scout.settled();
				expect({
					updates,
					from: sent.map(message => message.fromInstance),
					toPlanner,
					toNext,
					relays: relays.map(({ message, receipt }) => [message.toInstance, receipt.outcome]),
					owed: [planner, next].map(conversation =>
						bus.unansweredSends("Planner", 0, conversation.instanceId).map(row => row.to),
					),
				}).toEqual(
					handle
						? {
								updates: 1,
								from: [planner.instanceId],
								toPlanner: [],
								toNext: [],
								relays: [[planner.instanceId, "failed"]],
								owed: [["Scout"], []],
							}
						: {
								updates: 1,
								from: [undefined],
								toPlanner: [],
								toNext: [],
								relays: [],
								owed: [["Scout"], ["Scout"]],
							},
				);
			});
		}

		it(`${queued ? "a queued" : "an inline"} write is from the conversation and run its call started in, whatever the progress callback changes`, async () => {
			// If this regresses, the `write` tool's caller is read after its progress callback: a callback that starts
			// another conversation on the calling session, or outlives the call's run, makes the message look sent by
			// that conversation and by no run, so the automatic answer goes to the conversation that did not ask, and
			// the wake relay cannot tell its own run's message.
			const planner = sender();
			idleSubagent("Scout", { deferWake: true });
			const { sent } = busTraffic("Planner");
			const jobs = queued ? queue("Planner") : undefined;
			const started = { instanceId: planner.instanceId, sessionId: planner.sessionManager.getSessionId() };
			let run: number | undefined = 7;
			const executingRun = Agent.executingRunOrdinal;
			vi.spyOn(Agent, "executingRunOrdinal").mockImplementation(agent =>
				agent === planner.agent ? run : executingRun(agent),
			);
			cleanups.push(() => Reflect.deleteProperty(planner, "instanceId"));
			const tool = new WriteTool(plannerTools(planner, jobs?.manager));
			const written = await tool.execute("write", { path: "agent://Scout", content: "status?" }, undefined, () => {
				// The calling session starts another conversation (a /new that commits here), and the call's run ends.
				Object.defineProperty(planner, "instanceId", { configurable: true, get: () => "inst-later" });
				vi.spyOn(planner.sessionManager, "getSessionId").mockReturnValue("session-later");
				run = undefined;
			});
			expect(written.isError).not.toBe(true);
			await jobs?.settle();
			expect(
				sent.map(message => ({
					fromInstance: message.fromInstance,
					sessionId: message.fromSession?.sessionId,
					run: message.run,
				})),
			).toEqual([
				{
					fromInstance: started.instanceId,
					sessionId: started.sessionId,
					run: { sessionKey: planner.instanceKey, run: 7 },
				},
			]);
		});

		it(`${queued ? "a queued" : "an inline"} write carries the run that made it, also when the run ends before the message reaches the bus`, async () => {
			// If this regresses, the sending run is read late: after the send's address is awaited (`executeSend`), or
			// in the queued job's body (`enqueueSend`). A run that ended meanwhile stamps nothing, and the wake relay of
			// a turn that sent this answer itself sends the waker a second one.
			const planner = sender();
			idleSubagent("Scout", { deferWake: true });
			const { sent } = busTraffic("Planner");
			const jobs = queued ? queue("Planner") : undefined;
			let run: number | undefined = 7;
			const executingRun = Agent.executingRunOrdinal;
			vi.spyOn(Agent, "executingRunOrdinal").mockImplementation(agent =>
				agent === planner.agent ? run : executingRun(agent),
			);
			const tool = new WriteTool(plannerTools(planner, jobs?.manager));
			const writing = tool.execute("write", { path: "agent://Scout", content: "status?" });
			// The run that made the call ends before its message reaches the bus.
			run = undefined;
			expect((await writing).isError).not.toBe(true);
			await jobs?.settle();
			expect(sent.map(message => message.run)).toEqual([{ sessionKey: planner.instanceKey, run: 7 }]);
		});

		it(`${queued ? "a queued" : "an inline"} agent:// write that its origin read no caller for reads the calling session before any registry lookup`, async () => {
			// If this regresses, `agent://` reads the calling session after its first registry lookup (on a worker, a
			// call to the main thread): a conversation the calling session started meanwhile, or the end of the call's
			// run, makes the message look sent by that conversation and by no run.
			const planner = sender();
			idleSubagent("Scout", { deferWake: true });
			const { sent } = busTraffic("Planner");
			const jobs = queued ? queue("Planner") : undefined;
			const started = { instanceId: planner.instanceId, sessionId: planner.sessionManager.getSessionId() };
			let run: number | undefined = 7;
			const executingRun = Agent.executingRunOrdinal;
			vi.spyOn(Agent, "executingRunOrdinal").mockImplementation(agent =>
				agent === planner.agent ? run : executingRun(agent),
			);
			cleanups.push(() => Reflect.deleteProperty(planner, "instanceId"));
			const get = registry.get.bind(registry);
			const lookups = vi.spyOn(registry, "get").mockImplementation(id => {
				if (id === "Scout" && run !== undefined) {
					// The recipient's lookup: the calling session starts another conversation, and the call's run ends.
					Object.defineProperty(planner, "instanceId", { configurable: true, get: () => "inst-later" });
					vi.spyOn(planner.sessionManager, "getSessionId").mockReturnValue("session-later");
					run = undefined;
				}
				return get(id);
			});
			// A write handed to the router directly, with no caller read at its origin.
			const written = await InternalUrlRouter.instance().write("agent://Scout", "status?", {
				session: plannerTools(planner, jobs?.manager),
			});
			expect(written?.isError).not.toBe(true);
			await jobs?.settle();
			expect(lookups).toHaveBeenCalledWith("Scout");
			expect(
				sent.map(message => ({
					fromInstance: message.fromInstance,
					sessionId: message.fromSession?.sessionId,
					run: message.run,
				})),
			).toEqual([
				{
					fromInstance: started.instanceId,
					sessionId: started.sessionId,
					run: { sessionKey: planner.instanceKey, run: 7 },
				},
			]);
		});

		for (const handle of [true, false]) {
			for (const handoff of ["recipient", "send"] as const) {
				it(`a worker's ${queued ? "queued" : "inline"} write ${handle ? "with" : "without"} its session handle: another conversation takes the name ${handoff === "recipient" ? "after the worker's first registry call" : "as the message reaches the bus"}`, async () => {
					// If this regresses, a worker's write reads its sender from the main registry (each lookup a separate
					// synchronous call to the main thread): a conversation that took the name between two lookups is
					// recorded as asking, and the woken agent's automatic answer is delivered to it. With its session
					// handle the write is from the worker's own conversation; without one, from an unknown sender.
					const bus = IrcBus.global();
					const worker = await startBridgeWorker();
					await worker.open("Planner", {});
					const original = refInstanceId(registry.get("Planner"));
					expect(original).toBeString();
					const next = realSession("Planner");
					const toNext = admitted(next);
					const scout = realSession("Scout");
					register("Scout", scout);
					attachIrcWakeTurnMonitor(scout, { id: "Scout", agent: wakeAgent, storeMaskCwd: "/tmp" });
					const manager = queued ? new AsyncJobManager({}) : undefined;
					if (manager) {
						cleanups.push(() => manager.dispose());
						manager.registerDeliverySink("Planner", () => {});
					}
					let handedOver = false;
					const handOver = () => {
						if (handedOver) return;
						handedOver = true;
						register("Planner", next, { kind: "main" });
					};
					const holders: Array<string | undefined> = [];
					const get = registry.get.bind(registry);
					vi.spyOn(registry, "get").mockImplementation(id => {
						const ref = get(id);
						if (handoff === "recipient" && id === "Scout" && !handedOver) {
							holders.push(refInstanceId(get("Planner")));
							// Main serves the worker's next call only after this microtask.
							queueMicrotask(handOver);
						}
						return ref;
					});
					const { sent, relays, delivered } = busTraffic("Planner", handoff === "send" ? handOver : undefined);
					const job = await worker.writePeer(manager, "Planner", "Scout", "status?", { handle });
					if (manager) {
						await manager.waitForAll();
						expect(job && manager.getJob(job)?.status).toBe("completed");
					}
					expect((await delivered).outcome).toBe("woken");
					await scout.waitForIrcReplies();
					const who = (instance: string | null | undefined) =>
						instance === original ? "A" : instance === next.instanceId ? "B" : instance;
					expect({
						handedOver,
						holders,
						from: sent.map(message => who(message.fromInstance)),
						toNext,
						relays: relays.map(({ message, receipt }) => [who(message.toInstance), receipt.outcome]),
						owed: handle
							? []
							: [original, next.instanceId].map(instance =>
									bus.unansweredSends("Planner", 0, instance).map(row => row.to),
								),
					}).toEqual({
						handedOver: true,
						holders: handoff === "recipient" ? [original] : [],
						from: [handle ? "A" : undefined],
						toNext: [],
						relays: handle ? [["A", "failed"]] : [],
						owed: handle ? [] : [["Scout"], ["Scout"]],
					});
				}, 60_000);
			}
		}

		for (const via of ["write tool", "router"] as const) {
			it(`${queued ? "a queued" : "an inline"} write via the ${via} is from the calling conversation, also when another one already holds its name as the call starts`, async () => {
				// If this regresses, the sender is read where the call starts from whatever holds the sender's name (the
				// registry), not from the calling session: the conversation that holds the name is recorded as asking,
				// and the woken agent's automatic answer reaches it.
				const bus = IrcBus.global();
				const planner = sender();
				const toPlanner = admitted(planner);
				const next = realSession("Planner");
				const toNext = admitted(next);
				// Another conversation holds the name before the call starts; the calling conversation still runs.
				register("Planner", next, { kind: "main" });
				const scout = idleSubagent("Scout", { deferWake: true });
				const { sent, relays } = busTraffic("Planner");
				const jobs = queued ? queue("Planner") : undefined;
				const executingRun = Agent.executingRunOrdinal;
				vi.spyOn(Agent, "executingRunOrdinal").mockImplementation(agent =>
					agent === planner.agent ? 7 : executingRun(agent),
				);
				const tools = plannerTools(planner, jobs?.manager);
				if (via === "write tool") {
					const written = await new WriteTool(tools).execute("write", {
						path: "agent://Scout",
						content: "status?",
					});
					expect(written.isError).not.toBe(true);
				} else {
					const written = await InternalUrlRouter.instance().write("agent://Scout", "status?", { session: tools });
					expect(written?.isError).not.toBe(true);
				}
				await jobs?.settle();
				scout.wakeDeferred();
				await scout.settled();
				expect({
					from: sent.map(message => message.fromInstance),
					run: sent.map(message => message.run),
					toPlanner,
					toNext,
					relays: relays.map(({ message, receipt }) => [message.toInstance, receipt.outcome]),
					owed: [planner, next].map(conversation =>
						bus.unansweredSends("Planner", 0, conversation.instanceId).map(row => row.to),
					),
				}).toEqual({
					from: [planner.instanceId],
					run: [{ sessionKey: planner.instanceKey, run: 7 }],
					toPlanner: [],
					toNext: [],
					relays: [[planner.instanceId, "failed"]],
					owed: [["Scout"], []],
				});
			});
		}

		for (const via of ["write tool", "router"] as const) {
			for (const when of ["instanceId", "sessionId", "send"] as const) {
				it(`a worker's ${queued ? "queued" : "inline"} write via the ${via}, through the calling session's peer handle: that session starts another conversation ${when === "send" ? "as the message reaches the bus" : `once main has served the worker its ${when}`}`, async () => {
					// If this regresses, a worker reads the calling session's fields through its peer handle one at a time,
					// each a separate call to the main thread: a /new that main starts between two of them pairs one
					// conversation's session id with another's instance id, and the woken agent's automatic answer
					// reaches the conversation that did not ask.
					const worker = await startBridgeWorker();
					const planner = sender();
					const started = { instanceId: planner.instanceId, sessionId: planner.sessionManager.getSessionId() };
					const toPlanner = admitted(planner);
					const scout = realSession("Scout");
					register("Scout", scout);
					attachIrcWakeTurnMonitor(scout, { id: "Scout", agent: wakeAgent, storeMaskCwd: "/tmp" });
					const manager = queued ? new AsyncJobManager({}) : undefined;
					if (manager) {
						cleanups.push(() => manager.dispose());
						manager.registerDeliverySink("Planner", () => {});
					}
					let renewed: Promise<boolean> | undefined;
					const renew = () => {
						renewed ??= planner.newSession();
					};
					// The fields of the calling session main serves the worker's peer handle.
					const served: string[] = [];
					const serve = (session: unknown, field: "instanceId" | "sessionId") => {
						if (session !== planner) return;
						served.push(field);
						if (field === when) queueMicrotask(renew);
					};
					const { instanceId, sessionId } = SESSION_STATE_READERS;
					vi.spyOn(SESSION_STATE_READERS, "instanceId").mockImplementation(session => {
						serve(session, "instanceId");
						return instanceId(session);
					});
					vi.spyOn(SESSION_STATE_READERS, "sessionId").mockImplementation(session => {
						serve(session, "sessionId");
						return sessionId(session);
					});
					const { sent, relays, delivered } = busTraffic("Planner", when === "send" ? renew : undefined);
					const job = await worker.writePeer(manager, "Planner", "Scout", "status?", {
						origin: planner,
						direct: via === "router",
					});
					if (manager) {
						await manager.waitForAll();
						expect(job && manager.getJob(job)?.status).toBe("completed");
					}
					expect((await delivered).outcome).toBe("woken");
					expect(await renewed).toBe(true);
					await scout.waitForIrcReplies();
					const who = (instance: string | null | undefined) =>
						instance === started.instanceId ? "A" : instance === planner.instanceId ? "B" : instance;
					expect({
						served: served.includes(when === "send" ? "instanceId" : when),
						from: sent.map(message => [
							who(message.fromInstance),
							message.fromSession?.sessionId === started.sessionId,
						]),
						toPlanner,
						relays: relays.map(({ message, receipt }) => [who(message.toInstance), receipt.outcome]),
					}).toEqual({ served: true, from: [["A", true]], toPlanner: [], relays: [["A", "failed"]] });
				}, 60_000);
			}
		}

		for (const origin of ["home", "worker"] as const) {
			it(`${queued ? "a queued" : "an inline"} write ${origin === "home" ? "on the calling session's thread" : "on a worker, through the calling session's peer handle,"} while that session's transition to another conversation is open is from an unknown sender`, async () => {
				// If this regresses, the caller is read in the middle of a transition (a /new still flushing the
				// conversation it leaves): the instance id is then the one the transition would install, which no
				// conversation holds yet, so the message is recorded as asked by the conversation the /new starts, and
				// the woken agent's automatic answer reaches that conversation.
				const worker = origin === "worker" ? await startBridgeWorker() : undefined;
				const planner = sender();
				const toPlanner = admitted(planner);
				const scout = realSession("Scout");
				register("Scout", scout);
				attachIrcWakeTurnMonitor(scout, { id: "Scout", agent: wakeAgent, storeMaskCwd: "/tmp" });
				const manager = queued ? new AsyncJobManager({}) : undefined;
				if (manager) {
					cleanups.push(() => manager.dispose());
					manager.registerDeliverySink("Planner", () => {});
				}
				// The /new holds at its flush of the conversation it leaves, with its instance change open.
				const flushing = Promise.withResolvers<void>();
				const flushed = Promise.withResolvers<void>();
				const flush = planner.sessionManager.flush.bind(planner.sessionManager);
				vi.spyOn(planner.sessionManager, "flush").mockImplementation(async () => {
					flushing.resolve();
					await flushed.promise;
					return await flush();
				});
				const started = planner.instanceId;
				const renewed = planner.newSession();
				await flushing.promise;
				// The transition installed the id of the conversation it starts, and can still roll back.
				expect(planner.instanceId).not.toBe(started);
				const { sent, relays, delivered } = busTraffic("Planner");
				let job: string | undefined;
				if (worker) {
					job = await worker.writePeer(manager, "Planner", "Scout", "status?", { origin: planner });
				} else {
					const written = await new WriteTool(plannerTools(planner, manager)).execute("write", {
						path: "agent://Scout",
						content: "status?",
					});
					job = written.details?.message?.jobId;
				}
				flushed.resolve();
				expect(await renewed).toBe(true);
				if (manager) {
					await manager.waitForAll();
					expect(job && manager.getJob(job)?.status).toBe("completed");
				}
				expect((await delivered).outcome).toBe("woken");
				await scout.waitForIrcReplies();
				expect({
					from: sent.map(message => [message.fromInstance, message.fromSession]),
					toPlanner,
					relays: relays.length,
				}).toEqual({ from: [[undefined, undefined]], toPlanner: [], relays: 0 });
			}, 60_000);
		}
	}

	for (const origin of ["home", "worker"] as const) {
		for (const handoff of [false, true]) {
			it(`a queued write's failure notice ${origin === "worker" ? "from a worker " : ""}goes to the conversation that sent it${handoff ? ", not to one that took its name before the message job registered" : ""}`, async () => {
				// If this regresses, the message job is registered for the sender's name alone and takes the name's
				// delivery sink as it is at the registration: a conversation that took the name between the call's start
				// and the registration (in the progress callback; on a worker, at its calls to the main thread before
				// the registration) is told that a message it never sent failed.
				const bus = IrcBus.global();
				const worker = origin === "worker" ? await startBridgeWorker() : undefined;
				const planner = worker ? undefined : sender();
				if (worker) await worker.open("Planner", {});
				const sending = planner?.instanceId ?? refInstanceId(registry.get("Planner"));
				expect(sending).toBeString();
				const next = realSession("Planner");
				register("Scout", realSession("Scout"));
				const manager = new AsyncJobManager({});
				cleanups.push(() => manager.dispose());
				const notices = { sender: [] as string[], next: [] as string[] };
				manager.registerDeliverySink(
					"Planner",
					jobId => {
						notices.sender.push(jobId);
					},
					{ instanceId: () => sending },
				);
				let handedOver = false;
				const handOver = () => {
					if (!handoff || handedOver) return;
					handedOver = true;
					register("Planner", next, { kind: "main" });
					manager.registerDeliverySink(
						"Planner",
						jobId => {
							notices.next.push(jobId);
						},
						{ instanceId: () => next.instanceId },
					);
				};
				// Scout refuses the message: the message job fails, and its notice goes out.
				vi.spyOn(bus, "send").mockImplementation(async message => ({
					to: message.to,
					outcome: "failed" as const,
					error: "Scout refused the message",
				}));
				let job: string | undefined;
				if (worker) {
					const get = registry.get.bind(registry);
					vi.spyOn(registry, "get").mockImplementation(id => {
						// Main serves the worker's next call only after this microtask.
						if (id === "Scout") queueMicrotask(handOver);
						return get(id);
					});
					job = await worker.writePeer(manager, "Planner", "Scout", "status?", { handle: true });
				} else {
					const written = await new WriteTool(plannerTools(planner, manager)).execute(
						"write",
						{ path: "agent://Scout", content: "status?" },
						undefined,
						handOver,
					);
					job = written.details?.message?.jobId;
				}
				expect(job).toBeString();
				await manager.waitForAll();
				await manager.drainDeliveries();
				expect({ handedOver, status: job && manager.getJob(job)?.status, notices }).toEqual({
					handedOver: handoff,
					status: "failed",
					notices: { sender: handoff || !job ? [] : [job], next: [] },
				});
			}, 60_000);
		}
	}
});

/** A session fake that admits every IRC message (into `into`) while a turn of it runs. */
function deliverySession(instanceId: string, into: IrcMessage[]): AgentSession {
	return {
		...createSessionDefaults(),
		instanceId,
		isStreaming: true,
		hasQueuedIrcFrom: () => false,
		deliverIrcMessage: async (msg: IrcMessage) => {
			into.push(msg);
			return "injected";
		},
	} as unknown as AgentSession;
}

/** A running `Planner` conversation whose run started before every message of a row. */
function plannerSession(instanceId: string): AgentSession {
	return Object.assign(deliverySession(instanceId, []), { runStartedAt: 0 });
}

/** `Planner`'s questions owed a reply for the session instance `instance` (by name when undefined): [to, promised]. */
function owedRows(instance: string | undefined): Array<[string, boolean]> {
	return IrcBus.global()
		.unansweredSends("Planner", 0, instance)
		.map(({ to, promised }) => [to, promised]);
}

/** The `wait` tool of the `Planner` conversation `self`. */
function plannerWait(self: AgentSession): WaitTool {
	const asyncJobManager = new AsyncJobManager({});
	cleanups.push(() => asyncJobManager.dispose());
	return new WaitTool({
		cwd: process.cwd(),
		settings: Settings.isolated({ "launch.enabled": false }),
		agentRegistry: registry,
		asyncJobManager,
		getAgentId: () => "Planner",
		getAgentSession: () => self,
	} as unknown as ToolSession);
}

describe("a binding of the name to a running journal, made while the write waited for discovery", () => {
	it.each([true, false])(
		"addresses the agent running that journal only when it is in the sender's tree (own tree: %p)",
		async ownTree => {
			// If this regresses, a write that found no holder takes any binding of the name it finds after its
			// discovery, also one to a session running another tree's journal, or none at all.
			const tmp = TempDir.createSync("@omp-journal-binding-");
			cleanups.push(() => tmp.removeSync());
			const rootFile = path.join(tmp.path(), "A.jsonl");
			const journal = path.join(tmp.path(), ownTree ? "A" : "B", "Journal.jsonl");
			const planner = sender();
			const { manager, settle } = queue("Planner");
			const live = realSession("Live");
			const toLive = admitted(live);
			register("Live", live, { sessionFile: journal });
			vi.spyOn(persistedAgents, "resolveRosterRoot").mockResolvedValue(rootFile);
			vi.spyOn(persistedAgents, "ensurePersistedRoster").mockImplementation(async () => {
				registry.bindLiveName("Journal", "Live", journal);
				return rootFile;
			});
			const jobId = write("Planner", planner, manager, "Journal", "for the journal", rootFile);
			await settle();
			expect({ toLive, status: manager.getJob(jobId)?.status }).toEqual(
				ownTree ? { toLive: ["for the journal"], status: "completed" } : { toLive: [], status: "failed" },
			);
		},
	);

	it("names the session running a parked record's journal, and the instance the repair bound", () => {
		// If this regresses, the repair leaves the dead record under the name, so a send is addressed to the
		// endpoint that parked instead of the pane really running that journal; or it binds the name while a real
		// holder occupies it, so the repair swaps the endpoint for a different pane.
		const journal = "/tmp/omp-journal-repair/Pane.jsonl";
		const pane = realSession("Pane");
		register("Pane", pane, { sessionFile: journal });
		const stale = register("Worker", null, { sessionFile: journal, status: "parked" });
		// `here`: a session of this process holds that journal, which is what the lifecycle meets on delivery.
		const bound = persistedAgents.bindRunningJournalName(registry, "Worker", journal, "here");
		expect({ id: bound?.id, instance: refInstanceId(bound), gone: registry.get("Worker") === stale }).toEqual({
			id: "Pane",
			instance: pane.instanceId,
			gone: false,
		});
		expect(refInstanceId(registry.get("Worker"))).toBe(pane.instanceId);
		// A real holder of the name is not replaced: nothing is bound, and the name keeps its own record.
		const other = realSession("Taken");
		const holder = register("Taken", other, { sessionFile: "/tmp/omp-journal-repair/Taken.jsonl" });
		expect(persistedAgents.bindRunningJournalName(registry, "Taken", journal, "here")).toBeUndefined();
		expect(registry.get("Taken")).toBe(holder);
	});
});

/** A fake session that drains its own IRC inbox (`into`), used to tell two sessions' inboxes apart by instance. */
function inboxSession(instanceId: string, into: IrcMessage[]): AgentSession {
	return {
		...createSessionDefaults(),
		instanceId,
		drainPendingIrcInboxMessages: (_agentId: string, opts?: { ifAny?: (msg: IrcMessage) => boolean }) =>
			opts?.ifAny && !into.some(opts.ifAny) ? [] : into.splice(0),
	} as unknown as AgentSession;
}

/** An in-process remote object that routes a worker proxy's calls straight to the main-side `bus`, the way the
 *  worker↔main link does: it exercises the proxy method's own argument forwarding. */
function proxyBus(bus: IrcBus): RemoteIrcBus {
	const apply = (method: string, args: unknown[]) =>
		(bus as unknown as Record<string, (...a: unknown[]) => unknown>)[method](...args);
	const remote = {
		id: 1,
		call: async (method: string, ...args: unknown[]) => apply(method, args),
		callSync: (method: string, ...args: unknown[]) => apply(method, args),
		notify: (method: string, ...args: unknown[]) => void apply(method, args),
	};
	return new RemoteIrcBus(remote as unknown as ConstructorParameters<typeof RemoteIrcBus>[0]);
}

describe("a worker proxy carries the addressed instance across the link", () => {
	it("take gives a replacement none of its predecessor's buffered mail", async () => {
		// If this regresses, `RemoteIrcBus.take` drops the taker's instance before forwarding, so a take through
		// the worker proxy returns a message addressed to another instance of the name.
		const bus = IrcBus.global() as IrcBus;
		const a = realSession("Worker", "inst-A");
		register("Worker", a);
		await a.dispose();
		// A failed live hand-off buffers the body for instance A in the mailbox.
		const failed = await bus.send({ from: "Planner", to: "Worker", body: "for A", toInstance: "inst-A" });
		expect(failed.outcome).toBe("failed");
		const proxy = proxyBus(bus);
		// The replacement (instance B) takes through the proxy and must get nothing; the addressed instance still does.
		expect(proxy.take("Worker", undefined, "inst-B")).toBeUndefined();
		expect(proxy.take("Worker", undefined, "inst-A")?.body).toBe("for A");
	});

	it("ensureLiveTarget forwards the addressed instance the delivery captured", async () => {
		// If this regresses, `RemoteAgentLifecycle.ensureLiveTarget` drops the options, so the instance an IRC
		// delivery addressed never reaches main's lifecycle and the name is re-resolved there by name alone.
		const calls: unknown[][] = [];
		const remote = {
			id: 1,
			call: async (...args: unknown[]) => {
				calls.push(args);
				return { session: undefined, agentId: "Worker", revived: false };
			},
		};
		const lifecycle = new RemoteAgentLifecycle(
			remote as unknown as ConstructorParameters<typeof RemoteAgentLifecycle>[0],
		);
		await lifecycle.ensureLiveTarget("Worker", undefined, { instanceId: "inst-A" });
		expect(calls).toEqual([["ensureLiveTarget", "Worker", undefined, { instanceId: "inst-A" }]]);
	});

	it("sentSince and recordReply carry the instance the bookkeeping is about", () => {
		// If this regresses, `RemoteIrcBus.sentSince`/`recordReply` drop the instance. `recordReply`'s instance keeps
		// reply bookkeeping per conversation, so without it a reply on a worker to one conversation of a name counts
		// toward another. `sentSince` stays only for workers older than this bus, which still ask it over RPC; the
		// wake relay asks `repliesSince`.
		const sentCalls: unknown[][] = [];
		const replyCalls: unknown[][] = [];
		const remote = {
			id: 1,
			callSync: (...args: unknown[]) => {
				sentCalls.push(args);
				return false;
			},
			notify: (...args: unknown[]) => void replyCalls.push(args),
		};
		const proxy = new RemoteIrcBus(remote as unknown as ConstructorParameters<typeof RemoteIrcBus>[0]);
		proxy.sentSince("Worker", "Planner", 10, "inst-A");
		proxy.recordReply("Worker", "Planner", "inst-A");
		expect({ sent: sentCalls, reply: replyCalls }).toEqual({
			sent: [["sentSince", "Worker", "Planner", 10, "inst-A"]],
			reply: [["recordReply", "Worker", "Planner", "inst-A"]],
		});
	});
});

describe("a wait drains its own inbox, not the inbox of whoever holds its name now", () => {
	it("an older session's wait leaves the replacement's buffered inbox untouched", async () => {
		// If this regresses, `drainPendingInbox` reads the session registered under the name, so the older session's
		// wait returns the replacement's buffered message and empties the replacement's inbox.
		const bInbox: IrcMessage[] = [{ id: "m", from: "Planner", to: "Worker", body: "for B", ts: 1 }];
		const a = inboxSession("inst-A", []);
		const b = inboxSession("inst-B", bInbox);
		register("Worker", b);
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const result = await new WaitTool({
			cwd: process.cwd(),
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: registry,
			asyncJobManager: manager,
			getAgentId: () => "Worker",
			getAgentSession: () => a,
		} as unknown as ToolSession).execute("wait", {});
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect({ sawForB: text.includes("for B"), replacementInbox: bInbox.map(msg => msg.body) }).toEqual({
			sawForB: false,
			replacementInbox: ["for B"],
		});
	});
});

describe("a late journal claim does not redirect a delivery addressed to the parked record", () => {
	it("refuses a write addressed to the parked instance once another instance claims its journal", async () => {
		// If this regresses, the lifecycle re-resolves the name at delivery to whichever instance runs the journal,
		// so a session that claimed it after the send was addressed receives the body.
		using tmp = TempDir.createSync("@omp-journal-late-claim-");
		const journal = SessionManager.createEmptySessionFile(tmp.path());
		const planner = sender();
		const { manager, notices, settle } = queue("Planner");
		// The parked record the send is addressed to (instance X), on that journal.
		register("Worker", null, { sessionFile: journal, status: "parked", instanceId: "inst-X" });
		const jobId = write("Planner", planner, manager, "Worker", "for the parked record");
		// The address is captured across one await (the sender's root); let it finish, so the claim below really
		// lands after the write was addressed to instance X and the delivery is the only thing left to decide.
		const captured = Promise.withResolvers<void>();
		setImmediate(captured.resolve);
		await captured.promise;
		// After the send is addressed, a different session (instance Y) claims that journal, as a resume would.
		const claimer = realSession("Claimer", "inst-Y");
		const toClaimer = admitted(claimer);
		register("Claimer", claimer, { sessionFile: journal });
		vi.spyOn(sessionStorage, "sessionJournalLiveness").mockReturnValue("here");
		await settle();
		expect({ toClaimer, status: manager.getJob(jobId)?.status }).toEqual({ toClaimer: [], status: "failed" });
		expect(notices.join("\n")).toContain(REFUSED);
	});
});

describe("a canceled wait does not acknowledge the message it discarded", () => {
	it("keeps the body for a later read and reports the send failed when the wait ends during admission", async () => {
		// If this regresses, the bus resolves a waiter whose wait has already ended and reports delivery, though the
		// body reached neither the wait's result, the session inbox, nor the mailbox: a lost message reported as sent.
		const worker = {
			...createSessionDefaults(),
			instanceId: "inst-A",
			deliverIrcMessage: async () => "injected" as const,
		} as unknown as AgentSession;
		register("Worker", worker);
		const bus = IrcBus.global();
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const abort = new AbortController();
		const waiting = bus
			.wait(
				"Worker",
				{
					instanceId: "inst-A",
					admit: async () => {
						reached.resolve();
						await gate.promise;
						return "injected";
					},
				},
				0,
				abort.signal,
			)
			.then(
				() => "resolved" as const,
				() => "rejected" as const,
			);
		const sent = bus.send({ from: "Planner", to: "Worker", body: "for A", toInstance: "inst-A" });
		// The send's hand-off is now blocked inside admission; interrupt the wait before it completes.
		await reached.promise;
		abort.abort();
		expect(await waiting).toBe("rejected");
		// Admission settles after the wait has ended: the body must not be reported delivered.
		gate.resolve();
		const receipt = await sent;
		expect(receipt.outcome).toBe("failed");
		// It stays in the mailbox for a later wait/inbox rather than vanishing.
		expect(bus.take("Worker", undefined, "inst-A")?.body).toBe("for A");
	});
});

describe("a write's failure notice goes only to an ancestor captured with the sending conversation", () => {
	/** A `Planner` conversation spawned by `parent`. */
	const planner = (parent: string) => realSession("Planner", undefined, undefined, undefined, undefined, parent);
	for (const via of ["the write tool", "a worker"] as const) {
		for (const handoff of ["same parent", "after", "before", "during"] as const) {
			const when =
				handoff === "same parent"
					? "under the sender's own parent, during the call"
					: `under another parent ${handoff} the message job registers`;
			it(`via ${via}: another conversation takes the sender's name ${when}`, async () => {
				// If this regresses, the notice goes to the parent of whoever holds the sender's name when the job
				// registers or delivers: an agent that never spawned the sender.
				const worker = via === "a worker" ? await startBridgeWorker() : undefined;
				// Built after their parents register, as a spawn is: each records its parent's conversation.
				for (const id of ["ParentA", "ParentB", "Scout"]) register(id, realSession(id));
				const a = planner("ParentA");
				const bParent = handoff === "same parent" ? "ParentA" : "ParentB";
				const b = planner(bParent);
				register("Planner", a, { parentId: "ParentA" });
				const manager = new AsyncJobManager({});
				cleanups.push(() => manager.dispose());
				const notices: Array<[string, string]> = [];
				for (const owner of ["ParentA", "ParentB"]) {
					manager.registerDeliverySink(
						owner,
						id => {
							notices.push([owner, id]);
						},
						{ instanceId: () => registry.get(owner)?.session?.instanceId },
					);
				}
				let unregister = manager.registerDeliverySink(
					"Planner",
					id => {
						notices.push(["A", id]);
					},
					{ instanceId: () => a.instanceId },
				);
				let switched = false;
				const switchName = () => {
					if (switched) return;
					switched = true;
					unregister();
					register("Planner", b, { parentId: bParent });
					unregister = manager.registerDeliverySink(
						"Planner",
						id => {
							notices.push(["B", id]);
						},
						{ instanceId: () => b.instanceId },
					);
				};
				const atDelivery = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let from: string | null | undefined;
				const bus = IrcBus.global();
				const send = bus.send.bind(bus);
				vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
					from = message.fromInstance;
					atDelivery.resolve();
					await release.promise;
					return await send(message, signal);
				});
				if (handoff === "before") switchName();
				const handSoon = () => {
					if (handoff === "during" || handoff === "same parent") switchName();
				};
				let job: string | undefined;
				if (worker) {
					const read = registry.get.bind(registry);
					vi.spyOn(registry, "get").mockImplementation(id => {
						const ref = read(id);
						if (id === "Scout") queueMicrotask(handSoon);
						return ref;
					});
					job = await worker.writePeer(manager, "Planner", "Scout", "question", { origin: a, handle: true });
				} else {
					const result = await new WriteTool(plannerTools(a, manager)).execute(
						"write",
						{ path: "agent://Scout", content: "question" },
						undefined,
						handSoon,
					);
					job = result.details?.message?.jobId;
				}
				expect(job).toBeString();
				await atDelivery.promise;
				const bound = job ? manager.getJob(job)?.ownerInstanceId : undefined;
				if (handoff === "after") switchName();
				// The recipient is replaced, so the send fails, and the sender's name has no sink left.
				register("Scout", realSession("Scout"));
				unregister();
				release.resolve();
				await manager.waitForAll();
				await manager.drainDeliveries();
				expect({
					switched,
					fromA: from === a.instanceId,
					boundA: bound === a.instanceId,
					status: job ? manager.getJob(job)?.status : undefined,
					notices: notices.map(([owner, id]) => [owner, id === job]),
				}).toEqual({ switched: true, fromA: true, boundA: true, status: "failed", notices: [["ParentA", true]] });
			}, 30_000);
		}
	}
});

describe("a wait reads its run start with its own conversation", () => {
	for (const via of ["a worker", "the calling thread"] as const) {
		for (const [askerRun, holderRun] of [
			["before", "before"],
			["before", "after"],
			["after", "before"],
			["after", "after"],
		] as const) {
			it(`via ${via}: the asker's run started ${askerRun} its question, the name's new holder's ${holderRun}`, async () => {
				// If this regresses, the wait takes the run start of whoever holds its name now and pairs it with its
				// own conversation: it waits on a question its own run did not ask, or misses one it did.
				const worker = via === "a worker" ? await startBridgeWorker() : undefined;
				const a = realSession("Planner");
				const b = realSession("Planner");
				const scout = realSession("Scout");
				const before = Date.now();
				const bus = IrcBus.global();
				if (worker) await worker.open("Planner", {});
				else register("Planner", a);
				const asker = refInstanceId(registry.get("Planner"));
				if (asker === undefined) throw new Error("the asker has no instance");
				register("Scout", scout);
				vi.spyOn(scout, "deliverIrcMessage").mockImplementation(async () => "injected");
				const asked = await bus.send({ from: "Planner", to: "Scout", body: "which file?", fromInstance: asker });
				expect(asked.outcome).toBe("injected");
				await Bun.sleep(5);
				const after = Date.now();
				const runStartedAt = askerRun === "before" ? before : after;
				Object.defineProperty(a, "runStartedAt", { configurable: true, get: () => runStartedAt });
				Object.defineProperty(b, "runStartedAt", {
					configurable: true,
					get: () => (holderRun === "before" ? before : after),
				});
				register("Planner", b);
				const text = worker
					? await worker.waitAs("Planner", { asked: asker, runStartedAt })
					: ((await new WaitTool(plannerTools(a)).execute("wait", {})).content.find(part => part.type === "text")
							?.text ?? "");
				expect(text.includes("Scout")).toBe(askerRun === "before");
			}, 30_000);
		}
	}
});

describe("the ancestors past the parent, and a wait during a change of conversation", () => {
	it("a write's failure notice goes to the sender's grandparent when its parent takes none", async () => {
		// The chain the session records when it is built, as a spawn is: the parent, then the parent's recorded lineage.
		register("Grand", realSession("Grand"));
		register("ParentA", realSession("ParentA"), { parentId: "Grand" });
		register("Scout", realSession("Scout"));
		const a = realSession("Planner", undefined, undefined, undefined, undefined, "ParentA");
		register("Planner", a, { parentId: "ParentA" });
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const notices: string[] = [];
		// Only the grandparent has a sink: the parent takes no notice, nor does the sender's name.
		manager.registerDeliverySink(
			"Grand",
			id => {
				notices.push(id);
			},
			{ instanceId: () => registry.get("Grand")?.session?.instanceId },
		);
		const bus = IrcBus.global();
		vi.spyOn(bus, "send").mockImplementation(async message => ({
			to: message.to,
			outcome: "failed" as const,
			error: "Scout refused the message",
		}));
		const result = await new WriteTool(plannerTools(a, manager)).execute("write", {
			path: "agent://Scout",
			content: "question",
		});
		const job = result.details?.message?.jobId;
		expect(job).toBeString();
		await manager.waitForAll();
		await manager.drainDeliveries();
		expect({ status: job ? manager.getJob(job)?.status : undefined, notices }).toEqual({
			status: "failed",
			notices: [job as string],
		});
	});

	it("a wait made while its session's /new is open still waits on the question the conversation it leaves asked", async () => {
		const bus = IrcBus.global();
		register("Scout", deliverySession("scout", []), { status: "running" });
		const planner = sender();
		const started = planner.instanceId;
		const asked = await bus.send({ from: "Planner", to: "Scout", body: "which file?", fromInstance: started });
		expect(asked.outcome).not.toBe("failed");
		const flushing = Promise.withResolvers<void>();
		const flushed = Promise.withResolvers<void>();
		const flush = planner.sessionManager.flush.bind(planner.sessionManager);
		vi.spyOn(planner.sessionManager, "flush").mockImplementation(async () => {
			flushing.resolve();
			await flushed.promise;
			return await flush();
		});
		const renewed = planner.newSession();
		cleanups.push(async () => {
			flushed.resolve();
			await renewed.catch(() => false);
		});
		await flushing.promise;
		const changing = planner.instanceChanging;
		const abort = new AbortController();
		cleanups.push(() => abort.abort());
		const waiting = plannerWait(planner).execute("wait", {}, abort.signal);
		const pending = await stillPending(waiting);
		const text = pending ? "" : ((await waiting).content.find(part => part.type === "text")?.text ?? "");
		flushed.resolve();
		expect(await renewed).toBe(true);
		expect({ changing, pending, text }).toEqual({ changing: true, pending: true, text: "" });
	});
});

describe("a write's failure notice goes to the ancestors the sender recorded, never to one resolved by name", () => {
	for (const via of ["the write tool", "a worker"] as const) {
		for (const middle of ["stable", "gone", "replaced", "after"] as const) {
			it(`via ${via}: the sender's parent is ${middle}, and its root still takes the notice`, async () => {
				// If this regresses, the chain is rebuilt from the parent's name: once the parent ended, nobody is told
				// that the send failed, and once its name was reused under another root, that root is told.
				const worker = via === "a worker" ? await startBridgeWorker() : undefined;
				const manager = new AsyncJobManager({});
				cleanups.push(() => manager.dispose());
				const withParent = (name: string, parent: string) =>
					realSession(name, undefined, undefined, undefined, undefined, parent);
				for (const name of ["RootA", "RootB", "Scout"]) register(name, realSession(name));
				const parent = register("Middle", withParent("Middle", "RootA"), { parentId: "RootA" });
				const a = withParent("Planner", "Middle");
				const sender = register("Planner", a, { parentId: "Middle" });
				const notices: Array<[string, string]> = [];
				for (const name of ["RootA", "RootB"]) {
					manager.registerDeliverySink(
						name,
						id => {
							notices.push([name, id]);
						},
						{ instanceId: () => registry.get(name)?.session?.instanceId },
					);
				}
				const unregister = manager.registerDeliverySink(
					"Planner",
					id => {
						notices.push(["Planner", id]);
					},
					{ instanceId: () => a.instanceId },
				);
				const replace = () => {
					expect(registry.unregister("Middle", parent)).toBe(true);
					if (middle !== "gone") register("Middle", withParent("Middle", "RootB"), { parentId: "RootB" });
				};
				if (middle === "gone" || middle === "replaced") replace();
				const bus = IrcBus.global();
				const send = bus.send.bind(bus);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let fromA = false;
				vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
					fromA = message.fromInstance === a.instanceId;
					entered.resolve();
					await release.promise;
					return send(message, signal);
				});
				const job = worker
					? await worker.writePeer(manager, "Planner", "Scout", "question", { origin: a, handle: true })
					: (
							await new WriteTool(plannerTools(a, manager)).execute("write", {
								path: "agent://Scout",
								content: "question",
							})
						).details?.message?.jobId;
				if (!job) throw new Error("Expected the send to return a queued job");
				await entered.promise;
				const boundA = manager.getJob(job)?.ownerInstanceId === a.instanceId;
				if (middle === "after") replace();
				expect(registry.get("Planner")).toBe(sender);
				expect(sender.ancestors).toEqual(["Middle", "RootA"]);
				register("Scout", realSession("Scout"));
				unregister();
				release.resolve();
				await manager.waitForAll();
				await manager.drainDeliveries();
				expect({ status: manager.getJob(job)?.status, fromA, boundA, notices }).toEqual({
					status: "failed",
					fromA: true,
					boundA: true,
					notices: [["RootA", job]],
				});
			}, 30_000);
		}
	}
});

describe("a refusing sink of the sender's name hands the notice on to the sender's recorded ancestor", () => {
	for (const via of ["a sink here", "a worker's sink"] as const) {
		for (const holder of ["the sender", "another conversation"] as const) {
			it(`via ${via} held by ${holder}`, async () => {
				// If this regresses, a sink that names no conversation, or one that finds another on its own thread and
				// returns normally, swallows the notice: the sender's parent is never told that the send failed.
				const worker = via === "a worker's sink" ? await startBridgeWorker() : undefined;
				const manager = new AsyncJobManager({});
				cleanups.push(() => manager.dispose());
				const notices: Array<[string, string]> = [];
				const sinkReads: Array<string | undefined> = [];
				const sinkDeliveries: string[] = [];
				for (const name of ["ParentA", "ParentB", "Scout"]) register(name, realSession(name));
				for (const owner of ["ParentA", "ParentB"]) {
					manager.registerDeliverySink(
						owner,
						id => {
							notices.push([owner, id]);
						},
						{ instanceId: () => registry.get(owner)?.session?.instanceId },
					);
				}
				const asPlanner = (parent: string) =>
					realSession("Planner", undefined, undefined, undefined, undefined, parent);
				const a = asPlanner("ParentA");
				register("Planner", a, { parentId: "ParentA" });
				const parentId = holder === "another conversation" ? "ParentB" : "ParentA";
				if (worker) {
					await worker.open("Planner", { parentId });
					await worker.registerPeerNoticeSink(manager, "Planner");
				} else {
					const session = holder === "another conversation" ? asPlanner(parentId) : a;
					register("Planner", session, { parentId });
					manager.registerDeliverySink(
						"Planner",
						id => {
							sinkDeliveries.push(id);
						},
						{
							instanceId: () => {
								sinkReads.push(session.instanceId);
								return session.instanceId;
							},
						},
					);
				}
				const current = refInstanceId(registry.get("Planner"));
				expect(current).toBeString();
				const origin = worker && holder === "the sender" ? current : a.instanceId;
				expect(current === origin).toBe(holder === "the sender");
				const bus = IrcBus.global();
				const send = bus.send.bind(bus);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let stamp: string | null | undefined;
				vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
					stamp = message.fromInstance;
					entered.resolve();
					await release.promise;
					return send(message, signal);
				});
				const job =
					worker && holder === "the sender"
						? await worker.writePeer(manager, "Planner", "Scout", "question", { handle: true })
						: (
								await new WriteTool(plannerTools(a, manager)).execute("write", {
									path: "agent://Scout",
									content: "question",
								})
							).details?.message?.jobId;
				if (!job) throw new Error("Expected the send to return a queued job");
				await entered.promise;
				const bound = manager.getJob(job)?.ownerInstanceId;
				register("Scout", realSession("Scout"));
				release.resolve();
				await manager.waitForAll();
				expect(await manager.drainDeliveries()).toBe(true);
				const log = worker ? await worker.peerNoticeSinkLog() : { reads: sinkReads, deliveries: sinkDeliveries };
				expect(log.reads.length).toBeGreaterThan(0);
				expect({
					bound: bound === origin,
					stamp: stamp === origin,
					status: manager.getJob(job)?.status,
					reads: log.reads.every(read => read === current),
					deliveries: log.deliveries,
					notices,
				}).toEqual({
					bound: true,
					stamp: true,
					status: "failed",
					reads: true,
					deliveries: holder === "the sender" ? [job] : [],
					notices: holder === "the sender" ? [] : [["ParentA", job]],
				});
			}, 30_000);
		}
	}
	for (const via of ["here", "on a worker"] as const) {
		for (const withSink of [false, true]) {
			it(`a real session ${via} takes the sender's name ${withSink ? "with" : "without"} its own sink`, async () => {
				const worker = via === "on a worker" ? await startBridgeWorker() : undefined;
				const manager = new AsyncJobManager({});
				cleanups.push(() => manager.dispose());
				const notices: Array<[string, string]> = [];
				register("ParentA", realSession("ParentA"));
				register("Scout", realSession("Scout"));
				manager.registerDeliverySink(
					"ParentA",
					id => {
						notices.push(["ParentA", id]);
					},
					{ instanceId: () => registry.get("ParentA")?.session?.instanceId },
				);
				const a = realSession("Planner", undefined, undefined, undefined, undefined, "ParentA");
				register("Planner", a, { parentId: "ParentA" });
				const asyncJobManager = withSink ? manager : undefined;
				const sinks = vi.spyOn(manager, "registerDeliverySink");
				if (worker) await worker.open("Planner", { parentId: "ParentA", asyncJobManager });
				else {
					register(
						"Planner",
						realSession("Planner", undefined, undefined, asyncJobManager, undefined, "ParentA"),
						{
							parentId: "ParentA",
						},
					);
				}
				const current = refInstanceId(registry.get("Planner"));
				expect(current).toBeString();
				expect(current).not.toBe(a.instanceId);
				expect(sinks.mock.calls.filter(([owner]) => owner === "Planner").length).toBe(withSink ? 1 : 0);
				const registered = vi.spyOn(manager, "register");
				const bus = IrcBus.global();
				const send = bus.send.bind(bus);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let stamp: string | null | undefined;
				vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
					stamp = message.fromInstance;
					entered.resolve();
					await release.promise;
					return send(message, signal);
				});
				const job = (
					await new WriteTool(plannerTools(a, manager)).execute("write", {
						path: "agent://Scout",
						content: "question",
					})
				).details?.message?.jobId;
				if (!job) throw new Error("Expected the send to return a queued job");
				await entered.promise;
				const bound = manager.getJob(job)?.ownerInstanceId;
				register("Scout", realSession("Scout"));
				release.resolve();
				await manager.waitForAll();
				await manager.drainDeliveries();
				const owners = registered.mock.calls.find(([type]) => type === "message")?.[3]?.messageFailureOwners;
				const parentInstance = refInstanceId(registry.get("ParentA"));
				if (parentInstance === undefined) throw new Error("ParentA has no instance");
				expect({
					bound: bound === a.instanceId,
					stamp: stamp === a.instanceId,
					status: manager.getJob(job)?.status,
					owners,
					notices,
				}).toEqual({
					bound: true,
					stamp: true,
					status: "failed",
					owners: [{ id: "ParentA", instanceId: parentInstance }],
					notices: [["ParentA", job]],
				});
			}, 30_000);
		}
	}
});

describe("a write reads its caller's identity only for a message", () => {
	it("a worker's file write reads none, and its message write reads it once", async () => {
		// If this regresses, every file write reads the caller's identity: through a handle homed on another
		// thread, each read is a call to that thread.
		const worker = await startBridgeWorker();
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		register("Scout", deliverySession("scout", []), { status: "running" });
		const a = realSession("Planner");
		register("Planner", a);
		expect({
			file: await worker.identityReads(manager, "Planner", "note.txt", a),
			message: await worker.identityReads(manager, "Planner", "agent://Scout", a),
		}).toEqual({ file: 0, message: 1 });
	}, 30_000);
});

describe("a lineage records each ancestor's conversation, and none for one that is changing it", () => {
	for (const via of ["here", "on a worker"] as const) {
		for (const when of ["before", "during", "after"] as const) {
			it(`a child ${via} spawned ${when} its parent's /new: the notice goes to ${when === "after" ? "the parent" : "the root"}`, async () => {
				const worker = via === "on a worker" ? await startBridgeWorker() : undefined;
				const manager = new AsyncJobManager({});
				cleanups.push(() => manager.dispose());
				const root = realSession("Root");
				register("Root", root);
				register("Scout", realSession("Scout"));
				const middle = realSession("Middle", undefined, undefined, undefined, undefined, "Root");
				register("Middle", middle, { parentId: "Root" });
				const notices: Array<[string, string, boolean]> = [];
				for (const [id, session] of [
					["Middle", middle],
					["Root", root],
				] as const) {
					manager.registerDeliverySink(
						id,
						(jobId, _text, row) => {
							notices.push([id, jobId, row?.ownerInstanceId === session.instanceId]);
						},
						{ instanceId: () => session.instanceId },
					);
				}
				const first = { instanceId: middle.instanceId, sessionId: middle.sessionManager.getSessionId() };
				// The /new holds at its flush, where Middle still holds its first session and names the next instance.
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const flush = middle.sessionManager.flush.bind(middle.sessionManager);
				vi.spyOn(middle.sessionManager, "flush").mockImplementation(async () => {
					entered.resolve();
					await release.promise;
					return await flush();
				});
				let child: AgentSession | undefined;
				const spawn = async () => {
					if (worker) {
						await worker.open("Planner", { parentId: "Middle" });
						return;
					}
					child = realSession("Planner", undefined, undefined, undefined, undefined, "Middle");
					register("Planner", child, { parentId: "Middle" });
				};
				if (when === "before") await spawn();
				const renewal = middle.newSession();
				cleanups.push(async () => {
					release.resolve();
					await renewal;
				});
				await entered.promise;
				expect({
					changing: middle.instanceChanging,
					sameSession: middle.sessionManager.getSessionId() === first.sessionId,
					sameInstance: middle.instanceId === first.instanceId,
				}).toEqual({ changing: true, sameSession: true, sameInstance: false });
				if (when === "during") await spawn();
				release.resolve();
				expect(await renewal).toBe(true);
				if (when === "after") await spawn();
				// Scout's name changes hands while the message is on its way: the send fails.
				const bus = IrcBus.global();
				const send = bus.send.bind(bus);
				const started = Promise.withResolvers<void>();
				const finish = Promise.withResolvers<void>();
				vi.spyOn(bus, "send").mockImplementation(async (msg, signal) => {
					started.resolve();
					await finish.promise;
					return send(msg, signal);
				});
				const job = worker
					? await worker.writePeer(manager, "Planner", "Scout", "question", { handle: true })
					: (
							await new WriteTool(plannerTools(child, manager)).execute("write", {
								path: "agent://Scout",
								content: "question",
							})
						).details?.message?.jobId;
				if (!job) throw new Error("Expected the send to return a queued job");
				await started.promise;
				register("Scout", realSession("Scout"));
				finish.resolve();
				await manager.waitForAll();
				expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
				expect({ status: manager.getJob(job)?.status, notices }).toEqual({
					status: "failed",
					notices: [[when === "after" ? "Middle" : "Root", job, true]],
				});
			}, 30_000);
		}
	}
});

describe("a refused result settles its delivery, and a message's notice goes on to the recorded parent", () => {
	for (const via of ["here", "on a worker"] as const) {
		for (const type of ["task", "message"] as const) {
			for (const kept of [true, false]) {
				it(`a ${type} the sender's name refuses ${via}, its row ${kept ? "kept" : "evicted at once"}`, async () => {
					const manager = new AsyncJobManager(kept ? {} : { retentionMs: 0 });
					cleanups.push(() => manager.dispose());
					const worker = via === "on a worker" ? await startBridgeWorker() : undefined;
					const parent = realSession("Parent");
					register("Parent", parent);
					const a = realSession("Planner", undefined, undefined, undefined, undefined, "Parent");
					register("Planner", a, { parentId: "Parent" });
					const notices: Array<[string, string, boolean]> = [];
					manager.registerDeliverySink(
						"Parent",
						(jobId, text, row) => {
							notices.push([jobId, text, row?.ownerInstanceId === parent.instanceId]);
						},
						{ instanceId: () => parent.instanceId },
					);
					// Another conversation holds the sender's name, with its own sink.
					const accepted: string[] = [];
					if (worker) {
						await worker.open("Planner", { parentId: "Parent" });
						await worker.registerPeerNoticeSink(manager, "Planner");
					} else {
						const b = realSession("Planner");
						register("Planner", b);
						manager.registerDeliverySink("Planner", jobId => void accepted.push(jobId), {
							instanceId: () => b.instanceId,
						});
					}
					expect(refInstanceId(registry.get("Planner"))).not.toBe(a.instanceId);
					const pending: boolean[] = [];
					cleanups.push(manager.onDeliverySettled(() => pending.push(manager.hasPendingDeliveries())));
					const id = manager.register(
						type,
						"failure",
						async () => {
							throw new Error("Scout refused delivery");
						},
						{
							ownerId: "Planner",
							ownerInstanceId: a.instanceId,
							...(type === "message" ? { messageFailureOwners: a.lineage, queued: true } : {}),
						},
					);
					await manager.waitForAll();
					expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
					const log = worker ? await worker.peerNoticeSinkLog() : { deliveries: accepted, reads: [] };
					// The worker's sink read its conversation: it refused on its own thread.
					if (worker) expect(log.reads.length).toBeGreaterThan(0);
					expect({
						held: manager.getJob(id) !== undefined,
						settledEmpty: pending.includes(false),
						pending: manager.hasPendingDeliveries(),
						taken: log.deliveries,
						notices,
					}).toEqual({
						held: kept,
						settledEmpty: true,
						pending: false,
						taken: [],
						notices: type === "message" ? [[id, "Scout refused delivery", true]] : [],
					});
				}, 30_000);
			}
		}
	}
});

describe("a sink that names no conversation", () => {
	it("takes no job bound to a conversation, and an unbound one as before", async () => {
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const taken: string[] = [];
		manager.registerDeliverySink("Planner", jobId => void taken.push(jobId));
		const bound = manager.publishCompleted(
			"task",
			"Scout",
			{ text: "bound" },
			{ id: "bg_bound", agentId: "Scout", ownerId: "Planner", ownerInstanceId: "a-conversation" },
		);
		const unbound = manager.publishCompleted(
			"task",
			"Scout",
			{ text: "unbound" },
			{ id: "bg_unbound", agentId: "Scout", ownerId: "Planner" },
		);
		expect(await manager.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
		expect({ taken, boundKept: inspectedResult(manager, bound)?.text }).toEqual({
			taken: [unbound],
			boundKept: "bound",
		});
	});
});

describe("a write's failure notice goes by the instances its sender recorded", () => {
	it("skips a parent whose sink now delivers into another conversation, and its root takes it", async () => {
		register("Root", realSession("Root"));
		const middle = realSession("Middle", "middle-1", undefined, undefined, undefined, "Root");
		register("Middle", middle, { parentId: "Root" });
		register("Scout", realSession("Scout"));
		const a = realSession("Planner", undefined, undefined, undefined, undefined, "Middle");
		register("Planner", a, { parentId: "Middle" });
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const notices: Array<[string, string]> = [];
		manager.registerDeliverySink(
			"Root",
			id => {
				notices.push(["Root", id]);
			},
			{ instanceId: () => registry.get("Root")?.session?.instanceId },
		);
		// Middle's sink names the conversation its session delivers into now: it moved on to another one (a /new).
		manager.registerDeliverySink(
			"Middle",
			id => {
				notices.push(["Middle", id]);
			},
			{ instanceId: () => "middle-2" },
		);
		vi.spyOn(IrcBus.global(), "send").mockImplementation(async message => ({
			to: message.to,
			outcome: "failed" as const,
			error: "Scout refused the message",
		}));
		const job = (
			await new WriteTool(plannerTools(a, manager)).execute("write", {
				path: "agent://Scout",
				content: "question",
			})
		).details?.message?.jobId;
		if (!job) throw new Error("Expected the send to return a queued job");
		await manager.waitForAll();
		await manager.drainDeliveries();
		expect({
			lineage: a.lineage.map(({ id, instanceId }) => [id, instanceId]),
			status: manager.getJob(job)?.status,
			notices,
		}).toEqual({
			lineage: [
				["Middle", "middle-1"],
				["Root", registry.get("Root")?.session?.instanceId],
			],
			status: "failed",
			notices: [["Root", job]],
		});
	});

	it("of a sender on a worker goes to its grandparent when its parent takes none", async () => {
		const worker = await startBridgeWorker();
		register("Grand", realSession("Grand"));
		register("ParentA", realSession("ParentA"), { parentId: "Grand" });
		register("Scout", realSession("Scout"));
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		await worker.open("Planner", { parentId: "ParentA" });
		const notices: string[] = [];
		manager.registerDeliverySink(
			"Grand",
			id => {
				notices.push(id);
			},
			{ instanceId: () => registry.get("Grand")?.session?.instanceId },
		);
		vi.spyOn(IrcBus.global(), "send").mockImplementation(async message => ({
			to: message.to,
			outcome: "failed" as const,
			error: "Scout refused the message",
		}));
		const job = await worker.writePeer(manager, "Planner", "Scout", "question", { handle: true });
		if (!job) throw new Error("Expected the send to return a queued job");
		await manager.waitForAll();
		await manager.drainDeliveries();
		expect({ status: manager.getJob(job)?.status, notices }).toEqual({ status: "failed", notices: [job] });
	}, 30_000);
});

describe("a failure notice its sender already acknowledged goes to no other owner when a worker's sink refuses it", () => {
	/**
	 * `Planner` sends from main and its name is held on a worker; the parent's sink names the parent's conversation.
	 * Returns the manager, the sender's tools, the worker and the notices the parent takes.
	 */
	async function senderOnMainNameOnWorker() {
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const worker = await startBridgeWorker();
		const parent = realSession("Parent");
		register("Parent", parent);
		const planner = realSession("Planner", undefined, undefined, manager, undefined, "Parent");
		register("Planner", planner, { parentId: "Parent" });
		const notices: Array<{ id: string; text: string; parentsConversation: boolean }> = [];
		manager.registerDeliverySink(
			"Parent",
			(id, text, row) => {
				notices.push({ id, text, parentsConversation: row?.ownerInstanceId === parent.instanceId });
			},
			{ instanceId: () => parent.instanceId },
		);
		return { manager, worker, planner, notices };
	}

	for (const mode of ["open", "snapshot", "snapshot-dispose", "snapshot-evict"] as const) {
		it(`a write's failure a wait recovered: ${mode}`, async () => {
			const { manager, worker, planner, notices } = await senderOnMainNameOnWorker();
			register("Scout", realSession("Scout"));
			await worker.open("Planner", { parentId: "Parent" });
			await worker.registerPeerNoticeSink(manager, "Planner");
			expect(refInstanceId(registry.get("Planner"))).not.toBe(planner.instanceId);
			const bus = IrcBus.global();
			const send = bus.send.bind(bus);
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => release.resolve());
			vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
				started.resolve();
				await release.promise;
				return send(message, signal);
			});
			const tools = plannerTools(planner, manager);
			const id = (
				await new WriteTool(tools).execute("write", {
					path: "agent://Scout",
					content: "question",
				})
			).details?.message?.jobId;
			if (!id) throw new Error("Expected the send to return a queued job");
			await started.promise;
			register("Scout", realSession("Scout"));
			release.resolve();
			await manager.waitForAll();
			const row = manager.getJob(id);
			if (!row) throw new Error("Expected the failed send's row");
			expect({ status: row.status, pending: manager.isDeliveryPending(id) }).toEqual({
				status: "failed",
				pending: true,
			});
			const viewed =
				mode === "open"
					? ""
					: buildJobResult(tools, manager, "wait", [row], [])
							.content.map(part => (part.type === "text" ? part.text : ""))
							.join("");
			const recovered = {
				seen: viewed.includes(REFUSED),
				acknowledged: manager.isDeliverySuppressed(id),
				consumed: manager.isJobResultConsumed(id),
			};
			if (mode === "snapshot-dispose") await planner.dispose();
			if (mode === "snapshot-evict") expect(manager.evictCompletedJobs({ ownerId: "Planner" })).toBe(1);
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			const log = await worker.peerNoticeSinkLog();
			expect({
				refusedOnWorker: log.reads.length > 0,
				takenOnWorker: log.deliveries.length,
				recovered,
				notices: notices.map(notice => [notice.id === id, notice.parentsConversation]),
			}).toEqual({
				refusedOnWorker: true,
				takenOnWorker: 0,
				recovered: { seen: mode !== "open", acknowledged: mode !== "open", consumed: mode !== "open" },
				notices: mode === "open" ? [[true, true]] : [],
			});
		}, 30_000);
	}

	// The `open` modes acknowledge nothing: eviction and dispose suppress the id but are no acknowledgement, so the
	// parent still takes the notice once when the sender's rows go while the worker's refusal is in flight. The
	// `acknowledged` mode acknowledges the id alone, with no claim: the eviction keeps that acknowledgement.
	const modes = [
		"open",
		"open-evict",
		"open-dispose",
		"consumed",
		"retired",
		"consumed-evict",
		"consumed-dispose",
		"acknowledged-evict",
	] as const;
	for (const mode of modes) {
		it(`a message job acknowledged while the worker's refusal is in flight: ${mode}`, async () => {
			const { manager, worker, planner, notices } = await senderOnMainNameOnWorker();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => release.resolve());
			const original = manager.registerDeliverySink.bind(manager);
			let refusal: unknown;
			vi.spyOn(manager, "registerDeliverySink").mockImplementation((owner, sink, options) =>
				original(
					owner,
					async (...args) => {
						const outcome = await sink(...args);
						refusal = outcome;
						entered.resolve();
						await release.promise;
						return outcome;
					},
					options,
				),
			);
			await worker.open("Planner", { parentId: "Parent" });
			await worker.registerPeerNoticeSink(manager, "Planner");
			expect(refInstanceId(registry.get("Planner"))).not.toBe(planner.instanceId);
			const id = manager.register(
				"message",
				"failure",
				async () => {
					throw new Error("Scout refused delivery");
				},
				{
					ownerId: "Planner",
					ownerInstanceId: planner.instanceId,
					messageFailureOwners: planner.lineage,
					queued: true,
				},
			);
			await manager.waitForAll();
			await entered.promise;
			expect({ status: manager.getJob(id)?.status, refusal }).toEqual({
				status: "failed",
				refusal: DELIVERY_REFUSED,
			});
			const consumed = mode.startsWith("consumed") ? manager.consumeJobResults([id]) : 0;
			if (mode.startsWith("acknowledged")) manager.acknowledgeDeliveries([id]);
			const acknowledged = { consumed, suppressed: manager.isDeliverySuppressed(id) };
			if (mode === "retired") manager.retireRegistrations(manager.getOwnedRegistrations("Planner"), "Planner");
			if (mode.endsWith("-evict")) expect(manager.evictCompletedJobs({ ownerId: "Planner" })).toBe(1);
			if (mode.endsWith("-dispose")) await planner.dispose();
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			const log = await worker.peerNoticeSinkLog();
			expect({
				refusedOnWorker: log.reads.length > 0,
				takenOnWorker: log.deliveries.length,
				acknowledged,
				notices: notices.map(notice => [notice.id === id, notice.text, notice.parentsConversation]),
			}).toEqual({
				refusedOnWorker: true,
				takenOnWorker: 0,
				acknowledged: {
					consumed: mode.startsWith("consumed") ? 1 : 0,
					suppressed: mode.startsWith("consumed") || mode.startsWith("acknowledged"),
				},
				notices: mode.startsWith("open") ? [[true, "Scout refused delivery", true]] : [],
			});
		}, 30_000);
	}
});

describe("a refused attempt takes no claim and keeps the row's full retention", () => {
	it("a message failure notice a worker refuses, with no later owner's sink, stays unclaimed on its row", async () => {
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const worker = await startBridgeWorker();
		const parent = realSession("Parent");
		register("Parent", parent);
		const planner = realSession("Planner", undefined, undefined, manager, undefined, "Parent");
		register("Planner", planner, { parentId: "Parent" });
		// No sink for Parent: once the worker's sink refuses, the route has no later owner that takes the notice.
		let refusal: unknown;
		const original = manager.registerDeliverySink.bind(manager);
		vi.spyOn(manager, "registerDeliverySink").mockImplementation((owner, sink, options) =>
			original(
				owner,
				async (...args) => {
					const outcome = await sink(...args);
					refusal = outcome;
					return outcome;
				},
				options,
			),
		);
		await worker.open("Planner", { parentId: "Parent" });
		await worker.registerPeerNoticeSink(manager, "Planner");
		expect(refInstanceId(registry.get("Planner"))).not.toBe(planner.instanceId);
		const id = manager.register(
			"message",
			"failure",
			async () => {
				throw new Error("Scout refused delivery");
			},
			{
				ownerId: "Planner",
				ownerInstanceId: planner.instanceId,
				messageFailureOwners: planner.lineage,
				queued: true,
			},
		);
		await manager.waitForAll();
		expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
		const log = await worker.peerNoticeSinkLog();
		expect({
			refusal,
			refusedOnWorker: log.reads.length > 0,
			takenOnWorker: log.deliveries.length,
			row: manager.getJob(id)?.status,
			consumed: manager.isJobResultConsumed(id),
			holder: manager.resultClaimHolder(id),
		}).toEqual({
			refusal: DELIVERY_REFUSED,
			refusedOnWorker: true,
			takenOnWorker: 0,
			row: "failed",
			consumed: false,
			holder: undefined,
		});
	}, 30_000);
});

/**
 * `Planner` sends from main and its name is held on a worker, whose sink refuses the sender's failure notice and is
 * held there until `release`; `Parent` takes the notice by a sink that names its conversation. Returns the manager,
 * the sender, the notices the parent takes, and the hold of the worker's refusal.
 */
async function refusalHeldOnWorker() {
	const manager = new AsyncJobManager({});
	cleanups.push(() => manager.dispose());
	const worker = await startBridgeWorker();
	const parent = realSession("Parent");
	register("Parent", parent);
	const planner = realSession("Planner", undefined, undefined, manager, undefined, "Parent");
	register("Planner", planner, { parentId: "Parent" });
	const notices: string[] = [];
	manager.registerDeliverySink(
		"Parent",
		id => {
			notices.push(id);
		},
		{ instanceId: () => parent.instanceId },
	);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	cleanups.push(() => release.resolve());
	const original = manager.registerDeliverySink.bind(manager);
	vi.spyOn(manager, "registerDeliverySink").mockImplementation((owner, sink, options) =>
		original(
			owner,
			async (...args) => {
				const outcome = await sink(...args);
				entered.resolve();
				await release.promise;
				return outcome;
			},
			options,
		),
	);
	await worker.open("Planner", { parentId: "Parent" });
	await worker.registerPeerNoticeSink(manager, "Planner");
	expect(refInstanceId(registry.get("Planner"))).not.toBe(planner.instanceId);
	const id = manager.register(
		"message",
		"failure",
		async () => {
			throw new Error("Scout refused delivery");
		},
		{
			ownerId: "Planner",
			ownerInstanceId: planner.instanceId,
			messageFailureOwners: planner.lineage,
			queued: true,
		},
	);
	await manager.waitForAll();
	await entered.promise;
	return { manager, worker, planner, id, notices, release };
}

describe("an eviction during a wait's watch is no acknowledgement", () => {
	// If this regresses, the explicit eviction suppresses the watched id before it defers the eviction to the end of
	// the watch: the worker's refusal then finds the id acknowledged, the wait's end does not queue the notice again,
	// and the deferred eviction takes the row with it. The parent never gets the notice.
	for (const mode of ["watch", "watch-evict", "watch-acknowledge-evict"] as const) {
		it(`a notice the wait did not take reaches the parent once: ${mode}`, async () => {
			const { manager, id, notices, release } = await refusalHeldOnWorker();
			manager.watchJobs([id]);
			if (mode === "watch-acknowledge-evict") manager.acknowledgeDeliveries([id]);
			const evicted = mode === "watch" ? 0 : manager.evictCompletedJobs({ ownerId: "Planner" });
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			const watched = { held: manager.getJob(id) !== undefined, notices: notices.length };
			manager.unwatchJobs([id]);
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			expect({ evicted, watched, row: manager.getJob(id) !== undefined, notices }).toEqual({
				// The row is held for the watch, and goes when it ends.
				evicted: 0,
				watched: { held: true, notices: 0 },
				row: mode === "watch",
				notices: mode === "watch-acknowledge-evict" ? [] : [id],
			});
		}, 30_000);
	}
});

describe("a wait that ends, with an eviction, before the worker's refusal returns", () => {
	// The other order of the rows above: the wait's end runs the eviction it held while the refused attempt is still in
	// flight, so the end queues nothing again and the delivery keeps the evicted row. If this regresses, the refusal
	// that returns after that sends the notice on to no one. With the wait's acknowledgement, nobody gets it.
	for (const mode of ["unwatch, then refusal", "acknowledge, unwatch, then refusal"] as const) {
		it(`the parent gets the notice once unless the wait acknowledged it: ${mode}`, async () => {
			const { manager, id, notices, release } = await refusalHeldOnWorker();
			manager.watchJobs([id]);
			if (mode === "acknowledge, unwatch, then refusal") manager.acknowledgeDeliveries([id]);
			const evicted = manager.evictCompletedJobs({ ownerId: "Planner" });
			const heldForWatch = manager.getJob(id) !== undefined;
			manager.unwatchJobs([id]);
			const rowAfterWatch = manager.getJob(id) !== undefined;
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			expect({ evicted, heldForWatch, rowAfterWatch, notices }).toEqual({
				evicted: 0,
				heldForWatch: true,
				rowAfterWatch: false,
				notices: mode === "acknowledge, unwatch, then refusal" ? [] : [id],
			});
		}, 30_000);
	}
});

/**
 * `Root`, `Parent` (spawned by `Root`) and the sender `Planner` (spawned by `Parent`), each a real session on one
 * manager. Planner's name is held on a worker, whose sink refuses Planner's failure notice and is held there until
 * `release`. Returns the sessions, the notice's job id, the owners each admission of the notice into a yield queue
 * went to, how each of those admissions' receipts settled (`outcomes`), the worker, and the hold. `afterReceipt` runs
 * once an owner's queue settled the notice's receipt, before that owner's sink returns.
 */
async function senderChainWithRefusalHeld(options: {
	retentionMs?: number;
	afterReceipt?: (owner: "Parent" | "Root") => Promise<void>;
}) {
	const manager = new AsyncJobManager(options.retentionMs !== undefined ? { retentionMs: options.retentionMs } : {});
	cleanups.push(() => manager.dispose());
	const worker = await startBridgeWorker();
	const root = realSession("Root", undefined, undefined, manager);
	register("Root", root);
	const parent = realSession("Parent", undefined, undefined, manager, undefined, "Root");
	register("Parent", parent, { parentId: "Root" });
	const planner = realSession("Planner", undefined, undefined, manager, undefined, "Parent");
	register("Planner", planner, { parentId: "Parent" });
	const admissions: string[] = [];
	const outcomes: string[] = [];
	for (const [name, session] of [
		["Parent", parent],
		["Root", root],
	] as const) {
		const queue = session.yieldQueue;
		const enqueue = queue.enqueueWithReceipt.bind(queue);
		vi.spyOn(queue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
			if (kind !== "async-result") return await enqueue(kind, entry);
			admissions.push(name);
			try {
				await enqueue(kind, entry);
			} catch (error) {
				outcomes.push(`${name}:rejected`);
				throw error;
			}
			outcomes.push(`${name}:resolved`);
			await options.afterReceipt?.(name);
		});
	}
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	cleanups.push(() => release.resolve());
	const original = manager.registerDeliverySink.bind(manager);
	vi.spyOn(manager, "registerDeliverySink").mockImplementation((owner, sink, options) =>
		original(
			owner,
			async (...args) => {
				const outcome = await sink(...args);
				if (owner === "Planner") {
					entered.resolve();
					await release.promise;
				}
				return outcome;
			},
			options,
		),
	);
	await worker.open("Planner", { parentId: "Parent" });
	await worker.registerPeerNoticeSink(manager, "Planner");
	expect(refInstanceId(registry.get("Planner"))).not.toBe(planner.instanceId);
	const id = manager.register(
		"message",
		"failure",
		async () => {
			throw new Error("Scout refused delivery");
		},
		{
			ownerId: "Planner",
			ownerInstanceId: planner.instanceId,
			messageFailureOwners: planner.lineage,
			queued: true,
		},
	);
	// Read while the row is live: with zero retention it goes once the job fails.
	const registration = manager.getJob(id)?.registration;
	await manager.waitForAll();
	await entered.promise;
	return { manager, worker, root, parent, planner, id, registration, admissions, outcomes, release };
}

/** Whether each message in `session`'s transcript that carries the refused notice names job `id`. */
function refusedNotices(session: AgentSession, id: string): boolean[] {
	return session.agent.state.messages
		.filter(message => JSON.stringify(message).includes("Scout refused delivery"))
		.map(message => JSON.stringify(message).includes(id));
}

describe("a dispose hands on the notice a delivery keeps after its row's eviction", () => {
	// If this regresses, a cancel for the sender's name (its dispose, `/new`) scans only the live rows: a notice whose
	// row an eviction took while the worker's refusal was in flight stays bound to the disposed owner, the retirement
	// that follows the cancel takes it, and no ancestor gets it. A direct retirement still drops the notice.
	const rows = [
		{ steps: ["dispose"], want: "Parent" },
		{ steps: ["evict", "dispose"], want: "Parent" },
		{ steps: ["dispose"], retentionMs: 0, want: "Parent" },
		{ steps: ["evict", "dispose", "dispose parent"], want: "Root" },
		{ steps: ["dispose", "evict", "dispose parent"], want: "Root" },
		{ steps: ["dispose", "evict", "/new parent"], want: "Root" },
		{ steps: ["evict", "retire"], want: "none" },
		{ steps: ["dispose", "evict", "retire"], want: "none" },
		{ steps: ["acknowledge", "evict", "dispose"], want: "none" },
	] as const;
	for (const row of rows) {
		const retention = "retentionMs" in row ? `, retention ${row.retentionMs}` : "";
		it(`${row.steps.join(", ")}${retention}: the notice goes to ${row.want}`, async () => {
			const { manager, worker, root, parent, planner, id, admissions, release } = await senderChainWithRefusalHeld(
				"retentionMs" in row ? { retentionMs: row.retentionMs } : {},
			);
			for (const step of row.steps) {
				if (step === "dispose") await planner.dispose();
				if (step === "dispose parent") await parent.dispose();
				if (step === "/new parent") expect(await parent.newSession()).toBe(true);
				if (step === "evict") expect(manager.evictCompletedJobs()).toBe(1);
				if (step === "acknowledge") manager.acknowledgeDeliveries([id]);
				if (step === "retire") {
					// The owner that holds the notice now retires its registrations directly.
					const owner = ["Planner", "Parent", "Root"].find(name =>
						manager.getOwnedRegistrations(name).some(ref => ref.id === id),
					);
					if (!owner) throw new Error("Expected an owner to hold the notice");
					manager.retireRegistrations(manager.getOwnedRegistrations(owner), owner);
				}
			}
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_500 })).toBe(true);
			const parentLive = !row.steps.some(step => step === "dispose parent");
			await Promise.all([root.settleAsyncWork(), ...(parentLive ? [parent.settleAsyncWork()] : [])]);
			await Promise.all([root.waitForIdle(), parent.waitForIdle()]);
			const log = await worker.peerNoticeSinkLog();
			expect({
				takenOnWorker: log.deliveries.length,
				pending: manager.isDeliveryPending(id),
				admissions,
				transcripts: { Parent: refusedNotices(parent, id), Root: refusedNotices(root, id) },
			}).toEqual({
				takenOnWorker: 0,
				pending: false,
				admissions: row.want === "none" ? [] : [row.want],
				transcripts: { Parent: row.want === "Parent" ? [true] : [], Root: row.want === "Root" ? [true] : [] },
			});
		}, 30_000);
	}
});

describe("a closing session refuses a message's notice it did not put in its transcript", () => {
	// If this regresses, the sink of a session whose dispose has begun, still registered, returns as if it took the
	// notice: the manager counts it delivered, and no transcript records it.
	for (const mode of ["begun", "started with the release"] as const) {
		it(`the parent's dispose ${mode} as the sender's name refuses on a worker: the root takes the notice`, async () => {
			const { manager, worker, root, parent, id, admissions, release } = await senderChainWithRefusalHeld({});
			if (mode === "begun") parent.beginDispose();
			release.resolve();
			const disposed = parent.dispose();
			expect(await manager.drainDeliveries({ timeoutMs: 3_500 })).toBe(true);
			await disposed;
			await root.settleAsyncWork();
			await root.waitForIdle();
			const log = await worker.peerNoticeSinkLog();
			expect({
				takenOnWorker: log.deliveries.length,
				pending: manager.isDeliveryPending(id),
				admissions,
				root: refusedNotices(root, id),
			}).toEqual({ takenOnWorker: 0, pending: false, admissions: ["Root"], root: [true] });
		}, 30_000);
	}

	it("the sender's own dispose has begun as its notice settles: the parent takes the notice", async () => {
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const parent = realSession("Parent", undefined, undefined, manager);
		register("Parent", parent);
		const planner = realSession("Planner", undefined, undefined, manager, undefined, "Parent");
		register("Planner", planner, { parentId: "Parent" });
		const fail = Promise.withResolvers<void>();
		cleanups.push(() => fail.resolve());
		const id = manager.register(
			"message",
			"failure",
			async () => {
				await fail.promise;
				throw new Error("Scout refused delivery");
			},
			{
				ownerId: "Planner",
				ownerInstanceId: planner.instanceId,
				messageFailureOwners: planner.lineage,
				queued: true,
			},
		);
		planner.beginDispose();
		fail.resolve();
		await manager.waitForAll();
		expect(await manager.drainDeliveries({ timeoutMs: 3_500 })).toBe(true);
		await planner.dispose();
		await parent.settleAsyncWork();
		await parent.waitForIdle();
		expect({
			pending: manager.isDeliveryPending(id),
			parent: refusedNotices(parent, id),
			sender: refusedNotices(planner, id),
		}).toEqual({ pending: false, parent: [true], sender: [] });
	}, 30_000);
});

describe("a notice's delivery claim holds for good only once the notice is in the transcript", () => {
	// If this regresses, a dispose that comes while the parent's injection holds the notice's claim, before the notice
	// reached the parent's transcript (its turn waits for the extensions the startup deferred), reads the claim as
	// consumed: the notice is not handed on, the retirement that follows takes it, and the root never gets it. With
	// zero retention the row is gone once the job fails, and the delivery alone carries the notice: the parent's sink
	// must refuse it as the dispose discards it, since a sink that threw would leave nothing to retry it.
	const rows = [
		{ steps: [], want: "Parent" },
		{ steps: ["dispose parent"], want: "Root" },
		{ steps: ["evict", "dispose parent"], want: "Root" },
		{ senderFirst: true, steps: ["dispose parent"], want: "Root" },
		{ retentionMs: 0, steps: ["dispose parent"], want: "Root" },
		{ steps: ["retire", "dispose parent"], want: "none" },
	] as const;
	for (const row of rows) {
		const retention = "retentionMs" in row ? "with zero retention, " : "";
		const sender = "senderFirst" in row ? "the sender disposed, then " : "";
		const steps = row.steps.length > 0 ? row.steps.join(", ") : "nothing";
		it(`${retention}${sender}${steps} while the parent's injection holds the claim: the notice goes to ${row.want}`, async () => {
			const chain = await senderChainWithRefusalHeld("retentionMs" in row ? { retentionMs: row.retentionMs } : {});
			const { manager, worker, root, parent, planner, id, registration, admissions, release } = chain;
			const loading = Promise.withResolvers<void>();
			const load = Promise.withResolvers<void>();
			cleanups.push(() => load.resolve());
			parent.setDeferredExtensionLoader(async () => {
				loading.resolve();
				await load.promise;
			});
			if ("senderFirst" in row) await planner.dispose();
			release.resolve();
			await loading.promise;
			const claimed = { holder: manager.resultClaimHolder(id, registration), parent: refusedNotices(parent, id) };
			for (const step of row.steps) {
				if (step === "dispose parent") await parent.dispose();
				if (step === "evict") expect(manager.evictCompletedJobs()).toBe(1);
				if (step === "retire") manager.retireRegistrations(manager.getOwnedRegistrations("Parent"), "Parent");
			}
			load.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_500 })).toBe(true);
			const parentLive = !row.steps.some(step => step === "dispose parent");
			await Promise.all([root.settleAsyncWork(), ...(parentLive ? [parent.settleAsyncWork()] : [])]);
			await Promise.all([root.waitForIdle(), parent.waitForIdle()]);
			const log = await worker.peerNoticeSinkLog();
			expect({
				claimed,
				takenOnWorker: log.deliveries.length,
				pending: manager.isDeliveryPending(id),
				admissions,
				transcripts: { Parent: refusedNotices(parent, id), Root: refusedNotices(root, id) },
			}).toEqual({
				// The parent's injection took the claim, and its transcript does not hold the notice yet.
				claimed: { holder: "delivered", parent: [] },
				takenOnWorker: 0,
				pending: false,
				admissions: row.want === "Root" ? ["Parent", "Root"] : ["Parent"],
				transcripts: { Parent: row.want === "Parent" ? [true] : [], Root: row.want === "Root" ? [true] : [] },
			});
		}, 30_000);
	}

	for (const evict of [false, true]) {
		it(`a notice already in the parent's transcript goes to no one else when the parent disposes (evicted: ${evict})`, async () => {
			// The control of the rows above: the parent's sink holds the attempt after the notice is in its transcript, so
			// the dispose hands the notice on while the attempt is in flight; the attempt took it, and nobody else does.
			const committed = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			cleanups.push(() => finish.resolve());
			const { manager, worker, root, parent, id, admissions, release } = await senderChainWithRefusalHeld({
				afterReceipt: async owner => {
					if (owner !== "Parent") return;
					committed.resolve();
					await finish.promise;
				},
			});
			// The notice is in the parent's transcript once the message that carries it ends there.
			const recorded = Promise.withResolvers<void>();
			cleanups.push(
				parent.subscribe(event => {
					if (event.type === "message_end" && JSON.stringify(event.message).includes(id)) recorded.resolve();
				}),
			);
			release.resolve();
			await Promise.all([committed.promise, recorded.promise]);
			const before = refusedNotices(parent, id);
			if (evict) expect(manager.evictCompletedJobs()).toBe(1);
			await parent.dispose();
			finish.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_500 })).toBe(true);
			await root.settleAsyncWork();
			await root.waitForIdle();
			const log = await worker.peerNoticeSinkLog();
			// No other route takes the result again: the parent's attempt holds its claim.
			const claimAgain = (instanceId: string): boolean => {
				const claim = manager.claimResult(
					{ id, registration: undefined },
					{ route: "snapshot", instanceId, holdsEntry: undefined },
				);
				return claim.won;
			};
			expect({
				before,
				takenOnWorker: log.deliveries.length,
				pending: manager.isDeliveryPending(id),
				admissions,
				root: refusedNotices(root, id),
				claimedAgain: evict ? [] : [claimAgain(root.instanceId), claimAgain(parent.instanceId)],
			}).toEqual({
				before: [true],
				takenOnWorker: 0,
				pending: false,
				admissions: ["Parent"],
				root: [],
				claimedAgain: evict ? [] : [false, false],
			});
		}, 30_000);
	}
});

describe("a cancel for the parent's name while its injection holds the claim", () => {
	// A cancel hands the notice on while the parent's attempt is in flight. Whatever the cancel (the executor's reap of
	// a live parent, `/new`, a dispose), exactly one owner's receipt resolves: the notice lands in exactly one
	// transcript. If this regresses, the notice lands in none, or in two.
	const rows = [
		{ step: "reap parent (live)", want: "Parent" },
		{ step: "/new parent", want: "any" },
		{ step: "evict, reap parent (live)", want: "Parent" },
		{ step: "dispose parent", want: "Root" },
	] as const;
	for (const row of rows) {
		it(`${row.step} while the parent's injection holds the claim: exactly one receipt resolves`, async () => {
			const { manager, worker, root, parent, id, registration, outcomes, release } =
				await senderChainWithRefusalHeld({});
			const loading = Promise.withResolvers<void>();
			const load = Promise.withResolvers<void>();
			cleanups.push(() => load.resolve());
			parent.setDeferredExtensionLoader(async () => {
				loading.resolve();
				await load.promise;
			});
			release.resolve();
			await loading.promise;
			const claimed = manager.resultClaimHolder(id, registration);
			let renewed: Promise<boolean> | undefined;
			if (row.step === "reap parent (live)" || row.step === "evict, reap parent (live)") {
				if (row.step === "evict, reap parent (live)") expect(manager.evictCompletedJobs()).toBe(1);
				const reap = await manager.cancelAndReapOwnerJobs("Parent", Date.now() + 1_000, new Error("reap"));
				expect(reap.settled).toBe(true);
			}
			if (row.step === "dispose parent") await parent.dispose();
			if (row.step === "/new parent") {
				const before = parent.instanceId;
				renewed = parent.newSession();
				// The /new has begun once the parent names its new conversation; its cancel for the name comes at its
				// commit, before or after the parent's turn is let go below.
				while (parent.instanceId === before) {
					const turned = Promise.withResolvers<void>();
					setImmediate(turned.resolve);
					await turned.promise;
				}
			}
			load.resolve();
			if (renewed) expect(await renewed).toBe(true);
			expect(await manager.drainDeliveries({ timeoutMs: 3_500 })).toBe(true);
			const parentLive = row.step !== "dispose parent";
			await Promise.all([root.settleAsyncWork(), ...(parentLive ? [parent.settleAsyncWork()] : [])]);
			await Promise.all([root.waitForIdle(), parent.waitForIdle()]);
			const log = await worker.peerNoticeSinkLog();
			const resolved = outcomes.filter(outcome => outcome.endsWith(":resolved"));
			expect({
				claimed,
				takenOnWorker: log.deliveries.length,
				pending: manager.isDeliveryPending(id),
				resolvedCount: resolved.length,
				...(row.want === "any" ? {} : { resolved }),
				root: row.want === "any" ? undefined : refusedNotices(root, id),
			}).toEqual({
				claimed: "delivered",
				takenOnWorker: 0,
				pending: false,
				resolvedCount: 1,
				...(row.want === "any" ? {} : { resolved: [`${row.want}:resolved`] }),
				root: row.want === "Root" ? [true] : row.want === "Parent" ? [] : undefined,
			});
		}, 30_000);
	}
});

/** The failure text of {@link failureDuringFormatting}'s message: long enough that its sink spills it to an artifact. */
const formattedFailure = "async IRC failure before a receipt";

/** How many messages in `session`'s transcript carry the failure notice of {@link failureDuringFormatting}. */
function formattedNotices(session: AgentSession): number {
	return session.agent.state.messages.filter(message => JSON.stringify(message).includes(formattedFailure)).length;
}

/**
 * `Root` and the sender `Sender` (spawned by `Root`, on a transcript file), each a real session on one manager. A
 * message from `Sender` fails, and `Sender`'s sink holds the failure notice while it formats it (the notice spills to
 * an artifact) until `finishFormatting`. `settled` resolves once a delivery attempt settled. With `holdReturn`, the
 * attempt is held again once `Sender`'s sink returned, until `releaseReturn`; `returned` resolves with what it returned.
 * With zero `retentionMs`, the row is gone once the message fails, and the delivery alone carries the notice.
 */
async function failureDuringFormatting(options: { holdReturn?: boolean; retentionMs?: number } = {}) {
	const manager = new AsyncJobManager(options.retentionMs !== undefined ? { retentionMs: options.retentionMs } : {});
	cleanups.push(() => manager.dispose());
	const tmp = TempDir.createSync("@omp-irc-notice-formatting-");
	cleanups.push(() => tmp.removeSync());
	const returned = Promise.withResolvers<unknown>();
	const releaseReturn = Promise.withResolvers<void>();
	cleanups.push(() => releaseReturn.resolve());
	if (options.holdReturn) {
		const original = manager.registerDeliverySink.bind(manager);
		vi.spyOn(manager, "registerDeliverySink").mockImplementation((owner, sink, sinkOptions) =>
			original(
				owner,
				async (...args) => {
					const outcome = await sink(...args);
					if (owner === "Sender") {
						returned.resolve(outcome);
						await releaseReturn.promise;
					}
					return outcome;
				},
				sinkOptions,
			),
		);
	}
	const root = realSession("Root", undefined, undefined, manager);
	register("Root", root);
	const owner = realSession(
		"Sender",
		undefined,
		SessionManager.create(tmp.path(), tmp.path()),
		manager,
		undefined,
		"Root",
	);
	register("Sender", owner, { parentId: "Root" });
	const formatting = Promise.withResolvers<void>();
	const finishFormatting = Promise.withResolvers<void>();
	const settled = Promise.withResolvers<void>();
	cleanups.push(() => finishFormatting.resolve());
	cleanups.push(manager.onDeliverySettled(() => settled.resolve()));
	const allocate = owner.sessionManager.allocateArtifactPath.bind(owner.sessionManager);
	vi.spyOn(owner.sessionManager, "allocateArtifactPath").mockImplementationOnce(async (...args) => {
		formatting.resolve();
		await finishFormatting.promise;
		return await allocate(...args);
	});
	const id = manager.register(
		"message",
		"failure",
		async () => {
			throw new Error(`${formattedFailure}${"z".repeat(32_768)}`);
		},
		{ ownerId: "Sender", ownerInstanceId: owner.instanceId, messageFailureOwners: owner.lineage, queued: true },
	);
	await formatting.promise;
	expect(manager.getJob(id)?.status).toBe(options.retentionMs === 0 ? undefined : "failed");
	expect(manager.isDeliveryPending(id)).toBe(true);
	expect([formattedNotices(owner), formattedNotices(root)]).toEqual([0, 0]);
	return { manager, tmp, root, owner, id, finishFormatting, settled, returned, releaseReturn };
}

/** Let every queued delivery settle, then both sessions' turns: the notices are in their transcripts then. */
async function settleNotices(manager: AsyncJobManager, ...sessions: AgentSession[]): Promise<void> {
	expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
	await Promise.all(sessions.map(session => session.settleAsyncWork()));
	await Promise.all(sessions.map(session => session.waitForIdle()));
}

describe("a watch's suppression is no delivery", () => {
	// If this regresses, a wait that starts while the sender's sink formats the notice makes the sink return as if it
	// took the notice: the manager records the claim as delivered, the wait's end queues nothing again, and no
	// transcript gets the notice. An acknowledgement still takes it.
	for (const mode of ["unwatched", "interrupted", "acknowledged"] as const) {
		it(`a wait that starts as the sender's sink formats the notice: ${mode}`, async () => {
			const { manager, root, owner, id, finishFormatting, settled } = await failureDuringFormatting();
			if (mode !== "unwatched") {
				expect(manager.watchJobs([id])).toBe(1);
				if (mode === "acknowledged") manager.acknowledgeDeliveries([id]);
				// Held for the watch.
				expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(0);
			}
			finishFormatting.resolve();
			await settled.promise;
			const claimBeforeUnwatch = manager.resultClaimHolder(id, manager.getJob(id)?.registration);
			if (mode !== "unwatched") expect(manager.unwatchJobs([id])).toBe(1);
			await settleNotices(manager, owner, root);
			expect({ sender: formattedNotices(owner), ancestor: formattedNotices(root), claimBeforeUnwatch }).toEqual({
				sender: mode === "acknowledged" ? 0 : 1,
				ancestor: 0,
				// The acknowledgement took the notice; the watch alone did not.
				claimBeforeUnwatch: mode === "interrupted" ? undefined : "delivered",
			});
		}, 20_000);
	}

	for (const evict of [false, true]) {
		it(`the wait ends after the sender's sink withheld the notice, before its attempt settles (evicted: ${evict})`, async () => {
			// The wait's end finds the attempt in flight and queues nothing again; the attempt that withheld the notice
			// sends it again as it settles, also when the end ran the eviction it held.
			const { manager, root, owner, id, finishFormatting, returned, releaseReturn } = await failureDuringFormatting({
				holdReturn: true,
			});
			expect(manager.watchJobs([id])).toBe(1);
			if (evict) expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(0);
			finishFormatting.resolve();
			const outcome = await returned.promise;
			expect(manager.unwatchJobs([id])).toBe(1);
			const row = manager.getJob(id) !== undefined;
			releaseReturn.resolve();
			await settleNotices(manager, owner, root);
			expect({ outcome, row, sender: formattedNotices(owner), ancestor: formattedNotices(root) }).toEqual({
				// The sink withheld it (`DELIVERY_WITHHELD`).
				outcome: "withheld",
				row: !evict,
				sender: 1,
				ancestor: 0,
			});
		}, 20_000);
	}
});

describe("a switch hands on a notice its owner did not take", () => {
	// If this regresses, a switch to another saved session retires the work it captured with the notice the sender's
	// sink still holds: the sink returns as if the notice were taken, and neither the sender nor its ancestor gets it.
	// A `/new` hands the notice on; a direct retirement drops it.
	const rows = [
		{ step: "new session", want: "Root" },
		{ step: "switch session", want: "Root" },
		{ step: "switch session", retentionMs: 0, want: "Root" },
		{ step: "direct retirement", want: "none" },
	] as const;
	for (const row of rows) {
		const retention = "retentionMs" in row ? ", zero retention" : "";
		it(`the sender's sink holds the notice as its owner leaves: ${row.step}${retention}`, async () => {
			const { manager, tmp, root, owner, id, finishFormatting, settled } = await failureDuringFormatting(
				"retentionMs" in row ? { retentionMs: row.retentionMs } : {},
			);
			const before = owner.instanceId;
			if (row.step === "switch session") {
				const target = SessionManager.createEmptySessionFile(tmp.path());
				expect(await owner.switchSession(target)).toBe(true);
				expect(owner.sessionManager.getSessionFile()).toBe(target);
			}
			if (row.step === "new session") expect(await owner.newSession()).toBe(true);
			if (row.step === "direct retirement") {
				manager.retireRegistrations(manager.getOwnedRegistrations("Sender"), "Sender");
			}
			expect(owner.instanceId === before).toBe(row.step === "direct retirement");
			finishFormatting.resolve();
			// The sender's attempt settles first: a drain does not wait for one of a retired registration.
			await settled.promise;
			await settleNotices(manager, owner, root);
			expect({
				sender: formattedNotices(owner),
				ancestor: formattedNotices(root),
				pending: manager.isDeliveryPending(id),
				owner: manager.getJob(id)?.ownerId,
			}).toEqual({
				sender: 0,
				ancestor: row.want === "Root" ? 1 : 0,
				pending: false,
				owner: row.want === "Root" && !("retentionMs" in row) ? "Root" : undefined,
			});
		}, 20_000);
	}

	it("the switch's own transition holds the notice until its commit: the root takes it once", async () => {
		// The sender's sink holds the notice while the switch is under way: nothing goes to the root's sink or into the
		// sender's queue before the commit, which hands the notice on; the sender's sink refuses it then, and the root
		// takes it once. Without the wait, the sender's sink refuses the notice while the switch is still open, and
		// the root's attempt holds it as the switch commits.
		const { manager, tmp, root, owner, id, finishFormatting } = await failureDuringFormatting();
		const asked: string[] = [];
		const owned = manager.getOwnedRegistrations.bind(manager);
		vi.spyOn(manager, "getOwnedRegistrations").mockImplementation(ownerId => {
			asked.push(ownerId);
			return owned(ownerId);
		});
		const switching = Promise.withResolvers<void>();
		const commit = Promise.withResolvers<void>();
		cleanups.push(() => commit.resolve());
		const refresh = owner.refreshBaseSystemPrompt.bind(owner);
		vi.spyOn(owner, "refreshBaseSystemPrompt").mockImplementation(async (...args) => {
			switching.resolve();
			await commit.promise;
			return await refresh(...args);
		});
		const rootFormatting = Promise.withResolvers<void>();
		const rootFinish = Promise.withResolvers<void>();
		cleanups.push(() => rootFinish.resolve());
		const queuedAtSender = Promise.withResolvers<void>();
		const enqueue = owner.yieldQueue.enqueueWithReceipt.bind(owner.yieldQueue);
		vi.spyOn(owner.yieldQueue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
			if (kind === "async-result") queuedAtSender.resolve();
			return await enqueue(kind, entry);
		});
		const allocate = root.sessionManager.allocateArtifactPath.bind(root.sessionManager);
		vi.spyOn(root.sessionManager, "allocateArtifactPath").mockImplementationOnce(async (...args) => {
			rootFormatting.resolve();
			await rootFinish.promise;
			return await allocate(...args);
		});
		const switched = owner.switchSession(SessionManager.createEmptySessionFile(tmp.path()));
		await switching.promise;
		// The switch took the sender's work before this hold, to retire it at its commit.
		expect(asked).toContain("Sender");
		finishFormatting.resolve();
		// The absence of a delivery while the switch is open has no signal to await: the bound below is the one wait
		// here, and a regression resolves it at once with "root" or "sender" instead.
		const first = await Promise.race([
			rootFormatting.promise.then(() => "root"),
			queuedAtSender.promise.then(() => "sender"),
			Bun.sleep(1_000).then(() => "held"),
		]);
		commit.resolve();
		expect(await switched).toBe(true);
		rootFinish.resolve();
		await settleNotices(manager, owner, root);
		expect({
			first,
			sender: formattedNotices(owner),
			ancestor: formattedNotices(root),
			pending: manager.isDeliveryPending(id),
			owner: manager.getJob(id)?.ownerId,
		}).toEqual({ first: "held", sender: 0, ancestor: 1, pending: false, owner: "Root" });
	}, 20_000);
});

describe("a worker's disconnect before its receipt refuses the notice", () => {
	// If this regresses, a worker link that closes while the sender's sink on it holds the notice makes the attempt
	// throw: the manager retries it only while retention keeps the result, and with zero retention the notice goes to
	// no one. A sink that returned its receipt took the notice, and nobody else gets it.
	const rows = [
		{ retentionMs: 60_000, step: "disconnect" },
		{ retentionMs: 0, step: "disconnect" },
		{ retentionMs: 0, step: "receipt" },
	] as const;
	for (const row of rows) {
		it(`the sender's sink on a worker holds the notice, then: ${row.step} (retention ${row.retentionMs})`, async () => {
			const manager = new AsyncJobManager({ retentionMs: row.retentionMs });
			cleanups.push(() => manager.dispose());
			const root = realSession("Root", undefined, undefined, manager);
			register("Root", root);
			const connected = Promise.withResolvers<AgentsProbe>();
			const probeService: ThreadService = {
				name: "agents-probe",
				globals: (): AgentsProbeGlobals => ({ ready: received => connected.resolve(received) }),
			};
			const worker = new SubagentWorker({
				entry: new URL("./fixtures/agents-bridge-worker.ts", import.meta.url),
				services: [identityThreadService, agentsThreadService, asyncJobsThreadService, probeService],
				initTimeoutMs: 20_000,
			});
			cleanups.push(async () => {
				worker.terminate("test end");
				await worker.ended;
			});
			await worker.ready;
			const peer = await connected.promise;
			await peer.open("Sender", { parentId: "Root" });
			const entered = Promise.withResolvers<void>();
			const receipt = Promise.withResolvers<void>();
			cleanups.push(() => receipt.resolve());
			await peer.registerPeerNoticeSink(manager, "Sender", async () => {
				entered.resolve();
				await receipt.promise;
			});
			const id = manager.register(
				"message",
				"failure",
				async () => {
					throw new Error(formattedFailure);
				},
				{
					ownerId: "Sender",
					ownerInstanceId: refInstanceId(registry.get("Sender")),
					messageFailureOwners: [{ id: "Root", instanceId: root.instanceId }],
					queued: true,
				},
			);
			await entered.promise;
			const held = { pending: manager.isDeliveryPending(id), taken: (await peer.peerNoticeSinkLog()).deliveries };
			if (row.step === "disconnect") {
				worker.terminate("the link closes before the receipt");
				await worker.ended;
			} else {
				receipt.resolve();
			}
			await settleNotices(manager, root);
			const taken = row.step === "receipt" ? (await peer.peerNoticeSinkLog()).deliveries : [];
			expect({ held, taken, pending: manager.isDeliveryPending(id), root: formattedNotices(root) }).toEqual({
				held: { pending: true, taken: [] },
				taken: row.step === "receipt" ? [id] : [],
				pending: false,
				root: row.step === "receipt" ? 0 : 1,
			});
		}, 30_000);
	}
});

/**
 * `Root` and the sender `Sender` (spawned by `Root`, on a transcript file), each a real session on `manager`. `Sender`'s
 * next switch to another saved session holds in its prompt refresh, once it took the work it owns, until `end`:
 * `end("commit")` lets it commit, `end("roll back")` makes its next storage read fail, so it rolls back before its
 * commit and the sender runs on in its original conversation. `open()` starts that switch and returns once it holds,
 * with the switch's outcome in `switched` (wrapped: an async function that returned the promise itself would wait
 * for the switch's end).
 */
function senderWithHeldSwitch(manager: AsyncJobManager) {
	const tmp = TempDir.createSync("@omp-irc-open-switch-");
	cleanups.push(() => tmp.removeSync());
	const root = realSession("Root", undefined, undefined, manager);
	register("Root", root);
	const owner = realSession(
		"Sender",
		undefined,
		SessionManager.create(tmp.path(), tmp.path()),
		manager,
		undefined,
		"Root",
	);
	register("Sender", owner, { parentId: "Root" });
	const switching = Promise.withResolvers<void>();
	const release = Promise.withResolvers<"commit" | "roll back">();
	cleanups.push(() => release.resolve("roll back"));
	const refresh = owner.refreshBaseSystemPrompt.bind(owner);
	vi.spyOn(owner, "refreshBaseSystemPrompt").mockImplementationOnce(async (...args) => {
		switching.resolve();
		if ((await release.promise) === "commit") return await refresh(...args);
		vi.spyOn(owner.sessionManager, "getStorage").mockImplementationOnce(() => {
			throw new Error("reject the staged switch");
		});
	});
	const open = async () => {
		const switched = owner.switchSession(SessionManager.createEmptySessionFile(tmp.path())).then(
			committed => ({ committed }),
			(error: unknown) => ({ error: String(error) }),
		);
		await switching.promise;
		return { switched };
	};
	return { tmp, root, owner, open, end: (how: "commit" | "roll back") => release.resolve(how) };
}

describe("an open switch decides nothing about a notice until it ends", () => {
	// If this regresses, the id a switch installs while it is still open reads as "the sender left": the notice goes to
	// the ancestor at once, and a switch that then rolls back leaves its sender, which runs on in its original
	// conversation, without its own notice. A switch that commits hands the notice to the ancestor once.
	for (const when of ["started", "formatting"] as const) {
		for (const how of ["roll back", "commit"] as const) {
			it(`the sender's notice ${when === "started" ? "fails" : "is formatted"} while its switch is open, which then: ${how}`, async () => {
				const manager = new AsyncJobManager({});
				cleanups.push(() => manager.dispose());
				const { root, owner, open, end } = senderWithHeldSwitch(manager);
				const originalInstance = owner.instanceId;
				const lineage = owner.lineage;
				const settled = Promise.withResolvers<void>();
				cleanups.push(manager.onDeliverySettled(() => settled.resolve()));
				const fail = () =>
					manager.register(
						"message",
						"failure",
						async () => {
							throw new Error(`${formattedFailure}${"z".repeat(32_768)}`);
						},
						{ ownerId: "Sender", ownerInstanceId: originalInstance, messageFailureOwners: lineage, queued: true },
					);
				// `formatting`: the attempt started before the switch, and the sender's sink formats the notice as it opens.
				const formatting = Promise.withResolvers<void>();
				const finishFormatting = Promise.withResolvers<void>();
				cleanups.push(() => finishFormatting.resolve());
				let id: string | undefined;
				if (when === "formatting") {
					const allocate = owner.sessionManager.allocateArtifactPath.bind(owner.sessionManager);
					vi.spyOn(owner.sessionManager, "allocateArtifactPath").mockImplementationOnce(async (...args) => {
						formatting.resolve();
						await finishFormatting.promise;
						return await allocate(...args);
					});
					id = fail();
					await formatting.promise;
				}
				const { switched } = await open();
				// `started`: the message fails, and its delivery attempt starts, while the switch is open.
				if (when === "started") id = fail();
				else finishFormatting.resolve();
				// Nothing may settle while the switch is open, and nothing signals that it did not: a bounded wait, which a
				// regression ends at once.
				await Promise.race([settled.promise, Bun.sleep(1_000)]);
				const duringSwitch = { sender: formattedNotices(owner), ancestor: formattedNotices(root) };
				end(how);
				const outcome = await switched;
				await settleNotices(manager, owner, root);
				expect({
					outcome,
					restored: owner.instanceId === originalInstance,
					duringSwitch,
					sender: formattedNotices(owner),
					ancestor: formattedNotices(root),
					pending: manager.isDeliveryPending(id ?? ""),
				}).toEqual({
					outcome: how === "commit" ? { committed: true } : { error: "Error: reject the staged switch" },
					restored: how === "roll back",
					duringSwitch: { sender: 0, ancestor: 0 },
					sender: how === "roll back" ? 1 : 0,
					ancestor: how === "roll back" ? 0 : 1,
					pending: false,
				});
			}, 20_000);
		}
	}

	it("an owner-wide cancel while the switch is open hands the notice on, and the commit leaves it with the root", async () => {
		// The sender's sink holds the notice until the switch ends; a cancel of all the sender owns hands it to the root
		// meanwhile. The commit retires the work the switch captured, but not the notice another owner already holds:
		// the sender's sink refuses it then, and the root takes it once.
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const { root, owner, open, end } = senderWithHeldSwitch(manager);
		const formatting = Promise.withResolvers<void>();
		const finishFormatting = Promise.withResolvers<void>();
		cleanups.push(() => finishFormatting.resolve());
		const allocate = owner.sessionManager.allocateArtifactPath.bind(owner.sessionManager);
		vi.spyOn(owner.sessionManager, "allocateArtifactPath").mockImplementationOnce(async (...args) => {
			formatting.resolve();
			await finishFormatting.promise;
			return await allocate(...args);
		});
		const waiting = Promise.withResolvers<void>();
		const admission = owner.waitForIrcAdmission.bind(owner);
		vi.spyOn(owner, "waitForIrcAdmission").mockImplementation(() => {
			waiting.resolve();
			return admission();
		});
		const id = manager.register(
			"message",
			"failure",
			async () => {
				throw new Error(`${formattedFailure}${"z".repeat(32_768)}`);
			},
			{ ownerId: "Sender", ownerInstanceId: owner.instanceId, messageFailureOwners: owner.lineage, queued: true },
		);
		await formatting.promise;
		const { switched } = await open();
		finishFormatting.resolve();
		// The sender's sink waits for the switch's end; without that wait nothing calls it, and the bound ends this.
		await Promise.race([waiting.promise, Bun.sleep(2_000)]);
		manager.cancelAll({ ownerId: "Sender" });
		const handed = manager.getJob(id)?.ownerId;
		const duringSwitch = { sender: formattedNotices(owner), ancestor: formattedNotices(root) };
		end("commit");
		expect(await switched).toEqual({ committed: true });
		await settleNotices(manager, owner, root);
		expect({
			handed,
			duringSwitch,
			sender: formattedNotices(owner),
			ancestor: formattedNotices(root),
			pending: manager.isDeliveryPending(id),
			owner: manager.getJob(id)?.ownerId,
		}).toEqual({
			handed: "Root",
			duringSwitch: { sender: 0, ancestor: 0 },
			sender: 0,
			ancestor: 1,
			pending: false,
			owner: "Root",
		});
	}, 20_000);

	for (const how of ["roll back", "commit"] as const) {
		it(`on a worker: the sender's notice fails while its switch is open, which then: ${how}`, async () => {
			// The worker's side of the sender's sink checks the conversation itself: it waits for the switch's end too.
			const manager = new AsyncJobManager({});
			cleanups.push(() => manager.dispose());
			const root = realSession("Root", undefined, undefined, manager);
			register("Root", root);
			const tmp = TempDir.createSync("@omp-irc-open-switch-worker-");
			cleanups.push(() => tmp.removeSync());
			const peer = await startBridgeWorker();
			await peer.open("Sender", { parentId: "Root", sessionDir: tmp.path(), asyncJobManager: manager });
			const originalInstance = refInstanceId(registry.get("Sender"));
			await peer.holdSwitch("Sender", tmp.path());
			const settled = Promise.withResolvers<void>();
			cleanups.push(manager.onDeliverySettled(() => settled.resolve()));
			const id = manager.register(
				"message",
				"failure",
				async () => {
					throw new Error(formattedFailure);
				},
				{
					ownerId: "Sender",
					ownerInstanceId: originalInstance,
					messageFailureOwners: [{ id: "Root", instanceId: root.instanceId }],
					queued: true,
				},
			);
			// Nothing may settle while the switch is open: a bounded wait, which a regression ends at once.
			await Promise.race([settled.promise, Bun.sleep(1_000)]);
			const duringSwitch = {
				sender: await peer.noticesWith("Sender", formattedFailure),
				ancestor: formattedNotices(root),
			};
			const outcome = await peer.endHeldSwitch(how === "roll back");
			await settleNotices(manager, root);
			await peer.settled("Sender");
			expect({
				outcome,
				duringSwitch,
				sender: await peer.noticesWith("Sender", formattedFailure),
				ancestor: formattedNotices(root),
				pending: manager.isDeliveryPending(id),
			}).toEqual({
				outcome: how === "commit" ? "committed: true" : "error: worker probe: reject the staged switch",
				duringSwitch: { sender: 0, ancestor: 0 },
				sender: how === "roll back" ? 1 : 0,
				ancestor: how === "roll back" ? 0 : 1,
				pending: false,
			});
		}, 30_000);
	}
});

describe("a worker that saved the notice and then lost its link does not duplicate it", () => {
	// If this regresses, a worker link that closes after the sender's injection put the notice in its transcript, and
	// before its sink returned the receipt, sends the notice to the root as well: the worker's transcript and the
	// root's each hold it. Main holds the injection's claim (`delivered`) in exactly that case; a link that closes
	// before the injection leaves it unclaimed, and the root takes the notice once.
	for (const retentionMs of [0, 60_000]) {
		for (const step of ["before", "after", "connected"] as const) {
			it(`the link closes ${step === "connected" ? "never" : `${step} the worker saved the notice`} (retention ${retentionMs})`, async () => {
				const manager = new AsyncJobManager({ retentionMs });
				cleanups.push(() => manager.dispose());
				const root = realSession("Root", undefined, undefined, manager);
				register("Root", root);
				const tmp = TempDir.createSync("@omp-irc-saved-notice-");
				cleanups.push(() => tmp.removeSync());
				const connected = Promise.withResolvers<AgentsProbe>();
				const probeService: ThreadService = {
					name: "agents-probe",
					globals: (): AgentsProbeGlobals => ({ ready: received => connected.resolve(received) }),
				};
				const worker = new SubagentWorker({
					entry: new URL("./fixtures/agents-bridge-worker.ts", import.meta.url),
					services: [identityThreadService, agentsThreadService, asyncJobsThreadService, probeService],
					initTimeoutMs: 20_000,
				});
				cleanups.push(async () => {
					worker.terminate("test end");
					await worker.ended;
				});
				await worker.ready;
				const peer = await connected.promise;
				const firstTurn = "a first turn in the worker's transcript";
				await peer.open("Sender", { parentId: "Root", sessionDir: tmp.path(), asyncJobManager: manager });
				await peer.prompt("Sender", firstTurn);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				cleanups.push(() => release.resolve());
				const file = await peer.interruptNoticeReceipt(
					"Sender",
					step === "before" ? "before" : "after",
					async () => {
						entered.resolve();
						await release.promise;
					},
				);
				// The worker's transcript file, read from disk: what a resume of it would hold.
				const savedNotices = async () => {
					const loaded = await loadSessionFile(file, undefined, { refresh: true });
					expect(loaded.entries.some(entry => JSON.stringify(entry).includes(firstTurn))).toBe(true);
					return loaded.entries.filter(
						entry =>
							entry.type === "custom_message" &&
							entry.customType === "async-result" &&
							JSON.stringify(entry).includes(formattedFailure),
					).length;
				};
				const id = manager.register(
					"message",
					"failure",
					async () => {
						throw new Error(formattedFailure);
					},
					{
						ownerId: "Sender",
						ownerInstanceId: refInstanceId(registry.get("Sender")),
						messageFailureOwners: [{ id: "Root", instanceId: root.instanceId }],
						queued: true,
					},
				);
				await entered.promise;
				const held = {
					pending: manager.isDeliveryPending(id),
					saved: await savedNotices(),
					root: formattedNotices(root),
				};
				if (step === "connected") release.resolve();
				else {
					worker.terminate("the link closes before the sink returns");
					await worker.ended;
				}
				await settleNotices(manager, root);
				expect({ held, saved: await savedNotices(), root: formattedNotices(root) }).toEqual({
					held: { pending: true, saved: step === "before" ? 0 : 1, root: 0 },
					saved: step === "before" ? 0 : 1,
					root: step === "before" ? 1 : 0,
				});
			}, 30_000);
		}
	}
});

describe("a watch that starts before a worker's sink first looks", () => {
	// If this regresses, a sink on a worker that finds the push suppressed at its first look returns as if it took the
	// notice: the manager records the claim as delivered, the watch's end queues nothing again, and no transcript gets
	// the notice. On a worker the first look is a call to main after the delivery loop's own check, so a watch can
	// start in between; here it starts as that call arrives.
	it("the sender's sink withholds the notice, and the watch's end sends it again", async () => {
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const root = realSession("Root", undefined, undefined, manager);
		register("Root", root);
		// The job the trigger watches, set once it is registered.
		const target: { id?: string } = {};
		// The trigger fires once, at the first attempt's first look. The attempt the watch's end queues calls the sink
		// again: a trigger that armed there too would start a second watch, which nothing ends, and the push would wait
		// for it.
		let armed = false;
		let watches = 0;
		const watched = Promise.withResolvers<void>();
		const registerSink = manager.registerDeliverySink.bind(manager);
		vi.spyOn(manager, "registerDeliverySink").mockImplementation((owner, sink, options) =>
			registerSink(
				owner,
				async (...args) => {
					// The delivery loop checked the push and calls the worker's sink.
					if (owner === "Sender" && watches === 0) armed = true;
					return await sink(...args);
				},
				options,
			),
		);
		const suppressed = manager.isDeliverySuppressed.bind(manager);
		vi.spyOn(manager, "isDeliverySuppressed").mockImplementation((jobId, registration) => {
			if (armed && jobId === target.id && registration !== undefined) {
				armed = false;
				watches++;
				manager.watchJobs([jobId]);
				watched.resolve();
			}
			return suppressed(jobId, registration);
		});
		const peer = await startBridgeWorker();
		await peer.open("Sender", { parentId: "Root", asyncJobManager: manager });
		const settled = Promise.withResolvers<void>();
		cleanups.push(manager.onDeliverySettled(() => settled.resolve()));
		const id = manager.register(
			"message",
			"failure",
			async () => {
				throw new Error(formattedFailure);
			},
			{
				ownerId: "Sender",
				ownerInstanceId: refInstanceId(registry.get("Sender")),
				messageFailureOwners: [{ id: "Root", instanceId: root.instanceId }],
				queued: true,
			},
		);
		target.id = id;
		await watched.promise;
		await settled.promise;
		const claimBeforeUnwatch = manager.resultClaimHolder(id, manager.getJob(id)?.registration);
		expect(manager.unwatchJobs([id])).toBe(1);
		await settleNotices(manager, root);
		await peer.settled("Sender");
		expect({
			watches,
			claimBeforeUnwatch,
			sender: await peer.noticesWith("Sender", formattedFailure),
			ancestor: formattedNotices(root),
			pending: manager.isDeliveryPending(id),
		}).toEqual({ watches: 1, claimBeforeUnwatch: undefined, sender: 1, ancestor: 0, pending: false });
	}, 30_000);
});

describe("the notice leaves with a switch after the sender's last check", () => {
	// If this regresses, the sender's sink, which passed its checks after formatting and hands its entry to its queue
	// as the switch commits, finds the queue discarded the entry (the injection in the new conversation refuses it)
	// and throws instead of refusing: with zero retention the failed attempt has no retry, and nobody gets the notice.
	for (const retentionMs of [0, 60_000]) {
		it(`the sender's entry waits for its queue while the switch commits (retention ${retentionMs})`, async () => {
			const { manager, tmp, root, owner, id, finishFormatting } = await failureDuringFormatting({ retentionMs });
			const atQueue = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => release.resolve());
			const enqueue = owner.yieldQueue.enqueueWithReceipt.bind(owner.yieldQueue);
			vi.spyOn(owner.yieldQueue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
				if (kind === "async-result") {
					atQueue.resolve();
					await release.promise;
				}
				return await enqueue(kind, entry);
			});
			finishFormatting.resolve();
			await atQueue.promise;
			expect(await owner.switchSession(SessionManager.createEmptySessionFile(tmp.path()))).toBe(true);
			release.resolve();
			await settleNotices(manager, owner, root);
			expect({
				sender: formattedNotices(owner),
				ancestor: formattedNotices(root),
				pending: manager.isDeliveryPending(id),
			}).toEqual({ sender: 0, ancestor: 1, pending: false });
		}, 30_000);
	}
});

describe("a notice that left the sender's conversation while its sink formatted it", () => {
	// If this regresses, the sender's sink does not check the notice's binding again once it formatted it, and puts
	// the notice in the sender's queue although it left the sender's conversation meanwhile. The queue's injection
	// refuses it there, so the root still gets it, but the sender's queue takes the entry first.
	it("goes to the root while the sender's queue holds", async () => {
		// A cancel of everything the sender owns hands the notice to the root, with no change of conversation. The
		// sender's queue holds every async result until the end, as a turn in progress does until its next yield point.
		const { manager, root, owner, id, finishFormatting } = await failureDuringFormatting();
		let queued = 0;
		const release = Promise.withResolvers<void>();
		cleanups.push(() => release.resolve());
		const enqueue = owner.yieldQueue.enqueueWithReceipt.bind(owner.yieldQueue);
		vi.spyOn(owner.yieldQueue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
			if (kind === "async-result") {
				queued++;
				await release.promise;
			}
			return await enqueue(kind, entry);
		});
		manager.cancelAll({ ownerId: "Sender" });
		const handed = manager.getJob(id)?.ownerId;
		finishFormatting.resolve();
		// A notice in the held queue keeps its attempt in flight: the drain's bound ends then, and the root has nothing.
		const drained = await manager.drainDeliveries({ timeoutMs: 3_000 });
		expect({ handed, drained, queued }).toEqual({ handed: "Root", drained: true, queued: 0 });
		await root.settleAsyncWork();
		await root.waitForIdle();
		expect(formattedNotices(root)).toBe(1);
		release.resolve();
		await settleNotices(manager, owner, root);
		expect({
			sender: formattedNotices(owner),
			ancestor: formattedNotices(root),
			pending: manager.isDeliveryPending(id),
		}).toEqual({ sender: 0, ancestor: 1, pending: false });
	}, 20_000);
	for (const retentionMs of [undefined, 0] as const) {
		it(`is not offered to the conversation a switch moved to (retention ${retentionMs ?? "default"})`, async () => {
			// A switch to another file does not change the delivery epoch, so a switch that opens and commits while the
			// sink formats leaves no transition to wait for and no epoch to compare: that check alone sees it.
			const options = retentionMs === undefined ? {} : { retentionMs };
			const { manager, tmp, root, owner, id, finishFormatting, settled } = await failureDuringFormatting(options);
			const before = owner.instanceId;
			expect(await owner.switchSession(SessionManager.createEmptySessionFile(tmp.path()))).toBe(true);
			const moved = owner.instanceId !== before;
			expect({ moved, changing: owner.instanceChanging }).toEqual({ moved: true, changing: false });
			let queued = 0;
			const enqueue = owner.yieldQueue.enqueueWithReceipt.bind(owner.yieldQueue);
			vi.spyOn(owner.yieldQueue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
				if (kind === "async-result") queued++;
				return await enqueue(kind, entry);
			});
			finishFormatting.resolve();
			await settled.promise;
			await settleNotices(manager, owner, root);
			expect({
				queued,
				sender: formattedNotices(owner),
				ancestor: formattedNotices(root),
				pending: manager.isDeliveryPending(id),
			}).toEqual({ queued: 0, sender: 0, ancestor: 1, pending: false });
		}, 30_000);
	}
});

describe("a retirement keeps the result a report holds for a notice it hands on", () => {
	// If this regresses, a retirement of the sender's work that hands its failure notice to the next owner also drops
	// the result the manager keeps for a report of that notice still out (retention evicted the row meanwhile): the
	// registration is the next owner's, not retired, and its result is gone. A retirement drops only the kept results
	// of the registrations it retires. A report claim on a message's notice comes here from the manager's API alone:
	// the IRC report route sends only results that are no message.
	const cases = [
		{ name: "a report claim, then the notice handed on", report: true, handOn: true, want: { kept: true, root: 0 } },
		{
			name: "no report claim, then the notice handed on",
			report: false,
			handOn: true,
			want: { kept: false, root: 1 },
		},
		{ name: "a report claim, then the notice retired", report: true, handOn: false, want: { kept: false, root: 0 } },
	] as const;
	for (const row of cases) {
		it(row.name, async () => {
			const manager = new AsyncJobManager({});
			cleanups.push(() => manager.dispose());
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => release.resolve());
			const rootNotices: string[] = [];
			cleanups.push(
				manager.registerDeliverySink(
					"Sender",
					async (): Promise<typeof DELIVERY_REFUSED> => {
						entered.resolve();
						await release.promise;
						return DELIVERY_REFUSED;
					},
					{ instanceId: () => "sender" },
				),
			);
			cleanups.push(
				manager.registerDeliverySink(
					"Root",
					jobId => {
						rootNotices.push(jobId);
					},
					{ instanceId: () => "root" },
				),
			);
			const id = manager.register(
				"message",
				"failure",
				async () => {
					throw new Error("the message reached no one");
				},
				{
					ownerId: "Sender",
					ownerInstanceId: "sender",
					messageFailureOwners: [{ id: "Root", instanceId: "root" }],
					queued: true,
				},
			);
			// The sender's sink holds the notice's attempt.
			await entered.promise;
			const ref = { id, registration: manager.getJob(id)?.registration };
			const claimed = row.report
				? manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined }).won
				: false;
			expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(1);
			manager.retireRegistrations(
				manager.getOwnedRegistrations("Sender"),
				"Sender",
				undefined,
				row.handOn ? { handOnNotices: true } : undefined,
			);
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 5_000 })).toBe(true);
			expect({
				claimed,
				kept: manager.inspectResult(ref, { instanceId: "root", holdsEntry: undefined }).visible,
				root: rootNotices.length,
			}).toEqual({ claimed: row.report, ...row.want });
		});
	}
	// What the kept result is for: a report lost afterwards brings the row back from it, so the owner can still take
	// the result. A retirement that retires the notice drops the result and runs the row's retained cleanup.
	for (const handOn of [true, false]) {
		it(`a report lost after the retirement brings the row back (${handOn ? "handed on" : "retired"})`, async () => {
			const manager = new AsyncJobManager({
				retentionMs: 60_000,
				retainedArtifactsCleanupGraceMs: 0,
				retainedArtifactsCleanupMaxWaitMs: 50,
			});
			cleanups.push(() => manager.dispose());
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => release.resolve());
			cleanups.push(
				manager.registerDeliverySink(
					"Sender",
					async (): Promise<typeof DELIVERY_REFUSED> => {
						entered.resolve();
						await release.promise;
						return DELIVERY_REFUSED;
					},
					{ instanceId: () => "sender" },
				),
			);
			cleanups.push(manager.registerDeliverySink("Root", () => undefined, { instanceId: () => "root" }));
			const id = manager.register(
				"message",
				"failure",
				async () => {
					throw new Error("the message reached no one");
				},
				{
					ownerId: "Sender",
					ownerInstanceId: "sender",
					messageFailureOwners: [{ id: "Root", instanceId: "root" }],
					queued: true,
				},
			);
			await entered.promise;
			const row = manager.getJob(id);
			if (row?.registration === undefined) throw new Error("the message left no row");
			const ref = { id, registration: row.registration };
			let cleaned = 0;
			row.retainedArtifactsCleanup = async () => {
				cleaned++;
			};
			const claim = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			expect(claim.won).toBe(true);
			expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(1);
			const handOnNotices = handOn ? { handOnNotices: true } : undefined;
			manager.retireRegistrations([ref], "Sender", "switch", handOnNotices);
			const retired = manager.isRegistrationRetired(ref.registration);
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			// No signal marks a cleanup that does not run: the bound is the cleanup's own wait for a settled delivery
			// (50 ms, set above), with margin. A cleanup that runs does so inside it.
			await Bun.sleep(150);
			const kept = manager.inspectResult(ref, { instanceId: "root", holdsEntry: undefined }).visible;
			const cleanedAtRetirement = cleaned;
			// The report is lost: its sender gives it up.
			manager.settleResultClaim(ref, false);
			const back = manager.getJob(id) !== undefined;
			const want = handOn
				? { retired: false, kept: true, cleaned: 0, back: true }
				: { retired: true, kept: false, cleaned: 1, back: false };
			expect({ retired, kept, cleaned: cleanedAtRetirement, back }).toEqual(want);
		}, 15_000);
	}
});

describe("a lost report's notice goes to the owner of the result it promises", () => {
	// If this regresses, the notice that a report was lost goes to the owner the report's claim recorded, although a
	// retirement that hands the sender's notices on gave the row to the next owner while the report was out. The
	// row comes back under the next owner; the notice tells the sender that `wait` takes the result there, and the
	// sender's `wait` cannot find the row. The next owner is told nothing. Each session refuses its IRC delivery, so
	// the bus keeps the notice in the mailbox of the name it went to.
	for (const handOn of [false, true]) {
		it(`goes to the owner the row has as the report is lost (${handOn ? "handed on" : "kept"})`, async () => {
			const sender = realSession("Sender", "sender");
			const root = realSession("Root", "root");
			register("Sender", sender);
			register("Root", root);
			for (const recipient of [sender, root]) {
				vi.spyOn(recipient, "deliverIrcMessage").mockRejectedValue(new Error("the mailbox keeps the notice"));
			}
			const manager = new AsyncJobManager({ retentionMs: 60_000 });
			cleanups.push(() => manager.dispose());
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => release.resolve());
			cleanups.push(
				manager.registerDeliverySink(
					"Sender",
					async (): Promise<typeof DELIVERY_REFUSED | undefined> => {
						entered.resolve();
						await release.promise;
						return handOn ? DELIVERY_REFUSED : undefined;
					},
					{ instanceId: () => "sender" },
				),
			);
			cleanups.push(manager.registerDeliverySink("Root", () => undefined, { instanceId: () => "root" }));
			const id = manager.register(
				"message",
				"failure",
				async () => {
					throw new Error("the message reached no one");
				},
				{
					ownerId: "Sender",
					ownerInstanceId: "sender",
					agentId: "Child",
					messageFailureOwners: [{ id: "Root", instanceId: "root" }],
					queued: true,
				},
			);
			await entered.promise;
			const row = manager.getJob(id);
			if (row?.registration === undefined) throw new Error("the message left no row");
			const ref = { id, registration: row.registration };
			const claim = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			expect(claim.won).toBe(true);
			expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(1);
			if (handOn) manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			const notice = Promise.withResolvers<{ to: string; held: boolean }>();
			const bus = IrcBus.global();
			const send = bus.send.bind(bus);
			vi.spyOn(bus, "send").mockImplementation(async (message, signal, onKept) => {
				const receipt = await send(message, signal, onKept);
				if (message.body.includes(`Job ${id} keeps its result`)) {
					notice.resolve({ to: message.to, held: receipt.kept === true });
				}
				return receipt;
			});
			// The report is lost: its sender gives it up.
			manager.settleResultClaim(ref, false);
			const told = await Promise.race([notice.promise, Bun.sleep(3_000).then(() => undefined)]);
			const owner = handOn ? "Root" : "Sender";
			const other = handOn ? "Sender" : "Root";
			expect({
				owner: manager.getJob(id)?.ownerId,
				ownersWait: manager.getAllJobs({ ownerId: owner }).some(job => job.id === id),
				othersWait: manager.getAllJobs({ ownerId: other }).some(job => job.id === id),
				told,
			}).toEqual({ owner, ownersWait: true, othersWait: false, told: { to: owner, held: true } });
		}, 15_000);
	}
	// If this regresses, the notice reads its addressee as the report is lost, and a retirement that hands the
	// sender's notices on right after the loss, before the notice is built for the bus, gives the row to the next
	// owner while the notice still goes to the sender. No timer or thread is needed: the loss and the retirement run
	// one after the other, with no yield between them.
	for (const transfer of ["none", "before the loss", "after the loss"] as const) {
		it(`goes to the owner the row has as the notice is built (transfer ${transfer})`, async () => {
			const sender = realSession("Sender", "sender");
			const root = realSession("Root", "root");
			register("Sender", sender);
			register("Root", root);
			for (const recipient of [sender, root]) {
				vi.spyOn(recipient, "deliverIrcMessage").mockRejectedValue(new Error("the mailbox keeps the notice"));
			}
			const manager = new AsyncJobManager({ retentionMs: 60_000 });
			cleanups.push(() => manager.dispose());
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => release.resolve());
			cleanups.push(
				manager.registerDeliverySink(
					"Sender",
					async () => {
						entered.resolve();
						await release.promise;
					},
					{ instanceId: () => "sender" },
				),
			);
			cleanups.push(manager.registerDeliverySink("Root", () => undefined, { instanceId: () => "root" }));
			const id = manager.register(
				"message",
				"failure",
				async () => {
					throw new Error("the message reached no one");
				},
				{
					ownerId: "Sender",
					ownerInstanceId: "sender",
					agentId: "Child",
					messageFailureOwners: [{ id: "Root", instanceId: "root" }],
					queued: true,
				},
			);
			await entered.promise;
			const registration = manager.getJob(id)?.registration;
			if (registration === undefined) throw new Error("the message left no row");
			const ref = { id, registration };
			const claim = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			expect(claim.won).toBe(true);
			expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(1);
			const bus = IrcBus.global();
			const send = bus.send.bind(bus);
			const notice = Promise.withResolvers<{ to: string; kept: boolean }>();
			let sends = 0;
			vi.spyOn(bus, "send").mockImplementation(async (message, signal, onKept) => {
				if (!message.body.includes(`Job ${id} keeps its result`)) return await send(message, signal, onKept);
				sends++;
				const receipt = await send(message, signal, onKept);
				notice.resolve({ to: message.to, kept: receipt.kept === true });
				return receipt;
			});
			if (transfer === "before the loss") {
				manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
			}
			// The report is lost: its sender gives it up.
			manager.settleResultClaim(ref, false);
			const ownerAtLoss = manager.getJob(id)?.ownerId;
			if (transfer === "after the loss") {
				manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
			}
			const owner = transfer === "none" ? "Sender" : "Root";
			const other = transfer === "none" ? "Root" : "Sender";
			expect({
				sends,
				ownerAtLoss,
				owner: manager.getJob(id)?.ownerId,
				ownersWait: manager.getAllJobs({ ownerId: owner }).some(job => job.id === id),
				othersWait: manager.getAllJobs({ ownerId: other }).some(job => job.id === id),
			}).toEqual({
				sends: 0,
				ownerAtLoss: transfer === "before the loss" ? "Root" : "Sender",
				owner,
				ownersWait: true,
				othersWait: false,
			});
			const told = await Promise.race([notice.promise, Bun.sleep(3_000).then(() => undefined)]);
			expect(told).toEqual({ to: owner, kept: true });
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
		}, 15_000);
	}
	// If this regresses, a retirement that hands the row on right after the loss, before the loss's notice goes to
	// the bus, sends the next owner two notices of one result: the loss's notice reads the next owner as it goes,
	// and the hand-off tells that owner too. With the owner's mailbox one short of full, the second copy takes the
	// last slot, and the bus drops the oldest unread message (its sender hears `false`) before the owner reads
	// anything. Before the loss (the control), the hand-off finds no promise out, and the loss's notice is the one.
	for (const transfer of ["before the loss", "after the loss"] as const) {
		it(`sends the owner one notice for a row handed on ${transfer}, one slot short of a full mailbox`, async () => {
			const sender = realSession("Sender", "sender");
			const root = realSession("Root", "root");
			register("Sender", sender);
			register("Root", root);
			for (const recipient of [sender, root]) {
				vi.spyOn(recipient, "deliverIrcMessage").mockRejectedValue(new Error("the mailbox keeps this message"));
			}
			const manager = new AsyncJobManager({ retentionMs: 60_000 });
			cleanups.push(() => manager.dispose());
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => release.resolve());
			cleanups.push(
				manager.registerDeliverySink(
					"Sender",
					async () => {
						entered.resolve();
						await release.promise;
					},
					{ instanceId: () => "sender" },
				),
			);
			cleanups.push(manager.registerDeliverySink("Root", () => undefined, { instanceId: () => "root" }));
			const id = manager.register(
				"message",
				"failure",
				async () => {
					throw new Error("the message reached no one");
				},
				{
					ownerId: "Sender",
					ownerInstanceId: "sender",
					agentId: "Child",
					messageFailureOwners: [{ id: "Root", instanceId: "root" }],
					queued: true,
				},
			);
			await entered.promise;
			const registration = manager.getJob(id)?.registration;
			if (registration === undefined) throw new Error("the message left no row");
			const ref = { id, registration };
			const claim = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			expect(claim.won).toBe(true);
			expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(1);
			// `MAILBOX_CAP` in `src/irc/bus.ts`: one unread message the owner has not read yet, then the mailbox fills
			// to one short of the cap.
			const mailboxCap = 100;
			const bus = IrcBus.global();
			const earlier = "earlier unread result";
			const fate: boolean[] = [];
			const first = await bus.send({ from: "Earlier", to: "Root", body: earlier }, undefined, read => {
				fate.push(read);
			});
			expect(first.kept).toBe(true);
			for (let i = 0; i < mailboxCap - 2; i++) {
				expect((await bus.send({ from: "Background", to: "Root", body: `older mail ${i}` })).kept).toBe(true);
			}
			expect(bus.unreadCount("Root")).toBe(mailboxCap - 1);
			const send = bus.send.bind(bus);
			const promised: Promise<IrcDeliveryReceipt>[] = [];
			vi.spyOn(bus, "send").mockImplementation((message, signal, onKept) => {
				const receipt = send(message, signal, onKept);
				if (message.body.includes(`Job ${id} keeps its result`)) promised.push(receipt);
				return receipt;
			});
			if (transfer === "before the loss") {
				manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
			}
			// The report is lost: its sender gives it up.
			manager.settleResultClaim(ref, false);
			if (transfer === "after the loss") {
				manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
			}
			// Neither the loss's notice nor a hand-off's has gone to the bus yet; the row is the next owner's.
			expect({ sends: promised.length, owner: manager.getJob(id)?.ownerId }).toEqual({ sends: 0, owner: "Root" });
			await Promise.resolve();
			const receipts = await Promise.all(promised);
			const droppedBeforeReading = [...fate];
			const read: string[] = [];
			const takeOne = () => bus.take("Root", undefined, "root");
			for (let message = takeOne(); message; message = takeOne()) read.push(message.body);
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			expect({
				sends: promised.length,
				kept: receipts.map(receipt => receipt.kept === true),
				first: read[0],
				notices: read.filter(body => body.includes(`Job ${id} keeps its result`)).length,
				droppedBeforeReading,
				fate,
			}).toEqual({
				sends: 1,
				kept: [true],
				first: earlier,
				notices: 1,
				droppedBeforeReading: [],
				fate: [true],
			});
		}, 20_000);
	}
	// If this regresses, the notice reads its addressee as the report is lost, not as it is sent: a rebind of the
	// row to the conversation that holds the owner's name now (a wake turn's consumed parent steer,
	// `task/executor.ts`) right after the loss leaves the notice naming the conversation the row was bound to before.
	// The owner is the same; the conversation the notice names is not. A hand-off, the one way the owner itself
	// changes in that window, cancels the loss's notice (above). A rebind while retention has the row evicted, before
	// the loss brings it back, binds the row the loss brings back too: the row comes back bound where its
	// deliveries are, and the notice names that conversation.
	for (const rebind of ["none", "before the loss", "after the loss"] as const) {
		it(`names the conversation the row is bound to as the notice is built (rebind ${rebind})`, async () => {
			const sender = realSession("Sender", "sender");
			const root = realSession("Root", "root");
			register("Sender", sender);
			register("Root", root);
			for (const recipient of [sender, root]) {
				vi.spyOn(recipient, "deliverIrcMessage").mockRejectedValue(new Error("the mailbox keeps the notice"));
			}
			const manager = new AsyncJobManager({ retentionMs: 60_000 });
			cleanups.push(() => manager.dispose());
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => release.resolve());
			let senderInstance = "sender";
			cleanups.push(
				manager.registerDeliverySink(
					"Sender",
					async () => {
						entered.resolve();
						await release.promise;
					},
					{ instanceId: () => senderInstance },
				),
			);
			cleanups.push(manager.registerDeliverySink("Root", () => undefined, { instanceId: () => "root" }));
			const id = manager.register(
				"message",
				"failure",
				async () => {
					throw new Error("the message reached no one");
				},
				{
					ownerId: "Sender",
					ownerInstanceId: "sender",
					ownerConversation: { instanceId: "sender" },
					agentId: "Child",
					messageFailureOwners: [{ id: "Root", instanceId: "root" }],
					queued: true,
				},
			);
			await entered.promise;
			const registration = manager.getJob(id)?.registration;
			if (registration === undefined) throw new Error("the message left no row");
			const ref = { id, registration };
			const claim = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			expect(claim.won).toBe(true);
			expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(1);
			const bus = IrcBus.global();
			const send = bus.send.bind(bus);
			const notice = Promise.withResolvers<{ to: string; conversation: string | undefined; kept: boolean }>();
			let sends = 0;
			vi.spyOn(bus, "send").mockImplementation(async (message, signal, onKept) => {
				if (!message.body.includes(`Job ${id} keeps its result`)) return await send(message, signal, onKept);
				sends++;
				const receipt = await send(message, signal, onKept);
				notice.resolve({
					to: message.to,
					conversation: /for your conversation instance (\S+) was lost/.exec(message.body)?.[1],
					kept: receipt.kept === true,
				});
				return receipt;
			});
			// Another conversation of the owner's name holds it now, and takes the job.
			const rebound: boolean[] = [];
			const rebindNow = (): void => {
				senderInstance = "sender-2";
				rebound.push(
					manager.rebindOwnerConversation(ref, {
						ownerInstanceId: "sender-2",
						ownerConversation: { instanceId: "sender-2" },
					}),
				);
			};
			if (rebind === "before the loss") rebindNow();
			// The report is lost: its sender gives it up.
			manager.settleResultClaim(ref, false);
			if (rebind === "after the loss") rebindNow();
			const bound = rebind === "none" ? "sender" : "sender-2";
			const row = manager.getJob(id);
			expect({
				sends,
				rebound,
				owner: row?.ownerId,
				instance: row?.ownerInstanceId,
				conversation: row?.ownerConversation?.instanceId,
			}).toEqual({
				sends: 0,
				rebound: rebind === "none" ? [] : [true],
				owner: "Sender",
				instance: bound,
				conversation: bound,
			});
			const told = await Promise.race([notice.promise, Bun.sleep(3_000).then(() => undefined)]);
			expect(told).toEqual({ to: "Sender", conversation: bound, kept: true });
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
		}, 15_000);
	}
});

describe("a loss notice's hold is its own, and a row changes owner only by its hand-off", () => {
	type Notice = { to: string; body: string; ownerAtSend: string | undefined; kept?: boolean };
	/**
	 * Sender's failed message row, whose notice falls back to Root. Sender's sink holds the row's delivery in flight
	 * until `release`, then answers `senderAnswer()`; Root's answers `rootAnswer()`. A report claims the result. Every
	 * bus send that names the job is recorded with the row's owner at the moment the send reaches the bus.
	 */
	async function refusingSender(
		retentionMs: number,
		senderAnswer: () => typeof DELIVERY_REFUSED | undefined,
		rootAnswer: () => typeof DELIVERY_REFUSED | undefined = () => undefined,
	) {
		const sender = realSession("Sender", "sender");
		const root = realSession("Root", "root");
		register("Sender", sender);
		register("Root", root);
		for (const recipient of [sender, root]) {
			vi.spyOn(recipient, "deliverIrcMessage").mockRejectedValue(new Error("the mailbox keeps this message"));
		}
		const manager = new AsyncJobManager({ retentionMs });
		cleanups.push(() => manager.dispose());
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		cleanups.push(() => release.resolve());
		cleanups.push(
			manager.registerDeliverySink(
				"Sender",
				async (): Promise<typeof DELIVERY_REFUSED | undefined> => {
					entered.resolve();
					await release.promise;
					return senderAnswer();
				},
				{ instanceId: () => "sender" },
			),
		);
		cleanups.push(manager.registerDeliverySink("Root", () => rootAnswer(), { instanceId: () => "root" }));
		const id = manager.register(
			"message",
			"failure",
			async () => {
				throw new Error("the message reached no one");
			},
			{
				ownerId: "Sender",
				ownerInstanceId: "sender",
				agentId: "Child",
				messageFailureOwners: [{ id: "Root", instanceId: "root" }],
				queued: true,
			},
		);
		await entered.promise;
		// With no retention the row goes as soon as the message settles: its registration is still Sender's.
		const owned = manager.getOwnedRegistrations("Sender").filter(ref => ref.id === id);
		const [ref] = owned;
		if (owned.length !== 1 || ref === undefined) {
			throw new Error(`the message left ${owned.length} registrations of Sender's`);
		}
		const claim = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
		expect(claim.won).toBe(true);
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const notices: Notice[] = [];
		const receipts: Promise<unknown>[] = [];
		vi.spyOn(bus, "send").mockImplementation((message, signal, onKept) => {
			const receipt = send(message, signal, onKept);
			if (message.body.includes(`Job ${id} `)) {
				const entry: Notice = { to: message.to, body: message.body, ownerAtSend: manager.getJob(id)?.ownerId };
				notices.push(entry);
				receipts.push(
					receipt.then(r => {
						entry.kept = r.kept === true;
					}),
				);
			}
			return receipt;
		});
		return { manager, id, ref, release, bus, notices, receipts };
	}
	const keeps = (id: string) => `Job ${id} keeps its result`;
	// A withdrawal names the lost job by its registration: "Job <id> (registration <R>) no longer keeps its result".
	const withdrawn = (id: string) => `Job ${id} (registration `;
	/** Each notice as the owner it went to, the owner the row had as it went, whether it promises, and its fate. */
	const sent = (id: string, notices: Notice[]) =>
		notices.map(notice => ({
			to: notice.to,
			ownerAtSend: notice.ownerAtSend,
			keeps: notice.body.includes(keeps(id)),
			kept: notice.kept,
		}));

	// If this regresses, a hand-off right after the loss takes the loss's notice back before its own notice holds the
	// row: the hand-off's notice is only queued when the cancel runs, and what keeps the cancel from ending the last
	// hold is the hold that notice already took. With no retention the loss leaves the row on a window that is already
	// over, so the last hold to end takes the result: the next owner is sent a withdrawal instead of the promise, and
	// the hand-off's own notice holds a row that is gone. Before the loss (the control) nothing is out to take back;
	// after the loss's send the bus has that notice, and each owner keeps one promise.
	for (const transfer of ["before the loss", "after the loss", "after the loss's send"] as const) {
		it(`leaves the next owner one standing promise at zero retention (hand-off ${transfer})`, async () => {
			const { manager, id, ref, release, notices, receipts } = await refusingSender(0, () => undefined);
			if (transfer === "before the loss") {
				manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
			}
			manager.settleResultClaim(ref, false);
			if (transfer === "after the loss's send") {
				for (let i = 0; i < 10 && notices.length === 0; i++) await Promise.resolve();
			}
			const sentBeforeHandOff = notices.length;
			if (transfer !== "before the loss") {
				manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
			}
			await Bun.sleep(300);
			await Promise.all(receipts);
			const count = (to: string, text: string) =>
				notices.filter(notice => notice.to === to && notice.body.includes(text)).length;
			const state = {
				sentBeforeHandOff,
				owner: manager.getJob(id)?.ownerId,
				rootKeeps: count("Root", keeps(id)),
				rootWithdrawn: count("Root", withdrawn(id)),
				senderKeeps: count("Sender", keeps(id)),
				senderWithdrawn: count("Sender", withdrawn(id)),
				allKept: notices.every(notice => notice.kept === true),
			};
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			expect(state).toEqual({
				sentBeforeHandOff: transfer === "after the loss's send" ? 1 : 0,
				owner: "Root",
				rootKeeps: 1,
				rootWithdrawn: 0,
				senderKeeps: transfer === "after the loss's send" ? 1 : 0,
				senderWithdrawn: 0,
				allKept: true,
			});
		}, 20_000);
	}

	// If this regresses, a delivery attempt changes the row's owner outside the hand-off right after a loss: Sender's
	// sink refuses its in-flight notice, and the attempt the refusal starts gives the row to Root before the next
	// microtask, where the loss's notice is built. The loss is injected inside that refusal, before the hand, and no
	// retirement runs. The attempt hands the row on by the hand-off, so the one notice reaches Root, which lists the
	// job.
	it("sends one notice, to the row's owner, when a delivery attempt hands the row on just after a loss", async () => {
		const { manager, id, ref, release, notices, receipts } = await refusingSender(60_000, () => DELIVERY_REFUSED);
		let lostInside = false;
		let ownerAtLoss: string | undefined;
		let handOffs = 0;
		const retire = manager.retireRegistrations.bind(manager);
		vi.spyOn(manager, "retireRegistrations").mockImplementation((...args) => {
			handOffs++;
			return retire(...args);
		});
		const warn = logger.warn.bind(logger);
		vi.spyOn(logger, "warn").mockImplementation(((message: unknown, ...rest: unknown[]) => {
			const refusal = typeof message === "string" && message.startsWith("Async job delivery refused by its sink");
			if (!lostInside && refusal) {
				lostInside = true;
				manager.settleResultClaim(ref, false);
				ownerAtLoss = manager.getJob(id)?.ownerId;
			}
			return (warn as (...args: unknown[]) => void)(message, ...rest);
		}) as never);
		release.resolve();
		expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
		await Bun.sleep(100);
		await Promise.all(receipts);
		expect({ lostInside, ownerAtLoss, handOffs, notices: sent(id, notices) }).toEqual({
			lostInside: true,
			ownerAtLoss: "Sender",
			handOffs: 0,
			notices: [{ to: "Root", ownerAtSend: "Root", keeps: true, kept: true }],
		});
	}, 20_000);

	// If this regresses, a delivery attempt that gives the row to the next owner after the loss's notice went to the
	// bus tells that owner nothing: the notice promises Sender a result whose row Sender's `wait` no longer lists, and
	// Root, which lists it, holds no notice of it. The attempt hands the row on by the hand-off, which tells Root; the
	// notice the bus already has stays Sender's.
	it("tells the next owner of a promise already out when a delivery attempt hands the row on", async () => {
		const { manager, id, ref, release, notices, receipts } = await refusingSender(
			60_000,
			() => DELIVERY_REFUSED,
			() => DELIVERY_REFUSED,
		);
		manager.settleResultClaim(ref, false);
		for (let i = 0; i < 10 && notices.length === 0; i++) await Promise.resolve();
		const sentBeforeRefusal = notices.map(notice => notice.to);
		// Sender's sink refuses its in-flight notice: the next attempt gives the row to Root.
		release.resolve();
		expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
		await Bun.sleep(100);
		await Promise.all(receipts);
		expect({ sentBeforeRefusal, owner: manager.getJob(id)?.ownerId, notices: sent(id, notices) }).toEqual({
			sentBeforeRefusal: ["Sender"],
			owner: "Root",
			notices: [
				{ to: "Sender", ownerAtSend: "Sender", keeps: true, kept: true },
				{ to: "Root", ownerAtSend: "Root", keeps: true, kept: true },
			],
		});
	}, 20_000);

	// If this regresses, a delivery attempt for a result a report still holds gives the row to the next owner and then
	// hands over nothing: the row changes owner by an attempt that delivers nothing, and the notice of the report's
	// later loss goes to Root. The attempt reads the claim first, and the row stays Sender's.
	it("leaves the row with its owner when a delivery attempt finds a report holding the result", async () => {
		const { manager, id, ref, release, notices, receipts } = await refusingSender(60_000, () => DELIVERY_REFUSED);
		release.resolve();
		expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
		const ownerWhileReported = manager.getJob(id)?.ownerId;
		manager.settleResultClaim(ref, false);
		await Bun.sleep(100);
		await Promise.all(receipts);
		expect({ ownerWhileReported, owner: manager.getJob(id)?.ownerId, notices: sent(id, notices) }).toEqual({
			ownerWhileReported: "Sender",
			owner: "Sender",
			notices: [{ to: "Sender", ownerAtSend: "Sender", keeps: true, kept: true }],
		});
	}, 20_000);

	// If this regresses, the former owner's read of its own copy ends every hold of the row, the one Root's unread
	// notice stands on included: two retention windows later the row Root was told to `wait` for is gone, and Root is
	// told nothing. Neither sink takes the message's failure notice, so no delivery carries the result to anyone.
	// With no read (the control) the row stays.
	for (const senderReads of [false, true]) {
		it(`keeps Root's promise standing after ${senderReads ? "Sender reads its own copy" : "no read"}`, async () => {
			const { manager, id, ref, bus, notices, receipts } = await refusingSender(
				400,
				() => DELIVERY_REFUSED,
				() => DELIVERY_REFUSED,
			);
			// The report is lost while Sender owns the row: its notice goes to Sender.
			manager.settleResultClaim(ref, false);
			for (let i = 0; i < 10 && notices.length === 0; i++) await Promise.resolve();
			// A switch then hands the row on: Root gets the hand-off's notice.
			manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
			for (let i = 0; i < 10 && notices.length < 2; i++) await Promise.resolve();
			await Promise.all(receipts);
			const senderRead: string[] = [];
			if (senderReads) {
				const takeOne = () => bus.take("Sender", undefined, "sender");
				for (let message = takeOne(); message; message = takeOne()) senderRead.push(message.body);
			}
			// Two retention windows pass; Root has not read its notice.
			await Bun.sleep(1_000);
			await Promise.all(receipts);
			expect({
				notices: sent(id, notices).map(({ to, keeps, kept }) => ({ to, keeps, kept })),
				senderRead: senderRead.filter(body => body.includes(keeps(id))).length,
				rootUnread: bus.unreadCount("Root"),
				rowForRoot: manager.getAllJobs({ ownerId: "Root" }).some(job => job.id === id),
				withdrawnToRoot: notices.filter(notice => notice.to === "Root" && notice.body.includes(withdrawn(id)))
					.length,
			}).toEqual({
				notices: [
					{ to: "Sender", keeps: true, kept: true },
					{ to: "Root", keeps: true, kept: true },
				],
				senderRead: senderReads ? 1 : 0,
				rootUnread: 1,
				rowForRoot: true,
				withdrawnToRoot: 0,
			});
		}, 20_000);
	}

	/**
	 * Sender's failed message row, its result claimed by a report and the row evicted (unless `allowRefusal`). Sender's
	 * sink holds the row's delivery until `release`; Root's never answers. Sender's session admits a message only after
	 * `admitOld` with `blockOldAdmission`, and both mailboxes keep what reaches them. The retention windows armed for
	 * the row are captured; `runWindow` runs the last of them.
	 */
	async function lostResult(
		retentionMs: number,
		options: { blockOldAdmission?: boolean; allowRefusal?: boolean } = {},
	) {
		const sender = realSession("Sender", "sender");
		const root = realSession("Root", "root");
		register("Sender", sender);
		register("Root", root);
		const oldAdmission = Promise.withResolvers<void>();
		const admitOld = Promise.withResolvers<void>();
		cleanups.push(() => admitOld.resolve());
		vi.spyOn(sender, "deliverIrcMessage").mockImplementation(async () => {
			oldAdmission.resolve();
			if (options.blockOldAdmission) await admitOld.promise;
			throw new Error("Sender keeps this in its mailbox");
		});
		vi.spyOn(root, "deliverIrcMessage").mockRejectedValue(new Error("Root keeps this in its mailbox"));
		const timers: (() => void)[] = [];
		const actualTimer = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: Parameters<typeof setTimeout>[0],
			delay?: number,
			...args: unknown[]
		) => {
			if (delay === retentionMs && typeof handler === "function") {
				timers.push(() => (handler as (...rest: unknown[]) => void)(...args));
			}
			return actualTimer(handler, delay, ...args);
		}) as typeof setTimeout);
		const manager = new AsyncJobManager({ retentionMs });
		cleanups.push(() => manager.dispose());
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<typeof DELIVERY_REFUSED | undefined>();
		const releaseFallback = Promise.withResolvers<void>();
		cleanups.push(
			() => release.resolve(undefined),
			() => releaseFallback.resolve(),
		);
		cleanups.push(
			manager.registerDeliverySink(
				"Sender",
				() => {
					entered.resolve();
					return release.promise;
				},
				{ instanceId: () => "sender" },
			),
		);
		cleanups.push(manager.registerDeliverySink("Root", () => releaseFallback.promise, { instanceId: () => "root" }));
		const id = manager.register(
			"message",
			"failure",
			async () => {
				throw new Error("the message reached no one");
			},
			{
				ownerId: "Sender",
				ownerInstanceId: "sender",
				ownerConversation: { instanceId: "sender" },
				agentId: "Child",
				messageFailureOwners: [{ id: "Root", instanceId: "root" }],
				queued: true,
			},
		);
		if (options.blockOldAdmission) await manager.getJob(id)?.promise.catch(() => {});
		else await entered.promise;
		await Bun.sleep(0);
		const registration = manager.getJob(id)?.registration;
		if (registration === undefined) throw new Error("the settled message has no registration");
		const ref = { id, registration };
		const claim = () => {
			const attempt = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			if (!attempt.won) throw new Error(`a report could not take the result: ${attempt.reason}`);
		};
		claim();
		if (!options.allowRefusal) expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(1);
		const lose = () => manager.settleResultClaim(ref, false);
		const swap = () => manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const attempts: { to: string; receipt: Promise<IrcDeliveryReceipt> }[] = [];
		/** The owners a withdrawal of this job went to, in order. */
		const withdrawals: string[] = [];
		vi.spyOn(bus, "send").mockImplementation((message, signal, onKept) => {
			const receipt = send(message, signal, onKept);
			if (message.body.includes(keeps(id))) attempts.push({ to: message.to, receipt });
			if (message.body.includes(withdrawn(id))) withdrawals.push(message.to);
			return receipt;
		});
		/** The receipt of the `index`th promise that went to the bus. */
		const receiptOf = async (index: number): Promise<IrcDeliveryReceipt> => {
			const attempt = attempts[index];
			if (!attempt) throw new Error(`no promise ${index} went to the bus`);
			return await attempt.receipt;
		};
		const runWindow = () => {
			const fire = timers.at(-1);
			if (!fire) throw new Error("no retention window was armed for this row");
			fire();
		};
		const takeAll = (owner: string, instance: string): string[] => {
			const read: string[] = [];
			const takeOne = () => bus.take(owner, undefined, instance);
			for (let message = takeOne(); message; message = takeOne()) read.push(message.body);
			return read;
		};
		return {
			manager,
			id,
			ref,
			claim,
			lose,
			swap,
			bus,
			attempts,
			withdrawals,
			receiptOf,
			release,
			oldAdmission,
			admitOld,
			runWindow,
			takeAll,
		};
	}

	// If this regresses, the loss's notice is built for the owner the row had at the loss although a sink's refusal
	// gave the row to the next owner first: the refusal's continuation runs ahead of the notice. Without a refusal
	// (the control) the row and its notice stay Sender's.
	for (const refuses of [false, true]) {
		it(`sends the loss notice to whoever a refusal gives the row to (${refuses ? "refused" : "kept"})`, async () => {
			const f = await lostResult(27_023, { allowRefusal: true });
			// Resolving the in-flight sink queues its refusal's continuation ahead of the loss notice's microtask.
			if (refuses) f.release.resolve(DELIVERY_REFUSED);
			f.lose();
			expect(f.attempts).toHaveLength(0);
			for (let i = 0; i < 10 && f.attempts.length === 0; i++) await Promise.resolve();
			const receipts = await Promise.all(f.attempts.map(attempt => attempt.receipt));
			const owner = refuses ? "Root" : "Sender";
			expect({
				owner: f.manager.getJob(f.id)?.ownerId,
				sends: f.attempts.map(attempt => attempt.to),
				kept: receipts.map(receipt => receipt.kept),
				newMailbox: f.bus.unreadCount(owner),
			}).toEqual({ owner, sends: [owner], kept: [true], newMailbox: 1 });
		});
	}

	// If this regresses, a cancel of a notice whose hold a read already ended takes another notice's hold: after a
	// read of the first notice, two more losses queue two notices, a hand-off takes both back, and the second cancel
	// ends the hold of the hand-off's own notice. The window then removes the row Root was told to `wait` for, and
	// Root gets a withdrawal beside the promise. Read before the second loss (the control), nothing is out to debit.
	for (const read of ["before the second loss", "after the second loss"] as const) {
		it(`takes no other notice's hold with a cancel (first notice read ${read})`, async () => {
			const f = await lostResult(27_037);
			f.lose();
			await Promise.resolve();
			expect(f.attempts.map(attempt => attempt.to)).toEqual(["Sender"]);
			expect((await f.receiptOf(0)).kept).toBe(true);
			await Bun.sleep(0);
			const readFirst = () => {
				expect(f.bus.take("Sender", undefined, "sender")?.body).toContain(`Job ${f.id} keeps its result`);
			};
			if (read === "before the second loss") readFirst();
			f.claim();
			f.lose();
			if (read === "after the second loss") readFirst();
			f.claim();
			f.lose();
			expect(f.attempts.map(attempt => attempt.to)).toEqual(["Sender"]);
			f.swap();
			expect(f.manager.getJob(f.id)?.ownerId).toBe("Root");
			await Promise.resolve();
			expect(f.attempts.map(attempt => attempt.to)).toEqual(["Sender", "Root"]);
			expect((await f.receiptOf(1)).kept).toBe(true);
			await Bun.sleep(0);
			f.runWindow();
			await Bun.sleep(0);
			expect({ unread: f.bus.unreadCount("Root"), owner: f.manager.getJob(f.id)?.ownerId }).toEqual({
				unread: 1,
				owner: "Root",
			});
		});
	}

	// If this regresses, the former owner's read of its copy, still being admitted when the hand-off ran, ends the
	// hold of Root's notice too, and the window removes the row while Root's promise waits unread. A cancel while a
	// session admits the notice is answered `false`: the message lands, and its hold ends only with its own end.
	// With Sender's copy unread (the control) the row stays.
	for (const readOld of [false, true]) {
		it(`keeps the new owner's hold over a former owner's late copy (${readOld ? "read" : "unread"})`, async () => {
			const f = await lostResult(27_019, { blockOldAdmission: true });
			f.lose();
			await f.oldAdmission.promise;
			expect(f.attempts.map(attempt => attempt.to)).toEqual(["Sender"]);
			expect(f.bus.unreadCount("Sender")).toBe(0);
			f.swap();
			expect(f.manager.getJob(f.id)?.ownerId).toBe("Root");
			await Promise.resolve();
			expect(f.attempts.map(attempt => attempt.to)).toEqual(["Sender", "Root"]);
			f.admitOld.resolve();
			const receipts = await Promise.all(f.attempts.map(attempt => attempt.receipt));
			expect(receipts.map(receipt => receipt.kept)).toEqual([true, true]);
			await Bun.sleep(0);
			if (readOld) expect(f.bus.take("Sender", undefined, "sender")?.body).toContain(`Job ${f.id} keeps its result`);
			f.runWindow();
			await Bun.sleep(0);
			expect({ rootUnread: f.bus.unreadCount("Root"), owner: f.manager.getJob(f.id)?.ownerId }).toEqual({
				rootUnread: 1,
				owner: "Root",
			});
		});
	}

	// If this regresses, a notice whose hold already ended takes another notice's hold as it ends: Sender reads its
	// first copy, which ends the holds of both copies it has; a third loss then holds the row with a new notice, and
	// Sender's read of its second copy ends that notice's hold, so the window removes the row the unread third notice
	// tells Sender to `wait` for. The end of a copy whose hold a read already ended takes nothing.
	it("takes nothing with the end of a copy whose hold its owner's earlier read ended", async () => {
		const f = await lostResult(27_041);
		f.lose();
		await Promise.resolve();
		f.claim();
		f.lose();
		await Promise.resolve();
		expect(f.attempts.map(attempt => attempt.to)).toEqual(["Sender", "Sender"]);
		expect([(await f.receiptOf(0)).kept, (await f.receiptOf(1)).kept]).toEqual([true, true]);
		await Bun.sleep(0);
		expect(f.bus.take("Sender", undefined, "sender")?.body).toContain(keeps(f.id));
		f.claim();
		f.lose();
		await Promise.resolve();
		expect(f.attempts.map(attempt => attempt.to)).toEqual(["Sender", "Sender", "Sender"]);
		expect((await f.receiptOf(2)).kept).toBe(true);
		await Bun.sleep(0);
		expect(f.bus.take("Sender", undefined, "sender")?.body).toContain(keeps(f.id));
		f.runWindow();
		await Bun.sleep(0);
		expect({ senderUnread: f.bus.unreadCount("Sender"), owner: f.manager.getJob(f.id)?.ownerId }).toEqual({
			senderUnread: 1,
			owner: "Sender",
		});
	});

	/** Sender's promise, then a hand-off that sends Root its own: both kept unread in the two mailboxes. */
	async function promisedToBoth(retentionMs: number) {
		const f = await lostResult(retentionMs);
		f.lose();
		await Promise.resolve();
		expect((await f.receiptOf(0)).kept).toBe(true);
		await Bun.sleep(0);
		f.swap();
		await Promise.resolve();
		expect(f.attempts.map(attempt => attempt.to)).toEqual(["Sender", "Root"]);
		expect((await f.receiptOf(1)).kept).toBe(true);
		await Bun.sleep(0);
		return f;
	}

	/** Wait a little for a withdrawal the eviction sends; the first row below shows this wait sees one. */
	async function settleWithdrawals(f: { withdrawals: string[] }): Promise<void> {
		for (let i = 0; i < 50 && f.withdrawals.length === 0; i++) await Bun.sleep(1);
	}

	// If this regresses, a former owner's read of its own copy counts as a read of the promise: Root's copy went
	// unread (a full mailbox dropped it), Sender reads the copy it got before the hand-off, and the row stands on a
	// window that starts at that read, which nobody who can take the result had. Root is never told the result went.
	it("tells the owner the result went when only a former owner read its promise", async () => {
		const f = await promisedToBoth(27_047);
		// A full mailbox drops its oldest message: Root's promise, unread.
		for (let i = 0; i < 100; i++) await f.bus.send({ from: "Filler", to: "Root", body: `filler ${i}` });
		const senderRead = f.takeAll("Sender", "sender").filter(body => body.includes(keeps(f.id)));
		f.runWindow();
		await settleWithdrawals(f);
		expect({
			senderRead: senderRead.length,
			withdrawals: f.withdrawals,
			row: f.manager.getJob(f.id)?.ownerId,
		}).toEqual({ senderRead: 1, withdrawals: ["Root"], row: undefined });
	});

	// If this regresses, the read of the owner that has the row leaves the former owner's copy holding the result,
	// and that copy's later read ends the last hold as an unread one: Root, which read its promise, is told the
	// result no longer waits, and the row goes on the window it had before Root's read.
	it("keeps the promise the row's owner read when a former owner reads its copy afterwards", async () => {
		const f = await promisedToBoth(27_049);
		const rootRead = f.takeAll("Root", "root").filter(body => body.includes(keeps(f.id)));
		const senderRead = f.takeAll("Sender", "sender").filter(body => body.includes(keeps(f.id)));
		f.runWindow();
		await settleWithdrawals(f);
		expect({ rootRead: rootRead.length, senderRead: senderRead.length, withdrawals: f.withdrawals }).toEqual({
			rootRead: 1,
			senderRead: 1,
			withdrawals: [],
		});
	});

	// If this regresses, the owner's read ends the hold of a loss notice still queued, and a hand-off in the same tick
	// finds no hold: it neither takes that notice back nor tells Root, so the notice reads its addressee as it goes
	// and promises Root a result nothing holds. The window armed at Sender's read then removes the row, and Root is
	// told nothing. Controls: no read, and the read before the second loss (the second notice holds the row again).
	for (const read of ["none", "before the second loss", "after the second loss"] as const) {
		it(`keeps Root's promise standing after a hand-off in the tick of the owner's read (read ${read})`, async () => {
			const f = await lostResult(27_061);
			f.lose();
			await Promise.resolve();
			expect(f.attempts.map(attempt => attempt.to)).toEqual(["Sender"]);
			expect((await f.receiptOf(0)).kept).toBe(true);
			await Bun.sleep(0);
			const readFirst = () => {
				expect(f.bus.take("Sender", undefined, "sender")?.body).toContain(keeps(f.id));
			};
			if (read === "before the second loss") readFirst();
			f.claim();
			f.lose();
			if (read === "after the second loss") readFirst();
			f.swap();
			const ownerAfterSwap = f.manager.getJob(f.id)?.ownerId;
			for (let i = 0; i < 10 && f.attempts.length < 2; i++) await Promise.resolve();
			const receipts = await Promise.all(f.attempts.map(attempt => attempt.receipt));
			await Bun.sleep(0);
			f.runWindow();
			await settleWithdrawals(f);
			expect({
				ownerAfterSwap,
				sends: f.attempts.map(attempt => attempt.to),
				kept: receipts.map(receipt => receipt.kept),
				rootUnread: f.bus.unreadCount("Root"),
				owner: f.manager.getJob(f.id)?.ownerId,
				withdrawals: f.withdrawals,
			}).toEqual({
				ownerAfterSwap: "Root",
				sends: ["Sender", "Root"],
				kept: [true, true],
				rootUnread: 1,
				owner: "Root",
				withdrawals: [],
			});
		});
	}

	// If this regresses, the case above loses the result for good: both sinks refuse the message's failure notice,
	// so no delivery carries the result and the row is the only place it is. Two retention windows later the row is
	// gone, and Root, with the promise unread, is told nothing. Controls: no read, and the read before the second loss.
	for (const read of ["none", "before the second loss", "after the second loss"] as const) {
		it(`keeps the row for Root's promise when no delivery carries the result (read ${read})`, async () => {
			const { manager, id, ref, release, bus, notices, receipts } = await refusingSender(
				400,
				() => DELIVERY_REFUSED,
				() => DELIVERY_REFUSED,
			);
			manager.settleResultClaim(ref, false);
			for (let i = 0; i < 10 && notices.length === 0; i++) await Promise.resolve();
			await Promise.all(receipts);
			const readFirst = () => {
				expect(bus.take("Sender", undefined, "sender")?.body).toContain(keeps(id));
			};
			if (read === "before the second loss") readFirst();
			const again = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			expect(again.won).toBe(true);
			manager.settleResultClaim(ref, false);
			if (read === "after the second loss") readFirst();
			manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true });
			const ownerAfterSwap = manager.getJob(id)?.ownerId;
			for (let i = 0; i < 10 && notices.length < 2; i++) await Promise.resolve();
			await Promise.all(receipts);
			// Sender's sink refuses its attempt in flight, and Root's sink the next: no delivery carries the result.
			release.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			// Two retention windows pass; Root has not read its notice.
			await Bun.sleep(1_000);
			await Promise.all(receipts);
			expect({
				ownerAfterSwap,
				notices: sent(id, notices).map(({ to, keeps, kept }) => ({ to, keeps, kept })),
				rootUnread: bus.unreadCount("Root"),
				rowForRoot: manager.getAllJobs({ ownerId: "Root" }).some(job => job.id === id),
				withdrawnToRoot: notices.filter(notice => notice.to === "Root" && notice.body.includes(withdrawn(id)))
					.length,
				deliveryPending: manager.isDeliveryPending(id),
			}).toEqual({
				ownerAfterSwap: "Root",
				notices: [
					{ to: "Sender", keeps: true, kept: true },
					{ to: "Root", keeps: true, kept: true },
				],
				rootUnread: 1,
				rowForRoot: true,
				withdrawnToRoot: 0,
				deliveryPending: false,
			});
		}, 20_000);
	}

	/**
	 * Owner's task result, published with no push, and reports of it lost by hand (`lose`). Owner's session keeps each
	 * notice in its mailbox, and holds the second one in admission until `releaseSecond`. The retention windows armed
	 * are captured; `runWindow` runs the last of them.
	 */
	async function secondInAdmission(retentionMs: number) {
		const owner = realSession("Owner", "owner");
		register("Owner", owner);
		const secondAdmitting = Promise.withResolvers<void>();
		const releaseSecond = Promise.withResolvers<void>();
		cleanups.push(() => releaseSecond.resolve());
		let admissions = 0;
		vi.spyOn(owner, "deliverIrcMessage").mockImplementation(async () => {
			admissions++;
			if (admissions === 2) {
				secondAdmitting.resolve();
				await releaseSecond.promise;
			}
			throw new Error("Owner keeps this in its mailbox");
		});
		const timers: (() => void)[] = [];
		const actualTimer = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: Parameters<typeof setTimeout>[0],
			delay?: number,
			...args: unknown[]
		) => {
			if (delay === retentionMs && typeof handler === "function") {
				timers.push(() => (handler as (...rest: unknown[]) => void)(...args));
			}
			return actualTimer(handler, delay, ...args);
		}) as typeof setTimeout);
		const manager = new AsyncJobManager({ retentionMs });
		cleanups.push(() => manager.dispose());
		const id = manager.publishCompleted(
			"task",
			"two lost reports",
			{ text: "payload", silent: true },
			{ ownerId: "Owner", ownerInstanceId: "owner", ownerConversation: { instanceId: "owner" }, agentId: "Child" },
		);
		const registration = manager.getJob(id)?.registration;
		if (registration === undefined) throw new Error("the result was not published");
		const ref = { id, registration };
		const lose = () => {
			const attempt = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
			if (!attempt.won) throw new Error(`a report could not take the result: ${attempt.reason}`);
			attempt.settle(false);
		};
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const receipts: Promise<IrcDeliveryReceipt>[] = [];
		vi.spyOn(bus, "send").mockImplementation((message, signal, onKept) => {
			const receipt = send(message, signal, onKept);
			receipts.push(receipt);
			return receipt;
		});
		/** The receipt of the `index`th message that went to the bus. */
		const receiptOf = async (index: number): Promise<IrcDeliveryReceipt> => {
			for (let i = 0; i < 50 && receipts.length <= index; i++) await Bun.sleep(1);
			const receipt = receipts[index];
			if (!receipt) throw new Error(`no message ${index} went to the bus`);
			return await receipt;
		};
		const runWindow = () => {
			const fire = timers.at(-1);
			if (!fire) throw new Error("no retention window was armed for this row");
			fire();
		};
		return {
			id,
			lose,
			secondAdmitting,
			releaseSecond,
			receiptOf,
			runWindow,
			takeOne: () => bus.take("Owner", "Child", "owner")?.body,
			readable: () => manager.inspectResult(ref, { instanceId: "owner", holdsEntry: undefined }).visible,
		};
	}

	/** The first promise lands, the second is in Owner's admission, and Owner reads the first: its body. */
	async function readFirstWhileSecondAdmits(f: Awaited<ReturnType<typeof secondInAdmission>>) {
		f.lose();
		expect((await f.receiptOf(0)).kept).toBe(true);
		await Bun.sleep(0);
		f.lose();
		await f.secondAdmitting.promise;
		return f.takeOne();
	}

	// If this regresses, Owner's read of the first promise ends the hold of the second while a session is still
	// admitting it: the window that starts at the read removes the result, and the second promise lands afterwards
	// saying `wait` takes a result that is gone, with no withdrawal. A copy still on its way keeps its hold, so the
	// result stays for the promise that lands.
	it("keeps the result for a promise that lands after the owner read another", async () => {
		const f = await secondInAdmission(27_053);
		const first = await readFirstWhileSecondAdmits(f);
		f.releaseSecond.resolve();
		expect((await f.receiptOf(1)).kept).toBe(true);
		await Bun.sleep(0);
		f.runWindow();
		await Bun.sleep(0);
		const readable = f.readable();
		expect({ first, readable, late: f.takeOne(), after: f.takeOne() }).toEqual({
			first: expect.stringContaining(keeps(f.id)),
			readable: true,
			late: expect.stringContaining(keeps(f.id)),
			after: undefined,
		});
	});

	// If this regresses, a promise stuck in a session's admission when Owner read another copy holds the result past
	// the window that starts at the read, for as long as the admission takes: the result stays, and the late promise
	// has no withdrawal after it. A copy that has not landed when that window ends counts as dropped, so the result
	// goes and the withdrawal follows the copy.
	it("withdraws the result of a promise still in admission when the row's window ends", async () => {
		const f = await secondInAdmission(27_059);
		const first = await readFirstWhileSecondAdmits(f);
		f.runWindow();
		await Bun.sleep(0);
		const readableAtWindowEnd = f.readable();
		f.releaseSecond.resolve();
		expect((await f.receiptOf(1)).kept).toBe(true);
		await f.receiptOf(2);
		await Bun.sleep(0);
		expect({ first, readableAtWindowEnd, late: f.takeOne(), after: f.takeOne() }).toEqual({
			first: expect.stringContaining(keeps(f.id)),
			readableAtWindowEnd: false,
			late: expect.stringContaining(keeps(f.id)),
			after: expect.stringContaining(withdrawn(f.id)),
		});
	});

	// If this regresses, Owner's read after the row's last window ended starts no window for a promise still in
	// admission: that promise holds the result for as long as the admission takes, and the promise that lands has no
	// withdrawal after it. The read starts a window, and its end counts the copy as dropped.
	it("withdraws the result of a promise stuck in admission after the row's last window ended", async () => {
		const f = await secondInAdmission(27_067);
		f.lose();
		expect((await f.receiptOf(0)).kept).toBe(true);
		await Bun.sleep(0);
		// The row's window ends while the first promise, unread, holds the result.
		f.runWindow();
		await Bun.sleep(0);
		f.lose();
		await f.secondAdmitting.promise;
		const first = f.takeOne();
		f.runWindow();
		await Bun.sleep(0);
		const readableAtWindowEnd = f.readable();
		f.releaseSecond.resolve();
		expect((await f.receiptOf(1)).kept).toBe(true);
		await f.receiptOf(2);
		await Bun.sleep(0);
		expect({ first, readableAtWindowEnd, late: f.takeOne(), after: f.takeOne() }).toEqual({
			first: expect.stringContaining(keeps(f.id)),
			readableAtWindowEnd: false,
			late: expect.stringContaining(keeps(f.id)),
			after: expect.stringContaining(withdrawn(f.id)),
		});
	});

	// If this regresses, the notice read from the owner's mailbox names the conversation the row was bound to before a
	// rebind: before the loss (the row evicted, its delivery rebound but not the row the loss brings back), or after
	// it (the addressee read at the loss). With no rebind (the control) it names the sender's conversation.
	for (const rebind of ["none", "before the loss", "after the loss"] as const) {
		it(`names the row's bound conversation in the notice its owner reads (rebind ${rebind})`, async () => {
			const f = await lostResult(27_031);
			const bind = () =>
				expect(
					f.manager.rebindOwnerConversation(f.ref, {
						ownerInstanceId: "sender-2",
						ownerConversation: { instanceId: "sender-2" },
					}),
				).toBe(true);
			if (rebind === "before the loss") bind();
			f.lose();
			if (rebind === "after the loss") bind();
			expect(f.attempts).toHaveLength(0);
			await Promise.resolve();
			const receipts = await Promise.all(f.attempts.map(attempt => attempt.receipt));
			const read = f.bus.take("Sender", undefined, "sender");
			const bound = rebind === "none" ? "sender" : "sender-2";
			expect({
				owner: f.manager.getJob(f.id)?.ownerId,
				instance: f.manager.getJob(f.id)?.ownerConversation?.instanceId,
				kept: receipts.map(receipt => receipt.kept),
				described: /for your conversation instance (\S+) was lost/.exec(read?.body ?? "")?.[1],
			}).toEqual({ owner: "Sender", instance: bound, kept: [true], described: bound });
		});
	}

	// Round 26, owner decisions on the LM readers. Owner's task result, its reports lost by hand (`lose`); Owner's
	// session keeps each notice in its mailbox and holds the admission of loss notice `gated` (counted from 1) until
	// `release(gated)`. The retention windows armed are captured; `runWindow` runs the last of them.
	function lmOwner(retentionMs: number, gated: number[]) {
		const owner = realSession("Owner", "owner-lm");
		register("Owner", owner);
		const gates = new Map(gated.map(index => [index, Promise.withResolvers<void>()]));
		const entered = new Map(gated.map(index => [index, Promise.withResolvers<void>()]));
		for (const gate of gates.values()) cleanups.push(() => gate.resolve());
		let admissions = 0;
		vi.spyOn(owner, "deliverIrcMessage").mockImplementation(async message => {
			// Only loss notices count: a withdrawal or a filler message is kept at once.
			if (!/Job \S+ keeps its result/.test(message.body)) throw new Error("Owner keeps this in its mailbox");
			const index = ++admissions;
			entered.get(index)?.resolve();
			await gates.get(index)?.promise;
			throw new Error("Owner keeps this in its mailbox");
		});
		const windows: (() => void)[] = [];
		const actualTimer = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: Parameters<typeof setTimeout>[0],
			delay?: number,
			...args: unknown[]
		) => {
			if (delay === retentionMs && typeof handler === "function") {
				windows.push(() => (handler as (...rest: unknown[]) => void)(...args));
			}
			return actualTimer(handler, delay, ...args);
		}) as typeof setTimeout);
		const manager = new AsyncJobManager({ retentionMs });
		cleanups.push(() => manager.dispose());
		const bus = IrcBus.global();
		const publish = (label: string) => {
			const id = manager.publishCompleted(
				"task",
				label,
				{ text: label, silent: true },
				{
					ownerId: "Owner",
					ownerInstanceId: "owner-lm",
					ownerConversation: { instanceId: "owner-lm" },
					agentId: "Child",
				},
			);
			const registration = manager.getJob(id)?.registration;
			if (registration === undefined) throw new Error("the result was not published");
			const ref = { id, registration };
			return {
				id,
				ref,
				lose: () => {
					const attempt = manager.claimResult(ref, {
						route: "report",
						instanceId: undefined,
						holdsEntry: undefined,
					});
					if (!attempt.won) throw new Error(`a report could not take the result: ${attempt.reason}`);
					attempt.settle(false);
				},
				readable: () => manager.inspectResult(ref, { instanceId: "owner-lm", holdsEntry: undefined }).visible,
			};
		};
		return {
			manager,
			bus,
			windows,
			publish,
			entered: (index: number) => entered.get(index)!.promise,
			release: (index: number) => gates.get(index)!.resolve(),
			runWindow: () => {
				const fire = windows.at(-1);
				if (!fire) throw new Error("no retention window was armed for this row");
				fire();
			},
			unread: () => bus.unreadCount("Owner"),
			take: () => bus.take("Owner", undefined, "owner-lm")?.body,
			takeAll: () => {
				const read: string[] = [];
				for (
					let body = bus.take("Owner", undefined, "owner-lm")?.body;
					body;
					body = bus.take("Owner", undefined, "owner-lm")?.body
				) {
					read.push(body);
				}
				return read;
			},
		};
	}

	/** Copy 1 lands in Owner's mailbox and copy 2 is in Owner's admission (admission 2 is gated). */
	async function twoCopies(f: ReturnType<typeof lmOwner>, job: ReturnType<ReturnType<typeof lmOwner>["publish"]>) {
		job.lose();
		await Bun.sleep(0);
		expect(f.unread()).toBe(1);
		job.lose();
		await f.entered(2);
		expect(f.unread()).toBe(1);
		expect(job.readable()).toBe(true);
	}

	// Decision (a). If this regresses, a third copy holds the row past the window that started at Owner's read of
	// copy 1, the bound drops copy 2 (still in admission) while copy 3 still holds, and Owner's read of copy 3 ends
	// every hold: the window from that read removes the result, and copy 2 lands later saying `wait` takes a result
	// that is gone, with no withdrawal after it. A copy any read of Owner's leaves on its way takes the drop path when
	// its window ends, and the withdrawal follows it, also past a later read. Control: copy 3 stays unread.
	for (const readThird of [false, true]) {
		it(`a copy a read left on its way is followed by a withdrawal past a later read of a third copy (read third: ${readThird})`, async () => {
			const f = lmOwner(27_319, [2]);
			const job = f.publish("three copies");
			await twoCopies(f, job);
			expect(f.take()).toContain(keeps(job.id));
			job.lose();
			await Bun.sleep(0);
			expect(f.unread()).toBe(1);
			f.runWindow();
			await Bun.sleep(0);
			expect(job.readable()).toBe(true);
			if (readThird) {
				expect(f.take()).toContain(keeps(job.id));
				f.runWindow();
				await Bun.sleep(0);
			}
			const readable = job.readable();
			f.release(2);
			await Bun.sleep(0);
			await Bun.sleep(0);
			const notices = f.takeAll();
			expect({
				readable,
				promises: notices.filter(body => body.includes(keeps(job.id))).length,
				withdrew: notices.some(body => body.includes(withdrawn(job.id))),
				lastIsWithdrawal: notices.at(-1)?.includes(withdrawn(job.id)) ?? false,
			}).toEqual({
				readable: !readThird,
				promises: readThird ? 1 : 2,
				withdrew: readThird,
				lastIsWithdrawal: readThird,
			});
		});
	}

	// Decision (b). If this regresses, Owner's read while a `wait` watches the row arms no window and queues none for
	// after the watch: copy 2, left on its way by that read, holds the result with no bound, and nothing follows it.
	// The read starts the window also under a watch; it runs once the watch ends. Control: no watch.
	for (const watched of [false, true]) {
		it(`a read under a watch starts the window that runs after the watch ends (watched: ${watched})`, async () => {
			const f = lmOwner(27_323, [2]);
			const job = f.publish("watched read");
			await twoCopies(f, job);
			const windowsBeforeRead = f.windows.length;
			if (watched) expect(f.manager.watchJobs([job.id])).toBe(1);
			expect(f.take()).toContain(keeps(job.id));
			if (watched) expect(f.manager.unwatchJobs([job.id])).toBe(1);
			const newWindow = f.windows.length === windowsBeforeRead + 1;
			f.runWindow();
			await Bun.sleep(0);
			const readable = job.readable();
			f.release(2);
			await Bun.sleep(0);
			await Bun.sleep(0);
			expect({ newWindow, readable, late: f.take(), further: f.take() }).toEqual({
				newWindow: true,
				readable: false,
				late: expect.stringContaining(keeps(job.id)),
				further: expect.stringContaining(withdrawn(job.id)),
			});
		});
	}

	// Decision (c). If this regresses, one withdrawal that names two jobs goes once the first job's late copy lands,
	// while the second job's late copy is still in admission: the second promise lands after the withdrawal that
	// names its job. An aggregate withdrawal names a job only once every promise of that job has landed. Control:
	// the second job's copy lands first.
	for (const secondFirst of [true, false]) {
		it(`a withdrawal of two jobs never names the second before its late promise lands (second lands first: ${secondFirst})`, async () => {
			const f = lmOwner(27_329, [2, 4]);
			const announce = async (label: string, admission: number) => {
				const job = f.publish(label);
				job.lose();
				await Bun.sleep(0);
				job.lose();
				await f.entered(admission);
				expect(f.take()).toContain(keeps(job.id));
				f.runWindow();
				await Bun.sleep(0);
				return job;
			};
			const first = await announce("first result", 2);
			const second = await announce("second result", 4);
			const seen: string[] = [];
			const release = async (admission: number) => {
				f.release(admission);
				await Bun.sleep(0);
				await Bun.sleep(0);
				seen.push(...f.takeAll());
			};
			await release(secondFirst ? 4 : 2);
			await release(secondFirst ? 2 : 4);
			const evidence = seen.map(body =>
				body.includes(keeps(second.id))
					? "second promise"
					: body.includes(keeps(first.id))
						? "first promise"
						: body.includes("no longer keep") && body.includes(second.id)
							? "withdrawal naming second"
							: body.includes("no longer keep") && body.includes(first.id)
								? "withdrawal naming first"
								: body,
			);
			const afterSecond = evidence.slice(evidence.indexOf("second promise") + 1);
			expect({
				firstPromise: evidence.includes("first promise"),
				secondPromise: evidence.includes("second promise"),
				withdrawalFollowsSecond: afterSecond.includes("withdrawal naming second"),
				namedSecondBeforeItsPromise: evidence
					.slice(0, evidence.indexOf("second promise"))
					.includes("withdrawal naming second"),
			}).toEqual({
				firstPromise: true,
				secondPromise: true,
				withdrawalFollowsSecond: true,
				namedSecondBeforeItsPromise: false,
			});
		});
	}

	/** Sender's failed message row (falls back to Root), its result claimed by a report and the row evicted. */
	async function formerOwnerRow(retentionMs: number, senderGated: boolean) {
		const sender = realSession("Sender", "sender");
		const root = realSession("Root", "root");
		register("Sender", sender);
		register("Root", root);
		const senderGate = Promise.withResolvers<void>();
		const senderEntered = Promise.withResolvers<void>();
		cleanups.push(() => senderGate.resolve());
		let senderAdmissions = 0;
		vi.spyOn(sender, "deliverIrcMessage").mockImplementation(async () => {
			if (++senderAdmissions === 1) {
				senderEntered.resolve();
				if (senderGated) await senderGate.promise;
			}
			throw new Error("Sender keeps this in its mailbox");
		});
		vi.spyOn(root, "deliverIrcMessage").mockImplementation(async () => {
			throw new Error("Root keeps this in its mailbox");
		});
		const windows: (() => void)[] = [];
		const actualTimer = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: Parameters<typeof setTimeout>[0],
			delay?: number,
			...args: unknown[]
		) => {
			if (delay === retentionMs && typeof handler === "function") {
				windows.push(() => (handler as (...rest: unknown[]) => void)(...args));
			}
			return actualTimer(handler, delay, ...args);
		}) as typeof setTimeout);
		const manager = new AsyncJobManager({ retentionMs });
		cleanups.push(() => manager.dispose());
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<typeof DELIVERY_REFUSED | undefined>();
		const releaseFallback = Promise.withResolvers<void>();
		cleanups.push(
			() => release.resolve(undefined),
			() => releaseFallback.resolve(),
		);
		cleanups.push(
			manager.registerDeliverySink(
				"Sender",
				() => {
					entered.resolve();
					return release.promise;
				},
				{ instanceId: () => "sender" },
			),
		);
		cleanups.push(manager.registerDeliverySink("Root", () => releaseFallback.promise, { instanceId: () => "root" }));
		const id = manager.register(
			"message",
			"failure",
			async () => {
				throw new Error("the message reached no one");
			},
			{
				ownerId: "Sender",
				ownerInstanceId: "sender",
				ownerConversation: { instanceId: "sender" },
				agentId: "Child",
				messageFailureOwners: [{ id: "Root", instanceId: "root" }],
				queued: true,
			},
		);
		await entered.promise;
		await Bun.sleep(0);
		const registration = manager.getJob(id)?.registration;
		if (registration === undefined) throw new Error("the settled message has no registration");
		const ref = { id, registration };
		const attempt = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
		if (!attempt.won) throw new Error(`a report could not take the result: ${attempt.reason}`);
		expect(manager.evictCompletedJobs({ ownerId: "Sender" })).toBe(1);
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const sends: { to: string; kind: string; receipt: Promise<IrcDeliveryReceipt> }[] = [];
		const kindOf = (body: string) =>
			body.includes(keeps(id))
				? "keeps"
				: body.includes("no longer keep") && body.includes(id)
					? "withdrawn"
					: "other";
		vi.spyOn(bus, "send").mockImplementation((message, signal, onKept) => {
			const receipt = send(message, signal, onKept);
			sends.push({ to: message.to, kind: kindOf(message.body), receipt });
			return receipt;
		});
		const takeAll = (owner: string, instance: string): string[] => {
			const read: string[] = [];
			for (
				let message = bus.take(owner, undefined, instance);
				message;
				message = bus.take(owner, undefined, instance)
			) {
				read.push(kindOf(message.body));
			}
			return read;
		};
		return {
			manager,
			id,
			sends,
			takeAll,
			senderEntered: senderEntered.promise,
			releaseSender: () => senderGate.resolve(),
			lose: () => manager.settleResultClaim(ref, false),
			swap: () => manager.retireRegistrations([ref], "Sender", "switch", { handOnNotices: true }),
			runWindow: () => {
				const fire = windows.at(-1);
				if (!fire) throw new Error("no retention window was armed for this row");
				fire();
			},
			withdrawals: () => sends.filter(sent => sent.kind === "withdrawn").map(sent => sent.to),
		};
	}

	// Decision (d). If this regresses, the bound drops the former owner Sender's copy (in Sender's admission at Root's
	// read), the result goes, and only Root hears the withdrawal: Sender's late copy says `wait` takes a result that
	// is gone, with nothing after it. A former owner with a copy still out hears the withdrawal too, after that copy.
	// Control: Sender's copy landed and Sender read it before the window ended, so no copy of Sender's is out.
	for (const senderCopyOut of [false, true]) {
		it(`a former owner with a copy still out hears the withdrawal too (copy out: ${senderCopyOut})`, async () => {
			const f = await formerOwnerRow(27_331, senderCopyOut);
			f.lose();
			await f.senderEntered;
			f.swap();
			for (let i = 0; i < 50 && f.sends.length < 2; i++) await Bun.sleep(1);
			await Bun.sleep(0);
			const senderReadEarly = senderCopyOut ? [] : f.takeAll("Sender", "sender");
			const rootRead = f.takeAll("Root", "root");
			f.runWindow();
			await Bun.sleep(0);
			const rowAtWindowEnd = f.manager.getJob(f.id)?.ownerId;
			const withdrawalsBeforeSenderLands = f.withdrawals();
			f.releaseSender();
			for (let i = 0; i < 200 && f.withdrawals().length < (senderCopyOut ? 2 : 0); i++) await Bun.sleep(1);
			await Bun.sleep(0);
			expect({
				senderReadEarly,
				rootRead,
				rowAtWindowEnd,
				withdrawalsBeforeSenderLands,
				withdrawals: f.withdrawals().sort(),
				senderMailbox: f.takeAll("Sender", "sender"),
				rootMailbox: f.takeAll("Root", "root"),
			}).toEqual(
				senderCopyOut
					? {
							senderReadEarly: [],
							rootRead: ["keeps"],
							rowAtWindowEnd: undefined,
							withdrawalsBeforeSenderLands: [],
							withdrawals: ["Root", "Sender"],
							senderMailbox: ["keeps", "withdrawn"],
							rootMailbox: ["withdrawn"],
						}
					: {
							senderReadEarly: ["keeps"],
							rootRead: ["keeps"],
							rowAtWindowEnd: undefined,
							withdrawalsBeforeSenderLands: [],
							withdrawals: [],
							senderMailbox: [],
							rootMailbox: [],
						},
			);
		});
	}

	/** Lose the reports of `count` results of Filler's, so each is held for a notice in Filler's mailbox. */
	function loseFillerResults(manager: AsyncJobManager, count: number) {
		const filler = realSession("Filler", "filler-lm");
		register("Filler", filler);
		vi.spyOn(filler, "deliverIrcMessage").mockImplementation(async () => {
			throw new Error("Filler keeps this in its mailbox");
		});
		for (let n = 0; n < count; n++) {
			const id = manager.publishCompleted(
				"task",
				`filler ${n}`,
				{ text: `filler ${n}`, silent: true },
				{
					ownerId: "Filler",
					ownerInstanceId: "filler-lm",
					ownerConversation: { instanceId: "filler-lm" },
					agentId: "Child",
				},
			);
			const registration = manager.getJob(id)?.registration;
			if (registration === undefined) throw new Error("the filler result was not published");
			const attempt = manager.claimResult(
				{ id, registration },
				{ route: "report", instanceId: undefined, holdsEntry: undefined },
			);
			if (!attempt.won) throw new Error(`a report could not take the filler result: ${attempt.reason}`);
			attempt.settle(false);
		}
	}

	// Decision (a) with the budget. If this regresses, the row's eviction after the budget's withdrawal says the
	// withdrawal again for the copy past its window, with nothing to wait for: the owner reads the withdrawal before
	// that copy, which lands last saying `wait` takes a result that is gone. Copy 3 (unread) holds the row past the
	// window that dropped copy 2. Control: copy 2 lands before the burst.
	for (const landsFirst of [true, false]) {
		it(`a budget withdrawal of a row whose copy outlived its window follows that copy (copy lands first: ${landsFirst})`, async () => {
			const f = lmOwner(27_337, [2]);
			const job = f.publish("budget past window");
			await twoCopies(f, job);
			expect(f.take()).toContain(keeps(job.id));
			job.lose();
			await Bun.sleep(0);
			expect(f.unread()).toBe(1);
			f.runWindow();
			await Bun.sleep(0);
			expect(job.readable()).toBe(true);
			if (landsFirst) {
				f.release(2);
				await Bun.sleep(0);
				await Bun.sleep(0);
			}
			loseFillerResults(f.manager, 99);
			await Bun.sleep(0);
			await Bun.sleep(0);
			const early = f.takeAll();
			const readable = job.readable();
			f.release(2);
			await Bun.sleep(0);
			await Bun.sleep(0);
			const seen = [...early, ...f.takeAll()].filter(body => body.includes(job.id));
			expect({
				readable,
				lastIsWithdrawal: seen.at(-1)?.includes(withdrawn(job.id)) ?? false,
				withdrawals: seen.filter(body => body.includes(withdrawn(job.id))).length,
			}).toEqual({ readable: false, lastIsWithdrawal: true, withdrawals: 1 });
		});
	}

	// Decision (b) with a later loss. If this regresses, a loss under the watch after Owner's read drops the window
	// the read queued for the watch's end: copy 2 (left on its way by that read) keeps the result with no bound, and
	// once a full mailbox drops copy 3 unread nothing ends it. Control: no watch.
	for (const watched of [false, true]) {
		it(`a later loss under the watch keeps the window the read started (watched: ${watched})`, async () => {
			const f = lmOwner(27_341, [2]);
			const job = f.publish("watched later loss");
			await twoCopies(f, job);
			if (watched) expect(f.manager.watchJobs([job.id])).toBe(1);
			expect(f.take()).toContain(keeps(job.id));
			job.lose();
			await Bun.sleep(0);
			expect(f.unread()).toBe(1);
			if (watched) expect(f.manager.unwatchJobs([job.id])).toBe(1);
			f.runWindow();
			await Bun.sleep(0);
			// A full mailbox drops its oldest message: copy 3, unread.
			for (let i = 0; i < 100; i++) await f.bus.send({ from: "Filler", to: "Owner", body: `filler ${i}` });
			await Bun.sleep(0);
			const readable = job.readable();
			f.release(2);
			await Bun.sleep(0);
			await Bun.sleep(0);
			const seen = f
				.takeAll()
				.filter(body => body.includes(job.id))
				.map(body =>
					body.includes(withdrawn(job.id)) ? "withdrawn" : body.includes(keeps(job.id)) ? "keeps" : body,
				);
			expect({ readable, seen }).toEqual({ readable: false, seen: ["keeps", "withdrawn"] });
		});
	}
});
