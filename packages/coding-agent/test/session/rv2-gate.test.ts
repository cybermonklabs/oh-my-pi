/**
 * The scoped index: the write gate. A session created in a directory the store has not loaded
 * writes nothing until that directory's load lands. What happens when that load fails: the entries, flush(),
 * close(), isSessionOnDisk(), and whether a SessionIndexScopeError leaks. On SQLite, a wrapped client fails every
 * directory load while `failing` is set, with an outage error (the store is down) or a plain error.
 *
 * The write gate loads the session file by its key (`... WHERE path IN (...)`), not its
 * directory, so `isDirectoryLoad` counts that key load too: without it no load of the gate would fail,
 * and the four cases that expect a failed first flush would fail for that alone. With a plain error,
 * "directory loads that fail through close" expects close to reject and nothing to be held (see the
 * case).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { recordScopeErrors } from "../helpers/session-scope";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { type LeaseDb, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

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
		// A client's error reaches the caller held (`SqlDriverError`): its own text, which a row may name, is the
		// held error's `driverError`, in no message; it is added here after the message, marked as held.
		const heldIn = (at: unknown, depth: number): string | undefined => {
			if (!(at instanceof Error) || depth > 6) return undefined;
			const driver = Reflect.get(at, "driverError");
			if (driver instanceof Error) return driver.message;
			const inner = at instanceof AggregateError ? at.errors : [];
			for (const each of [at.cause, ...inner]) {
				const found = heldIn(each, depth + 1);
				if (found !== undefined) return found;
			}
			return undefined;
		};
		const text = heldIn(error, 0);
		const held = text === undefined ? "" : ` [held: ${text}]`;
		return `${(error as Error)?.name}: ${String((error as Error)?.message ?? error).slice(0, 140)}${held}`;
	}
}

/** A scoped index read: by directory, prefix or path key. */
function isScopedIndexLoad(query: string): boolean {
	return query.startsWith("SELECT path, mtime_ms, byte_len FROM ") && query.includes(" WHERE ");
}

describe("the write gate when a scoped index load fails", () => {
	let cleanup: AsyncDisposableStack;
	let home: TempDir;
	let db: LeaseDb;
	beforeEach(async () => {
		cleanup = new AsyncDisposableStack();
		home = TempDir.createSync("@omp-rv2-gate-");
		cleanup.defer(() => home.removeSync());
		useAgentDir(cleanup, home.join("agent"));
		db = cleanup.use(await openLeaseDb("sqlite", "sqlite"));
	});
	afterEach(async () => {
		await cleanup.disposeAsync();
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
					if (state.failing && (reach === "every statement" || isScopedIndexLoad(query))) {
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
			expect(closed).not.toBeNull();
			expect(otherFlush).toBeNull();
			expect(w.scopeErrors).toEqual([]);
			expect(report.storedLater).toBe(kind === "outage" ? true : null);
		});

		it(`a load that fails, then succeeds (${kind})`, async () => {
			const w = await world(kind);
			w.state.failing = true;
			const manager = SessionManager.create(w.cwd, w.scanDir, w.storage);
			const errors: string[] = [];
			manager.onPersistenceError(error => errors.push(`${error.name}: ${error.message.slice(0, 100)}`));
			turn(manager, "one");
			const flush1 = await settle(() => manager.flush());
			const onDisk1 = await manager.isSessionOnDisk();
			const failedAfterFlush1 = w.state.failedLoads;
			// A real idle second and a half: whether a failed load retries on its own, in a loop, is a property of real time.
			await Bun.sleep(1500);
			const failedAfterIdle = w.state.failedLoads;
			w.state.failing = false;
			turn(manager, "two");
			const flush2 = await settle(() => manager.flush());
			const onDisk2 = await manager.isSessionOnDisk();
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
			expect(failedAfterIdle).toBe(failedAfterFlush1);
			expect(onDisk2).toBe(true);
			expect(report.afterClose).toEqual([true, true]);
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
			expect(closed).not.toBeNull();
			expect(otherFlush).toBeNull();
			expect(w.scopeErrors).toEqual([]);
			// With the gate's key load counted, every load of the session rows fails through
			// close, close's own keyed reads included, so close lands nothing and rejects. A transcript is held for a
			// later send only when the store is down (an outage); a plain failure is reported and not held. In both
			// kinds close's keyed reads fail, so close cannot store the transcript itself; only the outage's held
			// copy reaches the store once it is back.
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
