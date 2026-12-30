/**
 * Helpers for the PostgreSQL append in three round trips: a counting
 * PostgreSQL proxy independent of `test/helpers/postgres-counting-proxy.ts`, and a rig
 * that opens a store through it on a throwaway table set of `openLeaseDb`.
 */
import * as net from "node:net";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { type LeaseDb, openLeaseDb, STILL } from "./sql-session-lease-fixture";

export interface RvStatement {
	/** "Q" simple query, "B" a bound execution of a parsed statement. */
	kind: "Q" | "B";
	sql: string;
	params: Array<string | null>;
}

export interface RvCounts {
	roundTrips: number;
	parses: number;
	newConnections: number;
	statements: RvStatement[];
}

/**
 * Throws unless `adminUrl` and `storeUrl` reach one database of one server. A name check cannot tell: a second
 * server, a standby among them, can hold a database of the same name. An advisory lock can, since PostgreSQL keys it
 * by database: while a transaction on `adminUrl` holds a random key, a session on `storeUrl` may take that key only
 * if it is somewhere else.
 */
export async function expectSameDatabase(adminUrl: string, storeUrl: string): Promise<void> {
	const keys = [...crypto.getRandomValues(new Int32Array(2))];
	await using holder = new SQL(adminUrl, { max: 1 });
	await using prober = new SQL(storeUrl, { max: 1 });
	const elsewhere = await holder.begin(async tx => {
		await tx.unsafe("SELECT pg_catalog.pg_advisory_xact_lock($1::int, $2::int)", keys);
		const [row] = (await prober.unsafe(
			"SELECT pg_catalog.pg_try_advisory_lock($1::int, $2::int) AS got",
			keys,
		)) as Array<{
			got: boolean;
		}>;
		if (row?.got) await prober.unsafe("SELECT pg_catalog.pg_advisory_unlock($1::int, $2::int)", keys);
		return row?.got === true;
	});
	if (elsewhere) {
		throw new Error(
			"OMP_TEST_SQL_POSTGRES_ADMIN_URL and OMP_TEST_SQL_POSTGRES_URL reach different databases: an advisory lock " +
				"the admin URL held was free on the store URL",
		);
	}
}

const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;
const CANCEL_REQUEST = 80877102;

function cstr(buf: Buffer, at: number): [string, number] {
	const end = buf.indexOf(0, at);
	return [buf.toString("utf8", at, end), end + 1];
}

/** A TCP proxy that counts ReadyForQuery messages (one per round trip) and records every statement. */
export class RvProxy {
	#server: net.Server | undefined;
	port = 0;
	roundTrips = 0;
	parses = 0;
	newConnections = 0;
	statements: RvStatement[] = [];
	/** Every simple query text ever sent, never reset. */
	readonly everSimple: string[] = [];
	/** Every Parse text ever sent, never reset. */
	readonly everParsed: string[] = [];
	readonly #sockets = new Set<net.Socket>();

	constructor(
		readonly upstreamHost: string,
		readonly upstreamPort: number,
	) {}

