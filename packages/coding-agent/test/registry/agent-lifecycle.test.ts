import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import {
	type AgentLifecycleApi,
	AgentLifecycleManager,
	type PersistedSubagentReviverFactory,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { TempDir } from "@oh-my-pi/pi-utils";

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

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>(r => {
		resolve = r;
	});
	return { promise, resolve };
}

/** Settle the async park chain (timer callback → park() → dispose → setStatus). */
async function flushAsync(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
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

	function registerIdleSub(id: string, session: AgentSession | null, sessionFile: string | null = `/tmp/${id}.jsonl`) {
		return registry.register({ id, displayName: "task", kind: "sub", session, sessionFile, status: "idle" });
	}

	it("registerIfAvailable never replaces a collision and reuses only the exact expected ref", () => {
		const parked = registerIdleSub("generation-Sub", null);
		registry.setStatus("generation-Sub", "parked", parked);
		const next = {
			id: "generation-Sub",
			displayName: "replacement",
			kind: "sub" as const,
			session: null,
			status: "running" as const,
		};

		expect(registry.registerIfAvailable(next, null)).toBeUndefined();
		expect(registry.get("generation-Sub")).toBe(parked);
		expect(registry.registerIfAvailable(next, parked)).toBe(parked);
		expect(registry.get("generation-Sub")).toBe(parked);

		registry.setStatus("generation-Sub", "aborted", parked);
		expect(registry.registerIfAvailable(next, parked)).toBeUndefined();
		const staleSession = makeSessionStub().session;
		expect(registry.attachSession("generation-Sub", staleSession, undefined, parked)).toBe(false);
		expect(registry.setStatus("generation-Sub", "idle", parked)).toBe(false);
		expect(registry.get("generation-Sub")).toMatchObject({ status: "aborted", session: null });

		registry.unregister("generation-Sub", parked);
		expect(registry.registerIfAvailable(next, parked)).toBeUndefined();
		expect(registry.get("generation-Sub")).toBeUndefined();
	});

	it("global() rebinds to the current registry after a lone AgentRegistry reset so release still emits aborted", async () => {
		// A prior test file constructed the lifecycle global against registry A,
		// then reset only the registry — the global is now registry B. The stranded
		// manager (issue #11432) would run the terminal transition on the dead A
		// while consumers subscribe to B, so status_changed never arrives.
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
		const killed = deferred();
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

	it("adopt arms the TTL: an idle agent is parked — session disposed, ref + sessionFile retained", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("1-Sub", stub.session, "/tmp/1-Sub.jsonl");
		lifecycle.adopt("1-Sub", { idleTtlMs: TTL });

		vi.advanceTimersByTime(TTL);
		await flushAsync();

		const ref = registry.get("1-Sub");
		expect(stub.disposeCalls()).toBe(1);
		expect(ref?.status).toBe("parked");
		expect(ref?.session).toBeNull();
		expect(ref?.sessionFile).toBe("/tmp/1-Sub.jsonl");
		expect(lifecycle.has("1-Sub")).toBe(true);
	});

	it("running disarms the timer; returning to idle re-arms a fresh TTL", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("2-Sub", stub.session);
		lifecycle.adopt("2-Sub", { idleTtlMs: TTL });
		registry.setStatus("2-Sub", "running");

		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(registry.get("2-Sub")?.status).toBe("running");
		expect(registry.get("2-Sub")?.session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);

		registry.setStatus("2-Sub", "idle");
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("2-Sub")?.status).toBe("parked");
		expect(stub.disposeCalls()).toBe(1);
	});

	it("ensureLive revives a parked agent through its reviver and flips it back to idle", async () => {
		const revived = makeSessionStub();
		registry.register({
			id: "3-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/3-Sub.jsonl",
			status: "parked",
		});
		lifecycle.adopt("3-Sub", { idleTtlMs: 0, revive: async () => revived.session });

		const session = await lifecycle.ensureLive("3-Sub");

		expect(session).toBe(revived.session);
		const ref = registry.get("3-Sub");
		expect(ref?.status).toBe("idle");
		expect(ref?.session).toBe(revived.session);
		expect(ref?.sessionFile).toBe("/tmp/3-Sub.jsonl");
	});

	it("reclaimDeadCorpse frees a parked, session-less, unadopted id and refuses live/adopted refs (#8490)", async () => {
		// A corpse: registered running, then parked with no session and no adoption
		// (the isolated-run finalize / interrupted-construction outcome). It cannot
		// be revived and would otherwise poison its id for the process lifetime.
		const corpse = registry.register({
			id: "Corpse-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Corpse-Sub.jsonl",
			status: "running",
		});
		registry.setStatus("Corpse-Sub", "parked", corpse);
		await expect(lifecycle.ensureLive("Corpse-Sub")).rejects.toThrow(/parked and cannot be revived/);

		// A live ref is never reclaimed.
		const live = makeSessionStub();
		registry.register({
			id: "Live-Sub",
			displayName: "task",
			kind: "sub",
			session: live.session,
			status: "running",
		});
		expect(await lifecycle.reclaimDeadCorpse("Live-Sub", registry.get("Live-Sub")!)).toBe(false);
		expect(registry.get("Live-Sub")?.session).toBe(live.session);

		// An adopted (revivable) parked agent is never reclaimed.
		const adopted = registry.register({
			id: "Adopted-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Adopted-Sub.jsonl",
			status: "parked",
		});
		lifecycle.adopt("Adopted-Sub", { idleTtlMs: 0, revive: async () => makeSessionStub().session }, adopted);
		expect(await lifecycle.reclaimDeadCorpse("Adopted-Sub", adopted)).toBe(false);
		expect(registry.get("Adopted-Sub")).toBe(adopted);

		// A stale expected ref (points at a different agent) is never reclaimed.
		expect(await lifecycle.reclaimDeadCorpse("Corpse-Sub", adopted)).toBe(false);

		// The corpse is reclaimed, and its id becomes registerable again.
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
		const cold = registry.register({
			id: "Cold-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Cold-Sub.jsonl",
			status: "parked",
		});
		let factoryCalls = 0;
		lifecycle.setPersistedSubagentReviverFactory(
			async ref => {
				factoryCalls++;
				expect(ref).toBe(cold);
				return async () => revived.session;
			},
			() => 0,
		);

		expect(await lifecycle.reclaimDeadCorpse("Cold-Sub", cold)).toBe(false);
		expect(registry.get("Cold-Sub")).toBe(cold);
		expect(factoryCalls).toBe(1);

		// The preserved ref remains messageable through the normal cold-revive path.
		expect(await lifecycle.ensureLive("Cold-Sub")).toBe(revived.session);
		expect(registry.get("Cold-Sub")?.session).toBe(revived.session);
	});

	it("concurrent ensureLive calls during a slow revive coalesce into one reviver run", async () => {
		const gate = deferred();
		const revived = makeSessionStub();
		let reviverRuns = 0;
		registry.register({
			id: "4-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/4-Sub.jsonl",
			status: "parked",
		});
		lifecycle.adopt("4-Sub", {
			idleTtlMs: 0,
			revive: async () => {
				reviverRuns++;
				await gate.promise;
				return revived.session;
			},
		});

		const first = lifecycle.ensureLive("4-Sub");
		const second = lifecycle.ensureLive("4-Sub");
		gate.resolve();
		const [a, b] = await Promise.all([first, second]);

		expect(reviverRuns).toBe(1);
		expect(a).toBe(revived.session);
		expect(b).toBe(revived.session);
	});

	it("tombstoning a parked agent during revive prevents the stale session from attaching", async () => {
		const gate = deferred();
		const revived = makeSessionStub();
		const ref = registry.register({
			id: "Revive-Killed",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Revive-Killed.jsonl",
			status: "parked",
		});
		lifecycle.adopt(
			"Revive-Killed",
			{
				idleTtlMs: 0,
				revive: async () => {
					await gate.promise;
					return revived.session;
				},
			},
			ref,
		);

		const revival = lifecycle.ensureLive("Revive-Killed");
		expect(await lifecycle.release("Revive-Killed", ref, { tombstone: true })).toBe(true);
		expect(registry.get("Revive-Killed")).toMatchObject({ status: "aborted", session: null });

		gate.resolve();
		await expect(revival).rejects.toThrow(/became terminal/);
		expect(revived.disposeCalls()).toBe(1);
		expect(registry.get("Revive-Killed")).toMatchObject({ status: "aborted", session: null });
	});

	it("ensureLive on an unknown id throws and points at history://", async () => {
		await expect(lifecycle.ensureLive("9-Ghost")).rejects.toThrow(/history:\/\/9-Ghost/);
	});

	it("ensureLive on a parked agent without a reviver throws as not revivable", async () => {
		registry.register({ id: "5-Sub", displayName: "task", kind: "sub", session: null, status: "parked" });
		lifecycle.adopt("5-Sub", { idleTtlMs: 0 });

		await expect(lifecycle.ensureLive("5-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);
	});

	it("ensureLive cold-revives a parked ref via the persisted factory and rejoins the lifecycle", async () => {
		vi.useFakeTimers();
		const revived = makeSessionStub();
		// Restored from disk (hub scan / resume): parked with a sessionFile but NEVER adopted.
		registry.register({
			id: "6-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/6-Sub.jsonl",
			status: "parked",
		});
		let factoryCalls = 0;
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				factoryCalls++;
				return async () => revived.session;
			},
			() => TTL,
		);

		const session = await lifecycle.ensureLive("6-Sub");

		expect(factoryCalls).toBe(1);
		expect(session).toBe(revived.session);
		expect(registry.get("6-Sub")?.status).toBe("idle");
		expect(registry.get("6-Sub")?.session).toBe(revived.session);

		// Adopted on demand with the configured TTL: it re-parks like any idle subagent.
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("6-Sub")?.status).toBe("parked");
		expect(revived.disposeCalls()).toBe(1);
	});

	it("a persisted factory that declines leaves the parked ref transcript-only", async () => {
		registry.register({
			id: "7-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/7-Sub.jsonl",
			status: "parked",
		});
		lifecycle.setPersistedSubagentReviverFactory(
			async () => undefined,
			() => TTL,
		);

		await expect(lifecycle.ensureLive("7-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);
	});

	it("a failed cold revive is not sticky: the next ensureLive re-runs the factory", async () => {
		const revived = makeSessionStub();
		registry.register({
			id: "8-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/8-Sub.jsonl",
			status: "parked",
		});
		let factoryCalls = 0;
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				factoryCalls++;
				const failFirst = factoryCalls === 1;
				return async () => {
					if (failFirst) throw new Error("stale context");
					return revived.session;
				};
			},
			() => TTL,
		);

		await expect(lifecycle.ensureLive("8-Sub")).rejects.toThrow(/stale context/);
		expect(registry.get("8-Sub")?.status).toBe("parked");

		const session = await lifecycle.ensureLive("8-Sub");
		expect(factoryCalls).toBe(2);
		expect(session).toBe(revived.session);
		expect(registry.get("8-Sub")?.status).toBe("idle");
	});

	it("release disposes a live adopted agent, unregisters it, and leaves no pending park", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("6-Sub", stub.session);
		lifecycle.adopt("6-Sub", { idleTtlMs: TTL });

		await lifecycle.release("6-Sub");

		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("6-Sub")).toBeUndefined();
		expect(lifecycle.has("6-Sub")).toBe(false);

		// The disarmed timer must not fire a late park (which would double-dispose).
		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("6-Sub")).toBeUndefined();
	});

	it("keeps owned resources through parking and releases them with the agent", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		const releaseResource = vi.fn(async () => {});
		registerIdleSub("Owned-Sub", stub.session);
		lifecycle.adopt("Owned-Sub", { idleTtlMs: TTL, onRelease: releaseResource });

		vi.advanceTimersByTime(TTL);
		await flushAsync();

		expect(registry.get("Owned-Sub")?.status).toBe("parked");
		expect(stub.disposeCalls()).toBe(1);
		expect(releaseResource).not.toHaveBeenCalled();

		await lifecycle.release("Owned-Sub");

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

	it("hands a dropped agent's release hook to the live session that took its journal over", async () => {
		// A request for a parked agent whose journal a live session here writes under another id drops the parked
		// ref (#liveJournalTarget). What the hook removes (a temporary transcript) is that session's journal now.
		const releaseResource = vi.fn(async () => {});
		const parked = registerIdleSub("Parked-Sub", null, "/tmp/Shared-Journal.jsonl");
		lifecycle.adopt("Parked-Sub", { idleTtlMs: 0, onRelease: releaseResource }, parked);
		const live = makeSessionStub();
		const successor = registerIdleSub("Live-Successor", live.session, "/tmp/Shared-Journal.jsonl");

		expect(registry.unregister("Parked-Sub", parked)).toBe(true);
		expect(lifecycle.has("Parked-Sub")).toBe(false);
		expect(releaseResource).not.toHaveBeenCalled();

		expect(registry.unregister("Live-Successor", successor)).toBe(true);
		expect(releaseResource).toHaveBeenCalledTimes(1);
	});

	it("hands a released agent's hook to a live session under another id that writes its journal", async () => {
		const releaseResource = vi.fn(async () => {});
		const parked = registerIdleSub("Released-Parked-Sub", null, "/tmp/Released-Shared-Journal.jsonl");
		lifecycle.adopt("Released-Parked-Sub", { idleTtlMs: 0, onRelease: releaseResource }, parked);
		const live = makeSessionStub();
		const successor = registerIdleSub("Released-Live-Successor", live.session, "/tmp/Released-Shared-Journal.jsonl");

		expect(await lifecycle.release("Released-Parked-Sub", parked)).toBe(true);
		expect(releaseResource).not.toHaveBeenCalled();

		expect(registry.unregister("Released-Live-Successor", successor)).toBe(true);
		expect(releaseResource).toHaveBeenCalledTimes(1);
	});

	it("runs the release hook at once when it refuses the adoption", async () => {
		// The run that hands the hook over lets go of it from then on: a refusal that dropped it would leak what it holds.
		const unknown = vi.fn(async () => {});
		lifecycle.adopt("Never-Registered-Sub", { idleTtlMs: 0, onRelease: unknown });
		expect(unknown).toHaveBeenCalledTimes(1);

		const replaced = vi.fn(async () => {});
		const gone = registerIdleSub("Replaced-Sub", null);
		expect(registry.unregister("Replaced-Sub", gone)).toBe(true);
		registerIdleSub("Replaced-Sub", null);
		lifecycle.adopt("Replaced-Sub", { idleTtlMs: 0, onRelease: replaced }, gone);
		expect(replaced).toHaveBeenCalledTimes(1);
		expect(lifecycle.has("Replaced-Sub")).toBe(false);

		const main = vi.fn(async () => {});
		lifecycle.adopt(MAIN_AGENT_ID, { idleTtlMs: 0, onRelease: main });
		expect(main).toHaveBeenCalledTimes(1);
	});

	it("keeps both release hooks when the same agent is adopted twice", async () => {
		const first = vi.fn(async () => {});
		const second = vi.fn(async () => {});
		const ref = registerIdleSub("Twice-Adopted-Sub", null);
		lifecycle.adopt("Twice-Adopted-Sub", { idleTtlMs: 0, onRelease: first }, ref);
		lifecycle.adopt("Twice-Adopted-Sub", { idleTtlMs: 0, onRelease: second }, ref);
		// The same hook again runs once.
		lifecycle.adopt("Twice-Adopted-Sub", { idleTtlMs: 0, onRelease: second }, ref);

		expect(await lifecycle.release("Twice-Adopted-Sub")).toBe(true);
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(1);
	});

	it("runs every release hook of an agent adopted several times when one throws at once", async () => {
		const first = vi.fn(async () => {});
		const throwing = vi.fn((): Promise<void> => {
			throw new Error("released badly");
		});
		const third = vi.fn(async () => {});
		const ref = registerIdleSub("Throwing-Hook-Sub", null);
		for (const onRelease of [first, throwing, first, third]) {
			lifecycle.adopt("Throwing-Hook-Sub", { idleTtlMs: 0, onRelease }, ref);
		}

		expect(await lifecycle.release("Throwing-Hook-Sub")).toBe(true);
		expect(first).toHaveBeenCalledTimes(1);
		expect(throwing).toHaveBeenCalledTimes(1);
		expect(third).toHaveBeenCalledTimes(1);
	});

	it("runs every hook handed to a session that ends when one throws at once", async () => {
		const throwing = vi.fn((): Promise<void> => {
			throw new Error("released badly");
		});
		const after = vi.fn(async () => {});
		const first = registerIdleSub("Throwing-Origin-Sub", null, "/tmp/Throwing-Journal.jsonl");
		const second = registerIdleSub("After-Origin-Sub", null, "/tmp/Throwing-Journal.jsonl");
		lifecycle.adopt("Throwing-Origin-Sub", { idleTtlMs: 0, onRelease: throwing }, first);
		lifecycle.adopt("After-Origin-Sub", { idleTtlMs: 0, onRelease: after }, second);
		const live = makeSessionStub();
		const successor = registerIdleSub("Throwing-Successor", live.session, "/tmp/Throwing-Journal.jsonl");
		expect(registry.unregister("Throwing-Origin-Sub", first)).toBe(true);
		expect(registry.unregister("After-Origin-Sub", second)).toBe(true);
		expect(after).not.toHaveBeenCalled();

		expect(registry.unregister("Throwing-Successor", successor)).toBe(true);
		expect(throwing).toHaveBeenCalledTimes(1);
		expect(after).toHaveBeenCalledTimes(1);
	});

	it("runs a handed-over hook when the live session that kept it past the lifecycle's end goes", async () => {
		// The session the hook was handed to still runs when the lifecycle ends, so the hook stays with it. No
		// removal reaches the ended lifecycle, so the session's later end must still run it.
		const releaseResource = vi.fn(async () => {});
		const parked = registerIdleSub("Kept-Parked-Sub", null, "/tmp/Kept-Journal.jsonl");
		lifecycle.adopt("Kept-Parked-Sub", { idleTtlMs: 0, onRelease: releaseResource }, parked);
		const live = makeSessionStub();
		const successor = registerIdleSub("Kept-Live-Successor", live.session, "/tmp/Kept-Journal.jsonl");
		expect(registry.unregister("Kept-Parked-Sub", parked)).toBe(true);

		await lifecycle.dispose();
		expect(releaseResource).not.toHaveBeenCalled();

		expect(registry.unregister("Kept-Live-Successor", successor)).toBe(true);
		expect(releaseResource).toHaveBeenCalledTimes(1);
	});

	it("keeps a handed-over hook past the lifecycle's end for a live session that opened the journal after its successor was killed", async () => {
		const releaseResource = vi.fn(async () => {});
		const parked = registerIdleSub("Killed-Origin-Sub", null, "/tmp/Killed-Journal.jsonl");
		lifecycle.adopt("Killed-Origin-Sub", { idleTtlMs: 0, onRelease: releaseResource }, parked);
		const first = makeSessionStub();
		const recorded = registerIdleSub("Killed-Successor", first.session, "/tmp/Killed-Journal.jsonl");
		expect(registry.unregister("Killed-Origin-Sub", parked)).toBe(true);
		// The session the hook went to is killed: its row stays, aborted and detached.
		expect(registry.detachSession("Killed-Successor", recorded)).toBe(true);
		expect(registry.setStatus("Killed-Successor", "aborted", recorded)).toBe(true);
		const third = makeSessionStub();
		const writer = registerIdleSub("Third-Writer", third.session, "/tmp/Killed-Journal.jsonl");

		await lifecycle.dispose();
		expect(releaseResource).not.toHaveBeenCalled();

		expect(registry.unregister("Third-Writer", writer)).toBe(true);
		expect(releaseResource).toHaveBeenCalledTimes(1);
	});

	it("moves a handed-over hook to the reopened generation of its killed successor", async () => {
		const releaseResource = vi.fn(async () => {});
		const parked = registerIdleSub("Reopen-Origin-Sub", null, "/tmp/Reopen-Journal.jsonl");
		lifecycle.adopt("Reopen-Origin-Sub", { idleTtlMs: 0, onRelease: releaseResource }, parked);
		const live = makeSessionStub();
		const recorded = registerIdleSub("Reopened-Successor", live.session, "/tmp/Reopen-Journal.jsonl");
		expect(registry.unregister("Reopen-Origin-Sub", parked)).toBe(true);
		expect(registry.detachSession("Reopened-Successor", recorded)).toBe(true);
		expect(registry.setStatus("Reopened-Successor", "aborted", recorded)).toBe(true);

		const reopened = registry.reopen("Reopened-Successor", recorded);
		if (!reopened) throw new Error("Expected the killed successor to reopen");
		expect(releaseResource).not.toHaveBeenCalled();

		expect(registry.unregister("Reopened-Successor", reopened)).toBe(true);
		expect(releaseResource).toHaveBeenCalledTimes(1);
	});

	it("runs a hook kept past the lifecycle's end when the reopened generation of its killed session goes", async () => {
		// After the lifecycle's end the session holding the hook is killed and reopened: the reopen retires its ref
		// without a removal, and the new generation writes the journal on. The hook must follow it to its end.
		const releaseResource = vi.fn(async () => {});
		const parked = registerIdleSub("Late-Reopen-Origin", null, "/tmp/Late-Reopen-Journal.jsonl");
		lifecycle.adopt("Late-Reopen-Origin", { idleTtlMs: 0, onRelease: releaseResource }, parked);
		const live = makeSessionStub();
		const recorded = registerIdleSub("Late-Reopen-Successor", live.session, "/tmp/Late-Reopen-Journal.jsonl");
		expect(registry.unregister("Late-Reopen-Origin", parked)).toBe(true);
		await lifecycle.dispose();

		expect(registry.detachSession("Late-Reopen-Successor", recorded)).toBe(true);
		expect(registry.setStatus("Late-Reopen-Successor", "aborted", recorded)).toBe(true);
		const reopened = registry.reopen("Late-Reopen-Successor", recorded);
		if (!reopened) throw new Error("Expected the killed successor to reopen");
		expect(releaseResource).not.toHaveBeenCalled();

		expect(registry.unregister("Late-Reopen-Successor", reopened)).toBe(true);
		expect(releaseResource).toHaveBeenCalledTimes(1);
	});

	it.each([
		["while the lifecycle runs", false],
		["past the lifecycle's end", true],
	] as const)(
		"does not move a handed-over hook to a new ref of its killed session's id that writes another journal (%s)",
		async (_when, ended) => {
			// The new ref retires the killed one, so nothing writes the hook's journal any more: the hook runs then,
			// not when the unrelated new ref goes.
			const releaseResource = vi.fn(async () => {});
			const parked = registerIdleSub("Other-Journal-Origin", null, "/tmp/Other-Journal-Kept.jsonl");
			lifecycle.adopt("Other-Journal-Origin", { idleTtlMs: 0, onRelease: releaseResource }, parked);
			const live = makeSessionStub();
			const recorded = registerIdleSub("Other-Journal-Successor", live.session, "/tmp/Other-Journal-Kept.jsonl");
			expect(registry.unregister("Other-Journal-Origin", parked)).toBe(true);
			if (ended) await lifecycle.dispose();
			expect(registry.detachSession("Other-Journal-Successor", recorded)).toBe(true);
			expect(registry.setStatus("Other-Journal-Successor", "aborted", recorded)).toBe(true);
			expect(releaseResource).not.toHaveBeenCalled();

			const unrelated = registerIdleSub("Other-Journal-Successor", null, "/tmp/Other-Journal-Unrelated.jsonl");
			expect(releaseResource).toHaveBeenCalledTimes(1);

			expect(registry.unregister("Other-Journal-Successor", unrelated)).toBe(true);
			expect(releaseResource).toHaveBeenCalledTimes(1);
		},
	);

	it("keeps the release hook when a dead thread's warm reviver is dropped, through cold revival", async () => {
		const manager = new AgentLifecycleManager(registry);
		const warm = makeSessionStub();
		const revived = makeSessionStub();
		const releaseWorkspace = vi.fn(async () => {});
		const warmReviver = async () => warm.session;
		const ref = registerIdleSub("Iso-Sub", warm.session);
		manager.adopt("Iso-Sub", { idleTtlMs: 0, revive: warmReviver, onRelease: releaseWorkspace }, ref);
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
		expect(releaseWorkspace).toHaveBeenCalledTimes(1);
	});

	it("does not let one stuck adopted agent block sibling disposal", async () => {
		const gate = deferred();
		const stuck = makeSessionStub(() => gate.promise);
		const sibling = makeSessionStub();
		registerIdleSub("stuck-Sub", stuck.session);
		registerIdleSub("sibling-Sub", sibling.session);
		lifecycle.adopt("stuck-Sub", { idleTtlMs: TTL });
		lifecycle.adopt("sibling-Sub", { idleTtlMs: TTL });

		await lifecycle.dispose({ deadlineAt: Date.now() });

		expect(stuck.disposeCalls()).toBe(1);
		expect(sibling.disposeCalls()).toBe(1);
		gate.resolve();
		await flushAsync();
	});

	it("releases only the agents under an ancestor and goes on managing the rest", async () => {
		// If this regresses, a helper session's end (a `/security` scan) releases agents it did not spawn, keeps its own
		// subagents' subagents alive, or tears down the lifecycle the host session owns.
		const child = makeSessionStub();
		const grandchild = makeSessionStub();
		const hostSub = makeSessionStub();
		registry.register({ id: "Helper", displayName: "helper", kind: "main", session: null, status: "running" });
		for (const [id, parentId, stub] of [
			["Helper-Child", "Helper", child],
			["Helper-Grandchild", "Helper-Child", grandchild],
			["Host-Sub", MAIN_AGENT_ID, hostSub],
		] as const) {
			registry.register({ id, displayName: "task", kind: "sub", parentId, session: stub.session, status: "idle" });
			lifecycle.adopt(id, { idleTtlMs: 0 });
		}

		await lifecycle.releaseUnder("Helper", { ownedJobsEnd: "stop" });

		expect([child.disposeCalls(), grandchild.disposeCalls(), hostSub.disposeCalls()]).toEqual([1, 1, 0]);
		expect(registry.get("Helper-Child")).toBeUndefined();
		expect(registry.get("Helper-Grandchild")).toBeUndefined();
		expect(lifecycle.has("Host-Sub")).toBe(true);
		expect(AgentLifecycleManager.global()).toBe(lifecycle);
	});

	for (const { start, name } of [
		{ start: "during", name: "a revive that starts while the agent's release waits in its release hook" },
		{ start: "before", name: "a revive whose factory returns while the agent's release waits in its release hook" },
	] as const) {
		it(`${name} does not bring the agent back live`, async () => {
			// If this regresses, an agent revived (a message, an Agent Hub focus) while its release still waits on its
			// release hook (a workspace cleanup) is adopted and gets a live session that the release never disposes:
			// a live agent nothing owns any more.
			const releaseGate = deferred();
			const factoryGate = deferred();
			const revived = makeSessionStub();
			let built = 0;
			const ref = registerIdleSub("Releasing-Sub", null);
			registry.setStatus("Releasing-Sub", "parked", ref);
			lifecycle.adopt("Releasing-Sub", { idleTtlMs: 0, onRelease: () => releaseGate.promise }, ref);
			lifecycle.setPersistedSubagentReviverFactory(
				async () => {
					await factoryGate.promise;
					return async () => {
						built++;
						return revived.session;
					};
				},
				() => 0,
			);
			const revive = () =>
				lifecycle.ensureLive("Releasing-Sub").then(
					() => "revived",
					() => "refused",
				);

			const early = start === "before" ? revive() : undefined;
			await flushAsync(); // an early revive waits in the factory
			const releasing = lifecycle.release("Releasing-Sub");
			await flushAsync(); // the release waits in its hook
			const revival = early ?? revive();
			factoryGate.resolve();
			// The revive settles while the release still waits.
			const outcome = await revival;
			releaseGate.resolve();
			await releasing;

			expect(outcome).toBe("refused");
			// Every session the revive built is disposed: none is left live.
			expect(revived.disposeCalls()).toBe(built);
			expect(lifecycle.has("Releasing-Sub")).toBe(false);
			expect(registry.get("Releasing-Sub")).toBeUndefined();
		});
	}

	it("a kill that completes while a cold revive is prepared leaves the agent unadopted and its release hook run once", async () => {
		// If this regresses, an agent killed while a message revives it stays adopted after the revive fails: a later
		// release (the session's end, a helper's end) runs its release hook (a workspace cleanup) a second time.
		using tempDir = TempDir.createSync("@omp-lifecycle-kill-prepare-");
		const sessionFile = path.join(tempDir.path(), "Killed-Preparing.jsonl");
		await Bun.write(sessionFile, "");
		const factoryGate = deferred();
		const releaseWorkspace = vi.fn(async () => {});
		const ref = registerIdleSub("Killed-Preparing", null, sessionFile);
		registry.setStatus("Killed-Preparing", "parked", ref);
		lifecycle.adopt("Killed-Preparing", { idleTtlMs: 0, onRelease: releaseWorkspace }, ref);
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				await factoryGate.promise;
				return async () => makeSessionStub().session;
			},
			() => 0,
		);

		const revival = lifecycle.ensureLive("Killed-Preparing").then(
			() => "revived",
			() => "refused",
		);
		await flushAsync(); // the revive waits in the persisted factory
		expect(await lifecycle.release("Killed-Preparing", ref, { tombstone: true })).toBe(true);
		factoryGate.resolve();

		expect(await revival).toBe("refused");
		expect(lifecycle.has("Killed-Preparing")).toBe(false);
		await lifecycle.dispose();
		expect(releaseWorkspace).toHaveBeenCalledTimes(1);
	});

	it("a delayed release cannot remove or mutate a replacement ref with the same id", async () => {
		const gate = deferred();
		const oldSession = makeSessionStub(() => gate.promise);
		const oldRef = registerIdleSub("cas-Sub", oldSession.session);
		lifecycle.adopt("cas-Sub", { idleTtlMs: 0 }, oldRef);
		const releasing = lifecycle.release("cas-Sub", oldRef);
		await flushAsync();
		expect(oldSession.disposeCalls()).toBe(1);

		const replacementSession = makeSessionStub();
		const replacement = registerIdleSub("cas-Sub", replacementSession.session, "/tmp/replacement.jsonl");
		lifecycle.adopt("cas-Sub", { idleTtlMs: 0 }, replacement);
		expect(registry.setStatus("cas-Sub", "aborted", oldRef)).toBe(false);
		expect(registry.detachSession("cas-Sub", oldRef)).toBe(false);
		expect(registry.unregister("cas-Sub", oldRef)).toBe(false);

		gate.resolve();
		await releasing;

		expect(registry.get("cas-Sub")).toBe(replacement);
		expect(replacement.status).toBe("idle");
		expect(replacement.session).toBe(replacementSession.session);
		expect(replacementSession.disposeCalls()).toBe(0);
		expect(lifecycle.has("cas-Sub", replacement)).toBe(true);
	});

	it("settles a wait for an agent's release only once the last of two overlapping releases of it is over", async () => {
		// If this regresses, of two overlapping releases of an agent, a kill's, which took no adoption and ends first,
		// settles the wait for the agent's release while the other (an ACP close's, which took the adoption) still waits
		// in the release hook: an isolated run's end that waits for the release then finds no hook called, takes the
		// cleanup over and removes the worktree whose changes that hook was to capture.
		const hookGate = deferred();
		let hookCalls = 0;
		const stub = makeSessionStub();
		const ref = registerIdleSub("Overlap-Sub", stub.session, null);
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

		// The close's release takes the adoption and, once it has disposed the session, waits in the hook.
		const closing = lifecycle.release("Overlap-Sub");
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
	});

	it("reads an agent's release as in flight after the released session's dispose unregistered the agent", async () => {
		// If this regresses, a release whose session's dispose unregisters the agent (a subagent session's own dispose
		// does, through unregisterUnlessParked) reads as over while it still waits in the release hook: an isolated run's
		// end in that window finds no release in flight, takes the cleanup over and removes the worktree whose changes
		// the hook was to capture.
		const hookGate = deferred();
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

	it("adopt(Main) is a no-op: Main is never adopted or parked", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: stub.session,
			status: "idle",
		});
		lifecycle.adopt(MAIN_AGENT_ID, { idleTtlMs: TTL });

		expect(lifecycle.has(MAIN_AGENT_ID)).toBe(false);
		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(registry.get(MAIN_AGENT_ID)?.status).toBe("idle");
		expect(registry.get(MAIN_AGENT_ID)?.session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);
	});

	it("isParking is true while park is in flight; session is detached before dispose", async () => {
		const gate = deferred();
		const stub = makeSessionStub(() => gate.promise);
		registerIdleSub("7-Sub", stub.session);
		lifecycle.adopt("7-Sub", { idleTtlMs: 0 });

		// park() registers the in-flight entry synchronously, then yields a
		// cancel window before detach. During dispose we hold the gate open.
		const parking = lifecycle.park("7-Sub");

		expect(lifecycle.isParking("7-Sub")).toBe(true);
		expect(registry.get("7-Sub")?.status).toBe("idle"); // cancel window not yet elapsed
		expect(registry.get("7-Sub")?.session).toBe(stub.session);

		// Cancel window + detach + start dispose.
		await Promise.resolve();
		await Promise.resolve();

		expect(stub.disposeCalls()).toBe(1);
		expect(lifecycle.isParking("7-Sub")).toBe(true);
		// Detach + parked happen BEFORE dispose resolves — callers never see a
		// dying session attached to an idle ref.
		expect(registry.get("7-Sub")?.status).toBe("parked");
		expect(registry.get("7-Sub")?.session).toBeNull();

		gate.resolve();
		await parking;

		expect(lifecycle.isParking("7-Sub")).toBe(false);
		expect(registry.get("7-Sub")?.status).toBe("parked");
		expect(registry.get("7-Sub")?.session).toBeNull();
	});

	it("ensureLive during pre-detach park cancels park and keeps the live session", async () => {
		const gate = deferred();
		const stub = makeSessionStub(() => gate.promise);
		registerIdleSub("Race-Keep", stub.session, "/tmp/Race-Keep.jsonl");
		lifecycle.adopt("Race-Keep", { idleTtlMs: 0 });

		const parking = lifecycle.park("Race-Keep");
		// Same tick as park start: cancel window is still open.
		const live = lifecycle.ensureLive("Race-Keep");

		const session = await live;
		await parking;

		expect(session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);
		expect(lifecycle.isParking("Race-Keep")).toBe(false);
		expect(registry.get("Race-Keep")?.status).toBe("idle");
		expect(registry.get("Race-Keep")?.session).toBe(stub.session);
	});

	it("ensureLive while a release disposes the session of the park it cancelled does not get that session", async () => {
		// If this regresses, a message to an agent whose release (a helper's end, the session's teardown) cancelled its
		// idle park is delivered into the session that release is disposing, and is lost with it.
		const disposeGate = deferred();
		const stub = makeSessionStub(() => disposeGate.promise);
		registerIdleSub("Released-Parking", stub.session);
		lifecycle.adopt("Released-Parking", { idleTtlMs: 0 });

		// Same tick: the release cancels the park before it detaches, then disposes the session slowly.
		const parking = lifecycle.park("Released-Parking");
		const releasing = lifecycle.release("Released-Parking");
		const handedOut = await lifecycle.ensureLive("Released-Parking").catch(() => undefined);
		disposeGate.resolve();
		await Promise.all([parking, releasing]);

		expect(handedOut).toBeUndefined();
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Released-Parking")).toBeUndefined();
	});

	it("ensureLive after park detaches waits for dispose then revives once", async () => {
		const gate = deferred();
		const stub = makeSessionStub(() => gate.promise);
		const revived = makeSessionStub();
		let reviverRuns = 0;
		registerIdleSub("Race-Revive", stub.session, "/tmp/Race-Revive.jsonl");
		lifecycle.adopt("Race-Revive", {
			idleTtlMs: 0,
			revive: async () => {
				reviverRuns++;
				return revived.session;
			},
		});

		const parking = lifecycle.park("Race-Revive");
		// Let park pass the cancel window and detach before ensureLive.
		await Promise.resolve();
		await Promise.resolve();
		expect(registry.get("Race-Revive")?.status).toBe("parked");
		expect(registry.get("Race-Revive")?.session).toBeNull();
		expect(stub.disposeCalls()).toBe(1);

		const first = lifecycle.ensureLive("Race-Revive");
		const second = lifecycle.ensureLive("Race-Revive");

		// ensureLive is blocked on park until dispose finishes — never hands out
		// the dying session.
		let firstSettled = false;
		void first.then(() => {
			firstSettled = true;
		});
		await flushAsync();
		expect(firstSettled).toBe(false);
		expect(reviverRuns).toBe(0);

		gate.resolve();
		const [a, b] = await Promise.all([first, second, parking]);

		expect(reviverRuns).toBe(1);
		expect(a).toBe(revived.session);
		expect(b).toBe(revived.session);
		expect(registry.get("Race-Revive")?.status).toBe("idle");
		expect(registry.get("Race-Revive")?.session).toBe(revived.session);
		expect(stub.disposeCalls()).toBe(1);
	});

	it("concurrent park calls coalesce into one dispose", async () => {
		const stub = makeSessionStub();
		registerIdleSub("Race-ParkOnce", stub.session);
		lifecycle.adopt("Race-ParkOnce", { idleTtlMs: 0 });

		const a = lifecycle.park("Race-ParkOnce");
		const b = lifecycle.park("Race-ParkOnce");
		await Promise.all([a, b]);

		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Race-ParkOnce")?.status).toBe("parked");
		expect(registry.get("Race-ParkOnce")?.session).toBeNull();
	});

	it("dispose failure still leaves the agent parked and detached", async () => {
		const stub = makeSessionStub(async () => {
			throw new Error("dispose blew up");
		});
		registerIdleSub("Park-FailDispose", stub.session, "/tmp/Park-FailDispose.jsonl");
		lifecycle.adopt("Park-FailDispose", {
			idleTtlMs: 0,
			revive: async () => makeSessionStub().session,
		});

		await lifecycle.park("Park-FailDispose");

		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Park-FailDispose")?.status).toBe("parked");
		expect(registry.get("Park-FailDispose")?.session).toBeNull();
		expect(lifecycle.isParking("Park-FailDispose")).toBe(false);

		// Still revivable after a failed dispose.
		const session = await lifecycle.ensureLive("Park-FailDispose");
		expect(session).toBeTruthy();
		expect(registry.get("Park-FailDispose")?.status).toBe("idle");
	});

	it("revive failure leaves the agent parked without a live session", async () => {
		const gate = deferred();
		const stub = makeSessionStub(() => gate.promise);
		registerIdleSub("Park-FailRevive", stub.session, "/tmp/Park-FailRevive.jsonl");
		lifecycle.adopt("Park-FailRevive", {
			idleTtlMs: 0,
			revive: async () => {
				throw new Error("revive blew up");
			},
		});

		const parking = lifecycle.park("Park-FailRevive");
		await Promise.resolve();
		await Promise.resolve();
		const ensure = lifecycle.ensureLive("Park-FailRevive");
		gate.resolve();
		await parking;

		await expect(ensure).rejects.toThrow(/revive blew up/);
		expect(registry.get("Park-FailRevive")?.status).toBe("parked");
		expect(registry.get("Park-FailRevive")?.session).toBeNull();
		expect(lifecycle.has("Park-FailRevive")).toBe(true);
	});

	it("cancelled park re-arms the idle TTL so a later park still fires", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("Park-Rearm", stub.session, "/tmp/Park-Rearm.jsonl");
		lifecycle.adopt("Park-Rearm", { idleTtlMs: TTL });

		// Force an early park, then cancel it via ensureLive.
		const parking = lifecycle.park("Park-Rearm");
		const kept = await lifecycle.ensureLive("Park-Rearm");
		await parking;
		expect(kept).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);
		expect(registry.get("Park-Rearm")?.status).toBe("idle");

		// Fresh TTL from the cancel path.
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Park-Rearm")?.status).toBe("parked");
		expect(stub.disposeCalls()).toBe(1);
	});

	it("idleTtlMs <= 0 adopts without a timer: the agent never parks", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("8-Sub", stub.session);
		lifecycle.adopt("8-Sub", { idleTtlMs: 0 });

		vi.advanceTimersByTime(60_000);
		await flushAsync();
		const ref = registry.get("8-Sub");
		expect(ref?.status).toBe("idle");
		expect(ref?.session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);
		expect(lifecycle.has("8-Sub")).toBe(true);
	});

	it("tombstone release keeps a killed ref as terminal `aborted` so a persisted-subagent rescan cannot resurrect it as parked", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-tombstone-");
		const rootSessionFile = path.join(tempDir.path(), "main.jsonl");
		const workerId = "Killed-Sub";
		const workerSessionFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
		await Bun.write(rootSessionFile, "");
		await Bun.write(workerSessionFile, "");

		// Mirror the real wrapped session dispose (createAgentSession's
		// `unregisterUnlessParked`): disposing a live session unregisters the ref
		// unless it is already terminal (parked/aborted). This is what defeated the
		// naive fix — the ref must be marked `aborted` *before* dispose runs.
		let disposeCalls = 0;
		const session = {
			dispose: async () => {
				disposeCalls++;
				const live = registry.get(workerId);
				if (live && live.status !== "parked" && live.status !== "aborted") {
					registry.unregister(workerId, live);
				}
			},
		} as unknown as AgentSession;
		const ref = registry.register({
			id: workerId,
			displayName: "task",
			kind: "sub",
			session,
			sessionFile: workerSessionFile,
			status: "running",
		});

		expect(await lifecycle.release(workerId, ref, { tombstone: true })).toBe(true);
		// The kill disposes the live session but keeps the ref registered as a
		// terminal, hard-killed row (session detached) instead of removing it.
		expect(disposeCalls).toBe(1);
		expect(registry.get(workerId)?.status).toBe("aborted");
		expect(registry.get(workerId)?.session).toBeNull();
		// Without a reviver the kill stands: ensureLive must not hand back the
		// disposed session (the ref carries session === null).
		await expect(lifecycle.ensureLive(workerId)).rejects.toThrow(/was killed/);

		// Reopening after the original registry is gone must preserve the terminal
		// decision from the sidecar, not infer a fresh parked agent from the JSONL.
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(true);
		const restoredRegistry = new AgentRegistry();
		await registerPersistedSubagents(restoredRegistry, rootSessionFile);
		expect(restoredRegistry.get(workerId)?.status).toBe("aborted");
	});

	it("ensureLive revives a killed agent from its transcript as a fresh generation", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-reopen-");
		const rootSessionFile = path.join(tempDir.path(), "main.jsonl");
		const workerId = "Reopen-Sub";
		const workerSessionFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
		await Bun.write(rootSessionFile, "");
		await Bun.write(
			workerSessionFile,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: workerId,
					timestamp: "2026-08-13T17:14:48.000Z",
					cwd: "/tmp",
				}),
				JSON.stringify({
					type: "session_init",
					id: "si",
					parentId: null,
					timestamp: "2026-08-13T17:14:48.000Z",
					systemPrompt: "system",
					task: "work",
					tools: ["read"],
				}),
			].join("\n"),
		);
		const killed = registry.register({
			id: workerId,
			displayName: "task",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: makeSessionStub().session,
			sessionFile: workerSessionFile,
			status: "running",
		});
		expect(await lifecycle.release(workerId, killed, { tombstone: true })).toBe(true);
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(true);

		const revived = makeSessionStub();
		let reviverRuns = 0;
		lifecycle.setPersistedSubagentReviverFactory(
			async () => async () => {
				reviverRuns++;
				return revived.session;
			},
			() => 0,
		);

		// Concurrent sends to the killed agent share one reopen and one revive.
		const [a, b] = await Promise.all([lifecycle.ensureLive(workerId), lifecycle.ensureLive(workerId)]);

		expect(reviverRuns).toBe(1);
		expect(a).toBe(revived.session);
		expect(b).toBe(revived.session);
		const live = registry.get(workerId);
		expect(live).not.toBe(killed);
		expect(live).toMatchObject({ status: "idle", session: revived.session, parentId: MAIN_AGENT_ID });
		// The killed generation stays fenced off from delayed work.
		expect(registry.setStatus(workerId, "running", killed)).toBe(false);
		// The kill marker is gone, so a restart lists the agent as parked again.
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		const restoredRegistry = new AgentRegistry();
		await registerPersistedSubagents(restoredRegistry, rootSessionFile);
		expect(restoredRegistry.get(workerId)?.status).toBe("parked");
	});

	it("a killed agent reopened as its helper ends does not come back live", async () => {
		// If this regresses, a message that reopens a killed subagent of a helper session (a `/security` scan) brings
		// it back live after the helper's end: the end came between the reopen and its revive and found neither.
		using tempDir = TempDir.createSync("@omp-lifecycle-reopen-release-");
		const sessionFile = path.join(tempDir.path(), "Helper-Killed.jsonl");
		await Bun.write(sessionFile, "");
		registry.register({ id: "Helper", displayName: "helper", kind: "main", session: null, status: "running" });
		const killed = registry.register({
			id: "Helper-Killed",
			displayName: "task",
			kind: "sub",
			parentId: "Helper",
			session: makeSessionStub().session,
			sessionFile,
			status: "running",
		});
		expect(await lifecycle.release("Helper-Killed", killed, { tombstone: true })).toBe(true);
		const revived = makeSessionStub();
		const helperEnds: Promise<void>[] = [];
		lifecycle.setPersistedSubagentReviverFactory(
			async ref => {
				// The reopened generation's revive starts, before ensureLive tracks it: the helper ends now.
				if (ref !== killed) helperEnds.push(lifecycle.releaseUnder("Helper", { ownedJobsEnd: "stop" }));
				return async () => revived.session;
			},
			() => 0,
		);

		const outcome = await lifecycle.ensureLive("Helper-Killed").then(
			() => "revived",
			() => "refused",
		);
		await Promise.all(helperEnds);

		expect(outcome).toBe("refused");
		expect(registry.get("Helper-Killed")).toBeUndefined();
		expect(lifecycle.has("Helper-Killed")).toBe(false);
	});

	it("a killed transcript no reviver can rebuild stays killed", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-reopen-refused-");
		const workerSessionFile = path.join(tempDir.path(), "Refused-Sub.jsonl");
		await Bun.write(workerSessionFile, "");
		const killed = registry.register({
			id: "Refused-Sub",
			displayName: "task",
			kind: "sub",
			session: makeSessionStub().session,
			sessionFile: workerSessionFile,
			status: "running",
		});
		expect(await lifecycle.release("Refused-Sub", killed, { tombstone: true })).toBe(true);
		lifecycle.setPersistedSubagentReviverFactory(
			async () => undefined,
			() => 0,
		);

		await expect(lifecycle.ensureLive("Refused-Sub")).rejects.toThrow(/cannot be resumed/);
		expect(registry.get("Refused-Sub")).toBe(killed);
		expect(killed.status).toBe("aborted");
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(true);
	});

	it("ensureLive reopens a killed or aborted agent through a call-scoped reviver when no global factory is set", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-reopen-scoped-");
		// ACP installs no global factory; its sessions pass their own reviver per call.
		const killedFile = path.join(tempDir.path(), "Scoped-Killed.jsonl");
		const abortedFile = path.join(tempDir.path(), "Scoped-Aborted.jsonl");
		await Bun.write(killedFile, "");
		await Bun.write(abortedFile, "");
		const killed = registry.register({
			id: "Scoped-Killed",
			displayName: "task",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: makeSessionStub().session,
			sessionFile: killedFile,
			status: "running",
		});
		expect(await lifecycle.release("Scoped-Killed", killed, { tombstone: true })).toBe(true);
		// An aborted row with no kill marker, as a persisted scan or a hard-aborted run leaves it.
		const aborted = registry.register({
			id: "Scoped-Aborted",
			displayName: "task",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: abortedFile,
			status: "aborted",
		});

		const factoryCalls: string[] = [];
		const revived = new Map<string, AgentSession>();
		const reviverFactory: PersistedSubagentReviverFactory = async ref => {
			factoryCalls.push(ref.id);
			return async () => {
				const session = makeSessionStub().session;
				revived.set(ref.id, session);
				return session;
			};
		};

		for (const [id, terminal] of [
			["Scoped-Killed", killed],
			["Scoped-Aborted", aborted],
		] as const) {
			const session = await lifecycle.ensureLive(id, { reviverFactory, idleTtlMs: 0 });
			expect(session).toBe(revived.get(id)!);
			const live = registry.get(id);
			expect(live).not.toBe(terminal);
			expect(live).toMatchObject({ status: "idle", session });
		}
		// The reopen probe and the cold revive both used the call-scoped reviver.
		expect(factoryCalls).toEqual(["Scoped-Killed", "Scoped-Killed", "Scoped-Aborted", "Scoped-Aborted"]);
		expect(await Bun.file(`${killedFile}.tombstone`).exists()).toBe(false);

		// The call-scoped reviver is never kept on the manager.
		const otherFile = path.join(tempDir.path(), "Scoped-Other.jsonl");
		await Bun.write(otherFile, "");
		registry.register({
			id: "Scoped-Other",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: otherFile,
			status: "aborted",
		});
		await expect(lifecycle.ensureLive("Scoped-Other")).rejects.toThrow(/cannot be revived.*no reviver registered/);
	});

	it("publishes an aborted status only after the session is detached", async () => {
		const stub = makeSessionStub();
		const ref = registry.register({
			id: "Published-Aborted",
			displayName: "task",
			kind: "sub",
			session: stub.session,
			sessionFile: null,
			status: "running",
		});
		let observed: { status: string; session: AgentSessionHandle | null } | undefined;
		const unsubscribe = registry.onChange(event => {
			if (event.type === "status_changed" && event.ref.id === ref.id) {
				observed = { status: event.ref.status, session: event.ref.session };
			}
		});

		await lifecycle.release(ref.id, ref, { tombstone: true });
		unsubscribe();

		expect(observed).toEqual({ status: "aborted", session: null });
	});

	it("tombstone release survives the dispose-path unregister racing the sidecar write (#10531)", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-tombstone-race-");
		const workerId = "Raced-Sub";
		const workerSessionFile = path.join(tempDir.path(), `${workerId}.jsonl`);
		await Bun.write(workerSessionFile, "");

		let disposeCalls = 0;
		const session = {
			dispose: async () => {
				disposeCalls++;
			},
		} as unknown as AgentSession;
		const ref = registry.register({
			id: workerId,
			displayName: "task",
			kind: "sub",
			session,
			sessionFile: workerSessionFile,
			status: "running",
		});

		// The dying subagent's own dispose finally-block runs unregisterUnlessParked
		// (sdk.ts) on a separate async chain. Fire it during the sidecar write await —
		// the exact window the reporter observed — mirroring its real bail-out guard:
		// spare a ref only when it is already parked, or aborted AND detached.
		const disposePathUnregister = () => {
			const cur = registry.get(workerId);
			if (!cur) return;
			if (cur.status === "parked" || (cur.status === "aborted" && !cur.session)) return;
			registry.unregister(workerId, cur);
		};
		let injected = false;
		vi.spyOn(fsp, "writeFile").mockImplementation((async (target: string) => {
			if (!injected && target.endsWith(".tombstone")) {
				injected = true;
				disposePathUnregister();
				await Bun.write(target, "");
			}
		}) as typeof fsp.writeFile);

		expect(await lifecycle.release(workerId, ref, { tombstone: true })).toBe(true);
		expect(injected).toBe(true);
		// The terminal transition ran before the await, so the racing unregister
		// saw an aborted, detached ref and bailed: the row survives as `aborted`
		// instead of vanishing from the registry.
		expect(registry.get(workerId)?.status).toBe("aborted");
		expect(registry.get(workerId)?.session).toBeNull();
		expect(disposeCalls).toBe(1);
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(true);
	});

	it("tombstone release disposes the detached session when sidecar persistence fails", async () => {
		const stub = makeSessionStub();
		const ref = registry.register({
			id: "Persist-Failure",
			displayName: "task",
			kind: "sub",
			session: stub.session,
			sessionFile: "/tmp/Persist-Failure.jsonl",
			status: "running",
		});
		const failure = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		vi.spyOn(fsp, "writeFile").mockRejectedValueOnce(failure);

		await expect(lifecycle.release("Persist-Failure", ref, { tombstone: true })).rejects.toBe(failure);

		// Persistence still surfaces to the caller, but the detached session cannot
		// leak its MCP, kernel, browser, or nested-job resources.
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Persist-Failure")).toMatchObject({ status: "aborted", session: null });
	});

	it("a cold revive whose factory resolves after dispose rejects without adopting or arming a TTL", async () => {
		vi.useFakeTimers();
		const gate = deferred();
		const revived = makeSessionStub();
		let reviverRuns = 0;
		// Restored-from-disk parked ref: never adopted, so dispose() does not track it.
		registry.register({
			id: "Cold-DisposeRace",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Cold-DisposeRace.jsonl",
			status: "parked",
		});
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				await gate.promise;
				return async () => {
					reviverRuns++;
					return revived.session;
				};
			},
			() => TTL,
		);

		const revival = lifecycle.ensureLive("Cold-DisposeRace");
		await flushAsync(); // reach the factory await
		await lifecycle.dispose({ deadlineAt: Date.now() }); // teardown while the factory is in flight
		gate.resolve(); // factory completes for a superseded owner

		await expect(revival).rejects.toThrow(/disposed/);
		// Rejected before the reviver ran: no session was ever created.
		expect(reviverRuns).toBe(0);
		expect(revived.disposeCalls()).toBe(0);
		// No adoption, no live session, no armed TTL that could fire a late park.
		expect(lifecycle.has("Cold-DisposeRace")).toBe(false);
		expect(registry.get("Cold-DisposeRace")?.session ?? null).toBeNull();
		expect(registry.get("Cold-DisposeRace")?.status).not.toBe("idle");
		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(revived.disposeCalls()).toBe(0);
	});

	it("a cold revive whose session resolves after dispose disposes that session and rejects", async () => {
		const gate = deferred();
		const revived = makeSessionStub();
		registry.register({
			id: "Cold-SessionRace",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Cold-SessionRace.jsonl",
			status: "parked",
		});
		// Factory resolves immediately (cold-adopts), but the reviver — which builds
		// the live session — is held open across dispose().
		lifecycle.setPersistedSubagentReviverFactory(
			async () => async () => {
				await gate.promise;
				return revived.session;
			},
			() => TTL,
		);

		const revival = lifecycle.ensureLive("Cold-SessionRace");
		await flushAsync(); // reach the reviver await
		await lifecycle.dispose({ deadlineAt: Date.now() }); // teardown while the reviver is in flight
		gate.resolve(); // reviver hands back a live session for a disposed owner

		await expect(revival).rejects.toThrow(/disposed/);
		expect(revived.disposeCalls()).toBe(1);
		expect(lifecycle.has("Cold-SessionRace")).toBe(false);
		expect(registry.get("Cold-SessionRace")?.session ?? null).toBeNull();
	});

	it("a new top-level owner can cold-revive after the previous global lifecycle was disposed", async () => {
		await lifecycle.dispose({ deadlineAt: Date.now() });
		const revived = makeSessionStub();
		registry.register({
			id: "Next-Owner",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Next-Owner.jsonl",
			status: "parked",
		});

		const nextLifecycle = AgentLifecycleManager.global();
		nextLifecycle.setPersistedSubagentReviverFactory(
			async () => async () => revived.session,
			() => 0,
		);

		await expect(nextLifecycle.ensureLive("Next-Owner")).resolves.toBe(revived.session);
		expect(registry.get("Next-Owner")).toMatchObject({ status: "idle", session: revived.session });
		expect(revived.disposeCalls()).toBe(0);
	});
});
