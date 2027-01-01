/**
 * An append on PostgreSQL takes four round trips on a warm pooled
 * connection, from the store's call to its return, whatever its length (one
 * statement carries the whole line: Main, r6 section 13, 2027-01-01 03:57Z): the opening, the read-only
 * read, the receipt lock and read, the delete of released receipts and the
 * lease fence in one simple query that carries the store's own identifiers
 * and no content; one statement whose values are all bound (the size check,
 * the row's growth, the line as one part, the id row of bytes that land at offset 0 or
 * complete the header line, the references); the receipt's result, bound;
 * `COMMIT`. CHAIN9 adds the receipt's statement (r6 section 4 step 4); the
 * delete of released receipts goes in the opening (section 4b, Main
 * 2027-01-01 02:19Z), and each `append`/`appendSync` call is one request in
 * its own transaction (U4). Its error cases give the errors they gave in
 * more round trips, and write nothing.
 *
 * Counted through a counting proxy in this process
 * (`../helpers/postgres-counting-proxy.ts`): one round trip is one
 * ReadyForQuery, and "warm" means after a statement's first use on its
 * connection, where the client prepares it in a round trip of its own. The
 * store's pool holds one connection, so every append meets the statements an
 * earlier one prepared. Runs when `OMP_TEST_SQL_POSTGRES_URL` names a
 * throwaway PostgreSQL database by host and port; the plpgsql case also needs
 * `OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL`, and the encoding cases
 * `OMP_TEST_SQL_POSTGRES_ASCII_URL` and `OMP_TEST_SQL_POSTGRES_LATIN1_URL`.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as net from "node:net";
import * as path from "node:path";
import {
	isSessionStoreOutage,
	SessionLeaseLostError,
	type SessionStorageWriter,
	SessionWriteConflictError,
	storedSessionId,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SESSION_TAIL_APPEND_CHUNK_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, getBlobsDir, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type CountingProxy, type StatementRecord, startCountingProxy } from "../helpers/postgres-counting-proxy";
import { controlLine, partSizes } from "./sql-chain9-fixture";
import {
	type LeaseDb,
	openLeaseDb,
	rejection,
	reserveWrapped,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** A database where the login is no superuser and may not use plpgsql (USAGE on it revoked from PUBLIC). */
const NO_PLPGSQL_URL = process.env.OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL;
/** Databases created `ENCODING 'SQL_ASCII'` and `ENCODING 'LATIN1'`. */
const ASCII_URL = process.env.OMP_TEST_SQL_POSTGRES_ASCII_URL;
const LATIN1_URL = process.env.OMP_TEST_SQL_POSTGRES_LATIN1_URL;
const ID = "01a1f600-0000-7000-8000-000000000001";
const TIMEOUT = 60_000;
/** The warning of each connection the store closes because no transaction can repair it. */
const REPAIR_WARNING = "SqlSessionStorage closed a PostgreSQL connection it cannot repair";
/** A title slot, appended alone before the header in the id row cases. */
const SLOT = serializeTitleSlot({ title: "Slot", source: "user", updatedAt: "2026-12-05T00:00:03.000Z" });

/** Text an append must store exactly: quotes, a backslash, dollar signs and dollar-quote tags, multibyte characters. */
const AWKWARD = `it's "quoted" \\ back\\slash $1 $$ $omp$ $omp$x$omp$ $tag$' é € 😀 中文 ‮`;

/** Appended line `n`: a custom entry whose text carries {@link AWKWARD} and the line's own marker. */
function line(n: number): string {
	return `${JSON.stringify({ type: "custom", customType: "append-round-trips", id: `l${n}`, data: { text: `marker-${n} ${AWKWARD}` } })}\n`;
}

/** What one measured call sent through the proxy. */
interface Measured {
	roundTrips: number;
	/** Parse messages: each one a statement prepared on its connection. */
	parses: number;
	newConnections: number;
	statements: StatementRecord[];
}

/** A store on its own one-connection pool through a counting proxy, holding the claim of {@link ID}'s session. */
interface Rig extends AsyncDisposable {
	readonly db: LeaseDb;
	readonly proxy: CountingProxy;
	readonly storage: SqlSessionStorage;
	readonly file: string;
	/** `url` through the proxy. */
	readonly proxied: string;
	/** The proxy's counts of `run`, from its call to its return. */
	measure(run: () => Promise<unknown>): Promise<Measured>;
}

/**
 * `connection`: start parameters of the store's connections (a superuser may set `max_stack_depth` there). The
 * store has loaded every row (`refresh()`), as
 * `db.open()` loads its stores, before any measurement: the cases open writers synchronously on paths not written yet.
 */
async function openRig(
	url: string,
	options: { claims?: boolean; connection?: Record<string, string> } = {},
): Promise<Rig> {
	const db = await openLeaseDb("postgres", url);
	const target = new URL(url);
	const proxy = await startCountingProxy({ upstreamHost: target.hostname, upstreamPort: Number(target.port || 5432) });
	const proxiedUrl = new URL(url);
	proxiedUrl.hostname = proxy.host;
	proxiedUrl.port = String(proxy.port);
	const client = new SQL(proxiedUrl.href, { max: 1, idleTimeout: 0, connection: options.connection });
	const claims = options.claims ?? true;
	const storage = await SqlSessionStorage.create({
		client,
		table: db.table,
		leaseTable: db.leaseTable,
		claims,
		lease: STILL,
	});
	await storage.refresh();
	const file = path.join(db.dir.path(), "sessions", "-append-", `2026-12-05T00-00-00-000Z_${ID}.jsonl`);
	const release = claims ? await storage.acquireSessionClaim?.(ID, file) : undefined;
	if (claims && !release) throw new Error("the store did not claim the session");
	return {
		db,
		proxy,
		storage,
		file,
		proxied: proxiedUrl.href,
		async measure(run) {
			proxy.reset();
			await run();
			const counts = proxy.counts();
			return {
				roundTrips: counts.total.readyForQuery,
				parses: counts.total.clientMessages.P ?? 0,
				newConnections: counts.total.newConnections,
				statements: counts.connections.flatMap(connection => connection.statements),
			};
		},
		async [Symbol.asyncDispose]() {
			try {
				release?.();
				await storage.drain().catch(() => undefined);
				await client.end();
				await proxy.close();
			} finally {
				await db[Symbol.asyncDispose]();
			}
		},
	};
}

/** `file`'s header, written whole, and a writer on it, warmed by one append so its statements are prepared. */
async function warmWriter(rig: Rig): Promise<{ writer: SessionStorageWriter; stored: string }> {
	const header = transcript(ID, "append round trips");
	await rig.storage.writeText(rig.file, header);
	const writer = rig.storage.openWriter(rig.file);
	await writer.append(line(0));
	return { writer, stored: header + line(0) };
}

/** Append `lines` as the writer sends a path's lines queued in one tick: one batch of appends, or one append for one. */
async function queueTogether(writer: SessionStorageWriter, lines: readonly string[]): Promise<void> {
	if (!writer.appendSync) throw new Error("the SQL store's writer appends synchronously");
	for (const text of lines) writer.appendSync(text);
	await writer.flush();
}

/** The statements of one warm append on CHAIN9, each by its first word (see {@link expectWarmAppends}). */
const ONE_REQUEST = ["BEGIN", "WITH", "INSERT", "COMMIT"];

/**
 * The shape of `requests` warm appends, one request each (U4, r6:691): four round trips each on the pool's
 * connection, nothing prepared, no new connection. The first a simple query of the opening, the read-only read, the
 * receipt lock and read, the delete of the receipt the last append released (CHAIN9 r6 section 4b, Main 2027-01-01
 * 02:19Z: inside the next journal write's transaction, so it takes no round trip) and, for a claim, the fence, with
 * only the session id, request ids and a holder token written in, and no content; the second one statement with
 * every value bound; the third the receipt's result, bound (r6 section 4 step 4, the one round trip more than
 * before CHAIN9); then `COMMIT`.
 */
