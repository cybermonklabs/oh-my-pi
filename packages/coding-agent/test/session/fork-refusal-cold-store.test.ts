/**
 * A fork whose source holds another session than the one the caller named (`sourceSessionId`) is refused before
 * anything is written, and the store of older entries its load opened is closed then: no caller gets the refused
 * fork to close, so the store would otherwise stay open until a collection.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { assertStoredSessionRange } from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const MiB = 1024 * 1024;
const FILE = "/sessions/p/source.jsonl";
const TIMESTAMP = "2026-11-18T00:00:00.000Z";

/**
 * A transcript past the 8 MiB above which a load streams, with a compaction in its first MiB that keeps from `u2`:
 * the load moves the older `u1` to a store of older entries.
 */
const COMPACTED_BODY = [
	{ type: "session", version: 3, id: "source", timestamp: TIMESTAMP, cwd: "/tmp" },
	{
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: TIMESTAMP,
		message: { role: "user", content: "older ".repeat(200), timestamp: 1 },
	},
	{
		type: "message",
		id: "u2",
		parentId: "u1",
		timestamp: TIMESTAMP,
		message: { role: "user", content: "kept", timestamp: 2 },
	},
	{
		type: "compaction",
		id: "c1",
		parentId: "u2",
		timestamp: TIMESTAMP,
		summary: "summary",
		firstKeptEntryId: "u2",
		tokensBefore: 1000,
	},
	{ type: "custom", id: "pad", parentId: "c1", timestamp: TIMESTAMP, customType: "pad", data: "x".repeat(9 * MiB) },
]
	.map(entry => `${JSON.stringify(entry)}\n`)
	.join("");

/** In-memory storage that streams a transcript 1 MiB at a time and reads exact ranges, as file storage does. */
class StreamingStorage extends MemorySessionStorage {
	async *readChunks(path: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncGenerator<Uint8Array> {
		const end = view === "stored" && maxBytes !== undefined ? fromByte + maxBytes : undefined;
		const bytes = Buffer.from(super.readTextSync(path), "utf8").subarray(fromByte, end);
		for (let start = 0; start < bytes.byteLength; start += MiB) yield bytes.subarray(start, start + MiB);
	}

	async readBytesRange(path: string, start: number, bytes: number): Promise<Uint8Array> {
		assertStoredSessionRange(start, bytes);
		return new Uint8Array(Buffer.from(super.readTextSync(path), "utf8").subarray(start, start + bytes));
	}
}

const restores: Array<() => void> = [];
afterEach(() => {
	for (const restore of restores.splice(0)) restore();
});

/** The session keys stored under the fork directory now. */
function forkKeys(storage: MemorySessionStorage): string[] {
	try {
		return storage.listFilesSync("/sessions/forks", "*.jsonl").sort();
	} catch {
		return [];
	}
}

describe("a fork refused for naming another session", () => {
	it("closes the store of older entries its load opened, and forks nothing", async () => {
		const storage = new StreamingStorage();
		storage.writeTextSync(FILE, COMPACTED_BODY);

		// The control: the same fork of the session it names loads into a store of older entries, so a refusal that
		// closes none below is a store left open, not a load that never opened one.
		const fork = await SessionManager.forkFrom(FILE, "/tmp", "/sessions/forks", storage, {
			suppressBreadcrumb: true,
			sourceSessionId: "source",
		});
		try {
			expect(fork.coldStoreStats().coldEntries).toBeGreaterThan(0);
		} finally {
			await fork.close();
		}
		const keysBefore = forkKeys(storage);

		const closes = spyOn(ColdEntryStore.prototype, "close");
		restores.push(() => closes.mockRestore());
		await expect(
			SessionManager.forkFrom(FILE, "/tmp", "/sessions/forks", storage, {
				suppressBreadcrumb: true,
				sourceSessionId: "another",
			}),
		).rejects.toThrow(`it holds session source, not session another the fork was opened for. Nothing was forked.`);
		expect(closes).toHaveBeenCalledTimes(1);
		expect(forkKeys(storage)).toEqual(keysBefore);
	}, 60_000);
});
