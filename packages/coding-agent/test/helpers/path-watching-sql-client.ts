/**
 * SQLite behind the client interface the SQL store drives, watching one session path: it records each
 * read statement that names the path, and holds each write statement that names it while `holdWrites()`
 * is in force, until `releaseWrites()`. On SQLite the store sends every statement, its own `BEGIN` and
 * `COMMIT` included, through `unsafe()` (see `SqlSessionStorageClient`), so every statement is seen.
 */
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { SQL } from "bun";

export class PathWatchingSqlClient implements SqlSessionStorageClient {
	readonly options: SqlSessionStorageClient["options"];
	/** The read statements that named the watched path, in order. */
	readonly reads: string[] = [];
	/** Write statements that named the watched path and reached the database. */
	writesStored = 0;
	/** Write statements that named the watched path and wait for `releaseWrites()` now. */
	held = 0;
	/** While set, every write statement that names the watched path fails with it. */
	#failure: Error | undefined;
	readonly #client: InstanceType<typeof SQL>;
	readonly #watched: string;
	#hold: PromiseWithResolvers<void> | undefined;
	#held: PromiseWithResolvers<void> = Promise.withResolvers<void>();

	constructor(client: InstanceType<typeof SQL>, watched: string) {
		this.#client = client;
		this.#watched = watched;
		this.options = client.options;
	}

	/**
	 * Hold every later write statement that names the watched path until {@link releaseWrites}. Resolves once
	 * such a statement is held.
	 */
	holdWrites(): Promise<void> {
		if (!this.#hold) {
			this.#hold = Promise.withResolvers<void>();
			this.#held = Promise.withResolvers<void>();
		}
		return this.#held.promise;
	}

	/** Fail every later write statement that names the watched path with `error`; `undefined` lets them through. */
	failWrites(error: Error | undefined): void {
		this.#failure = error;
	}

	/** Let the held write statements, and every later one, through. */
	releaseWrites(): void {
		this.#hold?.resolve();
		this.#hold = undefined;
	}

	unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
		return this.#watch(query, values, this.#client);
	}

	async transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> {
		await this.#client.transaction(transaction =>
			callback({ unsafe: (query, values) => this.#watch(query, values, transaction) }),
		);
	}

	/** Send `query` on `to`, recording a read of the watched path and holding a write of it. */
	async #watch(
		query: string,
		values: unknown[] | undefined,
		to: SqlSessionStorageTransaction,
	): Promise<SqlSessionStorageResult> {
		const names = values?.some(value => value === this.#watched) === true;
		if (names && /^\s*(SELECT|WITH)\b/i.test(query)) this.reads.push(query);
		if (!names || !/^\s*(INSERT|UPDATE|DELETE)\b/i.test(query)) return await to.unsafe(query, values);
		const hold = this.#hold;
		if (hold) {
			this.held++;
			this.#held.resolve();
			try {
				await hold.promise;
			} finally {
				this.held--;
			}
		}
		if (this.#failure) throw this.#failure;
		const result = await to.unsafe(query, values);
		this.writesStored++;
		return result;
	}

	async end(): Promise<void> {
		await this.#client.end();
	}
}
