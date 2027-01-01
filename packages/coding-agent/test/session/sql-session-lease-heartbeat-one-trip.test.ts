import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { SqlSessionStorageResult } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	reserveWrapped,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const LEASE = { expiryMs: 60_000, heartbeatMs: 1000 };
const STALL_MS = 800;
const AGED_MS = 30_000;
const A = "01a2a555-9191-7000-8000-0000000000a1";
const B = "01a2a555-9191-7000-8000-0000000000b2";

function block(ms: number): void {
	const end = performance.now() + ms;
	while (performance.now() < end) {}
}

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-12-31T00-00-00-000Z_${id}.jsonl`);
}

async function leaseAge(db: LeaseDb, id: string): Promise<number> {
	const [row] = await db.leases(id);
	if (!row) throw new Error(`no lease row of ${id}`);
	return row.ageMs;
}

describe.skipIf(!URL_ENV || POSTGRES_TRANSACTION_POOLER)("a PostgreSQL heartbeat in a stalled process", () => {
	it("refreshes its lease when the client stalls after every answer", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const stalls = { armed: false, answers: 0, idleEnds: 0 };
		const storage = await db.open({
			lease: LEASE,
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({
					async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
						let answer: SqlSessionStorageResult;
						try {
							answer = await connection.unsafe(query, values);
						} catch (err) {
							if (typeof err === "object" && err !== null && "errno" in err && err.errno === "25P03")
								stalls.idleEnds++;
							throw err;
						}
						if (stalls.armed) {
							stalls.answers++;
							block(STALL_MS);
						}
						return answer;
					},
				})),
			}),
		});
		const file = sessionFile(db, A);
		const release = await storage.acquireSessionClaim?.(A, file);
		expect(release).toBeFunction();
		await storage.writeText(file, transcript(A, "held"));
		await db.ageLease(A, AGED_MS);
		expect(await leaseAge(db, A)).toBeGreaterThanOrEqual(AGED_MS);
		stalls.armed = true;
		try {
			await until(async () => (await leaseAge(db, A)) < AGED_MS / 2, 10_000, { what: "a heartbeat to land" });
		} finally {
			stalls.armed = false;
		}
		expect(stalls.answers).toBeGreaterThan(0);
		expect(stalls.idleEnds).toBe(0);
		expect(storage.sessionClaimLost?.(A)).toBe(false);
		release?.();
	}, 60_000);

	it("refreshes the store's other leases while a write of one session holds its fence", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		let gated: GatedClient | undefined;
		const storage = await db.open({
			lease: LEASE,
			wrap: client => {
				gated = gatedClient(client, new RegExp(`session_id = '${A}' AND holder = '[0-9a-f]{32}' FOR KEY SHARE`));
				return gated.client;
			},
		});
		const control = gated;
		if (!control) throw new Error("the store opened no client");
		const fileA = sessionFile(db, A);
		const fileB = sessionFile(db, B);
		const releaseA = await storage.acquireSessionClaim?.(A, fileA);
		const releaseB = await storage.acquireSessionClaim?.(B, fileB);
		expect(releaseA).toBeFunction();
		expect(releaseB).toBeFunction();
		await storage.writeText(fileA, transcript(A, "a"));
		await storage.writeText(fileB, transcript(B, "b"));
		const writer = storage.openWriter(fileA);
		const line = `${JSON.stringify({ type: "custom", id: "stalled" })}\n`;
		control.close();
		const appended = writer.append(line);
		try {
			await control.paused();
			await db.ageLease(B, AGED_MS);
			expect(await leaseAge(db, B)).toBeGreaterThanOrEqual(AGED_MS);
			await until(async () => (await leaseAge(db, B)) < AGED_MS / 2, 10_000, {
				what: "B's heartbeat while A's write holds its fence",
			});
		} finally {
			control.open();
		}
		await appended;
		await writer.close();
		expect(storage.sessionClaimLost?.(A)).toBe(false);
		expect(storage.sessionClaimLost?.(B)).toBe(false);
		expect((await db.row(fileA))?.content).toBe(transcript(A, "a") + line);
		releaseA?.();
		releaseB?.();
	}, 60_000);
});
