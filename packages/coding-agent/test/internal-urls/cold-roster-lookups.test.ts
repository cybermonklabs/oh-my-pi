import { afterAll, afterEach, beforeAll, beforeEach, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, sessionWriterClaimGeneration } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";

let temp: TempDir;
let rootFile: string;
let artifactsDir: string;
let foreignFile: string;
let listFiles: Mock<FileSessionStorage["listFilesSync"]>;

function transcript(id: string, text: string): string {
	const timestamp = new Date().toISOString();
	return [
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd: temp.path() }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp,
			message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 1 },
		}),
		"",
	].join("\n");
}

/**
 * Session id `name` for this run. Every bun test process shares one lease
 * directory, so a fixed id claimed here fails while an overlapping run holds it.
 */
function runSessionId(name: string): string {
	return `${name}-${path.basename(temp.path())}`;
}

function rootListings(): number {
	return listFiles.mock.calls.filter(([dir, pattern]) => dir === artifactsDir && pattern === "*.jsonl").length;
}

async function readText(url: string): Promise<string> {
	const tool = new ReadTool({
		cwd: temp.path(),
		hasUI: false,
		getSessionFile: () => rootFile,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => artifactsDir,
		allocateOutputArtifact: async toolType => ({ id: "roster-read", path: temp.join(`roster-read.${toolType}.log`) }),
		settings: Settings.isolated(),
	});
	const result = await tool.execute("roster-read", { path: url });
	const output = result.content.find(part => part.type === "text");
	if (output?.type !== "text") throw new Error("Expected text output");
	return output.text;
}

// The scan controls need 2,048 real files. Creating them can exceed Bun's
// default hook timeout on a contended runner even when writes are batched.
beforeAll(async () => {
	temp = TempDir.createSync("@omp-cold-roster-urls-");
	rootFile = temp.join("root.jsonl");
	artifactsDir = temp.join("root");
	await Bun.write(rootFile, transcript("root", "caller session"));
	// Keep the full on-disk fixture without waiting for 2,048 event-loop turns.
	await fs.mkdir(artifactsDir);
	const transcriptCount = 2_048;
	const batchSize = 64;
	for (let start = 0; start < transcriptCount; start += batchSize) {
		const writes: Promise<number>[] = [];
		for (let i = start; i < Math.min(start + batchSize, transcriptCount); i++) {
			const id = `Older${i}`;
			writes.push(Bun.write(path.join(artifactsDir, `${id}.jsonl`), transcript(id, `earlier work by ${id}`)));
		}
		await Promise.all(writes);
	}
	await Bun.write(path.join(artifactsDir, "Registered.jsonl"), transcript("registered", "registered transcript"));
	await Bun.write(path.join(artifactsDir, "Registered.md"), "registered output\n");
	await Bun.write(path.join(artifactsDir, "Idle.jsonl"), transcript("idle", "idle agent progress"));
	await Bun.write(temp.join("foreign.jsonl"), transcript("foreign", "other root"));
	foreignFile = temp.join("foreign", "Older2047.jsonl");
	await Bun.write(foreignFile, transcript("foreign-older", "other root's Older2047 transcript"));
	await Bun.write(temp.join("foreign", "ForeignOnly.jsonl"), transcript("foreign-only", "foreign-only progress"));
	await Bun.write(
		temp.join("foreign", "OtherWriter.jsonl"),
		transcript(runSessionId("other-writer"), "unrelated journal"),
	);
}, 60_000);

beforeEach(() => {
	const registry = AgentRegistry.global();
	registry.register({ id: "Main", displayName: "main", kind: "main", session: null, sessionFile: rootFile });
	listFiles = spyOn(FileSessionStorage.prototype, "listFilesSync");
});

afterEach(() => {
	listFiles.mockRestore();
	InternalUrlRouter.resetForTests();
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
});

// Removing all 2,048 transcripts can also exceed Bun's default hook timeout.
afterAll(() => temp.remove(), 20_000);

function registerAgent(id: string, sessionFile: string, status: "idle" | "parked"): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		session: null,
		sessionFile,
		status,
	});
}

it("reads registered agent:// output without listing the persisted roster", async () => {
	registerAgent("Registered", path.join(artifactsDir, "Registered.jsonl"), "idle");

	expect(await readText("agent://Registered")).toContain("registered output");
	const parked = AgentRegistry.global()
		.list()
		.filter(ref => ref.status === "parked");
	expect({ listings: rootListings(), parked: parked.length }).toEqual({ listings: 0, parked: 0 });
});

