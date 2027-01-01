import { expect, it } from "bun:test";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

/** A finished subagent's transcript: its header and the init that names its task. */
const WORKER_TRANSCRIPT = `${[
	{ type: "session", id: "s0", parentId: null, timestamp: "2026-08-07T10:34:37.300Z" },
	{
		type: "session_init",
		id: "si",
		parentId: "s0",
		timestamp: "2026-08-07T10:34:38.000Z",
		agent: "task",
		task: "t",
	},
]
	.map(entry => JSON.stringify(entry))
	.join("\n")}\n`;

const ROOT_TRANSCRIPT = `${JSON.stringify({
	type: "session",
	id: "root-session",
	parentId: null,
	timestamp: "2026-08-07T10:34:00.000Z",
})}\n`;

/**
 * Main session `main.jsonl` and its subagent `Worker`, both held by a key-indexed SQL store, with `sidecars` written as
 * local files beside Worker's transcript key, as the task runner writes a subagent's output and patches.
 */
async function restoreWorker(dir: string, sidecars: readonly string[]) {
	const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
	const rootFile = path.join(dir, "main.jsonl");
	const agentDir = path.join(dir, "main");
	await storage.writeText(rootFile, ROOT_TRANSCRIPT);
	await storage.writeText(path.join(agentDir, "Worker.jsonl"), WORKER_TRANSCRIPT);
	await storage.drain();
	// The premise: the store is key-indexed, and holds transcripts alone.
	expect(typeof storage.isLoaded).toBe("function");
	for (const name of sidecars) await Bun.write(path.join(agentDir, name), "local sidecar\n");
	const registry = new AgentRegistry();
	await registerPersistedSubagents(registry, rootFile, { storage });
	return { agentDir, ref: registry.get("Worker") };
}

it("names the output and patch files beside a subagent transcript a key-indexed store holds", async () => {
	using tempDir = TempDir.createSync("omp-artifacts-indexed-");
	const { agentDir, ref } = await restoreWorker(tempDir.path(), [
		"Worker.md",
		"Worker.patch",
		"Worker.nested-0-engine.patch",
	]);

	expect(ref?.status).toBe("parked");
	expect({
		outputPath: ref?.history?.outputPath,
		patchPath: ref?.history?.patchPath,
		nestedPatchPaths: ref?.history?.nestedPatchPaths,
	}).toEqual({
		outputPath: path.join(agentDir, "Worker.md"),
		patchPath: path.join(agentDir, "Worker.patch"),
		nestedPatchPaths: [path.join(agentDir, "Worker.nested-0-engine.patch")],
	});
});

it("names no output or patch file a key-indexed store's subagent did not leave", async () => {
	using tempDir = TempDir.createSync("omp-artifacts-indexed-none-");
	const { ref } = await restoreWorker(tempDir.path(), []);

	expect(ref?.status).toBe("parked");
	expect({
		outputPath: ref?.history?.outputPath,
		patchPath: ref?.history?.patchPath,
		nestedPatchPaths: ref?.history?.nestedPatchPaths,
	}).toEqual({ outputPath: undefined, patchPath: undefined, nestedPatchPaths: undefined });
});
