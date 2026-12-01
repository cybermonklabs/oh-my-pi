/**
 * A full rewrite that meets entries another writer appended to the session
 * file (one without the ownership lease: an older omp, an external tool) reads
 * the file back, keeps those entries and republishes. The read-back streams
 * the stored transcript (the storage's chunk stream on the asynchronous path,
 * windows of at most 1 MiB on the synchronous one) and never reads it as one
 * string, so these sessions span several windows, with a multibyte character
 * across the first window's edge, and must adopt exactly the entries a parse
 * of the whole file finds. A read-back that another writer's full write or
 * delete changed or cut off mid-read (`SessionReadConflictError`, or ENOENT
 * after some bytes) reads the file again instead of keeping a mix of two
 * bodies; a turn appended between the two passes of a ranged read is not
 * such a change.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	SessionReadConflictError,
	type SessionStorage,
	type SessionStorageWriteOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";

/** The most a synchronous read-back reads at once, and the largest chunk the asynchronous one may take. */
const WINDOW_BYTES = 1024 * 1024;
/** Four UTF-8 bytes, so a window edge can fall inside it. */
const WIDE_CHARACTER = "😀";
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
/** A line cut off mid-record: the next append replaces the whole file synchronously. */
const TORN_LINE = '{"type":"message"\n';

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: 1 };
}

function turnLine(entryId: string, parentId: string | null, content: string): string {
	return `${JSON.stringify({ type: "message", id: entryId, parentId, timestamp: TIMESTAMP, message: userTurn(content) })}\n`;
}

/** Two turns another writer appends after the session's last turn, `t3`. */
const THEIR_TURNS =
	turnLine("x1", "t3", `their turn ${WIDE_CHARACTER.repeat(1000)}`) + turnLine("x2", "x1", "their turn");

/**
 * A titled session of four user turns `t0`..`t3` of about 1.2 MB each, the
 * first padded so that the first read window ends inside a
 * {@link WIDE_CHARACTER}.
 */
function transcriptAcrossWindows(id: string, cwd: string): string {
	const slot = serializeTitleSlot({ title: "Long session", source: "user", updatedAt: TIMESTAMP });
	const header = `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: TIMESTAMP, cwd })}\n`;
	const run = WIDE_CHARACTER.repeat(300_000);
	// Bytes before the first turn's run of wide characters, without padding.
	const marked = turnLine("t0", null, "<run>");
	const runStart = Buffer.byteLength(slot + header + marked.slice(0, marked.indexOf("<run>")));
	const pad = "a".repeat((((WINDOW_BYTES - runStart - 2) % 4) + 4) % 4);
	const lines = [slot, header, turnLine("t0", null, pad + run)];
	for (let turn = 1; turn < 4; turn++) lines.push(turnLine(`t${turn}`, `t${turn - 1}`, `turn ${turn} ${run}`));
	return lines.join("");
}

function open(file: string, storage: SessionStorage): Promise<SessionManager> {
	return SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
}

