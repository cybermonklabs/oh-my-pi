/**
 * Concurrent PostgreSQL appends: three stores that claim sessions (writing sessions none of them
 * claims, so each append takes the fence of a session it holds no claim on) and one that claims nothing, appending
 * at once to one file and to files of one directory, with headers completed past offset 0 by pieces from
 * different stores, while a directory delete or a move runs. After each round, over the whole store: every row's
 * `byte_len` equals its bytes and its parts are contiguous; the id table holds exactly `storedSessionId` of each
 * stored file's bytes; no appended line is stored twice.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { type LeaseDb, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL ?? "";
const LABEL = process.env.RV_LABEL ?? "?";
const ROUNDS = Number(process.env.RV_ROUNDS ?? 40);
const SLOT = serializeTitleSlot({ title: "Slot", source: "user", updatedAt: "2026-12-05T00:00:03.000Z" });
let marker = 0;
const line = (who: string) => `${JSON.stringify({ type: "custom", customType: "rv-conc", mk: `M${marker++}`, who })}\n`;
const header = (id: string) =>
	`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: "/p" })}\n`;
const idOf = (round: number, n: number) =>
	`0c0c0c0c-${round.toString(16).padStart(4, "0")}-7000-8000-${n.toString(16).padStart(12, "0")}`;

let seed = 0x2468ace;
function rand(n: number): number {
	seed = (seed * 1103515245 + 12345) & 0x7fffffff;
	return seed % n;
}

async function invariants(db: LeaseDb): Promise<string[]> {
	const problems: string[] = [];
	const rows = await db.sql(`SELECT path, content, byte_len FROM ${db.table} ORDER BY path`);
	const ids = new Map<string, string>();
	for (const r of await db.sql(`SELECT path, session_id FROM ${db.table}_ids`))
		ids.set(String(r.path), String(r.session_id));
	const seen = new Map<string, number>();
	const paths = new Set<string>();
	for (const row of rows) {
		const p = String(row.path);
		paths.add(p);
		const parts = await db.sql(
			`SELECT start_offset, content, octet_length(content) AS len FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
			[p],
		);
		let at = Buffer.byteLength(String(row.content));
		for (const part of parts) {
			if (Number(part.start_offset) !== at) problems.push(`${p}: part at ${part.start_offset}, expected ${at}`);
			at = Number(part.start_offset) + Number(part.len);
		}
		if (at !== Number(row.byte_len)) problems.push(`${p}: byte_len ${row.byte_len}, bytes ${at}`);
		const text = String(row.content) + parts.map(x => String(x.content)).join("");
		const want = storedSessionId(text);
		const got = ids.get(p);
		if (want !== got) problems.push(`${p}: id row ${got}, header gives ${want}`);
		for (const m of text.matchAll(/"mk":"(M\d+)"/g)) seen.set(m[1] ?? "", (seen.get(m[1] ?? "") ?? 0) + 1);
	}
	for (const p of ids.keys()) if (!paths.has(p)) problems.push(`${p}: id row with no session row`);
	for (const [m, n] of seen) if (n > 1) problems.push(`line ${m} stored ${n} times`);
	return problems;
}

describe.skipIf(!URL_ENV)("PostgreSQL append concurrency", () => {
	const original = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@pg-append-conc-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(original);
		agentDir?.removeSync();
	});

	for (const [stores, frees] of [
		[2, 1],
		[3, 1],
		[1, 3],
	] as const) {
		it(`keeps rows, parts and id rows in step with ${stores} claiming stores and ${frees} that claim nothing`, async () => {
			await using db = await openLeaseDb("postgres", URL_ENV);
			const claiming: SqlSessionStorage[] = [];
			for (let i = 0; i < stores; i++) claiming.push(await db.open({ claims: true, lease: STILL }));
			const freeStores: SqlSessionStorage[] = [];
			for (let i = 0; i < frees; i++) freeStores.push(await db.open({ claims: false }));
			const all = [...claiming, ...freeStores];
			const pick = () => all[rand(all.length)] as SqlSessionStorage;
			const tally = { rounds: 0, ops: 0, failed: 0, deletes: 0, moves: 0, problems: 0 };
			const errors = new Map<string, number>();
			for (let round = 0; round < ROUNDS; round++) {
				const dir = path.join(db.dir.path(), "sessions", `-proj${round % 4}-`);
				const sid = idOf(round, 0);
				const main = path.join(dir, `2026-12-05T00-00-${String(round % 60).padStart(2, "0")}-000Z_${sid}.jsonl`);
				const stem = main.slice(0, -6);
				const sub1 = path.join(stem, "agent1.jsonl");
				const sub2 = path.join(stem, "agent2.jsonl");
				const sub3 = path.join(stem, "agent3.jsonl");
				const ops: Array<Promise<unknown>> = [];
				const run = (f: () => Promise<unknown>) => {
					tally.ops++;
					ops.push(
						(async () => {
							await Bun.sleep(rand(15));
							await f();
						})().catch((err: unknown) => {
							tally.failed++;
							const key = String((err as Error)?.constructor?.name ?? err);
							errors.set(key, (errors.get(key) ?? 0) + 1);
						}),
					);
				};
				// The main file: one store writes it whole, the others append to it, one at a time and in batches.
				const creator = claiming[0] as SqlSessionStorage;
				run(() => creator.writeText(main, SLOT + header(sid)));
				for (const s of all) {
					run(async () => {
						const w = s.openWriter(main);
						for (let i = 0; i < 3; i++) await w.append(line("main"));
						for (let i = 0; i < 4; i++) w.appendSync?.(line("main-batch"));
						await w.close();
					});
				}
				// sub1: a header completed past offset 0 by pieces from different stores, with lines racing them.
				const subId = idOf(round, 1);
				const h = header(subId);
				const cut = 10 + rand(h.length - 20);
				run(async () => {
					const a = pick();
					await a.openWriter(sub1).append(SLOT);
					const b = pick();
					await b.openWriter(sub1).append(h.slice(0, cut));
					const c = pick();
					const w = c.openWriter(sub1);
					w.appendSync?.(h.slice(cut));
					w.appendSync?.(line("sub1-after-header"));
					await w.close();
				});
				run(async () => {
					const w = pick().openWriter(sub1);
					await w.append(line("sub1-racer"));
					await w.close();
				});
				// sub2: a header line cut in two, appended by two stores, then lines.
				const sub2Id = idOf(round, 2);
				const h2 = header(sub2Id);
				const cut2 = 5 + rand(h2.length - 10);
				run(async () => {
					await pick().openWriter(sub2).append(h2.slice(0, cut2));
					await pick().openWriter(sub2).append(h2.slice(cut2));
					await pick().openWriter(sub2).append(line("sub2"));
				});
				// A directory delete or a move, at once with the writes.
				const action = round % 3;
				if (action === 1) {
					tally.deletes++;
					run(() => pick().deleteSessionWithArtifacts(main));
				} else if (action === 2) {
					tally.moves++;
					run(async () => {
						const s = pick();
						await s.refresh?.();
						await s.rename(sub2, round % 2 === 0 ? sub3 : path.join(dir, `moved-${round}.jsonl`));
					});
				}
				await Promise.all(ops);
				for (const s of all) await s.drain().catch(() => undefined);
				const problems = await invariants(db);
				tally.rounds++;
				if (problems.length > 0) {
					tally.problems += problems.length;
					console.log(
						`RVCONC-PROBLEM ${JSON.stringify({ label: LABEL, stores, frees, round, problems: problems.slice(0, 10) })}`,
					);
				}
			}
			const [counts] = await db.sql(
				`SELECT (SELECT count(*) FROM ${db.table}) AS files, (SELECT count(*) FROM ${db.table}_parts) AS parts, (SELECT count(*) FROM ${db.table}_ids) AS ids`,
			);
			console.log(
				`RVCONC ${JSON.stringify({ label: LABEL, stores, frees, ...tally, errors: Object.fromEntries(errors), files: Number(counts?.files), parts: Number(counts?.parts), ids: Number(counts?.ids) })}`,
			);
			expect(tally.problems).toBe(0);
		}, 600_000);
	}
});
