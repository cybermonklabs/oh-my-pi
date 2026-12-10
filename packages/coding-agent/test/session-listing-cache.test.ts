import { describe, expect, it, spyOn } from "bun:test";
import { listSessions, listSessionsForPicker } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { MemorySessionStorage, SessionReadConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const SESSION_DIR = "/sessions/project";

function writeSession(storage: MemorySessionStorage, file: string, firstPrompt: string): void {
	const header = { type: "session", id: "cache-id", cwd: "/repo", title: "T", timestamp: "2026-06-27T00:00:00.000Z" };
	const message = { type: "message", message: { role: "user", content: firstPrompt } };
	storage.writeTextSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
}

function setup(firstPrompt: string | null) {
	const storage = new MemorySessionStorage();
	const file = `${SESSION_DIR}/a.jsonl`;
	if (firstPrompt === null) storage.writeTextSync(file, "not json at all\n");
	else writeSession(storage, file, firstPrompt);
	return { storage, file, readSpy: spyOn(storage, "readTextSlices") };
}

describe("session listing scan cache", () => {
	it("serves an unchanged file from cache without re-reading it", async () => {
		const { storage, readSpy } = setup("first prompt");
		const first = await listSessions(SESSION_DIR, storage);
		expect(first.map(s => s.id)).toEqual(["cache-id"]);
		expect(await listSessions(SESSION_DIR, storage)).toEqual(first);
		expect(readSpy).toHaveBeenCalledTimes(1);
	});

	it("caches negative results for unparseable files", async () => {
		const { storage, readSpy } = setup(null);
		expect(await listSessions(SESSION_DIR, storage)).toEqual([]);
		expect(await listSessions(SESSION_DIR, storage)).toEqual([]);
		expect(readSpy).toHaveBeenCalledTimes(1);
	});

	// Size change: the active session growing. Same size, newer mtime: updateSessionTitle's in-place slot rewrite
	// (MemorySessionStorage stamps Date.now on write; advance the clock instead of sleeping).
	it.each([
		["size changes", "short", "a much longer replacement prompt"],
		["mtime changes even at identical size", "same-length", "SAME-LENGTH"],
	])("invalidates when the file's %s", async (_name, before, after) => {
		const { storage, file, readSpy } = setup(before);
		await listSessions(SESSION_DIR, storage);
		const nowSpy = spyOn(Date, "now").mockReturnValue(Date.now() + 10);
		writeSession(storage, file, after);
		nowSpy.mockRestore();
		expect((await listSessions(SESSION_DIR, storage))[0]?.firstMessage).toBe(after);
		expect(readSpy).toHaveBeenCalledTimes(2);
	});

	it("opens on recent unindexed rows, then reuses a large directory's prompts on reopen", async () => {
		const storage = new MemorySessionStorage();
		const pinned = new Set<string>();
		// Just over the old cache's 4096-file limit.
		const count = 4100;
		for (let i = 0; i < count; i++) writeSession(storage, `${SESSION_DIR}/${i}.jsonl`, `prompt ${i}`);
		const readSpy = spyOn(storage, "readTextSlices");
		const first = await listSessionsForPicker(SESSION_DIR, storage, pinned);
		expect(first.sessions.length).toBeGreaterThan(0);
		expect(first.sessions.length).toBeLessThan(count);
		expect(await first.complete).toHaveLength(count);
		expect(readSpy).toHaveBeenCalledTimes(count);

		const revisedPath = `${SESSION_DIR}/0.jsonl`;
		writeSession(storage, revisedPath, "update this session");
		const reopened = await listSessionsForPicker(SESSION_DIR, storage, pinned);
		expect(reopened.sessions.find(s => s.path === `${SESSION_DIR}/17.jsonl`)?.firstMessage).toBe("prompt 17");
		const revised = await reopened.complete;
		expect(revised.find(s => s.path === revisedPath)?.firstMessage).toBe("update this session");
		expect(revised).toHaveLength(count);
		expect(readSpy).toHaveBeenCalledTimes(count + 1);
	});

	it("does not report an empty scope when recent files are all hidden", async () => {
		const storage = new MemorySessionStorage();
		const older = `${SESSION_DIR}/older.jsonl`;
		const clock = spyOn(Date, "now").mockReturnValue(1);
		writeSession(storage, older, "still resumable");
		clock.mockReturnValue(2);
		for (let i = 0; i < 64; i++) {
			storage.writeTextSync(
				`${SESSION_DIR}/${i}.jsonl`,
				`${JSON.stringify({ type: "session", id: `stub-${i}` })}\n`,
			);
		}
		clock.mockRestore();

		const listing = await listSessionsForPicker(SESSION_DIR, storage, new Set());
		expect(listing.sessions.map(s => s.path)).toEqual([older]);
		expect((await listing.complete).map(s => s.path)).toEqual([older]);
	});
});
/**
 * A session `id` whose first prompt sits past the 4 KiB head window, behind a
 * leading entry of 8 KiB, and that has no reply: only the line scan finds the
 * prompt, and it reads to the end looking for a reply.
 */
function longPromptSession(id: string, prompt: string): string {
	return [
		JSON.stringify({ type: "session", id, cwd: "/repo", timestamp: "2026-06-27T00:00:00.000Z" }),
		JSON.stringify({ type: "custom", customType: "pad", data: "p".repeat(8 * 1024) }),
		JSON.stringify({ type: "message", message: { role: "user", content: prompt } }),
		JSON.stringify({ type: "custom", customType: "note", data: `after the prompt${"x".repeat(40 * 1024)}` }),
		"",
	].join("\n");
}

/** Memory storage whose first line scan of a file ends as `scan` says, given the file and the scan's visitor. */
class ScanFailingStorage extends MemorySessionStorage {
	#failed = false;

	constructor(readonly scan: (file: string, visit: (line: string) => boolean) => Promise<void>) {
		super();
	}

	override scanLines(filePath: string, visit: (line: string) => boolean): Promise<void> {
		if (this.#failed) return super.scanLines(filePath, visit);
		this.#failed = true;
		return this.scan(filePath, visit);
	}
}

describe("session listing line scan", () => {
	it("lists one body's header and prompt when a full rewrite races the scan", async () => {
		// If this regresses, the session picker lists a session another process rewrote with the old
		// body's id and the new body's first prompt, and keeps that pairing under the old stat.
		const file = `${SESSION_DIR}/raced.jsonl`;
		const storage = new ScanFailingStorage(async path => {
			storage.writeTextSync(path, longPromptSession("rewritten-id", "rewritten prompt"));
			throw new SessionReadConflictError(path);
		});
		storage.writeTextSync(file, longPromptSession("original-id", "original prompt"));

		const [listed] = await listSessions(SESSION_DIR, storage);
		const reads = spyOn(storage, "readTextSlices");
		const [again] = await listSessions(SESSION_DIR, storage);

		expect({
			listed: { id: listed?.id, firstMessage: listed?.firstMessage, size: listed?.size },
			again: { id: again?.id, firstMessage: again?.firstMessage },
			readsAgain: reads.mock.calls.length,
		}).toEqual({
			listed: { id: "rewritten-id", firstMessage: "rewritten prompt", size: storage.statSync(file).size },
			again: { id: "rewritten-id", firstMessage: "rewritten prompt" },
			readsAgain: 0,
		});
	});

	it("keeps the prompt the scan found before a read error", async () => {
		// If this regresses, a session whose storage fails partway through the scan, after the scan found
		// its first prompt, is listed as "(no messages)".
		const file = `${SESSION_DIR}/unreadable.jsonl`;
		const storage = new ScanFailingStorage(async (path, visit) => {
			const lines = (await storage.readText(path)).split("\n");
			for (const line of lines) {
				if (line.includes("after the prompt")) throw Object.assign(new Error("read failed"), { code: "EIO" });
				if (visit(line)) return;
			}
		});
		storage.writeTextSync(file, longPromptSession("unreadable-id", "found prompt"));

		const [listed] = await listSessions(SESSION_DIR, storage);

		expect({ id: listed?.id, firstMessage: listed?.firstMessage }).toEqual({
			id: "unreadable-id",
			firstMessage: "found prompt",
		});
	});
});
