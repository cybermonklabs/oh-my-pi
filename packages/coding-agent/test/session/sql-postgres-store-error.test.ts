/**
 * How the store's PostgreSQL client reports a connection the server ended with a `FATAL`, against a fake server
 * that speaks just enough of the protocol to send one where a test puts it. No database is needed.
 *
 * postgres.js keeps a `FATAL` that arrives with no statement in flight as the `cause` of the `CONNECTION_CLOSED`
 * later statements get; Bun's SQL gave those statements the server's error itself (SQLSTATE in `errno`), and the
 * store retries a transaction the server ended for idleness (25P03) on that SQLSTATE alone. A `FATAL` in answer to
 * a statement that ends a transaction leaves whether it committed unknown, which postgres.js marks on the
 * connection (`uncertain`): the client reports that as a closed connection, as one that closed with no error,
 * unless the SQLSTATE is 25P03, which the server sends only to a transaction that waits for its client.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { PostgresStoreClient, storeError } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import postgres from "postgres";
import { type Answer, type Fatal, type FakePostgres, fakePostgres } from "../helpers/fake-postgres";

const IDLE_ENDED: Fatal = { sqlstate: "25P03", text: "terminating connection due to idle-in-transaction timeout" };
const TERMINATED: Fatal = { sqlstate: "57P01", text: "terminating connection due to administrator command" };

/** Answers `BEGIN` and `UPDATE …` as a server does, and `COMMIT` as `commit` says (postgres.js's own `begin` sends them in lower case). */
function transactionAnswers(commit: Answer): (query: string) => Answer {
	return query => {
		const statement = query.trim().toUpperCase();
		if (statement === "BEGIN") return { tag: "BEGIN", status: "T" };
		if (statement === "COMMIT") return commit;
		if (statement.startsWith("UPDATE")) return { tag: "UPDATE 1", status: "T" };
		return { fatal: { sqlstate: "XX000", text: `the fake server has no answer for ${query}` } };
	};
}

/** The error `promise` rejects with; fails when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(error: unknown) => error,
	);
}

/** The fields of an error the store reads, and those of its `cause`. */
function shape(error: unknown): Record<string, unknown> {
	if (!(error instanceof Error)) return { value: error };
	return {
		code: "code" in error ? error.code : undefined,
		errno: "errno" in error ? error.errno : undefined,
		severity: "severity" in error ? error.severity : undefined,
		...(error.cause === undefined ? {} : { cause: shape(error.cause) }),
	};
}

/** postgres.js's mark on the connection `query` ran on (see the client's `closeUncertain`). */
function uncertainMark(query: object): unknown {
	const connection = "connection" in query ? query.connection : undefined;
	return typeof connection === "object" && connection !== null && "uncertain" in connection
		? connection.uncertain
		: undefined;
}

