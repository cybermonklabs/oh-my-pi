import { afterAll, afterEach, beforeAll, beforeEach, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	ensurePersistedRoster,
	settledRosterRevision,
	waitForPersistedRosterRefresh,
} from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resourceText } from "../helpers/resource-text";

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
 * A session id no concurrent test process claims: leases are shared across
 * processes, and a claim must name the journal's header id.
 */
function uniqueSessionId(label: string): string {
	return `${label}-${process.pid}-${Bun.nanoseconds()}`;
}

const otherWriterId = uniqueSessionId("other-writer");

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
		allocateOutputArtifact: async () => ({ id: "roster-read", path: temp.join("roster-read.log") }),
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
	await Bun.write(temp.join("foreign.jsonl"), transcript("foreign", "other root"));
	foreignFile = temp.join("foreign", "Older2047.jsonl");
	await Bun.write(foreignFile, transcript("foreign-older", "other root's Older2047 transcript"));
	await Bun.write(temp.join("foreign", "ForeignOnly.jsonl"), transcript("foreign-only", "foreign-only progress"));
	await Bun.write(temp.join("foreign", "OtherWriter.jsonl"), transcript(otherWriterId, "unrelated journal"));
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

it("reports progress for a registered agent without output or roster discovery", async () => {
	registerAgent("Older2047", path.join(artifactsDir, "Older2047.jsonl"), "idle");

	const output = await readText("agent://Older2047");
	expect(output).toContain("No final output yet");
	expect(output).toContain("earlier work by Older2047");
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
	expect(resourceText(index)).toContain("| Older2047 | parked |");
	expect(rootListings()).toBeGreaterThan(0);
});

it("reuses a settled roster for callers that are not lookups after a caller-tree writer change", async () => {
	const registry = AgentRegistry.global();
	const storage = new FileSessionStorage();
	await ensurePersistedRoster(registry, rootFile, storage);
	const scanned = rootListings();
	expect(scanned).toBe(1);
	const release = storage.claimSession(
		uniqueSessionId("caller-writer"),
		path.join(artifactsDir, "CallerWriter.jsonl"),
		{ writer: true },
	);
	if (!release) throw new Error("Expected to claim the caller tree writer");
	release();
	// A lookup may not skip discovery on this roster any more.
	expect(settledRosterRevision(registry, rootFile)).toBeUndefined();

	// The bare index, IRC sends and restore only need a roster.
	const index = await InternalUrlRouter.instance().resolve("history://", { sessionFile: rootFile, storage });
	expect(resourceText(index)).toContain("| Older2047 | parked |");
	await ensurePersistedRoster(registry, rootFile, storage);
	// One listing for the index's own transcript list; neither call scanned the roster again.
	expect(rootListings() - scanned).toBe(1);
	// The writer change made the roster old, so the calls above also started one
	// background re-scan; it ends here instead of listing during the next test.
	expect(await waitForPersistedRosterRefresh(registry)).toBe(true);
});

it("lists the caller's roster when history:// finds a same-named parked ref from another root", async () => {
	registerAgent("Older2047", foreignFile, "parked");

	const text = await readText("history://Older2047");
	expect(text).toContain("earlier work by Older2047");
	expect(text).not.toContain("other root's Older2047 transcript");
	// One scan; the caller ref it registers answers without a second listing of the tree.
	expect(rootListings()).toBe(1);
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
		const unrelated = temp.join("foreign", "OtherWriter.jsonl");
		const release = storage.claimSession(otherWriterId, unrelated, { writer: true });
		if (!release) throw new Error("Expected to claim the unrelated writer");
		try {
			expect(storage.claimSession(otherWriterId, unrelated, { writer: true })).toBeNull();
			expect(await readText(url)).toContain("foreign-only progress");
			expect(rootListings() - firstReadListings).toBe(0);
			if (scheme === "history") {
				const history = await InternalUrlRouter.instance().resolve("history://foreignonly", {
					sessionFile: rootFile,
					storage: new FileSessionStorage(),
				});
				expect(resourceText(history)).toContain("foreign-only progress");
				expect(rootListings() - firstReadListings).toBe(0);
			}
		} finally {
			release();
		}

		if (scheme === "history") {
			const local = path.join(artifactsDir, "ForeignOnly.jsonl");
			const localId = uniqueSessionId("new-local");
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

it.each(["agent", "history"] as const)("reuses settled %s:// lookups across plain file storage views", async scheme => {
	registerAgent("ForeignOnly", temp.join("foreign", "ForeignOnly.jsonl"), "parked");
	const router = InternalUrlRouter.instance();
	const url = `${scheme}://ForeignOnly`;
	const context = { sessionFile: rootFile, storage: new FileSessionStorage() };
	expect(resourceText(await router.resolve(url, context))).toContain("foreign-only progress");
	const enumerations = rootListings();
	expect(enumerations).toBeGreaterThan(0);

	const otherView = { ...context, storage: new FileSessionStorage() };
	expect(resourceText(await router.resolve(url, otherView))).toContain("foreign-only progress");
	expect(rootListings()).toBe(enumerations);
});

it("does not share a verified roster with unrelated stores using the same tree path", async () => {
	class FileStorageSubclass extends FileSessionStorage {}
	const registry = AgentRegistry.global();
	const fileStorage = new FileSessionStorage();
	await ensurePersistedRoster(registry, rootFile, fileStorage, "verified");
	expect(registry.get("Older2047")?.sessionFile).toBe(path.join(artifactsDir, "Older2047.jsonl"));
	const revision = settledRosterRevision(registry, rootFile, fileStorage);
	expect(revision).toBeDefined();
	expect(settledRosterRevision(registry, rootFile, new FileStorageSubclass())).toBeUndefined();

	const memory = new MemorySessionStorage();
	expect(settledRosterRevision(registry, rootFile, memory)).toBeUndefined();
	memory.writeTextSync(rootFile, await fileStorage.readText(rootFile));
	await ensurePersistedRoster(registry, rootFile, memory, "verified");
	expect(settledRosterRevision(registry, rootFile)).not.toBe(revision);
});

it("prefers a caller transcript written by another process after the foreign fallback", async () => {
	registerAgent("ForeignOnly", temp.join("foreign", "ForeignOnly.jsonl"), "parked");
	const url = "history://ForeignOnly";
	expect(await readText(url)).toContain("foreign-only progress");
	expect(await readText(url)).toContain("foreign-only progress");

	const local = path.join(artifactsDir, "ForeignOnly.jsonl");
	const header = transcript("external-caller", "").split("\n", 1)[0];
	try {
		const writer = Bun.spawn(
			[process.execPath, "-e", "await Bun.write(Bun.argv.at(-2), Bun.argv.at(-1));", local, `${header}\n`],
			{ stderr: "pipe", stdout: "ignore" },
		);
		const [exitCode, stderr] = await Promise.all([writer.exited, new Response(writer.stderr).text()]);
		expect(exitCode, stderr).toBe(0);
		const router = InternalUrlRouter.instance();
		expect(await router.locate(url, { sessionFile: rootFile })).toBe(local);
		expect(await readText(url)).toContain("# ForeignOnly (on disk)");
	} finally {
		await fs.rm(local, { force: true });
	}
});
