/**
 * A subagent's terminal teardown (`finalizeSubagentLifecycle`) routes a manager shutdown and an explicit kill through
 * the lifecycle owner's `release`. When that release fails, the teardown still disposes the session and settles its
 * registry row itself; a history-guard failure of the release must then reach the run's owner, as a disposal's does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionDisposeOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { finalizeSubagentLifecycle } from "@oh-my-pi/pi-coding-agent/task/executor";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

describe("finalizeSubagentLifecycle when the lifecycle release fails", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// If this regresses, the release's history failure is a warning in the log: the fallback disposal finds the session
	// already disposed and succeeds, so the run's owner never learns of it.
	it.each([
		{ end: "manager shutdown", name: "a fence met outside its counted guard", Failure: SessionHistoryNotLoadedError },
		{ end: "manager shutdown", name: "an ended history guard", Failure: HistoryGuardRevokedError },
		{ end: "kill", name: "a fence met outside its counted guard", Failure: SessionHistoryNotLoadedError },
		{ end: "kill", name: "an ended history guard", Failure: HistoryGuardRevokedError },
	] as const)("a $end whose release meets $name finishes the teardown and rejects", async ({ end, Failure }) => {
		const id = `ReleaseGuard-${end === "kill" ? "kill" : "shutdown"}-${Failure.name}`;
		const failure = new Failure("release the subagent");
		const steps: string[] = [];
		const disposals: Array<AgentSessionDisposeOptions | undefined> = [];
		const session = {
			...createSessionDefaults(),
			dispose: async (options?: AgentSessionDisposeOptions) => {
				disposals.push(options);
				steps.push("dispose");
			},
		} as unknown as AgentSession;
		const registry = AgentRegistry.global();
		const ref = registry.register({ id, displayName: id, kind: "sub", session, status: "running" });
		vi.spyOn(AgentLifecycleManager.global(), "release").mockRejectedValue(failure);

		const teardown = finalizeSubagentLifecycle({
			id,
			session,
			aborted: true,
			abortKind: end === "kill" ? "terminate" : "shutdown",
			keepAlive: true,
			isolated: false,
			agentIdleTtlMs: 0,
			// A kill of an agent nothing can revive is terminal, as is every shutdown.
			reviveSession: null,
			onRelease: async () => {
				const row = registry.get(id);
				if (row === undefined) steps.push("release resources: unregistered");
				else steps.push(`release resources: ${row.status}, ${row.session === session ? "attached" : "detached"}`);
			},
		});

		await expect(teardown).rejects.toBe(failure);
		if (end === "kill") {
			expect(disposals).toEqual([{ ownedJobsEnd: "stop" }]);
			expect(steps).toEqual(["dispose", "release resources: aborted, detached"]);
			expect(ref.status).toBe("aborted");
		} else {
			expect(disposals).toEqual([{ reason: postmortem.Reason.EXIT, ownedJobsEnd: "shutdown" }]);
			expect(steps).toEqual(["dispose", "release resources: unregistered"]);
		}
	});
});
