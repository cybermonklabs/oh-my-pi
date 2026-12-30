/**
 * SQLREV unit S, rows of version 12 (unit-s.md section 9): ST13e, ST13 extended to a change that a page's checks
 * cannot see but the start record can: the older build's body B has another length, or another title, than A, under a
 * row whose `write_id` is NULL (case a) or kept (case b), so a revision compare by value cannot tell A from B by the
 * tag alone.
 *
 * Each case names its row, its arm and whether the stores claim sessions, and asserts the database state directly,
 * read through the fixture's own connection, never through the store under test. The older build's writes are raw
 * SQL on the fixture's own connection that never names `write_id`. A case whose stimulus did not happen throws an
 * error whose message starts with "UNKNOWN".
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { JournalRevision } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SessionReadConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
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
	until,
} from "./sql-session-lease-fixture";

const TIMEOUT = 60_000;
const CLAIMS: readonly boolean[] = process.env.SQLREV_CLAIMS === "off" ? [false] : [false, true];

let serial = 0;
/** A session id of its own for each case. */
function nextId(): string {
	serial += 1;
	return `01a1f612-6000-7000-8000-${serial.toString(16).padStart(12, "0")}`;
}

/** The session file of `id` in `db`'s directory. */
function fileOf(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-sqlrev12-", `2026-12-29T00-00-00-000Z_${id}.jsonl`);
}

/** What the database holds for `file`, read on the fixture's own connection: its revision and its title. */
interface Held {
	revision: JournalRevision;
	title: string | null;
}

async function held(db: LeaseDb, file: string): Promise<Held> {
	const [row] = await db.sql(`SELECT byte_len, write_id AS tag, title FROM ${db.table} WHERE path = @1`, [file]);
	if (!row) return { revision: "absent", title: null };
	const raw = row.tag === null || row.tag === undefined ? null : String(row.tag);
	return {
		revision: { size: Number(row.byte_len), tag: raw === null ? "w:-" : `w:${raw}` },
		title: row.title === null || row.title === undefined ? null : String(row.title),
	};
}

function sameRevision(a: JournalRevision | undefined, b: JournalRevision | undefined): boolean {
	return a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b);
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
// ST13e: SQLite, a chunked read of a session whose row's `write_id` an older build left NULL (case a) or keeps (case
// b), while an older build changes the session between the read's statements to a body B that differs from A in its
// length or in its title (ST13's B has A's length and title):
// - case a: the older build deletes the session and creates it again, its row with no `write_id` (NULL), its parts
//   at A's rowids.
// - case b: the row has a real `write_id` (an S write); the older build changes the parts in place (same rowids and
//   offsets) and the row's length or title, and never touches `write_id`.
// - another length: B's last part is longer than A's (one page: B's one part, as the reader's probe has it).
// - another title: B has A's length and a title; A has none.
// When and reads: as ST13, a put that a check pass's read transaction blocks included. `one page`: a small session,
// the change between the start statement and its one page.
// Asserts: the read fails with SessionReadConflictError, or yields the bytes of one committed body, A or B, under a
// start record that names that body's revision and title as the database held them.
// ---------------------------------------------------------------------------------------------------------------

const ST13E_READS = [
	{ name: "past the title slot", from: 300, limited: false },
	{ name: "from 0 with a limit, as the cut-history read", from: 0, limited: true },
	{ name: "from 0", from: 0, limited: false },
] as const;
const ST13E_CASES = ["a: NULL tag, delete and re-create", "b: kept tag, parts changed in place"] as const;
const ST13E_SHAPES = ["another length", "another title"] as const;
const ST13E_WHEN = ["one page", "before the first page", "between pages", "between pages in every pass"] as const;
/** The first statement of a chunked read pass (`DialectQueries.readChunksStart`). */
const START = / AS first_part/;
/** The page statement of a chunked read (`DialectQueries.readParts`, `readPartsTo`). */
const PAGE = /start_offset >= .*ORDER BY start_offset$/s;
const KiB = 1024;
const TITLE_B = "A title set by the older build";

interface PartRow {
	id: number | string;
	start: number;
	content: string;
}

