/**
 * Measurement only: shows that the MySQL stall sampler ({@link installMysqlStallSampler}) names what a stalled
 * statement waits on, and names nothing when nothing waits. Each case holds a lock from one connection for
 * {@link HOLD_MS} while a second connection's statement waits for it, then reads the sampler's record of the open test
 * and checks that it names the waiter, the holder and the kind of wait. One case's holder connects before the sampler
 * does, as an earlier file's leftover connection would, and must read `pre`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { installMysqlStallSampler } from "./sql-session-lease-probe";

const URL = process.env.OMP_TEST_SQL_MYSQL_URL;
/**
 * Real time on purpose: the sampler under test reads a real server every 25 ms, so a lock must be held, and the quiet
 * case must run, for real milliseconds for it to see anything; no fake timer reaches the server.
 */
const HOLD_MS = 1500;
const T = `fire_${process.pid}`;

const idOf = async (sql: SQL): Promise<number> =>
	Number(((await sql.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{ id: unknown }>)[0]?.id);

/** Opened before the sampler's own `beforeAll` runs (hooks run in the order they were registered). */
let early: SQL | undefined;
beforeAll(async () => {
	if (!URL) return;
	const admin = new SQL(URL, { max: 1 });
	for (const name of ["t", "pre"]) {
		await admin.unsafe(`DROP TABLE IF EXISTS ${T}_${name}`);
		await admin.unsafe(`CREATE TABLE ${T}_${name} (id INT PRIMARY KEY, v INT NOT NULL)`);
		await admin.unsafe(`INSERT INTO ${T}_${name} (id, v) VALUES (1, 0), (2, 0)`);
	}
	await admin.close({ timeout: 0 });
	early = new SQL(URL, { max: 1 });
	await idOf(early);
});

const sampler = installMysqlStallSampler("fire");

afterAll(async () => {
	await early?.close({ timeout: 0 });
	if (!URL) return;
	const admin = new SQL(URL, { max: 1 });
	for (const name of ["t", "pre"]) await admin.unsafe(`DROP TABLE IF EXISTS ${T}_${name}`);
	await admin.close({ timeout: 0 });
});

type Hold = (holder: SQL) => Promise<{ release(): Promise<void> }>;

/** A transaction on `holder` that ran `statement` and stays open until released. */
const openTransaction =
	(statement: string): Hold =>
	async holder => {
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const done = holder.begin(async tx => {
			await tx.unsafe(statement);
			held.resolve();
			await release.promise;
		});
		done.catch(err => held.reject(err));
		await held.promise;
		return {
			async release() {
				release.resolve();
				await done;
			},
		};
	};

/**
 * Holds what `hold` takes on a connection, runs `statement` on another for as long as it waits, and returns the two
 * connection ids, the statement's wait and the sampler's record of the open test so far.
 */
async function fire(name: string, hold: Hold, statement: string, holderSql?: SQL) {
	const holder = holderSql ?? new SQL(URL!, { max: 1 });
	const waiter = new SQL(URL!, { max: 1 });
	try {
		const holderId = await idOf(holder);
		const waiterId = await idOf(waiter);
		await waiter.unsafe("SET SESSION lock_wait_timeout = 20, SESSION innodb_lock_wait_timeout = 20");
		const lock = await hold(holder);
		const sentAt = performance.now();
		const waited = waiter.unsafe(statement).then(() => performance.now() - sentAt);
		await Bun.sleep(HOLD_MS);
		const record = sampler.current();
		await lock.release();
		const waitedMs = Math.round(await waited);
		const named = (record?.seen ?? []).filter(entry => entry.kind === "m" || entry.kind === "w");
		const running = (record?.seen ?? []).filter(entry => entry.id === waiterId && entry.kind === "p");
		const holders = record?.holders ?? [];
		console.log(
			JSON.stringify({ mysqlFire: name, holderId, waiterId, waitedMs, named, running: running.slice(0, 3), holders }),
		);
		return { holderId, waiterId, waitedMs, named, running, holders };
	} finally {
		if (!holderSql) await holder.close({ timeout: 0 });
		await waiter.close({ timeout: 0 });
	}
}

describe.skipIf(!URL)("MySQL stall sampler: fire", () => {
	it("names nothing when nothing waits", async () => {
		const quiet = new SQL(URL!, { max: 1 });
		try {
			await quiet.unsafe(`ALTER TABLE ${T}_t ADD COLUMN quiet INT NULL`);
			await Bun.sleep(300);
			const record = sampler.current();
			const named = (record?.seen ?? []).filter(entry => entry.kind === "m" || entry.kind === "w");
			console.log(JSON.stringify({ mysqlFire: "quiet", samples: record?.samples, named }));
			// A sampler that took no sample would name nothing too.
			expect(record?.samples.my?.n ?? 0).toBeGreaterThan(5);
			expect(named).toEqual([]);
		} finally {
			await quiet.close({ timeout: 0 });
		}
	});

	it("names a metadata lock wait behind a transaction that read the table, and its holder", async () => {
		const got = await fire("mdl-trx", openTransaction(`SELECT * FROM ${T}_t`), `ALTER TABLE ${T}_t ADD COLUMN c1 INT NULL`);
		expect(got.waitedMs).toBeGreaterThan(HOLD_MS - 200);
		expect(got.named.some(entry => entry.kind === "m" && entry.id === got.waiterId && entry.holder === got.holderId)).toBe(true);
		expect(got.running.some(entry => /metadata lock/i.test(entry.state))).toBe(true);
		expect(got.holders.find(holder => holder.id === got.holderId)?.pre).toBe(false);
	});

	it("names a row lock wait behind a row held FOR UPDATE, and its holder", async () => {
		const got = await fire(
			"row",
			openTransaction(`SELECT v FROM ${T}_t WHERE id = 1 FOR UPDATE`),
			`UPDATE ${T}_t SET v = v + 1 WHERE id = 1`,
		);
		expect(got.waitedMs).toBeGreaterThan(HOLD_MS - 200);
		expect(got.named.some(entry => entry.kind === "w" && entry.id === got.waiterId && entry.holder === got.holderId)).toBe(true);
	});

	it("names a holder that connected before the sampler (an earlier file's leftover) as pre", async () => {
		const got = await fire(
			"mdl-pre",
			openTransaction(`SELECT * FROM ${T}_pre`),
			`ALTER TABLE ${T}_pre ADD COLUMN c1 INT NULL`,
			early,
		);
		expect(got.waitedMs).toBeGreaterThan(HOLD_MS - 200);
		expect(got.named.some(entry => entry.kind === "m" && entry.id === got.waiterId && entry.holder === got.holderId)).toBe(true);
		expect(got.holders.find(holder => holder.id === got.holderId)?.pre).toBe(true);
	});
});
