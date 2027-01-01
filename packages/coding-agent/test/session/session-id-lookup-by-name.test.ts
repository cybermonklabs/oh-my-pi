/**
 * Whole-id lookups read only that id's named files, files whose names record no id, and on SQL storage the files its
 * id table names for the id. Of each candidate file in a project session directory they read only the first 4 KiB,
 * which hold the header, or its stored header window when the header line runs past them; the archive and
 * continuation checks after it can read more. A lookup refreshes a shared store's index once, or not at all when the
 * caller says the index it holds is fresh.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import {
	findUnlistedSessionContinuation,
	resolveExplicitSessionId,
	resolveResumableSession,
	resolveResumeTarget,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDirAsync } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { useTempAgentDir } from "../helpers/session-dirs-3";

const PROJECTS = ["--alpha--", "--beta--", "--gamma--"];
const SESSIONS_PER_DIR = 4;
const NEW_ID = "019ea530-5e55-7000-8000-00000000f00d";
const OTHER_ID = "019ea530-5e55-7000-8000-00000000beef";
/** The first bytes of a session file, which hold its header: all a whole-id lookup reads of a candidate file. */
const HEADER_WINDOW_BYTES = 4096;
/** The storage methods that read a session file's content. */
const CONTENT_READS: Record<string, true> = {
	readText: true,
	readTextSync: true,
	readTextRangeSync: true,
	readTextSlices: true,
	readStoredSlices: true,
	readTextFrom: true,
	readChunks: true,
	scanLines: true,
};
type Kind = "file" | "memory" | "sql";
interface Counted {
	storage: SessionStorage;
	reads: string[];
	/** The bytes each `readTextSlices` or `readStoredSlices` call returned, in order. */
	slices: number[];
	/** Calls of `refresh`, through which a key-indexed store reads its index anew. */
	refreshes: number;
	/** Set: each `refresh` fails with it, as on a store that cannot load its index. */
	refreshFailure?: Error;
}
interface StoredSession {
	id: string;
	file: string;
}
interface Fixture {
	counted: Counted;
	cwd: string;
	localDir: string;
	sessions: StoredSession[];
}

const dirs = useTempAgentDir("omp-session-id-by-name-");
const clients: SQL[] = [];
let previousStorage: SessionStorage;
beforeEach(() => {
	previousStorage = defaultSessionStorage();
});
afterEach(async () => {
	vi.restoreAllMocks();
	setDefaultSessionStorage(previousStorage);
	await Promise.all(clients.splice(0).map(client => client.end()));
});

/** Record content reads and `refresh` calls without changing a storage's private-field receiver. */
function counting(storage: SessionStorage): Counted {
	const counted: Counted = { storage, reads: [], slices: [], refreshes: 0 };
	counted.storage = new Proxy(storage, {
		get(target, key) {
			if (key === "refresh") {
				return async (...scope: Parameters<NonNullable<SessionStorage["refresh"]>>) => {
					counted.refreshes++;
					if (counted.refreshFailure) throw counted.refreshFailure;
					await target.refresh?.(...scope);
				};
			}
			const value: unknown = Reflect.get(target, key, target);
			if (typeof value !== "function") return value;
			if (typeof key === "string" && Object.hasOwn(CONTENT_READS, key)) {
				return (file: string, ...rest: unknown[]) => {
					counted.reads.push(file);
					const result = value.call(target, file, ...rest);
					if (key !== "readTextSlices" && key !== "readStoredSlices") return result;
					// Both slice reads return the head and the tail first; the stored read also its title.
					return (result as Promise<[string, string, ...unknown[]]>).then(slices => {
						counted.slices.push(Buffer.byteLength(slices[0]) + Buffer.byteLength(slices[1]));
						return slices;
					});
				};
			}
			return value.bind(target);
		},
	});
	return counted;
}

async function openStorage(kind: Kind): Promise<SessionStorage> {
	if (kind === "file") return new FileSessionStorage();
	if (kind === "memory") return new MemorySessionStorage();
	const client = new SQL("sqlite::memory:");
	clients.push(client);
	return await SqlSessionStorage.create({ client });
}

