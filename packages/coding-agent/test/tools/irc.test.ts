import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { type IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { type AgentLifecycleApi, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { IdleRecord } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { AsyncNotifyEntry } from "@oh-my-pi/pi-coding-agent/session/async-notify";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, sessionJournalLiveness } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { ASYNC_NOTIFY_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";
import { until } from "../helpers/tcodingagen21";
import { sessionJsonl } from "../helpers/ucodingagen8";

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
		modelRegistry: { find: () => undefined, selectorSuppression: () => undefined } as never,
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
			expect(bus.take("0-Sub")).toBeUndefined();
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
					expect(bus.take(id)).toBeUndefined();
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
			expect(bus.take(id)).toBeUndefined();
		});

		it("wait intercepts only matching sends, without leaving an inbox copy", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-A");
			registerFake("0-B");
			const waiting = bus.wait("0-Main", { from: "0-B" }, 1_000);
			await send("0-A", "0-Main", "for the session");
			expect(await send("0-B", "0-Main", "for the waiter")).toMatchObject({ outcome: "injected" });
			expect(await waiting).toMatchObject({ from: "0-B", body: "for the waiter" });
			expect(main.delivered.map(msg => msg.body)).toEqual(["for the session"]);
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("wait drains an already-pending mailbox message first", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			main.setError(new Error("temporarily unavailable"));
			const receipt = await send("0-Sub", "0-Main", "earlier");
			expect(receipt.outcome).toBe("failed");

			// Resolves from the mailbox synchronously; the timeout never fires.
			const msg = await bus.wait("0-Main", { from: "0-Sub" }, 5);
			expect(msg?.body).toBe("earlier");
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("wait does not leak the waiter after timeout or abort", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			// Timed-out waiter is removed: a later send goes to normal delivery.
			expect(await bus.wait("0-Main", {}, 5)).toBeNull();
			const afterTimeout = await send("0-Sub", "0-Main", "after timeout");
			expect(afterTimeout.outcome).toBe("injected");
			expect(main.delivered.map(msg => msg.body)).toEqual(["after timeout"]);
			expect(bus.take("0-Main")).toBeUndefined();

			// Aborted waiter is removed too: the dead waiter never consumes mail.
			const controller = new AbortController();
			const waiting = bus.wait("0-Main", {}, 1000, controller.signal);
			controller.abort(new Error("cancelled"));
			await expect(waiting).rejects.toThrow("cancelled");
			await send("0-Sub", "0-Main", "after abort");
			expect(main.delivered.map(msg => msg.body)).toEqual(["after timeout", "after abort"]);
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("resolves waiters in FIFO order", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			const first = bus.wait("0-Main", {}, 1000);
			const second = bus.wait("0-Main", {}, 1000);
			await send("0-Sub", "0-Main", "one");
			await send("0-Sub", "0-Main", "two");

			expect((await first)?.body).toBe("one");
			expect((await second)?.body).toBe("two");
			// Both messages were consumed by waiters, none reached the session.
			expect(main.delivered).toEqual([]);
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("mailbox drops the oldest message beyond the 100-message cap", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			for (let i = 0; i <= 100; i++) {
				main.setError(new Error(`down ${i}`));
				await send("0-Sub", "0-Main", `msg-${i}`);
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

			const receipt = await send("0-Main", "0-Parked", "wake up");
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
					{ to: "0-Sub", sentAt: expect.any(Number), promised: false, ask: "and the second word?" },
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
					{ to: "0-Sub", sentAt: expect.any(Number), promised: false, ask: "which codeword?" },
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
			} = {},
		) {
			let observer: IrcWakeObserver | undefined;
			const listeners: ((event: AgentSessionEvent) => void)[] = [];
			const turns: Promise<void>[] = [];
			const relays: Promise<void>[] = [];
			const wake = (records: AgentMessage[]): void => {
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
				const finishTurn = () => finish?.(opts.turnError);
				turns.push(opts.beforeFinish ? opts.beforeFinish().then(finishTurn) : Promise.resolve(finishTurn()));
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
				getLastAssistantMessage: () => ({
					role: "assistant",
					content: [{ type: "text", text: "Not for me." }],
					stopReason: "stop",
				}),
				deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg),
				asyncJobManager: opts.jobManager,
			} as unknown as AgentSession;
			registry.register({ id, displayName: "task", kind: "sub", status: "idle", session, parentId: opts.parentId });
			attachIrcWakeTurnMonitor(session, { id, agent: wakeAgent, storeMaskCwd: "/tmp" });
			return {
				wake,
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

		it.each([
			{ name: "the explicit reply is delivered", failedTurn: false, failedSend: false },
			{ name: "the wake turn fails", failedTurn: true, failedSend: false },
			{ name: "the explicit reply fails after the turn ends", failedTurn: false, failedSend: true },
		])(
			"handles an explicit queued wake reply while delivery is held when $name",
			async ({ failedTurn, failedSend }) => {
				const sender = registerFake("0-C", "sub", "idle");
				const { jobManager } = parentJobs();
				const held = Promise.withResolvers<void>();
				const entered = Promise.withResolvers<void>();
				const fallbackEntered = Promise.withResolvers<void>();
				const fallbackHeld = Promise.withResolvers<void>();
				const original = sender.session.deliverIrcMessage;
				sender.session.deliverIrcMessage = async message => {
					if (message.body === "explicit reply") {
						entered.resolve();
						await held.promise;
						if (failedSend) throw new Error("explicit hand-off failed");
					}
					return original.call(sender.session, message);
				};
				const peer = registerIdleSubagent("0-A", {
					jobManager,
					turnError: failedTurn ? new Error("wake failed") : undefined,
					beforeFinish: async () => {
						const write = new WriteTool({
							cwd: "/tmp",
							hasUI: false,
							settings: Settings.isolated(),
							taskDepth: 1,
							agentRegistry: registry,
							asyncJobManager: jobManager,
							getAgentId: () => "0-A",
							getSessionFile: () => null,
							getSessionSpawns: () => null,
						});
						await write.execute("wake-reply", { path: "agent://0-C", content: "explicit reply" });
					},
				});
				try {
					if (failedSend) {
						const sendNow = bus.send.bind(bus);
						vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
							if (message.wakeRelay) {
								fallbackEntered.resolve();
								await fallbackHeld.promise;
							}
							return sendNow(message, signal);
						});
						expect((await send("0-C", "0-A", "status?")).outcome).toBe("woken");
					} else {
						peer.wake([incoming("wake-1", "0-C")]);
					}
					await entered.promise;
					const checkpoint = Promise.withResolvers<"blocked">();
					setImmediate(() => checkpoint.resolve("blocked"));
					expect(await Promise.race([peer.turnFinished(), checkpoint.promise])).not.toBe("blocked");
					expect(sender.delivered.map(message => message.body)).toEqual(
						failedTurn ? [expect.stringContaining("wake failed")] : [],
					);
					if (failedSend) {
						held.resolve();
						const next = await Promise.race([
							fallbackEntered.promise.then(() => "fallback"),
							peer.settled().then(() => "settled"),
						]);
						expect(next).toBe("fallback");
						expect(bus.unansweredSends("0-C", 0)).toMatchObject([{ to: "0-A", pendingReply: true }]);
					}
					if (!failedTurn && !failedSend) {
						// The receipt must still record the successful reply if the sender goes away first.
						expect(registry.unregister("0-A")).toBe(true);
					}
				} finally {
					held.resolve();
					fallbackHeld.resolve();
					await peer.settled();
					await jobManager.dispose();
				}
				expect(sender.delivered.map(message => message.body)).toEqual(
					failedSend
						? ["Not for me."]
						: failedTurn
							? [expect.stringContaining("wake failed"), "explicit reply"]
							: ["explicit reply"],
				);
				if (failedSend) expect(bus.unansweredSends("0-C", 0)).toEqual([]);
			},
		);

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
				expect((await send("0-Caller", "0-Answerer", "status?")).outcome).toBe("woken");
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

		it("tells a waiter that a queued send under an unknown name is not its reply, and counts it for the agent it is for", async () => {
			using tmp = TempDir.createSync("@omp-irc-pending-names-");
			const rootFile = tmp.join("root.jsonl");
			const askerFile = tmp.join("root", "Asker.jsonl");
			const linkFile = tmp.join("root", "AskerLink.jsonl");
			await Bun.write(rootFile, sessionJsonl("pending-names-root"));
			await Bun.write(askerFile, sessionJsonl("pending-names-asker"));
			fs.linkSync(askerFile, linkFile);
			const asker = makeFakeSession();
			registry.register({ id: "Asker", displayName: "asker", kind: "sub", session: asker.session, sessionFile: askerFile });
			registerFake("Answerer", "sub", "running");
			expect((await send("Asker", "Answerer", "status?")).outcome).toBe("injected");
			const pendingReply = () => bus.unansweredSends("Asker", 0)[0]?.pendingReply ?? false;
			const track = (target: string, options: Parameters<IrcBusApi["trackQueuedSend"]>[3]) => {
				const settled = Promise.withResolvers<void>();
				bus.trackQueuedSend("Answerer", [target], settled.promise, options);
				return settled.resolve;
			};
			let changes = 0;
			let changed = Promise.withResolvers<void>();
			const stop = bus.onQueuedSendSettled("Asker", () => {
				changes++;
				changed.resolve();
			});
			const nextChange = async (what: string) => {
				await withTimeout(changed.promise, 1_000, `The waiter heard nothing of ${what}`);
				changed = Promise.withResolvers<void>();
			};

			// Another agent's name: it may be the asker's until its journal is compared.
			const settleOther = track("Someone", { sessionFileHint: rootFile });
			expect(pendingReply()).toBe(true);
			const [undecided] = bus.pendingReplyDeliveries("Answerer", "Asker", 0);
			await withTimeout(undecided, 1_000, "The name check did not end the pending delivery");
			await nextChange("the name check");
			expect(pendingReply()).toBe(false);
			expect(bus.pendingReplyDeliveries("Answerer", "Asker", 0)).toEqual([]);
			settleOther();
			await nextChange("the settled send it once asked about");

			// Another name of the asker's own journal: pending until the send settles.
			const settleLink = track("AskerLink", { sessionFileHint: rootFile });
			const [delivery] = bus.pendingReplyDeliveries("Answerer", "Asker", 0);
			expect(await Promise.race([delivery, Bun.sleep(50).then(() => "pending")])).toBe("pending");
			expect(pendingReply()).toBe(true);
			settleLink();
			await nextChange("the settled reply");
			await delivery;
			expect(pendingReply()).toBe(false);

			// A name that delivery resolves without its case, and a wake turn's automatic answer.
			const settleCased = track("asker", { sessionFileHint: rootFile, resolveLocalNames: true });
			expect(pendingReply()).toBe(true);
			expect(bus.pendingReplyDeliveries("Answerer", "Asker", 0)).toHaveLength(1);
			settleCased();
			await nextChange("the settled reply under another case");
			const settleRelay = track("Asker", { wakeRelay: true });
			expect(pendingReply()).toBe(true);
			expect(bus.pendingReplyDeliveries("Answerer", "Asker", 0)).toEqual([]);
			settleRelay();
			await nextChange("the settled automatic answer");
			expect(changes).toBe(5);
			stop();
		});

		it("defers the wake fallback behind a queued miscased reply to a restored caller", async () => {
			using dir = TempDir.createSync("@omp-wake-queued-cased-reply-");
			const rootFile = dir.join("root.jsonl");
			const callerFile = dir.join("root", "0-Caller.jsonl");
			await Bun.write(rootFile, sessionJsonl("wake-case-root"));
			await Bun.write(
				callerFile,
				sessionJsonl("wake-case-caller", [
					{ type: "session_init", id: "init", systemPrompt: ["test"], task: "earlier work", tools: ["read"] },
				]),
			);
			const caller = registerFake("0-Caller", "sub", "idle");
			const lifecycle = AgentLifecycleManager.global();
			lifecycle.setPersistedSubagentReviverFactory(
				async ref =>
					ref.sessionFile === callerFile
						? async () => Object.assign(caller.session, { dispose: async () => {} })
						: undefined,
				() => 0,
			);
			const discoveryReturned = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const discover = persistedAgents.ensurePersistedRoster;
			const scan = vi.spyOn(persistedAgents, "ensurePersistedRoster").mockImplementationOnce(async (...args) => {
				const root = await discover(...args);
				discoveryReturned.resolve();
				await release.promise;
				return root;
			});
			const jobManager = new AsyncJobManager({});
			const peer = registerIdleSubagent("0-Answerer", {
				jobManager,
				beforeFinish: async () => {
					expect(registry.unregister("0-Caller")).toBe(true);
					const write = new WriteTool({
						cwd: dir.path(),
						hasUI: false,
						settings: Settings.isolated(),
						taskDepth: 1,
						agentRegistry: registry,
						asyncJobManager: jobManager,
						getAgentId: () => "0-Answerer",
						getSessionFile: () => rootFile,
						getSessionSpawns: () => null,
					});
					const reply = await write.execute("queued-case-reply", {
						path: "agent://0-caller",
						content: "explicit reply",
					});
					expect(reply.details?.message).toMatchObject({ to: "0-caller", jobId: expect.any(String) });
					await discoveryReturned.promise;
					expect(registry.get("0-Caller")).toMatchObject({ status: "parked", sessionFile: callerFile });
				},
			});
			try {
				expect((await send("0-Caller", "0-Answerer", "status?")).outcome).toBe("woken");
				await withTimeout(peer.turnFinished(), 1_000, "Wake completion waited for the explicit reply");
				const beforeRelease = caller.delivered.map(message => message.body);
				release.resolve();
				await peer.settled();
				expect(caller.delivered.map(message => [message.to, message.body])).toEqual([
					["0-Caller", "explicit reply"],
				]);
				expect(beforeRelease).toEqual([]);
			} finally {
				release.resolve();
				await peer.settled();
				await jobManager.dispose();
				scan.mockRestore();
				await lifecycle.dispose();
			}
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
			// waitForIdle covers both the idle delivery window and the wake's policy preparation.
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
		it("defers an idle wake while a pooled yield contract is installed", async () => {
			const { session, promptSpy } = realSession();
			vi.spyOn(session, "refreshBaseSystemPrompt").mockResolvedValue(undefined);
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
