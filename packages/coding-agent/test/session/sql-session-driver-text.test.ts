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
import * as path from "node:path";
import { SessionLeaseLostError, SqlDriverError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageOptions,
	type SqlSessionStorageReservedConnection,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, toError } from "@oh-my-pi/pi-utils";
import { heldDriver, heldDriverText, loggedText } from "../helpers/driver-text";
import {
	type CensusScenario,
	censusMember,
	censusMembers,
	clientCensus,
	outsideTheBoundary,
	within,
} from "../helpers/recording-client";
import { LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";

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

/**
 * A client's error, or what its call answers, can be a value whose reads run the client's own code: an aggregate
 * whose member is a getter, a proxy whose prototype lookup throws (`instanceof` asks for it), a promise whose
 * `constructor` getter throws (`Promise.resolve` asks for it), `options` that are a function. Every read the store
 * makes of such a value goes through its boundary's guard, so what the read throws is held or dropped, and never
 * reaches the caller as it was thrown. A client's error the guard cannot read is held under one fixed message, with
 * no code field and no cause, and the message names no field.
 */
describe("a client whose errors, answers or options run its code when they are read", () => {
	const UNREADABLE = "SQL client error that could not be read";
	/** The fields a read of a client's value can fail on: the fixed message names none of them. */
	const FIELDS = ["errors", "cause", "constructor", "prototype", "then", "options", "filename", "message", "code"];

	/**
	 * What opening a store on a SQLite database of its own ends with, when each statement it sends answers
	 * `answer()` (or throws what that throws): what `create` rejected with, and every log line and console warning
	 * or error meanwhile.
	 */
	async function opening(answer: () => unknown): Promise<{ outcome: unknown; logged: string }> {
		const sqlite = new SQL("sqlite://:memory:");
		const logged = loggedText();
		try {
			const client: SqlSessionStorageClient = {
				options: sqlite.options,
				unsafe: () => answer() as Promise<SqlSessionStorageResult>,
				transaction: callback => sqlite.transaction(callback),
			};
			const outcome = await SqlSessionStorage.create({ client, claims: false }).then(
				() => "opened",
				(err: unknown) => err,
			);
			return { outcome, logged: logged() };
		} finally {
			await sqlite.end();
		}
	}

	/** The held client errors in `outcome`'s cause chain, outermost first. */
	function holders(outcome: unknown): SqlDriverError[] {
		const found: SqlDriverError[] = [];
		for (let at = outcome, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth++) {
			if (at instanceof SqlDriverError) found.push(at);
		}
		return found;
	}

	/** The planted text is in no message, printed error or log line. */
	function expectShownNowhere(outcome: unknown, logged: string): void {
		expect(toError(outcome).message).not.toContain(SENTINEL);
		expect(Bun.inspect(outcome, { depth: 8 })).not.toContain(SENTINEL);
		expect(logged).not.toContain(SENTINEL);
	}

	/** `holder` holds a client's error under the fixed message alone: no code field, no cause, no field named. */
	function expectUnreadable(holder: SqlDriverError | undefined): void {
		expect(holder).toBeInstanceOf(SqlDriverError);
		const fields: Record<string, unknown> = {
			message: holder?.message,
			code: holder?.code,
			errno: holder?.errno,
			sqlState: holder?.sqlState,
			severity: holder?.severity,
			cause: holder?.cause,
		};
		expect(fields).toEqual({ message: UNREADABLE });
		for (const field of FIELDS) expect(fields.message).not.toContain(field);
	}

	it("an aggregate whose member throws when it is read: held under the fixed message, the member's throw dropped", async () => {
		let reads = 0;
		const aggregate = new AggregateError([new Error("a member")], ECHO);
		Object.defineProperty(aggregate.errors, "0", {
			get() {
				reads++;
				throw new Error(ECHO);
			},
		});
		const { outcome, logged } = await opening(() => {
			throw aggregate;
		});
		expect(reads).toBe(1);
		expectShownNowhere(outcome, logged);
		const [holder] = holders(outcome);
		expectUnreadable(holder);
		// The control: the client's error is kept by name, the planted text in its own message.
		expect(holder?.driverError === aggregate).toBe(true);
		expect(heldDriverText(outcome)).toContain(SENTINEL);
	});

	it("a thrown value whose prototype lookup throws: held under the fixed message", async () => {
		let reads = 0;
		const planted = new Proxy(
			{},
			{
				getPrototypeOf() {
					reads++;
					throw new Error(ECHO);
				},
			},
		);
		const { outcome, logged } = await opening(() => {
			throw planted;
		});
		// The control: the lookup that throws the planted text ran.
		expect(reads).toBeGreaterThan(0);
		expectShownNowhere(outcome, logged);
		const [holder] = holders(outcome);
		expectUnreadable(holder);
		expect(holder?.driverError === planted).toBe(true);
	});

	it("an error whose cause's prototype lookup throws: the cause held under the fixed message, the error as any other", async () => {
		let reads = 0;
		const cause = new Proxy(
			{},
			{
				getPrototypeOf() {
					reads++;
					throw new Error(ECHO);
				},
			},
		);
		const planted = new Error(ECHO, { cause });
		const { outcome, logged } = await opening(() => {
			throw planted;
		});
		expect(reads).toBeGreaterThan(0);
		expectShownNowhere(outcome, logged);
		const [outer, inner] = holders(outcome);
		expect(outer?.message).toBe("SQL client error with no code");
		expect(outer?.driverError === planted && outer.cause === inner).toBe(true);
		expectUnreadable(inner);
		expect(heldDriverText(outcome)).toContain(SENTINEL);
	});

	it("a statement's answer, a promise whose constructor lookup throws: the statement is refused, held", async () => {
		let reads = 0;
		const { outcome, logged } = await opening(() =>
			Object.defineProperty(Promise.resolve([]), "constructor", {
				get() {
					reads++;
					throw planted({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "XX000" })();
				},
			}),
		);
		expect(reads).toBe(1);
		expectHeldOnly(toError(outcome), () => logged);
		expect(holders(outcome)[0]?.message).toBe("SQL client error ERR_POSTGRES_SERVER_ERROR XX000");
	});

	it("options that are a function, with a field whose getter throws: the field is read through the boundary, held", () => {
		const logged = loggedText();
		let reads = 0;
		const throwing = (options: object) =>
			Object.defineProperty(options, "filename", {
				get() {
					reads++;
					throw planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" })();
				},
			}) as SqlSessionStorageClient["options"];
		// The type says an object; a wrapper may report a function.
		const thrown = constructionThrow({
			client: noDatabase(throwing(Object.assign(() => undefined, { adapter: "sqlite" }))),
		});
		expect(reads).toBe(1);
		expectHeldOnly(toError(thrown), logged);
		expect(Reflect.get(heldDriver(thrown), "code")).toBe("ERR_POSTGRES_CONNECTION_CLOSED");
		// The control: options that are an object, with the same getter, are refused the same way.
		expect(shown(thrown)).toEqual(shown(constructionThrow({ client: noDatabase(throwing({ adapter: "sqlite" })) })));
	});

	it("statement results whose `then` answers its first read and throws at every later one: each read once, inside the guard", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		const logged = loggedText();
		// How often each result's `then` was read. The client hands each result straight to the store's callback, so
		// the store's guard makes the first read; a later one is the engine's, of a promise resolved with the result.
		const counts: Array<{ reads: number }> = [];
		const hostile = (result: object): object => {
			const count = { reads: 0 };
			counts.push(count);
			// oxlint-disable-next-line unicorn/no-thenable
			return Object.defineProperty(result, "then", {
				get() {
					if (count.reads++ > 0) throw new Error(ECHO);
					return undefined;
				},
			});
		};
		try {
			const client: SqlSessionStorageClient = {
				options: sqlite.options,
				unsafe(query, values) {
					const answer = sqlite.unsafe(query, values);
					const handed = {
						// oxlint-disable-next-line unicorn/no-thenable
						then(fulfil: (value: object) => void, refuse: (reason: unknown) => void): void {
							answer.then(result => fulfil(hostile(result)), refuse);
						},
					};
					return handed as unknown as Promise<SqlSessionStorageResult>;
				},
				transaction: callback => sqlite.transaction(callback),
			};
			const storage = await SqlSessionStorage.create({ client, claims: false });
			await storage.writeText(FILE, HEADER);
			expect(await storage.readText(FILE)).toBe(HEADER);
			await storage.drain();
			// The control: results were handed, and the guard read each one's `then`.
			expect(counts.length).toBeGreaterThan(0);
			expect(counts.filter(count => count.reads !== 1)).toEqual([]);
			expect(logged()).not.toContain(SENTINEL);
		} finally {
			await sqlite.end();
		}
	}, 30_000);
});