describe("the SQL session store's PostgreSQL client, when the server ends a connection with a FATAL", () => {
	const cleanup: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	function serve(answer: (query: string) => Answer) {
		const fake = fakePostgres(answer);
		cleanup.push(() => fake.stop());
		return fake;
	}

	function storeClient(url: string): PostgresStoreClient {
		const client = new PostgresStoreClient(url, { max: 1, idleTimeoutSeconds: 1 });
		cleanup.push(() => client.end());
		return client;
	}

	/** postgres.js itself, and a promise of its connection's close, which it reports after the socket closed. */
	function driver(url: string): { sql: postgres.Sql; closed: Promise<void> } {
		const closed = Promise.withResolvers<void>();
		const sql = postgres(url, { max: 1, fetch_types: false, onnotice: () => {}, onclose: () => closed.resolve() });
		cleanup.push(() => sql.end({ timeout: 0 }));
		return { sql, closed: closed.promise };
	}

	describe("postgres.js 4.4.0, as the client reads it", () => {
		it("keeps a FATAL sent with no statement in flight as the cause of the closed connection the next statement gets", async () => {
			const fake = serve(transactionAnswers({ tag: "COMMIT", status: "I" }));
			const { sql, closed } = driver(fake.url);
			const reserved = await sql.reserve();
			await reserved.unsafe("BEGIN");
			await fake.endIdle(IDLE_ENDED);
			await closed;
			const query = reserved.unsafe("UPDATE t SET x = 1");
			const error = await rejection(query);
			expect(shape(error)).toEqual({
				code: "CONNECTION_CLOSED",
				errno: "CONNECTION_CLOSED",
				severity: undefined,
				cause: { code: "25P03", errno: undefined, severity: "FATAL" },
			});
			// The statement never reached a connection, so names none: the client reads the reservation's earlier one.
			expect("connection" in query && query.connection).toBeUndefined();
		});

		it("marks the connection uncertain when a FATAL answers COMMIT, and rejects the COMMIT with the FATAL itself", async () => {
			const fake = serve(transactionAnswers({ fatal: TERMINATED }));
			const reserved = await driver(fake.url).sql.reserve();
			await reserved.unsafe("BEGIN");
			const commit = reserved.unsafe("COMMIT");
			const error = await rejection(commit);
			expect(shape(error)).toEqual({ code: "57P01", errno: undefined, severity: "FATAL" });
			expect(uncertainMark(commit)).toBe(true);
		});

		it("does not mark the connection uncertain when a FATAL answers a statement that ends no transaction", async () => {
			const fake = serve(query => (query === "BEGIN" ? { tag: "BEGIN", status: "T" } : { fatal: TERMINATED }));
			const reserved = await driver(fake.url).sql.reserve();
			await reserved.unsafe("BEGIN");
			const update = reserved.unsafe("UPDATE t SET x = 1");
			expect(shape(await rejection(update))).toEqual({ code: "57P01", errno: undefined, severity: "FATAL" });
			expect(uncertainMark(update)).toBe(false);
		});
	});

	describe("storeError", () => {
		/** The errors postgres.js gave the statements above: a FATAL with no statement in flight, and one in answer. */
		async function driverErrors() {
			const idle = serve(transactionAnswers({ tag: "COMMIT", status: "I" }));
			const idleDriver = driver(idle.url);
			const reserved = await idleDriver.sql.reserve();
			await reserved.unsafe("BEGIN");
			await idle.endIdle(TERMINATED);
			await idleDriver.closed;
			const closedOnFatal = await rejection(reserved.unsafe("UPDATE t SET x = 1"));
			const cut = serve(transactionAnswers("cut"));
			const cutReserved = await driver(cut.url).sql.reserve();
			await cutReserved.unsafe("BEGIN");
			const closedQuietly = await rejection(cutReserved.unsafe("COMMIT"));
			const answered = serve(transactionAnswers({ fatal: TERMINATED }));
			const answeredReserved = await driver(answered.url).sql.reserve();
			await answeredReserved.unsafe("BEGIN");
			const fatalAnswer = await rejection(answeredReserved.unsafe("COMMIT"));
			return { closedOnFatal, closedQuietly, fatalAnswer };
		}

		it("gives a closed connection whose cause is a FATAL that FATAL in Bun's shape, unless the close is uncertain or not known", async () => {
			const { closedOnFatal } = await driverErrors();
			expect(shape(storeError(closedOnFatal, false))).toEqual({
				code: "ERR_POSTGRES_SERVER_ERROR",
				errno: "57P01",
				severity: "FATAL",
			});
			for (const uncertain of [true, undefined]) {
				expect(shape(storeError(closedOnFatal, uncertain))).toMatchObject({
					code: "ERR_POSTGRES_CONNECTION_CLOSED",
					errno: undefined,
					cause: { code: "CONNECTION_CLOSED", cause: { severity: "FATAL" } },
				});
			}
		});

		it("gives a closed connection whose cause is a 25P03 that 25P03, uncertain or not", async () => {
			const fake = serve(transactionAnswers({ tag: "COMMIT", status: "I" }));
			const { sql, closed: driverClosed } = driver(fake.url);
			const reserved = await sql.reserve();
			await reserved.unsafe("BEGIN");
			await fake.endIdle(IDLE_ENDED);
			await driverClosed;
			const closed = await rejection(reserved.unsafe("UPDATE t SET x = 1"));
			for (const uncertain of [false, true, undefined]) {
				expect(shape(storeError(closed, uncertain))).toEqual({
					code: "ERR_POSTGRES_SERVER_ERROR",
					errno: "25P03",
					severity: "FATAL",
				});
			}
		});

		it("leaves a connection that closed with no server error closed, uncertain or not", async () => {
			const { closedQuietly } = await driverErrors();
			for (const uncertain of [false, true, undefined]) {
				const mapped = storeError(closedQuietly, uncertain);
				expect(shape(mapped)).toMatchObject({ code: "ERR_POSTGRES_CONNECTION_CLOSED", errno: undefined });
				expect((mapped as Error).cause).toBe(closedQuietly);
			}
		});

		it("reports a FATAL in answer to COMMIT on an uncertain connection as a closed connection, the FATAL as its cause", async () => {
			const { fatalAnswer } = await driverErrors();
			expect(shape(storeError(fatalAnswer, true))).toEqual({
				code: "ERR_POSTGRES_CONNECTION_CLOSED",
				errno: undefined,
				severity: undefined,
				cause: { code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P01", severity: "FATAL" },
			});
			for (const uncertain of [false, undefined]) {
				expect(shape(storeError(fatalAnswer, uncertain))).toEqual({
					code: "ERR_POSTGRES_SERVER_ERROR",
					errno: "57P01",
					severity: "FATAL",
				});
			}
		});
	});

	describe("PostgresStoreClient", () => {
		/**
		 * End `fake`'s connection, which `client` holds reserved, with `error`, and wait until the client has read
		 * the close: its pool, of one connection, opens another only then.
		 */
		async function endIdle(client: PostgresStoreClient, fake: FakePostgres, error: Fatal) {
			await fake.endIdle(error);
			void client.unsafe("BEGIN").catch(() => undefined);
			await fake.opened(2);
		}

		it("gives the statement after an idle transaction's end the server's 25P03, as Bun's SQL does", async () => {
			const fake = serve(transactionAnswers({ tag: "COMMIT", status: "I" }));
			const client = storeClient(fake.url);
			const reserved = await client.reserve();
			await reserved.unsafe("BEGIN");
			await endIdle(client, fake, IDLE_ENDED);
			expect(shape(await rejection(reserved.unsafe("UPDATE t SET x = 1")))).toEqual({
				code: "ERR_POSTGRES_SERVER_ERROR",
				errno: "25P03",
				severity: "FATAL",
			});
		});

		it("gives the statement after a backend terminated while idle that FATAL", async () => {
			const fake = serve(transactionAnswers({ tag: "COMMIT", status: "I" }));
			const client = storeClient(fake.url);
			const reserved = await client.reserve();
			await reserved.unsafe("BEGIN");
			await endIdle(client, fake, TERMINATED);
			expect(shape(await rejection(reserved.unsafe("UPDATE t SET x = 1")))).toEqual({
				code: "ERR_POSTGRES_SERVER_ERROR",
				errno: "57P01",
				severity: "FATAL",
			});
		});

		it("reports a COMMIT a FATAL other than 25P03 answers as a closed connection: whether it committed is unknown", async () => {
			const fake = serve(transactionAnswers({ fatal: TERMINATED }));
			const reserved = await storeClient(fake.url).reserve();
			await reserved.unsafe("BEGIN");
			expect(shape(await rejection(reserved.unsafe("COMMIT")))).toEqual({
				code: "ERR_POSTGRES_CONNECTION_CLOSED",
				errno: undefined,
				severity: undefined,
				cause: { code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P01", severity: "FATAL" },
			});
			// The statements after it on that connection are refused as closed, not given the FATAL.
			expect(shape(await rejection(reserved.unsafe("UPDATE t SET x = 1")))).toMatchObject({
				code: "ERR_POSTGRES_CONNECTION_CLOSED",
				errno: undefined,
			});
		});

		it("gives a COMMIT a 25P03 answers that 25P03: nothing of the transaction committed", async () => {
			const fake = serve(transactionAnswers({ fatal: IDLE_ENDED }));
			const reserved = await storeClient(fake.url).reserve();
			await reserved.unsafe("BEGIN");
			expect(shape(await rejection(reserved.unsafe("COMMIT")))).toEqual({
				code: "ERR_POSTGRES_SERVER_ERROR",
				errno: "25P03",
				severity: "FATAL",
			});
		});

		it("reports a COMMIT whose connection closes with no answer as a closed connection", async () => {
			const fake = serve(transactionAnswers("cut"));
			const reserved = await storeClient(fake.url).reserve();
			await reserved.unsafe("BEGIN");
			expect(shape(await rejection(reserved.unsafe("COMMIT")))).toMatchObject({
				code: "ERR_POSTGRES_CONNECTION_CLOSED",
				errno: undefined,
				cause: { code: "CONNECTION_CLOSED" },
			});
		});

		it("gives a statement that ends no transaction the FATAL that answers it", async () => {
			const fake = serve(query => (query === "BEGIN" ? { tag: "BEGIN", status: "T" } : { fatal: TERMINATED }));
			const reserved = await storeClient(fake.url).reserve();
			await reserved.unsafe("BEGIN");
			expect(shape(await rejection(reserved.unsafe("UPDATE t SET x = 1")))).toEqual({
				code: "ERR_POSTGRES_SERVER_ERROR",
				errno: "57P01",
				severity: "FATAL",
			});
		});

		it("reports a transaction whose COMMIT a FATAL other than 25P03 answers as a closed connection", async () => {
			const fake = serve(transactionAnswers({ fatal: TERMINATED }));
			const client = storeClient(fake.url);
			const error = await rejection(
				client.transaction(async transaction => {
					await transaction.unsafe("UPDATE t SET x = 1");
				}),
			);
			expect(fake.queries.map(query => query.trim().toUpperCase())).toEqual([
				"BEGIN",
				"UPDATE T SET X = 1",
				"COMMIT",
			]);
			expect(shape(error)).toMatchObject({ code: "ERR_POSTGRES_CONNECTION_CLOSED", errno: undefined });
		});
	});
});
