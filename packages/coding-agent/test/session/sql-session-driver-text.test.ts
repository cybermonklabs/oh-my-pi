/**
 * Where a database client's text goes once a SQL store is open: into no message, no printed error and no log
 * line, whichever store step met it, while the store keeps the client's codes, which its classifiers read,
 * and the client's own error under `driverError`, for whoever asks for it by name. Each row plants a
 * connection string, password and all, in the text a client rejects with — as a pooler that quotes the URL
 * it reconnected to does — and reads it back from `driverError`, so the row fails if the text stopped
 * arriving and the exclusions stopped meaning anything.
 */

import { SQL } from "bun";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageReservedConnection,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { toError } from "@oh-my-pi/pi-utils";
import { heldDriver, heldDriverText, loggedText } from "../helpers/driver-text";

const ID = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e47";
const FILE = `/sessions/p/2026-11-21T08-00-00-000Z_${ID}.jsonl`;
const HEADER = `${JSON.stringify({ type: "session", id: ID })}\n`;
const SENTINEL = "POOLER_RECONNECT_3B7F";
const ECHO = `pooler could not reconnect to postgres://omp:${SENTINEL}@db.example.invalid:5432/sessions`;
const MYSQL = process.env.OMP_TEST_SQL_MYSQL_URL;
let sequence = 0;

afterEach(() => {
	vi.restoreAllMocks();
});

/** A client's error carrying the planted text, with the code fields `fields` gives it. */
function planted(fields: Record<string, unknown>): () => Error {
	return () => Object.assign(new Error(ECHO), fields);
}

/**
 * `client`, whose statements `refuse` names reject with `error()`, on the client, in a transaction and on a
 * reserved connection; every other statement runs on `client`.
 */
