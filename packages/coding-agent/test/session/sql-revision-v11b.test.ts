/**
 * SQLREV unit S, rows of version 11 (unit-s.md section 9), revised in version 12: ST12 (a truncate sets a fresh tag)
 * and ST13 (a SQLite chunked read whose row an older build wrote or rewrites: a `write_id` that is NULL, or one the
 * writer keeps).
 *
 * Each case names its row, its arm, its engine and whether the stores claim sessions, and asserts the database state
 * directly, read through the fixture's own connection, never through the store under test. The older build's writes
 * are raw SQL on the fixture's own connection that never names `write_id`. A case whose stimulus did not happen throws
 * an error whose message starts with "UNKNOWN".
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { JournalRevision } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SessionReadConflictError, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

const TIMEOUT = 60_000;
// `SQLREV_CLAIMS=off` runs the claims-off cells only, as on MySQL 5.7, where the store claims no session.
const CLAIMS: readonly boolean[] = process.env.SQLREV_CLAIMS === "off" ? [false] : [false, true];

let serial = 0;
/** A session id of its own for each case. */
function nextId(): string {
	serial += 1;
	return `01a1f612-5000-7000-8000-${serial.toString(16).padStart(12, "0")}`;
}

/** The session file of `id` in `db`'s directory. */
function fileOf(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-sqlrev11b-", `2026-12-29T00-00-00-000Z_${id}.jsonl`);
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

function same(a: JournalRevision | undefined, b: JournalRevision | undefined): boolean {
	return a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

function needStored(storage: SqlSessionStorage): (path: string) => Promise<JournalRevision> {
	if (!storage.readStoredRevision) throw new Error("the SQL store has no readStoredRevision: it compares no tags");
	return storage.readStoredRevision;
}

function needPin(storage: SqlSessionStorage): NonNullable<SqlSessionStorage["pinRevision"]> {
	if (!storage.pinRevision) throw new Error("the SQL store has no pinRevision: it compares no tags");
	return storage.pinRevision;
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

/** `client` with `around` run about every statement it sends: on the client itself, in `transaction()` and on reserved connections. */
function observed(client: SqlSessionStorageClient, around: Around): SqlSessionStorageClient {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => around(query, () => executor.unsafe(query, values)),
	});
	return {
		options: client.options,
		unsafe: (query, values) => around(query, () => client.unsafe(query, values)),
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/** A JSONL line of `bytes` bytes, its padding all `fill`. */
function padLine(id: string, fill: string, bytes: number): string {
	const empty = `${JSON.stringify({ type: "custom", customType: "pad", id, parentId: null, timestamp: "2026-11-17T00:00:01.000Z", data: "" })}\n`;
	const line = `${JSON.stringify({ type: "custom", customType: "pad", id, parentId: null, timestamp: "2026-11-17T00:00:01.000Z", data: fill.repeat(bytes - Buffer.byteLength(empty)) })}\n`;
	if (Buffer.byteLength(line) !== bytes)
		throw new Error(`padLine made ${Buffer.byteLength(line)} bytes, not ${bytes}`);
	return line;
}

// ---------------------------------------------------------------------------------------------------------------
// ST12: a truncate sets a fresh tag. The session is emptied by a truncate (`openWriter(path, { flags: "w" })`, the
// backend's `truncate`, a whole write of ""), and a base read at length 0; a second store truncates it again, so the
// length stays 0 and only the tag can tell the two apart; then the first store's tagged whole write and tagged
// (pinned) append on the base read are refused and the row keeps the second truncate's revision. PostgreSQL's server
// moves `xmin`; MySQL and SQLite must set `write_id` in the truncate's statement.
// ---------------------------------------------------------------------------------------------------------------

const ST12_WRITES = ["whole write", "append"] as const;

for (const backend of LEASE_BACKENDS) {
	for (const claims of CLAIMS) {
		describe.skipIf(!backend.url)(`ST12 (${backend.adapter}, claims ${claims ? "on" : "off"})`, () => {
			for (const kind of ST12_WRITES) {
				const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}, ${kind}`;
				it(
					`ST12 a truncate at length 0 after a base read: the tagged ${kind} on that read is refused (${arm})`,
					async () => {
						await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
						const first = await db.open({ claims, lease: STILL });
						const id = nextId();
						const file = fileOf(db, id);
						await first.writeText(file, transcript(id, "a".repeat(400)));
						const emptied = first.openWriter(file, { flags: "w" });
						await emptied.close();
						await first.drain();
						const read = await needStored(first)(file);
						if (read === "absent" || read.size !== 0) {
							throw new Error(`UNKNOWN: the first truncate left ${JSON.stringify(read)}, not an empty row`);
						}
						const atRead = await rowRevision(db, file);
						if (!same(read, atRead)) throw new Error("UNKNOWN: readStoredRevision differs from the row");

						const second = await db.open({ claims, lease: STILL });
						const truncating = second.openWriter(file, { flags: "w" });
						await truncating.close();
						await second.drain();
						const truncated = await rowRevision(db, file);
						if (truncated === "absent" || truncated.size !== 0) {
							throw new Error(`UNKNOWN: the second truncate left ${JSON.stringify(truncated)}`);
						}

						let outcome: string;
						if (kind === "whole write") {
							outcome = await outcomeOf(
								first.writeTextAtomic(file, transcript(id, "c".repeat(400)), {
									expectedSize: read.size,
									expectedTag: read.tag,
								}),
							);
						} else {
							const owner = {};
							needPin(first)(file, read, owner);
							const writer = first.openWriter(file, { pinOwner: owner });
							outcome = await outcomeOf(
								writer.append(
									`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-11-17T00:00:00.000Z", cwd: "/project" })}\n`,
								),
							);
							await writer.close().catch(() => undefined);
							first.unpinRevision?.(file, owner);
						}
						await first.drain().catch(() => undefined);
						const after = await rowRevision(db, file);
						expect({
							tagMoved: !same(truncated, read),
							outcome,
							rowKept: same(after, truncated),
							content: (await db.row(file))?.content,
						}).toEqual({ tagMoved: true, outcome: "conflict (tagged)", rowKept: true, content: "" });
					},
					TIMEOUT,
				);
			}
		});
	}
}

