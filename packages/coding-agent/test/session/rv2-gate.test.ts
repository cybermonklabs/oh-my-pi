/**
 * Review of the scoped index: the write gate. A session created in a directory the store has not loaded
 * writes nothing until that directory's load lands. What happens when that load fails: the entries, flush(),
 * close(), isSessionOnDisk(), and whether a SessionIndexScopeError leaks. On SQLite, a wrapped client fails every
 * directory load while `failing` is set, with an outage error (the store is down) or a plain error.
 *
 * Changed, two things: the write gate now loads the session file by its key (`... WHERE path IN (...)`), not its
 * directory, so `isDirectoryLoad` counts that key load too (without it no load of the gate failed, and the four cases
 * that expect a failed first flush failed for that alone); and "directory loads that fail through close" with a plain
 * error now expects close to reject and nothing to be held (see the case). Nothing else differs from the reviewer's
 * file but the formatter's line breaks.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { type LeaseDb, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const SYNC_METHODS = [
	"existsSync",
	"existsConfirmedSync",
	"statSync",
	"listFilesSync",
	"listDirsSync",
	"listAllSync",
	"writeTextSync",
	"writeLinesSync",
	"openWriter",
];

function assistant(text: string) {
	return {
		role: "assistant" as const,
		provider: "anthropic",
		model: "m",
		content: [{ type: "text" as const, text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		api: "anthropic-messages" as const,
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

function turn(manager: SessionManager, text: string): void {
	manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	manager.appendMessage(assistant(`${text} reply`));
}

async function settle(run: () => Promise<unknown>): Promise<string | null> {
	try {
		await run();
		return null;
	} catch (error) {
		return `${(error as Error)?.name}: ${String((error as Error)?.message ?? error).slice(0, 140)}`;
	}
}

/**
 * A load of the store's session rows other than a load of every row: by a range or prefix of `path`, or by key, as
 * the write gate loads the session file (changed from "not by key", see the header).
 */
function isDirectoryLoad(query: string): boolean {
	return query.startsWith("SELECT path, mtime_ms, byte_len FROM ") && query.includes(" WHERE ");
}

function recordScopeErrors(storage: SessionStorage, errors: string[]): void {
	const target = storage as unknown as Record<string, unknown>;
	for (const name of SYNC_METHODS) {
		const original = target[name];
		if (typeof original !== "function") continue;
		target[name] = function (this: unknown, ...args: unknown[]) {
			try {
				return (original as (...callArgs: unknown[]) => unknown).apply(this, args);
			} catch (error) {
				if (error instanceof SessionIndexScopeError) errors.push(`${name} ${String(args[0])}`);
				throw error;
			}
		};
	}
}

