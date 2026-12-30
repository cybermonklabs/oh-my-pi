/**
 * The statements that lock a SQL session's parts by the session's path lock, on MySQL, no other session's row or
 * part. Parts of the path that were deleted and that InnoDB has not purged yet stay in the parts key, where InnoDB's
 * estimate of the key's rows counts them and its estimate of the table's rows does not. MySQL then planned a read of
 * those parts as a read of the whole parts table, which at REPEATABLE READ locks every session's parts until the
 * transaction ends:
 * - a rename's move of the session's parts (`UPDATE … SET path = … WHERE path = …`), after a rewrite deleted them;
 * - a staged write's locking read of its staging parts at the swap (`SELECT … WHERE path = … FOR UPDATE`), after a
 *   rename or delete of the session deleted them.
 */
import { expect, it } from "bun:test";
import { SQL } from "bun";
import { afterStatements, atLevel, heldRows, holdPurge, rowAndParts } from "./sql-lock-scope-fixture";
import { type GatedClient, gatedClient, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const ID = "01a1f600-0000-7000-8000-00000000000a";
const SRC = `/sessions/p/2026-12-05T00-00-00-001Z_${ID}.jsonl`;
const DST = `/sessions/r/2026-12-05T00-00-00-001Z_${ID}.jsonl`;
// A session just before the renamed one, one just after it, and one just after the destination.
const OTHERS = [
	`/sessions/p/2026-12-05T00-00-00-000Z_${ID}.jsonl`,
	`/sessions/p/2026-12-05T00-00-00-002Z_${ID}.jsonl`,
	`/sessions/r/2026-12-05T00-00-00-002Z_${ID}.jsonl`,
];
/** Each staged part holds at most this many bytes (the store's PART_BYTES). */
const PART_BYTES = 1024 * 1024;

for (const { shape, rewritten } of [
	{ shape: "when the renamed session has no deleted parts", rewritten: 0 },
	{ shape: "while the renamed session's deleted parts crowd its key", rewritten: 200 },
]) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a rename locks no other session's row or part ${shape}, on mysql`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
			let gate: GatedClient | undefined;
			const store = await db.open({
				claims: false,
				wrap: client => {
					// Held when the rename reads the references it moves: its session and parts statements have all run.
					gate = gatedClient(atLevel(client, "REPEATABLE READ"), /^SELECT sha256, path FROM /);
					return gate.client;
				},
			});
			for (const file of [SRC, ...OTHERS]) {
				await store.writeText(file, transcript(ID, file));
				const writer = store.openWriter(file);
				// One part per append.
				for (let n = 0; n < (file === SRC ? rewritten : 1); n++) await writer.append(`tail ${n}\n`);
				await writer.close();
			}
			await store.drain();
			const release = await holdPurge(db.dsn);
			const probe = new SQL(db.dsn);
			try {
				// The rewrite deletes the parts of every earlier append; one more append gives the rename a part.
				if (rewritten) await store.writeText(SRC, transcript(ID, SRC));
				const writer = store.openWriter(SRC);
				await writer.append("last\n");
				await writer.close();
				await store.drain();
				gate!.close();
				const renaming = store.rename(SRC, DST);
				let held: Record<string, boolean>;
				try {
					await gate!.paused();
					held = await heldRows(probe, db.table, [
						[db.table, DST],
						...OTHERS.flatMap(path => rowAndParts(db.table, path)),
					]);
				} finally {
					gate!.open();
				}
				await renaming;
				console.log("RENAME_LOCK_SCOPE", shape, JSON.stringify(held));
				// The rename holds its own session's row (the gate holds its transaction open), and no other session's.
				expect(held).toEqual({
					[`session ${DST}`]: true,
					...Object.fromEntries(
						OTHERS.flatMap(path => [
							[`session ${path}`, false],
							[`_parts ${path}`, false],
						]),
					),
				});
			} finally {
				await release();
				await probe.close();
			}
			expect((await db.paths()).sort()).toEqual([DST, ...OTHERS].sort());
			// Both shapes end with the transcript and one appended line.
			expect((await db.row(DST))?.content).toBe(`${transcript(ID, SRC)}last\n`);
		},
		60_000,
	);
}

