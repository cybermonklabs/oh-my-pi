/**
 * An entry recorded while a way out of a session waits for a write, of an entry or of an owed edit, follows that write
 * as an append, which the store can still refuse. The session is not left then: the entry stays in memory and is
 * stored once the store takes it. A store that is slow with the append is waited for. On files and SQLite; also on
 * PostgreSQL and MySQL where `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name a server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { installFullDisk } from "../helpers/refusing-session-stores";
import { LEASE_BACKENDS, openLeaseDb, STILL, transcript } from "./sql-session-lease-fixture";

const EDITED = "the edited question";
const EARLY = "the entry before it";
const LATE = "recorded while the store writes";
const ID = "01f0a000-0000-7000-8000-000000000001";
type Unsafe = (query: string, values?: unknown[]) => Promise<unknown>;

interface Rig {
	manager: SessionManager;
	file: string;
	/** Has the store refuse the edit; without it, the store takes every write but `LATE`, by {@link answer}. */
	refuseEdit(refused: boolean): void;
	/** Records `LATE` once the write that carries the edit, or `EARLY`, is under way. */
	recordDuringWrite(): void;
	stored(text: string): Promise<number>;
}

/** What the store does with a write that carries `LATE`: throws to refuse it, or settles when it takes it. */
let answer: () => Promise<void> | void;
/** Has the store take `LATE` from now on. */
let takeAgain: () => void;

const WAYS = {
	"newSession()": (manager: SessionManager) => manager.newSession(),
	"a switch, a fork or a branch": (manager: SessionManager) => manager.flushBeforeLeaving(),
};

function readOnly(): Error {
	return Object.assign(new Error("cannot execute INSERT in a read-only transaction"), {
		name: "PostgresError",
		code: "ERR_POSTGRES_SERVER_ERROR",
		errno: "25006",
	});
}

const carries = (values: unknown[] | undefined, text: string): boolean =>
	(values ?? []).some(value =>
		value instanceof Uint8Array ? Buffer.from(value).toString().includes(text) : `${value}`.includes(text),
	);

