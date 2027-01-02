/**
 * MySQL and MariaDB compare the session table's key with PAD SPACE: `"x "` names the row `"x"` names. A drain of
 * `"x"` waits for a write of that row under either spelling, so a write held under `"x "` holds the drain of `"x"`
 * until it lands. The control holds a write under `"x"` itself.
 */
import { expect, it } from "bun:test";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { mustObserve } from "./sql-lease-commit-gate";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const mysqlUrl = LEASE_BACKENDS.find(({ adapter }) => adapter === "mysql")?.url;
const ID = Bun.randomUUIDv7();
const PATH = `/sessions/probe/2026-12-31T00-00-00-000Z_${ID}.jsonl`;
const HEADER = `${JSON.stringify({ type: "session", id: ID })}\n`;

for (const spelling of ["trailing space", "same spelling"] as const) {
	it.skipIf(!mysqlUrl)(
		`mysql: ${spelling === "same spelling" ? "control: " : ""}a drain of a path waits for a write held under the ${spelling} spelling`,
		async () => {
			await using db = await openLeaseDb("mysql", mysqlUrl ?? "");
			const target = spelling === "trailing space" ? `${PATH} ` : PATH;
			const held = Promise.withResolvers<void>();
			const go = Promise.withResolvers<void>();
			let armed = true;
			// Hold the first statement that writes under `target`, before it is sent.
			const hold = async (sql: string, values: readonly unknown[] | undefined): Promise<void> => {
				if (!armed || /^\s*SELECT\b/i.test(sql) || !values?.some(value => value === target)) return;
				armed = false;
				held.resolve();
				await go.promise;
			};
			const gated =
				(unsafe: SqlSessionStorageTransaction["unsafe"]): SqlSessionStorageTransaction["unsafe"] =>
				async (sql, values) => {
					await hold(sql, values);
					return unsafe(sql, values);
				};
			const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
				options: client.options,
				unsafe: gated((sql, values) => client.unsafe(sql, values)),
				end: () => client.end?.() ?? Promise.resolve(),
				transaction: work =>
					client.transaction(transaction =>
						work({ unsafe: gated((sql, values) => transaction.unsafe(sql, values)) }),
					),
				async reserve() {
					const connection = await client.reserve?.();
					if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
					return {
						unsafe: gated((sql, values) => connection.unsafe(sql, values)),
						release: () => connection.release(),
						close: () => connection.close(),
					};
				},
			});
			// The held write keeps one connection of the pool for the whole case, so the pool is one wider than deployed.
			const store = await db.open({ wrap, claims: false, poolMax: SESSION_SQL_POOL_MAX + 1 });
			const write = store.writeText(target, HEADER).then(
				() => "written",
				(error: Error) => error.message,
			);
			try {
				await mustObserve(held.promise, "the held write");
				const drain = store.drain(PATH).then(() => "drained");
				const early = await Promise.race([drain, Bun.sleep(300).then(() => "waiting")]);
				go.resolve();
				expect({ early, write: await write, drained: await drain }).toEqual({
					early: "waiting",
					write: "written",
					drained: "drained",
				});
			} finally {
				go.resolve();
				await write;
			}
		},
		20_000,
	);
}
