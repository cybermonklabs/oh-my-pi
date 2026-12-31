/**
 * The whole-id lookup of `--session-id <id>` and `--resume <id>` on SQL session
 * storage with an id table, and the callers that load only their own scope.
 * The lookup reads the role's own directory first: every file named for the id, then unnamed files and other
 * id-table candidates. It next reads the table's candidates in other project directories, named files first.
 * Only a stored header that names the id matches.
 * project's directory that the table does not name is not read, and a
 * replaced file there is not followed. PostgreSQL, when
 * `OMP_TEST_SQL_POSTGRES_URL` names a throwaway database (collated
 * `en_US.UTF-8`).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import {
	findSessionFiles,
	findUnlistedSessionContinuation,
	listSessions,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readTerminalBreadcrumbEntry } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { AgentOutputManager } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

const X = "01a1f800-0000-7000-8000-0000000000a1";
const Y = "03c3da00-0000-7000-8000-0000000000b2";
const W = "02b2e900-0000-7000-8000-0000000000c3";
const Z = "04d4cb00-0000-7000-8000-0000000000d4";

/** A session file name of `fileId`, written at `ms` milliseconds past the minute of 2026-12-05T00:00. */
function fileName(ms: number, fileId: string): string {
	return `2026-12-05T00-00-00-${String(ms).padStart(3, "0")}Z_${fileId}.jsonl`;
}

/** A session of `id` with one exchange; `continuationOf` names the session it continues. */
function sessionText(id: string, cwd: string, continuationOf?: string): string {
	const timestamp = "2026-12-05T00:00:00.500Z";
	const lines = [
		{ type: "session", version: 3, id, cwd, timestamp, ...(continuationOf ? { continuationOf } : {}) },
		{
			type: "message",
			id: `${id.slice(-4)}u`,
			parentId: null,
			timestamp,
			message: { role: "user", content: "hi", timestamp: 1 },
		},
		{
			type: "message",
			id: `${id.slice(-4)}a`,
			parentId: `${id.slice(-4)}u`,
			timestamp,
			message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 },
		},
	];
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

interface World extends AsyncDisposable {
	db: LeaseDb;
	/** The store the lookups read, installed as the default, as the CLI opens it (it claims). */
	storage: SqlSessionStorage;
	/** Another process's store, which writes the stored sessions. */
	writer: SqlSessionStorage;
	roleCwd: string;
	otherCwd: string;
	/** The role's own session directory. */
	roleDir: string;
	/** Another project's session directory. */
	otherDir: string;
	/** Store a session file and let it land; returns its path. */
	store(dir: string, name: string, text: string): Promise<string>;
	/** Delete `file`'s id row, as a file an older build wrote has none. */
	dropIdRow(file: string): Promise<void>;
}

async function world(home: TempDir, options: { claims?: boolean; sent?: SentStatement[] } = {}): Promise<World> {
	const db = await openLeaseDb("postgres", POSTGRES_URL!);
	// As the CLI opens it: no row loaded until the launch loads its session directory.
	const { sent } = options;
	const storage = await db.open({
		claims: options.claims ?? true,
		load: false,
		wrap: sent ? client => recordingClient(client, sent) : undefined,
	});
	const writer = await db.open({ claims: false });
	const previous = defaultSessionStorage();
	setDefaultSessionStorage(storage);
	const roleCwd = home.join("role-project");
	const otherCwd = home.join("other-project");
	fs.mkdirSync(roleCwd, { recursive: true });
	fs.mkdirSync(otherCwd, { recursive: true });
	return {
		db,
		storage,
		writer,
		roleCwd,
		otherCwd,
		roleDir: SessionManager.getDefaultSessionDir(roleCwd, undefined, storage),
		otherDir: SessionManager.getDefaultSessionDir(otherCwd, undefined, storage),
		async store(dir, name, text) {
			const file = path.join(dir, name);
			await writer.writeText(file, text);
			await writer.drain();
			return file;
		},
		async dropIdRow(file) {
			await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [file]);
		},
		async [Symbol.asyncDispose]() {
			setDefaultSessionStorage(previous);
			await db[Symbol.asyncDispose]();
		},
	};
}

