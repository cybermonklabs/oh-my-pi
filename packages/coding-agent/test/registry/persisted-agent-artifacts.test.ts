import { expect, it } from "bun:test";
import * as path from "node:path";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A subagent's transcript, `entries` after its header and init: its header names the subagent's own session, `s0`. */
function subagentTranscript(...entries: object[]): string {
	const lines = [
		{ type: "session", id: "s0", parentId: null, timestamp: "2026-08-07T10:34:37.300Z" },
		{
			type: "session_init",
			id: "si",
			parentId: "s0",
			timestamp: "2026-08-07T10:34:38.000Z",
			agent: "task",
			task: "t",
		},
		...entries,
	].map(entry => JSON.stringify(entry));
	return `${lines.join("\n")}\n`;
}

/** An assistant turn of a {@link subagentTranscript} that cost 0.5. */
const SPENT = {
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
};

/**
 * Writes the transcripts of main session `root-session`, its subagent `Worker`, and Worker's spawn `Helper`, whose one
 * turn cost 0.5.
 */
async function writeNestedTree(dir: string): Promise<{ rootFile: string; subagentFile: string }> {
	const rootFile = path.join(dir, "main.jsonl");
	await Bun.write(
		rootFile,
		`${JSON.stringify({ type: "session", id: "root-session", timestamp: "2026-08-07T10:30:00.000Z" })}\n`,
	);
	const subagentFile = path.join(dir, "main", "Worker.jsonl");
	await Bun.write(subagentFile, subagentTranscript());
	await Bun.write(path.join(dir, "main", "Worker", "Helper.jsonl"), subagentTranscript(SPENT));
	return { rootFile, subagentFile };
}

/** The subagent tree cost of main session `root-session`, with its transcript `rootSessionFile` or without one. */
function rootTreeCost(registry: AgentRegistry, rootSessionFile: string | undefined): number {
	return sumSubagentTreeCost({
		refs: registry.list(),
		observers: new SessionObserverRegistry(),
		rootSessionFile,
		rootSessionId: "root-session",
		sessionCosts: new WeakMap(),
	}).cost;
}

it("restores nested-repo patch files beside a persisted transcript in capture order", async () => {
	using tempDir = TempDir.createSync("@omp-artifacts-nested-");
	const dir = tempDir.path();
	const agentDir = path.join(dir, "main");
	const transcript = [
		{ type: "session", id: "s0", parentId: null, timestamp: "2026-08-07T10:34:37.300Z" },
		{
			type: "session_init",
			id: "si",
			parentId: "s0",
			timestamp: "2026-08-07T10:34:38.000Z",
			agent: "task",
			task: "t",
		},
	];
	await Bun.write(path.join(dir, "main.jsonl"), "");
	await Bun.write(
		path.join(agentDir, "Worker.jsonl"),
		`${transcript.map(entry => JSON.stringify(entry)).join("\n")}\n`,
	);
	// Written out of lexical order on purpose: index 10 sorts before 2 as text. Other's patch is not Worker's.
	for (const name of [
		"Worker.patch",
		"Worker.nested-10-vendor_tools.patch",
		"Worker.nested-2-lib.patch",
		"Worker.nested-0-engine.patch",
		"Other.nested-0-engine.patch",
	]) {
		await Bun.write(path.join(agentDir, name), "diff --git a/x b/x\n");
	}

	const registry = new AgentRegistry();
	await registerPersistedSubagents(registry, path.join(dir, "main.jsonl"));

	const history = registry.get("Worker")?.history;
	expect(history?.patchPath).toBe(path.join(agentDir, "Worker.patch"));
	expect(history?.nestedPatchPaths).toEqual(
		["Worker.nested-0-engine.patch", "Worker.nested-2-lib.patch", "Worker.nested-10-vendor_tools.patch"].map(name =>
			path.join(agentDir, name),
		),
	);
});

