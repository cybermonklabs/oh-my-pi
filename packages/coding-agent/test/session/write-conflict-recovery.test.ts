/**
 * A full rewrite that meets entries another writer appended to the session
 * file (one without the ownership lease: an older omp, an external tool) reads
 * the file back, keeps those entries and republishes. The read-back streams
 * the stored transcript (windows of at most 1 MiB on the synchronous path), so
 * these sessions span several windows, with a multibyte character across the
 * first window's edge, and must adopt exactly the entries a parse of the whole
 * file finds. A read-back that another writer's full write cut off mid-read
 * (`SessionReadConflictError`, which SQL storage's chunked read raises) reads
 * the file again instead of taking it for another session's. A file another
 * writer renamed over the session at the size this session expects is told
 * apart by which file it is: the next write reads it back too, while this
 * session's own publishes, moves and handovers keep the file it expects.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	SessionManager,
	SessionMoveRefusedError,
	SessionPersistenceIndeterminateError,
	type SessionPersistenceNotice,
	SessionExclusiveStopError,
	WRITE_CONFLICT_READ,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type ExpectedFile,
	FileSessionStorage,
	MemorySessionStorage,
	SessionLockError,
	SessionReadConflictError,
	type SessionFileIdentity,
	type SessionStorage,
	type SessionStorageMoveOptions,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	tryAcquireSessionLease,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, installFullDisk } from "../helpers/refusing-session-stores";
import { MEMORY_STORES, memoryWindowStore } from "../helpers/memory-window-store";

/** The most a synchronous read-back reads at once. */
const WINDOW_BYTES = 1024 * 1024;
/** Four UTF-8 bytes, so a window edge can fall inside it. */
const WIDE_CHARACTER = "😀";
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
/** A line cut off mid-record: the next append replaces the whole file synchronously. */
const TORN_LINE = '{"type":"message"\n';

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: 1 };
}

/**
 * A titled session of four user turns of about 1.2 MB each, the first padded
 * so that the first read window ends inside a {@link WIDE_CHARACTER}.
 */
function transcriptAcrossWindows(id: string, cwd: string): string {
	const slot = serializeTitleSlot({ title: "Long session", source: "user", updatedAt: TIMESTAMP });
	const header = `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: TIMESTAMP, cwd })}\n`;
	const run = WIDE_CHARACTER.repeat(300_000);
	const turnLine = (entryId: string, parentId: string | null, content: string) =>
		`${JSON.stringify({ type: "message", id: entryId, parentId, timestamp: TIMESTAMP, message: userTurn(content) })}\n`;
	// Bytes before the first turn's run of wide characters, without padding.
	const marked = turnLine("t0", null, "<run>");
	const runStart = Buffer.byteLength(slot + header + marked.slice(0, marked.indexOf("<run>")));
	const pad = "a".repeat((((WINDOW_BYTES - runStart - 2) % 4) + 4) % 4);
	const lines = [slot, header, turnLine("t0", null, pad + run)];
	for (let turn = 1; turn < 4; turn++) lines.push(turnLine(`t${turn}`, `t${turn - 1}`, `turn ${turn} ${run}`));
	return lines.join("");
}

interface Storages {
	/** The storage the session under test writes through. */
	ours: SessionStorage;
	/** The storage the other writer, and the later reader, use. */
	other: SessionStorage;
	/** Each byte range `ours` decoded through `readTextRangeSync`. */
	ranges: Array<{ bytes: number; text: string }>;
}

/** File storage whose range reader fails: file storage reads the file's windows itself. */
async function fileStorages(file: string, content: string): Promise<Storages> {
	await Bun.write(file, content);
	const ours: SessionStorage = new FileSessionStorage();
	ours.readTextRangeSync = () => {
		throw new Error("File storage reads the file's windows itself, not through its range reader");
	};
	return { ours, other: new FileSessionStorage(), ranges: [] };
}

/** An in-memory store that reads byte ranges synchronously, recording each range it decoded. */
async function rangeReadingMemoryStorages(file: string, content: string): Promise<Storages> {
	const memory = new MemorySessionStorage();
	memory.writeTextSync(file, content);
	const ranges: Storages["ranges"] = [];
	const ours: SessionStorage = memory;
	ours.readTextRangeSync = (filePath, start, end) => {
		const bytes = Buffer.from(memory.readTextSync(filePath), "utf8");
		const stop = Math.min(end, bytes.length);
		const text = bytes.toString("utf8", Math.min(start, stop), stop);
		ranges.push({ bytes: Math.max(0, stop - start), text });
		return text;
	};
	return { ours, other: memory, ranges };
}

function open(file: string, storage: SessionStorage): Promise<SessionManager> {
	return SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
}

/** File storage that runs `race` just before each synchronous whole publish to `raced`. */
class RacedSyncPublishes extends FileSessionStorage {
	race: (() => void) | undefined;
	raced: string | undefined;

	override writeLinesSync(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		if (fpath === this.raced) this.race?.();
		super.writeLinesSync(fpath, lines, options);
	}
}

describe("conflict recovery of a session file another writer appended to", () => {
	it.each([
		{ path: "an atomic rewrite, reading the stored chunk stream", storages: fileStorages, tornTail: false },
		{ path: "a synchronous rewrite, reading windows of the file itself", storages: fileStorages, tornTail: true },
		{
			path: "a synchronous rewrite on a store that reads windows through readTextRangeSync",
			storages: rangeReadingMemoryStorages,
			tornTail: true,
		},
	])("adopts exactly the entries a whole parse of the file finds, after $path", async ({ storages, tornTail }) => {
		using dir = TempDir.createSync("@omp-conflict-recovery-");
		const file = path.join(dir.path(), "session.jsonl");
		const content = transcriptAcrossWindows(path.basename(dir.path()), dir.path());
		const { ours: ourStorage, other, ranges } = await storages(file, tornTail ? content + TORN_LINE : content);
		const ours = await open(file, ourStorage);
		const ourBranch = ours.getBranch().map(entry => entry.id);
		const ourIds = new Set(ours.getEntries().map(entry => entry.id));

		const theirs = await open(file, other);
		theirs.appendMessage(userTurn(`their turn ${WIDE_CHARACTER.repeat(1000)}`));
		theirs.appendMessage(userTurn("their second turn"));
		await theirs.close();
		const expected = (parseSessionContent(await other.readText(file)).entries.slice(1) as SessionEntry[]).filter(
			entry => !ourIds.has(entry.id),
		);
		expect(expected.length).toBeGreaterThanOrEqual(2);

		const notices: SessionPersistenceNotice[] = [];
		const errors: Error[] = [];
		ours.onPersistenceNotice(notice => notices.push(notice));
		ours.onPersistenceError(error => errors.push(error));
		if (tornTail) ours.appendMessage(userTurn("our turn after the conflict"));
		else await ours.rewriteEntries();
		await ours.flush();

		const adopted = ours.getEntries().filter(entry => expected.some(found => found.id === entry.id));
		expect(JSON.parse(JSON.stringify(adopted))).toEqual(JSON.parse(JSON.stringify(expected)));
		expect(
			ours
				.getBranch()
				.map(entry => entry.id)
				.slice(0, ourBranch.length),
		).toEqual(ourBranch);
		expect(ours.getSessionFile()).toBe(file);
		expect(notices).toEqual([]);
		expect(errors).toEqual([]);
		await ours.close();

		const reopened = await open(file, other);
		expect(reopened.getEntries().filter(entry => expected.some(found => found.id === entry.id))).toHaveLength(
			expected.length,
		);
		await reopened.close();
		if (ourStorage instanceof MemorySessionStorage) {
			expect(ranges.length).toBeGreaterThan(1);
			expect(ranges.every(range => range.bytes <= WINDOW_BYTES)).toBe(true);
			// The first window ended inside a wide character, which the next window read whole.
			expect(ranges[0]!.text.endsWith("\uFFFD")).toBe(true);
		}
	});

	// Regressed: another writer's full rewrite that lands between two windows of a synchronous read-back
	// makes the session keep a mix of both bodies' entries, and its retried rewrite, sized against that
	// mix, publishes over the other writer's body and erases the entries of it the mix lacks.
	it("adopts one body's entries, or moves off, when another writer rewrites the file between two windows of a synchronous read-back", async () => {
		using dir = TempDir.createSync("@omp-conflict-recovery-");
		const file = path.join(dir.path(), "session.jsonl");
		const content = transcriptAcrossWindows(path.basename(dir.path()), dir.path());
		const turnLine = (entryId: string, parentId: string, text: string) =>
			`${JSON.stringify({ type: "message", id: entryId, parentId, timestamp: TIMESTAMP, message: userTurn(text) })}\n`;
		// What the other writer leaves first: its turns appended to ours.
		const appended = `${content}${turnLine("x1", "t3", "their turn")}${turnLine("x2", "x1", "their second turn")}`;
		// Its later full rewrite: a turn before ours, inside the read-back's first window, and one after them.
		const headerEnd = content.indexOf("\n", content.indexOf('"type":"session"')) + 1;
		const rewritten = `${content.slice(0, headerEnd)}${turnLine("f1", "t3", "their branch turn")}${content.slice(headerEnd)}${turnLine("g1", "t3", "their later turn")}`;
		const storage = new MemorySessionStorage();
		storage.writeTextSync(file, content + TORN_LINE);
		const ours = await open(file, storage);
		const notices: SessionPersistenceNotice[] = [];
		ours.onPersistenceNotice(notice => notices.push(notice));
		storage.writeTextSync(file, appended);
		let windows = 0;
		const rangeReader: SessionStorage = storage;
		rangeReader.readTextRangeSync = (filePath, start, end) => {
			const bytes = Buffer.from(storage.readTextSync(filePath), "utf8");
			const stop = Math.min(end, bytes.length);
			const text = bytes.toString("utf8", Math.min(start, stop), stop);
			// The other writer's full rewrite lands right after the read-back's first window.
			if (++windows === 1) storage.writeTextSync(filePath, rewritten);
			return text;
		};

		const ourTurn = ours.appendMessage(userTurn("our turn after the conflict"));
		await ours.flush();

		expect(windows).toBeGreaterThan(1);
		if (notices.some(notice => notice.reason === "contested")) {
			expect(storage.readTextSync(file)).toBe(rewritten);
		} else {
			const adopted = ours
				.getEntries()
				.map(entry => entry.id)
				.filter(entryId => /^[xfg]\d$/.test(entryId));
			expect([
				["x1", "x2"],
				["f1", "g1"],
			]).toContainEqual(adopted);
			const stored = parseSessionContent(storage.readTextSync(file)).entries.map(entry => entry.id);
			expect(stored).toEqual(expect.arrayContaining([...adopted, ourTurn]));
		}
		await ours.close();
	});

	it("moves to a sibling as contested after three reads when another writer appends before every synchronous rewrite, leaving the file as that writer left it", async () => {
		using dir = TempDir.createSync("@omp-conflict-raced-");
		const file = await paddedSession(dir);
		// A torn record: the next append replaces the whole file synchronously.
		fs.appendFileSync(file, TORN_LINE);
		const storage = new RacedSyncPublishes();
		const ours = await open(file, storage);
		const notices: SessionPersistenceNotice[] = [];
		const errors: Error[] = [];
		ours.onPersistenceNotice(notice => notices.push(notice));
		ours.onPersistenceError(error => errors.push(error));
		let parentId = ours.getLeafId();
		let races = 0;
		let left = "";
		storage.raced = file;
		storage.race = () => {
			// Well past the bound of three reads: a write that never moves off fails here instead of spinning.
			if (races === 8) return;
			const id = `r${races++}`;
			const turn = { type: "message", id, parentId, timestamp: TIMESTAMP, message: userTurn(`racing turn ${id}`) };
			fs.appendFileSync(file, `${JSON.stringify(turn)}\n`);
			parentId = id;
			left = fs.readFileSync(file, "utf8");
		};
		const reads = conflictReads();

		ours.appendMessage(userTurn("our turn after the conflict"));
		await ours.flush();

		const sibling = ours.getSessionFile();
		if (!sibling) throw new Error("Expected a session file");
		expect({
			races,
			reads: conflictReads() - reads,
			notices,
			errors,
			unchanged: fs.readFileSync(file, "utf8") === left,
		}).toEqual({
			races: 4,
			reads: 3,
			notices: [{ reason: "contested", from: file, to: sibling }],
			errors: [],
			unchanged: true,
		});
		await ours.close();
	});
});

