/**
 * Preloaded into `omp session store-check` by sql-store-check.test.ts (`bun --preload`): appends to the file
 * `OMP_TEST_STORE_CHECK_READ_FILE` names one JSON line per statement that reads a lease with its read clock
 * (`… AS read_at`), holding the rows PostgreSQL answered as the store's client returned them. The test holds the
 * check's printed `lease` and `readAt` to those values exactly. It only observes: each call goes on to the client
 * unchanged and returns what the client returned.
 */
import * as fs from "node:fs";
import { PostgresStoreClient } from "../../src/session/sql-postgres-client";
import type { SqlSessionStorageResult } from "../../src/session/sql-session-storage";

const file = process.env.OMP_TEST_STORE_CHECK_READ_FILE;
if (!file) throw new Error("store-check-read-recorder: set OMP_TEST_STORE_CHECK_READ_FILE");
const recordTo = file;

/** Keep `rows` when `query` reads a lease with the database's read clock. */
function recorded(query: string, rows: SqlSessionStorageResult): SqlSessionStorageResult {
	if (/ AS read_at /.test(query)) fs.appendFileSync(recordTo, `${JSON.stringify([...rows])}\n`);
	return rows;
}

const { reserve, unsafe, transaction } = PostgresStoreClient.prototype;
PostgresStoreClient.prototype.unsafe = async function (query, values) {
	return recorded(query, await unsafe.call(this, query, values));
};
PostgresStoreClient.prototype.transaction = function (callback) {
	return transaction.call(this, tx =>
		callback({ unsafe: async (query, values) => recorded(query, await tx.unsafe(query, values)) }),
	);
};
PostgresStoreClient.prototype.reserve = async function () {
	const connection = await reserve.call(this);
	return { ...connection, unsafe: async (query, values) => recorded(query, await connection.unsafe(query, values)) };
};
