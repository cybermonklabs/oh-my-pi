/**
 * What the SQL and Redis session stores establish about one journal write when another store changed the session
 * behind this store's view. The size check that finds the change runs before the write's first change, in its
 * transaction or script, so the write's receipt reads refused, while the error keeps its type for the callers that
 * handle a `SessionWriteConflictError` by type. A store whose view is current publishes, and the receipt reads
 * committed. SQLite always; PostgreSQL and MySQL where `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL`
 * name throwaway databases; Redis through the fake server the Redis store's own tests use.
 */
import { describe, expect, it, vi } from "bun:test";
import type { JournalOutcome } from "@oh-my-pi/pi-coding-agent/session/journal-publication";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { type SessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createFakeRedis } from "../helpers/fake-redis";
import { checkReceiptAgreement, JournalWrite } from "../helpers/journal-write-receipts";
import { openLeaseDb } from "./sql-session-lease-fixture";

checkReceiptAgreement();

const SQL_STORES = [
	{ name: "SQLite", adapter: "sqlite", url: "sqlite" },
	{ name: "PostgreSQL", adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ name: "MySQL", adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
] as const;

const FIRST = '{"first":true}\n';
const EXTERNAL = '{"anotherStoreWroteThis":true}\n';

/** The settled outcome of `call`, which carries `write`, and what it threw: the caller ends the call, then reads `result`. */
async function settled(
	write: JournalWrite,
	call: () => Promise<void>,
): Promise<{ outcome: JournalOutcome; thrown: unknown }> {
	let thrown: unknown;
	try {
		await call();
	} catch (err) {
		thrown = err;
	}
	write.settle(thrown);
	// A queued publish settles `result` once the backend answers; one that never settles fails the row at its timeout.
	return { outcome: await write.result, thrown };
}

/** Check one write against a session `view` describes: refused with a conflict when stale, committed when current. */
function expectOutcome(view: "current" | "stale", result: { outcome: JournalOutcome; thrown: unknown }): void {
	if (view === "stale") {
		expect(result.thrown).toBeInstanceOf(SessionWriteConflictError);
		expect(result.outcome).toMatchObject({ kind: "refused", error: result.thrown });
	} else {
		expect(result.thrown).toBeUndefined();
		expect(result.outcome).toEqual({ kind: "committed" });
	}
}

for (const store of SQL_STORES) {
	describe.skipIf(!store.url)(`a ${store.name} store`, () => {
		it.each(["current", "stale"] as const)("reports an append to a session whose view is %s", async view => {
			await using db = await openLeaseDb(store.adapter, store.url ?? "");
			const path = db.dir.join("session.jsonl");
			const current = await db.open();
			await current.writeTextAtomic(path, FIRST);
			const other = await db.open({ claims: false });
			const writer = current.openWriter(path);
			if (view === "stale") await other.writeTextAtomic(path, EXTERNAL);
			const write = new JournalWrite();

			const result = await settled(write, () => writer.append('{"marker":true}\n', { receipt: write }));
			await writer.close().catch(() => undefined);

			expectOutcome(view, result);
			expect((await db.row(path))?.content).toBe(view === "stale" ? EXTERNAL : `${FIRST}{"marker":true}\n`);
		});

		it.each(["current", "stale"] as const)("reports a whole rewrite of a session whose view is %s", async view => {
			await using db = await openLeaseDb(store.adapter, store.url ?? "");
			const path = db.dir.join("session.jsonl");
			const current = await db.open();
			await current.writeTextAtomic(path, FIRST);
			const other = await db.open({ claims: false });
			if (view === "stale") await other.writeTextAtomic(path, EXTERNAL);
			const write = new JournalWrite();

			const result = await settled(write, () =>
				current.writeTextAtomic(path, '{"rewritten":true}\n', { expectedSize: FIRST.length, receipt: write }),
			);

			expectOutcome(view, result);
			expect((await db.row(path))?.content).toBe(view === "stale" ? EXTERNAL : '{"rewritten":true}\n');
		});

		it.each(["current", "stale"] as const)(
			"reports a first write of a session that must not exist yet, whose view is %s",
			async view => {
				await using db = await openLeaseDb(store.adapter, store.url ?? "");
				const path = db.dir.join("session.jsonl");
				const current = await db.open();
				// The store's view holds the path as missing before another store makes it.
				expect(current.existsSync(path)).toBe(false);
				const other = await db.open({ claims: false });
				if (view === "stale") await other.writeTextAtomic(path, EXTERNAL);
				const write = new JournalWrite();

				const result = await settled(write, () =>
					current.writeTextAtomic(path, '{"created":true}\n', { expectedSize: null, receipt: write }),
				);

				expectOutcome(view, result);
				expect((await db.row(path))?.content).toBe(view === "stale" ? EXTERNAL : '{"created":true}\n');
			},
		);
	});
}

describe("a Redis store", () => {
	it.each(["current", "stale"] as const)("reports a whole rewrite of a session whose view is %s", async view => {
		const redis = createFakeRedis();
		const open = async (): Promise<SessionStorage> => {
			const storage = await RedisSessionStorage.create({ client: redis });
			await storage.refresh();
			return storage;
		};
		const path = "/sessions/receipt/session.jsonl";
		const current = await open();
		await current.writeText(path, FIRST);
		const other = await open();
		if (view === "stale") await other.writeText(path, EXTERNAL);
		const write = new JournalWrite();

		const result = await settled(write, () =>
			current.writeTextAtomic(path, '{"rewritten":true}\n', { expectedSize: FIRST.length, receipt: write }),
		);

		expectOutcome(view, result);
		expect(redis.strings.get(`omp:sessions:file:${path}`)).toBe(view === "stale" ? EXTERNAL : '{"rewritten":true}\n');
	});

	it.each([
		["a size conflict another store caused", "refused", "conflict"],
		["nil", "unresolved", "nil"],
		["[nil, size]", "unresolved", "nil-status"],
		["[0, a size that is not a number]", "unresolved", "bad-size"],
	] as const)("reports a whole rewrite whose script replied %s as %s", async (_reply, kind, mode) => {
		const redis = createFakeRedis();
		const storage = await RedisSessionStorage.create({ client: redis });
		await storage.refresh();
		const path = "/sessions/receipt/session.jsonl";
		const key = `omp:sessions:file:${path}`;
		await storage.writeText(path, FIRST);
		const send = redis.send.bind(redis);
		let injected = false;
		const reply = vi.spyOn(redis, "send").mockImplementation(async (command, args) => {
			if (command !== "EVAL" || !String(args[0]).startsWith("-- OMP_WRITE_FULL")) return send(command, args);
			injected = true;
			if (mode === "conflict") {
				redis.strings.set(key, EXTERNAL);
				return send(command, args);
			}
			// The script ran and wrote; its reply is none the store knows, so the write's outcome is unknown.
			await send(command, args);
			return mode === "nil" ? null : mode === "nil-status" ? [null, FIRST.length] : [0, "12abc"];
		});
		const write = new JournalWrite();

		let result: { outcome: JournalOutcome; thrown: unknown };
		try {
			result = await settled(write, () =>
				storage.writeTextAtomic(path, '{"rewritten":true}\n', { expectedSize: FIRST.length, receipt: write }),
			);
		} finally {
			reply.mockRestore();
		}

		expect(injected).toBe(true);
		expect(redis.strings.get(key)).toBe(mode === "conflict" ? EXTERNAL : '{"rewritten":true}\n');
		if (mode === "conflict") expect(result.thrown).toBeInstanceOf(SessionWriteConflictError);
		// The store finds the body stored and the call returns; the receipt carries the reply it could not read.
		else expect(result.outcome.error?.message).toContain("unrecognized script reply");
		expect(result.outcome.kind).toBe(kind);
	});

	it.each([
		["after the append returned", false],
		["from the write's own onOutcome", true],
	] as const)("closes a writer %s only once the held append landed", async (_when, reentrant) => {
		const redis = createFakeRedis();
		const storage = await RedisSessionStorage.create({ client: redis });
		await storage.refresh();
		const path = "/sessions/receipt/session.jsonl";
		const key = `omp:sessions:file:${path}`;
		await storage.writeText(path, FIRST);
		const writer = storage.openWriter(path);
		const release = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const send = redis.send.bind(redis);
		const hold = vi.spyOn(redis, "send").mockImplementation(async (command, args) => {
			if (command === "EVAL" && String(args[0]).startsWith("-- OMP_APPEND")) {
				entered.resolve();
				await release.promise;
			}
			return send(command, args);
		});
		let closing: Promise<void> | undefined;
		let closed = false;
		const close = (): void => {
			closing = writer.close().then(() => {
				closed = true;
			});
		};
		const write = new JournalWrite(() => {
			if (reentrant) close();
		});
		let closedWhileHeld: boolean;
		try {
			writer.appendSync?.('{"marker":true}\n', { receipt: write });
			if (!reentrant) close();
			await entered.promise;
			await Bun.sleep(20);
			closedWhileHeld = closed;
		} finally {
			release.resolve();
			await closing;
			hold.mockRestore();
		}

		expect(closedWhileHeld).toBe(false);
		// No drain: the close itself returned only once the append landed.
		expect(redis.strings.get(key)).toBe(`${FIRST}{"marker":true}\n`);
	});
});
