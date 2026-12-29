import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	listSessionTitles,
	lookupSessionTitle,
	recordSessionTitles,
} from "@oh-my-pi/pi-coding-agent/session/session-index";
import { parseSessionFileName, resolveResumeTarget } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { syncTranscriptIndex } from "@oh-my-pi/pi-coding-agent/session/transcript-index";
import { listPanelPastSessions } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/panel-sessions";
import { useTempAgentDir } from "../helpers/session-dirs-3";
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
	const dirs = useTempAgentDir("omp-picker-titles-");

	async function createSession(title?: string, cwd = dirs.cwd): Promise<string> {
		const session = SessionManager.create(cwd);
		session.appendMessage({ role: "user", content: `prompt for ${title ?? "untitled"}`, timestamp: 1 });
		if (title) await session.setSessionName(title, "user");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const file = session.getSessionFile()!;
		await session.close();
		return file;
	}

	it("omits an indexed file with no loadable header, then completes with the unchanged full scan", async () => {
		const titled = await createSession("Indexed title");
		const untitled = await createSession();
		// The index row remains, but no load can adopt a header from this file.
		fs.truncateSync(titled, 0);
		expect([...listSessionTitles().values()]).toEqual(["Indexed title"]);

		const listing = await SessionManager.listForPicker(dirs.cwd);

		// No valid indexed candidates: the initial rows are the full scan's untitled fallback, not the rejected file.
		expect(listing.sessions.map(session => [session.path, session.title])).toEqual([[untitled, undefined]]);
		expect((await listing.complete).map(session => session.path)).toEqual([untitled]);
	});

	it("groups a cold All projects row under its real hyphenated directory before the title scan completes", async () => {
		const cwd = path.join(dirs.cwd, "design-system");
		fs.mkdirSync(cwd);
		const titled = await createSession("Draft guidelines", cwd);
		await syncTranscriptIndex();
		// Past the 4 KiB prefix, the first-paint row is built from the header read alone, before the title scan.
		const pad = { type: "custom", customType: "pad", id: "pad", parentId: null, data: "x".repeat(8192) };
		fs.appendFileSync(titled, `${JSON.stringify(pad)}\n`);
		const listing = await SessionManager.listAllForPicker();
		expect(listing.sessions.find(row => row.path === titled)?.cwd).toBe(cwd);
		expect((await listing.complete).map(row => row.path)).toEqual([titled]);
	});

	it("reads a real project header for the first All projects rows when no transcript index exists", async () => {
		const titled = await createSession("Draft guidelines");
		const listing = await SessionManager.listAllForPicker();
		expect(listing.sessions.find(row => row.path === titled)).toMatchObject({
			cwd: dirs.cwd,
			size: fs.statSync(titled).size,
		});
		await listing.complete;
	});

	it("backfills legacy header titles and keeps valid indexed rows under their current title", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		fs.mkdirSync(sessionDir, { recursive: true });
		const id = Bun.randomUUIDv7();
		const legacy = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
		const timestamp = "2024-01-01T00:00:00.000Z";
		fs.writeFileSync(
			legacy,
			`${JSON.stringify({ type: "session", version: 4, id, timestamp, cwd: dirs.cwd, title: "Legacy" })}\n`,
		);
		expect(lookupSessionTitle(id)).toBeUndefined();

		// Nothing indexed: the first listing reads the recent header.
		const first = await SessionManager.listForPicker(dirs.cwd);
		expect(first.sessions.map(session => session.title)).toEqual(["Legacy"]);
		await first.complete;

		expect(lookupSessionTitle(id)).toBe("Legacy");
		recordSessionTitles(new Map([[id, "Stale indexed title"]]));
		const second = await SessionManager.listForPicker(dirs.cwd);
		await second.complete;
		expect(second.sessions.map(session => [session.path, session.title, session.created.toISOString()])).toEqual([
			[legacy, "Legacy", timestamp],
		]);
	});

	it("leaves side panel chats out of both picker passes and out of --continue", async () => {
		const terminal = await createSession("Terminal chat");
		process.env.PI_SESSION_ORIGIN = "chrome";
		try {
			await createSession("Panel chat");
		} finally {
			delete process.env.PI_SESSION_ORIGIN;
		}
		const listing = await SessionManager.listForPicker(dirs.cwd);
		expect(listing.sessions.map(session => session.path)).toEqual([terminal]);
		expect((await listing.complete).map(session => session.path)).toEqual([terminal]);
		const resumed = await SessionManager.continueRecent(dirs.cwd);
		expect(resumed.getSessionFile()).toBe(terminal);
		await resumed.close();
	});

	it("lists only side panel chats as the panel's past sessions, newest first", async () => {
		await createSession("Terminal chat");
		process.env.PI_SESSION_ORIGIN = "chrome";
		let older: string;
		let newer: string;
		try {
			older = await createSession("Find my orders");
			newer = await createSession("Compare prices");
		} finally {
			delete process.env.PI_SESSION_ORIGIN;
		}
		fs.utimesSync(older, new Date(1_000_000), new Date(1_000_000));

		const past = await listPanelPastSessions([dirs.cwd]);
		expect(past.map(session => [session.path, session.title, session.cwd])).toEqual([
			[newer, "Compare prices", dirs.cwd],
			[older, "Find my orders", dirs.cwd],
		]);
	});

	it("still resumes a side panel chat by explicit id, from its project and from another", async () => {
		process.env.PI_SESSION_ORIGIN = "chrome";
		let panel: string;
		try {
			panel = await createSession("Panel chat");
		} finally {
			delete process.env.PI_SESSION_ORIGIN;
		}
		const id = parseSessionFileName(panel)?.id;
		if (!id) throw new Error("session file name records no id");

		expect((await resolveResumeTarget(id, dirs.cwd))?.session.path).toBe(panel);
		const elsewhere = path.join(dirs.dir, "elsewhere");
		fs.mkdirSync(elsewhere);
		expect((await resolveResumeTarget(id, elsewhere))?.session.path).toBe(panel);
	});

	// The first rows must not wait for body/tail reads; completion must still return prompt and status metadata.
	it("reads one 4 KiB header prefix for each of 50 indexed rows and accounts for the separate complete scan", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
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
			const header = { type: "session", version: 4, id, timestamp: created, cwd: dirs.cwd, title };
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

		const listing = await SessionManager.listForPicker(dirs.cwd, sessionDir, storage, "directory");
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
			files.map((file): SessionRead => ["readTextSlices", file, 4096, 32768]).toSorted(byFile),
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
});
