/**
 * `IndexedSessionStorage.refresh` brings a long-running process's index up to
 * date with sessions other processes wrote to the shared backend, without
 * losing a write of its own the backend read could not yet describe.
 */
import { describe, expect, test } from "bun:test";
import { SESSION_TITLE_SLOT_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { enoent } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import {
	parseTitleSlotFromContent,
	type SessionTitleUpdate,
	serializeTitleSlot,
} from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { COLLECT_DEADLINE_MS } from "../helpers/gc";
import { countHeapStringsMatching, takeV8HeapSnapshot } from "../helpers/heap-snapshot";

/** A shared backend whose index read can be held open, as a slow database query would be. */
class SharedBackend implements SessionStorageBackend {
	readonly files = new Map<string, { content: string; mtimeMs: number }>();
	#heldIndex: { snapshot: SessionStorageIndexEntry[]; release: PromiseWithResolvers<void> } | undefined;

	/** The next index read snapshots now and returns only once released. */
	holdNextIndexRead(): () => void {
		const release = Promise.withResolvers<void>();
		this.#heldIndex = { snapshot: [], release };
		return () => release.resolve();
	}

	#snapshot(): SessionStorageIndexEntry[] {
		return [...this.files].map(([path, file]) => ({
			path,
			size: Buffer.byteLength(file.content),
			mtimeMs: file.mtimeMs,
		}));
	}

	async init(): Promise<void> {}
	async loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		const held = this.#heldIndex;
		if (!held) return this.#snapshot();
		this.#heldIndex = undefined;
		const snapshot = this.#snapshot();
		await held.release.promise;
		return snapshot;
	}
	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const file = this.files.get(path);
		return file ? { text: file.content, title: undefined } : null;
	}
	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string, undefined]> {
		const content = Buffer.from(this.files.get(path)?.content ?? "");
		return [
			content.subarray(0, prefixBytes).toString(),
			content.subarray(Math.max(0, content.length - suffixBytes)).toString(),
			undefined,
		];
	}
	async writeFull(path: string, content: string, mtimeMs: number): Promise<void> {
		this.files.set(path, { content, mtimeMs });
	}
	async append(path: string, line: string, mtimeMs: number): Promise<void> {
		this.files.set(path, { content: (this.files.get(path)?.content ?? "") + line, mtimeMs });
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(path: string, mtimeMs: number): Promise<void> {
		this.files.set(path, { content: "", mtimeMs });
	}
	async remove(paths: string[]): Promise<void> {
		for (const path of paths) this.files.delete(path);
	}
	async move(src: string, dst: string): Promise<void> {
		const file = this.files.get(src);
		if (!file) return;
		this.files.delete(src);
		this.files.set(dst, file);
	}
}

