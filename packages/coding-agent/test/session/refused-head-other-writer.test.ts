/**
 * The whole write that stores a head the store refused (a title, or a header field such as the stop of the request
 * capture) meets two other promises. Another writer's rename and its change of an entry both journals hold survive a
 * whole write, which takes them in first; the head that write stores then holds the other writer's title, and the
 * session owes nothing more once it landed, so its close writes nothing whole. And a close waits until its own head
 * write landed, while a flush or a confirm waits only for the writes queued when it was called. The first row runs on
 * SQLite, and on PostgreSQL where the run provides it; the last on an indexed store (the base of the SQL and Redis
 * stores) whose backend holds the write.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { assistant, nextTurn, until } from "../helpers/refusing-session-stores";
import { LEASE_BACKENDS, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

const NOTE = "SYNTHETIC_HEAD_NOTE_ORIGINAL";
const NOTE_THEIRS = "SYNTHETIC_HEAD_NOTE_OTHER_WRITER_VALUE";
const AFTER = "SYNTHETIC_HEAD_TURN_AFTER_THE_RENAME";
const OPTIONS = { suppressBreadcrumb: true };

interface Fixture {
	/** This session's storage. */
	storage: SessionStorage;
	/** The storage of a writer that takes no lease (an older omp, an external tool). */
	other: SessionStorage;
	cwd: string;
	sessions: string;
	/** Make the store refuse this session's writes, or take them again. */
	refuse(on: boolean): void;
	/** What the store holds for `file`, read through no cache of this session's storage. */
	read(file: string): Promise<string>;
	/** A storage for a later process. */
	reopen(): Promise<SessionStorage>;
}

/** The error a statement gets while the database cannot be reached. */
const connectionLost = (): Error =>
	Object.assign(new Error("Failed to connect"), { name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_REFUSED" });

/**
 * `target`, whose statements on a session transcript fail as a lost connection's do while `outage.on` is set, also on
 * a connection it reserves and in a transaction it runs. The lease rows name no transcript, so their statements go on.
 */
function refusing<T extends object>(target: T, outage: { on: boolean }): T {
	return new Proxy(target, {
		get(object, key) {
			const value: unknown = Reflect.get(object, key, object);
			if (typeof value !== "function") return value;
			if (key === "unsafe")
				return (query: string, values?: unknown[]) =>
					outage.on && values?.some(item => typeof item === "string" && item.endsWith(".jsonl"))
						? Promise.reject(connectionLost())
						: value.call(object, query, values);
			if (key === "reserve") return async () => refusing(await value.call(object), outage);
			if (key === "transaction")
				return (callback: (transaction: object) => Promise<void>) =>
					value.call(object, (transaction: object) => callback(refusing(transaction, outage)));
			return value.bind(object);
		},
	});
}

const BACKENDS = LEASE_BACKENDS.filter(each => each.adapter !== "mysql");

async function withFixture(
	{ adapter, url }: (typeof BACKENDS)[number],
	run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
	using dir = TempDir.createSync("@omp-refused-head-other-writer-");
	const cwd = dir.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const sessions = dir.join("sessions");
	await using db = await openLeaseDb(adapter, url ?? "");
	const outage = { on: false };
	await run({
		storage: await db.open({ lease: STILL, wrap: client => refusing(client, outage) }),
		other: await db.open({ claims: false }),
		cwd,
		sessions,
		refuse: on => {
			outage.on = on;
		},
		read: async file => (await db.row(file))?.content ?? "",
		reopen: () => db.open({ lease: STILL }),
	});
}

/**
 * Another omp process renames the session to `title` (a user rename, later than this session's) and changes the
 * stored note turn in place: it writes the journal whole with both, then the title slot (on SQL storage, the stored
 * title), through a storage of its own that takes no lease.
 */
async function otherWriterRenamesAndEdits(fixture: Fixture, file: string, title: string): Promise<void> {
	const text = await fixture.read(file);
	expect(text).toContain(NOTE);
	const lines = text.trimEnd().split("\n");
	const last = JSON.parse(lines.at(-1) ?? "{}") as { id?: string };
	if (!last.id) throw new Error("UNKNOWN: the stored journal ends with no record");
	const timestamp = new Date().toISOString();
	const record = JSON.stringify({
		type: "title_change",
		id: "0therw1",
		parentId: last.id,
		timestamp,
		title,
		source: "user",
	});
	await fixture.other.writeText(file, `${[...lines, record].join("\n").replace(NOTE, NOTE_THEIRS)}\n`);
	await fixture.other.drain(file);
	await fixture.other.updateSessionTitle(file, { title, source: "user", updatedAt: timestamp });
	await fixture.other.drain(file);
	expect(await fixture.read(file)).toContain(NOTE_THEIRS);
}

/** What a later process reads for `file`. */
async function reopened(fixture: Fixture, file: string) {
	const storage = await fixture.reopen();
	const manager = await SessionManager.open(file, fixture.sessions, storage, OPTIONS);
	const read = {
		title: manager.getSessionName(),
		stop: manager.getHeader()?.requestCaptureStop,
		records: manager
			.getEntries()
			.flatMap(entry => (entry.type === "title_change" ? [`${entry.source}:${entry.title}`] : [])),
		note: JSON.stringify(manager.getEntries()).includes(NOTE_THEIRS) ? "theirs" : "ours",
		after: JSON.stringify(manager.getEntries()).includes(AFTER),
	};
	await manager.close();
	return read;
}

/** A session with a note turn, titled OLD by its user, stored; its journal. */
async function titledSession(fixture: Fixture): Promise<{ manager: SessionManager; file: string }> {
	const manager = SessionManager.create(fixture.cwd, fixture.sessions, fixture.storage, OPTIONS);
	manager.appendMessage(userTurn(NOTE));
	manager.appendMessage(assistant("acknowledged the note"));
	await manager.setSessionName("OLD", "user");
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the session has no journal");
	return { manager, file };
}

/** The stop of the request capture, which the store refuses; whether the store holds it after the refusal. */
async function refusedStop(fixture: Fixture, manager: SessionManager, file: string): Promise<boolean> {
	fixture.refuse(true);
	await manager.stopRequestCapture(manager.getSessionId(), "credential-match").catch(() => undefined);
	fixture.refuse(false);
	return (await fixture.read(file)).includes("credential-match");
}

afterEach(() => {
	vi.restoreAllMocks();
});

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`a refused head against another writer on ${backend.adapter}`, () => {
		it(
			"a whole write that lands with the other writer's title stores the head, and the close then owes nothing",
			() =>
				withFixture(backend, async fixture => {
					using _warn = spyOn(logger, "warn").mockImplementation(() => {});
					const { manager, file } = await titledSession(fixture);
					const refusedStored = await refusedStop(fixture, manager, file);
					await otherWriterRenamesAndEdits(fixture, file, "NEW");
					manager.appendMessage(userTurn(AFTER));
					// A whole write of the session: it takes the rename and the entry change in, and lands.
					await manager.rewriteEntries();
					await manager.flush();
					const landed = await fixture.read(file);
					const wholeWrites = [
						spyOn(fixture.storage, "writeLinesAtomic"),
						spyOn(fixture.storage, "writeTextAtomic"),
					] as const;
					manager.seal();
					await manager.close();
					expect({
						refusedStored,
						live: manager.getSessionName(),
						landedStop: landed.includes('"requestCaptureStop":"credential-match"'),
						landedNote: landed.includes(NOTE_THEIRS) && !landed.includes(`"${NOTE}"`),
						// The head that landed holds the other writer's title: the close writes it whole no more.
						closeWholeWrites: wholeWrites.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
						later: await reopened(fixture, file),
					}).toEqual({
						refusedStored: false,
						live: "NEW",
						landedStop: true,
						landedNote: true,
						closeWholeWrites: 0,
						later: {
							title: "NEW",
							stop: "credential-match",
							records: ["user:OLD", "user:NEW"],
							note: "theirs",
							after: true,
						},
					});
				}),
			60_000,
		);
	});
}

