import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { type IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import * as mesh from "@oh-my-pi/pi-coding-agent/irc/mesh";
import { type MeshMessageFields, peerMessage } from "@oh-my-pi/pi-coding-agent/irc/mesh-link";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { IdleRecord } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { AsyncNotifyEntry } from "@oh-my-pi/pi-coding-agent/session/async-notify";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ASYNC_NOTIFY_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { createSessionDefaults } from "../helpers/session-defaults";
import { until } from "../helpers/tcodingagen21";

type IrcWakeObserver = (records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

const wakeAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

interface FakeSession {
	session: AgentSession;
	/** Messages delivered into this session via deliverIrcMessage. */
	delivered: IrcMessage[];
	/** Display-only relay observations emitted on this session. */
	relayed: CustomMessage[];
	/** Outcome the fake reports (busy vs idle recipient). */
	setOutcome: (outcome: "injected" | "woken") => void;
	/** Cause the next deliverIrcMessage call to throw. */
	setError: (error: Error) => void;
}

function makeFakeSession(): FakeSession {
	let outcome: "injected" | "woken" = "injected";
	let nextError: Error | null = null;
	const delivered: IrcMessage[] = [];
	const relayed: CustomMessage[] = [];
	const session = {
		isStreaming: true,
		deliverIrcMessage: async (msg: IrcMessage) => {
			if (nextError) {
				const err = nextError;
				nextError = null;
				throw err;
			}
			delivered.push(msg);
			return outcome;
		},
		emitIrcRelayObservation: (record: CustomMessage) => {
			relayed.push(record);
		},
	};
	return {
		session: session as unknown as AgentSession,
		delivered,
		relayed,
		setOutcome: value => {
			outcome = value;
		},
		setError: error => {
			nextError = error;
		},
	};
}

function createRealSession(overrides: Record<string, unknown> = {}): {
	session: AgentSession;
	sessionManager: SessionManager;
} {
	const sessionManager = SessionManager.inMemory("/tmp");
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				systemPrompt: ["system prompt"],
				messages: [],
				tools: [],
			},
		}),
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, ...overrides }),
		modelRegistry: {} as never,
	});
	return { session, sessionManager };
}