describe("an entry recorded while a way out of the session waits for a write", () => {
	let dir: TempDir;
	let cleanup: Array<() => Promise<void> | void>;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-leave-late-entry-");
		cleanup = [];
		answer = () => {};
		takeAgain = () => {
			answer = () => {};
		};
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const undo of cleanup.reverse()) await undo();
		dir.removeSync();
	});

	/** The stored session of `file`, opened. */
	async function open(file: string, storage: SessionStorage): Promise<SessionManager> {
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanup.push(() => manager.close().catch(() => {}));
		return manager;
	}
	const recordLate = (manager: SessionManager) => manager.appendMessage({ role: "user", content: LATE, timestamp: 2 });

	/** An entry recorded during a whole write takes that write's place on files: one body holds the edit and the entry. */
	async function onFiles(): Promise<Rig> {
		const file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
		await new FileSessionStorage().writeText(file, transcript(ID, "the question"));
		let armed = false;
		// The disk takes the write that carries the edit, and no other.
		class Storage extends FileSessionStorage {
			override async writeLinesAtomic(
				...[target, lines, options]: Parameters<FileSessionStorage["writeLinesAtomic"]>
			) {
				if (!armed || target !== file) return super.writeLinesAtomic(target, lines, options);
				armed = false;
				const body = [...lines];
				disk.full = true;
				recordLate(manager);
				disk.full = false;
				await super.writeLinesAtomic(target, body, options);
				disk.full = true;
			}
		}
		const manager = await open(file, new Storage());
		const disk = installFullDisk(target => target === file, false);
		return {
			manager,
			file,
			refuseEdit: refused => {
				disk.full = refused;
			},
			recordDuringWrite: () => {
				armed = true;
				takeAgain = () => {
					disk.full = false;
				};
			},
			stored: async text => (await Bun.file(file).text()).split(text).length - 1,
		};
	}

	async function onSql({ adapter, url }: (typeof LEASE_BACKENDS)[number]): Promise<Rig> {
		const db = await openLeaseDb(adapter, url ?? "");
		cleanup.push(() => db[Symbol.asyncDispose]());
		const file = path.join(db.dir.path(), "sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
		const seed = await db.open({ claims: false });
		await seed.writeText(file, transcript(ID, "the question"));
		await seed.drain();
		let refusesEdit = false;
		let armed = false;
		const live: { manager?: SessionManager } = {};
		const watched =
			(unsafe: Unsafe): Unsafe =>
			async (query, values) => {
				if (carries(values, LATE)) await answer();
				else if (carries(values, EDITED) || carries(values, EARLY)) {
					if (refusesEdit) throw readOnly();
					if (armed && live.manager) recordLate(live.manager);
					armed = false;
				}
				return unsafe(query, values);
			};
		// SQLite sends its statements through the client, MySQL through a transaction, PostgreSQL through a reserved
		// connection.
		const watch = <T extends object>(executor: T): T =>
			new Proxy(executor, {
				get(target, property) {
					const value: unknown = Reflect.get(target, property, target);
					if (typeof value !== "function") return value;
					if (property === "unsafe") return watched(value.bind(target) as Unsafe);
					if (property === "transaction")
						return (run: (transaction: object) => Promise<void>) =>
							value.call(target, (transaction: object) => run(watch(transaction)));
					if (property === "reserve") return async () => watch((await value.call(target)) as object);
					return value.bind(target);
				},
			});
		const storage = await db.open({ lease: STILL, wrap: (client: SqlSessionStorageClient) => watch(client) });
		const manager = await open(file, storage);
		live.manager = manager;
		return {
			manager,
			file,
			refuseEdit: refused => {
				refusesEdit = refused;
			},
			recordDuringWrite: () => {
				armed = true;
			},
			stored: async text => ((await db.row(file))?.content ?? "").split(text).length - 1,
		};
	}

	/** Has the session owe an edit its store refused, which that store takes now. */
	async function oweAnEdit({ manager, refuseEdit, recordDuringWrite }: Rig): Promise<void> {
		refuseEdit(true);
		manager.updateEntryBody("m1", entry => {
			if (entry.type === "message" && entry.message.role === "user") entry.message.content = EDITED;
		});
		await manager.rewriteEntries().catch(() => {});
		refuseEdit(false);
		recordDuringWrite();
	}

	/** Has the session append an entry, which is on its way when the session is left. */
	async function append({ manager, recordDuringWrite }: Rig): Promise<void> {
		recordDuringWrite();
		manager.appendMessage({ role: "user", content: EARLY, timestamp: 1 });
	}

	const STORES = [
		{ store: "files", missing: false, rig: onFiles },
		...LEASE_BACKENDS.map(backend => ({ store: backend.adapter, missing: !backend.url, rig: () => onSql(backend) })),
	];
	const WRITES = [
		{ write: "an owed edit", first: EDITED, start: oweAnEdit },
		{ write: "an entry", first: EARLY, start: append },
	];
	for (const { store, missing, rig } of STORES) {
		for (const { write, first, start } of WRITES) {
			// The file store appends in the call that records an entry, so no other comes in between there.
			if (store === "files" && first === EARLY) continue;
			for (const [way, leave] of Object.entries(WAYS)) {
				it.skipIf(missing)(
					`keeps the session for ${way} when the store (${store}) refuses it after ${write}`,
					async () => {
						const session = await rig();
						const { manager, file, stored } = session;
						answer = () => {
							throw readOnly();
						};
						await start(session);
						const refused = await leave(manager).then(
							() => false,
							() => true,
						);
						expect({
							refused,
							stayed: manager.getSessionFile() === file,
							held: JSON.stringify(manager.getEntries()).split(LATE).length - 1,
							stored: [await stored(first), await stored(LATE)],
						}).toEqual({ refused: true, stayed: true, held: 1, stored: [store === "files" ? 0 : 1, 0] });

						takeAgain();
						await manager.flush();
						await leave(manager);
						expect([await stored(first), await stored(LATE)]).toEqual([1, 1]);
					},
				);

				it.skipIf(missing || store === "files")(
					`waits in ${way} for a store (${store}) that is slow with it after ${write}`,
					async () => {
						const session = await rig();
						const asked = Promise.withResolvers<void>();
						const takes = Promise.withResolvers<void>();
						answer = () => {
							asked.resolve();
							return takes.promise;
						};
						await start(session);
						let left = false;
						const leaving = leave(session.manager).then(() => {
							left = true;
						});
						await asked.promise;
						await Bun.sleep(50);
						expect({ left, stored: await session.stored(LATE) }).toEqual({ left: false, stored: 0 });
						takes.resolve();
						await leaving;
						expect([await session.stored(first), await session.stored(LATE)]).toEqual([1, 1]);
					},
				);
			}

			it.skipIf(missing)(
				`leaves without it at a second newSession() when the store (${store}) refused it after ${write}`,
				async () => {
					const session = await rig();
					answer = () => {
						throw readOnly();
					};
					await start(session);
					await session.manager.newSession().catch(() => {});
					await session.manager.newSession();
					expect(session.manager.getSessionFile()).not.toBe(session.file);
				},
			);

			it.skipIf(missing || store === "files")(
				`stops asking in newSession() while entries keep coming after ${write} (${store})`,
				async () => {
					const session = await rig();
					let coming = true;
					answer = () => {
						if (coming) recordLate(session.manager);
					};
					await start(session);
					const error = await session.manager.newSession().catch((refusal: unknown) => refusal);
					coming = false;
					expect(String(error)).toContain("it is still being written to");
					expect(session.manager.getSessionFile()).toBe(session.file);
					await session.manager.newSession();
					expect(await session.stored(LATE)).toBeGreaterThan(1);
				},
			);
		}
	}
});
