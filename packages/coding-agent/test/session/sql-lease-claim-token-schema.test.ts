/**
 * The lease row's claim token on a lease table made before it existed. A start with `createTable` adds the column,
 * a claim writes its token there, and the release deletes the row by it. With `createTable` off, a store
 * that claims sessions refuses such a table and names the `ALTER TABLE` to run; a store that claims nothing opens.
 * A store that claims nothing alters no lease table, with `createTable` on as well: its login may lack the right to
 * (control at a base with no claim token: no start alters the lease table there). A table without the lease's
 * columns, as a lease table name that names the session table, is no older lease table: no start alters it, and
 * no refusal names the claim token's DDL for it (control at that base too).
 *
 * A table without the lease's `holder`, as the store's statements name it, is refused before anything could pass
 * it: on MySQL and MariaDB before start-up's lock probes on it, which pass on a lock refusal; on PostgreSQL a quoted
 * "HOLDER" is no `holder` (the catalog reads lowercase both), so no start alters that table or names the claim
 * token's DDL for it; and a PostgreSQL lease table of no column is refused, also where another relation holds its
 * holder index's name, while one that does not exist is made. With `createTable` off, the refusal of a PostgreSQL
 * lease table of no column names the columns it lacks, not a missing table (control: one that does not exist is
 * named missing).
 */
import { expect, it } from "bun:test";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { FILE, ID } from "./sql-lease-commit-gate";
import { type LeaseDb, openLeaseDb, ROW_LEASE_BACKENDS, rejection, STILL } from "./sql-session-lease-fixture";

/** "opened", or "refused: " and the message, as the store `opening` settles. */
function outcome(opening: Promise<unknown>): Promise<string> {
	return opening.then(
		() => "opened",
		(error: Error) => `refused: ${error.message}`,
	);
}

/** A MySQL-family start-up's lock probes of the lease table (see `#checkLockSyntax`): its NOWAIT read, MariaDB's `SET STATEMENT`. */
const LOCK_PROBE =
	/^SELECT holder FROM \S+ WHERE session_id = .*NOWAIT$|^SET STATEMENT innodb_lock_wait_timeout = \d+ FOR /;

/** `client`, on which each start-up lock probe fails as a lock wait refused it does (errno 1205), counted in `refused`. */
function lockProbesRefused(client: SqlSessionStorageClient, refused: { count: number }): SqlSessionStorageClient {
	return {
		options: client.options,
		unsafe: (query, values) => {
			if (!LOCK_PROBE.test(query)) return client.unsafe(query, values);
			refused.count++;
			return Promise.reject(
				Object.assign(new Error("Lock wait timeout exceeded; try restarting transaction"), { errno: 1205 }),
			);
		},
		transaction: callback => client.transaction(callback),
		...(client.reserve && { reserve: client.reserve.bind(client) }),
		end: () => client.end?.() ?? Promise.resolve(),
	};
}

/** Whether `table` (the lease table unless named) has the claim token column. */
async function hasClaimToken(db: LeaseDb, table = db.leaseTable): Promise<boolean> {
	return db.sql(`SELECT claim_token FROM ${table} WHERE 1 = 0`).then(
		() => true,
		() => false,
	);
}