it("counts a restored subagent in the subagent tree cost of the session whose tree it was restored from", async () => {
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
	const transcript = [
		{ type: "session", id: "s0", parentId: null, timestamp: "2026-08-07T10:34:37.300Z" },
		{
			type: "session_init",
			id: "si",
			parentId: "s0",
			timestamp: "2026-08-07T10:34:38.000Z",
			agent: "task",
			task: "t",
		},
		{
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
		},
	];
	await Bun.write(
		path.join(dir, "main", "Worker.jsonl"),
		`${transcript.map(entry => JSON.stringify(entry)).join("\n")}\n`,
	);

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

	// A fork that copied this tree carried the live ref onto its id; scanning this tree again (switching back to it)
	// counts the subagent here again.
	registry.setHistory("Worker", { rootSessionId: "fork-session" });
	await registerPersistedSubagents(registry, rootFile);
	expect(total(undefined, "root-session")).toBeCloseTo(0.5, 10);
}, 15_000);

it("names the main session on a grandchild its subagent's own scan restores before the main session's scan", async () => {
	// Regression: a subagent's scan of its own transcript records the subagent's own session as a restored
	// grandchild's main session, so the main session's subagent tree cost leaves the grandchild out, also after a
	// later rescan by the subagent, and a cold revive of the grandchild passes the subagent's session on to its spawns
	// as their main session.
	//
	// The subagent's record names the main session it was spawned under, or none (spawned under none).
	for (const subagentRoot of ["root-session", undefined]) {
		using tempDir = TempDir.createSync("@omp-artifacts-nested-root-");
		const { rootFile, subagentFile } = await writeNestedTree(tempDir.path());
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

		// The subagent's extension restores its own children (an `agentsEnsureLive`) before the main session restores
		// its tree. The grandchild takes the main session the subagent's record names, or none: it then counts by its
		// transcript.
		await registerPersistedSubagents(registry, subagentFile, { rootParentId: "Worker" });
		expect({
			rootSessionId: registry.get("Helper")?.history?.rootSessionId,
			cost: rootTreeCost(registry, rootFile),
		}).toEqual({ rootSessionId: subagentRoot, cost: expect.closeTo(0.5, 10) });

		await registerPersistedSubagents(registry, rootFile);
		await registerPersistedSubagents(registry, subagentFile, { rootParentId: "Worker" });
		expect(rootTreeCost(registry, rootFile)).toBeCloseTo(0.5, 10);
	}
}, 15_000);

it("names no main session on a grandchild a scan scoped to an agent the registry does not hold restores", async () => {
	// Regression: a scan scoped to a subagent the registry does not hold (a worker whose mirror has not seen the
	// subagent yet, a subagent unregistered while the scan ran) records the scanned transcript's own session, the
	// subagent's, as the grandchild's main session, so the main session's subagent tree cost leaves the grandchild out.
	using tempDir = TempDir.createSync("@omp-artifacts-unheld-scope-");
	const { rootFile, subagentFile } = await writeNestedTree(tempDir.path());
	const registry = new AgentRegistry();
	await registerPersistedSubagents(registry, subagentFile, { rootParentId: "Worker" });
	// No main session on the grandchild: it counts by its transcript, under the main session's file.
	expect({
		rootSessionId: registry.get("Helper")?.history?.rootSessionId,
		cost: rootTreeCost(registry, rootFile),
	}).toEqual({ rootSessionId: undefined, cost: expect.closeTo(0.5, 10) });
}, 15_000);

it("names a main session on the agents a scan scoped to that main session's own agent restores", async () => {
	// A host of several main sessions scopes each one's scan to that session's own agent, whose transcript's header
	// names it. If this regresses, those agents name no main session, and a tree cost taken by the session's id alone
	// (a run with no session file) leaves them out.
	using tempDir = TempDir.createSync("@omp-artifacts-main-scope-");
	const { rootFile } = await writeNestedTree(tempDir.path());
	const registry = new AgentRegistry();
	registry.register({ id: "Host", displayName: "main", kind: "main", session: null, sessionFile: rootFile });
	await registerPersistedSubagents(registry, rootFile, { rootParentId: "Host" });
	expect(rootTreeCost(registry, undefined)).toBeCloseTo(0.5, 10);
}, 15_000);
