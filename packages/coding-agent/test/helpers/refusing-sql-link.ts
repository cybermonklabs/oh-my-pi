/**
 * One SQL store's connections to its server, for the tests of a store that refuses writes for a time: what they refuse
 * is set from outside, and the bytes of every statement that reaches them and of every answer are counted.
 */
import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { reserveWrapped } from "../session/sql-session-lease-fixture";
import { byteSize } from "./longest-value";

/**
 * `down`: no connection is made. `closed`: every statement ends its connection. `readOnly` and `full`: reads are
 * answered and every write is refused. PostgreSQL alone: `readOnlyDefault`, whose connections start with a real
 * read-only default, and `recovering`, a standby, which refuses to open a read-write transaction.
 */
export type LinkRefusal = "down" | "closed" | "readOnly" | "readOnlyDefault" | "recovering" | "full";

const WRITES = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b|\bFOR (?:SHARE|UPDATE)\b/i;

const SERVER_ERROR = "ERR_POSTGRES_SERVER_ERROR";
const REFUSALS: Record<
	Exclude<LinkRefusal, "readOnlyDefault">,
	Record<SqlSessionStorageAdapter, { code: string; errno?: string }>
> = {
	down: {
		postgres: { code: "ERR_POSTGRES_CONNECTION_REFUSED" },
		mysql: { code: "ERR_MYSQL_CONNECTION_REFUSED" },
		sqlite: { code: "ERR_POSTGRES_CONNECTION_REFUSED" },
	},
	closed: {
		postgres: { code: "ERR_POSTGRES_CONNECTION_CLOSED" },
		mysql: { code: "ERR_MYSQL_CONNECTION_CLOSED" },
		sqlite: { code: "ERR_POSTGRES_CONNECTION_CLOSED" },
	},
	readOnly: {
		postgres: { code: SERVER_ERROR, errno: "25006" },
		mysql: { code: SERVER_ERROR, errno: "25006" },
		sqlite: { code: "SQLITE_READONLY" },
	},
	recovering: {
		postgres: { code: SERVER_ERROR, errno: "0A000" },
		mysql: { code: SERVER_ERROR, errno: "0A000" },
		sqlite: { code: SERVER_ERROR, errno: "0A000" },
	},
	full: {
		postgres: { code: SERVER_ERROR, errno: "53100" },
		mysql: { code: SERVER_ERROR, errno: "53100" },
		sqlite: { code: "SQLITE_FULL" },
	},
};

/** The bytes of every string and buffer in a statement's values or its answer. */
function bytesIn(value: unknown): number {
	if (Array.isArray(value)) return value.reduce((bytes: number, item) => bytes + bytesIn(item), 0);
	if (typeof value !== "object" || value === null || value instanceof Uint8Array) return byteSize(value);
	return Object.values(value).reduce((bytes: number, item) => bytes + bytesIn(item), 0);
}

export class RefusingLink {
	refusal: LinkRefusal | undefined;
	/** The link closes once it was sent this many more bytes. */
	closesAfter: number | undefined;
	sent = 0;
	answered = 0;
	readonly #adapter: SqlSessionStorageAdapter;
	readonly #openReadOnly: (() => SqlSessionStorageClient) | undefined;
	#readOnly: SqlSessionStorageClient | undefined;

	/** `adapter` is the client's own `options.adapter`; `openReadOnly` opens the client of `readOnlyDefault`. */
	constructor(adapter: string | undefined, openReadOnly?: () => SqlSessionStorageClient) {
		this.#adapter =
			adapter === "sqlite" ? "sqlite" : adapter === "mysql" || adapter === "mariadb" ? "mysql" : "postgres";
		this.#openReadOnly = openReadOnly;
	}

	/** The bytes sent and answered since the last call. */
	take(): { sent: number; answered: number } {
		const { sent, answered } = this;
		this.sent = 0;
		this.answered = 0;
		return { sent, answered };
	}

	readonly wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
		const reserved = reserveWrapped(client, connection => this.#watch(connection)).reserve;
		return {
			options: client.options,
			unsafe: this.#watch(client).unsafe,
			transaction: async callback => {
				this.#connect();
				await client.transaction(transaction => callback(this.#watch(transaction)));
			},
			end: async () => {
				await client.end?.();
				await this.#readOnly?.end?.();
			},
			...(reserved && {
				reserve: async () => {
					this.#connect();
					if (this.refusal !== "readOnlyDefault") return reserved();
					this.#readOnly ??= this.#openReadOnly?.();
					const { reserve } = this.#readOnly ? reserveWrapped(this.#readOnly, each => this.#watch(each)) : {};
					if (!reserve) throw new Error("the link has no read-only client");
					return reserve();
				},
			}),
		};
	};

	#connect(): void {
		if (this.refusal === "down") throw this.#error("down");
	}

	#error(refusal: Exclude<LinkRefusal, "readOnlyDefault">): Error {
		return Object.assign(new Error(`the store is ${refusal}`), REFUSALS[refusal][this.#adapter]);
	}

	#watch(executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				this.#connect();
				const bytes = bytesIn(values);
				this.sent += bytes;
				if (this.closesAfter !== undefined) {
					this.closesAfter -= bytes;
					if (this.closesAfter < 0) {
						this.closesAfter = undefined;
						this.refusal = "closed";
					}
				}
				const { refusal } = this;
				// The server rolls back the transaction of a connection that ends; SQLite has only this statement for it.
				if (refusal === "closed" && query !== "ROLLBACK") throw this.#error(refusal);
				if (refusal === "recovering" && /\bREAD WRITE\b/.test(query)) throw this.#error(refusal);
				if ((refusal === "readOnly" || refusal === "full") && WRITES.test(query)) throw this.#error(refusal);
				const answer = await executor.unsafe(query, values);
				this.answered += bytesIn(answer);
				return answer;
			},
		};
	}
}