/**
 * `storage` with its chunked reads counted, the next `conflicts` of them each
 * failing after their first chunk as a read does on SQL storage when another
 * writer's full write replaced the file mid-read. A storage without chunked
 * reads of its own streams the file.
 */
function cutOffReads(storage: SessionStorage, conflicts: number): { reads: () => number } {
	const readChunks = storage.readChunks?.bind(storage) ?? ((filePath: string) => Bun.file(filePath).stream());
	let reads = 0;
	let left = conflicts;
	storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
		reads++;
		for await (const chunk of Reflect.apply(readChunks, storage, [filePath, ...rest])) {
			yield chunk;
			// After the first chunk of bytes: a stored read's start record holds none.
			if (left > 0 && chunk instanceof Uint8Array) {
				left--;
				throw new SessionReadConflictError(filePath);
			}
		}
	};
	return { reads: () => reads };
}

describe("conflict recovery whose read-back another writer's full write cut off", () => {
	/** A session another writer appended a turn to, opened before it did; and that writer's file. */
	async function contestedSession(
		dir: TempDir,
	): Promise<{ file: string; ours: SessionManager; storage: FileSessionStorage; written: string }> {
		const file = path.join(dir.path(), "session.jsonl");
		await Bun.write(file, transcriptAcrossWindows(path.basename(dir.path()), dir.path()));
		const storage = new FileSessionStorage();
		const ours = await open(file, storage);
		const theirs = await open(file, new FileSessionStorage());
		theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		return { file, ours, storage, written: await new FileSessionStorage().readText(file) };
	}

	it("reads the file again and keeps the session's id and file, taking in the other writer's turn", async () => {
		using dir = TempDir.createSync("@omp-conflict-reread-");
		const { file, ours, storage } = await contestedSession(dir);
		const id = ours.getSessionId();
		const notices: SessionPersistenceNotice[] = [];
		const errors: Error[] = [];
		ours.onPersistenceNotice(notice => notices.push(notice));
		ours.onPersistenceError(error => errors.push(error));
		const { reads } = cutOffReads(storage, 1);

		await ours.rewriteEntries();
		await ours.flush();

		expect({
			sessionId: ours.getSessionId(),
			sessionFile: ours.getSessionFile(),
			notices,
			errors,
			reads: reads(),
			theirTurn: ours
				.getEntries()
				.some(
					entry =>
						entry.type === "message" && entry.message.role === "user" && entry.message.content === "their turn",
				),
		}).toEqual({ sessionId: id, sessionFile: file, notices: [], errors: [], reads: 2, theirTurn: true });
		await ours.close();
	});

	it("moves to a sibling as contested after three cut-off reads, leaving the file as the other writer wrote it", async () => {
		using dir = TempDir.createSync("@omp-conflict-reread-");
		const { file, ours, storage, written } = await contestedSession(dir);
		const notices: SessionPersistenceNotice[] = [];
		ours.onPersistenceNotice(notice => notices.push(notice));
		const { reads } = cutOffReads(storage, Number.POSITIVE_INFINITY);

		await ours.rewriteEntries();
		await ours.flush();

		expect({
			reasons: notices.map(notice => notice.reason),
			reads: reads(),
			unchanged: (await new FileSessionStorage().readText(file)) === written,
		}).toEqual({ reasons: ["contested"], reads: 3, unchanged: true });
		await ours.close();
	});
});

/** The error a file system call fails with, as Node gives it. */
function fsFailure(code: string): Error {
	return Object.assign(new Error(`${code}: synthetic read failure`), { code });
}

describe("conflict recovery whose read-back fails", () => {
	/** A session another writer appended a turn to after it was opened, with a line cut off after that turn if `torn`. */
	async function appendedSession(dir: TempDir, storage: SessionStorage, other: SessionStorage, torn: boolean) {
		const file = path.join(dir.path(), "session.jsonl");
		const content = transcriptAcrossWindows(path.basename(dir.path()), dir.path());
		await other.writeText(file, torn ? content + TORN_LINE : content);
		const ours = await open(file, storage);
		const theirs = await open(file, other);
		theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		const notices: SessionPersistenceNotice[] = [];
		ours.onPersistenceNotice(notice => notices.push(notice));
		return { file, ours, notices, written: await other.readText(file) };
	}

	const userTexts = (session: SessionManager): string[] =>
		session
			.getEntries()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []))
			.filter((content): content is string => typeof content === "string" && content.length < 100);

	it("keeps the session's id and what it owes after an asynchronous read that failed, and takes in the other writer's turn at the next write", async () => {
		using dir = TempDir.createSync("@omp-conflict-unread-");
		const storage = new FileSessionStorage();
		const { file, ours, notices, written } = await appendedSession(dir, storage, new FileSessionStorage(), false);
		const id = ours.getSessionId();
		const readChunks = storage.readChunks.bind(storage);
		vi.spyOn(storage, "readChunks").mockImplementationOnce(() => {
			throw fsFailure("EIO");
		});

		const refused = await ours.rewriteEntries().catch((error: unknown) => error);
		const left = await new FileSessionStorage().readText(file);
		storage.readChunks = readChunks;
		ours.appendMessage(userTurn("our turn after it"));
		await ours.rewriteEntries();
		const reopened = await open(file, new FileSessionStorage());

		expect({
			refused: String(refused),
			unchanged: left === written,
			id: ours.getSessionId(),
			notices,
			stored: userTexts(reopened),
		}).toEqual({
			refused: "Error: EIO: synthetic read failure",
			unchanged: true,
			id,
			notices: [],
			stored: ["their turn", "our turn after it"],
		});
		await reopened.close();
		await ours.close();
	});

	it("keeps the session's id and what it owes after a synchronous read that failed, and takes in the other writer's turn at the next write", async () => {
		using dir = TempDir.createSync("@omp-conflict-unread-");
		const memory = new MemorySessionStorage();
		const { file, ours, notices, written } = await appendedSession(dir, memory, memory, true);
		const id = ours.getSessionId();
		let failures = 1;
		(memory as SessionStorage).readTextRangeSync = (filePath, start, end) => {
			if (failures-- > 0) throw fsFailure("EIO");
			const bytes = Buffer.from(memory.readTextSync(filePath), "utf8");
			return bytes.toString("utf8", Math.min(start, bytes.length), Math.min(end, bytes.length));
		};
		const errors: Error[] = [];
		ours.onPersistenceError(error => errors.push(error));

		ours.appendMessage(userTurn("our turn"));
		const left = memory.readTextSync(file);
		ours.appendMessage(userTurn("our turn after it"));
		await ours.flush();
		const reopened = await open(file, memory);

		expect({
			errors: errors.map(String),
			unchanged: left === written,
			id: ours.getSessionId(),
			notices,
			stored: userTexts(reopened).sort(),
		}).toEqual({
			errors: ["Error: EIO: synthetic read failure"],
			unchanged: true,
			id,
			notices: [],
			stored: ["our turn", "our turn after it", "their turn"],
		});
		await reopened.close();
		await ours.close();
	});

	it("moves to a sibling as replaced when a directory is in the file's place", async () => {
		using dir = TempDir.createSync("@omp-conflict-unread-");
		const storage = new FileSessionStorage();
		const { ours, notices } = await appendedSession(dir, storage, new FileSessionStorage(), false);
		vi.spyOn(storage, "readChunks").mockImplementationOnce(() => {
			throw fsFailure("EISDIR");
		});
		await ours.rewriteEntries();
		expect(notices.map(notice => notice.reason)).toEqual(["replaced"]);
		await ours.close();
	});

	it("refuses a move across filesystems with the read's own error, and changes neither path", async () => {
		using dir = TempDir.createSync("@omp-conflict-unread-");
		const file = await paddedSession(dir);
		const original = fs.readFileSync(file, "utf8");
		const storage = new ReplacedBeforeCrossDeviceCopy();
		const ours = await open(file, storage);
		const id = ours.getSessionId();
		// The same bytes in another file: only a read of it tells that they are this session's.
		storage.replace = () => renameOver(file, original);
		vi.spyOn(storage, "readChunks").mockImplementationOnce(() => {
			throw fsFailure("EACCES");
		});
		const cwd = movedDirectory(dir);

		const refusal = await ours.moveTo(cwd, cwd).catch((error: unknown) => error);

		expect({
			refusal: String(refusal),
			id: ours.getSessionId(),
			sessionFile: ours.getSessionFile(),
			source: fs.readFileSync(file, "utf8") === original,
			destination: fs.existsSync(path.join(cwd, path.basename(file))),
		}).toEqual({
			refusal: "Error: EACCES: synthetic read failure",
			id,
			sessionFile: file,
			source: true,
			destination: false,
		});
		await ours.close();
	});
});

