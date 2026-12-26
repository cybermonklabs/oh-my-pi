/**
 * A batch of more than 1,024 parts (the largest rung), run only in a scratch copy of the tree
 * whose PART_BYTES is 1,024 bytes instead of 1 MiB, so that 1,100 lines of ~600 bytes make 1,100 parts without a
 * gigabyte of data. Also a batch of exactly 1,024 parts, and a header completed past offset 0 by such a batch.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { openRvRig, shape } from "./sql-session-postgres-append-counting-fixture";
import { transcript } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL ?? "";
const LABEL = process.env.RV_LABEL ?? "?";
const ID = "01a1f600-0000-7000-8000-0000000000b1";

describe.skipIf(!URL_ENV)("PostgreSQL append batches of many parts", () => {
	const original = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@pg-append-manyparts-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(original);
		agentDir?.removeSync();
	});

	it("stores batches of 1,024 and 1,100 parts whole, in order, and counts their round trips", async () => {
		await using rig = await openRvRig(URL_ENV, { claims: true });
		const file = path.join(rig.db.dir.path(), "sessions", "-rv-", `2026-12-05T00-00-00-000Z_${ID}.jsonl`);
		const release = await rig.storage.acquireSessionClaim?.(ID, file);
		const header = transcript(ID, "many parts");
		await rig.storage.writeText(file, header);
		const writer = rig.storage.openWriter(file);
		let stored = header;
		let k = 0;
		const make = (count: number) =>
			Array.from(
				{ length: count },
				() => `${JSON.stringify({ type: "custom", id: `m${k++}`, data: "é".repeat(280) })}\n`,
			);
		for (const count of [1024, 1100, 1100]) {
			const texts = make(count);
			if (!writer.appendSync) throw new Error("no appendSync");
			rig.proxy.reset();
			for (const t of texts) writer.appendSync(t);
			await writer.flush();
			const c = rig.proxy.counts();
			stored += texts.join("");
			const [parts] = await rig.db.sql(`SELECT count(*) AS n FROM ${rig.db.table}_parts WHERE path = @1`, [file]);
			console.log(
				`RVRESULT ${JSON.stringify({ label: LABEL, kind: `batch of ${count} lines`, rt: c.roundTrips, parses: c.parses, statements: c.statements.length, firstShapes: shape(c).slice(0, 4).join(" | "), partsNow: Number(parts?.n) })}`,
			);
		}
		await writer.close();
		const row = await rig.db.row(file);
		expect(row?.content === stored).toBe(true);
		expect(row?.byteLen).toBe(Buffer.byteLength(stored));
		const gaps = await rig.db.sql(
			`SELECT count(*) AS n FROM (SELECT start_offset, octet_length(content) AS len, lead(start_offset) OVER (ORDER BY start_offset) AS next FROM ${rig.db.table}_parts WHERE path = @1) AS q WHERE next IS NOT NULL AND next <> start_offset + len`,
			[file],
		);
		expect(Number(gaps[0]?.n)).toBe(0);
		release?.();
	}, 300_000);

	it("sets the id row when a batch of more than 1,024 parts completes the header line past offset 0", async () => {
		await using rig = await openRvRig(URL_ENV, { claims: false });
		const file = path.join(rig.db.dir.path(), "sessions", "-append-batch-", `2026-12-05T00-00-00-000Z_${ID}.jsonl`);
		const headerLine = JSON.stringify({
			type: "session",
			version: 3,
			id: ID.toUpperCase(),
			timestamp: "t",
			cwd: "/x",
		});
		const writer = rig.storage.openWriter(file);
		await writer.append(headerLine.slice(0, 40));
		if (!writer.appendSync) throw new Error("no appendSync");
		const rest = [
			`${headerLine.slice(40)}\n`,
			...Array.from(
				{ length: 1100 },
				(_, i) => `${JSON.stringify({ type: "custom", id: `h${i}`, data: "x".repeat(600) })}\n`,
			),
		];
		rig.proxy.reset();
		for (const t of rest) writer.appendSync(t);
		await writer.flush();
		const c = rig.proxy.counts();
		await writer.close();
		const ids = await rig.db.sql(`SELECT session_id FROM ${rig.db.table}_ids WHERE path = @1`, [file]);
		const stored = (await rig.db.row(file))?.content ?? "";
		console.log(
			`RVRESULT ${JSON.stringify({ label: LABEL, kind: "header completed by a >1024-part batch", rt: c.roundTrips, ids, expected: storedSessionId(stored) })}`,
		);
		expect(ids.map(r => r.session_id)).toEqual([storedSessionId(stored)]);
	}, 300_000);
});