function watch(manager: SessionManager): { notices: SessionPersistenceNotice[]; errors: Error[] } {
	const notices: SessionPersistenceNotice[] = [];
	const errors: Error[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	manager.onPersistenceError(error => errors.push(error));
	return { notices, errors };
}

/** Counts the reads of `storage` that return a stored transcript as one string, from now on. */
function countWholeReads(storage: FileSessionStorage | MemorySessionStorage): () => number {
	const spies = [spyOn(storage, "readText"), spyOn(storage, "readTextSync")];
	return () => spies.reduce((total, spy) => total + spy.mock.calls.length, 0);
}

/** The byte length of the largest chunk `storage`'s chunk stream yields, from now on. */
function largestChunkOf(storage: SessionStorage): () => number {
	const readChunks = storage.readChunks?.bind(storage);
	let largest = 0;
	if (readChunks) {
		storage.readChunks = async function* (file: string, fromByte?: number) {
			for await (const chunk of readChunks(file, fromByte)) {
				largest = Math.max(largest, chunk.byteLength);
				yield chunk;
			}
		};
	}
	return () => largest;
}

/** The storage the session under test writes through, and the one the other writer and a later reader use. */
function storagesOf(kind: "file" | "memory"): {
	ours: FileSessionStorage | MemorySessionStorage;
	other: SessionStorage;
} {
	if (kind === "file") return { ours: new FileSessionStorage(), other: new FileSessionStorage() };
	const memory = new MemorySessionStorage();
	return { ours: memory, other: memory };
}

describe("conflict recovery of a session file another writer appended to", () => {
	it.each([
		{ path: "an atomic rewrite, reading the file's chunk stream", kind: "file", tornTail: false },
		{ path: "a synchronous rewrite, reading windows of the file itself", kind: "file", tornTail: true },
		{ path: "a synchronous rewrite on a store that reads byte ranges", kind: "memory", tornTail: true },
	] as const)(
		"adopts exactly the entries a whole parse of the file finds, reading it in pieces, after $path",
		async ({ kind, tornTail }) => {
			using dir = TempDir.createSync("@omp-conflict-recovery-");
			const file = path.join(dir.path(), "session.jsonl");
			const ownContent =
				transcriptAcrossWindows(path.basename(dir.path()), dir.path()) + (tornTail ? TORN_LINE : "");
			const { ours: storage, other } = storagesOf(kind);
			other.writeTextSync(file, ownContent);
			const ours = await open(file, storage);
			const ourBranch = ours.getBranch().map(entry => entry.id);
			const ourIds = new Set(ours.getEntries().map(entry => entry.id));
			const written = ownContent + THEIR_TURNS;
			other.writeTextSync(file, written);
			const expected = (parseSessionContent(written).entries.slice(1) as SessionEntry[]).filter(
				entry => !ourIds.has(entry.id),
			);
			expect(expected.map(entry => entry.id)).toEqual(["x1", "x2"]);
			const { notices, errors } = watch(ours);
			const wholeReads = countWholeReads(storage);
			const largestChunk = largestChunkOf(storage);

			const ourTurn = tornTail ? ours.appendMessage(userTurn("our turn after the conflict")) : undefined;
			if (!tornTail) await ours.rewriteEntries();
			await ours.flush();

			const adopted = ours.getEntries().filter(entry => !ourIds.has(entry.id) && entry.id !== ourTurn);
			expect({
				wholeReads: wholeReads(),
				adopted: JSON.parse(JSON.stringify(adopted)),
				branch: ours
					.getBranch()
					.map(entry => entry.id)
					.slice(0, ourBranch.length),
				sessionFile: ours.getSessionFile(),
				notices,
				errors,
			}).toEqual({
				wholeReads: 0,
				adopted: JSON.parse(JSON.stringify(expected)),
				branch: ourBranch,
				sessionFile: file,
				notices: [],
				errors: [],
			});
			if (!tornTail) {
				// The asynchronous read-back takes the storage's chunk stream: a chunk larger
				// than a window could be the whole file, read by another route.
				expect(largestChunk()).toBeGreaterThan(0);
				expect(largestChunk()).toBeLessThanOrEqual(WINDOW_BYTES);
			}
			await ours.close();

			const reopened = await open(file, other);
			expect(
				reopened
					.getEntries()
					.filter(entry => entry.id.startsWith("x"))
					.map(entry => entry.id),
			).toEqual(["x1", "x2"]);
			await reopened.close();
		},
	);

	/** In-memory storage that runs `afterFirstWindow` once its range reader has read one window. */
	class RewrittenMidReadStorage extends MemorySessionStorage {
		#windows = 0;
		afterFirstWindow: (() => void) | undefined;

		override readTextRangeSync(file: string, start: number, end: number): string {
			const text = super.readTextRangeSync(file, start, end);
			if (++this.#windows === 1) this.afterFirstWindow?.();
			return text;
		}
	}

	// Regressed: another writer's full rewrite that lands between two windows of a synchronous read-back
	// makes the session keep a mix of both bodies' entries, and its retried rewrite, sized against the
	// other writer's body, publishes over it and erases the entries of it the mix lacks.
	it("adopts one body's entries when another writer rewrites the file between two windows of a synchronous read-back", async () => {
		using dir = TempDir.createSync("@omp-conflict-recovery-");
		const file = path.join(dir.path(), "session.jsonl");
		const content = transcriptAcrossWindows(path.basename(dir.path()), dir.path());
		// The other writer's later full rewrite: a turn before ours, inside the read-back's first window, and one after them.
		const headerEnd = content.indexOf("\n", content.indexOf('"type":"session"')) + 1;
		const rewritten = `${content.slice(0, headerEnd)}${turnLine("f1", "t3", "their branch turn")}${content.slice(headerEnd)}${turnLine("g1", "t3", "their later turn")}`;
		const storage = new RewrittenMidReadStorage();
		storage.writeTextSync(file, content + TORN_LINE);
		const ours = await open(file, storage);
		// What the other writer leaves first: its turns appended to ours.
		storage.writeTextSync(file, content + THEIR_TURNS);
		storage.afterFirstWindow = () => storage.writeTextSync(file, rewritten);
		const { notices, errors } = watch(ours);
		const wholeReads = countWholeReads(storage);

		const ourTurn = ours.appendMessage(userTurn("our turn after the conflict"));
		await ours.flush();

		const theirIds = /^[xfg]\d$/;
		expect({
			wholeReads: wholeReads(),
			adopted: ours
				.getEntries()
				.map(entry => entry.id)
				.filter(entryId => theirIds.test(entryId)),
			sessionFile: ours.getSessionFile(),
			notices,
			errors,
		}).toEqual({ wholeReads: 0, adopted: ["f1", "g1"], sessionFile: file, notices: [], errors: [] });
		const stored = parseSessionContent(storage.readTextSync(file)).entries.map(entry => entry.id);
		expect({ adopted: stored.filter(entryId => theirIds.test(entryId)), ourTurn: stored.includes(ourTurn) }).toEqual({
			adopted: ["f1", "g1"],
			ourTurn: true,
		});
		await ours.close();
	});

	/**
	 * In-memory storage whose other writer, while `body` is set, publishes
	 * `body` and one more turn of its own before every read by byte range from
	 * the file's first byte: before each pass of each synchronous read-back.
	 */
	class RewrittenEveryPassStorage extends MemorySessionStorage {
		rewrites = 0;
		body: string | undefined;
		/** The body the other writer published last. */
		published: string | undefined;

		override readTextRangeSync(file: string, start: number, end: number): string {
			if (start === 0 && this.body !== undefined) {
				this.published = `${this.body}${turnLine(`r${++this.rewrites}`, "t3", "their rewrite")}`;
				this.writeTextSync(file, this.published);
			}
			return super.readTextRangeSync(file, start, end);
		}
	}

	it("moves to a sibling as contested after three synchronous reads another writer's full writes changed, leaving the file as that writer last wrote it", async () => {
		using dir = TempDir.createSync("@omp-conflict-recovery-");
		const file = path.join(dir.path(), "session.jsonl");
		const content = transcriptAcrossWindows(path.basename(dir.path()), dir.path());
		const storage = new RewrittenEveryPassStorage();
		storage.writeTextSync(file, content + TORN_LINE);
		const ours = await open(file, storage);
		storage.writeTextSync(file, content + THEIR_TURNS);
		storage.body = content;
		const { notices } = watch(ours);
		const wholeReads = countWholeReads(storage);

		ours.appendMessage(userTurn("our turn after the conflict"));
		await ours.flush();
		storage.body = undefined;

		expect({
			wholeReads: wholeReads(),
			passes: storage.rewrites,
			reasons: notices.map(notice => notice.reason),
			unchanged: storage.readTextSync(file) === storage.published,
		}).toEqual({ wholeReads: 0, passes: 6, reasons: ["contested"], unchanged: true });
		await ours.close();
	});

	/**
	 * In-memory storage whose other writer appends a turn between the two
	 * passes of a read by byte range (each pass starts at the file's first
	 * byte), `appends` times at most, until the session publishes again: its
	 * appends race the reads of one synchronous read-back.
	 */
	class AppendedBetweenPassesStorage extends MemorySessionStorage {
		#passes = 0;
		#appended = 0;
		appends = 0;

		override readTextRangeSync(file: string, start: number, end: number): string {
			if (start === 0 && this.appends > 0 && ++this.#passes % 2 === 0) {
				this.appends--;
				this.appendSync(file, turnLine(`a${++this.#appended}`, "t3", "their appended turn"));
			}
			return super.readTextRangeSync(file, start, end);
		}

		override writeTextSync(file: string, content: string, options?: SessionStorageWriteOptions): void {
			// The session publishes what its read-back found: the read-back the appends raced is over.
			if (options?.expectedSize !== undefined && this.#appended > 0) this.appends = 0;
			super.writeTextSync(file, content, options);
		}
	}

	// Regressed: a read's second pass went on to the file's new end, so a turn appended between the passes
	// failed the read as a conflict, and three such reads moved the session off as contested although each
	// first pass had read one whole body.
	it("keeps the file when another writer appends a turn between the two passes of each read of a synchronous read-back", async () => {
		using dir = TempDir.createSync("@omp-conflict-recovery-");
		const file = path.join(dir.path(), "session.jsonl");
		const content = transcriptAcrossWindows(path.basename(dir.path()), dir.path());
		const storage = new AppendedBetweenPassesStorage();
		storage.writeTextSync(file, content + TORN_LINE);
		const ours = await open(file, storage);
		storage.writeTextSync(file, content + THEIR_TURNS);
		storage.appends = 3;
		const { notices, errors } = watch(ours);
		const wholeReads = countWholeReads(storage);

		const ourTurn = ours.appendMessage(userTurn("our turn after the conflict"));
		await ours.flush();

		const theirIds = /^[xa]\d$/;
		expect({
			wholeReads: wholeReads(),
			adopted: ours
				.getEntries()
				.map(entry => entry.id)
				.filter(entryId => theirIds.test(entryId)),
			sessionFile: ours.getSessionFile(),
			reasons: notices.map(notice => notice.reason),
			errors,
		}).toEqual({ wholeReads: 0, adopted: ["x1", "x2", "a1"], sessionFile: file, reasons: [], errors: [] });
		const stored = parseSessionContent(storage.readTextSync(file)).entries.map(entry => entry.id);
		expect({ adopted: stored.filter(entryId => theirIds.test(entryId)), ourTurn: stored.includes(ourTurn) }).toEqual({
			adopted: ["x1", "x2", "a1"],
			ourTurn: true,
		});
		await ours.close();
	});
});

/** A missing file, coded ENOENT as the storages code it. */
function fileMissing(file: string): Error {
	return Object.assign(new Error(`File not found: ${file}`), { code: "ENOENT" });
}

/**
 * File storage that counts its chunked reads and fails the next `cutOffs` of
 * them after their first chunk with `cutOff`'s error: by default
 * `SessionReadConflictError`, as a chunked read fails when another writer's
 * full write replaced the file mid-read.
 */
class CutOffStorage extends FileSessionStorage {
	reads = 0;
	cutOffs = 0;
	cutOff = (file: string): Error => new SessionReadConflictError(file);

	override async *readChunks(file: string, fromByte?: number): AsyncGenerator<Uint8Array> {
		this.reads++;
		for await (const chunk of super.readChunks(file, fromByte)) {
			yield chunk;
			if (this.cutOffs > 0) {
				this.cutOffs--;
				throw this.cutOff(file);
			}
		}
	}
}

describe("conflict recovery whose read-back another writer's full write cut off", () => {
	/** A session another writer appended two turns to after it was opened, and the file that writer left. */
	async function contestedSession(
		dir: TempDir,
	): Promise<{ file: string; ours: SessionManager; storage: CutOffStorage; written: string }> {
		const file = path.join(dir.path(), "session.jsonl");
		const content = transcriptAcrossWindows(path.basename(dir.path()), dir.path());
		const other = new FileSessionStorage();
		other.writeTextSync(file, content);
		const storage = new CutOffStorage();
		const ours = await open(file, storage);
		const written = content + THEIR_TURNS;
		other.writeTextSync(file, written);
		return { file, ours, storage, written };
	}

	it("reads the file again and keeps the session's id and file, taking in the other writer's turns", async () => {
		using dir = TempDir.createSync("@omp-conflict-reread-");
		const { file, ours, storage } = await contestedSession(dir);
		const id = ours.getSessionId();
		const { notices, errors } = watch(ours);
		const wholeReads = countWholeReads(storage);
		storage.cutOffs = 1;

		await ours.rewriteEntries();
		await ours.flush();

		expect({
			wholeReads: wholeReads(),
			reads: storage.reads,
			sessionId: ours.getSessionId(),
			sessionFile: ours.getSessionFile(),
			notices,
			errors,
			theirTurns: ours
				.getEntries()
				.map(entry => entry.id)
				.filter(entryId => entryId.startsWith("x")),
		}).toEqual({
			wholeReads: 0,
			reads: 2,
			sessionId: id,
			sessionFile: file,
			notices: [],
			errors: [],
			theirTurns: ["x1", "x2"],
		});
		await ours.close();
	});

	// Regressed: ENOENT after some bytes counted as a missing file, so the retried publish expected no file,
	// met the one that was back, and failed with a persistence error instead of reading the file again.
	it("reads the file again when a chunked read-back fails with ENOENT after some bytes and the file is back", async () => {
		using dir = TempDir.createSync("@omp-conflict-reread-");
		const { file, ours, storage } = await contestedSession(dir);
		const { notices, errors } = watch(ours);
		const wholeReads = countWholeReads(storage);
		storage.cutOffs = 1;
		storage.cutOff = fileMissing;

		let failure: unknown;
		try {
			await ours.rewriteEntries();
			await ours.flush();
		} catch (error) {
			failure = error;
		}

		expect({
			failure,
			wholeReads: wholeReads(),
			reads: storage.reads,
			sessionFile: ours.getSessionFile(),
			notices,
			errors,
			theirTurns: ours
				.getEntries()
				.map(entry => entry.id)
				.filter(entryId => entryId.startsWith("x")),
		}).toEqual({
			failure: undefined,
			wholeReads: 0,
			reads: 2,
			sessionFile: file,
			notices: [],
			errors: [],
			theirTurns: ["x1", "x2"],
		});
		await ours.close();
	});

	it("moves to a sibling as contested after three cut-off reads, leaving the file as the other writer wrote it", async () => {
		using dir = TempDir.createSync("@omp-conflict-reread-");
		const { file, ours, storage, written } = await contestedSession(dir);
		const { notices } = watch(ours);
		const wholeReads = countWholeReads(storage);
		storage.cutOffs = Number.POSITIVE_INFINITY;

		await ours.rewriteEntries();
		await ours.flush();

		expect({
			wholeReads: wholeReads(),
			reads: storage.reads,
			reasons: notices.map(notice => notice.reason),
			unchanged: (await new FileSessionStorage().readText(file)) === written,
		}).toEqual({ wholeReads: 0, reads: 3, reasons: ["contested"], unchanged: true });
		await ours.close();
	});
});
