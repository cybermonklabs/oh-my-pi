import { describe, expect, it } from "bun:test";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

/**
 * The numbers an append lands by, as a client answers them: the grown size SQLite's append returns, the size MySQL's
 * reads under the row lock, and PostgreSQL's answers of whether its statement applied the id row rule. Each is a
 * number or a flag the store took on trust: a row left out made an append skip the id row rule, a flag answered
 * false did the same, and a size one byte short put an append batch's part over a byte the file already held, so
 * every later read of the session refused. Each is now refused, and the append rolls back with nothing written.
 */

const id = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e81";
const otherId = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e82";
const file = `/sessions/landing/${id}.jsonl`;
const otherFile = `/sessions/landing/${otherId}.jsonl`;
const base = transcript(id, "journal one");
const otherBase = transcript(otherId, "journal two");
/** The store's part size on SQLite, MySQL and MariaDB (PART_BYTES in sql-session-storage.ts). */
const PART_BYTES = 1024 * 1024;
/** One line of about 1.5 MiB: two parts, the second placed past the first. */
const long = `${JSON.stringify({ type: "message", id: "aa", message: { role: "user", content: "x".repeat(PART_BYTES + PART_BYTES / 2) } })}\n`;
const longBytes = Buffer.byteLength(long);

const ELSEWHERE = "a client's size of a file puts an append where the file's bytes do not end";
const NOT_A_FLAG = "a client's row holds no true or false where the statement projects one";
const DISAGREE = "a client's answers of an append's id row rule disagree";
const NO_ROW = "an append found no row of";

type Row = Record<string, unknown>;

function clientWithRows(client: SqlSessionStorageClient, alter: (query: string, rows: Row[]) => Row[]) {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const result = await executor.unsafe(query, values);
			return alter(query, result as unknown as Row[]) as unknown as typeof result;
		},
	});
	return {
		options: client.options,
		unsafe: wrap(client).unsafe,
		transaction: callback => client.transaction(handle => callback(wrap(handle))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	} satisfies SqlSessionStorageClient;
}

async function appendText(storage: SqlSessionStorage, path: string, text: string) {
	const writer = storage.openWriter(path);
	await writer.append(text);
	await writer.close();
	await storage.drain();
}

const outcome = <T>(run: Promise<T>) =>
	run.then(
		value => ({ value }),
		(error: unknown) => ({ refused: String(error) }),
	);

/** A whole number answered one byte off, in the type the driver gave it. */
const shifted = (value: unknown, by: number) =>
	typeof value === "string"
		? String(Number(value) + by)
		: typeof value === "bigint"
			? value + BigInt(by)
			: Number(value) + by;

/** SQLite's grown size: the append's first statement, which grows the row and returns its `byte_len`. */
const GROWN = (query: string) => query.startsWith("INSERT INTO") && query.includes("RETURNING byte_len");
/** The size read under the row's lock (MySQL's, after the append grew the row). */
const LOCKED = (query: string) => query.startsWith("SELECT byte_len FROM") && query.endsWith("FOR UPDATE");
/** The prefix the id row rule reads. */
const PREFIX = (query: string) =>
	query.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE WHEN") && query.includes("AS head_want");

interface Fault {
	name: string;
	/** Whether this is the statement whose answer the fault changes. */
	statement: (query: string, rows: Row[]) => boolean;
	change: (rows: Row[]) => Row[];
	refusal: string;
}

const faultsOf = (adapter: string): Fault[] =>
	adapter === "sqlite"
		? [
				{ name: "the grown size's row left out", statement: GROWN, change: () => [], refusal: NO_ROW },
				{
					name: "the grown size answered one byte short",
					statement: GROWN,
					change: rows => rows.map(row => ({ ...row, byte_len: shifted(row.byte_len, -1) })),
					refusal: `${ELSEWHERE}: append.byte_len`,
				},
			]
		: adapter === "mysql"
			? [
					{ name: "the locked size's row left out", statement: LOCKED, change: () => [], refusal: NO_ROW },
					{
						name: "the locked size answered one byte long",
						statement: LOCKED,
						change: rows => rows.map(row => ({ ...row, byte_len: shifted(row.byte_len, 1) })),
						refusal: `${ELSEWHERE}: lockSize.byte_len`,
					},
				]
			: [
					{
						name: "the statement's undecided flag left out",
						statement: (_query, rows) => rows.length === 1 && rows[0] !== undefined && "undecided" in rows[0],
						change: rows => rows.map(({ undecided: _dropped, ...row }) => row),
						refusal: `${NOT_A_FLAG}: pgAppend.undecided`,
					},
					{
						name: "the statement's undecided flag answered false",
						statement: (_query, rows) => rows.length === 1 && rows[0]?.undecided === true,
						change: rows => rows.map(row => ({ ...row, undecided: false })),
						refusal: `${DISAGREE}: pgAppend.decided`,
					},
					{
						name: "the statement's decided flag answered true",
						statement: (_query, rows) => rows.length === 1 && rows[0]?.decided === false,
						change: rows => rows.map(row => ({ ...row, decided: true })),
						refusal: `${DISAGREE}: pgAppend.decided`,
					},
					{
						name: "the grown size answered one byte short",
						statement: (_query, rows) => rows.length === 1 && rows[0]?.undecided === true,
						change: rows => rows.map(row => ({ ...row, byte_len: shifted(row.byte_len, -1) })),
						refusal: `${ELSEWHERE}: pgAppend.byte_len`,
					},
				];