async function storageOn(backend: SharedBackend): Promise<IndexedSessionStorage> {
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return storage;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/** A session as {@link BytesBackend} stores it: its bytes, its time, and the JSON of its title metadata as bytes. */
interface StoredSession {
	readonly body: Uint8Array;
	readonly mtimeMs: number;
	readonly title: Uint8Array | undefined;
}

/** A `loadIndex` row that also carries its session's stored title metadata: an index that copies it keeps a title. */
type TitledIndexRow = SessionStorageIndexEntry & {
	title?: string;
	titleSource?: SessionTitleUpdate["source"];
	titleUpdatedAt?: string;
};

/** A fresh copy of the title metadata {@link BytesBackend} stores as `stored`. */
function readTitle(stored: Uint8Array | undefined): SessionStorageReadTitle {
	return stored ? (JSON.parse(utf8Decoder.decode(stored)) as SessionTitleUpdate) : undefined;
}

/**
 * A store in memory that holds no title as a string: each session's body as its bytes, and the title metadata a full
 * write or a title update gives as the bytes of its JSON, decoded afresh for each read and each `loadIndex` row. A
 * string of a title that outlives the call that made it is one the storage over this store keeps.
 */
class BytesBackend implements SessionStorageBackend {
	readonly #sessions = new Map<string, StoredSession>();

	async init(): Promise<void> {}

	async loadIndex(): Promise<TitledIndexRow[]> {
		return Array.from(this.#sessions, ([path, session]) => {
			const title = readTitle(session.title);
			return {
				path,
				size: session.body.byteLength,
				mtimeMs: session.mtimeMs,
				title: title?.title,
				titleSource: title?.source,
				titleUpdatedAt: title?.updatedAt,
			};
		});
	}

	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const session = this.#sessions.get(path);
		return session ? { text: utf8Decoder.decode(session.body), title: readTitle(session.title) } : null;
	}

	async readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[string, string, SessionStorageReadTitle]> {
		const session = this.#sessions.get(path);
		if (!session) throw enoent(path);
		const { body } = session;
		return [
			utf8Decoder.decode(body.subarray(0, prefixBytes)),
			utf8Decoder.decode(body.subarray(body.byteLength - Math.min(suffixBytes, body.byteLength))),
			readTitle(session.title),
		];
	}

	async writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		const actualSize = this.#sessions.get(path)?.body.byteLength ?? null;
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
		this.#sessions.set(path, {
			body: utf8Encoder.encode(content),
			mtimeMs,
			title: title && utf8Encoder.encode(JSON.stringify(title)),
		});
	}

	async append(path: string, line: string, mtimeMs: number): Promise<void> {
		const session = this.#sessions.get(path);
		const body = Buffer.concat([session?.body ?? new Uint8Array(), utf8Encoder.encode(line)]);
		this.#sessions.set(path, { body, mtimeMs, title: session?.title });
	}

	async updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		const session = this.#sessions.get(path);
		if (!session) throw enoent(path);
		this.#sessions.set(path, { ...session, mtimeMs, title: utf8Encoder.encode(JSON.stringify(title)) });
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		await this.writeFull(path, "", mtimeMs);
	}

	async remove(paths: string[]): Promise<void> {
		for (const path of paths) this.#sessions.delete(path);
	}

	async move(src: string, dst: string, mtimeMs: number): Promise<void> {
		const session = this.#sessions.get(src);
		if (!session) throw enoent(src);
		if (src === dst) return;
		this.#sessions.delete(src);
		this.#sessions.set(dst, { ...session, mtimeMs });
	}
}

const SESSION_DIR = "/s/project";
/** The time the headers of the sessions below carry. */
const HEADER_TIME = "2026-11-01T00:00:00.000Z";
/** The time of the title updates the cases below make: later than the headers'. */
const RENAMED_TIME = "2026-11-02T00:00:00.000Z";

async function withSqlStorage(run: (storage: SqlSessionStorage) => Promise<void>): Promise<void> {
	const client = new SQL("sqlite::memory:");
	const storage = await SqlSessionStorage.create({ client });
	try {
		await run(storage);
	} finally {
		await storage.drain().catch(() => undefined);
		await client.end();
	}
}

/** A session's text: its title slot, made with the title and time its header carries, its header and two messages. */
function sessionBody(id: string, title: string): string {
	const slot = serializeTitleSlot({ title, source: "auto", updatedAt: HEADER_TIME });
	const header = { type: "session", version: 3, id, timestamp: HEADER_TIME, cwd: "/project" };
	return `${slot}${[header, messageLine(id, 0), messageLine(id, 1)].map(line => JSON.stringify(line)).join("\n")}\n`;
}

function messageLine(id: string, turn: number): object {
	return {
		type: "message",
		id: `${id}-${turn}`,
		parentId: null,
		timestamp: HEADER_TIME,
		message: { role: "user", content: `turn ${turn} of ${id}`, timestamp: 0 },
	};
}

/** A title update to `title` by the user, at {@link RENAMED_TIME}. */
function rename(title: string) {
	return { title, source: "user" as const, updatedAt: RENAMED_TIME };
}

/** `text` as every reader gives it once `title` is its session's title: the title slot at its head is the update's. */
function renamedText(text: string, title: string): string {
	return `${serializeTitleSlot(rename(title))}${text.slice(SESSION_TITLE_SLOT_BYTES)}`;
}

