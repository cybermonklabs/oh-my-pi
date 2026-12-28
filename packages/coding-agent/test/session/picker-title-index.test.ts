import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	closeSessionIndex,
	listSessionTitles,
	lookupSessionTitle,
	recordSessionTitles,
} from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { makeAssistantMessage } from "../session-manager/helpers";

/** Each storage read of session bytes, including the requested offsets or windows. */
type SessionRead = [method: string, file: string, ...bytes: number[]];

/** Keep file-storage/index behavior while recording every content-read method, as the welcome tests do. */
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
		this.reads.push(
			maxBytes === undefined ? ["readTextFrom", file, offset] : ["readTextFrom", file, offset, maxBytes],
		);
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

	override readStoredSlices(file: string, prefixBytes: number, suffixBytes: number) {
		this.reads.push(["readStoredSlices", file, prefixBytes, suffixBytes]);
		return super.readStoredSlices(file, prefixBytes, suffixBytes);
	}

	override scanLines(file: string, visit: (line: string) => boolean): Promise<void> {
		this.reads.push(["scanLines", file]);
		return super.scanLines(file, visit);
	}
}

/**
 * The resume picker validates indexed candidates' current headers before showing
 * preliminary rows. Its separate complete scan supplies body metadata and
 * backfills titles for the next listing.
 */
