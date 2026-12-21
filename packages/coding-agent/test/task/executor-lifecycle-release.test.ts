/**
 * A subagent's terminal teardown (`finalizeSubagentLifecycle`) routes a manager shutdown and an explicit kill through
 * the lifecycle owner's `release`, which disposes the session. A history-guard failure of that dispose must reach the
 * run's owner once the rest of the teardown has run, even when the release then fails to write the kill marker; any
 * other dispose failure stays on the agent's record and in the error log, as the release puts it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionDisposeOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { finalizeSubagentLifecycle } from "@oh-my-pi/pi-coding-agent/task/executor";
import { logger, postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

type End = "manager shutdown" | "kill";

describe("finalizeSubagentLifecycle when the session's dispose fails in the lifecycle release", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/**
	 * A registered running subagent ended as `end` says, whose session's dispose rejects with `failure`: every time, or
	 * only the first time, so a later dispose of the teardown's own cannot bring the failure back.
	 */
	function endAgent(id: string, end: End, failure: Error, options: { failOnce?: boolean; sessionFile?: string } = {}) {
		const steps: string[] = [];
		const disposals: Array<AgentSessionDisposeOptions | undefined> = [];
		const session = {
			...createSessionDefaults(),
			dispose: async (disposeOptions?: AgentSessionDisposeOptions) => {
				disposals.push(disposeOptions);
				steps.push("dispose");
				if (!options.failOnce || disposals.length === 1) throw failure;
			},
		} as unknown as AgentSession;
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id,
			displayName: id,
			kind: "sub",
			session,
			status: "running",
			sessionFile: options.sessionFile,
		});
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
		return { teardown, ref, steps, disposals };
	}

	// If this regresses, the release puts the dispose's history failure on the agent's record and in the error log
	// only, and the run's owner never learns of it.
	it.each([
		{ end: "manager shutdown", name: "a fence met outside its counted guard", Failure: SessionHistoryNotLoadedError },
		{ end: "manager shutdown", name: "an ended history guard", Failure: HistoryGuardRevokedError },
		{ end: "kill", name: "a fence met outside its counted guard", Failure: SessionHistoryNotLoadedError },
		{ end: "kill", name: "an ended history guard", Failure: HistoryGuardRevokedError },
	] as const)("a $end whose dispose meets $name finishes the teardown and rejects", async ({ end, Failure }) => {
		const failure = new Failure("dispose the subagent");
		const { teardown, ref, steps, disposals } = endAgent(
			`ReleaseGuard-${end === "kill" ? "kill" : "shutdown"}-${Failure.name}`,
			end,
			failure,
		);

		await expect(teardown).rejects.toBe(failure);
		if (end === "kill") {
			expect(disposals).toEqual([{ ownedJobsEnd: "stop" }]);
			expect(steps).toEqual(["dispose", "release resources: aborted, detached"]);
			expect(ref.status).toBe("aborted");
			expect(ref.parkError).toBeUndefined();
		} else {
			expect(disposals).toEqual([{ reason: postmortem.Reason.EXIT, ownedJobsEnd: "shutdown" }]);
			expect(steps).toEqual(["dispose", "release resources: unregistered"]);
		}
	});

	// If this regresses, a kill whose marker the release cannot write after the dispose met a history failure throws
	// only the write's error, and the dispose's failure is lost.
	it.each([
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const)("a kill whose dispose meets %s and whose marker cannot be written rejects", async (_name, Failure) => {
		using tempDir = TempDir.createSync("@pi-release-marker-");
		const warn = vi.spyOn(logger, "warn");
		const failure = new Failure("dispose the killed subagent");
		// The transcript's directory is gone, so the release cannot write the kill marker beside it.
		const { teardown, ref } = endAgent(`ReleaseGuardMarker-${Failure.name}`, "kill", failure, {
			failOnce: true,
			sessionFile: path.join(tempDir.path(), "gone", "transcript.jsonl"),
		});

		await expect(teardown).rejects.toBe(failure);
		expect(ref.status).toBe("aborted");
		expect(warn).toHaveBeenCalledWith("runSubagent: failed to persist kill tombstone", expect.anything());
	});

	// If this regresses, an ordinary dispose failure rejects the teardown, or moves from the agent's record and the
	// release's error log to the caller's warning.
	it.each(["manager shutdown", "kill"] as const)(
		"keeps an ordinary dispose failure of a %s where the release puts it",
		async end => {
			const error = vi.spyOn(logger, "error");
			const warn = vi.spyOn(logger, "warn");
			const id = `ReleaseOrdinary-${end === "kill" ? "kill" : "shutdown"}`;
			const { teardown, ref, disposals } = endAgent(id, end, new Error("the session store went away"));

			await expect(teardown).resolves.toBeUndefined();
			expect(disposals).toHaveLength(1);
			expect(error).toHaveBeenCalledWith("AgentLifecycleManager.release: session dispose failed", {
				id,
				error: "the session store went away",
			});
			expect(warn).not.toHaveBeenCalled();
			if (end === "kill") expect(ref.parkError).toBe("the session store went away");
			else expect(AgentRegistry.global().get(id)).toBeUndefined();
		},
	);
});
