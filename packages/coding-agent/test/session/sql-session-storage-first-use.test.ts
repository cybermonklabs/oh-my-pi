/**
 * `SqlSessionStorage.createOnFirstUse`: a store that runs nothing until its
 * first use. A claim statement or a blob write runs outside the indexed write
 * queue, so when one of them is the first use it must wait for the open, which
 * makes the tables, instead of running against a schema that is not there yet;
 * and on a server that refuses the connection, it must fail with the refusal
 * the describer wrote for a message — the variable, the file it named and the
 * driver's code, as at start-up — and with nothing a driver, a pooler or a
 * wrapped client wrote, since such a text can quote the connection string it
 * tried. Each case on a live server uses tables of its own name, so the open
 * always finds none.
 */

import { SQL } from "bun";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { runInNewContext } from "node:vm";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionOpenAttempt, SessionOpenRefusal } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir, toError } from "@oh-my-pi/pi-utils";
import { refusingMysql, refusingPostgres, stopRefusingServers } from "../helpers/refusing-sql-servers";

const ID = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e41";
const FILE = `/sessions/p/2026-11-21T08-00-00-000Z_${ID}.jsonl`;
const BLOB_FAILED = "Storing a session blob in the session database failed; the next write naming it tries again";
let sequence = 0;

/** `SqlBlobTier.land`, which `SessionBlobTier` does not name: land the queued blobs among `hashes`, or reject. */
interface BlobLanding {
	land(hashes?: Iterable<string>): Promise<void>;
}

/** The store's blob tier as the `SqlBlobTier` it is, checked: it has `land`. */
function blobLanding(tier: object): BlobLanding {
	if (!("land" in tier) || typeof tier.land !== "function") throw new Error("the blob tier has no land()");
	const land = tier.land;
	return { land: hashes => land.call(tier, hashes) };
}

/** The `error` field of a log call's context, as text; "" when it has none. */
function contextError(context: unknown): string {
	return context && typeof context === "object" && "error" in context ? String(context.error) : "";
}

afterEach(() => {
	vi.restoreAllMocks();
	stopRefusingServers();
});

async function rejection(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (err) {
		return toError(err);
	}
	throw new Error("expected a rejection");
}

