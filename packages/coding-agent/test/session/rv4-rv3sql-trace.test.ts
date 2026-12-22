import { expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";
// A missing URL fails these cases by name: Bun's SQL given none connects to PostgreSQL on localhost instead.
function mysqlUrl(): string {
	const url = process.env.OMP_TEST_SQL_MYSQL_URL;
	if (!url) throw new Error("OMP_TEST_SQL_MYSQL_URL is not set: these cases need a MySQL 8 or MariaDB server");
	return url;
}
const P = "/sessions/project/current.jsonl";
const A = "01a1f600-0000-7000-8000-00000000000a";
const B = "01a1f600-0000-7000-8000-00000000000b";
const header = (id: string) => `${JSON.stringify({ type: "session", id })}\n`;
for (const isolation of ["READ COMMITTED", "REPEATABLE READ"]) {
	it(`a stale path delete preserves a newly written file and its row at ${isolation}`, async () => {
		await using db = await openLeaseDb("mysql", mysqlUrl());
		const [before] = await db.sql("SELECT @@global.transaction_isolation AS level");
		await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${isolation}`);
		try {
			const writer = await db.open({ claims: false });
			let armed = false;
			let fired = false;
			const deleter = await db.open({
				claims: false,
				wrap: (client: SqlSessionStorageClient) => {
					const wrap = (tx: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
						async unsafe(query, values) {
							// A delete looks at the parts of only the paths whose session rows it locked, so its first parts look
							// here is the one of P's staging set (`WHERE path >= ...`), at the same point after its locks.
							if (armed && query.startsWith(`SELECT 1 AS found FROM ${db.table}_parts WHERE path `)) {
								armed = false;
								fired = true;
								console.log("HOOK_AT", isolation, query.slice(0, 140));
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
		} finally {
			await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${String(before.level).replaceAll("-", " ")}`);
		}
	});
}