/** Whole reads of a session file that write-conflict recoveries in this process made so far. */
function conflictReads(): number {
	return SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0;
}

/** Spies `fs.statSync` as a Windows FSLogix profile disk answers: a path stat reports another dev than an fstat. */
function statByNameAsFslogix(): void {
	const statSync = fs.statSync;
	vi.spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
		if (!options?.bigint) return statSync(target, { ...options, bigint: false });
		const stats = statSync(target, { bigint: true });
		stats.dev += 1n;
		return stats;
	}) as typeof fs.statSync);
}

/** `content` at `file` as another process's atomic rewrite leaves it: a new file renamed over the path. */
function renameOver(file: string, content: string): void {
	const staged = `${file}.staged`;
	fs.writeFileSync(staged, content);
	fs.renameSync(staged, file);
}

/** A padding entry long enough that a rewrite can take any appended turn's length off it. */
const PAD = "p".repeat(64 * 1024);

/** A session in `dir` this process wrote and closed: a padding entry and one user turn. */
async function paddedSession(dir: TempDir): Promise<string> {
	const creator = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	await creator.ensureOnDisk();
	creator.appendCustomEntry("a-pad", { pad: PAD });
	creator.appendMessage(userTurn("first"));
	const file = creator.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	await creator.close();
	return file;
}

/**
 * What another writer leaves after it appended to `file`, which measured `loaded` bytes, and then rewrote it whole
 * with its padding shortened by as much: the content of a file at the size `loaded`.
 */
function shrunkToLoadedSize(file: string, loaded: number): string {
	const written = fs.readFileSync(file, "utf8");
	const appended = Buffer.byteLength(written) - loaded;
	const shrunk = written.replace(JSON.stringify(PAD), JSON.stringify(PAD.slice(appended)));
	if (Buffer.byteLength(shrunk) !== loaded) throw new Error("The rewrite does not measure the loaded size");
	return shrunk;
}

/** {@link shrunkToLoadedSize}'s content renamed over `file`. */
function rewriteToLoadedSize(file: string, loaded: number): void {
	renameOver(file, shrunkToLoadedSize(file, loaded));
}

/** File storage that runs `replace` once, just before its `at`-th identification of a file. */
class ReplacedBeforeIdentify extends FileSessionStorage {
	calls = 0;

	constructor(
		readonly at: number,
		readonly replace: () => void,
	) {
		super();
	}

	override identifySync(fpath: string): SessionFileIdentity {
		if (++this.calls === this.at) this.replace();
		return super.identifySync(fpath);
	}
}

function recordedIds(file: string): string[] {
	return parseSessionContent(fs.readFileSync(file, "utf8")).entries.map(entry => entry.id);
}

