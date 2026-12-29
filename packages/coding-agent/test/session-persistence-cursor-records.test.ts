import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, CursorHistoryPayload } from "@oh-my-pi/pi-ai";
import { BlobStore, isBlobRef, parseBlobRef, type SessionBlobTier } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	resolveBlobRefsInEntries,
	resolveBlobRefsInEntriesSync,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { assistantMsg } from "./utilities";

const root = TempDir.createSync("@session-cursor-records-");
afterAll(() => root.removeSync());
let storeCount = 0;
const newStore = (tier?: SessionBlobTier) => new BlobStore(path.join(root.path(), String(storeCount++)), tier);

const record = (role: string, fill: string, length: number) =>
	JSON.stringify({ role, content: fill.repeat(length), providerOptions: { cursor: { requestId: "r1" } } });

function cursorEntry(id: string, records: string[]): SessionMessageEntry {
	const payload: CursorHistoryPayload = { type: "cursorHistory", wireRoute: "route", digest: "digest", records };
	const message: AssistantMessage = {
		...assistantMsg("hi"),
		api: "cursor-agent",
		provider: "cursor",
		model: "claude",
		providerPayload: payload,
	};
	return { type: "message", id, parentId: null, timestamp: new Date(0).toISOString(), message };
}

const recordsOf = (entry: FileEntry): string[] | undefined => {
	if (entry.type !== "message" || entry.message.role !== "assistant") return undefined;
	const payload = entry.message.providerPayload;
	return payload?.type === "cursorHistory" ? payload.records : undefined;
};

describe("Cursor server record persistence", () => {
	it("stores large records once in the blob store and restores them verbatim on load", async () => {
		const store = newStore();
		const user = record("user", "u", 20);
		const tool = record("tool", "t", 200_000);
		const reply = record("assistant", "a", 5_000);
		const first = cursorEntry("a1", [user, tool]);
		const second = cursorEntry("a2", [user, tool, reply]);

		const lines = [first, second].map(entry => JSON.stringify(prepareEntryForPersistence(entry, store)));
		const persisted = lines.map(line => JSON.parse(line) as FileEntry);
		for (const line of lines) expect(line.length).toBeLessThan(2_000);
		expect(recordsOf(persisted[0])?.[0]).toBe(user);
		expect(isBlobRef(recordsOf(persisted[0])?.[1] ?? "")).toBe(true);
		expect(recordsOf(persisted[1])?.[1]).toBe(recordsOf(persisted[0])?.[1]);
		// The live entries keep their records.
		expect(recordsOf(first)).toEqual([user, tool]);

		await resolveBlobRefsInEntries(persisted, store);
		expect(recordsOf(persisted[0])).toEqual([user, tool]);
		expect(recordsOf(persisted[1])).toEqual([user, tool, reply]);
	});

	it("keeps Cursor records local-only on persist and repeated SQL resume", async () => {
		const client = new SQL("sqlite::memory:");
		try {
			const storage = await SqlSessionStorage.create({ client });
			const store = newStore(storage.blobTier);
			const tool = record("tool", "t", 4_000);
			const line = JSON.stringify(prepareEntryForPersistence(cursorEntry("a1", [tool]), store));
			const sessionPath = "/sessions/cursor.jsonl";
			expect(isBlobRef(recordsOf(JSON.parse(line) as FileEntry)?.[0] ?? "")).toBe(true);
			await storage.writeText(sessionPath, `${line}\n`);
			await storage.drain();
			expect(await client.unsafe("SELECT sha256 FROM omp_session_files_blobs")).toEqual([]);

			for (let resume = 0; resume < 2; resume++) {
				const entries = [JSON.parse(line) as FileEntry];
				await resolveBlobRefsInEntries(entries, store, sessionPath);
				expect(recordsOf(entries[0])).toEqual([tool]);
			}
			await storage.drain();
			expect(await client.unsafe("SELECT sha256 FROM omp_session_files_blobs")).toEqual([]);
			expect(await client.unsafe("SELECT path, sha256 FROM omp_session_files_refs")).toEqual([
				{ path: sessionPath, sha256: new Bun.SHA256().update(tool).digest("hex") },
			]);
		} finally {
			await client.end();
		}
	});

	it("drops the payload of a turn whose record blob is gone instead of replaying the ref", () => {
		const store = newStore();
		const tool = record("tool", "t", 4_000);
		const kept = cursorEntry("a1", [record("tool", "k", 4_000)]);
		const lost = cursorEntry("a2", [record("user", "u", 20), tool]);
		const persisted = [kept, lost].map(
			entry => JSON.parse(JSON.stringify(prepareEntryForPersistence(entry, store))) as FileEntry,
		);
		fs.rmSync(path.join(store.dir, parseBlobRef(recordsOf(persisted[1])?.[1] ?? "") ?? ""));

		resolveBlobRefsInEntriesSync(persisted, store);
		expect(recordsOf(persisted[0])).toEqual(recordsOf(kept));
		const message = (persisted[1] as SessionMessageEntry).message;
		expect(message.role === "assistant" && message.providerPayload).toBeUndefined();
	});
});
