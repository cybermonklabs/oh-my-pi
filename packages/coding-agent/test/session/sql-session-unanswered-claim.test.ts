/**
 * A claim that waited past its lock bound and then could not read the session's lease row. Nobody answered it, so it is
 * neither held nor lost: the session keeps its id, no write of it goes out, and its next write asks again. The lease
 * row alone decides then, also between two stores that ask at one moment: only one of them writes the session.
 * PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { restoreEnvValue } from "../helpers/settings-test-state";
import {
	DB_NOW,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	ROW_LEASE_BACKENDS,
	transcript,
	userTurn,
} from "./sql-session-lease-fixture";

const ID = "01a1f200-0000-7000-8000-00000000000c";
const OURS = "a turn of the store that got no answer";
const THEIRS = "a turn of the other store";

/** One store's way to its server, which it loses at its next read of a lease row. */
class Link {
	away = false;
	losesLeaseRead = false;
	/** How many statements that write a session's row or parts reached the server. */
	writes = 0;
	readonly #code: string;
	readonly #writesSession: RegExp;

	constructor(db: LeaseDb) {
		this.#code = `ERR_${db.adapter === "mysql" ? "MYSQL" : "POSTGRES"}_CONNECTION_REFUSED`;
		this.#writesSession = new RegExp(
			`\\b(?:INSERT (?:IGNORE )?INTO|UPDATE|DELETE FROM) \\S*${db.table}(?:_parts)?\\b`,
		);
	}

	readonly wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: this.#watch(client).unsafe,
		transaction: async callback => {
			this.#reach();
			await client.transaction(transaction => callback(this.#watch(transaction)));
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => this.#watch(connection)),
	});

	#reach(): void {
		if (this.away) throw Object.assign(new Error("Failed to connect"), { code: this.#code });
	}

	#watch(executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				if (this.losesLeaseRead && /^\s*SELECT host, pid\b/.test(query)) {
					this.losesLeaseRead = false;
					this.away = true;
				}
				this.#reach();
				if (this.#writesSession.test(query)) this.writes++;
				return executor.unsafe(query, values);
			},
		};
	}
}

interface Opened {
	manager: SessionManager;
	notices: SessionPersistenceNotice[];
}

async function open(storage: SqlSessionStorage, file: string): Promise<Opened> {
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	return { manager, notices };
}

/** What `work` settles with. */
const settled = (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => "stored",
		(error: unknown) => String(error),
	);

const occurrences = async (db: LeaseDb, file: string | undefined, text: string): Promise<number> =>
	((await db.row(file ?? ""))?.content ?? "").split(`"${text}"`).length - 1;

/**
 * A session whose lease row an ended process left, stale, and a session manager whose first write claimed it while a
 * lock of that row outlasted the claim's bound, on a store that went away before it could read the row.
 */
async function unansweredClaim(db: LeaseDb): Promise<Opened & { file: string; link: Link; refused: string }> {
	const file = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
	const seeder = await db.open({ claims: false });
	await seeder.writeText(file, transcript(ID, "before"));
	await db.sql(
		`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
			`SELECT @1, 'ended', 'here', 1, t.now - 120000, t.now - 120000 FROM (SELECT ${DB_NOW[db.adapter]} AS now) t`,
		[ID],
	);
	const link = new Link(db);
	const storage = await db.open({ lease: undefined, wrap: link.wrap });
	const opened = await open(storage, file);
	const unlock = await db.lockLeaseRow(ID);
	try {
		link.losesLeaseRead = true;
		opened.manager.appendMessage(userTurn(OURS));
		const refused = await settled(opened.manager.flush());
		return { ...opened, file, link, refused };
	} finally {
		await unlock();
	}
}

let exclusive: string | undefined;
beforeEach(() => {
	exclusive = process.env.OMP_SESSION_EXCLUSIVE;
	delete process.env.OMP_SESSION_EXCLUSIVE;
});
afterEach(() => {
	restoreEnvValue("OMP_SESSION_EXCLUSIVE", exclusive);
	vi.restoreAllMocks();
});

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a claim nobody answered (${adapter})`, () => {
		for (const launched of [false, true]) {
			it(`keeps the session's id and sends no write until the store is back, and stores the entry once then${launched ? ", under OMP_SESSION_EXCLUSIVE=1" : ""}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				if (launched) process.env.OMP_SESSION_EXCLUSIVE = "1";
				const exit = vi
					.spyOn(process, "exit")
					.mockImplementation((() => undefined) as unknown as typeof process.exit);
				const { manager, notices, file, link, refused } = await unansweredClaim(db);
				const stillAway = await settled(manager.flush());
				const whileAway = { id: manager.getSessionId(), writes: link.writes };
				link.away = false;
				const flushed = await settled(manager.flush());
				expect({
					refused,
					stillAway,
					whileAway,
					flushed,
					id: manager.getSessionId(),
					notices,
					exits: exit.mock.calls.length,
					stored: await occurrences(db, file, OURS),
				}).toEqual({
					refused: "Error: Failed to connect",
					stillAway: "Error: Failed to connect",
					whileAway: { id: ID, writes: 0 },
					flushed: "stored",
					id: ID,
					notices: [],
					exits: 0,
					stored: 1,
				});
				await manager.close();
			}, 40_000);
		}

		for (const first of ["the other store", "this store", "neither"] as const) {
			it(`is asked again beside another store that claims the session, and only one of them writes it, when ${first} asks first`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, notices, file, link } = await unansweredClaim(db);
				const other = await open(await db.open({ lease: undefined }), file);
				const otherWrites = (): Promise<string> => {
					other.manager.appendMessage(userTurn(THEIRS));
					return settled(other.manager.flush());
				};
				const thisWrites = (): Promise<string> => {
					link.away = false;
					return settled(manager.flush());
				};
				const order = first === "this store" ? [thisWrites, otherWrites] : [otherWrites, thisWrites];
				const outcomes =
					first === "neither"
						? await Promise.all(order.map(write => write()))
						: [await order[0]?.(), await order[1]?.()];

				const oursWon = manager.getSessionId() === ID;
				const [winner, loser] = oursWon ? [manager, other.manager] : [other.manager, manager];
				const [kept, moved] = oursWon ? [OURS, THEIRS] : [THEIRS, OURS];
				expect({
					outcomes,
					winner: winner.getSessionId(),
					loserMoved: loser.getSessionId() !== ID,
					notices: [...notices, ...other.notices].map(notice => notice.reason),
					inTheSession: [await occurrences(db, file, kept), await occurrences(db, file, moved)],
					inTheSibling: await occurrences(db, loser.getSessionFile(), moved),
				}).toEqual({
					outcomes: ["stored", "stored"],
					winner: ID,
					loserMoved: true,
					notices: ["open-elsewhere"],
					inTheSession: [1, 0],
					inTheSibling: 1,
				});
				if (first !== "neither") expect(oursWon).toBe(first === "this store");
				await manager.close();
				await other.manager.close();
			}, 40_000);
		}
	});
}