describe("conflict recovery of a session file another writer renamed over at the size it expects", () => {
	it("reads the file back at the next write and keeps the other writer's entries through a later whole rewrite", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const loaded = fs.statSync(file).size;
		const ours = await open(file, new FileSessionStorage());
		const theirs = await open(file, new FileSessionStorage());
		const theirTurn = theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		rewriteToLoadedSize(file, loaded);
		const notices: SessionPersistenceNotice[] = [];
		const errors: Error[] = [];
		ours.onPersistenceNotice(notice => notices.push(notice));
		ours.onPersistenceError(error => errors.push(error));
		const reads = conflictReads();
		const adoption = ours.adoptEntriesWrittenElsewhere();

		const ourTurn = ours.appendMessage(userTurn("our turn after the rewrite"));
		await ours.flush();
		const atAppend = { reads: conflictReads() - reads, held: ours.getEntry(theirTurn) !== undefined };
		await ours.rewriteEntries();
		await ours.close();

		expect({
			adoption,
			atAppend,
			reads: conflictReads() - reads,
			stored: [theirTurn, ourTurn].filter(id => recordedIds(file).includes(id)).length,
			sessionFile: ours.getSessionFile(),
			notices,
			errors,
		}).toEqual({
			adoption: "unadopted",
			atAppend: { reads: 1, held: true },
			reads: 1,
			stored: 2,
			sessionFile: file,
			notices: [],
			errors: [],
		});
	});

	it("reads the file back when another writer renamed a file over it while this session read the entries appended past its frontier", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const storage = new ReplacedAfterRangeRead();
		const ours = await open(file, storage);
		const theirs = await open(file, new FileSessionStorage());
		theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		// Their whole rewrite changes an earlier turn and keeps its length, so the bytes past the frontier stay as read.
		storage.replace = () =>
			renameOver(file, fs.readFileSync(file, "utf8").replace('"content":"first"', '"content":"FIRST"'));
		const reads = conflictReads();

		ours.appendMessage(userTurn("our turn"));
		await ours.flush();

		expect({ replaced: storage.replace === undefined, reads: conflictReads() - reads }).toEqual({
			replaced: true,
			reads: 1,
		});
		await ours.close();
	});

	it("reads the file back when another writer renamed a file over it after the append checked the frontier, before it read the entries appended past it", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const storage = new ReplacedAfterIdentify();
		const ours = await open(file, storage);
		const theirs = await open(file, new FileSessionStorage());
		theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		// Their whole rewrite changes an earlier turn and keeps its length. It lands after the frontier check and before
		// the read past the frontier starts, so that read sees one file throughout, not the one this session expects.
		storage.replace = () =>
			renameOver(file, fs.readFileSync(file, "utf8").replace('"content":"first"', '"content":"FIRST"'));
		const reads = conflictReads();

		ours.appendMessage(userTurn("our turn"));
		await ours.flush();

		expect({ replaced: storage.replace === undefined, reads: conflictReads() - reads }).toEqual({
			replaced: true,
			reads: 1,
		});
		await ours.close();
	});

	it("takes no witness from a load whose file another writer renamed over before the stat after the read", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const original = fs.readFileSync(file, "utf8");
		const theirs = await open(file, new FileSessionStorage());
		const theirTurn = theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		const replacement = shrunkToLoadedSize(file, Buffer.byteLength(original));
		renameOver(file, original);
		// The open identifies the file before it reads it and once after: their file lands between the read and the
		// second.
		const storage = new ReplacedBeforeIdentify(2, () => renameOver(file, replacement));
		const ours = await open(file, storage);
		const opened = { identified: storage.calls, held: ours.getEntry(theirTurn) !== undefined };
		const reads = conflictReads();

		ours.appendMessage(userTurn("our turn"));
		await ours.flush();

		expect({ opened, reads: conflictReads() - reads, held: ours.getEntry(theirTurn) !== undefined }).toEqual({
			opened: { identified: 2, held: false },
			reads: 1,
			held: true,
		});
		await ours.close();
	});

	it("reads the session again once it takes the claim a launcher waits for, when another writer renamed a file of the size it loaded over it meanwhile", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const original = fs.readFileSync(file, "utf8");
		const theirs = await open(file, new FileSessionStorage());
		const theirTurn = theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		const replacement = shrunkToLoadedSize(file, Buffer.byteLength(original));
		renameOver(file, original);
		const ours = await open(file, new FileSessionStorage());
		const exclusive = process.env.OMP_SESSION_EXCLUSIVE;
		process.env.OMP_SESSION_EXCLUSIVE = "1";
		// The process before this one still holds the session, and writes its last file as it lets go.
		const holder = tryAcquireSessionLease(ours.getSessionId());
		try {
			await ours.claimOpenedSession({
				waitMs: 60_000,
				onWait: () => {
					renameOver(file, replacement);
					holder?.release();
				},
			});
		} finally {
			holder?.release();
			if (exclusive === undefined) delete process.env.OMP_SESSION_EXCLUSIVE;
			else process.env.OMP_SESSION_EXCLUSIVE = exclusive;
		}

		expect({ waited: holder !== null, held: ours.getEntry(theirTurn) !== undefined }).toEqual({
			waited: true,
			held: true,
		});
		await ours.close();
	});

	it("reads the source back when another writer renamed a file of the size it expects over it just before a move copies it across filesystems, and moves that file's entries", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const original = fs.readFileSync(file, "utf8");
		const theirs = await open(file, new FileSessionStorage());
		const theirTurn = theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		const replacement = shrunkToLoadedSize(file, Buffer.byteLength(original));
		renameOver(file, original);
		const storage = new ReplacedBeforeCrossDeviceCopy();
		const ours = await open(file, storage);
		storage.replace = () => renameOver(file, replacement);
		const reads = conflictReads();
		const cwd = movedDirectory(dir);

		await ours.moveTo(cwd, cwd);
		const moved = ours.getSessionFile()!;

		expect({
			replaced: storage.replace === undefined,
			reads: conflictReads() - reads,
			moved,
			stored: recordedIds(moved).includes(theirTurn),
			source: fs.existsSync(file),
		}).toEqual({
			replaced: true,
			reads: 1,
			moved: path.join(cwd, path.basename(file)),
			stored: true,
			source: false,
		});
		await ours.close();
	});

	it("refuses a move across filesystems, and changes neither path, when another session's file was renamed over the source just before the copy", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const another = fs.readFileSync(await paddedSession(dir), "utf8");
		const storage = new ReplacedBeforeCrossDeviceCopy();
		const ours = await open(file, storage);
		storage.replace = () => renameOver(file, another);
		const reads = conflictReads();
		const cwd = movedDirectory(dir);

		const refusal = await ours.moveTo(cwd, cwd).catch((error: unknown) => error);

		expect({
			refused: refusal instanceof SessionMoveRefusedError,
			reads: conflictReads() - reads,
			sessionFile: ours.getSessionFile(),
			source: fs.readFileSync(file, "utf8") === another,
			destination: fs.existsSync(path.join(cwd, path.basename(file))),
		}).toEqual({ refused: true, reads: 1, sessionFile: file, source: true, destination: false });
		await ours.close();
	});

	it("refuses another writer's publish at the source while a move across filesystems removes the source, so no file it published is lost", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const original = fs.readFileSync(file, "utf8");
		const theirs = await open(file, new FileSessionStorage());
		theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		const replacement = fs.readFileSync(file, "utf8");
		renameOver(file, original);
		const ours = await open(file, new CrossDeviceStorage());
		const cwd = movedDirectory(dir);
		const destination = path.join(cwd, path.basename(file));
		let theirPublish = "not tried";
		const link = fs.linkSync;
		vi.spyOn(fs, "linkSync").mockImplementation((existing, target) => {
			if (String(target) === destination && theirPublish === "not tried") {
				try {
					new FileSessionStorage().writeTextSync(file, replacement);
					theirPublish = "published";
				} catch (error) {
					theirPublish = error instanceof SessionLockError ? "refused" : String(error);
				}
			}
			link(existing, target);
		});
		try {
			await ours.moveTo(cwd, cwd);
		} finally {
			vi.restoreAllMocks();
		}

		expect({ theirPublish, sessionFile: ours.getSessionFile(), source: fs.existsSync(file) }).toEqual({
			theirPublish: "refused",
			sessionFile: destination,
			source: false,
		});
		await ours.close();
	});

	it("reads the destination back when another writer renamed a file of the size it expects over it right after a move across filesystems linked its copy there", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const original = fs.readFileSync(file, "utf8");
		const theirs = await open(file, new FileSessionStorage());
		const theirTurn = theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		const replacement = shrunkToLoadedSize(file, Buffer.byteLength(original));
		renameOver(file, original);
		const ours = await open(file, new CrossDeviceStorage());
		const cwd = movedDirectory(dir);
		const destination = path.join(cwd, path.basename(file));
		let replaced = false;
		const link = fs.linkSync;
		// Inside the move's locked step, before its report: the destination then names another file than the copy.
		vi.spyOn(fs, "linkSync").mockImplementation((existing, target) => {
			link(existing, target);
			if (String(target) !== destination || replaced) return;
			replaced = true;
			renameOver(destination, replacement);
		});
		const reads = conflictReads();
		try {
			await ours.moveTo(cwd, cwd);
		} finally {
			vi.restoreAllMocks();
		}
		const ourTurn = ours.appendMessage(userTurn("our turn"));
		await ours.flush();
		const held = ours.getEntry(theirTurn) !== undefined;
		await ours.close();

		expect({
			replaced,
			reads: conflictReads() - reads,
			sessionFile: ours.getSessionFile(),
			held,
			stored: [theirTurn, ourTurn].filter(id => recordedIds(destination).includes(id)).length,
		}).toEqual({ replaced: true, reads: 1, sessionFile: destination, held: true, stored: 2 });
	});

	it("refuses a move across filesystems at its bound of recoveries and leaves the source as the other writer left it", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const lines = fs.readFileSync(file, "utf8").split("\n");
		// Another writer's whole rewrite without the session's last turn, which no frontier of the session describes.
		const without = `${lines.slice(0, -2).join("\n")}\n`;
		const storage = new ReplacedAtEachCrossDeviceCopy();
		const ours = await open(file, storage);
		let replaced = "";
		storage.replace = () => {
			renameOver(file, without);
			const stats = fs.statSync(file, { bigint: true });
			replaced = `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
		};
		const reads = conflictReads();
		const cwd = movedDirectory(dir);

		const refusal = await ours.moveTo(cwd, cwd).catch((error: unknown) => error);
		const stats = fs.statSync(file, { bigint: true });

		expect({
			refused: refusal instanceof SessionMoveRefusedError,
			reads: conflictReads() - reads,
			bytes: fs.readFileSync(file, "utf8") === without,
			identity: `${stats.dev}:${stats.ino}:${stats.birthtimeNs}` === replaced,
		}).toEqual({ refused: true, reads: 3, bytes: true, identity: true });
		await ours.close();
	});

	it("leaves the source as the other writer left it when a move of a session the load could not account for is refused for a source that changed during each copy", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		// A torn record: the load owes a republish and records nothing the file durably holds.
		fs.appendFileSync(file, TORN_LINE);
		const ours = await open(file, new CrossDeviceStorage());
		const cwd = movedDirectory(dir);
		const before = fs.statSync(file, { bigint: true });
		let left = "";
		const copyFile = fs.promises.copyFile;
		vi.spyOn(fs.promises, "copyFile").mockImplementation(async (source, target, mode) => {
			await copyFile(source, target, mode);
			if (String(source) !== file) return;
			fs.appendFileSync(file, "\n");
			left = fs.readFileSync(file, "utf8");
		});
		let refusal: unknown;
		try {
			refusal = await ours.moveTo(cwd, cwd).catch((error: unknown) => error);
		} finally {
			vi.restoreAllMocks();
		}
		const after = fs.statSync(file, { bigint: true });
		const bytes = fs.readFileSync(file, "utf8");
		await ours.close();

		expect({
			refused: refusal instanceof SessionMoveRefusedError,
			bytes: bytes === left,
			identity: after.ino === before.ino && after.birthtimeNs === before.birthtimeNs,
		}).toEqual({ refused: true, bytes: true, identity: true });
	}, 10_000);

	it("refuses a move across filesystems whose source another writer changes in place during each copy", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const ours = await open(file, new CrossDeviceStorage());
		const cwd = movedDirectory(dir);
		let copies = 0;
		const copyFile = fs.promises.copyFile;
		vi.spyOn(fs.promises, "copyFile").mockImplementation(async (source, target, mode) => {
			await copyFile(source, target, mode);
			if (String(source) !== file) return;
			copies++;
			fs.appendFileSync(file, "\n");
		});
		let refusal: unknown;
		try {
			refusal = await ours.moveTo(cwd, cwd).catch((error: unknown) => error);
		} finally {
			vi.restoreAllMocks();
		}

		expect({
			refused: refusal instanceof SessionMoveRefusedError,
			copies,
			sessionFile: ours.getSessionFile(),
			destination: fs.existsSync(path.join(cwd, path.basename(file))),
		}).toEqual({ refused: true, copies: 3, sessionFile: file, destination: false });
		await ours.close();
	}, 10_000);

	it("reads the file back at an append when another writer renamed a file of the size it expects over it after the append checked the file", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const original = fs.readFileSync(file, "utf8");
		const theirs = await open(file, new FileSessionStorage());
		const theirTurn = theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		const replacement = shrunkToLoadedSize(file, Buffer.byteLength(original));
		renameOver(file, original);
		const storage = new ReplacedBeforeAppend();
		const ours = await open(file, storage);
		storage.replace = () => renameOver(file, replacement);
		const reads = conflictReads();

		const ourTurn = ours.appendMessage(userTurn("our turn"));
		const atAppend = {
			replaced: storage.replace === undefined,
			reads: conflictReads() - reads,
			held: ours.getEntry(theirTurn) !== undefined,
		};
		await ours.close();

		expect({ atAppend, stored: [theirTurn, ourTurn].filter(id => recordedIds(file).includes(id)).length }).toEqual({
			atAppend: { replaced: true, reads: 1, held: true },
			stored: 2,
		});
	});

	it("reads the file back after a publish a store did not report, when another writer renamed a file of the same size over it before the publish returned", async () => {
		using dir = TempDir.createSync("@omp-conflict-replaced-");
		const file = await paddedSession(dir);
		const original = fs.readFileSync(file, "utf8");
		const theirs = await open(file, new FileSessionStorage());
		const theirTurn = theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		const replacement = shrunkToLoadedSize(file, Buffer.byteLength(original));
		renameOver(file, original);
		const storage = new UnreportedPublishStorage();
		const ours = await open(file, storage);
		storage.replace = () => renameOver(file, replacement);
		await ours.rewriteEntries();
		const reads = conflictReads();

		ours.appendMessage(userTurn("our turn"));
		await ours.flush();

		expect({
			replaced: storage.replace === undefined,
			reads: conflictReads() - reads,
			held: ours.getEntry(theirTurn) !== undefined,
		}).toEqual({ replaced: true, reads: 1, held: true });
		await ours.close();
	});
});

/** File storage that runs `replace` once, right after its next range read returned. */
class ReplacedAfterRangeRead extends FileSessionStorage {
	replace: (() => void) | undefined;

	override readTextRangeSync(fpath: string, start: number, end: number): string {
		const text = super.readTextRangeSync(fpath, start, end);
		const replace = this.replace;
		this.replace = undefined;
		replace?.();
		return text;
	}
}

/** File storage that runs `replace` once, right after its next identification of a file measured it. */
class ReplacedAfterIdentify extends FileSessionStorage {
	replace: (() => void) | undefined;

	override identifySync(fpath: string): SessionFileIdentity {
		const identity = super.identifySync(fpath);
		const replace = this.replace;
		this.replace = undefined;
		replace?.();
		return identity;
	}
}

/** File storage that runs `replace` once, right after its next chunked read yielded the file's last bytes. */
class ReplacedAfterChunkedRead extends FileSessionStorage {
	replace: (() => void) | undefined;

	override async *readChunks(
		fpath: string,
		fromByte = 0,
		view?: "stored",
		maxBytes?: number,
	): AsyncGenerator<Uint8Array> {
		yield* view === "stored" ? super.readChunks(fpath, fromByte, view, maxBytes) : super.readChunks(fpath, fromByte);
		const replace = this.replace;
		this.replace = undefined;
		replace?.();
	}
}

/**
 * File storage that checks a publish's preconditions but does not report the file it published (no `onPublished`), as
 * a wrapper that passes on only the preconditions does, and runs `replace` once after the publish, before it returns.
 */
class UnreportedPublishStorage extends FileSessionStorage {
	replace: (() => void) | undefined;

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		await super.writeLinesAtomic(fpath, lines, {
			expectedSize: options?.expectedSize,
			expectedIdentity: options?.expectedIdentity,
			commitGuard: options?.commitGuard,
		});
		const replace = this.replace;
		this.replace = undefined;
		replace?.();
	}
}

/** File storage whose rename fails as one across two filesystems does: a move copies the file instead. */
class CrossDeviceStorage extends FileSessionStorage {
	override rename(): Promise<void> {
		return Promise.reject(Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" }));
	}
}

/** Cross-device file storage that runs `replace` once, just before a move falls back to its copy. */
class ReplacedBeforeCrossDeviceCopy extends CrossDeviceStorage {
	replace: (() => void) | undefined;

	override rename(): Promise<void> {
		const replace = this.replace;
		this.replace = undefined;
		replace?.();
		return super.rename();
	}
}

/** Cross-device file storage that runs `replace` before each fall back to its copy. */
class ReplacedAtEachCrossDeviceCopy extends CrossDeviceStorage {
	replace: (() => void) | undefined;

	override rename(): Promise<void> {
		this.replace?.();
		return super.rename();
	}
}

/** The options a session manager opens its writer with ({@link FileSessionStorage.openWriter}). */
interface WriterOptions {
	flags?: "a" | "w";
	onError?: (err: Error) => void;
	expected?: () => ExpectedFile | undefined;
	onAppended?: (next: ExpectedFile) => void;
}

/** File storage whose writers run `replace` once, just before their next append takes the writer's lock. */
class ReplacedBeforeAppend extends FileSessionStorage {
	replace: (() => void) | undefined;
	/** Writers opened so far. */
	opens = 0;

	override openWriter(fpath: string, options?: WriterOptions): SessionStorageWriter {
		this.opens++;
		const writer = super.openWriter(fpath, options);
		const appendSync = writer.appendSync?.bind(writer);
		if (appendSync) {
			writer.appendSync = line => {
				const replace = this.replace;
				this.replace = undefined;
				replace?.();
				appendSync(line);
			};
		}
		return writer;
	}
}

/** File storage that deletes the session file once, just before the next writer opens it. */
class DeletedBeforeWriterOpens extends FileSessionStorage {
	deleteNext = false;

	override openWriter(fpath: string, options?: WriterOptions): SessionStorageWriter {
		if (this.deleteNext) {
			this.deleteNext = false;
			fs.unlinkSync(fpath);
		}
		return super.openWriter(fpath, options);
	}
}

/** File storage whose first rename waits for `release` once it landed (`renamed`). */
class PausedRenameStorage extends FileSessionStorage {
	readonly renamed = Promise.withResolvers<void>();
	readonly release = Promise.withResolvers<void>();

	override async rename(from: string, to: string, options?: SessionStorageMoveOptions): Promise<void> {
		await super.rename(from, to, options);
		this.renamed.resolve();
		await this.release.promise;
	}
}

/** A move of the session in `dir` to the directory `moved` under it, as its cwd and session directory. */
function movedDirectory(dir: TempDir): string {
	const cwd = dir.join("moved");
	fs.mkdirSync(cwd);
	return cwd;
}

/** File storage that runs `replace` once, just before its next atomic publish stages its body. */
class ReplacedBeforeAtomicPublish extends FileSessionStorage {
	replace: (() => void) | undefined;

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		const replace = this.replace;
		this.replace = undefined;
		replace?.();
		return super.writeLinesAtomic(fpath, lines, options);
	}
}

/** File storage whose first atomic publish, once it landed (`published`), waits for `release` before it returns. */
class GatedAfterAtomicPublish extends FileSessionStorage {
	readonly published = Promise.withResolvers<void>();
	readonly release = Promise.withResolvers<void>();
	#gated = false;

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		await super.writeLinesAtomic(fpath, lines, options);
		if (this.#gated) return;
		this.#gated = true;
		this.published.resolve();
		await this.release.promise;
	}
}

/** File storage that counts its synchronous whole publishes and the appends its writers landed. */
class CountingWrites extends FileSessionStorage {
	syncPublishes = 0;
	appends = 0;

	override writeLinesSync(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		this.syncPublishes++;
		super.writeLinesSync(fpath, lines, options);
	}

	override openWriter(fpath: string, options?: WriterOptions): SessionStorageWriter {
		const writer = super.openWriter(fpath, options);
		const appendSync = writer.appendSync?.bind(writer);
		if (appendSync) {
			writer.appendSync = line => {
				appendSync(line);
				this.appends++;
			};
		}
		return writer;
	}
}

/** File storage whose first atomic publish of a body that holds `marker` lands and then fails, as a lost acknowledgement does. */
class LostAcknowledgementStorage extends FileSessionStorage {
	#failed = false;

	constructor(readonly marker: string) {
		super();
	}

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		const body = [...lines];
		await super.writeLinesAtomic(fpath, body, options);
		if (this.#failed || !body.some(line => line.includes(this.marker))) return;
		this.#failed = true;
		throw new Error("the acknowledgement of the publish was lost");
	}
}

/**
 * File storage whose next atomic publish lands and then fails, as a lost acknowledgement does, and that runs `between`
 * once that failure's read-back has measured the file it read: after the read and before its acknowledgement records.
 */
class LostAcknowledgementThenWrite extends FileSessionStorage {
	between: (() => void) | undefined;
	#stats = 0;

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		await super.writeLinesAtomic(fpath, lines, options);
		if (!this.between || this.#stats > 0) return;
		// The read-back stats the file before its read and again after it.
		this.#stats = 2;
		throw new Error("the acknowledgement of the publish was lost");
	}

	override identifySync(fpath: string): SessionFileIdentity {
		const identity = super.identifySync(fpath);
		if (this.#stats > 0 && --this.#stats === 0) {
			const between = this.between;
			this.between = undefined;
			if (between) queueMicrotask(between);
		}
		return identity;
	}
}

/**
 * File storage whose next atomic publish lands and then fails, as a lost acknowledgement does, and that runs `during`
 * inside that failure's read-back: after the read, before the read-back's closing stat.
 */
class LostAcknowledgementDuringReadBack extends FileSessionStorage {
	during: (() => void) | undefined;
	#stats = 0;

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		await super.writeLinesAtomic(fpath, lines, options);
		if (!this.during || this.#stats > 0) return;
		// The read-back stats the file before its read and again after it.
		this.#stats = 2;
		throw new Error("the acknowledgement of the publish was lost");
	}

	override identifySync(fpath: string): SessionFileIdentity {
		if (this.#stats > 0 && --this.#stats === 0) {
			const during = this.during;
			this.during = undefined;
			during?.();
		}
		return super.identifySync(fpath);
	}
}

/**
 * One way this session's own write leaves the file its next write expects: the storage it opens the session with
 * (file storage when absent), the write, which gives the manager that writes next, and the close of any other manager
 * the write made.
 */
interface OwnWrite {
	storage?: FileSessionStorage;
	run(manager: SessionManager, dir: TempDir, file: string): Promise<SessionManager>;
	close?(): Promise<void>;
}

const OWN_WRITES: Record<string, () => OwnWrite> = {
	"its load": () => ({ run: async manager => manager }),
	"a synchronous rewrite": () => ({
		run: async manager => {
			manager.createBranchedSession(manager.getLeafId()!);
			return manager;
		},
	}),
	"an atomic rewrite": () => ({
		run: async manager => {
			await manager.rewriteEntries();
			return manager;
		},
	}),
	"an atomic rewrite a synchronous rewrite superseded before its acknowledgement returned": () => {
		const storage = new GatedAfterAtomicPublish();
		return {
			storage,
			run: async manager => {
				const rewriting = manager.rewriteEntries();
				await storage.published.promise;
				manager.appendCustomEntry("written-while-the-rewrite-returns", {});
				manager.flushSync();
				storage.release.resolve();
				await rewriting;
				return manager;
			},
		};
	},
	"an atomic rewrite a refused synchronous rewrite superseded after it landed": () => {
		const storage = new GatedAfterAtomicPublish();
		return {
			storage,
			run: async (manager, _dir, file) => {
				const rewriting = manager.rewriteEntries();
				await storage.published.promise;
				installFullDisk(fpath => fpath === file);
				try {
					manager.appendCustomEntry("written-while-the-rewrite-returns", {});
					expect(() => manager.flushSync()).toThrow("ENOSPC");
				} finally {
					vi.restoreAllMocks();
				}
				storage.release.resolve();
				await rewriting;
				// The entry the refused write held goes out whole with the next rewrite, which clears the refusal.
				await manager.rewriteEntries();
				return manager;
			},
		};
	},
	"a move rolled back": () => ({
		run: async (manager, dir) => {
			const snapshot = manager.captureState();
			const cwd = movedDirectory(dir);
			await manager.moveTo(cwd, cwd);
			await manager.rollbackMove(snapshot);
			return manager;
		},
	}),
	"an authoritative repair": () => ({
		run: async manager => {
			await manager.recoverPersistenceFromCurrentState();
			return manager;
		},
	}),
	"a move to another directory": () => ({
		run: async (manager, dir) => {
			const cwd = movedDirectory(dir);
			await manager.moveTo(cwd, cwd);
			return manager;
		},
	}),
	"a move that copies across filesystems": () => ({
		storage: new CrossDeviceStorage(),
		run: async (manager, dir) => {
			const cwd = movedDirectory(dir);
			await manager.moveTo(cwd, cwd);
			return manager;
		},
	}),
	"a write to the moved file while the move runs": () => {
		const storage = new PausedRenameStorage();
		return {
			storage,
			run: async (manager, dir, file) => {
				const cwd = movedDirectory(dir);
				const moving = manager.moveTo(cwd, cwd);
				await storage.renamed.promise;
				manager.appendMessage(userTurn("written while the move runs"));
				// The write went to the moved file at once, before the move's own rewrite there.
				const written = fs.readFileSync(path.join(cwd, path.basename(file)), "utf8");
				if (!written.includes("written while the move runs"))
					throw new Error("Expected the write in the moved file");
				storage.release.resolve();
				await moving;
				return manager;
			},
		};
	},
	"a handover to a clone, at the clone's writes": () => ({
		run: async manager => {
			manager.appendMessage(userTurn("claims the journal"));
			await manager.flush();
			return manager.cloneCurrentSession();
		},
	}),
	"a handover to a clone, at the original's writes": () => {
		let clone: SessionManager | undefined;
		return {
			run: async manager => {
				manager.appendMessage(userTurn("claims the journal"));
				await manager.flush();
				clone = manager.cloneCurrentSession();
				return manager;
			},
			close: async () => {
				await clone?.close();
			},
		};
	},
};

describe("a session's own writes keep the file its next write expects", () => {
	for (const [write, ownWrite] of Object.entries(OWN_WRITES)) {
		it(`reads nothing back at the writes after ${write}`, async () => {
			using dir = TempDir.createSync("@omp-own-writes-");
			const file = await paddedSession(dir);
			const { storage = new FileSessionStorage(), run, close } = ownWrite();
			const opened = await open(file, storage);
			const reads = conflictReads();
			const manager = await run(opened, dir, file);
			const notices: SessionPersistenceNotice[] = [];
			const errors: Error[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice));
			manager.onPersistenceError(error => errors.push(error));
			const appended = manager.appendMessage(userTurn("appended after"));
			await manager.flush();
			await manager.rewriteEntries();
			await manager.flush();
			const written = manager.getSessionFile()!;

			expect({
				reads: conflictReads() - reads,
				stored: recordedIds(written).includes(appended),
				notices,
				errors,
			}).toEqual({ reads: 0, stored: true, notices: [], errors: [] });
			await manager.close();
			if (manager !== opened) await opened.close();
			await close?.();
		});
	}

	it("reports no persistence error and reads nothing back for an entry recorded while a move across filesystems removes its staged copy", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const manager = await open(file, new CrossDeviceStorage());
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const removing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const unlink = fs.promises.unlink;
		vi.spyOn(fs.promises, "unlink").mockImplementation(async target => {
			if (String(target).endsWith(".move")) {
				removing.resolve();
				await release.promise;
			}
			return unlink(target);
		});
		const reads = conflictReads();
		try {
			const cwd = movedDirectory(dir);
			const moving = manager.moveTo(cwd, cwd);
			await removing.promise;
			const written = manager.appendMessage(userTurn("written while the move removes its staged copy"));
			release.resolve();
			await moving;

			expect({
				errors,
				reads: conflictReads() - reads,
				stored: recordedIds(manager.getSessionFile()!).includes(written),
			}).toEqual({ errors: [], reads: 0, stored: true });
		} finally {
			release.resolve();
			vi.restoreAllMocks();
		}
		await manager.close();
	});

	it("reads nothing back at the writes after a synchronous rewrite superseded an authoritative repair before the repair's acknowledgement returned", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const storage = new GatedAfterAtomicPublish();
		const manager = await open(file, storage);
		const reads = conflictReads();
		const repairing = manager.recoverPersistenceFromCurrentState().catch((error: unknown) => error);
		await storage.published.promise;
		const superseding = manager.appendCustomEntry("written-while-the-repair-returns", {});
		storage.release.resolve();
		await repairing;

		const appended = manager.appendMessage(userTurn("appended after"));
		await manager.flush();
		await manager.close();

		expect({
			reads: conflictReads() - reads,
			stored: recordedIds(file).filter(id => id === superseding || id === appended),
		}).toEqual({ reads: 0, stored: [superseding, appended] });
	});

	it("reads a clone's rewrite back once, at its original's next write, and moves no manager back when the original's own rewrite returns after it", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const storage = new GatedAfterAtomicPublish();
		const manager = await open(file, storage);
		manager.appendMessage(userTurn("claims the journal"));
		await manager.flush();
		const clone = manager.cloneCurrentSession();
		let reads = conflictReads();
		const rewriting = manager.rewriteEntries();
		await storage.published.promise;
		await clone.rewriteEntries();
		const cloneRewrite = conflictReads() - reads;
		storage.release.resolve();
		await rewriting;

		reads = conflictReads();
		const theirs = clone.appendMessage(userTurn("the clone's turn"));
		await clone.flush();
		const cloneTurn = conflictReads() - reads;
		reads = conflictReads();
		const ours = manager.appendMessage(userTurn("the original's turn"));
		await manager.flush();
		const originalTurn = conflictReads() - reads;
		await clone.close();
		await manager.close();

		expect({
			cloneRewrite,
			cloneTurn,
			originalTurn,
			stored: recordedIds(file).filter(id => id === ours || id === theirs),
		}).toEqual({ cloneRewrite: 1, cloneTurn: 0, originalTurn: 1, stored: [theirs, ours] });
	});

	it("keeps an entry only its clone holds when the clone rewrote the file to the length its original expects and the original then rewrites it whole", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const manager = await open(file, new FileSessionStorage());
		manager.appendMessage(userTurn("claims the journal"));
		await manager.flush();
		const clone = manager.cloneCurrentSession();
		const expected = fs.statSync(file).size;
		const cloneOnly = clone.appendMessage(userTurn("only the clone holds this"));
		await clone.flush();
		// The clone shortens the padding by as much as its entry added, so its rewrite measures what the original expects.
		const pad = clone.getEntries().find(entry => entry.type === "custom" && entry.customType === "a-pad");
		const padData = pad?.type === "custom" ? pad.data : undefined;
		if (!padData || typeof padData !== "object" || !("pad" in padData)) throw new Error("Expected the padding entry");
		padData.pad = PAD.slice(fs.statSync(file).size - expected);
		await clone.rewriteEntries();
		if (fs.statSync(file).size !== expected)
			throw new Error("The clone's rewrite does not measure the expected size");
		const reads = conflictReads();

		await manager.rewriteEntries();
		await clone.close();
		await manager.close();

		expect({ reads: conflictReads() - reads, kept: recordedIds(file).includes(cloneOnly) }).toEqual({
			reads: 1,
			kept: true,
		});
	});

	it("appends each entry and publishes nothing whole on a disk whose by-name stat names a file otherwise than its handle's", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		statByNameAsFslogix();
		try {
			const storage = new CountingWrites();
			const manager = await open(file, storage);
			const reads = conflictReads();
			for (let turn = 1; turn <= 5; turn++) manager.appendMessage(userTurn(`turn ${turn}`));
			await manager.flush();
			const counted = {
				syncPublishes: storage.syncPublishes,
				appends: storage.appends,
				reads: conflictReads() - reads,
			};
			await manager.close();

			expect(counted).toEqual({ syncPublishes: 0, appends: 5, reads: 0 });
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("reads nothing back after a move across filesystems on a disk whose by-name stat names a file otherwise than its handle's", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		statByNameAsFslogix();
		try {
			const manager = await open(file, new CrossDeviceStorage());
			const reads = conflictReads();
			const cwd = movedDirectory(dir);
			await manager.moveTo(cwd, cwd);
			const appended = manager.appendMessage(userTurn("appended after"));
			await manager.flush();
			const counted = conflictReads() - reads;
			await manager.close();

			expect({ reads: counted, stored: recordedIds(manager.getSessionFile()!).includes(appended) }).toEqual({
				reads: 0,
				stored: true,
			});
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("reads nothing back as an atomic batch whose publish landed without its acknowledgement rolls back", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const storage = new LostAcknowledgementStorage("staged-in-the-batch");
		const manager = await open(file, storage);
		const reads = conflictReads();
		let staged = "";
		await expect(
			manager.appendEntriesAtomically(() => {
				staged = manager.appendCustomEntry("staged-in-the-batch", {});
			}),
		).rejects.toThrow("acknowledgement");
		const appended = manager.appendMessage(userTurn("appended after"));
		await manager.flush();
		await manager.rewriteEntries();
		await manager.close();

		expect({
			reads: conflictReads() - reads,
			held: manager.getEntry(staged) !== undefined,
			stored: recordedIds(file).filter(id => id === staged || id === appended),
		}).toEqual({ reads: 0, held: false, stored: [appended] });
	});

	it("does not send a held transcript over a file of the same size another writer renamed over it after the send read it", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const storage = new ReplacedBeforeAtomicPublish();
		const manager = await open(file, storage);
		const disk = installFullDisk(fpath => fpath === file);
		try {
			manager.appendMessage(assistant("an answer the store refuses"));
			await expect(manager.close()).rejects.toThrow();
			disk.full = false;
			let replacement = "";
			storage.replace = () => {
				replacement = fs.readFileSync(file, "utf8").replace('"content":"first"', '"content":"FIRST"');
				renameOver(file, replacement);
			};
			// A close that lands sends each transcript the store refused.
			const other = SessionManager.create(dir.path(), dir.join("other"), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			other.appendMessage(assistant("another session's answer lands"));
			await other.close();

			expect({
				replaced: storage.replace === undefined,
				kept: fs.readFileSync(file, "utf8") === replacement,
				holds: manager.holdsTranscript(),
			}).toEqual({ replaced: true, kept: true, holds: false });
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("does not send a held transcript over a file of the same size another writer renamed over it while the send read it", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const storage = new ReplacedAfterChunkedRead();
		const manager = await open(file, storage);
		const disk = installFullDisk(fpath => fpath === file);
		try {
			manager.appendMessage(assistant("an answer the store refuses"));
			await expect(manager.close()).rejects.toThrow();
			disk.full = false;
			let replacement = "";
			// After the send read the bytes the close left, before the read's closing stat.
			storage.replace = () => {
				replacement = fs.readFileSync(file, "utf8").replace('"content":"first"', '"content":"FIRST"');
				renameOver(file, replacement);
			};
			// A close that lands sends each transcript the store refused.
			const other = SessionManager.create(dir.path(), dir.join("other"), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			other.appendMessage(assistant("another session's answer lands"));
			await other.close();

			expect({
				replaced: storage.replace === undefined,
				kept: fs.readFileSync(file, "utf8") === replacement,
				holds: manager.holdsTranscript(),
			}).toEqual({ replaced: true, kept: true, holds: false });
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("reads nothing back at the writes after the send of a transcript its refused close held", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const manager = await open(file, new FileSessionStorage());
		const disk = installFullDisk(fpath => fpath === file);
		try {
			manager.appendMessage(assistant("an answer the store refuses"));
			await expect(manager.close()).rejects.toThrow();
			const held = manager.holdsTranscript();
			disk.full = false;
			// A close that lands sends each transcript the store refused.
			const other = SessionManager.create(dir.path(), dir.join("other"), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			other.appendMessage(assistant("another session's answer lands"));
			await other.close();
			const sent = !manager.holdsTranscript();
			const reads = conflictReads();
			const appended = manager.appendMessage(userTurn("appended after"));
			await manager.flush();
			await manager.rewriteEntries();
			await manager.close();

			expect({ held, sent, reads: conflictReads() - reads, stored: recordedIds(file).includes(appended) }).toEqual({
				held: true,
				sent: true,
				reads: 0,
				stored: true,
			});
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("sends a held transcript over another writer's byte-identical copy of the file its refused close left, renamed over it before the send read it", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const manager = await open(file, new FileSessionStorage());
		const disk = installFullDisk(fpath => fpath === file);
		try {
			const answer = manager.appendMessage(assistant("an answer the store refuses"));
			await expect(manager.close()).rejects.toThrow();
			disk.full = false;
			// The store holds the transcript as the close left it, in another file than the one the close measured.
			renameOver(file, fs.readFileSync(file, "utf8"));
			// A close that lands sends each transcript the store refused.
			const other = SessionManager.create(dir.path(), dir.join("other"), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			other.appendMessage(assistant("another session's answer lands"));
			await other.close();

			expect({ holds: manager.holdsTranscript(), stored: recordedIds(file).includes(answer) }).toEqual({
				holds: false,
				stored: true,
			});
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("reads nothing back at the writes after the republish of a write-conflict recovery", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const loaded = fs.statSync(file).size;
		const ours = await open(file, new FileSessionStorage());
		const theirs = await open(file, new FileSessionStorage());
		theirs.appendMessage(userTurn("their turn"));
		await theirs.close();
		rewriteToLoadedSize(file, loaded);
		const notices: SessionPersistenceNotice[] = [];
		ours.onPersistenceNotice(notice => notices.push(notice));
		const reads = conflictReads();
		ours.appendMessage(userTurn("our turn after the rewrite"));
		await ours.flush();
		const recovered = conflictReads() - reads;

		const appended = ours.appendMessage(userTurn("appended after"));
		await ours.flush();
		await ours.rewriteEntries();
		await ours.close();

		expect({
			recovered,
			after: conflictReads() - reads - recovered,
			stored: recordedIds(file).includes(appended),
			notices,
		}).toEqual({ recovered: 1, after: 0, stored: true, notices: [] });
	});

	it("reads nothing back at the writes from the first write of a session created under a launcher's id on", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const reads = conflictReads();
		const created = await SessionManager.createWithSessionId(
			dir.path(),
			dir.path(),
			"01a1f100-0000-7000-8000-0000000000aa",
			async () => false,
		);
		if (created.status !== "created") throw new Error(`Expected a created session, got ${created.status}`);
		const manager = created.manager;
		const appended = manager.appendMessage(userTurn("appended after"));
		await manager.flush();
		await manager.rewriteEntries();
		await manager.close();

		expect({
			reads: conflictReads() - reads,
			stored: recordedIds(manager.getSessionFile()!).includes(appended),
		}).toEqual({ reads: 0, stored: true });
	});

	it("reads nothing back at the writes after ensureOnDisk() made the first write of a new session", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		// A user turn alone does not create the file; ensureOnDisk() does.
		manager.appendMessage(userTurn("before the session has a file"));
		const file = manager.getSessionFile()!;
		const reads = conflictReads();
		await manager.ensureOnDisk();
		const created = fs.existsSync(file);
		const appended = manager.appendMessage(userTurn("appended after"));
		await manager.flush();
		const atAppend = conflictReads() - reads;
		await manager.rewriteEntries();
		await manager.close();

		expect({
			created,
			atAppend,
			reads: conflictReads() - reads,
			stored: recordedIds(file).includes(appended),
		}).toEqual({
			created: true,
			atAppend: 0,
			reads: 0,
			stored: true,
		});
	});

	it("owes no republish after a rollback when nothing it wrote landed since the capture, so a same-content file renamed over the path is kept", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const storage = new CountingWrites();
		const manager = await open(file, storage);
		const snapshot = manager.captureState();
		manager.restoreState(snapshot);
		// Another writer's copy of the same bytes: a write that owes nothing keeps it and appends.
		renameOver(file, fs.readFileSync(file, "utf8"));
		const reads = conflictReads();
		const appended = manager.appendMessage(userTurn("after the rollback"));
		await manager.flush();
		const counted = {
			syncPublishes: storage.syncPublishes,
			appends: storage.appends,
			reads: conflictReads() - reads,
		};
		await manager.close();

		expect({ ...counted, stored: recordedIds(file).includes(appended) }).toEqual({
			syncPublishes: 0,
			appends: 1,
			reads: 1,
			stored: true,
		});
	});

	// The restore keeps the frontier the capture held only while the file it expects still proves that frontier's
	// ordered prefix: it is the body the capture found (it carries the wanted revision it carried then) and measures
	// the frontier's size; the next append checks that size again. The landed append fails both size checks here.
	it("drops the entry a rollback undoes from the file at the next write when its append had landed", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const storage = new CountingWrites();
		const manager = await open(file, storage);
		const snapshot = manager.captureState();
		const undone = manager.appendMessage(userTurn("undone by the rollback"));
		await manager.flush();
		manager.restoreState(snapshot);
		const reads = conflictReads();
		const appended = manager.appendMessage(userTurn("after the rollback"));
		await manager.flush();
		const counted = { syncPublishes: storage.syncPublishes, reads: conflictReads() - reads };
		await manager.close();

		expect({ ...counted, stored: recordedIds(file).filter(id => id === undone || id === appended) }).toEqual({
			syncPublishes: 1,
			reads: 0,
			stored: [appended],
		});
	});

	// The same file measures the frontier's size again, so both size checks pass: only the restore's proof that the
	// file is still the body the capture found keeps the rollback from appending past the undone entry.
	it("drops the entry a rollback undoes when a shorter header and that entry left the file at the size the capture found", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const manager = await open(file, new FileSessionStorage());
		const turn = userTurn("undone by the rollback");
		// The bytes such a turn takes in the file, measured on one recorded before.
		const before = fs.statSync(file).size;
		manager.appendMessage(turn);
		await manager.flush();
		const turnBytes = fs.statSync(file).size - before;
		await manager.setTaskPromptCacheKey("k".repeat(turnBytes + 1));
		const captured = fs.statSync(file).size;
		const snapshot = manager.captureState();
		// The shorter header publishes the file whole, and the turn then takes exactly the bytes it gave up.
		await manager.setTaskPromptCacheKey("k");
		const undone = manager.appendMessage(turn);
		await manager.flush();
		const sameSize = fs.statSync(file).size === captured;
		manager.restoreState(snapshot);
		const appended = manager.appendMessage(userTurn("after the rollback"));
		await manager.flush();
		const stored = recordedIds(file);
		await manager.close();

		expect({ sameSize, undone: stored.includes(undone), appended: stored.includes(appended) }).toEqual({
			sameSize: true,
			undone: false,
			appended: true,
		});
	});

	it("keeps its own synchronous write made during a repair's read-back as the file it expects, and reports the repair superseded", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const storage = new LostAcknowledgementDuringReadBack();
		const manager = await open(file, storage);
		storage.during = () => {
			// An entry recorded while the repair holds its fence is published by a synchronous rewrite.
			manager.appendMessage(userTurn("published synchronously during the repair's read-back"));
		};
		const repair = await manager.recoverPersistenceFromCurrentState().then(
			() => "settled",
			(error: unknown) => error,
		);
		const expected = manager.getExpectedFile();
		const atPath = storage.identifySync(file);
		await manager.close().catch(() => undefined);

		// The read-back found this manager's newer write, not another body: the repair reports itself superseded, never
		// a mismatch with durable storage.
		expect({
			ran: storage.during === undefined,
			repair:
				repair instanceof SessionPersistenceIndeterminateError
					? repair.recoveryErrors.map(error => error.message)
					: repair,
			origin: expected?.origin,
			sameFile: expected?.identity === atPath.identity && expected?.size === atPath.size,
		}).toEqual({
			ran: true,
			repair: ["Authoritative session repair was superseded before verification."],
			origin: "write",
			sameFile: true,
		});
	});

	it("records nothing for a publish its read-back proved after a lost acknowledgement once a synchronous rewrite of its own at that size lands before the record", async () => {
		using dir = TempDir.createSync("@omp-own-writes-");
		const file = await paddedSession(dir);
		const storage = new LostAcknowledgementThenWrite();
		const manager = await open(file, storage);
		const turn = userTurn("published synchronously before the record");
		// The bytes such a turn takes in the file, measured on one recorded before.
		const before = fs.statSync(file).size;
		manager.appendMessage(turn);
		await manager.flush();
		const turnBytes = fs.statSync(file).size - before;
		const pad = manager.getEntries().find(entry => entry.type === "custom" && entry.customType === "a-pad")!;
		let published = 0;
		storage.between = () => {
			published = fs.statSync(file).size;
			// An in-place edit gives up the bytes the next turn takes, so the synchronous rewrite that publishes both
			// leaves the file at the size the read-back proved.
			manager.updateEntryBody(pad.id, entry => {
				if (entry.type === "custom") entry.data = { pad: PAD.slice(turnBytes) };
			});
			manager.appendMessage(turn);
			manager.flushSync();
		};
		const reads = conflictReads();
		await manager.rewriteEntries();
		const sameSize = fs.statSync(file).size === published;
		manager.appendMessage(userTurn("the next turn"));
		await manager.flush();
		const stored = recordedIds(file);
		const held = manager.getEntries().map(entry => entry.id);
		const counted = conflictReads() - reads;
		await manager.close();

		// The first record is the header.
		expect({ sameSize, reads: counted, fullRead: stored.slice(1).join() === held.join() }).toEqual({
			sameSize: true,
			reads: 0,
			fullRead: true,
		});
	});
});

describe("a handover to a clone on a store that names no files", () => {
	for (const { kind, url } of MEMORY_STORES.filter(store => store.kind !== "file")) {
		for (const side of ["clone", "original"] as const) {
			it.skipIf(url === undefined)(
				`${kind}: reads nothing back at the ${side}'s writes after the handover`,
				async () => {
					using dir = TempDir.createSync("@omp-own-writes-");
					const store = await memoryWindowStore(kind, url, { claims: true });
					try {
						const original = SessionManager.create(
							dir.path(),
							path.join(path.dirname(store.target), "handover"),
							store.storage,
							{ suppressBreadcrumb: true },
						);
						original.appendMessage(userTurn("claims the journal"));
						await original.ensureOnDisk();
						await original.flush();
						const clone = original.cloneCurrentSession();
						const writer = side === "clone" ? clone : original;
						const errors: Error[] = [];
						writer.onPersistenceError(error => errors.push(error));
						const reads = conflictReads();
						const appended = writer.appendMessage(userTurn("appended after"));
						await writer.flush();
						await writer.rewriteEntries();
						await writer.flush();
						const counted = conflictReads() - reads;
						const stored = (await store.storage.readText(writer.getSessionFile()!)) ?? "";
						await clone.close();
						await original.close();

						expect({ reads: counted, errors, stored: stored.includes(appended) }).toEqual({
							reads: 0,
							errors: [],
							stored: true,
						});
					} finally {
						await store.close();
					}
				},
			);
		}
	}
});

