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
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { withOwnRefusalWords } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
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
 * Whose description, and of WHICH open. A description belongs to the opening it was written for: the attempt
 * of one store that failed, and only while that store is still not open. An error object outlives its
 * opening — a client may hand the same one back for a later failure, and a refusal of one store's
 * configuration may be thrown by another store entirely — so a description that follows the OBJECT ends up
 * on a failure it does not describe. Each row first makes a failure that DOES carry the description, so the
 * row can tell "the words stopped following the object" from "nothing was written, and nothing is carried".
 */
describe("a store repeats the description of its own pending open, and of no other", () => {
	const SENTINEL = "POOLER_ECHO_48AD";
	const PLANTED = `pooler could not connect to postgres://app:${SENTINEL}@127.0.0.1/db`;

	it("repeats nothing of a failed open once an open has succeeded, however the client rejects after it", async () => {
		const client = new SQL("sqlite://:memory:");
		const first = new Error(PLANTED);
		const second = new Error("the second attempt");
		let answer: Error | undefined = first;
		try {
			const storage = SqlSessionStorage.createOnFirstUse({ client: failingClient(client, () => answer) }, err =>
				withOwnRefusalWords(toError(err), err === first ? "FIRST OPEN FAILED" : "SECOND OPEN FAILED"),
			);
			// A control: while the store is not open, a blob's failure does carry the description of the
			// attempt that just failed, so the exclusions below can fail.
			const pending = await failedBlob(storage);
			expect(pending.error.message).toBe(`${blobFailure(storage, pending.hash)}: FIRST OPEN FAILED`);

			answer = second;
			expect((await rejection(storage.pendingOpen() ?? Promise.resolve())).message).toBe("the second attempt");
			// This attempt runs the store's DDL: the store is open and has no pending open left.
			answer = undefined;
			await storage.pendingOpen();
			expect(storage.pendingOpen()).toBeUndefined();

			// The client hands the first attempt's error back for a failure of its own, long afterwards.
			answer = first;
			const { error, hash } = await failedBlob(storage);
			expect(error.cause).toBe(first);
			expect(error.message).toBe(blobFailure(storage, hash));
			expect(error.message).not.toContain("OPEN FAILED");
			expect(error.message).not.toContain(SENTINEL);
		} finally {
			answer = undefined;
			await client.end();
		}
	}, 30_000);

	it("repeats nothing of another store's refusal, whichever configuration wrote it", async () => {
		using dir = TempDir.createSync("@omp-first-use-other-store-");
		const dsnFile = dir.join("dsn");
		await Bun.write(dsnFile, refusingPostgres("28P01", PLANTED));
		const refused = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			openOnFirstUse: true,
		});
		if (!(refused instanceof SqlSessionStorage)) throw new Error("a sql store resolved to another kind");
		// A control: this refusal has a description, and the store it belongs to does repeat it.
		const own = await failedBlob(refused);
		expect(own.error.message).toContain(`: OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, `);
		const refusal = toError(own.error.cause);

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
});
