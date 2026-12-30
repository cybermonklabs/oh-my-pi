/**
 * `SqlSessionStorage.drain(path)` while another session's lease release is in flight: the drain of one session waits
 * for the releases of the claims that fenced its path, not for every release of the store. Runs against PostgreSQL
 * and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// The wait for the first drain is real: the store talks to a database server, which no fake timer reaches. The
// held delete is let go as soon as the case has read which drain settled, well inside the store's release bound.

const CLOSING = "01a1f000-0000-7000-8000-0000000000d1";
const READING = "01a1f000-0000-7000-8000-0000000000d2";

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a drain of one SQL session during another session's lease release (${adapter})`, () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		it("settles without that release, while the closing session's drain and a drain of the store wait for it", async () => {
			// If this regresses, a drain of one session waits for every lease release of the store. A session that
			// closes while its lease row's delete waits on the server then holds the flush, the open and the read of
			// every other session of the store, and with sessions closing one after another that wait need not end.
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const leaseDelete = new RegExp(
				`^DELETE FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `,
			);
			const store = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, leaseDelete, "before");
					return gate.client;
				},
			});
			if (!gate) throw new Error("the store's client was not gated");
			const closing = sessionFile(db, CLOSING);
			const reading = sessionFile(db, READING);
			const releaseClosing = await store.acquireSessionClaim?.(CLOSING, closing);
			const releaseReading = await store.acquireSessionClaim?.(READING, reading);
			expect([typeof releaseClosing, typeof releaseReading]).toEqual(["function", "function"]);
			await store.writeText(closing, transcript(CLOSING, "closing"));
			await store.writeText(reading, transcript(READING, "reading"));
			await store.drain();

			gate.close();
			releaseClosing?.();
			await gate.paused();
			const waits: Array<Record<string, unknown>> = [];
			const debug = logger.debug.bind(logger);
			vi.spyOn(logger, "debug").mockImplementation(((message: string, fields?: Record<string, unknown>) => {
				if (message === "Session store drain waits") waits.push(fields ?? {});
				return debug(message, fields);
			}) as never);
			// Started in this order, so a drain that waits for the closing session's release settles after the
			// closing session's own drain, never before it.
			const settled: string[] = [];
			const drains = [
				store.drain(closing).then(() => settled.push("closing")),
				store.drain(reading).then(() => settled.push("reading")),
				store.drain().then(() => settled.push("store")),
			];
			try {
				await until(() => settled.length > 0, 10_000, { what: "the first drain to settle" });
				expect(settled).toEqual(["reading"]);
			} finally {
				gate.open();
				await Promise.all(drains);
			}
			expect(settled.slice(1).sort()).toEqual(["closing", "store"]);
			// Each wait for a release said so, with the path it drains and what it waited for.
			expect(waits).toContainEqual(
				expect.objectContaining({ path: closing, waitsFor: "the lease release that covers this path" }),
			);
			expect(waits).toContainEqual(
				expect.objectContaining({ path: undefined, waitsFor: "every lease release of the store" }),
			);
			expect(
				waits.some(fields => fields.path === reading && String(fields.waitsFor).includes("lease release")),
			).toBe(false);
			// The held delete ran once let go: the closing session's lease row is gone, the reading session's kept.
			expect([(await db.leases(CLOSING)).length, (await db.leases(READING)).length]).toEqual([0, 1]);
			releaseReading?.();
		});

		it("a first flush after a read-only visit ignores a new holder's lease release", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const leaseDelete = new RegExp(
				`^DELETE FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `,
			);
			const store = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, leaseDelete, "before");
					return gate.client;
				},
			});
			if (!gate) throw new Error("the store's client was not gated");
			const former = sessionFile(db, CLOSING);
			const current = sessionFile(db, READING);
			const seedFormer = await store.acquireSessionClaim?.(CLOSING, former);
			const seedCurrent = await store.acquireSessionClaim?.(READING, current);
			expect([typeof seedFormer, typeof seedCurrent]).toEqual(["function", "function"]);
			await store.writeText(former, transcript(CLOSING, "former"));
			await store.writeText(current, transcript(READING, "current"));
			seedFormer?.();
			seedCurrent?.();
			await store.drain();

			const manager = await SessionManager.open(former, undefined, store, { initialCwd: db.dir.path() });
			await manager.setSessionFile(current);
			expect(manager.getSessionFile()).toBe(current);
			expect(await db.leases(CLOSING)).toHaveLength(0);
			const other = await store.acquireSessionClaim?.(CLOSING, former);
			expect(typeof other).toBe("function");
			gate.close();
			other?.();
			await gate.paused();

			await store.drain(current);
			expect(await db.leases(CLOSING)).toHaveLength(1);
			const waiting = Promise.withResolvers<string>();
			const debug = logger.debug.bind(logger);
			vi.spyOn(logger, "debug").mockImplementation((message: string, fields?: Record<string, unknown>) => {
				if (message === "Session store drain waits" && fields?.path === former) {
					waiting.resolve(String(fields.waitsFor));
				}
				debug(message, fields);
			});
			const flush = manager.flush();
			try {
				expect(await Promise.race([flush.then(() => "settled"), waiting.promise])).toBe("settled");
			} finally {
				gate.open();
				await flush;
				await manager.close();
			}
		});
	});
}