/** File storage whose next atomic publish waits for `release` once it is `reached`. */
class GatedAtomicStorage extends FileSessionStorage {
	readonly reached = Promise.withResolvers<void>();
	readonly release = Promise.withResolvers<void>();

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		this.reached.resolve();
		await this.release.promise;
		return super.writeLinesAtomic(fpath, lines, options);
	}
}

describe("what a session keeps of another writer's bytes while its own whole rewrite runs", () => {
	it("reports bytes it cannot keep as unadopted, so a caller builds nothing on the view the rewrite replaces", async () => {
		using dir = TempDir.createSync("@omp-own-rewrite-");
		const file = await paddedSession(dir);
		const storage = new GatedAtomicStorage();
		const ours = await open(file, storage);
		ours.appendMessage(userTurn("ours before the rewrite"));
		await ours.flush();
		const rewriting = ours.rewriteEntries();
		await storage.reached.promise;
		fs.appendFileSync(file, TORN_LINE);

		const during = ours.adoptEntriesWrittenElsewhere();
		storage.release.resolve();
		await rewriting;
		await ours.flush();
		const after = ours.adoptEntriesWrittenElsewhere();
		await ours.close();

		expect({ during, after }).toEqual({ during: "unadopted", after: "current" });
	});

	it("reports a file its frontier does not describe as unadopted while its own whole rewrite runs, though no other writer changed it", async () => {
		using dir = TempDir.createSync("@omp-own-rewrite-");
		const file = await paddedSession(dir);
		// A torn record: the load records nothing the file durably holds, so no frontier answers for it.
		fs.appendFileSync(file, TORN_LINE);
		const storage = new GatedAtomicStorage();
		const ours = await open(file, storage);
		const rewriting = ours.rewriteEntries();
		await storage.reached.promise;

		const during = ours.adoptEntriesWrittenElsewhere();
		const inFlight = ours.ownWholeWriteSettled() !== undefined;
		storage.release.resolve();
		await rewriting;
		const after = ours.adoptEntriesWrittenElsewhere();
		await ours.close();

		expect({ during, inFlight, after }).toEqual({ during: "unadopted", inFlight: true, after: "current" });
	});
});