/** The title the title slot at the head of `text` carries. */
function titleOf(text: string): string | undefined {
	return parseTitleSlotFromContent(text)?.title;
}

/**
 * The marker `markerId` names (a case's title marker, or its control marker): made only where a string or a count
 * needs it, so no case holds it.
 */
function markerOf(markerId: string): string {
	return `title-marker-${markerId}`;
}

/** How many strings carrying a case's marker a look at the heap may find: the stale stack slot gc.ts tolerates. */
const TOLERATED_MARKED_STRINGS = 1;

/**
 * How many strings of a heap snapshot taken now hold the marker `markerId` names, and more: every string made from it
 * is longer than it. The marker is made inside the predicate, after the snapshot, so the count's own copy of it is
 * not in the snapshot. It takes, parses and counts the snapshot here and returns only the number, so that no parsed
 * snapshot, whose strings hold every marked string alive when it was taken, is alive at the next.
 */
function markedStringCount(markerId: string): number {
	let marker: string | undefined;
	return countHeapStringsMatching(takeV8HeapSnapshot(), text => {
		marker ??= markerOf(markerId);
		return text.length > marker.length && text.includes(marker);
	});
}

/**
 * {@link markedStringCount} after a full collection, polled as `collected` in gc.ts polls a WeakRef: until at most
 * {@link TOLERATED_MARKED_STRINGS} are left, or {@link COLLECT_DEADLINE_MS} passed, which outlasts the seconds JSC's
 * JIT work can keep a dropped string.
 */
async function settledMarkedStringCount(markerId: string): Promise<number> {
	const deadline = Date.now() + COLLECT_DEADLINE_MS;
	for (;;) {
		// A string the current task dropped stays alive until that task ends.
		await Bun.sleep(0);
		Bun.gc(true);
		const count = markedStringCount(markerId);
		if (count <= TOLERATED_MARKED_STRINGS || Date.now() > deadline) return count;
		// A real wait: what lets JSC drop a string its JIT work held is time passing, which no fake clock gives.
		await Bun.sleep(100);
	}
}

/**
 * The timeout of a count case: up to six legs that each poll for {@link COLLECT_DEADLINE_MS} while the index keeps
 * titles, and two deadlines to spare for the snapshots and the control's count.
 */
const COUNT_CASE_TIMEOUT = 8 * COLLECT_DEADLINE_MS;

/** A step of a count case: it makes, writes or changes the case's sessions, each title carrying the case's marker. */
type IndexStep = (storage: IndexedSessionStorage, caseId: string) => void | Promise<void>;

/** The sessions the count cases write, each step all of them, so that a path that keeps titles alone keeps six. */
const COUNTED_IDS = Array.from({ length: 6 }, (_, index) => `counted-${index}`);

function countedPath(id: string): string {
	return `${SESSION_DIR}/${id}.jsonl`;
}

/** Appends message `turn` of the session `id` through a writer, as the session manager does. */
async function appendTurn(storage: IndexedSessionStorage, id: string, turn: number): Promise<void> {
	const writer = storage.openWriter(countedPath(id));
	try {
		await writer.append(`${JSON.stringify(messageLine(id, turn))}\n`);
	} finally {
		await writer.close();
	}
}

/**
 * The full-write count case's steps, in order: full writes of every one of {@link COUNTED_IDS} by each way the storage
 * takes one (queued, awaited, atomic), a title update of each, a refresh, and a title update of each after it. Each
 * full write replaces the entry the leg before it left, so a path that alone keeps titles shows in the leg that names
 * it. Each makes its bodies and titles itself, so that no frame of the case holds one once the step returns.
 */
