/**
 * Two PostgreSQL append cases, each printing one RVCHG line labeled with RV_LABEL, on either append path:
 * (a) an append or batch refused at its size check sends its line but writes no row (a BEFORE ROW trigger counts
 *     every attempted row write, rolled back or not) and never sends COMMIT;
 * (b) a blob removal that runs while a write is paused before the statement that locks the blob's row (the append
 *     statement, or a separate share lock of the blob row) removes the blob first, and the write lands it again and
 *     ends with the blob present and its reference row written; paused after that statement, the removal waits.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { getAgentDir, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { armRowCounter, openRvRig, rowWrites, snapshotOf } from "./sql-session-postgres-append-counting-fixture";
import { reserveWrapped, transcript } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL ?? "";
const LABEL = process.env.RV_LABEL ?? "?";
const S1 = "01a1f600-0000-7000-8000-0000000000f1";
const S2 = "01a1f600-0000-7000-8000-0000000000f2";
let k = 0;
const line = (tag: string) => `${JSON.stringify({ type: "custom", customType: "rv-chg", id: `c${k++}`, data: tag })}\n`;

describe.skipIf(!URL_ENV)("PostgreSQL append size check and blob locking", () => {
	const original = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@pg-append-size-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(original);
		agentDir?.removeSync();
	});

	it("(a) a refused size check writes no row and sends no COMMIT, alone and in a batch", async () => {
		await using rig = await openRvRig(URL_ENV);
		const file = path.join(rig.db.dir.path(), "sessions", "-a-", `2026-12-05T00-00-00-000Z_${S1}.jsonl`);
		const release = await rig.storage.acquireSessionClaim?.(S1, file);
		await rig.storage.writeText(file, transcript(S1, "a"));
		const writer = rig.storage.openWriter(file);
		await writer.append(line("warm"));
		const other = await rig.db.open({ claims: false });
		await armRowCounter(rig.db);
		await other.openWriter(file).append(line("another writer"));
		const before = await snapshotOf(rig.db, file);
		const writes = await rowWrites(rig.db);
		rig.proxy.reset();
		const refused = line("refused alone");
		const r1 = await writer.append(refused).then(
			() => "ok",
			(e: Error) => e.constructor.name,
		);
		const c1 = rig.proxy.counts();
		const w2 = rig.storage.openWriter(file);
		rig.proxy.reset();
		const batch = [line("batch one"), line("batch two"), line("batch three")];
		for (const b of batch) w2.appendSync?.(b);
		const r2 = await w2.flush().then(
			() => "ok",
			(e: Error) => e.constructor.name,
		);
		const c2 = rig.proxy.counts();
		const result = {
			label: LABEL,
			append: r1,
			appendStatements: c1.statements.map(s => `${s.kind}:${s.sql.split(" ")[0]}`),
			appendLineSent: c1.statements.some(s => s.params.some(p => p?.includes("refused alone"))),
			batch: r2,
			batchStatements: c2.statements.map(s => `${s.kind}:${s.sql.split(" ")[0]}`),
			commitsSent: [...c1.statements, ...c2.statements].filter(s => s.sql === "COMMIT").length,
			rowWritesAttempted: (await rowWrites(rig.db)) - writes,
			unchanged: (await snapshotOf(rig.db, file)) === before,
		};
		console.log(`RVCHG-A ${JSON.stringify(result)}`);
		expect({ commits: result.commitsSent, writes: result.rowWritesAttempted, unchanged: result.unchanged }).toEqual({
			commits: 0,
			writes: 0,
			unchanged: true,
		});
		release?.();
	}, 60_000);

	for (const when of ["before", "after"] as const) {
		it(`(b) a session delete taking the blob while a write is paused ${when} the statement that locks the blob row`, async () => {
			const data = Buffer.from(`rv changed blob ${when} ${process.pid} ${Date.now()}`);
			const hash = (await new BlobStore(getBlobsDir()).put(data)).hash;
			await using rig = await openRvRig(URL_ENV);
			const remover = rig.storage;
			// S1 names the blob alone.
			const f1 = path.join(rig.db.dir.path(), "sessions", "-b-", `2026-12-05T00-00-00-000Z_${S1}.jsonl`);
			await remover.writeText(f1, transcript(S1, "one"));
			remover.blobTier.store(hash, data, "image/png");
			const naming = (tag: string) =>
				`${JSON.stringify({ type: "custom", customType: "rv-chg", data: `${tag} blob:sha256:${hash}` })}\n`;
			await remover.openWriter(f1).append(naming("s1"));
			const [created] = await rig.db.sql(`SELECT created_ms FROM ${rig.db.table}_blobs WHERE sha256 = @1`, [hash]);
			// The writer: S2, on a store whose connection pauses at the blob-locking statement.
			const pause = /^WITH size AS MATERIALIZED|^SELECT sha256 FROM \S*_blobs WHERE .*(FOR SHARE)$/;
			let armed = false;
			const paused = Promise.withResolvers<void>();
			const go = Promise.withResolvers<void>();
			const queries: string[] = [];
			const writerStore = await rig.db.open({
				wrap: client => ({
					...client,
					options: client.options,
					unsafe: client.unsafe.bind(client),
					...reserveWrapped(client, connection => ({
						async unsafe(query: string, values?: unknown[]) {
							queries.push(query);
							const hit = armed && pause.test(query);
							if (hit && when === "before") {
								armed = false;
								paused.resolve();
								await go.promise;
							}
							const result = await connection.unsafe(query, values as never);
							if (hit && when === "after") {
								armed = false;
								paused.resolve();
								await go.promise;
							}
							return result;
						},
					})),
				}),
			});
			const f2 = path.join(rig.db.dir.path(), "sessions", "-b-", `2026-12-05T00-00-00-000Z_${S2}.jsonl`);
			const release = await writerStore.acquireSessionClaim?.(S2, f2);
			await writerStore.writeText(f2, transcript(S2, "two"));
			const w = writerStore.openWriter(f2);
			await w.append(line("warm"));
			writerStore.blobTier.store(hash, data, "image/png");
			const tier: object = writerStore.blobTier;
			if ("land" in tier && typeof tier.land === "function") await tier.land([hash]);
			armed = true;
			queries.length = 0;
			const text = naming("s2");
			const writing = w.append(text);
			await Promise.race([paused.promise, writing]);
			const removing = remover.unlink(f1);
			const first = await Promise.race([
				removing.then(() => "removed"),
				Bun.sleep(1500).then(() => "waiting for the write"),
			]);
			go.resolve();
			let error: string | undefined;
			try {
				await writing;
				await removing;
			} catch (err) {
				error = String(err);
			}
			const [after] = await rig.db.sql(`SELECT created_ms FROM ${rig.db.table}_blobs WHERE sha256 = @1`, [hash]);
			const refs = await rig.db.sql(`SELECT path FROM ${rig.db.table}_refs WHERE sha256 = @1`, [hash]);
			const content = (await rig.db.row(f2))?.content ?? "";
			const result = {
				label: LABEL,
				when,
				error,
				first,
				blobPresent: after !== undefined,
				landedAgain: after !== undefined && String(after.created_ms) !== String(created?.created_ms),
				refPaths: refs.map(r => (String(r.path) === f2 ? "S2" : String(r.path) === f1 ? "S1" : "other")),
				lineStoredOnce: content.split(text).length - 1,
				blobLockStatementsSent: queries.filter(q => pause.test(q)).length,
			};
			console.log(`RVCHG-B ${JSON.stringify(result)}`);
			expect({
				blobPresent: result.blobPresent,
				refPaths: result.refPaths,
				once: result.lineStoredOnce,
				error,
			}).toEqual({
				blobPresent: true,
				refPaths: ["S2"],
				once: 1,
				error: undefined,
			});
			release?.();
		}, 60_000);
	}
});