describe("what a session reports of a file another writer changed while no write of its own runs", () => {
	it.each([
		{ change: "a torn record appended to it", write: (file: string) => fs.appendFileSync(file, TORN_LINE) },
		{
			change: "another file of its size renamed over it",
			write: (file: string) =>
				renameOver(file, fs.readFileSync(file, "utf8").replace('"content":"first"', '"content":"FIRST"')),
		},
		{ change: "its deletion", write: (file: string) => fs.unlinkSync(file) },
	])(
		"reports a file another writer changed as unadopted while no write of its own runs, after $change",
		async ({ write }) => {
			using dir = TempDir.createSync("@omp-changed-elsewhere-");
			const file = await paddedSession(dir);
			const ours = await open(file, new FileSessionStorage());
			write(file);

			const answer = ours.adoptEntriesWrittenElsewhere();
			const inFlight = ours.ownWholeWriteSettled();
			await ours.close();

			expect({ answer, inFlight }).toEqual({ answer: "unadopted", inFlight: undefined });
		},
	);
});

describe("a session file deleted after the append's frontier check, before its writer writes", () => {
	it("republishes the whole session instead of latching a failure", async () => {
		using dir = TempDir.createSync("@omp-deleted-before-open-");
		const file = await paddedSession(dir);
		const storage = new DeletedBeforeWriterOpens();
		const manager = await open(file, storage);
		storage.deleteNext = true;
		manager.appendMessage(userTurn("appended after the delete"));
		await manager.flush();
		const failure = manager.getPersistenceFailure();
		const held = manager.getEntries().map(entry => entry.id);
		const sessionFile = manager.getSessionFile()!;
		await manager.close();

		// The first record is the header.
		expect({ deleted: !storage.deleteNext, failure, stored: recordedIds(sessionFile).slice(1) }).toEqual({
			deleted: true,
			failure: undefined,
			stored: held,
		});
	});

	it("republishes the whole session when the file is gone under a writer it holds open", async () => {
		using dir = TempDir.createSync("@omp-deleted-under-open-writer-");
		const file = await paddedSession(dir);
		const storage = new ReplacedBeforeAppend();
		const manager = await open(file, storage);
		manager.appendMessage(userTurn("appended through the writer"));
		await manager.flush();
		const opensBefore = storage.opens;
		let opensAtDelete: number | undefined;
		// After the append's frontier check, before its writer takes its lock.
		storage.replace = () => {
			opensAtDelete = storage.opens;
			fs.unlinkSync(file);
		};
		manager.appendMessage(userTurn("appended after the delete"));
		await manager.flush();
		const failure = manager.getPersistenceFailure();
		const held = manager.getEntries().map(entry => entry.id);
		const sessionFile = manager.getSessionFile()!;
		await manager.close();

		// The first record is the header.
		expect({
			deletedUnderOpenWriter: opensBefore > 0 && opensAtDelete === opensBefore,
			failure,
			stored: fs.existsSync(sessionFile) ? recordedIds(sessionFile).slice(1) : "no file",
		}).toEqual({ deletedUnderOpenWriter: true, failure: undefined, stored: held });
	});
});