const SERVERS: Array<{ adapter: "postgres" | "mysql"; url: string | undefined }> = [
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

/** A store on tables nobody made yet, opened on its first use; `drop` removes every table it made. */
function freshStore(
	adapter: "postgres" | "mysql",
	url: string,
): { storage: SqlSessionStorage; drop: () => Promise<void> } {
	const table = `omp_fu_${process.pid}_${Date.now().toString(36)}_${sequence++}`;
	const client = new SQL(url, { max: 2 });
	const storage = SqlSessionStorage.createOnFirstUse(
		{ client, table, leaseTable: `${table}_leases`, claims: true },
		toError,
	);
	const drop = async () => {
		await storage.releaseHeldClaims?.();
		await storage.drain().catch(() => undefined);
		// The table names are this file's own identifiers, never input.
		const made = (await client.unsafe(
			adapter === "postgres"
				? `SELECT tablename FROM pg_tables WHERE tablename LIKE '${table}%'`
				: `SELECT table_name AS tablename FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE '${table}%'`,
		)) as Array<{ tablename: string }>;
		for (const { tablename } of made) {
			await client.unsafe(
				adapter === "postgres"
					? `DROP TABLE IF EXISTS "${tablename}" CASCADE`
					: `DROP TABLE IF EXISTS \`${tablename}\``,
			);
		}
		await client.end();
	};
	return { storage, drop };
}

for (const { adapter, url } of SERVERS) {
	describe.skipIf(!url)(`SqlSessionStorage.createOnFirstUse on ${adapter}`, () => {
		it("opens before a claim that is its first use: the claim statement never runs against missing tables", async () => {
			const debug = vi.spyOn(logger, "debug");
			const { storage, drop } = freshStore(adapter, url ?? "");
			try {
				const release = storage.claimSession?.(ID, FILE);
				expect(release).toBeTypeOf("function");
				await storage.writeText(FILE, `${JSON.stringify({ type: "session", id: ID })}\n`);
				await storage.drain();

				const refused = debug.mock.calls.filter(
					([message]) => message === "SqlSessionStorage could not claim a session",
				);
				expect(refused).toEqual([]);
				expect(await storage.sessionClaimHolder?.(ID)).toMatchObject({ pid: process.pid });
				release?.();
			} finally {
				await drop();
			}
		});

		it("opens before a blob that is its first use: the blob lands", async () => {
			const { storage, drop } = freshStore(adapter, url ?? "");
			try {
				const data = Buffer.from("a session image stored before anything else used the store");
				const hash = new Bun.SHA256().update(data).digest("hex");
				storage.blobTier.store(hash, data, "image/png");
				await blobLanding(storage.blobTier).land([hash]);

				expect((await storage.blobTier.sizes([hash])).get(hash)).toBe(data.length);
			} finally {
				await drop();
			}
		});
	});
}

/** The store's own sentence for a blob that failed, with nothing of why: what a message carries when no describer wrote a description for it. */
function blobFailure(storage: SqlSessionStorage, hash: string): string {
	return (
		`SqlSessionStorage: session image ${hash} did not reach ${storage.table}_blobs, ` +
		"so no transcript naming it is written yet"
	);
}

/** Store a blob nothing else names and land it; the rejection, and the hash it was stored under. */
async function failedBlob(storage: SqlSessionStorage): Promise<{ error: Error; hash: string }> {
	const data = Buffer.from(`a session image that is the store's first use ${sequence++}`);
	const hash = new Bun.SHA256().update(data).digest("hex");
	storage.blobTier.store(hash, data, "image/png");
	return { error: await rejection(blobLanding(storage.blobTier).land([hash])), hash };
}

/** A client whose statements reject with `failure()` whenever it answers an error, and run on `client` otherwise. */
function failingClient(client: SqlSessionStorageClient, failure: () => Error | undefined): SqlSessionStorageClient {
	const guard = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => {
			const err = failure();
			return err ? Promise.reject(err) : executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => guard(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(guard(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
	};
}

// No server: port 1 answers no connection. On MySQL a blob's write reads
// max_allowed_packet before its insert, so that read too must wait for the
// deferred open, or the blob fails with the driver's own words.
describe("SqlSessionStorage resolved for first use on a MySQL server that refuses the connection", () => {
	it("fails a blob that is its first use with the open's refusal, worded as at start-up", async () => {
		using dir = TempDir.createSync("@omp-first-use-mysql-refused-");
		const dsnFile = dir.join("dsn");
		await Bun.write(dsnFile, "mysql://omp@127.0.0.1:1/sessions\n");
		const env = { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile };
		// What the same configuration refuses with at start-up, read from the product rather than spelled
		// out here: the store that opens at once.
		const atStartUp = await rejection(resolveSessionStorage({ settings: Settings.isolated(), env }));
		const storage = await resolveSessionStorage({ settings: Settings.isolated(), env, openOnFirstUse: true });
		if (!(storage instanceof SqlSessionStorage)) throw new Error("a sql store resolved to another kind");
		const sql = storage;
		const warn = vi.spyOn(logger, "warn");
		const opening = `OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened`;
		// Controls on the instrument: the start-up refusal is that sentence, and it does carry the driver's
		// own words, so neither the comparison nor the exclusion below passes against an empty string.
		const driverWords = toError(atStartUp.cause).message;
		expect(atStartUp.message).toStartWith(`${opening}: `);
		expect(driverWords.length).toBeGreaterThan(0);
		expect(atStartUp.message).toContain(driverWords);

		const { error, hash } = await failedBlob(sql);

		// The refusal as the describer wrote it for a message: the variable, the file it named, and the
		// driver's code. Not the driver's own sentence, which start-up carries and this may not.
		expect(error.message).toBe(`${blobFailure(sql, hash)}: ${opening} (ERR_MYSQL_CONNECTION_REFUSED)`);
		expect(error.message).not.toContain(driverWords);
		const failed = warn.mock.calls.filter(([message]) => message === BLOB_FAILED);
		expect(failed.length).toBeGreaterThan(0);
		for (const [, context] of failed) {
			expect(contextError(context)).toContain(opening);
		}
	}, 30_000);
});

/**
 * What a blob's failure may NOT hold. A refusal reaches it through five shapes, and in four of them nothing
 * wrote a description for a message: the store then names no reason at all rather than repeating words that
 * are not this repository's. Each row plants a connection string in the text the shape carries — as a pooler
 * that quotes the URL it tried does — and reads it back out of the cause, so the row fails if the shape
 * stopped carrying it and the exclusion stopped meaning anything.
 */
describe("a blob that is a store's first use repeats no words but the ones a describer wrote for it", () => {
	const SENTINEL = "POOLER_ECHO_48AD";
	const PLANTED = `pooler could not connect to postgres://app:${SENTINEL}@127.0.0.1/db`;

	it("keeps a raw driver error, which the default describer returns unchanged, out of the message", async () => {
		const client = new SQL(refusingMysql(1045, "28000", PLANTED), { max: 1 });
		try {
			const storage = SqlSessionStorage.createOnFirstUse({ client, claims: true }, toError);
			const { error, hash } = await failedBlob(storage);
			expect(error.cause).toBeInstanceOf(SQL.MySQLError);
			expect(toError(error.cause).message).toContain(SENTINEL);
			expect(error.message).toBe(blobFailure(storage, hash));
		} finally {
			await client.end().catch(() => undefined);
		}
	}, 30_000);

	it("keeps the server's words a start-up refusal quotes out of the message, and keeps the description", async () => {
		using dir = TempDir.createSync("@omp-first-use-pooler-");
		const dsnFile = dir.join("dsn");
		await Bun.write(dsnFile, refusingPostgres("28P01", PLANTED));
		const storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			openOnFirstUse: true,
		});
		if (!(storage instanceof SqlSessionStorage)) throw new Error("a sql store resolved to another kind");
		const { error, hash } = await failedBlob(storage);
		const refusal = toError(error.cause);
		// A control: the refusal the store was handed does quote the server, password and all, so a message
		// that copied it would hold the sentinel.
		expect(refusal.name).toBe("SessionStorageConfigError");
		expect(refusal.message).toContain(SENTINEL);
		expect(error.message).toBe(
			`${blobFailure(storage, hash)}: OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, ` +
				"but the session database could not be opened (ERR_POSTGRES_SERVER_ERROR 28P01)",
		);
		expect(error.message).not.toContain(SENTINEL);
	}, 30_000);

	it("keeps a client's error out of the message when the describer throws it rather than wording one", async () => {
		const client = new SQL("sqlite://:memory:");
		try {
			const storage = SqlSessionStorage.createOnFirstUse(
				{ client: failingClient(client, () => new Error(PLANTED)) },
				err => {
					throw err;
				},
			);
			const { error, hash } = await failedBlob(storage);
			expect(toError(error.cause).message).toContain(SENTINEL);
			expect(error.message).toBe(blobFailure(storage, hash));
		} finally {
			await client.end();
		}
	}, 30_000);

	it("keeps a wrapped client's error out of the message when the describer returns it unchanged", async () => {
		const client = new SQL("sqlite://:memory:");
		try {
			const storage = SqlSessionStorage.createOnFirstUse(
				{ client: failingClient(client, () => new Error(PLANTED)) },
				toError,
			);
			const { error, hash } = await failedBlob(storage);
			expect(toError(error.cause).message).toContain(SENTINEL);
			expect(error.message).toBe(blobFailure(storage, hash));
		} finally {
			await client.end();
		}
	}, 30_000);

	it("keeps an error a failed open once rejected with out of the message of a later failure", async () => {
		const client = new SQL("sqlite://:memory:");
		const first = new Error(`${PLANTED} (the first open)`);
		const second = new Error(`${PLANTED} (the second open)`);
		let answer: Error | undefined = first;
		try {
			const storage = SqlSessionStorage.createOnFirstUse({ client: failingClient(client, () => answer) }, toError);
			expect((await rejection(storage.pendingOpen() ?? Promise.resolve())).message).toContain("the first open");
			answer = second;
			expect((await rejection(storage.pendingOpen() ?? Promise.resolve())).message).toContain("the second open");
			// The open this one answers runs the store's DDL and leaves nothing pending.
			answer = undefined;
			await storage.pendingOpen();
			expect(storage.pendingOpen()).toBeUndefined();
			// A client hands the same object back for a failure of its own, long after the opens it rejected.
			answer = first;
			const { error, hash } = await failedBlob(storage);
			expect(error.cause).toBe(first);
			expect(error.message).toBe(blobFailure(storage, hash));
		} finally {
			answer = undefined;
			await client.end();
		}
	}, 30_000);
});

/**
 * Whose description, and of WHICH opening. A description belongs to the run of the open its describer
 * returned it for, and to that run's waiters. An error object outlives a run: a retry may answer with the
 * same one, a client may hand it back for a later failure, and one configuration's refusal may be thrown by
 * a store that configuration never opened. A later run may also start while an earlier run's waiters are
 * still reading their failure. So each row makes a failure that DOES carry a description, and then asks
 * whether a failure of another run carries it too.
 */
describe("a blob repeats the description of the opening it waited on, and of no other", () => {
	const SENTINEL = "POOLER_ECHO_48AD";
	const PLANTED = `pooler could not connect to postgres://app:${SENTINEL}@127.0.0.1/db`;

	/** A store on a client that refuses every statement with `refusal`, each opening described by `describe`. */
	function alwaysRefusing(refusal: Error, describe: (err: unknown) => Error | SessionOpenRefusal): SqlSessionStorage {
		const refuse = () => Promise.reject(refusal);
		return SqlSessionStorage.createOnFirstUse(
			{ client: { options: { adapter: "mysql" }, unsafe: refuse, transaction: refuse }, claims: true },
			describe,
		);
	}

	for (const how of ["answers with the first refusal again", "throws it", "describes it again"] as const) {
		it(`a later opening that ${how} leaves an earlier opening's words out of the message`, async () => {
			const shared = new Error(PLANTED);
			let openings = 0;
			const storage = alwaysRefusing(shared, err => {
				if (++openings === 1) return { error: toError(err), words: "THE FIRST OPENING" };
				if (how === "throws it") throw err;
				if (how === "describes it again") return { error: toError(err), words: "THE LATEST OPENING" };
				return toError(err);
			});
			const { error, hash } = await failedBlob(storage);
			expect(error.cause).toBe(shared);
			// A control: a later opening really did run, so the first opening's words had something to
			// follow the error onto; and where that opening describes itself, the message says so, which is
			// the same machinery the exclusions below rest on.
			expect(openings).toBeGreaterThan(1);
			expect(error.message).toBe(
				how === "describes it again"
					? `${blobFailure(storage, hash)}: THE LATEST OPENING`
					: blobFailure(storage, hash),
			);
			expect(error.message).not.toContain("THE FIRST OPENING");
			expect(error.message).not.toContain(SENTINEL);
		}, 30_000);
	}

	it("repeats nothing of a failed opening once an open has succeeded, however the client rejects after it", async () => {
		const client = new SQL("sqlite://:memory:");
		const first = new Error(PLANTED);
		const second = new Error("the second opening");
		let answer: Error | undefined = first;
		try {
			const storage = SqlSessionStorage.createOnFirstUse({ client: failingClient(client, () => answer) }, err => ({
				error: toError(err),
				words: err === first ? "THE FIRST OPENING" : "THE SECOND OPENING",
			}));
			// A control: while the store is not open, a blob's failure does carry the description of the
			// opening it waited on, so the exclusions below can fail.
			const pending = await failedBlob(storage);
			expect(pending.error.message).toBe(`${blobFailure(storage, pending.hash)}: THE FIRST OPENING`);

			answer = second;
			expect((await rejection(storage.pendingOpen() ?? Promise.resolve())).message).toBe("the second opening");
			// This opening runs the store's DDL: the store is open and has no pending open left.
			answer = undefined;
			await storage.pendingOpen();
			expect(storage.pendingOpen()).toBeUndefined();

			// The client hands the first opening's error back for a failure of its own, long afterwards.
			answer = first;
			const { error, hash } = await failedBlob(storage);
			expect(error.cause).toBe(first);
			expect(error.message).toBe(blobFailure(storage, hash));
			expect(error.message).not.toContain("OPENING");
			expect(error.message).not.toContain(SENTINEL);
		} finally {
			answer = undefined;
			await client.end();
		}
	}, 30_000);

	for (const state of ["opened", "opening of its own fails with it"] as const) {
		it(`repeats nothing of another store's refusal when its ${state}`, async () => {
			using dir = TempDir.createSync("@omp-first-use-other-store-");
			const dsnFile = dir.join("dsn");
			await Bun.write(dsnFile, refusingPostgres("28P01", PLANTED));
			const refused = await resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
				openOnFirstUse: true,
			});
			if (!(refused instanceof SqlSessionStorage)) throw new Error("a sql store resolved to another kind");
			// A control: this refusal has a description, and the store whose opening it refused repeats it.
			const own = await failedBlob(refused);
			expect(own.error.message).toContain(`: OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, `);
			const refusal = toError(own.error.cause);

			if (state === "opening of its own fails with it") {
				// A second store, never configured from that file, whose own deferred open refuses with that
				// error: its describer returns it unchanged, so it describes nothing.
				const storage = alwaysRefusing(refusal, toError);
				const { error, hash } = await failedBlob(storage);
				expect(error.cause).toBe(refusal);
				expect(error.message).toBe(blobFailure(storage, hash));
				expect(error.message).not.toContain(dsnFile);
				expect(error.message).not.toContain(SENTINEL);
				return;
			}
			const client = new SQL("sqlite://:memory:");
			let answer: Error | undefined;
			try {
				// A store of its own, opened: nothing of this one's open is pending, and nothing of it failed.
				const storage = await SqlSessionStorage.create({ client: failingClient(client, () => answer) });
				expect(storage.pendingOpen()).toBeUndefined();
				answer = refusal;
				const { error, hash } = await failedBlob(storage);
				expect(error.cause).toBe(refusal);
				expect(error.message).toBe(blobFailure(storage, hash));
				expect(error.message).not.toContain(dsnFile);
				expect(error.message).not.toContain(SENTINEL);
			} finally {
				answer = undefined;
				await client.end();
			}
		}, 30_000);
	}

	for (const [mode, describer] of [
		"an immediate rejection",
		"a synchronous throw",
		"a synchronous throw of the same error",
	].flatMap(mode => [
		[mode, "a fresh description for each opening"] as const,
		[mode, "one description object it updates for each opening"] as const,
	])) {
		it(`gives a blob the words of the opening it waited on while another waiter retries with ${mode}, given ${describer}`, async () => {
			const reached = Promise.withResolvers<void>();
			const fifth = Promise.withResolvers<never>();
			const sixth = Promise.withResolvers<never>();
			const joined = Promise.withResolvers<void>();
			const sixthRefusal = new Error(`the sixth opening: ${PLANTED}`);
			const seventhRefusal =
				mode === "a synchronous throw of the same error" ? sixthRefusal : new Error("the seventh opening");
			let calls = 0;
			let openings = 0;
			const client: SqlSessionStorageClient = {
				options: { adapter: "mysql" },
				unsafe(query) {
					// Every opening starts with the server's version, which is where these refuse.
					if (!query.includes("VERSION()")) return Promise.reject(new Error("an unexpected statement"));
					const call = ++calls;
					if (call === 5) {
						reached.resolve();
						return fifth.promise;
					}
					if (call === 6) return sixth.promise;
					if (call === 7) {
						if (mode === "an immediate rejection") return Promise.reject(seventhRefusal);
						throw seventhRefusal;
					}
					return Promise.reject(new Error(`opening ${call}`));
				},
				transaction: () => Promise.reject(new Error("an unexpected transaction")),
			};
			// One object the describer updates in place for every call, or a fresh one each call: the run
			// must keep the words returned for it either way.
			const reused: SessionOpenRefusal = { error: new Error("not described yet"), words: "" };
			const storage = SqlSessionStorage.createOnFirstUse({ client, claims: true }, err => {
				const described = describer === "a fresh description for each opening" ? { ...reused } : reused;
				described.error = toError(err);
				described.words = `OPENING ${++openings}`;
				return described;
			});
			// Watch for the blob joining one run of the open, without changing it or scheduling work in it.
			const attempts = storage.pendingOpenAttempt.bind(storage);
			const watch: { run?: SessionOpenAttempt } = {};
			storage.pendingOpenAttempt = () => {
				const run = attempts();
				if (watch.run !== undefined && run === watch.run) joined.resolve();
				return run;
			};

			const data = Buffer.from("a session image whose opening another waiter retries");
			const hash = new Bun.SHA256().update(data).digest("hex");
			storage.blobTier.store(hash, data, "image/png");
			const landing = rejection(blobLanding(storage.blobTier).land([hash]));
			await reached.promise;
			const held = attempts();
			fifth.reject(new Error("the fifth opening"));
			await rejection(held?.done ?? Promise.resolve());
			watch.run = attempts();
			expect(calls).toBe(6);
			// The other waiter starts the next run as soon as this one refuses, before the blob has read it.
			const other = watch.run?.done.then(
				() => {
					throw new Error("the sixth opening did not refuse");
				},
				async err => {
					expect(err).toBe(sixthRefusal);
					return rejection(attempts()?.done ?? Promise.resolve());
				},
			);
			await joined.promise;
			sixth.reject(sixthRefusal);
			const error = await landing;
			expect(await other).toBe(seventhRefusal);
			expect(calls).toBe(7);
			expect(error.cause).toBe(sixthRefusal);
			expect(error.message).toBe(`${blobFailure(storage, hash)}: OPENING 6`);
		}, 30_000);
	}

	for (const realm of ["this realm", "another realm"] as const) {
		for (const describer of ["returns the error itself", "returns a description of it"] as const) {
			it(`takes an error from ${realm} that a describer ${describer} as the refusal, not as a description`, async () => {
				// `node:vm` gives a native Error whose constructor is another realm's: not `instanceof Error`.
				const refusal: Error =
					realm === "this realm" ? new Error(PLANTED) : runInNewContext(`new Error(${JSON.stringify(PLANTED)})`);
				// A control: the realm really differs, and `toError` keeps the error as it is.
				expect(refusal instanceof Error).toBe(realm === "this realm");
				expect(toError(refusal)).toBe(refusal);
				const storage = alwaysRefusing(
					refusal,
					describer === "returns the error itself"
						? toError
						: err => ({ error: toError(err), words: "DESCRIBED" }),
				);
				expect(await rejection(storage.pendingOpen() ?? Promise.resolve())).toBe(refusal);
				const { error, hash } = await failedBlob(storage);
				expect(error.cause).toBe(refusal);
				expect(error.message).toBe(
					describer === "returns a description of it"
						? `${blobFailure(storage, hash)}: DESCRIBED`
						: blobFailure(storage, hash),
				);
				expect(error.message).not.toContain(SENTINEL);
			}, 30_000);
		}
	}
});
