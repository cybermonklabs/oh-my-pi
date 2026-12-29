import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { type IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { type AgentLifecycleApi, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi, refInstanceId } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import {
	AgentSession,
	type AgentSessionEvent,
	type ObservedTurn,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, sessionJournalLiveness } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

type IrcWakeObserver = (
	records: AgentMessage[],
	turn: ObservedTurn,
) => ((error?: unknown) => void | Promise<void>) | undefined;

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
	const agent = new Agent({
		initialState: {
			systemPrompt: ["system prompt"],
			messages: [],
			tools: [],
		},
	});
	// The session reads its starting model's catalog row when it is built (`AgentSession.#setRequestedModel`): this
	// catalog lists the Agent's default model and nothing else.
	const model = agent.state.model;
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, ...overrides }),
		modelRegistry: {
			find: (provider: string, id: string) =>
				model && provider === model.provider && id === model.id ? model : undefined,
		} as never,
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

	describe("IrcBus", () => {
		it("send delivers to a live recipient and reports the session outcome", async () => {
			const sub = makeFakeSession();
			registry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: sub.session });

			sub.setOutcome("injected");
			const injected = await bus.send({ from: "0-Main", to: "0-Sub", body: "ping" });
			expect(injected).toEqual({ to: "0-Sub", outcome: "injected" });

			sub.setOutcome("woken");
			const woken = await bus.send({ from: "0-Main", to: "0-Sub", body: "ping again" });
			expect(woken.outcome).toBe("woken");

			expect(sub.delivered.map(msg => msg.body)).toEqual(["ping", "ping again"]);
			expect(sub.delivered[0]?.from).toBe("0-Main");
			expect(sub.delivered[0]?.id).toBeTruthy();
			expect(bus.take("0-Sub")).toBeUndefined();
		});

		it("relays only subagent-to-subagent traffic to the main UI", async () => {
			const main = makeFakeSession();
			registry.register({ id: "Main", displayName: "main", kind: "main", session: main.session });
			const a = makeFakeSession();
			registry.register({ id: "0-A", displayName: "task", kind: "sub", session: a.session });
			const b = makeFakeSession();
			registry.register({ id: "0-B", displayName: "task", kind: "sub", session: b.session });

			await bus.send({ from: "Main", to: "0-A", body: "outbound from main" });
			await bus.send({ from: "0-A", to: "Main", body: "inbound to main" });
			await bus.send({ from: "0-A", to: "0-B", body: "sibling note" });

			expect(main.relayed).toHaveLength(1);
			expect(main.relayed[0]?.details).toEqual({ from: "0-A", to: "0-B", body: "sibling note" });
		});

		it("send to an unknown agent or a killed one without a transcript fails", async () => {
			const unknown = await bus.send({ from: "0-Main", to: "0-Ghost", body: "hello?" });
			expect(unknown.outcome).toBe("failed");

			const sub = makeFakeSession();
			registry.register({ id: "0-Dead", displayName: "task", kind: "sub", session: sub.session });
			registry.setStatus("0-Dead", "aborted");
			const aborted = await bus.send({ from: "0-Main", to: "0-Dead", body: "hello?" });
			expect(aborted.outcome).toBe("failed");
			expect(sub.delivered).toEqual([]);
		});

		it("send revives a killed recipient from its transcript", async () => {
			const sub = makeFakeSession();
			sub.setOutcome("woken");
			// The revive removes `<sessionFile>.tombstone` and reads the transcript's header: both in a dir of the case's own.
			using tmp = TempDir.createSync("@omp-irc-revive-");
			registry.register({
				id: "0-Killed",
				displayName: "task",
				kind: "sub",
				session: null,
				sessionFile: tmp.join("0-Killed.jsonl"),
				status: "aborted",
			});
			AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
				async () => async () => sub.session,
				() => 0,
			);

			const receipt = await bus.send({ from: "0-Main", to: "0-Killed", body: "continue where you stopped" });

			expect(receipt.outcome).toBe("revived");
			expect(sub.delivered.map(msg => msg.body)).toEqual(["continue where you stopped"]);
			expect(registry.get("0-Killed")?.status).toBe("idle");
		});

		it("send surfaces recipient delivery errors as failed", async () => {
			const sub = makeFakeSession();
			registry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: sub.session });
			sub.setError(new Error("boom"));
			const receipt = await bus.send({ from: "0-Main", to: "0-Sub", body: "ping" });
			// The failed hand-off is kept in the recipient's mailbox for its next read, and the receipt says so.
			expect(receipt).toEqual({ to: "0-Sub", outcome: "failed", error: "boom", kept: true });
			expect((await bus.wait("0-Sub", {}, 5))?.body).toBe("ping");
		});

		it("send revives a parked recipient through the lifecycle manager", async () => {
			const sub = makeFakeSession();
			sub.setOutcome("woken");
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", {
				idleTtlMs: 0,
				revive: async () => sub.session,
			});

			const receipt = await bus.send({ from: "0-Main", to: "0-Parked", body: "wake up" });
			expect(receipt.outcome).toBe("revived");
			expect(sub.delivered.map(msg => msg.body)).toEqual(["wake up"]);
			expect(registry.get("0-Parked")?.status).toBe("idle");
		});

		it("send fails cleanly when a parked recipient has no reviver", async () => {
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", { idleTtlMs: 0 });
			const receipt = await bus.send({ from: "0-Main", to: "0-Parked", body: "wake up" });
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
			const { promise: neverDispose } = Promise.withResolvers<void>();
			globalStub.session.dispose = (async () => {
				await neverDispose;
			}) as AgentSession["dispose"];
			AgentLifecycleManager.global().adopt("0-Sub", { idleTtlMs: 0 });
			void AgentLifecycleManager.global().park("0-Sub");
			expect(AgentLifecycleManager.global().has("0-Sub")).toBe(true);

			const customRegistry = new AgentRegistry();
			const customBus = new IrcBus(customRegistry);
			const live = makeFakeSession();
			live.setOutcome("injected");
			customRegistry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: live.session });

			const receipt = await customBus.send({ from: "0-Main", to: "0-Sub", body: "hi" });

			expect(receipt).toEqual({ to: "0-Sub", outcome: "injected" });
			expect(live.delivered.map(msg => msg.body)).toEqual(["hi"]);
			expect(globalStub.delivered).toEqual([]);
		});

		it("send during pre-detach park keeps the live session and does not revive", async () => {
			const { promise: disposeGate, resolve: resolveDispose } = Promise.withResolvers<void>();
			let disposeCalls = 0;
			const delivered: IrcMessage[] = [];
			const session = {
				deliverIrcMessage: async (msg: IrcMessage) => {
					delivered.push(msg);
					return "injected" as const;
				},
				emitIrcRelayObservation: () => {},
				dispose: async () => {
					disposeCalls++;
					await disposeGate;
				},
			} as unknown as AgentSession;
			registry.register({
				id: "0-Parking",
				displayName: "task",
				kind: "sub",
				session,
				sessionFile: "/tmp/0-Parking.jsonl",
				status: "idle",
			});
			let reviverRuns = 0;
			AgentLifecycleManager.global().adopt("0-Parking", {
				idleTtlMs: 0,
				revive: async () => {
					reviverRuns++;
					return session;
				},
			});

			const parking = AgentLifecycleManager.global().park("0-Parking");
			// Same tick: cancel window still open — send must keep the live session.
			const receipt = await bus.send({ from: "0-Main", to: "0-Parking", body: "stay alive" });
			await parking;

			expect(receipt.outcome).toBe("injected");
			expect(delivered.map(msg => msg.body)).toEqual(["stay alive"]);
			expect(disposeCalls).toBe(0);
			expect(reviverRuns).toBe(0);
			expect(registry.get("0-Parking")?.session).toBe(session);
			expect(registry.get("0-Parking")?.status).toBe("idle");
			expect(bus.take("0-Parking")).toBeUndefined();
			resolveDispose();
		});

		it("send after park detaches waits for dispose, revives, and delivers once", async () => {
			const { promise: disposeGate, resolve: resolveDispose } = Promise.withResolvers<void>();
			let disposeCalls = 0;
			const oldSession = {
				deliverIrcMessage: async () => {
					throw new Error("dying session must not receive mail");
				},
				emitIrcRelayObservation: () => {},
				dispose: async () => {
					disposeCalls++;
					await disposeGate;
				},
			} as unknown as AgentSession;
			const revived = makeFakeSession();
			revived.setOutcome("woken");
			// After the park detaches, the revive reads the transcript's header: a dir of the case's own.
			using tmp = TempDir.createSync("@omp-irc-park-");
			registry.register({
				id: "0-Parking",
				displayName: "task",
				kind: "sub",
				session: oldSession,
				sessionFile: tmp.join("0-Parking.jsonl"),
				status: "idle",
			});
			let reviverRuns = 0;
			AgentLifecycleManager.global().adopt("0-Parking", {
				idleTtlMs: 0,
				revive: async () => {
					reviverRuns++;
					return revived.session;
				},
			});

			const parking = AgentLifecycleManager.global().park("0-Parking");
			// Pass the cancel window so park detaches before send.
			await Promise.resolve();
			await Promise.resolve();
			expect(registry.get("0-Parking")?.status).toBe("parked");
			expect(registry.get("0-Parking")?.session).toBeNull();
			expect(disposeCalls).toBe(1);

			const sendPromise = bus.send({ from: "0-Main", to: "0-Parking", body: "after park" });
			let sendSettled = false;
			void sendPromise.then(() => {
				sendSettled = true;
			});
			await Promise.resolve();
			await Promise.resolve();
			// Blocked on dispose — must not inject into the dying session or buffer.
			expect(sendSettled).toBe(false);
			expect(reviverRuns).toBe(0);
			expect(bus.take("0-Parking")).toBeUndefined();

			resolveDispose();
			const receipt = await sendPromise;
			await parking;

			expect(receipt.outcome).toBe("revived");
			expect(revived.delivered.map(msg => msg.body)).toEqual(["after park"]);
			expect(reviverRuns).toBe(1);
			expect(registry.get("0-Parking")?.session).toBe(revived.session);
			expect(bus.take("0-Parking")).toBeUndefined();
		});

		it("multiple concurrent sends during park coalesce revive and all deliver", async () => {
			const { promise: disposeGate, resolve: resolveDispose } = Promise.withResolvers<void>();
			const oldSession = {
				deliverIrcMessage: async () => {
					throw new Error("dying session must not receive mail");
				},
				emitIrcRelayObservation: () => {},
				dispose: async () => {
					await disposeGate;
				},
			} as unknown as AgentSession;
			const revived = makeFakeSession();
			revived.setOutcome("injected");
			using tmp = TempDir.createSync("@omp-irc-park-");
			registry.register({
				id: "0-Parking",
				displayName: "task",
				kind: "sub",
				session: oldSession,
				sessionFile: tmp.join("0-Parking.jsonl"),
				status: "idle",
			});
			let reviverRuns = 0;
			AgentLifecycleManager.global().adopt("0-Parking", {
				idleTtlMs: 0,
				revive: async () => {
					reviverRuns++;
					return revived.session;
				},
			});

			const parking = AgentLifecycleManager.global().park("0-Parking");
			await Promise.resolve();
			await Promise.resolve();

			const sends = Promise.all([
				bus.send({ from: "0-Main", to: "0-Parking", body: "one" }),
				bus.send({ from: "0-Main", to: "0-Parking", body: "two" }),
				bus.send({ from: "0-Main", to: "0-Parking", body: "three" }),
			]);
			resolveDispose();
			const receipts = await sends;
			await parking;

			expect(reviverRuns).toBe(1);
			expect(receipts.every(r => r.outcome === "revived")).toBe(true);
			expect(revived.delivered.map(msg => msg.body).sort()).toEqual(["one", "three", "two"]);
			expect(bus.take("0-Parking")).toBeUndefined();
		});

		it("wait consumes a matching send instead of delivering it to the session", async () => {
			const main = makeFakeSession();
			registry.register({ id: "0-Main", displayName: "main", kind: "main", session: main.session });
			const sub = makeFakeSession();
			registry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: sub.session });

			const waiting = bus.wait("0-Main", { from: "0-Sub" }, 1000);
			const receipt = await bus.send({ from: "0-Sub", to: "0-Main", body: "pong" });
			expect(receipt.outcome).toBe("injected");

			const msg = await waiting;
			expect(msg?.body).toBe("pong");
			// The waiter consumed the message: no session delivery, no inbox copy.
			expect(main.delivered).toEqual([]);
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("wait from-filter ignores messages from other senders", async () => {
			const main = makeFakeSession();
			registry.register({ id: "0-Main", displayName: "main", kind: "main", session: main.session });
			const a = makeFakeSession();
			registry.register({ id: "0-A", displayName: "task", kind: "sub", session: a.session });
			const b = makeFakeSession();
			registry.register({ id: "0-B", displayName: "task", kind: "sub", session: b.session });

			const waiting = bus.wait("0-Main", { from: "0-B" }, 1000);
			await bus.send({ from: "0-A", to: "0-Main", body: "not for the waiter" });
			// The non-matching message fell through to normal delivery.
			expect(main.delivered.map(msg => msg.body)).toEqual(["not for the waiter"]);

			await bus.send({ from: "0-B", to: "0-Main", body: "for the waiter" });
			const msg = await waiting;
			expect(msg?.from).toBe("0-B");
			expect(msg?.body).toBe("for the waiter");
		});

		it("wait drains an already-pending mailbox message first", async () => {
			const main = makeFakeSession();
			registry.register({ id: "0-Main", displayName: "main", kind: "main", session: main.session });
			const sub = makeFakeSession();
			registry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: sub.session });

			main.setError(new Error("temporarily unavailable"));
			const receipt = await bus.send({ from: "0-Sub", to: "0-Main", body: "earlier" });
			expect(receipt.outcome).toBe("failed");

			// Resolves from the mailbox synchronously; the timeout never fires.
			const msg = await bus.wait("0-Main", { from: "0-Sub" }, 5);
			expect(msg?.body).toBe("earlier");
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("wait does not leak the waiter after timeout or abort", async () => {
			const main = makeFakeSession();
			registry.register({ id: "0-Main", displayName: "main", kind: "main", session: main.session });
			const sub = makeFakeSession();
			registry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: sub.session });

			// Timed-out waiter is removed: a later send goes to normal delivery.
			expect(await bus.wait("0-Main", {}, 5)).toBeNull();
			const afterTimeout = await bus.send({ from: "0-Sub", to: "0-Main", body: "after timeout" });
			expect(afterTimeout.outcome).toBe("injected");
			expect(main.delivered.map(msg => msg.body)).toEqual(["after timeout"]);
			expect(bus.take("0-Main")).toBeUndefined();

			// Aborted waiter is removed too: the dead waiter never consumes mail.
			const controller = new AbortController();
			const waiting = bus.wait("0-Main", {}, 1000, controller.signal);
			controller.abort(new Error("cancelled"));
			await expect(waiting).rejects.toThrow("cancelled");
			await bus.send({ from: "0-Sub", to: "0-Main", body: "after abort" });
			expect(main.delivered.map(msg => msg.body)).toEqual(["after timeout", "after abort"]);
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("resolves waiters in FIFO order", async () => {
			const main = makeFakeSession();
			registry.register({ id: "0-Main", displayName: "main", kind: "main", session: main.session });
			const sub = makeFakeSession();
			registry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: sub.session });

			const first = bus.wait("0-Main", {}, 1000);
			const second = bus.wait("0-Main", {}, 1000);
			await bus.send({ from: "0-Sub", to: "0-Main", body: "one" });
			await bus.send({ from: "0-Sub", to: "0-Main", body: "two" });

			expect((await first)?.body).toBe("one");
			expect((await second)?.body).toBe("two");
			// Both messages were consumed by waiters, none reached the session.
			expect(main.delivered).toEqual([]);
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("mailbox drops the oldest message beyond the 100-message cap", async () => {
			const main = makeFakeSession();
			registry.register({ id: "0-Main", displayName: "main", kind: "main", session: main.session });
			const sub = makeFakeSession();
			registry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: sub.session });

			for (let i = 0; i <= 100; i++) {
				main.setError(new Error(`down ${i}`));
				await bus.send({ from: "0-Sub", to: "0-Main", body: `msg-${i}` });
			}

			expect(bus.take("0-Main")?.body).toBe("msg-1");
			for (let i = 2; i < 100; i++) bus.take("0-Main");
			expect(bus.take("0-Main")?.body).toBe("msg-100");
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("send surfaces the reviver's error message when revival fails", async () => {
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", {
				idleTtlMs: 0,
				revive: async () => {
					throw new Error("revive exploded");
				},
			});

			const receipt = await bus.send({ from: "0-Main", to: "0-Parked", body: "wake up" });
			expect(receipt).toEqual({ to: "0-Parked", outcome: "failed", error: "revive exploded" });
			// Failed revival never enqueues: the message is lost, not buffered.
			expect(bus.take("0-Parked")).toBeUndefined();
		});

		describe("forgetting an agent's send marks", () => {
			const managers: AsyncJobManager[] = [];
			afterEach(async () => {
				for (const manager of managers.splice(0)) await manager.dispose();
			});

			/** Registers live fake agents, `0-Main` and the others as its subagents; each starts `running`. */
			function registerAgents(...ids: string[]): void {
				for (const id of ids) {
					const session = makeFakeSession().session;
					session.dispose = (async () => {}) as AgentSession["dispose"];
					const parentId = id === "0-Main" ? undefined : "0-Main";
					registry.register({ id, displayName: id, kind: parentId ? "sub" : "main", parentId, session });
				}
			}

			/** Makes each delivery to the registered agent `id` run `during` before it resolves, as a park or release racing the send. */
			function raceDelivery(id: string, during: () => void): void {
				const session = registry.get(id)?.session;
				if (!session) throw new Error(`${id} has no session`);
				session.deliverIrcMessage = async () => {
					during();
					return "injected";
				};
			}

			function jobManager(): AsyncJobManager {
				const manager = new AsyncJobManager({});
				manager.registerDeliverySink("0-Main", () => {});
				managers.push(manager);
				return manager;
			}

			/** A task job of `0-Sub` owned by `0-Main`; `finish` ends the run (a registered agent goes idle) and settles the job. */
			function startSubJob(manager: AsyncJobManager): { finish: () => Promise<void> } {
				const run = Promise.withResolvers<string>();
				const id = manager.register("task", "0-Sub", async () => run.promise, {
					id: "0-Sub",
					agentId: "0-Sub",
					ownerId: "0-Main",
				});
				return {
					finish: async () => {
						const settled = manager.getJob(id)?.promise;
						if (registry.get("0-Sub")) registry.setStatus("0-Sub", "idle");
						run.resolve("done");
						await settled;
					},
				};
			}

			/** `0-Peer` wakes `0-Sub` for a turn that runs no job of its own, and `0-Sub` answers it. */
			async function peerWakeTurn(): Promise<number> {
				const turnStartTime = Date.now();
				registry.setStatus("0-Sub", "running");
				await bus.send({ from: "0-Peer", to: "0-Sub", body: "is auth.ts yours?" });
				await bus.send({ from: "0-Sub", to: "0-Peer", body: "yes, leave it to me" });
				return turnStartTime;
			}

			// Regressed: a session keeps IRC state for every finished subagent the registry does not know.
			it("forgets an agent the registry does not know once its last job is evicted", async () => {
				registerAgents("0-Main", "0-Peer");
				const manager = jobManager();
				const job = startSubJob(manager);
				await bus.send({ from: "0-Sub", to: "0-Peer", body: "is auth.ts yours?" });
				await job.finish();
				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(true);

				expect(manager.evictCompletedJobs()).toBe(1);

				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(false);
				expect(bus.unansweredSends("0-Sub", 0)).toEqual([]);
			});

			// Regressed: evicting one finished job drops the marks a still-registered job of the
			// same agent relies on.
			it("keeps the marks while another job of the same agent is registered", async () => {
				registerAgents("0-Main", "0-Peer");
				const manager = jobManager();
				const first = startSubJob(manager);
				const second = startSubJob(manager);
				await bus.send({ from: "0-Sub", to: "0-Peer", body: "is auth.ts yours?" });
				await first.finish();
				expect(manager.evictCompletedJobs()).toBe(1);
				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(true);

				await second.finish();
				expect(manager.evictCompletedJobs()).toBe(1);
				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(false);
			});

			// Regressed: a session torn down with finished subagent jobs still listed keeps their IRC state.
			it("forgets the agents of the jobs a disposed manager still held", async () => {
				registerAgents("0-Main", "0-Peer");
				const manager = new AsyncJobManager({});
				manager.registerDeliverySink("0-Main", () => {});
				const job = startSubJob(manager);
				await bus.send({ from: "0-Sub", to: "0-Peer", body: "is auth.ts yours?" });
				await job.finish();
				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(true);

				await manager.dispose();

				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(false);
			});

			// Regressed: a subagent answers the peer that woke it, its earlier job is evicted after the
			// turn went idle, and the wake relay sends the peer that answer a second time; or a parked
			// subagent keeps its own IRC state, or its owner's question outlives the answer to it.
			it("keeps an idle agent's marks when its last job is evicted; once it parks, drops its own and the direct marks on both sides, and keeps a live sender's sent marks", async () => {
				registerAgents("0-Main", "0-Sub", "0-Peer");
				const manager = jobManager();
				const job = startSubJob(manager);
				await bus.send({ from: "0-Main", to: "0-Sub", body: "which codeword?" });
				await job.finish();
				const turnStartTime = await peerWakeTurn();
				// The turn settles idle before the wake relay asks whether it already answered the peer.
				registry.setStatus("0-Sub", "idle");

				expect(manager.evictCompletedJobs()).toBe(1);
				expect(bus.sentSince("0-Sub", "0-Peer", turnStartTime)).toBe(true);

				const lifecycle = AgentLifecycleManager.global();
				lifecycle.adopt("0-Sub", { idleTtlMs: 0 });
				await lifecycle.park("0-Sub");

				expect(registry.get("0-Sub")?.status).toBe("parked");
				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(false);
				// The live owner keeps its mark of what it sent the parked agent.
				expect(bus.sentSince("0-Main", "0-Sub", 0)).toBe(true);
				expect(bus.unansweredSends("0-Main", 0)).toEqual([]);
				expect(bus.unansweredSends("0-Peer", 0)).toEqual([]);
			});

			// Regressed: the eviction of a subagent's earlier job drops the marks of the turn it is running.
			it("keeps a running agent's marks when its last job is evicted", async () => {
				registerAgents("0-Main", "0-Sub", "0-Peer");
				const manager = jobManager();
				const job = startSubJob(manager);
				await job.finish();
				const turnStartTime = await peerWakeTurn();

				expect(manager.evictCompletedJobs()).toBe(1);

				expect(bus.sentSince("0-Sub", "0-Peer", turnStartTime)).toBe(true);
			});

			// Regressed: an owner waiting on a subagent across its park misses its reply, or a question
			// to the revived subagent is never counted as owed.
			it("ends the owner's open wait on the revived agent's reply, and a later question records fresh marks", async () => {
				registerAgents("0-Main", "0-Sub");
				const manager = jobManager();
				const job = startSubJob(manager);
				await bus.send({ from: "0-Main", to: "0-Sub", body: "which codeword?" });
				const waiting = bus.wait("0-Main", { from: "0-Sub" }, 0);
				await job.finish();
				const revived = makeFakeSession();
				const lifecycle = AgentLifecycleManager.global();
				lifecycle.adopt("0-Sub", { idleTtlMs: 0, revive: async () => revived.session });
				await lifecycle.park("0-Sub");
				// The live owner keeps its mark of what it sent the parked agent.
				expect(bus.sentSince("0-Main", "0-Sub", 0)).toBe(true);

				const question = await bus.send({ from: "0-Main", to: "0-Sub", body: "and the second word?" });
				expect(question.outcome).toBe("revived");
				expect(bus.unansweredSends("0-Main", 0)).toEqual([
					{ to: "0-Sub", sentAt: expect.any(Number), promised: false },
				]);
				await bus.send({ from: "0-Sub", to: "0-Main", body: "vermilion" });
				expect((await waiting)?.body).toBe("vermilion");
				expect(bus.unansweredSends("0-Main", 0)).toEqual([]);
			});

			// Regressed: a released subagent keeps its IRC state for the rest of the session.
			it("forgets an agent once it is released", async () => {
				registerAgents("0-Main", "0-Sub", "0-Peer");
				await bus.send({ from: "0-Main", to: "0-Sub", body: "which codeword?" });
				await bus.send({ from: "0-Sub", to: "0-Peer", body: "is auth.ts yours?" });

				expect(await AgentLifecycleManager.global().release("0-Sub")).toBe(true);

				expect(registry.get("0-Sub")).toBeUndefined();
				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(false);
				// The live owner keeps its mark of what it sent the released agent.
				expect(bus.sentSince("0-Main", "0-Sub", 0)).toBe(true);
			});

			// Regressed: a killed subagent keeps its IRC state for the rest of the session.
			it("forgets an agent once it is killed", async () => {
				registerAgents("0-Main", "0-Sub", "0-Peer");
				await bus.send({ from: "0-Main", to: "0-Sub", body: "which codeword?" });
				await bus.send({ from: "0-Sub", to: "0-Peer", body: "is auth.ts yours?" });

				expect(await AgentLifecycleManager.global().release("0-Sub", undefined, { tombstone: true })).toBe(true);

				expect(registry.get("0-Sub")?.status).toBe("aborted");
				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(false);
				// The live owner keeps its mark of what it sent the killed agent.
				expect(bus.sentSince("0-Main", "0-Sub", 0)).toBe(true);
			});

			// Regressed: a subagent parked while a message to it is delivered keeps that message's
			// direct mark, and its owner's wait counts the parked agent as owing a reply.
			it("records no direct mark for a recipient parked during the delivery, and keeps the live sender's sent mark", async () => {
				registerAgents("0-Main", "0-Sub");
				raceDelivery("0-Sub", () => {
					registry.detachSession("0-Sub");
					registry.setStatus("0-Sub", "parked");
				});

				const receipt = await bus.send({ from: "0-Main", to: "0-Sub", body: "which codeword?" });
				expect(receipt.outcome).toBe("injected");

				// The live owner keeps its mark of what it sent, as forgetAgent keeps it for a live sender.
				expect(bus.sentSince("0-Main", "0-Sub", 0)).toBe(true);
				expect(bus.unansweredSends("0-Main", 0)).toEqual([]);
			});

			// Regressed: a subagent released while a message to it is delivered keeps that message's
			// direct mark for the rest of the session.
			it("records no direct mark for a recipient removed during the delivery, and keeps the live sender's sent mark", async () => {
				registerAgents("0-Main", "0-Sub");
				raceDelivery("0-Sub", () => registry.unregister("0-Sub"));

				const receipt = await bus.send({ from: "0-Main", to: "0-Sub", body: "which codeword?" });
				expect(receipt.outcome).toBe("injected");

				// The live owner keeps its mark of what it sent, as forgetAgent keeps it for a live sender.
				expect(bus.sentSince("0-Main", "0-Sub", 0)).toBe(true);
				expect(bus.unansweredSends("0-Main", 0)).toEqual([]);
			});

			// Regressed: a subagent killed while its own message is delivered keeps that message's
			// mark for the rest of the session.
			it("records no mark from a sender killed during the delivery", async () => {
				registerAgents("0-Main", "0-Sub", "0-Peer");
				raceDelivery("0-Peer", () => {
					registry.detachSession("0-Sub");
					registry.setStatus("0-Sub", "aborted");
				});

				const receipt = await bus.send({ from: "0-Sub", to: "0-Peer", body: "is auth.ts yours?" });
				expect(receipt.outcome).toBe("injected");

				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(false);
				expect(bus.unansweredSends("0-Sub", 0)).toEqual([]);
			});

			// Regressed: a question that revives a parked subagent is not counted as owed, so its
			// owner's wait does not block for the answer.
			it("keeps the mark for a recipient the delivery revived", async () => {
				registerAgents("0-Main", "0-Sub");
				const lifecycle = AgentLifecycleManager.global();
				lifecycle.adopt("0-Sub", { idleTtlMs: 0, revive: async () => makeFakeSession().session });
				await lifecycle.park("0-Sub");

				const receipt = await bus.send({ from: "0-Main", to: "0-Sub", body: "which codeword?" });
				expect(receipt.outcome).toBe("revived");

				expect(bus.sentSince("0-Main", "0-Sub", 0)).toBe(true);
				expect(bus.unansweredSends("0-Main", 0)).toEqual([
					{ to: "0-Sub", sentAt: expect.any(Number), promised: false },
				]);
			});

			// Regressed: a subagent parked while its own `irc wait` is pending keeps that wait for the
			// rest of the session, and the wait never returns.
			it("ends a pending wait of an agent once it is parked", async () => {
				registerAgents("0-Main", "0-Sub");
				const waiting = bus.wait("0-Sub", { from: "0-Main" }, 0);

				registry.detachSession("0-Sub");
				registry.setStatus("0-Sub", "parked");

				// The park settles the wait at once; `Bun.sleep(0)` runs after every pending microtask, so
				// "still waiting" wins only when the wait was left open.
				expect(await Promise.race([waiting, Bun.sleep(0).then(() => "still waiting")])).toBeNull();
			});

			// Regressed: a subagent released while a message to it fails to hand off keeps that message
			// buffered for the rest of the session, or its owner's wait counts it as owing a reply.
			it("buffers no message for a recipient removed during its failed hand-off", async () => {
				registerAgents("0-Main", "0-Sub");
				const session = registry.get("0-Sub")?.session;
				if (!session) throw new Error("0-Sub has no session");
				session.deliverIrcMessage = async () => {
					registry.unregister("0-Sub");
					throw new Error("Recipient session is disposed.");
				};

				const receipt = await bus.send({ from: "0-Main", to: "0-Sub", body: "which codeword?" });
				expect(receipt.outcome).toBe("failed");

				expect(bus.unreadCount("0-Sub")).toBe(0);
				expect(bus.take("0-Sub")).toBeUndefined();
				expect(bus.sentSince("0-Main", "0-Sub", 0)).toBe(false);
				expect(bus.unansweredSends("0-Main", 0)).toEqual([]);
			});

			// Regressed: a subagent whose last job is evicted, or whose job manager is disposed, while its
			// message to a peer is still being delivered keeps that message's mark for the rest of the
			// session, and the peer's answer counts as a reply to an agent that is gone.
			it.each([
				{
					when: "evicts its last job",
					end: async (manager: AsyncJobManager) => {
						manager.evictCompletedJobs();
					},
				},
				{
					when: "is disposed",
					end: async (manager: AsyncJobManager) => {
						await manager.dispose();
					},
				},
			])("records no mark from an agent whose job manager $when during the delivery", async ({ end }) => {
				registerAgents("0-Main", "0-Peer");
				const manager = jobManager();
				const job = startSubJob(manager);
				await job.finish();
				const peer = registry.get("0-Peer")?.session;
				if (!peer) throw new Error("0-Peer has no session");
				peer.deliverIrcMessage = async () => {
					await end(manager);
					return "injected";
				};

				const receipt = await bus.send({ from: "0-Sub", to: "0-Peer", body: "is auth.ts yours?" });
				expect(receipt.outcome).toBe("injected");

				expect(manager.getAllJobs()).toEqual([]);
				expect(bus.sentSince("0-Sub", "0-Peer", 0)).toBe(false);
				expect(bus.unansweredSends("0-Sub", 0)).toEqual([]);
			});

			// Regressed: a message to a transcript's name, which the lifecycle hands to the agent now
			// running that transcript, kept its direct mark when that agent parked during the delivery,
			// and its owner's wait counted the parked agent as owing a reply. The live sender keeps only
			// what forgetAgent keeps: its sent mark, which its wake-turn relay asks. Only a lifecycle that resolves a name
			// to another agent (`ensureLiveTarget`) readdresses a message.
			it("records no direct mark for the agent a readdressed message reached and that parked during the delivery", async () => {
				registerAgents("0-Main", "0-Running");
				registry.register({
					id: "0-Transcript",
					displayName: "0-Transcript",
					kind: "sub",
					parentId: "0-Main",
					session: null,
					status: "parked",
				});
				const running = registry.get("0-Running")?.session;
				if (!running) throw new Error("0-Running has no session");
				running.deliverIrcMessage = async () => {
					registry.detachSession("0-Running");
					registry.setStatus("0-Running", "parked");
					return "injected";
				};
				const lifecycle = {
					manages: () => true,
					isParking: () => false,
					has: (id: string) => id === "0-Transcript",
					ensureLive: async () => running,
					ensureLiveTarget: async () => ({ session: running, agentId: "0-Running", revived: false }),
				} as unknown as AgentLifecycleApi;
				const readdressing = new IrcBus(registry, lifecycle);

				const receipt = await readdressing.send({ from: "0-Main", to: "0-Transcript", body: "which codeword?" });
				expect(receipt).toMatchObject({ to: "0-Running", outcome: "injected" });

				expect(readdressing.sentSince("0-Main", "0-Running", 0)).toBe(true);
				expect(readdressing.unansweredSends("0-Main", 0)).toEqual([]);
			});
		});

		// A broadcast reaches only the agents running when it is sent and starts none: a leg whose recipient
		// parked, began to park, or was killed after the send is not revived. A direct message still revives it.
		it.each([
			{ ended: "parked", status: "parked", parking: false },
			{ ended: "killed", status: "aborted", parking: false },
			{ ended: "parking", status: "idle", parking: true },
		] as const)("revives no $ended agent for a broadcast leg", async ({ status, parking }) => {
			registry.register({ id: "Main", displayName: "main", kind: "main", session: makeFakeSession().session });
			registry.register({
				id: "0-Ended",
				displayName: "task",
				kind: "sub",
				parentId: "Main",
				session: status === "idle" ? makeFakeSession().session : null,
				status,
			});
			// The session a revive reopens is the instance the send was addressed to.
			const revived = makeFakeSession();
			Object.assign(revived.session, { instanceId: refInstanceId(registry.get("0-Ended")) });
			let revives = 0;
			const lifecycle = {
				manages: () => true,
				isParking: (id: string) => parking && id === "0-Ended",
				has: (id: string) => id === "0-Ended",
				ensureLive: async () => revived.session,
				ensureLiveTarget: async () => {
					revives++;
					return { session: revived.session, agentId: "0-Ended", revived: true };
				},
			} as unknown as AgentLifecycleApi;
			const gated = new IrcBus(registry, lifecycle);

			const leg = await gated.send({ from: "Main", to: "0-Ended", body: "everyone: status", broadcast: true });
			expect(leg).toMatchObject({ to: "0-Ended", outcome: "failed" });
			expect(leg.error).toContain("a broadcast starts no agent");
			expect(revives).toBe(0);
			expect(revived.delivered).toEqual([]);
			expect(gated.take("0-Ended")).toBeUndefined();

			const direct = await gated.send({ from: "Main", to: "0-Ended", body: "status?" });
			expect(direct).toMatchObject({ to: "0-Ended", outcome: "revived" });
			expect(revives).toBe(1);
			expect(revived.delivered.map(message => message.body)).toEqual(["status?"]);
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
			opts: {
				parentId?: string;
				yields?: boolean;
				jobManager?: AsyncJobManager;
				beforeFinish?: () => Promise<void>;
				turnError?: Error;
				/** The parent conversation spawned the child: its wake turns' reports are that conversation's. */
				spawnedByParent?: boolean;
			} = {},
		) {
			const run = 1;
			const agent = opts.beforeFinish ? new Agent() : undefined;
			if (agent) {
				const executingRun = Agent.executingRunOrdinal;
				vi.spyOn(Agent, "executingRunOrdinal").mockImplementation(candidate =>
					candidate === agent ? run : executingRun(candidate),
				);
			}
			let observer: IrcWakeObserver | undefined;
			const listeners: ((event: AgentSessionEvent) => void)[] = [];
			const turns: Promise<void>[] = [];
			const relays: Promise<void>[] = [];
			const wake = (records: AgentMessage[]): void => {
				const finish = observer?.(records, { ownsRun: ordinal => ordinal === run });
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
				turns.push(
					opts.beforeFinish
						? opts.beforeFinish().then(() => finish?.(opts.turnError))
						: Promise.resolve(finish?.(opts.turnError)),
				);
			};
			const bridge = new IrcBridge({
				isDisposed: () => false,
				isStreaming: () => false,
				planModeEnabled: () => false,
				emitSessionEvent: async () => {},
				wakeForIrc: wake,
			} as unknown as IrcBridgeHost);
			const session = {
				...createSessionDefaults(),
				instanceKey: `main:wake-fixture-${id}`,
				agent,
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
				getLastAssistantMessage: () => ({
					role: "assistant",
					content: [{ type: "text", text: "Not for me." }],
					stopReason: "stop",
				}),
				deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg),
				asyncJobManager: opts.jobManager,
			} as unknown as AgentSession;
			registry.register({ id, displayName: "task", kind: "sub", status: "idle", session, parentId: opts.parentId });
			const spawnerInstance =
				opts.spawnedByParent && opts.parentId ? refInstanceId(registry.get(opts.parentId)) : undefined;
			attachIrcWakeTurnMonitor(session, {
				id,
				agent: wakeAgent,
				storeMaskCwd: "/tmp",
				...(spawnerInstance ? { spawner: { instanceId: spawnerInstance } } : {}),
			});
			return {
				wake,
				/** How many turns a wake started. */
				turns: () => turns.length,
				turnFinished: () => Promise.all(turns),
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
			// A real send records the sender's session instance on the record it delivers; the relay answers it.
			details: { id, from, message: "status?", fromInstance: refInstanceId(registry.get(from)), ...extra },
			attribution: "agent",
			timestamp: Date.now(),
		});

		/** The parent's job manager plus every result text delivered to `Main`. */
		function parentJobs() {
			const jobManager = new AsyncJobManager({});
			const delivered: string[] = [];
			// The sink of the session that holds Main's name: it names that session's conversation.
			jobManager.registerDeliverySink(
				"Main",
				(_jobId, text) => {
					delivered.push(text);
				},
				{ instanceId: () => refInstanceId(registry.get("Main")) },
			);
			return { jobManager, delivered };
		}

		it.each([
			{ name: "explicit reply delivers", turnFails: false, sendFails: false },
			{ name: "wake fails", turnFails: true, sendFails: false },
			{ name: "explicit reply falls back after failure", turnFails: false, sendFails: true },
		])("handles a held explicit wake reply when $name", async ({ turnFails, sendFails }) => {
			const sender = makeFakeSession();
			registry.register({ id: "0-Caller", displayName: "caller", kind: "sub", session: sender.session });
			const { jobManager } = parentJobs();
			const held = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const fallbackEntered = Promise.withResolvers<void>();
			const fallbackHeld = Promise.withResolvers<void>();
			const deliver = sender.session.deliverIrcMessage.bind(sender.session);
			sender.session.deliverIrcMessage = async message => {
				if (message.body === "explicit reply") {
					entered.resolve();
					await held.promise;
					if (sendFails) throw new Error("explicit hand-off failed");
				}
				return deliver(message);
			};
			const peer = registerIdleSubagent("0-Answerer", {
				jobManager,
				turnError: turnFails ? new Error("wake failed") : undefined,
				beforeFinish: async () => {
					const write = new WriteTool({
						cwd: "/tmp",
						hasUI: false,
						settings: Settings.isolated(),
						taskDepth: 1,
						agentRegistry: registry,
						asyncJobManager: jobManager,
						getAgentId: () => "0-Answerer",
						getSessionFile: () => null,
						getSessionSpawns: () => null,
						// The answerer's own session, as a real tool session gives it: the reply's sending run comes from it.
						getAgentSession: () => registry.get("0-Answerer")?.session ?? undefined,
					});
					await write.execute("explicit-reply", { path: "agent://0-Caller", content: "explicit reply" });
				},
			});
			try {
				if (sendFails) {
					const send = bus.send.bind(bus);
					vi.spyOn(bus, "send").mockImplementation(async (...args) => {
						if (args[0].wakeRelay) {
							fallbackEntered.resolve();
							await fallbackHeld.promise;
						}
						return send(...args);
					});
					const fromInstance = refInstanceId(registry.get("0-Caller"));
					expect(
						(await bus.send({ from: "0-Caller", to: "0-Answerer", body: "status?", fromInstance })).outcome,
					).toBe("woken");
				} else {
					peer.wake([incoming("held-wake", "0-Caller")]);
				}
				await entered.promise;
				const checkpoint = Promise.withResolvers<"held">();
				setImmediate(() => checkpoint.resolve("held"));
				expect(await Promise.race([peer.turnFinished(), checkpoint.promise])).not.toBe("held");
				expect(sender.delivered.map(message => message.body)).toEqual(
					turnFails ? [expect.stringContaining("wake failed")] : [],
				);
				if (sendFails) {
					held.resolve();
					expect(
						await Promise.race([
							fallbackEntered.promise.then(() => "fallback"),
							peer.settled().then(() => "settled"),
						]),
					).toBe("fallback");
					expect(bus.unansweredSends("0-Caller", 0)).toMatchObject([{ to: "0-Answerer", pendingReply: true }]);
				} else if (!turnFails) {
					expect(registry.unregister("0-Answerer")).toBe(true);
				}
			} finally {
				held.resolve();
				fallbackHeld.resolve();
				await peer.settled();
				await jobManager.dispose();
			}
			expect(sender.delivered.map(message => message.body)).toEqual(
				sendFails
					? ["Not for me."]
					: turnFails
						? [expect.stringContaining("wake failed"), "explicit reply"]
						: ["explicit reply"],
			);
			if (sendFails) expect(bus.unansweredSends("0-Caller", 0)).toEqual([]);
		});

		it("uses one explicit wake reply through an unbound hard-link journal", async () => {
			using tmp = TempDir.createSync("@omp-irc-wake-hard-link-");
			const storage = new FileSessionStorage();
			const root = SessionManager.create(tmp.path(), tmp.path(), storage);
			await root.ensureOnDisk();
			const rootFile = root.getSessionFile()!;
			const artifacts = rootFile.slice(0, -".jsonl".length);
			fs.mkdirSync(artifacts, { recursive: true });
			const journal = SessionManager.create(tmp.path(), artifacts, storage);
			await journal.ensureOnDisk();
			journal.claimForWriting();
			const journalFile = journal.getSessionFile()!;
			const aliasFile = path.join(artifacts, "CallerLink.jsonl");
			fs.linkSync(journalFile, aliasFile);
			expect(sessionJournalLiveness(aliasFile)).toBe("here");
			const caller = makeFakeSession();
			registry.register({
				id: "0-Caller",
				displayName: "caller",
				kind: "sub",
				session: caller.session,
				sessionFile: journalFile,
			});
			const { jobManager } = parentJobs();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const discover = persistedAgents.ensurePersistedRoster;
			const scan = vi.spyOn(persistedAgents, "ensurePersistedRoster").mockImplementation(async (...args) => {
				entered.resolve();
				await release.promise;
				return discover(...args);
			});
			const peer = registerIdleSubagent("0-Answerer", {
				jobManager,
				beforeFinish: async () => {
					const write = new WriteTool({
						cwd: tmp.path(),
						hasUI: false,
						settings: Settings.isolated(),
						taskDepth: 1,
						agentRegistry: registry,
						asyncJobManager: jobManager,
						getAgentId: () => "0-Answerer",
						getSessionFile: () => rootFile,
						getSessionSpawns: () => null,
						getAgentSession: () => registry.get("0-Answerer")?.session ?? undefined,
						sessionManager: root,
					});
					const reply = await write.execute("alias-reply", {
						path: "agent://CallerLink",
						content: "explicit alias reply",
					});
					expect(reply.details?.message?.jobId).toEqual(expect.any(String));
				},
			});
			try {
				expect((await bus.send({ from: "0-Caller", to: "0-Answerer", body: "status?" })).outcome).toBe("woken");
				await entered.promise;
				expect(registry.get("CallerLink")).toBeUndefined();
				await withTimeout(peer.turnFinished(), 1_000, "Wake turn waited for the alias roster to open");
				const beforeRelease = caller.delivered.map(message => message.body);
				const pending = bus.unansweredSends("0-Caller", 0);
				release.resolve();
				await peer.settled();
				expect(registry.get("CallerLink")?.id).toBe("0-Caller");
				expect(caller.delivered.map(message => message.body)).toEqual(["explicit alias reply"]);
				expect(beforeRelease).toEqual([]);
				expect(pending).toMatchObject([{ to: "0-Answerer", pendingReply: true }]);
				expect(bus.unansweredSends("0-Caller", 0)).toEqual([]);
			} finally {
				release.resolve();
				await peer.settled();
				scan.mockRestore();
				await jobManager.dispose();
				await journal.close();
				await root.close();
			}
		});

		it("wakes no idle child for a main-agent broadcast, and a direct message still wakes one", async () => {
			const main = makeFakeSession();
			registry.register({ id: "Main", displayName: "main", kind: "main", status: "idle", session: main.session });
			const { jobManager, delivered } = parentJobs();
			const a = registerIdleSubagent("0-A", { parentId: "Main", jobManager });
			const b = registerIdleSubagent("0-B", { parentId: "Main", jobManager });

			const result = await executeSend({ registry, senderId: "Main" }, { to: "all", message: "everyone: status" });
			expect(result.details?.receipts).toEqual([]);
			expect(result.content[0]).toMatchObject({
				text: "No running peers to broadcast to.\nNot sent to 2 idle peer(s), because a broadcast starts no agent: 0-A, 0-B. To resume one, message it directly.",
			});
			await a.settled();
			await b.settled();
			expect([a.turns(), b.turns()]).toEqual([0, 0]);
			expect(main.delivered).toEqual([]);
			expect(delivered).toEqual([]);

			// The parent's direct message still wakes the child and delivers the woken turn to the parent: a real send stamps the
			// conversation it came from, which the owner's job is bound to.
			await executeSend(
				{ registry, senderId: "Main", senderInstanceId: refInstanceId(registry.get("Main")) },
				{ to: "0-A", message: "status?" },
			);
			await a.settled();
			expect(a.turns()).toBe(1);
			expect(delivered).toHaveLength(1);
			expect(delivered[0]).toContain("Not for me.");
			await jobManager.dispose();
		});

		it("still delivers a child's own yield from a turn a broadcast leg woke to its parent", async () => {
			const main = makeFakeSession();
			registry.register({ id: "Main", displayName: "main", kind: "main", status: "idle", session: main.session });
			const { jobManager, delivered } = parentJobs();
			// A child its parent's conversation spawned: its unasked yield is a report for that conversation.
			const child = registerIdleSubagent("0-A", {
				parentId: "Main",
				yields: true,
				jobManager,
				spawnedByParent: true,
			});

			// A broadcast leg queued while the child ran can be among the records of a later turn.
			child.wake([incoming("b-1", "Main", { broadcast: true })]);
			await child.settled();
			expect(delivered).toHaveLength(1);
			expect(delivered[0]).toContain("Not for me.");
			expect(main.delivered).toEqual([]);
			await jobManager.dispose();
		});

		it("relays once to a sender whose direct message shares the wake with its broadcast", async () => {
			const sender = makeFakeSession();
			registry.register({ id: "0-C", displayName: "task", kind: "sub", status: "idle", session: sender.session });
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
			const sender = makeFakeSession();
			registry.register({ id: "0-C", displayName: "task", kind: "sub", status: "idle", session: sender.session });
			const peer = registerIdleSubagent("0-A");
			peer.wake([incoming("p-1", "0-C", { progress: true })]);
			await peer.settled();
			expect(sender.delivered).toEqual([]);
		});
	});

	describe("AgentSession.deliverIrcMessage", () => {
		it("wakes an idle session with a real turn and emits the irc_message event", async () => {
			const { session } = createRealSession();
			sessions.push(session);
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
			const ircEvent = new Promise<AgentSessionEvent>(resolve => {
				session.subscribe(event => {
					if (event.type === "irc_message") resolve(event);
				});
			});

			const outcome = await session.deliverIrcMessage({
				id: "msg-1",
				from: "0-Peer",
				to: "0-Me",
				body: "wake up",
				ts: Date.now(),
			});
			expect(outcome).toBe("woken");
			// The wake prepares its turn before it dispatches; waitForIdle covers that window.
			await session.waitForIdle();
			expect(promptSpy).toHaveBeenCalledTimes(1);
			// The idle wake routes through #wakeForIrc, which batches records into one prompt —
			// even a lone incoming message is delivered as a one-element array.
			const prompted = (promptSpy.mock.calls[0]![0] as unknown as CustomMessage[])[0];
			expect(prompted).toMatchObject({ role: "custom", customType: "irc:incoming" });
			expect(prompted.details).toMatchObject({ id: "msg-1", from: "0-Peer", message: "wake up" });

			const event = await ircEvent;
			expect(event.type).toBe("irc_message");
		});
		it("puts a broadcast leg that reaches an idle session into its conversation without a turn", async () => {
			const { session } = createRealSession();
			sessions.push(session);
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);

			// The session's run ended after the broadcast was sent: the leg must not start another.
			const outcome = await session.deliverIrcMessage({
				id: "b-1",
				from: "Main",
				to: "0-Me",
				body: "everyone: status",
				ts: Date.now(),
				broadcast: true,
			});
			expect(outcome).toBe("injected");
			await session.waitForIdle();
			expect(promptSpy).not.toHaveBeenCalled();
			const kept = session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "irc:incoming",
			);
			expect(kept).toMatchObject([{ details: { id: "b-1", from: "Main", broadcast: true } }]);

			// A direct message to the same idle session still wakes it.
			expect(
				await session.deliverIrcMessage({ id: "d-1", from: "Main", to: "0-Me", body: "status?", ts: Date.now() }),
			).toBe("woken");
			await session.waitForIdle();
			expect(promptSpy).toHaveBeenCalledTimes(1);
		});
		it("defers an idle wake while a pooled yield contract is installed", async () => {
			const { session } = createRealSession();
			sessions.push(session);
			vi.spyOn(session, "refreshBaseSystemPrompt").mockResolvedValue(undefined);
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
			let observations = 0;
			session.setIrcWakeTurnObserver(() => () => {
				observations++;
			});
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			const queueDeferredWake = vi.spyOn(IrcBridge.prototype, "queueDeferredWake");
			queueDeferredWake.mockClear();
			const outcome = await session.deliverIrcMessage({
				id: "msg-pooled",
				from: "0-Peer",
				to: "0-Me",
				body: "status?",
				ts: Date.now(),
			});
			expect(outcome).toBe("woken");
			for (let i = 0; i < 10; i++) await Promise.resolve();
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
			for (let i = 0; i < 10; i++) await Promise.resolve();
			for (let i = 0; i < 20; i++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			expect(promptSpy).toHaveBeenCalled();
		});

		it("parks a peer's wake while a driven run holds wakes, and wakes it once the hold is released", async () => {
			// The task executor holds wakes while it drives a run: its monitor would take a peer's wake
			// turn's answer as the run's result. The hold's effect is already covered through the
			// result it protects, in test/task/peer-message-after-report.test.ts and by the held aside
			// at agent-session-aside-trigger-turn.test.ts:392. This row measures the hold itself: what
			// the peer's record does while the hold lasts, and that releasing it gives the record a
			// turn. `ircWakesPending` is true whenever a hold exists, so the deferral is read from the
			// records the bridge parked, not from that field.
			const { session } = createRealSession();
			sessions.push(session);
			registry.register({ id: "0-Me", displayName: "task", kind: "sub", parentId: "0-Main", session });
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
			const queueDeferredWake = vi.spyOn(IrcBridge.prototype, "queueDeferredWake");
			queueDeferredWake.mockClear();
			const deferred = () => queueDeferredWake.mock.calls.flatMap(([records]) => records).length;
			/** Runs the event loop until `done`, or for a bounded number of turns when it never is. */
			const until = async (done: () => boolean) => {
				for (let turn = 0; turn < 50 && !done(); turn++) {
					const { promise, resolve } = Promise.withResolvers<void>();
					setImmediate(resolve);
					await promise;
				}
			};

			const release = session.holdIrcWakes();
			await session.deliverIrcMessage({
				id: "msg-held",
				from: "0-Peer",
				to: "0-Me",
				body: "status?",
				ts: Date.now(),
			});
			await until(() => deferred() > 0);
			// The park is synchronous: `#wakeForIrc` runs to the hold check with nothing awaited, so the
			// wait above returns on its first read and would leave the prompt count below read after no
			// turn of the event loop at all - a number that cannot fail. Wait for a prompt as well, so
			// the count is taken only once a wake that escaped the hold would have reached the agent.
			await until(() => promptSpy.mock.calls.length > 0);
			const whileHeld = { deferred: deferred(), prompts: promptSpy.mock.calls.length };

			release();
			await until(() => promptSpy.mock.calls.length > 0);

			expect({ whileHeld, promptsAfterRelease: promptSpy.mock.calls.length }).toEqual({
				whileHeld: { deferred: 1, prompts: 0 },
				promptsAfterRelease: 1,
			});
		});

		it("queues peer IRC as an interrupt while a turn is streaming", async () => {
			const { session } = createRealSession();
			sessions.push(session);
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
			Object.defineProperty(session, "isStreaming", { value: true, configurable: true });

			const outcome = await session.deliverIrcMessage({
				id: "msg-2",
				from: "0-Peer",
				to: "0-Me",
				body: "mid-turn note",
				ts: Date.now(),
			});
			expect(outcome).toBe("injected");
			expect(promptSpy).not.toHaveBeenCalled();
			expect(await session.agent.hasIrcInterrupts?.()).toBe(true);
		});

		it("queues a mid-turn broadcast or progress note for the next boundary without interrupting a wait", async () => {
			const { session } = createRealSession();
			sessions.push(session);
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
			Object.defineProperty(session, "isStreaming", { value: true, configurable: true });

			await session.deliverIrcMessage({
				id: "msg-b",
				from: "0-Peer",
				to: "0-Me",
				body: "editing auth.ts",
				ts: Date.now(),
				broadcast: true,
			});
			await session.deliverIrcMessage({
				id: "msg-p",
				from: "0-Peer",
				to: "0-Me",
				body: "halfway",
				ts: Date.now(),
				progress: true,
			});
			expect(promptSpy).not.toHaveBeenCalled();
			expect(await session.agent.hasIrcInterrupts?.()).toBe(false);
			expect(await session.agent.hasQueuedAsides?.()).toBe(false);
			expect(session.drainPendingIrcInboxMessages("0-Me").map(msg => msg.id)).toEqual(["msg-b", "msg-p"]);
		});

		it("queues parent IRC as steering while a subagent turn is streaming", async () => {
			const { session } = createRealSession();
			sessions.push(session);
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
			Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
			registry.register({ id: "0-Child", displayName: "task", kind: "sub", parentId: "Main", session });

			const outcome = await session.deliverIrcMessage({
				id: "msg-parent",
				from: "Main",
				to: "0-Child",
				body: "change approach",
				ts: Date.now(),
			});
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