describe("a close after an OMP_SESSION_EXCLUSIVE=1 stop that left a rewrite owed", () => {
	it("writes nothing over the file another session holds now, and rejects with the stop, the edit unsaved", async () => {
		using dir = TempDir.createSync("@omp-exclusive-owed-rewrite-");
		const file = await paddedSession(dir);
		const storage = new FileSessionStorage();
		const manager = await open(file, storage);
		const pad = manager.getEntries().find(entry => entry.type === "custom" && entry.customType === "a-pad")!;
		const theirs = `${JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "another-session",
			timestamp: new Date(0).toISOString(),
			cwd: dir.path(),
		})}\n`;
		// Another process's session renamed over the path: the rewrite of the edit below finds the file replaced.
		renameOver(file, theirs);
		const exclusive = process.env.OMP_SESSION_EXCLUSIVE;
		process.env.OMP_SESSION_EXCLUSIVE = "1";
		// The stop ends the process; here it only records the exit.
		const exited = Promise.withResolvers<unknown>();
		const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			exited.resolve(code);
		}) as typeof process.exit);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			manager.updateEntryBody(pad.id, entry => {
				if (entry.type === "custom") entry.data = { pad: "edited in place" };
			});
			// The rewrite meets the replaced file and stops the session instead of moving it, its edit still owed.
			await manager.rewriteEntries();
			const stopped = manager.isExclusiveStopped();
			const owed = !manager.captureState().owedNothing;
			const exitCode = stopped ? await exited.promise : undefined;
			const publishes = vi.spyOn(storage, "writeLinesAtomic");
			const closed = await manager.close().then(
				() => "resolved",
				(error: unknown) => error instanceof SessionExclusiveStopError,
			);

			expect({
				stopped,
				owed,
				exitCode,
				closed,
				closePublishes: publishes.mock.calls.length,
				stored: fs.readFileSync(file, "utf8"),
			}).toEqual({ stopped: true, owed: true, exitCode: 1, closed: true, closePublishes: 0, stored: theirs });
		} finally {
			// A stop made anywhere above ends the process once its line is out: let that exit reach the spy first.
			if (manager.isExclusiveStopped()) await exited.promise;
			exit.mockRestore();
			stderr.mockRestore();
			if (exclusive === undefined) delete process.env.OMP_SESSION_EXCLUSIVE;
			else process.env.OMP_SESSION_EXCLUSIVE = exclusive;
		}
	});
});

