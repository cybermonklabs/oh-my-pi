import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getRecentSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	listSessionTitles,
	lookupSessionTitle,
	recordSessionTitles,
} from "@oh-my-pi/pi-coding-agent/session/session-index";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useTempAgentDir, writeJsonl } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "../session-manager/helpers";

/** A read of a session file's bytes: the storage method, the file, and the byte offsets or windows it asked for. */
type SessionRead = [method: string, file: string, ...bytes: number[]];

/**
 * File storage that records each read of a session file's bytes, then serves it as file storage does. It is a
 * `FileSessionStorage`, so the listing treats it as file storage and consults the title index.
 */
class ReadCountingStorage extends FileSessionStorage {
	readonly reads: SessionRead[] = [];

	override readText(file: string, view?: "stored"): Promise<string> {
		this.reads.push(["readText", file]);
		return super.readText(file, view);
	}

	override readTextSync(file: string): string {
		this.reads.push(["readTextSync", file]);
		return super.readTextSync(file);
	}

	override readTextRangeSync(file: string, start: number, end: number): string {
		this.reads.push(["readTextRangeSync", file, start, end]);
		return super.readTextRangeSync(file, start, end);
	}

	override readTextFrom(file: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number }> {
		this.reads.push(["readTextFrom", file, offset]);
		return super.readTextFrom(file, offset, maxBytes);
	}

	override readChunks(file: string, fromByte?: number): AsyncIterable<Uint8Array> {
		this.reads.push(["readChunks", file, fromByte ?? 0]);
		return super.readChunks(file, fromByte);
	}

	override readTextSlices(
		file: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom?: boolean,
	): Promise<[string, string]> {
		this.reads.push(["readTextSlices", file, prefixBytes, suffixBytes]);
		return super.readTextSlices(file, prefixBytes, suffixBytes, keepBom);
	}

	override scanLines(file: string, visit: (line: string) => boolean): Promise<void> {
		this.reads.push(["scanLines", file]);
		return super.scanLines(file, visit);
	}
}

/**
 * Contracts for the history.db-backed recent-sessions path: a welcome row is listed only when its file's load
 * adopts a header, under that header's current title; a file with an indexed title costs one 4 KiB header read and
 * no other read, a legacy file's first listing scan backfills its index row, and ordering follows file mtime.
 */
describe("recent sessions title index", () => {
	const dirs = useTempAgentDir("omp-recent-titles-");

	// If this regresses, the welcome screen lists a file its open rejects, under a title only history.db still holds.
	it("lists an indexed session by its current title and drops it once its file holds no header", async () => {
		const session = SessionManager.create(dirs.cwd);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await session.setSessionName("Indexed title", "user");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const sessionFile = session.getSessionFile()!;
		await session.close();
		const sessionDir = path.dirname(sessionFile);

		const listed = await getRecentSessions(sessionDir);
		expect(listed.map(recent => ({ path: recent.path, name: recent.name }))).toEqual([
			{ path: sessionFile, name: "Indexed title" },
		]);

		// The index row outlives the truncation, but the file no longer holds a header its load adopts.
		fs.truncateSync(sessionFile, 0);
		expect([...listSessionTitles().values()]).toEqual(["Indexed title"]);
		expect(await getRecentSessions(sessionDir)).toEqual([]);
	});

	it("header-scans unindexed files in mtime order up to the limit, naming untitled ones by first prompt, and backfills the index", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		const writeSession = async (timestamp: string, title: string | undefined, prompt: string) => {
			const id = Bun.randomUUIDv7();
			const file = await writeJsonl(path.join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`), [
				{ type: "session", version: 4, id, timestamp, cwd: dirs.cwd, title },
				{ type: "message", id: "m1", parentId: null, message: { role: "user", content: prompt, timestamp: 1 } },
			]);
			fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
			return { id, file };
		};
		await writeSession("2024-01-01T00:00:00.000Z", "Oldest", "old prompt");
		const middle = await writeSession("2024-02-01T00:00:00.000Z", undefined, "middle prompt");
		const newest = await writeSession("2024-03-01T00:00:00.000Z", "Newest", "new prompt");
		expect(lookupSessionTitle(newest.id)).toBeUndefined();

		expect(await getRecentSessions(sessionDir, 2)).toMatchObject([
			{ path: newest.file, name: "Newest" },
			{ path: middle.file, name: "middle prompt" },
		]);
		expect(lookupSessionTitle(newest.id)).toBe("Newest");
	});

	// If this regresses, the welcome screen's cost grows with the session directory instead of its limit: it reads
	// files it never shows, or the tail and lines of a row whose indexed title its header already confirms.
	it("reads one 4 KiB header prefix for each of the four newest indexed sessions and no other file", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		fs.mkdirSync(sessionDir, { recursive: true });
		const titles = new Map<string, string>();
		const files: string[] = [];
		for (let index = 0; index < 50; index++) {
			const id = Bun.randomUUIDv7();
			const minute = String(index).padStart(2, "0");
			const mtime = new Date(`2024-01-01T00:${minute}:00.000Z`);
			const file = path.join(sessionDir, `2024-01-01T00-${minute}-00-000Z_${id}.jsonl`);
			const title = `Indexed ${index}`;
			const header = { type: "session", version: 4, id, timestamp: mtime.toISOString(), cwd: dirs.cwd, title };
			const message = {
				type: "message",
				id: "m1",
				parentId: null,
				message: { role: "user", content: `prompt ${index}`, timestamp: 1 },
			};
			fs.writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
			fs.utimesSync(file, mtime, mtime);
			titles.set(id, title);
			files.push(file);
		}
		recordSessionTitles(titles);
		const storage = new ReadCountingStorage();

		const recent = await getRecentSessions(sessionDir, 4, storage);

		const newest = files.slice(-4).reverse();
		expect(recent.map(session => ({ path: session.path, name: session.name }))).toEqual(
			newest.map((file, rank) => ({ path: file, name: `Indexed ${49 - rank}` })),
		);
		expect(storage.reads).toEqual(newest.map((file): SessionRead => ["readTextSlices", file, 4096, 0]));
	});
});
