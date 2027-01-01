/**
 * The idle-park timer of an adopted agent keeps nothing of the context that set the agent idle, and the park it starts
 * logs under the parked agent's own session id (registry/agent-lifecycle.ts). An agent log context shaped as
 * agent-session.ts makes it, whose sessionId getter closes over its owner, stands for the context that set the agent
 * idle or adopted it.
 *
 * Real timers, on purpose: a collection clears a weak reference only after the current task ends (`helpers/gc`).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { logger } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";
import { createSessionDefaults } from "./helpers/session-defaults";

const AGENT_ID = "IdleSub";
const PARENT_ID = "Main";
const IDLE_TTL_MS = 60 * 60_000;
const KEPT_READ_MS = 2_000;
const CONTROL_RECORD = "finished-subagent-idle-timer: a record inside a log context";
const DISPOSE_FAILED = "AgentLifecycleManager.park: session dispose failed";
const PARKED_JOURNAL = "parked-journal";
const ADOPTER_JOURNAL = "adopting-journal";

const NOOP = (): void => {};
const control: { timer?: NodeJS.Timeout } = {};

function armControlTimer(): void {
	clearTimeout(control.timer);
	control.timer = setTimeout(NOOP, IDLE_TTL_MS);
	control.timer.unref?.();
}

function clearControlTimer(): void {
	clearTimeout(control.timer);
	control.timer = undefined;
}

async function unexpectedRevive(): Promise<never> {
	throw new Error("no revival expected");
}

async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() > deadline) return false;
		await Bun.sleep(5);
	}
	return true;
}

interface Logged {
	message: string;
	fields: Record<string, unknown>;
}

async function logged(run: (records: readonly Logged[]) => Promise<void>): Promise<Logged[]> {
	const records: Logged[] = [];
	const off = logger.registerLogSink(event => {
		records.push({ message: event.message, fields: { ...event.context } });
	});
	try {
		await run(records);
	} finally {
		off();
	}
	return records;
}

/** A log context shaped as an agent's (agent-session.ts): its sessionId getter closes over `owner`. */
function agentLogContext(owner: { id: string }): Readonly<Record<string, unknown>> {
	return {
		get sessionId() {
			return owner.id;
		},
	};
}

describe("the idle timer armed for an adopted agent", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(() => {
		clearControlTimer();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/**
	 * Sets the adopted agent idle inside `caller`'s agent log context. Returns `caller`, weakly, and how many timers of
	 * the idle TTL the status change armed.
	 */
	function idleInCallerContext(): { caller: WeakRef<object>; idleTimersArmed: number } {
		const caller = { id: "the conversation that set the agent idle", transcript: new Array(1_000).fill("entry") };
		let idleTimersArmed = 0;
		logger.withContext(agentLogContext(caller), () => {
			const arming = spyOn(globalThis, "setTimeout");
			try {
				AgentRegistry.global().setStatus(AGENT_ID, "idle");
				idleTimersArmed = arming.mock.calls.filter(([, delay]) => delay === IDLE_TTL_MS).length;
			} finally {
				arming.mockRestore();
			}
			armControlTimer();
		});
		return { caller: new WeakRef(caller), idleTimersArmed };
	}

	it("arms the idle timer outside the log context that set the agent idle", async () => {
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		registry.register({
			id: AGENT_ID,
			displayName: "idle",
			kind: "sub",
			parentId: PARENT_ID,
			session: null,
			status: "running",
		});
		// Adoption arms the timer first, outside any log context; the idle status arms it again, inside the caller's.
		AgentLifecycleManager.global().adopt(AGENT_ID, { idleTtlMs: IDLE_TTL_MS, revive: unexpectedRevive });
		const { caller, idleTimersArmed } = idleInCallerContext();
		// Control: the timer armed in the same context keeps the caller until it is cleared.
		const keptByControl = !(await collected(caller, KEPT_READ_MS));
		clearControlTimer();
		const afterControl = await collected(caller, COLLECT_DEADLINE_MS);
		expect(registry.get(AGENT_ID)?.status).toBe("idle");
		expect({ idleTimersArmed, keptByControl, released: afterControl }).toEqual({
			idleTimersArmed: 1,
			keptByControl: true,
			released: true,
		});
	}, 60_000);

	it("parks an idle agent under its own session id, not the log context that adopted it", async () => {
		const session = {
			...createSessionDefaults(),
			ircWakesPending: false,
			sessionManager: {
				getSessionId: () => PARKED_JOURNAL,
				getUsageStatistics: () => ({ cost: 0, subagentCost: 0 }),
			},
			dispose: async () => {
				throw new Error("the session could not be disposed");
			},
		} as unknown as AgentSession;
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		registry.register({
			id: AGENT_ID,
			displayName: "idle",
			kind: "sub",
			parentId: PARENT_ID,
			session,
			status: "idle",
		});
		const records = await logged(async seen => {
			// Control: a record written inside a log context, from a timer callback after a promise turn as the park
			// writes its record, reaches the sink with that context's session id.
			logger.withContext({ sessionId: "control-session" }, () => {
				setTimeout(async () => {
					await Promise.resolve();
					logger.warn(CONTROL_RECORD);
				}, 0);
			});
			// As the task tool adopts a finished subagent: inside the parent's log context.
			logger.withContext({ sessionId: ADOPTER_JOURNAL }, () => {
				AgentLifecycleManager.global().adopt(AGENT_ID, { idleTtlMs: 20, revive: unexpectedRevive });
			});
			await waitFor(
				() => [DISPOSE_FAILED, CONTROL_RECORD].every(message => seen.some(record => record.message === message)),
				5_000,
			);
		});
		const control = records
			.filter(record => record.message === CONTROL_RECORD)
			.map(record => record.fields.sessionId ?? null);
		const parks = records
			.filter(record => record.message.startsWith("AgentLifecycleManager.park"))
			.map(record => ({ message: record.message, sessionId: record.fields.sessionId, id: record.fields.id }));
		expect({ control, parks }).toEqual({
			control: ["control-session"],
			parks: [{ message: DISPOSE_FAILED, sessionId: PARKED_JOURNAL, id: AGENT_ID }],
		});
	}, 30_000);
});