describe("a close that owes an in-place edit after a recovery took in another writer's append", () => {
	for (const closeWrite of ["lands", "fails"] as const) {
		it(`${closeWrite === "lands" ? "writes the edit whole" : "rejects when its own write of the edit fails too"} at close, after the rewrite's retry failed`, async () => {
			using dir = TempDir.createSync("@omp-close-owed-foreign-");
			const file = await paddedSession(dir);
			const storage = new FileSessionStorage();
			const ours = await open(file, storage);
			const theirs = await open(file, new FileSessionStorage());
			const theirTurn = theirs.appendMessage(userTurn("their turn"));
			await theirs.close();
			const pad = ours.getEntries().find(entry => entry.type === "custom" && entry.customType === "a-pad")!;
			ours.updateEntryBody(pad.id, entry => {
				if (entry.type === "custom") entry.data = { pad: "edited in place" };
			});
			// The rewrite meets their append and takes it in with the file, whose body this manager no longer knows
			// whole; its retry fails, and so does close's write when `closeWrite` says so.
			const publish = storage.writeLinesAtomic.bind(storage);
			let publishes = 0;
			vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (fpath, lines, options) => {
				publishes++;
				if (publishes === 2 || (publishes === 3 && closeWrite === "fails")) {
					throw Object.assign(new Error("EIO: synthetic publish failure"), { code: "EIO" });
				}
				return publish(fpath, lines, options);
			});
			const rewrite = await ours.rewriteEntries().then(
				() => "resolved",
				(error: unknown) => (error instanceof Error ? error.message : "rejected"),
			);
			const tookTheirs = ours.getEntry(theirTurn) !== undefined;
			const closed = await ours.close().then(
				() => "resolved",
				() => "rejected",
			);

			expect({
				rewrite,
				tookTheirs,
				publishes,
				closed,
				edited: fs.readFileSync(file, "utf8").includes("edited in place"),
				storedTheirs: recordedIds(file).includes(theirTurn),
			}).toEqual({
				rewrite: "EIO: synthetic publish failure",
				tookTheirs: true,
				publishes: 3,
				closed: closeWrite === "lands" ? "resolved" : "rejected",
				edited: closeWrite === "lands",
				storedTheirs: true,
			});
		});
	}
});

describe("a title change the store refuses in its slot and in the whole rewrite that stands in for it", () => {
	it("writes the title into the slot at close", async () => {
		using dir = TempDir.createSync("@omp-title-refused-");
		const file = await paddedSession(dir);
		const storage = new FileSessionStorage();
		const ours = await open(file, storage);
		const refused: string[] = [];
		const failure = (call: string): Error => {
			refused.push(call);
			return Object.assign(new Error(`EIO: synthetic ${call} failure`), { code: "EIO" });
		};
		// The title change's entry is appended; its write into the slot and the whole rewrite after it fail.
		vi.spyOn(storage, "updateSessionTitle").mockImplementation(async () => {
			throw failure("updateSessionTitle");
		});
		const publish = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (fpath, lines, options) => {
			if (!refused.includes("writeLinesAtomic")) throw failure("writeLinesAtomic");
			return publish(fpath, lines, options);
		});
		await ours.setSessionName("renamed while the store refuses", "user").catch(() => undefined);
		const closed = await ours.close().then(
			() => "resolved",
			() => "rejected",
		);
		const slot = JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0]!) as { type?: string; title?: string };

		expect({ refused, closed, slot: { type: slot.type, title: slot.title } }).toEqual({
			refused: ["updateSessionTitle", "writeLinesAtomic"],
			closed: "resolved",
			slot: { type: "title", title: "renamed while the store refuses" },
		});
	});
});
