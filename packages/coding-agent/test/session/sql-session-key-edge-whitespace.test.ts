/**
 * Keys with white space at an edge, on every SQL engine: MySQL's and MariaDB's `utf8mb4_bin` is a PAD SPACE
 * collation, under which `pad` and `pad ` are one lease row, one id row and one session row, so the store refuses a
 * session id or a path that starts or ends with white space (JavaScript's `\s`) on every engine, before it reads,
 * sends or opens anything: a claim of such an id, each write to such a path or under such a lease id (the id a
 * session file's name gives), and the id row of a header that names such an id, which gets none. Each case ends with
 * its control, the same id or path without the white space, which works.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	hasEdgeWhitespace,
	SessionKeyWhitespaceError,
	SessionLeaseLostError,
	sessionIdRowKey,
	WHITESPACE_CODE_POINTS,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	DB_NOW,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	rejection,
	transcript,
	until,
} from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

const EDGES = [
	{ edge: "leading", pad: (key: string) => ` ${key}` },
	{ edge: "trailing", pad: (key: string) => `${key} ` },
] as const;

/** The store's insert of a blob row (its start-up probes insert nothing and send no `VALUES`). */
const BLOB_INSERT = /^INSERT INTO \S*_blobs \([^)]*\) VALUES/;
/** How many times the blob tier tries one blob's write before it keeps the blob queued for the next write. */
const BLOB_WRITE_ATTEMPTS = 3;

/** The path of session `id`'s file, named as the store names one: the lease id is the name's id. */
function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

/** The refusal `error` is, as a plain record to compare whole. */
function refusal(error: unknown): { name: string; kind?: string; key?: string } {
	if (!(error instanceof SessionKeyWhitespaceError)) return { name: String(error) };
	return { name: error.name, kind: error.kind, key: error.key };
}

/** The error `run` throws, or `undefined`. */
function thrown(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	return undefined;
}

/** The id rows of `file`. */
async function idRows(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [file])).map(row =>
		String(row.session_id),
	);
}

/** Whether another store can take `id`'s claim at `file` now: nothing holds it. */
async function claimable(db: LeaseDb, id: string, file: string): Promise<boolean> {
	const other = await db.open();
	const release = await other.acquireSessionClaim?.(id, file, { waitMs: 0 });
	release?.();
	await other.drain();
	return typeof release === "function";
}

/** Two appends of `text` to `file` by one writer, the first ending inside the header line, before `"timestamp"`. */
async function splitAppend(storage: SqlSessionStorage, file: string, text: string): Promise<void> {
	const cut = text.indexOf('"timestamp"');
	if (cut <= 0) throw new Error("the transcript's header names no timestamp");
	const writer = storage.openWriter(file);
	try {
		await writer.append(text.slice(0, cut));
		await storage.drain();
		await writer.append(text.slice(cut));
	} finally {
		await writer.close();
	}
	await storage.drain();
}

/** A writer's append of `text` to `file`, to its close. */
async function append(storage: SqlSessionStorage, file: string, text: string): Promise<void> {
	const writer = storage.openWriter(file);
	try {
		await writer.append(text);
	} finally {
		await writer.close();
	}
}