// ---------------------------------------------------------------------------------------------------------------
// ST13: SQLite, a chunked read of a session whose row's `write_id` an older build left NULL (case a) or keeps (case
// b), while an older build changes the session between the read's statements:
// - case a: the start statement reads a row whose `write_id` is NULL; the older build deletes the session and creates
//   it again at the same length, its row with no `write_id` (NULL) and its parts at A's rowids (the rowid rule's
//   millisecond, or an older writer's largest rowid plus one).
// - case b: the row has a real `write_id` (an S write); the older build changes parts in place (same rowids and
//   offsets) and never touches `write_id`.
// When: `one page` (a small session; the change between the start statement and its one page: from version 12 the
// start statement is a source, so the check runs at its end), `before the first page`, `between pages` (once, after
// the first page), and `between pages in every pass` (A put back before the first page of each check pass, B before
// each second page; a put sent while a check pass holds its read transaction cannot commit, and is recorded as
// `blocked`).
// Reads: past the title slot, from 0 with a limit (the cut-history read's shape, `readChunks(path, 0, "stored",
// cut)`), and from 0. B differs from A in the second and the fourth part and equals it in the third, the last part of
// the first page, so the page checks of the second page pass and a read can be offered A's first page and B's second.
// Asserts: the read fails with SessionReadConflictError, or yields the bytes of one committed body, A or B, and the
// revision it names equals that body's revision as the database held it (by value: in case a both are `w:-`, in case
// b both keep the S tag, so the value names both; section 7's residual).
// ---------------------------------------------------------------------------------------------------------------

const ST13_READS = [
	{ name: "past the title slot", from: 300, limited: false },
	{ name: "from 0 with a limit, as the cut-history read", from: 0, limited: true },
	{ name: "from 0", from: 0, limited: false },
] as const;
const ST13_CASES = ["a: NULL tag, delete and re-create", "b: kept tag, parts changed in place"] as const;
const ST13_WHEN = ["one page", "before the first page", "between pages", "between pages in every pass"] as const;
/** The first statement of a chunked read pass (`DialectQueries.readChunksStart`). */
const START = / AS first_part/;
/** The page statement of a chunked read (`DialectQueries.readParts`, `readPartsTo`). */
const PAGE = /start_offset >= .*ORDER BY start_offset$/s;
const KiB = 1024;

