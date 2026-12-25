/**
 * A whole rewrite of a session on PostgreSQL inserts only the bytes it
 * changes: the stored parts at the session's end whose bytes it leaves as
 * they are stay where they are, or move by an update of their offset when the
 * change before them shifted them, so PostgreSQL keeps their TOAST values. So
 * a header-only change of a session of 18 MiB, as a request-capture stop
 * makes (`SessionManager.stopRequestCapture` rewrites the session to add
 * `requestCaptureStop` to its header), inserts at most two part rows and
 * grows the parts' TOAST relation by about one part, through both full writes
 * (the spooled `writeLinesAtomic`, the string `writeTextAtomic`), also when
 * the change moves the kept parts further than some of them are long. A
 * rewrite that changes every part still inserts every part: the control that
 * shows the two counts see the inserts a rewrite makes. Another writer that
 * commits between the rewrite's read of the stored parts and its swap (an
 * append, or a rewrite of the same size) fails a streamed rewrite and makes
 * a string rewrite replace every part; each case checks that write ran. A reader
 * that started before such a rewrite and reads on after it gets one body or a
 * {@link SessionReadConflictError}, never a mix of the two.
 *
 * Runs when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway PostgreSQL database.
 */
import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { SessionReadConflictError, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { type LeaseDb, openLeaseDb, rejection } from "./sql-session-lease-fixture";
import { recordingClient } from "./sql-statement-recorder";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ID = "01a2b000-0000-7000-8000-000000000096";
const MiB = 1024 * 1024;
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const TIMEOUT = 120_000;
/** Pads of {@link PAD_CHARS} characters: with the header, a session of 18 MiB, 18 stored parts and a short last one. */
const PADS = 36;
const PAD_CHARS = MiB / 2;

/** `chars` characters of base64 of random bytes: text PostgreSQL's compression does not shrink. */
function noise(chars: number): string {
	return randomBytes(Math.ceil((chars * 3) / 4))
		.toString("base64")
		.slice(0, chars);
}

/** The session's header line, with `extra` fields. */
function header(extra: Record<string, unknown> = {}): string {
	return `${JSON.stringify({ type: "session", version: 3, id: ID, timestamp: TIMESTAMP, cwd: "/project", ...extra })}\n`;
}

/** Pad line `n`, its data `data`. */
function pad(n: number, data: string): string {
	return `${JSON.stringify({ type: "custom", customType: "pad", id: `p${n}`, parentId: null, timestamp: TIMESTAMP, data })}\n`;
}

/** `count` pad lines of fresh noise. */
function pads(count = PADS): string[] {
	return Array.from({ length: count }, (_, n) => pad(n, noise(PAD_CHARS)));
}

/** What one write cost the parts table. */
interface Cost {
	/** Part rows the store's statements inserted (`INSERT INTO <table>_parts`, one row each). */
	insertedParts: number;
	/** Bytes the parts table's TOAST relation grew by. */
	toastBytes: number;
}

/** A store whose statements are counted, and the session file it writes. */
interface Rig {
	readonly storage: SqlSessionStorage;
	readonly file: string;
	/** What `write` cost the parts table, measured until the store drained. */
	measure(write: () => Promise<unknown>): Promise<Cost>;
	/** Run `act` once, after the store's next read of a session's stored layout, before its next statement. */
	afterLayoutRead(act: () => Promise<void>): void;
}

async function toastSize(db: LeaseDb): Promise<number> {
	const [row] = await db.sql(
		"SELECT pg_relation_size(c.reltoastrelid) AS bytes FROM pg_class AS c WHERE c.oid = to_regclass(@1) AND c.reltoastrelid <> 0",
		[`${db.table}_parts`],
	);
	// No row: no TOAST relation found, which the cases' own check of the first write then reports.
	return row ? Number(row.bytes) : Number.NaN;
}

async function openRig(db: LeaseDb): Promise<Rig> {
	// The store's parts insert, whatever schema it names the table with.
	const partInsert = new RegExp(`^INSERT INTO (?:"[^"]+"\\.)?${db.table}_parts \\(`);
	let inserted = 0;
	let afterLayout: { act: () => Promise<void>; read: boolean } | undefined;
	const storage = await db.open({
		claims: false,
		wrap: client =>
			recordingClient(
				client,
				statement => {
					if (partInsert.test(statement.sql)) inserted++;
				},
				{
					before: sql => {
						if (!afterLayout) return undefined;
						if (!afterLayout.read) {
							afterLayout.read = sql.includes("AS content_len, b.start_offset");
							return undefined;
						}
						const { act } = afterLayout;
						afterLayout = undefined;
						return act();
					},
				},
			),
	});
	const file = path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
	return {
		storage,
		file,
		async measure(write) {
			const before = await toastSize(db);
			inserted = 0;
			await write();
			await storage.drain();
			return { insertedParts: inserted, toastBytes: (await toastSize(db)) - before };
		},
		afterLayoutRead(act) {
			afterLayout = { act, read: false };
		},
	};
}

/** The stored text of `file` and whether its parts tile `[0, byte_len)` with no gap or overlap. */
async function stored(db: LeaseDb, file: string): Promise<{ text: string | undefined; tiled: boolean }> {
	const parts = await db.sql(
		`SELECT start_offset, octet_length(convert_to(content, 'UTF8')) AS len FROM ${db.table}_parts ` +
			"WHERE path = @1 ORDER BY start_offset",
		[file],
	);
	const row = await db.row(file);
	let end = 0;
	for (const part of parts) {
		if (Number(part.start_offset) !== end) return { text: row?.content, tiled: false };
		end += Number(part.len);
	}
	return { text: row?.content, tiled: row !== undefined && end === row.byteLen };
}

/** A full write of `lines` through each of the store's two full writes. */
const WRITES = [
	{
		name: "writeLinesAtomic, streamed from its spool",
		write: (storage: SqlSessionStorage, file: string, lines: string[]) => storage.writeLinesAtomic(file, lines),
	},
	{
		name: "writeTextAtomic, one string",
		write: (storage: SqlSessionStorage, file: string, lines: string[]) =>
			storage.writeTextAtomic(file, lines.join("")),
	},
];

/**
 * Read `file` through `reader` from `fromByte`, run `rewrite` once the read
 * has yielded `afterBytes` bytes, and read on: the text read, or "conflict".
 */
async function readAcross(
	reader: SqlSessionStorage,
	file: string,
	fromByte: number,
	afterBytes: number,
	rewrite: () => Promise<unknown>,
): Promise<string> {
	const read: Uint8Array[] = [];
	let yielded = 0;
	let rewritten = false;
	try {
		for await (const chunk of reader.readChunks(file, fromByte)) {
			read.push(chunk);
			yielded += chunk.byteLength;
			if (!rewritten && yielded >= afterBytes) {
				rewritten = true;
				await rewrite();
			}
		}
	} catch (err) {
		if (rewritten && err instanceof SessionReadConflictError) return "conflict";
		throw err;
	}
	if (!rewritten) throw new Error(`the read ended after ${yielded} bytes, before the rewrite`);
	return Buffer.concat(read).toString("utf8");
}

/** The text of `lines` from byte `fromByte` on. */
function textFrom(lines: string[], fromByte: number): string {
	return Buffer.from(lines.join("")).subarray(fromByte).toString("utf8");
}

describe.skipIf(!URL_ENV)("a whole rewrite of a PostgreSQL session keeps the parts it leaves as they are", () => {
	for (const { name, write } of WRITES) {
		it(
			`inserts at most two parts for a header-only change of a session of 18 MiB (${name})`,
			async () => {
				// If this regresses, every request-capture stop or destination pin, and every other whole rewrite that
				// changes only a session's header, inserts the whole transcript again: new TOAST data, its WAL, and a
				// dead copy as large, on a disk that does not shrink.
				await using db = await openLeaseDb("postgres", URL_ENV ?? "");
				const rig = await openRig(db);
				const body = pads();
				const first = await rig.measure(() => write(rig.storage, rig.file, [header(), ...body]));
				const after = [header({ requestCaptureStop: "credential-match" }), ...body];

				const rewrite = await rig.measure(() => write(rig.storage, rig.file, after));

				const reader = await db.open({ claims: false });
				const layout = await stored(db, rig.file);
				expect({
					// The instruments see a whole write: it inserts every part, and they grow the TOAST relation.
					firstInsertedEveryPart: first.insertedParts >= 18,
					firstGrewToast: first.toastBytes >= 16 * MiB,
					storedExact: layout.text === after.join(""),
					tiled: layout.tiled,
					readExact: (await reader.readText(rig.file)) === after.join(""),
				}).toEqual({
					firstInsertedEveryPart: true,
					firstGrewToast: true,
					storedExact: true,
					tiled: true,
					readExact: true,
				});
				// A failure shows what the rewrite cost.
				expect({
					insertedParts: rewrite.insertedParts <= 2 ? "at most 2" : rewrite.insertedParts,
					toastGrowth:
						rewrite.toastBytes <= 3 * MiB ? "at most 3 MiB" : `${(rewrite.toastBytes / MiB).toFixed(2)} MiB`,
				}).toEqual({ insertedParts: "at most 2", toastGrowth: "at most 3 MiB" });
			},
			TIMEOUT,
		);

		it(
			`still inserts every part when every part changes (${name})`,
			async () => {
				// The control: a rewrite that can keep no part inserts every part, as before, and the counts above see it.
				await using db = await openLeaseDb("postgres", URL_ENV ?? "");
				const rig = await openRig(db);
				await rig.measure(() => write(rig.storage, rig.file, [header(), ...pads()]));
				const after = [header(), ...pads()];

				const rewrite = await rig.measure(() => write(rig.storage, rig.file, after));

				const layout = await stored(db, rig.file);
				expect({
					storedExact: layout.text === after.join(""),
					tiled: layout.tiled,
					insertedParts: rewrite.insertedParts >= 18 ? "at least 18" : rewrite.insertedParts,
					toastGrowth:
						rewrite.toastBytes >= 16 * MiB ? "at least 16 MiB" : `${(rewrite.toastBytes / MiB).toFixed(2)} MiB`,
				}).toEqual({
					storedExact: true,
					tiled: true,
					insertedParts: "at least 18",
					toastGrowth: "at least 16 MiB",
				});
			},
			TIMEOUT,
		);
	}

	it(
		"keeps the parts after a header change that moves them further than they are long",
		async () => {
			// If this regresses, a header change that grows the header by more than the lines appended since the
			// session's last whole write inserts the whole session again, or fails on a part moved onto another's start.
			await using db = await openLeaseDb("postgres", URL_ENV ?? "");
			const rig = await openRig(db);
			const body = pads(8);
			await rig.measure(() => rig.storage.writeLinesAtomic(rig.file, [header(), ...body]));
			// Lines of 64 bytes, each appended and stored alone: a part of its own.
			const appended = Array.from({ length: 40 }, (_, n) => {
				const short = JSON.stringify({
					type: "custom",
					customType: "short",
					id: `s${String(n).padStart(2, "0")}`,
					data: "",
				});
				return `${short.slice(0, -2)}${"x".repeat(63 - short.length)}"}\n`;
			});
			const writer = rig.storage.openWriter(rig.file);
			for (const line of appended) {
				await writer.append(line);
				await rig.storage.drain();
			}
			await writer.close();
			// A header 320 bytes longer: moved by it, each short part would land on the start of the fifth after it.
			const grown = (destination: string) => header({ requestCaptureDestination: `/captures/${destination}` });
			const destination = "d".repeat(320 - (Buffer.byteLength(grown("")) - Buffer.byteLength(header())));
			const after = [grown(destination), ...body, ...appended];
			const shorter = await db.sql(
				`SELECT count(*) AS parts FROM ${db.table}_parts WHERE path = @1 AND octet_length(content) = 64`,
				[rig.file],
			);

			const rewrite = await rig.measure(() => rig.storage.writeLinesAtomic(rig.file, after));

			const layout = await stored(db, rig.file);
			const reader = await db.open({ claims: false });
			expect({
				// The case's premise: 40 parts of 64 bytes after the header, which grows by five of them.
				shortParts: Number(shorter[0]?.parts),
				shift: Buffer.byteLength(after[0] ?? "") - Buffer.byteLength(header()),
				storedExact: layout.text === after.join(""),
				tiled: layout.tiled,
				readExact: (await reader.readText(rig.file)) === after.join(""),
				insertedParts: rewrite.insertedParts <= 2 ? "at most 2" : rewrite.insertedParts,
			}).toEqual({
				shortParts: 40,
				shift: 320,
				storedExact: true,
				tiled: true,
				readExact: true,
				insertedParts: "at most 2",
			});
		},
		TIMEOUT,
	);

	it(
		"fails a streamed rewrite when another writer appended after it read the layout, and keeps that writer's body",
		async () => {
			// If this regresses, a streamed rewrite that staged only the bytes before the parts it keeps swaps them in
			// around a part another writer appended meanwhile: a body that is neither writer's.
			await using db = await openLeaseDb("postgres", URL_ENV ?? "");
			const rig = await openRig(db);
			const before = [header(), ...pads(8)];
			await rig.storage.writeLinesAtomic(rig.file, before);
			const other = await db.open({ claims: false });
			const appended = `${JSON.stringify({ type: "custom", customType: "other", id: "o1", data: "appended" })}\n`;
			// Whether the other writer's append committed before the rewrite's swap: the race the case is about ran.
			let competed = false;
			rig.afterLayoutRead(async () => {
				const writer = other.openWriter(rig.file);
				await writer.append(appended);
				await writer.close();
				await other.drain();
				competed = (await db.row(rig.file))?.content === before.join("") + appended;
			});

			const error = await rejection(
				rig.storage.writeLinesAtomic(rig.file, [
					header({ requestCaptureStop: "credential-match" }),
					...before.slice(1),
				]),
			);

			const layout = await stored(db, rig.file);
			expect({
				competed,
				conflict: error instanceof SessionWriteConflictError,
				storedOthers: layout.text === before.join("") + appended,
				tiled: layout.tiled,
			}).toEqual({ competed: true, conflict: true, storedOthers: true, tiled: true });
		},
		TIMEOUT,
	);

	it(
		"replaces every part in a string rewrite when another writer changed kept parts after it read the layout",
		async () => {
			// If this regresses, a rewrite from one string keeps parts another writer rewrote meanwhile, which the size
			// does not show (the other body has the same length): a body that is neither writer's. It replaces the
			// session whole instead, as before.
			await using db = await openLeaseDb("postgres", URL_ENV ?? "");
			const rig = await openRig(db);
			const body = pads(8);
			const before = [header(), ...body];
			await rig.storage.writeTextAtomic(rig.file, before.join(""));
			const other = await db.open({ claims: false });
			// The other writer's body: pad 4 (the session's 3rd part) changed, every length kept.
			const rival = [header(), ...body.slice(0, 4), pad(4, noise(PAD_CHARS)), ...body.slice(5)];
			// Whether the other writer's rewrite committed, at the same size, before this rewrite's swap.
			let competed = false;
			rig.afterLayoutRead(async () => {
				await other.writeTextAtomic(rig.file, rival.join(""));
				await other.drain();
				const row = await db.row(rig.file);
				competed = row?.content === rival.join("") && row.byteLen === Buffer.byteLength(before.join(""));
			});
			const after = [header({ requestCaptureStop: "credential-match" }), ...body];

			const rewrite = await rig.measure(() => rig.storage.writeTextAtomic(rig.file, after.join("")));

			const layout = await stored(db, rig.file);
			expect({
				competed,
				storedExact: layout.text === after.join(""),
				tiled: layout.tiled,
				insertedParts: rewrite.insertedParts >= 5 ? "every part" : rewrite.insertedParts,
			}).toEqual({ competed: true, storedExact: true, tiled: true, insertedParts: "every part" });
		},
		TIMEOUT,
	);

	it(
		"fails a read that fetched a changed part before a rewrite that keeps every length, and reads on after it",
		async () => {
			// If this regresses (a rewrite keeps a part before a change, which a read anchored there still finds), a
			// read that fetched the old bytes of one changed part before the rewrite landed fetches the new bytes of
			// a later changed part after it: a transcript that is neither body.
			await using db = await openLeaseDb("postgres", URL_ENV ?? "");
			const rig = await openRig(db);
			const body = pads();
			const before = [header(), ...body];
			await rig.measure(() => rig.storage.writeLinesAtomic(rig.file, before));
			// Pads 8 and 24 lie in the session's 5th and 13th parts; the change keeps every length, so nothing moves.
			const after = [
				header(),
				...body.slice(0, 8),
				pad(8, noise(PAD_CHARS)),
				...body.slice(9, 24),
				pad(24, noise(PAD_CHARS)),
				...body.slice(25),
			];
			// The read starts in the 3rd part; at 2.5 MiB it has fetched the 5th, from its second page.
			const fromByte = 2 * MiB + 1000;
			const reader = await db.open({ claims: false });
			let rewrite: Cost | undefined;

			const read = await readAcross(reader, rig.file, fromByte, 2.5 * MiB, async () => {
				rewrite = await rig.measure(() => rig.storage.writeLinesAtomic(rig.file, after));
			});

			expect({
				// The rewrite kept the parts after the last change: the case reads across a rewrite that keeps parts.
				keptParts: (rewrite?.insertedParts ?? 0) < 18,
				oneBodyOrConflict: [textFrom(before, fromByte), textFrom(after, fromByte), "conflict"].includes(read),
			}).toEqual({ keptParts: true, oneBodyOrConflict: true });
		},
		TIMEOUT,
	);

	it(
		"fails a read anchored in the kept parts when the change before them moved them",
		async () => {
			// If this regresses, a reader inside the kept parts reads on at the offsets it started from, which after a
			// header change hold other bytes: a body cut at the wrong place.
			await using db = await openLeaseDb("postgres", URL_ENV ?? "");
			const rig = await openRig(db);
			const body = pads();
			const before = [header(), ...body];
			await rig.measure(() => rig.storage.writeLinesAtomic(rig.file, before));
			const after = [header({ requestCaptureStop: "credential-match" }), ...body];
			const fromByte = 12 * MiB + 1000;
			const reader = await db.open({ claims: false });
			let rewrite: Cost | undefined;

			const read = await readAcross(reader, rig.file, fromByte, 1, async () => {
				rewrite = await rig.measure(() => rig.storage.writeLinesAtomic(rig.file, after));
			});

			expect({
				keptParts: (rewrite?.insertedParts ?? 0) <= 2,
				oneBodyOrConflict: [textFrom(before, fromByte), textFrom(after, fromByte), "conflict"].includes(read),
			}).toEqual({ keptParts: true, oneBodyOrConflict: true });
		},
		TIMEOUT,
	);

	it(
		"reads on in the kept parts when the change before them kept every length",
		async () => {
			// If this regresses, a reader inside parts that no rewrite changed fails for a change it never reads.
			await using db = await openLeaseDb("postgres", URL_ENV ?? "");
			const rig = await openRig(db);
			const body = pads();
			const before = [header(), ...body];
			await rig.measure(() => rig.storage.writeLinesAtomic(rig.file, before));
			// Pad 4 lies in the session's 3rd part; the reader starts in the 13th.
			const after = [header(), ...body.slice(0, 4), pad(4, noise(PAD_CHARS)), ...body.slice(5)];
			const fromByte = 12 * MiB + 1000;
			const reader = await db.open({ claims: false });
			let rewrite: Cost | undefined;

			const read = await readAcross(reader, rig.file, fromByte, 1, async () => {
				rewrite = await rig.measure(() => rig.storage.writeLinesAtomic(rig.file, after));
			});

			expect({
				keptParts: (rewrite?.insertedParts ?? 0) < 18,
				sameBytesFromThere: textFrom(before, fromByte) === textFrom(after, fromByte),
				readExact: read === textFrom(after, fromByte),
			}).toEqual({ keptParts: true, sameBytesFromThere: true, readExact: true });
		},
		TIMEOUT,
	);
});
