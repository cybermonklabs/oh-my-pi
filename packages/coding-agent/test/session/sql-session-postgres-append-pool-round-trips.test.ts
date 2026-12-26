/**
 * Round trips of PostgreSQL appends and batches, counted by the proxy of sql-session-postgres-append-counting-fixture.ts,
 * from the store's call to its return. Prints one RVRESULT line per case, labeled with RV_LABEL.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { type RvCounts, type RvRig, openRvRig, shape } from "./sql-session-postgres-append-counting-fixture";
import { transcript } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL ?? "";
const LABEL = process.env.RV_LABEL ?? "?";
const ID = "01a1f600-0000-7000-8000-0000000000a1";
const FOREIGN_ID = "01a1f600-0000-7000-8000-0000000000a2";
const AWK = `it's "q" \\ back\\slash $1 $$ $omp$ $omp$x$omp$ $tag$' é € 😀 中文 \u2028 ‮`;
let n = 0;
const line = (tag: string, pad = 0): string =>
	`${JSON.stringify({ type: "custom", customType: "rv-rt", id: `r${n++}`, data: { tag, text: AWK, pad: "p".repeat(pad) } })}\n`;
const lines = (count: number, tag: string, pad = 0): string[] => Array.from({ length: count }, () => line(tag, pad));

function report(kind: string, c: RvCounts, marker: string): Record<string, unknown> {
	const result = {
		label: LABEL,
		kind,
		rt: c.roundTrips,
		parses: c.parses,
		newConn: c.newConnections,
		shape: shape(c).join(" | "),
		simpleQueryCarriesContent: c.statements.some(
			s => s.kind === "Q" && (s.sql.includes(marker) || s.sql.includes("rv-rt")),
		),
		boundCarriesContent: c.statements.some(s => s.kind === "B" && s.params.some(p => p?.includes("rv-rt"))),
	};
	console.log(`RVRESULT ${JSON.stringify(result)}`);
	return result;
}

async function session(rig: RvRig, id: string, claim: boolean) {
	const file = path.join(rig.db.dir.path(), "sessions", "-rv-", `2026-12-05T00-00-00-000Z_${id}.jsonl`);
	const release = claim ? await rig.storage.acquireSessionClaim?.(id, file) : undefined;
	if (claim && !release) throw new Error("no claim");
	const header = transcript(id, "rv round trips");
	await rig.storage.writeText(file, header);
	const writer = rig.storage.openWriter(file);
	return { file, release, writer, stored: header };
}

async function batch(writer: { appendSync?: (t: string) => void; flush(): Promise<void> }, texts: string[]) {
	if (!writer.appendSync) throw new Error("no appendSync");
	for (const t of texts) writer.appendSync(t);
	await writer.flush();
}

describe.skipIf(!URL_ENV)("PostgreSQL append round trips", () => {
	const original = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@pg-append-rt-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(original);
		agentDir?.removeSync();
	});

	it("claims on, warm one-connection pool: append of 1, 5, 50 lines; batches of 5, 50, 20 and 70 large parts", async () => {
		await using rig = await openRvRig(URL_ENV, { claims: true });
		const s = await session(rig, ID, true);
		let stored = s.stored;
		const cases: Array<[string, () => string[], boolean]> = [
			["append 1", () => lines(1, "a1"), false],
			["append 5 (one text)", () => lines(5, "a5"), false],
			["append 50 (one text)", () => lines(50, "a50"), false],
			["appendBatch 5", () => lines(5, "b5"), true],
			["appendBatch 50", () => lines(50, "b50"), true],
		];
		for (const [kind, make, isBatch] of cases) {
			const rts: number[] = [];
			for (let repeat = 0; repeat < 3; repeat++) {
				const texts = make();
				const run = () => (isBatch ? batch(s.writer, texts) : s.writer.append(texts.join("")));
				const c = await rig.measure(run);
				stored += texts.join("");
				// The first run of each kind may prepare its statements; the report keeps every repeat.
				report(`claims ${kind} #${repeat + 1}`, c, AWK);
				rts.push(c.roundTrips);
			}
			console.log(`RVTABLE ${JSON.stringify({ label: LABEL, kind: `claims ${kind}`, rts })}`);
		}
		await s.writer.close();
		const row = await rig.db.row(s.file);
		expect(row?.content === stored).toBe(true);
		expect(row?.byteLen).toBe(Buffer.byteLength(stored));
		expect((await rig.storage.readText(s.file)) === stored).toBe(true);
		s.release?.();
	}, 300_000);

	it("claims on, warm: batches of 20 and 70 parts of ~600 KiB (rungs 64 and 256), checked by digest", async () => {
		const LARGE_ID = "01a1f600-0000-7000-8000-0000000000a3";
		await using rig = await openRvRig(URL_ENV, { claims: true });
		const s = await session(rig, LARGE_ID, true);
		const hasher = new Bun.CryptoHasher("md5");
		hasher.update(s.stored);
		let bytes = Buffer.byteLength(s.stored);
		// Lines of ~600 KiB: two never share a 1 MiB part, so 20 lines are 20 parts (rung 64), 70 are 70 (rung 256).
		for (const count of [20, 70]) {
			const rts: number[] = [];
			for (let repeat = 0; repeat < 2; repeat++) {
				let texts: string[] | undefined = lines(count, `big${count}`, 600 * 1024);
				const t = texts;
				const c = await rig.measure(() => batch(s.writer, t));
				for (const x of t) {
					hasher.update(x);
					bytes += Buffer.byteLength(x);
				}
				texts = undefined;
				report(`claims appendBatch ${count} parts #${repeat + 1}`, c, AWK);
				rts.push(c.roundTrips);
				Bun.gc(true);
			}
			console.log(`RVTABLE ${JSON.stringify({ label: LABEL, kind: `claims appendBatch ${count} parts`, rts })}`);
		}
		await s.writer.close();
		const [agg] = await rig.db.sql(
			`SELECT md5(string_agg(content, '' ORDER BY start_offset)) AS md5, sum(octet_length(content)) AS bytes, count(*) AS parts FROM ${rig.db.table}_parts WHERE path = @1`,
			[s.file],
		);
		const [row] = await rig.db.sql(`SELECT byte_len, content FROM ${rig.db.table} WHERE path = @1`, [s.file]);
		console.log(
			`RVRESULT ${JSON.stringify({ label: LABEL, kind: "large digest", parts: Number(agg?.parts), bytes: Number(agg?.bytes), byteLen: Number(row?.byte_len) })}`,
		);
		expect({
			md5: agg?.md5,
			bytes: Number(agg?.bytes),
			byteLen: Number(row?.byte_len),
			content: row?.content,
		}).toEqual({
			md5: hasher.digest("hex"),
			bytes,
			byteLen: bytes,
			content: "",
		});
		s.release?.();
	}, 300_000);

	it("claims off, and a claimed store writing a session it holds no claim on (the foreign fence)", async () => {
		{
			await using rig = await openRvRig(URL_ENV, { claims: false });
			const s = await session(rig, ID, false);
			let stored = s.stored;
			for (const [kind, isBatch, count] of [
				["append 1", false, 1],
				["appendBatch 5", true, 5],
			] as const) {
				const rts: number[] = [];
				for (let repeat = 0; repeat < 3; repeat++) {
					const texts = lines(count, "c");
					const c = await rig.measure(() => (isBatch ? batch(s.writer, texts) : s.writer.append(texts.join(""))));
					stored += texts.join("");
					report(`no-claims ${kind} #${repeat + 1}`, c, AWK);
					rts.push(c.roundTrips);
				}
				console.log(`RVTABLE ${JSON.stringify({ label: LABEL, kind: `no-claims ${kind}`, rts })}`);
			}
			await s.writer.close();
			expect((await rig.db.row(s.file))?.content === stored).toBe(true);
		}
		{
			await using rig = await openRvRig(URL_ENV, { claims: true });
			const s = await session(rig, FOREIGN_ID, false);
			let stored = s.stored;
			const rts: number[] = [];
			for (let repeat = 0; repeat < 3; repeat++) {
				const texts = lines(1, "f");
				const c = await rig.measure(() => s.writer.append(texts.join("")));
				stored += texts.join("");
				report(`foreign-fence append 1 #${repeat + 1}`, c, AWK);
				rts.push(c.roundTrips);
			}
			console.log(`RVTABLE ${JSON.stringify({ label: LABEL, kind: "foreign-fence append 1", rts })}`);
			await s.writer.close();
			expect((await rig.db.row(s.file))?.content === stored).toBe(true);
		}
	}, 300_000);

	it("a new pooled connection: an append and a batch after the pool's idle timeout closed its connection", async () => {
		await using rig = await openRvRig(URL_ENV, { claims: true, idleTimeout: 1 });
		const s = await session(rig, ID, true);
		let stored = s.stored;
		await s.writer.append(line("warm"));
		stored = (await rig.db.row(s.file))?.content ?? "";
		for (const [kind, isBatch, count] of [
			["append 1", false, 1],
			["appendBatch 5", true, 5],
			["append 50 (one text)", false, 50],
		] as const) {
			await Bun.sleep(2500);
			const texts = lines(count, "n");
			const c = await rig.measure(() => (isBatch ? batch(s.writer, texts) : s.writer.append(texts.join(""))));
			stored += texts.join("");
			const r = report(`new connection ${kind}`, c, AWK);
			console.log(
				`RVTABLE ${JSON.stringify({ label: LABEL, kind: `new connection ${kind}`, rts: [r.rt], newConn: r.newConn })}`,
			);
		}
		await s.writer.close();
		expect((await rig.db.row(s.file))?.content === stored).toBe(true);
		s.release?.();
	}, 300_000);
});
