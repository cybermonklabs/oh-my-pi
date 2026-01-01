/**
 * A chunked SQLite read whose pages a writer on another connection rewrites, keeping every part's row id: the read
 * gives one committed body or a read conflict, never a mixture of two.
 *
 * The first cases rewrite every part between two pages, which a page check sees (the bytes the page before fetched
 * last changed). The next ones rewrite only the parts no page check reads again, and rewrite them again around every
 * pass of the check at the read's end, so that each pass reads the read's own mixture again: only a check pass during
 * which the mark (`PRAGMA data_version` and the store's counts of its writes) held still, which therefore read one
 * state, vouches for the bytes. The next one moves the mark with a commit to another session, which changes none of
 * the bytes: the second check pass reads one state and the read gives its body. The next ones stall the reader inside
 * that second pass while another process writes another session: the write must not wait for the stalled read. The
 * next ones hold the reader's thread past the pass's bound, at its last page or in its closing mark, where no timer
 * can fire: the pass must still be a read conflict, rolled back, and never a committed answer. The last ones fail that
 * page or that mark with an error of SQLite's own: within the bound the error is the read's answer; past it, a read
 * conflict.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { SessionReadConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { heldDriverText } from "../helpers/driver-text";
import { type LeaseDb, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const MiB = 1024 * 1024;
const ID = "01a1f000-0000-7000-8000-000000001172";

/** Whether `error` is the writer's connection waiting out its busy timeout against the reader's read transaction. */
function locked(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "SQLITE_BUSY";
}

/** The `data_version` a `PRAGMA data_version` answered, as text; undefined for any other answer. */
function dataVersion(result: unknown): string | undefined {
	const [row] = Array.isArray(result) ? result : [];
	return typeof row === "object" && row !== null && "data_version" in row ? String(row.data_version) : undefined;
}

for (const mode of ["stable", "one rewrite", "rewrite in every pass"] as const) {
	it(`SQLite reads one committed body or refuses it: ${mode}`, async () => {
		// If this regresses, a session another omp process re-creates while this one reads it reads as the first
		// lines of one transcript followed by the rest of another.
		await using db = await openLeaseDb("sqlite", "");
		const writer = await db.open({ claims: false });
		const file = path.join(db.dir.path(), "sessions", "-project-", `seed_${ID}.jsonl`);
		const timestamp = new Date().toISOString();
		const records = Array.from(
			{ length: 7 },
			(_, n) =>
				`${JSON.stringify({ type: "custom", customType: "pad", id: `p${n}`, parentId: null, timestamp, data: `a${"x".repeat(MiB - 200)}` })}\n`,
		);
		const seed = transcript(ID, "reader race");
		await writer.writeText(file, seed);
		const appender = writer.openWriter(file, { flags: "a" });
		for (const record of records) await appender.append(record);
		await appender.close();
		await writer.drain();

		const stored = await db.row(file);
		expect(stored).toBeDefined();
		const before = stored!.content;
		const after = before.replaceAll('"data":"a', '"data":"b');
		expect(after).not.toBe(before);
		const from = Buffer.byteLength(seed);
		const pagesByPass: number[] = [];
		const writes: Array<{ pass: number; page: number; version: string }> = [];
		const marks: string[] = [];
		const reader = await db.open({
			claims: false,
			wrap: client => ({
				options: client.options,
				transaction: callback => client.transaction(callback),
				async unsafe(query, values) {
					if (query.includes(" AS first_part")) pagesByPass.push(0);
					if (query.startsWith("SELECT start_offset,") && query.includes(`${db.table}_parts`)) {
						const pass = pagesByPass.length;
						expect(pass).toBeGreaterThan(0);
						const page = ++pagesByPass[pass - 1]!;
						const version =
							mode === "rewrite in every pass" && page === 1 && pass > 1
								? "a"
								: mode !== "stable" && page === 2 && (pass === 1 || mode === "rewrite in every pass")
									? "b"
									: undefined;
						if (version) {
							const previous = version === "a" ? "b" : "a";
							await db.sql(`UPDATE ${db.table}_parts SET content = replace(content, @1, @2) WHERE path = @3`, [
								`"data":"${previous}`,
								`"data":"${version}`,
								file,
							]);
							const current = await db.row(file);
							expect(current?.content === (version === "a" ? before : after)).toBe(true);
							writes.push({ pass, page, version });
						}
					}
					const result = await client.unsafe(query, values);
					const mark = query === "PRAGMA data_version" ? dataVersion(result) : undefined;
					if (mark !== undefined) marks.push(mark);
					return result;
				},
			}),
		});

		const chunks: Uint8Array[] = [];
		let outcome: string;
		try {
			for await (const chunk of reader.readChunks(file, from)) chunks.push(chunk);
			const text = Buffer.concat(chunks).toString("utf8");
			outcome =
				text === before.slice(from)
					? "A"
					: text === after.slice(from)
						? "B"
						: `mixed (${[...text.matchAll(/"data":"([ab])/g)].map(match => match[1]).join("")})`;
		} catch (error) {
			if (!(error instanceof SessionReadConflictError)) throw error;
			outcome = "read conflict";
		}

		expect(pagesByPass[0]).toBeGreaterThanOrEqual(2);
		expect(marks.length).toBeGreaterThanOrEqual(outcome === "read conflict" ? 1 : 2);
		if (mode !== "stable") {
			expect(writes[0]).toEqual({ pass: 1, page: 2, version: "b" });
			if (marks.length > 1) expect(new Set(marks).size).toBeGreaterThan(1);
		}
		if (mode === "one rewrite") expect(outcome).toBe("read conflict");
		expect(mode === "stable" ? ["A"] : ["A", "B", "read conflict"]).toContain(outcome);
	}, 60_000);
}

