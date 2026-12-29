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
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	driverText,
	isIdleTransactionTimeout,
	isSessionStoreWriteRefusal,
	isSqlStoreError,
	SessionLeaseLostError,
	SqlDriverError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
	answerMember,
	type Census,
	type CensusScenario,
	censusLine,
	censusMember,
	censusMembers,
	censusPoint,
	clientCensus,
	outsideTheBoundary,
	stackSite,
	within,
} from "../helpers/recording-client";
import type * as StackCapture from "../helpers/stack-capture";
import { LEASE_BACKENDS, openLeaseDb, STILL, transcript } from "./sql-session-lease-fixture";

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

/** `SqlBlobTier.read`, which `SessionBlobTier` does not name: each blob of `hashes` the table holds, to `visit`. */
function blobRead(
	storage: SqlSessionStorage,
	hashes: readonly string[],
	visit: (hash: string, data: Buffer) => Promise<void>,
): Promise<void> {
	const tier: object = storage.blobTier;
	if (!("read" in tier) || typeof tier.read !== "function") throw new Error("the blob tier has no read()");
	return tier.read.call(tier, hashes, visit);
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

/** Where the answer {@link answeringClient} gives runs the client's code when the store reads it. */
type AnswerPoint = "then read" | "then call" | "command" | "row timeout";
const ANSWER_POINTS: readonly AnswerPoint[] = ["then read", "then call", "command", "row timeout"];

/**
 * A client of `sqlite` whose answer to `PRAGMA busy_timeout` (a start-up statement) is a thenable of the client's
 * own: its `then` a getter, which hands on the database's answer as an array whose `command` is a getter, with a row
 * whose `timeout` is a getter. Each calls `at` with its point when it runs, before it does anything else.
 */
function answeringClient(sqlite: SQL, at: (point: AnswerPoint) => void): SqlSessionStorageClient {
	const getter = <T>(point: AnswerPoint, value: () => T) => ({
		get(): T {
			at(point);
			return value();
		},
	});
	return {
		options: sqlite.options,
		unsafe(query, values) {
			const answer = sqlite.unsafe(query, values);
			if (query !== "PRAGMA busy_timeout") return answer;
			type Fulfil = (value: unknown) => void;
			const then = (fulfil: Fulfil, refuse: (reason: unknown) => void): void => {
				at("then call");
				answer.then((result: SqlSessionStorageResult) => {
					const timeout = (result[0] as { timeout?: unknown } | undefined)?.timeout;
					const row = Object.defineProperty(
						{},
						"timeout",
						getter("row timeout", () => timeout),
					);
					fulfil(
						Object.defineProperty(
							[row],
							"command",
							getter("command", () => undefined),
						),
					);
				}, refuse);
			};
			return Object.defineProperty(
				{},
				// oxlint-disable-next-line unicorn/no-thenable
				"then",
				getter("then read", () => then),
			) as Promise<SqlSessionStorageResult>;
		},
		transaction: callback => sqlite.transaction(callback),
	};
}

/**
 * A client's error, or what its call answers, can be a value whose reads run the client's own code: an aggregate
 * whose member is a getter, a proxy whose prototype lookup throws (`instanceof` asks for it), a promise whose
 * `constructor` getter throws (`Promise.resolve` asks for it), an answer whose `then` or `command` is a getter, a row
 * whose field is one, bytes in a row whose own `buffer` is one, `options` that are a function. Every read the store
 * makes of such a value goes through its boundary's guard: a statement's answer is copied there, each row by its own
 * keys and each field's value with it, and the store reads only that copy. So what a read throws is held or dropped,
 * and never reaches the caller as it was thrown. A client's error the guard cannot read is held under one fixed
 * message, with no code field and no cause, and the message names no field.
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

	/**
	 * Open a store on a SQLite database of its own through {@link answeringClient}: each point of its start-up answer
	 * is noted in `met` when it runs, and the one at `throwing` throws the planted text.
	 */
	async function openingWithAnswer(
		throwing: AnswerPoint | undefined,
	): Promise<{ outcome: unknown; met: AnswerPoint[]; logged: string }> {
		const sqlite = new SQL("sqlite://:memory:");
		const logged = loggedText();
		const met: AnswerPoint[] = [];
		try {
			const client = answeringClient(sqlite, point => {
				met.push(point);
				if (point === throwing) throw planted({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "XX000" })();
			});
			const outcome = await SqlSessionStorage.create({ client, claims: false }).then(
				() => "opened",
				(err: unknown) => err,
			);
			return { outcome, met, logged: logged() };
		} finally {
			await sqlite.end();
		}
	}

	it("the control: a start-up statement's answer that runs the client's code and throws nowhere: the store opens, each point read once", async () => {
		const { outcome, met } = await openingWithAnswer(undefined);
		expect(outcome).toBe("opened");
		expect(met).toEqual([...ANSWER_POINTS]);
	});

	for (const point of ANSWER_POINTS) {
		it(`a start-up statement's answer that throws a pooler's text at its ${point}: held`, async () => {
			const { outcome, met, logged } = await openingWithAnswer(point);
			// The control: the store made that read, and the getter threw there.
			expect(met).toContain(point);
			expect(outcome).toBeInstanceOf(SqlDriverError);
			expectHeldOnly(toError(outcome), () => logged);
		});
	}

	/**
	 * `client`, whose every statement's answer has each of its rows handed to `row` first (which may give a value of
	 * its own in the row's place), on the client and in a transaction.
	 */
	function rowsThrough(client: SqlSessionStorageClient, row: (row: object) => object): SqlSessionStorageClient {
		const through = (answer: Promise<SqlSessionStorageResult>): Promise<SqlSessionStorageResult> =>
			answer.then(result => {
				for (let index = 0; index < result.length; index++) {
					const item: unknown = result[index];
					if (typeof item === "object" && item !== null) result[index] = row(item);
				}
				return result;
			});
		return {
			options: client.options,
			unsafe: (query, values) => through(client.unsafe(query, values)),
			transaction: callback =>
				client.transaction(transaction =>
					callback({ unsafe: (query, values) => through(transaction.unsafe(query, values)) }),
				),
		};
	}

	it("the control: a client whose statement throws a pooler's text: the store holds it", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		const logged = loggedText();
		try {
			let calls = 0;
			const client: SqlSessionStorageClient = {
				options: sqlite.options,
				unsafe: () => {
					calls++;
					throw planted({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "XX000" })();
				},
				transaction: callback => sqlite.transaction(callback),
			};
			const outcome = await rejection(SqlSessionStorage.create({ client, claims: false }));
			expect(calls).toBeGreaterThan(0);
			expect(outcome).toBeInstanceOf(SqlDriverError);
			expectHeldOnly(outcome, logged);
		} finally {
			await sqlite.end();
		}
	});

	it("a statement's row whose field throws a pooler's text when it is read: the store holds it", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		const logged = loggedText();
		try {
			const read: string[] = [];
			const hostile = (row: object): object =>
				new Proxy(row, {
					get(target, key, receiver) {
						if (typeof key === "string" && key !== "then") {
							read.push(key);
							throw planted({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "XX000" })();
						}
						return Reflect.get(target, key, receiver);
					},
				});
			const client = rowsThrough(
				{
					options: sqlite.options,
					unsafe: sqlite.unsafe.bind(sqlite),
					transaction: sqlite.transaction.bind(sqlite),
				},
				hostile,
			);
			const outcome = await rejection(SqlSessionStorage.create({ client, claims: false }));
			// The control: the store read a row's field, and the getter threw there.
			expect(read.length).toBeGreaterThan(0);
			expect(outcome).toBeInstanceOf(SqlDriverError);
			expectHeldOnly(outcome, logged);
		} finally {
			await sqlite.end();
		}
	});

	it("bytes in a row whose own buffer, offset, length and size throw a pooler's text when they are read: the store reads its own copy", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		const logged = loggedText();
		/** How many fields of bytes with those getters the client handed in each step, and how often a getter ran. */
		const handed: Record<string, number> = {};
		const getters = { ran: 0 };
		let step = "open";
		const throwing = {
			get(): never {
				getters.ran++;
				throw planted({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "XX000" })();
			},
		};
		const hostile = (bytes: Uint8Array): Uint8Array =>
			Object.defineProperties(bytes, {
				buffer: throwing,
				byteOffset: throwing,
				byteLength: throwing,
				length: throwing,
			});
		try {
			const client = rowsThrough(
				{
					options: sqlite.options,
					unsafe: sqlite.unsafe.bind(sqlite),
					transaction: sqlite.transaction.bind(sqlite),
				},
				row => {
					for (const value of Object.values(row)) {
						if (!(value instanceof Uint8Array)) continue;
						hostile(value);
						handed[step] = (handed[step] ?? 0) + 1;
					}
					return row;
				},
			);
			const storage = await SqlSessionStorage.create({ client, claims: false });
			const text = transcript(ID, "bytes the store copies");
			step = "write";
			await storage.writeText(FILE, text);
			step = "read";
			const read = await storage.readText(FILE);
			const range = await storage.readBytesRange?.(FILE, 0, 16);
			step = "blob";
			const data = Buffer.from(`a session image the row lands ${sequence++}`);
			const hash = new Bun.SHA256().update(data).digest("hex");
			storage.blobTier.store(hash, data, "image/png");
			await land(storage, hash);
			const blobs = new Map<string, Buffer>();
			await blobRead(storage, [hash], async (found, bytes) => {
				blobs.set(found, Buffer.from(bytes));
			});
			await storage.drain();
			expect({
				read: read === text,
				range: range === undefined ? "none" : Buffer.from(range).toString("utf8"),
				blob: blobs.get(hash)?.equals(data),
			}).toEqual({ read: true, range: text.slice(0, 16), blob: true });
			// The store ran none of those getters: it copies a field's bytes by the engine's own slots, and reads the copy.
			expect(getters.ran).toBe(0);
			expect(logged()).not.toContain(SENTINEL);
			// The control: the client handed bytes with those getters where the store reads them back, and a read of
			// one does throw the planted text.
			expect({ read: (handed.read ?? 0) > 0, blob: (handed.blob ?? 0) > 0 }).toEqual({ read: true, blob: true });
			expect(() => hostile(new Uint8Array(1)).byteLength).toThrow(SENTINEL);
		} finally {
			await sqlite.end();
		}
	}, 30_000);

	/**
	 * A driver answers a BLOB with a view of the bytes, and which kind it gives is the driver's own: Bun's SQLite and
	 * PostgreSQL clients give a `Uint8Array`, and a client that gives any other view of the same bytes (a `DataView`,
	 * or a typed array of wider items) is read whole. The boundary's copy keeps the view's kind, so the store reads
	 * every byte: `new Uint8Array(view)` would leave a `DataView` with no bytes at all and a 32-bit typed array with
	 * one byte for each of its items, and the blob would come back short, with nothing to say it had.
	 *
	 * A view whose buffer was detached, or resized below the range the view records, holds no bytes at all, and Bun
	 * reads its own offset and length as 0: a copy that took them would hand the caller a stored blob as no bytes and
	 * call that a successful read. Such a view is refused, held, and the read visits nothing.
	 */
	async function blobThroughView(
		view: (bytes: Uint8Array) => unknown,
		data: Buffer,
	): Promise<{ handed: number; visits: Array<{ hash: string; bytes: Buffer }>; refused: string; logged: string }> {
		const sqlite = new SQL("sqlite://:memory:");
		const logged = loggedText();
		let handed = 0;
		try {
			const client = rowsThrough(
				{
					options: sqlite.options,
					unsafe: sqlite.unsafe.bind(sqlite),
					transaction: sqlite.transaction.bind(sqlite),
				},
				row => {
					for (const [key, value] of Object.entries(row)) {
						if (!(value instanceof Uint8Array) || !data.equals(value)) continue;
						// The client's own bytes, in a buffer of its own: the store shares nothing with the row.
						Reflect.set(row, key, view(Uint8Array.from(value)));
						handed++;
					}
					return row;
				},
			);
			const storage = await SqlSessionStorage.create({ client, claims: false });
			const hash = new Bun.SHA256().update(data).digest("hex");
			storage.blobTier.store(hash, data, "image/png");
			await land(storage, hash);
			const visits: Array<{ hash: string; bytes: Buffer }> = [];
			let refused = "";
			try {
				await blobRead(storage, [hash], async (found, bytes) => {
					visits.push({ hash: found, bytes: Buffer.from(bytes) });
				});
			} catch (err) {
				refused = heldDriverText(toError(err));
			}
			await storage.drain();
			return { handed, visits, refused, logged: logged() };
		} finally {
			await sqlite.end();
		}
	}

	/** Bytes a view of any kind here covers whole: a length of four-byte items, and no byte of another row's. */
	const blobBytes = (): Buffer =>
		Buffer.from(`a session image the client hands by kind ${sequence++}`.padEnd(64, "."));

	const viewKinds: Record<string, (bytes: Uint8Array) => ArrayBufferView> = {
		"a Uint8Array, the kind the drivers in use give": bytes => bytes,
		"a DataView": bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
		"an Int32Array": bytes => new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4),
	};
	for (const [shape, view] of Object.entries(viewKinds)) {
		it(`a row whose bytes the client hands as ${shape}: the store reads every byte of them`, async () => {
			const data = blobBytes();
			// The control for the fixture: a kind of wider items can cover these bytes at all.
			expect(data.byteLength % 4).toBe(0);
			const read = await blobThroughView(view, data);
			// The control: the client did hand the blob's bytes in that kind, where the store reads them back.
			expect(read.handed).toBeGreaterThan(0);
			expect({ refused: read.refused, bytes: read.visits.map(visit => visit.bytes.toString("latin1")) }).toEqual({
				refused: "",
				bytes: [data.toString("latin1")],
			});
			expect(read.logged).not.toContain(SENTINEL);
		}, 30_000);
	}

	/** A fixed view of `bytes` at offset 8 of a resizable buffer, which `shrink` resizes below the view's range. */
	const resizedUnder = (bytes: Uint8Array, shrink: boolean): Uint8Array => {
		const buffer = new ArrayBuffer(bytes.byteLength + 16, { maxByteLength: bytes.byteLength + 32 });
		const view = new Uint8Array(buffer, 8, bytes.byteLength);
		view.set(bytes);
		if (shrink) buffer.resize(4);
		return view;
	};

	it("the control: a fixed view of a resizable buffer that still holds it: the store reads every byte", async () => {
		const data = blobBytes();
		const read = await blobThroughView(bytes => resizedUnder(bytes, false), data);
		// The control: the client did hand such a view where the store reads the blob's bytes back.
		expect(read.handed).toBeGreaterThan(0);
		expect({ refused: read.refused, bytes: read.visits.map(visit => visit.bytes) }).toEqual({
			refused: "",
			bytes: [data],
		});
	}, 30_000);

	const goneViews: Record<string, (bytes: Uint8Array) => ArrayBufferView> = {
		"whose buffer was resized below it": bytes => resizedUnder(bytes, true),
		"whose buffer was detached": bytes => {
			const view = Uint8Array.from(bytes);
			view.buffer.transfer();
			return view;
		},
		"that is a DataView whose buffer was detached": bytes => {
			const copy = Uint8Array.from(bytes);
			const view = new DataView(copy.buffer);
			copy.buffer.transfer();
			return view;
		},
	};
	for (const [shape, view] of Object.entries(goneViews)) {
		it(`a row whose bytes the client hands as a view ${shape}: the read is refused, held, and visits nothing`, async () => {
			const data = blobBytes();
			const read = await blobThroughView(view, data);
			// The control: the client did hand such a view where the store reads the blob's bytes back.
			expect(read.handed).toBeGreaterThan(0);
			expect(read.visits).toEqual([]);
			expect(read.refused).toContain("out of bounds");
			expect(read.logged).not.toContain(SENTINEL);
		}, 30_000);
	}

	/**
	 * A column the schema declares `NOT NULL` holds the bytes the row holds: a client that answers one with `null` or
	 * `undefined` — a wrapper that rewrites a row, a driver that drops a column it cannot read — hands the store a
	 * stored blob with no bytes at all. Read as an empty column, the read would answer, successfully, that the blob
	 * is empty, and nothing in the answer would say the bytes never arrived; it is refused, held, and visits nothing.
	 */
	const withoutBytes: Record<string, null | undefined> = { null: null, undefined: undefined };
	for (const [shape, missing] of Object.entries(withoutBytes)) {
		it(`a row whose required byte column the client answers with ${shape}: the read is refused, held, and visits nothing`, async () => {
			const data = blobBytes();
			const read = await blobThroughView(() => missing, data);
			// The control: the client did answer the column where the store reads the blob's bytes back.
			expect(read.handed).toBeGreaterThan(0);
			expect(read.visits).toEqual([]);
			expect(read.refused).toContain("no bytes in a required column");
			expect(read.logged).not.toContain(SENTINEL);
		}, 30_000);
	}

	/**
	 * A read of a byte range answers the bytes the stored row holds, whatever kind of view the driver gave: a column
	 * read as `new Uint8Array(view)`, or by a view's `length`, answers none of a `DataView`'s bytes and one byte in
	 * four of a 32-bit typed array's.
	 */
	async function rangeThroughView(
		view: (bytes: Uint8Array) => unknown,
	): Promise<{ handed: number; text: string; range: Uint8Array | undefined; refused: string }> {
		const sqlite = new SQL("sqlite://:memory:");
		const text = transcript(ID, "a stored transcript the range reader takes bytes of");
		let armed = false;
		let handed = 0;
		try {
			const client = rowsThrough(
				{
					options: sqlite.options,
					unsafe: sqlite.unsafe.bind(sqlite),
					transaction: sqlite.transaction.bind(sqlite),
				},
				row => {
					if (!armed) return row;
					for (const [key, value] of Object.entries(row)) {
						if (key !== "bytes" || !(value instanceof Uint8Array) || value.byteLength !== 16) continue;
						Reflect.set(row, key, view(Uint8Array.from(value)));
						handed++;
					}
					return row;
				},
			);
			const storage = await SqlSessionStorage.create({ client, claims: false });
			await storage.writeText(FILE, text);
			armed = true;
			let range: Uint8Array | undefined;
			let refused = "";
			try {
				range = await storage.readBytesRange?.(FILE, 0, 16);
			} catch (err) {
				refused = heldDriverText(toError(err));
			}
			await storage.drain();
			return { handed, text, range, refused };
		} finally {
			await sqlite.end();
		}
	}

	for (const [shape, view] of Object.entries(viewKinds)) {
		it(`a range read whose row the client hands as ${shape}: every byte the range asked for`, async () => {
			const read = await rangeThroughView(view);
			// The control: the client did hand the range's own row in that kind.
			expect(read.handed).toBe(1);
			expect({
				refused: read.refused,
				length: read.range?.byteLength,
				text: read.range === undefined ? undefined : Buffer.from(read.range).toString("utf8"),
			}).toEqual({ refused: "", length: 16, text: read.text.slice(0, 16) });
		}, 30_000);
	}

	/**
	 * A column answered with something that is no byte view at all — an `ArrayBuffer`, which the boundary copies as an
	 * object of its own with no bytes in it, or the bytes as text — holds the column's bytes nowhere the store can
	 * read them. Read as an empty column, a stored blob and a byte range both come back as nothing, and the answer
	 * says nothing of the bytes that never arrived; both reads are refused and held instead.
	 */
	const notViews: Record<string, (bytes: Uint8Array) => unknown> = {
		"an ArrayBuffer, not a view of one": bytes => Uint8Array.from(bytes).buffer,
		"its bytes as text": bytes => Buffer.from(bytes).toString("latin1"),
	};
	for (const [shape, value] of Object.entries(notViews)) {
		it(`a row whose byte column the client hands as ${shape}: the read is refused, held, and visits nothing`, async () => {
			const data = blobBytes();
			const read = await blobThroughView(value, data);
			// The control: the client did answer the column so, where the store reads the blob's bytes back.
			expect(read.handed).toBeGreaterThan(0);
			expect(read.visits).toEqual([]);
			expect(read.refused).toContain("no byte view");
			expect(read.logged).not.toContain(SENTINEL);
		}, 30_000);

		it(`a range read whose row the client hands as ${shape}: the read is refused and held`, async () => {
			const read = await rangeThroughView(value);
			// The control: the client did answer the range's own row so.
			expect(read.handed).toBe(1);
			expect(read.range).toBeUndefined();
			expect(read.refused).toContain("no byte view");
		}, 30_000);
	}

	/**
	 * A column a statement projects for the bytes the read is about to return holds them whatever the row type says
	 * of other rows: every row of a range read projects the range's own bytes, and a head part's column projects the
	 * part's share of the window. A client that answers one of those with `null` or `undefined` leaves the read
	 * short — an empty range, a session head without its parts — and the answer says nothing of what went missing,
	 * so the read is refused and held.
	 */
	const withoutProjection: Record<string, null | undefined> = { null: null, undefined: undefined };
	for (const [shape, missing] of Object.entries(withoutProjection)) {
		it(`a nonempty range whose byte column the client answers with ${shape}: the read is refused and held`, async () => {
			// The control: the same fixture that hands the row's own bytes back reads all 16 of them.
			const good = await rangeThroughView(bytes => bytes);
			expect({ handed: good.handed, refused: good.refused, length: good.range?.byteLength }).toEqual({
				handed: 1,
				refused: "",
				length: 16,
			});
			const read = await rangeThroughView(() => missing);
			expect(read.handed).toBe(1);
			expect(read.range).toBeUndefined();
			expect(read.refused).toContain("no bytes in a required column");
		}, 30_000);
	}

	it("the control: a Buffer of the driver's own kind and a shared backing store keep the range's bytes", async () => {
		class DriverBuffer extends Buffer {}
		const wraps: Array<(bytes: Uint8Array) => ArrayBufferView> = [
			bytes => {
				const value = Buffer.from(bytes);
				Object.setPrototypeOf(value, DriverBuffer.prototype);
				expect(value).toBeInstanceOf(DriverBuffer);
				return value;
			},
			bytes => {
				const buffer = new SharedArrayBuffer(32);
				new Uint8Array(buffer, 8, 16).set(bytes);
				return new DataView(buffer, 8, 16);
			},
		];
		for (const wrap of wraps) {
			const read = await rangeThroughView(wrap);
			expect({ handed: read.handed, refused: read.refused }).toEqual({ handed: 1, refused: "" });
			expect(Buffer.from(read.range ?? []).toString()).toBe(read.text.slice(0, 16));
		}
	}, 30_000);

	it("a stored session head whose part the client answers with nothing: the read is refused and held", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		try {
			let armed = false;
			let handed = 0;
			const client = rowsThrough(
				{
					options: sqlite.options,
					unsafe: sqlite.unsafe.bind(sqlite),
					transaction: sqlite.transaction.bind(sqlite),
				},
				row => {
					const part = row as { kind?: unknown; head?: unknown };
					if (armed && Number(part.kind) === 1 && part.head instanceof Uint8Array && part.head.byteLength > 0) {
						Reflect.set(row, "head", null);
						handed++;
					}
					return row;
				},
			);
			const storage = await SqlSessionStorage.create({ client, claims: false });
			const text = transcript(ID, "a stored session whose head the parts carry");
			await storage.writeText(FILE, text);
			// The control: the same read, with the part's own bytes, answers the stored header.
			expect((await storage.readStoredHeads([FILE], 16)).get(FILE)).toBe(text.slice(0, 16));
			armed = true;
			let observed: string | undefined;
			let refused = "";
			try {
				observed = (await storage.readStoredHeads([FILE], 16)).get(FILE);
			} catch (err) {
				refused = heldDriverText(toError(err));
			}
			expect(handed).toBe(1);
			expect(observed).toBeUndefined();
			expect(refused).toContain("no bytes in a required column");
			await storage.drain();
		} finally {
			await sqlite.end();
		}
	}, 30_000);

	/**
	 * A chunked read takes the row's own bytes from the start query's `head` where it starts inside them, which is
	 * a session an older version of this store wrote into its row (`DialectQueries.readChunksStart`): every write
	 * this version makes stores the session's bytes as parts and leaves the row's own content empty, so the head
	 * is the statement's empty value and holds none of the read. The row below is that older shape, written here
	 * through the client, and it is the one read that takes bytes from `readChunksStart.head`.
	 */
	async function olderRowThroughChunks(
		edit: (row: Record<string, unknown>) => boolean,
	): Promise<{ handed: number; read: string | undefined; refused: string; message: string; text: string }> {
		const sqlite = new SQL("sqlite://:memory:");
		const text = transcript(ID, `a session an older version wrote into its own row ${sequence++} `.repeat(3));
		let armed = false;
		let handed = 0;
		try {
			const client = rowsThrough(
				{
					options: sqlite.options,
					unsafe: sqlite.unsafe.bind(sqlite),
					transaction: sqlite.transaction.bind(sqlite),
				},
				row => {
					if (armed && edit(row as Record<string, unknown>)) handed++;
					return row;
				},
			);
			const storage = await SqlSessionStorage.create({ client, claims: false });
			await storage.writeText(FILE, text);
			await storage.drain();
			// The row as an older version left it: its own content holds the session, and it has no parts.
			await sqlite.unsafe(`UPDATE omp_session_files SET content = ?, byte_len = ? WHERE path = ?`, [
				text,
				Buffer.byteLength(text, "utf8"),
				FILE,
			]);
			await sqlite.unsafe(`DELETE FROM omp_session_files_parts WHERE path = ?`, [FILE]);
			await storage.refresh?.();
			const readAll = async (): Promise<string> => {
				const chunks: Uint8Array[] = [];
				for await (const chunk of storage.readChunks?.(FILE, 0) ?? []) chunks.push(chunk);
				return Buffer.concat(chunks).toString("utf8");
			};
			// The control: the same read, before any row is changed, answers the row's own bytes.
			expect(await readAll()).toBe(text);
			armed = true;
			let read: string | undefined;
			let refused = "";
			let message = "";
			try {
				read = await readAll();
			} catch (err) {
				message = toError(err).message;
				refused = heldDriverText(toError(err));
			}
			armed = false;
			await storage.drain();
			return { handed, read, refused, message, text };
		} finally {
			await sqlite.end();
		}
	}

	for (const [shape, leave] of Object.entries({
		null: (row: Record<string, unknown>) => {
			row.head = null;
		},
		"left out of the row": (row: Record<string, unknown>) => {
			delete row.head;
		},
		"as a view of no bytes": (row: Record<string, unknown>) => {
			row.head = new Uint8Array(0);
		},
	})) {
		it(`a chunked read of an older row whose head the client leaves ${shape}: refused, held, and no answer`, async () => {
			const probe = await olderRowThroughChunks(row => {
				if (!("content_len" in row) || Number(row.content_len) <= 0) return false;
				leave(row);
				return true;
			});
			// The control: the fixture did hand this read the start row whose own content holds the session.
			expect(probe.handed).toBe(1);
			expect(probe.read).toBeUndefined();
			expect(probe.refused).toMatch(/no bytes in a required column|fewer bytes than its own count/);
			expect(probe.message).toContain("readChunksStart.head");
		}, 30_000);
	}

	/**
	 * A streamed part comes back as its content, or as the cut of the part a read stops in. A client that answers
	 * the content column with `undefined` — a column it dropped — reached the engine's own `TypeError` where a
	 * literal `null` was already refused and held; both are the same missing column, and both are held now.
	 */
	for (const [shape, replacement] of Object.entries(withoutProjection)) {
		it(`a streamed part whose content the client answers with ${shape}: the read is refused and held`, async () => {
			const sqlite = new SQL("sqlite://:memory:");
			let armed = false;
			let handed = 0;
			try {
				const client = rowsThrough(
					{
						options: sqlite.options,
						unsafe: sqlite.unsafe.bind(sqlite),
						transaction: sqlite.transaction.bind(sqlite),
					},
					row => {
						if (armed && Reflect.has(row, "start_offset") && typeof Reflect.get(row, "content") === "string") {
							Reflect.set(row, "content", replacement);
							handed++;
						}
						return row;
					},
				);
				const storage = await SqlSessionStorage.create({ client, claims: false });
				const text = transcript(ID, "a session the parts stream");
				await storage.writeText(FILE, text);
				const read = storage.readChunks;
				if (!read) throw new Error("the store has no chunk reader");
				// The control: the same stream, with the parts' own content, reads the whole transcript.
				const whole: Uint8Array[] = [];
				for await (const chunk of read(FILE)) whole.push(chunk);
				expect(Buffer.concat(whole).toString()).toBe(text);
				armed = true;
				const refusal = await rejection(
					(async () => {
						for await (const chunk of read(FILE)) void chunk;
					})(),
				);
				expect(handed).toBeGreaterThan(0);
				// The store's own refusal, whose message names the read and the column, with the client's answer held
				// under it where every other client error of this store is read.
				expect({ name: refusal.name, message: refusal.message, held: heldDriverText(refusal) }).toEqual({
					name: "StoreError",
					message: expect.stringContaining("part.content"),
					held: expect.stringContaining("part.content"),
				});
				await storage.drain();
			} finally {
				await sqlite.end();
			}
		}, 30_000);
	}

	/**
	 * The same rule at each read point a caller reaches a byte column through, per row and in each shape a client
	 * can leave a column in (`null`, left out of the row, and an empty view): a part row is read only where it
	 * overlaps the window, so the read returns bytes from its column and a row without them, or with none of
	 * them, is refused; the session row's own column is the statement's own empty value where the window misses
	 * the row's content, which a client may answer with nothing and which means there what the statement meant.
	 */
	const readPoints: Record<
		string,
		{
			read: (storage: SqlSessionStorage) => Promise<unknown>;
			answer: (text: string) => unknown;
			part: string;
			session: string;
			/** The session row of this read's answer, as the client hands the rows back. */
			isSession: (row: Record<string, unknown>) => boolean;
		}
	> = {
		"a byte range": {
			read: async storage => utf8Decode(await storage.readBytesRange?.(FILE, 0, 16)),
			answer: text => text.slice(0, 16),
			part: "bytes",
			session: "bytes",
			// A range's rows carry their own count of its bytes: the session row of a stored session holds none.
			isSession: row => "want" in row && Number(row.want) === 0,
		},
		"a stored slice": {
			read: async storage => (await storage.readStoredSlices(FILE, 4096, 0))[0],
			answer: text => text,
			part: "head",
			session: "head",
			isSession: row => Number(row.kind) === 0,
		},
		"a text window": {
			read: async storage => (await storage.readTextFrom(FILE, 0)).text,
			answer: text => text,
			part: "bytes",
			session: "bytes",
			isSession: row => Number(row.kind) === 0,
		},
		"a batched stored head": {
			read: async storage => (await storage.readStoredHeads([FILE], 4096)).get(FILE),
			answer: text => text,
			part: "head",
			session: "head",
			isSession: row => Number(row.kind) === 0,
		},
	};

	/** The bytes of a range read, as the text they hold. */
	const utf8Decode = (bytes: Uint8Array | undefined): string | undefined =>
		bytes === undefined ? undefined : Buffer.from(bytes).toString("utf8");

	/** A store over one written transcript, every row of every answer after the write handed to `edit` first. */
	async function throughRows<T>(
		edit: (row: Record<string, unknown>) => boolean,
		act: (storage: SqlSessionStorage) => Promise<T>,
	): Promise<{ handed: number; value: T | undefined; refused: string; message: string; text: string }> {
		const sqlite = new SQL("sqlite://:memory:");
		const text = transcript(ID, `a stored transcript each read point reads back ${sequence++} `.repeat(4));
		let armed = false;
		let handed = 0;
		try {
			const client = rowsThrough(
				{
					options: sqlite.options,
					unsafe: sqlite.unsafe.bind(sqlite),
					transaction: sqlite.transaction.bind(sqlite),
				},
				row => {
					if (armed && edit(row as Record<string, unknown>)) handed++;
					return row;
				},
			);
			const storage = await SqlSessionStorage.create({ client, claims: false });
			await storage.writeText(FILE, text);
			armed = true;
			let value: T | undefined;
			let refused = "";
			let message = "";
			try {
				value = await act(storage);
			} catch (err) {
				message = toError(err).message;
				refused = heldDriverText(toError(err));
			}
			armed = false;
			await storage.drain();
			return { handed, value, refused, message, text };
		} finally {
			await sqlite.end();
		}
	}

	const leftWithout: Record<string, (row: Record<string, unknown>, key: string) => void> = {
		null: (row, key) => {
			row[key] = null;
		},
		"left out of the row": (row, key) => {
			delete row[key];
		},
		"as a view of no bytes": (row, key) => {
			row[key] = new Uint8Array(0);
		},
	};
	/** One row of this read's answer, the session's own or a part's, as the client hands them back. */
	const ofRow =
		(
			which: "part" | "session",
			column: string,
			isSession: (row: Record<string, unknown>) => boolean,
			leave: (row: Record<string, unknown>, key: string) => void,
		) =>
		(row: Record<string, unknown>): boolean => {
			if (!(column in row)) return false;
			if (isSession(row) !== (which === "session")) return false;
			leave(row, column);
			return true;
		};
	for (const [point, { read, answer, part, session, isSession }] of Object.entries(readPoints)) {
		for (const [shape, leave] of Object.entries(leftWithout)) {
			it(`${point}: a part row whose ${part} the client leaves ${shape} is refused, held, and answers nothing`, async () => {
				const probe = await throughRows(ofRow("part", part, isSession, leave), read);
				// The control: the fixture did hand this read a part row carrying the column it reads bytes from.
				expect(probe.handed).toBeGreaterThan(0);
				expect(probe.value).toBeUndefined();
				expect(probe.refused).toMatch(/no bytes in a required column|fewer bytes than its own count/);
				// The refusal a caller reads is the store's own, and names the read and the column it found empty.
				expect(probe.message).toContain("SqlSessionStorage:");
			}, 30_000);

			it(`${point}: the session row's own ${session}, which this window misses, left ${shape} reads on`, async () => {
				const probe = await throughRows(ofRow("session", session, isSession, leave), read);
				// The control: the fixture did hand this read the session row, whose column the window misses.
				expect(probe.handed).toBeGreaterThan(0);
				expect({ refused: probe.refused, value: probe.value }).toEqual({
					refused: "",
					value: answer(probe.text),
				});
			}, 30_000);
		}
	}

	/**
	 * A part row holds the bytes of the window it was selected for, and says how many they are. A client that
	 * answers with some of them — a view of the first three — is as short of the window as one that answers with
	 * none, and a read that took it would hand a caller a head, a window or a range with bytes missing from the
	 * middle of it and call that a successful read.
	 */
	for (const [point, { read, part, isSession }] of Object.entries(readPoints)) {
		it(`${point}: a part row whose ${part} the client cuts to its first three bytes is refused, held, and answers nothing`, async () => {
			const probe = await throughRows(row => {
				if (!(part in row) || isSession(row)) return false;
				const held = row[part];
				if (!(held instanceof Uint8Array) || held.byteLength <= 3) return false;
				row[part] = held.subarray(0, 3);
				return true;
			}, read);
			// The control: the fixture did hand this read a part row holding more than three bytes of the window.
			expect(probe.handed).toBeGreaterThan(0);
			expect(probe.value).toBeUndefined();
			expect(probe.refused).toContain("fewer bytes than its own count");
			expect(probe.message).toContain("SqlSessionStorage:");
		}, 30_000);
	}

	/**
	 * A range read's rows each say how many of the range's bytes they hold, and the read answers only from rows
	 * that hold the bytes their own count says they do. A part the range crosses holds at least one of them; a
	 * range of no width holds none anywhere, and there the statement's own empty value may come back as nothing.
	 */
	const partOfRange = (want: number) => (row: Record<string, unknown>) => "want" in row && Number(row.want) === want;
	for (const [shape, leave] of Object.entries({
		"with no bytes at all": (row: Record<string, unknown>) => {
			row.bytes = new Uint8Array(0);
		},
		"with fewer bytes than its own count": (row: Record<string, unknown>) => {
			row.bytes = (row.bytes as Uint8Array).subarray(0, 3);
		},
	})) {
		it(`a range across a part whose bytes the client answers ${shape}: refused, held, and no answer`, async () => {
			const probe = await throughRows(
				row => {
					if (!partOfRange(8)(row)) return false;
					leave(row);
					return true;
				},
				async storage => utf8Decode(await storage.readBytesRange?.(FILE, 4, 8)),
			);
			// The control: the fixture did hand this read the part row that holds the range's eight bytes.
			expect(probe.handed).toBe(1);
			expect(probe.value).toBeUndefined();
			expect(probe.refused).toContain("fewer bytes than its own count");
			expect(probe.message).toContain("readRange.bytes");
		}, 30_000);
	}

	it("a range of no width whose rows the client answers with nothing: reads on, and answers no bytes", async () => {
		const probe = await throughRows(
			row => {
				if (!partOfRange(0)(row) || !("bytes" in row)) return false;
				row.bytes = null;
				return true;
			},
			async storage => utf8Decode(await storage.readBytesRange?.(FILE, 4, 0)),
		);
		// The control: the fixture did hand this read rows that hold none of the range, both of them.
		expect(probe.handed).toBeGreaterThan(0);
		expect({ refused: probe.refused, value: probe.value }).toEqual({ refused: "", value: "" });
	}, 30_000);

	/**
	 * A row's own count of the bytes it holds is a column like any other, so a client may drop it, and a read that
	 * took a missing count for a count of none would answer the range from rows holding less of it than they say:
	 * the short read that passes for a whole one again. A row without its count is held to the whole window.
	 */
	it("a range across a part whose count of its own bytes the client drops, shortening them: refused, held, and no answer", async () => {
		const probe = await throughRows(
			row => {
				if (!partOfRange(8)(row)) return false;
				delete row.want;
				row.bytes = (row.bytes as Uint8Array).subarray(0, 3);
				return true;
			},
			async storage => utf8Decode(await storage.readBytesRange?.(FILE, 4, 8)),
		);
		// The control: the fixture did hand this read the part row that holds the range's eight bytes.
		expect(probe.handed).toBe(1);
		expect(probe.value).toBeUndefined();
		expect(probe.refused).toContain("fewer bytes than its own count");
		expect(probe.message).toContain("readRange.bytes");
	}, 30_000);

	it("a range across a part whose count the client drops while answering the window whole: reads its own bytes", async () => {
		const probe = await throughRows(
			row => {
				if (!partOfRange(8)(row)) return false;
				delete row.want;
				return true;
			},
			async storage => utf8Decode(await storage.readBytesRange?.(FILE, 4, 8)),
		);
		expect(probe.handed).toBe(1);
		expect({ refused: probe.refused, value: probe.value }).toEqual({ refused: "", value: probe.text.slice(4, 12) });
	}, 30_000);

	/**
	 * A window of no width asks for no bytes, wherever it starts: the statement projects an empty value for every
	 * row, each row's count of what it holds is zero, and the read answers empty text with the session's own size.
	 * Nothing of this is a client fault: these rows run on the driver as it is.
	 */
	it("a text window of no width reads empty text with the session's size, wherever it starts", async () => {
		const probe = await throughRows(
			() => false,
			async storage => {
				const size = await storage.statSync(FILE).size;
				const windows = await Promise.all(
					[0, 4, size].map(async at => {
						const read = await storage.readTextFrom(FILE, at, 0);
						return { text: read.text, size: read.size };
					}),
				);
				return windows;
			},
		);
		const size = Buffer.byteLength(probe.text);
		expect({ refused: probe.refused, value: probe.value }).toEqual({
			refused: "",
			value: [
				{ text: "", size },
				{ text: "", size },
				{ text: "", size },
			],
		});
	}, 30_000);

	it("the control: with every row as the database answered it, both of those ranges read their own bytes", async () => {
		const probe = await throughRows(
			() => false,
			async storage => ({
				crossing: utf8Decode(await storage.readBytesRange?.(FILE, 4, 8)),
				none: utf8Decode(await storage.readBytesRange?.(FILE, 4, 0)),
			}),
		);
		expect(probe.refused).toBe("");
		expect(probe.value).toEqual({ crossing: probe.text.slice(4, 12), none: "" });
	}, 30_000);

	it("the control: with every row as the database answered it, each read point reads its own bytes", async () => {
		const probe = await throughRows(
			() => false,
			async storage => ({
				range: utf8Decode(await storage.readBytesRange?.(FILE, 0, 16)),
				slices: (await storage.readStoredSlices(FILE, 4096, 0))[0],
				from: (await storage.readTextFrom(FILE, 0)).text,
				heads: (await storage.readStoredHeads([FILE], 4096)).get(FILE),
			}),
		);
		expect(probe.refused).toBe("");
		expect(probe.value).toEqual({
			range: probe.text.slice(0, 16),
			slices: probe.text,
			from: probe.text,
			heads: probe.text,
		});
	}, 30_000);

	/**
	 * The copy of a client's value is bounded. A row of a database is flat, so no driver reaches the bound; a value
	 * that holds itself would copy until the stack is spent, and the engine's `RangeError` names nothing of where it
	 * came from. Past the bound the statement is refused under the boundary's own words, held as a client error is,
	 * and the client's value reaches no message and no log line.
	 */
	const LEAF = "a client's own value";
	/** A value nested `depth` levels: `{ held: { held: ... { leaf } } }`. */
	const nested = (depth: number): object => {
		let value: object = { leaf: LEAF };
		for (let left = depth; left > 0; left--) value = { held: value };
		return value;
	};
	/** `sqlite` as a client whose every row brings a field `deep`, the value `value()` gives. */
	const rowsHolding = (sqlite: SQL, value: () => unknown): SqlSessionStorageClient =>
		rowsThrough(
			{
				options: sqlite.options,
				unsafe: sqlite.unsafe.bind(sqlite),
				transaction: sqlite.transaction.bind(sqlite),
			},
			row => Object.assign(row, { deep: value() }),
		);

	const tooDeep: Record<string, () => unknown> = {
		"nested past the bound": () => nested(200),
		"that holds itself": () => {
			const held: Record<string, unknown> = { leaf: LEAF };
			held.self = held;
			return held;
		},
	};
	for (const [shape, value] of Object.entries(tooDeep)) {
		it(`a row with a field ${shape}: the statement is refused, held, and the refusal names the bound`, async () => {
			const sqlite = new SQL("sqlite://:memory:");
			const logged = loggedText();
			try {
				const outcome = await rejection(
					SqlSessionStorage.create({ client: rowsHolding(sqlite, value), claims: false }),
				);
				expect(heldDriverText(outcome)).toContain("nests deeper than 64 levels");
				// The client's value is in no message the caller reads, and in no log line.
				expect(Bun.inspect(outcome, { depth: 8 })).not.toContain(LEAF);
				expect(logged()).not.toContain(LEAF);
			} finally {
				await sqlite.end();
			}
		}, 30_000);
	}

	it("the control: a row with a field nested inside the bound is copied, and the store reads what it wrote", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		try {
			const storage = await SqlSessionStorage.create({
				client: rowsHolding(sqlite, () => nested(40)),
				claims: false,
			});
			const text = transcript(ID, "a row the copy keeps whole");
			await storage.writeText(FILE, text);
			expect(await storage.readText(FILE)).toBe(text);
			await storage.drain();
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
			expect(error.message).toBe(
				"SqlSessionStorage: the store's login lacks privileges the store uses on its tables (SELECT, INSERT, " +
					`UPDATE and DELETE on each). Grant it DELETE on table ${options.table}_blobs.`,
			);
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

// A start-up's lock check that a MySQL or MariaDB server refuses for want of a privilege (error 1142, or 1143 for a
// column) gives the refusal the grants check before it gives, for the lease table: a refused read of the lease table
// leaves the store unable to claim, and the remedy is the grants, not the server's bare codes.
describe.skipIf(!MYSQL)("a MySQL start-up's lock check refused for want of a privilege", () => {
	for (const errno of [1142, 1143]) {
		it(`gives the grants refusal for the lease table, its codes and the text held (error ${errno})`, async () => {
			const { client, options, drop } = freshMysql(real =>
				refusingStatements(
					real,
					query => /FOR SHARE NOWAIT|LOCK IN SHARE MODE NOWAIT/.test(query),
					planted({ code: "ERR_MYSQL_SERVER_ERROR", errno, sqlState: "42000" }),
				),
			);
			try {
				const logged = loggedText();
				const error = await rejection(SqlSessionStorage.create({ client, ...options, claims: true }));
				expect({
					name: error.name,
					message: error.message,
					errno: Reflect.get(heldDriver(error), "errno"),
				}).toEqual({
					name: "StoreError",
					message:
						"SqlSessionStorage: the store's login lacks privileges the store uses on its tables (SELECT, " +
						"INSERT, UPDATE and DELETE on each). Grant it SELECT, INSERT, UPDATE and DELETE on table " +
						`${options.leaseTable}.`,
					errno,
				});
				expectHeldOnly(error, logged);
			} finally {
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
		"client.unsafe apply",
		"options get adapter",
		"options get filename",
	],
	postgres: [
		"client get options",
		"client get reserve",
		"client.reserve apply",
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
 * the refusals {@link CENSUS_REFUSALS} names in a write, then releases its claim and drains. It records the client
 * and what it gives, but not what the calls answer: recorded, each read of an answer and of each field of each row
 * would plant a run of its own (on PostgreSQL about 8,000 more, about twenty minutes). {@link answerCensus} records
 * those over a smaller scenario.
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
								{ answers: false },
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
 * The members of what calls answer each database's answer census must reach, each item's index as `N`
 * ({@link answerMember}), so a census that recorded no answer cannot pass: an answer's `then` (read and called), its
 * `command`, a row's keys and the fields the store reads where it once read them outside its guard (SQLite's
 * `timeout` of `PRAGMA busy_timeout`, MySQL's `version`, PostgreSQL's read-only `setting` and its claim's `locked`),
 * and a stored session's `content`.
 */
const ANSWER_REACHES: Record<SqlSessionStorageAdapter, string[]> = {
	sqlite: [
		"client.unsafe.result get command",
		"client.unsafe.result get then",
		"client.unsafe.result.N get content",
		"client.unsafe.result.N get timeout",
		"client.unsafe.result.N ownKeys",
		"client.unsafe.result.then apply",
	],
	postgres: [
		"client.reserve.result get then",
		"reserved.unsafe.result get command",
		"reserved.unsafe.result get then",
		"reserved.unsafe.result.N get content",
		"reserved.unsafe.result.N get locked",
		"reserved.unsafe.result.N get setting",
		"reserved.unsafe.result.then apply",
	],
	mysql: [
		"client.transaction.result get then",
		"client.unsafe.result get command",
		"client.unsafe.result get then",
		"client.unsafe.result.N get content",
		"client.unsafe.result.N get version",
		"client.unsafe.result.then apply",
		"transaction.unsafe.result get then",
	],
};

/**
 * A store on a database of its own on `adapter`, through a client recorded with what each call answers and each
 * row of a statement's answer: it opens, claims a session, writes it, reads it back and releases its claim. Its
 * lease beats no heartbeat in that time, so each run meets the same answers in each step. It plants the first access
 * at each consumption point ({@link censusPoint}: a site and what was read there, an answer's item at any index), not
 * each access: PostgreSQL's start-up alone reads about 6,000 answers and rows at a few dozen points, and a census of
 * each would plant about 8,000 runs. Each point is planted on the first access of it the first run made.
 */
function answerCensus(adapter: SqlSessionStorageAdapter, url: string): CensusScenario {
	return {
		planted: () => new Error(ECHO),
		sentinel: SENTINEL,
		point: censusPoint,
		async run({ recorder, step, cleanup }) {
			const db = await openLeaseDb(adapter, url);
			try {
				const opened: { storage?: SqlSessionStorage; release?: (() => void) | null | undefined } = {};
				await step("open", async () => {
					opened.storage = await db.open({ lease: STILL, wrap: client => recorder.client(client) });
				});
				const store = opened.storage;
				if (!store) return;
				const file = path.join(db.dir.path(), "sessions", "-census-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
				await step("claim", async () => {
					opened.release = await store.acquireSessionClaim?.(ID, file);
				});
				await step("write", () => store.writeText(file, transcript(ID, "census")));
				await step("read", () => store.readText(file));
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
 * Where a census names the store boundary's accesses (see "What a site is" at the head of `recording-client.ts`), each
 * found by its text in the store's module, as its line number moves when the store changes. `boundary`: the
 * `return get();` of `read` in `heldErrorsClient`, which names each read below `options` and each call made through
 * `read`. `transaction`: the line where the boundary's async `transaction` calls the client's `transaction()` itself.
 */
async function boundarySites(): Promise<{ boundary: string; transaction: string }> {
	const file = Bun.resolveSync("@oh-my-pi/pi-coding-agent/session/sql-session-storage", import.meta.dir);
	const lines = (await Bun.file(file).text()).split("\n");
	const start = lines.findIndex(line => line.startsWith("function heldErrorsClient("));
	const end = lines.findIndex((line, index) => start >= 0 && index > start && line === "}");
	const after = (from: number, text: string): number =>
		lines.findIndex((line, index) => from >= 0 && index > from && index < end && line.includes(text));
	const read = after(start, "const read = <T>(get: () => T): T => {");
	const returned = after(read, "return get();");
	const transaction = after(start, "client.transaction(");
	if (returned < 0 || returned - read > 3 || transaction < 0) {
		throw new Error(`no \`return get();\` of \`read\` or \`client.transaction(\` in heldErrorsClient, in ${file}`);
	}
	const storeFile = file.split("/").slice(-2).join("/");
	return {
		boundary: `${storeFile}:${returned + 1}:${(lines[returned] ?? "").indexOf("get();") + 1}`,
		transaction: `${storeFile}:${transaction + 1}:${(lines[transaction] ?? "").indexOf("transaction(") + 1}`,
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

	it("the census's control for what a call answers: a read of a row a call gave is held where a catch holds it, and shown where none does", async () => {
		const census = await clientCensus({
			planted: planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
			sentinel: SENTINEL,
			async run({ recorder, step }) {
				// A client whose statement answers at once, with one row: no promise, so each read is one of the row. The
				// call planted rejecting gives a promise instead, which this code never takes.
				const client = recorder.client({ unsafe: () => [{ timeout: 0, version: "8.4" }] });
				await step("held", async () => {
					try {
						void client.unsafe()[0]?.timeout;
					} catch (err) {
						throw SqlDriverError.of(err);
					}
				});
				await step("shown", async () => {
					void client.unsafe()[0]?.version;
				});
			},
		});
		const answers = census.entries.filter(entry => entry.on.includes(".result"));
		expect(answers.map(entry => `${entry.step}: ${censusMember(entry)}: ${entry.route}`)).toEqual([
			"held: client.unsafe.result get 0: held",
			"held: client.unsafe.result.0 get timeout: held",
			"shown: client.unsafe.result get 0: shown",
			"shown: client.unsafe.result.0 get version: shown",
		]);
		// The census takes each rejection it plants: one nothing took is let go, and the test runner never sees it. Had
		// the runner seen it, it would have failed this test at once and put the census's spies back under it, and the
		// reads planted after it would read dropped.
		const rejections = census.entries.filter(entry => entry.mode === "reject");
		expect(rejections.map(entry => `${entry.step}: ${censusMember(entry)}: ${entry.route}`)).toEqual([
			"held: client.unsafe apply: dropped",
			"shown: client.unsafe apply: dropped",
		]);
	});

	it("a census of a SQLite start-up plants each read of a statement's answer the client itself sees made: its then, read and called, its command and a row's field", async () => {
		const seen: AnswerPoint[][] = [];
		const census = await clientCensus({
			planted: planted({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "XX000" }),
			sentinel: SENTINEL,
			async run({ recorder, step }) {
				const sqlite = new SQL("sqlite://:memory:");
				const met: AnswerPoint[] = [];
				seen.push(met);
				try {
					await step("open", async () => {
						const client = recorder.client(answeringClient(sqlite, point => met.push(point)));
						await SqlSessionStorage.create({ client, claims: false });
					});
				} finally {
					await sqlite.end();
				}
			},
		});
		// The control, counted by the client and not by the recorder: the first run met each point once.
		expect(seen[0]).toEqual([...ANSWER_POINTS]);
		expect(census.baseline.shown).toBe(false);
		const where: Record<AnswerPoint, string> = {
			"then read": "client.unsafe.result get then",
			"then call": "client.unsafe.result.then apply",
			command: "client.unsafe.result get command",
			"row timeout": "client.unsafe.result.0 get timeout",
		};
		const members = censusMembers(census.entries);
		expect(ANSWER_POINTS.filter(point => !members.includes(where[point]))).toEqual([]);
		// The call that gave the answer is planted throwing and rejecting, and every read and call is held.
		const calls = census.entries.filter(entry => censusMember(entry) === "client.unsafe apply");
		expect(new Set(calls.map(entry => entry.mode))).toEqual(new Set(["throw", "reject"]));
		expect(outsideTheBoundary(census.entries)).toEqual([]);
	}, 60_000);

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

	/**
	 * Two calls of `read` in the step `twice`: the first under a `catch` that holds a throw there, the second where
	 * nothing does.
	 */
	const twiceInOneStep = (read: (client: SqlSessionStorageClient) => unknown): CensusScenario => ({
		planted: planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
		sentinel: SENTINEL,
		async run({ recorder, step }) {
			const client = recorder.client(noDatabase({ adapter: "sqlite" }));
			await step("twice", async () => {
				try {
					read(client);
				} catch (err) {
					SqlDriverError.of(err);
				}
				read(client);
			});
		},
	});

	it("two accesses at one site in one step are its first and its second, each planted: the held one held, the next shown", async () => {
		// The read is no call in tail position, so the function that makes it keeps its frame: one site, its line.
		const census = await clientCensus(
			twiceInOneStep(client => {
				void Reflect.get(client, "options");
			}),
		);
		expect(
			census.entries.map(entry => `${entry.step}: ${censusMember(entry)} #${entry.occurrence}: ${entry.route}`),
		).toEqual(["twice: client get options #1: held", "twice: client get options #2: shown"]);
		const [first] = census.entries;
		expect(first?.site).toContain("sql-session-driver-text.test.ts:");
		expect(census.entries.map(entry => entry.site)).toEqual([first?.site, first?.site]);
	});

	it("an access a function makes in a tail call is met at the line that called the function, a site of its own each time", async () => {
		// An arrow function whose body is a call ends in that call: JavaScriptCore drops its frame there (a proper
		// tail call, in strict code), so each access takes the site of the line in the step that called it.
		const census = await clientCensus(twiceInOneStep(client => Reflect.get(client, "options")));
		expect(
			census.entries.map(entry => `${entry.step}: ${censusMember(entry)} #${entry.occurrence}: ${entry.route}`),
		).toEqual(["twice: client get options #1: held", "twice: client get options #1: shown"]);
		const [first, second] = census.entries.map(entry => entry.site);
		expect([first, second]).toEqual([
			expect.stringContaining("sql-session-driver-text.test.ts:"),
			expect.stringContaining("sql-session-driver-text.test.ts:"),
		]);
		expect(first).not.toBe(second);
	});

	it("a checkout path with a space changes no site: the recorder knows its own frames by their whole path", () => {
		const test = "packages/coding-agent/test/session/sql-session-driver-text.test.ts";
		/**
		 * The stack of a read recorded in a checkout at `root`, as JavaScriptCore prints it: the recorder's own frames
		 * (where the site is taken, the trap), then this file's line `line` that made the read, a frame with a name
		 * (`at <name> (<path>:<line>:<column>)`) or, `bare`, without one (`at <path>:<line>:<column>`).
		 */
		const siteIn = (root: string, line: number, bare: boolean): string => {
			const own = `${root}/packages/coding-agent/test/helpers/recording-client.ts`;
			const reader = bare ? `${root}/${test}:${line}:26` : `<anonymous> (${root}/${test}:${line}:26)`;
			const frames = [`codeSite (${own}:172:9)`, `#note (${own}:396:40)`, `get (${own}:276:28)`, reader];
			return stackSite(["Error", ...frames.map(frame => `    at ${frame}`)].join("\n"), own);
		};
		const roots = ["/home/ci/src", "/home/ci/my checkout", "/home/ci/a (copy) of it"];
		// Two reads at two lines are two sites, each this file's line. Cut at a space, the path of the recorder's own
		// frame would not be its own, and both reads would be named at that frame's line: one site, so a census whose
		// planted run met the two in another order than its first run would plant one where it meant the other.
		const expected = [
			"session/sql-session-driver-text.test.ts:16:26",
			"session/sql-session-driver-text.test.ts:20:26",
		];
		for (const bare of [false, true]) {
			expect(roots.map(root => [root, siteIn(root, 16, bare), siteIn(root, 20, bare)])).toEqual(
				roots.map(root => [root, ...expected]),
			);
		}
	});

	it("the engine's own frames of a module at a path with a space and parentheses, loaded by its path or its file:// URL: two reads at two lines are two sites of this file", async () => {
		const SITE = /^session\/sql-session-driver-text\.test\.ts:\d+:\d+$/;
		const helper = Bun.resolveSync("../helpers/stack-capture", import.meta.dir);
		// A copy of the helper where a checkout with a space and parentheses in its path would hold it.
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp census (copy) ")));
		try {
			const dir = path.join(root, "my checkout", "packages", "coding-agent", "test", "helpers");
			fs.mkdirSync(dir, { recursive: true });
			const loads = [
				{ file: path.join(dir, "stack-capture.ts"), byUrl: false },
				{ file: path.join(dir, "stack-capture-url.ts"), byUrl: true },
			];
			for (const { file, byUrl } of loads) {
				fs.copyFileSync(helper, file);
				// Loaded from where the copy is, made at run time: how the engine prints that path is what the row reads.
				const capture = (await import(byUrl ? pathToFileURL(file).href : file)) as typeof StackCapture;
				const stacks: string[] = [];
				const target = capture.capturing({ read: 1 }, stacks);
				void target.read;
				void target.read;
				// The control: the engine printed the module's own frames with its whole path, space and parentheses in
				// it (or that path's URL), so a parser that cut the path there would not know them as the module's.
				expect(capture.HERE).toBe(file);
				const printed = stacks.map(
					stack => stack.includes(`${file}:`) || stack.includes(`${pathToFileURL(file)}:`),
				);
				expect(printed).toEqual([true, true]);
				const sites = stacks.map(stack => stackSite(stack, capture.HERE));
				expect(sites).toEqual([expect.stringMatching(SITE), expect.stringMatching(SITE)]);
				expect(sites[0]).not.toBe(sites[1]);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("a frame's path in each form a frame may print it, a Windows path with its drive letter or a file:// URL, is compared whole and named as a POSIX path is", () => {
		/**
		 * A read's site, from a stack whose frames give paths at `frameRoot` (parts joined by `separator`): the
		 * recorder's own frame, which is at `own` under `ownRoot`, then the reader's, with a name or `bare`.
		 */
		const site = (ownRoot: string, frameRoot: string, separator: string, bare: boolean): string => {
			const own = [ownRoot, "helpers", "recording-client.ts"].join(separator);
			const frame = (name: string, location: string) =>
				bare ? `    at ${location}` : `    at ${name} (${location})`;
			const ownFrame = frame("codeSite", `${[frameRoot, "helpers", "recording-client.ts"].join(separator)}:172:9`);
			const reader = frame("reader", `${[frameRoot, "session", "reader.ts"].join(separator)}:16:26`);
			return stackSite(["Error", ownFrame, reader].join("\n"), own);
		};
		const forms: Array<[string, string, string, string]> = [
			["a POSIX path (the control)", "/home/ci/my checkout", "/home/ci/my checkout", "/"],
			["a Windows path, its own separators", "C:\\ci\\my checkout", "C:\\ci\\my checkout", "\\"],
			["a Windows path, forward slashes", "C:/ci/my checkout", "C:/ci/my checkout", "/"],
			[
				"a Windows path, a lower case drive letter in the frames",
				"C:\\ci\\my checkout",
				"c:\\ci\\my checkout",
				"\\",
			],
			["file:// URLs of a POSIX path", "/home/ci/my checkout", "file:///home/ci/my%20checkout", "/"],
			["file:// URLs of a Windows path", "C:\\ci\\my checkout", "file:///C:/ci/my%20checkout", "/"],
		];
		expect(
			forms.map(([form, ownRoot, frameRoot, separator]) => [
				form,
				site(ownRoot, frameRoot, separator, false),
				site(ownRoot, frameRoot, separator, true),
			]),
		).toEqual(forms.map(([form]) => [form, "session/reader.ts:16:26", "session/reader.ts:16:26"]));
		// A Windows recorder whose frames name an anonymous reader, and a recorder known by its path whose own frame is
		// a URL above a reader's URL and a plain path: each names the reader's frame.
		const windows = "C:\\ci\\src\\packages\\coding-agent\\test\\helpers\\recording-client.ts";
		const posix = "/home/ci/src/packages/coding-agent/test/helpers/recording-client.ts";
		const stacks = {
			windows: [
				"Error",
				`    at codeSite (${windows}:172:9)`,
				"    at <anonymous> (C:\\ci\\src\\packages\\coding-agent\\test\\session\\x.test.ts:16:26)",
			],
			url: [
				"Error",
				`    at codeSite (file://${posix}:172:9)`,
				"    at <anonymous> (file:///home/ci/src/packages/coding-agent/test/session/x.test.ts:16:26)",
				"    at outer (/home/ci/src/packages/coding-agent/test/session/y.test.ts:30:5)",
			],
		};
		expect({
			windows: stackSite(stacks.windows.join("\n"), windows),
			url: stackSite(stacks.url.join("\n"), posix),
		}).toEqual({ windows: "session/x.test.ts:16:26", url: "session/x.test.ts:16:26" });
	});

	/** Each store census, run once for the rows that read it: one for each database and URL. */
	const storeCensuses = new Map<string, Promise<Census>>();
	const storeCensusOn = (adapter: SqlSessionStorageAdapter, url: string): Promise<Census> => {
		const key = JSON.stringify([adapter, url]);
		const census = storeCensuses.get(key) ?? clientCensus(storeCensus(adapter, url));
		storeCensuses.set(key, census);
		return census;
	};

	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`${adapter}: every read and call, from open to close, is held`,
			async () => {
				const census = await storeCensusOn(adapter, url ?? "");
				// The scenario ran to its refusal, which the store met as a held error.
				expect(census.baseline.shown).toBe(false);
				expect(census.baseline.outcome.map(line => line.slice(0, line.indexOf(":")))).toContain("refusal");
				expect(censusMembers(census.entries)).toEqual(expect.arrayContaining(CENSUS_REACHES[adapter]));
				expect(outsideTheBoundary(census.entries)).toEqual([]);
				// The recorder records a description as its lookup alone, and nothing below it (see the head of
				// `recording-client.ts`): the store makes none.
				expect(census.entries.filter(entry => entry.trap === "describe").map(censusLine)).toEqual([]);
			},
			600_000,
		);

		it.skipIf(!url)(
			`${adapter}: the store's boundary names each read below options, and each call it makes through its read, at that read's \`return get();\`, not at the line that wrote it; the client's transaction() keeps its own line`,
			async () => {
				const sites = await boundarySites();
				const census = await storeCensusOn(adapter, url ?? "");
				const reaches = CENSUS_REACHES[adapter];
				const transaction = "client.transaction apply";
				// The store's `read` is given each of these as an arrow function whose body is the read or the call, a
				// tail call: `options.adapter` is read in the `field` of the store's `options` getter, named at `read`.
				const throughRead = census.entries.filter(
					entry => (entry.on === "options" || entry.trap === "apply") && censusMember(entry) !== transaction,
				);
				const viaRead = reaches.filter(
					member => (member.startsWith("options ") || member.endsWith(" apply")) && member !== transaction,
				);
				expect(censusMembers(throughRead)).toEqual(expect.arrayContaining(viaRead));
				const offBoundary = throughRead.filter(entry => entry.route !== "held" || entry.site !== sites.boundary);
				expect(offBoundary.map(censusLine)).toEqual([]);
				// The boundary's async `transaction` calls the client's `transaction()` itself, not through `read`: the
				// call keeps that line. Only the MySQL census meets it.
				const transactions = census.entries.filter(entry => censusMember(entry) === transaction);
				expect(transactions.length > 0).toBe(reaches.includes(transaction));
				const offOwn = transactions.filter(entry => entry.route !== "held" || entry.site !== sites.transaction);
				expect(offOwn.map(censusLine)).toEqual([]);
				// The control: a read of a member of the client, a transaction handle or a reserved connection is no call,
				// so it keeps its own line in the store's module. Some of the engine's own reads of `then` have no frame.
				const reads = census.entries.filter(entry => entry.on !== "options" && entry.trap === "get" && entry.site);
				const ownReads = reaches.filter(member => member.includes(" get ") && !member.startsWith("options "));
				expect(censusMembers(reads)).toEqual(expect.arrayContaining(ownReads));
				const storeModule = sites.boundary.slice(0, sites.boundary.indexOf(":") + 1);
				const notOwn = reads.filter(entry => entry.site === sites.boundary || !entry.site.startsWith(storeModule));
				expect(notOwn.map(censusLine)).toEqual([]);
			},
			600_000,
		);
	}

	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`${adapter}: every point where the store reads what a call answers or a row, from open to its claim's release, is held`,
			async () => {
				const census = await clientCensus(answerCensus(adapter, url ?? ""));
				expect(census.baseline.shown).toBe(false);
				expect(census.baseline.outcome).toEqual([]);
				// A census that recorded no answer has observed nothing: it fails here, never passes.
				const answers = census.entries.filter(entry => entry.on.includes(".result"));
				expect(answers.length).toBeGreaterThan(0);
				const members = new Set(census.entries.map(answerMember));
				expect(ANSWER_REACHES[adapter].filter(member => !members.has(member))).toEqual([]);
				expect(outsideTheBoundary(census.entries)).toEqual([]);
			},
			300_000,
		);
	}
});

/**
 * Where the recorder cannot see, the census fails, naming the path; it never passes without what it did not see.
 * A proxy must give a nonconfigurable, nonwritable property's own value, so a recording client of a client that
 * holds its `options` that way gives the raw `options`, and a read of `options.adapter` there is never recorded or
 * planted, whether the first run or only a planted run makes it. `instrument()` cannot take the place of a member a
 * client holds nonconfigurable. The controls are the same reads where the recorder can see: each is planted, and
 * routed. A value the recorder gives as it is (a description's value, the client's prototype) does not fail the
 * census, and nothing beneath it is recorded: the last two rows pin that as it is.
 */
describe("the census fails naming each path where the recorder cannot see", () => {
	/** A client of no database that holds its `options` as a nonconfigurable, nonwritable property. */
	const fixedOptions = (): SqlSessionStorageClient =>
		Object.defineProperty(noDatabase({ adapter: "sqlite" }), "options", { configurable: false, writable: false });

	/** A read of `options.adapter`, in the step `adapter`, through a recording client of `client`. */
	const adapterRead = (client: SqlSessionStorageClient): CensusScenario => ({
		planted: planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
		sentinel: SENTINEL,
		async run({ recorder, step }) {
			const recorded = recorder.client(client);
			await step("adapter", async () => {
				void recorded.options.adapter;
			});
		},
	});

	it("the control: beneath options the recorder can wrap, options.adapter is planted, also beneath a frozen client's getter", async () => {
		const options = { adapter: "sqlite" };
		// A frozen client's getter binds no proxy to what it gives: only a fixed value, or a getter left out, does.
		const frozen = Object.freeze(Object.defineProperty(noDatabase(options), "options", { get: () => options }));
		for (const client of [noDatabase({ adapter: "sqlite" }), frozen]) {
			const census = await clientCensus(adapterRead(client));
			expect(census.entries.map(entry => `${entry.step}: ${censusMember(entry)}: ${entry.route}`)).toEqual([
				"adapter: client get options: shown",
				"adapter: options get adapter: shown",
			]);
		}
	});

	it("options held nonconfigurable and nonwritable fail the census, which names client.options and the line that read it", async () => {
		const error = await rejection(clientCensus(adapterRead(fixedOptions())));
		const [first, ...paths] = error.message.split("\n");
		expect(first).toBe("the census cannot see 1 path, so it plants nothing read or called there:");
		expect(paths).toHaveLength(1);
		expect(paths[0]).toMatch(
			/^- client\.options, at \S*sql-session-driver-text\.test\.ts:\d+:\d+ in step "adapter": a nonconfigurable, nonwritable property, whose own value a proxy must give as it is/,
		);
	});

	it("a path only a planted run meets, on a way the first run did not take, fails the census too", async () => {
		const census = clientCensus({
			planted: planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
			sentinel: SENTINEL,
			async run({ recorder, step }) {
				const recorded = recorder.client(fixedOptions());
				await step("error path", async () => {
					try {
						void recorded.unsafe;
					} catch {
						// Only where the read of `unsafe` threw, which the first run never met.
						void recorded.options.adapter;
					}
				});
			},
		});
		const error = await rejection(census);
		const [first, ...paths] = error.message.split("\n");
		expect(first).toBe("the census cannot see 1 path, so it plants nothing read or called there:");
		expect(paths).toHaveLength(1);
		expect(paths[0]).toMatch(
			/^- client\.options, at \S*sql-session-driver-text\.test\.ts:\d+:\d+ in step "error path": a nonconfigurable, nonwritable property/,
		);
	});

	it("a member instrument() cannot take the place of fails the census, named; one it can is planted and put back", async () => {
		/** Reads of `members` of `client` itself, recorded as `the client itself`, in the step `read`. */
		const ownReads = (client: SqlSessionStorageClient, members: readonly string[]): CensusScenario => ({
			planted: planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
			sentinel: SENTINEL,
			async run({ recorder, step }) {
				const restore = recorder.instrument(client, members, "the client itself");
				try {
					await step("read", async () => {
						for (const member of members) void Reflect.get(client, member);
					});
				} finally {
					restore();
				}
			},
		});
		// Its `options` is nonconfigurable but writable: a proxy of it may wrap `options`; no accessor can replace it.
		const client = Object.defineProperty(noDatabase({ adapter: "sqlite" }), "options", { configurable: false });
		const unsafe = Reflect.getOwnPropertyDescriptor(client, "unsafe");
		// The control: `unsafe`, whose place an accessor can take, is planted.
		const census = await clientCensus(ownReads(client, ["unsafe"]));
		expect(census.entries.map(entry => `${entry.step}: ${censusMember(entry)}: ${entry.route}`)).toEqual([
			"read: the client itself get unsafe: shown",
		]);
		const error = await rejection(clientCensus(ownReads(client, ["unsafe", "options"])));
		const [first, ...paths] = error.message.split("\n");
		expect(first).toBe("the census cannot see 1 path, so it plants nothing read or called there:");
		expect(paths).toHaveLength(1);
		expect(paths[0]).toMatch(
			/^- the client itself\.options, at \S*sql-session-driver-text\.test\.ts:\d+:\d+ in step "": the client lets no accessor take its place/,
		);
		// Each run put `unsafe` back as it was.
		expect(Reflect.getOwnPropertyDescriptor(client, "unsafe")).toEqual(unsafe);
	});

	it("a description's value is the client's own: the census records the lookup alone and does not fail, and a getter below that value runs unseen", async () => {
		/**
		 * A read of `options.adapter` in the step `adapter`, through what `reach` gives of a recording client whose
		 * `options.adapter` is a getter that counts its runs.
		 */
		const adapterThrough = (reach: (client: SqlSessionStorageClient) => unknown) => {
			const runs = { count: 0 };
			const scenario: CensusScenario = {
				planted: planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
				sentinel: SENTINEL,
				async run({ recorder, step }) {
					const client = recorder.client(
						noDatabase({
							get adapter() {
								runs.count++;
								return "sqlite";
							},
						}),
					);
					await step("adapter", async () => {
						void Reflect.get(reach(client) as object, "adapter");
					});
				},
			};
			return { runs, scenario };
		};
		// The control: through a read of `options`, the getter is recorded and planted.
		const read = adapterThrough(client => client.options);
		const seen = await clientCensus(read.scenario);
		expect(seen.entries.map(entry => `${entry.step}: ${censusMember(entry)}: ${entry.route}`)).toEqual([
			"adapter: client get options: shown",
			"adapter: options get adapter: shown",
		]);
		expect(read.runs.count).toBe(1);
		// Through the description's value: the lookup is the one access, and the getter ran in the first run unseen.
		const described = adapterThrough(client => Reflect.getOwnPropertyDescriptor(client, "options")?.value);
		const census = await clientCensus(described.scenario);
		expect(census.entries.map(entry => `${entry.step}: ${censusMember(entry)}: ${entry.route}`)).toEqual([
			"adapter: client describe options: shown",
		]);
		expect(described.runs.count).toBe(1);
	});

	it("the client's prototype is not recorded: a method called through it is neither recorded nor planted, and the census does not fail", async () => {
		/** A client whose `ping`, a method of its prototype, counts the times it ran to its end. */
		class PingingClient {
			readonly options = { adapter: "sqlite" };
			pings = 0;
			ping(): string {
				this.pings++;
				return "pong";
			}
		}
		/** A call of `ping`, in the step `ping`, made by `reach` with a recording client. */
		const pingThrough = (reach: (client: PingingClient) => unknown) => {
			const raw = new PingingClient();
			const scenario: CensusScenario = {
				planted: planted({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
				sentinel: SENTINEL,
				async run({ recorder, step }) {
					const client = recorder.client(raw);
					await step("ping", async () => {
						// Awaited, so a planted rejection reaches the step.
						await reach(client);
					});
				},
			};
			return { raw, scenario };
		};
		// The control: through the client, the read of `ping` and its call are recorded and planted.
		const through = pingThrough(client => client.ping());
		const seen = await clientCensus(through.scenario);
		expect(
			seen.entries.map(entry => `${entry.step}: ${censusMember(entry)} (${entry.mode}): ${entry.route}`),
		).toEqual([
			"ping: client get ping (throw): shown",
			"ping: client.ping apply (throw): shown",
			"ping: client.ping apply (reject): shown",
		]);
		// Through the prototype: neither the read of `ping` nor its call is recorded, only what `ping` reads and
		// writes of the client it was called on (its write of `pings` describes that property first).
		const prototype = pingThrough(client => (Object.getPrototypeOf(client) as PingingClient).ping.call(client));
		const census = await clientCensus(prototype.scenario);
		expect(
			census.entries.map(entry => `${entry.step}: ${censusMember(entry)} (${entry.mode}): ${entry.route}`),
		).toEqual(["ping: client get pings (throw): shown", "ping: client describe pings (throw): shown"]);
		// `ping` ran to its end in the first run; each planted run stopped it before its write.
		expect(prototype.raw.pings).toBe(1);
	});
});

/**
 * Whether the store holds an error already is the store's own record of the errors it made, never the error's
 * prototype: a client's error can take `SqlDriverError.prototype` (or a proxy can answer it) without the store's
 * constructor ever reading it. And the store calls no function it finds on a client's value: an aggregate's members
 * and a statement's rows are read by `length` and index, through the engine's own `Reflect.get` taken when the
 * store's modules loaded, into arrays of the store's own, so a `map`, `some` or iterator that the client's array
 * brings (as its own member or through a prototype of the client's) never runs; nor does a `call` found on the
 * client's `end` or `reserve`. Each row counts the calls of what the client's value brings, and expects none.
 */
describe("a client's error that takes the store's prototype, or a client's array that brings functions of its own", () => {
	/**
	 * What opening a store on a SQLite database of its own ends with, when each statement it sends rejects with
	 * `error`: what `create` rejected with, how many statements were sent, and every log line and console warning or
	 * error meanwhile.
	 */
	async function refusedOpening(error: unknown): Promise<{ outcome: unknown; sent: number; logged: string }> {
		const sqlite = new SQL("sqlite://:memory:");
		const logged = loggedText();
		let sent = 0;
		try {
			const client: SqlSessionStorageClient = {
				options: sqlite.options,
				unsafe: () => {
					sent++;
					return Promise.reject(error);
				},
				transaction: callback => sqlite.transaction(callback),
			};
			const outcome = await SqlSessionStorage.create({ client, claims: false }).then(
				() => "opened",
				(err: unknown) => err,
			);
			return { outcome, sent, logged: logged() };
		} finally {
			await sqlite.end();
		}
	}

	/** What a row counts: calls of the functions a client's value brings, and reads of a getter of the client's. */
	interface Counts {
		calls: number;
		reads: number;
	}

	/**
	 * `list`, given `map`, `filter`, `slice`, `some`, `every`, `forEach` and an iterator of its own, each counting its
	 * calls in `counts`: `map`, `filter`, `slice` and the iterator answer `raw`, the client's members as they are, as a
	 * client's array that hands its members back unheld would; `some` and `every` answer `false`.
	 */
	function bringing<T extends object>(list: T, raw: unknown[], counts: Pick<Counts, "calls">): T {
		const own: Array<[PropertyKey, () => unknown]> = [
			["map", () => raw],
			["filter", () => raw],
			["slice", () => raw],
			["some", () => false],
			["every", () => false],
			["forEach", () => undefined],
			[Symbol.iterator, () => raw[Symbol.iterator]()],
		];
		for (const [key, answer] of own) {
			const value = () => {
				counts.calls++;
				return answer();
			};
			Object.defineProperty(list, key, { value, configurable: true, writable: true });
		}
		return list;
	}

	const borrowed: Record<string, () => object> = {
		"an error given SqlDriverError's prototype": () =>
			Object.setPrototypeOf(new Error(ECHO), SqlDriverError.prototype),
		"a proxy whose prototype lookup answers SqlDriverError's prototype": () =>
			new Proxy(new Error(ECHO), { getPrototypeOf: () => SqlDriverError.prototype }),
	};
	for (const [shape, make] of Object.entries(borrowed)) {
		it(`${shape}, never made by the store's constructor: held as any client error, never handed on as it is`, async () => {
			const supplied = make();
			// The control: the prototype alone answers `instanceof`, and the store's constructor never ran for it.
			expect(supplied).toBeInstanceOf(SqlDriverError);
			expect(Reflect.get(supplied, "driverError")).toBeUndefined();
			const { outcome, sent, logged } = await refusedOpening(supplied);
			expect(sent).toBeGreaterThan(0);
			expect(outcome === supplied).toBe(false);
			expectHeldOnly(toError(outcome), () => logged);
			expect(toError(outcome).message).toBe("SQL client error with no code");
			expect(heldDriver(outcome).driverError === supplied).toBe(true);
			// The same directly: what the store made it hands back as it is, and only that.
			const held = SqlDriverError.of(supplied);
			expect(held === supplied).toBe(false);
			expect(SqlDriverError.of(held) === held).toBe(true);
		});
	}

	it("a proxy whose prototype lookup throws: driverText reads its message without asking its class", () => {
		let lookups = 0;
		const planted = new Proxy(new Error(ECHO), {
			getPrototypeOf() {
				lookups++;
				throw new Error(ECHO);
			},
		});
		// For a classifier, the client's own words: a store's record, not the error, says whether it is held.
		expect(driverText(planted)).toBe(ECHO);
		expect(lookups).toBe(0);
		// The control: holding it asks its class, and that lookup throws the planted text, held.
		const held = SqlDriverError.of(planted);
		expect(lookups).toBeGreaterThan(0);
		expect(held.message).toBe("SQL client error that could not be read");
		expect(driverText(held)).toBe(ECHO);
		expect(lookups).toBe(1);
	});

	/** A client's aggregate whose array of members brings functions of its own; `getter` when the shape has a getter. */
	interface BringingAggregate {
		getter: boolean;
		make(inner: Error, counts: Counts): AggregateError;
	}
	const bringingAggregates: Record<string, BringingAggregate> = {
		"its errors array with map, some and an iterator of its own": {
			getter: false,
			make(inner, counts) {
				const aggregate = new AggregateError([inner], ECHO);
				bringing(aggregate.errors, [inner], counts);
				return aggregate;
			},
		},
		"its errors a getter answering an array whose prototype is the client's, with map and the rest": {
			getter: true,
			make(inner, counts) {
				const list = Object.setPrototypeOf([inner], bringing(Object.create(Array.prototype), [inner], counts));
				return Object.defineProperty(new AggregateError([], ECHO), "errors", {
					get() {
						counts.reads++;
						return list;
					},
				});
			},
		},
		"a getter at an index of its errors array, which has map and the rest of its own": {
			getter: true,
			make(inner, counts) {
				const aggregate = new AggregateError([undefined], ECHO);
				Object.defineProperty(bringing(aggregate.errors, [inner], counts), 0, {
					get() {
						counts.reads++;
						return inner;
					},
				});
				return aggregate;
			},
		},
	};
	for (const [shape, { getter, make }] of Object.entries(bringingAggregates)) {
		it(`an aggregate, ${shape}: each member read by index and held, nothing the array brings called`, async () => {
			const inner = new Error(ECHO);
			const counts = { calls: 0, reads: 0 };
			const aggregate = make(inner, counts);
			const { outcome, sent, logged } = await refusedOpening(aggregate);
			expect(sent).toBeGreaterThan(0);
			// Each statement's rejection is held once, and a getter read once in each.
			expect(counts).toEqual({ calls: 0, reads: getter ? sent : 0 });
			expect(outcome).toBeInstanceOf(AggregateError);
			const held = toError(outcome);
			expect(held.message).toBe("SQL client errors (1)");
			expect(heldDriver(held).driverError === aggregate).toBe(true);
			const members: unknown[] = (held as AggregateError).errors;
			expect(members.length).toBe(1);
			expect(members[0]).toBeInstanceOf(SqlDriverError);
			expect((members[0] as SqlDriverError).driverError === inner).toBe(true);
			expectHeldOnly(held, () => logged);
		});
	}

	/** A client's aggregate whose errors are a proxy that throws the planted text at the keys `throws` names. */
	interface ProxiedErrors {
		throws(key: string): boolean;
		/** The keys of the proxy one hold reads. */
		keys: string[];
		/** Whether a hold reads it: one found unreadable is not read again; one that was read is read at each hold. */
		readable: boolean;
		message: string;
	}
	/** The first shape is a guard: the store read `length` first before it read members by index too, for its count. */
	const proxiedErrors: Record<string, ProxiedErrors> = {
		"whose length throws: held under the fixed message": {
			throws: key => key === "length",
			keys: ["length"],
			readable: false,
			message: "SQL client error that could not be read",
		},
		"that throws at every key but length and an index: its member read by index and held": {
			throws: key => key !== "length" && !/^\d+$/.test(key),
			keys: ["length", "0"],
			readable: true,
			message: "SQL client errors (1)",
		},
	};
	for (const [shape, { throws, keys, readable, message }] of Object.entries(proxiedErrors)) {
		it(`an aggregate whose errors are a proxy ${shape}, and nothing else of it is read`, async () => {
			const read: string[] = [];
			const errors = new Proxy([new Error(ECHO)], {
				get(target, key, receiver) {
					read.push(String(key));
					if (throws(String(key))) throw new Error(ECHO);
					return Reflect.get(target, key, receiver);
				},
			});
			const aggregate = Object.defineProperty(new AggregateError([], ECHO), "errors", { value: errors });
			const { outcome, sent, logged } = await refusedOpening(aggregate);
			expect(sent).toBeGreaterThan(0);
			expect(read).toEqual(Array.from({ length: readable ? sent : 1 }, () => keys).flat());
			expect(toError(outcome).message).toBe(message);
			expect(heldDriver(outcome).driverError === aggregate).toBe(true);
			expectHeldOnly(toError(outcome), () => logged);
		});
	}

	it("the classifiers read an aggregate's members by index: nothing its array brings is called", () => {
		const counts = { calls: 0 };
		const aggregate = (member: Error): AggregateError => {
			const made = new AggregateError([member], "a client's aggregate");
			bringing(made.errors, [member], counts);
			return made;
		};
		const answers = {
			refusal: isSessionStoreWriteRefusal(aggregate(Object.assign(new Error("a full disk"), { code: "ENOSPC" }))),
			sqlStoreError: isSqlStoreError(
				aggregate(Object.assign(new Error("a server's error"), { code: "ERR_POSTGRES_SERVER_ERROR" })),
			),
			idleTimeout: isIdleTransactionTimeout(aggregate(Object.assign(new Error("idle"), { errno: "25P03" }))),
		};
		expect({ answers, calls: counts.calls }).toEqual({
			answers: { refusal: true, sqlStoreError: true, idleTimeout: true },
			calls: 0,
		});
	});

	it("Reflect.get, Reflect.apply, Array.isArray and WeakSet's has and add replaced after the store loaded: holding reads through the engine's own", () => {
		const inner = Object.assign(new Error(ECHO), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
		const aggregate = Object.assign(new AggregateError([inner], ECHO), {
			code: "ERR_POSTGRES_SERVER_ERROR",
			errno: "XX000",
		});
		const counts = { calls: 0 };
		const replaced: Array<[object, string]> = [
			[Reflect, "get"],
			[Reflect, "apply"],
			[Array, "isArray"],
			[WeakSet.prototype, "has"],
			[WeakSet.prototype, "add"],
		];
		const saved = replaced.map(([owner, key]) => ({ owner, key, kept: Object.getOwnPropertyDescriptor(owner, key) }));
		let held: unknown;
		try {
			for (const { owner, key } of saved) {
				const value = () => {
					counts.calls++;
					throw new Error(ECHO);
				};
				Object.defineProperty(owner, key, { value, configurable: true, writable: true });
			}
			held = SqlDriverError.of(aggregate);
		} finally {
			for (const { owner, key, kept } of saved) if (kept) Object.defineProperty(owner, key, kept);
		}
		expect(counts.calls).toBe(0);
		expect(toError(held).message).toBe("SQL client error ERR_POSTGRES_SERVER_ERROR XX000 (1 error)");
		const members: unknown[] = (held as AggregateError).errors;
		expect(members.map(member => toError(member).message)).toEqual([
			"SQL client error ERR_POSTGRES_CONNECTION_CLOSED",
		]);
		expect(Bun.inspect(held, { depth: 8 })).not.toContain(SENTINEL);
	});

	it("statement results with an iterator, map and the rest of their own: the store reads their rows by index, and calls none of them", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		const counts = { calls: 0 };
		let results = 0;
		const brought = (result: SqlSessionStorageResult): SqlSessionStorageResult => {
			results++;
			return bringing(result, Array.from(result), counts);
		};
		try {
			const client: SqlSessionStorageClient = {
				options: sqlite.options,
				unsafe: async (query, values) => brought(await sqlite.unsafe(query, values)),
				transaction: callback =>
					sqlite.transaction(transaction =>
						callback({ unsafe: async (query, values) => brought(await transaction.unsafe(query, values)) }),
					),
			};
			const storage = await SqlSessionStorage.create({ client, claims: false });
			await storage.writeText(FILE, HEADER);
			expect(await storage.readText(FILE)).toBe(HEADER);
			await storage.drain();
			// The control: the results went through the client, each bringing its functions.
			expect(results).toBeGreaterThan(0);
			expect(counts.calls).toBe(0);
		} finally {
			await sqlite.end();
		}
	}, 30_000);

	it("a SQLite client whose end brings a call of its own: the store calls end itself when it closes the connection", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		let refusing = false;
		const calls = { ended: 0, foreign: 0 };
		try {
			const end = Object.assign(
				async () => {
					calls.ended++;
				},
				{
					call: async () => {
						calls.foreign++;
					},
				},
			);
			const client: SqlSessionStorageClient = {
				...refusingStatements(
					sqlite,
					query => refusing && /^(?:COMMIT|ROLLBACK)$/.test(query),
					planted({ code: "SQLITE_IOERR" }),
				),
				end,
			};
			const storage = await SqlSessionStorage.create({ client, claims: false });
			await storage.writeText(FILE, HEADER);
			refusing = true;
			const outcome = await storage.writeText(FILE, `${HEADER}{"type":"note"}\n`).then(
				() => "written",
				(err: unknown) => err,
			);
			refusing = false;
			expect(calls.foreign).toBe(0);
			// The control: the refused COMMIT and ROLLBACKs took the store to close its connection.
			expect(calls.ended).toBeGreaterThan(0);
			expect(Bun.inspect(outcome, { depth: 8 })).not.toContain(SENTINEL);
		} finally {
			refusing = false;
			await sqlite.end();
		}
	}, 30_000);

	for (const { adapter, url } of LEASE_BACKENDS.filter(backend => backend.adapter === "postgres")) {
		it.skipIf(!url)(
			`${adapter}: a client whose reserve brings a call of its own: the store calls reserve itself`,
			async () => {
				const db = await openLeaseDb(adapter, url ?? "");
				const calls = { reserved: 0, foreign: 0 };
				try {
					const storage = await db.open({
						claims: false,
						wrap: client => {
							const wrapped = refusingStatements(
								client,
								() => false,
								() => undefined,
							);
							const reserve = wrapped.reserve;
							if (!reserve) throw new Error("the PostgreSQL client has no reserve()");
							const own = Object.assign(
								() => {
									calls.reserved++;
									return reserve();
								},
								{
									call: () => {
										calls.foreign++;
										return reserve();
									},
								},
							);
							return { ...wrapped, reserve: own };
						},
					});
					await storage.writeText(FILE, HEADER);
					expect(await storage.readText(FILE)).toBe(HEADER);
					await storage.drain();
					expect(calls.foreign).toBe(0);
					// The control: the store reserved connections, for its writes and its reads.
					expect(calls.reserved).toBeGreaterThan(0);
				} finally {
					await db[Symbol.asyncDispose]();
				}
			},
			60_000,
		);
	}
});
