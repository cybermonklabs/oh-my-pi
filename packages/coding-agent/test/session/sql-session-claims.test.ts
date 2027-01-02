/**
 * SQL session claims as project moves of SQL sessions need them:
 *
 * - C1: a strict claim whose lease statement fails throws `SessionClaimUnverifiedError`; a claim that is not strict
 *   counts as held (the control).
 * - C2: on SQLite, a strict claim whose session lock cannot be taken (the lock directory cannot be made) throws; a
 *   claim that is not strict counts as held.
 * - C3: a strict claim of a store that takes part in project moves registers nothing with the omp daemon, held or
 *   released; a claim that is not strict registers (the control).
 * - C4: another process's claim that is not a writer's (a store's claim with no session manager) is registered with
 *   the omp daemon as a holder that cannot follow a move, so the move's freeze of that session fails.
 * - C5: a draft that changes its working directory changes its owner information in the omp daemon.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { SESSION_LEASES_KIND, type SessionOwnerInfo } from "@oh-my-pi/pi-coding-agent/session/move-control";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { LEASE_BACKENDS, type LeaseDb, LeaseProcess, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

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

/** A new sessions directory of `db`'s, made: a store given it takes part in project moves. */
function newProfile(db: LeaseDb): string {
	const dir = db.dir.join(`profile-${++serial}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** Whether the isolated omp daemon holds a claim of session `id`. */
async function daemonHolds(profile: string, id: string): Promise<boolean> {
	const client = await daemonClient();
	const [held] = await client.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] });
	return held === true;
}

/** The owners a project move of `profile` begins with, and that move ended again. */
async function moveOwners(profile: string): Promise<SessionOwnerInfo[]> {
	const client = await daemonClient();
	const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
		SESSION_LEASES_KIND,
		"beginMove",
		{ profile },
	);
	await client.call(SESSION_LEASES_KIND, "endMove", { token });
	return owners;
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

		it(
			`C3 a strict claim registers nothing with the omp daemon, held or released; one that is not strict registers (${adapter})`,
			async () => {
				await using _daemon = await IsolatedDaemon.running();
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const profile = newProfile(db);
				const canonical = fs.realpathSync(profile);
				const storage = await db.open({ profile });
				const strictId = nextId();
				const strict = await storage.acquireSessionClaim?.(strictId, sessionFile(db, strictId), {
					writer: true,
					strict: true,
				});
				const strictHeld = await daemonHolds(canonical, strictId);
				strict?.();
				const strictReleased = await daemonHolds(canonical, strictId);
				const controlId = nextId();
				const control = await storage.acquireSessionClaim?.(controlId, sessionFile(db, controlId), {
					writer: true,
				});
				const controlHeld = await daemonHolds(canonical, controlId);
				control?.();
				const controlReleased = await daemonHolds(canonical, controlId);
				expect({
					strict: strict ? "held" : "refused",
					strictHeld,
					strictReleased,
					control: control ? "held" : "refused",
					controlHeld,
					controlReleased,
				}).toEqual({
					strict: "held",
					strictHeld: false,
					strictReleased: false,
					control: "held",
					controlHeld: true,
					controlReleased: false,
				});
			},
			TIMEOUT,
		);

		it(
			`C4 another process's claim that is not a writer's fails a move's freeze as an uncooperative holder (${adapter})`,
			async () => {
				await using _daemon = await IsolatedDaemon.running();
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const profile = newProfile(db);
				const canonical = fs.realpathSync(profile);
				await using holder = await LeaseProcess.start(
					{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, durable: db.durable, profile },
					db.dir.join("home"),
				);
				const id = nextId();
				const claimed = await holder.run({ op: "claim", sessionId: id, path: sessionFile(db, id) });
				const client = await daemonClient();
				const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
					SESSION_LEASES_KIND,
					"beginMove",
					{ profile: canonical },
				);
				let freeze: string;
				try {
					freeze = await client.call(SESSION_LEASES_KIND, "freeze", { token, ids: [id] }).then(
						() => "frozen",
						(error: unknown) => (error instanceof Error ? error.message : String(error)),
					);
				} finally {
					await client.call(SESSION_LEASES_KIND, "endMove", { token });
				}
				expect({ held: claimed.held, owner: owners.some(owner => owner.id === id), freeze }).toEqual({
					held: true,
					owner: true,
					freeze: expect.stringContaining("uncooperative session holder"),
				});
			},
			TIMEOUT,
		);

		it(
			`C5 a draft that changes its working directory changes its owner information in the omp daemon (${adapter})`,
			async () => {
				await using _daemon = await IsolatedDaemon.running();
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const profile = newProfile(db);
				const canonical = fs.realpathSync(profile);
				const storage = await db.open({ profile });
				const first = db.dir.join("first-project");
				const second = db.dir.join("second-project");
				fs.mkdirSync(first);
				fs.mkdirSync(second);
				const manager = SessionManager.create(first, db.dir.join("sessions", "-claims-"), storage, {
					suppressBreadcrumb: true,
				});
				try {
					const id = manager.getSessionId();
					const before = (await moveOwners(canonical)).find(owner => owner.id === id);
					manager.setCwdWithoutRelocation(second);
					const after = (await moveOwners(canonical)).find(owner => owner.id === id);
					const file = manager.getSessionFile();
					expect({ before: before && [before.file, before.cwd], after: after && [after.file, after.cwd] }).toEqual(
						{
							before: [file, path.resolve(first)],
							after: [file, path.resolve(second)],
						},
					);
				} finally {
					await manager.close().catch(() => undefined);
				}
			},
			TIMEOUT,
		);
	});
}