/**
 * A session of seven pads of 400 KiB after its header, read from the end of the header: the read's first page spans
 * 1 MiB from its offset, so it holds three pads and its next page the other four. Returns the store that wrote it,
 * the session's path, the read's offset, the start of the pad the first page ends with (`keep`) and the stored body.
 */
async function sevenPads(db: LeaseDb, name: string) {
	const writer = await db.open({ claims: false });
	const file = path.join(db.dir.path(), "sessions", "-project-", `${name}_${ID}.jsonl`);
	const timestamp = new Date().toISOString();
	const pad = 400 * 1024;
	const records = Array.from(
		{ length: 7 },
		(_, n) =>
			`${JSON.stringify({ type: "custom", customType: "pad", id: `p${n}`, parentId: null, timestamp, data: `a${"x".repeat(pad - 200)}` })}\n`,
	);
	const seed = transcript(ID, name);
	await writer.writeText(file, seed);
	const appender = writer.openWriter(file, { flags: "a" });
	for (const record of records) await appender.append(record);
	await appender.close();
	await writer.drain();
	const from = Buffer.byteLength(seed);
	// The pads' parts: the header is a part of its own, which ends where the read starts.
	const starts = (
		await db.sql(`SELECT start_offset FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`, [file])
	)
		.map(row => Number(row.start_offset))
		.filter(start => start >= from);
	expect(starts.length).toBe(records.length);
	// The pad the read's first page ends with: the last one starting before 1 MiB past the read's offset.
	const keep = starts.filter(start => start < from + MiB).at(-1);
	expect(keep).toBe(starts[2]);
	return { writer, file, from, keep: keep!, body: (await db.row(file))!.content };
}

/** What a read of `file` from `from` gave: "A" or "B" (the body it equals from there), a mixture, or a read conflict. */
async function readOutcome(
	reader: SqlSessionStorage,
	file: string,
	from: number,
	a: string,
	b: string,
): Promise<string> {
	const chunks: Uint8Array[] = [];
	try {
		for await (const chunk of reader.readChunks(file, from)) chunks.push(chunk);
	} catch (error) {
		if (!(error instanceof SessionReadConflictError)) throw error;
		return "read conflict";
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text === a.slice(from)) return "A";
	if (text === b.slice(from)) return "B";
	return `mixed (${[...text.matchAll(/"data":"([ab])/g)].map(match => match[1]).join("")})`;
}