const FULL_WRITE_STEPS: Readonly<Record<string, IndexStep>> = {
	afterQueuedWrites: (storage, caseId) => {
		for (const id of COUNTED_IDS) {
			storage.writeTextSync(countedPath(id), sessionBody(id, `Queued title of ${id} ${markerOf(caseId)}`));
		}
	},
	afterAwaitedWrites: async (storage, caseId) => {
		for (const id of COUNTED_IDS) {
			await storage.writeText(countedPath(id), sessionBody(id, `Awaited title of ${id} ${markerOf(caseId)}`));
		}
	},
	afterAtomicWrites: async (storage, caseId) => {
		for (const id of COUNTED_IDS) {
			await storage.writeTextAtomic(countedPath(id), sessionBody(id, `Atomic title of ${id} ${markerOf(caseId)}`));
		}
	},
	afterTitleUpdate: async (storage, caseId) => {
		for (const id of COUNTED_IDS) {
			await storage.updateSessionTitle(countedPath(id), rename(`Renamed ${id} ${markerOf(caseId)}`));
		}
	},
	afterRefresh: storage => storage.refresh(),
	afterTitleUpdateAfterRefresh: async (storage, caseId) => {
		for (const id of COUNTED_IDS) {
			await storage.updateSessionTitle(
				countedPath(id),
				rename(`Renamed after the refresh ${id} ${markerOf(caseId)}`),
			);
		}
	},
};

/**
 * The append count case's steps, in order: a full write of each of {@link COUNTED_IDS} and an append to it, then a
 * title update of each and an append to it. Each makes its bodies and titles itself, as {@link FULL_WRITE_STEPS} do.
 */
const APPEND_STEPS: Readonly<Record<string, IndexStep>> = {
	afterAppend: async (storage, caseId) => {
		for (const id of COUNTED_IDS) {
			await storage.writeText(countedPath(id), sessionBody(id, `Own title of ${id} ${markerOf(caseId)}`));
			await appendTurn(storage, id, 2);
		}
	},
	afterAppendAfterTitleUpdate: async (storage, caseId) => {
		for (const id of COUNTED_IDS) {
			await storage.updateSessionTitle(countedPath(id), rename(`Renamed ${id} ${markerOf(caseId)}`));
			await appendTurn(storage, id, 3);
		}
	},
};

/**
 * `steps`, run in order on one storage over a {@link BytesBackend}, with the marked strings counted after each once the
 * storage has drained, so that no queued write's closure still holds its body. The counts are collected in one
 * object, of which the legs over {@link TOLERATED_MARKED_STRINGS} come back with their counts. Then the strings
 * carrying the control marker `controlId` names are counted the same way: the case holds one such string, so the
 * count is 1 as long as a snapshot shows the text of a string. The storage comes back too: a case reads it after it
 * asserts the counts, so that the storage and its index stay alive through every count, as gc.ts asks of whatever
 * should hold what it counts. With `INDEX_COUNT_LOG` set, every count goes to stderr.
 */
async function markedStringsAfter(
	steps: Readonly<Record<string, IndexStep>>,
	controlId: string,
): Promise<{ counts: { overTolerance: Record<string, number>; control: number }; storage: IndexedSessionStorage }> {
	const storage = new IndexedSessionStorage(new BytesBackend());
	await storage.initialize();
	const caseId = crypto.randomUUID();
	const counts: Record<string, number> = {};
	for (const [leg, step] of Object.entries(steps)) {
		await step(storage, caseId);
		await storage.drain();
		counts[leg] = await settledMarkedStringCount(caseId);
	}
	const control = await settledMarkedStringCount(controlId);
	if (process.env.INDEX_COUNT_LOG) {
		process.stderr.write(`marked strings per leg: ${JSON.stringify(counts)}, control: ${control}\n`);
	}
	return {
		counts: {
			overTolerance: Object.fromEntries(
				Object.entries(counts).filter(([, count]) => count > TOLERATED_MARKED_STRINGS),
			),
			control,
		},
		storage,
	};
}

/** The string a count case holds through its counts, carrying the control marker `controlId` names. */
function controlString(controlId: string): string {
	return `Control title ${markerOf(controlId)}`;
}

async function chunkText(storage: SqlSessionStorage, target: string, fromByte: number): Promise<string> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of storage.readChunks(target, fromByte)) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf-8");
}

/**
 * What each reader of `storage` answers for `target`: the size and time of `statSync`, whether the path exists, is
 * confirmed and is listed, and the title through `readText`, `readTextSlices`, `readTextFrom` and the chunked read,
 * with whether each window of text those give is the same bytes `readText` gives.
 */
