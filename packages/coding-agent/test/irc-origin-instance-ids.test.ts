/**
 * IRC delivery by session instance: a send records the sender's and the recipient's session-instance ids where
 * it starts, and only the endpoint that still has the recipient's id admits the body. These tests drive real
 * `AgentSession`s through the write tool, the bus, the lifecycle, the wait tool and the wake-turn relay, and
 * swap, renew, park, kill or replace the recipient between the send's start and its admission.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, TOOL_INTERRUPT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcDeliveryReceipt, IrcMessage, IrcSessionDelivery } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	kCapturedInstance,
	refInstanceId,
} from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { enqueueSend, resolvedRecipient } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { sendStepReport, stepReportRoute } from "@oh-my-pi/pi-coding-agent/task/steps";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";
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
	return { manager, notices, release: gate.resolve, settle };
}

/** `write agent://<to>` from `sender`, whose own session is `self` (on transcript `sessionFile`); returns the job id. */
async function write(
	sender: string,
	self: AgentSession,
	manager: AsyncJobManager,
	to: string,
	body: string,
	sessionFile: string | null = null,
) {
	const tool = new WriteTool({
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(),
		agentRegistry: registry,
		asyncJobManager: manager,
		getAgentId: () => sender,
		getSessionFile: () => sessionFile,
		getSessionSpawns: () => null,
		getAgentSession: () => self,
	} as ToolSession);
	const result = await tool.execute(`write-${to}`, { path: `agent://${to}`, content: body });
	const jobId = result.details?.message?.jobId;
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

/** Receipts of the wake-turn relays the bus answers from now on. */
function relayReceipts(): Array<{ message: IrcMessage; receipt: IrcDeliveryReceipt }> {
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	const relays: Array<{ message: IrcMessage; receipt: IrcDeliveryReceipt }> = [];
	vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
		const receipt = await send(message, signal);
		if (message.wakeRelay) relays.push({ message: { ...message, id: "", ts: 0 }, receipt });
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
	opts: { parentId?: string; jobManager?: AsyncJobManager; hold?: Promise<void>; deferWake?: boolean } = {},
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
		deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg),
		asyncJobManager: opts.jobManager,
	} as unknown as AgentSession;
	registry.register({ id, displayName: "task", kind: "sub", status: "idle", session, parentId: opts.parentId });
	attachIrcWakeTurnMonitor(session, { id, agent: wakeAgent, storeMaskCwd: "/tmp" });
	return {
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
		const jobId = await write("Planner", planner, manager, "Worker", "for A");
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
			const jobId = await write("Planner", planner, manager, "Worker", "for A");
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
		const first = await write("Planner", planner, manager, "Worker", "first");
		await lifecycle.park("Worker");
		expect(registry.get("Worker")).toMatchObject({ status: "parked", session: null, instanceId: a.instanceId });
		const second = await write("Planner", planner, manager, "Worker", "second");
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
		const before = await write("Planner", planner, manager, "Worker", "addressed before the kill");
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
		const after = await write("Planner", planner, manager, "Worker", "sent after the kill");
		await settle();
		expect({ revivals, bodies, status: manager.getJob(after)?.status }).toEqual({
			revivals: 1,
			bodies: ["sent after the kill"],
			status: "completed",
		});
	});

	it("addresses a message held for a spawn that has not started to the id its launch fixed", async () => {
		// If this regresses, the held message carries no instance and any later agent of the same name takes it.
		const planner = sender();
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		const start = Promise.withResolvers<string>();
		cleanups.push(() => start.resolve("done"));
		manager.register("task", "Queued", () => start.promise, {
			id: "Queued",
			agentId: "Queued",
			ownerId: "Planner",
			queued: true,
			agentInstanceId: "launch-instance-1",
		});
		const jobId = await write("Planner", planner, manager, "Queued", "use v2");
		await manager.getJob(jobId)?.promise;
		const bus = IrcBus.global();
		expect(bus.take("Queued", undefined, "a-later-agent-of-that-name")).toBeUndefined();
		expect(bus.take("Queued", undefined, "launch-instance-1")).toMatchObject({
			body: "use v2",
			toInstance: "launch-instance-1",
		});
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
		"reports a waited message delivered only once the waiting session took it under its id (/new in between: %p)",
		async renew => {
			// If this regresses, the bus reports a message delivered the moment a wait takes it, and the waiting
			// session that started a new conversation before taking it gets it there, or the sender is told it
			// arrived when it never did.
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
			const toReader = admitted(reader);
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
			if (renew) {
				// The reader starts a new conversation between the bus offering it the message and its session
				// taking it.
				const deliver = reader.deliverIrcMessage.bind(reader);
				vi.spyOn(reader, "deliverIrcMessage").mockImplementationOnce(async message => {
					await reader.newSession();
					return deliver(message);
				});
			}
			const receipt = await IrcBus.global().send({ from: "Main", to: "Child", body: "answer" });
			if (renew) {
				expect(receipt.outcome).toBe("failed");
				expect(receipt.error).toContain(REFUSED);
				expect(toReader).toEqual([]);
				expect(await stillPending(waiting)).toBe(true);
			} else {
				expect(["injected", "woken"]).toContain(receipt.outcome);
				expect((await waiting).details).toMatchObject({ op: "wait", interrupted: true });
				expect(toReader).toEqual(["answer"]);
			}
		},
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
		expect((await IrcBus.global().send({ from: "Planner", to: "Peer", body: "status?" })).outcome).toBe("woken");
		if (renew) await planner.newSession();
		hold.resolve();
		await peer.settled();
		expect({ toPlanner, outcomes: relays.map(relay => relay.receipt.outcome) }).toEqual(
			renew ? { toPlanner: [], outcomes: ["failed"] } : { toPlanner: ["the answer"], outcomes: ["woken"] },
		);
	});

	it.each([
		["another agent, both fileless", null, null, true],
		["a new agent on the waker's transcript", "/tmp/a/Planner.jsonl", "/tmp/a/Planner.jsonl", true],
		["another tree's agent on its own transcript", "/tmp/a/Planner.jsonl", "/tmp/b/Planner.jsonl", true],
		["nobody, both fileless (control)", null, null, false],
		["nobody, on a transcript (control)", "/tmp/a/Planner.jsonl", "/tmp/b/Planner.jsonl", false],
	] as const)("when %s takes the waker's name, past 4,096 later sends", async (_label, fileA, fileB, replace) => {
		// If this regresses, the relay is addressed by the waker's name when the turn ends, and the agent that
		// took the name gets the answer, however long ago the wake was.
		const hold = Promise.withResolvers<void>();
		const a = realSession("Planner");
		const toA = admitted(a);
		register("Planner", a, { sessionFile: fileA });
		const peer = idleSubagent("Peer", { hold: hold.promise });
		const bus = IrcBus.global();
		expect((await bus.send({ from: "Planner", to: "Peer", body: "status?" })).outcome).toBe("woken");
		const b = realSession("Planner");
		const toB = admitted(b);
		if (replace) register("Planner", b, { sessionFile: fileB });
		// Unrelated routes: nothing here answers the wake or ages anything the relay needs.
		for (let sent = 0; sent < 4096; sent++) {
			expect((await bus.send({ from: "Other", to: `nobody-${sent}`, body: "x" })).outcome).toBe("failed");
		}
		hold.resolve();
		await peer.settled();
		expect({ toA, toB }).toEqual(replace ? { toA: [], toB: [] } : { toA: ["the answer"], toB: [] });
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
			const toMain = admitted(main);
			registry.register({ id: "Main", displayName: "Main", kind: "main", session: main, status: "idle" });
			const jobManager = new AsyncJobManager({});
			cleanups.push(() => jobManager.dispose());
			const delivered: string[] = [];
			jobManager.registerDeliverySink("Main", (_jobId, text) => {
				delivered.push(text);
			});
			const child = idleSubagent("Child", { parentId: "Main", jobManager, deferWake: true });
			expect((await IrcBus.global().send({ from: "Main", to: "Child", body: "work" })).outcome).toBe("woken");
			if (renew) await main.newSession();
			child.wakeDeferred();
			await child.settled();
			const jobs = jobManager.getAllJobs({ ownerId: "Main" }).filter(job => job.type === "task");
			expect({ jobs: jobs.length, delivered: delivered.length, toMain }).toEqual(
				renew ? { jobs: 0, delivered: 0, toMain: [] } : { jobs: 1, delivered: 1, toMain: [] },
			);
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
			const message = (body: string, toInstance: string): IrcMessage => ({
				id: body,
				from: "Planner",
				to: "Worker",
				body,
				ts: 1,
				toInstance,
			});
			const during: Array<Promise<IrcSessionDelivery>> = [];
			// The session announces the id the transition starts as soon as it takes it.
			let fired = false;
			cleanups.push(
				session.subscribeWakeState(() => {
					// Once: a delivery the session admitted notifies these listeners again.
					if (fired || session.instanceId === original) return;
					fired = true;
					during.push(session.deliverIrcMessage(message("to the new id", session.instanceId)));
					during.push(session.deliverIrcMessage(message("to the old id", original)));
				}),
			);
			if (rollBack) vi.spyOn(session.sessionManager, "newSession").mockRejectedValueOnce(new Error("disk full"));
			await session.newSession().catch(() => undefined);
			expect(await Promise.all(during)).toEqual(["refused", "refused"]);
			expect(session.instanceId === original).toBe(rollBack);
			expect(["injected", "woken"]).toContain(await session.deliverIrcMessage(message("after", session.instanceId)));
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
				const message = (body: string, toInstance: string): IrcMessage => ({
					id: body,
					from: "Planner",
					to: "Worker",
					body,
					ts: 1,
					toInstance,
				});
				expect(await session.deliverIrcMessage(message("for the old one", before))).toBe("refused");
				expect(["injected", "woken"]).toContain(
					await session.deliverIrcMessage(message("for this one", session.instanceId)),
				);
				expect(bodies).toEqual(["for this one"]);
			} finally {
				// Before its directory goes.
				await session.dispose();
			}
		},
	);
});