// The writer keeps the pad the read's first page fetched last and rewrites every other one: the pads the first page
// read before it and the pads no page has read yet. No page check of any pass sees that (the part the read starts at
// keeps its rowid, the bytes fetched last are the same), and the writer rewrites them around every pass, so each pass
// reads the same mixture: the first page as A holds it, the second as B does. A check pass that reads the read's
// mixture again is no proof that a database ever held it. With `begin: "held"` the second check pass runs in the read
// transaction the store opens, which holds the writer out (the writer's connection waits out its busy timeout and
// gives up); with `begin: "dropped"` the client drops that `BEGIN` and its `COMMIT`, so the transaction holds nothing
// and the writer's commits land during the pass: the mark the pass takes inside it moves, and that alone refuses it.
for (const begin of ["held", "dropped"] as const) {
	it(`SQLite refuses a read whose mixture every check pass reads again: BEGIN ${begin}`, async () => {
		// If this regresses, a session another omp process rewrites around the check at a read's end reads as the
		// first lines of one transcript followed by the rest of another, which no database ever held.
		await using db = await openLeaseDb("sqlite", "");
		const { file, from, keep, body: a } = await sevenPads(db, `replay-${begin}`);
		let blocked = 0;
		const flip = async (to: "a" | "b"): Promise<void> => {
			try {
				await db.sql(
					`UPDATE ${db.table}_parts SET content = replace(content, @1, @2) WHERE path = @3 AND start_offset <> @4`,
					[`"data":"${to === "a" ? "b" : "a"}`, `"data":"${to}`, file, keep],
				);
			} catch (error) {
				if (!locked(error)) throw error;
				blocked++;
			}
		};
		await flip("b");
		const b = (await db.row(file))!.content;
		expect(b).not.toBe(a);
		await flip("a");
		expect((await db.row(file))!.content).toBe(a);

		const pagesByPass: number[] = [];
		const writes: string[] = [];
		let dropping = false;
		const reader = await db.open({
			claims: false,
			wrap: client => ({
				options: client.options,
				transaction: callback => client.transaction(callback),
				async unsafe(query, values) {
					if (begin === "dropped" && query === "BEGIN") {
						dropping = true;
						return [];
					}
					if (dropping && (query === "COMMIT" || query === "ROLLBACK")) {
						dropping = false;
						return [];
					}
					if (query.includes(" AS first_part")) pagesByPass.push(0);
					if (query.startsWith("SELECT start_offset,") && query.includes(`${db.table}_parts`)) {
						const pass = pagesByPass.length;
						const page = ++pagesByPass[pass - 1]!;
						if (page === 1 && pass > 1) {
							await flip("a");
							writes.push(`pass ${pass} page 1: A`);
						} else if (page === 2) {
							await flip("b");
							writes.push(`pass ${pass} page 2: B`);
						}
					}
					return client.unsafe(query, values);
				},
			}),
		});

		const outcome = await readOutcome(reader, file, from, a, b);

		console.log(JSON.stringify({ begin, pagesByPass, writes, blocked, outcome }));
		// The read ran in two pages and the rewrite landed between them: the mixture was there to be yielded.
		expect(pagesByPass[0]).toBe(2);
		expect(writes[0]).toBe("pass 1 page 2: B");
		// The first check pass read the same two pages, with the writer around it as around the read.
		expect(writes.slice(1, 3)).toEqual(["pass 2 page 1: A", "pass 2 page 2: B"]);
		// A dropped BEGIN holds nothing: every write of the second pass landed.
		if (begin === "dropped") expect(blocked).toBe(0);
		expect(["A", "B", "read conflict"]).toContain(outcome);
	}, 60_000);
}