/** Make the lease table as a build before the claim token made it: the column dropped, where it was there. */
async function dropClaimToken(db: LeaseDb): Promise<void> {
	if (await hasClaimToken(db)) await db.sql(`ALTER TABLE ${db.leaseTable} DROP COLUMN claim_token`);
	if (await hasClaimToken(db)) throw new Error("UNKNOWN: the claim token column could not be dropped");
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	it.skipIf(!url)(
		`${adapter}: a start adds the claim token to an older lease table, and the release deletes by it`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			// The first store makes the tables.
			await db.open({ lease: STILL });
			await dropClaimToken(db);
			const store = await db.open({ lease: STILL });
			const added = await hasClaimToken(db);
			const release = await store.acquireSessionClaim?.(ID, FILE);
			if (typeof release !== "function") throw new Error("UNKNOWN: the claim was refused");
			const [row] = added
				? await db.sql(`SELECT claim_token FROM ${db.leaseTable} WHERE session_id = @1`, [ID])
				: [];
			release();
			await store.drain();
			const left = (await db.leases(ID)).length;
			console.info(`CLAIM-TOKEN-SCHEMA ${adapter} ${JSON.stringify({ added, token: row?.claim_token, left })}`);
			expect({ added, token: /^[0-9a-f]{32}$/.test(String(row?.claim_token)), left }).toEqual({
				added: true,
				token: true,
				left: 0,
			});
		},
	);

	it.skipIf(!url)(
		`${adapter}: with createTable off, a store that claims refuses a lease table with no claim token and names the DDL`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await db.open({ lease: STILL });
			await dropClaimToken(db);
			const refused = await rejection(db.open({ createTable: false, lease: STILL }));
			const message = refused instanceof Error ? refused.message : String(refused);
			// A store that claims nothing reads no lease row, and opens as before.
			const reader = await db.open({ createTable: false, claims: false }).then(
				() => "opened",
				(error: Error) => `refused: ${error.message}`,
			);
			console.info(`CLAIM-TOKEN-SCHEMA ${adapter} ${JSON.stringify({ message, reader })}`);
			expect({
				names: message.includes(`column ${db.leaseTable}.claim_token (run: ALTER TABLE `),
				reader,
			}).toEqual({ names: true, reader: "opened" });
		},
	);

	it.skipIf(!url)(
		`${adapter}: with createTable on, a store that claims nothing opens on a lease table with no claim token and leaves it`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await db.open({ lease: STILL });
			await dropClaimToken(db);
			const reader = await db.open({ claims: false }).then(
				() => "opened",
				(error: Error) => `refused: ${error.message}`,
			);
			const added = await hasClaimToken(db);
			console.info(`CLAIM-TOKEN-SCHEMA ${adapter} ${JSON.stringify({ reader, added })}`);
			expect({ reader, added }).toEqual({ reader: "opened", added: false });
		},
	);

	it.skipIf(!url)(
		`${adapter}: a store that claims neither alters a table without the lease's columns nor names the claim token's DDL for it`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			// The first store makes the tables; the session table then stands as the lease table.
			await (await db.open({ lease: STILL })).drain();
			const leaseTable = db.table;
			const external = await db.open({ leaseTable, createTable: false, lease: STILL }).then(
				() => "opened",
				(error: Error) => `refused: ${error.message}`,
			);
			const created = await db.open({ leaseTable, lease: STILL }).then(
				() => "opened",
				(error: Error) => `refused: ${error.message}`,
			);
			const added = await hasClaimToken(db, leaseTable);
			console.info(`CLAIM-TOKEN-SCHEMA ${adapter} ${JSON.stringify({ external, created, added })}`);
			expect({ namesTheDdl: external.includes(".claim_token (run: "), added }).toEqual({
				namesTheDdl: false,
				added: false,
			});
		},
	);

	// MySQL's and MariaDB's start-up reads no lease column but in its lock probes of the lease table, and a lock
	// refusal passes a probe (the statement parsed). A table without the lease's `holder` is refused before them, with
	// createTable off (the refusal names the column) and on. Control: the lease table, whose probes the same client
	// refuses, opens; and the count shows the probes reached the client.
	it.skipIf(!url || adapter !== "mysql")(
		`${adapter}: a store that claims refuses a table without the lease's holder before start-up's lock probes, which a lock refusal passes`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await (await db.open({ lease: STILL })).drain();
			const refused = { count: 0 };
			const wrap = (client: SqlSessionStorageClient) => lockProbesRefused(client, refused);
			const leaseTable = db.table;
			const external = await outcome(db.open({ leaseTable, createTable: false, lease: STILL, wrap }));
			const created = await outcome(db.open({ leaseTable, lease: STILL, wrap }));
			const before = refused.count;
			const control = await outcome(db.open({ lease: STILL, wrap }));
			const added = await hasClaimToken(db, leaseTable);
			console.info(
				`CLAIM-TOKEN-SCHEMA ${adapter} ${JSON.stringify({ external, created, control, probes: [before, refused.count], added })}`,
			);
			expect({
				external: external.includes(`has no column ${leaseTable}.holder.`),
				created: created.includes(`the lease table ${leaseTable} has no column holder`),
				control,
				controlProbesRefused: refused.count > before,
				added,
			}).toEqual({ external: true, created: true, control: "opened", controlProbesRefused: true, added: false });
		},
	);

	// PostgreSQL keeps a quoted column's case, and the catalog reads lowercase both `holder` and "HOLDER": a lease
	// table whose holder is "HOLDER" has no column the store's statements reach, and is no older lease table. No start
	// alters it, no refusal names the claim token's DDL for it, and the table check refuses it.
	it.skipIf(!url || adapter !== "postgres")(
		`${adapter}: a store that claims neither alters a lease table whose holder is a quoted "HOLDER" nor names the claim token's DDL for it`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await (await db.open({ lease: STILL })).drain();
			await dropClaimToken(db);
			await db.sql(`ALTER TABLE ${db.leaseTable} RENAME COLUMN holder TO "HOLDER"`);
			const external = await outcome(db.open({ createTable: false, lease: STILL }));
			const created = await outcome(db.open({ lease: STILL }));
			const added = await hasClaimToken(db);
			console.info(`CLAIM-TOKEN-SCHEMA ${adapter} ${JSON.stringify({ external, created, added })}`);
			expect({
				namesTheDdl: external.includes(".claim_token (run: "),
				externalByTheTableCheck: external.includes("has no column holder"),
				createdByTheTableCheck: created.includes("has no column holder"),
				added,
			}).toEqual({ namesTheDdl: false, externalByTheTableCheck: true, createdByTheTableCheck: true, added: false });
		},
	);

	// PostgreSQL allows a table of no column. A lease table of none is refused with createTable on, also where
	// another relation holds its holder index's name, so start-up makes no index on it. Control: a lease table that
	// does not exist is made, with its holder.
	it.skipIf(!url || adapter !== "postgres")(
		`${adapter}: a store that claims refuses a lease table of no column whose holder index's name another relation holds, and makes one that does not exist`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await (await db.open({ lease: STILL })).drain();
			await db.sql(`DROP TABLE ${db.leaseTable}`);
			const made = await outcome(db.open({ lease: STILL }));
			const madeHolder = await db.sql(`SELECT holder FROM ${db.leaseTable} WHERE 1 = 0`).then(
				() => true,
				() => false,
			);
			await db.sql(`DROP TABLE ${db.leaseTable}`);
			await db.sql(`CREATE TABLE ${db.leaseTable} ()`);
			// An index of the session table holds the name; it goes with that table.
			await db.sql(`CREATE INDEX ${db.leaseTable}_holder ON ${db.table} (path)`);
			const empty = await outcome(db.open({ lease: STILL }));
			const [columns] = await db.sql(
				"SELECT count(*)::int AS n FROM pg_catalog.pg_attribute WHERE attrelid = pg_catalog.to_regclass(@1) AND attnum > 0 AND NOT attisdropped",
				[db.leaseTable],
			);
			console.info(`CLAIM-TOKEN-SCHEMA ${adapter} ${JSON.stringify({ made, madeHolder, empty, columns })}`);
			expect({
				made,
				madeHolder,
				refusedForItsHolder: empty.includes("has no column session_id, no column holder"),
				namesTheIndexName: empty.includes(`.${db.leaseTable}_holder taken by an index on table `),
				columns: columns?.n,
			}).toEqual({
				made: "opened",
				madeHolder: true,
				refusedForItsHolder: true,
				namesTheIndexName: true,
				columns: 0,
			});
		},
	);

	// With createTable off, a PostgreSQL lease table of no column is there: the refusal names the columns it lacks,
	// and does not name the table as missing. Control: a lease table that does not exist is named missing.
	it.skipIf(!url || adapter !== "postgres")(
		`${adapter}: with createTable off, a store that claims refuses a lease table of no column for its columns, and names one that does not exist as missing`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await (await db.open({ lease: STILL })).drain();
			await db.sql(`DROP TABLE ${db.leaseTable}`);
			const absent = await outcome(db.open({ createTable: false, lease: STILL }));
			await db.sql(`CREATE TABLE ${db.leaseTable} ()`);
			const empty = await outcome(db.open({ createTable: false, lease: STILL }));
			console.info(`CLAIM-TOKEN-SCHEMA ${adapter} ${JSON.stringify({ absent, empty })}`);
			expect({
				absentNamedMissing: absent.includes(`no table ${db.leaseTable}`),
				emptyNamedMissing: empty.includes(`no table ${db.leaseTable}`),
				emptyRefusedForItsColumns: empty.includes("has no column session_id, no column holder"),
			}).toEqual({ absentNamedMissing: true, emptyNamedMissing: false, emptyRefusedForItsColumns: true });
		},
	);
}
