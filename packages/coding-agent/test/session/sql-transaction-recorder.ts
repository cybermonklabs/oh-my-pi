/**
 * A client wrapper for the SQL session store tests that watch or fail a store's transactions: what each one
 * sent, and hooks before a statement, before a COMMIT and after one.
 */
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { byteSize, Longest } from "../helpers/longest-value";

/** One write transaction the store ran through the test's client. */
export interface TransactionRecord {
	readonly statements: string[];
	/** Every value bound to its statements, including the statement a hook failed. */
	readonly values: unknown[];
	committed: boolean;
}

/**
 * The store's client as the test sees it: each transaction recorded, the
 * longest statement text and bound value noted, and hooks that run before a
 * statement of a transaction (a throw fails it unsent), just before a
 * transaction's COMMIT (it stays open until the hook settles), and once its
 * COMMIT landed (a throw reports the COMMIT failed, as a connection lost right
 * after it would). On SQLite the store sends `BEGIN IMMEDIATE` and `COMMIT`
 * itself; on PostgreSQL it sends its opening (`BEGIN …`) and `COMMIT` on a
 * connection it reserves; on MySQL and MariaDB a journal write, and a fenced write on a client that reserves
 * connections, sends `START TRANSACTION` and `COMMIT` on a connection it reserves too, where a journal write's `COMMIT`
 * is handed over in the same synchronous step as its admission check, and `transaction()` sends them for other work.
 */
export class TestClient {
	readonly transactions: TransactionRecord[] = [];
	readonly longest = new Longest();
	/**
	 * Runs before the store reaches its server: a statement, a transaction or a reserved connection. A throw is a
	 * server that does not answer. A ROLLBACK passes, as it ends a transaction whose connection is already gone.
	 */
	beforeReach: (() => void) | undefined;
	beforeStatement: ((query: string, values: readonly unknown[]) => void) | undefined;
	beforeCommit: ((record: TransactionRecord) => Promise<void>) | undefined;
	afterCommit: ((record: TransactionRecord) => Promise<void>) | undefined;
	#sqliteOpen: TransactionRecord | undefined;

	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const note = (query: string, values: readonly unknown[]): void => {
			this.longest.note(byteSize(query), "the text of a statement");
			for (const value of values) this.longest.note(byteSize(value), "a value bound to a statement");
		};
		const inTransaction = async (
			executor: SqlSessionStorageTransaction,
			record: TransactionRecord,
			query: string,
			values: unknown[] | undefined,
		): Promise<SqlSessionStorageResult> => {
			note(query, values ?? []);
			record.statements.push(query);
			record.values.push(...(values ?? []));
			this.beforeStatement?.(query, values ?? []);
			return executor.unsafe(query, values);
		};
		const begin = (): TransactionRecord => {
			const record: TransactionRecord = { statements: [], values: [], committed: false };
			this.transactions.push(record);
			return record;
		};
		return {
			options: client.options,
			unsafe: async (query, values) => {
				if (query !== "ROLLBACK") this.beforeReach?.();
				const open = this.#sqliteOpen;
				if (query === "BEGIN IMMEDIATE") {
					this.#sqliteOpen = begin();
				} else if (open && query === "COMMIT") {
					await this.beforeCommit?.(open);
					const result = await client.unsafe(query, values);
					open.committed = true;
					this.#sqliteOpen = undefined;
					await this.afterCommit?.(open);
					return result;
				} else if (open && query === "ROLLBACK") {
					this.#sqliteOpen = undefined;
				} else if (open) {
					return inTransaction(client, open, query, values);
				}
				note(query, values ?? []);
				return client.unsafe(query, values);
			},
			transaction: async callback => {
				this.beforeReach?.();
				const record = begin();
				await client.transaction(async transaction => {
					await callback({ unsafe: (query, values) => inTransaction(transaction, record, query, values) });
					await this.beforeCommit?.(record);
				});
				record.committed = true;
				await this.afterCommit?.(record);
			},
			reserve: client.reserve ? () => this.#reserved(client, begin, note, inTransaction) : undefined,
			end: () => client.end?.() ?? Promise.resolve(),
		};
	}

	/** A connection of `client`'s, whose transactions, from the store's opening to its `COMMIT`, are recorded. */
	async #reserved(
		client: SqlSessionStorageClient,
		begin: () => TransactionRecord,
		note: (query: string, values: readonly unknown[]) => void,
		inTransaction: (
			executor: SqlSessionStorageTransaction,
			record: TransactionRecord,
			query: string,
			values: unknown[] | undefined,
		) => Promise<SqlSessionStorageResult>,
	): Promise<SqlSessionStorageReservedConnection> {
		this.beforeReach?.();
		const connection = await client.reserve!();
		let open: TransactionRecord | undefined;
		return {
			unsafe: async (query, values) => {
				if (query !== "ROLLBACK") this.beforeReach?.();
				if (/^\s*(?:BEGIN|START\s+TRANSACTION)\b/i.test(query)) {
					open = begin();
				} else if (open && query === "COMMIT") {
					const record = open;
					open = undefined;
					await this.beforeCommit?.(record);
					const result = await connection.unsafe(query, values);
					record.committed = true;
					await this.afterCommit?.(record);
					return result;
				} else if (open && query === "ROLLBACK") {
					open = undefined;
				} else if (open) {
					return inTransaction(connection, open, query, values);
				}
				note(query, values ?? []);
				return connection.unsafe(query, values);
			},
			release: () => connection.release(),
			close: () => connection.close(),
		};
	}
}