interface PartRow {
	id: number | string;
	start: number;
	content: string;
}

const sqlite = LEASE_BACKENDS.find(backend => backend.adapter === "sqlite")!;
for (const claims of CLAIMS) {
	describe(`ST13 (sqlite, claims ${claims ? "on" : "off"})`, () => {
		for (const kase of ST13_CASES) {
			for (const when of ST13_WHEN) {
				for (const read of ST13_READS) {
					const arm = `sqlite, claims ${claims ? "on" : "off"}, ${kase.slice(0, 1)}, ${when}, ${read.name}`;
					it(
						`ST13 case ${kase}, ${when}: a conflict, or one committed body under its revision (${arm})`,
						async () => {
							await using db = await openLeaseDb(sqlite.adapter, sqlite.url ?? "");
							const peer = await db.open({ claims, lease: STILL });
							const id = nextId();
							const file = fileOf(db, id);
							const small = when === "one page";
							// A, written by an S store: one part (small), or a seed part and three appended parts.
							const seed = transcript(id, small ? "a".repeat(400) : "seed");
							await peer.writeText(file, seed);
							const linesA = small
								? []
								: [padLine("p1", "a", 700 * KiB), padLine("p2", "c", 400 * KiB), padLine("p3", "a", 700 * KiB)];
							if (linesA.length > 0) {
								const writer = peer.openWriter(file, { flags: "a" });
								for (const line of linesA) await writer.append(line);
								await writer.close();
							}
							await peer.drain();
							const partsA = (
								await db.sql(
									`SELECT rowid AS id, start_offset AS start, content FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
									[file],
								)
							).map(row => ({
								id: row.id as number | string,
								start: Number(row.start),
								content: String(row.content),
							}));
							const textA = partsA.map(part => part.content).join("");
							const writtenA = [seed, ...linesA];
							if (
								partsA.length !== writtenA.length ||
								partsA.some((part, index) => part.content !== writtenA[index])
							) {
								throw new Error(`UNKNOWN: A has ${partsA.length} parts, not one part per write`);
							}
							// B: equal length; differs in the second and the fourth part (small: in its one part).
							const writtenB = small
								? [transcript(id, "b".repeat(400))]
								: [seed, padLine("p1", "b", 700 * KiB), linesA[1]!, padLine("p3", "b", 700 * KiB)];
							const partsB: PartRow[] = partsA.map((part, index) => ({ ...part, content: writtenB[index]! }));
							const textB = partsB.map(part => part.content).join("");
							if (Buffer.byteLength(textB) !== Buffer.byteLength(textA) || textB === textA) {
								throw new Error("UNKNOWN: B is not another body of A's length");
							}
							const size = Buffer.byteLength(textA);
							if (kase.startsWith("a")) {
								// The row as an older build wrote it: no write_id.
								await db.sql(`UPDATE ${db.table} SET write_id = NULL WHERE path = @1`, [file]);
							}
							const [row] = await db.sql(`SELECT mtime_ms FROM ${db.table} WHERE path = @1`, [file]);
							const mtime = Number(row?.mtime_ms);
							const put = async (parts: PartRow[]): Promise<void> => {
								if (kase.startsWith("a")) {
									// An older build's delete, then its create at the same length: a row with no write_id, parts at A's rowids.
									await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [file]);
									await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [file]);
									await db.sql(
										`INSERT INTO ${db.table} (path, content, mtime_ms, title, title_source, title_updated_at, byte_len) ` +
											"VALUES (@1, '', @2, NULL, NULL, NULL, @3)",
										[file, mtime, size],
									);
									for (const part of parts) {
										await db.sql(
											`INSERT INTO ${db.table}_parts (rowid, path, start_offset, content) VALUES (@1, @2, @3, @4)`,
											[part.id, file, part.start, part.content],
										);
									}
								} else {
									// An older build's change of parts in place: same rowids and offsets, the row untouched.
									for (const part of parts) {
										await db.sql(
											`UPDATE ${db.table}_parts SET content = @1 WHERE path = @2 AND start_offset = @3`,
											[part.content, file, part.start],
										);
									}
								}
							};
							// Whether `error` says SQLite refused a write because a reader holds the file.
							const locked = (error: unknown): boolean => /database is locked|SQLITE_BUSY/i.test(String(error));
							// The older build's write, in its own transaction, which lands whole or not at all. A check pass
							// of the read holds a read transaction (version 12, section 4.2): in rollback-journal mode its
							// shared lock makes every writer of the file wait, and Bun's SQLite runs this connection's
							// statement on this thread, so a put sent during such a pass cannot commit. It fails with
							// "database is locked" once the fixture's busy timeout passes, writes nothing, and is recorded
							// as blocked; the read still has to answer a conflict or one committed body.
							const putOrBlocked = async (parts: PartRow[]): Promise<boolean> => {
								try {
									await db.sql("BEGIN IMMEDIATE");
								} catch (error) {
									if (locked(error)) return false;
									throw error;
								}
								try {
									await put(parts);
									await db.sql("COMMIT");
									return true;
								} catch (error) {
									await db.sql("ROLLBACK").catch(() => undefined);
									if (locked(error)) return false;
									throw error;
								}
							};
							const revisionA = await rowRevision(db, file);
							let revisionB: JournalRevision | undefined;
							let landed = 0;
							const pages: number[] = [];
							const puts: string[] = [];
							let armed = false;
							const reader = await db.open({
								claims,
								lease: STILL,
								wrap: client =>
									observed(client, async (query, send) => {
										if (armed && START.test(query)) pages.push(0);
										if (armed && PAGE.test(query)) {
											const pass = pages.length;
											const page = ++pages[pass - 1]!;
											let version: "A" | "B" | undefined;
											if (when === "one page" || when === "before the first page") {
												if (pass === 1 && page === 1) version = "B";
											} else if (when === "between pages") {
												if (pass === 1 && page === 2) version = "B";
											} else if (page === 1 && pass > 1) version = "A";
											else if (page === 2) version = "B";
											if (version) {
												const committed = await putOrBlocked(version === "A" ? partsA : partsB);
												if (committed) landed++;
												puts.push(`${committed ? "" : "blocked "}${version}@${pass}.${page}`);
												if (committed && version === "B") {
													revisionB ??= await rowRevision(db, file);
													const ids = (
														await db.sql(
															`SELECT rowid AS id FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
															[file],
														)
													).map(part => String(part.id));
													if (ids.join() !== partsA.map(part => String(part.id)).join()) {
														throw new Error("UNKNOWN: B's parts did not take A's rowids");
													}
												}
											}
										}
										return send();
									}),
							});
							const limit = read.limited ? size - 100 : undefined;
							armed = true;
							const iterable =
								limit === undefined
									? reader.readChunks(file, read.from, "stored")
									: reader.readChunks(file, read.from, "stored", limit);
							let outcome = "yielded";
							let named: JournalRevision | undefined;
							const got: Uint8Array[] = [];
							try {
								for await (const item of iterable) {
									if (item instanceof Uint8Array) got.push(item);
									else named = item.journalRevision;
								}
							} catch (error) {
								outcome = error instanceof SessionReadConflictError ? "conflict" : `error: ${String(error)}`;
							}
							armed = false;
							if (landed === 0 || revisionB === undefined)
								throw new Error("UNKNOWN: the older build wrote nothing");
							if (small ? pages[0] !== 1 : (pages[0] ?? 0) < 2) {
								throw new Error(`UNKNOWN: the read's first pass ran ${pages[0]} pages`);
							}
							const window = (text: string): string =>
								Buffer.from(text).subarray(read.from, limit).toString("utf8");
							const text = Buffer.concat(got).toString("utf8");
							const bytes = text === window(textA) ? "A" : text === window(textB) ? "B" : "other";
							const verdict =
								outcome === "conflict" ||
								(outcome === "yielded" &&
									((bytes === "A" && same(named, revisionA)) || (bytes === "B" && same(named, revisionB))))
									? "consistent"
									: `${outcome}: ${bytes} bytes under ${JSON.stringify(named)} (A ${JSON.stringify(revisionA)}, B ${JSON.stringify(revisionB)})`;
							console.log(
								`ST13 ${arm}: ${JSON.stringify({ outcome, bytes, named, aliased: same(revisionA, revisionB), pages, puts })}`,
							);
							expect(verdict).toBe("consistent");
						},
						TIMEOUT,
					);
				}
			}
		}
	});
}
