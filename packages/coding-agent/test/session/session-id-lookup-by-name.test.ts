/**
 * A lookup by a whole session id finds the session by the file name that records it: it reads that
 * session's file and no other session's, a new id reads only the files whose name records no id
 * (`current.jsonl`, which a session resumed by path keeps writing), and it refreshes a shared
 * store's index once, or not at all when the caller says the index it holds is fresh. Only a
 * session whose header holds the id matches, and the launch directory is looked in before every
 * other project's. Of each candidate file in a project session directory it reads only the first
 * 4 KiB, which hold the header, or its stored header window when the header line runs past them;
 * the archive and continuation checks after it can read more.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import {
	findUnlistedSessionContinuation,
	resolveResumableSession,
	resolveResumeTarget,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

/** Project directories beside the launch directory, under the sessions root. */
const PROJECTS = ["--alpha--", "--beta--", "--gamma--"];
const SESSIONS_PER_DIR = 4;
/** An id no stored session holds. */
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

/** A storage that records what is read through it. */
interface Counted {
	storage: SessionStorage;
	/** The file each content read read, in order. */
	reads: string[];
	/** The bytes each `readTextSlices` or `readStoredSlices` call returned, in order. */
	slices: number[];
	/** Calls of `refresh`, which on SQL storage loads the whole index. */
	refreshes: number;
}

interface StoredSession {
	id: string;
	file: string;
}

interface Fixture {
	counted: Counted;
	cwd: string;
	/** `cwd`'s default session directory. */
	localDir: string;
	/** {@link SESSIONS_PER_DIR} sessions in `localDir`, then as many in each of {@link PROJECTS}. */
	sessions: StoredSession[];
}

let tempDir: TempDir | undefined;
let previousAgentDir = "";
let previousStorage: SessionStorage;
const clients: SQL[] = [];

beforeEach(() => {
	previousAgentDir = getAgentDir();
	previousStorage = defaultSessionStorage();
	tempDir = TempDir.createSync("@omp-session-id-by-name-");
	setAgentDir(tempDir.join("agent"));
});

afterEach(async () => {
	setDefaultSessionStorage(previousStorage);
	setAgentDir(previousAgentDir);
	for (const client of clients.splice(0)) await client.end();
	tempDir?.removeSync();
	tempDir = undefined;
});

