/**
 * SQL session claims as project moves of SQL sessions need them:
 *
 * - C1: a strict claim whose lease statement fails throws `SessionClaimUnverifiedError`; a claim that is not strict
 *   counts as held (the control).
 * - C2: on SQLite, a strict claim whose session lock cannot be taken (the lock directory cannot be made) throws; a
 *   claim that is not strict counts as held.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const TIMEOUT = 60_000;

let serial = 0;
/** A session id of its own for each session. */
function nextId(): string {
	serial += 1;
	return `01a1f700-8000-7000-8000-${serial.toString(16).padStart(12, "0")}`;
}

/** The session file of `id` in `db`'s directory. */
function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-claims-", `2027-01-02T00-00-00-000Z_${id}.jsonl`);
}

/**
 * A wrapper of a store's client whose statements that insert into `table` fail while `failing.on` is set, on the
 * client, a transaction or a reserved connection.
 */
function failingInserts(
	table: string,
	failing: { on: boolean },
): (client: SqlSessionStorageClient) => SqlSessionStorageClient {
	const refuses = (query: string): boolean => failing.on && /INSERT/i.test(query) && query.includes(table);
	const refusal = () => Promise.reject(new Error(`the test refuses this insert into ${table}`));
	return client => {
		const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe(query, values) {
				return refuses(query) ? (refusal() as never) : executor.unsafe(query, values);
			},
		});
		return {
			options: client.options,
			unsafe(query, values) {
				return refuses(query) ? (refusal() as never) : client.unsafe(query, values);
			},
			transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, wrap),
		};
	};
}

/**
 * How an acquire of `id` went: `held`, `refused`, or the name of the error it threw with the session id it names. The
 * error is told by its name, so a tree without the error class fails these rows by their assertion.
 */
async function acquiring(storage: SqlSessionStorage, db: LeaseDb, id: string, strict: boolean): Promise<string> {
	try {
		const release = await storage.acquireSessionClaim?.(id, sessionFile(db, id), { writer: true, strict });
		if (!release) return "refused";
		release();
		return "held";
	} catch (error) {
		return error instanceof Error && error.name === "SessionClaimUnverifiedError"
			? `${error.name} ${(error as Error & { sessionId?: string }).sessionId}`
			: String(error);
	}
}

let savedOwnersDir: string | undefined;
afterEach(() => {
	if (savedOwnersDir === undefined) delete process.env.PI_TEST_SESSION_OWNERS_DIR;
	else process.env.PI_TEST_SESSION_OWNERS_DIR = savedOwnersDir;
});

for (const backend of LEASE_BACKENDS) {
	const { adapter } = backend;
	describe.skipIf(!backend.url)(`SQL session claims (${adapter})`, () => {
		it.skipIf(adapter === "sqlite")(
			`C1 a strict claim whose lease statement fails throws; one that is not strict counts as held (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const failing = { on: false };
				const storage = await db.open({ wrap: failingInserts(db.leaseTable, failing) });
				failing.on = true;
				const strictId = nextId();
				const strict = await acquiring(storage, db, strictId, true);
				const controlId = nextId();
				const control = await acquiring(storage, db, controlId, false);
				failing.on = false;
				expect({ strict, control }).toEqual({
					strict: `SessionClaimUnverifiedError ${strictId}`,
					control: "held",
				});
			},
			TIMEOUT,
		);

		it.skipIf(adapter !== "sqlite")(
			`C2 a strict SQLite claim whose session lock cannot be taken throws; one that is not strict counts as held (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const storage = await db.open();
				savedOwnersDir = process.env.PI_TEST_SESSION_OWNERS_DIR;
				// A lock directory under a regular file cannot be made, by root either.
				const blocker = db.dir.join("owners-blocker");
				fs.writeFileSync(blocker, "");
				process.env.PI_TEST_SESSION_OWNERS_DIR = path.join(blocker, "owners");
				const strictId = nextId();
				const strict = await acquiring(storage, db, strictId, true);
				const controlId = nextId();
				const control = await acquiring(storage, db, controlId, false);
				// The stand-in lock the control left is shared by no strict claim after it.
				const sharedId = controlId;
				const shared = await (async () => {
					const release = storage.claimSession?.(sharedId, sessionFile(db, sharedId));
					try {
						return await acquiring(storage, db, sharedId, true);
					} finally {
						release?.();
					}
				})();
				expect({ strict, control, shared }).toEqual({
					strict: `SessionClaimUnverifiedError ${strictId}`,
					control: "held",
					shared: `SessionClaimUnverifiedError ${sharedId}`,
				});
			},
			TIMEOUT,
		);
	});
}
