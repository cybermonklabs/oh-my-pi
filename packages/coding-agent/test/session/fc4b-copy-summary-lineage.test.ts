import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * A copy of a session under a new id (`forkFrom`, `persistCopy`) holds the source's entries under the same ids. The
 * source's compactions carry the source's journal id as their provenance; the copy names that journal in its lineage,
 * so they stay valid there, as they do in a `fork()` or a branch (design 4b, 5.5a rule 2).
 */
const storage = new FileSessionStorage();

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

function assistant(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

async function compactedSession(dir: string): Promise<{ file: string; compactionId: string; source: SessionManager }> {
	const source = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	source.appendMessage(user("first turn"));
	source.appendMessage(assistant("first reply"));
	const compactionId = source.appendCompaction("the summary", undefined, source.appendMessage(user("kept")), 100);
	await source.flush();
	const file = source.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the source session has no file");
	return { file, compactionId, source };
}

async function reopen(file: string, dir: string): Promise<SessionManager> {
	const reopened = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
	if (!reopened.isHistoryLoaded()) await reopened.loadHistory();
	return reopened;
}

function expectCompaction(manager: SessionManager, compactionId: string): void {
	expect([...manager.getInvalidCompactionIds()]).toEqual([]);
	expect(manager.getEntry(compactionId)).toMatchObject({ type: "compaction", summary: "the summary" });
}

describe("a copy of a session under a new id keeps the source's compactions", () => {
	it("forkFrom, a fork of that fork, and each reopened", async () => {
		using dir = TempDir.createSync("@omp-fc4b-copy-lineage-");
		const { file, compactionId, source } = await compactedSession(dir.path());
		await source.close();

		const fork = await SessionManager.forkFrom(file, dir.path(), path.join(dir.path(), "fork"), storage, {
			suppressBreadcrumb: true,
		});
		expect(fork.getSessionId()).not.toBe(source.getSessionId());
		expectCompaction(fork, compactionId);
		await fork.flush();
		const forkFile = fork.getSessionFile()!;
		await fork.close();
		const reopened = await reopen(forkFile, path.dirname(forkFile));
		expectCompaction(reopened, compactionId);
		await reopened.close();

		const second = await SessionManager.forkFrom(forkFile, dir.path(), path.join(dir.path(), "fork2"), storage, {
			suppressBreadcrumb: true,
		});
		expectCompaction(second, compactionId);
		await second.close();

		// Control: the same file with the lineage taken out of its header no longer names the source's journal, and
		// the compaction is not used there.
		const lines = (await fs.readFile(forkFile, "utf8")).split("\n");
		// The header follows the file's title record.
		const headerAt = lines.findIndex(line => line !== "" && JSON.parse(line).type === "session");
		const header = JSON.parse(lines[headerAt]!) as Record<string, unknown>;
		expect(header.summaryJournalLineage).toContain(source.getSessionId());
		delete header.summaryJournalLineage;
		lines[headerAt] = JSON.stringify(header);
		const stripped = path.join(dir.path(), "stripped", path.basename(forkFile));
		await fs.mkdir(path.dirname(stripped), { recursive: true });
		await fs.writeFile(stripped, lines.join("\n"));
		const unlinked = await reopen(stripped, path.dirname(stripped));
		expect([...unlinked.getInvalidCompactionIds()]).toEqual([compactionId]);
		await unlinked.close();
	});

	it("persistCopy, reopened", async () => {
		using dir = TempDir.createSync("@omp-fc4b-copy-lineage-");
		const { compactionId, source } = await compactedSession(dir.path());
		const copy = await source.persistCopy({ sessionDir: path.join(dir.path(), "copy"), suppressBreadcrumb: true });
		expect(copy.getSessionId()).not.toBe(source.getSessionId());
		expectCompaction(copy, compactionId);
		await copy.flush();
		const copyFile = copy.getSessionFile()!;
		await copy.close();
		await source.close();
		const reopened = await reopen(copyFile, path.dirname(copyFile));
		expectCompaction(reopened, compactionId);
		await reopened.close();
	});
});