/** A client of no database whose `options` is `options`: a statement or a transaction is refused. */
function noDatabase(options: SqlSessionStorageClient["options"]): SqlSessionStorageClient {
	return {
		options,
		unsafe: () => Promise.reject(new Error("an unexpected statement")),
		transaction: () => Promise.reject(new Error("an unexpected transaction")),
	};
}

/** What constructing a store on `options` threw, at once: a store reads its client's options as it is made. */
function constructionThrow(options: SqlSessionStorageOptions): unknown {
	try {
		SqlSessionStorage.createOnFirstUse(options, toError);
	} catch (err) {
		return err;
	}
	throw new Error("constructing the store did not throw");
}

/** What a caller is shown of an error: its type and message, and the code its classifiers read. */
function shown(error: unknown): Record<string, unknown> {
	const { name, message } = toError(error);
	return { name, message, code: Reflect.get(toError(error), "code") };
}

/**
 * Each field the store reads below its client's `options` (`adapter`, `filename`, `max`) is read through the
 * boundary as `options` itself is, so a wrapper whose getter there throws reaches the caller held. The SQLite
 * queue's lookup reads `options.filename` the same way: the raw client is only the queue's key.
 */
describe("a client whose options, or a field below them, throw a pooler's text when they are read", () => {
	const closed = planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" });
	/** A client whose `options` getter throws the planted text, counting its reads in `reads`. */
	function throwingOptions(reads: { count: number }): SqlSessionStorageClient {
		return {
			get options(): SqlSessionStorageClient["options"] {
				reads.count++;
				throw closed();
			},
			unsafe: () => Promise.reject(new Error("an unexpected statement")),
			transaction: () => Promise.reject(new Error("an unexpected transaction")),
		};
	}

	it("options, with the adapter given as sqlite: the SQLite queue's lookup reads it through the boundary, once", () => {
		const logged = loggedText();
		const reads = { count: 0 };
		const thrown = constructionThrow({ client: throwingOptions(reads), adapter: "sqlite" });
		expectHeldOnly(toError(thrown), logged);
		expect(Reflect.get(heldDriver(thrown), "code")).toBe("ERR_POSTGRES_CONNECTION_CLOSED");
		expect(reads.count).toBe(1);
		// The outcome the other dialects, and a detected one, already gave.
		for (const adapter of [undefined, "postgres", "mysql"] as const) {
			const other = constructionThrow({ client: throwingOptions({ count: 0 }), ...(adapter ? { adapter } : {}) });
			expect(shown(other)).toEqual(shown(thrown));
		}
	});

	for (const [field, reported] of [
		["adapter", {}],
		["filename", { adapter: "sqlite" }],
	] as const) {
		it(`options.${field}: its getter's throw is held as the options getter's is, at once`, () => {
			const logged = loggedText();
			const reads = { count: 0 };
			const options = Object.defineProperty({ ...reported }, field, {
				get() {
					reads.count++;
					throw closed();
				},
			});
			const thrown = constructionThrow({ client: noDatabase(options) });
			expectHeldOnly(toError(thrown), logged);
			expect(Reflect.get(heldDriver(thrown), "code")).toBe("ERR_POSTGRES_CONNECTION_CLOSED");
			expect(reads.count).toBe(1);
			expect(shown(thrown)).toEqual(shown(constructionThrow({ client: throwingOptions({ count: 0 }) })));
		});
	}

	it("options.adapter, an object whose own conversion throws: it is never converted, and the refusal is the one for no adapter", () => {
		const logged = loggedText();
		let conversions = 0;
		const adapter = {
			toString(): string {
				conversions++;
				throw closed();
			},
		};
		// The type says a string; a wrapper may report anything.
		const thrown = toError(constructionThrow({ client: noDatabase({ adapter } as unknown as { adapter?: string }) }));
		expect(conversions).toBe(0);
		expect(thrown.message).not.toContain(SENTINEL);
		expect(Bun.inspect(thrown, { depth: 8 })).not.toContain(SENTINEL);
		expect(logged()).not.toContain(SENTINEL);
		// The control: a client that reports no adapter is refused in the same words.
		expect(thrown.name).toBe("StoreError");
		expect(shown(thrown)).toEqual(shown(constructionThrow({ client: noDatabase({}) })));
	});

	it("two stores on one SQLite client, the adapter given, still share its queue: writes from both at once all land", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		try {
			const one = await SqlSessionStorage.create({ client: sqlite, adapter: "sqlite" });
			const two = await SqlSessionStorage.create({ client: sqlite, adapter: "sqlite" });
			const files = Array.from({ length: 8 }, (_, i) => {
				const id = `0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e${String(i).padStart(2, "0")}`;
				return {
					file: `/sessions/q/2026-11-21T08-00-00-000Z_${id}.jsonl`,
					header: `${JSON.stringify({ type: "session", id })}\n`,
				};
			});
			// One connection runs the statements of both: a BEGIN of one store while the other's transaction is
			// open there fails, so their writes land only when both queue on the client's one queue.
			await Promise.all(files.map(({ file, header }, i) => (i % 2 === 0 ? one : two).writeText(file, header)));
			for (const { file, header } of files) expect(await two.readText(file)).toBe(header);
		} finally {
			await sqlite.end();
		}
	}, 30_000);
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

/** Lease timings under which a store beats its heartbeat about three times a second. */
const CENSUS_LEASE = { expiryMs: 4000, heartbeatMs: 300 };

/**
 * What a store's census refuses, on each database, to take the store down its refusal path, and the error each
 * refusal plants: on SQLite a COMMIT and then the ROLLBACK, so the store closes the connection it can no longer
 * read the state of (its `end()`); on PostgreSQL an insert and the ROLLBACK after it, so it closes the reserved
 * connection; on MySQL an insert, which fails the client's transaction.
 */
const CENSUS_REFUSALS: Record<SqlSessionStorageAdapter, { statement: RegExp; error: () => Error }> = {
	sqlite: { statement: /^(?:COMMIT|ROLLBACK)$/, error: planted({ code: "SQLITE_IOERR" }) },
	postgres: {
		statement: /\bINSERT INTO\b|^ROLLBACK$/,
		error: planted({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "XX000" }),
	},
	mysql: {
		statement: /\bINSERT INTO\b/,
		error: planted({ code: "ERR_MYSQL_SERVER_ERROR", errno: 1146, sqlState: "42S02" }),
	},
};

/**
 * The members each database's census must reach, so a census that met nothing cannot pass: `options` and the
 * fields the store reads below it, statements, and on each database the members its own paths use (SQLite's
 * `end()`, PostgreSQL's reserved connections, MySQL's transactions and reserved connection).
 */
const CENSUS_REACHES: Record<SqlSessionStorageAdapter, string[]> = {
	sqlite: [
		"client get end",
		"client get options",
		"client get unsafe",
		"client.end apply",
		"client.end get call",
		"client.unsafe apply",
		"options get adapter",
		"options get filename",
	],
	postgres: [
		"client get options",
		"client get reserve",
		"client.reserve apply",
		"client.reserve get call",
		"options get adapter",
		"options get filename",
		"options get max",
		"reserved get release",
		"reserved get unsafe",
		"reserved.release apply",
		"reserved.unsafe apply",
	],
	mysql: [
		"client get options",
		"client get reserve",
		"client get transaction",
		"client get unsafe",
		"client.transaction apply",
		"client.unsafe apply",
		"options get adapter",
		"options get filename",
		"options get max",
		"transaction get unsafe",
		"transaction.unsafe apply",
	],
};

/**
 * A store on a database of its own on `adapter`, through a recording client, from open to close: it opens
 * (detecting its dialect), claims a session, writes it, reads it back, lists, finds it by id, lands a blob,
 * beats its heartbeat (where a claim is a lease row, whose beat reads the pool width below `options`), meets
 * the refusals {@link CENSUS_REFUSALS} names in a write, then releases its claim and drains.
 */
function storeCensus(adapter: SqlSessionStorageAdapter, url: string): CensusScenario {
	const refusal = CENSUS_REFUSALS[adapter];
	return {
		// No code: a code the store acts on (a closed connection, a conflict) would send it down its retries.
		planted: () => new Error(ECHO),
		sentinel: SENTINEL,
		async run({ recorder, step, race, cleanup }) {
			const db = await openLeaseDb(adapter, url);
			try {
				let refusing = false;
				const opened: { storage?: SqlSessionStorage; release?: (() => void) | null | undefined } = {};
				await step("open", async () => {
					opened.storage = await db.open({
						lease: CENSUS_LEASE,
						wrap: client =>
							recorder.client(
								refusingStatements(client, query => refusing && refusal.statement.test(query), refusal.error),
							),
					});
				});
				const store = opened.storage;
				if (!store) return;
				const file = path.join(db.dir.path(), "sessions", "-census-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
				await step("claim", async () => {
					opened.release = await store.acquireSessionClaim?.(ID, file);
				});
				await step("write", async () => {
					await store.writeText(file, transcript(ID, "census"));
					await store.readText(file);
					await store.refresh();
					await store.findPathsById(ID);
					const data = Buffer.from(`a session image the census lands ${sequence++}`);
					const hash = new Bun.SHA256().update(data).digest("hex");
					store.blobTier.store(hash, data, "image/png");
					await land(store, hash);
					await store.drain();
				});
				if (adapter !== "sqlite") {
					// A beat reads the pool width below `options`; ten beats' time is plenty for one.
					const beat = recorder.until(access => access.on === "options" && access.key === "max");
					await step("heartbeat", () => race(within(beat, 10 * CENSUS_LEASE.heartbeatMs)));
				}
				await step("refusal", async () => {
					refusing = true;
					try {
						await store.writeText(file, transcript(ID, "refused"));
					} finally {
						refusing = false;
					}
				});
				await step("close", async () => {
					opened.release?.();
					await store.releaseHeldClaims?.();
					await store.drain();
				});
			} finally {
				await cleanup("dispose", () => db[Symbol.asyncDispose]());
			}
		},
	};
}

/**
 * Every read and call a store makes of its client, of its `options` and of what its calls give, from open to
 * close, made at run time (see `clientCensus`), on each database the run has. Each must be held: a throw there,
 * and a rejection of a call, reaches the store as a held error and shows its text nowhere. Nothing is allowed
 * outside the store's boundary. The SQLite queue and write counts find their entry by the raw client's identity,
 * which is no read of it: a proxy's traps do not run for it, so it needs no allowance, and a read of the raw client
 * there would be a site of its own, routed as any other.
 */
describe("the census of every read and call a store makes of its client, at run time", () => {
	it("the census's control: a throw that nothing holds is routed dropped, and shown once its text is shown", async () => {
		const census = await clientCensus({
			planted: planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
			sentinel: SENTINEL,
			async run({ recorder, step }) {
				const client = recorder.client(noDatabase({ adapter: "sqlite" }));
				// No step gives back what it read: a promise resolved with a proxy reads its `then`, a read of its own.
				await step("held", async () => {
					try {
						void client.options;
					} catch (err) {
						throw SqlDriverError.of(err);
					}
				});
				await step("dropped", async () => {
					try {
						void client.unsafe;
					} catch {
						// Let go.
					}
				});
				await step("shown", async () => {
					try {
						void client.transaction;
					} catch (err) {
						logger.warn("a read of the client failed", { message: toError(err).message });
					}
				});
			},
		});
		expect(census.entries.map(entry => `${censusMember(entry)}: ${entry.route}`)).toEqual([
			"client get options: held",
			"client get unsafe: dropped",
			"client get transaction: shown",
		]);
	});

	it("the census plants each access, not each site: a site met first where a catch holds and then where none does is shown the second time", async () => {
		/** A read of `options` at one site in each step `steps` names: `held` holds a throw there, `unheld` passes it on. */
		const reads = (steps: readonly string[]): CensusScenario => ({
			planted: planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
			sentinel: SENTINEL,
			async run({ recorder, step }) {
				const client = recorder.client(noDatabase({ adapter: "sqlite" }));
				for (const name of steps) {
					await step(name, async () => {
						try {
							void client.options;
						} catch (err) {
							throw name === "held" ? SqlDriverError.of(err) : err;
						}
					});
				}
			},
		});
		// The control: the unheld read alone is shown.
		const alone = await clientCensus(reads(["unheld"]));
		expect(alone.entries.map(entry => `${entry.step}: ${censusMember(entry)}: ${entry.route}`)).toEqual([
			"unheld: client get options: shown",
		]);
		const census = await clientCensus(reads(["held", "unheld"]));
		expect(census.entries.map(entry => `${entry.step}: ${censusMember(entry)}: ${entry.route}`)).toEqual([
			"held: client get options: held",
			"unheld: client get options: shown",
		]);
		// Both reads are made at one site, this file's line, so a census that planted only a site's first access
		// would plant the held read and never the unheld one.
		const [first] = census.entries;
		expect(first?.site).toContain("sql-session-driver-text.test.ts:");
		expect(census.entries.map(entry => entry.site)).toEqual([first?.site, first?.site]);
	});

	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`${adapter}: every read and call, from open to close, is held`,
			async () => {
				const census = await clientCensus(storeCensus(adapter, url ?? ""));
				// The scenario ran to its refusal, which the store met as a held error.
				expect(census.baseline.shown).toBe(false);
				expect(census.baseline.outcome.map(line => line.slice(0, line.indexOf(":")))).toContain("refusal");
				expect(censusMembers(census.entries)).toEqual(expect.arrayContaining(CENSUS_REACHES[adapter]));
				expect(outsideTheBoundary(census.entries)).toEqual([]);
			},
			600_000,
		);
	}
});
