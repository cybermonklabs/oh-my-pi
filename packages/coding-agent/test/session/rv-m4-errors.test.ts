/**
 * Error cases of PostgreSQL appends, each printing one RVERR line labeled with RV_LABEL: the error's
 * class and message, whether the stored state changed, how many row writes the store attempted (a BEFORE ROW
 * trigger bumps a sequence, which does not roll back), and how long the call took; diff the lines of two builds.
 *
 * The read-only case creates a temporary superuser through `OMP_TEST_SQL_POSTGRES_ADMIN_URL`, which
 * must reach the same PostgreSQL database as `OMP_TEST_SQL_POSTGRES_URL`. If the admin URL is unset,
 * the store URL must use a superuser. The store endpoint must let the temporary login connect without a password.
 */
import { afterEach, beforeEach, describe, it } from "bun:test";
import * as path from "node:path";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { getAgentDir, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { armRowCounter, expectSameDatabase, openRvRig, type RvRig, rowWrites, snapshotOf } from "./rv-m4-helpers";
import { reserveWrapped, transcript } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL ?? "";
/** The login that makes and alters the read-only case's role: the admin URL's superuser, or the store's own. */
const ADMIN_ENV = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL ?? URL_ENV;
const LABEL = process.env.RV_LABEL ?? "?";
const ID = "01a1f600-0000-7000-8000-0000000000c1";
const OTHER = "01a1f600-0000-7000-8000-0000000000c2";
let k = 0;
const line = (tag: string) => `${JSON.stringify({ type: "custom", customType: "rv-err", id: `e${k++}`, data: tag })}\n`;

function norm(rig: RvRig, text: string): string {
	return text
		.replaceAll(rig.db.dir.path(), "<dir>")
		.replaceAll(rig.db.table, "<t>")
		.replace(/[0-9a-f]{32}/g, "<hex32>");
}

async function outcome(rig: RvRig, file: string, run: () => Promise<unknown>) {
	const before = await snapshotOf(rig.db, file);
	const writes = await rowWrites(rig.db);
	const started = performance.now();
	let error: unknown;
	try {
		await run();
	} catch (err) {
		error = err;
	}
	const ms = Math.round(performance.now() - started);
	const after = await snapshotOf(rig.db, file);
	const e = error as (Error & { cause?: unknown; errno?: unknown }) | undefined;
	const cause = e?.cause as (Error & { errno?: unknown }) | undefined;
	return {
		ok: error === undefined,
		error: e ? `${e.constructor.name}: ${norm(rig, e.message)}` : undefined,
		cause: cause ? `${cause.constructor.name}: ${norm(rig, cause.message)}` : undefined,
		errno: e?.errno ?? cause?.errno,
		unchanged: before === after,
		rowWrites: (await rowWrites(rig.db)) - writes,
		ms,
	};
}

function print(kind: string, result: Record<string, unknown>): void {
	console.log(`RVERR ${JSON.stringify({ label: LABEL, kind, ...result })}`);
}

async function claimed(rig: RvRig, id = ID) {
	const file = path.join(rig.db.dir.path(), "sessions", "-rv-", `2026-12-05T00-00-00-000Z_${id}.jsonl`);
	const release = await rig.storage.acquireSessionClaim?.(id, file);
	if (!release) throw new Error("no claim");
	await rig.storage.writeText(file, transcript(id, "rv errors"));
	const writer = rig.storage.openWriter(file);
	await writer.append(line("warm"));
	return { file, release, writer };
}

describe.skipIf(!URL_ENV)("rv-m4 error cases", () => {
	const original = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@rv-m4-err-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(original);
		agentDir?.removeSync();
	});

	it("a lost lease: the row gone, and another holder's", async () => {
		for (const how of ["deleted", "taken"] as const) {
			await using rig = await openRvRig(URL_ENV);
			const s = await claimed(rig);
			await armRowCounter(rig.db);
			if (how === "deleted") await rig.db.sql(`DELETE FROM ${rig.db.leaseTable} WHERE session_id = @1`, [ID]);
			else
				await rig.db.sql(`UPDATE ${rig.db.leaseTable} SET holder = @1 WHERE session_id = @2`, ["f".repeat(32), ID]);
			const storage: object = rig.storage;
			print(
				`lost lease (${how}) append`,
				await outcome(rig, s.file, () =>
					"append" in storage && typeof storage.append === "function"
						? storage.append(s.file, line("x"), Date.now())
						: s.writer.append(line("x")),
				),
			);
		}
	}, 60_000);

	it("a fence whose lock another transaction holds past 2 s, and one released within it", async () => {
		{
			await using rig = await openRvRig(URL_ENV);
			const s = await claimed(rig);
			await armRowCounter(rig.db);
			const unlock = await rig.db.lockLeaseRow(ID);
			const r = await outcome(rig, s.file, () => s.writer.append(line("held")));
			await unlock();
			print("claimed fence held 4 s", { ...r, msAtLeast2000: r.ms >= 2000, msUnder3500: r.ms < 3500 });
		}
		{
			await using rig = await openRvRig(URL_ENV);
			const s = await claimed(rig);
			await armRowCounter(rig.db);
			const unlock = await rig.db.lockLeaseRow(ID);
			setTimeout(() => void unlock(), 1000);
			const r = await outcome(rig, s.file, () => s.writer.append(line("held 1s")));
			print("claimed fence held 1 s", { ...r, msAtLeast900: r.ms >= 900 });
		}
		{
			// The foreign fence: a store that claims sessions writes a session it holds no claim on, whose advisory
			// lock another transaction holds exclusively (as a claim does).
			await using rig = await openRvRig(URL_ENV);
			const file = path.join(rig.db.dir.path(), "sessions", "-rv-", `2026-12-05T00-00-00-000Z_${OTHER}.jsonl`);
			await rig.storage.writeText(file, transcript(OTHER, "foreign"));
			await armRowCounter(rig.db);
			const locker = new SQL(URL_ENV, { max: 1 });
			const locked = Promise.withResolvers<void>();
			const unlock = Promise.withResolvers<void>();
			const held = locker.begin(async tx => {
				await tx.unsafe(
					"SELECT pg_catalog.pg_advisory_xact_lock(7302512, pg_catalog.hashtext(pg_catalog.textcat($1, $2)))",
					[`"public".${rig.db.leaseTable}:`, OTHER],
				);
				locked.resolve();
				await unlock.promise;
			});
			await locked.promise;
			const r = await outcome(rig, file, () => rig.storage.openWriter(file).append(line("foreign")));
			unlock.resolve();
			await held;
			await locker.end();
			print("foreign fence held past 2 s", { ...r, msAtLeast2000: r.ms >= 2000, msUnder3500: r.ms < 3500 });
		}
	}, 60_000);

	it("a stale size: one append, and a batch", async () => {
		await using rig = await openRvRig(URL_ENV);
		const s = await claimed(rig);
		const other = await rig.db.open({ claims: false });
		await using rig2 = await openRvRig(URL_ENV, { db: rig.db });
		await armRowCounter(rig.db);
		await other.openWriter(s.file).append(line("foreign one"));
		print("stale size append", await outcome(rig, s.file, () => s.writer.append(line("refused"))));
		const file2 = path.join(rig.db.dir.path(), "sessions", "-rv2-", `2026-12-05T00-00-00-000Z_${OTHER}.jsonl`);
		const release2 = await rig2.storage.acquireSessionClaim?.(OTHER, file2);
		await rig2.storage.writeText(file2, transcript(OTHER, "two"));
		const w2 = rig2.storage.openWriter(file2);
		await w2.append(line("warm2"));
		await other.openWriter(file2).append(line("foreign two"));
		const r = await outcome(rig2, file2, async () => {
			if (!w2.appendSync) throw new Error("no appendSync");
			w2.appendSync(line("b1"));
			w2.appendSync(line("b2"));
			w2.appendSync(line("b3"));
			await w2.flush();
			const err = w2.getError?.();
			if (err) throw err;
		});
		print("stale size batch", r);
		release2?.();
	}, 60_000);

	it("a read-only default the store honours, and a session value it overrides", async () => {
		const role = `rv_ro_${crypto.randomUUID().replaceAll("-", "")}`;
		// The role and its settings must land on the server the store uses; a name match cannot show that.
		await expectSameDatabase(ADMIN_ENV, URL_ENV);
		await using admin = new SQL(ADMIN_ENV, { max: 1 });
		await admin.unsafe(`CREATE ROLE ${role} LOGIN SUPERUSER`);
		try {
			const url = new URL(URL_ENV);
			url.username = role;
			url.password = "";
			{
				await using rig = await openRvRig(url.href, { idleTimeout: 1 });
				const s = await claimed(rig);
				await armRowCounter(rig.db);
				await admin.unsafe(`ALTER ROLE ${role} SET default_transaction_read_only = on`);
				await Bun.sleep(2500);
				const r = await outcome(rig, s.file, () => s.writer.append(line("read-only default")));
				await admin.unsafe(`ALTER ROLE ${role} RESET default_transaction_read_only`);
				print("read-only default (role)", r);
			}
			{
				await using rig = await openRvRig(url.href);
				const s = await claimed(rig);
				await armRowCounter(rig.db);
				await rig.client.unsafe("SET default_transaction_read_only = on");
				const r = await outcome(rig, s.file, () => s.writer.append(line("session value")));
				print("read-only session value over an off default", r);
			}
		} finally {
			// Remove any objects the temporary role still owns after fixture teardown or a partial setup.
			await admin.unsafe(`DROP OWNED BY ${role}`);
			await admin.unsafe(`DROP ROLE ${role}`);
		}
	}, 60_000);

	it("a failing statement: a part the server refuses, alone and in a batch; a lease table the fence cannot read", async () => {
		await using rig = await openRvRig(URL_ENV);
		const s = await claimed(rig);
		await rig.db.sql(
			`CREATE FUNCTION public.${rig.db.table}_rvfail() RETURNS trigger LANGUAGE plpgsql AS $f$BEGIN IF NEW.content LIKE '%FAILME%' THEN RAISE EXCEPTION 'rv refuses this part' USING ERRCODE = 'P0001'; END IF; RETURN NEW; END$f$`,
		);
		await rig.db.sql(
			`CREATE TRIGGER ${rig.db.table}_rvfailtrig BEFORE INSERT ON ${rig.db.table}_parts FOR EACH ROW EXECUTE FUNCTION public.${rig.db.table}_rvfail()`,
		);
		await armRowCounter(rig.db);
		print("failing statement append", await outcome(rig, s.file, () => s.writer.append(line("FAILME alone"))));
		const w = rig.storage.openWriter(s.file);
		const r = await outcome(rig, s.file, async () => {
			if (!w.appendSync) throw new Error("no appendSync");
			w.appendSync(line("ok one"));
			w.appendSync(line("FAILME in batch"));
			w.appendSync(line("ok three"));
			await w.flush();
			const err = w.getError?.();
			if (err) throw err;
		});
		const content = (await rig.db.row(s.file))?.content ?? "";
		print("failing statement batch", {
			...r,
			unchanged: undefined,
			stored: ["ok one", "FAILME in batch", "ok three"].filter(t => content.includes(t)),
		});
		// A lease table the fence cannot read: renamed away under the store.
		await using rig2 = await openRvRig(URL_ENV);
		const s2 = await claimed(rig2, OTHER);
		await armRowCounter(rig2.db);
		await rig2.db.sql(`ALTER TABLE ${rig2.db.leaseTable} RENAME TO ${rig2.db.table}_lgone`);
		try {
			rig2.proxy.reset();
			const r2 = await outcome(rig2, s2.file, () => s2.writer.append(line("no lease table")));
			const c2 = rig2.proxy.counts();
			print("fence statement fails (lease table missing)", {
				...r2,
				newConnections: c2.newConnections,
				roundTrips: c2.roundTrips,
			});
		} finally {
			// Restored even when the measurement throws: the fixture's disposal drops the lease table by its own
			// name and would leave `_lgone` on the shared server.
			await rig2.db.sql(`ALTER TABLE ${rig2.db.table}_lgone RENAME TO ${rig2.db.leaseTable}`);
		}
	}, 60_000);

	it("a blob a delete took after it landed: landed again, and the append succeeds with its reference", async () => {
		const data = Buffer.from(`rv blob ${process.pid} ${Date.now()}`);
		const blob = await new BlobStore(getBlobsDir()).put(data);
		const hash = blob.hash;
		let rowBeforeHook = -1;
		let hook: ((query: string) => Promise<void>) | undefined;
		const rig = await openRvRig(URL_ENV);
		try {
			// A second store on the same tables whose connection runs `hook` before each statement.
			const store = await rig.db.open({
				wrap: client => ({
					...client,
					options: client.options,
					unsafe: client.unsafe.bind(client),
					...reserveWrapped(client, connection => ({
						async unsafe(query: string, values?: unknown[]) {
							if (hook) await hook(query);
							return connection.unsafe(query, values as never);
						},
					})),
				}),
			});
			const file = path.join(rig.db.dir.path(), "sessions", "-rvb-", `2026-12-05T00-00-00-000Z_${OTHER}.jsonl`);
			const release = await store.acquireSessionClaim?.(OTHER, file);
			await store.writeText(file, transcript(OTHER, "blob"));
			const w = store.openWriter(file);
			await w.append(line("warm"));
			store.blobTier.store(hash, data, "image/png");
			let took = 0;
			// Before the statement that locks the blob rows: PostgreSQL's append statement, or a separate share lock of
			// the blob rows. The delete takes the blob row and its references, as a delete would.
			hook = async query => {
				if (took > 0) return;
				if (!/^WITH size AS MATERIALIZED|^SELECT sha256 FROM \S*_blobs WHERE .*FOR SHARE$/.test(query)) return;
				took++;
				rowBeforeHook = (await rig.db.sql(`SELECT 1 FROM ${rig.db.table}_blobs WHERE sha256 = @1`, [hash])).length;
				await rig.db.sql(`DELETE FROM ${rig.db.table}_refs WHERE sha256 = @1`, [hash]);
				await rig.db.sql(`DELETE FROM ${rig.db.table}_blobs WHERE sha256 = @1`, [hash]);
			};
			const text = `${JSON.stringify({ type: "custom", customType: "rv-err", data: `blob:sha256:${hash}` })}\n`;
			let error: unknown;
			try {
				await w.append(text);
			} catch (err) {
				error = err;
			}
			hook = undefined;
			const blobs = await rig.db.sql(`SELECT sha256 FROM ${rig.db.table}_blobs WHERE sha256 = @1`, [hash]);
			const refs = await rig.db.sql(`SELECT path FROM ${rig.db.table}_refs WHERE sha256 = @1`, [hash]);
			const content = (await rig.db.row(file))?.content ?? "";
			print("blob deleted meanwhile", {
				ok: error === undefined,
				error: error ? String(error) : undefined,
				tookBlobOnce: took === 1,
				blobRowBeforeTheTake: rowBeforeHook,
				blobPresent: blobs.length === 1,
				referenceWritten: refs.length === 1 && refs[0]?.path === file,
				lineStoredOnce: content.split(text).length - 1,
			});
			release?.();
		} finally {
			await rig[Symbol.asyncDispose]();
		}
	}, 60_000);

	it("a session row another transaction holds for 5 s: the append waits, then succeeds", async () => {
		await using rig = await openRvRig(URL_ENV);
		const s = await claimed(rig);
		await armRowCounter(rig.db);
		const holder = new SQL(URL_ENV, { max: 1 });
		const locked = Promise.withResolvers<void>();
		const held = holder.begin(async tx => {
			await tx.unsafe(`SELECT byte_len FROM ${rig.db.table} WHERE path = $1 FOR UPDATE`, [s.file]);
			locked.resolve();
			await Bun.sleep(5000);
		});
		await locked.promise;
		const text = line("waited");
		const r = await outcome(rig, s.file, () => s.writer.append(text));
		await held;
		await holder.end();
		const content = (await rig.db.row(s.file))?.content ?? "";
		print("size row held 5 s", {
			...r,
			unchanged: undefined,
			rowWrites: undefined,
			msAtLeast4900: r.ms >= 4900,
			stored: content.endsWith(text),
		});
	}, 60_000);
});
