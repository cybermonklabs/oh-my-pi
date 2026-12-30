/**
 * A MySQL claim reads its reserved connection's server thread first, so that the reply bound can end that thread
 * with `KILL CONNECTION` once it gives up. The id is a statement's whole-number column, read as every such column
 * is: an answer that is not a whole number refuses the claim before it sends a lease statement. Read as the number
 * it begins with, `"3 bytes"` would be thread 3, and a give-up would kill a thread the claim never ran on.
 */
import { expect, it, spyOn } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { FILE, HEADER, ID } from "./sql-lease-commit-gate";
import { openLeaseDb, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

const mysql = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
const COLUMN = "claim.connection_id";

for (const mode of ["control", "text"] as const) {
	const name =
		mode === "control"
			? "control: a claim whose thread id is a whole number claims the session"
			: "a claim whose thread id is not a whole number is refused before it sends a lease statement";
	it.skipIf(!mysql?.url)(
		`mysql: ${name}`,
		async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			let idReads = 0;
			let leaseStatements = 0;
			let kills = 0;
			const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
				options: client.options,
				unsafe: (sql, values) => {
					if (/^\s*KILL\b/i.test(sql)) kills++;
					return client.unsafe(sql, values);
				},
				transaction: work => client.transaction(work),
				async reserve() {
					const connection = await client.reserve?.();
					if (!connection) throw new Error("UNKNOWN: no reserved connection");
					const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
						if (/CONNECTION_ID\(\)/i.test(sql)) {
							idReads++;
							if (mode === "text") return [{ id: "3 bytes" }] as never;
						}
						if (sql.includes(db.leaseTable)) leaseStatements++;
						return connection.unsafe(sql, values);
					};
					return { unsafe, close: () => connection.close(), release: () => connection.release() };
				},
			});
			const storage = await db.open({ wrap });
			const logged: string[] = [];
			const spies = (["warn", "error", "info", "debug"] as const).map(level =>
				spyOn(logger, level).mockImplementation(((message: unknown, fields?: unknown) => {
					logged.push(`${String(message)} ${JSON.stringify(fields ?? {})}`);
				}) as never),
			);
			try {
				const closeLease = storage.claimSession?.(ID, FILE);
				if (!closeLease) throw new Error("UNKNOWN: no optimistic claim");
				const write = await storage.writeText(FILE, HEADER).then(
					() => "written",
					(error: Error) => error.message,
				);
				closeLease();
				await storage.drain();
				if (idReads === 0) throw new Error("UNKNOWN: the claim never read its connection's thread id");
				const rows = await db.leases(ID);
				const named = write.includes(COLUMN) || logged.some(line => line.includes(COLUMN));
				const report = { written: write === "written", leaseStatements, kills, rows: rows.length, named };
				console.log("THREAD-ID", JSON.stringify({ mode, write: write.slice(0, 160), ...report }));
				if (mode === "control") {
					expect({ written: report.written, kills, named }).toEqual({ written: true, kills: 0, named: false });
					if (leaseStatements === 0) throw new Error("UNKNOWN: the control claim sent no lease statement");
				} else {
					expect(report).toEqual({ written: false, leaseStatements: 0, kills: 0, rows: 0, named: true });
				}
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		},
		30_000,
	);
}
