/**
 * SQLREV unit S, the rows of version 11 (unit-s.md section 9): ST8 (finding S-R1), ST9 (S-R2), ST10 (S-R3) and
 * ST11 (S-02).
 *
 * Each case names its row, its arm, its engine and whether the stores claim sessions, and asserts the database state
 * directly, read through the fixture's own connection, never through the store under test. Races use wrapper
 * barriers on the store's client (`gatedClient`, `held`) and `until`; no case sleeps. A case whose stimulus did not
 * happen throws an error whose message starts with "UNKNOWN".
 */
import { describe, expect, it, setSystemTime } from "bun:test";
import * as path from "node:path";
import type { SessionStorageFullRead } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { JournalRevision } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SessionReadConflictError, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const TIMEOUT = 60_000;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
// `SQLREV_CLAIMS=off` runs the claims-off cells only, as on MySQL 5.7, where the store claims no session.
const CLAIMS: readonly boolean[] = process.env.SQLREV_CLAIMS === "off" ? [false] : [false, true];
/** The store's attempts at a write the database rolls back, and at a whole read whose revision moved (S-R3). */
const WRITE_ATTEMPTS = 5;

const TITLE: SessionTitleUpdate = {
	title: "the stored title",
	source: "user",
	updatedAt: "2026-12-29T00:00:01.000Z",
};

let serial = 0;
/** A session id of its own for each case. */
function nextId(): string {
	serial += 1;
	return `01a1f611-5000-7000-8000-${serial.toString(16).padStart(12, "0")}`;
}

/** The session file of `id` in `db`'s directory. */
function fileOf(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-sqlrev11-", `2026-12-29T00-00-00-000Z_${id}.jsonl`);
}

/** The lines of `text`, each with its newline. */
function linesOf(text: string): string[] {
	return text.match(/[^\n]*\n/g) ?? [];
}

/** `file`'s revision as the database holds it, read on the fixture's own connection: `byte_len` and the tag column. */
async function rowRevision(db: LeaseDb, file: string): Promise<JournalRevision> {
	const tag = db.adapter === "postgres" ? "CAST(xmin AS text)" : "write_id";
	const [row] = await db.sql(`SELECT byte_len, ${tag} AS tag FROM ${db.table} WHERE path = @1`, [file]);
	if (!row) return "absent";
	const raw = row.tag === null || row.tag === undefined ? null : String(row.tag);
	const text = db.adapter === "postgres" ? `x:${raw}` : raw === null ? "w:-" : `w:${raw}`;
	return { size: Number(row.byte_len), tag: text };
}

function same(a: JournalRevision | undefined, b: JournalRevision): boolean {
	return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

function needStored(storage: SqlSessionStorage): (path: string) => Promise<JournalRevision> {
	if (!storage.readStoredRevision) throw new Error("the SQL store has no readStoredRevision: it compares no tags");
	return storage.readStoredRevision;
}

/** How a write ended: `committed`, a conflict (and whether it says the write carried a tag), or another error. */
function outcomeOf(write: Promise<unknown>): Promise<string> {
	return write.then(
		() => "committed",
		(error: unknown) =>
			error instanceof SessionWriteConflictError
				? error.tagged
					? "conflict (tagged)"
					: "conflict"
				: `error: ${String(error)}`,
	);
}

type Around = (query: string, send: () => Promise<SqlSessionStorageResult>) => Promise<SqlSessionStorageResult>;

/**
 * `client` with `around` run about every statement it sends: on the client itself (SQLite sends its transactions
 * there), in `transaction()` and on reserved connections; with `reserve: false`, a client without `reserve()`.
 */
function observed(client: SqlSessionStorageClient, around: Around, reserve = true): SqlSessionStorageClient {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => around(query, () => executor.unsafe(query, values)),
	});
	return {
		options: client.options,
		unsafe: (query, values) => around(query, () => client.unsafe(query, values)),
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve ? reserveWrapped(client, wrap) : {}),
	};
}