const sqlite = LEASE_BACKENDS.find(backend => backend.adapter === "sqlite")!;
for (const claims of CLAIMS) {
	describe(`ST13e (sqlite, claims ${claims ? "on" : "off"})`, () => {
		for (const kase of ST13E_CASES) {
			for (const shape of ST13E_SHAPES) {
				for (const when of ST13E_WHEN) {
					for (const read of ST13E_READS) {
						const arm = `sqlite, claims ${claims ? "on" : "off"}, ${kase.slice(0, 1)}, ${shape}, ${when}, ${read.name}`;
						it(
							`ST13e case ${kase}, ${shape}, ${when}: a conflict, or one committed body under its start record (${arm})`,
							async () => {
								await using db = await openLeaseDb(sqlite.adapter, sqlite.url ?? "");
								const peer = await db.open({ claims, lease: STILL });
								const id = nextId();
								const file = fileOf(db, id);
								const small = when === "one page";
								const longer = shape === "another length";
								// A, written by an S store: one part (small), or a seed part and three appended parts.
								const seed = transcript(id, small ? "a".repeat(400) : "seed");
								await peer.writeText(file, seed);
								const linesA = small
									? []
									: [
											padLine("p1", "a", 700 * KiB),
											padLine("p2", "c", 400 * KiB),
											padLine("p3", "a", 700 * KiB),
										];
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
								// B: differs in the second and the fourth part (small: in its one part); with another length,
								// its last part is longer, so every part keeps its start offset.
								const writtenB = small
									? [transcript(id, "b".repeat(longer ? 550 : 400))]
									: [
											seed,
											padLine("p1", "b", 700 * KiB),
											linesA[1]!,
											padLine("p3", "b", (longer ? 704 : 700) * KiB),
										];
								const partsB: PartRow[] = partsA.map((part, index) => ({ ...part, content: writtenB[index]! }));
								const textB = partsB.map(part => part.content).join("");
								const sizeA = Buffer.byteLength(textA);
								const sizeB = Buffer.byteLength(textB);
								const titleB = longer ? null : TITLE_B;
								if (textB === textA || (longer ? sizeB === sizeA : sizeB !== sizeA)) {
									throw new Error(`UNKNOWN: B is not ${shape} than A (A ${sizeA} bytes, B ${sizeB})`);
								}
								if (kase.startsWith("a")) {
									// The row as an older build wrote it: no write_id.
									await db.sql(`UPDATE ${db.table} SET write_id = NULL WHERE path = @1`, [file]);
								}
								const [row] = await db.sql(`SELECT mtime_ms FROM ${db.table} WHERE path = @1`, [file]);
								const mtime = Number(row?.mtime_ms);
								const put = async (version: "A" | "B"): Promise<void> => {
									const parts = version === "A" ? partsA : partsB;
									const size = version === "A" ? sizeA : sizeB;
									const title = version === "A" ? null : titleB;
									const source = title === null ? null : "user";
									const at = title === null ? null : "2026-12-29T00:00:00.000Z";
									if (kase.startsWith("a")) {
										// An older build's delete, then its create: a row with no write_id, parts at A's rowids.
										await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [file]);
										await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [file]);
										await db.sql(
											`INSERT INTO ${db.table} (path, content, mtime_ms, title, title_source, title_updated_at, byte_len) ` +
												"VALUES (@1, '', @2, @3, @4, @5, @6)",
											[file, mtime, title, source, at, size],
										);
										for (const part of parts) {
											await db.sql(
												`INSERT INTO ${db.table}_parts (rowid, path, start_offset, content) VALUES (@1, @2, @3, @4)`,
												[part.id, file, part.start, part.content],
											);
										}
									} else {
										// An older build's change in place: same rowids and offsets; the row's length and title, not its write_id.
										for (const part of parts) {
											await db.sql(
												`UPDATE ${db.table}_parts SET content = @1 WHERE path = @2 AND start_offset = @3`,
												[part.content, file, part.start],
											);
										}
										await db.sql(
											`UPDATE ${db.table} SET byte_len = @1, title = @2, title_source = @3, title_updated_at = @4 WHERE path = @5`,
											[size, title, source, at, file],
										);
									}
								};
								// Whether `error` says SQLite refused a write because a reader holds the file.
								const locked = (error: unknown): boolean =>
									/database is locked|SQLITE_BUSY/i.test(String(error));
								// The older build's write, in its own transaction, which lands whole or not at all. A put sent
								// while a check pass holds its read transaction (section 4.2) cannot commit: the pass's shared
								// lock makes every writer of the file wait, and Bun's SQLite runs this connection's statement
								// on this thread. Such a put writes nothing and is recorded as blocked.
								const putOrBlocked = async (version: "A" | "B"): Promise<boolean> => {
									try {
										await db.sql("BEGIN IMMEDIATE");
									} catch (error) {
										if (locked(error)) return false;
										throw error;
									}
									try {
										await put(version);
										await db.sql("COMMIT");
										return true;
									} catch (error) {
										await db.sql("ROLLBACK").catch(() => undefined);
										if (locked(error)) return false;
										throw error;
									}
								};
								const heldA = await held(db, file);
								if (heldA.title !== null) throw new Error("UNKNOWN: A has a title");
								let heldB: Held | undefined;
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
													const committed = await putOrBlocked(version);
													if (committed) landed++;
													puts.push(`${committed ? "" : "blocked "}${version}@${pass}.${page}`);
													if (committed && version === "B") {
														heldB ??= await held(db, file);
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
								const limit = read.limited ? sizeA - 100 : undefined;
								armed = true;
								const iterable =
									limit === undefined
										? reader.readChunks(file, read.from, "stored")
										: reader.readChunks(file, read.from, "stored", limit);
								let outcome = "yielded";
								let named: JournalRevision | undefined;
								let namedTitle: string | null | undefined;
								const got: Uint8Array[] = [];
								try {
									for await (const item of iterable) {
										if (item instanceof Uint8Array) got.push(item);
										else {
											named = item.journalRevision;
											namedTitle = item.title?.title ?? null;
										}
									}
								} catch (error) {
									outcome = error instanceof SessionReadConflictError ? "conflict" : `error: ${String(error)}`;
								}
								armed = false;
								if (landed === 0 || heldB === undefined)
									throw new Error("UNKNOWN: the older build wrote nothing");
								if (longer ? sameRevision(heldA.revision, heldB.revision) : heldB.title !== TITLE_B) {
									throw new Error(`UNKNOWN: B as held is not ${shape}: ${JSON.stringify({ heldA, heldB })}`);
								}
								if (small ? pages[0] !== 1 : (pages[0] ?? 0) < 2) {
									throw new Error(`UNKNOWN: the read's first pass ran ${pages[0]} pages`);
								}
								const window = (text: string): string =>
									Buffer.from(text).subarray(read.from, limit).toString("utf8");
								const text = Buffer.concat(got).toString("utf8");
								const bytes = text === window(textA) ? "A" : text === window(textB) ? "B" : "other";
								const under = (body: Held): boolean =>
									sameRevision(named, body.revision) && namedTitle === body.title;
								const verdict =
									outcome === "conflict" ||
									(outcome === "yielded" &&
										((bytes === "A" && under(heldA)) || (bytes === "B" && under(heldB))))
										? "consistent"
										: `${outcome}: ${bytes} bytes under ${JSON.stringify({ named, namedTitle })} (A ${JSON.stringify(heldA)}, B ${JSON.stringify(heldB)})`;
								console.log(
									`ST13e ${arm}: ${JSON.stringify({ outcome, bytes, named, namedTitle, pages, puts })}`,
								);
								expect(verdict).toBe("consistent");
							},
							TIMEOUT,
						);
					}
				}
			}
		}
	});
}