/** An IRC message to `Worker` addressed to session instance `toInstance`. */
function messageTo(body: string, toInstance: string): IrcMessage {
	return { id: body, from: "Planner", to: "Worker", body, ts: 1, toInstance };
}

describe("a write is addressed once, from the sender's own view", () => {
	it.each([false, true])(
		"takes the record its own lookup returned when another tree's agent takes the name right after it (swap: %p)",
		async swap => {
			// If this regresses, the write looks the name up a second time to address it, and the agent that took the
			// name between the two lookups gets the body.
			const planner = sender();
			const { manager, settle } = queue("Planner");
			const a = realSession("Worker");
			const b = realSession("Worker");
			const toA = admitted(a);
			const toB = admitted(b);
			register("Worker", a);
			const get = registry.get.bind(registry);
			let lookups = 0;
			vi.spyOn(registry, "get").mockImplementation(id => {
				const ref = get(id);
				if (id === "Worker" && lookups++ === 0 && swap) register("Worker", b);
				return ref;
			});
			const jobId = await write("Planner", planner, manager, "Worker", "for A");
			await settle();
			expect({ toA, toB, status: manager.getJob(jobId)?.status }).toEqual(
				swap ? { toA: [], toB: [], status: "failed" } : { toA: ["for A"], toB: [], status: "completed" },
			);
		},
	);

	it.each([null, "/tmp/irc-origin-root/Planner.jsonl"])(
		"refuses a write whose name had no holder when sent once an agent takes it meanwhile (sender transcript: %p)",
		async sessionFile => {
			// If this regresses, the message job looks the name up again and delivers to whoever registered it after
			// the send, though no discovery of the sender's own tree found it.
			const planner = sender();
			const { manager, notices, settle } = queue("Planner");
			const b = realSession("Worker");
			const toB = admitted(b);
			const jobId = await write("Planner", planner, manager, "Worker", "for nobody yet", sessionFile);
			register("Worker", b);
			await settle();
			expect({ toB, status: manager.getJob(jobId)?.status }).toEqual({ toB: [], status: "failed" });
			expect(notices.join("\n")).toContain("is not running");
		},
	);
});