async function observe(storage: SqlSessionStorage, target: string) {
	const text = await storage.readText(target);
	const bytes = Buffer.from(text, "utf-8");
	const [prefix, suffix] = await storage.readTextSlices(target, SESSION_TITLE_SLOT_BYTES, 40);
	const head = await storage.readTextFrom(target, 0, SESSION_TITLE_SLOT_BYTES);
	const middle = await storage.readTextFrom(target, 10, 50);
	const whole = await storage.readTextFrom(target, 0);
	const chunksFromStart = await chunkText(storage, target, 0);
	const chunksFromBody = await chunkText(storage, target, SESSION_TITLE_SLOT_BYTES + 5);
	const { size, mtimeMs } = storage.statSync(target);
	return {
		exists: storage.existsSync(target),
		confirmed: storage.existsConfirmedSync(target),
		listed: storage.listFilesSync(SESSION_DIR, "*.jsonl").includes(target),
		size,
		mtimeMs,
		text,
		titles: {
			readText: titleOf(text),
			readTextSlices: titleOf(prefix),
			readTextFrom: titleOf(head.text),
			readChunks: titleOf(chunksFromStart),
		},
		windowsAgree: {
			suffix: suffix === bytes.subarray(bytes.byteLength - 40).toString("utf-8"),
			middle: middle.text === bytes.subarray(10, 60).toString("utf-8"),
			whole: whole.text === text,
			wholeSize: whole.size === bytes.byteLength && head.size === bytes.byteLength,
			chunksFromStart: chunksFromStart === text,
			chunksFromBody: chunksFromBody === bytes.subarray(SESSION_TITLE_SLOT_BYTES + 5).toString("utf-8"),
		},
	};
}

/** The answers of {@link observe}, less the time, for a session whose text reads as `text` and whose title as `title`. */
function answersFor(text: string, title: string) {
	return {
		exists: true,
		confirmed: true,
		listed: true,
		size: Buffer.byteLength(text),
		text,
		titles: { readText: title, readTextSlices: title, readTextFrom: title, readChunks: title },
		windowsAgree: {
			suffix: true,
			middle: true,
			whole: true,
			wholeSize: true,
			chunksFromStart: true,
			chunksFromBody: true,
		},
	};
}

/** `observed` without its time, which a case compares by itself. */
function withoutTime<T extends { mtimeMs: number }>(observed: T): Omit<T, "mtimeMs"> {
	const { mtimeMs: _time, ...rest } = observed;
	return rest;
}