for (const { adapter, url } of LEASE_BACKENDS) {
	// PostgreSQL's append statement applies the header rule itself on a UTF8 database; a LATIN1 one leaves it to the
	// store, as the other databases do, so its flags say so.
	const appendUrl = adapter === "postgres" ? process.env.OMP_TEST_SQL_POSTGRES_LATIN1_URL : url;
	describe.skipIf(!appendUrl)(`an append's landing numbers as a client answers them (${adapter})`, () => {
		for (const fault of faultsOf(adapter)) {
			it(`an append that completes a split header refuses ${fault.name}`, async () => {
				await using db = await openLeaseDb(adapter, appendUrl ?? "");
				const writer = await db.open({ claims: false });
				// First a session left intact, then one whose answer the client changes: each control in the same store.
				for (const [path, session, original, armed] of [
					[file, id, base, false],
					[otherFile, otherId, otherBase, true],
				] as const) {
					const a = original.slice(0, 22);
					const b = original.slice(22, 44);
					const rest = original.slice(44);
					await writer.writeText(path, a);
					await appendText(writer, path, b);
					const ids = async () =>
						(await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [path])).map(
							row => row.session_id,
						);
					expect(await ids()).toEqual([]);
					let changed = 0;
					let prefixReads = 0;
					let arm = false;
					const storage = await db.open({
						claims: false,
						wrap: client =>
							clientWithRows(client, (query, rows) => {
								if (PREFIX(query)) prefixReads++;
								if (!arm || !armed || changed > 0 || !fault.statement(query, rows)) return rows;
								changed++;
								return fault.change(rows);
							}),
					});
					arm = true;
					const appended = await outcome(appendText(storage, path, rest).then(() => "committed"));
					const persisted = await db.row(path);
					const observed = { appended, ids: await ids(), stored: persisted?.content, changed, prefixReads };
					if (!armed) {
						// The control: the intact append reads its prefix and names the row.
						expect(observed).toEqual({
							appended: { value: "committed" },
							ids: [session],
							stored: original,
							changed: 0,
							prefixReads: 1,
						});
						continue;
					}
					// The append refuses before it decides anything from the answer, and rolls back: no id row, and the
					// file's bytes as they were.
					expect({ ...observed, prefixReads: undefined }).toEqual({
						appended: { refused: expect.stringContaining(fault.refusal) },
						ids: [],
						stored: a + b,
						changed: 1,
						prefixReads: undefined,
					});
				}
			}, 60_000);
		}
	});

	// One append on SQLite and MySQL stores a line longer than a part (1 MiB) in parts, each placed from the grown size
	// less the line's bytes, in the append's one transaction. Each append call is its own request, so two calls no
	// longer join into one part. A grown size answered a byte off would put a part over a byte the file holds or past
	// a gap: the append refuses it, and rolls back with nothing written.
	describe.skipIf(!url || adapter === "postgres")(`an appended line's part offsets (${adapter})`, () => {
		it.each([-1, 1])(
			"a line of two parts whose grown size the client answers %i byte off",
			async by => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				for (const [path, original, armed] of [
					[file, base, false],
					[otherFile, otherBase, true],
				] as const) {
					await writer.writeText(path, original);
					await writer.drain();
					const size = Buffer.byteLength(original);
					let changed = 0;
					let partInserts = 0;
					let arm = false;
					const storage = await db.open({
						claims: false,
						wrap: client =>
							clientWithRows(client, (query, rows) => {
								if (!arm) return rows;
								if (query.startsWith("INSERT INTO") && query.includes("start_offset, content) VALUES"))
									partInserts++;
								const grown = adapter === "sqlite" ? GROWN(query) : LOCKED(query);
								if (!armed || changed > 0 || !grown || rows.length !== 1) return rows;
								changed++;
								expect(Number(rows[0]?.byte_len)).toBe(size + longBytes);
								return rows.map(row => ({ ...row, byte_len: shifted(row.byte_len, by) }));
							}),
					});
					arm = true;
					const appended = await outcome(appendText(storage, path, long).then(() => "committed"));
					const parts = await db.sql(
						`SELECT start_offset FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
						[path],
					);
					const fresh = await db.open({ claims: false });
					const read = await outcome(fresh.readText(path));
					const observed = {
						appended,
						changed,
						starts: parts.map(row => Number(row.start_offset)),
						readBack:
							"value" in read
								? read.value === original + long
									? "with the line"
									: read.value === original
										? "as before"
										: "other"
								: read,
					};
					if (!armed) {
						// The control: the line lands in two parts, the second where the first ends, in one request.
						expect({ ...observed, partInserts: partInserts > 0 }).toEqual({
							appended: { value: "committed" },
							changed: 0,
							starts: [0, size, size + PART_BYTES],
							readBack: "with the line",
							partInserts: true,
						});
						continue;
					}
					// The append refuses before it places a part by the size, and rolls back: the file's bytes as they were.
					expect(observed).toEqual({
						appended: { refused: expect.stringContaining(ELSEWHERE) },
						changed: 1,
						starts: [0],
						readBack: "as before",
					});
				}
			},
			60_000,
		);
	});
}