describe("a parent's wake job goes to the conversation it is for", () => {
	/** The parent `Main`, a real session whose delivery sink names its own instance. */
	function parent(jobManager: AsyncJobManager, into: string[]): AgentSession {
		const main = realSession("Main");
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: main, status: "idle" });
		jobManager.registerDeliverySink(
			"Main",
			(_jobId, text) => {
				into.push(text);
			},
			{ instanceId: () => main.instanceId },
		);
		return main;
	}

	it.each([false, true])(
		"does not hand a wake answer to another agent that took the parent's name before it settled (replaced: %p)",
		async replaced => {
			// If this regresses, the job manager hands the child's answer to whatever sink holds the parent's name when
			// the turn ends: the replacement's.
			const jobManager = new AsyncJobManager({});
			cleanups.push(() => jobManager.dispose());
			const toA: string[] = [];
			const toB: string[] = [];
			parent(jobManager, toA);
			const hold = Promise.withResolvers<void>();
			const child = idleSubagent("Child", { parentId: "Main", jobManager, hold: hold.promise });
			expect((await IrcBus.global().send({ from: "Main", to: "Child", body: "work" })).outcome).toBe("woken");
			if (replaced) parent(jobManager, toB);
			hold.resolve();
			await child.settled();
			expect({ toA: toA.length, toB: toB.length }).toEqual(replaced ? { toA: 0, toB: 0 } : { toA: 1, toB: 0 });
		},
	);

	it("gives the wake job to the parent's current conversation when a batch also holds an older one's message", async () => {
		// If this regresses, the first parent record in the batch decides: the older conversation's, so no job is
		// registered and the answer goes as a relay the older conversation refuses.
		const jobManager = new AsyncJobManager({});
		cleanups.push(() => jobManager.dispose());
		const delivered: string[] = [];
		const main = parent(jobManager, delivered);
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

describe("conversation identity when an outer switch rolls back before its nested /new commits", () => {
	it.each([false, true])(
		"refuses mail addressed to the conversation before the new one (overlap: %p)",
		async overlap => {
			// If this regresses, the outer switch's rollback puts the original id back while the nested /new is still
			// open, the nested commit keeps whatever id is current, and the new conversation gets the original id: mail
			// addressed to the original conversation lands in the new one. (Reviewer probe shape.)
			using home = TempDir.createSync("@omp-overlap-home-");
			using targetDir = TempDir.createSync("@omp-overlap-target-");
			const session = realSession("Worker", undefined, SessionManager.create(home.path(), home.path()));
			const target = SessionManager.createEmptySessionFile(targetDir.path());
			register("Worker", session);
			const original = session.instanceId;
			const originalSessionId = session.sessionManager.getSessionId();
			const bodies = admitted(session);
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const newManagerSession = session.sessionManager.newSession.bind(session.sessionManager);
			let nested: Promise<boolean> | undefined;
			if (overlap) {
				vi.spyOn(session.sessionManager, "newSession").mockImplementationOnce(async (...args) => {
					reached.resolve();
					await release.promise;
					return newManagerSession(...args);
				});
			}
			try {
				const outer = await session.switchSession(target, {
					onCwdChange: async () => {
						if (overlap) {
							nested = session.newSession();
							const notHeld = nested.then(() => {
								throw new Error("nested /new was not held");
							});
							await Promise.race([reached.promise, notHeld]);
						}
						return false;
					},
				});
				expect(outer).toBe(false);
				if (overlap) expect(nested).toBeDefined();
				release.resolve();
				expect(await (nested ?? session.newSession())).toBe(true);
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
				release.resolve();
				await nested?.catch(() => {});
				await session.dispose();
			}
		},
		30_000,
	);
});

describe("a parent steer that enters a wake already in flight", () => {
	it.each([
		{ replace: false, fileBacked: false },
		{ replace: true, fileBacked: false },
		{ replace: false, fileBacked: true },
		{ replace: true, fileBacked: true },
	])(
		"keeps the result bound to the parent that sent the steer (replace: $replace, transcript: $fileBacked)",
		async ({ replace, fileBacked }) => {
			// If this regresses, the steer carries only the parent's name, and the wake result is bound to whatever holds
			// that name when the steer is consumed: the replacement. (Reviewer probe shape.)
			const a = sender("Main");
			const b = realSession("Main");
			sender("Planner");
			const manager = new AsyncJobManager({});
			cleanups.push(() => manager.dispose());
			const toA: string[] = [];
			const toB: string[] = [];
			manager.registerDeliverySink(
				"Main",
				(_id, text) => {
					toA.push(text);
				},
				{ instanceId: () => a.instanceId },
			);
			// On a transcript the child's turn publishes its report as an artifact, which a result that bypasses the
			// wake job (the owner instance changed) carries: that path must stay bound to the parent that asked too.
			const home = fileBacked ? TempDir.createSync("@omp-steer-child-") : undefined;
			const childManager = home ? SessionManager.create(home.path(), home.path()) : SessionManager.inMemory();
			const session = realSession("Child", undefined, childManager, manager);
			if (home) {
				// The session goes before its directory.
				cleanups.push(async () => {
					await session.dispose();
					home.removeSync();
				});
			}
			register("Child", session, { parentId: "Main" });
			// On a transcript the turn writes its report artifact, so its result can bypass the wake job.
			attachIrcWakeTurnMonitor(session, {
				id: "Child",
				agent: wakeAgent,
				storeMaskCwd: process.cwd(),
				...(home ? { artifactsDir: home.path() } : {}),
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const taken = Promise.withResolvers<void>();
			cleanups.push(
				session.agent.addBeforeModelCallHook(async () => {
					entered.resolve();
					await release.promise;
				}),
			);
			cleanups.push(
				session.subscribe(event => {
					if (event.type === "message_end" && session.isParentIrcSteer(event.message)) taken.resolve();
				}),
			);
			const bus = IrcBus.global();
			try {
				expect((await bus.send({ from: "Planner", to: "Child", body: "start a peer wake" })).outcome).toBe("woken");
				await entered.promise;
				expect(session.isStreaming).toBe(true);
				const steer = await bus.send({ from: "Main", to: "Child", fromInstance: a.instanceId, body: "work for A" });
				expect(steer.outcome).toBe("injected");
				expect(manager.getAllJobs({ ownerId: "Main" }).filter(job => job.type === "task")).toHaveLength(0);
				if (replace) {
					registry.register({ id: "Main", displayName: "Main", kind: "main", session: b, status: "idle" });
					manager.registerDeliverySink(
						"Main",
						(_id, text) => {
							toB.push(text);
						},
						{ instanceId: () => b.instanceId },
					);
				}
				release.resolve();
				await taken.promise;
				await session.waitForIdle();
				await session.waitForTurnObservations();
				await session.waitForIrcReplies();
				await manager.waitForAll();
				await manager.drainDeliveries();
				const job = manager.getAllJobs({ ownerId: "Main" }).find(candidate => candidate.type === "task");
				expect({ boundToReplacement: job?.ownerInstanceId === b.instanceId, toA, toB }).toEqual(
					replace
						? { boundToReplacement: false, toA: [], toB: [] }
						: { boundToReplacement: false, toA: [expect.stringContaining("Done")], toB: [] },
				);
			} finally {
				release.resolve();
			}
		},
		30_000,
	);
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
			const jobId = await write("Planner", planner, manager, "Worker", "for a killed agent", rootFile);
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
});

describe("answer bookkeeping counts an answer only toward the instance that asked", () => {
	it.each([false, true])("a job result for another conversation of the asker leaves the ask owed (same: %p)", same => {
		// If this regresses, a job result bound to one conversation of a name marks the question another conversation
		// of that name asked as answered, and its reply wait stops waiting for the answer it is owed.
		const bus = IrcBus.global();
		registry.register({ id: "Scout", displayName: "Scout", kind: "sub", session: null, status: "running" });
		bus.park({ from: "Planner", to: "Scout", body: "which file?", fromInstance: "planner-B" });
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose());
		manager.publishCompleted(
			"task",
			"Scout",
			{ text: "src/a.ts" },
			{ agentId: "Scout", ownerId: "Planner", ownerInstanceId: same ? "planner-B" : "planner-A" },
		);
		expect(bus.unansweredSends("Planner", 0).map(row => row.to)).toEqual(same ? [] : ["Scout"]);
	});
});

describe("a stepped child's reports", () => {
	it("reach no agent that takes the spawner's name after the drive started", async () => {
		// If this regresses, a route built when the spawner had no record names no instance, the bus addresses the
		// report as it enters, and an agent that took the name since receives it.
		const route = stepReportRoute("Child", { instanceId: "child-1" }, "Ghost");
		const ghost = realSession("Ghost");
		const toGhost = admitted(ghost);
		register("Ghost", ghost);
		await sendStepReport(route, "step one done");
		expect(toGhost).toEqual([]);
	});
});

describe("an owner-woken turn that ends on an unanswered tool result", () => {
	it.each([false, true])(
		"publishes its failure bound to the owner conversation that woke it (that conversation left: %p)",
		async left => {
			// If this regresses, the failure of a turn whose owner conversation has gone is published by the owner's
			// name alone, and the conversation that now holds the name receives a failure it never asked about.
			const main = sender("Main");
			const manager = new AsyncJobManager({});
			cleanups.push(() => manager.dispose());
			const toMain: string[] = [];
			manager.registerDeliverySink(
				"Main",
				(_id, text) => {
					toMain.push(text);
				},
				{ instanceId: () => main.instanceId },
			);
			// The turn calls a tool that does not exist, and stops without answering its result (every later model
			// answer is empty, also any the session retries).
			const session = realSession("Child", undefined, SessionManager.inMemory(), manager, [
				{ content: [{ type: "toolCall", name: "no_such_tool", arguments: {} }] },
				...Array.from({ length: 20 }, () => ({ content: [] })),
			]);
			register("Child", session, { parentId: "Main" });
			attachIrcWakeTurnMonitor(session, { id: "Child", agent: wakeAgent, storeMaskCwd: process.cwd() });
			const asker = left ? "a-conversation-main-left" : main.instanceId;
			const wake = await IrcBus.global().send({ from: "Main", to: "Child", fromInstance: asker, body: "do it" });
			expect(wake.outcome).toBe("woken");
			await session.waitForIdle();
			await session.waitForTurnObservations();
			await session.waitForIrcReplies();
			await manager.waitForAll();
			await manager.drainDeliveries();
			const jobs = manager.getAllJobs({ ownerId: "Main" }).filter(job => job.type === "task");
			expect(jobs.map(job => ({ status: job.status, owner: job.ownerInstanceId }))).toEqual([
				{ status: "failed", owner: asker },
			]);
			expect(toMain.length).toBe(left ? 0 : 1);
		},
		30_000,
	);
});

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
			vi.spyOn(persistedAgents, "ensurePersistedRoster").mockImplementation(async () => {
				registry.bindLiveName("Journal", "Live", journal);
				return rootFile;
			});
			const jobId = await write("Planner", planner, manager, "Journal", "for the journal", rootFile);
			await settle();
			expect({ toLive, status: manager.getJob(jobId)?.status }).toEqual(
				ownTree ? { toLive: ["for the journal"], status: "completed" } : { toLive: [], status: "failed" },
			);
		},
	);
});
