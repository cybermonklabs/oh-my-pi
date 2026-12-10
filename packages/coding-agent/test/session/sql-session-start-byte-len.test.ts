/**
 * The start of a SQL session store that makes its own tables runs no scan for rows without a
 * `byte_len`: only the start that adds the column measures the rows it found, and a row given no length
 * afterwards is refused, naming its path, by full, sliced, batched-head, windowed and chunked reads. SQLite always; PostgreSQL
 * and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway databases.
 */
import { describe, expect, it } from "bun:test";
import { LEASE_BACKENDS, openLeaseDb, rejection, transcript } from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

const DIR = "/sessions/--project--";
const FILE = `${DIR}/2026-12-05T00-00-00-000Z_01a1f600-0000-7000-8000-0000000000b1.jsonl`;
const OTHER = `${DIR}/2026-12-05T00-00-01-000Z_01a1f600-0000-7000-8000-0000000000b2.jsonl`;

describe("the start of a SQL session store and rows without a length", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`runs no byte_len IS NULL statement at start, and refuses a row given no length later, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				await writer.writeText(FILE, transcript("01a1f600-0000-7000-8000-0000000000b1", "first"));
				await writer.writeText(OTHER, transcript("01a1f600-0000-7000-8000-0000000000b2", "second"));
				await writer.drain();

				// A start that makes its own tables, on a table whose every row has a length.
				const sent: SentStatement[] = [];
				const reader = await db.open({ claims: false, load: false, wrap: client => recordingClient(client, sent) });
				expect(sent.length).toBeGreaterThan(0);
				expect(sent.filter(statement => /byte_len\s+IS\s+NULL/i.test(statement.sql))).toEqual([]);

				await reader.load({ dirs: [DIR] });
				expect((await reader.readTextSlices(FILE, 64, 0))[0]).toContain('"type":"session"');
				// A row an older writer left without a length, after the start.
				await db.sql(`UPDATE ${db.table} SET byte_len = NULL WHERE path = @1`, [FILE]);
				for (const read of [
					() => reader.readText(FILE),
					() => reader.readTextSlices(FILE, 64, 64),
					() => reader.readTextHeads([OTHER, FILE], 64),
					() => reader.readTextFrom(FILE, 0, 16),
					async () => {
						for await (const _chunk of reader.readChunks(FILE)) {
							// Each chunk read only to reach the refusal.
						}
					},
					() => db.open({ claims: false }),
				]) {
					const error = await rejection(read());
					expect(error).toBeInstanceOf(Error);
					expect((error as Error).message).toContain(JSON.stringify(FILE));
					expect((error as Error).message).toContain("has no byte_len");
				}
				// The other session still reads.
				expect((await reader.readTextSlices(OTHER, 64, 0))[0]).toContain('"type":"session"');
				expect((await reader.readTextHeads([OTHER], 64)).get(OTHER)).toContain('"type":"session"');
			},
		);
	}
});