/** A client from {@link held}: it holds the first statement `stops` accepts after `close()`, right before it runs. */
interface Held {
	readonly client: SqlSessionStorageClient;
	close(): void;
	/** Resolves once a statement waits at the closed gate. */
	paused(): Promise<void>;
	open(): void;
}

/** `client`, held right before the first statement after `close()` that `stops` accepts (it sees every statement). */
function held(client: SqlSessionStorageClient, stops: (query: string) => boolean): Held {
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	let armed = false;
	return {
		client: observed(client, async (query, send) => {
			if (armed && stops(query)) {
				armed = false;
				reached.resolve();
				await gate?.promise;
			}
			return send();
		}),
		close() {
			gate = Promise.withResolvers<void>();
			reached = Promise.withResolvers<void>();
			armed = true;
		},
		paused: () => reached.promise,
		open() {
			gate?.resolve();
			gate = undefined;
		},
	};
}

async function mysqlLevel(client: SqlSessionStorageClient): Promise<string> {
	const [row] = (await client.unsafe("SELECT @@session.transaction_isolation AS level")) as Array<{ level: string }>;
	return String(row?.level);
}

// ---------------------------------------------------------------------------------------------------------------
// ST8 (finding S-R1): a create-only whole write (`expectedSize: null`), tagged or not, whose peer creates the
// session after the write's compare and before its insert, is refused and keeps the peer's body.
// PostgreSQL and MySQL at READ COMMITTED. At REPEATABLE READ MySQL's locking read of the missing row takes a gap
// lock, so the peer's create waits for the write (E9's locking closes the window); SQLite's write holds the
// database's write lock from its compare to its commit (`BEGIN IMMEDIATE`), so no peer commits in between.
// ---------------------------------------------------------------------------------------------------------------

for (const backend of LEASE_BACKENDS.filter(candidate => candidate.adapter !== "sqlite")) {
	for (const claims of CLAIMS) {
		describe.skipIf(!backend.url)(`ST8 (${backend.adapter}, claims ${claims ? "on" : "off"})`, () => {
			for (const form of ["text", "streamed"] as const) {
				for (const tagged of [true, false]) {
					const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}, ${form}, ${tagged ? "tagged" : "untagged control"}`;
					it(
						`ST8 a create-only whole write whose peer creates the session between its compare and its insert: refused, the peer's body kept (${arm})`,
						async () => {
							await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
							const peer = await db.open({ claims, lease: STILL });
							const id = nextId();
							const file = fileOf(db, id);
							const winner = transcript(id, "the peer's committed turn");
							const loser = transcript(id, "the losing creator's turn");
							const insert = new RegExp(`INSERT (?:IGNORE )?INTO \\S*${db.table}"? \\(path, content`);
							let gate: GatedClient | undefined;
							let raw: SqlSessionStorageClient | undefined;
							const writer = await db.open({
								claims,
								lease: STILL,
								// MySQL: one connection, whose session level the case sets and reads back.
								...(backend.adapter === "mysql" ? { poolMax: 1 } : {}),
								wrap: client => {
									raw = client;
									gate = gatedClient(client, insert, "before");
									return gate.client;
								},
							});
							if (!gate || !raw) throw new Error("UNKNOWN: the writer's client was not wrapped");
							if (backend.adapter === "mysql") {
								await raw.unsafe("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
								if ((await mysqlLevel(raw)) !== "READ-COMMITTED")
									throw new Error("UNKNOWN: the writer's connection is not at READ COMMITTED");
							}
							// A real tag of an earlier incarnation of the path; the size base still asks for no row.
							await peer.writeText(file, transcript(id, "an earlier incarnation"));
							const earlier = await needStored(peer)(file);
							if (earlier === "absent") throw new Error("UNKNOWN: the earlier incarnation was not stored");
							await peer.deleteSessionWithArtifacts(file);
							expect(await db.row(file)).toBeUndefined();
							gate.close();
							let reached = false;
							void gate.paused().then(() => {
								reached = true;
							});
							const options = { expectedSize: null, ...(tagged ? { expectedTag: earlier.tag } : {}) };
							const pending = outcomeOf(
								form === "text"
									? writer.writeTextAtomic(file, loser, options)
									: writer.writeLinesAtomic(file, linesOf(loser), options),
							);
							try {
								await until(() => reached, 20_000, { what: "the creating write to reach its insert" });
								await peer.writeText(file, winner);
								expect((await db.row(file))?.content).toBe(winner);
							} finally {
								gate.open();
							}
							const outcome = await pending;
							const stored = (await db.row(file))?.content;
							if (backend.adapter === "mysql" && (await mysqlLevel(raw)) !== "READ-COMMITTED")
								throw new Error("UNKNOWN: the writer's connection left READ COMMITTED");
							expect({
								outcome,
								body: stored === winner ? "peer" : stored === loser ? "loser" : stored,
							}).toEqual({ outcome: tagged ? "conflict (tagged)" : "conflict", body: "peer" });
						},
						TIMEOUT,
					);
				}
			}
		});
	}
}

