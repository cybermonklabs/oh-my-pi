import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { TempDir } from "@oh-my-pi/pi-utils";

function transcript(): string {
	return [
		JSON.stringify({ type: "session", id: "s0", parentId: null, timestamp: "2026-08-07T10:34:37.300Z" }),
		JSON.stringify({
			type: "session_init",
			id: "si",
			parentId: "s0",
			timestamp: "2026-08-07T10:34:38.000Z",
			agent: "task",
			task: "change the nested repo",
		}),
	].join("\n");
}

/** An assistant turn of a {@link transcript} that cost 0.5. */
const SPENT = JSON.stringify({
	type: "message",
	id: "a1",
	parentId: "si",
	timestamp: "2026-08-07T10:35:00.000Z",
	message: {
		role: "assistant",
		content: [],
		provider: "anthropic",
		model: "claude-sonnet-5",
		stopReason: "stop",
		usage: { input: 10, output: 20, totalTokens: 30, cost: { total: 0.5 } },
	},
});

describe("persisted agent isolation artifacts", () => {
	it("restores nested-repo patch files beside a transcript in capture order", async () => {
		using tempDir = TempDir.createSync("@omp-artifacts-nested-");
		const dir = tempDir.path();
		const agentDir = path.join(dir, "main");
		await Bun.write(path.join(dir, "main.jsonl"), "");
		await Bun.write(path.join(agentDir, "Worker.jsonl"), `${transcript()}\n`);
		await Bun.write(path.join(agentDir, "Worker.patch"), "");
		// Written out of lexical order on purpose: index 10 sorts before 2 as text.
		await Bun.write(path.join(agentDir, "Worker.nested-10-vendor_tools.patch"), "diff --git a/z b/z\n");
		await Bun.write(path.join(agentDir, "Worker.nested-2-lib.patch"), "diff --git a/y b/y\n");
		await Bun.write(path.join(agentDir, "Worker.nested-0-engine.patch"), "diff --git a/x b/x\n");
		// A sibling agent's nested patch must not be attributed to Worker.
		await Bun.write(path.join(agentDir, "Other.nested-0-engine.patch"), "diff --git a/o b/o\n");

		const registry = new AgentRegistry();
		await registerPersistedSubagents(registry, path.join(dir, "main.jsonl"));

		const history = registry.get("Worker")?.history;
		expect(history?.patchPath).toBe(path.join(agentDir, "Worker.patch"));
		expect(history?.nestedPatchPaths).toEqual([
			path.join(agentDir, "Worker.nested-0-engine.patch"),
			path.join(agentDir, "Worker.nested-2-lib.patch"),
			path.join(agentDir, "Worker.nested-10-vendor_tools.patch"),
		]);
	});
});