/**
 * The files `storage` read (a header or tail window) while `run` ran. An identity-selecting scan reads a candidate's
 * stored head, no title laid over it (`readStoredSlices`), not the display head of `readTextSlices`.
 */
async function filesRead<T>(storage: SqlSessionStorage, run: () => Promise<T>): Promise<{ result: T; read: string[] }> {
	const slices = spyOn(storage, "readStoredSlices");
	try {
		const result = await run();
		return { result, read: [...new Set(slices.mock.calls.map(([file]) => String(file)))].sort() };
	} finally {
		slices.mockRestore();
	}
}

describe.skipIf(!POSTGRES_URL)("the whole-id lookup by the id table, on PostgreSQL", () => {
	let cleanup: AsyncDisposableStack;
	let home: TempDir;
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		home = TempDir.createSync("@omp-id-lookup-");
		useAgentDir(cleanup, home.join("agent"));
	});
	afterEach(async () => {
		await cleanup.disposeAsync();
		home.removeSync();
	});

	/** The role directory loaded as `createSessionManager` loads it, then the lookup of a whole id. */
	async function lookUp(w: World, id: string, exactId: boolean) {
		await w.storage.refresh({ dirs: [w.roleDir] });
		return resolveResumableSession(id, w.roleCwd, undefined, w.storage, { exactId, refresh: false });
	}

	it("opens the role directory's current.jsonl before another project's file named for the id", async () => {
		await using w = await world(home);
		const local = await w.store(w.roleDir, "current.jsonl", sessionText(X, w.roleCwd));
		await w.dropIdRow(local);
		await w.store(w.otherDir, fileName(1, X), sessionText(X, w.otherCwd));
		for (const exactId of [true, false]) expect((await lookUp(w, X, exactId))?.session.path).toBe(local);
	});

	it("reads the role directory's unnamed file and the file the id table names, and no other", async () => {
		await using w = await world(home);
		const local = await w.store(w.roleDir, "current.jsonl", sessionText(Y, w.roleCwd));
		await w.store(w.roleDir, fileName(2, Z), sessionText(Z, w.roleCwd));
		await w.store(w.otherDir, fileName(3, W), sessionText(W, w.otherCwd));
		const named = await w.store(w.otherDir, fileName(1, X), sessionText(X, w.otherCwd));
		const ids = spyOn(w.storage, "findPathsById");
		const { result, read } = await filesRead(w.storage, () => lookUp(w, X, true));
		expect(result?.session.path).toBe(named);
		expect(read).toEqual([local, named].sort());
		expect(ids).toHaveBeenCalledTimes(1);
	});

	it("finds a file of the role directory named for the id that the id table does not name", async () => {
		await using w = await world(home);
		const local = await w.store(w.roleDir, fileName(1, X), sessionText(X, w.roleCwd));
		await w.dropIdRow(local);
		expect((await lookUp(w, X, true))?.session.path).toBe(local);
	});

	it("does not read another project's unnamed file the id table does not name", async () => {
		await using w = await world(home);
		const unnamed = await w.store(w.otherDir, "current.jsonl", sessionText(X, w.otherCwd));
		await w.dropIdRow(unnamed);
		const { result, read } = await filesRead(w.storage, () => lookUp(w, X, true));
		expect(result).toBeUndefined();
		expect(read).toEqual([]);
		expect(
			await findUnlistedSessionContinuation(X, w.roleCwd, undefined, { exactId: true, refresh: false }, w.storage),
		).toBeUndefined();
	});

	it("does not follow a replaced file of another project's directory for an exact id", async () => {
		await using w = await world(home);
		await w.store(w.otherDir, fileName(1, X), sessionText(Y, w.otherCwd));
		await w.store(w.otherDir, fileName(5, W), sessionText(W, w.otherCwd, X));
		await w.storage.refresh({ dirs: [w.roleDir] });
		expect(
			await findUnlistedSessionContinuation(X, w.roleCwd, undefined, { exactId: true, refresh: false }, w.storage),
		).toBeUndefined();
	});

	it("follows the copy that continues a replaced file of the role directory, and resumes no session for the whole id", async () => {
		await using w = await world(home);
		await w.store(w.roleDir, fileName(1, X), sessionText(Y, w.roleCwd));
		const copy = await w.store(w.roleDir, fileName(5, W), sessionText(W, w.roleCwd, X));
		expect(await lookUp(w, X, true)).toBeUndefined();
		const continuation = await findUnlistedSessionContinuation(
			X,
			w.roleCwd,
			undefined,
			{ exactId: true, refresh: false },
			w.storage,
		);
		expect(continuation?.session.path).toBe(copy);
	});

	it("passes over a stale id row, at the cost of one read, and over a row whose file is gone", async () => {
		await using w = await world(home);
		// The row says the id, the file now holds another session (an older build rewrote it).
		const other = await w.store(w.otherDir, "current.jsonl", sessionText(Y, w.otherCwd));
		await w.db.sql(`UPDATE ${w.db.table}_ids SET session_id = @1 WHERE path = @2`, [X, other]);
		await w.db.sql(`INSERT INTO ${w.db.table}_ids (path, session_id) VALUES (@1, @2)`, [
			path.join(w.otherDir, fileName(2, X)),
			X,
		]);
		const { result, read } = await filesRead(w.storage, () => lookUp(w, X, true));
		expect(result).toBeUndefined();
		expect(read).toEqual([other]);
	});

	it("reads the id table twice for a new id", async () => {
		await using w = await world(home);
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
		const ids = spyOn(w.storage, "findPathsById");
		const fresh = await createSessionManager(parseArgs(["--session-id", W]), w.roleCwd, settings);
		try {
			expect(fresh?.getSessionId()).toBe(W);
			expect(
				ids,
				"one read before the claim, one in the check after it, one for another stored session of the id",
			).toHaveBeenCalledTimes(3);
		} finally {
			await fresh?.close();
		}
	});

	it("reads the id table once for a stored id", async () => {
		await using w = await world(home);
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
		const stored = await w.store(w.roleDir, fileName(1, X), sessionText(X, w.roleCwd));
		const ids = spyOn(w.storage, "findPathsById");
		const manager = await createSessionManager(parseArgs(["--session-id", X]), w.roleCwd, settings);
		try {
			expect(manager?.getSessionFile()).toBe(stored);
			expect(ids, "the target lookup takes the answer the check read").toHaveBeenCalledTimes(1);
		} finally {
			await manager?.close();
		}
	});

	it("resumes a session another launch stored with its id row after the first read", async () => {
		await using w = await world(home);
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
		const ids = spyOn(w.storage, "findPathsById");
		const create = SessionManager.createWithSessionId.bind(SessionManager);
		let stored: string | undefined;
		// Another launch stores the session, in another project's directory with its id row, after this launch's
		// first lookup found none and before the check this launch makes once it holds the id.
		const between = spyOn(SessionManager, "createWithSessionId").mockImplementation(async (...args) => {
			stored = await w.store(w.otherDir, fileName(1, X), sessionText(X, w.otherCwd));
			return await create(...args);
		});
		let manager: SessionManager | undefined;
		try {
			manager = await createSessionManager(parseArgs(["--session-id", X]), w.roleCwd, settings);
			if (!stored) throw new Error("the launch found the id held before the other launch stored it");
			expect(manager?.getSessionFile()).toBe(stored);
			expect(manager?.getEntries().map(entry => entry.id)).toEqual(["00a1u", "00a1a"]);
			expect(ids).toHaveBeenCalledTimes(2);
			await w.writer.refresh({ dirs: [w.roleDir] });
			expect(
				w.writer.listFilesSync(w.roleDir, "*.jsonl").filter(file => file.endsWith(`_${X}.jsonl`)),
				"no second session under the id",
			).toEqual([]);
		} finally {
			between.mockRestore();
			await manager?.close();
		}
	});

	it("TESTER opens a session stored after this launch took the claim and before its check, and stores no second one", async () => {
		await using w = await world(home);
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
		const claim = w.storage.acquireSessionClaim!.bind(w.storage);
		let stored: string | undefined;
		const after = spyOn(w.storage, "acquireSessionClaim").mockImplementation(async (...args) => {
			const release = await claim(...args);
			stored ??= await w.store(w.otherDir, fileName(1, X), sessionText(X, w.otherCwd));
			return release;
		});
		let manager: SessionManager | undefined;
		try {
			manager = await createSessionManager(parseArgs(["--session-id", X]), w.roleCwd, settings);
			expect(stored).toBeDefined();
			expect(manager?.getSessionFile()).toBe(stored);
			await manager?.flush();
			const rows = await w.db.sql(`SELECT path FROM ${w.db.table}_ids WHERE session_id = @1`, [X]);
			expect(rows.map(row => row.path)).toEqual([stored]);
			const files = await w.db.sql(`SELECT path FROM ${w.db.table}`);
			expect(files.map(row => row.path)).toEqual([stored]);
		} finally {
			after.mockRestore();
			await manager?.close();
		}
	});

	const LIMITS: Record<string, { id: string; header: (id: string, cwd: string) => string }> = {
		"control: an ordinary header": { id: X, header: (id, cwd) => JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd }) },
		"header line past byte 65,536": { id: X, header: (id, cwd) => JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd, note: "x".repeat(66_000) }) },
		"header nested 1,001 levels": { id: X, header: (id, cwd) => `{"type":"session","version":3,"id":"${id}","timestamp":"2026-12-05T00:00:00.000Z","cwd":${JSON.stringify(cwd)},"deep":${"[".repeat(1000)}${"]".repeat(1000)}}` },
		"id of 128 astral characters": { id: "\u{1F600}".repeat(128), header: (id, cwd) => JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd }) },
		"id with an escaped lone surrogate": { id: "a\ud800b", header: (id, cwd) => JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd }) },
		"byte order mark before the header": { id: X, header: (id, cwd) => `\ufeff${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd })}` },
		"raw tab in a string of the header": { id: X, header: (id, cwd) => `{"type":"session","version":3,"id":"${id}","timestamp":"2026-12-05T00:00:00.000Z","cwd":${JSON.stringify(cwd)},"note":"a\tb"}` },
	};
	it("TESTER-LIMITS what --resume and --session-id answer for a session that has no id row", async () => {
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
		for (const [name, { id, header }] of Object.entries(LIMITS)) {
			for (const where of ["own, named for the id", "own, current.jsonl", "other, named for the id", "other, current.jsonl"]) {
				await using w = await world(home, {});
				const dir = where.startsWith("own") ? w.roleDir : w.roleDir.replace(/[^/]*$/, m => `${m}-other`);
				const nameId = /^[\w-]+$/.test(id) ? id : X;
				const file = path.join(dir, where.endsWith("current.jsonl") ? "current.jsonl" : fileName(1, nameId));
				const text = `${header(id, w.roleCwd)}\n${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-05T00:00:01.000Z", message: { role: "user", content: "KEPT", timestamp: 1 } })}\n`;
				await w.writer.writeText(file, text); await w.writer.drain();
				const rows = (await w.db.sql(`SELECT session_id FROM ${w.db.table}_ids WHERE path = @1`, [file])).length;
				const out: string[] = [];
				for (const args of [["--resume", id], ["--session-id", id]]) {
					let m: SessionManager | undefined; let e: unknown;
					try { m = await createSessionManager(parseArgs(args), w.roleCwd, settings); } catch (error) { e = error; }
					out.push(`${args[0]}: ${m ? (m.getSessionFile() === file ? `opens it, ${m.getEntries().length} entry` : `another file ${m.getSessionFile()?.slice(-60)}, ${m.getEntries().length} entries`) : String(e ?? "undefined").split("\n")[0]!.replace(id, "<id>").slice(0, 90)}`);
					await m?.close();
				}
				console.log("LIMIT", name, "|", where, "| rows", rows, "|", out.join(" | "));
			}
		}
	}, 240_000);

	it("TESTER a stale prefix row in another project opens nothing: --resume by prefix is not found, and the file is read by slices only", async () => {
		await using w = await world(home);
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
		const stale = await w.store(w.otherDir, fileName(1, X), sessionText(Y, w.otherCwd));
		await w.db.sql(`UPDATE ${w.db.table}_ids SET session_id = @1 WHERE path = @2`, [X, stale]);
		for (const key of [X, X.slice(0, 8)]) {
			let failure: unknown;
			let manager: SessionManager | undefined;
			try {
				manager = await createSessionManager(parseArgs(["--resume", key]), w.roleCwd, settings);
			} catch (error) {
				failure = error;
			}
			const opened = manager?.getSessionFile();
			await manager?.close();
			expect({ key, opened, failure: String(failure).includes("not found") }).toEqual({ key, opened: undefined, failure: true });
		}
	});

	it("finds id prefixes by the ids headers name, with no load of every path", async () => {
		await using w = await world(home);
		const agree = await w.store(w.roleDir, fileName(1, X), sessionText(X, w.roleCwd));
		const replaced = await w.store(w.roleDir, fileName(2, Y), sessionText(W, w.roleCwd));
		const current = await w.store(w.otherDir, "current.jsonl", sessionText(Z, w.otherCwd));
		const refresh = spyOn(w.storage, "refresh");
		try {
			for (const length of [5, 8, 36]) {
				expect(await findSessionFiles(X.slice(0, length), getSessionsDir(), w.storage)).toEqual([agree]);
				expect(await findSessionFiles(W.slice(0, length), getSessionsDir(), w.storage)).toEqual([replaced]);
			}
			expect(
				await findSessionFiles(Y, getSessionsDir(), w.storage),
				"the replaced file's name holds no match",
			).toEqual([]);
			expect(await findSessionFiles(Z.slice(0, 8), getSessionsDir(), w.storage)).toEqual([current]);
			expect(refresh).not.toHaveBeenCalled();
		} finally {
			refresh.mockRestore();
		}
	});

	it("checks a claimless store for another session of the id by the id table, with no load of every path", async () => {
		await using w = await world(home, { claims: false });
		await w.store(w.otherDir, fileName(1, X), sessionText(X, w.otherCwd));
		await w.storage.refresh({ dirs: [w.roleDir] });
		const refresh = spyOn(w.storage, "refresh");
		const ids = spyOn(w.storage, "findPathsById");
		try {
			const creation = await SessionManager.createWithSessionId(w.roleCwd, w.roleDir, X, async () => false);
			expect(creation.status).toBe("owned-elsewhere");
			expect(ids).toHaveBeenCalledWith(X);
			expect(refresh.mock.calls.filter(([scope]) => scope === undefined)).toEqual([]);
		} finally {
			refresh.mockRestore();
		}
	});

	it("continues with one fresh directory read after another writer adds, changes and deletes sessions", async () => {
		const sent: SentStatement[] = [];
		await using w = await world(home, { sent });
		const older = await w.store(w.roleDir, fileName(1, Y), sessionText(Y, w.roleCwd));
		const original = sessionText(W, w.roleCwd);
		const changed = await w.store(w.roleDir, fileName(2, W), original);
		const deleted = await w.store(w.roleDir, fileName(3, X), sessionText(X, w.roleCwd));
		for (const [file, mtime] of [
			[older, 1_000],
			[changed, 4_000],
			[deleted, 5_000],
		] as const) {
			await w.db.sql(`UPDATE ${w.db.table} SET mtime_ms = @1 WHERE path = @2`, [mtime, file]);
		}
		await listSessions(w.roleDir, w.storage);
		const before = w.storage.statSync(changed);

		await w.writer.unlink(deleted);
		await w.writer.writeText(changed, original.replace('"type":"session"', '"type":"invalid"'));
		const added = await w.store(w.roleDir, fileName(4, Z), sessionText(Z, w.roleCwd));
		await w.db.sql(`UPDATE ${w.db.table} SET mtime_ms = @1 WHERE path = @2`, [before.mtimeMs, changed]);
		await w.db.sql(`UPDATE ${w.db.table} SET mtime_ms = @1 WHERE path = @2`, [3_000, added]);
		sent.length = 0;

		const manager = await createSessionManager(
			parseArgs(["--continue"]),
			w.roleCwd,
			Settings.isolated({ "marketplace.autoUpdate": "off" }),
		);
		try {
			expect(manager?.getSessionFile()).toBe(added);
			expect(manager?.getSessionId()).toBe(Z);
			expect(manager?.getEntries().map(entry => entry.id)).toEqual(["00d4u", "00d4a"]);
			expect(w.storage.statSync(changed).size).toBe(before.size);
			expect(w.storage.statSync(changed).mtimeMs).toBe(before.mtimeMs);
			expect(w.storage.listFilesSync(w.roleDir, "*.jsonl").sort()).toEqual([older, changed, added].sort());

			const metadata = sent.filter(({ sql }) => sql.startsWith("SELECT path, mtime_ms, byte_len FROM "));
			expect(metadata.filter(({ sql }) => !sql.includes(" WHERE "))).toEqual([]);
			const ranges = metadata.filter(({ sql }) => !sql.includes(" WHERE path IN ("));
			expect(ranges).toHaveLength(1);
			expect(ranges[0]?.sql).toContain('path COLLATE "C" >=');
			expect(ranges[0]?.values).toContain(`${w.roleDir}/`);
			expect(ranges[0]?.values).toContain(`${w.roleDir}0`);
			expect(metadata.some(({ sql, values }) => sql.includes(" WHERE path IN (") && values.includes(added))).toBe(
				true,
			);
		} finally {
			await manager?.close();
		}
	});

	it("fails --continue, leaving no breadcrumb, when the store cannot read the session directory", async () => {
		await using w = await world(home);
		await w.store(w.roleDir, fileName(1, Y), sessionText(Y, w.roleCwd));
		const tmuxPane = process.env.TMUX_PANE;
		// A terminal id: a session started in place of the failure writes the breadcrumb a later --continue honours.
		restoreEnvValue("TMUX_PANE", "%continue-store-failure");
		const refresh = spyOn(w.storage, "refresh").mockRejectedValueOnce(
			new Error("canceling statement due to statement timeout"),
		);
		let manager: SessionManager | undefined;
		let failure: unknown;
		try {
			try {
				manager = await createSessionManager(
					parseArgs(["--continue"]),
					w.roleCwd,
					Settings.isolated({ "marketplace.autoUpdate": "off" }),
				);
			} catch (error) {
				failure = error;
			}
			expect(refresh).toHaveBeenCalledTimes(1);
			expect(await readTerminalBreadcrumbEntry()).toBeNull();
			expect(String(failure)).toContain("canceling statement due to statement timeout");
		} finally {
			await manager?.close();
			refresh.mockRestore();
			restoreEnvValue("TMUX_PANE", tmuxPane);
		}
	});

	it("restores the advisor costs and seeds the task output ids from the session's own subdirectory alone", async () => {
		await using w = await world(home);
		const sessionFile = await w.store(w.roleDir, fileName(1, X), sessionText(X, w.roleCwd));
		const stem = sessionFile.slice(0, -".jsonl".length);
		const advisor = [
			JSON.stringify({ type: "session", version: 3, id: Y, cwd: w.roleCwd, timestamp: "2026-12-05T00:00:01.000Z" }),
			JSON.stringify({
				type: "message",
				id: "adv1",
				parentId: null,
				timestamp: "2026-12-05T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [],
					provider: "fake",
					usage: { cost: { total: 0.25 } },
					timestamp: 3,
				},
			}),
		];
		await w.store(stem, "__advisor.jsonl", `${advisor.join("\n")}\n`);
		await w.store(stem, "Worker.jsonl", sessionText(W, w.roleCwd));
		await w.storage.refresh({ dirs: [w.roleDir] });
		const refresh = spyOn(w.storage, "refresh");
		try {
			const costs = await loadAdvisorTranscriptCosts(sessionFile, { storage: w.storage });
			expect([...costs]).toEqual([["", 0.25]]);
			// Advisor restore refreshes only advisor keys, not neighboring subagent transcripts.
			expect(refresh.mock.calls).toEqual([[{ prefixes: [path.join(stem, "__advisor")] }]]);
			refresh.mockClear();
			const outputs = new AgentOutputManager(() => stem, { sessionStorage: w.storage });
			expect(await outputs.allocate("Worker")).toBe("Worker-2");
			expect(refresh.mock.calls).toEqual([[{ dirs: [stem] }]]);
		} finally {
			refresh.mockRestore();
		}
	});
});