describe("IRC", () => {
	let registry: AgentRegistryApi;
	let bus: IrcBusApi;

	const sessions: AgentSession[] = [];
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registry = AgentRegistry.global();
		bus = IrcBus.global();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		for (const session of sessions.splice(0)) {
			await session.dispose();
		}
	});

	function registerFake(id: string, kind: "main" | "sub" = "sub", status?: "idle") {
		const fake = makeFakeSession();
		registry.register({ id, kind, displayName: kind === "main" ? "main" : "task", session: fake.session, status });
		return fake;
	}

	const send = (from: string, to: string, body: string) => bus.send({ from, to, body });
	/** The address of the agent that holds `id` now: a delivery binds a message to it, so it reads as that agent. */
	const readerOf = (id: string) => registry.get(id)?.address;
	/** Another instance's agents, reached over a mesh whose `send` records each call. */
	const mockMesh = () => {
		const meshSend = vi.fn(
			async (
				peer: { pid: number; id?: string },
				_from: string,
				_body: string,
				_progress?: boolean,
				_fields?: MeshMessageFields,
			) => ({
				to: `${peer.pid}/${peer.id}`,
				outcome: "injected" as const,
			}),
		);
		vi.spyOn(mesh, "agentMesh").mockReturnValue({ send: meshSend } as never);
		return meshSend;
	};

	describe("IrcBus", () => {
		it("send delivers to a live recipient and reports the session outcome", async () => {
			const sub = registerFake("0-Sub");

			sub.setOutcome("injected");
			const injected = await send("0-Main", "0-Sub", "ping");
			expect(injected).toEqual({ to: "0-Sub", outcome: "injected" });

			sub.setOutcome("woken");
			const woken = await send("0-Main", "0-Sub", "ping again");
			expect(woken.outcome).toBe("woken");

			expect(sub.delivered.map(msg => msg.body)).toEqual(["ping", "ping again"]);
			expect(sub.delivered[0]?.from).toBe("0-Main");
			expect(sub.delivered[0]?.id).toBeTruthy();
			expect(bus.take("0-Sub", undefined, readerOf("0-Sub"))).toBeUndefined();
		});

		it("sends a remote-only message over the mesh alone, though an agent of this process holds the id", async () => {
			const remote = `${process.pid + 1}/Peer`;
			const meshSend = mockMesh();
			const local = registerFake(remote);
			const sub = registerFake("0-Sub");
			const sent = await bus.send({ from: "0-A", to: remote, body: "answer", remoteOnly: true });
			// Control: without remoteOnly, the agent here takes it.
			await bus.send({ from: "0-A", to: remote, body: "local answer" });
			// An id that names no other instance's agent reaches no agent.
			const unreachable = await bus.send({ from: "0-A", to: "0-Sub", body: "answer", remoteOnly: true });
			expect({
				sent: sent.outcome,
				unreachable: unreachable.outcome,
				mesh: meshSend.mock.calls.map(([peer, , body]) => [peer, body]),
				local: local.delivered.map(msg => msg.body),
				sub: sub.delivered.length,
			}).toEqual({
				sent: "injected",
				unreachable: "failed",
				mesh: [[{ pid: process.pid + 1, id: "Peer" }, "answer"]],
				local: ["local answer"],
				sub: 0,
			});
		});

		it("counts a send as sent to the agent it reached alone, not to another agent of its id", async () => {
			const since = Date.now();
			registerFake("0-S");
			const first = readerOf("0-S");
			await bus.send({ from: "0-A", to: "0-S", body: "hi" });
			registry.unregister("0-S");
			registerFake("0-S");
			const second = readerOf("0-S");
			bus.park({ from: "0-A", to: "0-P", toAddress: 7, body: "held" });
			const remote = `${process.pid + 1}/Peer`;
			mockMesh();
			await bus.send({ from: "0-A", to: remote, body: "over the mesh" });
			expect({
				first: bus.sentSince("0-A", "0-S", since, { address: first }),
				second: bus.sentSince("0-A", "0-S", since, { address: second }),
				mesh: bus.sentSince("0-A", "0-S", since, { viaMesh: true }),
				anyAgent: bus.sentSince("0-A", "0-S", since),
				parked: bus.sentSince("0-A", "0-P", since, { address: 7 }),
				parkedOther: bus.sentSince("0-A", "0-P", since, { address: 8 }),
				remote: bus.sentSince("0-A", remote, since, { viaMesh: true }),
				remoteHere: bus.sentSince("0-A", remote, since, { address: second }),
				later: bus.sentSince("0-A", "0-S", Date.now() + 1000, { address: first }),
			}).toEqual({
				first: true,
				second: false,
				mesh: false,
				anyAgent: true,
				parked: true,
				parkedOther: false,
				remote: true,
				remoteHere: false,
				later: false,
			});
		});

		it("stamps no address of an agent of this process on a message another instance sent over the mesh", async () => {
			const sender = { pid: process.pid + 1, id: "Peer" };
			const id = `${sender.pid}/${sender.id}`;
			registerFake(id);
			const recipient = registerFake("0-Sub");
			await bus.send(peerMessage(sender, undefined, { to: "0-Sub", body: "status?" }));
			// Control: the agent here that holds the id carries its address when it sends.
			await bus.send({ from: id, to: "0-Sub", body: "local" });
			expect(
				recipient.delivered.map(msg => ({ body: msg.body, viaMesh: msg.viaMesh, fromAddress: msg.fromAddress })),
			).toEqual([
				{ body: "status?", viaMesh: true, fromAddress: undefined },
				{ body: "local", viaMesh: undefined, fromAddress: readerOf(id) },
			]);
		});

		it("relays only subagent-to-subagent traffic to the main UI", async () => {
			const main = registerFake("Main", "main");
			registerFake("0-A");
			registerFake("0-B");

			await send("Main", "0-A", "outbound from main");
			await send("0-A", "Main", "inbound to main");
			await send("0-A", "0-B", "sibling note");

			expect(main.relayed).toHaveLength(1);
			expect(main.relayed[0]?.details).toEqual({ from: "0-A", to: "0-B", body: "sibling note" });
		});

		it("send to an unknown agent or a killed one without a transcript fails", async () => {
			const unknown = await send("0-Main", "0-Ghost", "hello?");
			expect(unknown.outcome).toBe("failed");

			const sub = registerFake("0-Dead");
			registry.setStatus("0-Dead", "aborted");
			const aborted = await send("0-Main", "0-Dead", "hello?");
			expect(aborted.outcome).toBe("failed");
			expect(sub.delivered).toEqual([]);
		});

		it("send revives a killed recipient from its transcript", async () => {
			const sub = makeFakeSession();
			sub.setOutcome("woken");
			registry.register({
				id: "0-Killed",
				displayName: "task",
				kind: "sub",
				session: null,
				sessionFile: "/tmp/0-Killed.jsonl",
				status: "aborted",
			});
			AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
				async () => async () => sub.session,
				() => 0,
			);

			const receipt = await send("0-Main", "0-Killed", "continue where you stopped");

			expect(receipt.outcome).toBe("revived");
			expect(sub.delivered.map(msg => msg.body)).toEqual(["continue where you stopped"]);
			expect(registry.get("0-Killed")?.status).toBe("idle");
		});

		it("send surfaces recipient delivery errors as failed", async () => {
			const sub = registerFake("0-Sub");
			sub.setError(new Error("boom"));
			const receipt = await send("0-Main", "0-Sub", "ping");
			expect(receipt).toEqual({ to: "0-Sub", outcome: "failed", error: "boom" });
			expect((await bus.wait("0-Sub", {}, 5, undefined, { reader: readerOf("0-Sub") }))?.body).toBe("ping");
		});

		it("send revives a parked recipient through the lifecycle manager", async () => {
			const sub = makeFakeSession();
			sub.setOutcome("woken");
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", {
				idleTtlMs: 0,
				revive: async () => sub.session,
			});

			const receipt = await send("0-Main", "0-Parked", "wake up");
			expect(receipt.outcome).toBe("revived");
			expect(sub.delivered.map(msg => msg.body)).toEqual(["wake up"]);
			expect(registry.get("0-Parked")?.status).toBe("idle");
		});

		it("send fails cleanly when a parked recipient has no reviver", async () => {
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", { idleTtlMs: 0 });
			const receipt = await send("0-Main", "0-Parked", "wake up");
			expect(receipt.outcome).toBe("failed");
			expect(receipt.error).toBeTruthy();
		});

		it("custom-registry bus delivers live without gating on global park state for the same id", async () => {
			// Global lifecycle has this id adopted + mid-park; a bus on a separate
			// registry must NOT consult that unrelated state for its live recipient.
			const globalStub = makeFakeSession();
			registry.register({
				id: "0-Sub",
				displayName: "task",
				kind: "sub",
				session: globalStub.session,
				sessionFile: "/tmp/0-Sub.jsonl",
				status: "idle",
			});
			const dispose = Promise.withResolvers<void>();
			globalStub.session.dispose = () => dispose.promise;
			AgentLifecycleManager.global().adopt("0-Sub", { idleTtlMs: 0 });
			const parking = AgentLifecycleManager.global().park("0-Sub");

			const customRegistry = new AgentRegistry();
			const customBus = new IrcBus(customRegistry);
			const live = makeFakeSession();
			live.setOutcome("injected");
			customRegistry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: live.session });

			try {
				const receipt = await customBus.send({ from: "0-Main", to: "0-Sub", body: "hi" });
				expect(receipt).toEqual({ to: "0-Sub", outcome: "injected" });
				expect(live.delivered.map(msg => msg.body)).toEqual(["hi"]);
				expect(globalStub.delivered).toEqual([]);
			} finally {
				dispose.resolve();
				await parking;
			}
		});

		it.each([0, 1, 3])("delivers before detach or coalesces %i sends during dispose", async afterDetach => {
			const id = "0-Parking";
			const live = makeFakeSession();
			const revived = makeFakeSession();
			const dispose = Promise.withResolvers<void>();
			const disposing = Promise.withResolvers<void>();
			const disposeLive = vi.fn(async () => {
				disposing.resolve();
				await dispose.promise;
			});
			live.session.dispose = disposeLive;
			const revive = vi.fn(async () => revived.session);
			registry.register({
				id,
				displayName: "task",
				kind: "sub",
				session: live.session,
				sessionFile: `/tmp/${id}.jsonl`,
				status: "idle",
			});
			const lifecycle = AgentLifecycleManager.global();
			lifecycle.adopt(id, { idleTtlMs: 0, revive });
			const parking = lifecycle.park(id);
			const messages = Array.from({ length: afterDetach || 1 }, (_, i) => `message ${i}`);
			if (afterDetach) {
				await disposing.promise;
				expect(registry.get(id)).toMatchObject({ status: "parked", session: null });
			}
			let delivered = false;
			const sending = Promise.all(messages.map(body => bus.send({ from: "0-Main", to: id, body }))).then(
				receipts => {
					delivered = true;
					return receipts;
				},
			);
			try {
				if (afterDetach) {
					await Promise.resolve();
					await Promise.resolve();
					expect(delivered).toBe(false);
					expect(revive).not.toHaveBeenCalled();
					expect(bus.take(id, undefined, readerOf(id))).toBeUndefined();
				}
			} finally {
				dispose.resolve();
			}
			const receipts = await sending;
			await parking;
			expect(receipts.map(receipt => receipt.outcome)).toEqual(
				messages.map(() => (afterDetach ? "revived" : "injected")),
			);
			const recipient = afterDetach ? revived : live;
			expect(recipient.delivered.map(message => message.body).sort()).toEqual(messages);
			expect((afterDetach ? live : revived).delivered).toEqual([]);
			expect(disposeLive).toHaveBeenCalledTimes(afterDetach ? 1 : 0);
			expect(revive).toHaveBeenCalledTimes(afterDetach ? 1 : 0);
			expect(registry.get(id)?.session).toBe(recipient.session);
			expect(bus.take(id, undefined, readerOf(id))).toBeUndefined();
		});

		it("wait intercepts only matching sends, without leaving an inbox copy", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-A");
			registerFake("0-B");
			const waiting = bus.wait("0-Main", { from: "0-B" }, 1_000, undefined, { reader: readerOf("0-Main") });
			await send("0-A", "0-Main", "for the session");
			expect(await send("0-B", "0-Main", "for the waiter")).toMatchObject({ outcome: "injected" });
			expect(await waiting).toMatchObject({ from: "0-B", body: "for the waiter" });
			expect(main.delivered.map(msg => msg.body)).toEqual(["for the session"]);
			expect(bus.take("0-Main", undefined, readerOf("0-Main"))).toBeUndefined();
		});

		it("wait drains an already-pending mailbox message first", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			main.setError(new Error("temporarily unavailable"));
			const receipt = await send("0-Sub", "0-Main", "earlier");
			expect(receipt.outcome).toBe("failed");

			// Resolves from the mailbox synchronously; the timeout never fires.
			const msg = await bus.wait("0-Main", { from: "0-Sub" }, 5, undefined, { reader: readerOf("0-Main") });
			expect(msg?.body).toBe("earlier");
			expect(bus.take("0-Main", undefined, readerOf("0-Main"))).toBeUndefined();
		});

		it("wait does not leak the waiter after timeout or abort", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			// Timed-out waiter is removed: a later send goes to normal delivery.
			expect(await bus.wait("0-Main", {}, 5, undefined, { reader: readerOf("0-Main") })).toBeNull();
			const afterTimeout = await send("0-Sub", "0-Main", "after timeout");
			expect(afterTimeout.outcome).toBe("injected");
			expect(main.delivered.map(msg => msg.body)).toEqual(["after timeout"]);
			expect(bus.take("0-Main", undefined, readerOf("0-Main"))).toBeUndefined();

			// Aborted waiter is removed too: the dead waiter never consumes mail.
			const controller = new AbortController();
			const waiting = bus.wait("0-Main", {}, 1000, controller.signal, { reader: readerOf("0-Main") });
			controller.abort(new Error("cancelled"));
			await expect(waiting).rejects.toThrow("cancelled");
			await send("0-Sub", "0-Main", "after abort");
			expect(main.delivered.map(msg => msg.body)).toEqual(["after timeout", "after abort"]);
			expect(bus.take("0-Main", undefined, readerOf("0-Main"))).toBeUndefined();
		});

		it("resolves waiters in FIFO order", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			const first = bus.wait("0-Main", {}, 1000, undefined, { reader: readerOf("0-Main") });
			const second = bus.wait("0-Main", {}, 1000, undefined, { reader: readerOf("0-Main") });
			await send("0-Sub", "0-Main", "one");
			await send("0-Sub", "0-Main", "two");

			expect((await first)?.body).toBe("one");
			expect((await second)?.body).toBe("two");
			// Both messages were consumed by waiters, none reached the session.
			expect(main.delivered).toEqual([]);
			expect(bus.take("0-Main", undefined, readerOf("0-Main"))).toBeUndefined();
		});

		it("mailbox drops the oldest message beyond the 100-message cap", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			for (let i = 0; i <= 100; i++) {
				main.setError(new Error(`down ${i}`));
				await send("0-Sub", "0-Main", `msg-${i}`);
			}

			expect(bus.take("0-Main", undefined, readerOf("0-Main"))?.body).toBe("msg-1");
			for (let i = 2; i < 100; i++) bus.take("0-Main", undefined, readerOf("0-Main"));
			expect(bus.take("0-Main", undefined, readerOf("0-Main"))?.body).toBe("msg-100");
			expect(bus.take("0-Main", undefined, readerOf("0-Main"))).toBeUndefined();
		});

		it("send surfaces the reviver's error message when revival fails", async () => {
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", {
				idleTtlMs: 0,
				revive: async () => {
					throw new Error("revive exploded");
				},
			});

			const receipt = await send("0-Main", "0-Parked", "wake up");
			expect(receipt).toEqual({ to: "0-Parked", outcome: "failed", error: "revive exploded" });
			// Failed revival never enqueues: the message is lost, not buffered.
			expect(bus.take("0-Parked", undefined, readerOf("0-Parked"))).toBeUndefined();
		});
	});

	describe("wake-turn replies to broadcasts", () => {
		/**
		 * An idle subagent wired like a real one: deliveries go through the real
		 * IrcBridge, a wake runs the executor's wake-turn monitor, and every turn
		 * ends with the stop text "Not for me." (after a `yield` when `yields`).
		 * Children share their parent's job manager, as spawned subagents do.
		 */
		function registerIdleSubagent(
			id: string,
			/** `hold`: a delivery's wake turn waits for `runHeld()`. `fails`: every turn ends on a provider error. */
			opts: {
				parentId?: string;
				yields?: boolean;
				jobManager?: AsyncJobManager;
				hold?: boolean;
				fails?: boolean;
			} = {},
		) {
			let observer: IrcWakeObserver | undefined;
			const listeners: ((event: AgentSessionEvent) => void)[] = [];
			const turns: Promise<void>[] = [];
			const relays: Promise<void>[] = [];
			const held: AgentMessage[][] = [];
			const run = (records: AgentMessage[]): void => {
				const finish = observer?.(records);
				if (opts.yields) {
					const event = {
						type: "tool_execution_end",
						toolCallId: `yield-${turns.length}`,
						toolName: "yield",
						result: {
							content: [{ type: "text", text: "Result submitted." }],
							details: { status: "success", data: "Not for me." },
						},
						isError: false,
					} as AgentSessionEvent;
					for (const listener of listeners) listener(event);
				}
				turns.push(Promise.resolve(finish?.()));
			};
			const wake = (records: AgentMessage[]): void => {
				if (opts.hold) held.push(records);
				else run(records);
			};
			const bridge = new IrcBridge({
				isDisposed: () => false,
				isStreaming: () => false,
				planModeEnabled: () => false,
				emitSessionEvent: async () => {},
				wakeForIrc: wake,
				recordIdle: ({ make, save }: IdleRecord) => {
					make?.();
					save?.();
				},
				deliveryAddress: () => undefined,
			} as unknown as IrcBridgeHost);
			const session = {
				...createSessionDefaults(),
				subscribe: (listener: (event: AgentSessionEvent) => void) => {
					listeners.push(listener);
					return () => listeners.splice(listeners.indexOf(listener), 1);
				},
				setIrcWakeTurnObserver: (next: IrcWakeObserver | undefined) => {
					observer = next;
				},
				trackIrcReply: (pending: Promise<void>) => {
					relays.push(pending);
				},
				isIrcRecordWithdrawn: () => false,
				getLastAssistantMessage: () =>
					opts.fails
						? { role: "assistant", content: [], stopReason: "error", errorMessage: "provider down" }
						: { role: "assistant", content: [{ type: "text", text: "Not for me." }], stopReason: "stop" },
				deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg),
				asyncJobManager: opts.jobManager,
			} as unknown as AgentSession;
			registry.register({ id, displayName: "task", kind: "sub", status: "idle", session, parentId: opts.parentId });
			attachIrcWakeTurnMonitor(session, { id, agent: wakeAgent });
			return {
				wake,
				runHeld: () => {
					for (const records of held.splice(0)) run(records);
				},
				settled: async () => {
					await Promise.all(turns);
					await Promise.all(relays);
					await opts.jobManager?.waitForAll();
					await opts.jobManager?.drainDeliveries({ timeoutMs: 1000 });
				},
			};
		}

		const incoming = (id: string, from: string, extra: Record<string, unknown> = {}): CustomMessage => ({
			role: "custom",
			customType: "irc:incoming",
			content: "status?",
			display: true,
			details: { id, from, message: "status?", ...extra },
			attribution: "agent",
			timestamp: Date.now(),
		});

		/** The parent's job manager plus every result text delivered to `Main`. */
		function parentJobs() {
			const jobManager = new AsyncJobManager({});
			const delivered: string[] = [];
			jobManager.registerDeliverySink("Main", (_jobId, text) => {
				delivered.push(text);
			});
			return { jobManager, delivered };
		}

		it.each([false, true])(
			"suppresses broadcast replies but preserves a child yield (yielding: %s)",
			async yields => {
				const main = registerFake("Main", "main", "idle");
				const { jobManager, delivered } = parentJobs();
				try {
					const child = registerIdleSubagent("0-A", { parentId: "Main", yields, jobManager });
					const other = registerIdleSubagent("0-B", { parentId: "Main", jobManager });
					await executeSend({ registry, senderId: "Main" }, { to: "all", message: "everyone: status" });
					await child.settled();
					await other.settled();
					expect(main.delivered).toEqual([]);
					expect(delivered).toEqual(yields ? [expect.stringContaining("Not for me.")] : []);
					if (!yields) {
						await executeSend({ registry, senderId: "Main" }, { to: "0-A", message: "status?" });
						await child.settled();
						expect(delivered).toEqual([expect.stringContaining("Not for me.")]);
					}
				} finally {
					await jobManager.dispose();
				}
			},
		);

		it("relays once to a sender whose direct message shares the wake with its broadcast", async () => {
			const sender = registerFake("0-C", "sub", "idle");
			// One peer per order: a second relay from the same peer within the same
			// millisecond would be deduped by `sentSince`, not by the broadcast skip.
			const first = registerIdleSubagent("0-A");
			const second = registerIdleSubagent("0-B");
			first.wake([incoming("b-1", "0-C", { broadcast: true }), incoming("d-1", "0-C")]);
			second.wake([incoming("d-2", "0-C"), incoming("b-2", "0-C", { broadcast: true })]);
			await first.settled();
			await second.settled();
			expect(sender.delivered.map(msg => [msg.from, msg.replyTo])).toEqual([
				["0-A", "d-1"],
				["0-B", "d-2"],
			]);
		});

		it("does not relay a turn woken only by a progress note back to its sender", async () => {
			const sender = registerFake("0-C", "sub", "idle");
			const peer = registerIdleSubagent("0-A");
			peer.wake([incoming("p-1", "0-C", { progress: true })]);
			await peer.settled();
			expect(sender.delivered).toEqual([]);
		});

		it("answers a turn a bus message woke to the sender of that message, by the address the bus gave it, not to another agent that took its id since", async () => {
			const asker = registerFake("0-C", "sub", "idle");
			const peer = registerIdleSubagent("0-A", { hold: true });
			const turn = async () => {
				// A turn that starts in the millisecond of the last answer counts that answer as already sent in it.
				await Bun.sleep(2);
				peer.runHeld();
				await peer.settled();
			};
			// The sender holds its id when each turn ends: each answer reaches it.
			await bus.send({ from: "0-C", to: "0-A", body: "status?" });
			await turn();
			await bus.send({ from: "0-C", to: "0-A", body: "status again?" });
			await turn();
			expect(asker.delivered.map(msg => msg.body)).toEqual(["Not for me.", "Not for me."]);

			await bus.send({ from: "0-C", to: "0-A", body: "and now?" });
			registry.unregister("0-C");
			const other = registerFake("0-C", "sub", "idle");
			await turn();
			expect({ asker: asker.delivered.length, other: other.delivered }).toEqual({ asker: 2, other: [] });
		});

		it("answers each of two agents that held the sender's id in turn, each at the address its message carries", async () => {
			registerFake("0-C", "sub", "idle");
			const first = registry.get("0-C")?.address;
			registry.unregister("0-C");
			const current = registerFake("0-C", "sub", "idle");
			const second = registry.get("0-C")?.address;
			const peer = registerIdleSubagent("0-A");
			peer.wake([
				incoming("d-old", "0-C", { fromAddress: first }),
				incoming("d-new", "0-C", { fromAddress: second }),
			]);
			await peer.settled();
			// The first asker no longer holds the id: its answer reaches no agent, and the agent that holds it gets its own.
			expect({ first, second, delivered: current.delivered.map(msg => [msg.from, msg.replyTo]) }).toEqual({
				first: expect.any(Number),
				second: expect.any(Number),
				delivered: [["0-A", "d-new"]],
			});
			expect(first).not.toBe(second);
		});

		it("sends one failure notice to the agent that holds the sender's id, for its message with its address and one without", async () => {
			const sender = registerFake("0-C", "sub", "idle");
			const address = registry.get("0-C")?.address;
			const peer = registerIdleSubagent("0-A", { fails: true });
			peer.wake([incoming("d-1", "0-C"), incoming("d-2", "0-C", { fromAddress: address })]);
			await peer.settled();
			expect(sender.delivered.map(msg => [msg.from, msg.replyTo, msg.body.includes("provider down")])).toEqual([
				["0-A", "d-1", true],
			]);
		});

		it("answers a message without its sender's address to the agent that held the id as the turn ended, not to one that takes it while an earlier answer is delivered", async () => {
			const gate = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			const gated = makeFakeSession();
			registry.register({
				id: "0-G",
				displayName: "task",
				kind: "sub",
				status: "idle",
				session: {
					...gated.session,
					deliverIrcMessage: async (msg: IrcMessage) => {
						reached.resolve();
						await gate.promise;
						return gated.session.deliverIrcMessage(msg);
					},
				} as unknown as AgentSession,
			});
			const asker = registerFake("0-C", "sub", "idle");
			const address = registry.get("0-C")?.address;
			const peer = registerIdleSubagent("0-A");
			peer.wake([incoming("g-1", "0-G"), incoming("u-1", "0-C"), incoming("a-1", "0-C", { fromAddress: address })]);
			await reached.promise;
			// While the answer to 0-G is delivered, another agent takes 0-C's id.
			registry.unregister("0-C");
			const replacement = registerFake("0-C", "sub", "idle");
			gate.resolve();
			await peer.settled();
			expect({
				gated: gated.delivered.map(msg => msg.replyTo),
				asker: asker.delivered.length,
				replacement: replacement.delivered.map(msg => msg.replyTo),
			}).toEqual({ gated: ["g-1"], asker: 0, replacement: [] });
		});

		it("answers a message without its sender's address to no agent that takes an id no agent held as the turn ended, and a message over the mesh over the mesh alone", async () => {
			const gate = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			const gated = makeFakeSession();
			registry.register({
				id: "0-G",
				displayName: "task",
				kind: "sub",
				status: "idle",
				session: {
					...gated.session,
					deliverIrcMessage: async (msg: IrcMessage) => {
						reached.resolve();
						await gate.promise;
						return gated.session.deliverIrcMessage(msg);
					},
				} as unknown as AgentSession,
			});
			const sends = vi.spyOn(bus, "send");
			const meshSend = mockMesh();
			const remote = `${process.pid + 1}/Peer`;
			// An agent of this process can have an id shaped like another instance's address (a qualified id whose owner
			// is a number): only how its message came says which it is.
			const shaped = `${process.pid + 1}/Shape`;
			const peer = registerIdleSubagent("0-A");
			peer.wake([
				incoming("g-1", "0-G"),
				incoming("u-1", "0-C"),
				incoming("s-1", shaped),
				incoming("r-1", remote, { viaMesh: true, peerMessageId: "p-1" }),
			]);
			await reached.promise;
			// While the answer to 0-G is delivered, agents of this process take ids that no agent held as the turn ended.
			const newcomers = ["0-C", shaped, remote].map(id => registerFake(id, "sub", "idle"));
			gate.resolve();
			await peer.settled();
			expect({
				gated: gated.delivered.map(msg => msg.replyTo),
				newcomers: newcomers.flatMap(newcomer => newcomer.delivered.map(msg => msg.replyTo)),
				sent: sends.mock.calls
					.filter(([msg]) => msg.to !== "0-G")
					.map(([msg]) => ({
						to: msg.to,
						replyTo: msg.replyTo,
						toAddress: msg.toAddress,
						remoteOnly: msg.remoteOnly,
					})),
				mesh: meshSend.mock.calls.map(([to]) => `${to.pid}/${to.id}`),
			}).toEqual({
				gated: ["g-1"],
				newcomers: [],
				// The answer names the id the other instance knows its message by.
				sent: [{ to: remote, replyTo: "p-1", toAddress: undefined, remoteOnly: true }],
				mesh: [remote],
			});
		});

		it("answers a message another instance sent over the mesh over the mesh alone, though an agent of this process holds the sender's id", async () => {
			const sender = { pid: process.pid + 1, id: "Peer" };
			const local = registerFake(`${sender.pid}/${sender.id}`, "sub", "idle");
			const meshSend = mockMesh();
			const peer = registerIdleSubagent("0-A", { hold: true });
			await bus.send(peerMessage(sender, undefined, { to: "0-A", body: "status?" }));
			const sends = vi.spyOn(bus, "send");
			peer.runHeld();
			await peer.settled();
			expect({
				local: local.delivered.length,
				sent: sends.mock.calls.map(([msg]) => ({
					to: msg.to,
					toAddress: msg.toAddress,
					remoteOnly: msg.remoteOnly,
				})),
				mesh: meshSend.mock.calls.map(([to, , body]) => [to, body]),
			}).toEqual({
				local: 0,
				sent: [{ to: `${sender.pid}/${sender.id}`, toAddress: undefined, remoteOnly: true }],
				mesh: [[sender, "Not for me."]],
			});
		});

		it("answers each agent of another instance that held one id at its address there, naming its id of its message", async () => {
			const sender = { pid: process.pid + 1, id: "Peer" };
			const meshSend = mockMesh();
			const peer = registerIdleSubagent("0-A", { hold: true });
			for (const [fromAddress, messageId] of [
				[7, "m-7"],
				[9, "m-9"],
			] as const) {
				await bus.send(peerMessage(sender, undefined, { to: "0-A", body: "status?", fromAddress, messageId }));
			}
			peer.runHeld();
			await peer.settled();
			expect(
				meshSend.mock.calls.map(([to, , body, , fields]) => [to, body, fields?.toAddress, fields?.replyTo]),
			).toEqual([
				[sender, "Not for me.", 7, "m-7"],
				[sender, "Not for me.", 9, "m-9"],
			]);
		});

		it("answers two agents of another instance that held one id and woke one turn, each at its address there", async () => {
			const meshSend = mockMesh();
			const remote = `${process.pid + 1}/Peer`;
			const peer = registerIdleSubagent("0-A");
			peer.wake([
				incoming("l-7", remote, { viaMesh: true, peerFromAddress: 7, peerMessageId: "m-7" }),
				incoming("l-9", remote, { viaMesh: true, peerFromAddress: 9, peerMessageId: "m-9" }),
			]);
			await peer.settled();
			expect(
				meshSend.mock.calls.map(([to, , , , fields]) => [`${to.pid}/${to.id}`, fields?.toAddress, fields?.replyTo]),
			).toEqual([
				[remote, 7, "m-7"],
				[remote, 9, "m-9"],
			]);
		});

		it("answers two agents with one id and one address in two processes that had one pid, each in its instance", async () => {
			const meshSend = mockMesh();
			const remote = `${process.pid + 1}/Peer`;
			const peer = registerIdleSubagent("0-A");
			peer.wake([
				incoming("l-1", remote, {
					viaMesh: true,
					peerFromAddress: 7,
					peerFromInstance: "first",
					peerMessageId: "m-1",
				}),
				incoming("l-2", remote, {
					viaMesh: true,
					peerFromAddress: 7,
					peerFromInstance: "second",
					peerMessageId: "m-2",
				}),
			]);
			await peer.settled();
			expect(
				meshSend.mock.calls.map(([to, , , , fields]) => [
					`${to.pid}/${to.id}`,
					fields?.toAddress,
					fields?.toInstance,
					fields?.replyTo,
				]),
			).toEqual([
				[remote, 7, "first", "m-1"],
				[remote, 7, "second", "m-2"],
			]);
		});
		it("does not answer an agent of another instance the turn already messaged at its address there, or at no address", async () => {
			const remote = `${process.pid + 1}/Peer`;
			const other = `${process.pid + 1}/Other`;
			const meshSend = mockMesh();
			// The turn starts in the millisecond of these sends, so they count as sent in the turn.
			const now = Date.now();
			vi.spyOn(Date, "now").mockReturnValue(now);
			await bus.send({ from: "0-A", to: remote, body: "done", remoteOnly: true, toAddress: 7 });
			// Bound to no address there, it reached whichever agent of the id that instance holds.
			await bus.send({ from: "0-A", to: other, body: "on it" });
			const peer = registerIdleSubagent("0-A");
			peer.wake([
				incoming("l-7", remote, { viaMesh: true, peerFromAddress: 7, peerMessageId: "m-7" }),
				incoming("l-9", remote, { viaMesh: true, peerFromAddress: 9, peerMessageId: "m-9" }),
				incoming("o-5", other, { viaMesh: true, peerFromAddress: 5, peerMessageId: "m-5" }),
			]);
			await peer.settled();
			expect(
				meshSend.mock.calls.map(([to, , body, , fields]) => [`${to.pid}/${to.id}`, body, fields?.toAddress]),
			).toEqual([
				[remote, "done", 7],
				[other, "on it", undefined],
				[remote, "Not for me.", 9],
			]);
		});

		it("answers another instance's agent though the turn messaged an agent of this process with its id, and no agent the turn messaged itself", async () => {
			const remote = `${process.pid + 1}/Peer`;
			const other = `${process.pid + 1}/Other`;
			const local = registerFake(remote, "sub", "idle");
			const asker = registerFake("0-C", "sub", "idle");
			const meshSend = mockMesh();
			// The turn starts in the millisecond of these sends, so they count as sent in the turn.
			const now = Date.now();
			vi.spyOn(Date, "now").mockReturnValue(now);
			for (const to of [remote, other, "0-C"]) await bus.send({ from: "0-A", to, body: "on it" });
			const peer = registerIdleSubagent("0-A");
			peer.wake([
				incoming("r-1", remote, { viaMesh: true }),
				incoming("o-1", other, { viaMesh: true }),
				incoming("c-1", "0-C"),
			]);
			await peer.settled();
			expect({
				mesh: meshSend.mock.calls.map(([to, , body]) => [`${to.pid}/${to.id}`, body]),
				local: local.delivered.map(msg => msg.body),
				asker: asker.delivered.map(msg => msg.body),
			}).toEqual({
				mesh: [
					[other, "on it"],
					[remote, "Not for me."],
				],
				local: ["on it"],
				asker: ["on it"],
			});
		});

		/** A parent under another instance's address (held by an agent of this process unless `absent`), with the job manager its children share. */
		function parentUnderRemoteId(absent = false) {
			const owner = `${process.pid + 1}/Peer`;
			if (!absent) registerFake(owner, "sub", "idle");
			const jobManager = new AsyncJobManager({});
			const delivered: string[] = [];
			jobManager.registerDeliverySink(owner, (_jobId, text) => {
				delivered.push(text);
			});
			return { owner, jobManager, delivered };
		}

		it.each([false, true])(
			"runs no job for the parent when only another instance's agent with the parent's id woke the turn, and answers that agent over the mesh (no agent here holds the id: %s)",
			async absent => {
				const { owner, jobManager, delivered } = parentUnderRemoteId(absent);
				const meshSend = mockMesh();
				try {
					const child = registerIdleSubagent("0-A", { parentId: owner, jobManager });
					child.wake([incoming("m-1", owner, { viaMesh: true })]);
					await child.settled();
					expect({
						delivered,
						mesh: meshSend.mock.calls.map(([to, , body]) => [`${to.pid}/${to.id}`, body]),
					}).toEqual({
						delivered: [],
						mesh: [[owner, "Not for me."]],
					});
				} finally {
					await jobManager.dispose();
				}
			},
		);

		it("gives the parent its job and another instance's agent with the parent's id its own answer when both woke the turn", async () => {
			const { owner, jobManager, delivered } = parentUnderRemoteId();
			const meshSend = mockMesh();
			try {
				const child = registerIdleSubagent("0-A", { parentId: owner, jobManager });
				child.wake([
					incoming("l-1", owner, { fromAddress: readerOf(owner) }),
					incoming("m-1", owner, { viaMesh: true }),
				]);
				await child.settled();
				expect({
					delivered,
					mesh: meshSend.mock.calls.map(([to, , body]) => [`${to.pid}/${to.id}`, body]),
				}).toEqual({
					delivered: [expect.stringContaining("Not for me.")],
					mesh: [[owner, "Not for me."]],
				});
			} finally {
				await jobManager.dispose();
			}
		});

		it("runs no job for an agent that took the parent's id after the parent's message was queued, and answers it nothing", async () => {
			const parent = registerFake("0-P", "sub", "idle");
			const jobManager = new AsyncJobManager({});
			const delivered: string[] = [];
			jobManager.registerDeliverySink("0-P", (_jobId, text) => {
				delivered.push(text);
			});
			try {
				const child = registerIdleSubagent("0-A", { parentId: "0-P", jobManager, hold: true });
				// Control: the parent that sent the message holds the id as the turn runs, and its job carries the answer.
				await bus.send({ from: "0-P", to: "0-A", body: "status?" });
				child.runHeld();
				await child.settled();
				expect(delivered).toEqual([expect.stringContaining("Not for me.")]);

				await bus.send({ from: "0-P", to: "0-A", body: "status again?" });
				registry.unregister("0-P");
				const replacement = registerFake("0-P", "sub", "idle");
				child.runHeld();
				await child.settled();
				expect({
					jobs: delivered.length,
					parent: parent.delivered.length,
					replacement: replacement.delivered.length,
				}).toEqual({ jobs: 1, parent: 0, replacement: 0 });
			} finally {
				await jobManager.dispose();
			}
		});

		it("answers another instance's agent that has this agent's id over the mesh", async () => {
			const sender = { pid: process.pid + 1, id: "Peer" };
			const meshSend = mockMesh();
			const peer = registerIdleSubagent(`${sender.pid}/${sender.id}`, { hold: true });
			await bus.send(peerMessage(sender, undefined, { to: `${sender.pid}/${sender.id}`, body: "status?" }));
			// Control: the agent's own message wakes no answer.
			await bus.send({ from: `${sender.pid}/${sender.id}`, to: `${sender.pid}/${sender.id}`, body: "note to self" });
			peer.runHeld();
			await peer.settled();
			expect(meshSend.mock.calls.map(([to, , body]) => [to, body])).toEqual([[sender, "Not for me."]]);
		});
	});

	describe("AgentSession.deliverIrcMessage", () => {
		function realSession(streaming = false) {
			const { session } = createRealSession();
			sessions.push(session);
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
			if (streaming) Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
			return { session, promptSpy };
		}
		const inbound = (id: string, body: string, fields: Partial<IrcMessage> = {}): IrcMessage => ({
			id,
			from: "0-Peer",
			to: "0-Me",
			body,
			ts: Date.now(),
			...fields,
		});

		it("wakes an idle session with a real turn and emits the irc_message event", async () => {
			const { session, promptSpy } = realSession();
			const ircEvent = new Promise<AgentSessionEvent>(resolve => {
				session.subscribe(event => {
					if (event.type === "irc_message") resolve(event);
				});
			});

			const outcome = await session.deliverIrcMessage(inbound("msg-1", "wake up"));
			expect(outcome).toBe("woken");
			await until(() => promptSpy.mock.calls.length > 0, "the wake turn to start after the delivery window");
			expect(promptSpy).toHaveBeenCalledTimes(1);
			// The idle wake routes through #wakeForIrc, which batches records into one prompt —
			// even a lone incoming message is delivered as a one-element array.
			const prompted = (promptSpy.mock.calls[0]![0] as unknown as CustomMessage[])[0];
			expect(prompted).toMatchObject({ role: "custom", customType: "irc:incoming" });
			expect(prompted.details).toMatchObject({ id: "msg-1", from: "0-Peer", message: "wake up" });

			const event = await ircEvent;
			expect(event.type).toBe("irc_message");
		});
		it("defers an idle wake while a pooled yield contract is installed", async () => {
			const { session, promptSpy } = realSession();
			vi.spyOn(session, "proposeHeadRefresh").mockResolvedValue(undefined);
			let observations = 0;
			session.setIrcWakeTurnObserver(() => () => {
				observations++;
			});
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			const queueDeferredWake = vi.spyOn(IrcBridge.prototype, "queueDeferredWake");
			queueDeferredWake.mockClear();
			const outcome = await session.deliverIrcMessage(inbound("msg-pooled", "status?"));
			expect(outcome).toBe("woken");
			await until(() => queueDeferredWake.mock.calls.length > 0, "the wake to park after the delivery window");
			// An ordinary wake under pooled items would emit keyed yields against
			// another turn's items, so no turn starts while the contract is pooled.
			expect(promptSpy).not.toHaveBeenCalled();
			// The deferral must not re-arm itself through the idle drain: the
			// records stay parked until the contract clears instead of chaining
			// wake observers indefinitely.
			// Yield the event loop repeatedly: a re-armed chain would schedule more
			// parking calls per turn of the loop, while fixed code schedules
			// nothing further, so extra yields cannot flake this assertion.
			for (let i = 0; i < 20; i++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			expect(queueDeferredWake).toHaveBeenCalledTimes(1);
			// No turn ran, so the wake observer must never have attached: otherwise
			// it would finalize the next turn's output as this wake's reply.
			expect(observations).toBe(0);
			// Clearing publishes the ordinary contract; the resume drain must turn
			// the parked record into a monitored wake with no later message.
			promptSpy.mockClear();
			await session.setWorkPoolYieldItems([]);
			await until(() => promptSpy.mock.calls.length > 0, "the parked wake to resume");
		});
		it("starts one turn for IRC messages and background notices that land within the delivery window", async () => {
			const { session, promptSpy } = realSession();
			await session.deliverIrcMessage(inbound("msg-a", "first"));
			session.yieldQueue.enqueue<AsyncNotifyEntry>(ASYNC_NOTIFY_MESSAGE_TYPE, {
				id: "bg-1",
				type: "bash",
				command: "make watch",
				pattern: "error",
				running: () => true,
				lines: ["error: build failed"],
				omitted: 0,
				stopped: false,
			});
			await session.deliverIrcMessage(inbound("msg-b", "second", { from: "0-Other" }));
			await until(() => promptSpy.mock.calls.length > 0, "the batched turn to start");
			expect(promptSpy).toHaveBeenCalledTimes(1);
			const prompted = promptSpy.mock.calls[0]![0];
			expect(prompted).toHaveLength(3);
			expect(prompted).toMatchObject([
				{ customType: "irc:incoming", details: { id: "msg-a" } },
				{ customType: "irc:incoming", details: { id: "msg-b" } },
				{ customType: ASYNC_NOTIFY_MESSAGE_TYPE },
			]);
			// The turn took everything along: nothing is left to start another.
			expect(session.yieldQueue.has()).toBe(false);
			expect(session.ircWakesPending).toBe(false);
		});

		it("queues peer IRC as an interrupt while a turn is streaming", async () => {
			const { session, promptSpy } = realSession(true);

			const outcome = await session.deliverIrcMessage(inbound("msg-2", "mid-turn note"));
			expect(outcome).toBe("injected");
			expect(promptSpy).not.toHaveBeenCalled();
			expect(await session.agent.hasIrcInterrupts?.()).toBe(true);
		});

		it.each([false, true])(
			"names the agent that sent a parent steer by its address (a listener of the message replaces the parent: %s)",
			async replace => {
				const { session } = realSession(true);
				const steer = vi.spyOn(session.agent, "steer");
				registerFake("0-Boss", "sub", "idle");
				const sender = readerOf("0-Boss");
				registry.register({ id: "0-Me", displayName: "task", kind: "sub", parentId: "0-Boss", session });
				const recorded: unknown[] = [];
				session.subscribe(event => {
					if (event.type !== "irc_message") return;
					recorded.push((event.message.details as { fromAddress?: number }).fromAddress);
					if (!replace) return;
					registry.unregister("0-Boss");
					registerFake("0-Boss", "sub", "idle");
				});
				await session.deliverIrcMessage(
					inbound("msg-s", "also check the mask path", { from: "0-Boss", fromAddress: sender }),
				);
				expect(readerOf("0-Boss") === sender).toBe(!replace);
				const steered = steer.mock.calls.map(([message]) => message as AgentMessage);
				expect({
					recorded,
					steered: steered.map(message => [
						session.isParentIrcSteer(message),
						session.parentIrcSteerAddress(message),
					]),
				}).toEqual({ recorded: [sender], steered: [[true, sender]] });
			},
		);

		it("queues a mid-turn broadcast or progress note for the next boundary without interrupting a wait", async () => {
			const { session, promptSpy } = realSession(true);

			await session.deliverIrcMessage(inbound("msg-b", "editing auth.ts", { broadcast: true }));
			await session.deliverIrcMessage(inbound("msg-p", "halfway", { progress: true }));
			expect(promptSpy).not.toHaveBeenCalled();
			expect(await session.agent.hasIrcInterrupts?.()).toBe(false);
			expect(await session.agent.hasQueuedAsides?.()).toBe(false);
			expect(session.hasQueuedIrcFrom("0-Peer")).toBe(true);
		});

		it("queues parent IRC as steering while a subagent turn is streaming", async () => {
			const { session, promptSpy } = realSession(true);
			registry.register({ id: "0-Child", displayName: "task", kind: "sub", parentId: "Main", session });

			const outcome = await session.deliverIrcMessage(
				inbound("msg-parent", "change approach", { from: "Main", to: "0-Child" }),
			);
			const queued = session.agent.peekSteeringQueue();
			expect(outcome).toBe("injected");
			expect(promptSpy).not.toHaveBeenCalled();
			expect(session.agent.hasIrcInterrupts?.()).toBe(false);
			expect(queued).toHaveLength(1);
			const parentSteer = queued[0];
			expect(parentSteer?.role).toBe("user");
			if (parentSteer?.role !== "user") throw new Error("expected queued parent IRC steer");
			expect(parentSteer.content).toContain("change approach");
		});
	});
});