function refusingStatements(
	client: SqlSessionStorageClient,
	refuse: (query: string) => boolean,
	error: () => unknown,
): SqlSessionStorageClient {
	const guard = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => (refuse(query) ? Promise.reject(error()) : executor.unsafe(query, values)),
	});
	const reserve = client.reserve;
	return {
		options: client.options,
		unsafe: (query, values) => guard(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(guard(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve
			? {
					reserve: async (): Promise<SqlSessionStorageReservedConnection> => {
						const connection = await reserve.call(client);
						return {
							...guard(connection),
							release: () => connection.release(),
							close: () => connection.close(),
						};
					},
				}
			: {}),
	};
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (err) {
		return toError(err);
	}
	throw new Error("expected a rejection");
}

/** `SqlBlobTier.land`, which `SessionBlobTier` does not name. */
function land(storage: SqlSessionStorage, hash: string): Promise<void> {
	const tier: object = storage.blobTier;
	if (!("land" in tier) || typeof tier.land !== "function") throw new Error("the blob tier has no land()");
	return tier.land.call(tier, [hash]);
}

/** The planted text is under `driverError`, and in no message, printed error or log line. */
function expectHeldOnly(error: Error, logged: () => string): void {
	// The control: the client's error under the store's does quote the pooler, password and all.
	expect(heldDriverText(error)).toContain(SENTINEL);
	expect(error.message).not.toContain(SENTINEL);
	expect(Bun.inspect(error, { depth: 8 })).not.toContain(SENTINEL);
	expect(logged()).not.toContain(SENTINEL);
}

describe("a store that is open, on a client that starts refusing with a pooler's text", () => {
	const operations: Record<string, (storage: SqlSessionStorage) => Promise<unknown>> = {
		writeText: storage => storage.writeText(FILE, `${HEADER}{"type":"note"}\n`),
		readText: storage => storage.readText(FILE),
		"refresh (a listing)": storage => storage.refresh(),
		findPathsById: storage => storage.findPathsById(ID),
		"a blob": async storage => {
			const data = Buffer.from(`a session image after the pooler went away ${sequence++}`);
			const hash = new Bun.SHA256().update(data).digest("hex");
			storage.blobTier.store(hash, data, "image/png");
			await land(storage, hash);
		},
	};

	for (const [operation, run] of Object.entries(operations)) {
		it(`${operation}: names the client's codes, and its text is only in driverError`, async () => {
			const sqlite = new SQL("sqlite://:memory:");
			let refusing = false;
			try {
				const storage = await SqlSessionStorage.create({
					client: refusingStatements(
						sqlite,
						() => refusing,
						planted({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "XX000" }),
					),
				});
				await storage.writeText(FILE, HEADER);
				const logged = loggedText();
				refusing = true;
				const error = await rejection(run(storage));
				expectHeldOnly(error, logged);
				// The codes the classifiers read are kept, each in the client's own field.
				const driver = heldDriver(error);
				expect(driver.name).toBe("SqlDriverError");
				expect({ code: Reflect.get(driver, "code"), errno: Reflect.get(driver, "errno") }).toEqual({
					code: "ERR_POSTGRES_SERVER_ERROR",
					errno: "XX000",
				});
			} finally {
				refusing = false;
				await sqlite.end();
			}
		}, 30_000);
	}
});

/**
 * A wrapped client may throw on a property read as well as on a call. The store reads its client's members
 * through the same boundary, at each use, so what such a read throws reaches the caller held too.
 */
describe("a client whose members throw a pooler's text when they are read", () => {
	it("options: constructing the store throws the held error, at once", () => {
		const logged = loggedText();
		const client: SqlSessionStorageClient = {
			get options(): SqlSessionStorageClient["options"] {
				throw planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" })();
			},
			unsafe: () => Promise.reject(new Error("an unexpected statement")),
			transaction: () => Promise.reject(new Error("an unexpected transaction")),
		};
		let thrown: unknown;
		try {
			SqlSessionStorage.createOnFirstUse({ client }, toError);
		} catch (err) {
			thrown = err;
		}
		expectHeldOnly(toError(thrown), logged);
		expect(Reflect.get(heldDriver(thrown), "code")).toBe("ERR_POSTGRES_CONNECTION_CLOSED");
	});
});

/** A store on tables nobody made yet on the test MySQL server, through `wrap`; `drop` removes what it made. */
function freshMysql(wrap: (client: SqlSessionStorageClient) => SqlSessionStorageClient): {
	client: SqlSessionStorageClient;
	options: { table: string; leaseTable: string };
	drop: () => Promise<void>;
} {
	const table = `omp_dt_${process.pid}_${Date.now().toString(36)}_${sequence++}`;
	const real = new SQL(MYSQL ?? "", { max: 2 });
	const drop = async () => {
		// The table names are this file's own identifiers, never input.
		const made = (await real.unsafe(
			`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE '${table}%'`,
		)) as Array<{ t: string }>;
		for (const { t } of made) await real.unsafe(`DROP TABLE IF EXISTS \`${t}\``);
		await real.end();
	};
	return { client: wrap(real), options: { table, leaseTable: `${table}_leases` }, drop };
}

describe.skipIf(!MYSQL)("a MySQL store's own refusals carry a client's codes and hold its text", () => {
	it("the start-up refusal of a server that rejects the claim lock syntax", async () => {
		const { client, options, drop } = freshMysql(real =>
			refusingStatements(
				real,
				query => /FOR SHARE NOWAIT|LOCK IN SHARE MODE NOWAIT/.test(query),
				planted({ code: "ERR_MYSQL_SERVER_ERROR", errno: 1064, sqlState: "42000" }),
			),
		);
		try {
			const logged = loggedText();
			const error = await rejection(SqlSessionStorage.create({ client, ...options, claims: true }));
			expect(error.name).toBe("StoreError");
			expect(error.message).toContain("which it refuses");
			expectHeldOnly(error, logged);
			expect(Reflect.get(heldDriver(error), "sqlState")).toBe("42000");
		} finally {
			await drop();
		}
	}, 60_000);

	it("the start-up refusal of a login that a rights probe finds without a privilege", async () => {
		const { client, options, drop } = freshMysql(real =>
			refusingStatements(
				real,
				query => /^DELETE FROM \S*_blobs\S* WHERE 1 = 0$/.test(query),
				planted({ code: "ERR_MYSQL_SERVER_ERROR", errno: 1142, sqlState: "42000" }),
			),
		);
		try {
			const logged = loggedText();
			const error = await rejection(SqlSessionStorage.create({ client, ...options, claims: true }));
			expect(error.name).toBe("StoreError");
			expect(error.message).toContain(`the store's login cannot DELETE on table ${options.table}_blobs`);
			expectHeldOnly(error, logged);
			expect(Reflect.get(heldDriver(error), "errno")).toBe(1142);
		} finally {
			await drop();
		}
	}, 60_000);

	it("the start-up of a client whose reserve throws a pooler's text when it is read", async () => {
		const { client, options, drop } = freshMysql(real =>
			Object.defineProperty(
				refusingStatements(
					real,
					() => false,
					() => undefined,
				),
				"reserve",
				{
					get() {
						throw planted({ code: "ERR_MYSQL_CONNECTION_CLOSED" })();
					},
				},
			),
		);
		try {
			const logged = loggedText();
			const error = await rejection(SqlSessionStorage.create({ client, ...options }));
			expectHeldOnly(error, logged);
			expect(Reflect.get(heldDriver(error), "code")).toBe("ERR_MYSQL_CONNECTION_CLOSED");
		} finally {
			await drop();
		}
	}, 60_000);

	it("a blob whose insert the server refuses after the store opened", async () => {
		let refusing = false;
		const { client, options, drop } = freshMysql(real =>
			refusingStatements(
				real,
				query => refusing && /INSERT/i.test(query) && /_blobs/.test(query),
				planted({ code: "ERR_MYSQL_SERVER_ERROR", errno: 1146, sqlState: "42S02" }),
			),
		);
		try {
			const storage = await SqlSessionStorage.create({ client, ...options, claims: true });
			const logged = loggedText();
			refusing = true;
			const data = Buffer.from(`a session image the server refuses ${sequence++}`);
			const hash = new Bun.SHA256().update(data).digest("hex");
			storage.blobTier.store(hash, data, "image/png");
			const error = await rejection(land(storage, hash));
			expect(error.name).toBe("StoreError");
			expect(error.message).toContain(`session image ${hash} did not reach ${options.table}_blobs`);
			expectHeldOnly(error, logged);
			await storage.drain().catch(() => undefined);
		} finally {
			refusing = false;
			await drop();
		}
	}, 60_000);

	/**
	 * A fence's refused lock read is the store's own `FenceLockRefused`, thrown from inside the store's
	 * transaction and caught by the store to run the transaction again. The client's error is its cause, held;
	 * the store's error must leave the client's transaction as it was thrown, or the store stops recognising
	 * it and the write fails at once instead of trying again.
	 */
	for (const refusals of [3, Number.POSITIVE_INFINITY]) {
		const outcome = refusals === 3 ? "lands once a read is answered" : "is refused as a lost lease at the bound";
		it(`a write whose fence's lock read is refused ${refusals === 3 ? "three times" : "every time"} ${outcome}`, async () => {
			let fencing = false;
			let refused = 0;
			const { client, options, drop } = freshMysql(real =>
				refusingStatements(
					real,
					query => {
						if (!fencing || !/FOR SHARE NOWAIT|LOCK IN SHARE MODE NOWAIT/.test(query) || refused >= refusals) {
							return false;
						}
						refused++;
						return true;
					},
					planted({ code: "ERR_MYSQL_SERVER_ERROR", errno: 3572, sqlState: "HY000" }),
				),
			);
			try {
				const storage = await SqlSessionStorage.create({ client, ...options, claims: true });
				const logged = loggedText();
				fencing = true;
				const write = storage.writeText(FILE, HEADER);
				if (refusals === 3) {
					await write;
					fencing = false;
					// The control: the reads were refused, and the store ran the transaction again each time.
					expect(refused).toBe(3);
					expect(await storage.readText(FILE)).toBe(HEADER);
				} else {
					const error = await rejection(write);
					fencing = false;
					expect(error).toBeInstanceOf(SessionLeaseLostError);
					expect(refused).toBeGreaterThan(1);
					expect(error.message).not.toContain(SENTINEL);
					expect(Bun.inspect(error, { depth: 8 })).not.toContain(SENTINEL);
				}
				expect(logged()).not.toContain(SENTINEL);
				await storage.drain().catch(() => undefined);
			} finally {
				fencing = false;
				await drop();
			}
		}, 60_000);
	}
});