// ---------------------------------------------------------------------------------------------------------------
// ST15: SQLite, the busy file (finding 3 of the version-11 review). Another process appends to another session of the
// database file every 10 ms while a chunked read of a session of two pages runs, each of its pages, in every pass,
// sent 30 ms late: every pass the read takes without a read transaction sees the mark move. The read's end check then
// takes its second pass, which must read one state and give the read's body: a second pass that reads outside a read
// transaction sees the mark move as well, and a rule that fails such a pass fails every read of a busy file.
// Asserts: the read yields A's body; the read ran three passes (UNKNOWN otherwise: the first check pass saw no
// commit); the other process appended during the read and exited 0.
// ---------------------------------------------------------------------------------------------------------------

const BUSY_WRITER_PROCESS = path.join(import.meta.dir, "sql-session-busy-writer-process.ts");

/** Start the busy-file test's writer process on session `sessionId` at `file` of `db`; returns its stop. */
function startBusyWriter(db: LeaseDb, sessionId: string, file: string, everyMs: number): () => Promise<string> {
	const config = {
		dsn: db.dsn,
		table: db.table,
		leaseTable: db.leaseTable,
		lease: STILL,
		sessionId,
		path: file,
		header: transcript(sessionId, "busy"),
		everyMs,
	};
	const child = Bun.spawn([process.execPath, BUSY_WRITER_PROCESS, JSON.stringify(config)], {
		stdin: "pipe",
		stdout: "ignore",
		stderr: "pipe",
		env: process.env,
	});
	const stderr = new Response(child.stderr).text();
	let stopped: Promise<string> | undefined;
	const stop = async (): Promise<string> => {
		let killed = false;
		if (child.exitCode === null && child.signalCode === null) {
			child.stdin.end();
			const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
			if (!exited) {
				child.kill("SIGKILL");
				killed = true;
			}
		}
		const code = await child.exited;
		if (code === 0 && !killed) return "exited 0";
		return `exited ${code}${killed ? " when killed" : ""}: ${await stderr}`;
	};
	return () => {
		stopped ??= stop();
		return stopped;
	};
}

