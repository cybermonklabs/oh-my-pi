import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	findMostRecentSessionWithContinuation,
	findSessionContinuation,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { __saveDirsForTests, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as peek from "@oh-my-pi/pi-utils/peek-file";
import { byteSize, Longest, recordClient } from "../helpers/longest-value";
import { openLeaseDb } from "./sql-session-lease-fixture";

const SESSION_ID = "00000000-0000-7000-8000-0000000000a1";
const FILE_NAME = `2026-12-31T18-48-14-942Z_${SESSION_ID}.jsonl`;
const TIMESTAMP = "2026-12-31T18:48:14.942Z";
const LINE_PASS_READ_BYTES = 64 * 1024;
const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function transcriptLines(cwd: string): { lines: string[]; headLines: number } {
	const lines: string[] = [];
	const add = (entry: object): void => {
		lines.push(`${JSON.stringify(entry)}\n`);
	};
	add({ type: "session", version: CURRENT_SESSION_VERSION, id: SESSION_ID, timestamp: TIMESTAMP, cwd });
	add({
		type: "custom",
		customType: "committed-head",
		id: "c1",
		parentId: null,
		timestamp: TIMESTAMP,
		data: { systemPrompt: "s".repeat(38_000) },
	});
	const headLines = lines.length;
	add({
		type: "message",
		id: "m1",
		parentId: "c1",
		timestamp: TIMESTAMP,
		message: { role: "user", content: "first prompt", timestamp: 1 },
	});
	let parentId = "m1";
	for (let n = 2; n < 8; n++) {
		const text = `${n} ${"r".repeat(150_000)}`;
		const message =
			n % 2 === 0
				? {
						role: "assistant",
						content: [{ type: "text", text }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "test-model",
						usage: USAGE,
						stopReason: "stop",
						timestamp: n,
					}
				: { role: "user", content: text, timestamp: n };
		add({ type: "message", id: `m${n}`, parentId, timestamp: TIMESTAMP, message });
		parentId = `m${n}`;
	}
	add({
		type: "compaction",
		id: "k1",
		parentId,
		timestamp: TIMESTAMP,
		summary: "summary",
		firstKeptEntryId: parentId,
		tokensBefore: 100_000,
	});
	parentId = "k1";
	for (let n = 0; n < 120; n++) {
		add({
			type: "custom",
			customType: "session_exit",
			id: `x${n}`,
			parentId,
			timestamp: TIMESTAMP,
			data: { reason: "exit", pad: "p".repeat(300) },
		});
		parentId = `x${n}`;
	}
	return { lines, headLines };
}

class CountingStorage extends FileSessionStorage {
	wholeReads = 0;
	chunkReads: number[] = [];
	scans = 0;
	scanBytes = 0;

	constructor(readonly file: string) {
		super();
	}

	override async readText(filePath: string, view?: "stored"): Promise<string> {
		const text = await super.readText(filePath, view);
		if (path.resolve(filePath) === this.file) this.wholeReads++;
		return text;
	}

	override readChunks(
		filePath: string,
		fromByte?: number,
		view?: "stored",
		maxBytes?: number,
	): AsyncIterable<Uint8Array> {
		const chunks =
			view === "stored"
				? super.readChunks(filePath, fromByte ?? 0, view, maxBytes)
				: super.readChunks(filePath, fromByte);
		if (path.resolve(filePath) !== this.file) return chunks;
		const reads = this.chunkReads;
		const index = reads.push(0) - 1;
		return (async function* () {
			for await (const chunk of chunks) {
				reads[index] += chunk.byteLength;
				yield chunk;
			}
		})();
	}

	override scanLines(filePath: string, visit: (line: string) => boolean): Promise<void> {
		if (path.resolve(filePath) !== this.file) return super.scanLines(filePath, visit);
		this.scans++;
		return super.scanLines(filePath, line => {
			this.scanBytes += Buffer.byteLength(line) + 1;
			return visit(line);
		});
	}
}

function watchPeeks(file: string) {
	const spies = {
		peekFile: spyOn(peek, "peekFile"),
		peekFileSync: spyOn(peek, "peekFileSync"),
		peekFileEnds: spyOn(peek, "peekFileEnds"),
	};
	let kept: { headers: unknown[][]; ends: unknown[][] } | undefined;
	const ofFile = (calls: unknown[][]): unknown[][] =>
		calls.filter(call => typeof call[0] === "string" && path.resolve(call[0]) === file);
	return {
		read(size: number) {
			const { headers, ends } = kept ?? { headers: [], ends: [] };
			return {
				headerReads: headers.length,
				peekBytes:
					headers.reduce((sum, call) => sum + Math.min(size, call[1] as number), 0) +
					ends.reduce((sum, call) => sum + Math.min(size, (call[1] as number) + (call[2] as number)), 0),
			};
		},
		restore() {
			kept = {
				headers: [...ofFile(spies.peekFile.mock.calls), ...ofFile(spies.peekFileSync.mock.calls)],
				ends: ofFile(spies.peekFileEnds.mock.calls),
			};
			for (const spy of Object.values(spies)) spy.mockRestore();
		},
	};
}

describe("a restart reads its session once", () => {
	let restoreDirs: () => void;
	let root: TempDir;
	let cwd: string;
	let sessionDir: string;
	let file: string;
	let size: number;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		root = TempDir.createSync("@omp-restart-reads-");
		setAgentDir(root.path());
		cwd = root.join("work");
		fs.mkdirSync(cwd, { recursive: true });
		sessionDir = path.join(getSessionsDir(), "--work--");
		fs.mkdirSync(sessionDir, { recursive: true });
		file = path.resolve(sessionDir, FILE_NAME);
		fs.writeFileSync(file, transcriptLines(cwd).lines.join(""));
		size = fs.statSync(file).size;
	});

	afterEach(() => {
		restoreDirs();
		root.removeSync();
	});

	it("--continue reads the session whole once, and past that only its windows, the first prompt and one header", async () => {
		const storage = new CountingStorage(file);
		const peeks = watchPeeks(file);
		let manager: SessionManager;
		try {
			manager = await SessionManager.continueRecent(cwd, sessionDir, storage);
		} finally {
			peeks.restore();
		}
		expect(manager.getSessionFile()).toBe(file);
		await manager.close();
		const { headerReads, peekBytes } = peeks.read(size);
		const chunkBytes = storage.chunkReads.reduce((sum, bytes) => sum + bytes, 0);
		expect({
			wholeReads: storage.wholeReads,
			chunkBytes,
			scans: storage.scans,
			scanEndsAtPrompt: storage.scanBytes < LINE_PASS_READ_BYTES,
			headerReads,
			extraBytesUnder128KiB: peekBytes + storage.scanBytes + chunkBytes < 128 * 1024,
		}).toEqual({
			wholeReads: 1,
			chunkBytes: 0,
			scans: 1,
			scanEndsAtPrompt: true,
			headerReads: 1,
			extraBytesUnder128KiB: true,
		});
	});

	it("--resume of a path reads the session whole once", async () => {
		const storage = new CountingStorage(file);
		const peeks = watchPeeks(file);
		let manager: SessionManager;
		try {
			expect(await findSessionContinuation(file, storage)).toBeUndefined();
			manager = await SessionManager.open(file, undefined, storage, { throwIfMissing: true });
		} finally {
			peeks.restore();
		}
		expect(manager.getSessionFile()).toBe(file);
		expect(manager.getEntries().length).toBeGreaterThan(100);
		await manager.close();
		const { headerReads, peekBytes } = peeks.read(size);
		const chunkBytes = storage.chunkReads.reduce((sum, bytes) => sum + bytes, 0);
		expect({
			wholeReads: storage.wholeReads,
			chunkBytes,
			scans: storage.scans,
			headerReads,
			extraBytesUnder64KiB: peekBytes + chunkBytes < 64 * 1024,
		}).toEqual({ wholeReads: 1, chunkBytes: 0, scans: 0, headerReads: 1, extraBytesUnder64KiB: true });
	});

	it("the instrument counts a second whole read and a header read", async () => {
		const storage = new CountingStorage(file);
		const peeks = watchPeeks(file);
		try {
			await storage.readText(file);
			for await (const _ of storage.readChunks(file)) {
			}
			await peek.peekFile(file, 16 * 1024, bytes => bytes.byteLength);
		} finally {
			peeks.restore();
		}
		expect({
			wholeReads: storage.wholeReads,
			chunkBytes: storage.chunkReads,
			headerReads: peeks.read(size).headerReads,
		}).toEqual({ wholeReads: 1, chunkBytes: [size], headerReads: 1 });
	});

	it("--continue passes over a later session whose listed prompt holds no name text", async () => {
		const blankId = "00000000-0000-7000-8000-0000000000b2";
		const blank = path.resolve(sessionDir, `2026-12-31T18-50-00-000Z_${blankId}.jsonl`);
		const lines = [
			{ type: "session", version: CURRENT_SESSION_VERSION, id: blankId, timestamp: TIMESTAMP, cwd },
			{
				type: "custom",
				customType: "committed-head",
				id: "c1",
				parentId: null,
				timestamp: TIMESTAMP,
				data: { systemPrompt: "s".repeat(6_000) },
			},
			{
				type: "message",
				id: "m1",
				parentId: "c1",
				timestamp: TIMESTAMP,
				message: { role: "user", content: `${" ".repeat(5_000)}hello`, timestamp: 1 },
			},
		];
		fs.writeFileSync(blank, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		fs.utimesSync(file, new Date("2026-12-31T18:00:00Z"), new Date("2026-12-31T18:00:00Z"));
		fs.utimesSync(blank, new Date("2026-12-31T19:00:00Z"), new Date("2026-12-31T19:00:00Z"));
		const selected = await findMostRecentSessionWithContinuation(sessionDir, new FileSessionStorage());
		expect(selected?.path).toBe(file);
	});

	it("a header read that fails once still lets a fail-closed open go on in the live session", async () => {
		const peekFile = peek.peekFile;
		let failed = 0;
		const spy = spyOn(peek, "peekFile").mockImplementation(((target: string, ...rest: unknown[]) => {
			if (failed === 0 && path.resolve(target) === file) {
				failed++;
				return Promise.reject(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }));
			}
			return Reflect.apply(peekFile, peek, [target, ...rest]);
		}) as typeof peek.peekFile);
		let manager: SessionManager;
		try {
			manager = await SessionManager.open(file, undefined, new FileSessionStorage(), { throwIfMissing: true });
		} finally {
			spy.mockRestore();
		}
		expect({ failed, opened: manager.getSessionFile() }).toEqual({ failed: 1, opened: file });
		await manager.close();
	});
});

