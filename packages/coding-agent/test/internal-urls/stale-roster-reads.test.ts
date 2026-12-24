import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resourceText } from "../helpers/resource-text";
import { sessionJsonl } from "../helpers/ucodingagen8";

function transcript(id: string): string {
	return sessionJsonl(id, [
		{ type: "session_init", id: `si-${id}`, systemPrompt: "review", task: `task of ${id}`, tools: ["read"] },
	]);
}

let tempDir: TempDir;

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir = TempDir.createSync("@omp-stale-roster-reads-");
});

afterEach(() => {
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir.removeSync();
});

/** Root with Worker, Lead with Lead.Helper, and Other with Other.Child. */
function writeTree(root: string): string {
	const rootFile = path.join(root, "main.jsonl");
	const rootDir = rootFile.slice(0, -".jsonl".length);
	const leadDir = path.join(rootDir, "Lead");
	const otherDir = path.join(rootDir, "Other");
	fs.mkdirSync(leadDir, { recursive: true });
	fs.mkdirSync(otherDir, { recursive: true });
	fs.writeFileSync(rootFile, sessionJsonl("main"));
	fs.writeFileSync(path.join(rootDir, "Worker.jsonl"), transcript("worker"));
	fs.writeFileSync(path.join(rootDir, "Worker.md"), "worker output\n");
	fs.writeFileSync(path.join(rootDir, "Lead.jsonl"), transcript("lead"));
	fs.writeFileSync(path.join(leadDir, "Lead.Helper.jsonl"), transcript("helper"));
	fs.writeFileSync(path.join(leadDir, "Lead.Helper.md"), "helper output\n");
	fs.writeFileSync(path.join(rootDir, "Other.jsonl"), transcript("other"));
	fs.writeFileSync(path.join(otherDir, "Other.Child.jsonl"), transcript("other-child"));
	return rootFile;
}

it("known reads skip a stale roster and a history miss restores the ended agent", async () => {
	const root = tempDir.path();
	const rootFile = writeTree(root);
	const registry = AgentRegistry.global();
	await ensurePersistedRoster(registry, rootFile);
	expect(registry.get("Other.Child")?.status).toBe("parked");

	// Worker ends: the registry drops its ref, which makes the roster stale.
	expect(registry.unregister("Worker")).toBe(true);
	const access = spyOn(fs.promises, "access");
	const router = InternalUrlRouter.instance();
	const context = { cwd: root, sessionFile: rootFile };

	const output = await router.resolve("agent://Lead.Helper", context);
	expect(resourceText(output)).toBe("helper output\n");
	const history = await router.resolve("history://Lead.Helper", context);
	expect(resourceText(history)).toContain("Lead.Helper (parked)");
	expect(registry.get("Worker")).toBeUndefined();
	expect(access.mock.calls.filter(([target]) => String(target).endsWith(".tombstone"))).toHaveLength(0);

	const worker = await router.resolve("history://Worker", context);
	expect(resourceText(worker)).toContain("Worker (parked)");
	expect(registry.get("Worker")?.status).toBe("parked");
	// Discovery checks for a tombstone before it offers Worker's transcript as parked.
	expect(access.mock.calls.map(([target]) => target)).toContain(path.join(root, "main", "Worker.jsonl.tombstone"));
});