// Another connection commits to another session while the read reads, and once more while the first check pass
// reads: the mark moves both times, though nothing the read yielded changed. The first pass is no proof (its mark
// moved), the second reads one state, which holds the read's bytes, and the read gives them.
it("SQLite gives the read's body when a commit elsewhere moved its first check pass and the second reads one state", async () => {
	// If this regresses, resuming a session fails with a read conflict whenever another omp process on the same
	// database writes once during the check at the read's end.
	await using db = await openLeaseDb("sqlite", "");
	const { writer, file, from, body: a } = await sevenPads(db, "elsewhere");
	const other = path.join(db.dir.path(), "sessions", "-project-", `other_${ID}.jsonl`);
	await writer.writeText(other, transcript(ID, "other"));
	await writer.drain();
	const pagesByPass: number[] = [];
	const writes: string[] = [];
	const reader = await db.open({
		claims: false,
		wrap: client => ({
			options: client.options,
			transaction: callback => client.transaction(callback),
			async unsafe(query, values) {
				if (query.includes(" AS first_part")) pagesByPass.push(0);
				if (query.startsWith("SELECT start_offset,") && query.includes(`${db.table}_parts`)) {
					const pass = pagesByPass.length;
					const page = ++pagesByPass[pass - 1]!;
					if (page === 2 && pass <= 2) {
						await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = @1`, [other]);
						writes.push(`pass ${pass} page 2: elsewhere`);
					}
				}
				return client.unsafe(query, values);
			},
		}),
	});

	const outcome = await readOutcome(reader, file, from, a, a);

	console.log(JSON.stringify({ pagesByPass, writes, outcome }));
	expect(writes).toEqual(["pass 1 page 2: elsewhere", "pass 2 page 2: elsewhere"]);
	// The read, the first check pass and the second, each over the same two pages.
	expect(pagesByPass).toEqual([2, 2, 2]);
	expect(outcome).toBe("A");
}, 60_000);

/**
 * Another process on the store's own code and its unchanged busy timeout: it opens its own store on the database, says
 * it is ready, writes `file` once its stdin ends, and answers how that went (the driver's error, if any) and how long
 * it took.
 */
const WRITE_PEER = `
import { SQL } from "bun";
import { SqlSessionStorage } from "./src/session/sql-session-storage.ts";
const args = JSON.parse(process.argv[1]);
const client = new SQL(args.dsn);
const store = await SqlSessionStorage.create({ client, table: args.table, claims: false, createTable: false });
const [timeout] = await client.unsafe("PRAGMA busy_timeout");
const [mode] = await client.unsafe("PRAGMA journal_mode");
console.log(JSON.stringify({ ready: true, timeout: timeout.timeout, mode: mode.journal_mode }));
await Bun.stdin.text();
const started = performance.now();
let error = null;
try {
	await store.writeText(args.file, args.body);
	await store.drain();
} catch (err) {
	error = { code: err.code, message: err.message, cause: err.cause?.code };
}
console.log(JSON.stringify({ error, ms: Math.round(performance.now() - started) }));
await client.end();
`;

// The reader's first check pass sees a commit elsewhere, so the check takes its second pass, in a read transaction. The
// reader then stalls after that pass's first page, until another process has written another session (or 8 s). In
// rollback-journal mode the transaction's shared lock holds every writer of the file: the store abandons the pass at
// its bound and rolls the transaction back, so the other process's write lands well within a second and the stalled
// read answers a read conflict. In WAL mode the write does not wait for the reader, which then reads on.
for (const journal of ["delete", "wal"] as const) {
	it(`SQLite ${journal}: another process writes another session while the reader stalls in its second check pass`, async () => {
		// If this regresses, an omp process saving its own session on a SQLite database fails with SQLITE_BUSY after
		// five seconds whenever another omp process stalls while it checks a read of a session the first one changed.
		await using db = await openLeaseDb("sqlite", "");
		const [setting] = await db.sql(`PRAGMA journal_mode = ${journal}`);
		expect(setting?.journal_mode).toBe(journal);
		const { writer, file, from, body } = await sevenPads(db, `stall-${journal}`);
		const dir = path.dirname(file);
		const markPath = path.join(dir, `mark_${ID}.jsonl`);
		const peerPath = path.join(dir, `peer_${ID}.jsonl`);
		const peerBody = transcript(ID, "written while the reader holds its place");
		await writer.writeText(markPath, transcript(ID, "mark"));
		await writer.drain();
		const args = JSON.stringify({ dsn: db.dsn, table: db.table, file: peerPath, body: peerBody });
		const child = Bun.spawn([process.execPath, "-e", WRITE_PEER, args], {
			cwd: path.resolve(import.meta.dir, "../.."),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const stderr = new Response(child.stderr).text();
		const replies = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
		let response: { error: unknown; ms: number } | undefined;
		// The stalled statement's wait for the other process's answer, which can end after the read was answered.
		let replied: Promise<void> | undefined;
		const pagesByPass: number[] = [];
		const commits: number[] = [];
		let stalled = 0;
		try {
			const ready = await replies.read();
			expect(JSON.parse(ready.value ?? "{}")).toEqual({ ready: true, timeout: 5000, mode: journal });
			const reader = await db.open({
				claims: false,
				wrap: client => ({
					options: client.options,
					transaction: callback => client.transaction(callback),
					async unsafe(query, values) {
						if (query.includes(" AS first_part")) pagesByPass.push(0);
						if (query.startsWith("SELECT start_offset,") && query.includes(`${db.table}_parts`)) {
							const pass = pagesByPass.length;
							const page = ++pagesByPass[pass - 1]!;
							// A commit to another session during the read and during the first check pass.
							if (page === 2 && pass <= 2) {
								await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = @1`, [markPath]);
								commits.push(pass);
							}
							// The reader stalls inside the second check pass, after its first page.
							if (page === 2 && pass === 3) {
								stalled++;
								child.stdin.end();
								replied = (async () => {
									const reply = await Promise.race([replies.read(), Bun.sleep(8_000).then(() => undefined)]);
									expect(reply?.done).toBe(false);
									response = JSON.parse(reply?.value ?? "{}");
								})();
								await replied;
							}
						}
						return client.unsafe(query, values);
					},
				}),
			});

			const outcome = await readOutcome(reader, file, from, body, body);
			await replied;
			const peerStored = (await db.row(peerPath))?.content === peerBody;

			console.log(JSON.stringify({ journal, pagesByPass, commits, stalled, response, peerStored, outcome }));
			expect(commits).toEqual([1, 2]);
			expect(pagesByPass).toEqual([2, 2, 2]);
			expect(stalled).toBe(1);
			// The other process's write lands, and within a second, whatever the reader does.
			expect({ error: response?.error, peerStored, withinASecond: (response?.ms ?? Infinity) < 1000 }).toEqual({
				error: null,
				peerStored: true,
				withinASecond: true,
			});
			// The read gives its body or a read conflict, never other bytes; the reader that held the lock answers a
			// read conflict.
			if (journal === "delete") expect(outcome).toBe("read conflict");
			else expect(["A", "read conflict"]).toContain(outcome);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill();
			const status = await child.exited;
			if (status) console.log(await stderr);
		}
	}, 30_000);
}