it("reads progress from a registered in-root agent without output or roster listings", async () => {
	registerAgent("Idle", path.join(artifactsDir, "Idle.jsonl"), "idle");

	const text = await readText("agent://Idle");
	expect(text).toContain("Idle (idle)");
	expect(text).toContain("idle agent progress");
	expect(rootListings()).toBe(0);
});

it("reads an in-root registered history:// transcript without listing the persisted roster", async () => {
	registerAgent("Registered", path.join(artifactsDir, "Registered.jsonl"), "parked");

	expect(await readText("history://Registered")).toContain("registered transcript");
	expect(rootListings()).toBe(0);
});

it("lists the persisted roster on an agent:// miss and reads the newly parked agent", async () => {
	const registry = AgentRegistry.global();
	expect(registry.get("Older2047")).toBeUndefined();

	expect(await readText("agent://Older2047")).toContain("earlier work by Older2047");
	expect(rootListings()).toBeGreaterThan(0);
	expect(registry.get("Older2047")?.status).toBe("parked");
});

it("lists the persisted roster for the bare history:// index", async () => {
	const index = await InternalUrlRouter.instance().resolve("history://", { sessionFile: rootFile });
	expect(index.content).toContain("| Older2047 | parked |");
	expect(rootListings()).toBeGreaterThan(0);
});

it("lists the caller's roster when history:// finds a same-named parked ref from another root", async () => {
	registerAgent("Older2047", foreignFile, "parked");

	const text = await readText("history://Older2047");
	expect(text).toContain("earlier work by Older2047");
	expect(text).not.toContain("other root's Older2047 transcript");
	expect(rootListings()).toBeGreaterThan(0);
	expect(AgentRegistry.global().get("Older2047")?.sessionFile).toBe(path.join(artifactsDir, "Older2047.jsonl"));
});

it.each([
	["agent", "idle"],
	["agent", "parked"],
	["history", "parked"],
] as const)(
	"reuses a settled caller roster on a repeated %s:// read of a foreign %s agent after an unrelated writer changes",
	async (scheme, status) => {
		const registry = AgentRegistry.global();
		const file = temp.join("foreign", "ForeignOnly.jsonl");
		const url = `${scheme}://ForeignOnly`;
		registerAgent("ForeignOnly", file, status);
		if (status === "idle") {
			const session = {
				messages: [{ role: "assistant", content: [{ type: "text", text: "foreign-only progress" }] }],
			} as unknown as AgentSession;
			expect(registry.attachSession("ForeignOnly", session, file)).toBe(true);
		}

		expect(await readText(url)).toContain("foreign-only progress");
		const firstReadListings = rootListings();
		expect(firstReadListings).toBeGreaterThan(0);

		const storage = new FileSessionStorage();
		const generation = sessionWriterClaimGeneration();
		const release = storage.claimSession(runSessionId("other-writer"), temp.join("foreign", "OtherWriter.jsonl"), {
			writer: true,
		});
		if (!release) throw new Error("Expected to claim the unrelated writer");
		try {
			expect(sessionWriterClaimGeneration()).toBeGreaterThan(generation);
			expect(await readText(url)).toContain("foreign-only progress");
			expect(rootListings() - firstReadListings).toBe(0);
			if (scheme === "history") {
				const history = await InternalUrlRouter.instance().resolve("history://foreignonly", {
					sessionFile: rootFile,
					storage: new FileSessionStorage(),
				});
				expect(history.content).toContain("foreign-only progress");
				expect(rootListings() - firstReadListings).toBe(0);
			}
		} finally {
			release();
		}

		if (scheme === "history") {
			const local = path.join(artifactsDir, "ForeignOnly.jsonl");
			const localId = runSessionId("new-local");
			await Bun.write(local, transcript(localId, "new caller transcript"));
			try {
				const releaseLocal = storage.claimSession(localId, local, { writer: true });
				if (!releaseLocal) throw new Error("Expected to claim the caller tree writer");
				releaseLocal();
				expect(await readText(url)).toContain("new caller transcript");
				expect(rootListings()).toBeGreaterThan(firstReadListings);
			} finally {
				await fs.unlink(local);
			}
		}
	},
);