// ---------------------------------------------------------------------------------------------------------------
// ST9 (finding S-R2): a streamed whole write whose staged parts another client deletes before its swap. The tagged
// write is refused, the refusal says so, and the row keeps its title and revision; the untagged control keeps E9's
// read-back (the stored bytes equal the write's, so it reports `committed`).
// PostgreSQL and MySQL: held right before the swap transaction's compare (its first lock). SQLite: right before
// that transaction's `BEGIN IMMEDIATE`, after the staging transaction committed.
// ---------------------------------------------------------------------------------------------------------------

for (const backend of LEASE_BACKENDS) {
	for (const claims of CLAIMS) {
		describe.skipIf(!backend.url)(`ST9 (${backend.adapter}, claims ${claims ? "on" : "off"})`, () => {
			for (const tagged of [true, false]) {
				const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}, ${tagged ? "tagged" : "untagged control"}`;
				it(
					`ST9 a streamed whole write whose staged parts are deleted before its swap: ${tagged ? "refused as a tagged write" : "E9's read-back"} (${arm})`,
					async () => {
						await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
						const peer = await db.open({ claims, lease: STILL });
						const id = nextId();
						const file = fileOf(db, id);
						const bytes = transcript(id, "this turn was already stored");
						await peer.writeText(file, bytes);
						await peer.updateSessionTitle(file, TITLE);
						const revision = await needStored(peer)(file);
						if (revision === "absent") throw new Error("UNKNOWN: the seeded session was not stored");
						// The swap transaction's first lock of the session row: the tagged compare's, or the untagged size check's.
						const lock = new RegExp(
							`SELECT byte_len(?:, (?:write_id|CAST\\(xmin AS text\\)) AS tag)? FROM \\S*${db.table}"? WHERE path = \\S+ FOR UPDATE`,
						);
						const stagingInsert = new RegExp(
							`INSERT INTO \\S*${db.table}_parts"? \\(rowid, path, start_offset, content\\)`,
						);
						let staged = false;
						let gate: Held | undefined;
						const writer = await db.open({
							claims,
							lease: STILL,
							wrap: client => {
								gate = held(client, query => {
									if (backend.adapter !== "sqlite") return lock.test(query);
									if (stagingInsert.test(query)) staged = true;
									return staged && query.trim() === "BEGIN IMMEDIATE";
								});
								return gate.client;
							},
						});
						if (!gate) throw new Error("UNKNOWN: the writer's client was not wrapped");
						gate.close();
						let reached = false;
						void gate.paused().then(() => {
							reached = true;
						});
						const pending = outcomeOf(
							writer.writeLinesAtomic(file, linesOf(bytes), {
								expectedSize: revision.size,
								...(tagged ? { expectedTag: revision.tag } : {}),
							}),
						);
						const others = `SELECT path FROM ${db.table}_parts WHERE path <> @1`;
						try {
							await until(() => reached, 20_000, { what: "the streamed write to reach its swap" });
							if ((await db.sql(others, [file])).length === 0)
								throw new Error("UNKNOWN: no staged part was there to delete");
							await db.sql(`DELETE FROM ${db.table}_parts WHERE path <> @1`, [file]);
							expect((await db.sql(others, [file])).length).toBe(0);
						} finally {
							gate.open();
						}
						const outcome = await pending;
						const row = await db.row(file);
						const after = await rowRevision(db, file);
						expect({
							outcome,
							title: row?.title,
							body: row?.content === bytes,
							revision: same(after, revision),
						}).toEqual({
							outcome: tagged ? "conflict (tagged)" : "committed",
							title: TITLE.title,
							body: true,
							revision: true,
						});
					},
					TIMEOUT,
				);
			}
		});
	}
}

