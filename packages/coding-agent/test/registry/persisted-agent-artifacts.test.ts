import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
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
		// Regression: a subagent restored from disk leaves its session's subagent tree cost when that total is taken
		// by the session's id rather than its file (a run with no session file), or counts in another main
		// session's total.
		using tempDir = TempDir.createSync("@omp-artifacts-root-session-");
		const dir = tempDir.path();
		const rootFile = path.join(dir, "main.jsonl");
		await Bun.write(
			rootFile,
			`${JSON.stringify({ type: "session", id: "root-session", timestamp: "2026-08-07T10:30:00.000Z" })}\n`,
		);
		const spent = JSON.stringify({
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
		await Bun.write(path.join(dir, "main", "Worker.jsonl"), `${transcript()}\n${spent}\n`);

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
			}).cost;
		expect(total(undefined, "root-session")).toBeCloseTo(0.5, 10);
		// Another main session's total leaves it out even with this tree's file: the id its record names wins over it.
		expect(total(rootFile, "other-session")).toBe(0);
	}, 15_000);
});