function expectWarmAppends(measured: Measured, table: string, claimed: boolean, requests = 1): void {
	expect({
		roundTrips: measured.roundTrips,
		parses: measured.parses,
		newConnections: measured.newConnections,
		statements: measured.statements.map(record => record.sql.split(" ")[0] ?? ""),
	}).toEqual({
		roundTrips: 4 * requests,
		parses: 0,
		newConnections: 0,
		statements: Array.from({ length: requests }, () => ONE_REQUEST).flat(),
	});
	for (let index = 0; index < requests; index++) {
		const [first, second, third] = measured.statements.slice(4 * index, 4 * index + 3);
		const opening = first?.sql ?? "";
		expect(first?.params).toEqual([]);
		expect(opening).not.toContain("marker-");
		expect(opening).not.toContain("append-round-trips");
		// The check of the read-only default, which fails before the fence runs on a default the store honours, in
		// plain SQL: a login may have no procedural language.
		expect(opening).toContain(
			"; SELECT CAST(CASE WHEN setting = 'on' AND reset_val = 'on' THEN 'omp_read_only_default' ELSE '0' END " +
				"AS integer) FROM pg_catalog.pg_settings WHERE name = 'default_transaction_read_only'",
		);
		expect(opening).not.toContain("; DO ");
		// The receipt gate (r6 section 4 step 1), then the delete of the last request's released receipt.
		expect(opening).toMatch(
			new RegExp(
				`; SELECT pg_catalog\\.pg_advisory_xact_lock\\(\\d+, pg_catalog\\.hashtext\\(pg_catalog\\.textcat\\('"public"\\.${table}_reqs:', '[0-9a-f]{32}'\\)\\)\\)` +
					`; SELECT state, result FROM "public"\\.${table}_reqs WHERE request_id = '[0-9a-f]{32}'` +
					`; DELETE FROM "public"\\.${table}_reqs WHERE request_id IN \\('[0-9a-f]{32}'\\)(?:;|$)`,
			),
		);
		if (claimed) {
			expect(opening).toMatch(
				new RegExp(
					`; SET LOCAL lock_timeout = 2000; SELECT holder FROM "public"\\.${table}_leases WHERE session_id = '${ID}' ` +
						`AND holder = '[0-9a-f]{32}' FOR SHARE; SET LOCAL lock_timeout TO DEFAULT$`,
				),
			);
		} else expect(opening).not.toContain("lock_timeout = 2000");
		expect(second?.sql.startsWith("WITH size AS MATERIALIZED (")).toBe(true);
		expect(second?.params.length).toBeGreaterThan(0);
		expect(second?.params.some(value => value?.includes("marker-"))).toBe(true);
		expect(third?.sql).toBe(`INSERT INTO "public".${table}_reqs (request_id, state, result) VALUES ($1, 'done', $2)`);
	}
}

/** A measured call's round trips, prepares and statements, each by its first word. */
interface Shape {
	roundTrips: number;
	parses: number;
	statements: string[];
}

function shapeOf(measured: Measured): Shape {
	return {
		roundTrips: measured.roundTrips,
		parses: measured.parses,
		statements: measured.statements.map(record => record.sql.split(" ")[0] ?? ""),
	};
}

/** The session ids the id table holds for `file`. */
async function idRowsOf(rig: Rig, file: string): Promise<unknown[]> {
	return (await rig.db.sql(`SELECT session_id FROM ${rig.db.table}_ids WHERE path = @1`, [file])).map(
		row => row.session_id,
	);
}

/**
 * The pid of a backend of `db`'s database, other than those of `except`, that waits for a lock: an append's fence,
 * while another transaction holds the lease row.
 */
async function fenceWaiter(db: LeaseDb, except: readonly number[] = []): Promise<number> {
	const deadline = performance.now() + 10_000;
	for (;;) {
		const rows = await db.sql(
			"SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database() " +
				"AND pid <> pg_backend_pid()",
		);
		const pid = rows.map(row => Number(row.pid)).find(found => !except.includes(found));
		if (pid !== undefined) return pid;
		if (performance.now() > deadline) throw new Error("no append's fence came to wait for the lease row");
		// The server's lock queue gives the test no event to await, so it is read again.
		await Bun.sleep(20);
	}
}

/** End backend `pid` as an operator's `pg_terminate_backend` does, and wait until it is gone. */
async function terminate(db: LeaseDb, pid: number): Promise<void> {
	await db.sql("SELECT pg_terminate_backend(@1)", [pid]);
	await until(
		async () => (await db.sql("SELECT 1 FROM pg_stat_activity WHERE pid = @1", [pid])).length === 0,
		10_000,
		{
			what: `backend ${pid} to end`,
		},
	);
}

/** Another holder takes {@link ID}'s lease over, as a takeover would. */
async function takeLease(db: LeaseDb): Promise<void> {
	await db.sql(`UPDATE ${db.leaseTable} SET holder = 'another-holder' WHERE session_id = @1`, [ID]);
}

/** A forwarder to a PostgreSQL server that drops a client's connection on command (see {@link droppingProxy}). */
interface DroppingProxy {
	/** The server's URL, through the forwarder. */
	readonly url: string;
	/** Drop the connection that sends the next simple query beginning with `BEGIN`, before any byte of it goes on. */
	arm(): void;
	/** How many connections it dropped. */
	dropped(): number;
	close(): Promise<void>;
}

/**
 * A TCP forwarder to `url`'s server that, once armed, drops the client's connection, unanswered, at its next simple
 * query that begins with `BEGIN` (an append's first round trip), as a network or a pooler can.
 */
async function droppingProxy(url: string): Promise<DroppingProxy> {
	const target = new URL(url);
	let armed = false;
	let dropped = 0;
	const sockets = new Set<net.Socket>();
	const server = net.createServer(client => {
		const upstream = net.connect(Number(target.port || 5432), target.hostname);
		for (const socket of [client, upstream]) {
			sockets.add(socket);
			socket.on("error", () => undefined);
			socket.on("close", () => {
				sockets.delete(socket);
				client.destroy();
				upstream.destroy();
			});
		}
		client.on("data", (chunk: Buffer) => {
			// A simple query message: `Q`, its length in 4 bytes, then its text.
			if (armed && chunk[0] === 0x51 && chunk.toString("utf8", 5, 10) === "BEGIN") {
				armed = false;
				dropped++;
				client.destroy();
				return;
			}
			upstream.write(chunk);
		});
		upstream.on("data", (chunk: Buffer) => client.write(chunk));
	});
	const listening = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const address = server.address();
	const proxied = new URL(url);
	proxied.hostname = "127.0.0.1";
	proxied.port = String(typeof address === "object" && address !== null ? address.port : 0);
	return {
		url: proxied.href,
		arm: () => {
			armed = true;
		},
		dropped: () => dropped,
		close: () => {
			const closed = Promise.withResolvers<void>();
			for (const socket of sockets) socket.destroy();
			server.close(() => closed.resolve());
			return closed.promise;
		},
	};
}