/** Lines session `file` of `db` holds, read on the fixture's own connection. */
async function storedLines(db: LeaseDb, file: string): Promise<number> {
	return ((await db.row(file))?.content.split("\n").length ?? 1) - 1;
}

describe("ST15 (sqlite)", () => {
	it(
		"ST15 a read of a busy file: its end check's second pass reads one state and gives the read's body (sqlite, claims on)",
		async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			const writer = await db.open({ lease: STILL });
			const id = nextId();
			const busyId = nextId();
			const file = fileOf(db, id);
			const busyFile = fileOf(db, busyId);
			const release = await writer.acquireSessionClaim?.(id, file);
			const seed = transcript(id, "seed");
			await writer.writeText(file, seed);
			const lines = [padLine("p1", "a", 700 * KiB), padLine("p2", "c", 400 * KiB), padLine("p3", "a", 700 * KiB)];
			const appending = writer.openWriter(file, { flags: "a" });
			for (const line of lines) await appending.append(line);
			await appending.close();
			await writer.drain();
			const body = [seed, ...lines].join("");
			const pages: number[] = [];
			let armed = false;
			const reader = await db.open({
				lease: STILL,
				wrap: client =>
					observed(client, async (query, send) => {
						if (armed && START.test(query)) pages.push(0);
						if (armed && PAGE.test(query)) {
							pages[pages.length - 1]!++;
							await Bun.sleep(30);
						}
						return send();
					}),
			});
			await reader.refresh();
			const stopBusyWriter = startBusyWriter(db, busyId, busyFile, 10);
			let outcome = "yielded";
			let text = "";
			let before = 0;
			let after = 0;
			let busyWriter: string;
			try {
				try {
					await until(async () => (await storedLines(db, busyFile)) > 2);
				} catch (err) {
					throw new Error(`UNKNOWN: the busy writer stored no append: it ${await stopBusyWriter()}`, {
						cause: err,
					});
				}
				before = await storedLines(db, busyFile);
				armed = true;
				const got: Uint8Array[] = [];
				try {
					for await (const item of reader.readChunks(file, 0, "stored")) {
						if (item instanceof Uint8Array) got.push(item);
					}
				} catch (error) {
					outcome = error instanceof SessionReadConflictError ? "conflict" : `error: ${String(error)}`;
				}
				armed = false;
				text = Buffer.concat(got).toString("utf8");
				after = await storedLines(db, busyFile);
			} finally {
				busyWriter = await stopBusyWriter();
			}
			release?.();
			console.log(`ST15: ${JSON.stringify({ outcome, pages, before, after, busyWriter, bytes: text.length })}`);
			if ((pages[0] ?? 0) < 2) throw new Error(`UNKNOWN: the read ran ${pages[0]} pages, not two or more`);
			if (pages.length < 3) throw new Error(`UNKNOWN: the read ran ${pages.length} passes: no second check pass`);
			expect({ outcome, body: text === body, appended: after > before, busyWriter }).toEqual({
				outcome: "yielded",
				body: true,
				appended: true,
				busyWriter: "exited 0",
			});
		},
		TIMEOUT,
	);
});