describe("resume picker title index", () => {
	let testAgentDir: string;
	let cwd: string;
	let agentState: AsyncDisposableStack;

	beforeEach(async () => {
		await using acquired = new AsyncDisposableStack();
		agentState = acquired;
		testAgentDir = acquired.adopt(fs.mkdtempSync(path.join(os.tmpdir(), "omp-picker-titles-")), dir =>
			removeSyncWithRetries(dir),
		);
		cwd = path.join(testAgentDir, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		useAgentDir(acquired, testAgentDir);
		acquired.defer(closeSessionIndex);
		closeSessionIndex();
		agentState = acquired.move();
	});

	afterEach(async () => {
		await agentState.disposeAsync();
	});

	async function createSession(title?: string): Promise<string> {
		const session = SessionManager.create(cwd);
		session.appendMessage({ role: "user", content: `prompt for ${title ?? "untitled"}`, timestamp: 1 });
		if (title) await session.setSessionName(title, "user");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const file = session.getSessionFile();
		if (!file) throw new Error("session did not materialize");
		await session.close();
		return file;
	}

	it("omits an indexed file with no loadable header, then completes with the unchanged full scan", async () => {
		const titled = await createSession("Indexed title");
		const untitled = await createSession();
		// The index row remains, but no load can adopt a header from this file.
		fs.truncateSync(titled, 0);
		expect([...listSessionTitles().values()]).toEqual(["Indexed title"]);

		const listing = await SessionManager.listForPicker(cwd);

		// No valid indexed candidates: the initial rows are the full scan's untitled fallback, not the rejected file.
		expect(listing.sessions.map(session => [session.path, session.title])).toEqual([[untitled, undefined]]);
		expect((await listing.complete).map(session => session.path)).toEqual([untitled]);
	});

	it("backfills legacy header titles and keeps valid indexed rows under their current title", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(cwd);
		fs.mkdirSync(sessionDir, { recursive: true });
		const id = Bun.randomUUIDv7();
		const legacy = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
		const header = { type: "session", version: 4, id, timestamp: "2024-01-01T00:00:00.000Z", cwd, title: "Legacy" };
		fs.writeFileSync(legacy, `${JSON.stringify(header)}\n`);
		expect(lookupSessionTitle(id)).toBeUndefined();

		// Nothing indexed: the first listing waits for the full scan.
		const first = await SessionManager.listForPicker(cwd);
		expect(first.sessions.map(session => session.title)).toEqual(["Legacy"]);
		await first.complete;

		expect(lookupSessionTitle(id)).toBe("Legacy");
		recordSessionTitles(new Map([[id, "Stale indexed title"]]));
		const second = await SessionManager.listForPicker(cwd);
		await second.complete;
		expect(second.sessions.map(session => [session.path, session.title, session.created.toISOString()])).toEqual([
			[legacy, "Legacy", "2024-01-01T00:00:00.000Z"],
		]);
	});

	// The first rows must not wait for body/tail reads; completion must still return prompt and status metadata. The
	// complete scan also reads each journal past its windows for the withheld decisions that may project what it shows.
	it("reads one 4 KiB header prefix for each of 50 indexed rows and accounts for the separate complete scan", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(cwd);
		fs.mkdirSync(sessionDir, { recursive: true });
		const titles = new Map<string, string>();
		const expected: Array<{ path: string; title: string; created: string; size: number; firstMessage: string }> = [];
		for (let index = 0; index < 50; index++) {
			const id = Bun.randomUUIDv7();
			const minute = String(index).padStart(2, "0");
			const mtime = new Date(`2024-01-01T00:${minute}:00.000Z`);
			const file = path.join(sessionDir, `2024-01-01T00-${minute}-00-000Z_${id}.jsonl`);
			const title = `Current ${index}`;
			// Creation comes from the adopted header, not the newer filename or mtime.
			const created = `2023-12-01T00:${minute}:00.000Z`;
			const header = { type: "session", version: 4, id, timestamp: created, cwd, title };
			const prompt = `prompt ${index}`;
			const user = {
				type: "message",
				id: "u1",
				parentId: null,
				message: { role: "user", content: prompt, timestamp: 1 },
			};
			const assistant = { type: "message", id: "a1", parentId: "u1", message: makeAssistantMessage() };
			const bodyEntry = { type: "custom", customType: "picker-read-fixture", data: "body ".repeat(16_384) };
			const last = { type: "message", id: "a2", parentId: "a1", message: makeAssistantMessage() };
			const body = [header, user, assistant, bodyEntry, last].map(entry => JSON.stringify(entry)).join("\n") + "\n";
			fs.writeFileSync(file, body);
			fs.utimesSync(file, mtime, mtime);
			titles.set(id, `Stale ${index}`);
			expected.push({ path: file, title, created, size: Buffer.byteLength(body), firstMessage: prompt });
		}
		const files = expected.map(row => row.path);
		recordSessionTitles(titles);
		const storage = new ReadCountingStorage();

		const listing = await SessionManager.listForPicker(cwd, sessionDir, storage, "directory");
		// Completion starts only after the first pass. It may already have queued a read before this await returns:
		// the first 50 reads are header validation, and every later read belongs to the complete scan; none is dropped.
		const firstPassReads = storage.reads.slice(0, files.length);
		const completed = await listing.complete;

		const newest = expected.toReversed();
		expect(
			listing.sessions.map(session => ({
				path: session.path,
				title: session.title,
				created: session.created.toISOString(),
				size: session.size,
			})),
		).toEqual(newest.map(row => ({ path: row.path, title: row.title, created: row.created, size: row.size })));
		const byFile = (a: SessionRead, b: SessionRead) => a[1].localeCompare(b[1]);
		expect(firstPassReads.toSorted(byFile)).toEqual(
			files.map((file): SessionRead => ["readTextSlices", file, 4096, 0]).toSorted(byFile),
		);
		expect(storage.reads.slice(files.length).toSorted(byFile)).toEqual(
			files
				.flatMap((file): SessionRead[] => [
					["readTextSlices", file, 4096, 32768],
					["scanLines", file],
				])
				.toSorted(byFile),
		);
		expect(
			completed.map(session => ({
				path: session.path,
				title: session.title,
				created: session.created.toISOString(),
				size: session.size,
				firstMessage: session.firstMessage,
				status: session.status,
			})),
		).toEqual(newest.map(row => ({ ...row, status: "complete" })));
	});

	it("shows the complete scan's prompt withheld by a decision between its windows", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(cwd);
		fs.mkdirSync(sessionDir, { recursive: true });
		const id = Bun.randomUUIDv7();
		const file = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
		const disputed = "The disputed prompt is cedar.";
		const stamp = "2024-01-01T00:00:00.000Z";
		const header = { type: "session", version: 4, id, timestamp: stamp, cwd, title: "Withheld prompt" };
		const user = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: stamp,
			message: { role: "user", content: disputed, timestamp: 1 },
		};
		const assistant = {
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: stamp,
			message: makeAssistantMessage(),
		};
		const padding = (entryId: string, parentId: string) => ({
			type: "custom",
			id: entryId,
			parentId,
			timestamp: stamp,
			customType: "picker-read-fixture",
			data: "body ".repeat(16_384),
		});
		// The decision lies past the 4 KiB head and before the 32 KiB tail: only a read of the journal finds it.
		const decision = {
			type: "custom",
			id: "conflict-u1",
			parentId: "p1",
			timestamp: stamp,
			customType: "fork_conflict",
			data: {
				conflictId: "conflict-u1",
				entryId: "u1",
				journal: { path: path.join(sessionDir, "left.jsonl"), sessionId: Bun.randomUUIDv7() },
				linePosition: 1,
			},
		};
		const last = { type: "message", id: "a2", parentId: "p2", timestamp: stamp, message: makeAssistantMessage() };
		const entries = [header, user, assistant, padding("p1", "a1"), decision, padding("p2", "conflict-u1"), last];
		const body = `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
		fs.writeFileSync(file, body);
		const storage = new ReadCountingStorage();

		const listing = await SessionManager.listForPicker(cwd, sessionDir, storage, "directory");
		const [row] = await listing.complete;
		expect(row?.path).toBe(file);
		expect(row?.firstMessage).not.toContain(disputed);
		expect(row?.allMessagesText).not.toContain(disputed);
		expect(storage.reads).toContainEqual(["scanLines", file]);
		expect(row?.firstMessage).toContain("Entry u1 withheld");
	});
});
