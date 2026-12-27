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
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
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
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { IrcSessionDelivery } from "@oh-my-pi/pi-coding-agent/session/session-instance";
import * as sessionStorage from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { RemoteAgentLifecycle, RemoteIrcBus } from "@oh-my-pi/pi-coding-agent/thread/services/agents-remote";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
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
 * unless given a `sessionManager`. The model answers "Done", after any scripted `responses`.
 */
function realSession(
	id: string,
	instanceId?: string,
	sessionManager = SessionManager.inMemory(),
	asyncJobManager?: AsyncJobManager,
	responses?: MockResponse[],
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
	manager.registerDeliverySink(sender, (_jobId, text) => {
		notices.push(text);
	});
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
	vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
		const receipt = await send(message, signal);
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
			if (rollBack) vi.spyOn(session.sessionManager, "newSession").mockRejectedValueOnce(new Error("disk full"));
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
		const session = realSession("Worker", undefined, SessionManager.create(tmp.path(), tmp.path()));
		try {
			register("Worker", session);
			const original = session.instanceId;
			vi.spyOn(session.sessionManager, "setSessionFile").mockRejectedValueOnce(new Error("disk full"));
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
			expect(
				(
					await IrcBus.global().send({
						from: "Main",
						to: "Child",
						body: "work",
						fromInstance: main.instanceId,
					})
				).outcome,
			).toBe("woken");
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

	it("fills a reserved send's asker from the reservation, not from the name's holder at bus entry", async () => {
		// If this regresses, a reserved send that names no asker (an older worker's) takes it from whoever holds the
		// sender's name when the send enters the bus: a conversation that took the name after the reservation is
		// recorded as asking, inherits the question, and the conversation that asked loses it.
		const bus = IrcBus.global();
		const toScout: IrcMessage[] = [];
		register("Scout", deliverySession("scout", toScout), { status: "running" });
		const a = plannerSession("planner-A");
		register("Planner", a, { kind: "main", status: "running" });
		const settled = Promise.withResolvers<void>();
		cleanups.push(() => settled.resolve());
		const sequence = bus.trackQueuedSend("Planner", ["Scout"], settled.promise);
		// Another conversation takes the name before the reserved send enters the bus.
		const b = plannerSession("planner-B");
		register("Planner", b, { kind: "main", status: "running" });
		const receipt = await bus.send({ from: "Planner", to: "Scout", body: "from A", sequence });
		expect({
			outcome: receipt.outcome,
			asker: toScout.map(msg => msg.fromInstance),
			a: owedRows(a.instanceId),
			b: owedRows(b.instanceId),
		}).toEqual({ outcome: "injected", asker: [a.instanceId], a: [["Scout", false]], b: [] });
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
	it("takes the name's holder when an agent:// write without its session handle starts", async () => {
		// If this regresses, a write whose tool session gives no session handle (the handle is optional) is stamped
		// with an asker only when it enters the bus, after an await: a conversation that took the name in between is
		// recorded as asking, and the woken agent's automatic answer is delivered to that conversation.
		const planner = sender();
		const toPlanner = admitted(planner);
		const next = realSession("Planner");
		const toNext = admitted(next);
		const scout = idleSubagent("Scout");
		const relays = relayReceipts();
		const tools = {
			cwd: process.cwd(),
			hasUI: false,
			settings: Settings.isolated({ "launch.enabled": false }),
			agentRegistry: registry,
			getAgentId: () => "Planner",
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		} as unknown as ToolSession;
		const writing = InternalUrlRouter.instance().write("agent://Scout", "status?", { session: tools });
		// Another conversation takes the name before the write's continuation.
		register("Planner", next, { kind: "main" });
		expect((await writing)?.isError).not.toBe(true);
		await scout.settled();
		expect({
			toPlanner,
			toNext,
			relays: relays.map(({ message, receipt }) => [message.toInstance, receipt.outcome]),
		}).toEqual({ toPlanner: [], toNext: [], relays: [[planner.instanceId, "failed"]] });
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
		// If this regresses, `RemoteIrcBus.sentSince`/`recordReply` drop the instance, so on a worker a reply to one
		// conversation of a name counts toward another, and a wake relay thinks it already answered when it did not.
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
