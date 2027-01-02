import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import {
	type AgentLifecycleApi,
	AgentLifecycleManager,
	type PersistedSubagentReviverFactory,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
	type RegisterInput,
} from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import {
	emptyMirrorState,
	RemoteAgentSession,
	SessionHostClient,
} from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { SessionHostProtocol } from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { errorText, logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

interface SessionStub {
	session: AgentSession;
	disposeCalls: () => number;
}

/** Minimal session: the lifecycle manager only ever calls dispose() on it. */
function makeSessionStub(dispose?: () => Promise<void>): SessionStub {
	let calls = 0;
	const stub = {
		dispose: async () => {
			calls++;
			await dispose?.();
		},
	};
	return { session: stub as unknown as AgentSession, disposeCalls: () => calls };
}

/** A session whose dispose signals `disposing` and then holds until `finish` resolves. */
function gatedSessionStub() {
	const disposing = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const stub = makeSessionStub(() => {
		disposing.resolve();
		return finish.promise;
	});
	return { ...stub, disposing, finish };
}

/**
 * A session stub whose IRC wake state and turn state the test sets. `state.mirrored` is what
 * {@link AgentSession.ircWakesPending} reads on this thread, `state.home` what the session's home thread answers now
 * ({@link AgentSession.ircWakesPendingNow}), `state.turn` what {@link AgentSession.turnInFlight} reads (counted in
 * `state.turnReads`); `homedOn` other than `main` makes it the handle of a session homed on another thread.
 */
function wakeStateStub(homedOn = "main") {
	const stub = makeSessionStub();
	const listeners = new Set<() => void>();
	const state = { mirrored: false, home: false, asked: 0, turn: false, turnReads: 0 };
	Object.defineProperties(stub.session, {
		instanceKey: { value: `${homedOn}:1` },
		ircWakesPending: { get: () => state.mirrored },
		turnInFlight: {
			get: () => {
				state.turnReads++;
				return state.turn;
			},
		},
	});
	Object.assign(stub.session, {
		ircWakesPendingNow: async () => {
			state.asked++;
			return state.home;
		},
		subscribeWakeState: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	});
	const notify = () => {
		for (const listener of [...listeners]) listener();
	};
	/** Changes the wake state at home and on this thread at once, and tells the observers, as the session does. */
	const set = (pending: boolean) => {
		state.mirrored = pending;
		state.home = pending;
		notify();
	};
	/** Starts or ends a turn in flight with no status change (a prompt's setup), and tells the observers. */
	const setTurn = (inFlight: boolean) => {
		state.turn = inFlight;
		notify();
	};
	return { ...stub, state, set, setTurn };
}

/**
 * A real handle of a session homed on worker `w1`, over a fake link to it. The home answers `ircWakesPendingNow` with
 * `answer`, a prompt with `turn`, and a method in `handlers` with what its handler returns; `calls` lists the methods
 * called on it. `handle` is the handle itself, for patches the home publishes. `jobs` is main's job manager, which
 * holds the session's jobs.
 */
function workerHomedSession(key: string, jobs?: AsyncJobManager) {
	const answer = Promise.withResolvers<boolean>();
	const turn = Promise.withResolvers<boolean>();
	const calls: string[] = [];
	const handlers: Record<string, () => unknown> = {};
	const host: RemoteObject<SessionHostProtocol> = {
		id: 1,
		call: (async (method: string) => {
			calls.push(method);
			const handler = handlers[method];
			if (handler) return handler();
			if (method === "ircWakesPendingNow") return answer.promise;
			if (method === "prompt") return turn.promise;
			if (method === "dispose") return undefined;
			throw new Error(`unexpected remote call ${method}`);
		}) as RemoteObject<SessionHostProtocol>["call"],
		callSync: () => {
			throw new Error("unexpected sync call");
		},
		notify: () => {},
	};
	const { sessionStats, effectiveExtensionRoots, hasPendingWake, ...state } = emptyMirrorState();
	const handle = new RemoteAgentSession({
		key: `w1:${key}`,
		home: "w1",
		agentId: key,
		asyncJobManager: jobs,
		host: new SessionHostClient(host),
		state: {
			...state,
			ownSessionStats: sessionStats,
			extensionRoots: effectiveExtensionRoots,
			pendingWake: hasPendingWake,
		},
		messages: [],
	});
	return { session: handle as unknown as AgentSession, handle, answer, turn, calls, handlers };
}

/**
 * A live session of agent `id` whose jobs the real job manager `jobs` holds, as a session's are: `delivered` lists the
 * job results it received, its wake-state observers hear each job and each delivery settle and each change of its
 * child agents, and its dispose ends its jobs and its deliveries.
 */
function workingSessionStub(id: string, jobs: AsyncJobManager, registry: AgentRegistryApi) {
	const delivered: string[] = [];
	const stopDeliveries = jobs.registerDeliverySink(id, (_jobId, text) => {
		delivered.push(text);
	});
	const stub = makeSessionStub(async () => {
		stopDeliveries();
		jobs.closeOwnerJobs(id, "interactive");
	});
	Object.assign(stub.session, {
		asyncJobManager: jobs,
		subscribeWakeState: (listener: () => void) => {
			const stops = [
				jobs.onJobSettled(listener),
				jobs.onDeliverySettled(listener),
				registry.onChange(event => {
					if (event.ref.parentId === id) listener();
				}),
			];
			return () => {
				for (const stop of stops) stop();
			};
		},
	});
	return { ...stub, delivered };
}

/** Settle a chain of awaits across the fake link (call → host client → handle → park). */
async function settleLink(): Promise<void> {
	for (let i = 0; i < 40; i++) await Promise.resolve();
}

/** Settle the async park chain (timer callback → park() → dispose → setStatus). */
async function flushAsync(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Lets park() pass its cancel window and detach. */
async function passCancelWindow(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

const TTL = 20;

describe("AgentLifecycleManager", () => {
	let registry: AgentRegistryApi;
	let lifecycle: AgentLifecycleApi;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registry = AgentRegistry.global();
		lifecycle = AgentLifecycleManager.global();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** Registers a subagent; defaults to a parked, session-less ref with a `/tmp` transcript. */
	function sub(id: string, fields: Partial<RegisterInput> = {}): AgentRef {
		return registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: `/tmp/${id}.jsonl`,
			status: "parked",
			...fields,
		});
	}

	function registerIdleSub(id: string, session: AgentSession | null, sessionFile: string | null = `/tmp/${id}.jsonl`) {
		return sub(id, { session, sessionFile, status: "idle" });
	}

	const coldFactory = (factory: PersistedSubagentReviverFactory, ttl = 0) =>
		lifecycle.setPersistedSubagentReviverFactory(factory, () => ttl);
	const tombstoneExists = (sessionFile: string) => Bun.file(`${sessionFile}.tombstone`).exists();

	/** A thrown value `String()` cannot convert: a catch that formats it with `String()` throws again. */
	function unprintable(): unknown {
		return Object.create(null);
	}

	/** The `error` of each log under `message`, in order. */
	function loggedErrors(log: { mock: { calls: unknown[][] } }, message: string): unknown[] {
		return log.mock.calls
			.filter(([logged]) => logged === message)
			.map(([, context]) => (context as { error?: unknown } | undefined)?.error);
	}

	it.each([{ fault: "session dispose" }, { fault: "release hook" }])(
		"a release whose $fault rejects with an unprintable value still runs the hook and removes the agent",
		async ({ fault }) => {
			const warn = vi.spyOn(logger, "warn");
			const id = "Unprintable-Release-Sub";
			const stub = makeSessionStub(async () => {
				if (fault === "session dispose") throw unprintable();
			});
			const releaseResource = vi.fn(async () => {
				if (fault === "release hook") throw unprintable();
			});
			const ref = registerIdleSub(id, stub.session);
			lifecycle.adopt(id, { idleTtlMs: 0, onRelease: releaseResource }, ref);

			const released = await lifecycle.release(id).catch((error: unknown) => `rejected: ${errorText(error)}`);

			expect({
				released,
				disposes: stub.disposeCalls(),
				hooks: releaseResource.mock.calls.length,
				entry: registry.get(id),
				disposeFailures: loggedErrors(warn, "AgentLifecycleManager.release: session dispose failed"),
				hookFailures: loggedErrors(warn, "AgentLifecycleManager.release: owned resource cleanup failed"),
			}).toEqual({
				released: true,
				disposes: 1,
				hooks: 1,
				entry: undefined,
				disposeFailures: fault === "session dispose" ? ["[unprintable thrown value]"] : [],
				hookFailures: fault === "release hook" ? ["[unprintable thrown value]"] : [],
			});
		},
	);

	it("a teardown whose agent release rejects with an unprintable value still ends", async () => {
		const warn = vi.spyOn(logger, "warn");
		registerIdleSub("Unprintable-Teardown-Sub", makeSessionStub().session);
		lifecycle.adopt("Unprintable-Teardown-Sub", { idleTtlMs: 0 });
		vi.spyOn(lifecycle, "release").mockImplementation(async () => {
			throw unprintable();
		});

		const disposed = await lifecycle.dispose(Date.now() + 60_000).then(
			() => "resolved",
			(error: unknown) => `rejected: ${errorText(error)}`,
		);

		expect({ disposed, failures: loggedErrors(warn, "Agent cleanup exceeded its deadline") }).toEqual({
			disposed: "resolved",
			failures: ["[unprintable thrown value]"],
		});
	});

	it("reclaimDeadCorpse keeps a ref whose persisted reviver probe throws an unprintable value", async () => {
		const warn = vi.spyOn(logger, "warn");
		const corpse = sub("Unprintable-Probe-Sub");
		coldFactory(async () => {
			throw unprintable();
		});

		const reclaimed = await lifecycle
			.reclaimDeadCorpse("Unprintable-Probe-Sub", corpse)
			.catch((error: unknown) => `rejected: ${errorText(error)}`);

		expect({
			reclaimed,
			kept: registry.get("Unprintable-Probe-Sub") === corpse,
			failures: loggedErrors(warn, "AgentLifecycleManager.reclaimDeadCorpse: persisted reviver probe failed"),
		}).toEqual({ reclaimed: false, kept: true, failures: ["[unprintable thrown value]"] });
	});

	const PARK_FAULT_LOGS = {
		"session dispose": "AgentLifecycleManager.park: session dispose failed",
		"cost snapshot": "AgentLifecycleManager.park: cost snapshot failed",
		"home's wake answer": "AgentLifecycleManager.park: the session's home did not answer for its IRC wakes",
	} as const;

	it.each<{ fault: keyof typeof PARK_FAULT_LOGS }>([
		{ fault: "session dispose" },
		{ fault: "cost snapshot" },
		{ fault: "home's wake answer" },
	])("a park whose $fault throws an unprintable value still parks the agent", async ({ fault }) => {
		const warn = vi.spyOn(logger, "warn");
		const debug = vi.spyOn(logger, "debug");
		const id = "Unprintable-Park-Sub";
		let stub: SessionStub;
		if (fault === "home's wake answer") {
			// A session homed on another thread, whose home's answer is asked before anything is detached.
			stub = wakeStateStub("worker-1");
			Object.assign(stub.session, {
				ircWakesPendingNow: async () => {
					throw unprintable();
				},
			});
		} else {
			stub = makeSessionStub(async () => {
				if (fault === "session dispose") throw unprintable();
			});
		}
		registerIdleSub(id, stub.session);
		lifecycle.adopt(id, { idleTtlMs: 0 });
		if (fault === "cost snapshot") {
			// Set after the registration, which reads the session's manager for its transcript.
			Object.assign(stub.session, {
				sessionManager: {
					getUsageStatistics: () => {
						throw unprintable();
					},
				},
			});
		}

		const parked = await lifecycle.park(id).then(
			() => "resolved",
			(error: unknown) => `rejected: ${errorText(error)}`,
		);

		expect({
			parked,
			entry: { status: registry.get(id)?.status, session: registry.get(id)?.session },
			disposes: stub.disposeCalls(),
			failures: loggedErrors(fault === "cost snapshot" ? debug : warn, PARK_FAULT_LOGS[fault]),
		}).toEqual({
			parked: "resolved",
			entry: { status: "parked", session: null },
			disposes: 1,
			failures: ["[unprintable thrown value]"],
		});
	});

	it("reopens a stored killed agent whose kill marker check throws an unprintable value", async () => {
		const warn = vi.spyOn(logger, "warn");
		using tempDir = TempDir.createSync("omp-lifecycle-marker-unprintable-");
		const client = new SQL("sqlite::memory:");
		try {
			const storage = await SqlSessionStorage.create({ client });
			const root = path.join(tempDir.path(), "main.jsonl");
			const workerId = "Unprintable-Marker-Sub";
			const workerFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
			const timestamp = "2026-08-13T17:14:48.000Z";
			for (const [file, id] of [
				[root, "main"],
				[workerFile, workerId],
			]) {
				const lines = [
					{ type: "session", version: 3, id, timestamp, cwd: "/tmp" },
					{ type: "session_init", id: "si", parentId: null, timestamp, systemPrompt: "s", task: "t", tools: [] },
				];
				await storage.writeText(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
			}
			await Bun.write(`${workerFile}.tombstone`, "");
			await registerPersistedSubagents(registry, root, { storage });
			const exists = storage.exists.bind(storage);
			vi.spyOn(storage, "exists").mockImplementation(async file => {
				// The reopen's check for the kill marker in the store fails.
				if (file.endsWith(".tombstone")) throw unprintable();
				return exists(file);
			});
			const revived = makeSessionStub();
			coldFactory(async () => async () => revived.session);

			const live = await lifecycle.ensureLive(workerId).catch((error: unknown) => `rejected: ${errorText(error)}`);

			expect({
				revived: live === revived.session,
				failures: loggedErrors(warn, "AgentLifecycleManager: failed to remove kill tombstone of reopened agent"),
			}).toEqual({ revived: true, failures: ["[unprintable thrown value]"] });
		} finally {
			await client.end();
		}
	});

	it("a queued revive waits for a retirement fence that replaces its park", async () => {
		using dir = TempDir.createSync("omp-lifecycle-retirement-replaces-park-");
		const stub = gatedSessionStub();
		const id = "retiring-child";
		const ref = registerIdleSub(id, stub.session, dir.join("child.jsonl"));
		const warm = async () => {
			throw new Error("the retired worker's warm reviver was used");
		};
		lifecycle.adopt(id, { idleTtlMs: 0, revive: warm });
		const manager = lifecycle as AgentLifecycleManager;
		const ended = Promise.withResolvers<void>();
		const retirement = new AbortController();
		let workerEnded = false;
		const factoryCalls: boolean[] = [];
		const revivedSession = makeSessionStub().session;
		coldFactory(async () => {
			factoryCalls.push(workerEnded);
			return async () => revivedSession;
		});
		const ordinaryPark = lifecycle.park(id);
		await stub.disposing.promise;
		// This revive starts waiting on the ordinary park before retirement replaces it.
		const queued = lifecycle.ensureLive(id).catch((error: unknown) => error);
		try {
			expect(manager.forgetReviver(id, warm, { ended: ended.promise, deadline: retirement.signal })).toBe(true);
			stub.finish.resolve();
			await ordinaryPark;
			await Bun.sleep(0);
			expect(factoryCalls).toEqual([]);
			workerEnded = true;
			ended.resolve();
			expect(await queued).toBe(revivedSession);
			expect(factoryCalls).toEqual([true]);
			expect(registry.get(id)).toBe(ref);
		} finally {
			workerEnded = true;
			ended.resolve();
			await queued;
		}
	});

	it("registerIfAvailable never replaces a collision and reuses only the exact expected ref", () => {
		const parked = registerIdleSub("generation-Sub", null);
		registry.setStatus("generation-Sub", "parked", parked);
		const next: RegisterInput = {
			id: "generation-Sub",
			displayName: "replacement",
			kind: "sub",
			session: null,
			status: "running",
		};

		expect(registry.registerIfAvailable(next, null)).toBeUndefined();
		expect(registry.registerIfAvailable(next, parked)).toBe(parked);
		expect(registry.get("generation-Sub")).toBe(parked);

		registry.setStatus("generation-Sub", "aborted", parked);
		expect(registry.registerIfAvailable(next, parked)).toBeUndefined();
		expect(registry.attachSession("generation-Sub", makeSessionStub().session, undefined, parked)).toBe(false);
		expect(registry.setStatus("generation-Sub", "idle", parked)).toBe(false);
		expect(registry.get("generation-Sub")).toMatchObject({ status: "aborted", session: null });

		registry.unregister("generation-Sub", parked);
		expect(registry.registerIfAvailable(next, parked)).toBeUndefined();
		expect(registry.get("generation-Sub")).toBeUndefined();
	});

	it("global() rebinds to the current registry after a lone AgentRegistry reset so release still emits aborted (#11432)", async () => {
		const staleManager = lifecycle;
		AgentRegistry.resetGlobalForTests();
		const rebound = AgentLifecycleManager.global();
		expect(rebound).not.toBe(staleManager);

		const current = AgentRegistry.global();
		const ref = current.register({
			id: "Remote-Killed-Sub",
			displayName: "remote kill",
			kind: "sub",
			session: makeSessionStub().session,
			sessionFile: null,
			status: "running",
		});
		const killed = Promise.withResolvers<void>();
		const unsubscribe = current.onChange(event => {
			if (event.ref === ref && event.type === "status_changed" && event.ref.status === "aborted") killed.resolve();
		});
		try {
			await rebound.release("Remote-Killed-Sub", ref, { tombstone: true });
			await killed.promise;
			expect(current.get("Remote-Killed-Sub")).toMatchObject({ status: "aborted", session: null });
		} finally {
			unsubscribe();
		}
	});

	it("parks an idle adopted agent after its TTL; running disarms the timer and idle re-arms it", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("2-Sub", stub.session);
		lifecycle.adopt("2-Sub", { idleTtlMs: TTL });
		registry.setStatus("2-Sub", "running");

		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(registry.get("2-Sub")).toMatchObject({ status: "running", session: stub.session });
		expect(stub.disposeCalls()).toBe(0);

		registry.setStatus("2-Sub", "idle");
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		// Session disposed; ref and sessionFile retained.
		expect(registry.get("2-Sub")).toMatchObject({ status: "parked", session: null, sessionFile: "/tmp/2-Sub.jsonl" });
		expect(stub.disposeCalls()).toBe(1);
		expect(lifecycle.has("2-Sub")).toBe(true);
	});

	it("never parks Main or an agent adopted with idleTtlMs <= 0", async () => {
		vi.useFakeTimers();
		const main = makeSessionStub();
		const untimed = makeSessionStub();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: main.session,
			status: "idle",
		});
		registerIdleSub("8-Sub", untimed.session);
		lifecycle.adopt(MAIN_AGENT_ID, { idleTtlMs: TTL });
		lifecycle.adopt("8-Sub", { idleTtlMs: 0 });

		expect(lifecycle.has(MAIN_AGENT_ID)).toBe(false);
		expect(lifecycle.has("8-Sub")).toBe(true);
		vi.advanceTimersByTime(60_000);
		await flushAsync();
		expect(registry.get(MAIN_AGENT_ID)).toMatchObject({ status: "idle", session: main.session });
		expect(registry.get("8-Sub")).toMatchObject({ status: "idle", session: untimed.session });
		expect(main.disposeCalls() + untimed.disposeCalls()).toBe(0);
	});

	describe("idle-agent cap", () => {
		/** Registers an idle sub with a live stub session and adopts it under `maxIdleAgents`. */
		function adoptIdle(id: string, maxIdleAgents: number, session = makeSessionStub().session) {
			registerIdleSub(id, session);
			lifecycle.adopt(id, { idleTtlMs: 0, maxIdleAgents, revive: async () => makeSessionStub().session });
			return session;
		}
		const isLive = (id: string) => registry.get(id)?.status === "idle" && registry.get(id)?.session != null;

		it("parks the longest-idle agents beyond the cap and keeps them revivable", async () => {
			adoptIdle("Cap-A", 2);
			adoptIdle("Cap-B", 2);
			adoptIdle("Cap-C", 2);
			await flushAsync();
			expect(registry.get("Cap-A")).toMatchObject({ status: "parked", session: null });
			expect(["Cap-B", "Cap-C"].every(isLive)).toBe(true);

			// B finishes another turn, so C is now the longest idle.
			registry.setStatus("Cap-B", "running");
			registry.setStatus("Cap-B", "idle");
			adoptIdle("Cap-D", 2);
			await flushAsync();
			expect(registry.get("Cap-C")?.status).toBe("parked");
			expect(["Cap-B", "Cap-D"].every(isLive)).toBe(true);

			// Reviving A makes it the newest idle agent; B is parked in its place.
			await lifecycle.ensureLive("Cap-A");
			await flushAsync();
			expect(registry.get("Cap-B")?.status).toBe("parked");
			expect(["Cap-A", "Cap-D"].every(isLive)).toBe(true);
		});

		it("neither counts nor parks running agents or sessions owing IRC turns", async () => {
			const busy = adoptIdle("Cap-Busy", 1);
			registry.setStatus("Cap-Busy", "running");
			adoptIdle("Cap-Old", 1);
			const owed = wakeStateStub();
			owed.set(true);
			adoptIdle("Cap-Owed", 1, owed.session);
			await flushAsync();
			expect(registry.get("Cap-Busy")).toMatchObject({ status: "running", session: busy });
			expect(["Cap-Old", "Cap-Owed"].every(isLive)).toBe(true);

			registry.setStatus("Cap-Busy", "idle");
			await flushAsync();
			expect(registry.get("Cap-Old")?.status).toBe("parked");
			expect(["Cap-Busy", "Cap-Owed"].every(isLive)).toBe(true);
		});

		it("parks the extra idle agent once an owed IRC wake ends without a turn", async () => {
			adoptIdle("Wake-Old", 1);
			const owed = wakeStateStub();
			owed.set(true);
			adoptIdle("Wake-Owed", 1, owed.session);
			await flushAsync();
			// A session owing an IRC turn neither counts nor parks: one idle agent, at the cap.
			expect(["Wake-Old", "Wake-Owed"].every(isLive)).toBe(true);

			// The wake ends without running a turn (it failed before dispatch): no status changes, only the wake state.
			owed.set(false);
			await flushAsync();
			expect(registry.get("Wake-Old")).toMatchObject({ status: "parked", session: null });
			expect(isLive("Wake-Owed")).toBe(true);
		});

		it("parks the other idle agent when a message keeps the agent the cap was parking and its wake ends without a turn", async () => {
			// Homed on another thread: the cap's park asks the home for its wakes, and waits for the answer.
			const kept = wakeStateStub("worker-1");
			const answer = Promise.withResolvers<boolean>();
			Object.assign(kept.session, {
				ircWakesPendingNow: () => {
					kept.state.asked++;
					return answer.promise;
				},
			});
			adoptIdle("Kept-Old", 1, kept.session);
			adoptIdle("Kept-New", 1);
			await flushAsync();
			expect(kept.state.asked).toBe(1);

			// A message arrives meanwhile: delivery asks for the live session, which cancels the park.
			const live = lifecycle.ensureLive("Kept-Old");
			answer.resolve(false);
			expect(await live).toBe(kept.session);
			// The message's wake ends without running a turn (it failed before dispatch): no status changes.
			kept.set(true);
			kept.set(false);
			await flushAsync();
			expect(isLive("Kept-Old")).toBe(true);
			expect(registry.get("Kept-New")).toMatchObject({ status: "parked", session: null });
		});

		it("parks the other idle agent when a person's prompt keeps the agent the cap was parking and the prompt fails before its turn", async () => {
			// Homed on another thread: the cap's park asks the home for its wakes, and waits for the answer.
			const remote = workerHomedSession("Prompted-Old");
			adoptIdle("Prompted-Old", 1, remote.session);
			adoptIdle("Prompted-New", 1);
			await settleLink();
			expect(remote.calls).toEqual(["ircWakesPendingNow"]);

			// A person types into the focused agent meanwhile: the prompt goes to its session directly.
			const prompting = remote.session.prompt("go on");
			remote.answer.resolve(false);
			await settleLink();
			// The prompt fails before its turn starts (a preflight refusal): no status changes.
			remote.turn.reject(new Error("refused before the turn"));
			await expect(prompting).rejects.toThrow("refused before the turn");
			await settleLink();
			expect(isLive("Prompted-Old")).toBe(true);
			expect(registry.get("Prompted-New")).toMatchObject({ status: "parked", session: null });
			expect(remote.calls).not.toContain("dispose");
		});

		it("neither counts nor parks agents whose turns are in flight, and parks them once their prompts fail before their turns", async () => {
			const first = wakeStateStub();
			const second = wakeStateStub();
			adoptIdle("Turn-A", 2, first.session);
			adoptIdle("Turn-B", 2, second.session);
			await flushAsync();
			// Both begin a prompt, whose setup takes a while; then an adoption lowers the cap to 1.
			first.setTurn(true);
			second.setTurn(true);
			adoptIdle("Turn-C", 1);
			await settleLink();
			const liveWhileInFlight = ["Turn-A", "Turn-B", "Turn-C"].filter(isLive);
			const turnReads = first.state.turnReads + second.state.turnReads;
			// Both prompts fail before their turns start: no status changes, only the turn state. (This also ends a
			// chain of parks that each give way to a turn, so the expectations below fail instead of hanging.)
			first.setTurn(false);
			second.setTurn(false);
			await flushAsync();
			expect(liveWhileInFlight).toEqual(["Turn-A", "Turn-B", "Turn-C"]);
			// One read each, by the cap: no park asks again and again.
			expect(turnReads).toBe(2);
			expect(registry.get("Turn-A")).toMatchObject({ status: "parked", session: null });
			expect(registry.get("Turn-B")).toMatchObject({ status: "parked", session: null });
			expect(isLive("Turn-C")).toBe(true);
		});

		it("a cap <= 0 never parks", async () => {
			for (const id of ["Uncapped-A", "Uncapped-B", "Uncapped-C"]) adoptIdle(id, 0);
			await flushAsync();
			expect(["Uncapped-A", "Uncapped-B", "Uncapped-C"].every(isLive)).toBe(true);
		});
	});

	describe("an idle agent that owns running work", () => {
		let jobs: AsyncJobManager;
		beforeEach(() => {
			jobs = new AsyncJobManager({});
		});
		afterEach(async () => {
			vi.useRealTimers();
			await jobs.dispose({ timeoutMs: 1000 });
		});

		/** Registers and adopts an idle agent whose jobs `jobs` holds; `parentId` makes it that agent's subagent. */
		function adoptWorking(
			id: string,
			options: { idleTtlMs?: number; maxIdleAgents?: number; parentId?: string } = {},
		) {
			const stub = workingSessionStub(id, jobs, registry);
			sub(id, { session: stub.session, status: "idle", parentId: options.parentId });
			lifecycle.adopt(id, { idleTtlMs: options.idleTtlMs ?? TTL, maxIdleAgents: options.maxIdleAgents });
			return stub;
		}
		/**
		 * Starts a job of `ownerId` that runs until the returned `done` resolves, or until it is cancelled: the run of
		 * the running subagent `agentId`, or without it a background command. `holdsRun: false` makes it observe-only.
		 */
		function startJob(ownerId: string, agentId?: string, holdsRun?: boolean) {
			const done = Promise.withResolvers<string>();
			if (agentId) {
				const session = { runStartedAt: Date.now() } as unknown as AgentSession;
				sub(agentId, { session, status: "running", parentId: ownerId });
			}
			jobs.register(
				agentId ? "task" : "bash",
				agentId ?? "sleep 600",
				({ signal }) => {
					signal.addEventListener("abort", () => done.reject(signal.reason));
					return done.promise;
				},
				{ ownerId, agentId, holdsRun },
			);
			return done;
		}
		const isLive = (id: string) => registry.get(id)?.status === "idle" && registry.get(id)?.session != null;
		/** Lets the idle time pass `times` times, each with what it starts. */
		async function idleFor(times: number): Promise<void> {
			for (let i = 0; i < times; i++) {
				vi.advanceTimersByTime(TTL);
				await settleLink();
			}
		}

		it("keeps the parent of a running subagent past its idle time, and the subagent's result reaches it", async () => {
			vi.useFakeTimers();
			const parent = adoptWorking("Work-Parent");
			const child = startJob("Work-Parent", "Work-Child");
			await idleFor(3);
			expect(isLive("Work-Parent")).toBe(true);
			expect(parent.disposeCalls()).toBe(0);

			child.resolve("the subagent's report");
			await settleLink();
			expect(parent.delivered).toEqual(["the subagent's report"]);
		});

		it("keeps an agent with a running background command past its idle time, and the command's result reaches it", async () => {
			vi.useFakeTimers();
			const agent = adoptWorking("Work-Command");
			const command = startJob("Work-Command");
			await idleFor(3);
			expect(isLive("Work-Command")).toBe(true);
			expect(agent.disposeCalls()).toBe(0);

			command.resolve("exit 0");
			await settleLink();
			expect(agent.delivered).toEqual(["exit 0"]);
		});

		it("the idle cap skips an agent that owns running work and parks the next one", async () => {
			const agent = adoptWorking("Work-Capped", { idleTtlMs: 0, maxIdleAgents: 1 });
			const command = startJob("Work-Capped");
			const next = adoptWorking("Work-Next", { idleTtlMs: 0, maxIdleAgents: 1 });
			await settleLink();
			expect(isLive("Work-Capped")).toBe(true);
			expect(agent.disposeCalls()).toBe(0);
			expect(registry.get("Work-Next")).toMatchObject({ status: "parked", session: null });
			expect(next.disposeCalls()).toBe(1);

			command.resolve("exit 0");
			await settleLink();
			expect(agent.delivered).toEqual(["exit 0"]);
		});

		it("keeps every idle agent over the cap while each owns running work, and reads their work at most once per idle time", async () => {
			vi.useFakeTimers();
			const ids = ["Work-Full-A", "Work-Full-B", "Work-Full-C"];
			const commands = ids.map(id => startJob(id));
			const agents = ids.map(id => adoptWorking(id, { idleTtlMs: TTL, maxIdleAgents: 1 }));
			await settleLink();
			expect(ids.every(isLive)).toBe(true);
			const reads = vi.spyOn(jobs, "getRunningJobs");
			// Three idle times in thirty steps: a check that did not wait for the idle time would read at each step.
			for (let step = 0; step < 30; step++) {
				vi.advanceTimersByTime(TTL / 10);
				await settleLink();
			}
			expect(ids.every(isLive)).toBe(true);
			expect(reads.mock.calls.length).toBeGreaterThan(0);
			expect(reads.mock.calls.length).toBeLessThanOrEqual(ids.length * 3);

			// The longest-idle agent's work ends: the cap parks it, the two others still own work.
			reads.mockClear();
			commands[0].resolve("exit 0");
			await settleLink();
			expect(reads).toHaveBeenCalled();
			expect(agents[0].delivered).toEqual(["exit 0"]);
			expect(registry.get("Work-Full-A")).toMatchObject({ status: "parked", session: null });
			expect(["Work-Full-B", "Work-Full-C"].every(isLive)).toBe(true);
		});

		it("a kill still disposes an agent that owns running work, which ends the work", async () => {
			using dir = TempDir.createSync("omp-lifecycle-killed-with-work-");
			const command = startJob("Work-Killed");
			const agent = workingSessionStub("Work-Killed", jobs, registry);
			registerIdleSub("Work-Killed", agent.session, dir.join("Work-Killed.jsonl"));
			lifecycle.adopt("Work-Killed", { idleTtlMs: TTL });

			expect(await lifecycle.release("Work-Killed", undefined, { tombstone: true })).toBe(true);
			expect(agent.disposeCalls()).toBe(1);
			expect(registry.get("Work-Killed")).toMatchObject({ status: "aborted", session: null });
			expect(jobs.getRunningJobs({ ownerId: "Work-Killed" })).toEqual([]);
			command.resolve("too late");
			await settleLink();
			expect(agent.delivered).toEqual([]);
		});

		it("keeps an idle parent and an idle child while the child's subagent runs, and its result reaches the child", async () => {
			vi.useFakeTimers();
			const parent = adoptWorking("Tree-Parent");
			const child = adoptWorking("Tree-Child", { parentId: "Tree-Parent" });
			const grandchild = startJob("Tree-Child", "Tree-Grandchild");
			await idleFor(3);
			expect(["Tree-Parent", "Tree-Child"].every(isLive)).toBe(true);
			expect(parent.disposeCalls() + child.disposeCalls()).toBe(0);

			grandchild.resolve("the grandchild's report");
			await settleLink();
			expect(child.delivered).toEqual(["the grandchild's report"]);
		});

		it("parks the agent once the idle time passes anew after its work ended and its result was handled", async () => {
			vi.useFakeTimers();
			const agent = adoptWorking("Work-Ended");
			const command = startJob("Work-Ended");
			await idleFor(1);
			vi.advanceTimersByTime(TTL / 2);
			expect(isLive("Work-Ended")).toBe(true);

			command.resolve("exit 0");
			await settleLink();
			expect(agent.delivered).toEqual(["exit 0"]);
			vi.advanceTimersByTime(TTL - 1);
			await settleLink();
			expect(isLive("Work-Ended")).toBe(true);
			vi.advanceTimersByTime(1);
			await settleLink();
			expect(registry.get("Work-Ended")).toMatchObject({ status: "parked", session: null });
			expect(agent.disposeCalls()).toBe(1);
		});

		it("a park by the idle time ends a watch that never heard the work end, and a revived session is watched afresh", async () => {
			vi.useFakeTimers();
			// The session's home reports no change when its work ends, as a mirror that publishes none.
			const subscriptions = { opened: 0, open: 0 };
			const unheard = <T extends SessionStub>(stub: T): T => {
				Object.assign(stub.session, {
					subscribeWakeState: () => {
						subscriptions.opened++;
						subscriptions.open++;
						return () => {
							subscriptions.open--;
						};
					},
				});
				return stub;
			};
			const first = unheard(workingSessionStub("Work-Unheard", jobs, registry));
			let revived: (SessionStub & { delivered: string[] }) | undefined;
			sub("Work-Unheard", { session: first.session, status: "idle" });
			lifecycle.adopt("Work-Unheard", {
				idleTtlMs: TTL,
				revive: async () => {
					revived = unheard(workingSessionStub("Work-Unheard", jobs, registry));
					return revived.session;
				},
			});
			const command = startJob("Work-Unheard");
			await idleFor(1);
			expect(isLive("Work-Unheard")).toBe(true);
			expect(subscriptions).toEqual({ opened: 1, open: 1 });

			command.resolve("exit 0");
			await settleLink();
			expect(first.delivered).toEqual(["exit 0"]);
			await idleFor(1);
			expect(registry.get("Work-Unheard")).toMatchObject({ status: "parked", session: null });
			expect(first.disposeCalls()).toBe(1);
			expect(subscriptions).toEqual({ opened: 1, open: 0 });

			const live = await lifecycle.ensureLive("Work-Unheard");
			if (!revived) throw new Error("the reviver did not run");
			expect(live).toBe(revived.session);
			const again = startJob("Work-Unheard");
			await idleFor(2);
			expect(isLive("Work-Unheard")).toBe(true);
			expect(subscriptions).toEqual({ opened: 2, open: 1 });
			again.resolve("exit 0");
			await settleLink();
			expect(revived.delivered).toEqual(["exit 0"]);
		});

		it("parks an idle agent whose work holds no result for it, as any idle agent", async () => {
			vi.useFakeTimers();
			const agent = adoptWorking("Free-Agent");
			// A finished job whose result it received, an observe-only watcher without an end, and an idle child.
			const finished = startJob("Free-Agent");
			finished.resolve("exit 0");
			startJob("Free-Agent", undefined, false);
			const child = adoptWorking("Free-Child", { parentId: "Free-Agent" });
			await settleLink();
			expect(agent.delivered).toEqual(["exit 0"]);

			await idleFor(1);
			expect(registry.get("Free-Agent")).toMatchObject({ status: "parked", session: null });
			expect(registry.get("Free-Child")).toMatchObject({ status: "parked", session: null });
			expect(agent.disposeCalls() + child.disposeCalls()).toBe(2);
		});

		it("keeps a session homed on another thread past its idle time while a job it owns runs on main", async () => {
			vi.useFakeTimers();
			const remote = workerHomedSession("Work-Remote", jobs);
			registerIdleSub("Work-Remote", remote.session);
			lifecycle.adopt("Work-Remote", { idleTtlMs: TTL });
			startJob("Work-Remote");
			remote.answer.resolve(false);
			await idleFor(2);
			expect(registry.get("Work-Remote")).toMatchObject({ status: "idle", session: remote.session });
			expect(remote.calls).not.toContain("dispose");
		});
	});

	it("ensureLive revives a parked agent once through its reviver, coalescing concurrent calls, and flips it to idle", async () => {
		const gate = Promise.withResolvers<void>();
		const revived = makeSessionStub();
		const revive = vi.fn(async () => {
			await gate.promise;
			return revived.session;
		});
		sub("3-Sub");
		lifecycle.adopt("3-Sub", { idleTtlMs: 0, revive });

		const both = Promise.all([lifecycle.ensureLive("3-Sub"), lifecycle.ensureLive("3-Sub")]);
		gate.resolve();

		expect(await both).toEqual([revived.session, revived.session]);
		expect(revive).toHaveBeenCalledTimes(1);
		expect(registry.get("3-Sub")).toMatchObject({
			status: "idle",
			session: revived.session,
			sessionFile: "/tmp/3-Sub.jsonl",
		});
	});

	it("reclaimDeadCorpse frees a parked, session-less, unadopted id and refuses live/adopted refs (#8490)", async () => {
		// Registered running, then parked with no session and no adoption: unrevivable, it would poison its id.
		const corpse = sub("Corpse-Sub", { status: "running" });
		registry.setStatus("Corpse-Sub", "parked", corpse);
		await expect(lifecycle.ensureLive("Corpse-Sub")).rejects.toThrow(/parked and cannot be revived/);

		const live = makeSessionStub();
		const liveRef = sub("Live-Sub", { session: live.session, status: "running" });
		expect(await lifecycle.reclaimDeadCorpse("Live-Sub", liveRef)).toBe(false);
		expect(registry.get("Live-Sub")?.session).toBe(live.session);

		const adopted = sub("Adopted-Sub");
		lifecycle.adopt("Adopted-Sub", { idleTtlMs: 0, revive: async () => makeSessionStub().session }, adopted);
		expect(await lifecycle.reclaimDeadCorpse("Adopted-Sub", adopted)).toBe(false);
		expect(registry.get("Adopted-Sub")).toBe(adopted);
		// A stale expected ref is never reclaimed.
		expect(await lifecycle.reclaimDeadCorpse("Corpse-Sub", adopted)).toBe(false);

		coldFactory(async () => ({ refused: "it ran isolated" }), TTL);
		expect(await lifecycle.reclaimDeadCorpse("Corpse-Sub", corpse)).toBe(true);
		expect(registry.get("Corpse-Sub")).toBeUndefined();
		const respawn = registry.registerIfAvailable(
			{ id: "Corpse-Sub", displayName: "task", kind: "sub", session: null, status: "running" },
			null,
		);
		expect(respawn?.status).toBe("running");
		expect(registry.get("Corpse-Sub")).toBe(respawn);
	});

	it("reclaimDeadCorpse preserves an unadopted parked ref when its persisted session can cold-revive", async () => {
		const revived = makeSessionStub();
		const cold = sub("Cold-Sub");
		const factory = vi.fn(async (ref: AgentRef) => {
			expect(ref).toBe(cold);
			return async () => revived.session;
		});
		coldFactory(factory);

		expect(await lifecycle.reclaimDeadCorpse("Cold-Sub", cold)).toBe(false);
		expect(registry.get("Cold-Sub")).toBe(cold);
		expect(factory).toHaveBeenCalledTimes(1);
		expect(await lifecycle.ensureLive("Cold-Sub")).toBe(revived.session);
		expect(registry.get("Cold-Sub")?.session).toBe(revived.session);
	});

	it("tombstoning a parked agent during revive prevents the stale session from attaching", async () => {
		const gate = Promise.withResolvers<void>();
		const revived = makeSessionStub();
		const ref = sub("Revive-Killed");
		const revive = async () => {
			await gate.promise;
			return revived.session;
		};
		lifecycle.adopt("Revive-Killed", { idleTtlMs: 0, revive }, ref);

		const revival = lifecycle.ensureLive("Revive-Killed");
		expect(await lifecycle.release("Revive-Killed", ref, { tombstone: true })).toBe(true);
		expect(registry.get("Revive-Killed")).toMatchObject({ status: "aborted", session: null });

		gate.resolve();
		await expect(revival).rejects.toThrow(/became terminal/);
		expect(revived.disposeCalls()).toBe(1);
		expect(registry.get("Revive-Killed")).toMatchObject({ status: "aborted", session: null });
	});

	it("explains why ensureLive cannot revive: unknown id, no reviver, or a declining factory", async () => {
		await expect(lifecycle.ensureLive("9-Ghost")).rejects.toThrow(/history:\/\/9-Ghost/);

		sub("5-Sub", { sessionFile: undefined });
		lifecycle.adopt("5-Sub", { idleTtlMs: 0 });
		await expect(lifecycle.ensureLive("5-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);

		sub("7-Sub");
		coldFactory(async () => undefined, TTL);
		await expect(lifecycle.ensureLive("7-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);
	});

	it("ensureLive cold-revives a never-adopted parked ref, retrying a failed revive, and rejoins the lifecycle", async () => {
		vi.useFakeTimers();
		const revived = makeSessionStub();
		sub("6-Sub");
		let factoryCalls = 0;
		coldFactory(async () => {
			const failFirst = ++factoryCalls === 1;
			return async () => {
				if (failFirst) throw new Error("stale context");
				return revived.session;
			};
		}, TTL);

		await expect(lifecycle.ensureLive("6-Sub")).rejects.toThrow(/stale context/);
		expect(registry.get("6-Sub")?.status).toBe("parked");
		expect(await lifecycle.ensureLive("6-Sub")).toBe(revived.session);
		expect(factoryCalls).toBe(2);
		expect(registry.get("6-Sub")).toMatchObject({ status: "idle", session: revived.session });

		// Adopted on demand with the configured TTL: it re-parks like any idle subagent.
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("6-Sub")?.status).toBe("parked");
		expect(revived.disposeCalls()).toBe(1);
	});

	it("keeps the replacement agent parkable when a stale cold-revive factory finishes", async () => {
		const id = "ReplacedDuringColdRevive";
		sub(id, { sessionFile: "/old.jsonl" });
		const ready = Promise.withResolvers<void>();
		coldFactory(async () => {
			await ready.promise;
			return async () => makeSessionStub().session;
		});

		const stale = lifecycle.ensureLive(id);
		const live = makeSessionStub();
		const replacement = registerIdleSub(id, live.session);
		lifecycle.adopt(id, { idleTtlMs: 0 }, replacement);
		ready.resolve();

		await expect(stale).rejects.toThrow(/changed while its persisted session was being prepared/);
		await lifecycle.park(id);
		expect(replacement.status).toBe("parked");
		expect(live.disposeCalls()).toBe(1);
	});

	it("a permanently refused revive names the cause and is not retried on later wakes", async () => {
		const ref = sub("7b-Sub");
		const factory = vi.fn(async () => ({ refused: "it ran isolated" }));
		coldFactory(factory, TTL);

		await expect(lifecycle.ensureLive("7b-Sub")).rejects.toThrow(
			'Agent "7b-Sub" is parked and cannot be resumed: it ran isolated. Its transcript remains readable at history://7b-Sub.',
		);
		await expect(lifecycle.ensureLive("7b-Sub")).rejects.toThrow(/cannot be resumed: it ran isolated/);
		expect(await lifecycle.reclaimDeadCorpse(ref.id, ref)).toBe(true);
		expect(factory).toHaveBeenCalledTimes(1);
	});

	it("release disposes a live adopted agent, unregisters it, and leaves no pending park", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("6-Sub", stub.session);
		lifecycle.adopt("6-Sub", { idleTtlMs: TTL });

		await lifecycle.release("6-Sub");
		expect(registry.get("6-Sub")).toBeUndefined();
		expect(lifecycle.has("6-Sub")).toBe(false);

		// The disarmed timer must not fire a late park (which would double-dispose).
		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("6-Sub")).toBeUndefined();
	});

	it("reads a release of an agent as in flight from its start until the last overlapping release of the id has called its hook and ended", async () => {
		// If this regresses, an isolated run's end reads no release in flight while one still has to call the run's
		// release hook (or reads it as over before it is): the end removes the worktree whose changes that hook was to
		// capture.
		const hookGate = Promise.withResolvers<void>();
		let hookCalls = 0;
		const stub = makeSessionStub();
		const ref = registerIdleSub("Overlap-Sub", stub.session);
		lifecycle.adopt(
			"Overlap-Sub",
			{
				idleTtlMs: 0,
				onRelease: () => {
					hookCalls++;
					return hookGate.promise;
				},
			},
			ref,
		);
		expect(lifecycle.isReleasing("Overlap-Sub")).toBe(false);

		// The first release takes the adoption and, once it has disposed the session, waits in the hook.
		const closing = lifecycle.release("Overlap-Sub");
		expect(lifecycle.has("Overlap-Sub")).toBe(false);
		expect(lifecycle.isReleasing("Overlap-Sub")).toBe(true);
		// The kill's release finds no adoption left and calls no hook.
		const killing = lifecycle.release("Overlap-Sub", ref, { tombstone: true });
		let waited = false;
		const waiting = lifecycle.whenReleased("Overlap-Sub").then(() => {
			waited = true;
		});
		expect(await killing).toBe(true);
		await flushAsync();

		expect(hookCalls).toBe(1);
		expect(lifecycle.isReleasing("Overlap-Sub")).toBe(true);
		expect(waited).toBe(false);
		hookGate.resolve();
		expect(await closing).toBe(true);
		await waiting;
		expect(lifecycle.isReleasing("Overlap-Sub")).toBe(false);
		await lifecycle.whenReleased("Overlap-Sub");
	});

	it("reads an agent's release as in flight after the released session's dispose unregistered the agent", async () => {
		// If this regresses, a release whose session's dispose unregisters the agent (a subagent session's own dispose
		// does) reads as over while it still waits in the release hook: an isolated run's end in that window finds no
		// release in flight, takes the cleanup over and removes the worktree whose changes the hook was to capture.
		const hookGate = Promise.withResolvers<void>();
		const stub = makeSessionStub(async () => {
			registry.unregister("Unregistered-Sub");
		});
		const ref = registerIdleSub("Unregistered-Sub", stub.session, null);
		lifecycle.adopt("Unregistered-Sub", { idleTtlMs: 0, onRelease: () => hookGate.promise }, ref);

		const releasing = lifecycle.release("Unregistered-Sub");
		let waited = false;
		const waiting = lifecycle.whenReleased("Unregistered-Sub").then(() => {
			waited = true;
		});
		await flushAsync();

		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Unregistered-Sub")).toBeUndefined();
		expect(lifecycle.isReleasing("Unregistered-Sub")).toBe(true);
		expect(waited).toBe(false);
		hookGate.resolve();
		expect(await releasing).toBe(true);
		await waiting;
		expect(lifecycle.isReleasing("Unregistered-Sub")).toBe(false);
	});

	it("keeps owned resources through parking and releases them with the agent", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		const onRelease = vi.fn(async () => {});
		registerIdleSub("Owned-Sub", stub.session);
		lifecycle.adopt("Owned-Sub", { idleTtlMs: TTL, onRelease });

		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Owned-Sub")?.status).toBe("parked");
		expect(stub.disposeCalls()).toBe(1);
		expect(onRelease).not.toHaveBeenCalled();

		await lifecycle.release("Owned-Sub");
		expect(onRelease).toHaveBeenCalledTimes(1);
	});

	it("runs an adopted agent's release hook when the registry removes its ref without a release", async () => {
		// An SDK host that disposes a child itself unregisters it (`unregisterUnlessParked`). The adoption goes with
		// the ref, so no release can run the hook afterwards: a temporary transcript or a retained worktree it holds
		// would outlive the agent for the life of the process.
		const releaseResource = vi.fn(async () => {});
		const ref = registerIdleSub("Removed-Sub", null);
		lifecycle.adopt("Removed-Sub", { idleTtlMs: 0, onRelease: releaseResource }, ref);

		expect(registry.unregister("Removed-Sub", ref)).toBe(true);

		expect(lifecycle.has("Removed-Sub")).toBe(false);
		expect(releaseResource).toHaveBeenCalledTimes(1);
		// A later release finds nothing to release and runs nothing again.
		expect(await lifecycle.release("Removed-Sub")).toBe(false);
		expect(releaseResource).toHaveBeenCalledTimes(1);
	});

	it("runs the release hook once when the released session's dispose unregisters the agent", async () => {
		// The release drops the adoption before it disposes the session, so the removal its dispose causes finds
		// no adoption left and leaves the hook to the release.
		const releaseResource = vi.fn(async () => {});
		const stub = makeSessionStub(async () => {
			registry.unregister("Self-Unregistering-Sub");
		});
		const ref = registerIdleSub("Self-Unregistering-Sub", stub.session);
		lifecycle.adopt("Self-Unregistering-Sub", { idleTtlMs: 0, onRelease: releaseResource }, ref);

		expect(await lifecycle.release("Self-Unregistering-Sub")).toBe(true);

		expect(stub.disposeCalls()).toBe(1);
		expect(releaseResource).toHaveBeenCalledTimes(1);
	});

	it("says it holds an adoption's release hook only as it takes the adoption of the exact ref", () => {
		// A run leaves its hook to the lifecycle only on this word. It must come in the step that installs the hook
		// (a worker that sent the adoption and the word apart could die between them) and never with a refusal.
		const ref = registerIdleSub("Taken-Sub", null);
		const taken: boolean[] = [];
		lifecycle.adopt("Taken-Sub", { idleTtlMs: 0, onAdopted: () => taken.push(lifecycle.has("Taken-Sub", ref)) }, ref);
		expect(taken).toEqual([true]);

		const refused = vi.fn();
		lifecycle.adopt("Unknown-Sub", { idleTtlMs: 0, onAdopted: refused });
		const stale = registerIdleSub("Replaced-Sub", null);
		expect(registry.unregister("Replaced-Sub", stale)).toBe(true);
		registerIdleSub("Replaced-Sub", null);
		lifecycle.adopt("Replaced-Sub", { idleTtlMs: 0, onAdopted: refused }, stale);
		lifecycle.adopt(MAIN_AGENT_ID, { idleTtlMs: 0, onAdopted: refused });
		expect(refused).not.toHaveBeenCalled();
	});

	it("arms no idle timer for an adoption its own onAdopted replaced", async () => {
		// The word goes to the run's thread, which may change the agent before adopt returns. The replaced adoption's
		// timer parked the agent that holds the id now, which its own adoption keeps live.
		vi.useFakeTimers();
		const first = makeSessionStub();
		const replacement = makeSessionStub();
		const ref = registerIdleSub("Replaced-In-Ack", first.session);
		lifecycle.adopt(
			"Replaced-In-Ack",
			{
				idleTtlMs: TTL,
				onAdopted: () => {
					expect(registry.unregister("Replaced-In-Ack", ref)).toBe(true);
					const next = registerIdleSub("Replaced-In-Ack", replacement.session);
					lifecycle.adopt("Replaced-In-Ack", { idleTtlMs: 0 }, next);
				},
			},
			ref,
		);

		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(registry.get("Replaced-In-Ack")).toMatchObject({ status: "idle", session: replacement.session });
		expect(replacement.disposeCalls()).toBe(0);
	});

	it.each([
		["released", false],
		["killed", true],
	] as const)(
		"does not restore a release hook a release took while a cold revival read the transcript (%s)",
		async (_how, tombstone) => {
			// The release takes the adoption and runs its hook while the persisted factory still reads the transcript.
			// A revival that then restored the old adoption held the hook again, and the agent's removal ran it twice.
			using tempDir = TempDir.createSync("omp-lifecycle-cold-release-");
			const id = tombstone ? "Cold-Killed-Sub" : "Cold-Released-Sub";
			const sessionFile = path.join(tempDir.path(), `${id}.jsonl`);
			await Bun.write(sessionFile, "");
			const ref = sub(id, { sessionFile });
			const hookEntered = Promise.withResolvers<void>();
			const finishHook = Promise.withResolvers<void>();
			let hookCalls = 0;
			const onRelease = async (): Promise<void> => {
				hookCalls++;
				hookEntered.resolve();
				await finishHook.promise;
			};
			lifecycle.adopt(id, { idleTtlMs: 0, onRelease }, ref);
			const factoryEntered = Promise.withResolvers<void>();
			const factoryDone = Promise.withResolvers<void>();
			const revive = vi.fn(async () => makeSessionStub().session);
			coldFactory(async () => {
				factoryEntered.resolve();
				await factoryDone.promise;
				return revive;
			});

			const revival = lifecycle.ensureLive(id).then(
				() => "revived",
				() => "refused",
			);
			await factoryEntered.promise;
			const releasing = lifecycle.release(id, ref, { tombstone });
			await hookEntered.promise;
			factoryDone.resolve();

			expect(await revival).toBe("refused");
			expect(revive).not.toHaveBeenCalled();
			expect(lifecycle.has(id)).toBe(false);
			// A killed agent's dying session unregisters it itself; a plain release removes it at its end.
			if (tombstone) expect(registry.unregister(id, ref)).toBe(true);
			finishHook.resolve();
			expect(await releasing).toBe(true);
			expect(registry.get(id)).toBeUndefined();
			expect(hookCalls).toBe(1);
		},
	);

	it("runs a removed agent's release hook only once its park has disposed the session", async () => {
		// A park detaches the session and marks the agent parked before it disposes it. A removal then (a host's
		// unregister) must not free what that dispose still writes, such as the agent's transcript.
		const events: string[] = [];
		const disposing = Promise.withResolvers<void>();
		const finishDispose = Promise.withResolvers<void>();
		const stub = makeSessionStub(async () => {
			disposing.resolve();
			await finishDispose.promise;
			events.push("disposed");
		});
		const hookRan = Promise.withResolvers<void>();
		const ref = registerIdleSub("Removed-While-Parking", stub.session);
		lifecycle.adopt(
			"Removed-While-Parking",
			{
				idleTtlMs: 0,
				onRelease: async () => {
					events.push("hook");
					hookRan.resolve();
				},
			},
			ref,
		);

		const parking = lifecycle.park("Removed-While-Parking");
		await disposing.promise;
		expect(registry.unregister("Removed-While-Parking", ref)).toBe(true);
		expect(events).toEqual([]);

		finishDispose.resolve();
		await parking;
		await hookRan.promise;
		expect(events).toEqual(["disposed", "hook"]);
	});

	it("keeps the release hook when a dead thread's warm reviver is dropped, through cold revival", async () => {
		const manager = new AgentLifecycleManager(registry);
		const warm = makeSessionStub();
		const revived = makeSessionStub();
		const onRelease = vi.fn(async () => {});
		const warmReviver = async () => warm.session;
		const ref = registerIdleSub("Iso-Sub", warm.session);
		manager.adopt("Iso-Sub", { idleTtlMs: 0, revive: warmReviver, onRelease }, ref);
		// The session's worker died: the bridge parks the ref, then drops the reviver that lived there.
		registry.detachSession("Iso-Sub", ref);
		registry.setStatus("Iso-Sub", "parked", ref);
		expect(manager.forgetReviver("Iso-Sub", warmReviver)).toBe(true);
		manager.setPersistedSubagentReviverFactory(
			async () => async () => revived.session,
			() => 0,
		);

		expect(await manager.ensureLive("Iso-Sub")).toBe(revived.session);
		await manager.release("Iso-Sub");
		expect(revived.disposeCalls()).toBe(1);
		expect(onRelease).toHaveBeenCalledTimes(1);
	});

	it("does not let one stuck adopted agent block sibling disposal", async () => {
		const stuck = gatedSessionStub();
		const sibling = makeSessionStub();
		registerIdleSub("stuck-Sub", stuck.session);
		registerIdleSub("sibling-Sub", sibling.session);
		lifecycle.adopt("stuck-Sub", { idleTtlMs: TTL });
		lifecycle.adopt("sibling-Sub", { idleTtlMs: TTL });

		await lifecycle.dispose(Date.now());

		expect(stuck.disposeCalls()).toBe(1);
		expect(sibling.disposeCalls()).toBe(1);
		stuck.finish.resolve();
		await flushAsync();
	});

	// A run that finishes while a release disposes its session hands the agent over for keep-alive. The release
	// already took the hooks it runs, so the handover's hook must run at once or never, even when a hook throws.
	it.each([
		[false, false],
		[true, false],
		[false, true],
		[true, true],
	])(
		"runs the release hook of an agent adopted while its release disposes it (adopted during dispose: %p, hooks throw: %p)",
		async (late, throwing) => {
			const id = "AdoptDuringRelease";
			const stub = gatedSessionStub();
			const ref = registerIdleSub(id, stub.session, null);
			const hookSignals: (AbortSignal | undefined)[] = [];
			let revivesDropped = 0;
			const adopt = () =>
				lifecycle.adopt(
					id,
					{
						idleTtlMs: 0,
						onRelease: wait => {
							hookSignals.push(wait);
							if (throwing) throw new Error("release hook failed");
							return Promise.resolve();
						},
						onReviverDropped: () => {
							revivesDropped++;
							if (throwing) throw new Error("dropped hook failed");
						},
					},
					ref,
				);
			if (!late) adopt();
			const releasing = lifecycle.release(id, ref);
			try {
				await stub.disposing.promise;
				if (late) adopt();
			} finally {
				stub.finish.resolve();
				await releasing;
			}
			await flushAsync();
			expect({
				registered: registry.get(id),
				hookCalls: hookSignals.length,
				hookGotSignal: hookSignals[0] instanceof AbortSignal,
				revivesDropped,
			}).toEqual({ registered: undefined, hookCalls: 1, hookGotSignal: true, revivesDropped: 1 });
		},
	);

	it("a delayed release cannot remove or mutate a replacement ref with the same id", async () => {
		const old = gatedSessionStub();
		const oldRef = registerIdleSub("cas-Sub", old.session);
		lifecycle.adopt("cas-Sub", { idleTtlMs: 0 }, oldRef);
		const releasing = lifecycle.release("cas-Sub", oldRef);
		await old.disposing.promise;

		const replacementSession = makeSessionStub();
		const replacement = registerIdleSub("cas-Sub", replacementSession.session, "/tmp/replacement.jsonl");
		lifecycle.adopt("cas-Sub", { idleTtlMs: 0 }, replacement);
		expect(registry.setStatus("cas-Sub", "aborted", oldRef)).toBe(false);
		expect(registry.detachSession("cas-Sub", oldRef)).toBe(false);
		expect(registry.unregister("cas-Sub", oldRef)).toBe(false);

		old.finish.resolve();
		await releasing;

		expect(registry.get("cas-Sub")).toBe(replacement);
		expect(replacement).toMatchObject({ status: "idle", session: replacementSession.session });
		expect(replacementSession.disposeCalls()).toBe(0);
		expect(lifecycle.has("cas-Sub", replacement)).toBe(true);
	});

	it("isParking is true while park is in flight; session is detached before dispose", async () => {
		const stub = gatedSessionStub();
		registerIdleSub("7-Sub", stub.session);
		lifecycle.adopt("7-Sub", { idleTtlMs: 0 });

		// park() registers the in-flight entry synchronously, then yields a cancel window before detach.
		const parking = lifecycle.park("7-Sub");
		expect(lifecycle.isParking("7-Sub")).toBe(true);
		expect(registry.get("7-Sub")).toMatchObject({ status: "idle", session: stub.session });

		await passCancelWindow();
		expect(stub.disposeCalls()).toBe(1);
		expect(lifecycle.isParking("7-Sub")).toBe(true);
		// Callers never see a dying session attached to an idle ref.
		expect(registry.get("7-Sub")).toMatchObject({ status: "parked", session: null });

		stub.finish.resolve();
		await parking;
		expect(lifecycle.isParking("7-Sub")).toBe(false);
		expect(registry.get("7-Sub")).toMatchObject({ status: "parked", session: null });
	});

	it("does not revive the next owner of an id while the previous owner's park is disposing", async () => {
		const id = "ReplacedWhileParking";
		const original = gatedSessionStub();
		const ref = registerIdleSub(id, original.session);
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);
		const parking = lifecycle.park(id);
		await original.disposing.promise;
		const live = lifecycle.ensureLive(id);
		const replacement = sub(id, { sessionFile: `/new/${id}.jsonl` });
		const revive = vi.fn(async () => makeSessionStub().session);
		coldFactory(async () => revive);
		original.finish.resolve();
		await parking;

		await expect(live).rejects.toThrow(/changed while waiting/);
		expect(replacement.session).toBeNull();
		expect(revive).not.toHaveBeenCalled();
	});

	it("does not revive the next owner of an id that took over while a killed agent was reopening", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-reopen-replaced-");
		const id = "ReplacedWhileReopening";
		const sessionFile = path.join(tempDir.path(), `${id}.jsonl`);
		await Bun.write(sessionFile, "");
		const killed = sub(id, { session: makeSessionStub().session, sessionFile, status: "running" });
		expect(await lifecycle.release(id, killed, { tombstone: true })).toBe(true);
		const revive = vi.fn(async () => makeSessionStub().session);
		coldFactory(async () => revive);

		// Swap in a new owner while the reopen awaits the tombstone removal.
		let replacement: AgentRef | undefined;
		vi.spyOn(fsp, "rm").mockImplementation((async (target: string) => {
			if (!target.endsWith(".tombstone")) return;
			const reopened = registry.get(id);
			if (reopened) registry.unregister(id, reopened);
			replacement = sub(id, { sessionFile: `/new/${id}.jsonl` });
		}) as typeof fsp.rm);

		await expect(lifecycle.ensureLive(id)).rejects.toThrow(/changed while reopening/);
		expect(replacement?.session).toBeNull();
		expect(revive).not.toHaveBeenCalled();
	});

	it("ensureLive during pre-detach park cancels park and keeps the live session", async () => {
		const stub = gatedSessionStub();
		registerIdleSub("Race-Keep", stub.session);
		lifecycle.adopt("Race-Keep", { idleTtlMs: 0 });

		const parking = lifecycle.park("Race-Keep");
		// Same tick as park start: cancel window is still open.
		const session = await lifecycle.ensureLive("Race-Keep");
		await parking;

		expect(session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);
		expect(lifecycle.isParking("Race-Keep")).toBe(false);
		expect(registry.get("Race-Keep")).toMatchObject({ status: "idle", session: stub.session });
	});

	it("a same-turn kill rejects the caller that cancelled the park, but a later call can revive", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-kill-cancelled-park-");
		const id = "KillCancelledPark";
		const original = gatedSessionStub();
		const ref = registerIdleSub(id, original.session, path.join(tempDir.path(), `${id}.jsonl`));
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);
		const revived = makeSessionStub();
		const factory = vi.fn(async () => async () => revived.session);
		coldFactory(factory);

		const parking = lifecycle.park(id);
		const live = lifecycle.ensureLive(id);
		const killing = lifecycle.release(id, ref, { tombstone: true });
		try {
			await expect(live).rejects.toThrow(/changed while waiting/);
			await original.disposing.promise;
			// The park has finished and the ref is aborted, but release still owns disposal.
			await expect(lifecycle.ensureLive(id)).rejects.toThrow(/still shutting down/);
			expect(factory).not.toHaveBeenCalled();
		} finally {
			original.finish.resolve();
			await Promise.all([parking, killing]);
		}
		expect(original.disposeCalls()).toBe(1);
		expect(registry.get(id)).toBe(ref);
		expect(ref).toMatchObject({ status: "aborted", session: null });
		expect(await lifecycle.ensureLive(id)).toBe(revived.session);
		expect(registry.get(id)).not.toBe(ref);
	});

	it("rejects park waiters and new callers while a plain release disposes the session", async () => {
		const id = "RemoveWhileParking";
		const original = gatedSessionStub();
		const ref = registerIdleSub(id, original.session);
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);

		const parking = lifecycle.park(id);
		const waiter = lifecycle.ensureLive(id);
		const removing = lifecycle.release(id, ref);
		try {
			await expect(waiter).rejects.toThrow(/changed while waiting/);
			await original.disposing.promise;
			await expect(lifecycle.ensureLive(id)).rejects.toThrow(/being removed and cannot be revived/);
		} finally {
			original.finish.resolve();
			await Promise.all([parking, removing]);
		}
		expect(original.disposeCalls()).toBe(1);
		expect(registry.get(id)).toBeUndefined();
	});

	it("a kill waiting for a detached park does not fence a replacement with the same id", async () => {
		const id = "KillReplacedPark";
		const original = gatedSessionStub();
		const ref = registerIdleSub(id, original.session, null);
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);
		const parking = lifecycle.park(id);
		await original.disposing.promise;
		const stale = lifecycle.ensureLive(id);
		const killing = lifecycle.release(id, ref, { tombstone: true });
		const replacementSession = makeSessionStub().session;
		const replacement = registerIdleSub(id, replacementSession);
		const fresh = lifecycle.ensureLive(id);
		original.finish.resolve();

		await Promise.all([expect(stale).rejects.toThrow(/changed while waiting/), parking, killing]);
		expect(await fresh).toBe(replacementSession);
		expect(registry.get(id)).toBe(replacement);
		expect(replacement.status).toBe("idle");
	});

	it("ensureLive after park detaches waits for dispose then revives once", async () => {
		const stub = gatedSessionStub();
		const revived = makeSessionStub();
		const revive = vi.fn(async () => revived.session);
		registerIdleSub("Race-Revive", stub.session);
		lifecycle.adopt("Race-Revive", { idleTtlMs: 0, revive });

		const parking = lifecycle.park("Race-Revive");
		await passCancelWindow();
		expect(registry.get("Race-Revive")).toMatchObject({ status: "parked", session: null });
		expect(stub.disposeCalls()).toBe(1);

		const first = lifecycle.ensureLive("Race-Revive");
		const second = lifecycle.ensureLive("Race-Revive");
		// Blocked on park until dispose finishes: never hands out the dying session.
		let firstSettled = false;
		void first.then(() => {
			firstSettled = true;
		});
		await flushAsync();
		expect(firstSettled).toBe(false);
		expect(revive).not.toHaveBeenCalled();

		stub.finish.resolve();
		const [a, b] = await Promise.all([first, second, parking]);
		expect(revive).toHaveBeenCalledTimes(1);
		expect([a, b]).toEqual([revived.session, revived.session]);
		expect(registry.get("Race-Revive")).toMatchObject({ status: "idle", session: revived.session });
		expect(stub.disposeCalls()).toBe(1);
	});

	it("concurrent park calls coalesce into one dispose", async () => {
		const stub = makeSessionStub();
		registerIdleSub("Race-ParkOnce", stub.session);
		lifecycle.adopt("Race-ParkOnce", { idleTtlMs: 0 });

		await Promise.all([lifecycle.park("Race-ParkOnce"), lifecycle.park("Race-ParkOnce")]);

		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Race-ParkOnce")).toMatchObject({ status: "parked", session: null });
	});

	it("dispose failure still leaves the agent parked, detached, and revivable", async () => {
		const stub = makeSessionStub(async () => {
			throw new Error("dispose blew up");
		});
		const revived = makeSessionStub();
		registerIdleSub("Park-FailDispose", stub.session);
		lifecycle.adopt("Park-FailDispose", { idleTtlMs: 0, revive: async () => revived.session });

		await lifecycle.park("Park-FailDispose");

		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Park-FailDispose")).toMatchObject({ status: "parked", session: null });
		expect(lifecycle.isParking("Park-FailDispose")).toBe(false);
		expect(await lifecycle.ensureLive("Park-FailDispose")).toBe(revived.session);
		expect(registry.get("Park-FailDispose")?.status).toBe("idle");
	});

	it("revive failure leaves the agent parked without a live session", async () => {
		const stub = gatedSessionStub();
		registerIdleSub("Park-FailRevive", stub.session);
		const revive = async (): Promise<AgentSession> => {
			throw new Error("revive blew up");
		};
		lifecycle.adopt("Park-FailRevive", { idleTtlMs: 0, revive });

		const parking = lifecycle.park("Park-FailRevive");
		await passCancelWindow();
		const ensure = lifecycle.ensureLive("Park-FailRevive");
		stub.finish.resolve();
		await parking;

		await expect(ensure).rejects.toThrow(/revive blew up/);
		expect(registry.get("Park-FailRevive")).toMatchObject({ status: "parked", session: null });
		expect(lifecycle.has("Park-FailRevive")).toBe(true);
	});

	it("cancelled park re-arms the idle TTL so a later park still fires", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("Park-Rearm", stub.session);
		lifecycle.adopt("Park-Rearm", { idleTtlMs: TTL });

		const parking = lifecycle.park("Park-Rearm");
		expect(await lifecycle.ensureLive("Park-Rearm")).toBe(stub.session);
		await parking;
		expect(stub.disposeCalls()).toBe(0);
		expect(registry.get("Park-Rearm")?.status).toBe("idle");

		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Park-Rearm")?.status).toBe("parked");
		expect(stub.disposeCalls()).toBe(1);
	});

	it("keeps a session homed on another thread whose home owes an IRC wake its mirror does not show yet", async () => {
		vi.useFakeTimers();
		const stub = wakeStateStub("worker-1");
		// The home has started a wake; its publish of the new state has not reached this thread.
		stub.state.home = true;
		registerIdleSub("Stale-Mirror", stub.session);
		lifecycle.adopt("Stale-Mirror", { idleTtlMs: TTL });

		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Stale-Mirror")).toMatchObject({ status: "idle", session: stub.session });
		expect(stub.disposeCalls()).toBe(0);
		expect(stub.state.asked).toBe(1);

		// The wake ends at home: the re-armed timer parks the agent.
		stub.set(false);
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Stale-Mirror")).toMatchObject({ status: "parked", session: null });
		expect(stub.disposeCalls()).toBe(1);
	});

	it("keeps a session homed on another thread whose turn a person starts while its park waits for the home", async () => {
		vi.useFakeTimers();
		const remote = workerHomedSession("Typed-Into");
		registerIdleSub("Typed-Into", remote.session);
		lifecycle.adopt("Typed-Into", { idleTtlMs: TTL });
		vi.advanceTimersByTime(TTL);
		await settleLink();
		expect(remote.calls).toEqual(["ircWakesPendingNow"]);

		// A person types into the focused agent: the prompt goes to its session directly, not through ensureLive.
		const prompting = remote.session.prompt("go on");
		// The home answered before it took the prompt: no wake owed, and no run yet.
		remote.answer.resolve(false);
		await settleLink();
		expect(registry.get("Typed-Into")).toMatchObject({ status: "idle", session: remote.session });
		expect(remote.calls).toEqual(["ircWakesPendingNow", "prompt"]);

		// The home runs the turn, and its run state reaches this thread.
		registry.setStatus("Typed-Into", "running");
		remote.turn.resolve(true);
		expect(await prompting).toBe(true);
		registry.setStatus("Typed-Into", "idle");
		await settleLink();
		expect(registry.get("Typed-Into")).toMatchObject({ status: "idle", session: remote.session });
		expect(remote.calls).not.toContain("dispose");
	});

	it("keeps a session homed on another thread whose home starts a run while its park waits for the home", async () => {
		vi.useFakeTimers();
		const remote = workerHomedSession("Home-Runs");
		registerIdleSub("Home-Runs", remote.session);
		lifecycle.adopt("Home-Runs", { idleTtlMs: TTL });
		vi.advanceTimersByTime(TTL);
		await settleLink();

		// The home starts a run by itself (a scheduled continuation) before it answers.
		registry.setStatus("Home-Runs", "running");
		remote.answer.resolve(false);
		await settleLink();
		expect(registry.get("Home-Runs")).toMatchObject({ status: "running", session: remote.session });
		expect(remote.calls).toEqual(["ircWakesPendingNow"]);
	});

	it("keeps a session homed on another thread whose retry its home scheduled while its park waits for the home", async () => {
		vi.useFakeTimers();
		const remote = workerHomedSession("Retried");
		// The home answers a retry once it has scheduled the continuation, and publishes its turn state first.
		remote.handlers.retry = () => {
			remote.handle.applyPatch({ turnInFlight: true });
			return true;
		};
		registerIdleSub("Retried", remote.session);
		lifecycle.adopt("Retried", { idleTtlMs: TTL });
		vi.advanceTimersByTime(TTL);
		await settleLink();

		// A person presses retry on the focused agent; its call returns before the continuation runs.
		expect(await remote.session.retry()).toBe(true);
		remote.answer.resolve(false);
		await settleLink();
		expect(registry.get("Retried")).toMatchObject({ status: "idle", session: remote.session });
		expect(remote.calls).toEqual(["ircWakesPendingNow", "retry"]);
	});

	it("parks a session homed on another thread when nothing starts a turn while its park waits for the home", async () => {
		vi.useFakeTimers();
		const remote = workerHomedSession("Untouched");
		registerIdleSub("Untouched", remote.session);
		lifecycle.adopt("Untouched", { idleTtlMs: TTL });
		vi.advanceTimersByTime(TTL);
		await settleLink();

		remote.answer.resolve(false);
		await settleLink();
		expect(registry.get("Untouched")).toMatchObject({ status: "parked", session: null });
		expect(remote.calls).toEqual(["ircWakesPendingNow", "dispose"]);
	});

	it("tombstone release keeps a killed ref as terminal `aborted` so a persisted-subagent rescan cannot resurrect it", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-tombstone-");
		const rootSessionFile = path.join(tempDir.path(), "main.jsonl");
		const workerId = "Killed-Sub";
		const workerSessionFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
		await Bun.write(rootSessionFile, "");
		await Bun.write(workerSessionFile, "");

		// Mirrors the real wrapped dispose (`unregisterUnlessParked`): disposing a live session unregisters the
		// ref unless it is already terminal, so the ref must be marked `aborted` before dispose runs.
		const stub = makeSessionStub(async () => {
			const live = registry.get(workerId);
			if (live && live.status !== "parked" && live.status !== "aborted") registry.unregister(workerId, live);
		});
		const ref = sub(workerId, { session: stub.session, sessionFile: workerSessionFile, status: "running" });

		// The aborted status is published only once the session is detached.
		const published: Array<{ status: string; session: unknown }> = [];
		registry.onChange(event => {
			if (event.type === "status_changed" && event.ref.id === workerId) {
				published.push({ status: event.ref.status, session: event.ref.session });
			}
		});
		expect(await lifecycle.release(workerId, ref, { tombstone: true })).toBe(true);
		expect(published).toEqual([{ status: "aborted", session: null }]);
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get(workerId)).toMatchObject({ status: "aborted", session: null });
		await expect(lifecycle.ensureLive(workerId)).rejects.toThrow(/was killed/);

		// The sidecar preserves the terminal decision across a fresh registry.
		expect(await tombstoneExists(workerSessionFile)).toBe(true);
		const restoredRegistry = new AgentRegistry();
		await registerPersistedSubagents(restoredRegistry, rootSessionFile);
		expect(restoredRegistry.get(workerId)?.status).toBe("aborted");
	});

	// A build that kept transcripts in SQL still wrote the kill marker as a local file. If this regresses, a subagent
	// killed before an upgrade is parked after it, and a restore or a message starts it again.
	it("keeps a stored subagent killed by the local marker an older build wrote, until it is reopened", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-local-marker-");
		const client = new SQL("sqlite::memory:");
		try {
			const storage = await SqlSessionStorage.create({ client });
			const root = path.join(tempDir.path(), "main.jsonl");
			const workerId = "Marked-Sub";
			const workerFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
			const timestamp = "2026-08-13T17:14:48.000Z";
			for (const [file, id] of [
				[root, "main"],
				[workerFile, workerId],
			]) {
				const lines = [
					{ type: "session", version: 3, id, timestamp, cwd: "/tmp" },
					{ type: "session_init", id: "si", parentId: null, timestamp, systemPrompt: "s", task: "t", tools: [] },
				];
				await storage.writeText(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
			}
			await Bun.write(`${workerFile}.tombstone`, "");
			const scanned = async () => {
				const fresh = new AgentRegistry();
				await registerPersistedSubagents(fresh, root, { storage });
				return fresh.get(workerId)?.status;
			};
			expect(await scanned()).toBe("aborted");
			expect((await collectSubSessions(root, { storage }))[workerId].aborted).toBe(true);

			await registerPersistedSubagents(registry, root, { storage });
			const revived = makeSessionStub();
			coldFactory(async () => async () => revived.session);
			expect(await lifecycle.ensureLive(workerId)).toBe(revived.session);

			expect(await tombstoneExists(workerFile)).toBe(false);
			expect(await scanned()).toBe("parked");
		} finally {
			await client.end();
		}
	});

	it("ensureLive revives a killed agent from its transcript as a fresh generation", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-reopen-");
		const rootSessionFile = path.join(tempDir.path(), "main.jsonl");
		const workerId = "Reopen-Sub";
		const workerSessionFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
		const timestamp = "2026-08-13T17:14:48.000Z";
		await Bun.write(rootSessionFile, "");
		await Bun.write(
			workerSessionFile,
			[
				{ type: "session", version: 3, id: workerId, timestamp, cwd: "/tmp" },
				{
					type: "session_init",
					id: "si",
					parentId: null,
					timestamp,
					systemPrompt: "system",
					task: "work",
					tools: ["read"],
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n"),
		);
		const killed = sub(workerId, {
			parentId: MAIN_AGENT_ID,
			session: makeSessionStub().session,
			sessionFile: workerSessionFile,
			status: "running",
		});
		expect(await lifecycle.release(workerId, killed, { tombstone: true })).toBe(true);
		expect(await tombstoneExists(workerSessionFile)).toBe(true);

		const revived = makeSessionStub();
		const revive = vi.fn(async () => revived.session);
		coldFactory(async () => revive);

		// Concurrent sends to the killed agent share one reopen and one revive.
		const both = await Promise.all([lifecycle.ensureLive(workerId), lifecycle.ensureLive(workerId)]);

		expect(revive).toHaveBeenCalledTimes(1);
		expect(both).toEqual([revived.session, revived.session]);
		const live = registry.get(workerId);
		expect(live).not.toBe(killed);
		expect(live).toMatchObject({ status: "idle", session: revived.session, parentId: MAIN_AGENT_ID });
		// The killed generation stays fenced off from delayed work.
		expect(registry.setStatus(workerId, "running", killed)).toBe(false);
		// The kill marker is gone, so a restart lists the agent as parked again.
		expect(await tombstoneExists(workerSessionFile)).toBe(false);
		const restoredRegistry = new AgentRegistry();
		await registerPersistedSubagents(restoredRegistry, rootSessionFile);
		expect(restoredRegistry.get(workerId)?.status).toBe("parked");
	});

	it.each([undefined, { refused: "it ran isolated" }])(
		"a killed transcript no reviver can rebuild stays killed (%j)",
		async refusal => {
			using tempDir = TempDir.createSync("omp-lifecycle-reopen-refused-");
			const sessionFile = path.join(tempDir.path(), "Refused-Sub.jsonl");
			await Bun.write(sessionFile, "");
			const killed = sub("Refused-Sub", { session: makeSessionStub().session, sessionFile, status: "running" });
			expect(await lifecycle.release("Refused-Sub", killed, { tombstone: true })).toBe(true);
			coldFactory(async () => refusal);

			await expect(lifecycle.ensureLive("Refused-Sub")).rejects.toThrow(/cannot be resumed/);
			expect(registry.get("Refused-Sub")).toBe(killed);
			expect(killed.status).toBe("aborted");
			expect(await tombstoneExists(sessionFile)).toBe(true);
		},
	);

	it("tombstone release survives the dispose-path unregister racing the sidecar write (#10531)", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-tombstone-race-");
		const workerId = "Raced-Sub";
		const workerSessionFile = path.join(tempDir.path(), `${workerId}.jsonl`);
		await Bun.write(workerSessionFile, "");
		const stub = makeSessionStub();
		const ref = sub(workerId, { session: stub.session, sessionFile: workerSessionFile, status: "running" });

		// The dying subagent's own unregisterUnlessParked (sdk.ts) fires during the sidecar write await,
		// sparing a ref only when it is parked, or aborted AND detached.
		let injected = false;
		vi.spyOn(fsp, "writeFile").mockImplementation((async (target: string) => {
			if (injected || !target.endsWith(".tombstone")) return;
			injected = true;
			const cur = registry.get(workerId);
			if (cur && cur.status !== "parked" && !(cur.status === "aborted" && !cur.session)) {
				registry.unregister(workerId, cur);
			}
			await Bun.write(target, "");
		}) as typeof fsp.writeFile);

		expect(await lifecycle.release(workerId, ref, { tombstone: true })).toBe(true);
		expect(injected).toBe(true);
		expect(registry.get(workerId)).toMatchObject({ status: "aborted", session: null });
		expect(stub.disposeCalls()).toBe(1);
		expect(await tombstoneExists(workerSessionFile)).toBe(true);
	});

	it("tombstone release disposes the detached session when sidecar persistence fails", async () => {
		const stub = makeSessionStub();
		const ref = sub("Persist-Failure", { session: stub.session, status: "running" });
		const failure = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		vi.spyOn(fsp, "writeFile").mockRejectedValueOnce(failure);

		await expect(lifecycle.release("Persist-Failure", ref, { tombstone: true })).rejects.toBe(failure);
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Persist-Failure")).toMatchObject({ status: "aborted", session: null });
	});

	it.each(["factory", "session"] as const)(
		"a cold revive whose %s resolves after dispose rejects without adopting, attaching, or arming a TTL",
		async stage => {
			vi.useFakeTimers();
			const id = `Cold-${stage}-Race`;
			const gate = Promise.withResolvers<void>();
			const revived = makeSessionStub();
			let reviverRan = false;
			sub(id);
			coldFactory(async () => {
				if (stage === "factory") await gate.promise;
				return async () => {
					reviverRan = true;
					if (stage === "session") await gate.promise;
					return revived.session;
				};
			}, TTL);

			const revival = lifecycle.ensureLive(id);
			await flushAsync();
			await lifecycle.dispose(Date.now());
			gate.resolve();

			await expect(revival).rejects.toThrow(/disposed/);
			// A session built for the disposed owner is disposed; none is built once the factory lost the race.
			expect(reviverRan).toBe(stage === "session");
			expect(revived.disposeCalls()).toBe(stage === "session" ? 1 : 0);
			expect(lifecycle.has(id)).toBe(false);
			expect(registry.get(id)?.session ?? null).toBeNull();
			expect(registry.get(id)?.status).not.toBe("idle");
			vi.advanceTimersByTime(TTL * 10);
			await flushAsync();
			expect(revived.disposeCalls()).toBe(stage === "session" ? 1 : 0);
		},
	);

	it("a new top-level owner can cold-revive after the previous global lifecycle was disposed", async () => {
		await lifecycle.dispose(Date.now());
		const revived = makeSessionStub();
		sub("Next-Owner");
		lifecycle = AgentLifecycleManager.global();
		coldFactory(async () => async () => revived.session);

		await expect(lifecycle.ensureLive("Next-Owner")).resolves.toBe(revived.session);
		expect(registry.get("Next-Owner")).toMatchObject({ status: "idle", session: revived.session });
		expect(revived.disposeCalls()).toBe(0);
	});
});