for (const { shape, deleted } of [
	{ shape: "when its staged parts are all there", deleted: false },
	{ shape: "after its staged parts were deleted", deleted: true },
]) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a staged write's swap locks no other session's row or part ${shape}, on mysql`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
			// The write's staging names: `<path>#staging-<epoch>-<id>`, all below `<path>#staging.`.
			const [low, high] = [`${SRC}#staging-`, `${SRC}#staging.`];
			let armed = false;
			let stagedAtSwap: number | undefined;
			let gate: GatedClient | undefined;
			const store = await db.open({
				claims: false,
				wrap: client => {
					const hooked = afterStatements(atLevel(client, "REPEATABLE READ"), async (query, values) => {
						// The swap's look for the path's stale staging sets, its statement before the read of the staged
						// parts: the write holds the session's row, and no part.
						if (!armed || !/^SELECT 1 AS found FROM \S+_parts WHERE path >= /.test(query) || values[0] !== low) {
							return;
						}
						armed = false;
						const range = `FROM ${db.table}_parts WHERE path >= @1 AND path < @2`;
						stagedAtSwap = Number((await db.sql(`SELECT count(*) AS n ${range}`, [low, high]))[0]?.n);
						// A rename or delete of the session between the staging and the swap deletes the staged parts
						// before the swap locks the session's row. This deletes them after that lock, from another
						// connection: the parts are in the same state when the swap reads them.
						if (deleted) await db.sql(`DELETE ${range}`, [low, high]);
					});
					// Held right after the swap's locking read of the staged parts.
					gate = gatedClient(
						hooked,
						/^SELECT \S+ AS len FROM \S+_parts (?:FORCE INDEX \(PRIMARY\) )?WHERE path = /,
					);
					return gate.client;
				},
			});
			for (const file of [SRC, ...OTHERS]) await store.writeText(file, transcript(ID, file));
			for (const file of OTHERS) {
				// One part each.
				const writer = store.openWriter(file);
				await writer.append("tail\n");
				await writer.close();
			}
			await store.drain();
			// 48 staged parts and a short 49th, against three live parts of other sessions. Once they were deleted, MySQL
			// 8.4.11 read 25 of them through the key (`ref`), and with 29 read the whole table (`ALL`).
			const body = transcript(ID, "x".repeat(48 * PART_BYTES));
			const release = await holdPurge(db.dsn);
			const probe = new SQL(db.dsn);
			let outcome: string;
			try {
				armed = true;
				gate!.close();
				const writing = store.writeLinesAtomic(SRC, body.split(/(?<=\n)/));
				let held: Record<string, boolean>;
				try {
					await gate!.paused();
					held = await heldRows(probe, db.table, [
						[db.table, SRC],
						...OTHERS.flatMap(path => rowAndParts(db.table, path)),
					]);
				} finally {
					gate!.open();
				}
				outcome = await writing.then(
					() => "landed",
					(error: unknown) => (error instanceof Error ? error.name : String(error)),
				);
				console.log("SWAP_LOCK_SCOPE", shape, JSON.stringify({ stagedAtSwap, outcome, held }));
				expect(stagedAtSwap).toBe(Math.ceil(Buffer.byteLength(body) / PART_BYTES));
				// The swap holds its own session's row (the gate holds its transaction open), and no other session's.
				expect(held).toEqual({
					[`session ${SRC}`]: true,
					...Object.fromEntries(
						OTHERS.flatMap(path => [
							[`session ${path}`, false],
							[`_parts ${path}`, false],
						]),
					),
				});
			} finally {
				await release();
				await probe.close();
			}
			// With its staged parts gone, the swap finds their bytes short and leaves the session as it was.
			expect(outcome).toBe(deleted ? "SessionWriteConflictError" : "landed");
			expect((await db.row(SRC))?.content).toBe(deleted ? transcript(ID, SRC) : body);
		},
		60_000,
	);
}