describe("the file store's line pass", () => {
	let root: TempDir;

	beforeEach(() => {
		root = TempDir.createSync("@omp-line-pass-");
	});

	afterEach(() => {
		root.removeSync();
	});

	it("reads no chunk past the one that holds the line it stops at", async () => {
		const file = root.join("lines.jsonl");
		const lines = Array.from({ length: 2000 }, (_, n) => `${JSON.stringify({ n, pad: "q".repeat(500) })}\n`);
		fs.writeFileSync(file, lines.join(""));
		const ranges = spyOn(peek, "readFileRange");
		let visited = 0;
		let calls: Array<[unknown, number, number]> = [];
		try {
			await new FileSessionStorage().scanLines(file, line => {
				visited++;
				return line.includes('"n":10,');
			});
		} finally {
			calls = [...ranges.mock.calls];
			ranges.mockRestore();
		}
		const requested = calls.reduce((sum, call) => sum + (call[2] - call[1]), 0);
		expect({ visited, requested }).toEqual({ visited: 11, requested: LINE_PASS_READ_BYTES });
	});

	it("visits each line whole across chunk ends, without its CR, the last one without a newline too", async () => {
		const file = root.join("edges.jsonl");
		const long = `{"text":"${"é😀".repeat(30_000)}"}`;
		const text = `\uFEFF{"first":1}\r\n${long}\n{"crlf":true}\r\n${long}\n{"last":true}`;
		fs.writeFileSync(file, text);
		const seen: string[] = [];
		await new FileSessionStorage().scanLines(file, line => {
			seen.push(line);
			return false;
		});
		expect(seen).toEqual(['{"first":1}', long, '{"crlf":true}', long, '{"last":true}']);
	});
});