describe.skipIf(!URL_ENV)("SqlSessionStorage on PostgreSQL appends in four round trips", () => {
	const url = URL_ENV ?? "";
	const originalAgentDir = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-sql-append-rt-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(originalAgentDir);
		agentDir?.removeSync();
	});

	it(
		"takes 4 round trips for an append of 1, 5 and 50 lines, and 4 for each line of a batch of 5 and 50, and stores their bytes exactly",
		async () => {
			// If this regresses, every transcript line on PostgreSQL costs more round trips than four (three before
			// CHAIN9's receipt statement, eight at the base), or its content travels in a simple query's text instead
			// of a bound value.
			await using rig = await openRig(url);
			const warm = await warmWriter(rig);
			const writer = warm.writer;
			let stored = warm.stored;
			let n = 1;
			const next = (count: number): string[] => Array.from({ length: count }, () => line(n++));
			const counts: Record<string, number> = {};
			for (const count of [1, 5, 50]) {
				const text = next(count).join("");
				const measured = await rig.measure(() => writer.append(text));
				expectWarmAppends(measured, rig.db.table, true);
				counts[`append of ${count}`] = measured.roundTrips;
				stored += text;
			}
			for (const count of [5, 50]) {
				const lines = next(count);
				const measured = await rig.measure(() => queueTogether(writer, lines));
				// U4 (r6:691): one request per `appendSync` call, so the batch is `count` requests, each in its own
				// transaction, whose one statement carries its own line (the proxy keeps a value's first 512
				// characters).
				expectWarmAppends(measured, rig.db.table, true, count);
				const contents = measured.statements
					.filter(record => record.sql.startsWith("WITH size AS"))
					.map(record => record.params.filter(value => value?.includes("marker-")));
				expect(contents.map(values => values.length)).toEqual(lines.map(() => 1));
				expect(contents.every((values, index) => values[0]?.startsWith(lines[index]?.slice(0, 100) ?? "?"))).toBe(
					true,
				);
				counts[`${count} lines queued together`] = measured.roundTrips;
				stored += lines.join("");
			}
			expect(counts).toEqual({
				"append of 1": 4,
				"append of 5": 4,
				"append of 50": 4,
				// One append per line: the backend's batch is deleted (r6 section 13, 2027-01-01 03:57Z).
				"5 lines queued together": 20,
				"50 lines queued together": 200,
			});
			await writer.close();
			expect((await rig.db.row(rig.file))?.content).toBe(stored);
			expect(await rig.storage.readText(rig.file)).toBe(stored);
			const reader = await rig.db.open({ claims: false });
			expect(await reader.readText(rig.file)).toBe(stored);
		},
		TIMEOUT,
	);

	it(
		"takes 4 round trips for an append of a store that claims no sessions, with no fence",
		async () => {
			await using rig = await openRig(url, { claims: false });
			const { writer, stored } = await warmWriter(rig);
			const measured = await rig.measure(() => writer.append(line(1)));
			expectWarmAppends(measured, rig.db.table, false);
			await writer.close();
			expect((await rig.db.row(rig.file))?.content).toBe(stored + line(1));
		},
		TIMEOUT,
	);

	it(
		"sets the id row of a first append at offset 0 in the same statement",
		async () => {
			await using rig = await openRig(url);
			const writer = rig.storage.openWriter(rig.file);
			const header = transcript(ID, "first append");
			await writer.append(header);
			await writer.close();
			const ids = await rig.db.sql(`SELECT path, session_id FROM ${rig.db.table}_ids WHERE path = @1`, [rig.file]);
			expect(ids).toEqual([{ path: rig.file, session_id: ID }]);
			expect((await rig.db.row(rig.file))?.content).toBe(header);
		},
		TIMEOUT,
	);

	it(
		"sets the id row of appends that complete the header line after a title slot, in 4 round trips each",
		async () => {
			// If this regresses, an append that completes the header line past offset 0 (the header after a title slot
			// appended alone, a header line cut across appends, a batch of its pieces) costs PostgreSQL a statement
			// more, or leaves the file without its id row.
			await using rig = await openRig(url);
			const writer = rig.storage.openWriter(rig.file);
			// At offset 0, with no header line yet: no row. It also prepares the statement the appends below use.
			await writer.append(SLOT);
			const header = transcript(ID.toUpperCase(), "cut header");
			// Three pieces of the header line: its end is in the third.
			expect(header.indexOf("\n")).toBeGreaterThan(45);
			const shapes: Array<{ ids: unknown[]; shape: Shape }> = [];
			for (const piece of [header.slice(0, 20), header.slice(20, 45), header.slice(45), transcript(ID, "later")]) {
				const measured = await rig.measure(() => writer.append(piece));
				shapes.push({ ids: await idRowsOf(rig, rig.file), shape: shapeOf(measured) });
			}
			// CHAIN9: the receipt's result is the one statement more (r6 section 4 step 4).
			const fourRoundTrips = { roundTrips: 4, parses: 0, statements: ONE_REQUEST };
			// The piece that holds the header line's end names the row, its ASCII letters in lower case; a later
			// header changes nothing.
			expect(shapes).toEqual([
				{ ids: [], shape: fourRoundTrips },
				{ ids: [], shape: fourRoundTrips },
				{ ids: [ID], shape: fourRoundTrips },
				{ ids: [ID], shape: fourRoundTrips },
			]);
			await writer.close();
			// The header's pieces queued together after the slot: one batch, from byte 256, in its one statement.
			const batched = path.join(path.dirname(rig.file), `2026-12-05T00-00-01-000Z_${ID}.jsonl`);
			const unclaimed = await rig.db.open({ claims: false });
			const batchWriter = unclaimed.openWriter(batched);
			await batchWriter.append(SLOT);
			const second = transcript(ID, "batched header");
			await queueTogether(batchWriter, [second.slice(0, 30), second.slice(30)]);
			await batchWriter.close();
			expect(await idRowsOf(rig, batched)).toEqual([ID]);
			expect((await rig.db.row(batched))?.content).toBe(SLOT + second);
		},
		TIMEOUT,
	);

	it(
		"keeps a leading U+FEFF: a header line completed after one gets the row storedSessionHeader gives, none",
		async () => {
			// If this regresses, the append statement reads the bytes before it without the byte order mark the file
			// starts with, which JSON.parse refuses, and gives the file an id row no other write would.
			await using rig = await openRig(url, { claims: false });
			const header = transcript(ID, "after a byte order mark");
			const withMark = `\ufeff${header}`;
			expect({ marked: storedSessionId(withMark), plain: storedSessionId(header) }).toEqual({
				marked: undefined,
				plain: ID,
			});
			const plain = path.join(path.dirname(rig.file), `2026-12-05T00-00-02-000Z_${ID}.jsonl`);
			const shapes: Shape[] = [];
			for (const [file, body] of [
				[rig.file, withMark],
				[plain, header],
			] as const) {
				const writer = rig.storage.openWriter(file);
				// Part of the header line, then the rest: the second append completes it, past offset 0.
				await writer.append(body.slice(0, 30));
				shapes.push(shapeOf(await rig.measure(() => writer.append(body.slice(30)))));
				await writer.close();
				expect((await rig.db.row(file))?.content).toBe(body);
			}
			// CHAIN9: the receipt's result is the one statement more (r6 section 4 step 4).
			const fourRoundTrips = { roundTrips: 4, parses: 0, statements: ONE_REQUEST };
			expect(shapes).toEqual([fourRoundTrips, fourRoundTrips]);
			expect({ marked: await idRowsOf(rig, rig.file), plain: await idRowsOf(rig, plain) }).toEqual({
				marked: [],
				plain: [ID],
			});
		},
		TIMEOUT,
	);

	it(
		"reads the bytes before an append as the session row it locked holds them, when a full write raced it",
		async () => {
			// If this regresses, an append that waited for the session row while another store's full write left
			// the title slot alone counts the newlines of the bytes its statement's snapshot holds, from before that
			// write, and the header it completes gets no id row.
			await using rig = await openRig(url, { claims: false });
			const other = await rig.db.open({ claims: false });
			const writer = rig.storage.openWriter(rig.file);
			// A file of two newlines and more, at offset 0: it prepares the statement the append below uses.
			const otherId = "01a1f600-0000-7000-8000-0000000000ff";
			await writer.append(SLOT + transcript(otherId, "replaced"));
			expect(await idRowsOf(rig, rig.file)).toEqual([otherId]);
			// Another transaction holds the session row, so the full write, then the append, wait for it.
			const locker = new SQL(url, { max: 1 });
			const locked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const holding = locker.begin(async transaction => {
				await transaction.unsafe(`SELECT byte_len FROM ${rig.db.table} WHERE path = $1 FOR UPDATE`, [rig.file]);
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			const lockWaiters = async (count: number): Promise<void> => {
				const deadline = performance.now() + 10_000;
				for (;;) {
					const [row] = await rig.db.sql(
						"SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() " +
							"AND wait_event_type = 'Lock'",
					);
					if (Number(row?.n) >= count) return;
					if (performance.now() > deadline) throw new Error(`${count} lock waiters never came`);
					// The server's lock queue gives the test no event to await, so it is read again.
					await Bun.sleep(20);
				}
			};
			try {
				const rewrite = other.writeText(rig.file, SLOT);
				await lockWaiters(1);
				const header = transcript(ID, "after the rewrite");
				const measured = rig.measure(() => writer.append(header));
				await lockWaiters(2);
				release.resolve();
				await holding;
				await rewrite;
				// The append's statement found its snapshot older than the row it locked: the store read the bytes
				// before the append again, after it, in statements of its own, and the header it completed after
				// the slot named the row.
				const shape = shapeOf(await measured);
				await writer.close();
				expect({
					ids: await idRowsOf(rig, rig.file),
					content: (await rig.db.row(rig.file))?.content,
					first: shape.statements.slice(0, 2),
					last: shape.statements.at(-1),
					rolledBack: shape.statements.includes("ROLLBACK"),
					// More than one request's four statements (CHAIN9: the receipt's result is the fourth).
					readAgain: shape.statements.length > ONE_REQUEST.length,
				}).toEqual({
					ids: [ID],
					content: SLOT + header,
					first: ["BEGIN", "WITH"],
					last: "COMMIT",
					rolledBack: false,
					readAgain: true,
				});
			} finally {
				release.resolve();
				await holding.catch(() => undefined);
				await locker.end();
			}
		},
		TIMEOUT,
	);

	it(
		"gives a header completed past offset 0 the row a full write of its bytes gives, leaving to the store what PostgreSQL cannot read",
		async () => {
			// If this regresses, an append that completes a header PostgreSQL reads otherwise than JSON.parse (JSON
			// that jsonb refuses, a nesting past what the statement parses) gives the file another row than a full
			// write of the same bytes, or none, or fails on the server's stack.
			const probe = new SQL(url, { max: 1 });
			const [role] = (await probe.unsafe(
				"SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user",
			)) as Array<{
				rolsuper: boolean;
			}>;
			await probe.end();
			// A superuser runs the store's connections at the smallest max_stack_depth, so no read here may need more.
			const connection = role?.rolsuper ? { max_stack_depth: "100kB" } : undefined;
			await using rig = await openRig(url, { claims: false, connection });
			if (connection) {
				const check = new SQL(url, { max: 1, connection });
				expect((await check.unsafe("SHOW max_stack_depth")) as unknown[]).toEqual([{ max_stack_depth: "100kB" }]);
				await check.end();
			}
			const turnLine = `${JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "t" } })}\n`;
			const header = (id: string, extra = ""): string =>
				`{"type":"session","version":3,"id":"${id}","timestamp":"2026-11-17T00:00:00.000Z","cwd":"/project"${extra}}\n`;
			const nested = (levels: number): string => `,"deep":${"[".repeat(levels - 1)}${"]".repeat(levels - 1)}`;
			// A first line shaped as a title slot with `v` written as given: a slot only where JSON.parse reads it as 1.
			const slotWithV = (v: string): string =>
				`{"type":"title","v":${v},"title":"T","updatedAt":"2026-12-05T00:00:00.000Z","pad":""}\n`;
			const cases: Array<{ name: string; body: string; statement: "decides" | "leaves it to the store" }> = [
				{ name: "an id holding U+FFFF", body: header(`${ID}\uffff`), statement: "decides" },
				{
					name: "1e1000000 in another field",
					body: header(ID, ',"n":1e1000000'),
					statement: "leaves it to the store",
				},
				{
					name: "an escaped U+0000 in another field",
					body: header(ID, ',"note":"a\\u0000b"'),
					statement: "leaves it to the store",
				},
				{ name: "nested 64 levels, the statement's cap", body: header(ID, nested(64)), statement: "decides" },
				{ name: "nested 65 levels", body: header(ID, nested(65)), statement: "leaves it to the store" },
				{ name: "nested 1,000 levels", body: header(ID, nested(1000)), statement: "leaves it to the store" },
				{ name: "nested 1,001 levels", body: header(ID, nested(1001)), statement: "decides" },
				{
					name: "a title slot whose v JSON.parse reads as 1 (1.0000000000000001), then the header",
					body: slotWithV("1.0000000000000001") + header(ID),
					statement: "decides",
				},
				{
					name: "a first line whose v JSON.parse reads as no 1 (1.0000000000000003), then a header",
					body: slotWithV("1.0000000000000003") + header(ID),
					statement: "decides",
				},
				{
					name: "an id of 100 characters past U+FFFF (200 UTF-16 units in 400 bytes)",
					body: header("😀".repeat(100)),
					statement: "leaves it to the store",
				},
			];
			const dir = path.dirname(rig.file);
			const results: unknown[] = [];
			for (const [index, { name, body: line }] of cases.entries()) {
				const body = line + turnLine;
				const full = path.join(dir, `full-${index}.jsonl`);
				const appended = path.join(dir, `appended-${index}.jsonl`);
				await rig.storage.writeText(full, body);
				const writer = rig.storage.openWriter(appended);
				// Part of the header line at offset 0, then the rest, which completes it past offset 0.
				await writer.append(body.slice(0, 30));
				const shape = shapeOf(await rig.measure(() => writer.append(body.slice(30))));
				await writer.close();
				// One request's four statements (CHAIN9: the receipt's result is the fourth), and no read after them.
				const decided = shape.statements.length === ONE_REQUEST.length && shape.statements.at(-1) === "COMMIT";
				results.push({
					name,
					rule: storedSessionId(body) ?? null,
					full: await idRowsOf(rig, full),
					appended: await idRowsOf(rig, appended),
					stored: (await rig.db.row(appended))?.content === body,
					statement: decided ? "decides" : "leaves it to the store",
					roundTrips: shape.roundTrips,
				});
				expect({ name, first: shape.statements.slice(0, 2), last: shape.statements.at(-1) }).toEqual({
					name,
					first: ["BEGIN", "WITH"],
					last: "COMMIT",
				});
			}
			console.log("UNDECIDED_CASES", JSON.stringify(results));
			const row = (id: string | null) => (id === null ? [] : [id]);
			expect(results).toEqual(
				cases.map(({ name, body, statement }) => {
					const rule = storedSessionId(body + turnLine) ?? null;
					return {
						name,
						rule,
						full: row(rule),
						appended: row(rule),
						stored: true,
						statement,
						roundTrips: statement === "decides" ? 4 : expect.any(Number),
					};
				}),
			);
		},
		TIMEOUT,
	);

	it(
		"completes a header while another transaction holds the session row FOR KEY SHARE, and gives it its row",
		async () => {
			// If this regresses, an append whose session row's xmax is a MultiXact (another transaction's key-share
			// lock beside the append's update) trusts or drops the count of the bytes before it, and the header it
			// completes gets no row, or a wrong one.
			await using rig = await openRig(url, { claims: false });
			const writer = rig.storage.openWriter(rig.file);
			await writer.append(SLOT);
			const locker = new SQL(url, { max: 1 });
			const locked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const holding = locker.begin(async transaction => {
				await transaction.unsafe(`SELECT path FROM ${rig.db.table} WHERE path = $1 FOR KEY SHARE`, [rig.file]);
				locked.resolve();
				await release.promise;
			});
			try {
				await locked.promise;
				const header = transcript(ID, "beside a key share");
				// A key-share lock does not block the append's update of byte_len and mtime_ms.
				const shape = shapeOf(await rig.measure(() => writer.append(header)));
				release.resolve();
				await holding;
				await writer.close();
				console.log("MULTIXACT_APPEND", JSON.stringify(shape));
				expect({
					ids: await idRowsOf(rig, rig.file),
					rule: storedSessionId(SLOT + header),
					content: (await rig.db.row(rig.file))?.content,
					first: shape.statements.slice(0, 2),
					last: shape.statements.at(-1),
				}).toEqual({ ids: [ID], rule: ID, content: SLOT + header, first: ["BEGIN", "WITH"], last: "COMMIT" });
			} finally {
				release.resolve();
				await holding.catch(() => undefined);
				await locker.end();
			}
		},
		TIMEOUT,
	);

	it(
		"refuses an append once another holder took the lease, with SessionLeaseLostError, writing nothing",
		async () => {
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			await rig.db.sql(`UPDATE ${rig.db.leaseTable} SET holder = 'another-holder' WHERE session_id = @1`, [ID]);
			const error = await rejection(writer.append(line(1)));
			expect(error).toBeInstanceOf(SessionLeaseLostError);
			expect(error).toMatchObject({ path: rig.file, sessionId: ID });
			expect(rig.storage.sessionClaimLost?.(ID)).toBe(true);
			await writer.close().catch(() => undefined);
			expect((await rig.db.row(rig.file))?.content).toBe(stored);
		},
		TIMEOUT,
	);

	it(
		"refuses an append onto a size another writer changed, with SessionWriteConflictError, writing nothing",
		async () => {
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			// Another writer that claims nothing appends behind this store's back.
			const foreign = line(99);
			const before = Buffer.byteLength(stored);
			await rig.db.sql(`INSERT INTO ${rig.db.table}_parts (path, start_offset, content) VALUES (@1, @2, @3)`, [
				rig.file,
				before,
				foreign,
			]);
			await rig.db.sql(`UPDATE ${rig.db.table} SET byte_len = byte_len + @1 WHERE path = @2`, [
				Buffer.byteLength(foreign),
				rig.file,
			]);
			const error = await rejection(writer.append(line(1)));
			expect(error).toBeInstanceOf(SessionWriteConflictError);
			expect(error).toMatchObject({
				path: rig.file,
				expectedSize: before,
				actualSize: before + Buffer.byteLength(foreign),
			});
			await writer.close().catch(() => undefined);
			expect((await rig.db.row(rig.file))?.content).toBe(stored + foreign);
		},
		TIMEOUT,
	);

	it(
		"refuses an append where the session keeps a read-only default, naming the setting, writing nothing",
		async () => {
			await using rig = await openRig(url, { claims: false });
			const { writer, stored } = await warmWriter(rig);
			await writer.close();
			const readOnly = new SQL(rig.proxied, {
				max: 1,
				idleTimeout: 0,
				connection: { default_transaction_read_only: "on" },
			});
			try {
				const refusing = await SqlSessionStorage.create({
					client: readOnly,
					table: rig.db.table,
					createTable: false,
				});
				// A store loads no row when it opens: its writer's path is loaded by a read, which the default allows.
				await refusing.load({ paths: [rig.file] });
				const readOnlyWriter = refusing.openWriter(rig.file);
				const error = await rejection(readOnlyWriter.append(line(1)));
				expect(String(error)).toContain("default_transaction_read_only");
				await readOnlyWriter.close().catch(() => undefined);
				expect((await rig.db.row(rig.file))?.content).toBe(stored);
			} finally {
				await readOnly.end();
			}
		},
		TIMEOUT,
	);

	it(
		"refuses an append where the session keeps a read-only default under exit_on_error once, with the read-only error, on one connection, writing nothing",
		async () => {
			// If this regresses, the check's refusal, which exit_on_error turns into a FATAL that ends the connection,
			// reads as an ended connection: the store runs the append again on a new one and then throws the raw
			// `invalid input syntax for type integer` of the check's mark.
			await using rig = await openRig(url, { claims: false });
			const { writer, stored } = await warmWriter(rig);
			await writer.close();
			const readOnly = new SQL(rig.proxied, {
				max: 1,
				idleTimeout: 0,
				connection: { default_transaction_read_only: "on", exit_on_error: "on" },
			});
			try {
				const refusing = await SqlSessionStorage.create({
					client: readOnly,
					table: rig.db.table,
					createTable: false,
				});
				// Loaded by a read before the measurement starts (see above).
				await refusing.load({ paths: [rig.file] });
				const readOnlyWriter = refusing.openWriter(rig.file);
				rig.proxy.reset();
				const error = await rejection(readOnlyWriter.append(line(1)));
				// A FATAL gets no ReadyForQuery, so the proxy keeps no statement record of it: the openings sent are
				// counted as the simple queries the client sent.
				const counts = rig.proxy.counts();
				await readOnlyWriter.close().catch(() => undefined);
				expect({
					error: String(error),
					attempts: counts.total.clientMessages.Q ?? 0,
					newConnections: counts.total.newConnections,
				}).toEqual({
					error: expect.stringContaining("keeps a read-only default (default_transaction_read_only = on)"),
					attempts: 1,
					newConnections: 0,
				});
				expect((await rig.db.row(rig.file))?.content).toBe(stored);
			} finally {
				await readOnly.end();
			}
		},
		TIMEOUT,
	);

	it(
		"refuses an append where the session keeps a read-only default before its fence waits for a lock",
		async () => {
			// If this regresses, the fence runs first and a lock it waits for past 2 s refuses the append as a lost
			// lease, where the read-only default refuses it at once.
			// The rig's store holds the session's claim, so the lease table is there, and another store's fence of
			// the session is the fence of a session it holds no claim on.
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			await writer.close();
			// Another client holds the session's advisory lock, which a fence of a session no claim covers waits for.
			const locker = new SQL(url, { max: 1 });
			const leaseKey = `"public".${rig.db.leaseTable}:`;
			await locker.unsafe(
				"SELECT pg_catalog.pg_advisory_lock(7302512, pg_catalog.hashtext(pg_catalog.textcat($1::text, $2::text)))",
				[leaseKey, ID],
			);
			const readOnly = new SQL(rig.proxied, {
				max: 1,
				idleTimeout: 0,
				connection: { default_transaction_read_only: "on" },
			});
			try {
				const refusing = await SqlSessionStorage.create({
					client: readOnly,
					table: rig.db.table,
					leaseTable: rig.db.leaseTable,
					claims: true,
					createTable: false,
					lease: STILL,
				});
				// Loaded by a read before the timer starts (see above); the read waits for no lock.
				await refusing.load({ paths: [rig.file] });
				const readOnlyWriter = refusing.openWriter(rig.file);
				const started = performance.now();
				const error = await rejection(readOnlyWriter.append(line(1)));
				const waitedMs = performance.now() - started;
				expect({ error: String(error), beforeTheFenceBound: waitedMs < 1500 }).toEqual({
					error: expect.stringContaining("default_transaction_read_only"),
					beforeTheFenceBound: true,
				});
				await readOnlyWriter.close().catch(() => undefined);
				expect((await rig.db.row(rig.file))?.content).toBe(stored);
			} finally {
				await readOnly.end();
				await locker.end();
			}
		},
		TIMEOUT,
	);

	/**
	 * A line whose text PostgreSQL refuses: its text type holds no NUL, so the server refuses the bound value (22021).
	 * Written out, since `JSON.stringify` escapes a NUL.
	 */
	const refused = '{"type":"custom","customType":"nul","data":"a\u0000b"}\n';

	it(
		"fails an append whose statement the server refuses with that error, writing nothing",
		async () => {
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			expect(await rejection(writer.append(refused))).toMatchObject({ errno: "22021" });
			await writer.close().catch(() => undefined);
			expect((await rig.db.row(rig.file))?.content).toBe(stored);
		},
		TIMEOUT,
	);

	it(
		"sends each line of a batch as its own request: the line before one the server refuses lands, that one fails, the one after it is not sent",
		async () => {
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			// U4 (r6:691): one request per `appendSync` call, so no statement carries the three lines and nothing rolls
			// back whole (r6 section 11 removes the batch's line-by-line fallback). The line before the refused one
			// lands in its own request, the refused one fails (22021, before its `COMMIT`: not sent), and the one after
			// it is not sent, as before.
			const nul = '"customType":"nul"';
			const measured = await rig.measure(async () => {
				expect(await rejection(queueTogether(writer, [line(1), refused, line(2)]))).toMatchObject({
					errno: "22021",
				});
			});
			const carried = (record: StatementRecord): string[] =>
				["marker-1", nul, "marker-2"].filter(mark => record.params.some(value => value?.includes(mark)));
			expect(
				measured.statements
					.filter(record => record.sql.startsWith("WITH size AS"))
					.map(record => ({ failed: record.error !== undefined, carried: carried(record) })),
			).toEqual([
				{ failed: false, carried: ["marker-1"] },
				{ failed: true, carried: [nul] },
			]);
			await writer.close().catch(() => undefined);
			expect((await rig.db.row(rig.file))?.content).toBe(stored + line(1));
		},
		TIMEOUT,
	);

	it(
		"lands a blob a delete took after it landed again, and appends the line naming it",
		async () => {
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			const image = Buffer.from("the bytes of an image a delete takes while a line names it");
			const hash = new Bun.SHA256().update(image).digest("hex");
			// This machine's blob store holds it, so the store can land it again.
			await Bun.write(path.join(getBlobsDir(), hash), image);
			rig.storage.blobTier.store(hash, image, "image/png");
			await rig.storage.drain();
			// Another session's delete takes the row once it landed.
			await rig.db.sql(`DELETE FROM ${rig.db.table}_blobs WHERE sha256 = @1`, [hash]);
			const naming = `${JSON.stringify({ type: "custom", customType: "image", data: `blob:sha256:${hash}` })}\n`;
			await writer.append(naming);
			await writer.close();
			expect((await rig.db.row(rig.file))?.content).toBe(stored + naming);
			expect(await rig.db.sql(`SELECT sha256 FROM ${rig.db.table}_blobs WHERE sha256 = @1`, [hash])).toEqual([
				{ sha256: hash },
			]);
			expect(await rig.db.sql(`SELECT path FROM ${rig.db.table}_refs WHERE sha256 = @1`, [hash])).toEqual([
				{ path: rig.file },
			]);
		},
		TIMEOUT,
	);

	it(
		"waits for the session row another transaction holds for 5 s, then appends",
		async () => {
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			const locker = new SQL(url, { max: 1 });
			const locked = Promise.withResolvers<void>();
			const holding = locker.begin(async transaction => {
				await transaction.unsafe(`SELECT byte_len FROM ${rig.db.table} WHERE path = $1 FOR UPDATE`, [rig.file]);
				locked.resolve();
				// A real wait: the lock is the server's.
				await Bun.sleep(5000);
			});
			await locked.promise;
			const started = performance.now();
			await writer.append(line(1));
			const waitedMs = performance.now() - started;
			await holding;
			await locker.end();
			await writer.close();
			expect({ waitedAtLeast: waitedMs >= 4500 }).toEqual({ waitedAtLeast: true });
			expect((await rig.db.row(rig.file))?.content).toBe(stored + line(1));
		},
		TIMEOUT,
	);

	it(
		"refuses an append past the fence's lock bound while keeping the claim and writing nothing",
		async () => {
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			const unlock = await rig.db.lockLeaseRow(ID);
			const started = performance.now();
			let error: unknown;
			try {
				error = await rejection(writer.append(line(1)));
			} finally {
				await unlock();
			}
			const waitedMs = performance.now() - started;
			expect(isSessionStoreOutage(error)).toBe(true);
			expect(error).toMatchObject({ cause: { errno: "55P03" } });
			expect({ withinTheFenceBound: waitedMs >= 1900 && waitedMs < 4500 }).toEqual({ withinTheFenceBound: true });
			expect(rig.storage.sessionClaimLost?.(ID)).toBe(false);
			await writer.close().catch(() => undefined);
			expect((await rig.db.row(rig.file))?.content).toBe(stored);
		},
		TIMEOUT,
	);

	it(
		"fails an append whose fence statement fails (its lease table renamed away) with that error, once, on its own connection, writing nothing",
		async () => {
			// If this regresses, an error after BEGIN in the first round trip counts as a failed opening again: the
			// store closes the connection, warns, and runs the append on up to 3 new connections.
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			const renamed = `${rig.db.table}_gone`;
			await rig.db.sql(`ALTER TABLE ${rig.db.leaseTable} RENAME TO ${renamed}`);
			const warn = spyOn(logger, "warn");
			let error: unknown;
			let measured: Measured | undefined;
			let repairs = -1;
			try {
				measured = await rig.measure(async () => {
					error = await rejection(writer.append(line(1)));
				});
				repairs = warn.mock.calls.filter(([message]) => message === REPAIR_WARNING).length;
			} finally {
				warn.mockRestore();
				await rig.db.sql(`ALTER TABLE ${renamed} RENAME TO ${rig.db.leaseTable}`);
			}
			expect({
				error,
				shape: measured && shapeOf(measured),
				newConnections: measured?.newConnections,
				repairs,
			}).toEqual({
				error: expect.objectContaining({ errno: "42P01" }),
				shape: { roundTrips: 2, parses: 0, statements: ["BEGIN", "COMMIT"] },
				newConnections: 0,
				repairs: 0,
			});
			await writer.close().catch(() => undefined);
			expect((await rig.db.row(rig.file))?.content).toBe(stored);
		},
		TIMEOUT,
	);

	for (const lease of ["held", "lost"] as const) {
		it(
			`runs an append once more on a new connection where the server ended its pooled connection while it sat reserved and idle, the lease ${lease}: ${lease === "held" ? "the line stored once" : "refused with SessionLeaseLostError, nothing written"}`,
			async () => {
				// If this regresses, an idle pooled connection a server ended (a restart, an idle timeout) fails the
				// append that uses it next, where the base ran it again on a new one; or the attempt after it does not
				// read its fence again and writes under a lease another holder took.
				await using rig = await openRig(url, { claims: false });
				const ended: number[] = [];
				let armed = false;
				const storage = await rig.db.open({
					lease: STILL,
					wrap: client => ({
						...client,
						options: client.options,
						unsafe: client.unsafe.bind(client),
						...reserveWrapped(client, connection => ({
							async unsafe(query: string, values?: unknown[]) {
								if (armed) {
									armed = false;
									// The server ends this reserved connection's backend while it sits idle, before the
									// store's first statement on it.
									const [row] = (await connection.unsafe("SELECT pg_backend_pid() AS pid")) as Array<{
										pid: number;
									}>;
									const pid = Number(row?.pid);
									await terminate(rig.db, pid);
									ended.push(pid);
								}
								return connection.unsafe(query, values);
							},
						})),
					}),
				});
				const release = await storage.acquireSessionClaim?.(ID, rig.file);
				const header = transcript(ID, "an idle connection ended");
				const writer = storage.openWriter(rig.file);
				await writer.append(header);
				if (lease === "lost") await takeLease(rig.db);
				armed = true;
				const error = await writer.append(line(1)).then(
					() => undefined,
					(err: unknown) => err,
				);
				await writer.close().catch(() => undefined);
				const lost = storage.sessionClaimLost?.(ID);
				release?.();
				expect({ ended: ended.length, error, lost, content: (await rig.db.row(rig.file))?.content }).toEqual(
					lease === "held"
						? { ended: 1, error: undefined, lost: false, content: header + line(1) }
						: { ended: 1, error: expect.any(SessionLeaseLostError), lost: true, content: header },
				);
			},
			TIMEOUT,
		);

		it(
			`runs an append once more on a new connection where its connection dropped with no answer in the first round trip, the lease ${lease}: ${lease === "held" ? "the line stored once" : "refused with SessionLeaseLostError, nothing written"}`,
			async () => {
				// If this regresses, an append whose connection a network or a pooler dropped before its first round
				// trip answered fails, though nothing of it reached the server.
				await using rig = await openRig(url, { claims: false });
				const dropping = await droppingProxy(url);
				try {
					const storage = await rig.db.open({ lease: STILL, dsn: dropping.url });
					const release = await storage.acquireSessionClaim?.(ID, rig.file);
					const header = transcript(ID, "a connection dropped");
					const writer = storage.openWriter(rig.file);
					await writer.append(header);
					if (lease === "lost") await takeLease(rig.db);
					dropping.arm();
					const error = await writer.append(line(1)).then(
						() => undefined,
						(err: unknown) => err,
					);
					await writer.close().catch(() => undefined);
					const lost = storage.sessionClaimLost?.(ID);
					release?.();
					expect({
						dropped: dropping.dropped(),
						error,
						lost,
						content: (await rig.db.row(rig.file))?.content,
					}).toEqual(
						lease === "held"
							? { dropped: 1, error: undefined, lost: false, content: header + line(1) }
							: { dropped: 1, error: expect.any(SessionLeaseLostError), lost: true, content: header },
					);
				} finally {
					await dropping.close();
				}
			},
			TIMEOUT,
		);
	}

	it(
		"refuses an append whose backend ended while its fence waited, once the lease was lost meanwhile: the new connection's fence refuses it, with SessionLeaseLostError, writing nothing",
		async () => {
			// If this regresses, the attempt after an ended connection does not read its fence again, and writes
			// under a lease another holder took.
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			const locker = new SQL(url, { max: 1 });
			const locked = Promise.withResolvers<void>();
			const take = Promise.withResolvers<void>();
			const holding = locker.begin(async transaction => {
				await transaction.unsafe(`SELECT holder FROM ${rig.db.leaseTable} WHERE session_id = $1 FOR UPDATE`, [ID]);
				locked.resolve();
				await take.promise;
				// Another holder takes the lease over.
				await transaction.unsafe(
					`UPDATE ${rig.db.leaseTable} SET holder = 'another-holder' WHERE session_id = $1`,
					[ID],
				);
			});
			try {
				await locked.promise;
				const appending = rejection(writer.append(line(1)));
				const first = await fenceWaiter(rig.db);
				await terminate(rig.db, first);
				// The append runs once more on a new connection, whose fence waits for the lease row again.
				await fenceWaiter(rig.db, [first]);
				take.resolve();
				await holding;
				const error = await appending;
				expect(error).toBeInstanceOf(SessionLeaseLostError);
				expect(error).toMatchObject({ path: rig.file, sessionId: ID });
			} finally {
				take.resolve();
				await holding.catch(() => undefined);
				await locker.end();
			}
			expect(rig.storage.sessionClaimLost?.(ID)).toBe(true);
			await writer.close().catch(() => undefined);
			expect((await rig.db.row(rig.file))?.content).toBe(stored);
		},
		TIMEOUT,
	);

	it(
		"stores an append whose backend ended while its fence waited exactly once, on a new connection, while the lease still holds",
		async () => {
			// If this regresses, the append fails where its first round trip, which commits nothing, lost its
			// connection, or the attempt after it writes the line twice.
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			const unlock = await rig.db.lockLeaseRow(ID);
			let unlocked = false;
			const release = async (): Promise<void> => {
				if (unlocked) return;
				unlocked = true;
				await unlock();
			};
			let measured: Measured | undefined;
			try {
				const appending = rig.measure(() => writer.append(line(1)));
				const first = await fenceWaiter(rig.db);
				await terminate(rig.db, first);
				await fenceWaiter(rig.db, [first]);
				await release();
				measured = await appending;
			} finally {
				await release();
			}
			await writer.close();
			const content = (await rig.db.row(rig.file))?.content ?? "";
			expect({
				content: content === stored + line(1),
				once: content.split(line(1)).length - 1,
				newConnections: measured?.newConnections,
				last: measured?.statements.at(-1)?.sql,
				claimLost: rig.storage.sessionClaimLost?.(ID),
			}).toEqual({ content: true, once: 1, newConnections: 1, last: "COMMIT", claimLost: false });
		},
		TIMEOUT,
	);

	it(
		"runs an append at most once more: a second backend ended while its fence waits fails it with that error, writing nothing",
		async () => {
			// If this regresses, an append whose connections keep ending is run again and again.
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			const unlock = await rig.db.lockLeaseRow(ID);
			let error: unknown;
			let measured: Measured | undefined;
			try {
				const appending = rig.measure(async () => {
					error = await rejection(writer.append(line(1)));
				});
				const first = await fenceWaiter(rig.db);
				await terminate(rig.db, first);
				const second = await fenceWaiter(rig.db, [first]);
				await terminate(rig.db, second);
				measured = await appending;
			} finally {
				await unlock();
			}
			expect({ error, newConnections: measured?.newConnections }).toEqual({
				error: expect.objectContaining({ errno: "57P01" }),
				newConnections: 1,
			});
			expect(rig.storage.sessionClaimLost?.(ID)).toBe(false);
			await writer.close().catch(() => undefined);
			expect((await rig.db.row(rig.file))?.content).toBe(stored);
		},
		TIMEOUT,
	);

	it.skipIf(!NO_PLPGSQL_URL)(
		"appends where the login may not use plpgsql, in 4 round trips, and still refuses a read-only default the session keeps",
		async () => {
			// If this regresses, the read-only check uses a procedural language again, and every append of such a
			// login fails.
			await using rig = await openRig(NO_PLPGSQL_URL ?? "");
			const { writer, stored } = await warmWriter(rig);
			const measured = await rig.measure(() => writer.append(line(1)));
			expectWarmAppends(measured, rig.db.table, true);
			await writer.close();
			const readOnly = new SQL(rig.proxied, {
				max: 1,
				idleTimeout: 0,
				connection: { default_transaction_read_only: "on" },
			});
			try {
				const refusing = await SqlSessionStorage.create({
					client: readOnly,
					table: rig.db.table,
					createTable: false,
				});
				// Loaded by a read (see above).
				await refusing.load({ paths: [rig.file] });
				const readOnlyWriter = refusing.openWriter(rig.file);
				const error = await rejection(readOnlyWriter.append(line(2)));
				expect(String(error)).toContain("default_transaction_read_only");
				await readOnlyWriter.close().catch(() => undefined);
			} finally {
				await readOnly.end();
			}
			expect((await rig.db.row(rig.file))?.content).toBe(stored + line(1));
		},
		TIMEOUT,
	);

	for (const [encoding, encodedUrl] of [
		["SQL_ASCII", ASCII_URL],
		["LATIN1", LATIN1_URL],
	] as const) {
		it.skipIf(!encodedUrl)(
			`appends on a ${encoding} database as on a UTF8 one, and leaves the id row of a header completed past offset 0 to the store's rule`,
			async () => {
				// If this regresses, the append statement names a character the database encoding cannot hold, which
				// the planner folds and refuses (54000), and every append on such a database fails; or the statement
				// reads a header there by byte and character counts that are no UTF-8 ones.
				await using rig = await openRig(encodedUrl ?? "", { claims: false });
				// Characters every one of these encodings holds.
				const encoded = (n: number): string =>
					`${JSON.stringify({ type: "custom", customType: "encoded", id: `e${n}`, data: `marker-${n} é ü ß ñ` })}\n`;
				const header = transcript(ID, "encoded é");
				const writer = rig.storage.openWriter(rig.file);
				await writer.append(header);
				const appended = shapeOf(await rig.measure(() => writer.append(encoded(1))));
				await writer.close();
				// The slot alone, then the header past offset 0: the statement reads no header on this database, so the
				// store applies the rule after it.
				const later = path.join(path.dirname(rig.file), `2026-12-05T00-00-03-000Z_${ID}.jsonl`);
				const slotWriter = rig.storage.openWriter(later);
				await slotWriter.append(SLOT);
				const completed = shapeOf(await rig.measure(() => slotWriter.append(header)));
				await slotWriter.close();
				expect({
					content: (await rig.db.row(rig.file))?.content,
					ids: await idRowsOf(rig, rig.file),
					appended,
					later: (await rig.db.row(later))?.content,
					laterIds: await idRowsOf(rig, later),
					completed: {
						first: completed.statements.slice(0, 2),
						last: completed.statements.at(-1),
						// More than one request's four statements (CHAIN9: the receipt's result is the fourth).
						readAgain: completed.statements.length > ONE_REQUEST.length,
					},
				}).toEqual({
					content: header + encoded(1),
					ids: [ID],
					// CHAIN9: the receipt's result is the one statement more (r6 section 4 step 4).
					appended: { roundTrips: 4, parses: 0, statements: ONE_REQUEST },
					later: SLOT + header,
					laterIds: [ID],
					completed: { first: ["BEGIN", "WITH"], last: "COMMIT", readAgain: true },
				});
			},
			TIMEOUT,
		);
	}

	for (const [encoding, encodedUrl] of [
		["UTF8", URL_ENV],
		["SQL_ASCII", ASCII_URL],
	] as const) {
		it.skipIf(!encodedUrl)(
			`gives a batch whose lines cut a surrogate pair in the header the id row its stored bytes give, on a ${encoding} database`,
			async () => {
				// If this regresses, the store's rule (which decides on a database that is not UTF8) reads the batch's
				// head from its lines joined as the caller passed them, where the cut pair makes one character, while
				// each part holds its line's well-formed text, the pair's halves as two U+FFFD: the row names an id the
				// stored bytes do not hold.
				await using rig = await openRig(encodedUrl ?? "", { claims: false });
				const cutHeader = (n: number): string[] => [
					`{"type":"session","version":3,"id":"ab${n}\uD83D`,
					`\uDE00cd","timestamp":"2026-11-17T00:00:00.000Z","cwd":"/project"}\n`,
				];
				const zeroWriter = rig.storage.openWriter(rig.file);
				await queueTogether(zeroWriter, cutHeader(1));
				await zeroWriter.close();
				// The slot alone, then the header past offset 0 in one batch.
				const later = path.join(path.dirname(rig.file), `2026-12-05T00-00-04-000Z_${ID}.jsonl`);
				const slotWriter = rig.storage.openWriter(later);
				await slotWriter.append(SLOT);
				await queueTogether(slotWriter, cutHeader(2));
				await slotWriter.close();
				const held = async (file: string) => {
					const content = (await rig.db.row(file))?.content;
					return {
						content,
						rule: content === undefined ? undefined : storedSessionId(content),
						ids: await idRowsOf(rig, file),
					};
				};
				// Each half of the cut pair is stored as U+FFFD.
				const stored = (n: number): string => cutHeader(n).join("").replace("\uD83D\uDE00", "\uFFFD\uFFFD");
				expect({ atZero: await held(rig.file), afterSlot: await held(later) }).toEqual({
					atZero: { content: stored(1), rule: "ab1\uFFFD\uFFFDcd", ids: ["ab1\uFFFD\uFFFDcd"] },
					afterSlot: { content: SLOT + stored(2), rule: "ab2\uFFFD\uFFFDcd", ids: ["ab2\uFFFD\uFFFDcd"] },
				});
			},
			TIMEOUT,
		);
	}

	it(
		"Part split, PostgreSQL (Main, r6 section 13, 2027-01-01 03:57Z): the 4 MiB chunk and the 18 MB line each go in one append statement, with the whole line bound: BEGIN, WITH, the receipt's result, COMMIT",
		async () => {
			// The backend's appendBatch and the split of its parts past the statement's byte bound are deleted (Main,
			// r6 section 13, 2027-01-01 03:57Z): PostgreSQL keeps one statement for an append, whatever its length, and
			// stores the line as one part. If this regresses, a long append on PostgreSQL costs statements of its own
			// past the one that carries it, or is cut into parts it does not need.
			await using rig = await openRig(url);
			const { writer, stored } = await warmWriter(rig);
			// Whole lines up to exactly the manager's chunk (session-manager.ts SESSION_TAIL_APPEND_CHUNK_BYTES).
			const chunkLine = (n: number, bytes: number): string => {
				const shell = `${JSON.stringify({ type: "custom", customType: "chunk", id: `k${n}`, data: "" })}\n`;
				return shell.replace('"data":""', `"data":"${"x".repeat(bytes - Buffer.byteLength(shell))}"`);
			};
			const quarter = SESSION_TAIL_APPEND_CHUNK_BYTES / 4;
			const chunk = [1, 2, 3, 4].map(n => chunkLine(n, quarter)).join("");
			const control = controlLine("c-pg");
			// Whether `record` bound `text` whole: the proxy records a long value as its head and its length in characters.
			const bound = (record: StatementRecord | undefined, text: string): boolean =>
				record?.params.some(value => {
					if (value === null) return false;
					const cut = value.lastIndexOf("…(");
					return (
						value === text || (value.endsWith(`…(${text.length} chars)`) && text.startsWith(value.slice(0, cut)))
					);
				}) ?? false;
			const measured: Record<string, { shape: Shape; carried: boolean }> = {};
			for (const [name, text] of [
				["chunk", chunk],
				["control line", control],
			] as const) {
				const counted = await rig.measure(() => writer.append(text));
				measured[name] = {
					shape: shapeOf(counted),
					carried: bound(counted.statements[1], text),
				};
			}
			await writer.close();
			const content = (await rig.db.row(rig.file))?.content;
			const parts = await partSizes(rig.db, rig.file);
			expect({
				bytes: [Buffer.byteLength(chunk), Buffer.byteLength(control) > 16 * 1024 * 1024],
				measured,
				exact: content === stored + chunk + control,
				parts: parts.slice(-2).map(part => part.bytes),
			}).toEqual({
				bytes: [SESSION_TAIL_APPEND_CHUNK_BYTES, true],
				measured: {
					chunk: { shape: { roundTrips: 4, parses: 0, statements: ONE_REQUEST }, carried: true },
					"control line": { shape: { roundTrips: 4, parses: 0, statements: ONE_REQUEST }, carried: true },
				},
				exact: true,
				parts: [SESSION_TAIL_APPEND_CHUNK_BYTES, Buffer.byteLength(control)],
			});
		},
		TIMEOUT,
	);

	it(
		"reads the id an append's bytes name only where it expects them at offset 0, and leaves bytes that land there unexpected to its rule after the statement",
		async () => {
			// If this regresses, every append parses its first 64 KiB for an id the statement uses only at offset 0,
			// or bytes that land at offset 0 after another writer emptied the file get no row, or a wrong one.
			await using rig = await openRig(url, { claims: false });
			const writer = rig.storage.openWriter(rig.file);
			const boundId = (measured: Measured): boolean | undefined =>
				measured.statements.find(record => record.sql.startsWith("WITH size AS"))?.params.includes(ID);
			const atStart = await rig.measure(() => writer.append(transcript(ID, "first")));
			const later = await rig.measure(() => writer.append(line(1)));
			// Another writer empties the file: this writer's next append lands at offset 0, where it expected the
			// bytes after its last line.
			const other = await rig.db.open({ claims: false });
			await other.writeText(rig.file, "");
			const otherId = "01a1f600-0000-7000-8000-0000000000ee";
			const replacement = transcript(otherId, "after the emptying");
			const unexpected = shapeOf(await rig.measure(() => writer.append(replacement)));
			await writer.close();
			expect({
				boundAtStart: boundId(atStart),
				boundLater: boundId(later),
				unexpected: {
					first: unexpected.statements.slice(0, 2),
					last: unexpected.statements.at(-1),
					// More than one request's four statements (CHAIN9: the receipt's result is the fourth).
					readAgain: unexpected.statements.length > ONE_REQUEST.length,
				},
				content: (await rig.db.row(rig.file))?.content,
				ids: await idRowsOf(rig, rig.file),
			}).toEqual({
				boundAtStart: true,
				boundLater: false,
				unexpected: { first: ["BEGIN", "WITH"], last: "COMMIT", readAgain: true },
				content: replacement,
				ids: [otherId],
			});
		},
		TIMEOUT,
	);
});
