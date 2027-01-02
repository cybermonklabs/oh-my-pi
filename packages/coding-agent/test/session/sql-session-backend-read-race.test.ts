/**
 * A read a SQL store makes through its own backend, which another store on the
 * same database races with a full rewrite right after the first stored part
 * the read fetched: the session listing's line scan (`scanLines`), which finds
 * a first prompt or a reply the bounded head and tail windows miss, gives one
 * body's prompt and reply. (The read-back after a publish whose reply was lost
 * is gone: such a publish is settled by its request id, r6 sections 4 and 11.)
 *
 * Runs on SQLite always, and on PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { listSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { line, MiB, partRace, TIMESTAMP } from "./chunked-read-race";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const ID = "01a1f000-0000-7000-8000-0000000000f1";

/**
 * A session whose first prompt and reply sit past the 4 KiB head window,
 * behind a leading entry of 1.5 MiB (a memory recall), and before the 32 KiB
 * tail window: only a line scan finds them. Its second stored part holds them.
 */
function listedBody(fill: string): string[] {
	const pad = (id: string, bytes: number) =>
		line({ type: "custom", customType: "pad", id, parentId: null, timestamp: TIMESTAMP, data: fill.repeat(bytes) });
	return [
		line({ type: "session", version: 3, id: ID, timestamp: TIMESTAMP, cwd: "/project" }),
		pad("recall", MiB + MiB / 2),
		line({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: TIMESTAMP,
			message: { role: "user", content: `prompt ${fill}`, timestamp: 1 },
		}),
		line({
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: TIMESTAMP,
			message: {
				role: "assistant",
				content: [{ type: "text", text: `reply ${fill}` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test-model",
				stopReason: "stop",
				timestamp: 2,
			},
		}),
		pad("tail", 64 * 1024),
	];
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a SQL store's own read that another store's full rewrite races (${adapter})`, () => {
		it("lists one body's first prompt and reply when the line scan that finds them is raced", async () => {
			// If this regresses, the session picker shows a session another process is rewriting as
			// "(no messages)" with no reply, so it reads as empty and cannot be told apart from the others.
			await using db = await openLeaseDb(adapter, url ?? "");
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(dir, `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
			const holder = await db.open({ lease: STILL });
			await holder.writeLinesAtomic(file, listedBody("a"));
			await holder.drain();
			const race = partRace();
			const lister = await db.open({ lease: STILL, wrap: race.wrap });
			race.arm(async () => {
				await holder.writeLinesAtomic(file, listedBody("b"), { expectedSize: holder.statSync(file).size });
				await holder.drain();
			});

			const [listed] = await listSessions(dir, lister);

			expect(race.ran).toBe(true);
			expect([
				{ firstMessage: "prompt a", assistantTurns: 1 },
				{ firstMessage: "prompt b", assistantTurns: 1 },
			]).toContainEqual({
				firstMessage: listed?.firstMessage ?? "not listed",
				assistantTurns: listed?.assistantTurns ?? 0,
			});
		}, 120_000);
	});
}