describe("the write gate when the directory load fails", () => {
	const originalAgentDir = getAgentDir();
	let home: TempDir;
	let db: LeaseDb;
	beforeEach(async () => {
		home = TempDir.createSync("@omp-rv2-gate-");
		setAgentDir(home.join("agent"));
		db = await openLeaseDb("sqlite", "sqlite");
	});
	afterEach(async () => {
		await db[Symbol.asyncDispose]();
		setAgentDir(originalAgentDir);
		home.removeSync();
	});

	async function world(kind: "outage" | "plain", reach: "directory loads" | "every statement" = "directory loads") {
		const state = { failing: false, failedLoads: 0 };
		const fail = (): Error =>
			kind === "outage"
				? Object.assign(new Error("simulated: the store closed the connection"), {
						code: "ERR_POSTGRES_CONNECTION_CLOSED",
					})
				: new Error("simulated: the directory read failed");
		const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
			const executor = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query, values) {
					if (state.failing && (reach === "every statement" || isDirectoryLoad(query))) {
						state.failedLoads++;
						throw fail();
					}
					return await connection.unsafe(query, values);
				},
			});
			return {
				options: client.options,
				unsafe: (query, values) => executor(client).unsafe(query, values),
				transaction: callback => client.transaction(connection => callback(executor(connection))),
				...reserveWrapped(client, executor),
			};
		};
		const storage = await db.open({ claims: false, wrap, load: false });
		const scopeErrors: string[] = [];
		recordScopeErrors(storage, scopeErrors);
		const roleDir = path.resolve("/sessions/--role-project--");
		await storage.load?.({ dirs: [roleDir] });
		const cwd = home.join("repo");
		fs.mkdirSync(cwd, { recursive: true });
		const scanDir = path.resolve("/security/project-key/sessions");
		return { storage, state, scopeErrors, cwd, scanDir };
	}

	async function storedText(file: string | undefined): Promise<string | null> {
		if (!file) return null;
		const reader = await db.open({ claims: false });
		return (await reader.exists(file)) ? await reader.readText(file) : null;
	}

	for (const kind of ["outage", "plain"] as const) {
		it(`the store down for every statement through close, then back (${kind})`, async () => {
			const w = await world(kind, "every statement");
			w.state.failing = true;
			const manager = SessionManager.create(w.cwd, w.scanDir, w.storage);
			const errors: string[] = [];
			manager.onPersistenceError(error => errors.push(`${error.name}: ${error.message.slice(0, 100)}`));
			turn(manager, "one");
			const flush1 = await settle(() => manager.flush());
			const closed = await settle(() => manager.close());
			const file = manager.getSessionFile();
			const failedAtClose = w.state.failedLoads;
			w.state.failing = false;
			const other = SessionManager.create(w.cwd, path.resolve("/sessions/--role-project--"), w.storage);
			turn(other, "other");
			const otherFlush = await settle(() => other.flush());
			await settle(() => other.close());
			// A real wait: a held transcript is sent by a later write on the store, with no signal a test can await.
			await Bun.sleep(1500);
			const later = await storedText(file);
			const report = {
				flush1,
				closed,
				failedAtClose,
				errors,
				otherFlush,
				scopeErrors: w.scopeErrors,
				storedLater: later === null ? null : later.includes("one reply"),
			};
			console.log("GATE_DOWN", kind, JSON.stringify(report));
			expect(flush1).not.toBeNull();
		});

		it(`a load that fails, then succeeds (${kind})`, async () => {
			const w = await world(kind);
			w.state.failing = true;
			const manager = SessionManager.create(w.cwd, w.scanDir, w.storage);
			const errors: string[] = [];
			manager.onPersistenceError(error => errors.push(`${error.name}: ${error.message.slice(0, 100)}`));
			turn(manager, "one");
			const flush1 = await settle(() => manager.flush());
			const onDisk1 = manager.isSessionOnDisk();
			const failedAfterFlush1 = w.state.failedLoads;
			// A real idle second and a half: whether a failed load retries on its own, in a loop, is a property of real time.
			await Bun.sleep(1500);
			const failedAfterIdle = w.state.failedLoads;
			w.state.failing = false;
			turn(manager, "two");
			const flush2 = await settle(() => manager.flush());
			const onDisk2 = manager.isSessionOnDisk();
			const file = manager.getSessionFile();
			const afterFlush2 = await storedText(file);
			const closed = await settle(() => manager.close());
			const afterClose = await storedText(file);
			const report = {
				flush1,
				onDisk1,
				failedAfterFlush1,
				failedAfterIdle,
				errors,
				flush2,
				onDisk2,
				closed,
				scopeErrors: w.scopeErrors,
				afterFlush2: afterFlush2 && ["one reply", "two reply"].map(text => afterFlush2.includes(text)),
				afterClose: afterClose && ["one reply", "two reply"].map(text => afterClose.includes(text)),
			};
			console.log("GATE_RECOVERS", kind, JSON.stringify(report));
			expect(flush1).not.toBeNull();
			expect(onDisk1).toBe(false);
			expect(flush2).toBeNull();
			expect(report.afterFlush2).toEqual([true, true]);
			expect(closed).toBeNull();
			expect(w.scopeErrors).toEqual([]);
		});

		it(`directory loads that fail through close (${kind})`, async () => {
			const w = await world(kind);
			w.state.failing = true;
			const manager = SessionManager.create(w.cwd, w.scanDir, w.storage);
			const errors: string[] = [];
			manager.onPersistenceError(error => errors.push(`${error.name}: ${error.message.slice(0, 100)}`));
			turn(manager, "one");
			const flush1 = await settle(() => manager.flush());
			const closed = await settle(() => manager.close());
			const file = manager.getSessionFile();
			const failedAtClose = w.state.failedLoads;
			// The store comes back; a write of another session on the same store lands.
			w.state.failing = false;
			const other = SessionManager.create(w.cwd, path.resolve("/sessions/--role-project--"), w.storage);
			turn(other, "other");
			const otherFlush = await settle(() => other.flush());
			await settle(() => other.close());
			// A real wait: a held transcript is sent by a later write on the store, with no signal a test can await.
			await Bun.sleep(1500);
			const later = await storedText(file);
			const report = {
				flush1,
				closed,
				failedAtClose,
				errors,
				otherFlush,
				scopeErrors: w.scopeErrors,
				storedLater: later === null ? null : later.includes("one reply"),
			};
			console.log("GATE_FAILS", kind, JSON.stringify(report));
			expect(flush1).not.toBeNull();
			// Changed: with the gate's key load counted, every load of the session rows fails through
			// close, close's own keyed reads included, so close lands nothing and rejects. A transcript is held for a
			// later send only when the store is down (an outage); a plain failure is reported and not held, as the
			// reviewer's GATE_DOWN case recorded for it. Was `toBe(true)` for both kinds: before that change, close's
			// keyed reads did not fail, and close stored the transcript itself.
			if (kind === "outage") {
				expect(report.storedLater).toBe(true);
			} else {
				expect(closed).toContain("SessionPersistenceIndeterminateError");
				expect(closed).toContain("simulated: the directory read failed");
				expect(report.storedLater).toBeNull();
			}
		});
	}
});