	async start(): Promise<void> {
		this.#server = net.createServer(client => this.#pair(client));
		await new Promise<void>(resolve => this.#server?.listen(0, "127.0.0.1", resolve));
		this.port = (this.#server.address() as net.AddressInfo).port;
	}

	reset(): void {
		this.roundTrips = 0;
		this.parses = 0;
		this.newConnections = 0;
		this.statements = [];
	}

	counts(): RvCounts {
		return {
			roundTrips: this.roundTrips,
			parses: this.parses,
			newConnections: this.newConnections,
			statements: [...this.statements],
		};
	}

	async close(): Promise<void> {
		for (const socket of this.#sockets) socket.destroy();
		await new Promise<void>(resolve => (this.#server ? this.#server.close(() => resolve()) : resolve()));
	}

	#pair(client: net.Socket): void {
		this.newConnections++;
		const upstream = net.connect(this.upstreamPort, this.upstreamHost);
		this.#sockets.add(client);
		this.#sockets.add(upstream);
		let cbuf = Buffer.alloc(0);
		let sbuf = Buffer.alloc(0);
		let started = false;
		let pendingSingleByte = 0;
		const named = new Map<string, string>();
		client.on("data", chunk => {
			upstream.write(chunk);
			cbuf = Buffer.concat([cbuf, chunk as Buffer]);
			for (;;) {
				if (!started) {
					if (cbuf.length < 8) break;
					const len = cbuf.readInt32BE(0);
					if (cbuf.length < len) break;
					const code = cbuf.readInt32BE(4);
					cbuf = cbuf.subarray(len);
					if (code === SSL_REQUEST || code === GSS_REQUEST) pendingSingleByte++;
					else if (code !== CANCEL_REQUEST) started = true;
					continue;
				}
				if (cbuf.length < 5) break;
				const type = String.fromCharCode(cbuf[0]);
				const len = cbuf.readInt32BE(1);
				if (cbuf.length < len + 1) break;
				const body = cbuf.subarray(5, len + 1);
				cbuf = cbuf.subarray(len + 1);
				if (type === "Q") {
					const [text] = cstr(body, 0);
					this.statements.push({ kind: "Q", sql: text, params: [] });
					this.everSimple.push(text);
				} else if (type === "P") {
					this.parses++;
					const [name, at] = cstr(body, 0);
					const [text] = cstr(body, at);
					named.set(name, text);
					this.everParsed.push(text);
				} else if (type === "B") {
					let [, at] = cstr(body, 0);
					let stmt: string;
					[stmt, at] = cstr(body, at);
					const nFormats = body.readInt16BE(at);
					at += 2 + 2 * nFormats;
					const nValues = body.readInt16BE(at);
					at += 2;
					const params: Array<string | null> = [];
					for (let i = 0; i < nValues; i++) {
						const vlen = body.readInt32BE(at);
						at += 4;
						if (vlen < 0) params.push(null);
						else {
							params.push(body.toString("utf8", at, at + vlen));
							at += vlen;
						}
					}
					this.statements.push({ kind: "B", sql: named.get(stmt) ?? `<unknown ${stmt}>`, params });
				}
			}
		});
		upstream.on("data", chunk => {
			client.write(chunk);
			sbuf = Buffer.concat([sbuf, chunk as Buffer]);
			for (;;) {
				if (pendingSingleByte > 0) {
					if (sbuf.length < 1) break;
					sbuf = sbuf.subarray(1);
					pendingSingleByte--;
					continue;
				}
				if (sbuf.length < 5) break;
				const len = sbuf.readInt32BE(1);
				if (sbuf.length < len + 1) break;
				if (sbuf[0] === 0x5a) this.roundTrips++;
				sbuf = sbuf.subarray(len + 1);
			}
		});
		const end = () => {
			client.destroy();
			upstream.destroy();
			this.#sockets.delete(client);
			this.#sockets.delete(upstream);
		};
		client.on("close", end);
		upstream.on("close", end);
		client.on("error", end);
		upstream.on("error", end);
	}
}

export interface RvRig extends AsyncDisposable {
	readonly db: LeaseDb;
	readonly proxy: RvProxy;
	readonly storage: SqlSessionStorage;
	readonly client: InstanceType<typeof SQL>;
	measure(run: () => Promise<unknown>): Promise<RvCounts>;
}

/**
 * A store on its own pool through an {@link RvProxy}, on `db` (a new `openLeaseDb` when not given). The store has
 * loaded every row (`refresh()`), as `db.open()` loads its stores: a case opens writers synchronously on paths it
 * names later, which the store then knows to be absent. The load runs before any measurement resets the proxy.
 */
export async function openRvRig(
	url: string,
	options: {
		claims?: boolean;
		max?: number;
		idleTimeout?: number;
		db?: LeaseDb;
		connection?: Record<string, string>;
	} = {},
): Promise<RvRig> {
	const ownDb = options.db === undefined;
	const db = options.db ?? (await openLeaseDb("postgres", url));
	let proxy: RvProxy | undefined;
	let client: InstanceType<typeof SQL> | undefined;
	let storage: SqlSessionStorage | undefined;
	/** Everything this rig owns, in the order it was taken; used by a failed open as well as by the disposer. */
	const release = async () => {
		try {
			await storage?.drain().catch(() => undefined);
			await client?.end().catch(() => undefined);
			await proxy?.close();
		} finally {
			if (ownDb) {
				try {
					await db.sql(
						`DROP FUNCTION IF EXISTS public.${db.table}_rvcount(), public.${db.table}_rvfail() CASCADE`,
					);
					await db.sql(`DROP SEQUENCE IF EXISTS public.${db.table}_rvseq`);
				} finally {
					await db[Symbol.asyncDispose]();
				}
			}
		}
	};
	try {
		const target = new URL(url);
		proxy = new RvProxy(target.hostname, Number(target.port || 5432));
		await proxy.start();
		const proxied = new URL(url);
		proxied.hostname = "127.0.0.1";
		proxied.port = String(proxy.port);
		client = new SQL(proxied.href, {
			max: options.max ?? 1,
			idleTimeout: options.idleTimeout ?? 0,
			connection: options.connection,
		});
		storage = await SqlSessionStorage.create({
			client,
			table: db.table,
			leaseTable: db.leaseTable,
			claims: options.claims ?? true,
			lease: STILL,
		});
		await storage.refresh();
	} catch (err) {
		// The open threw after a listener, a pool or an owned database already existed: a rig the caller never
		// receives can dispose of nothing, so this leaves no listening proxy and no fixture behind.
		await release().catch(() => undefined);
		throw err;
	}
	const openProxy = proxy;
	const openClient = client;
	const openStorage = storage;
	return {
		db,
		proxy: openProxy,
		storage: openStorage,
		client: openClient,
		async measure(run) {
			openProxy.reset();
			await run();
			return openProxy.counts();
		},
		async [Symbol.asyncDispose]() {
			await release();
		},
	};
}

/** Everything a store holds for `file`: the session row, its parts, its id row and its references. */
export async function snapshotOf(db: LeaseDb, file: string): Promise<string> {
	const row = await db.sql(`SELECT content, byte_len, mtime_ms FROM ${db.table} WHERE path = @1`, [file]);
	const parts = await db.sql(
		`SELECT start_offset, content FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
		[file],
	);
	const ids = await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [file]);
	const refs = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1 ORDER BY sha256`, [file]);
	return JSON.stringify({ row, parts, ids, refs });
}

/**
 * Count every row write the store attempts on its tables, committed or not: a BEFORE ROW trigger on the session,
 * parts, id and reference tables calls `nextval` of a sequence, and a sequence does not roll back.
 */
export async function armRowCounter(db: LeaseDb): Promise<void> {
	const seq = `public.${db.table}_rvseq`;
	await db.sql(`CREATE SEQUENCE IF NOT EXISTS ${seq}`);
	await db.sql(
		`CREATE OR REPLACE FUNCTION public.${db.table}_rvcount() RETURNS trigger LANGUAGE plpgsql AS ` +
			`$f$BEGIN PERFORM pg_catalog.nextval('${seq}'); IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW; END$f$`,
	);
	for (const t of [db.table, `${db.table}_parts`, `${db.table}_ids`, `${db.table}_refs`]) {
		await db.sql(
			`CREATE TRIGGER ${t}_rvtrig BEFORE INSERT OR UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION public.${db.table}_rvcount()`,
		);
	}
}

/** How many row writes the store attempted since {@link armRowCounter}, rolled back ones included. */
export async function rowWrites(db: LeaseDb): Promise<number> {
	const [row] = await db.sql(
		`SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM public.${db.table}_rvseq`,
	);
	return Number(row?.n ?? 0);
}

/** The first word of each statement, with simple queries split on "; ". */
export function shape(counts: RvCounts): string[] {
	return counts.statements.map(s => (s.kind === "Q" ? `Q:${s.sql.split(" ")[0]}` : `B:${s.sql.split(" ")[0]}`));
}