// ---------------------------------------------------------------------------------------------------------------
// ST10 (finding S-R3): MySQL, a whole read and `readStoredRevision` on a client without `reserve()`, whose read's
// revision differs from the one its share lock holds, read again, within the store's attempt limit. The difference
// is made by the client: the share-lock statement's row comes back with another tag (`once`: on the first attempt;
// `always`: on every attempt). `once` returns the row's revision after two share locks; `always` throws
// SessionReadConflictError after the store's attempt limit of share locks.
// ---------------------------------------------------------------------------------------------------------------

for (const claims of CLAIMS) {
	describe.skipIf(!MYSQL_URL)(`ST10 (mysql, claims ${claims ? "on" : "off"})`, () => {
		for (const read of ["whole read", "stored revision"] as const) {
			for (const tamper of ["once", "always"] as const) {
				const arm = `mysql, claims ${claims ? "on" : "off"}, ${read}, ${tamper}`;
				it(
					`ST10 a read without reserve() whose revision is not the share-locked one reads again, within the attempt limit (${arm})`,
					async () => {
						await using db = await openLeaseDb("mysql", MYSQL_URL ?? "");
						const seeder = await db.open({ claims, lease: STILL });
						const id = nextId();
						const file = fileOf(db, id);
						const text = transcript(id, "a seeded turn");
						await seeder.writeText(file, text);
						const row = await rowRevision(db, file);
						let tampering = false;
						let locks = 0;
						const reader = await db.open({
							claims,
							lease: STILL,
							wrap: client =>
								observed(
									client,
									async (query, send) => {
										const result = await send();
										if (!tampering || !query.endsWith(" LOCK IN SHARE MODE")) return result;
										locks++;
										if (tamper === "once" && locks > 1) return result;
										// The share lock's row, with a tag no write left.
										return result.map(found =>
											found !== null && typeof found === "object"
												? { ...found, tag: "st10-another-revision" }
												: found,
										);
									},
									false,
								),
						});
						tampering = true;
						let outcome: unknown;
						try {
							if (read === "whole read") {
								const got = (await reader.readText(file, "stored")) as SessionStorageFullRead;
								outcome = { text: got.text === text, revision: got.journalRevision };
							} else {
								outcome = { revision: await needStored(reader)(file) };
							}
						} catch (error) {
							outcome =
								error instanceof SessionReadConflictError
									? "SessionReadConflictError"
									: `error: ${String(error)}`;
						}
						tampering = false;
						if (locks === 0) throw new Error("UNKNOWN: the read sent no share-lock statement through the client");
						expect({ outcome, locks }).toEqual(
							tamper === "once"
								? {
										outcome: read === "whole read" ? { text: true, revision: row } : { revision: row },
										locks: 2,
									}
								: { outcome: "SessionReadConflictError", locks: WRITE_ATTEMPTS },
						);
					},
					TIMEOUT,
				);
			}
		}
	});
}

// ---------------------------------------------------------------------------------------------------------------
// ST11 (finding S-02): a chunked read's start record names revision A; between the start record and the first page
// the session is deleted and created again at the same length (B). On SQLite the clock is held, so B's first part
// takes A's rowid back (the rowid rule's millisecond): the case checks that it did. The read either fails with
// SessionReadConflictError or yields, under a revision it names, that revision's bytes. Three reads: past the title
// slot (the finding's), from 0 with a limit (the cut-history read's shape: `storedTranscriptChunks` with the cut),
// and from 0. PostgreSQL and MySQL are controls.
// ---------------------------------------------------------------------------------------------------------------