/** `storage` behind a proxy that records every content read and every `refresh` call made through it. */
function counting(storage: SessionStorage): Counted {
	const counted: Counted = { storage, reads: [], slices: [], refreshes: 0 };
	counted.storage = new Proxy(storage, {
		get(target, key) {
			if (key === "refresh") {
				return async () => {
					counted.refreshes++;
					await target.refresh?.();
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

/**
 * A transcript of session `id`, started in `cwd`, with one prompt. `padded`: a first entry that holds
 * no prompt fills the listing's 4 KB prefix, so a listing reads the whole file to find the prompt.
 */
function transcript(id: string, at: Date, padded: boolean, cwd: string): string {
	const stamp = at.toISOString();
	const entries: object[] = [{ type: "session", version: 3, id, cwd, timestamp: stamp }];
	if (padded) {
		entries.push({
			type: "custom",
			customType: "notes",
			id: "c1",
			parentId: null,
			timestamp: stamp,
			data: { text: "x".repeat(6000) },
		});
	}
	entries.push({
		type: "message",
		id: "m1",
		parentId: padded ? "c1" : null,
		timestamp: stamp,
		message: { role: "user", content: `prompt of ${id}`, timestamp: at.getTime() },
	});
	return `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

/**
 * A session file in `dir` named for `nameId`, holding session `id` started in `cwd`, created `minute`
 * minutes into the day.
 */
async function storeSession(
	storage: SessionStorage,
	dir: string,
	nameId: string,
	id: string,
	minute: number,
	cwd = "/work",
): Promise<string> {
	storage.ensureDirSync(dir);
	const at = new Date(Date.UTC(2026, 10, 1, 10, minute));
	const file = path.join(dir, `${at.toISOString().replace(/[:.]/g, "-")}_${nameId}.jsonl`);
	await storage.writeText(file, transcript(id, at, minute % SESSIONS_PER_DIR !== 0, cwd));
	return file;
}

/** `current.jsonl` in `dir`, holding session `id` started in `cwd`, newer than every file {@link storeSession} writes. */
async function storeCurrent(storage: SessionStorage, dir: string, id: string, cwd = "/work"): Promise<string> {
	const file = path.join(dir, "current.jsonl");
	await storage.writeText(file, transcript(id, new Date(Date.UTC(2026, 10, 2)), true, cwd));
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
	if (!tempDir) throw new Error("no temporary directory");
	const counted = counting(await openStorage(kind));
	setDefaultSessionStorage(counted.storage);
	const cwd = tempDir.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const localDir = computeDefaultSessionDir(cwd, counted.storage);
	const root = getSessionsDir();
	const sessions: StoredSession[] = [];
	for (const dir of [localDir, ...PROJECTS.map(project => path.join(root, project))]) {
		for (let i = 0; i < SESSIONS_PER_DIR; i++) {
			const n = sessions.length;
			const id = `019ea530-5e55-7000-8000-${n.toString(16).padStart(12, "0")}`;
			sessions.push({ id, file: await storeSession(counted.storage, dir, id, id, n) });
		}
	}
	counted.reads.length = 0;
	counted.slices.length = 0;
	counted.refreshes = 0;
	return { counted, cwd, localDir, sessions };
}

/** The files read so far other than `allowed`, each once. */
function otherReads(counted: Counted, ...allowed: string[]): string[] {
	return [...new Set(counted.reads)].filter(file => !allowed.includes(file));
}

for (const kind of ["file", "memory", "sql"] as const) {
	describe(`a whole session id on ${kind} storage`, () => {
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

		// If this regresses, a caller of `--resume <id>`'s lookup can read a message count, a prompt, a search
		// text or a status the lookup never read: for a session whose first 4 KiB do not hold it whole, the
		// prefix's count reported as the session's, and placeholders.
		it("hands back the head of the session it finds, with no message count, prompt, search text or status", async () => {
			const fx = await seed(kind);
			const file = await storeLargeFirst(fx.counted.storage, fx.localDir, NEW_ID, fx.cwd, "entry");
			const unread = ["messageCount", "firstMessage", "allMessagesText", "status"];
			const found = [
				(await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage))?.session,
				(await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage, { exactId: true }))?.session,
				(await resolveResumeTarget(NEW_ID, fx.cwd, undefined, { exactId: true }))?.session,
			];
			expect(
				found.map(session => [session?.path, Object.keys(session ?? {}).filter(key => unread.includes(key))]),
			).toEqual([
				[file, []],
				[file, []],
				[file, []],
			]);
		});

		it("reads no session for an id no file is named for", async () => {
			const fx = await seed(kind);
			expect(await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage)).toBeUndefined();
			expect(
				await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage, { exactId: true }),
			).toBeUndefined();
			// `--session-id`'s whole lookup: the session, else a replaced file's continuation.
			expect(await resolveResumeTarget(NEW_ID, fx.cwd, undefined, { exactId: true })).toBeUndefined();
			expect(fx.counted.reads).toEqual([]);
		});

		it("reads only current.jsonl for a new id when current.jsonl holds another session", async () => {
			const fx = await seed(kind);
			const current = await storeCurrent(fx.counted.storage, fx.localDir, OTHER_ID);
			expect(
				await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage, { exactId: true }),
			).toBeUndefined();
			expect(await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage)).toBeUndefined();
			expect([...new Set(fx.counted.reads)]).toEqual([current]);
		});

		it("resumes a session only current.jsonl holds, by its id, in the launch directory", async () => {
			const fx = await seed(kind);
			const current = await storeCurrent(fx.counted.storage, fx.localDir, NEW_ID);
			const match = await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage, { exactId: true });
			expect(match?.scope).toBe("local");
			expect(match?.session.path).toBe(current);
			expect(match?.session.id).toBe(NEW_ID);
			expect((await resolveResumeTarget(NEW_ID, fx.cwd, undefined, { exactId: true }))?.session.path).toBe(current);
			expect(otherReads(fx.counted, current)).toEqual([]);
		});

		it("matches no file named for the id that holds another session, with or without exactId", async () => {
			const fx = await seed(kind);
			// The only file named for NEW_ID holds another session: a copy, or a file replaced under that name.
			const named = await storeSession(fx.counted.storage, fx.localDir, NEW_ID, OTHER_ID, 50);
			for (const options of [{}, { exactId: true }]) {
				expect(
					await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage, options),
					JSON.stringify(options),
				).toBeUndefined();
			}

			const current = await storeCurrent(fx.counted.storage, fx.localDir, NEW_ID);
			for (const options of [{}, { exactId: true }]) {
				const match = await resolveResumableSession(NEW_ID, fx.cwd, undefined, fx.counted.storage, options);
				expect(match?.session.path, JSON.stringify(options)).toBe(current);
			}
			expect(otherReads(fx.counted, named, current)).toEqual([]);
		});

		it("refreshes the index once per lookup, and not at all when told the index is fresh", async () => {
			const fx = await seed(kind);
			const { storage } = fx.counted;
			const existing = fx.sessions[SESSIONS_PER_DIR * 3];

			expect(await resolveResumableSession(NEW_ID, fx.cwd, undefined, storage, { refresh: false })).toBeUndefined();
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
			expect(fx.counted.refreshes, "refresh off").toBe(0);

			for (const lookup of [
				() => resolveResumableSession(NEW_ID, fx.cwd, undefined, storage),
				() => resolveResumableSession(existing.id, fx.cwd, undefined, storage, { exactId: true }),
				// The lookup refreshes; the continuation step after it reads the same index.
				() => resolveResumeTarget(NEW_ID, fx.cwd, undefined, { exactId: true }),
			]) {
				fx.counted.refreshes = 0;
				await lookup();
				expect(fx.counted.refreshes, lookup.toString()).toBe(1);
			}
		});

		// Each start on a fixture of its own: a file read once is not read again until it changes.
		for (const flag of ["--resume", "--session-id"]) {
			it(`${flag} starts on the launch directory's current.jsonl before another project's file named for the id`, async () => {
				const fx = await seed(kind);
				const elsewhere = path.join(getSessionsDir(), PROJECTS[1]);
				// An older copy of the session, in another project, under the id's name.
				await storeSession(fx.counted.storage, elsewhere, NEW_ID, NEW_ID, 55, fx.cwd);
				const current = await storeCurrent(fx.counted.storage, fx.localDir, NEW_ID, fx.cwd);
				const manager = await createSessionManager(parseArgs([flag, NEW_ID]), fx.cwd, Settings.isolated());
				try {
					expect(manager?.getSessionFile()).toBe(current);
					expect(manager?.getSessionId()).toBe(NEW_ID);
				} finally {
					await manager?.close();
				}
				expect(otherReads(fx.counted, current)).toEqual([]);
			});

			it(`${flag} starts on another project's file named for the id, reading only it and current.jsonl, when current.jsonl holds another session`, async () => {
				const fx = await seed(kind);
				const current = await storeCurrent(fx.counted.storage, fx.localDir, OTHER_ID, fx.cwd);
				const elsewhere = path.join(getSessionsDir(), PROJECTS[1]);
				const named = await storeSession(fx.counted.storage, elsewhere, NEW_ID, NEW_ID, 55, fx.cwd);
				const manager = await createSessionManager(parseArgs([flag, NEW_ID]), fx.cwd, Settings.isolated());
				try {
					expect(manager?.getSessionFile()).toBe(named);
					expect(manager?.getSessionId()).toBe(NEW_ID);
				} finally {
					await manager?.close();
				}
				expect([...new Set(fx.counted.reads)].sort()).toEqual([current, named].sort());
			});
		}
	});
}