/**
 * An in-memory backend whose writes to `failing` fail while it is set, and whose whole writes to a path
 * {@link hold} holds wait until its release.
 */
class HoldingBackend implements SessionStorageBackend {
	failing: string | undefined;
	readonly files = new Map<string, string>();
	readonly #holds = new Map<string, { gate: PromiseWithResolvers<void>; waiting: number }>();

	hold(path: string): { waiting: () => number; release: () => void } {
		const hold = { gate: Promise.withResolvers<void>(), waiting: 0 };
		this.#holds.set(path, hold);
		return {
			waiting: () => hold.waiting,
			release: () => {
				this.#holds.delete(path);
				hold.gate.resolve();
			},
		};
	}

	#write(path: string): void {
		if (path === this.failing) throw new Error(`the store refused a write to ${path}`);
	}

	init(): Promise<void> {
		return Promise.resolve();
	}

	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		const mtimeMs = Date.now();
		return Promise.resolve(
			Array.from(this.files, ([path, text]) => ({ path, size: Buffer.byteLength(text), mtimeMs })),
		);
	}

	readFull(path: string): Promise<SessionStorageFullRead | null> {
		const text = this.files.get(path);
		return Promise.resolve(text === undefined ? null : { text, title: undefined });
	}

	readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string, undefined]> {
		const bytes = Buffer.from(this.files.get(path) ?? "");
		const suffix = suffixBytes > 0 ? bytes.subarray(-suffixBytes).toString() : "";
		return Promise.resolve([bytes.subarray(0, prefixBytes).toString(), suffix, undefined]);
	}

	async writeFull(path: string, content: string): Promise<void> {
		const hold = this.#holds.get(path);
		if (hold) {
			hold.waiting++;
			await hold.gate.promise;
			hold.waiting--;
		}
		this.#write(path);
		this.files.set(path, content);
	}

	async append(path: string, line: string): Promise<void> {
		this.#write(path);
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}

	updateSessionTitle(): Promise<void> {
		return Promise.resolve();
	}

	truncate(): Promise<void> {
		return Promise.resolve();
	}

	remove(): Promise<void> {
		return Promise.resolve();
	}

	move(): Promise<void> {
		return Promise.resolve();
	}
}

describe("a close that owes the whole write of a refused head, on an indexed store", () => {
	it("resolves only once that write landed, not while the store holds it", async () => {
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const backend = new HoldingBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage, OPTIONS);
		manager.appendMessage(userTurn(NOTE));
		manager.appendMessage(assistant("acknowledged the note"));
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("UNKNOWN: the session has no journal");
		backend.failing = file;
		await manager.stopRequestCapture(manager.getSessionId(), "credential-match").catch(() => undefined);
		backend.failing = undefined;
		const refusedStored = backend.files.get(file)?.includes("credential-match") ?? false;
		const hold = backend.hold(file);
		manager.seal();
		let closed = false;
		const closing = manager.close().then(() => {
			closed = true;
		});
		await until(() => hold.waiting() > 0, "the close's whole write of the head");
		for (let turn = 0; turn < 50; turn++) await nextTurn();
		const closedWhileHeld = closed;
		hold.release();
		await closing;
		expect({
			refusedStored,
			closedWhileHeld,
			stop: backend.files.get(file)?.includes('"requestCaptureStop":"credential-match"') ?? false,
		}).toEqual({ refusedStored: false, closedWhileHeld: false, stop: true });
	});
});
