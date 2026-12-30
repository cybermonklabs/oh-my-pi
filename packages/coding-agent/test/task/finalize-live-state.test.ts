/**
 * A subagent run's end lets go of what only its live agent needed — the tool text its job widget read — on every
 * path, not only when an adopted agent parks: a run that ends without an adoption (an abort before one, a one-shot
 * helper, a ref the run no longer owns) has no park to come.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { finalizeSubagentLifecycle } from "@oh-my-pi/pi-coding-agent/task/executor";
import { SpawnRun } from "@oh-my-pi/pi-coding-agent/task/spawn-run";

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose({ deadlineAt: Date.now() });
	AgentRegistry.resetGlobalForTests();
});

function sessionStub(): { session: AgentSession; disposed: () => number } {
	let disposed = 0;
	const session = {
		dispose: async () => {
			disposed++;
		},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => {},
	};
	return { session: session as unknown as AgentSession, disposed: () => disposed };
}

/**
 * Runs a spawn that wrote a tool result, aborts it before its finalize, and returns the text its tap still holds
 * once the run settled. `releaseHook` also hands the finalize an `onRelease` that forgets the text, as a terminal
 * release does: the control that the row can see a tap let go of.
 */
async function textAfterAbortBeforeAdoption(releaseHook: boolean): Promise<string> {
	const gate = Promise.withResolvers<void>();
	const wrote = Promise.withResolvers<void>();
	const stub = sessionStub();
	const run = new SpawnRun(
		{ acquire: async () => {}, release() {} },
		async ({ tools }) => {
			tools.append("large tool result");
			wrote.resolve();
			await gate.promise;
			await finalizeSubagentLifecycle({
				id: "Aborted-Before-Adopt",
				session: stub.session,
				aborted: true,
				abortKind: "terminate",
				keepAlive: true,
				isolated: false,
				agentIdleTtlMs: 0,
				reviveSession: null,
				onPark: () => tools.forget(),
				...(releaseHook ? { onRelease: async () => tools.forget() } : {}),
			});
			return { content: [], details: undefined };
		},
		{ detached: true },
	);
	await wrote.promise;
	expect(run.tools.read(0).text).toBe("large tool result");
	run.discard("aborted before the adoption");
	gate.resolve();
	await run.result;
	expect(stub.disposed()).toBe(1);
	expect(run.tools.read(0).open).toBe(false);
	return run.tools.read(0).text;
}

it("a run aborted before an adoption lets go of the tool text it kept, as a terminal release does", async () => {
	// The control: a finalize given a release hook that forgets the text leaves the tap empty, so the reading
	// below can see a tap let go.
	expect(await textAfterAbortBeforeAdoption(true)).toBe("");
	expect(await textAfterAbortBeforeAdoption(false)).toBe("");
});