describe("the edge white space rule", () => {
	it("names the code points JavaScript's \\s matches, all of them", () => {
		const matching: number[] = [];
		for (let code = 0; code <= 0x10ffff; code++) {
			if (code >= 0xd800 && code <= 0xdfff) continue;
			if (/\s/.test(String.fromCodePoint(code))) matching.push(code);
		}
		expect([...WHITESPACE_CODE_POINTS].sort((a, b) => a - b)).toEqual(matching);
	});

	it("reads white space at either edge only", () => {
		expect(
			[" a", "a ", "\ta", "a\u3000", "\ufeffa", "a\u2028", "a b", "a", "", "a\u0085", "\u180ea"].map(key => [
				key,
				hasEdgeWhitespace(key),
				sessionIdRowKey(key) !== undefined,
			]),
		).toEqual([
			[" a", true, false],
			["a ", true, false],
			["\ta", true, false],
			["a\u3000", true, false],
			["\ufeffa", true, false],
			["a\u2028", true, false],
			["a b", false, true],
			["a", false, true],
			["", false, false],
			["a\u0085", false, true],
			["\u180ea", false, true],
		]);
	});
});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage keys with white space at an edge (${adapter})`, () => {
		for (const { edge, pad } of EDGES) {
			it(`refuses a claimSession of a session id with ${edge} white space, and claims nothing`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const id = crypto.randomUUID();
				const file = sessionFile(db, id);
				let thrown: unknown;
				try {
					storage.claimSession?.(pad(id), file);
				} catch (error) {
					thrown = error;
				}
				expect(refusal(thrown)).toEqual({ name: "SessionKeyWhitespaceError", kind: "session id", key: pad(id) });
				await storage.drain();
				if (adapter !== "sqlite") expect([await db.leases(id), await db.leases(pad(id))]).toEqual([[], []]);
				expect(await claimable(db, id, file)).toBe(true);
				// Control: the same id without the white space.
				const release = storage.claimSession?.(id, file);
				expect(typeof release).toBe("function");
				release?.();
			}, 60_000);

			it(`refuses an acquireSessionClaim of a session id with ${edge} white space, and claims nothing`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const id = crypto.randomUUID();
				const file = sessionFile(db, id);
				expect(refusal(await rejection(Promise.resolve(storage.acquireSessionClaim?.(pad(id), file))))).toEqual({
					name: "SessionKeyWhitespaceError",
					kind: "session id",
					key: pad(id),
				});
				if (adapter !== "sqlite") expect([await db.leases(id), await db.leases(pad(id))]).toEqual([[], []]);
				expect(await claimable(db, id, file)).toBe(true);
				// Control: the same id without the white space is claimed, and its lease row written.
				const release = await storage.acquireSessionClaim?.(id, file);
				expect(typeof release).toBe("function");
				if (adapter !== "sqlite") expect((await db.leases(id)).length).toBe(1);
				release?.();
			}, 60_000);

			it(`refuses a write and an append to a path with ${edge} white space, and stores nothing`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ claims: false });
				const id = crypto.randomUUID();
				const file = sessionFile(db, id);
				const padded = pad(file);
				const expected = { name: "SessionKeyWhitespaceError", kind: "path", key: padded };
				expect(refusal(await rejection(storage.writeText(padded, transcript(id, "written"))))).toEqual(expected);
				expect(refusal(await rejection(append(storage, padded, transcript(id, "appended"))))).toEqual(expected);
				expect(await db.paths()).toEqual([]);
				// Control: the same path without the white space.
				await storage.writeText(file, transcript(id, "written"));
				expect(await db.paths()).toEqual([file]);
			}, 60_000);

			it(`refuses a write under a lease id with ${edge} white space, and stores nothing`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ claims: false });
				const id = crypto.randomUUID();
				const file = sessionFile(db, pad(id));
				expect(refusal(await rejection(storage.writeText(file, transcript(id, "written"))))).toEqual({
					name: "SessionKeyWhitespaceError",
					kind: "session id",
					key: pad(id),
				});
				expect(await db.paths()).toEqual([]);
				// Control: the file named for the same id without the white space.
				await storage.writeText(sessionFile(db, id), transcript(id, "written"));
				expect(await db.paths()).toEqual([sessionFile(db, id)]);
			}, 60_000);

			it(`refuses each write of a path with ${edge} white space before it sends anything`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sent: SentStatement[] = [];
				let recording = false;
				const storage = await db.open({
					claims: false,
					wrap: client => recordingClient(client, sent, { recording: () => recording }),
				});
				const id = crypto.randomUUID();
				const file = sessionFile(db, id);
				const text = transcript(id, "written");
				await storage.writeText(file, text);
				await storage.drain();
				const padded = pad(file);
				const title = { title: "t", source: "user" as const, updatedAt: "2026-11-17T00:00:01.000Z" };
				recording = true;
				const refusals = [
					await rejection(storage.writeText(padded, text)),
					await rejection(storage.writeTextAtomic(padded, text)),
					await rejection(storage.writeTextAtomic(padded, text, { expectedSize: null })),
					await rejection(storage.writeLinesAtomic(padded, [text])),
					thrown(() => storage.writeTextSync(padded, text)),
					thrown(() => storage.writeLinesSync(padded, [text])),
					thrown(() => storage.openWriter(padded)),
					await rejection(storage.updateSessionTitle(padded, title)),
					await rejection(storage.rename(padded, padded)),
					await rejection(storage.rename(file, padded)),
					await rejection(storage.renameNoReplace(padded, file)),
					await rejection(storage.unlink(padded)),
					await rejection(storage.deleteSessionWithArtifacts(padded)),
					await rejection(storage.blobTier.reference(padded, ["0".repeat(64)])),
					await rejection(Promise.resolve(storage.blobTier.backfillReferences?.(padded, []))),
				];
				recording = false;
				const expected = { name: "SessionKeyWhitespaceError", kind: "path", key: padded };
				expect({ refusals: refusals.map(refusal), sent: sent.map(statement => statement.sql) }).toEqual({
					refusals: refusals.map(() => expected),
					sent: [],
				});
				// Control: the path without the white space is the one stored, as written.
				expect({ paths: await db.paths(), content: (await db.row(file))?.content }).toEqual({
					paths: [file],
					content: text,
				});
			}, 60_000);

			it(`refuses a blob reference from a path with ${edge} white space before it tries a queued blob again`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sent: SentStatement[] = [];
				let recording = false;
				let refusingBlobs = true;
				let blobTries = 0;
				const storage = await db.open({
					claims: false,
					wrap: client =>
						recordingClient(client, sent, {
							recording: () => recording,
							before: sql => {
								if (!refusingBlobs || !BLOB_INSERT.test(sql)) return undefined;
								blobTries++;
								return Promise.reject(new Error("blob write refused (injected)"));
							},
						}),
				});
				const id = crypto.randomUUID();
				const file = sessionFile(db, id);
				await storage.writeText(file, transcript(id, "written"));
				await storage.drain();
				// A blob whose every write failed stays queued: the next write naming it tries it again.
				const data = Buffer.from(`a blob of ${id}`);
				const hash = new Bun.SHA256().update(data).digest("hex");
				storage.blobTier.store(hash, data, "image/png");
				await until(() => blobTries >= BLOB_WRITE_ATTEMPTS, 10_000, { what: "the blob's writes to fail" });
				refusingBlobs = false;
				const padded = pad(file);
				recording = true;
				const refused = await rejection(storage.blobTier.reference(padded, [hash]));
				recording = false;
				expect({ refused: refusal(refused), sent: sent.map(statement => statement.sql) }).toEqual({
					refused: { name: "SessionKeyWhitespaceError", kind: "path", key: padded },
					sent: [],
				});
				// Control: a reference from the path without the white space writes the queued blob and its reference.
				await storage.blobTier.reference(file, [hash]);
				const blobs = await db.sql(`SELECT sha256 FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
				const refs = await db.sql(`SELECT path FROM ${db.table}_refs WHERE sha256 = @1`, [hash]);
				expect({ blobs: blobs.map(row => row.sha256), refs: refs.map(row => row.path) }).toEqual({
					blobs: [hash],
					refs: [file],
				});
			}, 60_000);

			it(`gives no id row to a file whose header names an id with ${edge} white space`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ claims: false });
				const id = crypto.randomUUID();
				// A full write, and an append from offset 0 (on PostgreSQL the append statement applies the rule).
				const written = sessionFile(db, crypto.randomUUID());
				const appended = sessionFile(db, crypto.randomUUID());
				await storage.writeText(written, transcript(pad(id), "written"));
				await append(storage, appended, transcript(pad(id), "appended"));
				expect({
					rows: [await idRows(db, written), await idRows(db, appended)],
					byPaddedId: await storage.findPathsById(pad(id)),
					byId: await storage.findPathsById(id),
					stored: (await db.paths()).length,
				}).toEqual({ rows: [[], []], byPaddedId: [], byId: [], stored: 2 });
				// Control: headers naming the same id without the white space get their rows.
				const clean = sessionFile(db, crypto.randomUUID());
				const cleanAppended = sessionFile(db, crypto.randomUUID());
				await storage.writeText(clean, transcript(id, "written"));
				await append(storage, cleanAppended, transcript(id, "appended"));
				expect({
					rows: [await idRows(db, clean), await idRows(db, cleanAppended)],
					byId: (await storage.findPathsById(id))?.map(entry => entry.path).sort(),
				}).toEqual({ rows: [[id], [id]], byId: [clean, cleanAppended].sort() });
			}, 60_000);

			// An append whose first part ends inside the header: the id is read when a later append completes the line
			// (on PostgreSQL inside the append statement), and the rule applies there too.
			it(`gives no id row to a header that names an id with ${edge} white space across two appends`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ claims: false });
				const id = crypto.randomUUID();
				const padded = sessionFile(db, crypto.randomUUID());
				await splitAppend(storage, padded, transcript(pad(id), "appended"));
				expect({ rows: await idRows(db, padded), stored: (await db.row(padded))?.content }).toEqual({
					rows: [],
					stored: transcript(pad(id), "appended"),
				});
				// Control: the same two appends of a header naming the id without the white space give it its row.
				const clean = sessionFile(db, crypto.randomUUID());
				await splitAppend(storage, clean, transcript(id, "appended"));
				expect(await idRows(db, clean)).toEqual([id]);
			}, 60_000);
		}

		// A delete of a session with its artifacts takes every row under the session's directory, one an older build
		// stored under a key that ends in white space among them: such a key is a row the delete found there, and
		// every key MySQL's PAD SPACE finds equal to it is under the directory too. A key named so is still refused.
		for (const artifact of ["a ", "a"]) {
			it(`deletes a session with an artifact stored under ${JSON.stringify(artifact)}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ claims: false });
				const id = crypto.randomUUID();
				const file = sessionFile(db, id);
				await storage.writeText(file, transcript(id, "written"));
				await storage.drain();
				const stored = `${file.slice(0, -".jsonl".length)}/${artifact}`;
				await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
					stored,
					"b",
					1,
					1,
				]);
				expect((await db.paths()).sort()).toEqual([file, stored].sort());
				await (await db.open({ claims: false })).deleteSessionWithArtifacts(file);
				expect(await db.paths()).toEqual([]);
			}, 60_000);
		}

		// Each session file such a delete takes under the directory is fenced by its lease id, whatever that id is: an
		// older build may have claimed an id with white space at an edge, and its writer may hold that lease still.
		// SQLite keeps no lease rows: its writers are kept out by the file's own lock.
		for (const { edge, pad } of EDGES) {
			for (const live of [true, false]) {
				const what = live ? "refuses" : "control: runs";
				const lease = live ? "another holder's live lease" : "no lease";
				it.skipIf(adapter === "sqlite")(
					`${what} a delete of a directory holding a session file of an id with ${edge} white space under ${lease}`,
					async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						const storage = await db.open();
						// The parent's name holds no session id, so no lease of its own is checked.
						const parent = path.join(db.dir.path(), "sessions", "-project-", "parent.jsonl");
						const leaseId = pad(crypto.randomUUID());
						const child = path.join(
							parent.slice(0, -".jsonl".length),
							`2026-11-17T00-00-00-000Z_${leaseId}.jsonl`,
						);
						await storage.writeText(parent, transcript(crypto.randomUUID(), "written"));
						await storage.drain();
						await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
							child,
							"b",
							1,
							1,
						]);
						if (live) {
							await db.sql(
								`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
									`VALUES (@1, 'another holder', 'elsewhere', 1, ${DB_NOW[adapter]}, ${DB_NOW[adapter]})`,
								[leaseId],
							);
						}
						const deleting = storage.deleteSessionWithArtifacts(parent);
						if (!live) {
							await deleting;
							expect(await db.paths()).toEqual([]);
							return;
						}
						const refused = await rejection(deleting);
						expect({
							name: (refused as Error).name,
							path: refused instanceof SessionLeaseLostError ? refused.path : undefined,
							sessionId: refused instanceof SessionLeaseLostError ? refused.sessionId : undefined,
							kept: (await db.paths()).sort(),
						}).toEqual({
							name: "SessionLeaseLostError",
							path: child,
							sessionId: leaseId,
							kept: [child, parent].sort(),
						});
					},
					60_000,
				);
			}
		}

		// A session file another store commits under the directory after the delete listed it is fenced by its lease
		// id too: the attempt whose lock takes it changes nothing, and the next one checks its lease, whatever that id
		// is, rather than refuse the key it found under the directory. That check refuses before its lock where another
		// process holds the lease, and otherwise takes the lock again and deletes.
		const LOCK_UNDER = /^SELECT path FROM \S+ WHERE path IN \(.*\) OR \(.*\) ORDER BY path FOR UPDATE$/s;
		for (const { edge, pad } of EDGES) {
			for (const live of [true, false]) {
				const what = live ? "refuses" : "control: runs";
				const lease = live ? "another holder's live lease" : "no lease";
				it.skipIf(adapter === "sqlite")(
					`${what} a delete of a directory that gains a session file of an id with ${edge} white space under ${lease} after its listing`,
					async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						const parent = path.join(db.dir.path(), "sessions", "-project-", "parent.jsonl");
						const leaseId = pad(crypto.randomUUID());
						const child = path.join(
							parent.slice(0, -".jsonl".length),
							`2026-11-17T00-00-00-000Z_${leaseId}.jsonl`,
						);
						let deleting = false;
						let locks = 0;
						const storage = await db.open({
							wrap: client =>
								recordingClient(client, [], {
									before: sql => {
										if (!deleting || !LOCK_UNDER.test(sql) || locks++ > 0) return undefined;
										return db
											.sql(
												`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`,
												[child, "b", 1, 1],
											)
											.then(() => undefined);
									},
								}),
						});
						await storage.writeText(parent, transcript(crypto.randomUUID(), "written"));
						await storage.drain();
						if (live) {
							await db.sql(
								`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
									`VALUES (@1, 'another holder', 'elsewhere', 1, ${DB_NOW[adapter]}, ${DB_NOW[adapter]})`,
								[leaseId],
							);
						}
						deleting = true;
						const outcome = await storage.deleteSessionWithArtifacts(parent).then(
							() => undefined,
							(error: unknown) => error,
						);
						expect({
							locks,
							name: outcome instanceof Error ? outcome.name : undefined,
							path: outcome instanceof SessionLeaseLostError ? outcome.path : undefined,
							sessionId: outcome instanceof SessionLeaseLostError ? outcome.sessionId : undefined,
							kept: (await db.paths()).sort(),
						}).toEqual(
							live
								? {
										locks: 1,
										name: "SessionLeaseLostError",
										path: child,
										sessionId: leaseId,
										kept: [child, parent].sort(),
									}
								: { locks: 2, name: undefined, path: undefined, sessionId: undefined, kept: [] },
						);
					},
					60_000,
				);
			}
		}
	});
}
