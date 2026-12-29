import { expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { mysqlIsolationReads, type MySqlTestIsolation } from "../helpers/sql-session-storage";
import { openLeaseDb, reserveWrapped, serverUrl } from "./sql-session-lease-fixture";
const URL = serverUrl(process.env.OMP_TEST_SQL_MYSQL_URL);
const P = "/sessions/project/current.jsonl";
const A = "01a1f600-0000-7000-8000-00000000000a";
const B = "01a1f600-0000-7000-8000-00000000000b";
const header = (id: string) => `${JSON.stringify({ type: "session", id })}\n`;
for (const isolation of ["READ COMMITTED", "REPEATABLE READ"] satisfies MySqlTestIsolation[]) {
	it.skipIf(!URL)(`independent store transactions use ${isolation} on each reservation`, async () => {
		await using db = await openLeaseDb("mysql", URL!, { isolation });
		const clients: SqlSessionStorageClient[] = [];
		for (let n = 0; n < 2; n++) {
			await db.open({
				claims: false,
				wrap(client) {
					clients.push(client);
					return client;
				},
			});
		}
		for (const client of clients) {
			for (let attempt = 0; attempt < 2; attempt++) {
				expect(await mysqlIsolationReads(client, db.table)).toEqual([
					"before",
					isolation === "READ COMMITTED" ? "after" : "before",
				]);
			}
		}
	});
	it.skipIf(!URL)(`a stale path delete preserves a newly written file and its row at ${isolation}`, async () => {
		await using db = await openLeaseDb("mysql", URL!, { isolation });
		const writer = await db.open({ claims: false });
		let armed = false;
		let fired = false;
		const deleter = await db.open({
			claims: false,
			wrap: (client: SqlSessionStorageClient) => {
				const wrap = (tx: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						// This is the first parts read after locking P's session row, so the writer races
						// with the delete's staged path set rather than an earlier discovery read.
						if (armed && query.startsWith(`SELECT 1 AS found FROM ${db.table}_parts WHERE path `)) {
							armed = false;
							fired = true;
							await writer.writeText(P, header(B));
							await writer.drain();
						}
						return tx.unsafe(query, values);
					},
				});
				return {
					options: client.options,
					unsafe: wrap(client).unsafe,
					transaction: callback => client.transaction(tx => callback(wrap(tx))),
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, wrap),
				};
			},
		});
		await deleter.writeText(P, header(A));
		await writer.refresh();
		await writer.unlink(P);
		armed = true;
		await deleter.unlink(P);
		await deleter.drain();
		const stored = await db.row(P);
		const rows = await db.sql(`SELECT path, session_id FROM ${db.table}_ids`);
		console.log("STALE_DELETE", isolation, JSON.stringify({ fired, stored, rows }));
		expect(fired).toBe(true);
		expect(stored?.content).toBe(header(B));
		expect(rows).toEqual([{ path: P, session_id: B }]);
	});
}