/** A statement that runs on the reader's own connection for about `rows` / 3 million seconds (SQLite, one thread). */
function nativeStall(rows: number): string {
	return `WITH RECURSIVE delay(n) AS (VALUES(0) UNION ALL SELECT n + 1 FROM delay WHERE n < ${rows}) SELECT sum(n) AS worked FROM delay`;
}

/**
 * Where the reader holds its thread inside the second check pass, and how: after the pass's last page comes back or
 * after its closing mark (`PRAGMA data_version`) does, asleep, running a native statement on its own connection inside
 * the read transaction, or yielding (awaiting) until the test lets it go.
 */
const FINAL_STALLS = [
	{ name: "sleeps after its last page", slug: "page-sleep", at: "last page", stall: "sleep", rows: 0 },
	{ name: "sleeps in its closing mark", slug: "mark-sleep", at: "closing mark", stall: "sleep", rows: 0 },
	{
		name: "runs a short native statement in its closing mark",
		slug: "mark-short",
		at: "closing mark",
		stall: "native",
		rows: 4_000_000,
	},
	{
		name: "runs a long native statement in its closing mark",
		slug: "mark-long",
		at: "closing mark",
		stall: "native",
		rows: 40_000_000,
	},
	{ name: "yields in its closing mark", slug: "mark-yield", at: "closing mark", stall: "yield", rows: 0 },
] as const;