describe("the SQL store's line pass", () => {
	it("--continue's selection fetches the parts at the session's start, not its first MiB", async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const dir = "/sessions/--work--";
		const key = `${dir}/${FILE_NAME}`;
		const writer = await db.open({ claims: false });
		const { lines, headLines } = transcriptLines("/work");
		await writer.writeText(key, lines.slice(0, headLines).join(""));
		const append = writer.openWriter(key);
		for (const line of lines.slice(headLines)) await append.append(line);
		await append.close();
		await writer.drain();
		const stored = Buffer.byteLength(lines.join(""));

		let fetched = 0;
		let recording = false;
		const store = await db.open({
			claims: false,
			load: false,
			wrap: client =>
				recordClient(client, new Longest(), undefined, (_query, rows) => {
					if (!recording) return;
					for (const row of rows as unknown[]) {
						if (row && typeof row === "object")
							for (const value of Object.values(row)) fetched += byteSize(value);
					}
				}),
		});
		recording = true;
		const selected = await findMostRecentSessionWithContinuation(dir, store);
		recording = false;
		expect(selected?.path).toBe(key);
		const selection = fetched;

		fetched = 0;
		recording = true;
		await store.readText(key);
		recording = false;
		expect({ wholeReadSeen: fetched >= stored, selectionUnder256KiB: selection < 256 * 1024 }).toEqual({
			wholeReadSeen: true,
			selectionUnder256KiB: true,
		});
	});
});
