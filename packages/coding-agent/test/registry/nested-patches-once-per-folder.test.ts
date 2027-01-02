/**
 * A roster scan picks the nested-repo patches of each transcript out of its folder's listing once per folder.
 *
 * With one filter of the whole listing per transcript, a scan of a folder of n transcripts looked at n x n entries:
 * 4 million at 2,000 transcripts.
 */
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { requirePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { userTurn } from "../session/sql-session-lease-fixture";

const TIMESTAMP = "2027-01-02T00:00:00.000Z";

function transcript(id: string): string {
	return `${[
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: TIMESTAMP, cwd: "/project" },
		{ type: "session_init", id: "i1", timestamp: TIMESTAMP, task: `task of ${id}`, agent: "task", systemPrompt: "." },
		{ type: "message", id: "m1", parentId: null, timestamp: TIMESTAMP, message: userTurn(`task of ${id}`) },
		{ type: "message", id: "m2", parentId: "m1", timestamp: TIMESTAMP, message: createAssistantMessage("done") },
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

let tempDir: TempDir;

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	tempDir = TempDir.createSync("@omp-nested-patches-");
});

afterEach(() => {
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	tempDir.removeSync();
});

/**
 * Scans a root whose folder holds `count` transcripts, with nested patches beside two of them; returns the entries
 * of directory listings the scan looked at and the nested patch paths of those two.
 */
async function scan(count: number): Promise<{ looked: number; patches: Record<string, string[] | undefined> }> {
	const root = tempDir.join(`root-${count}.jsonl`);
	const dir = root.slice(0, -".jsonl".length);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(root, transcript("root"));
	for (let i = 0; i < count; i++) {
		const name = `Helper${String(i).padStart(4, "0")}`;
		fs.writeFileSync(path.join(dir, `${name}.jsonl`), transcript(name));
	}
	for (const patch of ["Helper0001.nested-10-a.patch", "Helper0001.nested-2-b.patch", "Helper0001.nested-1-c.patch"])
		fs.writeFileSync(path.join(dir, patch), "");
	// A stem that holds ".nested-": the patch of Worker.nested-2-extra also starts as one of Worker's.
	fs.writeFileSync(path.join(dir, "Worker.jsonl"), transcript("Worker"));
	fs.writeFileSync(path.join(dir, "Worker.nested-2-extra.jsonl"), transcript("Worker.nested-2-extra"));
	fs.writeFileSync(path.join(dir, "Worker.nested-2-extra.nested-1-x.patch"), "");
	fs.writeFileSync(path.join(dir, "Worker.nested-3-y.txt"), "");

	const isFile = spyOn(fs.Dirent.prototype, "isFile");
	await requirePersistedRoster(AgentRegistry.global(), root);
	const looked = isFile.mock.calls.length;
	isFile.mockRestore();

	const patches: Record<string, string[] | undefined> = {};
	for (const ref of AgentRegistry.global().list()) {
		if (ref.kind === "sub" && ["Helper0001", "Helper0002", "Worker", "Worker.nested-2-extra"].includes(ref.id))
			patches[ref.id] = ref.history?.nestedPatchPaths?.map(file => path.relative(dir, file));
	}
	return { looked, patches };
}

it("looks at each entry of a folder's listing a bounded number of times, at 1,000 and 2,000 transcripts", async () => {
	for (const count of [1_000, 2_000]) {
		AgentRegistry.resetGlobalForTests();
		const { looked, patches } = await scan(count);
		expect(patches).toEqual({
			Helper0001: ["Helper0001.nested-1-c.patch", "Helper0001.nested-2-b.patch", "Helper0001.nested-10-a.patch"],
			Helper0002: undefined,
			Worker: ["Worker.nested-2-extra.nested-1-x.patch"],
			"Worker.nested-2-extra": ["Worker.nested-2-extra.nested-1-x.patch"],
		});
		// About 2 looks per entry; one filter of the listing per transcript looked at count x count.
		expect(looked).toBeLessThan(10 * count);
	}
}, 120_000);