// The reader's first check pass sees a commit elsewhere, so the check takes its second pass, in a read transaction
// (rollback journal: its shared lock holds every writer of the file). The reader then holds its thread inside that
// pass, past the pass's bound, while another process writes another session. A sleeping or native-statement reader
// lets no timer and no check run until it returns; JavaScript cannot cut a statement short. Once it returns the pass
// must still answer a read conflict, roll back, and send no statement past the bound: never a committed body. The
// writer lands behind the held lock, unless the stall outlasts most of its busy timeout (then SQLITE_BUSY, the limit
// of a statement no one can stop). A yielding reader is abandoned by the timer while its closing mark is out, and the
// mark's late failure reaches no one.
for (const { name, slug, at, stall, rows } of FINAL_STALLS) {
	it(`SQLite rollback journal: a reader that ${name} in its second check pass answers a read conflict`, async () => {
		// If this regresses, a reader that a long statement or a busy thread holds inside its check commits a read past
		// the bound while another omp process waits on the database file, and that process's save can fail with
		// SQLITE_BUSY behind a read answered as if nothing held it.
		await using db = await openLeaseDb("sqlite", "");
		const [setting] = await db.sql("PRAGMA journal_mode = DELETE");
		expect(setting?.journal_mode).toBe("delete");
		const { writer, file, from, body } = await sevenPads(db, `final-${slug}`);
		const dir = path.dirname(file);
		const markPath = path.join(dir, `mark_${ID}.jsonl`);
		const peerPath = path.join(dir, `peer_${ID}.jsonl`);
		const peerBody = transcript(ID, "written while the reader holds its thread");
		await writer.writeText(markPath, transcript(ID, "mark"));
		await writer.drain();
		const args = JSON.stringify({ dsn: db.dsn, table: db.table, file: peerPath, body: peerBody });
		const child = Bun.spawn([process.execPath, "-e", WRITE_PEER, args], {
			cwd: path.resolve(import.meta.dir, "../.."),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const stderr = new Response(child.stderr).text();
		const replies = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
		try {
			const ready = await replies.read();
			expect(JSON.parse(ready.value ?? "{}")).toEqual({ ready: true, timeout: 5000, mode: "delete" });
			const pages: number[] = [];
			const bumped: number[] = [];
			const endings: string[] = [];
			const late = new Error("closing mark driver failure");
			const released = Promise.withResolvers<void>();
			let closingMarks = 0;
			let stalled = 0;
			let stalledMs = 0;
			let settled = false;
			let lateDelivered = false;
			let settledWhenReadAnswered: boolean | undefined;
			// Holds the reader's thread once the statement it stalls after came back with `result`.
			const holdThread = async <R>(result: R, native: () => Promise<unknown>): Promise<R> => {
				stalled++;
				child.stdin.end();
				const started = performance.now();
				if (stall === "sleep") Bun.sleepSync(420);
				else if (stall === "native") await native();
				else {
					await released.promise;
					lateDelivered = true;
				}
				stalledMs = performance.now() - started;
				settled = true;
				if (stall === "yield") throw late;
				return result;
			};
			const reader = await db.open({
				claims: false,
				wrap: client => ({
					options: client.options,
					transaction: callback => client.transaction(callback),
					async unsafe(query, values) {
						if (query.includes(" AS first_part")) pages.push(0);
						if (query === "COMMIT" || query === "ROLLBACK") endings.push(query);
						const native = () => client.unsafe(nativeStall(rows));
						if (query.startsWith("SELECT start_offset,") && query.includes(`${db.table}_parts`)) {
							const pass = pages.length;
							const page = ++pages[pass - 1]!;
							// A commit to another session during the read and during the first check pass.
							if (page === 2 && pass <= 2) {
								await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = @1`, [markPath]);
								bumped.push(pass);
							}
							if (page === 2 && pass === 3 && at === "last page") {
								return holdThread(await client.unsafe(query, values), native);
							}
						}
						if (query === "PRAGMA data_version" && pages.length === 3 && pages[2] === 2) {
							closingMarks++;
							if (at === "closing mark") return holdThread(await client.unsafe(query, values), native);
						}
						return client.unsafe(query, values);
					},
				}),
			});

			const reading = readOutcome(reader, file, from, body, body).then(outcome => {
				settledWhenReadAnswered = settled;
				return outcome;
			});
			const reply = await Promise.race([replies.read(), Bun.sleep(30_000).then(() => undefined)]);
			expect(reply?.done).toBe(false);
			const response: { error: unknown; ms: number } = JSON.parse(reply?.value ?? "{}");
			const observed = await Promise.race([reading, Bun.sleep(1_250).then(() => "still waiting")]);
			released.resolve();
			const outcome = observed === "still waiting" ? await reading : observed;
			await Bun.sleep(0);
			const peerStored = (await db.row(peerPath))?.content === peerBody;
			const bodyKept = (await db.row(file))?.content === body;

			console.log(
				JSON.stringify({
					slug,
					pages,
					bumped,
					closingMarks,
					stalled,
					stalledMs: Math.round(stalledMs),
					endings,
					response,
					peerStored,
					outcome,
					settledWhenReadAnswered,
					lateDelivered,
				}),
			);
			expect(bumped).toEqual([1, 2]);
			expect(pages).toEqual([2, 2, 2]);
			expect(stalled).toBe(1);
			// Past the bound the pass sends nothing more: a pass held after its last page sends no closing mark.
			expect(closingMarks).toBe(at === "last page" ? 0 : 1);
			// Never a committed answer past the bound: the pass rolls back and the read answers a read conflict.
			expect({ outcome, endings, bodyKept }).toEqual({
				outcome: "read conflict",
				endings: ["ROLLBACK"],
				bodyKept: true,
			});
			// The writer lands behind the held lock; only a stall past most of its busy timeout may leave it SQLITE_BUSY.
			if (stall !== "native" || stalledMs < 4_000) {
				expect({ error: response.error, peerStored }).toEqual({ error: null, peerStored: true });
			} else {
				expect(response.error === null || locked(response.error)).toBe(true);
				expect(peerStored).toBe(response.error === null);
			}
			if (stall === "yield") {
				expect({ settledWhenReadAnswered, lateDelivered }).toEqual({
					settledWhenReadAnswered: false,
					lateDelivered: true,
				});
			}
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill();
			const status = await child.exited;
			if (status) console.log(await stderr);
		}
	}, 90_000);
}

/** A statement on the reader's own connection that runs over `rows` rows, then fails with SQLite's integer overflow. */
function failingStatement(rows: number): string {
	return `WITH RECURSIVE delay(n) AS (VALUES(0) UNION ALL SELECT n + 1 FROM delay WHERE n < ${rows}) SELECT sum(CASE WHEN n = ${rows} THEN abs(-9223372036854775808) ELSE n END) AS worked FROM delay`;
}

// The reader's first check pass sees a commit elsewhere, so the check takes its second pass, in a read transaction.
// The statement of that pass's last page, or its closing mark, fails with an error of SQLite's own: at once (within
// the pass's bound), after the reader yielded past the bound, or after running past the bound on the reader's thread,
// where no timer can fire first. Within the bound the failure is the read's answer, as before. Past it the pass the
// store abandoned answers a read conflict, which a caller reads again, whatever the driver said; the error stays its
// cause. Each pass rolls back, and the stored body is unchanged.
for (const at of ["last page", "closing mark"] as const) {
	for (const mode of ["at once", "after yielding", "after running"] as const) {
		it(`SQLite: a ${at} of the second check pass that fails ${mode} answers by the pass's bound`, async () => {
			// If this regresses, a store whose statement fails as the bound passes answers that failure: a peek for
			// cold revival reads it as a transcript it cannot read, and a parked subagent whose transcript holds its
			// contract is taken for one that never had one.
			await using db = await openLeaseDb("sqlite", "");
			const { writer, file, from, body } = await sevenPads(db, `late-${at}-${mode}`.replaceAll(" ", "-"));
			const markPath = path.join(path.dirname(file), `mark_${ID}.jsonl`);
			await writer.writeText(markPath, transcript(ID, "mark"));
			await writer.drain();
			const pages: number[] = [];
			const endings: string[] = [];
			let failed = 0;
			let duration = 0;
			let cause: unknown;
			const reader = await db.open({
				claims: false,
				wrap: client => ({
					options: client.options,
					transaction: callback => client.transaction(callback),
					async unsafe(query, values) {
						if (query.includes(" AS first_part")) pages.push(0);
						if (query === "COMMIT" || query === "ROLLBACK") endings.push(query);
						const fail = async () => {
							failed++;
							const started = performance.now();
							try {
								if (mode === "after yielding") await Bun.sleep(420);
								return await client.unsafe(failingStatement(mode === "after running" ? 8_000_000 : 1));
							} catch (error) {
								cause = error;
								throw error;
							} finally {
								duration = performance.now() - started;
							}
						};
						if (query.startsWith("SELECT start_offset,") && query.includes(`${db.table}_parts`)) {
							const pass = pages.length;
							const page = ++pages[pass - 1]!;
							// A commit to another session during the read and during the first check pass.
							if (page === 2 && pass <= 2) {
								await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = @1`, [markPath]);
							}
							if (page === 2 && pass === 3 && at === "last page") return fail();
						}
						const closingMark = query === "PRAGMA data_version" && pages.length === 3 && pages[2] === 2;
						if (closingMark && at === "closing mark") return fail();
						return client.unsafe(query, values);
					},
				}),
			});

			let outcome: string;
			let reported: unknown;
			try {
				outcome = await readOutcome(reader, file, from, body, body);
			} catch (error) {
				reported = error;
				outcome = String(error);
			}
			// Wait out a pass the timer abandoned, so its failure is in.
			for (let waited = 0; failed === 1 && cause === undefined && waited < 100; waited++) await Bun.sleep(100);
			const bodyKept = (await db.row(file))?.content === body;

			console.log(
				JSON.stringify({
					at,
					mode,
					pages,
					failed,
					duration: Math.round(duration),
					cause: String(cause),
					outcome,
					endings,
					bodyKept,
				}),
			);
			expect(String(cause)).toContain("integer overflow");
			expect({ pages, failed, endings, bodyKept }).toEqual({
				pages: [2, 2, 2],
				failed: 1,
				endings: ["ROLLBACK"],
				bodyKept: true,
			});
			if (mode === "at once") {
				// Within the bound: the store's own failure is the answer. It is the store's own error, which holds
				// the client's and names the code it refused with: a client's sentence never leaves the store.
				expect(duration).toBeLessThan(250);
				expect(String(reported)).toContain("SQLITE_ERROR");
				expect(heldDriverText(reported)).toContain("integer overflow");
			} else {
				// Past the bound: a read conflict, never the store's own failure.
				expect(duration).toBeGreaterThanOrEqual(250);
				expect(outcome).toBe("read conflict");
			}
		}, 60_000);
	}
}