/** A prompt beyond the listing's 4 KB prefix forces an accidental listing to scan the file. */
function transcript(id: string, at: Date, cwd: string): string {
	const timestamp = at.toISOString();
	const entries = [
		{ type: "session", version: 3, id, cwd, timestamp },
		{ type: "custom", customType: "notes", id: "c1", parentId: null, timestamp, data: { text: "x".repeat(6000) } },
		{
			type: "message",
			id: "m1",
			parentId: "c1",
			timestamp,
			message: { role: "user", content: `prompt of ${id}`, timestamp: at.getTime() },
		},
	];
	return `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

async function storeSession(
	storage: SessionStorage,
	dir: string,
	nameId: string,
	id: string,
	minute: number,
	cwd: string,
): Promise<string> {
	storage.ensureDirSync(dir);
	const at = new Date(Date.UTC(2026, 10, 1, 10, minute));
	const file = path.join(dir, `${at.toISOString().replace(/[:.]/g, "-")}_${nameId}.jsonl`);
	await storage.writeText(file, transcript(id, at, cwd));
	return file;
}

async function storeCurrent(fx: Fixture, dir: string, id: string): Promise<string> {
	fx.counted.storage.ensureDirSync(dir);
	const file = path.join(dir, "current.jsonl");
	await fx.counted.storage.writeText(file, transcript(id, new Date(Date.UTC(2026, 10, 2)), fx.cwd));
	return file;
}

/**
 * A session file in `dir` named for and holding session `id`, started in `cwd`, whose first prompt and
 * its reply lie past the first {@link HEADER_WINDOW_BYTES}: behind a large first `entry`, or in a
 * large first `prompt`.
 */
async function storeLargeFirst(
	storage: SessionStorage,
	dir: string,
	id: string,
	cwd: string,
	large: "entry" | "prompt",
): Promise<string> {
	const at = new Date(Date.UTC(2026, 10, 1, 11));
	const stamp = at.toISOString();
	const filler = "x".repeat(16 * HEADER_WINDOW_BYTES);
	const entries: object[] = [{ type: "session", version: 3, id, cwd, timestamp: stamp }];
	if (large === "entry") {
		entries.push({
			type: "custom",
			customType: "notes",
			id: "c1",
			parentId: null,
			timestamp: stamp,
			data: { filler },
		});
	}
	entries.push(
		{
			type: "message",
			id: "m1",
			parentId: large === "entry" ? "c1" : null,
			timestamp: stamp,
			message: { role: "user", content: large === "prompt" ? filler : "the prompt", timestamp: at.getTime() },
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: stamp,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "the reply" }],
				stopReason: "stop",
				timestamp: at.getTime(),
			},
		},
	);
	const file = path.join(dir, `${stamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	await storage.writeText(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

/** Sessions in the launch directory and in three other projects, on a counting `kind` storage that is the default. */
async function seed(kind: Kind): Promise<Fixture> {
	const counted = counting(await openStorage(kind));
	setDefaultSessionStorage(counted.storage);
	const cwd = dirs.cwd;
	const localDir = await computeDefaultSessionDirAsync(cwd, counted.storage);
	const sessions: StoredSession[] = [];
	for (const dir of [localDir, ...PROJECTS.map(project => path.join(getSessionsDir(), project))]) {
		for (let i = 0; i < SESSIONS_PER_DIR; i++) {
			const n = sessions.length;
			const id = `019ea530-5e55-7000-8000-${n.toString(16).padStart(12, "0")}`;
			sessions.push({ id, file: await storeSession(counted.storage, dir, id, id, n, cwd) });
		}
	}
	counted.reads.length = 0;
	counted.slices.length = 0;
	counted.refreshes = 0;
	return { counted, cwd, localDir, sessions };
}

/** Distinct files read other than the explicitly allowed candidates. */
function otherReads(counted: Counted, ...allowed: string[]): string[] {
	return [...new Set(counted.reads)].filter(file => !allowed.includes(file));
}

for (const kind of ["file", "memory", "sql"] as const) {
	describe(`a whole session id on ${kind} storage`, () => {
		it("reads only the file named for the id, comparing ids in either case", async () => {
			const fx = await seed(kind);
			const session = fx.sessions[1];
			for (const [key, options] of [
				[session.id, {}],
				[session.id.toUpperCase(), {}],
				[session.id.toUpperCase(), { exactId: true }],
			] as const) {
				const match = await resolveResumableSession(key, fx.cwd, fx.localDir, fx.counted.storage, options);
				expect([match?.scope, match?.session.path, match?.session.id], key).toEqual([
					"local",
					session.file,
					session.id,
				]);
				expect(otherReads(fx.counted, session.file), key).toEqual([]);
			}
			expect(fx.counted.reads).toContain(session.file);
		});

		// If this regresses, `--resume <id>` reads into the session's history before it opens it: its last
		// 32 KiB for a status no caller of the lookup reads, and the file from its start up to the first
		// prompt or reply that its first 4 KiB miss.
		for (const large of ["entry", "prompt"] as const) {
			it(`reads only the header window of the session it finds after a large first ${large}`, async () => {
				const fx = await seed(kind);
				const file = await storeLargeFirst(fx.counted.storage, fx.localDir, NEW_ID, fx.cwd, large);
				fx.counted.reads.length = 0;
				fx.counted.slices.length = 0;
				const match = await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage);
				expect([match?.scope, match?.session.path, match?.session.id, match?.session.cwd]).toEqual([
					"local",
					file,
					NEW_ID,
					fx.cwd,
				]);
				expect(fx.counted.reads, "one content read, of the match").toEqual([file]);
				expect(fx.counted.slices).toHaveLength(1);
				expect(fx.counted.slices[0]).toBeLessThanOrEqual(HEADER_WINDOW_BYTES);
				// `isEmptySession` keeps an unknown count; a zero would call the answered session empty.
				expect(match?.session.assistantTurns, "a reply past the window is unknown").toBeUndefined();
			});
		}

		it("reads no session when no file is named for the id, including the explicit-id availability check", async () => {
			const fx = await seed(kind);
			for (const options of [{}, { exactId: true }]) {
				expect(
					await resolveResumableSession(NEW_ID, fx.cwd, fx.localDir, fx.counted.storage, options),
				).toBeUndefined();
			}
			expect(
				await findUnlistedSessionContinuation(NEW_ID, fx.cwd, fx.localDir, { exactId: true }, fx.counted.storage),
			).toBeUndefined();
			expect(
				await resolveExplicitSessionId(NEW_ID, { sessionDir: fx.localDir, resume: "never" }, fx.counted.storage),
			).toBe("create");
			expect(fx.counted.reads).toEqual([]);
		});

		it("reads only current.jsonl for a new id when that file holds another session", async () => {
			const fx = await seed(kind);
			const current = await storeCurrent(fx, fx.localDir, OTHER_ID);
			expect(await resolveResumableSession(NEW_ID, fx.cwd, fx.localDir, fx.counted.storage)).toBeUndefined();
			expect([...new Set(fx.counted.reads)]).toEqual([current]);
		});

		it("resumes the header id only current.jsonl holds", async () => {
			const fx = await seed(kind);
			const current = await storeCurrent(fx, fx.localDir, NEW_ID);
			const match = await resolveResumableSession(NEW_ID, fx.cwd, fx.localDir, fx.counted.storage, {
				exactId: true,
			});
			expect([match?.scope, match?.session.path, match?.session.id]).toEqual(["local", current, NEW_ID]);
			// `--session-id`'s whole lookup on the default storage: the session, else a replaced file's continuation.
			expect((await resolveResumeTarget(NEW_ID, fx.cwd, undefined, { exactId: true }))?.session.path).toBe(current);
			expect(otherReads(fx.counted, current)).toEqual([]);
		});

		it("rejects a named file holding another id, then falls back to current.jsonl holding the requested id", async () => {
			const fx = await seed(kind);
			const named = await storeSession(fx.counted.storage, fx.localDir, NEW_ID, OTHER_ID, 50, fx.cwd);
			for (const options of [{}, { exactId: true }]) {
				expect(
					await resolveResumableSession(NEW_ID, fx.cwd, fx.localDir, fx.counted.storage, options),
				).toBeUndefined();
			}
			const current = await storeCurrent(fx, fx.localDir, NEW_ID);
			for (const options of [{}, { exactId: true }]) {
				const match = await resolveResumableSession(NEW_ID, fx.cwd, fx.localDir, fx.counted.storage, options);
				expect(match?.session.path).toBe(current);
			}
			expect(otherReads(fx.counted, named, current)).toEqual([]);
		});

		// If this regresses, a start on an id whose file another session replaced reads that file to its first prompt and
		// reply, and a file that holds neither to its end, before it says that no session has the id.
		it("refuses --session-id from the header windows alone when the file named for the id holds another session", async () => {
			const fx = await seed(kind);
			const replaced = await storeSession(fx.counted.storage, fx.localDir, NEW_ID, OTHER_ID, 50, fx.cwd);
			await expect(
				createSessionManager(parseArgs(["--session-id", NEW_ID]), fx.cwd, Settings.isolated()),
			).rejects.toThrow(`Session "${NEW_ID}" not found.`);
			expect([...new Set(fx.counted.reads)]).toEqual([replaced]);
			expect(fx.counted.slices, "every read is a window").toHaveLength(fx.counted.reads.length);
			expect(Math.max(...fx.counted.slices)).toBeLessThanOrEqual(HEADER_WINDOW_BYTES);
		});

		it("finds the continuation of a replaced named file using either-case keys on the supplied storage", async () => {
			const fx = await seed(kind);
			const named = await storeSession(fx.counted.storage, fx.localDir, NEW_ID, OTHER_ID, 50, fx.cwd);
			const continuedId = "019ea530-5e55-7000-8000-00000000f00e";
			const at = new Date(Date.UTC(2026, 10, 2));
			const continuation = path.join(fx.localDir, `${at.toISOString().replace(/[:.]/g, "-")}_${continuedId}.jsonl`);
			const [header = "{}", ...rest] = transcript(continuedId, at, fx.cwd).split("\n");
			await fx.counted.storage.writeText(
				continuation,
				[JSON.stringify({ ...JSON.parse(header), continuationOf: NEW_ID, parentSession: NEW_ID }), ...rest].join(
					"\n",
				),
			);
			const found = await findUnlistedSessionContinuation(
				NEW_ID.toUpperCase(),
				fx.cwd,
				fx.localDir,
				{ exactId: true },
				fx.counted.storage,
			);
			expect([found?.from, found?.session.path, found?.session.id]).toEqual([named, continuation, continuedId]);
		});

		it("opens a current.jsonl holding the same id whose last turn is newer than the file named for the id", async () => {
			const fx = await seed(kind);
			const session = fx.sessions[1];
			const current = await storeCurrent(fx, fx.localDir, session.id);
			const match = await resolveResumableSession(session.id, fx.cwd, fx.localDir, fx.counted.storage);
			// The lookup finds the named file first; the resolver weighs the id's other copy and opens the newer one.
			expect(match?.session.path).toBe(current);
			expect([...new Set(fx.counted.reads)].sort()).toEqual([session.file, current].sort());
		});

		it("reads another id's named file for a whole id only when the id table names it, while short prefixes match its header", async () => {
			const fx = await seed(kind);
			const namedForAnother = await storeSession(fx.counted.storage, fx.localDir, OTHER_ID, NEW_ID, 50, fx.cwd);
			// The id table (SQL storage) keys each file by the id its header holds, so it names this file for NEW_ID;
			// without one, only file names pick the candidates, and this name records another id.
			const idTable = kind === "sql";
			const match = await resolveResumableSession(NEW_ID, fx.cwd, fx.localDir, fx.counted.storage);
			expect(match?.session.path).toBe(idTable ? namedForAnother : undefined);
			expect(
				await resolveExplicitSessionId(NEW_ID, { sessionDir: fx.localDir, resume: "local" }, fx.counted.storage),
			).toBe(idTable ? "resume" : "create");
			expect([...new Set(fx.counted.reads)]).toEqual(idTable ? [namedForAnother] : []);
			const prefix = await resolveResumableSession(NEW_ID.slice(0, -1), fx.cwd, fx.localDir, fx.counted.storage);
			expect(prefix?.session.path).toBe(namedForAnother);
		});

		it("refreshes the index once per lookup, and not at all when told the index is fresh", async () => {
			const fx = await seed(kind);
			const { storage } = fx.counted;
			const local = fx.sessions[1];
			const existing = fx.sessions[SESSIONS_PER_DIR * 3];

			expect(await resolveResumableSession(NEW_ID, fx.cwd, undefined, storage, { refresh: false })).toBeUndefined();
			const asItStands = await resolveResumableSession(local.id, fx.cwd, undefined, storage, {
				exactId: true,
				refresh: false,
			});
			expect(asItStands?.session.path).toBe(local.file);
			expect(
				await resolveResumableSession(existing.id, fx.cwd, undefined, storage, { exactId: true, refresh: false }),
			).toBeDefined();
			expect(
				await findUnlistedSessionContinuation(
					NEW_ID,
					fx.cwd,
					undefined,
					{ exactId: true, refresh: false },
					storage,
				),
			).toBeUndefined();
			expect(
				await resolveResumeTarget(NEW_ID, fx.cwd, undefined, { exactId: true, refresh: false }),
			).toBeUndefined();
			expect(
				await resolveExplicitSessionId(
					NEW_ID,
					{ sessionDir: fx.localDir, resume: "global", refresh: false },
					storage,
				),
			).toBe("create");
			expect(fx.counted.refreshes, "refresh off").toBe(0);

			for (const lookup of [
				() => resolveResumableSession(NEW_ID, fx.cwd, undefined, storage),
				() => resolveResumableSession(local.id, fx.cwd, undefined, storage, { exactId: true }),
				() => resolveResumableSession(existing.id, fx.cwd, undefined, storage, { exactId: true }),
				// The lookup refreshes; the continuation step after it reads the same index.
				() => resolveResumeTarget(NEW_ID, fx.cwd, undefined, { exactId: true }),
				() => resolveExplicitSessionId(NEW_ID, { sessionDir: fx.localDir, resume: "global" }, storage),
			]) {
				fx.counted.refreshes = 0;
				await lookup();
				expect(fx.counted.refreshes, lookup.toString()).toBe(1);
			}
		});

		it("fails a whole-id lookup whose index refresh fails instead of finding no session", async () => {
			const fx = await seed(kind);
			const session = fx.sessions[1];
			const failure = new Error("the store could not load its index");
			fx.counted.refreshFailure = failure;
			// A miss here lets `--session-id` start a second session under an id the store holds.
			await expect(
				resolveResumableSession(session.id, fx.cwd, fx.localDir, fx.counted.storage, { exactId: true }),
			).rejects.toBe(failure);
		});
	});
}

describe("a whole id across project directories on file storage", () => {
	it("--session-id starts a new draft instead of reading a session hidden in another id's named file", async () => {
		const fx = await seed("file");
		const hidden = await storeSession(fx.counted.storage, fx.localDir, OTHER_ID, NEW_ID, 50, fx.cwd);
		const before = await Bun.file(hidden).text();
		const reads = vi.spyOn(FileSessionStorage.prototype, "readTextSlices");
		const manager = await createSessionManager(parseArgs(["--session-id", NEW_ID]), fx.cwd, Settings.isolated());
		try {
			expect(manager?.getSessionId()).toBe(NEW_ID);
			expect(manager?.getSessionFile()).not.toBe(hidden);
			expect(manager?.getEntries()).toEqual([]);
			expect(reads).not.toHaveBeenCalled();
		} finally {
			await manager?.close();
		}
		expect(await Bun.file(hidden).text()).toBe(before);
	});

	it("reads only the file named for the id in another project", async () => {
		const fx = await seed("file");
		const session = fx.sessions[SESSIONS_PER_DIR * 2 + 2];
		const match = await resolveResumableSession(session.id, fx.cwd, undefined, fx.counted.storage);
		expect([match?.scope, match?.session.path, match?.session.id]).toEqual(["global", session.file, session.id]);
		expect([...new Set(fx.counted.reads)]).toEqual([session.file]);
	});

	it("finds an unnamed file in another project without reading any named session", async () => {
		const fx = await seed("file");
		const current = await storeCurrent(fx, path.join(getSessionsDir(), PROJECTS[1]), NEW_ID);
		const match = await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage);
		expect([match?.scope, match?.session.path]).toEqual(["global", current]);
		expect([...new Set(fx.counted.reads)]).toEqual([current]);
	});

	for (const flag of ["--resume", "--session-id"]) {
		it(`${flag} opens the launch directory's current.jsonl before another project's named file`, async () => {
			const fx = await seed("file");
			await storeSession(fx.counted.storage, path.join(getSessionsDir(), PROJECTS[1]), NEW_ID, NEW_ID, 55, fx.cwd);
			const current = await storeCurrent(fx, fx.localDir, NEW_ID);
			const manager = await createSessionManager(parseArgs([flag, NEW_ID]), fx.cwd, Settings.isolated());
			try {
				expect([manager?.getSessionFile(), manager?.getSessionId()]).toEqual([current, NEW_ID]);
			} finally {
				await manager?.close();
			}
			expect([...new Set(fx.counted.reads)]).toEqual([current]);
		});

		it(`${flag} reads only current.jsonl and the global named match when current.jsonl holds another session`, async () => {
			const fx = await seed("file");
			const current = await storeCurrent(fx, fx.localDir, OTHER_ID);
			const named = await storeSession(
				fx.counted.storage,
				path.join(getSessionsDir(), PROJECTS[1]),
				NEW_ID,
				NEW_ID,
				55,
				fx.cwd,
			);
			const manager = await createSessionManager(parseArgs([flag, NEW_ID]), fx.cwd, Settings.isolated());
			try {
				expect([manager?.getSessionFile(), manager?.getSessionId()]).toEqual([named, NEW_ID]);
			} finally {
				await manager?.close();
			}
			expect([...new Set(fx.counted.reads)].sort()).toEqual([current, named].sort());
		});
	}
});

// The cross-project lookup and the starts of the describe above, on memory storage, which picks another project's
// files from its own listing, and on SQL storage, which finds them through its id table. The starts open sessions
// through the default storage, which `seed` makes the counting one.
for (const kind of ["memory", "sql"] as const) {
	describe(`a whole id across project directories on ${kind} storage`, () => {
		it("reads only the file of the session it finds, in the launch directory and in another project", async () => {
			const fx = await seed(kind);
			const local = fx.sessions[1];
			const other = fx.sessions[SESSIONS_PER_DIR * 2 + 2];
			expect(path.dirname(local.file)).toBe(fx.localDir);
			expect(path.dirname(other.file)).not.toBe(fx.localDir);
			for (const [session, scope] of [
				[local, "local"],
				[other, "global"],
			] as const) {
				// Ids compare case-insensitively, as a listed match does.
				for (const [key, options] of [
					[session.id, {}],
					[session.id.toUpperCase(), { exactId: true }],
				] as const) {
					const match = await resolveResumableSession(key, fx.cwd, undefined, fx.counted.storage, options);
					expect(match?.scope, key).toBe(scope);
					expect(match?.session.path, key).toBe(session.file);
					expect(match?.session.id, key).toBe(session.id);
					expect(otherReads(fx.counted, session.file), key).toEqual([]);
				}
				expect(fx.counted.reads, "the match was read").toContain(session.file);
				fx.counted.reads.length = 0;
			}
		});

		for (const flag of ["--resume", "--session-id"]) {
			it(`${flag} starts on the launch directory's current.jsonl before another project's file named for the id`, async () => {
				const fx = await seed(kind);
				const elsewhere = path.join(getSessionsDir(), PROJECTS[1]);
				// An older copy of the session, in another project, under the id's name.
				const older = await storeSession(fx.counted.storage, elsewhere, NEW_ID, NEW_ID, 55, fx.cwd);
				const current = await storeCurrent(fx, fx.localDir, NEW_ID);
				const manager = await createSessionManager(parseArgs([flag, NEW_ID]), fx.cwd, Settings.isolated());
				try {
					expect([manager?.getSessionFile(), manager?.getSessionId()]).toEqual([current, NEW_ID]);
				} finally {
					await manager?.close();
				}
				expect(fx.counted.reads, "the start was read").toContain(current);
				// The older copy is read too: the resolver weighs its last turn against current.jsonl's.
				expect(otherReads(fx.counted, current, older)).toEqual([]);
			});

			it(`${flag} starts on another project's file named for the id, reading only it and current.jsonl, when current.jsonl holds another session`, async () => {
				const fx = await seed(kind);
				const current = await storeCurrent(fx, fx.localDir, OTHER_ID);
				const elsewhere = path.join(getSessionsDir(), PROJECTS[1]);
				const named = await storeSession(fx.counted.storage, elsewhere, NEW_ID, NEW_ID, 55, fx.cwd);
				const manager = await createSessionManager(parseArgs([flag, NEW_ID]), fx.cwd, Settings.isolated());
				try {
					expect([manager?.getSessionFile(), manager?.getSessionId()]).toEqual([named, NEW_ID]);
				} finally {
					await manager?.close();
				}
				expect([...new Set(fx.counted.reads)].sort()).toEqual([current, named].sort());
			});
		}
	});
}