describe("a restored subagent's root session", () => {
	it("counts the restored agent in the subagent tree cost of the session whose tree it was restored from", async () => {
		// Regression: a subagent restored from disk leaves its session's status-line subagent cost when that total
		// is taken by the session's id rather than its file (a run with no session file), or counts in another
		// main session's total.
		using tempDir = TempDir.createSync("@omp-artifacts-root-session-");
		const dir = tempDir.path();
		const rootFile = path.join(dir, "main.jsonl");
		await Bun.write(
			rootFile,
			`${JSON.stringify({ type: "session", id: "root-session", timestamp: "2026-08-07T10:30:00.000Z" })}\n`,
		);
		await Bun.write(path.join(dir, "main", "Worker.jsonl"), `${transcript()}\n${SPENT}\n`);

		const registry = new AgentRegistry();
		await registerPersistedSubagents(registry, rootFile);
		expect(registry.get("Worker")?.history?.rootSessionId).toBe("root-session");

		const total = (rootSessionFile: string | undefined, rootSessionId: string): number =>
			sumSubagentTreeCost({
				refs: registry.list(),
				observers: new SessionObserverRegistry(),
				rootSessionFile,
				rootSessionId,
				sessionCosts: new WeakMap(),
			});
		expect(total(undefined, "root-session")).toBeCloseTo(0.5, 10);
		// The root id wins over the file: the agent's transcript sits under this file, but its record names another id.
		expect(total(rootFile, "other-session")).toBe(0);
	}, 15_000);

	it("names the main session on a grandchild its subagent's own scan restores before the main session's scan", async () => {
		// Regression: a subagent's scan of its own transcript restores a grandchild first and records the subagent's
		// own session as the grandchild's main session; the main session's later scan keeps that record, so the main
		// session's subagent tree cost leaves the grandchild out, and a cold revive of the grandchild passes the
		// subagent's session on to its spawns as their main session.
		//
		// The subagent's record names the main session it was spawned under, or none (spawned under none).
		for (const subagentRoot of ["root-session", undefined]) {
			using tempDir = TempDir.createSync("@omp-artifacts-nested-root-");
			const dir = tempDir.path();
			const rootFile = path.join(dir, "main.jsonl");
			await Bun.write(
				rootFile,
				`${JSON.stringify({ type: "session", id: "root-session", timestamp: "2026-08-07T10:30:00.000Z" })}\n`,
			);
			// The subagent's transcript names its own session (`s0`) in its header.
			const subagentFile = path.join(dir, "main", "Worker.jsonl");
			await Bun.write(subagentFile, `${transcript()}\n`);
			await Bun.write(path.join(dir, "main", "Worker", "Helper.jsonl"), `${transcript()}\n${SPENT}\n`);

			const registry = new AgentRegistry();
			registry.register({
				id: "Worker",
				displayName: "task",
				kind: "sub",
				parentId: "Main",
				session: null,
				sessionFile: subagentFile,
				history: subagentRoot === undefined ? undefined : { rootSessionId: subagentRoot },
			});
			// The subagent's extension restores its own children (an `agentsEnsureLive`), then the main session
			// restores its tree.
			await registerPersistedSubagents(registry, subagentFile, { rootParentId: "Worker" });
			await registerPersistedSubagents(registry, rootFile);

			const total = sumSubagentTreeCost({
				refs: registry.list(),
				observers: new SessionObserverRegistry(),
				rootSessionFile: rootFile,
				rootSessionId: "root-session",
				sessionCosts: new WeakMap(),
			});
			expect(total).toBeCloseTo(0.5, 10);
			// The main session the subagent's record names, or none: the grandchild then counts by its transcript.
			expect(registry.get("Helper")?.history?.rootSessionId).toBe(subagentRoot);
		}
	}, 15_000);

	it("names no main session on a grandchild a scan scoped to an agent the registry does not hold restores", async () => {
		// Regression: a scan scoped to a subagent the registry does not hold (a worker whose mirror has not seen the
		// subagent yet, a subagent unregistered while the scan ran) records the scanned transcript's own session, the
		// subagent's, as the grandchild's main session; the main session's later scan keeps that record, so its
		// subagent tree cost leaves the grandchild out.
		using tempDir = TempDir.createSync("@omp-artifacts-unheld-scope-");
		const dir = tempDir.path();
		const rootFile = path.join(dir, "main.jsonl");
		await Bun.write(
			rootFile,
			`${JSON.stringify({ type: "session", id: "root-session", timestamp: "2026-08-07T10:30:00.000Z" })}\n`,
		);
		// The subagent's transcript names its own session (`s0`) in its header.
		const subagentFile = path.join(dir, "main", "Worker.jsonl");
		await Bun.write(subagentFile, `${transcript()}\n`);
		await Bun.write(path.join(dir, "main", "Worker", "Helper.jsonl"), `${transcript()}\n${SPENT}\n`);

		const registry = new AgentRegistry();
		await registerPersistedSubagents(registry, subagentFile, { rootParentId: "Worker" });
		await registerPersistedSubagents(registry, rootFile);

		const total = sumSubagentTreeCost({
			refs: registry.list(),
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			rootSessionId: "root-session",
			sessionCosts: new WeakMap(),
		});
		// No main session on the grandchild: it counts by its transcript, under the main session's file.
		expect({ rootSessionId: registry.get("Helper")?.history?.rootSessionId, total }).toEqual({
			rootSessionId: undefined,
			total: expect.closeTo(0.5, 10),
		});
	}, 15_000);
});
