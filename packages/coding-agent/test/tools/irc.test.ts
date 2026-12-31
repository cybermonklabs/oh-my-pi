import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import {
	type IrcDeliveryReceipt,
	type IrcMessage,
	type IrcSessionDelivery,
} from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { type AgentLifecycleApi, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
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
import { TempDir } from "@oh-my-pi/pi-utils";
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
	setOutcome: (outcome: IrcSessionDelivery) => void;
	/** Cause the next deliverIrcMessage call to throw. */
	setError: (error: Error) => void;
}

function makeFakeSession(): FakeSession {
	let outcome: IrcSessionDelivery = "injected";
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
			// The revive removes `<sessionFile>.tombstone` and reads the transcript's header: both are in a
			// directory of the case's own.
			using tmp = TempDir.createSync("omp-irc-revive-");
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
			// After the park detaches, the revive reads the transcript's header: a directory of the case's own.
			using tmp = TempDir.createSync("omp-irc-park-");
			registry.register({
				id,
				displayName: "task",
				kind: "sub",
				session: live.session,
				sessionFile: tmp.join(`${id}.jsonl`),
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

		/** The stop refusal's words: a broadcast leg whose recipient stopped running after the broadcast chose it. */
		const STOPPED = "stopped running before the broadcast reached it";
		const broadcastLeg = (to: string, body = "everyone: status") =>
			bus.send({ from: "Main", to, body, broadcast: true });

		// A broadcast reaches only the agents running when it is sent and starts none: a leg whose recipient parked
		// or was killed after the roster read is refused, and the lifecycle does not revive the agent. Control: a
		// direct message to the same agent still revives it.
		it.each([
			{ ended: "parked", status: "parked", reason: "parked", broadcast: true },
			{ ended: "parked", status: "parked", reason: "parked", broadcast: false },
			{ ended: "killed", status: "aborted", reason: "stopped", broadcast: true },
			{ ended: "killed", status: "aborted", reason: "stopped", broadcast: false },
		] as const)("a message to a $ended agent revives it only when direct, broadcast: $broadcast", async row => {
			const id = "0-Ended";
			const revived = makeFakeSession();
			revived.setOutcome("woken");
			const revive = vi.fn(async () => revived.session);
			registry.register({
				id,
				displayName: "task",
				kind: "sub",
				session: null,
				sessionFile: `/tmp/${id}.jsonl`,
				status: row.status,
			});
			const lifecycle = AgentLifecycleManager.global();
			if (row.status === "parked") lifecycle.adopt(id, { idleTtlMs: 0, revive });
			else
				lifecycle.setPersistedSubagentReviverFactory(
					async () => revive,
					() => 0,
				);

			const receipt = row.broadcast ? await broadcastLeg(id, "status?") : await send("Main", id, "status?");
			expect({
				receipt,
				revivals: revive.mock.calls.length,
				delivered: revived.delivered.map(message => message.body),
				kept: bus.take(id)?.body,
			}).toEqual(
				row.broadcast
					? {
							receipt: {
								to: id,
								outcome: "failed",
								error: expect.stringContaining(STOPPED),
								stopReason: row.reason,
							},
							revivals: 0,
							delivered: [],
							kept: undefined,
						}
					: { receipt: { to: id, outcome: "revived" }, revivals: 1, delivered: ["status?"], kept: undefined },
			);
			if (row.broadcast) expect(registry.get(id)?.status).toBe(row.status);
		});

		// A park publishes that it began at once and detaches the session only after a yield. A broadcast leg that
		// comes in between waits the park out, and it is refused once the park takes the agent. Control: a direct
		// message in the same window is delivered to the live session, and it cancels the park.
		it.each([true, false])("a message to an agent whose park began, broadcast: %p", async broadcast => {
			const id = "0-Parking";
			const live = makeFakeSession();
			const dispose = Promise.withResolvers<void>();
			const disposeLive = vi.fn(async () => {
				await dispose.promise;
			});
			live.session.dispose = disposeLive;
			const revive = vi.fn(async () => makeFakeSession().session);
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
			expect(lifecycle.isParking(id)).toBe(true);
			const sending = broadcast ? broadcastLeg(id, "news") : send("Main", id, "news");
			dispose.resolve();
			const receipt = await sending;
			await parking;
			expect({
				receipt,
				delivered: live.delivered.map(message => message.body),
				status: registry.get(id)?.status,
				disposed: disposeLive.mock.calls.length,
			}).toEqual(
				broadcast
					? {
							receipt: {
								to: id,
								outcome: "failed",
								error: expect.stringContaining(STOPPED),
								stopReason: "parked",
							},
							delivered: [],
							status: "parked",
							disposed: 1,
						}
					: { receipt: { to: id, outcome: "injected" }, delivered: ["news"], status: "idle", disposed: 0 },
			);
			expect(revive).not.toHaveBeenCalled();
			expect(bus.take(id)).toBeUndefined();
		});

		// A park decides only after a yield whether it takes its agent; for a session homed on another thread, only after
		// that home answers for the session's IRC wakes. It takes an idle agent and keeps one that began a turn meanwhile
		// (AgentLifecycleManager.park). A broadcast leg waits out a park that began before the bus read the recipient,
		// or while the session admitted the leg, and then reads what the park left: a park that takes the agent
		// refuses the leg, also when the session's admission failed, and nothing is kept for it; a park that keeps the
		// agent lets the leg through, and a failed admission keeps the message as it does for any message. A leg the
		// session admitted before such a park took the agent stays with the disposed session.
		it.each([
			{ parkBegins: "before the send", admission: "answers", parkTakes: true },
			{ parkBegins: "before the send", admission: "answers", parkTakes: false },
			{ parkBegins: "during admission", admission: "answers", parkTakes: true },
			{ parkBegins: "during admission", admission: "answers", parkTakes: false },
			{ parkBegins: "during admission", admission: "throws", parkTakes: true },
			{ parkBegins: "during admission", admission: "throws", parkTakes: false },
		] as const)(
			"a broadcast leg and a park that begins $parkBegins, admission $admission, park takes the agent: $parkTakes",
			async row => {
				const id = "0-Spanned";
				const live = makeFakeSession();
				const wakes = Promise.withResolvers<boolean>();
				const handOff = Promise.withResolvers<void>();
				const admit = Promise.withResolvers<void>();
				const deliver = live.session.deliverIrcMessage.bind(live.session);
				Object.assign(live.session, {
					// Homed on another thread: the park asks that home for the session's IRC wakes before it decides.
					instanceKey: `home-thread:${id}`,
					ircWakesPendingNow: () => wakes.promise,
					dispose: vi.fn(async () => {}),
					deliverIrcMessage: async (message: IrcMessage) => {
						handOff.resolve();
						await admit.promise;
						return deliver(message);
					},
				});
				if (row.admission === "throws") live.setError(new Error("the session closed"));
				const revive = vi.fn(async () => makeFakeSession().session);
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
				let parking: Promise<void> | undefined;
				if (row.parkBegins === "before the send") {
					parking = lifecycle.park(id);
					expect(lifecycle.isParking(id)).toBe(true);
				}
				const sending = broadcastLeg(id, "news");
				if (row.parkBegins === "during admission") {
					await handOff.promise;
					parking = lifecycle.park(id);
					expect(lifecycle.isParking(id)).toBe(true);
				}
				admit.resolve();
				// Each step queued so far runs out (no timer); the park still waits for the home's answer.
				await new Promise<void>(resolve => setImmediate(resolve));
				if (!row.parkTakes) registry.setStatus(id, "running");
				wakes.resolve(false);
				const receipt = await sending;
				await parking;
				const refused: IrcDeliveryReceipt = {
					to: id,
					outcome: "failed",
					error: expect.stringContaining(STOPPED) as unknown as string,
					stopReason: "parked",
				};
				const reached = row.admission === "answers" && (row.parkBegins === "during admission" || !row.parkTakes);
				expect({
					receipt,
					delivered: live.delivered.map(message => message.body),
					status: registry.get(id)?.status,
					kept: bus.take(id)?.body,
				}).toEqual({
					receipt: row.parkTakes
						? refused
						: row.admission === "answers"
							? { to: id, outcome: "injected" }
							: { to: id, outcome: "failed", error: "the session closed" },
					delivered: reached ? ["news"] : [],
					status: row.parkTakes ? "parked" : "running",
					kept: row.admission === "throws" && !row.parkTakes ? "news" : undefined,
				});
				expect(revive).not.toHaveBeenCalled();
			},
		);

		// A worker's retirement fences its agent until the worker ends or the retirement's deadline passes; then the
		// worker's exit detaches the session and parks the agent. The lifecycle gate waits behind the fence, then
		// revives the agent, or fails once the deadline passed. A broadcast leg waits the fence out without that gate:
		// once the agent parked, the leg is refused and nothing revives the agent, also when the worker never ends.
		// Control: a direct message waits behind the same fence, and it revives the agent or fails.
		it.each([
			{ worker: "ends", broadcast: true },
			{ worker: "ends", broadcast: false },
			{ worker: "misses its deadline", broadcast: true },
			{ worker: "misses its deadline", broadcast: false },
		] as const)("a message to an agent whose retiring worker $worker, broadcast: $broadcast", async row => {
			const id = "0-Retiring";
			const live = registerFake(id);
			const revived = makeFakeSession();
			revived.setOutcome("woken");
			const revive = vi.fn(async () => revived.session);
			const lifecycle = AgentLifecycleManager.global() as AgentLifecycleManager;
			lifecycle.adopt(id, { idleTtlMs: 0, revive });
			const ref = registry.get(id)!;
			const ended = Promise.withResolvers<void>();
			const deadline = new AbortController();
			lifecycle.parkUntilWorkerEnds(ref, { ended: ended.promise, deadline: deadline.signal });
			expect(lifecycle.isParking(id)).toBe(true);
			const sending = row.broadcast ? broadcastLeg(id, "news") : send("Main", id, "news");
			// Each step queued so far runs out (no timer): the message now waits behind the fence.
			await new Promise<void>(resolve => setImmediate(resolve));
			// The worker's exit, as at its retirement deadline (which comes first) or once it ended.
			if (row.worker === "misses its deadline") deadline.abort();
			registry.detachSession(id, ref);
			registry.setStatus(id, "parked", ref);
			if (row.worker === "ends") ended.resolve();
			const receipt = await sending;
			expect({
				receipt,
				revivals: revive.mock.calls.length,
				delivered: [...live.delivered, ...revived.delivered].map(message => message.body),
				kept: bus.take(id)?.body,
			}).toEqual(
				row.broadcast
					? {
							receipt: {
								to: id,
								outcome: "failed",
								error: expect.stringContaining(STOPPED),
								stopReason: "parked",
							},
							revivals: 0,
							delivered: [],
							kept: undefined,
						}
					: row.worker === "ends"
						? { receipt: { to: id, outcome: "revived" }, revivals: 1, delivered: ["news"], kept: undefined }
						: {
								receipt: {
									to: id,
									outcome: "failed",
									error: `Agent "${id}" is still waiting for its worker to stop.`,
								},
								revivals: 0,
								delivered: [],
								kept: undefined,
							},
			);
			if (row.broadcast) expect(registry.get(id)?.status).toBe("parked");
		});

		// A direct message cancels a park that still waits for its home's answer, and the lifecycle gate waits for that
		// park to return. A worker's retirement can replace the park with a fence meanwhile; the gate follows the fence
		// and revives the agent once the worker ended. A broadcast leg that comes after the cancel waits for the
		// cancelled park and the fence without that gate: once the agent parked, the leg is refused, and it does not
		// join the revive. Control: the direct message revives the agent.
		it("a broadcast leg after a direct message cancelled a park that a retirement fence then replaced", async () => {
			const id = "0-Cancelled";
			const live = makeFakeSession();
			const wakes = Promise.withResolvers<boolean>();
			const asked = Promise.withResolvers<void>();
			Object.assign(live.session, {
				// Homed on another thread: the park asks that home for the session's IRC wakes before it decides.
				instanceKey: `home-thread:${id}`,
				ircWakesPendingNow: () => {
					asked.resolve();
					return wakes.promise;
				},
				dispose: vi.fn(async () => {}),
			});
			const revived = makeFakeSession();
			revived.setOutcome("woken");
			const reviving = Promise.withResolvers<void>();
			const revive = vi.fn(async () => {
				await reviving.promise;
				return revived.session;
			});
			registry.register({
				id,
				displayName: "task",
				kind: "sub",
				session: live.session,
				sessionFile: `/tmp/${id}.jsonl`,
				status: "idle",
			});
			const lifecycle = AgentLifecycleManager.global() as AgentLifecycleManager;
			lifecycle.adopt(id, { idleTtlMs: 0, revive });
			const ref = registry.get(id)!;
			const parking = lifecycle.park(id);
			const drain = () => new Promise<void>(resolve => setImmediate(resolve));
			// The park waits for the home's answer, past the point where a cancel would end it at once.
			await asked.promise;
			// Each step queued so far runs out (no timer) after each send: the park still waits for that answer.
			const direct = send("Main", id, "status?");
			await drain();
			expect(lifecycle.isParking(id)).toBe(false);
			const leg = broadcastLeg(id, "news");
			await drain();
			// The worker retires: a fence replaces the cancelled park. Then the park returns, the worker ends, and its
			// exit parks the agent.
			const ended = Promise.withResolvers<void>();
			lifecycle.parkUntilWorkerEnds(ref, { ended: ended.promise, deadline: new AbortController().signal });
			wakes.resolve(false);
			await parking;
			registry.detachSession(id, ref);
			registry.setStatus(id, "parked", ref);
			ended.resolve();
			const legReceipt = await leg;
			reviving.resolve();
			expect({
				leg: legReceipt,
				direct: await direct,
				revivals: revive.mock.calls.length,
				live: live.delivered.map(message => message.body),
				revived: revived.delivered.map(message => message.body),
			}).toEqual({
				leg: { to: id, outcome: "failed", error: expect.stringContaining(STOPPED), stopReason: "parked" },
				direct: { to: id, outcome: "revived" },
				revivals: 1,
				live: [],
				revived: ["status?"],
			});
		});

		// A recipient whose record is gone after the roster read gets the stop refusal, not the unknown-agent answer:
		// the broadcast names it as removed. Control: a direct message to an unknown name still gets that answer.
		it.each([true, false])("a message to a removed recipient, broadcast: %p", async broadcast => {
			expect(broadcast ? await broadcastLeg("0-Gone") : await send("Main", "0-Gone", "hello?")).toEqual(
				broadcast
					? {
							to: "0-Gone",
							outcome: "failed",
							error: expect.stringContaining(`${STOPPED} (its record was removed)`),
							stopReason: "removed",
						}
					: { to: "0-Gone", outcome: "failed", error: expect.stringContaining('Unknown agent "0-Gone"') },
			);
		});

		// The lifecycle gate awaits the live handle of an adopted recipient. An Agent Hub kill that lands during that
		// await (it marks the row aborted and detaches the session) stops the broadcast leg. Control: with no kill the
		// same delivery reaches the session.
		it.each([false, true])(
			"a broadcast leg across an Agent Hub kill during the lifecycle gate, kill: %p",
			async kill => {
				const id = "0-Adopted";
				const live = makeFakeSession();
				registry.register({ id, displayName: "task", kind: "sub", session: live.session, status: "running" });
				const entered = Promise.withResolvers<void>();
				const proceed = Promise.withResolvers<void>();
				const lifecycle = {
					manages: () => true,
					isParking: () => false,
					has: (agent: string) => agent === id,
					ensureLive: async () => {
						entered.resolve();
						await proceed.promise;
						return live.session;
					},
				} as unknown as AgentLifecycleApi;
				const gated = new IrcBus(registry, lifecycle);
				const sending = gated.send({ from: "Main", to: id, body: "news", broadcast: true });
				await entered.promise;
				if (kill) {
					registry.setStatus(id, "aborted");
					registry.detachSession(id);
				}
				proceed.resolve();
				expect(await sending).toEqual(
					kill
						? { to: id, outcome: "failed", error: expect.stringContaining(STOPPED), stopReason: "stopped" }
						: { to: id, outcome: "injected" },
				);
				expect(live.delivered.map(message => message.body)).toEqual(kill ? [] : ["news"]);
				expect(gated.take(id)).toBeUndefined();
			},
		);

		// A hand-off the session rejects once an Agent Hub kill stopped the recipient (the worker's link closed) is
		// that stop: the leg is refused, and nothing is kept for it. Control: the same rejection while the recipient
		// still runs is a failed leg, kept for a later `wait` of the recipient.
		it.each([false, true])("a broadcast leg the session rejects, Agent Hub kill during admission: %p", async kill => {
			const id = "0-Rejecting";
			const handOff = Promise.withResolvers<void>();
			const closeLink = Promise.withResolvers<void>();
			const session = {
				isStreaming: true,
				deliverIrcMessage: async () => {
					handOff.resolve();
					await closeLink.promise;
					throw new Error("recipient worker link closed before admission");
				},
			} as unknown as AgentSession;
			registry.register({ id, displayName: "task", kind: "sub", session, status: "running" });
			const sending = broadcastLeg(id, "news");
			await handOff.promise;
			if (kill) {
				registry.setStatus(id, "aborted");
				registry.detachSession(id);
			}
			closeLink.resolve();
			expect(await sending).toEqual(
				kill
					? { to: id, outcome: "failed", error: expect.stringContaining(STOPPED), stopReason: "stopped" }
					: { to: id, outcome: "failed", error: "recipient worker link closed before admission" },
			);
			expect(bus.take(id)?.body).toBe(kill ? undefined : "news");
		});

		// A broadcast leg goes to the registration the roster read chose. Another agent registered under the same id
		// while the bus awaits the lifecycle gate is not that recipient: the leg is refused as removed, the newcomer
		// gets nothing, and the report names the peer as removed. Control: with no replacement the chosen agent gets it.
		it.each([false, true])(
			"a broadcast leg whose recipient another agent replaced during the lifecycle gate, replaced: %p",
			async replaced => {
				const id = "0-Chosen";
				registerFake("Main", "main");
				const chosen = makeFakeSession();
				Object.assign(chosen.session, { runStartedAt: Date.now() });
				registry.register({ id, displayName: "task", kind: "sub", session: chosen.session, status: "running" });
				const entered = Promise.withResolvers<void>();
				const proceed = Promise.withResolvers<void>();
				const lifecycle = {
					manages: () => true,
					isParking: () => false,
					has: (agent: string) => agent === id,
					ensureLive: async () => {
						entered.resolve();
						await proceed.promise;
						return registry.get(id)?.session;
					},
				} as unknown as AgentLifecycleApi;
				IrcBus.installGlobal(new IrcBus(registry, lifecycle));
				const sending = executeSend({ registry, senderId: "Main" }, { to: "all", message: "news" });
				await entered.promise;
				const replacement = makeFakeSession();
				if (replaced) {
					registry.unregister(id);
					registry.register({
						id,
						displayName: "task",
						kind: "sub",
						session: replacement.session,
						status: "idle",
					});
				}
				proceed.resolve();
				const result = await sending;
				expect({
					receipts: result.details?.receipts,
					named: result.content.some(
						part => part.type === "text" && part.text.includes("Not sent to 1 removed peer(s)"),
					),
					chosen: chosen.delivered.map(message => message.body),
					replacement: replacement.delivered.map(message => message.body),
				}).toEqual({
					receipts: [
						replaced
							? { to: id, outcome: "failed", error: expect.stringContaining(STOPPED), stopReason: "removed" }
							: { to: id, outcome: "injected" },
					],
					named: replaced,
					chosen: replaced ? [] : ["news"],
					replacement: [],
				});
			},
		);

		// The session can admit a broadcast leg after its own check while an Agent Hub kill lands (a worker's session
		// answers over RPC). The bus checks the recipient again when the answer comes back: the killed agent does not
		// run with the leg, and the leg is reported as not sent. Control: with no kill the leg is injected.
		it.each([false, true])(
			"a broadcast leg whose agent was killed as its session admitted it, kill: %p",
			async kill => {
				const id = "0-Admitting";
				const live = makeFakeSession();
				const deliver = live.session.deliverIrcMessage.bind(live.session);
				live.session.deliverIrcMessage = async (message: IrcMessage) => {
					const outcome = await deliver(message);
					if (kill) {
						registry.setStatus(id, "aborted");
						registry.detachSession(id);
					}
					return outcome;
				};
				registry.register({ id, displayName: "task", kind: "sub", session: live.session, status: "running" });
				expect(await broadcastLeg(id, "news")).toEqual(
					kill
						? { to: id, outcome: "failed", error: expect.stringContaining(STOPPED), stopReason: "stopped" }
						: { to: id, outcome: "injected" },
				);
			},
		);

		// A session that refuses a broadcast leg (`"stopped"`) knows its agent stopped even when this bus's registry
		// does not show it yet: the leg is reported as not sent, never as a delivery. Control: a direct message the same
		// session takes is injected.
		it.each([true, false])("a message the session answers as stopped, broadcast: %p", async broadcast => {
			const id = "0-Refusing";
			const live = makeFakeSession();
			live.setOutcome(broadcast ? "stopped" : "injected");
			registry.register({ id, displayName: "task", kind: "sub", session: live.session, status: "running" });
			expect(broadcast ? await broadcastLeg(id, "news") : await send("Main", id, "news")).toEqual(
				broadcast
					? { to: id, outcome: "failed", error: expect.stringContaining(STOPPED), stopReason: "stopped" }
					: { to: id, outcome: "injected" },
			);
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
			opts: { parentId?: string; yields?: boolean; jobManager?: AsyncJobManager } = {},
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
				turns.push(Promise.resolve(finish?.()));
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
			attachIrcWakeTurnMonitor(session, { id, agent: wakeAgent });
			return {
				wake,
				/** How many turns a wake started. */
				turns: () => turns.length,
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

		it("wakes no idle child for a main-agent broadcast and names each as skipped", async () => {
			const main = registerFake("Main", "main", "idle");
			const { jobManager, delivered } = parentJobs();
			try {
				const a = registerIdleSubagent("0-A", { parentId: "Main", jobManager });
				const b = registerIdleSubagent("0-B", { parentId: "Main", jobManager });
				const result = await executeSend(
					{ registry, senderId: "Main" },
					{ to: "all", message: "everyone: status" },
				);
				expect(result.isError).toBe(false);
				expect(result.details?.receipts).toEqual([]);
				expect(result.content[0]).toMatchObject({
					text: "No running peers to broadcast to.\nNot sent to 2 idle peer(s), because a broadcast starts no agent: 0-A, 0-B. To resume one, message it directly.",
				});
				await a.settled();
				await b.settled();
				expect([a.turns(), b.turns()]).toEqual([0, 0]);
				expect(main.delivered).toEqual([]);
				expect(delivered).toEqual([]);
			} finally {
				await jobManager.dispose();
			}
		});

		// Control for the row above: the parent's direct message still wakes the idle child, and the woken turn's
		// output reaches the parent.
		it("still wakes an idle child for its parent's direct message", async () => {
			registerFake("Main", "main", "idle");
			const { jobManager, delivered } = parentJobs();
			try {
				const a = registerIdleSubagent("0-A", { parentId: "Main", jobManager });
				const result = await executeSend({ registry, senderId: "Main" }, { to: "0-A", message: "status?" });
				expect(result.details?.receipts).toEqual([{ to: "0-A", outcome: "woken" }]);
				await a.settled();
				expect(a.turns()).toBe(1);
				expect(delivered).toEqual([expect.stringContaining("Not for me.")]);
			} finally {
				await jobManager.dispose();
			}
		});

		it("still delivers a child's own yield from a turn a broadcast leg rode in to its parent, and no reply", async () => {
			const main = registerFake("Main", "main", "idle");
			const { jobManager, delivered } = parentJobs();
			try {
				const child = registerIdleSubagent("0-A", { parentId: "Main", yields: true, jobManager });
				// A broadcast leg queued while the child ran can be among the records of a later turn.
				child.wake([incoming("b-1", "Main", { broadcast: true })]);
				await child.settled();
				expect(main.delivered).toEqual([]);
				expect(delivered).toEqual([expect.stringContaining("Not for me.")]);
			} finally {
				await jobManager.dispose();
			}
		});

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
		// A broadcast starts no agent: a leg that reaches a session whose run ended after the send goes into its
		// conversation without a turn. Control: a direct message to an idle session still wakes it.
		it.each([true, false])("a message that reaches an idle session, broadcast: %p", async broadcast => {
			const { session, promptSpy } = realSession();
			const message = inbound("m-1", "everyone: status", broadcast ? { broadcast: true } : {});
			expect(await session.deliverIrcMessage(message)).toBe(broadcast ? "injected" : "woken");
			if (broadcast) {
				await session.waitForIdle();
				expect(session.ircWakesPending).toBe(false);
				expect(promptSpy).not.toHaveBeenCalled();
				const kept = session.agent.state.messages.filter(
					record => record.role === "custom" && record.customType === "irc:incoming",
				);
				expect(kept).toMatchObject([{ details: { id: "m-1", from: "0-Peer", broadcast: true } }]);
				return;
			}
			await until(() => promptSpy.mock.calls.length > 0, "the direct message's wake turn to start");
			expect(promptSpy).toHaveBeenCalledTimes(1);
			expect(promptSpy.mock.calls[0]![0]).toMatchObject([{ customType: "irc:incoming", details: { id: "m-1" } }]);
		});

		// The bus checks a broadcast leg's recipient before it calls the session, but that call can wait for the
		// session's admission (a worker's RPC) while an Agent Hub kill or a park stops the agent. The session checks its
		// agent again in the step that would queue the leg. A park still in flight is no stop there: it may keep the
		// agent, and the bus waits it out after the hand-off. A direct message is still taken; with no change the leg is.
		it.each(["none", "aborted", "parked", "unregistered", "parking"] as const)(
			"admits a broadcast leg only while its agent runs, agent change: %s",
			async change => {
				const id = "0-Me";
				const session = new AgentSession({
					agent: new Agent({ initialState: { systemPrompt: ["system prompt"], messages: [], tools: [] } }),
					sessionManager: SessionManager.inMemory("/tmp"),
					settings: Settings.isolated({ "compaction.enabled": false }),
					modelRegistry: {} as never,
					agentId: id,
					agentRegistry: registry,
				});
				sessions.push(session);
				Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
				registry.register({ id, displayName: "task", kind: "sub", session, status: "idle" });
				const lifecycle = AgentLifecycleManager.global();
				lifecycle.adopt(id, { idleTtlMs: 0 });
				const disposing = Promise.withResolvers<void>();
				vi.spyOn(session, "dispose").mockImplementation(() => disposing.promise);
				let parking: Promise<void> | undefined;
				if (change === "aborted" || change === "parked") registry.setStatus(id, change);
				if (change === "unregistered") registry.unregister(id);
				if (change === "parking") {
					parking = lifecycle.park(id);
					expect(lifecycle.isParking(id)).toBe(true);
				}
				try {
					const leg = session.deliverIrcMessage(inbound("b-1", "everyone: status", { broadcast: true }));
					const direct = session.deliverIrcMessage(inbound("d-1", "status?"));
					expect(await leg).toBe(change === "none" || change === "parking" ? "injected" : "stopped");
					expect(await direct).toBe("injected");
					expect(session.hasQueuedIrcFrom("0-Peer")).toBe(true);
				} finally {
					disposing.resolve();
					await parking;
				}
			},
		);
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