describe("IndexedSessionStorage index entries", () => {
	// If this regresses, every session a process wrote, renamed, or found in a refresh keeps a copy of its title,
	// the title's source and its time in the index for as long as the process lives (104 bytes a parked subagent).
	test(
		"keeps no title in the index through queued, awaited and atomic full writes, title updates and a refresh",
		async () => {
			const controlId = crypto.randomUUID();
			// A string with a marker of its own, held through every count: each snapshot that shows strings counts it.
			const control = controlString(controlId);
			const { counts, storage } = await markedStringsAfter(FULL_WRITE_STEPS, controlId);
			expect(counts).toEqual({ overTolerance: {}, control: 1 });
			// Read after the counts, so that the control string and the storage's index stayed alive through each.
			expect({ control, listed: storage.listAllSync().sort() }).toEqual({
				control: controlString(controlId),
				listed: COUNTED_IDS.map(countedPath),
			});
		},
		COUNT_CASE_TIMEOUT,
	);

	// If this regresses, a reader answers a size, a time, a confirmation or a title other than the session's own
	// after a full write, a title update or a refresh.
	test("existsSync, existsConfirmedSync, statSync, listFilesSync and the title through readText, readTextSlices, readTextFrom and the chunked read answer as before through queued, awaited and atomic full writes, a title update and a refresh", async () => {
		await withSqlStorage(async storage => {
			const ids = Array.from({ length: 9 }, (_, index) => `session-${index}`);
			const targets = ids.map(id => `${SESSION_DIR}/${id}.jsonl`);
			const own = (id: string): string => `Own title of ${id}`;
			const bodies = ids.map(id => sessionBody(id, own(id)));
			const startedAt = Date.now();
			// Each way the storage takes a full write: queued, awaited, and atomic.
			for (const [index, target] of targets.entries()) {
				if (index < 3) storage.writeTextSync(target, bodies[index]);
				else if (index < 6) await storage.writeText(target, bodies[index]);
				else await storage.writeTextAtomic(target, bodies[index]);
			}
			await storage.drain();
			const written = await Promise.all(targets.map(target => observe(storage, target)));
			expect({
				answers: written.map(withoutTime),
				timesAreTheWrites: written.map(({ mtimeMs }) => mtimeMs >= startedAt),
			}).toEqual({
				answers: ids.map((id, index) => answersFor(bodies[index], own(id))),
				timesAreTheWrites: ids.map(() => true),
			});

			// A title update: the backend's metadata, read with the bytes; the index takes only its time.
			const renamedFirst = "Renamed first";
			await storage.updateSessionTitle(targets[0], rename(renamedFirst));
			const renamed = await observe(storage, targets[0]);
			const afterRename = ids.map((id, index) =>
				index === 0
					? answersFor(renamedText(bodies[0], renamedFirst), renamedFirst)
					: answersFor(bodies[index], own(id)),
			);
			expect({
				renamed: withoutTime(renamed),
				timeMoved: renamed.mtimeMs > written[0].mtimeMs,
			}).toEqual({ renamed: afterRename[0], timeMoved: true });

			// A refresh takes each row's size and time, and every answer, the time included, stays as the rows give it.
			await storage.refresh();
			const refreshed = await Promise.all(targets.map(target => observe(storage, target)));
			expect({
				answers: refreshed.map(withoutTime),
				times: refreshed.map(({ mtimeMs }) => mtimeMs),
			}).toEqual({
				answers: afterRename,
				times: [renamed.mtimeMs, ...written.slice(1).map(({ mtimeMs }) => mtimeMs)],
			});

			// A title changed after the refresh reads through every reader.
			const renamedLater = "Renamed after the refresh";
			await storage.updateSessionTitle(targets[1], rename(renamedLater));
			const later = await Promise.all(targets.slice(0, 3).map(target => observe(storage, target)));
			expect({
				answers: later.map(withoutTime),
				timeMoved: later[1].mtimeMs > refreshed[1].mtimeMs,
			}).toEqual({
				answers: [afterRename[0], answersFor(renamedText(bodies[1], renamedLater), renamedLater), afterRename[2]],
				timeMoved: true,
			});
		});
	}, 120_000);

	// If this regresses, an append to a session a full write or a title update titled brings its title into the index.
	test(
		"keeps no title in the index through an append after a full write and after a title update",
		async () => {
			const controlId = crypto.randomUUID();
			// A string with a marker of its own, held through every count: each snapshot that shows strings counts it.
			const control = controlString(controlId);
			const { counts, storage } = await markedStringsAfter(APPEND_STEPS, controlId);
			expect(counts).toEqual({ overTolerance: {}, control: 1 });
			// Read after the counts, so that the control string and the storage's index stayed alive through each.
			expect({ control, listed: storage.listAllSync().sort() }).toEqual({
				control: controlString(controlId),
				listed: COUNTED_IDS.map(countedPath),
			});
		},
		COUNT_CASE_TIMEOUT,
	);

	// If this regresses, an append to a session a title update renamed drops the title from every read.
	test("every reader gives the session's title through an append after a full write and after a title update", async () => {
		await withSqlStorage(async storage => {
			const target = `${SESSION_DIR}/appended.jsonl`;
			const ownTitle = "Own title";
			const body = sessionBody("appended", ownTitle);
			await storage.writeText(target, body);
			const written = storage.statSync(target);

			const first = `${JSON.stringify(messageLine("appended", 2))}\n`;
			const writer = storage.openWriter(target);
			await writer.append(first);
			await writer.close();
			await storage.drain();
			const appended = await observe(storage, target);
			expect({
				answers: withoutTime(appended),
				timeMoved: appended.mtimeMs > written.mtimeMs,
			}).toEqual({ answers: answersFor(body + first, ownTitle), timeMoved: true });

			// After a title update, an append keeps the title the backend holds, and every read gives it.
			const renamedTitle = "Renamed";
			await storage.updateSessionTitle(target, rename(renamedTitle));
			const second = `${JSON.stringify(messageLine("appended", 3))}\n`;
			const again = storage.openWriter(target);
			await again.append(second);
			await again.close();
			await storage.drain();
			expect(withoutTime(await observe(storage, target))).toEqual(
				answersFor(renamedText(body + first + second, renamedTitle), renamedTitle),
			);
		});
	}, 120_000);

	// If this regresses, a session emptied by its writer (a rewrite from scratch) reads as the title slot of its old
	// title, or what is written next reads under the old title or the title of an earlier update.
	test("a truncation clears the session's title, and every reader gives the title of what is written next", async () => {
		await withSqlStorage(async storage => {
			const target = `${SESSION_DIR}/truncated.jsonl`;
			await storage.writeText(target, sessionBody("truncated", "First title"));
			const renamedTitle = "Renamed";
			await storage.updateSessionTitle(target, rename(renamedTitle));
			expect(titleOf(await storage.readText(target))).toBe(renamedTitle);

			const writer = storage.openWriter(target, { flags: "w" });
			await writer.close();
			await storage.drain();
			// Emptied, it reads as nothing: the old title is not laid over a body that holds no slot.
			expect({
				size: storage.statSync(target).size,
				text: await storage.readText(target),
				chunks: await chunkText(storage, target, 0),
			}).toEqual({ size: 0, text: "", chunks: "" });

			// What is written next: first appended by the writer, then rewritten in full.
			const secondTitle = "Second title";
			const next = sessionBody("truncated", secondTitle);
			const again = storage.openWriter(target, { flags: "w" });
			await again.append(next);
			await again.close();
			await storage.drain();
			expect(withoutTime(await observe(storage, target))).toEqual(answersFor(next, secondTitle));

			const thirdTitle = "Third title";
			const rewritten = sessionBody("truncated", thirdTitle);
			await storage.writeText(target, rewritten);
			await storage.drain();
			expect(withoutTime(await observe(storage, target))).toEqual(answersFor(rewritten, thirdTitle));
		});
	}, 120_000);
});