const ST11_READS = [
	{ name: "past the title slot", from: 300, limited: false },
	{ name: "from 0 with a limit, as the cut-history read", from: 0, limited: true },
	{ name: "from 0", from: 0, limited: false },
] as const;
/** The page statement of a chunked read (`DialectQueries.readParts`, `readPartsTo`). */
const PAGE = /start_offset >= .*ORDER BY start_offset$/s;

for (const backend of LEASE_BACKENDS) {
	for (const claims of CLAIMS) {
		describe.skipIf(!backend.url)(`ST11 (${backend.adapter}, claims ${claims ? "on" : "off"})`, () => {
			for (const read of ST11_READS) {
				const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}, ${read.name}`;
				it(
					`ST11 a delete and re-create at the same length between a chunked read's start record and its first page: no bytes of B under A (${arm})`,
					async () => {
						const sqlite = backend.adapter === "sqlite";
						await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
						const peer = await db.open({ claims, lease: STILL });
						let pages = 0;
						const id = nextId();
						const file = fileOf(db, id);
						const a = transcript(id, "a".repeat(400));
						const b = transcript(id, "b".repeat(400));
						const firstRowid = async (): Promise<string> => {
							const [part] = await db.sql(
								`SELECT rowid AS id FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset LIMIT 1`,
								[file],
							);
							return String(part?.id);
						};
						// SQLite: A and B are written in one millisecond of the store's clock.
						if (sqlite) setSystemTime(new Date("2026-12-29T00:00:00.000Z"));
						try {
							await peer.writeText(file, a);
							// The reader opens on A, so its index holds the path.
							const reader = await db.open({
								claims,
								lease: STILL,
								wrap: client =>
									observed(client, (query, send) => {
										if (PAGE.test(query)) pages++;
										return send();
									}),
							});
							const revisionA = await rowRevision(db, file);
							const rowidA = sqlite ? await firstRowid() : "";
							const limit = read.limited ? Buffer.byteLength(a) - 100 : undefined;
							const iterable =
								limit === undefined
									? reader.readChunks(file, read.from, "stored")
									: reader.readChunks(file, read.from, "stored", limit);
							const chunks = iterable[Symbol.asyncIterator]();
							const start = await chunks.next();
							if (start.done || start.value instanceof Uint8Array)
								throw new Error("UNKNOWN: the read's first item was not its start record");
							const named = start.value.journalRevision;
							if (pages !== 0) throw new Error("UNKNOWN: a page ran before the stimulus");
							await peer.deleteSessionWithArtifacts(file);
							await peer.writeText(file, b);
							const revisionB = await rowRevision(db, file);
							if (sqlite && (await firstRowid()) !== rowidA)
								throw new Error("UNKNOWN: B's first part did not take A's rowid back");
							let outcome = "yielded";
							const got: Uint8Array[] = [];
							try {
								for (;;) {
									const next = await chunks.next();
									if (next.done) break;
									if (next.value instanceof Uint8Array) got.push(next.value);
								}
							} catch (error) {
								outcome = error instanceof SessionReadConflictError ? "conflict" : `error: ${String(error)}`;
							}
							if (pages === 0) throw new Error("UNKNOWN: no page statement was seen");
							const window = (text: string): string =>
								Buffer.from(text).subarray(read.from, limit).toString("utf8");
							const text = Buffer.concat(got).toString("utf8");
							const bytes = text === window(a) ? "A" : text === window(b) ? "B" : "other";
							const revision =
								named === undefined
									? "none"
									: same(named, revisionA)
										? "A"
										: same(named, revisionB)
											? "B"
											: JSON.stringify(named);
							// The finding's defect is B's bytes under A's revision.
							const verdict =
								outcome === "conflict" || (outcome === "yielded" && (revision === "none" || revision === bytes))
									? "consistent"
									: `${outcome}: ${bytes} bytes under revision ${revision}`;
							expect(verdict).toBe("consistent");
							if (sqlite) expect(outcome).toBe("conflict");
						} finally {
							if (sqlite) setSystemTime();
						}
					},
					TIMEOUT,
				);
			}
		});
	}
}