describe("IndexedSessionStorage.refresh", () => {
	test("shows sessions another process created and drops ones it removed", async () => {
		const backend = new SharedBackend();
		backend.files.set("/s/gone.jsonl", { content: "{}\n", mtimeMs: 1 });
		const storage = await storageOn(backend);
		backend.files.set("/s/new.jsonl", { content: "{}\n", mtimeMs: 2 });
		backend.files.delete("/s/gone.jsonl");

		expect(storage.listFilesSync("/s", "*.jsonl")).toEqual(["/s/gone.jsonl"]);
		await storage.refresh();

		expect(storage.listFilesSync("/s", "*.jsonl")).toEqual(["/s/new.jsonl"]);
		expect(storage.statSync("/s/new.jsonl").size).toBe(3);
	});

	test("keeps a local write made while the backend read was in flight", async () => {
		const backend = new SharedBackend();
		const storage = await storageOn(backend);
		const release = backend.holdNextIndexRead();
		const refreshing = storage.refresh();
		// Written after the held read took its snapshot, and published before it returns.
		await storage.writeText("/s/mine.jsonl", "local session\n");
		release();
		await refreshing;

		expect(storage.existsSync("/s/mine.jsonl")).toBe(true);
		expect(await storage.readText("/s/mine.jsonl")).toBe("local session\n");
	});

	test("keeps a local removal made while the backend read was in flight", async () => {
		const backend = new SharedBackend();
		backend.files.set("/s/old.jsonl", { content: "{}\n", mtimeMs: 1 });
		const storage = await storageOn(backend);
		const release = backend.holdNextIndexRead();
		const refreshing = storage.refresh();
		await storage.unlink("/s/old.jsonl");
		release();
		await refreshing;

		expect(storage.existsSync("/s/old.jsonl")).toBe(false);
	});
});
